// REG-CHECK-ONCE. These proofs are real invariant gates, not cached results.
// tests/phase-runner-contract.mjs covers missing and repeated owners.
export const sharedProofs = Object.freeze([
  { script: 'effects:test', name: 'machine-effects-contract', invariants: ['INV-002','INV-003','INV-004','INV-005','INV-012','INV-014','INV-015'], file: 'tests/machine-effects/run.mjs' },
  { script: 'compiler-truth', name: 'arm64-compiler-truth', invariants: ['INV-014'], file: 'tests/compiler-truth/run.mjs' },
]);

function requirePlan(ok, detail) {
  if (!ok) throw new Error('check-plan: ' + detail);
}

export function validateInvariantProofs(scripts) {
  requirePlan(scripts['invariants:test'] === 'node tools/validation/invariant-gates.mjs', 'invariant runner changed');
  for (const { script, file } of sharedProofs) {
    requirePlan(scripts[script] === 'node ' + file, script + ' no longer matches the invariant proof');
  }
}

// Validate the actual npm command graph. Shell tricks, optional execution,
// unknown providers and cycles cannot count as a required regression.
export function validateCheckPlan(scripts) {
  validateInvariantProofs(scripts);
  requirePlan(scripts['semantic-v2:check'] === 'node tests/semantic-v2/run.mjs --within-check', 'unexpected combined runner');
  requirePlan(scripts['semantic-v2:test'] === 'node tests/semantic-v2/run.mjs', 'unexpected standalone runner');
  const owners = {
    check: ['invariants:test', 'migration:test', 'semantic-v2:check', 'phase4:test', 'phase7:test', 'phase12:test', 'test', 'benchmark:baseline'],
    test: ['core:test', 'ui:test', 'integration:core', 'pinpoint:test', 'bainary-remediation:core'],
    'integration:core': ['semantic:test', 'decompiler:test', 'platform:test', 'runtime:test', 'metadata:core'],
  };
  const seen = new Map();
  const visited = new Set();
  const files = new Set();
  function visit(name) {
    requirePlan(!visited.has(name), 'repeated or recursive npm script: ' + name);
    visited.add(name);
    requirePlan(typeof scripts[name] === 'string' && scripts[name].trim(), 'missing npm script: ' + name);
    const steps = scripts[name].split(/\s+&&\s+/);
    for (const step of steps) {
      requirePlan(/^(?:npm (?:test|run [\w:.-]+)|node [\w./:* -]+)$/.test(step), name + ' has an unrecognized command: ' + step);
      requirePlan(!seen.has(step), step + ' repeated in ' + name + ' and ' + seen.get(step));
      for (const file of step.split(' ').filter(arg => arg.startsWith('tests/'))) {
        requirePlan(!files.has(file), 'repeated test file: ' + file);
        files.add(file);
        requirePlan(!/^tests\/phase(?:4|7|12)\/.*\.test\.mjs$/.test(file), 'phase runner already discovers ' + file);
        requirePlan(file !== 'tests/decompiler/value-dependency.test.mjs', 'decompiler:test already runs ' + file);
      }
      seen.set(step, name);
      if (step === 'npm test') visit('test');
      else if (step.startsWith('npm run ')) visit(step.slice(8));
    }
    for (const child of owners[name] ?? []) {
      const command = child === 'test' ? 'npm test' : 'npm run ' + child;
      requirePlan(steps.includes(command) && scripts[child]?.trim(), name + ' must run ' + child);
    }
  }
  visit('check');
  for (const { script, file } of sharedProofs) {
    requirePlan(!seen.has('npm run ' + script) && !seen.has('node ' + file), script + ' already runs in invariants:test');
  }
  requirePlan(!seen.has('npm run semantic-v2:test'), 'nested standalone semantic-v2:test');
}
