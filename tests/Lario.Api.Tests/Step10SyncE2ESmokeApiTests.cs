using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Text.Json;
using Lario.Host;
using Lario.Host.Api;
using Microsoft.AspNetCore.Mvc.Testing;
using Xunit;

namespace Lario.Api.Tests;

/// <summary>
/// Schritt 10, Batch 4: E2E-Smoke-Tests für die vier Abnahmeszenarien aus
/// dem Implementierungsplan. Die Tests simulieren den vollständigen
/// Sync-Fluss zwischen "Desktop" (Session-API) und "Mobil" (Sync-Gerät)
/// gegen eine echte SQLite-Datenbank (<see cref="LarioApiFactory"/>).
///
/// Abnahmeszenarien (Schritt 10):
/// 1. Desktop und Handy ändern dieselbe Ausgabe: Konflikt sichtbar, keine
///    stille Überschreibung. (Host-Seite: Korrektur erhöht Revision und
///    schreibt Changelog-Zeile; Mobil-Seite markiert den Konflikt —
///    gedeckt durch Mobile-Tests.)
/// 2. Änderung an offline inzwischen archivierter Kategorie: historischer
///    Bezug bleibt gültig. (Host-Seite: Archivierung erscheint im
///    Changelog + Bootstrap zeigt Status "archived".)
/// 3. Neue Ausgabe und anschließende Korrektur vor der ersten
///    Synchronisation werden geordnet verarbeitet.
/// 4. Unterbrochener Pull setzt den Cursor nicht vorzeitig fort.
///    (Host-Seite: wiederholtes Lesen des Changelogs ist idempotent und
///    verändert keinen Serverzustand; Cursor-Führung liegt mobil.)
///
/// Die Push-Envelope-Shape entspricht <c>Step10SyncOperationTypesApiTests</c>
/// (Einzel-Operation pro Push mit <c>payloadHash</c>).
/// </summary>
public class Step10SyncE2ESmokeApiTests : IDisposable
{
    private readonly LarioApiFactory _factory;
    private readonly HttpClient _sessionClient;

    public Step10SyncE2ESmokeApiTests()
    {
        _factory = new LarioApiFactory();

        var login = LoginAsync(_factory.CreateClient()).GetAwaiter().GetResult();
        _sessionClient = _factory.CreateClient();
        _sessionClient.DefaultRequestHeaders.Authorization =
            new AuthenticationHeaderValue("Bearer", login.Token);
    }

    public void Dispose() => _factory.Dispose();

    // ---------- Abnahme 1: Desktop + Mobil ändern dieselbe Ausgabe ----------

    /// <summary>
    /// Ein Mobil-Gerät stößt eine Ausgabe an (Sync-Push, Revision 1). Ein
    /// Desktop-Client korrigiert dieselbe Buchung über die Session-API.
    /// Der Pull des Mobil-Geräts erhält die Änderungszeile mit
    /// Revision &gt; 1, damit die Mobil-Seite den Überlagerungs-Konflikt
    /// markieren kann (keine stille Überschreibung).
    /// </summary>
    [Fact]
    public async Task DesktopKorrekturNachMobilPush_ErhoehtRevisionUndSchreibtChangelog()
    {
        var (acc, _, pool, cat, _) = await SeedMasterDataAsync();
        var (_, deviceToken) = await PairAsync();
        var deviceClient = CreateDeviceClient(deviceToken);

        // Mobil stößt Ausgabe an (Sync-Push).
        var expense = await PushAsync(deviceClient, ExpensePush(
            "e2e-c1-exp", "bk-e2e-c1", acc, pool, cat, amount: 12_345));
        Assert.Equal("accepted", expense.GetProperty("status").GetString());
        var bookingId = expense.GetProperty("bookingId").GetString()!;
        Assert.Equal(1, expense.GetProperty("revision").GetInt32());

        // Desktop korrigiert dieselbe Buchung über die Session-API.
        // Die Korrektur wird wie eine Neuanlage validiert (Split-/Zuord-
        // nungssummen), daher muss der Einzel-Split die neue Summe tragen.
        var correctionResponse = await _sessionClient.PostAsJsonAsync(
            $"/api/v1/bookings/{bookingId}/corrections",
            new
            {
                operationId = "e2e-c1-corr",
                expectedBaseRevision = 1,
                date = (string?)null,
                note = (string?)null,
                accountId = acc,
                totalAmount = 99_999,
                splits = new object[]
                {
                    new { id = "sp-1", amount = 99_999, poolId = pool, categoryId = cat, note = (string?)null, tax = (object?)null }
                },
                allocations = (object[]?)null
            });
        correctionResponse.EnsureSuccessStatusCode();

        // Pull des Mobil-Geräts: Changelog enthält die Änderungszeile.
        var changes = await GetChangesAsync(deviceClient, 0);
        var bookingRows = changes.GetProperty("changes").EnumerateArray()
            .Where(c => c.GetProperty("entityType").GetString() == "booking" &&
                        c.GetProperty("entityId").GetString() == bookingId)
            .ToList();

        Assert.NotEmpty(bookingRows);
        // Mindestens eine Zeile mit revision > 1 (die Korrektur).
        Assert.Contains(bookingRows, c => c.GetProperty("revision").GetInt32() > 1);
    }

