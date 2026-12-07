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
/// Schritt 10: der Sync-Push verarbeitet die Operationstypen
/// <c>correction</c> und <c>reversal</c> zusätzlich zu <c>expense</c>
/// (Design D1–D6, Abnahme Schritt 10):
///
/// - D2: <c>response.revision</c> ist die <c>base_revision</c> der Ziel-
///   buchung; bei Stornos zielt die Antwort auf das <b>Original</b>
///   (nicht auf die Storno-Buchung) — die mobile Quittung speist damit
///   weiterhin korrekt <c>bookings.base_revision</c>.
/// - D5: Wiederholung derselben Operation (gleiche Operation-Id, gleicher
///   Inhalt) ist idempotent (<c>already_processed</c>), gleiche
///   Operation-Id mit anderem Inhalt ist <c>payload_mismatch</c> (409).
/// - D6: Korrektur und Storno erzeugen Changelog-Zeilen (die Storno-
///   Buchung als Neu-Zeile, das Original als Revisions-Zeile), damit der
///   Pull die Änderung erhält.
/// - R1/R2/R4 (Review LordStarscream): Mischverkehr aus expense,
///   correction und reversal ist unabhängig idempotent; Payload-
///   Mismatch und Schemafehler ändern nichts.
///
/// Echte SQLite-Datenbank über <see cref="LarioApiFactory"/> (kein
/// EF-InMemory), wie alle Api-Tests.
/// </summary>
public class Step10SyncOperationTypesApiTests : IDisposable
{
    private readonly LarioApiFactory _factory;
    private readonly HttpClient _sessionClient;

    public Step10SyncOperationTypesApiTests()
    {
        _factory = new LarioApiFactory();

        var login = LoginAsync(_factory.CreateClient()).GetAwaiter().GetResult();
        _sessionClient = _factory.CreateClient();
        _sessionClient.DefaultRequestHeaders.Authorization =
            new AuthenticationHeaderValue("Bearer", login.Token);
    }

    public void Dispose() => _factory.Dispose();

    // ---------- Korrektur (D1–D6) ----------

