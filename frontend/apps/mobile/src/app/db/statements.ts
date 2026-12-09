/**
 * SQL-Statements der lokalen SQLite-Speicherschicht (Schritt 8, Design D2).
 *
 * Nur SQL — keine Logik und keine Validierung. Das Batch-A-Schema
 * (Masterdaten + Buchungen + Outbox + Entwürfe + Meta) wird von
 * `LocalDatabase.init()` in EINEM `executeSet`-Batch ausgeführt, der
 * explizit transaktional läuft (transaction: true) — atomar oder gar
 * nichts. Das FK-Pragma (D2a) läuft in einem eigenen, NICHT
 * transaktionalen Batch davor: `PRAGMA foreign_keys = ON` wäre in der
 * Schema-Transaktion wirkungslos (SQLite-Semantik).
 *
 * Alle CREATE-Statements sind `IF NOT EXISTS` — die Initialisierung ist
 * dadurch idempotent und Neustart-sicher.
 *
 * An der Plugin-Grenze trägt JEDES Set-Element ein `values`-Array
 * (Review-Befund P1: Android 8.1.1 liest `values` zwingend) —
 * `LocalDatabase` normalisiert das; interne `SqlSet`-Elemente dürfen
 * `values` weglassen.
 */

/** Einzelnes Set-Element für `executeSet` (Plugin-Typ: `values` optional). */
export interface SqlSet {
  statement: string;
  values?: unknown[];
}

/**
 * Komplettes Batch-A-Schema: alle Tabellen exakt mit den Spalten aus
 * Design D2. `splits.booking_id` und `outbox.booking_id` referenzieren
 * `bookings(id)` mit ON DELETE CASCADE — wirksam nur, weil `init()`
 * zusätzlich `PRAGMA foreign_keys = ON` setzt (Design D2a).
 */
export const SCHEMA_STATEMENTS: string[] = [
  `CREATE TABLE IF NOT EXISTS meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );`,
  `CREATE TABLE IF NOT EXISTS accounts (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    type TEXT NOT NULL,
    is_interest_bearing INTEGER NOT NULL,
    status TEXT NOT NULL,
    base_revision INTEGER NOT NULL
  );`,
  `CREATE TABLE IF NOT EXISTS pools (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    status TEXT NOT NULL,
    base_revision INTEGER NOT NULL
  );`,
  `CREATE TABLE IF NOT EXISTS categories (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    parent_id TEXT,
    status TEXT NOT NULL,
    base_revision INTEGER NOT NULL,
    tax_preset_json TEXT
  );`,
  `CREATE TABLE IF NOT EXISTS tax_categories (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    parent_id TEXT,
    status TEXT NOT NULL,
    base_revision INTEGER NOT NULL
  );`,
  `CREATE TABLE IF NOT EXISTS bookings (
    id TEXT PRIMARY KEY,
    date TEXT NOT NULL,
    type TEXT NOT NULL,
    account_id TEXT NOT NULL,
    total_amount_cents INTEGER NOT NULL,
    note TEXT,
    base_revision INTEGER,
    created_at_utc TEXT NOT NULL
  );`,
  `CREATE TABLE IF NOT EXISTS splits (
    id TEXT PRIMARY KEY,
    booking_id TEXT NOT NULL REFERENCES bookings(id) ON DELETE CASCADE,
    amount_cents INTEGER NOT NULL,
    pool_id TEXT NOT NULL,
    category_id TEXT NOT NULL,
    note TEXT,
    tax_relevant INTEGER,
    tax_category_id TEXT,
    tax_category_name TEXT,
    marked_amount_cents INTEGER,
    tax_note TEXT
  );`,
  `CREATE TABLE IF NOT EXISTS outbox (
    operation_id TEXT PRIMARY KEY,
    device_id TEXT NOT NULL,
    type TEXT NOT NULL,
    booking_id TEXT NOT NULL REFERENCES bookings(id) ON DELETE CASCADE,
    payload TEXT NOT NULL,
    payload_hash TEXT NOT NULL,
    expected_base_revision INTEGER,
    status TEXT NOT NULL,
    status_reason TEXT,
    created_at_utc TEXT NOT NULL,
    updated_at_utc TEXT NOT NULL
  );`,
  `CREATE TABLE IF NOT EXISTS drafts (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    data TEXT NOT NULL,
    created_at_utc TEXT NOT NULL,
    updated_at_utc TEXT NOT NULL
  );`,
  // Schritt 10 (Design D3): Konfliktereignisse der Synchronisation —
  // ein Eintrag pro Ereignis (Host-Ablehnung, Überlagerung, Herkunfts-/
  // Generationswechsel). `booking_id` ist NULLBAR (Herkunfts-/Generations-
  // konflikte können buktionslos sein); `ON DELETE CASCADE` — mit der
  // Buchung fällt ihre Konflikthistorie (Abort verwirft sie bewusst).
  // `operation_id` trägt KEINE FK: die Outbox-Zeile kann verworfen
  // sein, der Konflikt bleibt bis zur Auflösung sichtbar (Kontext
  // steckt in `conflict_json`).
  `CREATE TABLE IF NOT EXISTS sync_conflicts (
    id TEXT PRIMARY KEY,
    booking_id TEXT REFERENCES bookings(id) ON DELETE CASCADE,
    operation_id TEXT,
    reason TEXT NOT NULL,
    conflict_json TEXT NOT NULL,
    created_at_utc TEXT NOT NULL,
    resolved_at_utc TEXT
  );`,
];