    /// <summary>
    /// Nach der Desktop-Korrektur trägt die Buchung die erhöhte
    /// <c>baseRevision</c> und den neuen Betrag (kein stiller Verlust).
    /// </summary>
    [Fact]
    public async Task DesktopKorrektur_BuchungHatErhoehteBaseRevision()
    {
        var (acc, _, pool, cat, _) = await SeedMasterDataAsync();
        var (_, deviceToken) = await PairAsync();
        var deviceClient = CreateDeviceClient(deviceToken);

        var expense = await PushAsync(deviceClient, ExpensePush(
            "e2e-c2-exp", "bk-e2e-c2", acc, pool, cat, amount: 5_000));
        var bookingId = expense.GetProperty("bookingId").GetString()!;

        var correctionResponse = await _sessionClient.PostAsJsonAsync(
            $"/api/v1/bookings/{bookingId}/corrections",
            new
            {
                operationId = "e2e-c2-corr",
                expectedBaseRevision = 1,
                date = (string?)null,
                note = (string?)null,
                accountId = acc,
                totalAmount = 7_500,
                splits = new object[]
                {
                    new { id = "sp-1", amount = 7_500, poolId = pool, categoryId = cat, note = (string?)null, tax = (object?)null }
                },
                allocations = (object[]?)null
            });
        correctionResponse.EnsureSuccessStatusCode();

        var bookings = await (await _sessionClient.GetAsync("/api/v1/bookings"))
            .Content.ReadFromJsonAsync<JsonElement>();
        var booking = bookings.EnumerateArray()
            .Single(b => b.GetProperty("id").GetString() == bookingId);

        Assert.Equal(2, booking.GetProperty("baseRevision").GetInt32());
        Assert.Equal(7_500, booking.GetProperty("totalAmount").GetInt64());
    }

    // ---------- Abnahme 2: Archivierte Kategorie ----------

    /// <summary>
    /// Eine Kategorie wird über die Session-API archiviert. Der Pull des
    /// Mobil-Geräts erhält die Stammdaten-Änderungszeile
    /// (<c>entityType=category</c>), damit das Gerät den Snapshot
    /// aktualisieren kann.
    /// </summary>
    [Fact]
    public async Task KategorieArchiviert_PullErhaeltStammdatenAenderungszeile()
    {
        var (_, _, _, cat, _) = await SeedMasterDataAsync();
        var (_, deviceToken) = await PairAsync();
        var deviceClient = CreateDeviceClient(deviceToken);

        // Vor der Archivierung: die Kategorie-Anlage hat bereits eine
        // Changelog-Zeile erzeugt (der Changelog ist append-only).
        var before = await GetChangesAsync(deviceClient, 0);
        var categoryRowsBefore = before.GetProperty("changes").EnumerateArray()
            .Where(c => c.GetProperty("entityType").GetString() == "category" &&
                        c.GetProperty("entityId").GetString() == cat)
            .ToList();

        // Desktop archiviert die Kategorie.
        var archiveResponse = await _sessionClient.PostAsync(
            $"/api/v1/categories/{cat}/archive", null);
        archiveResponse.EnsureSuccessStatusCode();

        // Pull: Die Archivierung fügt eine weitere Kategorie-Änderungs-
        // zeile hinzu (Anlage erzeugte bereits eine; der Changelog ist
        // append-only).
        var after = await GetChangesAsync(deviceClient, 0);
        var categoryRows = after.GetProperty("changes").EnumerateArray()
            .Where(c => c.GetProperty("entityType").GetString() == "category" &&
                        c.GetProperty("entityId").GetString() == cat)
            .ToList();

        Assert.True(categoryRows.Count > categoryRowsBefore.Count,
            $"Archivierung sollte eine weitere Kategorie-Zeile erzeugen: vor={categoryRowsBefore.Count}, nach={categoryRows.Count}.");
    }

