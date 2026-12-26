export {
  AUTO_LINKED_DEP_DIRS,
  computeBufferSha256,
  computeFileSha256,
  isAutoLinkedWorktreeDep,
  isIgnorableUntrackedStateLine,
  probeRepoCleanliness,
  resolveGitHead,
  resolveGitTreeSha,
} from './evidence/git-digest.mjs';

export {
  REQUIRED_RECEIPT_FIELDS,
  VALID_ARTIFACT_KINDS,
  VALID_VERDICTS,
  createReceipt,
  resolveContractOwner,
  resolveContractOwners,
  validateReceipt,
} from './evidence/receipt.mjs';

export { checkFreshness } from './evidence/freshness.mjs';
