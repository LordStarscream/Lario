import { Injectable, inject, signal } from '@angular/core';
import { ApiError, OpenAPI, SyncEndpointsService, type BootstrapResponseDto } from '../../generated';
import { BookingsReadRepository } from '../db/bookings-read.repository';
import { BookingsRepository, BookingStateError, type QueuedSyncOperation } from '../db/bookings.repository';
import { LocalDatabase } from '../db/local-database';
import { MetaService } from '../db/meta.service';
import { SnapshotRepository } from '../db/snapshot.repository';
import { SyncConflictsRepository } from '../db/sync-conflicts.repository';
import { upsertMetaSet } from '../db/statements';
import { AUTH_META_KEYS } from '../setup/host.client';
import { SyncConnectionLock } from './sync-connection-lock';

export const SYNC_META_KEYS = {
  deviceId: 'sync.device_id',
  deviceToken: 'sync.device_token',
  cursor: 'sync.cursor',
  protocolGeneration: 'sync.protocol_generation',
  bootstrapGeneration: 'sync.bootstrap_generation',
} as const;

export interface SyncResult {
  accepted: number;
  confirmed: number;
  rejected: number;
  /**
   * Offene Konfliktereignisse dieses Laufs (Schritt 10, Batch 3):
   * Push-Antworten mit 409 bleiben sichtbar (Konflikteintrag, Dedup),
   * statt den Lauf abzubrechen.
   */
  conflicts: number;
}

/** Nur sichere Ganzzahlen akzeptieren; Cursor/Revisionswerte nie still runden. */
function integer(value: number | string, min = 0): number {
  const number = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
  if (typeof number !== 'number' || !Number.isSafeInteger(number) || number < min) {
    throw new Error('Ungültiger Synchronisationsstand des Hosts');
  }
  return number;
}

@Injectable({ providedIn: 'root' })
export class SyncService {
  private readonly db = inject(LocalDatabase);
  private readonly meta = inject(MetaService);
  private readonly bookings = inject(BookingsRepository);
  private readonly readBookings = inject(BookingsReadRepository);
  private readonly snapshots = inject(SnapshotRepository);
  private readonly conflicts = inject(SyncConflictsRepository);
  private readonly lock = inject(SyncConnectionLock);

  readonly busy = signal(false);
  readonly message = signal<string | null>(null);
  readonly result = signal<SyncResult | null>(null);
  readonly configured = signal(false);
  readonly pending = signal(0);

  async refreshState(): Promise<void> {
    const [host, deviceId, token, operations] = await Promise.all([
      this.meta.get(AUTH_META_KEYS.host),
      this.meta.get(SYNC_META_KEYS.deviceId),
      this.meta.get(SYNC_META_KEYS.deviceToken),
      this.bookings.listSyncable(),
    ]);
    this.configured.set(Boolean(host && deviceId && token));
    this.pending.set(operations.length);
  }

