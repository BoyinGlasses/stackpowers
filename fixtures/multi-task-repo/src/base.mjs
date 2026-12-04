export function normalizeRecord(input) {
  if (!input || typeof input !== 'object') {
    throw new TypeError('input must be an object');
  }
  return {
    id: String(input.id || '').trim(),
    value: Number(input.value || 0),
  };
}