/** Meta-Wert setzen; bei bestehendem Key wird der Wert ersetzt (Upsert). */
export function upsertMetaSet(key: string, value: string): SqlSet {
  return {
    statement:
      'INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    values: [key, value],
  };
}

/** Meta-Wert löschen (wirkt nichts, wenn der Key fehlt). */
export function deleteMetaSet(key: string): SqlSet {
  return {
    statement: 'DELETE FROM meta WHERE key = ?',
    values: [key],
  };
}

/** Meta-Wert auswählen (eine Zeile mit Spalte `value`, oder leeres Ergebnis). */
export function selectMetaSet(key: string): SqlSet {
  return {
    statement: 'SELECT value FROM meta WHERE key = ?',
    values: [key],
  };
}

// Batch B — Buchungen, Splits, Outbox, Entwürfe (Design D2/D4/D7)

/** Neue lokale Buchung (Design D2: `base_revision` lokal null). */
export const INSERT_BOOKING =
  'INSERT INTO bookings (id, date, type, account_id, total_amount_cents, note, base_revision, created_at_utc) VALUES (?, ?, ?, ?, ?, ?, ?, ?)';

/** Fachdaten einer Buchung ersetzen (Splits getrennt, Outbox getrennt). */
export const UPDATE_BOOKING =
  'UPDATE bookings SET date = ?, total_amount_cents = ?, account_id = ?, note = ? WHERE id = ?';

/** Buchung löschen (Splits und Outbox-Zeilen fallen immer mit der Buchung — ON DELETE CASCADE; der Fake modelliert beide Cascades immer, unabhängig vom FK-Status). */
export const DELETE_BOOKING = 'DELETE FROM bookings WHERE id = ?';

/** Split an eine Buchung anhängen (`ON DELETE CASCADE` zu bookings). */
export const INSERT_SPLIT =
  'INSERT INTO splits (id, booking_id, amount_cents, pool_id, category_id, note, tax_relevant, tax_category_id, tax_category_name, marked_amount_cents, tax_note) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)';

/** Alle Splits einer Buchung löschen (vor UPDATE/DELETE der Buchung). */
export const DELETE_SPLITS = 'DELETE FROM splits WHERE booking_id = ?';

