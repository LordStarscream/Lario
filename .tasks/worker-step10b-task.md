# Worker-Spec — Schritt 10, Batch 2: `sync_conflicts` + Schreibschutz (mobil, DB-Ebene)

**Arbeits-Branch:** `step/10-sync-anderungen-konflikte` (Worktree `.worktrees/step10`, HEAD `1a8a92e`).
**Kontext:** Schritt 10 = „Sync von Änderungen und Konflikte" (Plan §5). Batch 1 (Host: Push
verarbeitet `correction`/`reversal`) ist fertig und verifiziert. Batch 2 ist die **mobil-DB-Ebene**
von Design D3/D4 in `.tasks/step-10-sync-anderungen-konflikte.md`. Batch 3 (SyncService-Verdrahtung
+ UI) kommt später — **nicht** in Batch 2.

**Sprachkonvention:** Kommunikation/Doku/JSDoc auf Deutsch; Typen/Member/Bezeichner auf Englisch
(P Projektkonvention AGENTS.md).

## Ziel

1. Neue lokale Tabelle `sync_conflicts` (ein Eintrag pro Konfliktereignis) + Statements +
   Repository-Pfad (`SyncConflictsRepository`).
2. Schreibschutz: Buchungen mit **ungelöstem** Konflikt-Eintrag dürfen nicht mehr geändert
   (`update`) oder verworfen (`discard`) werden — neue `BookingStateError`-Ursache
   `conflict_locked`. Die Sperrability leitet sich aus der Konflikttabelle ab
   (KEINE neue Spalte auf `bookings`).
3. `DELETE_BOOKING`(kaskadierend) entfernt Konflikteinträge der Buchung mit (Fake + echte SQLite).
4. Tests: Fake-basiert (jsdom) + ECHTE SQLite (`node:sqlite`, Muster `sync-outbox.spec.ts`).

## Nicht in Batch 2 (ausdrücklich)

- Keine Änderungen an `SyncService`, `entries/`-Komponenten, Entry-Formular, Setup.
- Kein Pull-Überlagerungs-Code (das vergleicht Revisionen und ruft `SyncConflictsRepository.record`
  auf — das ist Batch 3).
- Keine Host-/Backend-Änderung.
- `SELECT_BOOKING_LIST`/`LocalBookingListItem`/`LocalBookingDetail` bleiben unverändert
  (UI-Konfliktanzeige kommt in Batch 3 über `SyncConflictsRepository`).

## 1. Schema — `frontend/apps/mobile/src/app/db/statements.ts`

Neues Statement in `SCHEMA_STATEMENTS` (Reihenfolge: nach `drafts`-CREATE):

```sql
CREATE TABLE IF NOT EXISTS sync_conflicts (
  id TEXT PRIMARY KEY,
  booking_id TEXT REFERENCES bookings(id) ON DELETE CASCADE,
  operation_id TEXT,
  reason TEXT NOT NULL,
  conflict_json TEXT NOT NULL,
  created_at_utc TEXT NOT NULL,
  resolved_at_utc TEXT
);
```

- `id`: Geräte-generierte stabile Id (UUIDv4, wie `newId()` in `bookings.repository.ts`).
- `booking_id` NULLBAR (Herkunfts-/Generationskonflikte können buktionslos sein);
  `ON DELETE CASCADE` zu `bookings` — Buchung weg ⇒ Konflikt-Historie weg (Abort).
- `operation_id` NULLBAR, **keine FK** (die Outbox-Zeile kann verworfen sein, der
  Konflikt bleibt bis Auflösung sichtbar; Kontext steckt in `conflict_json`).
- `reason`: maschineller Code (Typ-Union, unten). Batch 2 definiert den Typ; Erzeuger
  kommen in Batch 3.
- `conflict_json`: JSON-Detail (lokal vs. Server, Host-Meldung …) — als Text gespeichert.
- `resolved_at_utc` NULL = ungelöst.

