# Lario

Lokale Finanzplanung für den eigenen Haushalt: ASP.NET-Core-Host (Linux) mit Web-Oberfläche
und unabhängige Android-Ausgabenerfassung (ab Schritt 2/8). Planung und Abnahmekriterien:
`docs/Finanzplanung_Implementierungsplan.md` (maßgeblich), fachlicher Rechenvertrag:
`docs/step-0/rechenvertrag.md`.

## Technologie (fixiert in Schritt 1)

| Bereich | Wahl | Fixiert in |
|---|---|---|
| .NET | .NET 10.0.112 SDK | `global.json` |
| Web-UI | Angular 22.2 (workspace `frontend/`, Apps `host` + `mobile`) | `frontend/package.json` + Lockfile |
| Mobile | Capacitor 8.5.3 + `@capacitor-community/sqlite` 8.1.1 (eigener dauerhafter SQLite-Speicher) | `frontend/package.json` + Lockfile, `frontend/capacitor.config.ts` |
| Android | Gradle 8.14.3, AGP 8.13.0, compileSdk/targetSdk 36, minSdk 24, JDK 21 (Build), Android SDK platform 36 + build-tools 36.0.0 | `frontend/android/` (generiert, committet) |
| OpenAPI | eingebauter .NET-OpenAPI (`Microsoft.AspNetCore.OpenApi` 10.0.12); TypeScript-Client via `openapi-typescript-codegen` 0.31.0 | `Directory.Packages.props`, `frontend/package.json` |
| Lint | ESLint 10.12.0 flat config + `@angular-eslint` 22.5 | `frontend/package.json` + Lockfile |
| Tests | xUnit 2.9.3 / .NET 10; Frontend: Vitest 5.0.3 (Angular-Unit-Test-Builder) | `Directory.Packages.props`, `frontend/package.json` |

Patchstände werden bei Upgrades bewusst geändert und in Commit-Nachrichten begründet
(keine stillen Major-Upgrades).

## Aufbau

```
Lario.slnx                 Solution (net10)
src/
  Lario.Domain/            Werte, Regeln, Invarianten — keine HTTP/EF/UI-Abhängigkeit
  Lario.Application/       Anwendungsfälle, Domain + gezielte Schnittstellen (ab Schritt 3)
  Lario.Infrastructure/    EF Core 10 / SQLite, Migrationen, Datenablage-Pfade (ab Schritt 3)
  Lario.Host/              API, Web-UI (wwwroot), /api/health, /api/version
tests/
  Lario.Domain.Tests/      xUnit-Tests: Money, Stammdaten-Invarianten, Anfangsbestands-Regeln (34)
  Lario.Infrastructure.Tests/  xUnit-Tests: Datenpfade, SQLite-Persistenz/Idempotenz (24)
frontend/                  Angular-Workspace
  apps/host/               Web-App (Build → src/Lario.Host/wwwroot)
  apps/mobile/             Android-App (Capacitor; Browser-Vorschau via npm start:mobile)
  capacitor.config.ts      Capacitor-Konfiguration (appId de.lario.app)
  android/                 natives Android-Projekt (via `cap add android` generiert)
  openapi.json             Spec-Snapshot der Host-API (generate:client)
```

## Voraussetzungen

- .NET 10 SDK (Version via `global.json`): `dotnet --version`
- Node.js 22.x + npm (Angular 22)
- APK-Bau: JDK 21 (`~/tools/jdk-21`), Android SDK mit platform 36 + build-tools 36.0.0
  (`~/tools/android-sdk`); Installation auf dem Gerät: `adb`

## Build und Tests (reproduzierbar)

```bash
# .NET: Solution bauen + alle Tests
dotnet build Lario.slnx
dotnet test Lario.slnx

# WICHTIG: IMMER -m:1 UND explizite Locale-Settings setzen (PI-Culture/PI-Language
# auf C/POSIX führen sonst zu Failures, die es nicht gibt — de-DE ist die Ziel-Locale).
# Ohne diese Flags: Fehlschläge bei Kontostand-/Datumsformat-Tests sind SCHEINFEHLER.
#   dotnet test Lario.slnx -m:1 -- DIENV.DEFAULT_UI_LANGUAGE=de-DE DIENV.DEFAULT_CULTURE=de-DE
# oder die Testprojekte einzeln: dotnet test tests/Lario.Api.Tests/Lario.Api.Tests.csproj
#
# Bekannter Flaky-Test: Lario.Infrastructure.Tests SyncRaceTests.A7_Simultane
# Versendung_derselben_OperationId_erzeugt_genau_eine_Buchung — unter Last
# (parallele Testläufe) kann der SQLite-Busy-Timeout (2 s) greifen; bei
# Einzelwiederholung grün. Nur bei diesem einen Test als flaky werten, wenn
# die Wiederholung grün ist — sonst echten Fehler behandeln.

# Frontend: Abhängigkeiten, Lint, Build beider Apps, Tests
cd frontend
npm ci
npm run lint        # ESLint (host + mobile)
npm run build       # ng build host + ng build mobile
npm test            # Vitest (headless; host + mobile)
```