  /** Manueller Lauf; unklare Sendungen bleiben eingefroren und werden identisch wiederholt. */
  async sync(): Promise<void> {
    if (!this.lock.tryAcquire()) return;
    this.busy.set(true);
    this.message.set('Verbindung wird geprüft …');
    this.result.set(null);
    const result: SyncResult = { accepted: 0, confirmed: 0, rejected: 0, conflicts: 0 };
    const previousBase = OpenAPI.BASE;
    const previousToken = OpenAPI.TOKEN;
    try {
      const [host, token] = await Promise.all([
        this.meta.get(AUTH_META_KEYS.host),
        this.meta.get(SYNC_META_KEYS.deviceToken),
      ]);
      if (!host || !token) throw new Error('Gerät zuerst in der Einrichtung verbinden');
      OpenAPI.BASE = host;
      OpenAPI.TOKEN = token;

      // Pull trägt keine Generationen. Deshalb VOR jedem Push einen konsistenten
      // Bootstrap prüfen. Nach Restore weder alte Quittungen noch neue Eingaben
      // automatisch gegen einen anderen Datenbestand wiederholen (Schritt 17).
      const bootstrap = await SyncEndpointsService.syncBootstrap();
      const generation = integer(bootstrap.dbGeneration, 1);
      const protocol = integer(bootstrap.protocolGeneration, 1);
      const [oldGeneration, oldProtocol] = await Promise.all([
        this.meta.get(SYNC_META_KEYS.bootstrapGeneration),
        this.meta.get(SYNC_META_KEYS.protocolGeneration),
      ]);
      if ((oldGeneration !== null && integer(oldGeneration, 1) !== generation) ||
          (oldProtocol !== null && integer(oldProtocol, 1) !== protocol)) {
        // Generationswechsel (Schritt 10, Batch 3, Aufgabe 2.2): Vor
        // dem Throw einen bookungslosen Konflikteintrag festhalten
        // (Dedup: wiederholte Läufe erzeugen keinen zweiten Eintrag).
        // Der Throw bleibt — Sync stoppt, Meldung unverändert.
        await this.recordGenerationConflict({
          oldDbGeneration: oldGeneration,
          oldProtocolGeneration: oldProtocol,
          dbGeneration: generation,
          protocolGeneration: protocol,
        });
        throw new Error('Datenbank- oder Protokollgeneration geändert. Synchronisation angehalten; lokale Eingaben bleiben erhalten. Geräteabstimmung erforderlich.');
      }
      await this.applyBootstrap(bootstrap);

      const operations = await this.bookings.listSyncable();
      for (const [index, operation] of operations.entries()) {
        this.message.set(`Synchronisiere ${index + 1}/${operations.length} …`);
        let sent;
        try {
          sent = await this.bookings.prepareSend(operation.operationId, new Date());
        } catch (error) {
          // Eine inzwischen lokal verworfene/geänderte Operation wird beim
          // nächsten manuellen Lauf neu gelesen; niemals den alten Inhalt senden.
          if (error instanceof BookingStateError &&
              (error.reason === 'not_found' || error.reason === 'not_queued')) continue;
          throw error;
        }
        // Push + Quittungs-Handling (Schritt 10, Batch 3): gemeinsam mit
        // `resubmit` genutzt — kein doppelter Sende-Code. 409 bricht den
        // Lauf NICHT mehr ab: Konflikteintrag (Dedup), Operation bleibt
        // eingefroren (`sending`), der Lauf fährt fort (Vorklärung D2).
        const outcome = await this.sendOperation(sent, protocol, result);
        if (outcome === 'accepted') result.accepted++;
        else if (outcome === 'confirmed') result.confirmed++;
        else if (outcome === 'rejected') result.rejected++;
        else result.conflicts++;
      }
      await this.pull();
      this.result.set(result);
      // Endmeldung (Schritt 10, Batch 3): Konflikte-Zusatz nur, wenn
      // überhaupt Konflikte gezählt wurden (Vorklärung D3).
      this.message.set(
        `${result.accepted} übernommen, ${result.confirmed} bestätigt, ${result.rejected} abgelehnt` +
        (result.conflicts > 0 ? `, ${result.conflicts} Konflikte` : ''),
      );
    } catch (error) {
      // Auch Teilerfolge bleiben sichtbar und lokal committet.
      this.result.set(result);
      this.message.set(error instanceof ApiError
        ? error.status === 401
          ? 'Gerät nicht mehr verbunden. Einrichtung erneut ausführen; lokale Erfassung bleibt möglich.'
          : `Synchronisation fehlgeschlagen (${error.status})`
        : error instanceof TypeError
          ? 'Host nicht erreichbar. Eingaben bleiben für den nächsten Versuch gespeichert.'
          : error instanceof Error ? error.message : 'Synchronisation fehlgeschlagen');
    } finally {
      OpenAPI.BASE = previousBase;
      OpenAPI.TOKEN = previousToken;
      this.busy.set(false);
      this.lock.release();
      await this.refreshState();
    }
  }