Neue Statements (Export, wie üblich mit JSDoc + Values-Kommentar):

- `INSERT_SYNC_CONFLICT` — 7 Placeholder in Spaltenreihenfolge der Tabelle.
- `SELECT_SYNC_CONFLICT_BY_ID` — `WHERE id = ?`.
- `SELECT_SYNC_CONFLICTS_BY_BOOKING` — `WHERE booking_id = ? ORDER BY created_at_utc DESC, id DESC`.
- `SELECT_SYNC_CONFLICTS_ALL` — `ORDER BY created_at_utc DESC, id DESC` (UI-Liste).
- `COUNT_UNRESOLVED_SYNC_CONFLICTS_BY_BOOKING` —
  `SELECT COUNT(*) AS n FROM sync_conflicts WHERE booking_id = ? AND resolved_at_utc IS NULL`.
- `UPDATE_SYNC_CONFLICT_RESOLVED` —
  `UPDATE sync_conflicts SET resolved_at_utc = ? WHERE id = ? AND resolved_at_utc IS NULL`
  (CAS: bereits gelöste Einträge bleiben unverändert; 0 Zeilen ≠ Fehler).

Typ-Union (in `statements.ts` oder `sync-conflicts.repository.ts` — dort, wo es hingehört;
Vorschlag: Repository-Datei):

```ts
export type SyncConflictReason =
  | 'payload_mismatch'   // Host lehnt Payload einer gesendeten Operation ab (409)
  | 'revision_conflict'  // Server-Revision > lokale base_revision (Pull-Überlagerung)
  | 'origin_conflict'    // Hostwechsel zwischen Eingabe und Save
  | 'generation_conflict'; // DB-/Protokollgeneration gewechselt
```

## 2. Neues Repository — `frontend/apps/mobile/src/app/db/sync-conflicts.repository.ts`

`SyncConflictsRepository` (`@Injectable({ providedIn: 'root' })`, `inject()`-Pattern wie
`BookingsRepository`), injiziert `LocalDatabase`. Öffentliche API:

```ts
record(input: {
  bookingId: string | null;
  operationId: string | null;
  reason: SyncConflictReason;
  conflict: Record<string, unknown>; // wird JSON.stringify
  now: Date;
}): Promise<string> // neue Conflict-Id

listAll(): Promise<SyncConflict[]>          // created_at DESC, id DESC
listByBooking(bookingId: string): Promise<SyncConflict[]>
hasUnresolved(bookingId: string): Promise<boolean>
resolve(conflictId: string, now: Date): Promise<boolean> // CAS; false wenn fehlt/schon gelöst
```

- `SyncConflict`-Interface: `{ id, bookingId: string | null, operationId: string | null,
  reason: SyncConflictReason, conflictJson: string, createdAtUtc: string,
  resolvedAtUtc: string | null }` (snake_case-Zeilen → camelCase wie `mapOutboxRow`).
- `record`: Id über ein geteiltes UUIDv4-Helfersymbol. **`newId()` ist privat in
  `bookings.repository.ts`** — extrahiere es nach `frontend/apps/mobile/src/app/db/uuid.ts`
  (Export `newId`, JSDoc übernehmen) und in `bookings.repository.ts` importieren.
  Kein Verhaltenswechsel für `bookings.repository`.
- `resolve` wertet `changes`/0-Zeilen aus: bei echtem SQLite-Plugin liefert `executeSet`
  keine Affected-Row-Zahl — prüfe vorher per `SELECT_SYNC_CONFLICT_BY_ID` innerhalb
  derselben Schreibtransaktion (`withWriteTransaction`), wie `markConfirmed` das CAS-Muster
  fährt (Vorabfrage + CAS-Statement in EINER Transaktion).
- Alle Schreibpfade über `db.withWriteTransaction` (Serialisierung/Atomarität wie
  `BookingsRepository`).

## 3. Schreibschutz — `frontend/apps/mobile/src/app/db/bookings.repository.ts`

