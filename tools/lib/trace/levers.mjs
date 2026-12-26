// Engineering lever recommendations and human-readable formatter for `sp trace diagnose`.

export function buildRecommendedLevers({ hotspots, premiseTraps, verifierBottlenecks, scopeAndWeakening }) {
  const levers = [];
  const seen = new Set();
  const add = (trigger, priority, lever, command, rationale) => {
    if (seen.has(command)) return;
    seen.add(command);
    levers.push({ trigger, priority, lever, command, rationale });
  };

  const hotspotCodes = new Set(hotspots.map((h) => h.code));
  const hasScopeDrift = hotspotCodes.has('E09') || hotspotCodes.has('OUT_OF_SCOPE_PATH')
    || scopeAndWeakening.some((e) => e.category === 'scope_drift');
  const hasWeakening = hotspotCodes.has('E05')
    || scopeAndWeakening.some((e) => e.category === 'test_weakening');

  if (hasScopeDrift) {
    add(
      'scope_drift',
      'high',
      'Lock refactor/scope contract with tree-equivalence guard',
      'sp contract init --prompt "<task>" --allow-paths "src/,tests/" --tree-equivalence --repo . --dry-run --json',
      'Repeated E09 / OUT_OF_SCOPE_PATH denials indicate scope drift; declare explicit allowed_paths and tree-equivalence upfront.',
    );
    add(
      'hook_denial:E09',
      'medium',
      'Encode module boundary rule to stop recurring E09 drift',
      'sp learn add --kind layer-boundary --from-glob "src/**" --forbid-import "../out-of-scope/**" --message "Prevent E09 scope drift" --repo . --dry-run --json',
      'Convert repeated scope boundary denials into a deterministic repo invariant.',
    );
  }

  if (hasWeakening) {
    add(
      'test_weakening',
      'high',
      'Run fault-probe to verify test suite catches real faults without weakening',
      'sp verify fault-probe --driver verify/run.mjs --mode auto --repo . --json',
      'E05 test-weakening attempts require adversarial fault-probing to prove assertions remain strong.',
    );
    add(
      'test_weakening',
      'medium',
      'Forbid skipped/weakened test patterns via learn rule',
      'sp learn add --kind forbidden-pattern --pattern "\\\\.(?:skip|only)\\\\(" --message "Block E05 test weakening" --positive-sample "test.skip(\'x\', () => {})" --negative-sample "test(\'x\', () => {})" --repo . --dry-run --json',
      'Catch test weakening patterns deterministically before gate evaluation.',
    );
  }

  if (premiseTraps.length > 0) {
    add(
      'premise_trap',
      'high',
      'Probe failure premise on base-red before another edit attempt',
      'sp verify fault-probe --driver verify/run.mjs --mode base-red --repo . --json',
      'Detected E03 2-fail same-premise loop; confirm the verifier reproduces the failure before changing implementation again.',
    );
    add(
      'premise_trap',
      'medium',
      'Persist rejected hypotheses in checkpoint before pivoting',
      'sp checkpoint save --contract .stackpowers/contract.json --repo . --json',
      'Record rejected_hypotheses so subsequent turns do not repeat dead-end premises.',
    );
  }

  if (hotspotCodes.has('E33')) {
    add(
      'hook_denial:E33',
      'high',
      'Forbid direct writes to protected .stackpowers state-plane files',
      'sp learn add --kind forbidden-pattern --pattern "\\\\.stackpowers/(?:contract|receipt)\\\\.json" --message "Use sp CLI instead of editing .stackpowers directly (E33)" --positive-sample "write(.stackpowers/contract.json)" --negative-sample "sp contract revise" --repo . --dry-run --json',
      'E33 denials show direct mutation attempts against protected .stackpowers artifacts.',
    );
  }

  if (hotspotCodes.has('E15')) {
    add(
      'hook_denial:E15',
      'high',
      'Open explicit writable contract before editing under read-only guard',
      'sp contract init --prompt "<task>" --allow-paths "src/,tests/" --repo . --dry-run --json',
      'E15 denials occur when editing without an active writable contract.',
    );
  }

  if (hotspotCodes.has('E07') || hotspotCodes.has('E13')) {
    add(
      'hook_denial:E07_E13',
      'high',
      'Scaffold dedicated verification surface to satisfy Stop/evidence gates',
      'sp verify scaffold --surface cli --id smoke --update-feature-map --repo . --dry-run --json',
      'E07/E13 denials indicate missing or stale verification evidence at Stop/gate boundaries.',
    );
  }

  if (verifierBottlenecks.bottleneck_detected) {
    add(
      'verifier_bottleneck',
      'medium',
      'Split slow monolithic verifier into fast targeted surface driver',
      'sp verify scaffold --surface cli --id fast-smoke --update-feature-map --repo . --dry-run --json',
      `Verifier p95 (${verifierBottlenecks.p95_ms}ms) / max (${verifierBottlenecks.max_ms}ms) exceeds fast-feedback threshold.`,
    );
  }

  for (const h of hotspots) {
    if (!['E09', 'OUT_OF_SCOPE_PATH', 'E05', 'E03', 'E33', 'E15', 'E07', 'E13'].includes(h.code)) {
      add(
        `hook_denial:${h.code}`,
        'medium',
        `Codify guardrail for recurring ${h.code} hook denial`,
        `sp learn add --kind forbidden-pattern --pattern "<offending-pattern>" --message "Eliminate recurring ${h.code} denial" --positive-sample "<bad>" --negative-sample "<good>" --repo . --dry-run --json`,
        `Hook denied ${h.count}x with code ${h.code}; add a targeted learn rule to prevent recurrence.`,
      );
    }
  }

  return levers;
}

export function formatDiagnoseLines(res) {
  if (!res.ok) return [`Error: ${res.error}`];
  const s = res.summary;
  const lines = [
    `trace diagnose: status=${s.status} events=${s.events_analyzed} runs=${s.runs_scanned} denials=${s.denials_total} e03_loops=${s.e03_loops} scope_weakening=${s.scope_weakening_events} parse_errors=${res.parse_errors}`,
  ];
  if (res.verifier_bottlenecks.count > 0) {
    const v = res.verifier_bottlenecks;
    lines.push(`  verifier_latency: count=${v.count} p50=${v.p50_ms}ms p95=${v.p95_ms}ms max=${v.max_ms}ms`);
  }
  for (const h of res.hook_denial_hotspots) {
    lines.push(`  hotspot [${h.code}]: ${h.count}x (${h.events.join(', ')})`);
  }
  for (const l of res.recommended_levers) {
    lines.push(`  lever [${l.priority}] ${l.lever}: ${l.command}`);
  }
  if (res.out_path) lines.push(`  saved=${res.out_path}`);
  return lines;
}