  /**
   * Erneute Einreichung einer eingefrorenen Übertragung (Schritt 10,
   * Batch 3, Aufgabe 4): kontrollierte Wiederholung nach 409. Sendet
   * GENAU den eingefrorenen Inhalt (dieselbe Id, derselbe Hash —
   * Host-Idempotenz, Design D5) über dieselbe Sende-Logik wie `sync()`.
   *
   * Erfolg: `markConfirmed` + offene `payload_mismatch`-Konflikte der
   * Operation werden aufgelöst. 409: bleibt eingefroren (Dedup hält die
   * Konfliktolist sauber). 400: wie im Sync-Pfad (`markRejected`).
   * Busy-/Lock-Semantik wie `sync()`.
   */
  async resubmit(operationId: string): Promise<void> {
    if (!this.lock.tryAcquire()) return;
    this.busy.set(true);
    const previousBase = OpenAPI.BASE;
    const previousToken = OpenAPI.TOKEN;
    try {
      const [host, token] = await Promise.all([
        this.meta.get(AUTH_META_KEYS.host),
        this.meta.get(SYNC_META_KEYS.deviceToken),
      ]);
      if (!host || !token) throw new Error('Gerät zuerst in der Einrichtung verbinden');
      OpenAPI.BASE = host;
      OpenAPI.TOKEN = token;

      const sent = await this.bookings.getFrozenOperation(operationId);
      if (!sent) {
        // Fehlend oder nicht im Status `sending`: keine Wiederholung.
        this.message.set('Übertragung nicht gefunden oder nicht wiederholbar.');
        return;
      }

      const bootstrap = await SyncEndpointsService.syncBootstrap();
      const protocol = integer(bootstrap.protocolGeneration, 1);
      const oldProtocol = await this.meta.get(SYNC_META_KEYS.protocolGeneration);
      if (oldProtocol !== null && integer(oldProtocol, 1) !== protocol) {
        // Generationswechsel (Aufgabe 2.2): bookungsloser Eintrag vor
        // dem Throw (Dedup); die Operation bleibt eingefroren.
        await this.recordGenerationConflict({
          oldDbGeneration: await this.meta.get(SYNC_META_KEYS.bootstrapGeneration),
          oldProtocolGeneration: oldProtocol,
          dbGeneration: integer(bootstrap.dbGeneration, 1),
          protocolGeneration: protocol,
        });
        throw new Error('Datenbank- oder Protokollgeneration geändert. Geräteabstimmung erforderlich.');
      }

      const outcome = await this.sendOperation(sent, protocol, null);
      this.message.set(
        outcome === 'rejected'
          ? 'Der Host lehnt die übertragene Eingabe ab. Der Grund ist bei der Buchung sichtbar.'
          : outcome === 'conflict'
            ? 'Der Konflikt besteht fort. Die Übertragung bleibt eingefroren und gespeichert.'
            : 'Übertragung erfolgreich erneut eingereicht.',
      );
    } catch (error) {
      this.message.set(error instanceof ApiError
        ? error.status === 401
          ? 'Gerät nicht mehr verbunden. Einrichtung erneut ausführen; lokale Erfassung bleibt möglich.'
          : `Synchronisation fehlgeschlagen (${error.status})`
        : error instanceof TypeError
          ? 'Host nicht erreichbar. Eingaben bleiben für den nächsten Versuch gespeichert.'
          : error instanceof Error ? error.message : 'Synchronisation fehlgeschlagen');
    } finally {
      OpenAPI.BASE = previousBase;
      OpenAPI.TOKEN = previousToken;
      this.busy.set(false);
      this.lock.release();
      await this.refreshState();
    }
  }

  /**
   * Konfliktauflösung für nicht buktionsgebundene Einträge
   * (Schritt 10, Batch 3, Aufgabe 4): Facade auf
   * `SyncConflictsRepository.resolve` — idempotent, unbekannte Id ist
   * ein No-op. `revision_conflict` bleibt bis zur Geräteabstimmung
   * (Schritt 17) offen; die UI bietet dafür keinen Auflösungsweg.
   */
  async resolveConflict(conflictId: string): Promise<void> {
    await this.conflicts.resolve(conflictId, new Date());
  }

  /**
   * Generations-/Protokollwechsel als bookungslosen Konflikteintrag
   * festhalten (Schritt 10, Batch 3, Aufgabe 2.2). Dedup verhindert
   * Eintrags-Vervielfältigung bei wiederholten Läufen.
   */
  private async recordGenerationConflict(conflict: Record<string, unknown>): Promise<void> {
    await this.conflicts.record({
      bookingId: null,
      operationId: null,
      reason: 'generation_conflict',
      conflict,
      now: new Date(),
    });
  }