    /// <summary>
    /// Eine Korrektur per Push wird angewandt (Betrag ändert sich in-place,
    /// keine zweite Buchung), die Antwort zielt auf die korrigierte
    /// Buchung mit ihrer frischen BaseRevision (D2), die Wiederholung
    /// derselben Operation ist idempotent (D5) und der Changelog erhält
    /// die Änderungszeile (D6).
    /// </summary>
    [Fact]
    public async Task Korrektur_Push_wird_angewandt_und_ist_idempotent()
    {
        var (acc, _, pool, cat, _) = await SeedMasterDataAsync();
        var (_, deviceToken) = await PairAsync();
        var deviceClient = CreateDeviceClient(deviceToken);

        // Ausgabe 85,00 € per Push anlegen.
        var expense = await PushAsync(deviceClient, ExpensePush(
            "op-k-c1", "exp-k1", acc, pool, cat, amount: 8_500));
        Assert.Equal("accepted", expense.GetProperty("status").GetString());
        var bookingId = expense.GetProperty("bookingId").GetString()!;
        var expenseRevision = expense.GetProperty("revision").GetInt32();
        Assert.Equal(1, expenseRevision);

        // Korrektur: Gesamtbetrag auf 90,00 € (Teilposten ersetzt).
        var correction = CorrectionPush(
            "op-k-c2", bookingId, expenseRevision, totalAmount: 9_000,
            poolId: pool, categoryId: cat);
        var corrected = await PushAsync(deviceClient, correction);
        Assert.Equal("accepted", corrected.GetProperty("status").GetString());
        // D2: Antwort zielt auf die korrigierte Buchung, Revision = frische
        // Server-BaseRevision.
        Assert.Equal(bookingId, corrected.GetProperty("bookingId").GetString());
        Assert.Equal(expenseRevision + 1, corrected.GetProperty("revision").GetInt32());

        // In-place geändert: genau eine Buchung, neuer Betrag, keine zweite.
        var bookings = await (await _sessionClient.GetAsync("/api/v1/bookings"))
            .Content.ReadFromJsonAsync<JsonElement>()!;
        Assert.Equal(1, bookings.GetArrayLength());
        Assert.Equal(9_000, bookings[0].GetProperty("totalAmount").GetInt64());
        Assert.Equal(expenseRevision + 1, bookings[0].GetProperty("baseRevision").GetInt32());

        var balances = await (await _sessionClient.GetAsync("/api/v1/balances"))
            .Content.ReadFromJsonAsync<JsonElement>()!;
        Assert.Equal(-9_000, balances.GetProperty("accounts").EnumerateArray()
            .Single(a => a.GetProperty("accountId").GetString() == acc)
            .GetProperty("balance").GetInt64());
        Assert.Equal(-9_000, balances.GetProperty("pools").EnumerateArray()
            .Single(p => p.GetProperty("poolId").GetString() == pool)
            .GetProperty("balance").GetInt64());

        // D5: Wiederholung derselben Operation → already_processed, keine
        // zweite Korrektur, gleiche Antwort-Semantik.
        var repeated = await PushAsync(deviceClient, correction);
        Assert.Equal("already_processed", repeated.GetProperty("status").GetString());
        Assert.Equal(bookingId, repeated.GetProperty("bookingId").GetString());
        Assert.Equal(expenseRevision + 1, repeated.GetProperty("revision").GetInt32());

        bookings = await (await _sessionClient.GetAsync("/api/v1/bookings"))
            .Content.ReadFromJsonAsync<JsonElement>()!;
        Assert.Equal(1, bookings.GetArrayLength());

        // D6: Changelog erhält die Änderungszeile (Neu + Änderung der
        // Buchung = mindestens zwei Booking-Zeilen, eine davon mit der
        // frischen Revision).
        var changes = await GetChangesAsync(deviceClient, 0);
        var bookingZeilen = changes.GetProperty("changes").EnumerateArray()
            .Where(c => c.GetProperty("entityType").GetString() == "booking")
            .ToList();
        Assert.True(bookingZeilen.Count >= 2,
            $"Erwartete mindestens 2 Booking-Zeilen (Anlage + Korrektur), war {bookingZeilen.Count}.");
        Assert.Contains(bookingZeilen, c =>
            c.GetProperty("entityId").GetString() == bookingId
            && c.GetProperty("revision").GetInt32() == expenseRevision + 1);
    }

    // ---------- Storno (D1–D6) ----------

