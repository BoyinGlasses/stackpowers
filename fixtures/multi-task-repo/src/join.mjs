import { computeLeft } from './left.mjs';
import { computeRight } from './right.mjs';

export function joinSlices(input) {
  const l = computeLeft(input);
  const r = computeRight(input);
  return { id: l.id, total: l.left + r.right };
}
