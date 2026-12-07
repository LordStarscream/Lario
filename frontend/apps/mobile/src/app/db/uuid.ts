/**
 * UUIDv4-Helfer (Muster `app/sqlite.service.ts`): `crypto.randomUUID()`
 * im Android-WebView (HTTPS-Kontext); Fallback über
 * `crypto.getRandomValues`, dadurch auf jedem Pfad verfügbar.
 *
 * Aus `bookings.repository.ts` extrahiert (Schritt 10, Batch 2), damit
 * weitere Repositorys (z. B. `SyncConflictsRepository`) dieselbe
 * ID-Erzeugung ohne Importzyklus nutzen.
 */
export function newId(): string {
  const cryptoObj = globalThis.crypto;
  if (cryptoObj?.randomUUID) {
    return cryptoObj.randomUUID();
  }
  const bytes = new Uint8Array(16);
  cryptoObj.getRandomValues(bytes);
  bytes[6] = (bytes[6] & 0x0f) | 0x40; // Version 4
  bytes[8] = (bytes[8] & 0x3f) | 0x80; // Variant 10
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
