# Worker-Spec — Schritt 10, Batch 3: SyncService-Verdrahtung + Konflikte-UI (mobil)

**Arbeits-Branch:** `step/10-sync-anderungen-konflikte` (Worktree `.worktrees/step10`, HEAD `af1471b`, Arbor clean).
**Kontext:** Schritt 10 = „Sync von Änderungen und Konflikte" (Implementierungsplan §5).
Batch 1 (Host: Push akzeptiert `correction`/`reversal`) und Batch 2 (mobil DB-Ebene:
`sync_conflicts`-Tabelle, `SyncConflictsRepository`, Schreibschutz `conflict_locked`,
`BookingsReadRepository` mit `applyPulledOverwrite`) sind fertig und verifiziert.
Dieser Batch 3 verdrahtet beides: Konflikte werden erzeugt, sichtbar und kontrolliert
wiederholt; der Pull übernimmt gebuchte Server-Änderungen als markierten Schreibschutz.
**Keine Host-/Backend-Änderung, kein Push, keine Migration.**

**Sprachkonvention:** Kommunikation/Doku/JSDoc/Kommentare auf Deutsch; Typen/Member/
Bezeichner auf Englisch (Projektkonvention).

## ⚠ Controller-Vorklärungen (verbindlich, aus Code-Verifikation 8. Dez.)

1. **D1 — `OriginWriteLock`-Sperre (Aufgabe 2.3):** Der `OriginConflictError`-Throw
   (bookings.repository.ts ~Zeile 514, `doSave` → `originWriteLock.run(...)`) läuft
   INNERHALB der OriginWriteLock-Sektion. Ein `conflicts.record(...)` VOR dem Throw
   würde eine DB-Schreibtransaktion mitten in der kritischen Sektion starten — das ist
   zu riskant (Lock-Haltedauer, Verschachtelungsfragen). **Stattdessen:**
   `OriginConflictError` um `bookingId` erweitern (im `save`-Pfad beim Throw die
   beabsichtigte Buchung/-Id ist dort nicht immer vorhanden → `bookingId: null`
   erlaubt) und den Konflikteintrag **im Aufrufer bzw. in `save()` außerhalb der
   Sektion** schreiben: `save()` fängt `OriginConflictError`, schreibt den
   `origin_conflict`-Eintrag via `SyncConflictsRepository.record` und wirft erneut.
   Damit bleibt die Sektion schlank und der Eintrag ist garantiert vor dem Throw.
2. **D2 — Bestehender 409-Test MUSS umgeschrieben werden:** `sync.service.spec.ts`
   hat aktuell einen `it.each(['payload_mismatch','domain_conflict'])`-Test (~Zeile
   190), der assertiert „Konflikt stoppt den Lauf" (zweite Operation NICHT gesendet,
   `syncGetChanges` nicht aufgerufen). **Das widerspricht Aufgabe 2.1 (Lauf fährt
   fort) — dieser Test ist Teil des geänderten Vertrags und darf/muss ersetzt
   werden** durch: beide Operationen werden gesendet, `result.conflicts === 2`,
   beide bleiben `sending`, Konflikteinträge erzeugt (Dedup greift im Folgelauf),
   Meldung enthält Konflikt-Hinweis. Die übrigen Asserts (Sperrung via
   `BookingStateError('conflict_locked')`, Payload-Einfrierung) bleiben erhalten —
   ggf. in einen separaten Test aufteilen. Alle anderen bestehenden Tests müssen
   unverändert grün bleiben.
3. **D3 — `SyncResult.conflicts`** ist bei `result() === null` (Abort vor Zählern)
   nicht vorhanden; UI-Endmeldung nur wenn ein Resultat existiert.

## Ausgangslage (wichtige Dateien, alle im Worktree lesbar)