    /// <summary>
    /// Ein Storno per Push storniert das Original (Salden zurück auf 0),
    /// die Antwort zielt auf das <b>Original</b> mit seiner frischen
    /// BaseRevision (D2), die Wiederholung ist idempotent (D5) und der
    /// Changelog erhält sowohl die Neu-Zeile der Storno-Buchung als auch
    /// die Revisions-Zeile des Originals (D6).
    /// </summary>
    [Fact]
    public async Task Storno_Push_antwortet_auf_das_Original_und_ist_idempotent()
    {
        var (acc, _, pool, cat, _) = await SeedMasterDataAsync();
        var (_, deviceToken) = await PairAsync();
        var deviceClient = CreateDeviceClient(deviceToken);

        var expense = await PushAsync(deviceClient, ExpensePush(
            "op-k-r1", "exp-k1", acc, pool, cat, amount: 8_500));
        Assert.Equal("accepted", expense.GetProperty("status").GetString());
        var originalId = expense.GetProperty("bookingId").GetString()!;

        // Storno der Ausgabe.
        var reversal = ReversalPush(
            "op-k-r2", "rev-k1", originalId, expectedBaseRevision: 1);
        var reversed = await PushAsync(deviceClient, reversal);
        Assert.Equal("accepted", reversed.GetProperty("status").GetString());
        // D2: Antwort zielt auf das Original (nicht auf die Storno-
        // Buchung), Revision = frische BaseRevision des Originals.
        Assert.Equal(originalId, reversed.GetProperty("bookingId").GetString());
        Assert.Equal(2, reversed.GetProperty("revision").GetInt32());

        // Journal: Original + Storno-Buchung; Salden zurück auf 0.
        var bookings = await (await _sessionClient.GetAsync("/api/v1/bookings"))
            .Content.ReadFromJsonAsync<JsonElement>()!;
        Assert.Equal(2, bookings.GetArrayLength());
        var reversalEntry = bookings.EnumerateArray().Single(b =>
            b.GetProperty("type").GetString() == "Reversal");
        Assert.Equal("rev-k1", reversalEntry.GetProperty("id").GetString());

        var originalDetail = await (await _sessionClient
            .GetAsync($"/api/v1/bookings/{originalId}"))
            .Content.ReadFromJsonAsync<JsonElement>()!;
        Assert.True(originalDetail.GetProperty("effectivelyReversed").GetBoolean());

        var balances = await (await _sessionClient.GetAsync("/api/v1/balances"))
            .Content.ReadFromJsonAsync<JsonElement>()!;
        Assert.Equal(0, balances.GetProperty("accounts").EnumerateArray()
            .Single(a => a.GetProperty("accountId").GetString() == acc)
            .GetProperty("balance").GetInt64());
        Assert.Equal(0, balances.GetProperty("pools").EnumerateArray()
            .Single(p => p.GetProperty("poolId").GetString() == pool)
            .GetProperty("balance").GetInt64());

        // D5: Wiederholung derselben Operation → already_processed auf das
        // Original, kein zweites Storno.
        var repeated = await PushAsync(deviceClient, reversal);
        Assert.Equal("already_processed", repeated.GetProperty("status").GetString());
        Assert.Equal(originalId, repeated.GetProperty("bookingId").GetString());
        Assert.Equal(2, repeated.GetProperty("revision").GetInt32());

        bookings = await (await _sessionClient.GetAsync("/api/v1/bookings"))
            .Content.ReadFromJsonAsync<JsonElement>()!;
        Assert.Equal(2, bookings.GetArrayLength());

        // D6: Changelog enthält die Storno-Buchung (Neu) und das Original
        // (Revisions-Zeile mit frischer Revision).
        var changes = await GetChangesAsync(deviceClient, 0);
        var bookingZeilen = changes.GetProperty("changes").EnumerateArray()
            .Where(c => c.GetProperty("entityType").GetString() == "booking")
            .ToList();
        Assert.Contains(bookingZeilen, c =>
            c.GetProperty("entityId").GetString() == "rev-k1");
        Assert.Contains(bookingZeilen, c =>
            c.GetProperty("entityId").GetString() == originalId
            && c.GetProperty("revision").GetInt32() == 2);
    }

    // ---------- Mischverkehr (R2) ----------

    /// <summary>
    /// expense → correction → reversal in Folge, danach alle drei
    /// Operationen erneut (in umgekehrter Reihenfolge): jede Wiederholung
    /// ist idempotent (<c>already_processed</c>, gleiche Ziel-Buchung), es
    /// entstehen keine Doppelbuchungen/Korrekturen/Stornos.
    /// </summary>
    [Fact]
    public async Task Gemischte_Operationen_sind_unabhaengig_idempotent()
    {
        var (acc, _, pool, cat, _) = await SeedMasterDataAsync();
        var (_, deviceToken) = await PairAsync();
        var deviceClient = CreateDeviceClient(deviceToken);

        var expense = ExpensePush("op-mx-1", "exp-mx1", acc, pool, cat, amount: 8_500);
        var first = await PushAsync(deviceClient, expense);
        Assert.Equal("accepted", first.GetProperty("status").GetString());
        var bookingId = first.GetProperty("bookingId").GetString()!;

        var correction = CorrectionPush(
            "op-mx-2", bookingId, 1, totalAmount: 9_000, poolId: pool, categoryId: cat);
        var second = await PushAsync(deviceClient, correction);
        Assert.Equal("accepted", second.GetProperty("status").GetString());
        Assert.Equal(bookingId, second.GetProperty("bookingId").GetString());

        var reversal = ReversalPush("op-mx-3", "rev-mx1", bookingId, expectedBaseRevision: 2);
        var third = await PushAsync(deviceClient, reversal);
        Assert.Equal("accepted", third.GetProperty("status").GetString());
        Assert.Equal(bookingId, third.GetProperty("bookingId").GetString());

        // Wiederholung in umgekehrter Reihenfolge — alle idempotent.
        foreach (var envelope in new[] { reversal, expense, correction })
        {
            var repeated = await PushAsync(deviceClient, envelope);
            Assert.Equal("already_processed", repeated.GetProperty("status").GetString());
            Assert.Equal(bookingId, repeated.GetProperty("bookingId").GetString());
        }

        // Endzustand: genau eine Ausgabe (storniert) + eine Storno-
        // Buchung, Salden 0.
        var bookings = await (await _sessionClient.GetAsync("/api/v1/bookings"))
            .Content.ReadFromJsonAsync<JsonElement>()!;
        Assert.Equal(2, bookings.GetArrayLength());
        Assert.Equal(9_000, bookings.EnumerateArray().Single(b =>
                b.GetProperty("type").GetString() == "Expense")
            .GetProperty("totalAmount").GetInt64());

        var balances = await (await _sessionClient.GetAsync("/api/v1/balances"))
            .Content.ReadFromJsonAsync<JsonElement>()!;
        Assert.Equal(0, balances.GetProperty("accounts").EnumerateArray()
            .Single(a => a.GetProperty("accountId").GetString() == acc)
            .GetProperty("balance").GetInt64());
    }