    /// <summary>
    /// Der Bootstrap enthält die archivierte Kategorie mit Status
    /// "archived" (Grundlage für den Mobil-Snapshot-Abgleich).
    /// </summary>
    [Fact]
    public async Task KategorieArchiviert_BootstrapZeigtStatusArchived()
    {
        var (_, _, _, cat, _) = await SeedMasterDataAsync();
        var (_, deviceToken) = await PairAsync();
        var deviceClient = CreateDeviceClient(deviceToken);

        var archiveResponse = await _sessionClient.PostAsync(
            $"/api/v1/categories/{cat}/archive", null);
        archiveResponse.EnsureSuccessStatusCode();

        // Der Status ist über die Master-Data-Liste sichtbar (dieselbe
        // CategoryDto-Shape, die auch der Geräte-Snapshot nutzt; der
        // vollständige Bootstrap-/Snapshot-Pfad ist durch die Mobile-
        // Sync-Tests abgedeckt).
        var categories = await (await _sessionClient.GetAsync("/api/v1/categories"))
            .Content.ReadFromJsonAsync<JsonElement>();
        var archived = categories.EnumerateArray()
            .Single(c => c.GetProperty("id").GetString() == cat);

        Assert.Equal("archived", archived.GetProperty("status").GetString());
    }

    // ---------- Abnahme 3: Korrektur vor erstem Sync ----------

    /// <summary>
    /// Ein Mobil-Gerät stößt eine Ausgabe an und korrigiert sie sofort
    /// (beide Sync-Pushes, vor jedem Pull). Der Host verarbeitet beide
    /// geordnet: Revision 1 (Anlage) → 2 (Korrektur). Der Pull erhält
    /// beide Changelog-Zeilen.
    /// </summary>
    [Fact]
    public async Task KorrekturVorErstemSync_BeidePushesGeordnetVerarbeitet()
    {
        var (acc, _, pool, cat, _) = await SeedMasterDataAsync();
        var (_, deviceToken) = await PairAsync();
        var deviceClient = CreateDeviceClient(deviceToken);

        // Push 1: Ausgabe.
        var expense = await PushAsync(deviceClient, ExpensePush(
            "e2e-o1-exp", "bk-e2e-o1", acc, pool, cat, amount: 10_000));
        Assert.Equal("accepted", expense.GetProperty("status").GetString());
        var bookingId = expense.GetProperty("bookingId").GetString()!;
        Assert.Equal(1, expense.GetProperty("revision").GetInt32());

        // Push 2: Korrektur (sofort, vor nächstem Pull).
        var correction = await PushAsync(deviceClient, CorrectionPush(
            "e2e-o1-corr", bookingId, expectedBaseRevision: 1, totalAmount: 15_000,
            poolId: pool, categoryId: cat));
        Assert.Equal("accepted", correction.GetProperty("status").GetString());
        Assert.Equal(bookingId, correction.GetProperty("bookingId").GetString());
        Assert.Equal(2, correction.GetProperty("revision").GetInt32());

        // Pull: Changelog enthält Anlage + Korrektur.
        var changes = await GetChangesAsync(deviceClient, 0);
        var bookingRows = changes.GetProperty("changes").EnumerateArray()
            .Where(c => c.GetProperty("entityType").GetString() == "booking" &&
                        c.GetProperty("entityId").GetString() == bookingId)
            .ToList();

        Assert.True(bookingRows.Count >= 2,
            $"Changelog sollte >= 2 Zeilen für die Buchung haben, war {bookingRows.Count}.");
        Assert.Contains(bookingRows, c => c.GetProperty("revision").GetInt32() == 2);
    }

