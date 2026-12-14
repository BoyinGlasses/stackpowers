// Pure endpoint ceilings shared by contract initialization, integration and hooks.
// Routes, rigor and acceptance text are never permission sources.
export const ENDPOINT_ORDER = [
  'explain',
  'plan',
  'review',
  'implement-and-verify',
  'accepted',
  'merge-ready',
  'merged',
  'deployed',
];

export function endpointRank(endpoint) {
  return typeof endpoint === 'string' ? ENDPOINT_ORDER.indexOf(endpoint.trim()) : -1;
}

export function minEndpoint(a, b) {
  if (a == null) return b;
  if (b == null) return a;
  return endpointRank(a) <= endpointRank(b) ? a : b;
}

function ceiling(endpoint) {
  return endpoint === 'implement-and-verify' ? 'accepted' : endpoint;
}

function invalid(error) {
  return { ok: false, error, allowed_endpoint: null };
}

export function resolveAuthority({ authority = null, contract = null } = {}) {
  if (authority != null && endpointRank(authority) < 0) {
    return invalid(`Invalid --authority "${authority}": expected one of ${ENDPOINT_ORDER.join('|')}`);
  }
  const explicitCap = authority == null ? null : ceiling(authority.trim());
  let contractCap = null;
  if (contract != null) {
    if (typeof contract !== 'object' || Array.isArray(contract)) return invalid('Invalid contract');
    if (contract.endpoint != null && endpointRank(contract.endpoint) < 0) {
      return invalid('Invalid contract.endpoint');
    }
    let requested = ceiling(contract.endpoint?.trim());
    const grant = contract.authority;
    let granted = null;
    if (typeof grant === 'string') {
      const value = grant.trim();
      if (endpointRank(value) >= 0) granted = ceiling(value);
      else if (/^read-?only$/i.test(value)) granted = 'review';
      else if (/^none$/i.test(value)) granted = 'explain';
      else return invalid(`Invalid contract.authority "${grant}": expected one of ${ENDPOINT_ORDER.join('|')}|read-only|none`);
    } else if (grant != null) {
      if (typeof grant !== 'object' || Array.isArray(grant)) {
        return invalid('Invalid contract.authority: expected string or authority object');
      }
      for (const key of ['allow_write', 'allow_merge', 'allow_deploy']) {
        if (Object.hasOwn(grant, key) && typeof grant[key] !== 'boolean') {
          return invalid(`Invalid contract.authority.${key}: expected boolean`);
        }
      }
      if (grant.allow_merge === true && grant.allow_write !== false) {
        granted = grant.allow_deploy === true ? 'deployed' : 'merged';
        // Legacy DAGs explicitly grant merge on accepted implementation work.
        // A prepare-only endpoint remains a hard stop, even with that flag.
        if (requested === 'accepted') requested = 'merged';
      } else {
        granted = grant.allow_write === true ? 'merge-ready' : 'review';
      }
    } else if (requested && !explicitCap) {
      // Older endpoint-only contracts still support local work, not landing.
      granted = 'merge-ready';
    }
    contractCap = minEndpoint(requested, granted);
    if (contract.scope?.forbidden_writes === true) contractCap = minEndpoint(contractCap, 'review');
  }
  return {
    ok: true,
    error: null,
    allowed_endpoint: minEndpoint(explicitCap, contractCap) ?? 'merge-ready',
    explicit_authority: explicitCap,
    contract_authority: contractCap,
  };
}

export const resolveAllowedEndpoint = resolveAuthority;

export function isReadOnlyContract(contract) {
  const result = resolveAuthority({ contract });
  return !result.ok || endpointRank(result.allowed_endpoint) < endpointRank('implement-and-verify');
}

export function isMergeAuthorized(contract) {
  const result = resolveAuthority({ contract });
  return result.ok && endpointRank(result.allowed_endpoint) >= endpointRank('merged');
}