/** Eingaben-Liste mit Outbox-Status (keine Outbox-Zeile → null)
 * und Pool-Liste (Batch E, P5):
 * - `pool_ids`: kommagetrennte, deduplizierte Pool-IDs (Nur-Anzeige;
 *   Reihenfolge nicht garantiert — `GROUP_CONCAT(DISTINCT …)` ohne
 *   Reihenhaltungs-Garantie). EIN-argumentige Form (Standard-Trenner
 *   „,“): die Zwei-Argument-Form mit DISTINCT braucht SQLite ≥ 3.44
 *   und ist auf älteren Android-Geräten nicht verfügbar.
 * - Sortierung: createdAtUtc aufsteigend (neueste unten), dann bookingId.
 */
export const SELECT_BOOKING_LIST =
  'SELECT b.id, b.date, b.total_amount_cents, b.account_id, b.note, b.created_at_utc, o.status AS outbox_status, o.status_reason AS outbox_reason, (SELECT GROUP_CONCAT(DISTINCT s2.pool_id) FROM splits s2 WHERE s2.booking_id = b.id) AS pool_ids FROM bookings b LEFT JOIN outbox o ON o.booking_id = b.id ORDER BY b.created_at_utc ASC, b.id ASC';

/** Buchung laden (alle Spalten). */
export const SELECT_BOOKING_BY_ID =
  'SELECT id, date, type, account_id, total_amount_cents, note, base_revision, created_at_utc FROM bookings WHERE id = ?';

/** Splits einer Buchung in Positionsreihenfolge (id-Präfix codiert die Position). */
export const SELECT_SPLITS_BY_BOOKING =
  'SELECT id, amount_cents, pool_id, category_id, note, tax_relevant, tax_category_id, tax_category_name, marked_amount_cents, tax_note FROM splits WHERE booking_id = ? ORDER BY id';

/** Neue Outbox-Zeile (Design D4: status `queued`, `expected_base_revision` null). */
export const INSERT_OUTBOX =
  'INSERT INTO outbox (operation_id, device_id, type, booking_id, payload, payload_hash, expected_base_revision, status, created_at_utc, updated_at_utc) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)';

/** Outbox-Zeile einer Buchung (operation_id + status + Ablehnungsgrund). */
export const SELECT_OUTBOX_BY_BOOKING =
  'SELECT operation_id, status, status_reason FROM outbox WHERE booking_id = ?';

/**
 * Payload+Hash einer änderbaren Outbox-Zeile ersetzen (sonst 0 Zeilen).
 * Schritt 9 (Design D7): `queued` UND `rejected` sind änderbar — die
 * Korrektur nach Ablehnung setzt den Status zurück auf `queued` und
 * leert den Ablehnungsgrund; `confirmed` bleibt gesperrt.
 * Values: `[payload, hash, 'queued', nowIso, operationId, 'queued', 'rejected']`.
 */
export const UPDATE_OUTBOX_PAYLOAD =
  'UPDATE outbox SET payload = ?, payload_hash = ?, status = ?, status_reason = NULL, updated_at_utc = ? WHERE operation_id = ? AND status IN (?, ?)';

/** Outbox-Zeile löschen (wirkt nichts, wenn sie fehlt). */
export const DELETE_OUTBOX = 'DELETE FROM outbox WHERE operation_id = ?';

// ---------- Sync (Schritt 9, Batch B) ----------

/**
 * Outbox-Zeilen im Sendezustand, in der Sende-Reihenfolge (Design D5/D6):
 * `created_at_utc` aufsteigend, dann `operation_id` aufsteigend.
 * Values: `['queued']`.
 */
export const SELECT_OUTBOX_QUEUED =
  'SELECT operation_id, device_id, type, booking_id, payload, payload_hash, expected_base_revision, created_at_utc FROM outbox WHERE status = ? ORDER BY created_at_utc ASC, operation_id ASC';

/** Anzahl queued Outbox-Zeilen. Values: `['queued']`. */
export const COUNT_OUTBOX_QUEUED = 'SELECT COUNT(*) AS n FROM outbox WHERE status = ?';

/**
 * Komplette Outbox-Zeile nach Operation-ID (CAS-Vorabfrage, Review-
 * Befund P1, Batch B): Status und Hash des gespeicherten Inhalts
 * lesen, um Quittung/Ablehnung an den tatsächlich gesendeten Inhalt
 * zu binden.
 */
