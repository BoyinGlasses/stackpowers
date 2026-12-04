export function formatReleaseTag(version, channel = 'stable') {
  if (typeof version !== 'string' || !version.trim()) {
    throw new TypeError('version must be a non-empty string');
  }
  const clean = version.trim().replace(/^v/, '');
  return channel === 'stable' ? `v${clean}` : `v${clean}-${channel}`;
}

export function buildReleaseSummary({ version, commits = [], channel = 'stable' } = {}) {
  const tag = formatReleaseTag(version, channel);
  const count = Array.isArray(commits) ? commits.length : 0;
  return `${tag} (${count} commit${count === 1 ? '' : 's'})`;
}