- `frontend/apps/mobile/src/app/sync/sync.service.ts` — manueller Sync: Bootstrap-Prüfung
  (Generationen), Push aller `listSyncable()`-Operationen (Status `sending` während des
  Versands), `markConfirmed`/`markRejected`, danach `pull()` (Cursor-Seiten über
  `syncGetChanges`, Stammdaten-Änderungen → Bootstrap-Refresh, Cursor nur bei
  `page.complete`). `SyncResult = {accepted, confirmed, rejected}`.
  **Aktuelles 409-Verhalten: `throw` bricht den ganzen Sync ab — das ist hier zu ändern.**
  Push-Antwort-Handling: `accepted`/`already_processed` + Plausibilitätsprüfung →
  `markConfirmed`; 400 → `markRejected`; 409 → throw (hierzu D2); 401 → Abbruch.
  Zwei Generations-throw-Stellen: Start von `sync()` (Server-Generation ≠ lokale) und
  `pull()`-Bootstrap-Abgleich.
- `frontend/apps/mobile/src/app/db/sync-conflicts.repository.ts` — API:
  `record({bookingId, operationId, reason, conflict, now})`, `listAll()`,
  `listByBooking()`, `hasUnresolved()`, `resolve(id, now)`.
  **`record` ist ein bedingungsloser INSERT (kein Dedup) — Batch 3 ergänzt Dedup.**
  `SyncConflictReason = 'payload_mismatch' | 'revision_conflict' | 'origin_conflict' | 'generation_conflict'`.
- `frontend/apps/mobile/src/app/db/bookings-read.repository.ts` — `list()`,
  `loadWithSplits()`, `hasUnresolvedConflict()`, `applyPulledOverwrite(bookingId, serverRevision)`
  (markiert `base_revision` nur vorwärts, gibt `boolean` zurück).
- `frontend/apps/mobile/src/app/db/bookings.repository.ts` — `QueuedSyncOperation`
  (`operationId, deviceId, type, bookingId, payloadJson, payloadHash, expectedBaseRevision,
  createdAtUtc`), `prepareSend` (atomare Send-Reservierung: queued→sending, bereits
  sending → eingefrorener Inhalt zurück), `markConfirmed`, `markRejected`, `listSyncable`,
  `BookingStateError` (inkl. `conflict_locked`), `OriginConflictError(capturedVersion,
  currentVersion, message)`.
- `frontend/apps/mobile/src/app/db/statements.ts` — `SCHEMA_STATEMENTS` enthält bereits
  `sync_conflicts`; Statements für die Konflikttabelle existieren
  (`INSERT_SYNC_CONFLICT`, `SELECT_SYNC_CONFLICTS_ALL`, `UPDATE_SYNC_CONFLICT_RESOLVED` …).
- `frontend/apps/mobile/src/app/db/capacitor-sqlite-fake.ts` — Fake-Plugin; neue Statements
  brauchen neue Zweige in `applySet`/`applyQuery` (Muster: `sync_conflicts`-Zweige aus
  Batch 2).
- `frontend/apps/mobile/src/app/entries/entries.component.ts` + `.html` — Eingaben-Tab
  (Zoneless/OnPush, Signale, `data-testid`-Konvention, `syncService`-Signal-Zugriff).
- `frontend/apps/mobile/src/app/sync/sync.service.spec.ts` — Test-Harness mit **echtem
  SQLite** (`node:sqlite` via `DatabaseSync`, Adapter inline in der Spec,
  `vi.mock('@capacitor-community/sqlite')`), generierter Client per `vi.spyOn`-Mock;
  409 wird via `ApiError({status:409, body:{error:{code,message}}})` +
  `mockRejectedValueOnce` simuliert. Diese Muster übernehmen.

**Host-Vertrag (unverändert, nur zur Orientierung — nichts anfassen):**
`GET /sync/changes` liefert `SyncChangeDto {id, entityType, entityId, revision}`,
`entityType` ∈ `booking | account | pool | category | taxCategory`, `revision` = serverseitige
`BaseRevision` der Buchung. Push-Antwort 409 mit Fehlercode `payload_mismatch`
(gleiche Operations-Id, anderer Inhalt) oder `domain_conflict` (fremde Basisrevision).

