/**
 * Schritt 10, Batch 2 — Schreibschutz und Überlagerung mit echter
 * SQLite (`node:sqlite`).
 *
 * Der gemockte `@capacitor-community/sqlite`-Modul ist eine
 * `node:sqlite`-Backed-Implementierung des Plugin-Vertrags (Muster
 * `sync-outbox.spec.ts`): `beginTransaction`/`commitTransaction`/
 * `rollbackTransaction` steuern echte SQL-Transaktionen.
 *
 * Geprüft wird die Kette aus Schritt 10 (Design D3/D4) ENDE-zU-ENDE
 * über die Repositorys:
 * 1. Konflikt festhalten → Buchung wird schreibgesperrt
 *    (`BookingStateError('conflict_locked')` für update UND discard,
 *    Check und Write in derselben Schreibtransaktion),
 * 2. Auflösung → Buchung wieder editierbar,
 * 3. Übernommene Buchung: `base_revision` wird vorwärts markiert,
 *    niemals zurückgedreht — Outbox und lokale Daten bleiben intakt.
 */
// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { Injector } from '@angular/core';

import { BookingStateError, BookingsRepository } from './bookings.repository';
import { BookingsReadRepository } from './bookings-read.repository';
import { LocalDatabase } from './local-database';
import { MetaService } from './meta.service';
import { SnapshotRepository } from './snapshot.repository';
import { SyncConflictsRepository } from './sync-conflicts.repository';
import { OriginWriteLock } from '../sync/origin-write-lock';
import { type LocalExpenseInput } from './expense-payload';

vi.mock('@capacitor/core', () => ({
  Capacitor: { isNativePlatform: () => true },
}));

vi.mock('@capacitor-community/sqlite', () => {
  interface SetItem {
    statement: string;
    values?: unknown[];
  }
  return {
    CapacitorSQLite: {
      createConnection: async () => undefined,
      open: async () => undefined,
      executeSet: async (opts: { set?: SetItem[]; transaction?: boolean }) => {
        const sets = (opts.set ?? []).map((s) => ({
          statement: s.statement,
          values: (s.values ?? []) as (string | number | bigint | null)[],
        }));
        const runAll = () => {
          for (const s of sets) {
            sqlite.prepare(s.statement).run(...s.values);
          }
        };
        if (opts.transaction !== false) {
          sqlite.exec('BEGIN');
          try {
            runAll();
            sqlite.exec('COMMIT');
          } catch (error) {
            sqlite.exec('ROLLBACK');
            throw error;
          }
        } else {
          runAll();
        }
      },
      query: async (opts: { statement: string; values?: unknown[] }) => {
        const values = (opts.values ?? []) as (string | number | bigint | null)[];
        const rows = sqlite.prepare(opts.statement).all(...values) as Record<string, unknown>[];
        return { values: rows };
      },
      beginTransaction: async () => {
        sqlite.exec('BEGIN IMMEDIATE');
      },
      commitTransaction: async () => {
        sqlite.exec('COMMIT');
      },
      rollbackTransaction: async () => {
        try {
          sqlite.exec('ROLLBACK');
        } catch {
          // Defensiv: ohne aktive Transaktion no-op (Plugin-Vertrag).
        }
      },
      isTransactionActive: async () => ({ result: false }),
      run: async (opts: { statement: string; values?: unknown[] }) => {
        sqlite
          .prepare(opts.statement)
          .run(...((opts.values ?? []) as (string | number | bigint | null)[]));
        return { lastInsertRowId: 0, changes: 0 };
      },
    },
  };
});

/** Feste Uhr: 2026-11-02 10:00:00 (lokal). */
const FIXED_NOW = new Date(2026, 10, 2, 10, 0, 0);
const SNAPSHOT_ISO = '2026-10-26T12:00:00.000Z';

/** Beispiel-Ausgabe (10,00 EUR = 6,00 + 4,00), wie sync-outbox.spec. */
const SAMPLE_INPUT: LocalExpenseInput = {
  date: '2026-11-02',
  totalAmountCents: 1000,
  accountId: 'acc-1',
  note: null,
  splits: [
    {
      id: 'form-s1',
      amountCents: 600,
      poolId: 'pool-1',
      categoryId: 'cat-1',
      note: null,
      tax: null,
    },
    {
      id: 'form-s2',
      amountCents: 400,
      poolId: 'pool-2',
      categoryId: 'cat-2',
      note: null,
      tax: null,
    },
  ],
};

/** Variante (andere Beträge) für Update-Tests. */
const UPDATED_INPUT: LocalExpenseInput = {
  ...SAMPLE_INPUT,
  note: 'korrigiert',
  splits: [
    {
      id: 'form-s1',
      amountCents: 700,
      poolId: 'pool-1',
      categoryId: 'cat-1',
      note: null,
      tax: null,
    },
    {
      id: 'form-s2',
      amountCents: 300,
      poolId: 'pool-2',
      categoryId: 'cat-2',
      note: null,
      tax: null,
    },
  ],
};