  /**
   * Senden einer (eingefrorenen) Outbox-Operation inkl. Quittungs-
   * prüfung (Schritt 10, Batch 3): gemeinsame Logik aus `sync()` —
   * auch `resubmit()` nutzt diese Methode (kein doppelter Sende-Code).
   *
   * - Erfolg (`accepted`/`already_processed` + Plausibilitätsprüfung
   *   wie bisher): `markConfirmed`; offene `payload_mismatch`-
   *   Konflikte dieser Operation werden aufgelöst.
   * - 409: Konflikteintrag (`payload_mismatch`, Dedup), Operation
   *   BLEIBT eingefroren (`sending`) — kein `markRejected`, kein
   *   Lauf-Abbruch (Vorklärung D2).
   * - 400: `markRejected` mit Host-Grund.
   * - Alles andere (inkl. unklarer ACK): Fehler propagiert — der
   *   Aufrufer entscheidet (Sync-Abbruch bzw. Meldung).
   *
   * `result` ist optional: `resubmit` zählt nicht in einen
   * Sync-Zähler (Vorklärung D3), nur der Rückgabewert trägt das
   * Ergebnis.
   */
  private async sendOperation(
    sent: QueuedSyncOperation,
    protocol: number,
    result: SyncResult | null,
  ): Promise<'accepted' | 'confirmed' | 'rejected' | 'conflict'> {
    try {
      const response = await SyncEndpointsService.syncPush({
        operationId: sent.operationId,
        type: sent.type,
        payload: JSON.parse(sent.payloadJson),
        payloadHash: sent.payloadHash,
        createdAtUtc: sent.createdAtUtc,
      });
      if (response.ack !== true || response.bookingId !== sent.bookingId ||
          !['accepted', 'already_processed'].includes(response.status) ||
          integer(response.protocolGeneration, 1) !== protocol) {
        throw new Error('Host hat die gesendete Eingabe nicht eindeutig bestätigt');
      }
      const revision = integer(response.revision, 1);
      await this.bookings.markConfirmed(sent.bookingId, sent.operationId, revision, sent.payloadHash, new Date());
      // Erfolgs-Einreichung: offene payload_mismatch-Konflikte dieser
      // Operation schließen (der Host hat den eingefrorenen Inhalt
      // inzwischen angenommen).
      await this.conflicts.resolveUnresolvedForOperation(sent.operationId, new Date());
      return response.status === 'accepted' ? 'accepted' : 'confirmed';
    } catch (error) {
      if (error instanceof ApiError && error.status === 409) {
        // Ein Konflikt kann eine bereits bestehende Hostbuchung
        // betreffen (Design D3/D5): Konflikteintrag festhalten
        // (Dedup hält die Liste bei wiederholten Läufen sauber), den
        // lokalen Nachweis NIEMALS als bearbeitbar/verwerfbar
        // freigeben — die Operation bleibt eingefroren (`sending`).
        const body = error.body as { error?: { code?: string; message?: string } } | undefined;
        await this.conflicts.record({
          bookingId: sent.bookingId,
          operationId: sent.operationId,
          reason: 'payload_mismatch',
          conflict: {
            httpStatus: 409,
            code: body?.error?.code ?? null,
            message: body?.error?.message || 'Hostbuchung widerspricht der lokalen Eingabe',
          },
          now: new Date(),
        });
        return 'conflict';
      }
      if (error instanceof ApiError && error.status === 400) {
        const body = error.body as { error?: { code?: string; message?: string } } | undefined;
        const reason = body?.error?.message || body?.error?.code || `Host lehnt Eingabe ab (${error.status})`;
        await this.bookings.markRejected(sent.operationId, reason, sent.payloadHash, new Date());
        return 'rejected';
      }
      throw error;
    } finally {
      void result; // Zähler führt der Aufrufer (result === null bei resubmit).
    }
  }