    // ---------- Payload-Mismatch (D5, R1) ----------

    /// <summary>
    /// Gleiche Operation-Id mit anderem Inhalt ist bei Korrektur und
    /// Storno ein <c>payload_mismatch</c> (409) und ändert nichts.
    /// </summary>
    [Fact]
    public async Task Payload_Mismatch_liefert_409_fuer_Korrektur_und_Storno()
    {
        var (acc, _, pool, cat, _) = await SeedMasterDataAsync();
        var (_, deviceToken) = await PairAsync();
        var deviceClient = CreateDeviceClient(deviceToken);

        var expense = await PushAsync(deviceClient, ExpensePush(
            "op-mm-1", "exp-mm1", acc, pool, cat, amount: 8_500));
        var bookingId = expense.GetProperty("bookingId").GetString()!;

        // Korrektur annehmen, dann dieselbe Operation-Id mit anderem Betrag.
        var correction = CorrectionPush(
            "op-mm-2", bookingId, 1, totalAmount: 9_000, poolId: pool, categoryId: cat);
        Assert.Equal("accepted",
            (await PushAsync(deviceClient, correction)).GetProperty("status").GetString());

        var abweichend = CorrectionPush(
            "op-mm-2", bookingId, 1, totalAmount: 9_500, poolId: pool, categoryId: cat);
        var mismatch = await deviceClient.PostAsJsonAsync("/api/v1/sync/push", abweichend);
        Assert.Equal(HttpStatusCode.Conflict, mismatch.StatusCode);
        var body = await mismatch.Content.ReadFromJsonAsync<JsonElement>()!;
        Assert.Equal("payload_mismatch",
            body.GetProperty("error").GetProperty("code").GetString());

        // Betrag unverändert (90,00 €), keine zweite Korrektur.
        var bookings = await (await _sessionClient.GetAsync("/api/v1/bookings"))
            .Content.ReadFromJsonAsync<JsonElement>()!;
        Assert.Equal(1, bookings.GetArrayLength());
        Assert.Equal(9_000, bookings[0].GetProperty("totalAmount").GetInt64());

        // Storno annehmen, dann dieselbe Operation-Id mit anderer Notiz.
        var reversal = ReversalPush("op-mm-3", "rev-mm1", bookingId, expectedBaseRevision: 2);
        Assert.Equal("accepted",
            (await PushAsync(deviceClient, reversal)).GetProperty("status").GetString());

        var abweichendesStorno = ReversalPush(
            "op-mm-3", "rev-mm1", bookingId, expectedBaseRevision: 2, note: "andere Notiz");
        var stornoMismatch = await deviceClient.PostAsJsonAsync("/api/v1/sync/push", abweichendesStorno);
        Assert.Equal(HttpStatusCode.Conflict, stornoMismatch.StatusCode);
        var stornoBody = await stornoMismatch.Content.ReadFromJsonAsync<JsonElement>()!;
        Assert.Equal("payload_mismatch",
            stornoBody.GetProperty("error").GetProperty("code").GetString());

        // Weiter genau zwei Buchungen (Original + ein Storno).
        bookings = await (await _sessionClient.GetAsync("/api/v1/bookings"))
            .Content.ReadFromJsonAsync<JsonElement>()!;
        Assert.Equal(2, bookings.GetArrayLength());
    }