export const SELECT_OUTBOX_BY_OPERATION =
  'SELECT operation_id, device_id, type, booking_id, payload, payload_hash, expected_base_revision, status, status_reason, created_at_utc FROM outbox WHERE operation_id = ?';

/**
 * Outbox-Zeilen in sendbarem Zustand, in der Sende-Reihenfolge:
 * `queued` UND `sending`. `sending` deckt unklare Übertragungen ab
 * (z. B. App-Abbruch/Neustart mitten in der Sendung): Das erneute
 * Senden mit derselben ID und demselben Inhalt ist auf dem Host
 * idempotent (Design D5). Values: `['queued', 'sending']`.
 */
export const SELECT_OUTBOX_SYNCABLE =
  'SELECT operation_id, device_id, type, booking_id, payload, payload_hash, expected_base_revision, created_at_utc FROM outbox WHERE status IN (?, ?) ORDER BY created_at_utc ASC, operation_id ASC';

/**
 * Atomare Send-Reservierung (Review-Befund P1, Batch B): `queued` →
 * `sending`. Ab diesem Punkt ist das Payload eingefroren: `update`/
 * `discard` verweigern `sending`, und Wiederholungen senden exakt den
 * reservierten Inhalt. Values: `['sending', nowIso, operationId, 'queued']`.
 */
export const UPDATE_OUTBOX_SENDING =
  'UPDATE outbox SET status = ?, updated_at_utc = ? WHERE operation_id = ? AND status = ?';

/**
 * Quittung nach explizitem `ack` des Hosts (Design D6/D7, Review-
 * Befund P1): Status `confirmed` + erwartete Basisrevision aus der
 * Push-Antwort. CAS auf `sending` UND den Hash des tatsächlich
 * gesendeten Payloads — die Quittung ist an den gesendeten Inhalt
 * gebunden. Values:
 * `['confirmed', baseRevision, nowIso, operationId, 'sending', sentPayloadHash]`.
 */
export const UPDATE_OUTBOX_CONFIRMED =
  'UPDATE outbox SET status = ?, expected_base_revision = ?, updated_at_utc = ? WHERE operation_id = ? AND status = ? AND payload_hash = ?';

/**
 * Ablehnung durch den Host (400/409, Design D7, Review-Befund P1):
 * Status `rejected` + Grund (UI-Meldung, keine Finanzdaten). Nur aus
 * `sending` mit dem Hash des tatsächlich gesendeten Payloads —
 * `confirmed` geht nie zurück auf `rejected`.
 * Values:
 * `['rejected', reason, nowIso, operationId, 'sending', sentPayloadHash]`.
 */
export const UPDATE_OUTBOX_REJECTED =
  'UPDATE outbox SET status = ?, status_reason = ?, updated_at_utc = ? WHERE operation_id = ? AND status = ? AND payload_hash = ?';

// ---------- Sync-Konflikte (Schritt 10, Design D3) ----------

/**
 * Konflikteintrag anlegen (Schritt 10, Design D3): ein Eintrag pro
 * Konfliktereignis. `booking_id`/`operation_id` dürfen NULL sein
 * (Herkunfts-/Generationskonflikte sind nicht buktionsgebunden).
 * Values:
 * `[id, bookingId, operationId, reason, conflictJson, createdAtUtc, null]`.
 */
export const INSERT_SYNC_CONFLICT =
  'INSERT INTO sync_conflicts (id, booking_id, operation_id, reason, conflict_json, created_at_utc, resolved_at_utc) VALUES (?, ?, ?, ?, ?, ?, ?)';

/**
 * Konflikteintrag nach Id laden (Vorabfrage des Auflösungs-CAS in
 * `SyncConflictsRepository.resolve` — Vorabfrage und CAS-Statement
 * laufen in derselben Schreibtransaktion).
 */
export const SELECT_SYNC_CONFLICT_BY_ID =
  'SELECT id, booking_id, operation_id, reason, conflict_json, created_at_utc, resolved_at_utc FROM sync_conflicts WHERE id = ?';

