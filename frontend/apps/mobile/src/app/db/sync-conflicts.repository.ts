import { Injectable, inject } from '@angular/core';
import { LocalDatabase } from './local-database';
import {
  COUNT_UNRESOLVED_SYNC_CONFLICTS_BY_BOOKING,
  INSERT_SYNC_CONFLICT,
  SELECT_SYNC_CONFLICT_BY_ID,
  SELECT_SYNC_CONFLICTS_ALL,
  SELECT_SYNC_CONFLICTS_BY_BOOKING,
  UPDATE_SYNC_CONFLICT_RESOLVED,
} from './statements';
import { newId } from './uuid';

/**
 * Maschineller Grund eines Konfliktereignisses (Schritt 10, Design D3).
 * Die Erzeuger kommen mit der SyncService-Verdrahtung (Batch 3):
 *
 * - `payload_mismatch` — Host lehnt den Payload einer gesendeten
 *   Operation ab (409).
 * - `revision_conflict` — Server-Revision > lokale `base_revision`
 *   (Pull-Überlagerung: keine stille Überschreibung).
 * - `origin_conflict` — Hostwechsel zwischen Eingabe und Save.
 * - `generation_conflict` — DB-/Protokollgeneration gewechselt.
 */
export type SyncConflictReason =
  'payload_mismatch' | 'revision_conflict' | 'origin_conflict' | 'generation_conflict';

/**
 * Konflikteintrag (snake_case-Zeilen → camelCase, vgl.
 * `mapOutboxRow` in `bookings.repository.ts`).
 *
 * `conflictJson` bleibt der exakt gespeicherte String (Round-Trip-
 * Garantie): Die Interpretation (lokal vs. Server, Host-Meldung …)
 * obliegt dem Aufrufer (UI, Batch 3).
 */
export interface SyncConflict {
  id: string;
  /** NULL bei nicht buktionsgebundenen Konflikten (Herkunft/Generation). */
  bookingId: string | null;
  /** NULL, wenn das Ereignis nicht an eine Outbox-Operation gebunden ist. */
  operationId: string | null;
  reason: SyncConflictReason;
  conflictJson: string;
  createdAtUtc: string;
  /** NULL = ungelöst; sonst UTC-Zeitpunkt der Auflösung. */
  resolvedAtUtc: string | null;
}

/** Eingabe für `SyncConflictsRepository.record`. */
export interface SyncConflictInput {
  bookingId: string | null;
  operationId: string | null;
  reason: SyncConflictReason;
  /** Detail (lokal vs. Server, Host-Meldung …) — wird JSON.stringify. */
  conflict: Record<string, unknown>;
  now: Date;
}

/**
 * Konfliktspeicher der Synchronisation (Schritt 10, Design D3):
 * ein Eintrag pro Konfliktereignis. Kein stilles Überschreiben, kein
 * Verwerfen — Konflikte bleiben bis zur ausdrücklichen Auflösung
 * (`resolve`) sichtbar.
 *
 * Der Schreibschutz selbst hängt NICHT an diesem Repository:
 * `BookingsRepository.loadEditable` prüft die Anzahl ungelöster
 * Konflikte in derselben Schreibtransaktion (Ursache
 * `conflict_locked`). Diese Facade liefert die UI-Abfragen
 * (`listAll`/`listByBooking`/`hasUnresolved`, Batch 3) und den
 * Auflösungspfad.
 *
 * Alle Schreibpfade laufen über `withWriteTransaction` (Serialisierung
 * und Atomarität wie `BookingsRepository`); `resolve` fährt das
 * CAS-Muster aus `markConfirmed`: Vorabfrage und CAS-Statement in
 * EINER Transaktion — kein Check-then-Write-Fenster.
 */
@Injectable({ providedIn: 'root' })
export class SyncConflictsRepository {
  private readonly db = inject(LocalDatabase);