## Host starten (mit Web-UI)

```bash
# 1) Frontend bauen (wird bei dotnet build des Hosts nach wwwroot kopiert)
cd frontend && npm ci && npm run build:host

# 2) Host bauen und starten
cd ..
dotnet build src/Lario.Host/Lario.Host.csproj
DOTNET_ROOT=$HOME/.dotnet \
  ./src/Lario.Host/bin/Debug/net10.0/Lario.Host
# → http://127.0.0.1:8080            (SPA)
# → http://127.0.0.1:8080/api/health (JSON: {"status":"ok","dataDirectory":...})
# → http://127.0.0.1:8080/api/version
# → http://127.0.0.1:8080/openapi/v1.json (OpenAPI-Spec der Host-API)
```

Die Kestrel-Bindung ist explizit und wird über die Konfiguration gesteuert
(`ASPNETCORE_URLS`/launchSettings sind damit nicht wirksam):

| Schlüssel | Default | Bedeutung |
|---|---|---|
| `Lario__Http__Address` | `127.0.0.1` | `0.0.0.0` für den Zugriff aus dem Heimnetz |
| `Lario__Http__Port` | `8080` | HTTP-Port |
| `Lario__Https__Address` | `127.0.0.1` | Bindungsadresse des HTTPS-Endpunkts |
| `Lario__Https__Port` | `8443` | HTTPS-Port |
| `Lario__Https__CertificateFile` / `Lario__Https__CertificateKeyFile` | — (leer) | PEM-Zertifikat + PEM-Schlüssel; HTTPS wird **nur** aktiviert, wenn beide gesetzt sind |

### HTTPS für den LAN-Prototyp (Schritt 2)

Beispiel: selbstsigniertes Testzertifikat für die Heimnetz-IP (NUR für den
Prototyp; in Schritt 9 folgt die gezielte Trust-Konfiguration):

```bash
openssl req -x509 -newkey rsa:2048 -nodes -days 30 \
  -keyout /tmp/lario-key.pem -out /tmp/lario-cert.pem \
  -subj "/CN=192.168.1.226" \
  -addext "subjectAltName=IP:192.168.1.226,IP:127.0.0.1,DNS:localhost"

DOTNET_ROOT=$HOME/.dotnet \
  Lario__Http__Address=0.0.0.0 Lario__Https__Address=0.0.0.0 \
  Lario__Https__CertificateFile=/tmp/lario-cert.pem \
  Lario__Https__CertificateKeyFile=/tmp/lario-key.pem \
  ./src/Lario.Host/bin/Debug/net10.0/Lario.Host
# → https://192.168.1.226:8443 (Zertifikat muss auf dem Android-Gerät
#    im Truststore installiert sein; Zertifikatsprüfung bleibt aktiv)
```

> **Hinweis zu dieser Maschine:** Der .NET-SDK liegt unter `/usr/share/dotnet`,
> das Microsoft-AspNetCore-Runtime-Framework aber nur unter `~/.dotnet/shared`.
> `dotnet run` / `dotnet <dll>` (Muxer) finden das Framework nicht;
> das Apphost-Executable mit `DOTNET_ROOT=$HOME/.dotnet` schon. Auf Systemen,
> bei denen SDK und Runtime nebeneinander installiert sind, genügt
> `dotnet run --project src/Lario.Host --urls http://localhost:8080`.

Das Web-Frontend ruft die API relativ zum eigenen Origin auf
(`OpenAPI.BASE = ''` in `frontend/apps/host/src/app/app.config.ts`), deshalb
funktioniert der Host auf jedem Port/jedem Rechner. Im Angular-Devserver
(`npm start`) übernimmt `proxy.conf.json` die Weiterleitung `/api` → `localhost:8080`.

### Datenverzeichnis

Wird beim Host-Start angelegt (idempotent — Neustart erzeugt keine zweite Ablage):

1. `Lario:DataDirectory` (appsettings oder `Lario__DataDirectory`), falls gesetzt
2. sonst `$XDG_DATA_HOME/lario`
3. sonst `~/.local/share/lario`

