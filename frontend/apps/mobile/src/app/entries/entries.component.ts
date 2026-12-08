// Lokale Eingaben mit Übertragungsstatus und manuell gestarteter Synchronisation.
// Queued/rejected lassen sich korrigieren; sending bleibt bis zur expliziten
// Host-Bestätigung eingefroren, confirmed bleibt unveränderbar.
//
// Zoneless: asynchrone Zustände (Liste, Fehler) sind Signals;
// OnPush + Signale (Muster `entry.component.ts`).
import {
  ChangeDetectionStrategy,
  Component,
  inject,
  OnInit,
  signal,
} from '@angular/core';
import { Location } from '@angular/common';
import { RouterLink } from '@angular/router';
import {
  BookingsRepository,
  type LocalBookingListItem,
} from '../db/bookings.repository';
import { SnapshotRepository } from '../db/snapshot.repository';
import {
  SyncConflictsRepository,
  type SyncConflict,
  type SyncConflictReason,
} from '../db/sync-conflicts.repository';
import { formatCents } from '../amount';
import { SyncService } from '../sync/sync.service';

@Component({
  selector: 'app-entries',
  templateUrl: './entries.component.html',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [RouterLink],
})
export class EntriesComponent implements OnInit {
  // inject() statt Constructor-Parameter (ESLint prefer-inject).
  private readonly bookingsRepository = inject(BookingsRepository);
  private readonly snapshotRepository = inject(SnapshotRepository);
  private readonly location = inject(Location);
  readonly syncService = inject(SyncService);
  readonly syncLoadError = signal<string | null>(null);

  /** Liste (null = noch nicht geladen). */
  readonly items = signal<LocalBookingListItem[] | null>(null);
  /** Lade-Fehler („Liste konnte nicht geladen werden: …“). */
  readonly loadError = signal<string | null>(null);
  /**
   * Verwerfen-Hinweis der Detail-View (Router-State
   * `discardMessage`): „Buchung verworfen.“ — wird beim nächsten
   * Laden angezeigt und danach entfernt.
   */
  readonly notice = signal<string | null>(null);
  /** Kontonamen aus dem Snapshot (leeres Map ohne Snapshot). */
  readonly accountNames = signal<Map<string, string>>(new Map());
  /** Poolnamen aus dem Snapshot (leeres Map ohne Snapshot). */
  readonly poolNames = signal<Map<string, string>>(new Map());
  private readonly conflictsRepository = inject(SyncConflictsRepository);

  /**
   * Ungelöste Konflikteinträge (Schritt 10, Batch 3). `null` = noch
   * nicht geladen; leer = nichts zu zeigen (Sektion ausgeblendet).
   */
  readonly conflicts = signal<SyncConflict[] | null>(null);

  /** Anzeigename des Kontos (Name aus Snapshot, sonst die rohe ID). */
  accountLabel(accountId: string): string {
    return this.accountNames().get(accountId) ?? accountId;
  }

  /** Poolnamen durch „, “ verbunden; unbekannte IDs roh. */
  poolLabel(poolIds: string[]): string {
    return poolIds.map((id) => this.poolNames().get(id) ?? id).join(', ');
  }

  /** Betrag-Formatierung (Template-Zugriff). */
  formatAmount(cents: number): string {
    return formatCents(cents);
  }

  /** Deutscher Klartext-Grund des Konflikts (Batch 3). */
  conflictReasonLabel(reason: SyncConflictReason): string {
    return {
      payload_mismatch: 'Der Host hat den Inhalt dieser Übertragung abgelehnt',
      revision_conflict: 'Die Buchung wurde auf einem anderen Gerät geändert',
      origin_conflict: 'Hostwechsel zwischen Eingabe und Speicherung',
      generation_conflict: 'Datenbank- oder Protokollgeneration geändert',
    }[reason];
  }

  /**
   * Buchungsmarke: Name des Kontos, wenn im Snapshot auflösbar,
   * sonst rohe ID — bei nicht buktionsgebundenen Konflikten
   * „Ohne Bezug zu einer Buchung“.
   */
  conflictBookingLabel(conflict: SyncConflict): string {
    if (conflict.bookingId === null) return 'Ohne Bezug zu einer Buchung';
    return this.accountNames().get(conflict.bookingId) ?? conflict.bookingId;
  }

  /**
   * Detail aus `conflictJson` (Host-Meldung, falls vorhanden) —
   * defensiv: ungültiges JSON ergibt keinen Zusatz.
   */
  conflictDetail(conflict: SyncConflict): string | null {
    try {
      const parsed = JSON.parse(conflict.conflictJson) as unknown;
      if (typeof parsed === 'object' && parsed !== null && 'message' in parsed) {
        const message = (parsed as { message: unknown }).message;
        if (typeof message === 'string' && message.length > 0) return message;
      }
    } catch {
      // Ungültiges JSON: bewusst ignoriert (Anzeige bleibt generisch).
    }
    return null;
  }

