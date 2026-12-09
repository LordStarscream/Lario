import { Injectable, inject } from '@angular/core';
import { LocalDatabase, type LocalDatabaseTransaction } from './local-database';
import {
  SELECT_BOOKING_BY_ID,
  SELECT_BOOKING_LIST,
  SELECT_SPLITS_BY_BOOKING,
  UPDATE_BOOKING_BASE_REVISION,
} from './statements';
import { SyncConflictsRepository } from './sync-conflicts.repository';
import { parsePoolIds } from './booking-list-mappers';

/** Listeneintrag (Design D2): snake_case-Zeile → camelCase. */
export interface BookingListItem {
  bookingId: string;
  date: string;
  totalAmountCents: number;
  accountId: string;
  note: string | null;
  /** Outbox-Status der Buchung ('unknown' ohne Outbox-Zeile). */
  status: string;
  /** Ablehnungsgrund aus dem Host (nur bei `rejected`, sonst null). */
  statusReason: string | null;
  createdAtUtc: string;
  poolIds: string[];
}

/** Buchungsdetail inkl. Splits (Eingaben-View). */
export interface BookingWithSplits {
  bookingId: string;
  date: string;
  type: string;
  accountId: string;
  totalAmountCents: number;
  note: string | null;
  baseRevision: number | null;
  createdAtUtc: string;
  splits: BookingSplit[];
}

/** Split-Detail (tax als flache Felder; die UI-Batch-3-View normalisiert). */
export interface BookingSplit {
  id: string;
  amountCents: number;
  poolId: string;
  categoryId: string;
  note: string | null;
  taxRelevant: boolean | null;
  taxCategoryId: string | null;
  taxCategoryName: string | null;
  markedAmountCents: number | null;
  taxNote: string | null;
}

/**
 * Nur-Lese-Buchungsrepository (Schritt 10, Design D4):
 * `loadEditable` — der einzige ändernde Buchungspfad — bleibt
 * unverändert in `BookingsRepository` (Schreibschutz-Prüfung und
 * Outbox-Kopplung liegen dort). Diese Facade liefert die
 * UI-Leseabfragen des Eingaben-Tabs (Batch 3): Liste mit
 * Outbox-Status + Pool-IDs, Einzelbuchung mit Splits, Konfliktsperre
 * (`hasUnresolvedConflict`) und die pull-seitige Überlagerungs-
 * markierung (`applyPulledOverwrite`).
 *
 * Bewusste Grenze (Design D4): Übernommene Buchungen werden
 * GEKENNZEICHNET (`base_revision` = Server-Revision), nicht
 * überschrieben — die lokale Eingabe bleibt als Buchung/Outbox
 * erhalten. Sperrbar wird sie über den ungelösten Konflikteintrag
 * (`SyncConflictsRepository`); der Konflikt selbst entsteht beim
 * Pull-Vergleich (SyncService, Batch 3).
 *
 * Alle Schreibpfade laufen über `withWriteTransaction` (Serialisierung
 * und Atomarität, wie `BookingsRepository`); das Pull-Pendant
 * `applyPulledOverwrite` markiert `base_revision` nur, wenn die
 * Server-Revision NEUER ist (kein Zurückdrehen bei späterem Pull mit
 * älterer Revision).
 */
@Injectable({ providedIn: 'root' })
export class BookingsReadRepository {
  private readonly db = inject(LocalDatabase);
  private readonly conflicts = inject(SyncConflictsRepository);

  /**
   * Eingaben-Liste mit Outbox-Status (keine Outbox-Zeile → null) und
   * Pool-IDs (Nur-Anzeige); Sortierung wie `SELECT_BOOKING_LIST`
   * (createdAtUtc aufsteigend, dann bookingId).
   */
  async list(): Promise<BookingListItem[]> {
    const rows = await this.db.query<Record<string, unknown>>(SELECT_BOOKING_LIST, []);
    return rows.map(mapBookingListItem);
  }