  /**
   * Konfliktereignis festhalten und die neue Eintrags-Id zurückgeben.
   * Die Id ist eine Geräte-UUIDv4 (wie die Outbox-/Buchungs-IDs —
   * gerätegeneriert, stabil).
   */
  async record(input: SyncConflictInput): Promise<string> {
    const id = newId();
    const nowIso = input.now.toISOString();
    await this.db.executeSet([
      {
        statement: INSERT_SYNC_CONFLICT,
        values: [
          id,
          input.bookingId,
          input.operationId,
          input.reason,
          JSON.stringify(input.conflict),
          nowIso,
          null,
        ],
      },
    ]);
    return id;
  }

  /**
   * Alle Konflikteinträge, neuestes zuerst (`created_at_utc` DESC,
   * dann `id` DESC) — UI-Liste.
   */
  async listAll(): Promise<SyncConflict[]> {
    const rows = await this.db.query<Record<string, unknown>>(SELECT_SYNC_CONFLICTS_ALL, []);
    return rows.map(mapSyncConflictRow);
  }

  /**
   * Konflikteinträge einer Buchung, neuestes zuerst; leere Liste,
   * wenn die Buchung keine (mehr) hat.
   */
  async listByBooking(bookingId: string): Promise<SyncConflict[]> {
    const rows = await this.db.query<Record<string, unknown>>(SELECT_SYNC_CONFLICTS_BY_BOOKING, [
      bookingId,
    ]);
    return rows.map(mapSyncConflictRow);
  }

  /**
   * True, wenn die Buchung mindestens einen UNGELÖSTEN Konflikteintrag
   * hat (`resolved_at_utc IS NULL`) — UI-Hinweis/Sperrenanzeige
   * (Batch 3). Die verbindliche Schreibsperre prüft
   * `BookingsRepository.loadEditable` in der Schreibtransaktion.
   */
  async hasUnresolved(bookingId: string): Promise<boolean> {
    const rows = await this.db.query<{ n: number }>(COUNT_UNRESOLVED_SYNC_CONFLICTS_BY_BOOKING, [
      bookingId,
    ]);
    return Number(rows[0]?.['n'] ?? 0) > 0;
  }

  /**
   * Konflikteintrag als aufgelöst markieren (CAS auf
   * `resolved_at_utc IS NULL`). Fehlender oder bereits gelöster
   * Eintrag: `false`, kein Throw — eine doppelte Auflösung ist kein
   * Fehler, verändert aber nichts (der ursprüngliche
   * Auflösungszeitpunkt bleibt stehen).
   */
  async resolve(conflictId: string, now: Date): Promise<boolean> {
    return this.db.withWriteTransaction(async (tx) => {
      const rows = await tx.query<Record<string, unknown>>(SELECT_SYNC_CONFLICT_BY_ID, [
        conflictId,
      ]);
      if (rows.length === 0) {
        return false; // Unbekannte Id: kein Treffer, kein Fehler.
      }
      const resolvedAt = rows[0]['resolved_at_utc'];
      if (resolvedAt !== null && resolvedAt !== undefined) {
        return false; // Bereits aufgelöst (CAS): Zeitpunkt bleibt.
      }
      await tx.executeSet([
        {
          statement: UPDATE_SYNC_CONFLICT_RESOLVED,
          values: [now.toISOString(), conflictId],
        },
      ]);
      return true;
    });
  }
}

/** Konflikteintrag-Zeile (snake_case) → `SyncConflict` (camelCase). */
function mapSyncConflictRow(row: Record<string, unknown>): SyncConflict {
  return {
    id: String(row['id']),
    bookingId: (row['booking_id'] as string | null) ?? null,
    operationId: (row['operation_id'] as string | null) ?? null,
    reason: row['reason'] as SyncConflictReason,
    conflictJson: String(row['conflict_json']),
    createdAtUtc: String(row['created_at_utc']),
    resolvedAtUtc: (row['resolved_at_utc'] as string | null) ?? null,
  };
}