    // ---------- Schemafehler (R4) ----------

    /// <summary>
    /// Unbekannter Operationstyp und fehlerhafte Payloads der neuen Typen
    /// werden mit 400 abgelehnt und persistieren nichts.
    /// </summary>
    [Fact]
    public async Task Unbekannter_Typ_oder_Schemafehler_liefert_400_und_persistiert_nichts()
    {
        var (acc, _, pool, cat, _) = await SeedMasterDataAsync();
        var (_, deviceToken) = await PairAsync();
        var deviceClient = CreateDeviceClient(deviceToken);

        var ungültig = new (string Name, object Envelope)[]
        {
            ("unbekannter Typ", Envelope("u-1", "transfer",
                new { id = "x", date = "2026-11-10" })),
            ("Korrektur ohne bookingId", Envelope("u-2", "correction",
                new { expectedBaseRevision = 1, totalAmount = (long?)9_000 })),
            ("Storno ohne id", Envelope("u-3", "reversal",
                new { bookingId = "exp-x", expectedBaseRevision = 1, date = "2026-11-11" })),
            ("Storno ohne bookingId", Envelope("u-4", "reversal",
                new { id = "rev-x", expectedBaseRevision = 1, date = "2026-11-11" })),
            ("Korrektur-Payload kein Objekt", Envelope("u-5", "correction",
                "kein Objekt")),
        };

        foreach (var (name, envelope) in ungültig)
        {
            var response = await deviceClient.PostAsJsonAsync("/api/v1/sync/push", envelope);
            Assert.Equal(HttpStatusCode.BadRequest, response.StatusCode);
        }

        // Nichts persistiert: leeres Journal.
        var bookings = await (await _sessionClient.GetAsync("/api/v1/bookings"))
            .Content.ReadFromJsonAsync<JsonElement>()!;
        Assert.Equal(0, bookings.GetArrayLength());
    }

    // ---------- Revisionskonflikt (D2, Batch-1-Abnahme) ----------

