/**
 * Schritt 10, Batch 2 — Sync-Konflikte (Design D3) und
 * Überlagerungs-Markierung (Design D4) gegen ECHTE SQLite.
 *
 * wie `schema.spec.ts`/`sync-outbox.spec.ts` nutzt diese Datei den
 * Node-Kontext (`node:sqlite`, `DatabaseSync`), um die
 * `sync_conflicts`-Tabelle und die Schreibschutz-Semantik gegen echte
 * Constraints zu prüfen: Cascade beim Buchungs-Löschen, NULL-Buchung
 * (Herkunfts-/Generationskonflikte), FK-Verletzung bei fremder
 * Buchung, CAS-Auflösung (doppelte Auflösung ändert nichts) und die
 * Vorwärts-Markierung von `base_revision` (kein Zurückdrehen bei
 * älterer Server-Revision).
 */
// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  COUNT_UNRESOLVED_SYNC_CONFLICTS_BY_BOOKING,
  DELETE_BOOKING,
  INSERT_BOOKING,
  INSERT_OUTBOX,
  INSERT_SPLIT,
  INSERT_SYNC_CONFLICT,
  SCHEMA_STATEMENTS,
  SELECT_SYNC_CONFLICT_BY_ID,
  SELECT_SYNC_CONFLICTS_ALL,
  SELECT_SYNC_CONFLICTS_BY_BOOKING,
  UPDATE_BOOKING_BASE_REVISION,
  UPDATE_SYNC_CONFLICT_RESOLVED,
} from './statements';

/** Ein Set-Element (entspricht `SqlSet` aus statements.ts). */
interface TestSqlSet {
  statement: string;
  values?: unknown[];
}

/** Führt ein Set-Element aus und liefert die geänderte Zeilenzahl. */
function run(db: DatabaseSync, set: TestSqlSet): void {
  const values = (set.values ?? []) as (string | number | bigint | null)[];
  db.prepare(set.statement).run(...values);
}

/** Liest Zeilen eines Set-Elements. */
function all<T>(db: DatabaseSync, set: TestSqlSet): T[] {
  const values = (set.values ?? []) as (string | number | bigint | null)[];
  return db.prepare(set.statement).all(...values) as T[];
}

/** Zeilenzahl einer Tabelle (`table` ist Test-const). */
function count(db: DatabaseSync, table: string): number {
  const rows = db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).all() as {
    count: number;
  }[];
  return rows[0]?.count ?? 0;
}

/** Buchungszeile anlegen (Referenzbuchung für Konflikte/Splits). */
function insertBooking(db: DatabaseSync, bookingId: string): void {
  run(db, {
    statement: INSERT_BOOKING,
    values: [
      bookingId,
      '2026-11-01',
      'expense',
      'acc-1',
      1000,
      null,
      null,
      '2026-11-01T00:00:00.000Z',
    ],
  });
}

/** Konflikteintrag anlegen (Konstanten wie `SyncConflictsRepository`). */
function insertConflict(
  db: DatabaseSync,
  id: string,
  bookingId: string | null,
  createdAtUtc: string,
): void {
  run(db, {
    statement: INSERT_SYNC_CONFLICT,
    values: [
      id,
      bookingId,
      null,
      'payload_mismatch',
      JSON.stringify({ lokal: 'x', server: 'y' }),
      createdAtUtc,
      null,
    ],
  });
}