Die SQLite-Datei (`lario.sqlite`) erscheint dort ab Schritt 3.

Ab Schritt 7a liegen Beleg-Originaldateien zusätzlich in
`<Datenverzeichnis>/attachments/` (serverseitig erzeugte Namen, außerhalb
der öffentlich ausgelieferten Weboberfläche; Zugriff nur über
authentifizierte API-Endpunkte). Die maximale Bilddateigröße ist über
`Lario:Attachments:MaxBytes` konfigurierbar (Default 10.000.000 Byte =
10 MB); Kestrel- und Multipart-Limits leitet der Host davon ab
(`MaxBytes + 1 MB`), damit überdimensionierte Uploads bereits vor dem
Puffern mit 413 abgewiesen werden.

## OpenAPI-Client generieren

```bash
# Host muss laufen; erzeugt openapi.json (Spec-Snapshot) +
# apps/host/src/generated/ (fetch-Client, von ESLint ausgenommen).
# app.config.ts setzt danach die Basisadresse außerhalb des generierten Codes.
cd frontend
npm run generate:client   # liest http://localhost:8080/openapi/v1.json
```

## Mobile App (Android, Schritt 2 Prototyp)

```bash
cd frontend
npm run build:mobile    # Build → dist/mobile/browser
npx cap sync android    # Web-Assets + SQLite-Plugin in android/ kopieren
cd android
JAVA_HOME=~/tools/jdk-21 ANDROID_HOME=~/tools/android-sdk ./gradlew assembleDebug
# → app/build/outputs/apk/debug/app-debug.apk

adb install -r app/build/outputs/apk/debug/app-debug.apk   # auf dem Gerät
```

Die App zeigt: dauerhaften lokalen Speicher (SQLite via Capacitor-Plugin),
ein Host-Verbindungsfeld (HTTP/HTTPS, Protokoll wählbar) mit Test-Button gegen
`/api/health` und die Eintragsliste. Browser-Vorschau ohne Android-Paket:
`npm start:mobile` (Speichern ist dort bewusst deaktiviert — der lokale
Speicher existiert nur im Native-Paket).

**Hinweis (Buildumgebung):** `cap sync` nach jedem Web-Ändern, dann `assembleDebug`.
Das Debug-APK ist für Testgeräte gedacht; das Signieren für den Release erfolgt
in Schritt 18 (dort auch der eigene, nicht committete Signierschlüssel).

**LAN-Verbindung & Zertifikatsvertrauen (Android):**

- Der Hostabruf (`/api/health`) läuft über **CapacitorHttp** (in
  `frontend/capacitor.config.ts` aktiviert): `fetch` wird im WebView auf den
  nativen Netzwerk-Stack umgeleitet — dadurch kein
  WebView-Mixed-Content-Problem (HTTPS-App + HTTP-Host) und keine
  CORS-Einschränkung. Im Browser (ng serve) bleibt der reguläre Web-Fetch
  aktiv.
- Netzwerkregeln (im `AndroidManifest.xml` verankert), als
  variantenspezifische Ressourcen getrennt — `<debug-overrides>` erlaubt
  laut Android-Schema nur `<trust-anchors>`, keine Cleartext-Umschaltung:
  - `frontend/android/app/src/main/res/xml/network_security_config.xml`
    (Basis, **Release-Builds**): **kein Cleartext**, Vertrauensanker =
    System-CAs + **Nutzer-CAs** (dadurch wird das auf dem Gerät
    installierte self-signed Test-Zertifikat/CA verifiziert).
  - `frontend/android/app/src/debug/res/xml/network_security_config.xml`
    (**Debug-Builds** ersetzen die Basisdatei): zusätzlich Cleartext für
    den dokumentierten **HTTP-LAN-Testweg** im Debug-APK.
  - Verifiziert über den AGP-Resource-Merger (Debug wählt die
    `src/debug`-Datei, Release nur `src/main`) und den Debug-APK-Inhalt
    (`aapt2 dump xmltree`: `cleartextTrafficPermitted=true` nur im
    Debug-APK). Zertifikatsprüfung wird nicht abgeschaltet (kein
    Wildcard, kein Bypass).
- HTTPS-Testweg: PEM-Zertifikat auf dem Gerät in den
  **Nutzer-Truststore** installieren (Einstellungen → Sicherheit →
  Vertrauenswürdige Zertifikate), dann Host-URL auf `https://…:8443` setzen.

## Mobile Offline-Erfassung (Schritt 8)