  private async applyBootstrap(response: BootstrapResponseDto): Promise<void> {
    const generation = integer(response.dbGeneration, 1);
    const protocol = integer(response.protocolGeneration, 1);
    const cursor = integer(response.cursor);
    if (![response.accounts, response.pools, response.categories, response.taxCategories].every(Array.isArray)) {
      throw new Error('Stammdaten-Antwort des Hosts ist unvollständig');
    }
    await this.db.executeSet([
      ...this.snapshots.buildReplaceSets({
        accounts: new Map(response.accounts.map(dto => [dto.id, dto])),
        pools: new Map(response.pools.map(dto => [dto.id, dto])),
        categories: new Map(response.categories.map(dto => [dto.id, dto])),
        taxCategories: new Map(response.taxCategories.map(dto => [dto.id, dto])),
      }, new Date().toISOString()),
      upsertMetaSet(SYNC_META_KEYS.cursor, String(cursor)),
      upsertMetaSet(SYNC_META_KEYS.bootstrapGeneration, String(generation)),
      upsertMetaSet(SYNC_META_KEYS.protocolGeneration, String(protocol)),
    ]);
  }

  private async pull(): Promise<void> {
    let cursor = integer((await this.meta.get(SYNC_META_KEYS.cursor)) ?? '0');
    for (;;) {
      const page = await SyncEndpointsService.syncGetChanges(cursor, 200);
      const end = integer(page.cursor);
      if (!Array.isArray(page.changes) || typeof page.complete !== 'boolean' || end < cursor) {
        throw new Error('Ungültige Änderungsantwort des Hosts');
      }
      let last = cursor;
      for (const change of page.changes) {
        const id = integer(change.id, 1);
        if (id <= last || id > end) throw new Error('Ungültige Änderungsreihenfolge des Hosts');
        last = id;
      }
      // Buchungs-Änderungen übernehmen (Schritt 10, Batch 3, Aufgabe 3,
      // Design D4): `markPulledBooking` markiert `base_revision` nur
      // vorwärts und hält den Überlagerungs-Konflikt atomar fest
      // (Dedup: mehrere Seiten mit derselben Buchung → ein Eintrag).
      // `'unknown'`/`'up-to-date'` sind No-Ops. Bewusste Scope-Grenze:
      // lokal unbekannte Buchungen werden NICHT heruntergeladen (kein
      // Download-Endpunkt in Schritt 10) — der Konfliktfall greift nur
      // für lokal bekannte Buchungen. Der Cursor-Pfad bleibt
      // unverändert (Abnahme 4): Abbruch schreibt den Cursor nicht fort.
      for (const change of page.changes) {
        if (change.entityType === 'booking') {
          await this.readBookings.markPulledBooking(
            change.entityId,
            integer(change.revision, 1),
            new Date(),
          );
        }
      }
      if (page.changes.some(change => ['account', 'pool', 'category', 'taxCategory'].includes(change.entityType))) {
        const bootstrap = await SyncEndpointsService.syncBootstrap();
        const oldGeneration = await this.meta.get(SYNC_META_KEYS.bootstrapGeneration);
        const oldProtocol = await this.meta.get(SYNC_META_KEYS.protocolGeneration);
        if (String(integer(bootstrap.dbGeneration, 1)) !== oldGeneration ||
            String(integer(bootstrap.protocolGeneration, 1)) !== oldProtocol) {
          // Generationswechsel im Pull (Schritt 10, Batch 3, Aufgabe 2.2):
          // bookungsloser Eintrag VOR dem Throw (Dedup); Throw bleibt.
          await this.recordGenerationConflict({
            oldDbGeneration: oldGeneration,
            oldProtocolGeneration: oldProtocol,
            dbGeneration: integer(bootstrap.dbGeneration, 1),
            protocolGeneration: integer(bootstrap.protocolGeneration, 1),
          });
          throw new Error('Datenbank- oder Protokollgeneration geändert. Geräteabstimmung erforderlich.');
        }
        await this.applyBootstrap(bootstrap);
        return;
      }
      if (page.complete) {
        await this.meta.set(SYNC_META_KEYS.cursor, String(end));
        return;
      }
      // Der Antwortcursor ist die obere Grenze, NICHT das Seitenende.
      // Erst nach vollständigem Pull lokal fortschreiben.
      if (last === cursor) throw new Error('Host liefert keine vollständige Änderungsseite');
      cursor = last;
    }
  }
}