describe('Schritt 10 — Sync-Konflikte (echte SQLite via node:sqlite)', () => {
  let db: DatabaseSync;
  let tmpDir: string;

  const TS_A = '2026-11-10T10:00:00.000Z';
  const TS_B = '2026-11-11T10:00:00.000Z';
  const TS_C = '2026-11-12T10:00:00.000Z';

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'lario-conflicts-'));
    db = new DatabaseSync(join(tmpDir, 'test.db'));
    db.exec('PRAGMA foreign_keys = ON');
    for (const statement of SCHEMA_STATEMENTS) {
      run(db, { statement });
    }
  });

  afterEach(() => {
    db.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('Schema enthält sync_conflicts; zweites Init ist idempotent', () => {
    const tables = db
      .prepare('SELECT name FROM sqlite_master WHERE type = ? ORDER BY name')
      .all('table') as { name: string }[];
    expect(tables.map((t) => t.name)).toContain('sync_conflicts');

    // Zweite Initialisierung (App-Neustart) wirft nicht.
    for (const statement of SCHEMA_STATEMENTS) {
      run(db, { statement });
    }
  });

  it('Cascade: DELETE_BOOKING fällt die Konflikthistorie der Buchung', () => {
    insertBooking(db, 'bk-1');
    insertConflict(db, 'cf-1', 'bk-1', TS_A);
    insertConflict(db, 'cf-2', 'bk-1', TS_B);
    // Zweite Buchung mit eigenem Konflikt bleibt unberührt.
    insertBooking(db, 'bk-2');
    insertConflict(db, 'cf-3', 'bk-2', TS_C);

    db.prepare(DELETE_BOOKING).run('bk-1');

    expect(count(db, 'sync_conflicts')).toBe(1);
    const remaining = all<{ id: string }>(db, {
      statement: 'SELECT id FROM sync_conflicts',
    });
    expect(remaining.map((r) => r.id)).toEqual(['cf-3']);
  });

  it('NULL-Buchung: Herkunftskonflikt ohne Buchung ist erlaubt und sichtbar', () => {
    // Herkunfts-/Generationskonflikt: booking_id NULL (Design D3).
    insertConflict(db, 'cf-origin', null, TS_A);

    expect(count(db, 'sync_conflicts')).toBe(1);
    const rows = all<Record<string, unknown>>(db, {
      statement: SELECT_SYNC_CONFLICT_BY_ID,
      values: ['cf-origin'],
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]?.['booking_id']).toBeNull();

    // Nicht-buktionsgebundene Konflikte erscheinen nur in der Gesamtliste.
    expect(all(db, { statement: SELECT_SYNC_CONFLICTS_BY_BOOKING, values: ['bk-x'] })).toHaveLength(
      0,
    );
    expect(all(db, { statement: SELECT_SYNC_CONFLICTS_ALL })).toHaveLength(1);
  });

  it('FK-Verletzung: Konflikt auf fremde Buchung wirft', () => {
    expect(() => insertConflict(db, 'cf-ghost', 'bk-fehlend', TS_A)).toThrow();
  });

  it('Liste: neuestes zuerst, pro Buchung gefiltert, Round-Trip von conflict_json', () => {
    insertBooking(db, 'bk-1');
    insertBooking(db, 'bk-2');
    // Bewusst NICHT chronologisch eingefügt — die Liste sortiert.
    insertConflict(db, 'cf-late', 'bk-1', TS_C);
    insertConflict(db, 'cf-early', 'bk-1', TS_A);
    insertConflict(db, 'cf-other', 'bk-2', TS_B);

    const list = all<Record<string, unknown>>(db, {
      statement: SELECT_SYNC_CONFLICTS_BY_BOOKING,
      values: ['bk-1'],
    });
    expect(list.map((r) => r['id'])).toEqual(['cf-late', 'cf-early']);

    const allRows = all<Record<string, unknown>>(db, {
      statement: SELECT_SYNC_CONFLICTS_ALL,
    });
    expect(allRows.map((r) => r['id'])).toEqual(['cf-late', 'cf-other', 'cf-early']);

    // conflict_json bleibt exakt erhalten (Round-Trip).
    const json = allRows.find((r) => r['id'] === 'cf-late')?.['conflict_json'];
    expect(JSON.parse(String(json))).toEqual({ lokal: 'x', server: 'y' });
  });

  it('Zählung: nur ungelöste Konflikte zählen (resolved_at_utc IS NULL)', () => {
    insertBooking(db, 'bk-1');
    insertConflict(db, 'cf-1', 'bk-1', TS_A);
    insertConflict(db, 'cf-2', 'bk-1', TS_B);
    const counter = all<{ n: number }>(db, {
      statement: COUNT_UNRESOLVED_SYNC_CONFLICTS_BY_BOOKING,
      values: ['bk-1'],
    });
    expect(Number(counter[0]?.['n'])).toBe(2);

    // Ersten auflösen → 1 ungelöst.
    run(db, {
      statement: UPDATE_SYNC_CONFLICT_RESOLVED,
      values: [TS_C, 'cf-1'],
    });
    expect(
      Number(
        all<{ n: number }>(db, {
          statement: COUNT_UNRESOLVED_SYNC_CONFLICTS_BY_BOOKING,
          values: ['bk-1'],
        })[0]?.['n'],
      ),
    ).toBe(1);
  });

  it('Auflösung (CAS): doppelte Auflösung ändert nichts; Unbekanntes wirft nicht', () => {
    insertBooking(db, 'bk-1');
    insertConflict(db, 'cf-1', 'bk-1', TS_A);

    // Erste Auflösung: wirkt.
    run(db, { statement: UPDATE_SYNC_CONFLICT_RESOLVED, values: [TS_B, 'cf-1'] });
    const afterFirst = all<Record<string, unknown>>(db, {
      statement: SELECT_SYNC_CONFLICT_BY_ID,
      values: ['cf-1'],
    });
    expect(afterFirst[0]?.['resolved_at_utc']).toBe(TS_B);

    // Zweite Auflösung (anderer Zeitpunkt): CAS trifft 0 Zeilen —
    // der ursprüngliche Auflösungszeitpunkt bleibt stehen.
    run(db, { statement: UPDATE_SYNC_CONFLICT_RESOLVED, values: [TS_C, 'cf-1'] });
    const afterSecond = all<Record<string, unknown>>(db, {
      statement: SELECT_SYNC_CONFLICT_BY_ID,
      values: ['cf-1'],
    });
    expect(afterSecond[0]?.['resolved_at_utc']).toBe(TS_B);

    // Unbekannte Id: 0 Zeilen, kein Fehler.
    expect(() =>
      run(db, { statement: UPDATE_SYNC_CONFLICT_RESOLVED, values: [TS_C, 'cf-ghost'] }),
    ).not.toThrow();
  });

  it('Outbox-/Buchungs-Abhängigkeiten bleiben intakt: Konflikt ohne Outbox-Zeile möglich', () => {
    // Konflikte sind von der Outbox unabhängig (operation_id NULL);
    // ein Konflikt darf also auch ohne laufende Operation existieren.
    insertBooking(db, 'bk-1');
    insertConflict(db, 'cf-1', 'bk-1', TS_A);
    expect(count(db, 'outbox')).toBe(0);
    // Buchung + Split unverändert.
    run(db, {
      statement: INSERT_SPLIT,
      values: ['bk-1-s1', 'bk-1', 1000, 'pool-1', 'cat-1', null, null, null, null, null, null],
    });
    expect(count(db, 'bookings')).toBe(1);
    expect(count(db, 'splits')).toBe(1);
  });
});