    /// <summary>
    /// Korrektur und Storno mit fremder/veralteter <c>expectedBase-
    /// Revision</c> werden mit 409 <c>domain_conflict</c> abgelehnt
    /// (Rechenvertrag §5.5 — kein Last-Write-Wins) und ändern nichts.
    /// </summary>
    [Fact]
    public async Task Fremde_Basisrevision_liefert_409_und_aendert_nichts()
    {
        var (acc, _, pool, cat, _) = await SeedMasterDataAsync();
        var (_, deviceToken) = await PairAsync();
        var deviceClient = CreateDeviceClient(deviceToken);

        var expense = await PushAsync(deviceClient, ExpensePush(
            "op-rc-1", "exp-rc1", acc, pool, cat, amount: 8_500));
        var bookingId = expense.GetProperty("bookingId").GetString()!;

        // Korrektur mit falscher Erwartungsrevision (Buchung steht auf 1).
        var falscheKorrektur = CorrectionPush(
            "op-rc-2", bookingId, expectedBaseRevision: 99,
            totalAmount: 9_000, poolId: pool, categoryId: cat);
        var korrektur = await deviceClient.PostAsJsonAsync("/api/v1/sync/push", falscheKorrektur);
        Assert.Equal(HttpStatusCode.Conflict, korrektur.StatusCode);
        var korrekturBody = await korrektur.Content.ReadFromJsonAsync<JsonElement>()!;
        Assert.Equal("domain_conflict",
            korrekturBody.GetProperty("error").GetProperty("code").GetString());

        // Storno mit falscher Erwartungsrevision.
        var falschesStorno = ReversalPush(
            "op-rc-3", "rev-rc1", bookingId, expectedBaseRevision: 42);
        var storno = await deviceClient.PostAsJsonAsync("/api/v1/sync/push", falschesStorno);
        Assert.Equal(HttpStatusCode.Conflict, storno.StatusCode);
        var stornoBody = await storno.Content.ReadFromJsonAsync<JsonElement>()!;
        Assert.Equal("domain_conflict",
            stornoBody.GetProperty("error").GetProperty("code").GetString());

        // Nichts geändert: eine Buchung, alter Betrag, Revision 1, Saldo
        // unverändert.
        var bookings = await (await _sessionClient.GetAsync("/api/v1/bookings"))
            .Content.ReadFromJsonAsync<JsonElement>()!;
        Assert.Equal(1, bookings.GetArrayLength());
        Assert.Equal(8_500, bookings[0].GetProperty("totalAmount").GetInt64());
        Assert.Equal(1, bookings[0].GetProperty("baseRevision").GetInt32());

        var balances = await (await _sessionClient.GetAsync("/api/v1/balances"))
            .Content.ReadFromJsonAsync<JsonElement>()!;
        Assert.Equal(-8_500, balances.GetProperty("accounts").EnumerateArray()
            .Single(a => a.GetProperty("accountId").GetString() == acc)
            .GetProperty("balance").GetInt64());
    }

    // ---------- Hilfsmittel ----------

    private static object Envelope(string operationId, string type, object payload) => new
    {
        operationId,
        type,
        payload,
        payloadHash = "0".PadLeft(64, '0'),
        createdAtUtc = "2026-11-10T12:00:00Z"
    };

    /// <summary>Push-Envelope mit ExpenseCommand-Shape (wie Schritt 9).</summary>
    private static object ExpensePush(
        string operationId, string bookingId, string accountId,
        string poolId, string categoryId, long amount, string date = "2026-11-10") =>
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

    /// <summary>
    /// Push-Envelope mit CorrectionCommand-Shape (Schritt 10, D1):
    /// <c>bookingId</c> + <c>expectedBaseRevision</c> Pflicht,
    /// <c>totalAmount</c>/<c>splits</c> optional (hier: Teilposten ersetzt,
    /// Summe exakt zum Gesamtbetrag).
    /// </summary>
    private static object CorrectionPush(
        string operationId, string bookingId, int expectedBaseRevision,
        long? totalAmount = null, string? accountId = null,
        string? poolId = null, string? categoryId = null,
        string? date = null, string? note = null) =>
        Envelope(operationId, "correction", new
        {
            bookingId,
            expectedBaseRevision,
            date,
            note,
            accountId,
            totalAmount,
            splits = totalAmount is null || poolId is null || categoryId is null
                ? null
                : new object[]
                {
                    new
                    {
                        id = "sp-1",
                        amount = totalAmount.Value,
                        poolId,
                        categoryId,
                        note = (string?)null,
                        tax = (object?)null
                    }
                },
            allocations = (object?)null
        });

    /// <summary>
    /// Push-Envelope mit ReversalCommand-Shape (Schritt 10, D1):
    /// <c>id</c> = gerätegenerierte stabile Id der neuen Storno-Buchung,
    /// <c>bookingId</c> = das zu stornierende Original.
    /// </summary>
    private static object ReversalPush(
        string operationId, string reversalId, string bookingId,
        int expectedBaseRevision, string date = "2026-11-11", string? note = null) =>
        Envelope(operationId, "reversal", new
        {
            id = reversalId,
            bookingId,
            expectedBaseRevision,
            date,
            note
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

    private async Task<(string DeviceId, string Token)> PairAsync(string name = "Syncgerät")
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

    /// <summary>
    /// Legt 2 Konten, 1 Pool, 1 Kategorie und 1 Steuerkategorie an
    /// (Session-API) und liefert die Ids zurück (wie Schritt 9).
    /// </summary>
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