## Aufgabe 1 — Dedup in `SyncConflictsRepository.record`

Wiederholte Sync-Läufe dürfen nicht jeden Lauf einen neuen Eintrag erzeugen.

- Neue Statements in `statements.ts` (JSDoc + Values-Kommentar wie üblich):
  - `SELECT_UNRESOLVED_SYNC_CONFLICT_BY_BOOKING_REASON` —
    `SELECT id FROM sync_conflicts WHERE booking_id = ? AND reason = ? AND resolved_at_utc IS NULL LIMIT 1`
  - `SELECT_UNRESOLVED_SYNC_CONFLICT_BY_REASON_OPERATION` —
    `SELECT id FROM sync_conflicts WHERE booking_id IS NULL AND operation_id IS ? AND reason = ? AND resolved_at_utc IS NULL LIMIT 1`
    (`IS ?` ist das NULL-sichere Äquivalent zu `= ?` in SQLite.)
- `record`: vor dem INSERT prüfen —
  `bookingId !== null`: offener Eintrag mit gleicher Buchung + Grund vorhanden → dessen Id
  zurückgeben, **kein** neuer Eintrag. `bookingId === null`: offener Eintrag mit gleichem
  Grund UND gleicher `operationId` (NULL-sicher) → Id zurückgeben. Prüfung und INSERT in
  **einer** `withWriteTransaction` (kein Check-then-Write-Fenster).
- Fake: neue Statement-Zweige (Zeilen kopieren, wie andere SELECT-Zweige).
- Tests (`sync-conflicts.repository.spec.ts` erweitern, Fake/jsdom reicht hier):
  1. gleiches Buchungs-Referenzpaar zweimal `record` → eine Zeile, gleiche Id;
  2. `bookingId: null` + gleiche `operationId` + gleicher Grund → Dedup;
  3. anderer Grund → neuer Eintrag;
  4. nach `resolve` → neuer Eintrag entsteht wieder.

## Aufgabe 2 — SyncService erzeugt Konflikte statt sie zu verschlucken

Alle Änderungen in `sync/sync.service.ts` (plus `SyncResult`); `SyncConflictsRepository`
injizieren.

1. **409 beim Push** (statt `throw`) — Siehe Vorklärung D2 (Test-Umschreibung):
   - `conflicts.record({ bookingId: sent.bookingId, operationId: sent.operationId,
     reason: 'payload_mismatch', conflict: { httpStatus: 409, code, message }, now })`
     (`code`/`message` aus dem Fehler-Body wie im heutigen Handler.)
   - Die Outbox-Operation bleibt `sending` (eingefroren) — **kein** `markRejected`.
   - `result.conflicts++`; **Sync fährt mit den übrigen Operationen fort** und
     erreicht `pull()` wie gehabt.
   - `SyncResult` erweitern: `{accepted, confirmed, rejected, conflicts}`;
     Endmeldung: `„X übernommen, Y bestätigt, Z abgelehnt, K Konflikte"` (K nur wenn > 0).
2. **Generations-/Protokollwechsel** (zwei `throw`-Stellen: Start von `sync()` und
   `pull()`-Bootstrap-Abgleich): VOR dem Throw
   `conflicts.record({ bookingId: null, operationId: null, reason: 'generation_conflict',
   conflict: { …alt/neu… }, now })`. Der Throw bleibt (Sync stoppt, Meldung unchanged).