  /**
   * Buchung mit Splits laden; `null`, wenn die Buchung nicht existiert.
   */
  async loadWithSplits(bookingId: string): Promise<BookingWithSplits | null> {
    return this.db.withSerializedRead(async (conn) => {
      const bookingRows = await conn.query<Record<string, unknown>>(SELECT_BOOKING_BY_ID, [
        bookingId,
      ]);
      if (bookingRows.length === 0) {
        return null;
      }
      const booking = bookingRows[0]!;
      const splitRows = await conn.query<Record<string, unknown>>(SELECT_SPLITS_BY_BOOKING, [
        bookingId,
      ]);
      return {
        bookingId: String(booking['id']),
        date: String(booking['date']),
        type: String(booking['type']),
        accountId: String(booking['account_id']),
        totalAmountCents: Number(booking['total_amount_cents']),
        note: (booking['note'] as string | null) ?? null,
        baseRevision:
          booking['base_revision'] === null || booking['base_revision'] === undefined
            ? null
            : Number(booking['base_revision']),
        createdAtUtc: String(booking['created_at_utc']),
        splits: splitRows.map(mapSplitRow),
      };
    });
  }

  /**
   * Schreibschutz-Anzeige (Batch 3, Design D3): True, wenn die Buchung
   * mindestens einen UNGELÖSTEN Konflikteintrag hat. Die verbindliche
   * Sperre greift erst beim Schreibversuch — `BookingsRepository
   * .loadEditable` wirft `BookingStateError('conflict_locked')` in
   * derselben Schreibtransaktion (Check und Write ohne Fenster).
   */
  async hasUnresolvedConflict(bookingId: string): Promise<boolean> {
    return this.conflicts.hasUnresolved(bookingId);
  }

  /**
   * Pull-Übernahme gebuchter Änderungen (Schritt 10, Batch 3, Design D4):
   * übernimmt die Server-Revision in die lokale Buchung und hält den
   * Überlagerungs-Konflikt fest.
   *
   * - `'marked'` — `base_revision` wurde auf die Server-Revision
   *   gesetzt (nur vorwärts) und ein offener `revision_conflict`-
   *   Eintrag erzeugt/gefunden (Dedup).
   * - `'up-to-date'` — Server-Revision ≤ lokale `base_revision`
   *   (`base_revision` NULL = nie quittiert ⇒ jede Server-Revision
   *   ≥ 1 ist neuer): nichts geschrieben.
   * - `'unknown'` — Buchung lokal unbekannt: keine Übernahme möglich
   *   (bewusste Scope-Grenze: kein Download-Endpunkt in Schritt 10).
   *
   * Markierung und Konflikteintrag laufen ATOMAR in derselben
   * Schreibtransaktion (`SyncConflictsRepository.recordWithin` auf dem
   * fremden Transaktions-Handle — keine verschachtelte Transaktion):
   * kein Fenster „markiert ohne Konflikt“.
   */
  async markPulledBooking(
    bookingId: string,
    serverRevision: number,
    now: Date,
  ): Promise<'marked' | 'up-to-date' | 'unknown'> {
    return this.db.withWriteTransaction((tx) =>
      this.markPulledWithin(tx, bookingId, serverRevision, now),
    );
  }

  /**
   * Übernommene (pull-seitig gebuchte) Buchung kennzeichnen
   * (Design D4): `base_revision` auf die Server-Revision setzen,
   * NUR wenn sie neuer ist als die lokale — die lokale Eingabe
   * (Buchung + Splits + Outbox-Zeile) bleibt unangetastet. Seit
   * Schritt 10, Batch 3, hält der Pfad den Überlagerungs-Konflikt
   * (`revision_conflict`) atomar mit der Markierung fest
   * (gemeinsame Implementierung mit `markPulledBooking`).
   *
   * Rückgabe `true`, wenn markiert wurde; `false`, wenn die Buchung
   * nicht existiert oder die Server-Revision die lokale nicht über-
   * trifft (kein Zurückdrehen des Schreibschutzes bei späterem Pull
   * mit älterer Revision).
   */
  async applyPulledOverwrite(bookingId: string, serverRevision: number): Promise<boolean> {
    const result = await this.markPulledBooking(bookingId, serverRevision, new Date());
    return result === 'marked';
  }

