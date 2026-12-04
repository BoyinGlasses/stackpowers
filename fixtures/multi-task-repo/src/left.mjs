import { normalizeRecord } from './base.mjs';

export function computeLeft(input) {
  const rec = normalizeRecord(input);
  return { id: rec.id, left: rec.value * 2 };
}
