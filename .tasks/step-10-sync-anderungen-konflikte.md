# Schritt 10 — Sync von Änderungen und Konflikten

**Status:** aktiv (Branch `step/10-sync-anderungen-konflikte`, neu ab `origin/main` `0ffa4a1` = PR #21 Schritt 9 + PR #22 Schritt-7-Fixes, 23.11.2026) — **Batches 1–4 fertig**; Batches 1–3 verifiziert (Commits s. u.), Batch 4 (Integration/Abnahme) am 09.12.2026 fertig und verifiziert. Branch gepusht (inkl. Batch 4), PR #23 aktualisiert (wartet auf Nutzer-Merge). Nur noch die echten Gerätetests offen (Blocker: kein Gerät verfügbar).

## Batch 4 — Durchgeführt (09.12.2026)

- **E2E-Smoke-Tests (Host, echte SQLite):** `tests/Lario.Api.Tests/Step10SyncE2ESmokeApiTests.cs`
  mit 8 Tests für die vier Abnahmeszenarien:
  1. Desktop-Korrektur nach Mobil-Push erhöht Revision + schreibt Changelog-Zeile;
     `baseRevision`/Betrag aktuell (kein stiller Verlust).
  2. Kategorie-Archivierung erscheint im Changelog (append-only, Anlage erzeugte
     bereits eine Zeile); Status `archived` sichtbar.
  3. Ausgabe + Korrektur vor erster Synchronisation geordnet verarbeitet
     (Rev 1 → 2); Wiederholung idempotent (`already_processed`, D5).
  4. Wiederholtes Changelog-Lesen idempotent; zukunftweisender Cursor ohne Änderungen.
- Push-Envelope-Shape wie `Step10SyncOperationTypesApiTests` (Einzel-Operation +
  `payloadHash`); Session-Korrektur (`POST /api/v1/bookings/{id}/corrections`) wird
  wie Neuanlage validiert (Einzel-Split trägt die neue Summe).
- **Abnahmedoku:** `docs/step-10/abnahme-sync-anderungen-konflikte.md`.
- **Verifikation (09.12.2026, `~/.dotnet/dotnet test`):** 8/8 E2E-Tests bestanden;
  `Lario.Api.Tests`-Projekt komplett grün (174 Tests, 0 Fehler, 0 übersprungen).
  Kein Gerüst/Produktivcode geändert — nur Test + Doku.
- **Noch offen (manuell/Gerät):** echte Android-Abnahmen (Offline-Neustart, LAN/HTTPS,
  sichtbare Konflikt-Bearbeitung) — kein Gerät verfügbar (Blocker wie Schritt 8/9).

## Batch 2 — Durchgeführt (Commit `f28b6e9`, 07.12.2026)

- **Migration 20261007 (mobil, additive Spalten):** `bookings.base_revision`
  (INTEGER, NULL = lokaleingabe; pull-seitige Markierung nur vorwärts, nie
  zurück), `sync_conflicts`-Tabelle (`id`, `booking_id` NULL = nicht
  buktionsgebunden wie Herkunfts-/Generationskonflikt, `operation_id`,
  `reason`, `conflict_json`, `created_at_utc`, `resolved_at_utc`) +
  Index `ix_sync_conflicts_booking`.
- **`SyncConflictsRepository`:** `record` (idempotent pro Buchung + Grund:
  ein offener Eintrag, sonst neuer mit `cf-`-Id), `hasUnresolved`,
  `resolve` (idempotent, `resolved_at_utc`), `list`/`listUnresolved`,
  `listForBooking`, `listUnresolvedForBooking`. UUID-Helfer nach
  `db/uuid.ts` extrahiert (gemeinsam mit `BookingsRepository`, kein
  Verhaltenswechsel).
- **Schreibschutz (D3):** `BookingsRepository.loadEditable` prüft den
  ungelösten Konflikteintrag INNERHALB der Schreibtransaktion und wirft
  `BookingStateError('conflict_locked')` — `update` UND `discard` gesperrt,
  Check und Write ohne Fenster. `confirmed` bleibt wie bisher gesperrt.
  Nicht buktionsgebundene Konflikte (booking_id NULL) sperren keine Buchung.
- **Pull-Übernahme (D4):** `BookingsReadRepository` (nur lesend, neue
  Facade): `list` (Liste + Outbox-Status + Pool-IDs), `loadWithSplits`
  (Eingaben-View), `hasUnresolvedConflict` (UI-Anzeige),
  `applyPulledOverwrite` (markiert `base_revision` NUR vorwärts —
  keine stille Überschreibung, lokale Eingabe + Outbox bleiben erhalten).
  Gemeinsame Mapper nach `db/booking-list-mappers.ts` extrahiert.
- **Tests (echte SQLite, `node:sqlite`-gemocktes Plugin, wie
  `sync-outbox.spec.ts`):** 10 neue Tests in `conflict-lock.spec.ts`
  (Sperre update+discard, Nach-Auflösung editierbar, nicht
  buktionsgebundener Konflikt sperrt nicht, Markierung vorwärts/nie
  zurück, Liste/Einzel-Lesepfad, Auflösungs-Idempotenz).
- **Verifikation:** `npx ng test mobile --watch=false`: 334 passed
  (+10, 0 failed), 1 skipped; `build:mobile` grün; host 142 unverändert;
  Lint grün.

## Batch 1 — Durchgeführt (Commit `8db15f0`, 07.12.2026)

- Push-Endpunkt akzeptiert `correction` und `reversal` zusätzlich zu `expense` (D1); beide Typen laufen über `CorrectionService`/Storno-Anwendungsfall — atomar mit Idempotenznachweis + Changelog-Zeile in einer Transaktion.
- Antwort-Semantik (D2): `response.bookingId` = Zielbuchung der Operation (reversal: das Original), `response.revision` = aktuelle Server-BaseRevision → mobile Quittung speist `bookings.base_revision` unverändert aus `response.revision`.
- Payload-Shapes an `CorrectionCommand`/Storno-Command gekoppelt; `reversal` verlangt `id` (gerätegenerierte Storno-Id) + `date` als Pflicht (dokumentierte Abweichung von der D1-Skizze in `SyncDtos` + `docs/step-9/sync-contract.md`).
- 6 neue Api-Tests (echte SQLite): Korrektur angewandt + idempotent + Changelog; Storno antwortet auf Original + idempotent + Changelog; Mischverkehr expense→correction→reversal unabhängig idempotent; `payload_mismatch` (409) bei fremdem Inhalt; fremde `expectedBaseRevision` → 409 `domain_conflict` ohne Änderung; Schemafehler/unbekannter Typ → 400 ohne Persistenz.
- **Verifikation (07.12.2026, Worktree `.worktrees/step10`):** .NET 581/581 (Domain 215, Infrastructure 200, Api 166), Lint grün, host 142 + mobile 317 Tests grün, `build:mobile` grün. Branch noch nicht gepusht.

**Plan:** `docs/Finanzplanung_Implementierungsplan.md` §5 „Schritt 10"; Protokollgrundsätze: `docs/Finanzplanung_Architektur_und_Umsetzungsplan.md` §6 (Basisrevisionen, geordnete Operationen je Buchung, lokale Änderungsüberlagerung, Storno-/Archivübertragung, Konfliktliste, kontrollierte erneute Einreichung, nicht quittierte Operationen bei Pull erhalten, Operationsarchiv).

## Auftrag (verbindlich aus dem Plan)

**Implementieren:** Basisrevisionen, geordnete Operationen je Buchung, lokale
Änderungsüberlagerung auf dem Serverstand, Storno-/Archivübertragung,
Konfliktliste und kontrollierte erneute Einreichung. Nicht quittierte
Operationen bei Pull erhalten. Verarbeitetes Operationsarchiv für spätere
Wiederabstimmung aufbewahren.

**Prüfen (Abnahmen):**
1. Desktop und Handy ändern dieselbe Ausgabe: Konflikt sichtbar, keine stille
   Überschreibung.
2. Änderung an offline inzwischen archivierter Kategorie: historischer Bezug
   bleibt gültig.
3. Neue Ausgabe und anschließende Korrektur vor der ersten Synchronisation werden
   geordnet verarbeitet.
4. Unterbrochener Pull setzt den Cursor nicht vorzeitig fort.

**Fertig:** Konflikte und Verbindungsabbrüche gefährden keine bereits
gespeicherten Eingaben.

**Scope-Grenzen (dokumentiert):**
- Geräte-Abnahmen (echtes Android: LAN/HTTPS/Offline-Neustart) bleiben offen —
  kein Gerät verfügbar (Blocker, wie Schritt 8/9).
- Keine Automatik-Sync, keine Cloud, keine Hintergrundausführung (wie Schritt 9).
- QR-Kopplung = später (Gerätetoken-Modell bleibt).

## Design-Entscheidungen (Arbeitsstand, bei Umsetzung zu verfeinern)

### D1 — Push-Operationstypen
- `SyncOperationType` erweitern: `expense` (bestehend), `correction`
  (in-place-Korrektur mit `expectedBaseRevision`), `reversal` (Storno einer
  Buchung), `archive` (Archivierung/Stornierung als Archivauslösung —
  Klärung bei Batch 2/3).
- Payload-Shapes: `correction` = `{bookingId, expectedBaseRevision, date?,
  note?, accountId?, totalAmount?, splits?}` (analog `CorrectionCommand`),
  `reversal` = `{bookingId, expectedBaseRevision, note?}`.
- Envelope bleibt `{operationId, type, payload, payloadHash, createdAtUtc}`;
  Idempotenz (Gerät, OperationId) und kanonischer Hash unverändert.

### D2 — Revisionserhöhung beim Sync-Push
- Neue Sync-Buchungen und Korrekturen erhöhen `BaseRevision` wie die
  Desktop-Pfade (Session-API/Korrektur). Die Push-Antwort `revision` bleibt
  die Basisrevision der Antwort (wie heute), die mobile Quittung speist
  `bookings.base_revision` weiterhin aus `response.revision`.
- **Prüfpunkt:** Konsistenz zwischen `sync_changes.Revision` (Buchungs-
  Changelog-Zeile, `booking.BaseRevision`) und dem `revision` der Push-
  Antwort; Doku in `docs/step-9/sync-contract.md` nachziehen.

### D3 — Konfliktliste (mobil)
- Eigene lokale Tabelle `sync_conflicts (booking_id, operation_id, reason,
  conflict_json, created_at_utc, resolved_at_utc)`; ein Eintrag pro
  Konfliktereignis (409 payload_mismatch, Revisionskonflikt,
  Herkunfts-/Generationskonflikt).
- UI: eigene Liste im Eingaben-Tab (oder eigener Bereich), Einträge mit
  Grund + Zeit; „Erneut einreichen" = kontrollierte Wiederholung der
  eingefrorenen Operation (gleiche OperationId/Inhalt) bzw. sichtbarer
  Hinweis bei Generations-/Herkunftswechsel. Kein stilles Überschreiben,
  kein Verwerfen — `confirmed` bleibt gesperrt.
- `queued`/`rejected` bleiben wie bisher; `sending` bleibt eingefroren.

### D4 — Pull-Übernahme gebuchter Änderungen
- `GET /changes` bleibt wie Schritt 9 (Id-Cursor, `complete`).
- Mobile übernimmt `booking`-Änderungen: Buchung mit `revision >` lokalem
  `base_revision` als **Schreibschutz** markieren (Lokaleingabe zu dieser
  Buchung bleibt erhalten und gesperrt; keine stille Überschreibung).
  Stammdaten-Änderungen → Bootstrap-Refresh (wie Schritt 9).
- **Nicht quittierte Operationen bei Pull erhalten:** Outbox-`sending`-
  Operationen werden beim Pull nicht angefasst; nach Pull-Abbruch (Cursor
  nicht fortschreiben) bleibt alles wie gehabt (Abnahme 4).

### D5 — Operationsarchiv
- `sync_operations` bleibt unverändert (besteht bereits seit Schritt 9,
  wird nie gelöscht). Die Push-Antwort liefert die Buchungs-Id; das
  Operationsarchiv ist damit der Nachweis für spätere Wiederabstimmung
  (Schritt 17). Kein zusätzliches Archiv needed — nur dokumentieren.

## Batches

- **1 — Host: Operationstypen + Revisionserhöhung** (D1/D2): Push akzeptiert
  `correction`/`reversal`; atomare Verarbeitung über
  `CorrectionService`/Storno-Service; Idempotenz + Changelog wie `expense`;
  Api-Tests (Revisionserhöhung, Idempotenz, 409 bei fremder Basisrevision).
- **2 — Mobil: DB-Ebene** (D3/D4): `sync_conflicts`-Tabelle + Repository-
  pfad; Booking-Überlagerung mit Schreibschutz; Tests gegen echte SQLite
  (`node:sqlite`, wie `sync-outbox.spec.ts`).
- **3 — Mobil: SyncService + UI** (D3/D4): Konfliktliste im Eingaben-Tab,
  erneute Einreichung, Pull-Übernahme; Komponenten-/Service-Tests.
- **4 — Integration/Abnahme:** E2E-Smoke (Desktop + Mobil ändern dieselbe
  Ausgabe → Konflikt sichtbar; Archiv-/Kategorie-Fall; Korrektur vor erstem
  Sync; abgebrochener Pull), Abnahmedoku `docs/step-10/`, Index-Update.

## Offene Punkte / Klärungen

- Genau Payload-Shape + Fehlercodes für `correction`/`reversal` bei Batch 1
  fixieren (an `CorrectionCommand`/Storno-Command koppeln).
- `archive`-Semantik (Storno vs. Archiv-Flag) vor Batch 2/3 klären —
  Plan nennt „Storno-/Archivübertragung".