/**
 * Konflikteinträge einer Buchung, neuestes zuerst
 * (`created_at_utc` absteigend, dann `id` absteigend — deterministische
 * Reihenfolge bei gleichem Zeitstempel).
 */
export const SELECT_SYNC_CONFLICTS_BY_BOOKING =
  'SELECT id, booking_id, operation_id, reason, conflict_json, created_at_utc, resolved_at_utc FROM sync_conflicts WHERE booking_id = ? ORDER BY created_at_utc DESC, id DESC';

/** Alle Konflikteinträge, neuestes zuerst (UI-Liste, Schritt 10 Batch 3). */
export const SELECT_SYNC_CONFLICTS_ALL =
  'SELECT id, booking_id, operation_id, reason, conflict_json, created_at_utc, resolved_at_utc FROM sync_conflicts ORDER BY created_at_utc DESC, id DESC';

/**
 * Dedup-Vorabfrage (Schritt 10, Batch 3): offener (ungelöster)
 * Konflikteintrag derselben Buchung mit demselben Grund. Vorhanden
 * → `SyncConflictsRepository.record` liefert dessen Id zurück, statt
 * einen neuen Eintrag anzulegen (wiederholte Sync-Läufe erzeugen nicht
 * jeden Lauf einen neuen Eintrag). Vorabfrage und INSERT laufen in
 * derselben Schreibtransaktion (kein Check-then-Write-Fenster).
 */
export const SELECT_UNRESOLVED_SYNC_CONFLICT_BY_BOOKING_REASON =
  'SELECT id FROM sync_conflicts WHERE booking_id = ? AND reason = ? AND resolved_at_utc IS NULL LIMIT 1';

/**
 * Dedup-Vorabfrage für nicht buktionsgebundene Konflikte
 * (Schritt 10, Batch 3): offener Eintrag mit demselben Grund UND
 * derselben Operation (NULL-sicher über `IS ?` — das SQLite-Äquivalent
 * zu `= ?`, das bei NULL nie träfe). Vorhanden → Id zurückgeben,
 * kein neuer Eintrag. Vorabfrage und INSERT laufen in derselben
 * Schreibtransaktion.
 */
export const SELECT_UNRESOLVED_SYNC_CONFLICT_BY_REASON_OPERATION =
  'SELECT id FROM sync_conflicts WHERE booking_id IS NULL AND operation_id IS ? AND reason = ? AND resolved_at_utc IS NULL LIMIT 1';

/**
 * Anzahl UNGELÖSTER Konflikteinträge einer Buchung
 * (`resolved_at_utc IS NULL`) — Schreibschutz-Prüfung in
 * `BookingsRepository.loadEditable` (Check und Write laufen in
 * derselben Schreibtransaktion).
 */
export const COUNT_UNRESOLVED_SYNC_CONFLICTS_BY_BOOKING =
  'SELECT COUNT(*) AS n FROM sync_conflicts WHERE booking_id = ? AND resolved_at_utc IS NULL';

/**
 * Konflikteintrag als aufgelöst markieren (CAS auf
 * `resolved_at_utc IS NULL`): bereits gelöste Einträge bleiben
 * unverändert (0 Zeilen ist kein Fehler).
 * Values: `[nowIso, conflictId]`.
 */
export const UPDATE_SYNC_CONFLICT_RESOLVED =
  'UPDATE sync_conflicts SET resolved_at_utc = ? WHERE id = ? AND resolved_at_utc IS NULL';

/** Fachrevision der Buchung aus der Push-Antwort (Design D6). */
export const UPDATE_BOOKING_BASE_REVISION = 'UPDATE bookings SET base_revision = ? WHERE id = ?';

/** Entwurf anlegen oder ersetzen (created_at_utc bleibt bei bestehendem Entwurf erhalten). */
export const UPSERT_DRAFT =
  'INSERT INTO drafts (id, name, data, created_at_utc, updated_at_utc) VALUES (?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET name = excluded.name, data = excluded.data, updated_at_utc = excluded.updated_at_utc';

