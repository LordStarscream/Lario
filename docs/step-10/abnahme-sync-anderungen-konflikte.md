# Schritt 10 — Sync-Änderungen + Konflikte: Abnahme (Batch 4)

Dieser Batch schließt Schritt 10 ab: die vier Abnahmeszenarien aus dem
Implementierungsplan werden als wiederholbare E2E-Smoke-Tests auf
Host-Seite abgebildet und gegen eine echte SQLite-Datenbank verifiziert.
Die Mobil-Seite (Konflikt-Markierung, Pull-Übernahme, `resubmit()`) ist in
Batch 3 implementiert und durch die mobilen Sync-Tests gedeckt.

## Abnahmeszenarien und Abdeckung

| # | Szenario (Implementierungsplan) | Host-Seite (diese Tests) | Mobil-Seite |
|---|--------------------------------|--------------------------|-------------|
| 1 | Desktop und Handy ändern dieselbe Ausgabe | Korrektur erhöht Revision + schreibt Changelog-Zeile; `baseRevision`/Betrag aktuell | Konflikt-Markierung + `resubmit()` (Batch 3, Mobile-Tests) |
| 2 | Änderung an offline archivierter Kategorie | Archivierung erscheint im Changelog; Status `archived` sichtbar | Snapshot-Abgleich (Batch 2/3, Mobile-Tests) |
| 3 | Ausgabe + Korrektur vor erster Synchronisation | Beide Sync-Pushes geordnet verarbeitet (Rev 1 → 2), Idempotenz | Outbox-Reihenfolge (Batch 3, Mobile-Tests) |
| 4 | Unterbrochener Pull setzt Cursor nicht vorzeitig fort | Wiederholtes Changelog-Lesen idempotent, kein Serverzustand-Change | Cursor-Führung mobil (Batch 3, Mobile-Tests) |

## Tests

`tests/Lario.Api.Tests/Step10SyncE2ESmokeApiTests.cs` (8 Tests) fährt je
einen vollständigen Sync-Fluss gegen die echte SQLite-Datenbank
(`LarioApiFactory`):

1. `DesktopKorrekturNachMobilPush_ErhoehtRevisionUndSchreibtChangelog` —
   Mobil pusht Ausgabe (Rev 1); Desktop korrigiert über die Session-API;
   der Pull erhält die Änderungszeile mit Revision > 1.
2. `DesktopKorrektur_BuchungHatErhoehteBaseRevision` — nach der Korrektur
   trägt die Buchung `baseRevision = 2` und den neuen Betrag (kein
   stiller Verlust).
3. `KategorieArchiviert_PullErhaeltStammdatenAenderungszeile` — die
   Archivierung fügt eine weitere Kategorie-Changelog-Zeile hinzu
   (Anlage erzeugte bereits eine; Changelog append-only).
4. `KategorieArchiviert_BootstrapZeigtStatusArchived` — der Status ist
   nach der Archivierung als `archived` sichtbar.
5. `KorrekturVorErstemSync_BeidePushesGeordnetVerarbeitet` — Ausgabe- und
   Korrektur-Push (vor jedem Pull) werden geordnet zu Revision 1 → 2
   verarbeitet.
6. `KorrekturVorErstemSync_WiederholungIstIdempotent` — Wiederholung
   derselben Korrektur-Operation ist `already_processed` (D5); Revision
   bleibt 2.
7. `AbgebrochenerPull_ErneuterLeseliefertIdentischeAenderungen` —
   wiederholtes Changelog-Lesen mit demselben Cursor ist idempotent.
8. `AbgebrochenerPull_ZukunftweisenderCursorOhneAenderungen` — ein
   zukunftweisender Cursor liefert keine Änderungen.

Die Push-Envelope-Shape entspricht `Step10SyncOperationTypesApiTests`
(Einzel-Operation pro Push mit `payloadHash`). Die Session-Korrektur
(`POST /api/v1/bookings/{id}/corrections`) wird wie eine Neuanlage
validiert; der Einzel-Split trägt die neue Summe.

## Ausführen

```bash
dotnet test tests/Lario.Api.Tests/Lario.Api.Tests.csproj \
  --filter "Step10SyncE2ESmokeApiTests" -m:1 -- \
  DIENV.DEFAULT_UI_LANGUAGE=de-DE DIENV.DEFAULT_CULTURE=de-DE
```

## Ergebnis

Am 9. Dezember 2026 ausgeführt (`~/.dotnet/dotnet test`, da das
AspNetCore-Runtime auf dieser Maschine nur unter `~/.dotnet/shared` liegt):
elle 8 E2E-Tests bestanden; das gesamte `Lario.Api.Tests`-Projekt blieb
grün (174 Tests, 0 Fehler, 0 übersprungen).

## Noch offen (manuell / Gerät)

Diese headless Host-Tests ersetzen keine Android-Abnahme. Offen bleiben
die echten Gerätetests: dauerhafte Offline-Speicherung, Appneustart mit
offener Outbox, HTTPS/LAN-Zertifikatsvertrauen und die sichtbare
Konflikt-Bearbeitung auf dem Gerät (Batch-3-Flows 409 → Konflikteintrag →
`resubmit()`). Siehe `.tasks/step-10-sync-anderungen-konflikte.md`.