- Neue Ursache in `BookingStateError.reason`: `'conflict_locked'` (JSDoc: Buchung hat einen
  ungelösten Konflikteintrag — Änderung/Verwerfen gesperrt, Auflösung erst nach
  Konfliktbehebung; Daten bleiben erhalten).
- In `loadEditable` (gemeinsamer Pfad von `update` und `discard`), NACH dem Status-Check
  (`queued`/`rejected`): innerhalb **derselben** Transaktion
  `COUNT_UNRESOLVED_SYNC_CONFLICTS_BY_BOOKING` ausführen; `n > 0` ⇒
  `throw new BookingStateError('conflict_locked', …)`. Kein Check-then-Write-Fenster
  (Projekt-Muster: Check und Write in einer `withWriteTransaction`).
- Kein neuer Öffentlicher-Member an `BookingsRepository` nötig —
  `SyncConflictsRepository.hasUnresolved` deckt die UI-Abfrage (Batch 3) ab.

## 4. Fake — `frontend/apps/mobile/src/app/db/capacitor-sqlite-fake.ts`

- State: `syncConflicts: Map<string, Row>` (Row = Spalten der Tabelle, `resolved_at_utc`
  nullable), im Initial-State leer; `simulateRestart`/Snapshot-Restore behandeln die neue
  Tabelle wie die anderen (Snapshot-Deep-Copy inkl. dieser Map).
- `applySet`/`applyQuery`-Zweige für alle sechs neuen Statements:
  - `INSERT_SYNC_CONFLICT`: NOT-NULL-Prüfung wie bei `INSERT_BOOKING`
    (`reason`, `conflict_json`, `created_at_utc`; `id` PK-Duplikat → `constraintError`);
    `booking_id`-FK: der Fake modelliert FKs/Cascades immer (Projekt-Entscheidung),
    unbekannte `booking_id` → Constraint-Fehler (wie bei `INSERT_OUTBOX`).
  - SELECTs: Zeilen kopieren (Copy-Semantik), Sortierung `created_at_utc DESC, id DESC`
    (bei `BY_BOOKING` gefiltert).
  - `COUNT_UNRESOLVED_SYNC_CONFLICTS_BY_BOOKING`: `{ n }`-Zeile.
  - `UPDATE_SYNC_CONFLICT_RESOLVED`: nur wenn `resolved_at_utc === null` (CAS).
- `DELETE_BOOKING`-Handler: zusätzlich `syncConflicts`-Zeilen der Buchung löschen
  (Cascade wie `splits`/`outbox` — der Fake cascadiert immer, Doku-Kommentar mitziehen).
- Die Fake-Doku (Kopf) um den neuen Tabelleintrag ergänzen.

## 5. Tests

### a) `frontend/apps/mobile/src/app/db/sync-conflicts.repository.spec.ts` (Fake/jsdom)

Muster: `bookings.repository.spec.ts` (Mock-Factory-Referenz auf
`capacitorSqliteMockFactory`, `LocalDatabase` + Injector). Fälle:
1. `record` + `listAll`/`listByBooking`: Felder korrekt, Sortierung DESC, `bookingId`/
   `operationId` null erlaubt.
2. `hasUnresolved`: true nach `record`, false nach `resolve`.
3. `resolve` CAS: zweiter Aufruf → false, `resolvedAtUtc` unverändert.
4. `resolve` unbekannter Id → false, kein Throw.
5. Cascade: Buchung verwerfen (`BookingsRepository.discard` bzw. `DELETE_BOOKING`)
   entfernt Konflikteinträge der Buchung.
6. `conflict_json` bleibt als exakter String erhalten (Round-Trip).

### b) Echte SQLite — neue Datei `frontend/apps/mobile/src/app/db/sync-conflicts.node.spec.ts`

