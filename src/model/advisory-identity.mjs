import { createHash } from 'node:crypto';

// UUIDv8 identity; the original business event remains in dedupe_key.
export function advisoryUuid(eventKey) {
  if (typeof eventKey !== 'string' || !eventKey) throw new Error('invalid_event_key');
  const bytes = createHash('sha256').update(`hengyu:advisory:${eventKey}`).digest().subarray(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x80;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