describe('Schritt 10 — base_revision-Markierung übernommener Buchungen (Design D4)', () => {
  let db: DatabaseSync;
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'lario-overwrite-'));
    db = new DatabaseSync(join(tmpDir, 'test.db'));
    db.exec('PRAGMA foreign_keys = ON');
    for (const statement of SCHEMA_STATEMENTS) {
      run(db, { statement });
    }
  });

  afterEach(() => {
    db.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  function readBaseRevision(bookingId: string): number | null {
    const rows = all<Record<string, unknown>>(db, {
      statement: 'SELECT base_revision FROM bookings WHERE id = ?',
      values: [bookingId],
    });
    const value = rows[0]?.['base_revision'];
    return value === null || value === undefined ? null : Number(value);
  }

  it('übernommene Buchung: base_revision wird auf die Server-Revision gesetzt', () => {
    insertBooking(db, 'bk-1'); // Lokaleingabe: base_revision NULL.
    run(db, {
      statement: UPDATE_BOOKING_BASE_REVISION,
      values: [7, 'bk-1'],
    });
    expect(readBaseRevision('bk-1')).toBe(7);
  });

  it('Vorwärts-Markierung: Server-Revision nur setzen, wenn sie neuer ist', () => {
    // Simuliert die Vorabfrage aus `applyPulledOverwrite` auf echter
    // SQLite: Die Vorwärtsbedingung (lokal NULL oder älter) trifft.
    insertBooking(db, 'bk-1');
    expect(readBaseRevision('bk-1')).toBeNull();

    // Lokale Revision bekannt und NEUER als die Server-Revision →
    // Vorabfrage schlägt fehl (Markierung würde zurückdrehen).
    run(db, { statement: UPDATE_BOOKING_BASE_REVISION, values: [9, 'bk-1'] });
    const rows = all<Record<string, unknown>>(db, {
      statement:
        'SELECT base_revision FROM bookings WHERE id = ? AND (base_revision IS NULL OR base_revision < ?)',
      values: ['bk-1', 7],
    });
    expect(rows).toHaveLength(0); // Vorwärts-Markierung nicht fällig.
    expect(readBaseRevision('bk-1')).toBe(9); // unverändert.
  });

  it('Outbox-Zeile bleibt bei der Markierung unberührt', () => {
    insertBooking(db, 'bk-1');
    run(db, {
      statement: INSERT_OUTBOX,
      values: [
        'op-1',
        'dev-1',
        'expense',
        'bk-1',
        '{}',
        'h',
        null,
        'queued',
        '2026-11-01T00:00:00.000Z',
        '2026-11-01T00:00:00.000Z',
      ],
    });
    run(db, { statement: UPDATE_BOOKING_BASE_REVISION, values: [3, 'bk-1'] });
    const outbox = all<Record<string, unknown>>(db, {
      statement: 'SELECT status, payload_hash FROM outbox WHERE operation_id = ?',
      values: ['op-1'],
    });
    expect(outbox[0]?.['status']).toBe('queued');
    expect(outbox[0]?.['payload_hash']).toBe('h');
  });
});
