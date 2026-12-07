/**
 * Gemeinsame Mapper-Helfer der Buchungs-Repositorys (Schritt 10,
 * Batch 2). Aus `bookings.repository.ts` extrahiert, damit die
 * Nur-Lese-Facade (`BookingsReadRepository`) dieselbe Pool-Id-
 * Normalisierung nutzt — kein Verhaltenswechsel für die Buchungen.
 */

/**
 * Pool-IDs aus `GROUP_CONCAT(DISTINCT pool_id)` parsen:
 * kommagetrennt, trimmen, leere Teile weg. `null`/leerer String → [].
 */
export function parsePoolIds(value: unknown): string[] {
  if (typeof value !== 'string' || value === '') {
    return [];
  }
  return value
    .split(',')
    .map((p) => p.trim())
    .filter((p) => p !== '');
}
