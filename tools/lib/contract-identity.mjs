import { createHash } from 'node:crypto';

export function contractIntentDigest(intent) {
  if (typeof intent !== 'string' || !intent.trim()) return null;
  return 'sha256:' + createHash('sha256').update(intent).digest('hex');
}

export function hasValidIntentBinding(contract) {
  const digest = contract?.intent_digest;
  return digest === undefined || (typeof digest === 'string' && digest === contractIntentDigest(contract.intent));
}

export function matchesReceiptIntent(receipt, contract) {
  return receipt?.contract_intent_digest === contract?.intent_digest && hasValidIntentBinding(contract);
}