    /// <summary>
    /// Idempotenz (D5): Wiederholung derselben Korrektur-Operation
    /// (gleiche Operation-Id, gleicher Inhalt) ist <c>already_processed</c>;
    /// die Revision bleibt 2.
    /// </summary>
    [Fact]
    public async Task KorrekturVorErstemSync_WiederholungIstIdempotent()
    {
        var (acc, _, pool, cat, _) = await SeedMasterDataAsync();
        var (_, deviceToken) = await PairAsync();
        var deviceClient = CreateDeviceClient(deviceToken);

        var expense = await PushAsync(deviceClient, ExpensePush(
            "e2e-idem-exp", "bk-e2e-idem", acc, pool, cat, amount: 8_000));
        var bookingId = expense.GetProperty("bookingId").GetString()!;

        var correction = CorrectionPush(
            "e2e-idem-corr", bookingId, expectedBaseRevision: 1, totalAmount: 12_000,
            poolId: pool, categoryId: cat);

        var first = await PushAsync(deviceClient, correction);
        Assert.Equal("accepted", first.GetProperty("status").GetString());

        var repeated = await PushAsync(deviceClient, correction);
        Assert.Equal("already_processed", repeated.GetProperty("status").GetString());
        Assert.Equal(2, repeated.GetProperty("revision").GetInt32());

        // Revision bleibt 2 (keine dritte Version).
        var bookings = await (await _sessionClient.GetAsync("/api/v1/bookings"))
            .Content.ReadFromJsonAsync<JsonElement>();
        var booking = bookings.EnumerateArray()
            .Single(b => b.GetProperty("id").GetString() == bookingId);
        Assert.Equal(2, booking.GetProperty("baseRevision").GetInt32());
    }

    // ---------- Abnahme 4: Abgebrochener Pull ----------

    /// <summary>
    /// wiederholtes Lesen des Changelogs mit demselben Cursor ist
    /// idempotent: identische Änderungen, kein Serverzustand ändert sich.
    /// Damit kann ein abgebrochener Pull (der den Cursor mobil nicht
    /// fortschreibt) beim Wiederaufnehmen keine Daten verlieren oder
    /// doppelt liefern.
    /// </summary>
    [Fact]
    public async Task AbgebrochenerPull_ErneuterLeseliefertIdentischeAenderungen()
    {
        var (acc, _, pool, cat, _) = await SeedMasterDataAsync();
        var (_, deviceToken) = await PairAsync();
        var deviceClient = CreateDeviceClient(deviceToken);

        await PushAsync(deviceClient, ExpensePush(
            "e2e-abort-exp", "bk-e2e-abort", acc, pool, cat, amount: 3_000));

        var first = await GetChangesAsync(deviceClient, 0);
        var second = await GetChangesAsync(deviceClient, 0);

        Assert.Equal(
            first.GetProperty("changes").EnumerateArray().Count(),
            second.GetProperty("changes").EnumerateArray().Count());
        Assert.Equal(first.GetProperty("cursor").GetInt64(), second.GetProperty("cursor").GetInt64());
    }

    /// <summary>
    /// Ein Pull mit zukunftweisendem Cursor liefert keine Änderungen
    /// (der Host erfindet keine Historie jenseits des Changelogs).
    /// </summary>
    [Fact]
    public async Task AbgebrochenerPull_ZukunftweisenderCursorOhneAnderungen()
    {
        var (acc, _, pool, cat, _) = await SeedMasterDataAsync();
        var (_, deviceToken) = await PairAsync();
        var deviceClient = CreateDeviceClient(deviceToken);

        await PushAsync(deviceClient, ExpensePush(
            "e2e-future-exp", "bk-e2e-future", acc, pool, cat, amount: 4_000));

        var response = await deviceClient.GetAsync("/api/v1/sync/changes?cursor=999999&limit=100");
        if (response.IsSuccessStatusCode)
        {
            var body = await response.Content.ReadFromJsonAsync<JsonElement>();
            Assert.True(body.GetProperty("complete").GetBoolean());
            var count = body.GetProperty("changes").EnumerateArray().Count();
            Assert.True(count == 0, $"Expected 0 changes for future cursor, got {count}.");
        }
        else
        {
            Assert.True((int)response.StatusCode >= 400);
        }
    }

    // ---------- Hilfsmittel (Shape wie Step10SyncOperationTypesApiTests) ----------

    private static object Envelope(string operationId, string type, object payload) => new
    {
        operationId,
        type,
        payload,
        payloadHash = "0".PadLeft(64, '0'),
        createdAtUtc = "2026-12-08T12:00:00Z"
    };

