import { normalizeRecord } from './base.mjs';

export function computeRight(input) {
  const rec = normalizeRecord(input);
  return { id: rec.id, right: rec.value + 10 };
}