let sqlite: DatabaseSync;
let sqliteDir: string;
let db: LocalDatabase;
let repo: BookingsRepository;
let readRepo: BookingsReadRepository;
let conflicts: SyncConflictsRepository;

async function loadStandardSnapshot(snapshotRepository: SnapshotRepository): Promise<void> {
  await snapshotRepository.replace(
    {
      accounts: new Map([
        [
          'acc-1',
          {
            id: 'acc-1',
            name: 'Giro',
            type: 'bank',
            isInterestBearing: false,
            status: 'active',
            baseRevision: 1,
          },
        ],
      ]),
      pools: new Map([
        ['pool-1', { id: 'pool-1', name: 'Flex', status: 'active', baseRevision: 1 }],
        ['pool-2', { id: 'pool-2', name: 'Raten', status: 'active', baseRevision: 1 }],
      ]),
      categories: new Map([
        [
          'cat-1',
          {
            id: 'cat-1',
            name: 'Essen',
            parentId: null,
            status: 'active',
            baseRevision: 1,
            taxPreset: null,
          },
        ],
        [
          'cat-2',
          {
            id: 'cat-2',
            name: 'Miete',
            parentId: null,
            status: 'active',
            baseRevision: 1,
            taxPreset: null,
          },
        ],
      ]),
      taxCategories: new Map([
        ['tax-1', { id: 'tax-1', name: 'USt', parentId: null, status: 'active', baseRevision: 1 }],
      ]),
    },
    SNAPSHOT_ISO,
  );
}

/** `base_revision` der Buchung direkt aus der echten Datenbank lesen. */
async function baseRevision(bookingId: string): Promise<number | null> {
  const rows = await db.query<Record<string, unknown>>(
    'SELECT base_revision FROM bookings WHERE id = ?',
    [bookingId],
  );
  if (rows.length === 0) {
    return null;
  }
  const value = rows[0]['base_revision'];
  return value === null || value === undefined ? null : Number(value);
}