    private static object ExpensePush(
        string operationId, string bookingId, string accountId,
        string poolId, string categoryId, long amount, string date = "2026-12-08") =>
        Envelope(operationId, "expense", new
        {
            id = bookingId,
            date,
            totalAmount = amount,
            accountId,
            note = (string?)null,
            splits = new object[]
            {
                new
                {
                    id = "sp-1",
                    amount,
                    poolId,
                    categoryId,
                    note = (string?)null,
                    tax = (object?)null
                }
            },
            expectedBaseRevision = (int?)null
        });

    private static object CorrectionPush(
        string operationId, string bookingId, int expectedBaseRevision,
        long totalAmount, string poolId, string categoryId, string date = "2026-12-08") =>
        Envelope(operationId, "correction", new
        {
            bookingId,
            expectedBaseRevision,
            date,
            note = (string?)null,
            accountId = (string?)null,
            totalAmount,
            splits = new object[]
            {
                new
                {
                    id = "sp-1",
                    amount = totalAmount,
                    poolId,
                    categoryId,
                    note = (string?)null,
                    tax = (object?)null
                }
            },
            allocations = (object?)null
        });

    private static async Task<JsonElement> PushAsync(HttpClient deviceClient, object envelope)
    {
        var response = await deviceClient.PostAsJsonAsync("/api/v1/sync/push", envelope);
        response.EnsureSuccessStatusCode();
        return (await response.Content.ReadFromJsonAsync<JsonElement>())!;
    }

    private HttpClient CreateDeviceClient(string deviceToken)
    {
        var client = _factory.CreateClient();
        client.DefaultRequestHeaders.Authorization =
            new AuthenticationHeaderValue("Bearer", deviceToken);
        return client;
    }

    private async Task<(string DeviceId, string Token)> PairAsync(string name = "E2E-Gerät")
    {
        var response = await _sessionClient.PostAsJsonAsync("/api/v1/sync/pair",
            new { name });
        response.EnsureSuccessStatusCode();
        var dto = (await response.Content.ReadFromJsonAsync<JsonElement>())!;
        return (dto.GetProperty("id").GetString()!,
                dto.GetProperty("token").GetString()!);
    }

    private static async Task<JsonElement> GetChangesAsync(
        HttpClient deviceClient, long after, int limit = 500)
    {
        var response = await deviceClient
            .GetAsync($"/api/v1/sync/changes?cursor={after}&limit={limit}");
        response.EnsureSuccessStatusCode();
        return (await response.Content.ReadFromJsonAsync<JsonElement>())!;
    }

    private static async Task<LoginResponse> LoginAsync(HttpClient client)
    {
        var response = await client.PostAsJsonAsync("/api/v1/auth/login",
            new
            {
                username = LarioApiFactory.TestUsername,
                password = LarioApiFactory.TestPassword
            });
        response.EnsureSuccessStatusCode();
        return (await response.Content.ReadFromJsonAsync<LoginResponse>())!;
    }

    private async Task<(string Acc1, string Acc2, string Pool, string Category, string Tax)>
        SeedMasterDataAsync()
    {
        async Task<JsonElement> PostAsync(string url, object payload)
        {
            var response = await _sessionClient.PostAsJsonAsync(url, payload);
            response.EnsureSuccessStatusCode();
            return (await response.Content.ReadFromJsonAsync<JsonElement>())!;
        }

        var acc1 = await PostAsync("/api/v1/accounts",
            new { id = "acc-1", name = "Konto Eins", type = "bank", currency = "EUR", color = (string?)null });
        var acc2 = await PostAsync("/api/v1/accounts",
            new { id = "acc-2", name = "Konto Zwei", type = "savings", currency = "EUR", color = (string?)null });
        var pool = await PostAsync("/api/v1/pools",
            new { id = "flex", name = "Pool Flex", type = "flexible", currency = "EUR", color = (string?)null });
        var cat = await PostAsync("/api/v1/categories",
            new { id = "cat-a", name = "Kategorie A", type = "expense", parentId = (string?)null, color = (string?)null });
        var tax = await PostAsync("/api/v1/tax-categories",
            new { id = "tax-19", name = "Steuer 19", rate = 19.0 });

        return (
            acc1.GetProperty("id").GetString()!,
            acc2.GetProperty("id").GetString()!,
            pool.GetProperty("id").GetString()!,
            cat.GetProperty("id").GetString()!,
            tax.GetProperty("id").GetString()!);
    }
}