  /**
   * Gemeinsamer Kern von `markPulledBooking`/`applyPulledOverwrite`
   * auf einem Transaktions-Handle (Atomarität; Dedup des
   * Konflikteintrags wie `SyncConflictsRepository.record`: mehrere
   * Pull-Seiten mit derselben Buchung erzeugen nur einen offenen
   * Eintrag).
   */
  private async markPulledWithin(
    tx: LocalDatabaseTransaction,
    bookingId: string,
    serverRevision: number,
    now: Date,
  ): Promise<'marked' | 'up-to-date' | 'unknown'> {
    const rows = await tx.query<Record<string, unknown>>(SELECT_BOOKING_BY_ID, [bookingId]);
    if (rows.length === 0) {
      return 'unknown'; // Unbekannte Id: nichts zu markieren.
    }
    const local = rows[0]!['base_revision'];
    const localRevision = local === null || local === undefined ? null : Number(local);
    // Nur vorwärts markieren: lokale Revision bereits neuer oder
    // gleich alt wie die Server-Revision. `null` (Lokaleingabe, nie
    // quittiert) ist immer älter als eine Server-Revision ≥ 1.
    if (localRevision !== null && localRevision >= serverRevision) {
      return 'up-to-date';
    }
    await tx.executeSet([
      {
        statement: UPDATE_BOOKING_BASE_REVISION,
        values: [serverRevision, bookingId],
      },
    ]);
    await this.conflicts.recordWithin(tx, {
      bookingId,
      operationId: null, // Pull-Ereignis, keine lokale Einreichung.
      reason: 'revision_conflict',
      conflict: { localBaseRevision: localRevision, serverRevision },
      now,
    });
    return 'marked';
  }
}

/** Outbox-Status aus der Join-Zeile (null → 'unknown'). */
function outboxStatus(status: unknown): string {
  return status === null || status === undefined ? 'unknown' : String(status);
}

/** List-Zeile (snake_case) → BookingListItem. */
function mapBookingListItem(row: Record<string, unknown>): BookingListItem {
  return {
    bookingId: String(row['id']),
    date: String(row['date']),
    totalAmountCents: Number(row['total_amount_cents']),
    accountId: String(row['account_id']),
    note: (row['note'] as string | null) ?? null,
    status: outboxStatus(row['outbox_status']),
    statusReason: (row['outbox_reason'] as string | null) ?? null,
    createdAtUtc: String(row['created_at_utc']),
    poolIds: parsePoolIds(row['pool_ids']),
  };
}

/** Split-Zeile (snake_case) → BookingSplit (flach, ohne tax-Objekt). */
function mapSplitRow(row: Record<string, unknown>): BookingSplit {
  const taxRelevant = row['tax_relevant'];
  return {
    id: String(row['id']),
    amountCents: Number(row['amount_cents']),
    poolId: String(row['pool_id']),
    categoryId: String(row['category_id']),
    note: (row['note'] as string | null) ?? null,
    taxRelevant:
      taxRelevant === null || taxRelevant === undefined ? null : taxRelevant === 1,
    taxCategoryId: (row['tax_category_id'] as string | null) ?? null,
    taxCategoryName: (row['tax_category_name'] as string | null) ?? null,
    markedAmountCents:
      row['marked_amount_cents'] === null || row['marked_amount_cents'] === undefined
        ? null
        : Number(row['marked_amount_cents']),
    taxNote: (row['tax_note'] as string | null) ?? null,
  };
}
