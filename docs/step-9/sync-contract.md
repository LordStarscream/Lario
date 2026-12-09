# Schritt 9 — implementierter Synchronisationsvertrag

Maßgeblich für DTOs ist `frontend/openapi.json`; beide Oberflächen verwenden die
hieraus generierten Clients. Alle Pfade beginnen mit `/api/v1/sync`.

| Endpunkt | Zugang | Zweck |
|---|---|---|
| `POST /pair` `{name}` | Sitzungstoken | Gerät anlegen; Antwort enthält `id`, `token` |
| `GET /devices` | Sitzungstoken | Geräte auflisten; ohne Klartexttoken |
| `DELETE /devices/{id}` | Sitzungstoken | Gerät widerrufen |
| `POST /bootstrap` | Gerätetoken | Konsistente Stammdaten mit `cursor`, `dbGeneration`, `protocolGeneration` |
| `POST /push` | Gerätetoken | `{operationId,type,payload,payloadHash,createdAtUtc}`; `type` = `expense` \| `correction` \| `reversal` |
| `GET /changes?cursor=N&limit=200` | Gerätetoken | `{cursor,complete,truncated,changes}` |

Push bestätigt nur mit `ack: true`, passender `bookingId`, gültiger Revision und
passender Protokollgeneration. Status ist `accepted` oder `already_processed`.

### Push-Operationstypen (Schritt 10, Batch 1)

Der Typ bestimmt das Payload-Shape; alle drei Typen werden atomar mit
Idempotenznachweis und Changelog-Zeile in einer Transaktion verarbeitet
(Anwendungsfälle `ExpenseService`, `CorrectionService`, `ReversalService` —
dieselbe SQLite-Transaktion und derselbe Changelog-Weg wie bei `expense`).

- `expense`: `{id, date, totalAmount, accountId, note?, splits, expectedBaseRevision?}`
  (ExpenseCommand-Shape, neue Buchung).
- `correction`: `{bookingId, expectedBaseRevision, date?, note?, accountId?,
  totalAmount?, splits?, allocations?}` — In-place-Korrektur einer bestehenden
  Buchung (CorrectionCommand-Shape); `null`-Felder bleiben unverändert. Die
  Envelope-`operationId` ist der Idempotenzschlüssel der Korrektur-Historie.
- `reversal`: `{id, bookingId, expectedBaseRevision, date, note?}` — Storno
  eines Originals. `id` ist die gerätegenerierte stabile Id der neuen Storno-
  Buchung (Idempotenzschlüssel des Stornos), `bookingId` das Original.
  Abweichung von der D1-Skizze (`{bookingId, expectedBaseRevision, note?}`):
  `ReversalSpec` verlangt Id und Fachdatum, daher sind `id` und `date`
  Pflichtfelder.

**Antwort-Semantik (D2):** `response.bookingId` ist die *Ziel*-Buchung der
Operation — bei `expense`/`correction` die entstandene bzw. korrigierte
Buchung, bei `reversal` das **Original** (nicht die Storno-Buchung);
`response.revision` ist die aktuelle Server-`base_revision` dieser Ziel-
Buchung nach der Operation. Die mobile Quittung speist `bookings.base_
revision` weiterhin aus `response.revision`; für alle drei Typen deckt sich
dieser Wert mit der `revision` der Changelog-Zeile (`sync_changes`). Die
Storno-Buchung selbst erreicht das Gerät über den Pull (Neu-Zeile für die
Storno-Buchung, Revisions-Zeile für das Original).

Fehler: gleicher Inhalt + gleiche Operation-Id → `already_processed`
(idempotent, keine zweite Buchung/Korrektur/Storno); gleicher Inhalt, aber
fremde `expectedBaseRevision` → 409 `domain_conflict` (kein Last-Write-Wins);
gleiche Operation-Id mit anderem Inhalt → 409 `payload_mismatch`; Schema-
fehler/unbekannter Typ → 400 `validation_error`. Keine dieser Ablehnungen
ändert Salden oder Journal.
Die lokale Quittierung bindet die Operation an den Hash ihres eingefrorenen Inhalts.
Der Host behandelt gleiche Operation/gleichen Inhalt idempotent; die stabile
Buchungs-ID verhindert zusätzlich Duplikate nach einer erneuten Kopplung.

`queued` wird vor Netzwerkzugriff atomar `sending`. Antwortverlust/401/Netzfehler
lassen den Inhalt eingefroren. HTTP 400 wird `rejected` mit sichtbarem Grund und ist
korrigierbar. HTTP 409 bleibt `sending` mit sichtbarer Konfliktmeldung; kontrollierte
Abstimmung erforderlich, kein stilles Überschreiben oder Verwerfen. Nur eindeutig
quittierte Eingaben werden `confirmed` und bleiben unveränderbar.

Vor Push wird ein Bootstrap geladen und die gespeicherte Generation geprüft.
Generationwechsel stoppt ohne lokale Eingaben zu löschen oder die alte Generation
zu ersetzen. Snapshot, Cursor und Generationen werden gemeinsam atomar gespeichert.
Pull-Seiten werden mit der letzten Änderungs-ID weitergelesen; der Antwortcursor ist
die obere Grenze der Leseansicht und wird erst bei vollständiger Übernahme gespeichert.
Stammdatenänderungen lösen einen neuen konsistenten Snapshot aus. Fremde Buchungen
werden in Schritt 9 noch nicht lokal übernommen (Schritt 10).

Die Einrichtung lädt nach Login und Pair einen Bootstrap mit Gerätetoken. Snapshot,
Verbindung und Sync-Meta werden in einer lokalen Transaktion übernommen; bei Fehler
wird die neue Kopplung best effort widerrufen und die vorherige Verbindung erhalten.
Hostbindung (`sync.host`) und Generationen bleiben beim Abmelden erhalten. Ein
Hostwechsel mit vorhandenen Eingaben benötigt kontrollierte Geräteabstimmung.
Neukopplung zum selben Host und derselben Generation erhält offene Sendungen.
Setup, Health und Synchronisation teilen eine Sperre für die Client-Konfiguration.

Die bisherige lokale Zugangsdatenablage aus Schritt 8 bleibt bestehen; eine native
Keystore-Anbindung ist in diesem Stand nicht umgesetzt. LAN/HTTPS, gezieltes
Zertifikatsvertrauen und dauerhafte Speicherung sind auf echtem Android erneut zu
prüfen. Zertifikatsprüfung bleibt aktiv. Testumfang und Grenzen stehen in
[integration-smoke.md](integration-smoke.md).
