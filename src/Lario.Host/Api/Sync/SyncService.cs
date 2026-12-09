using System.Security.Cryptography;
using System.Text;
using System.Text.Json.Nodes;
using Lario.Application;
using Lario.Application.Journal;
using Lario.Domain;
using Lario.Domain.Journal;
using Lario.Domain.MasterData;
using Lario.Infrastructure;
using Lario.Host.Api.Journal;
using Lario.Host.Api.MasterData;
using Microsoft.Data.Sqlite;
using Microsoft.EntityFrameworkCore;

namespace Lario.Host.Api.Sync;

/// <summary>
/// Fachlogik der Sync-Endpunkte (Schritt 9, Design D4/D5/D6):
/// <list type="bullet">
/// <item><b>Bootstrap</b> (D4): atomare Konsistenzgarantie —
/// Generationen, Cursor und Stammdaten-Snapshot werden in einer kurzen
/// <b>Read-Transaktion</b> gelesen (kein Restore/Reset kann zwischen den
/// Feldern greifen); danach Rollback (nur Lesezugriffe).</item>
/// <item><b>Push</b> (D5; Schritt 10: auch <c>correction</c> und
/// <c>reversal</c>): Fachbuchung/Korrektur/Storno, SyncOperation-Zeile
/// und Changelog-Eintrag laufen in <b>einer Transaktion</b> (alle Typen
/// über die bestehenden Anwendungsfälle ExpenseService/
/// CorrectionService/ReversalService — gleicher DbContext, gleiche
/// Atomicität und derselbe Changelog-Weg). Idempotenz in
/// zwei Stufen: (1) Operation-Id-Nachweis (Gerät, OperationId) mit
/// gleichem kanonischen Payload-Hash → <c>already_processed</c> (neue
/// Buchung, keine zweite Changelog-Zeile); (2) derselbe Inhalt ohne
/// Operation-Zeile (Crash zwischen Fachbuchung und Nachweis) →
/// Fachbuchung auf Basisrevision <c>0</c> → <c>already_processed</c>
/// (neue Zeile, Nachweis wird nachgetragen). Gleiche OperationId mit
/// anderem Inhalt → 409 <c>payload_mismatch</c>. Der Unique Constraint
/// (Gerät, OperationId) fängt parallele Duplikate auf: der Verlierer liest
/// den Gewinner-Nachweis und antwortet idempotent.</item>
/// <item><b>Changelog-Pull</b> (D6): Seitensuche über
/// <c>SyncChanges</c> (Id &gt; Cursor); <c>complete</c>/<c>truncated</c>
/// sagen dem Gerät, ob es seinen Cursor fortschreiben darf.</item>
/// </list>
/// </summary>
public sealed class SyncService(
    LarioDbContext db,
    IMasterDataRepository masterData,
    IBookingRepository bookings,
    ExpenseService expenseService,
    CorrectionService corrections,
    ReversalService reversals,
    SyncDeviceService devices)
{
    /// <summary>
    /// SQLITE_CONSTRAINT_UNIQUE als erweiterter Fehlercode
    /// (Microsoft.Data.Sqlite 10.0.12, empirisch verifiziert — siehe
    /// <c>SqliteConstraintErrors</c> in Lario.Infrastructure).
    /// </summary>
    private const int UniqueConstraintExtendedCode = 2067;

    /// <summary>Standard-Seitengröße des Changelog-Pulls (D6).</summary>
    public const int DefaultPullLimit = 500;

    /// <summary>Maximale Seitengröße des Changelog-Pulls (D6).</summary>
    public const int MaxPullLimit = 5000;

    /// <summary>Ergebnis eines Push: Status für die Antwort + Konfliktmeldung.</summary>
    public sealed record PushResult(
        string Status,
        string BookingId,
        long ProtocolGeneration,
        int Revision,
        bool Ack,
        string? ConflictMessage = null);

    // ---------- Bootstrap (Design D4) ----------

    /// <summary>
    /// Vollständiger Fachstammdatenstand mit Generationen und Cursor (D4).
    /// Read-Transaktion: <c>dbGeneration</c>, <c>protocolGeneration</c>,
    /// <c>cursor</c> und der Snapshot stammen aus demselben konsistenten
    /// Moment (kurze Transaktion — kein Restore/Reset kann zwischen den
    /// Feldern greifen).
    /// </summary>
    public async Task<BootstrapResponseDto> BootstrapAsync(string deviceId, CancellationToken ct)
    {
        BootstrapResponseDto response;
        await using var transaction = await db.Database.BeginTransactionAsync(ct);
        try
        {
            var state = await db.SyncProtocolStates.AsNoTracking()
                .FirstOrDefaultAsync(s => s.Id == "1", ct);
            var catalog = await masterData.LoadCatalogAsync(ct);
            response = new BootstrapResponseDto(
                state?.DbGeneration ?? 1,
                state?.ProtocolGeneration ?? 1,
                await db.SyncChanges.AsNoTracking().MaxAsync(c => (long?)c.Id, ct) ?? 0,
                catalog.Accounts.Select(MasterDataDtoMapper.ToDto).ToList(),
                catalog.Pools.Select(MasterDataDtoMapper.ToDto).ToList(),
                catalog.Categories.Select(c => MasterDataDtoMapper.ToDto(c, catalog)).ToList(),
                catalog.TaxCategories.Select(MasterDataDtoMapper.ToDto).ToList());
        }
        finally
        {
            await transaction.RollbackAsync(ct);
        }

        await devices.TouchLastUsedAsync(deviceId, ct);
        return response;
    }

    // ---------- Push (Design D5) ----------

    /// <summary>
    /// Verarbeitet eine gepushte Geräteoperation (D5; Schritt 10: auch die
    /// Typen <c>correction</c> und <c>reversal</c>). Siehe Klassendoc zu
    /// Transaktion und den beiden Idempotenz-Stufen.
    /// </summary>
    public async Task<PushResult> PushAsync(string deviceId, SyncPushRequest envelope, CancellationToken ct)
    {
        ValidateEnvelope(envelope);
        var canonicalHash = CanonicalPayloadHash(envelope.Payload);

        var protocolState = await db.SyncProtocolStates.AsNoTracking()
            .FirstOrDefaultAsync(s => s.Id == "1", ct);
        var protocolGeneration = protocolState?.ProtocolGeneration ?? 1;

        await using var transaction = await db.Database.BeginTransactionAsync(ct);
        try
        {
            // Stufe 1: Operation-Nachweis existiert → idempotent oder Konflikt.
            var existing = await db.SyncOperations.AsNoTracking()
                .FirstOrDefaultAsync(o => o.DeviceId == deviceId
                    && o.OperationId == envelope.OperationId, ct);
            if (existing is not null)
            {
                if (existing.PayloadHash == canonicalHash)
                {
                    var (responseBookingId, revision) =
                        await ResolveResponseBookingAsync(existing, ct);
                    await transaction.CommitAsync(ct);
                    await devices.TouchLastUsedAsync(deviceId, ct);
                    return new PushResult(
                        "already_processed", responseBookingId, protocolGeneration, revision, true);
                }

                await transaction.RollbackAsync(ct);
                return new PushResult(
                    "payload_mismatch", existing.BookingId, protocolGeneration, 0, false,
                    $"OperationId '{envelope.OperationId}' wurde bereits mit anderem Inhalt verarbeitet.");
            }

            // Neue Operation: Fachbuchung/Korrektur/Storno + Nachweis +
            // Changelog in einer Transaktion. Alle drei Typen laufen über
            // die bestehenden Anwendungsfälle (ExpenseService,
            // CorrectionService, ReversalService) — dieselbe atomare
            // Transaktion (gemeinser LarioDbContext) und derselbe
            // Changelog-Weg über LarioDbContext.CollectSyncChanges.
            // Stufe 2 (identischer Inhalt ohne Nachweis) wird von den
            // Anwendungsfällen selbst abgebildet (Expense über
            // ExpectedBaseRevision 0; Korrektur/Storno über ihre eigene
            // Idempotenz auf Operation-Id bzw. Storno-Id).
            var proof = await ApplyOperationAsync(deviceId, envelope, canonicalHash, ct);
            await db.SaveChangesAsync(ct);
            await transaction.CommitAsync(ct);

            await devices.TouchLastUsedAsync(deviceId, ct);
            return new PushResult(
                proof.Created ? "accepted" : "already_processed",
                proof.ResponseBookingId, protocolGeneration, proof.Revision, true);
        }
        catch (DbUpdateException ex)
            when (ex.InnerException is SqliteException sql
                 && sql.SqliteExtendedErrorCode == UniqueConstraintExtendedCode)
        {
            // Paralleles Duplikat: der Unique Constraint (Gerät, OperationId)
            // hat einen gleichzeitigen Push durchlassen. Rollback, dann
            // Gewinner-Nachweis lesen und idempotent antworten.
            // (EF Core kapselt SQLite-Constraint-Verletzungen in
            // DbUpdateException — gleiches Muster wie
            // SqliteConstraintErrors.IsForeignKeyViolation; der Code ist
            // dort empirisch für Microsoft.Data.Sqlite 10.0.12 verifiziert.)
            await transaction.RollbackAsync(ct);
            var winner = await db.SyncOperations.AsNoTracking()
                .FirstOrDefaultAsync(o => o.DeviceId == deviceId
                    && o.OperationId == envelope.OperationId, ct);
            if (winner is null || winner.PayloadHash != canonicalHash)
            {
                throw;
            }

            var (responseBookingId, revision) = await ResolveResponseBookingAsync(winner, ct);
            await devices.TouchLastUsedAsync(deviceId, ct);
            return new PushResult(
                "already_processed", responseBookingId, protocolGeneration, revision, true);
        }
    }

    /// <summary>
    /// Wendet die Fachoperation des Push-Typs an (innerhalb der offenen
    /// Transaktion von <see cref="PushAsync"/>) und liefert den
    /// Idempotenznachweis samt Antwort-Semantik.
    /// <para>
    /// Antwort-Semantik (Schritt 10, D2-Prüfpunkt): <b>bookingId</b> ist
    /// die <i>ziel</i> der Operation (expense: die entstandene Buchung;
    /// correction: die korrigierte Buchung; reversal: das <i>Original</i>,
    /// nicht die Storno-Buchung), <b>revision</b> ist dessen aktuelle
    /// Server-BaseRevision. Die mobile Quittung speist damit weiterhin
    /// <c>bookings.base_revision</c> aus <c>response.revision</c> — für
    /// alle drei Typen korrekt. Die Storno-Buchung selbst erreicht das
    /// Gerät über den Changelog-Pull (Neu-Zeile für die Storno-Buchung +
    /// Revisions-Zeile für das Original).
    /// </para>
    /// </summary>
    private async Task<AppliedOperation> ApplyOperationAsync(
        string deviceId, SyncPushRequest envelope, string canonicalHash, CancellationToken ct)
    {
        string bookingId;
        string responseBookingId;
        int revision;
        bool created;

        switch (envelope.Type)
        {
            case SyncOperationType.Expense:
            {
                var result = await expenseService.CreateAsync(ToExpenseSpec(envelope.Payload), ct);
                bookingId = result.Booking.Id;
                responseBookingId = result.Booking.Id;
                revision = result.Booking.BaseRevision;
                created = result.Created;
                break;
            }

            case SyncOperationType.Correction:
            {
                var spec = ToCorrectionSpec(envelope);
                var result = await corrections.CorrectAsync(spec, ct);
                bookingId = result.Booking.Id;
                responseBookingId = result.Booking.Id;
                revision = result.Booking.BaseRevision;
                created = result.Created;
                break;
            }

            case SyncOperationType.Reversal:
            {
                var spec = ToReversalSpec(envelope);
                var result = await reversals.ReverseAsync(spec, ct);
                bookingId = result.Booking.Id;
                // Antwort zielt auf das Original (D2): dessen Id und die
                // frische Server-Revision (innerhalb der Transaktion ist
                // der aktualisierte Wert schon sichtbar).
                var original = await bookings.FindByIdAsync(spec.OriginalBookingId, ct)
                    ?? throw new InvalidReferenceException(
                        $"Storno '{spec.Id}': das Original '{spec.OriginalBookingId}' " +
                        "existiert nicht mehr — der Push kann nicht quittiert werden.");
                responseBookingId = original.Id;
                revision = original.BaseRevision;
                created = result.Created;
                break;
            }

            default:
                // Durch ValidateEnvelope ausgeschlossen.
                throw new LarioDomainException(
                    $"Unbekannter Operationstyp '{envelope.Type}'.");
        }

        // Idempotenznachweis (D5): (Gerät, OperationId) eindeutig; der
        // Changelog-Weg läuft über LarioDbContext.CollectSyncChanges beim
        // SaveChangesAsync in PushAsync (siehe Klassendoc).
        db.SyncOperations.Add(new SyncOperation
        {
            DeviceId = deviceId,
            OperationId = envelope.OperationId!, // durch ValidateEnvelope garantiert
            Type = envelope.Type!,
            PayloadHash = canonicalHash,
            PayloadJson = CanonicalJson(envelope.Payload),
            BookingId = bookingId,
            AcceptedAtUtc = DateTime.UtcNow
        });

        return new AppliedOperation(bookingId, responseBookingId, revision, created);
    }

    /// <summary>
    /// Löst einen vorhandenen Idempotenznachweis in die Push-Antwort-Semantik
    /// auf (siehe <see cref="ApplyOperationAsync"/> zu bookingId/revision).
    /// Für <c>reversal</c> zeigt die Antwort auf das Original der
    /// hinterlegten Storno-Buchung.
    /// </summary>
    private async Task<(string ResponseBookingId, int Revision)> ResolveResponseBookingAsync(
        SyncOperation operation, CancellationToken ct)
    {
        var booking = await bookings.FindByIdAsync(operation.BookingId, ct);
        if (booking is null)
        {
            return (operation.BookingId, 0);
        }

        if (operation.Type == SyncOperationType.Reversal
            && booking.ReversesBookingId is { } originalId)
        {
            var original = await bookings.FindByIdAsync(originalId, ct);
            return original is null
                ? (booking.Id, booking.BaseRevision)
                : (original.Id, original.BaseRevision);
        }

        return (booking.Id, booking.BaseRevision);
    }

    /// <summary>Ergebnis einer angewandten Push-Operation (siehe <see cref="ApplyOperationAsync"/>).</summary>
    /// <param name="BookingId">Id der vom Nachweis tragenden Buchung (expense/correction: Zielbuchung, reversal: Storno-Buchung).</param>
    /// <param name="ResponseBookingId">bookingId der Push-Antwort (reversal: das Original).</param>
    /// <param name="Revision">BaseRevision der Antwort-Buchung nach dieser Operation.</param>
    /// <param name="Created">true = neu angewendet, false = Idempotenz-Treffer des Anwendungsfalls.</param>
    private sealed record AppliedOperation(
        string BookingId,
        string ResponseBookingId,
        int Revision,
        bool Created);

    /// <summary>Envelope-Validierung vor der Transaktion (400-Fehlerkanal).</summary>
    private static void ValidateEnvelope(SyncPushRequest envelope)
    {
        if (string.IsNullOrWhiteSpace(envelope.OperationId))
        {
            throw new LarioDomainException("Die Push-Operation benötigt eine OperationId.");
        }

        if (envelope.Type is not (SyncOperationType.Expense or SyncOperationType.Correction
                or SyncOperationType.Reversal))
        {
            throw new LarioDomainException(
                $"Unbekannter Operationstyp '{envelope.Type ?? "<fehlend>"}' " +
                "(zulässig: expense, correction, reversal).");
        }

        if (envelope.Payload is null)
        {
            throw new LarioDomainException("Das Push-Payload fehlt.");
        }

        if (string.IsNullOrWhiteSpace(envelope.PayloadHash))
        {
            throw new LarioDomainException("Das Push-Payload benötigt den Geräte-Nachweis payloadHash.");
        }

        if (string.IsNullOrWhiteSpace(envelope.CreatedAtUtc))
        {
            throw new LarioDomainException("Die Push-Operation benötigt createdAtUtc.");
        }
        else if (!DateTime.TryParse(envelope.CreatedAtUtc, out _))
        {
            throw new LarioDomainException("createdAtUtc ist kein gültiges Datum.");
        }
    }

    /// <summary>
    /// Mappt das sync-eigene Payload (Roh-JSON, <see cref="JsonNode"/>) auf
    /// die identischen <see cref="ExpenseCommand"/>-Konzeptdaten und wendet
    /// die gleiche fachliche Validierung wie <c>POST /api/v1/expenses</c> an
    /// (Schemafehler im Roh-JSON → 400, keine Persistenz).
    /// </summary>
    internal static ExpenseSpec ToExpenseSpec(JsonNode? payload)
    {
        ArgumentNullException.ThrowIfNull(payload);

        ExpenseCommand? command;
        try
        {
            // Web-Default (camelCase + case-insensitiv): das Geräte-Payload
            // kommt über den generierten Client im selben JSON-Dialekt wie
            // die direkten Journal-Endpunkte. BCL-Default wäre
            // case-sensitiv und würde 'date'/'totalAmount' & Co. nicht
            // auf die PascalCase-Parameter mappen.
            command = System.Text.Json.JsonSerializer.Deserialize<ExpenseCommand>(
                payload.ToJsonString(), ExpensePayloadOptions);
            if (command is null)
            {
                throw new System.Text.Json.JsonException("Payload ist kein Objekt.");
            }
        }
        catch (System.Text.Json.JsonException)
        {
            throw new LarioDomainException(
                "Das Push-Payload ist kein gültiges Expense-Objekt (Schemafehler).");
        }

        return new ExpenseSpec
        {
            Id = command.Id,
            Date = JournalWriteEndpoints.ParseDate(command.Date, "date"),
            TotalAmount = new Money(command.TotalAmount),
            AccountId = command.AccountId,
            Note = command.Note,
            Splits = JournalWriteEndpoints.RequiredList(command.Splits, "splits")
                .Select(JournalWriteEndpoints.MapSplitSpec).ToList(),
            ExpectedBaseRevision = command.ExpectedBaseRevision,
        };
    }

    /// <summary>
    /// Payload-Shape <c>correction</c> (Schritt 10, D1 — an
    /// <c>CorrectionCommand</c> gekoppelt): <c>{bookingId,
    /// expectedBaseRevision, date?, note?, accountId?, totalAmount?,
    /// splits?, allocations?}</c>. Die Envelope-OperationId wird als
    /// Idempotenzschlüssel der Korrektur-Historie durchgereicht (derselbe
    /// Schlüssel wie im <c>POST .../corrections</c>-Endpunkt).
    /// </summary>
    internal static CorrectionSpec ToCorrectionSpec(SyncPushRequest envelope)
    {
        var payload = DeserializePayload<CorrectionPayloadDto>(
            envelope.Payload, "Korrektur");

        if (string.IsNullOrWhiteSpace(payload.BookingId))
        {
            throw new LarioDomainException(
                "Das Korrektur-Payload benötigt 'bookingId' (Id der zu korrigierenden Buchung).");
        }

        return new CorrectionSpec(
            payload.BookingId,
            envelope.OperationId!, // durch ValidateEnvelope garantiert
            payload.ExpectedBaseRevision,
            payload.Date is null ? null : JournalWriteEndpoints.ParseDate(payload.Date, "date"),
            payload.Note,
            payload.AccountId,
            payload.TotalAmount is null ? null : new Money(payload.TotalAmount.Value),
            JournalWriteEndpoints.OptionalList(payload.Splits, "splits") is { } splits
                ? splits.Select(JournalWriteEndpoints.MapSplitSpec).ToList()
                : null,
            JournalWriteEndpoints.OptionalList(payload.Allocations, "allocations") is { } allocations
                ? allocations
                    .Select(a => new IncomeAllocationSpec(a.PoolId, new Money(a.Amount)))
                    .ToList()
                : null);
    }

    /// <summary>
    /// Payload-Shape <c>reversal</c> (Schritt 10, D1 — an
    /// <c>ReversalCommand</c> gekoppelt): <c>{id, bookingId,
    /// expectedBaseRevision, date, note?}</c>. <c>id</c> ist die
    /// gerätegenerierte stabile Id der neuen Storno-Buchung
    /// (Idempotenzschlüssel des Stornos), <c>bookingId</c> das Original.
    /// </summary>
    internal static ReversalSpec ToReversalSpec(SyncPushRequest envelope)
    {
        var payload = DeserializePayload<ReversalPayloadDto>(
            envelope.Payload, "Storno");

        if (string.IsNullOrWhiteSpace(payload.Id))
        {
            throw new LarioDomainException(
                "Das Storno-Payload benötigt 'id' (stabile Id der neuen Storno-Buchung).");
        }

        if (string.IsNullOrWhiteSpace(payload.BookingId))
        {
            throw new LarioDomainException(
                "Das Storno-Payload benötigt 'bookingId' (Id des zu stornierenden Originals).");
        }

        return new ReversalSpec(
            payload.Id,
            payload.BookingId,
            payload.ExpectedBaseRevision,
            JournalWriteEndpoints.ParseDate(payload.Date, "date"),
            payload.Note);
    }

    /// <summary>
    /// Roh-JSON-Payload in das typisierte DTO mappen (Web-Defaults,
    /// siehe <see cref="ToExpenseSpec"/>); Schemafehler → 400
    /// validation_error, keine Persistenz.
    /// </summary>
    private static T DeserializePayload<T>(JsonNode? payload, string operationLabel)
        where T : class
    {
        ArgumentNullException.ThrowIfNull(payload);
        try
        {
            var dto = System.Text.Json.JsonSerializer.Deserialize<T>(
                payload.ToJsonString(), ExpensePayloadOptions);
            if (dto is null)
            {
                throw new System.Text.Json.JsonException("Payload ist kein Objekt.");
            }

            return dto;
        }
        catch (System.Text.Json.JsonException)
        {
            throw new LarioDomainException(
                $"Das Push-Payload ist kein gültiges {operationLabel}-Objekt (Schemafehler).");
        }
    }

    /// <summary>DTO des <c>correction</c>-Payloads (an CorrectionCommand gekoppelt).</summary>
    private sealed record CorrectionPayloadDto(
        string? BookingId,
        int ExpectedBaseRevision,
        string? Date,
        string? Note,
        string? AccountId,
        long? TotalAmount,
        IReadOnlyList<ExpenseSplitCommand>? Splits,
        IReadOnlyList<IncomeAllocationCommand>? Allocations);

    /// <summary>DTO des <c>reversal</c>-Payloads (an ReversalCommand gekoppelt).</summary>
    private sealed record ReversalPayloadDto(
        string? Id,
        string? BookingId,
        int ExpectedBaseRevision,
        string? Date,
        string? Note);

    // ---------- Changelog-Pull (Design D6) ----------

    /// <summary>
    /// Changelog-Zeilen ab <c>cursor</c> (Id &gt; cursor), max. <c>limit</c>
    /// (Default 500, max. 5000). <c>complete</c> ist nur true, wenn die
    /// Seite alle Änderungen ab dem Cursor enthält — dann (und nur dann)
    /// darf das Gerät seinen Cursor auf <c>cursor</c> fortschreiben (D6).
    /// </summary>
    public async Task<SyncPullResponse> GetChangesAsync(long cursor, int limit, CancellationToken ct)
    {
        if (cursor < 0)
        {
            throw new LarioDomainException("Der Cursor muss mindestens 0 sein.");
        }

        var effectiveLimit = limit <= 0 ? DefaultPullLimit : Math.Min(limit, MaxPullLimit);

        // Konsistenter Lesezeitpunkt (D4/D6): Seitenzeilen und max Id
        // aus derselben Lese-Transaktion. Der Cursor ist das max Id der
        // TABELLE (N'), nicht das letzte Id der Seite — das Gerät
        // darf ihn nur bei complete=true fortschreiben; ein zwischen
        // Cursor und N' geschriebener Eintrag wird auf der nächsten
        // Seite nachgeliefert (Id > übergebener Cursor).
        SyncPullResponse response;
        await using var transaction = await db.Database.BeginTransactionAsync(ct);
        try
        {
            var maxId = await db.SyncChanges.AsNoTracking()
                .MaxAsync(c => (long?)c.Id, ct) ?? 0;
            var rows = await db.SyncChanges.AsNoTracking()
                .Where(c => c.Id > cursor)
                .OrderBy(c => c.Id)
                .Take(effectiveLimit)
                .Select(c => new SyncChangeDto(c.Id, c.EntityType, c.EntityId, c.Revision))
                .ToListAsync(ct);

            var complete = rows.Count < effectiveLimit;
            response = new SyncPullResponse(maxId, complete, !complete, rows);
        }
        finally
        {
            await transaction.RollbackAsync(ct);
        }

        return response;
    }

    /// <summary>JSON-Optionen für das Expense-Payload (Web-Default, siehe ToExpenseSpec).</summary>
    private static readonly System.Text.Json.JsonSerializerOptions ExpensePayloadOptions =
        new(System.Text.Json.JsonSerializerDefaults.Web);

    // ---------- Kanonisches Payload (Idempotenz-Nachweis, B1) ----------

    /// <summary>
    /// Kanonische JSON-Form des Payloads (B1): Objekte mit <b>ordinal
    /// sortierten Schlüsseln</b>, Arrays in Originalreihenfolge (fachlich
    /// signifikant), Primitive unverändert, kompakte Serialisierung (kein
    /// Whitespace), Schlüsselnamen exakt wie empfangen (camelCase), UTF-8.
    /// Beide Enden (Host, TypeScript-Client) müssen aus demselben JSON
    /// dieselben Bytes erzeugen — die Basis des serverseitigen
    /// Idempotenz-Hashes (D5: gleiche logische Inhalte → gleicher Hash,
    /// unabhängig von der Key-Reihenfolge im Client-JSON).
    /// </summary>
    internal static string CanonicalJson(JsonNode? payload)
    {
        ArgumentNullException.ThrowIfNull(payload);
        return System.Text.Json.JsonSerializer.Serialize(CanonicalizeNode(payload), CanonicalJsonOptions);
    }

    /// <summary>
    /// Rekursive Kanonik: Objektschlüssel ordinal sortiert (byteweise,
    /// locale-unabhängig), Arrays in Originalreihenfolge, Werte rekursiv.
    /// JSON-<c>null</c> bleibt <c>null</c> (der JsonObject-Indexer hält
    /// Schlüssel mit <c>null</c>-Wert als JSON-<c>null</c> vor — der Key
    /// geht also nicht verloren).
    /// </summary>
    private static JsonNode? CanonicalizeNode(JsonNode? node)
    {
        if (node is null)
        {
            // JSON-null.
            return null;
        }

        if (node is JsonObject source)
        {
            // JsonObject implementiert in dieser Runtime direkt
            // IDictionary<string, JsonNode?> (keine Properties/Keys-
            // Eigenschaft) — Keys über die Iteration lesen.
            var sorted = new JsonObject();
            foreach (var key in source.Select(kv => kv.Key).OrderBy(k => k, StringComparer.Ordinal))
            {
                sorted[key] = CanonicalizeNode(source[key]);
            }

            return sorted;
        }

        if (node is JsonArray sourceArray)
        {
            var result = new JsonArray();
            foreach (var item in sourceArray)
            {
                result.Add(CanonicalizeNode(item));
            }

            return result;
        }

        return node.DeepClone();
    }

    /// <summary>
    /// SHA-256-Hash des kanonischen Payloads: <b>64 hex-Zeichen,
    /// klein, kein Präfix</b> (B1 — byte-identisch zum Client-Hash; die
    /// Spalte <c>sync_operations.PayloadHash</c> ist max. 64).
    /// </summary>
    public static string CanonicalPayloadHash(JsonNode? payload)
    {
        var bytes = SHA256.HashData(Encoding.UTF8.GetBytes(CanonicalJson(payload!)));
        return Convert.ToHexString(bytes).ToLowerInvariant();
    }

    private static readonly System.Text.Json.JsonSerializerOptions CanonicalJsonOptions = new()
    {
        WriteIndented = false,
        DefaultIgnoreCondition = System.Text.Json.Serialization.JsonIgnoreCondition.Never,
    };

}