Die App ist eine Tab-Shell mit drei Views — **Erfassen** (Startansicht),
**Eingaben** (lokale Buchungen anzeigen/ändern/verwerfen), **Einrichtung**
(Host-Verbindung + Stammdaten-Snapshot). Im Browser ohne natives Plugin
zeigt die Shell eine klare Fallback-Meldung (kein lokaler Speicher;
die Erfassung läuft nur im Android-Paket).

**Lokale Datenbank** (Capacitor-SQLite, DB-Name `lario`; der
Schritt-2-Prototyp-Speicher ist ersetzt): `meta`, `bookings`, `splits`,
`outbox`, `drafts` sowie die vier Snapshot-Tabellen `accounts`, `pools`,
`categories`, `tax_categories`. Alle EUR-Beträge sind ganzzahlige
Centwerte (SQLite `INTEGER`); keine float/double.

**Speichern einer Ausgabe** ist eine einzige atomare `executeSet`-
Transaktion (Buchung + Splits + Outbox-Zeile + Zähler); eine
Doppeltipp-Sperre blockt zweites Speichern, bis die erste Transaktion
committed ist. Splits müssen sich exakt zum Gesamtbetrag summieren;
Referenzen (Konto, Pools, Kategorien, Steuerkategorien) werden vor der
Transaktion gegen den lokalen Snapshot validiert.

**Outbox:** Jede Ausgabe erzeugt genau eine Outbox-Zeile mit
Operations-ID `op-<JJJJ>-<MMDD>-<seq>` (JJJJ/MMDD aus der
Geräteluftzeit, `seq` = persistierter monotoner Geräte-Zähler, niemals
zurückgesetzt) und dem Payload-Hash `sha256:<64-hex>` (SHA-256,
reine TS-Implementierung; NIST-Referenzwerte in den Tests).

**Einrichtung:** Login am Host, dann Laden der vier Stammdaten-Listen
und atomares Snapshot-Replace in EINER lokalen Transaktion zusammen mit
den Zugangsdaten (inkl. Sitzungstoken). Abmelden widerruft den Token
best-effort und löscht die auth-Meta; der Snapshot bleibt verfügbar,
damit die Offline-Erfassung ohne Host weitergeht.

**Grenzen in Schritt 8:** Die Outbox wird nur lokal angelegt und
gepflegt — **gesendet wird nichts** (Senden, Idempotenz am Host und
Abstimmung sind Schritt 9). Keine Kamera/Dateiimport/OCR und keine
Portfolios/Aktien (spätere Erweiterungen).

**Tests:** Die Unit-/UI-Tests nutzen eine Fake-DB, die den Vertrag des
`@capacitor-community/sqlite`-Plugins 8.1.1 spiegelt (gegen die
Android-Quelle verifiziert: `executeSet`/`run`-Transaktionsdefault,
`values`-Pflichtfeld, native Transaktions-Methoden); die
Schema-Statements laufen zusätzlich gegen echte SQLite (`node:sqlite`).
Die UI-Tests fahren die echten Routen über `RouterTestingHarness`.
Der endgültige Nachweis bleibt die Geräte-Abnahme.

## Entwicklungszustand

**Schritt 2 (Android-/LAN-Prototyp): abgeschlossen, abgenommen** (11. Okt. 2026)
(Details: `.tasks/step-2-android-prototyp.md`):

- **LAN-Prototyp:** Host bindet explizit über `Lario__Http__*` / `Lario__Https__*`
  (Default Loopback:8080; `0.0.0.0` für Heimnetz), optionaler HTTPS-Endpunkt
  (PEM, Default 8443). Verifiziert: HTTP + HTTPS (CA-verifiziert) auf Loopback
  und Heimnetz-IP.
- **Mobile-App:** eigenes `mobile`-Projekt im Angular-Workspace, Capacitor 8 +
  `@capacitor-community/sqlite` 8.1.1, Android-Plattform in `frontend/android/`
  (committet, Build-Artefakte gitignore-d). Debug-APK baut (`gradlew assembleDebug`).
  Offline-fähig: ohne Host und ohne Internet starten/speichern; Host-URL wird
  lokal in der App-Datenbank gehalten und ist jederzeit änderbar.
  **Zoneless-Change-Detection:** Angular läuft in diesem Projekt zoneless
  (kein zone.js); asynchrone UI-Zustände sind deshalb Signals, damit Werte
  nach `await` (Geräte-ID, Einträge, Speichern-/Host-Ergebnisse) ohne
  User-Event sichtbar werden (Gerätebefund OnePlus 9 behoben).