/** Entwurf laden. */
export const SELECT_DRAFT_BY_ID =
  'SELECT id, name, data, created_at_utc, updated_at_utc FROM drafts WHERE id = ?';

/** Alle Entwürfe, zuletzt aktualisierte zuerst. */
export const SELECT_DRAFTS =
  'SELECT id, name, data, created_at_utc, updated_at_utc FROM drafts ORDER BY updated_at_utc DESC, id DESC';

/** Entwurf löschen (wirkt nichts, wenn er fehlt). */
export const DELETE_DRAFT = 'DELETE FROM drafts WHERE id = ?';

// Batch C — Stammdaten-Snapshot (Design D3)

/** Alle Konten des Snapshots löschen (vor neuem Replace). */
export const DELETE_SNAPSHOT_ACCOUNTS = 'DELETE FROM accounts';
/** Alle Pools des Snapshots löschen (vor neuem Replace). */
export const DELETE_SNAPSHOT_POOLS = 'DELETE FROM pools';
/** Alle Kategorien des Snapshots löschen (vor neuem Replace). */
export const DELETE_SNAPSHOT_CATEGORIES = 'DELETE FROM categories';
/** Alle Steuerkategorien des Snapshots löschen (vor neuem Replace). */
export const DELETE_SNAPSHOT_TAX_CATEGORIES = 'DELETE FROM tax_categories';

/** Konto in den Snapshot schreiben. */
export const INSERT_SNAPSHOT_ACCOUNT =
  'INSERT INTO accounts (id, name, type, is_interest_bearing, status, base_revision) VALUES (?, ?, ?, ?, ?, ?)';
/** Pool in den Snapshot schreiben. */
export const INSERT_SNAPSHOT_POOL =
  'INSERT INTO pools (id, name, status, base_revision) VALUES (?, ?, ?, ?)';
/** Kategorie in den Snapshot schreiben (`tax_preset_json` NULL oder JSON). */
export const INSERT_SNAPSHOT_CATEGORY =
  'INSERT INTO categories (id, name, parent_id, status, base_revision, tax_preset_json) VALUES (?, ?, ?, ?, ?, ?)';
/** Steuerkategorie in den Snapshot schreiben. */
export const INSERT_SNAPSHOT_TAX_CATEGORY =
  'INSERT INTO tax_categories (id, name, parent_id, status, base_revision) VALUES (?, ?, ?, ?, ?)';

/** Alle Snapshot-Konten (vollständige Zeilen). */
export const SELECT_SNAPSHOT_ACCOUNTS =
  'SELECT id, name, type, is_interest_bearing, status, base_revision FROM accounts';
/** Alle Snapshot-Pools (vollständige Zeilen). */
export const SELECT_SNAPSHOT_POOLS = 'SELECT id, name, status, base_revision FROM pools';
/** Alle Snapshot-Kategorien (vollständige Zeilen). */
export const SELECT_SNAPSHOT_CATEGORIES =
  'SELECT id, name, parent_id, status, base_revision, tax_preset_json FROM categories';
/** Alle Snapshot-Steuerkategorien (vollständige Zeilen). */
export const SELECT_SNAPSHOT_TAX_CATEGORIES =
  'SELECT id, name, parent_id, status, base_revision FROM tax_categories';

/** Existenz-/Status-Katalog Konto (Referenzvalidierung). */
export const SELECT_ACCOUNT_STATUSES = 'SELECT id, status FROM accounts';
/** Existenz-/Status-Katalog Pool (Referenzvalidierung). */
export const SELECT_POOL_STATUSES = 'SELECT id, status FROM pools';
/** Existenz-/Status-Katalog Kategorie (Referenzvalidierung). */
export const SELECT_CATEGORY_STATUSES = 'SELECT id, status FROM categories';
/** Existenz-/Status-Katalog Steuerkategorie (Referenzvalidierung). */
export const SELECT_TAX_CATEGORY_STATUSES = 'SELECT id, status FROM tax_categories';