describe('Schritt 10: Schreibschutz + Überlagerung (echte SQLite)', () => {
  beforeEach(async () => {
    sqliteDir = mkdtempSync(join(tmpdir(), 'lario-conflict-lock-'));
    sqlite = new DatabaseSync(join(sqliteDir, 'test.db'));
    const injector = Injector.create({
      providers: [
        LocalDatabase,
        MetaService,
        SnapshotRepository,
        BookingsRepository,
        BookingsReadRepository,
        SyncConflictsRepository,
        OriginWriteLock,
      ],
    });
    db = injector.get(LocalDatabase);
    await db.init();
    await loadStandardSnapshot(injector.get(SnapshotRepository));
    repo = injector.get(BookingsRepository);
    readRepo = injector.get(BookingsReadRepository);
    conflicts = injector.get(SyncConflictsRepository);
  });

  afterEach(() => {
    sqlite.close();
    rmSync(sqliteDir, { recursive: true, force: true });
  });

  it('ungelöster Konflikt sperrt update und discard (conflict_locked)', async () => {
    const { bookingId } = await repo.save(SAMPLE_INPUT, FIXED_NOW);

    await conflicts.record({
      bookingId,
      operationId: null,
      reason: 'payload_mismatch',
      conflict: { lokal: 'x', server: 'y' },
      now: FIXED_NOW,
    });

    // update GESperrt: BookingStateError, Buchung/Outbox unverändert.
    await expect(repo.update(bookingId, UPDATED_INPUT, FIXED_NOW)).rejects.toMatchObject({
      name: 'BookingStateError',
      reason: 'conflict_locked',
    });
    // discard Gesperrt (derselbe Ladepfad).
    await expect(repo.discard(bookingId)).rejects.toMatchObject({
      name: 'BookingStateError',
      reason: 'conflict_locked',
    });

    // Daten bleiben erhalten (kein Verwerfen, kein Überschreiben):
    expect(await baseRevision(bookingId)).toBeNull();
    const bookings = await db.query<Record<string, unknown>>(
      'SELECT COUNT(*) AS n FROM bookings',
      [],
    );
    expect(Number(bookings[0]['n'])).toBe(1);
  });

  it('Nach Auflösung ist die Buchung wieder editierbar', async () => {
    const { bookingId } = await repo.save(SAMPLE_INPUT, FIXED_NOW);
    const conflictId = await conflicts.record({
      bookingId,
      operationId: null,
      reason: 'revision_conflict',
      conflict: { lokaleBase: null, serverRevision: 3 },
      now: FIXED_NOW,
    });

    // Sperre wirkt.
    await expect(repo.update(bookingId, UPDATED_INPUT, FIXED_NOW)).rejects.toMatchObject({
      reason: 'conflict_locked',
    });

    // Auflösen → update wieder möglich.
    expect(await conflicts.resolve(conflictId, FIXED_NOW)).toBe(true);
    expect(await readRepo.hasUnresolvedConflict(bookingId)).toBe(false);

    await repo.update(bookingId, UPDATED_INPUT, FIXED_NOW);
    const detail = await readRepo.loadWithSplits(bookingId);
    expect(detail?.note).toBe('korrigiert');
    expect(detail?.splits).toHaveLength(2);
  });

  it('nicht buktionsgebundener Konflikt sperrt keine Buchung', async () => {
    const { bookingId } = await repo.save(SAMPLE_INPUT, FIXED_NOW);

    // Herkunftskonflikt (booking_id NULL) — gilt der gesamten Anlage,
    // nicht dieser Buchung.
    await conflicts.record({
      bookingId: null,
      operationId: null,
      reason: 'origin_conflict',
      conflict: { host: 'anderer' },
      now: FIXED_NOW,
    });

    expect(await readRepo.hasUnresolvedConflict(bookingId)).toBe(false);
    await repo.update(bookingId, UPDATED_INPUT, FIXED_NOW); // wirft nicht
  });

  it('Übernommene Buchung: base_revision vorwärts markieren, nie zurückdrehen', async () => {
    const { bookingId } = await repo.save(SAMPLE_INPUT, FIXED_NOW);

    // Pull übernimmt: Server-Revision 7 → Markierung.
    expect(await readRepo.applyPulledOverwrite(bookingId, 7)).toBe(true);
    expect(await baseRevision(bookingId)).toBe(7);

    // Späterer Pull mit ÄLTERER Revision (5): kein Zurückdrehen.
    expect(await readRepo.applyPulledOverwrite(bookingId, 5)).toBe(false);
    expect(await baseRevision(bookingId)).toBe(7);

    // Pull mit NEUERER Revision (9): Markierung zieht nach.
    expect(await readRepo.applyPulledOverwrite(bookingId, 9)).toBe(true);
    expect(await baseRevision(bookingId)).toBe(9);

    // Unbekannte Id: nichts zu markieren.
    expect(await readRepo.applyPulledOverwrite('bk-fehlend', 9)).toBe(false);

    // Lokale Eingabe bleibt unangetastet (Note + Splits + Outbox).
    const detail = await readRepo.loadWithSplits(bookingId);
    expect(detail?.note).toBeNull();
    expect(detail?.splits).toHaveLength(2);
    const outbox = await db.query<Record<string, unknown>>(
      'SELECT COUNT(*) AS n FROM outbox WHERE booking_id = ?',
      [bookingId],
    );
    expect(Number(outbox[0]['n'])).toBe(1);
  });

  it('Liste und Einzelbuchung spiegeln den Zustand wider (UI-Lesepfad)', async () => {
    const { bookingId } = await repo.save(SAMPLE_INPUT, FIXED_NOW);
    await conflicts.record({
      bookingId,
      operationId: null,
      reason: 'payload_mismatch',
      conflict: {},
      now: FIXED_NOW,
    });

    const list = await readRepo.list();
    expect(list.map((item) => item.bookingId)).toContain(bookingId);

    const detail = await readRepo.loadWithSplits(bookingId);
    expect(detail?.bookingId).toBe(bookingId);
    expect(detail?.totalAmountCents).toBe(1000);

    // Fehlende Buchung → null (kein Throw).
    expect(await readRepo.loadWithSplits('bk-fehlend')).toBeNull();
  });

  it('Konfliktauflösung ist idempotent (zweites resolve: false, Zeitpunkt bleibt)', async () => {
    const { bookingId } = await repo.save(SAMPLE_INPUT, FIXED_NOW);
    const conflictId = await conflicts.record({
      bookingId,
      operationId: null,
      reason: 'payload_mismatch',
      conflict: {},
      now: FIXED_NOW,
    });

    const later = new Date(2026, 10, 3, 10, 0, 0);
    expect(await conflicts.resolve(conflictId, later)).toBe(true);
    // Zweite Auflösung (späterer Zeitpunkt): false, Zeitpunkt bleibt.
    expect(await conflicts.resolve(conflictId, new Date(2026, 10, 4, 10, 0, 0))).toBe(false);

    const rows = await db.query<Record<string, unknown>>(
      'SELECT resolved_at_utc FROM sync_conflicts WHERE id = ?',
      [conflictId],
    );
    expect(String(rows[0]['resolved_at_utc'])).toBe(later.toISOString());

    // Unbekannte Id: false, kein Throw.
    expect(await conflicts.resolve('cf-fehler', FIXED_NOW)).toBe(false);
  });
});