- **Tests:** Vitest im Angular-Workspace (host 2, mobile 23) — u. a. Browser-Abbruchpfad,
  Cent-Validierung (inkl. 13-Stellen-Grenze), Geräte-ID-Stabilität über Neustart,
  Host-Health-Checks, der SQLite-Plugin-Vertrag (open ohne createConnection
  schlägt fehl, RO-Connection nur bei expliziter Anlage, `values`-Pflichtfeld;
  der Service nutzt durchweg die RW-Connection) sowie Zoneless-DOM-Tests
  (asynchrone Zustände ohne manuelles `detectChanges()` sichtbar).
  **Hinweis:** Diese Tests simulieren das Native-Backend (Fake nach
  Plugin-Vertrag); der endgültige Nachweis bleibt die Geräte-Abnahme.

**Geräte-Abnahmen bestanden** (OnePlus 9, finales Debug-APK, 11. Okt. 2026):
Offline-Dauertest (Speichern, App-Kill, Neustart, Wiederfinden), Host über
LAN erreichen (HTTP und HTTPS mit installiertem Zertifikat), bei
ausgeschaltetem Host weiter speichern.

**Schritt 3 (Stammdaten, Anfangsbestand, erste Migration): implementiert** (12. Okt. 2026),
Branch `step/3-stammdaten` — wartet auf Nutzerabnahme/Push/Merge
(Details: `.tasks/step-3-stammdaten.md`):

- **Stammdaten (Domain):** Konten (Typ, Zinsflagge), Pools, Kategorien/Unterkategorien,
  separate Steuerkategorien/Unterkategorien und vererbbare Steuer-Voreinstellungen
  (eigene explizite Voreinstellung gewinnt; sonst Vererbung vom nächsten Vorfahren mit
  `inheritToChildren=true`). Zyklus- und Referenzprüfung, Archivierung statt Löschung
  (Statuswechsel erhöht `baseRevision`).
- **Journal-Kern:** `Booking` + signierte `AccountPosting`/`PoolPosting` (Cent, `long`),
  Anfangsbestand als Buchungstyp `OpeningBalance` (Stichtag + explizite Pool-Verteilung;
  sichtbarer nicht zugeordneter Rest; **keine Einnahme**). Alle Salden werden aus dem
  Journal abgeleitet — keine gesondert gepflegten Saldo-Felder (Rechenvertrag §3.2/§3.7).
- **Anwendungsfälle:** `MasterDataAdmin` (Anlage/Archivierung/Voreinstellungen),
  `OpeningBalanceService` (idempotent: gleicher Id + gleicher Inhalt → Bestätigung ohne
  Duplikat; gleicher Id + anderer Inhalt → sichtbarer Konflikt), `BalanceQueryService`.
- **Datenhaltung:** EF Core 10 + SQLite, erste Migration (`Migrations/`), `Migrate()` bei
  Hoststart. Plan-Referenzfall als Integrationstest auf echter SQLite: Hauptkonto 1.000 €,
  700 € Flex + 300 € Freizeit → Kontosumme = zugeordnete Summe = 1.000 €, Einnahmen 0 €;
  Teilzuordnung lässt sichtbaren Rest; Wiederholung erzeugt keine zweite Buchung.
- **Tests:** `dotnet test Lario.slnx` → 58/58 grün (Domain 34, Infrastructure 24,
  davon 16 echte-SQLite-Integrationstests).

Nächster Schritt: 8 — Produktive mobile Offline-Erfassung (in Arbeit,
Details: `.tasks/_index.md`).

## Manuelle Synchronisation (Schritt 9)

In der mobilen Einrichtung verbindet „Verbinden & Stammdaten laden“ das Gerät mit
seinem eigenen widerrufbaren Zugang. Im Tab „Eingaben“ startet „Synchronisieren“
die Übertragung manuell und zeigt Quittungen, Ablehnungen und Fehler. Bei unklarer
Antwort erneut synchronisieren; die eingefrorene Eingabe wird identisch wiederholt.
Die Desktop-Seite „Geräte“ (`/geraete`) zeigt gekoppelte Geräte und ihren Widerruf.
Ein Widerruf verhindert Sync; lokale Offline-Erfassung bleibt möglich.

Der automatisierte Durchstich mit 20 Ausgaben, echten SQLite-Dateien, Hostneustart,
Antwortverlust, Wiederholung und Widerruf läuft über `bash scripts/test-step9-sync.sh`.
Details und verbleibende Android-Abnahmen: [docs/step-9/integration-smoke.md](docs/step-9/integration-smoke.md).
Wire-Vertrag und Konfliktverhalten: [docs/step-9/sync-contract.md](docs/step-9/sync-contract.md).