3. **Herkunfts-Konflikt im Save-Pfad** — **Umsetzung wie in Vorklärung D1:**
   `save()` in `bookings.repository.ts` fängt `OriginConflictError` aus der
   `originWriteLock.run`-Sektion, schreibt VOR dem erneuten Werfen den
   `origin_conflict`-Eintrag (`SyncConflictsRepository.record`, `bookingId: null`,
   `operationId: null`, `conflict: {capturedVersion, currentVersion}`) und wirft
   weiter. `SyncConflictsRepository` in `BookingsRepository` injizieren (zyklusfrei:
   SyncConflictsRepository hängt nur an `LocalDatabase`). Kein Verhaltenswechsel außer
   dem zusätzlichen Eintrag — die Sektion selbst bleibt unverändert.
4. **Kein stilles Überschreiben irgendwo**: lokale Daten, Outbox und `confirmed`-Sperrung
   bleiben unverändert; `sending` bleibt eingefroren.

## Aufgabe 3 — Pull-Übernahme gebuchter Änderungen (Design D4)

Der Pull erkennt bisher nur Stammdaten-Änderungen. Zusätzlich je Änderung
`entityType === 'booking'`:

- Neue Methode in `BookingsReadRepository`:
  `markPulledBooking(bookingId: string, serverRevision: number, now: Date): Promise<'marked' | 'up-to-date' | 'unknown'>`
  - In **einer** Schreibtransaktion: Buchung laden; fehlt sie → `'unknown'`.
    Server-Revision ≤ lokale `base_revision` (inkl. `null`-Behandlung: `null` = nie
    quittiert, jede Server-Revision ≥ 1 ist neuer) → `'up-to-date'`, nichts schreiben.
    Sonst `base_revision` auf Server-Revision setzen (nur vorwärts, wie
    `applyPulledOverwrite`) UND `SyncConflictsRepository.record` mit
    `reason: 'revision_conflict'`,
    `conflict: { localBaseRevision, serverRevision }` → `'marked'`.
  - `applyPulledOverwrite` darf intern umgeschrieben werden (Gemeinsames), solange das
    bestehende Verhalten + seine Tests grün bleiben; Markierung und Konflikteintrag
    müssen ATOMAR in derselben Transaktion sein (kein Fenster „markiert ohne Konflikt").
  - Achtung Dedup: `record` hat jetzt Dedup (Aufgabe 1) — mehrere Pull-Seiten mit
    derselben Buchung erzeugen nur einen offenen Eintrag.
- `SyncService.pull()`: für jede Buchungs-Änderung `markPulledBooking(entityId, revision, now)`
  aufrufen; `'unknown'`/`'up-to-date'` sind No-Ops. **Bewusste Scope-Grenze (dokumentieren):**
  Buchungen, die lokal unbekannt sind, werden nicht heruntergeladen (kein Download-Endpunkt
  in Schritt 10) — der Konfliktfall greift nur für lokal bekannte Buchungen.
- Cursor-Semantik unverändert (Abnahme 4: abgebrochener Pull schreibt den Cursor nicht
  fort — bestehende Logik, nur sicherstellen, dass die neuen Aufrufe den Cursor-Pfad
  nicht ändern).

## Aufgabe 4 — Erneute Einreichung (kontrollierte Wiederholung)

- `BookingsRepository.getFrozenOperation(operationId: string): Promise<QueuedSyncOperation | null>`
  — öffentliche Methode; liefert die Outbox-Zeile nur bei Status `sending`
  (queued/rejected/confirmed/unknown → `null`). Hinweis: `prepareSend` liefert für
  `sending` bereits den eingefrorenen Inhalt zurück — `getFrozenOperation` kann darauf
  aufbauen (BookingStateError abfangen → null) oder die Zeile direkt lesen.
- `SyncService.resubmit(operationId: string): Promise<void>`:
  - Operation laden; fehlt sie → `message`-Signal: „Übertragung nicht gefunden oder nicht
    wiederholbar." (kein Throw).
  - Otherwise: dieselbe Envelope-Struktur (operationId, payloadJson/Hash, createdAtUtc)
    erneut senden. Die gemeinsame Push+Quittungs-Logik aus `sync()` in eine private Methode
    ziehen (z. B. `sendOperation(sent, protocol)`), von `sync()` und `resubmit()` nutzen —
    kein doppelter Sende-Code.
  - Erfolg (`accepted`/`already_processed` + Plausibilitätsprüfung wie heute):
    `markConfirmed` + alle offenen `payload_mismatch`-Konflikte dieser `operationId`
    auflösen (`resolve`).
  - 409: bleibt eingefroren, Dedup-`record` (Aufgabe 1) hält die Liste sauber.
  - 400: wie im Sync-Pfad (`markRejected`).
  - Busy/Lock-Semantik wie `sync()` (`SyncConnectionLock`, `busy`-Signal).
- Konfliktauflösung für nicht buktionsgebundene Konflikte (`origin_conflict`,
  `generation_conflict`): `SyncService.resolveConflict(conflictId): Promise<void>` als
  Facade auf `SyncConflictsRepository.resolve` (Idempotent; unbekannte Id = No-op).
  `revision_conflict` bleibt bis zur Geräteabstimmung (Schritt 17) offen — kein UI-Weg,
  der ihn still schliet.

## Aufgabe 5 — UI: Konflikte im Eingaben-Tab

`entries/entries.component.ts` + `.html` (Muster der bestehenden Sektion
`section.entries-sync`; Zoneless/OnPush, Signale, `data-testid`):

- Neues `section` „Konflikte" (nur wenn es ungelöste Einträge gibt), geladen in
  `refresh()` über `SyncConflictsRepository.listAll()` → gefiltert auf
  `resolvedAtUtc === null`. Pro Eintrag:
  - deutscher Grund (`conflictReasonLabel`):
    `payload_mismatch` → „Der Host hat den Inhalt dieser Übertragung abgelehnt",
    `revision_conflict` → „Die Buchung wurde auf einem anderen Gerät geändert",
    `origin_conflict` → „Hostwechsel zwischen Eingabe und Speicherung",
    `generation_conflict` → „Datenbank- oder Protokollgeneration geändert";
  - Zeitstempel (de-DE-Formatierung wie im Projekt üblich), Buchungsmarke
    (`bookingId` roh oder Name, wenn auflösbar), Detail aus `conflictJson`
    (Host-Meldung, falls vorhanden — defensiv parsen).
  - `payload_mismatch`-Eintrag mit `operationId` → Button „Erneut einreichen"
    (`data-testid="conflict-resubmit"`, gesperrt während `syncService.busy()`),
    Aufruf `syncService.resubmit(operationId)` + `refresh()` danach.
  - nicht buktionsgebundene Einträge (`bookingId === null`) → Button „Als gesehen
    markieren" (`data-testid="conflict-acknowledge"`), Aufruf
    `syncService.resolveConflict(id)` + `refresh()` danach.
  - `revision_conflict`-Einträge: nur Hinweis „Löschung/Änderung dieser Buchung ist
    gesperrt, bis die Geräteabstimmung erfolgt." — kein Aktionsbutton.
- Konflikte werden nach jedem Sync-/Aktionsschritt neu geladen (in `refresh()`).

## Aufgabe 6 — Tests

Erweitern; bestehende Specs müssen grün bleiben — **mit der einen Ausnahme D2**
(der 409-Lauf-Abbruch-Test wird durch den neuen Vertrag ersetzt, nicht stillschweigend
gelöscht: sein Aussagekern „Payload eingefroren + Schreibschutz" muss in einem
angePassten Test erhalten bleiben).

1. `sync.service.spec.ts` (echtes SQLite):
   - Push 409 (`payload_mismatch`): Konflikteintrag erzeugt (Buchung + Operation + Grund),
     Operation bleibt `sending`, **zweite Operation im selben Lauf wird trotzdem gesendet**,
     `result.conflicts === 1`; ggf. zweiter 409 für `domain_conflict` analog.
   - Wiederholter 409 im zweiten Lauf: nur EIN offener Konflikteintrag (Dedup).
   - Generationswechsel: `generation_conflict`-Eintrag (buchungslos) + Sync-Abbruch mit
     Meldung wie bisher.
   - Pull: Buchungs-Änderung mit höherer Server-Revision → `base_revision` markiert +
     `revision_conflict`-Eintrag; gleiche/ältere Revision → nichts; unbekannte Buchung →
     No-op, Cursor wird trotzdem korrekt geführt.
   - Pull-Abbruch (Fehler mitten im Seitenlauf): Cursor unverändert.
   - `resubmit`: eingefrorene Operation erfolgreich nachgesendet → `confirmed` + Konflikt
     aufgelöst; erneuter 409 → Konflikt bleibt offen, Operation bleibt `sending`;
     unbekannte/andere Status → Meldung, nichts gesendet.
   - `origin_conflict`: Speichern unter Herkunftskonflikt erzeugt Konflikteintrag und
     wirft weiterhin `OriginConflictError`.
2. `entries.component.spec.ts`: Konflikte-Section erscheint nur bei ungelösten Einträgen;
   Buttons je Eintragsart (resubmit nur bei `payload_mismatch` + operationId;
   acknowledge nur bei `bookingId === null`); `revision_conflict` ohne Button;
   Nach-Aktion wird neu geladen.
3. `sync-conflicts.repository.spec.ts`: Dedup-Fälle aus Aufgabe 1.
4. `bookings-read.repository`-Tests (echtes SQLite, wo vorhanden):
   `markPulledBooking` — marked/up-to-date/unknown, Markierung nur vorwärts,
   Konflikteintrag in derselben Transaktion (Rollback bei Fehler → beides unverändert).

## Abgrenzung (NICHT in diesem Batch)

- Keine Host-/Backend-Änderung, keine .NET-Dateien, keine OpenAPI-Regenerierung.
- Kein vollständiger Buchungs-Download (Scope-Grenze oben), keine Geräteabstimmung
  (Schritt 17), keine Automatik-Sync/Cloud.
- `docs/step-9/sync-contract.md` nicht anfassen (Host-Vertrag unverändert).
- `.tasks/step-10-sync-anderungen-konflikte.md` und `.pi/` sind für Worker gesperrt —
  Task-Doku-Update übernimmt der Controller.

## Checks (verbindlich, im Worktree)

```bash
cd frontend && npm run lint && npm test && npm run build:mobile
```

Alle Tests grün (bestehende + neue; D2-Ausnahme Strand). Vor Commit `git status` prüfen:
keine .NET-/Host-Dateien, keine generated-Dateien. Commit-Message:
`Schritt 10 Batch 3: SyncService-Verdrahtung, Konflikte-UI, Pull-Übernahme (mobil)` —
NICHT pushen (Controller entscheidet).

## Dateiliste (erwartet)

- `frontend/apps/mobile/src/app/db/statements.ts`
- `frontend/apps/mobile/src/app/db/sync-conflicts.repository.ts`
- `frontend/apps/mobile/src/app/db/sync-conflicts.repository.spec.ts`
- `frontend/apps/mobile/src/app/db/bookings.repository.ts`
- `frontend/apps/mobile/src/app/db/bookings-read.repository.ts`
- `frontend/apps/mobile/src/app/db/capacitor-sqlite-fake.ts`
- `frontend/apps/mobile/src/app/sync/sync.service.ts`
- `frontend/apps/mobile/src/app/sync/sync.service.spec.ts`
- `frontend/apps/mobile/src/app/entries/entries.component.ts`
- `frontend/apps/mobile/src/app/entries/entries.component.html`
- `frontend/apps/mobile/src/app/entries/entries.component.spec.ts`

Abweichungen erlaubt, wenn begründet — im Abschlussbericht nennen.