  /** Zeitstempel des Eintrags als lokales Datum/Uhrzeit (de-DE). */
  conflictTimestamp(conflict: SyncConflict): string {
    return new Date(conflict.createdAtUtc).toLocaleString('de-DE', {
      dateStyle: 'medium',
      timeStyle: 'short',
    });
  }

  /** Lokaler Übertragungsstatus für die Eingabenansicht. */
  statusLabel(status: LocalBookingListItem['status']): string {
    return {
      queued: 'ausstehend',
      sending: 'Bestätigung ausstehend',
      confirmed: 'synchronisiert',
      rejected: 'abgelehnt',
      unknown: 'unbekannt',
    }[status];
  }

  ngOnInit(): void {
    // Verwerfen-Hinweis aus dem Router-State der Detail-View
    // (Navigation `router.navigate(['/eingaben'], { state: … })`).
    const state = this.location.getState() as {
      discardMessage?: string;
    } | null;
    if (state?.discardMessage) {
      this.notice.set(state.discardMessage);
    }
    void this.refresh();
  }

  /**
   * Lädt Liste und Namen neu. Die Liste wird nach `createdAtUtc`
   * aufsteigend, dann `bookingId` aufsteigend sortiert (P5).
   * Snapshot-Fehler sind unkritisch (die Liste funktioniert ohne
   * Namen — rohe IDs werden angezeigt).
   */
  async refresh(): Promise<void> {
    this.loadError.set(null);
    this.syncLoadError.set(null);
    const [listResult, snapshotResult, syncResult, conflictsResult] = await Promise.allSettled([
      this.bookingsRepository.listPending(),
      this.snapshotRepository.loadSnapshot(),
      this.syncService.refreshState(),
      this.conflictsRepository.listAll(),
    ]);
    if (conflictsResult.status === 'fulfilled') {
      // Nur ungelöste Einträge anzeigen (resolvedAtUtc === null).
      this.conflicts.set(
        conflictsResult.value.filter((conflict) => conflict.resolvedAtUtc === null),
      );
    }
    if (syncResult.status === 'rejected') {
      this.syncLoadError.set(`Synchronisationsstand konnte nicht geladen werden: ${describeError(syncResult.reason)}`);
    }
    if (listResult.status === 'fulfilled') {
      const items = [...listResult.value].sort(
        (a, b) =>
          a.createdAtUtc.localeCompare(b.createdAtUtc) ||
          a.bookingId.localeCompare(b.bookingId),
      );
      this.items.set(items);
    } else {
      this.loadError.set(
        `Liste konnte nicht geladen werden: ${describeError(listResult.reason)}`,
      );
    }
    if (snapshotResult.status === 'fulfilled' && snapshotResult.value !== null) {
      const accounts = new Map<string, string>();
      const pools = new Map<string, string>();
      for (const [id, account] of snapshotResult.value.accounts) {
        accounts.set(id, account.name);
      }
      for (const [id, pool] of snapshotResult.value.pools) {
        pools.set(id, pool.name);
      }
      this.accountNames.set(accounts);
      this.poolNames.set(pools);
    }
  }

  /** Synchronisiert manuell und liest danach die tatsächlich gespeicherten Status neu. */
  async synchronize(): Promise<void> {
    if (this.syncService.busy()) return;
    this.syncLoadError.set(null);
    try {
      await this.syncService.sync();
    } catch (error) {
      await this.refresh();
      this.syncLoadError.set(`Synchronisation fehlgeschlagen: ${describeError(error)}`);
      return;
    }
    await this.refresh();
  }

  /** Verwerfen-Hinweis entfernen (Button). */
  dismissNotice(): void {
    this.notice.set(null);
  }

  /**
   * Eingefrorene Übertragung erneut einreichen (Konflikt
   * `payload_mismatch` mit Operation). Danach wird neu geladen.
   */
  async resubmit(operationId: string): Promise<void> {
    if (this.syncService.busy()) return;
    try {
      await this.syncService.resubmit(operationId);
    } finally {
      await this.refresh();
    }
  }

  /**
   * Nicht buktionsgebundenen Konflikt als gesehen markieren
   * (Auflösung; `revision_conflict` bleibt bis zur Geräteabstimmung
   * offen und hat hier keinen Button).
   */
  async acknowledge(conflictId: string): Promise<void> {
    await this.conflictsRepository.resolve(conflictId, new Date());
    await this.refresh();
  }
}

function describeError(err: unknown): string {
  if (err instanceof Error) {
    return err.message;
  }
  return String(err);
}