`// @vitest-environment node`, `node:sqlite`-Adapter **wiederverwenden**: die Adapter-Factory
liegt derzeit inline in `sync-outbox.spec.ts`. Extrahiere sie nach
`frontend/apps/mobile/src/app/db/node-sqlite-plugin-adapter.ts` (Export der Mock-Factory +
der Test-Hooks, die sie liest — z. B. `failBookingRevisionUpdate`-Hook bleibt in
`sync-outbox.spec.ts` via Modul-Export/Setter oder wird in den Adapter gezogen; wähle die
Variante, die beide Specs lauffähig hält, ohne Verhaltensänderung). Fälle (mindestens):
1. `update` einer Buchung mit ungelöstem Konflikt → `BookingStateError('conflict_locked')`,
   Buchung/Outbox unverändert (echtes Transaktions-Rollback-Verhalten).
2. `discard` ebenso gesperrt; nach `resolve` wieder freigegeben (discard erfolgreich).
3. Atomarität: `record` + `resolve` in einer Schreibtransaktion bei erzwungenem Fehler am
   zweiten Statement → kompletter Rollback (kein Teilzustand) — Hook-Wiederverwendung.
4. Cascade in ECHTEM SQLite: `DELETE_BOOKING` mit `PRAGMA foreign_keys = ON` löscht
   Konflikte Zeilen der Buchung (und wirft NICHT wegen der FK).
5. Neustart-Simulation (neue `LocalDatabase`-Instanz auf derselben Datei): Konflikteintrag +
   `conflict_locked`-Sperrung überleben.

### c) Bestehende Specs

- `schema.spec.ts` (echte SQLite, B10): Prüfung ergänzen, dass `sync_conflicts` im Schema
  angelegt wird und die FK/Cascade-Semantik greift (Booking delete ⇒ Konflikte weg).
- Alle bestehenden Specs müssen unverändert grün bleiben (kein Verhaltenswechsel außer
  `conflict_locked`).

## 6. Doku

- `.tasks/step-10-sync-anderungen-konflikte.md`: Abschnitt „Batch 2 — Durchgeführt" mit
  tatsächlichen Befunden + Prüfzahlen ergänzen (Statuszeile anpassen).
- `docs/step-9/sync-contract.md` NICHT anfassen (Host-Vertrag unverändert).

## 7. Checks (verbindlich, im Worktree `.worktrees/step10`)

```bash
cd frontend && npm run lint && npm test && npm run build:mobile
```
- `npm test` = host + mobile; alle Tests grün (bestehende + neue).
- Kein `dotnet`-Lauf nötig (keine .NET-Änderung) — aber `git status` vor Commit prüfen:
  keine .NET-/Host-Dateien dürfen change setzen.
- Commit-Message: `Schritt 10 Batch 2: sync_conflicts-Tabelle + Schreibschutz (mobil)` —
  NICHT pushen (Controller entscheidet).

## Dateiliste (erwartet)

- `frontend/apps/mobile/src/app/db/statements.ts`
- `frontend/apps/mobile/src/app/db/sync-conflicts.repository.ts` (neu)
- `frontend/apps/mobile/src/app/db/sync-conflicts.repository.spec.ts` (neu)
- `frontend/apps/mobile/src/app/db/node-sqlite-plugin-adapter.ts` (neu, Extraktion)
- `frontend/apps/mobile/src/app/db/sync-conflicts.node.spec.ts` (neu)
- `frontend/apps/mobile/src/app/db/sync-outbox.spec.ts` (Adapter-Extraktion anpassen)
- `frontend/apps/mobile/src/app/db/bookings.repository.ts` (`conflict_locked`, `newId`-Import)
- `frontend/apps/mobile/src/app/db/uuid.ts` (neu, `newId`-Extraktion)
- `frontend/apps/mobile/src/app/db/capacitor-sqlite-fake.ts`
- `frontend/apps/mobile/src/app/db/schema.spec.ts`
- `.tasks/step-10-sync-anderungen-konflikte.md`

Abweichungen von dieser Liste sind erlaubt, wenn begründet — dann in der Task-Doku
dokumentieren (Projekt-Konvention).