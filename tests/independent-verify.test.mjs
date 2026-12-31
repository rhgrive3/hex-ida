// Self-test of the independent semantic-equivalence verifier
// (tools/validation/independent-verify). Checks the verifier itself, so the
// result does not depend on the current decompiler output:
//   - identity decompilations pass (false-positive guard)
//   - hand-written wrong decompilations are detected
//   - every frozen regression fixture is still detected on its minimal input
//   - sampled SMT lifter encoding classes agree with Unicorn
//   - SMT proves identity equivalent and confirms a known non-equivalence
// Direct execution requires all verifier tools. The optional nightly registry
// checks prerequisites before scheduling this test.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn as nodeSpawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkNeeds } from '../tools/validation/run-registry.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TOOL = path.join(ROOT, 'tools/validation/independent-verify');

// Bound both the process and its pipes. A timed-out child can leave descendants
// holding stdout/stderr open; destroy those streams and kill its POSIX process
// group rather than waiting for EOF from an unrelated surviving process.
function spawnBounded(command, args, { encoding, maxBuffer = 1024 * 1024, timeout, ...options }) {
  return new Promise(resolve => {
    const grouped = process.platform !== 'win32';
    const child = nodeSpawn(command, args, { ...options, detached: grouped, stdio: ['ignore', 'pipe', 'pipe'] });
    const chunks = { stdout: [], stderr: [] };
    const sizes = { stdout: 0, stderr: 0 };
    let error, timer;
    const terminate = code => {
      if (error) return;
      error = Object.assign(new Error('verifier-subprocess-' + code.toLowerCase()), { code });
      if (child.pid) {
        try {
          if (grouped) process.kill(-child.pid, 'SIGKILL');
          else child.kill('SIGKILL');
        } catch (killError) {
          if (killError.code !== 'ESRCH') {
            error = killError;
            child.kill('SIGKILL');
          }
        }
      }
      child.stdout.destroy();
      child.stderr.destroy();
    };
    for (const name of ['stdout', 'stderr']) {
      child[name].on('data', bytes => {
        const remaining = maxBuffer - sizes[name];
        if (remaining > 0) {
          const kept = bytes.subarray(0, remaining);
          chunks[name].push(kept);
          sizes[name] += kept.length;
        }
        if (bytes.length > remaining) terminate('ENOBUFS');
      });
    }
    child.on('error', spawnError => { error ??= spawnError; });
    child.on('close', (status, signal) => {
      clearTimeout(timer);
      const output = name => {
        const bytes = Buffer.concat(chunks[name], sizes[name]);
        return encoding ? bytes.toString(encoding) : bytes;
      };
      const stdout = output('stdout'), stderr = output('stderr');
      resolve({ status, signal, error, stdout, stderr, output: [null, stdout, stderr], pid: child.pid });
    });
    if (timeout > 0) timer = setTimeout(() => terminate('ETIMEDOUT'), timeout); // clock-ok: hard test-process resource bound
  });
}

test('bounded verifier subprocess kills a SIGTERM-resistant direct child', {skip: process.platform === 'win32'}, async () => {
  const probe = await spawnBounded('python3', ['-c', 'import signal,time; signal.signal(signal.SIGTERM, signal.SIG_IGN); print("ready", flush=True); time.sleep(60)'], {encoding:'utf8', timeout:2000});
  assert.equal(probe.error?.code, 'ETIMEDOUT');
  assert.equal(probe.signal, 'SIGKILL');
  assert.equal(probe.stdout.trim(), 'ready');
});

test('bounded verifier subprocess cannot be held open by inherited grandchild streams', {skip: process.platform === 'win32'}, async () => {
  const probe = await spawnBounded('python3', ['-c', 'import subprocess,sys,time; subprocess.Popen([sys.executable,"-c",\'import time; print("grandchild-ready",flush=True); time.sleep(6); print("late",flush=True)\']); time.sleep(60)'], {encoding:'utf8', timeout:2000});
  assert.equal(probe.error?.code, 'ETIMEDOUT');
  assert.equal(probe.signal, 'SIGKILL');
  assert.equal(probe.stdout.trim(), 'grandchild-ready');
});

test('bounded subprocess retains normal stdout, stderr and output limit', async () => {
  const good = await spawnBounded(process.execPath, ['-e', 'console.log("ok"); console.error("err")'], {encoding:'utf8', timeout:2000});
  assert.ifError(good.error);
  assert.equal(good.status, 0);
  assert.equal(good.stdout.trim(), 'ok');
  assert.equal(good.stderr.trim(), 'err');
  const large = await spawnBounded(process.execPath, ['-e', 'process.stdout.write("a".repeat(4096))'], {encoding:'utf8', timeout:2000, maxBuffer:1024});
  assert.equal(large.error?.code, 'ENOBUFS');
  assert.equal(large.stdout.length, 1024);
  const missing = await spawnBounded('/nonexistent-command-iv', [], {encoding:'utf8', timeout:2000});
  assert.equal(missing.error?.code, 'ENOENT');
});

// This checked-in contract is independent of the loops that generate the report.
const selftestInventory = JSON.parse(fs.readFileSync(path.join(TOOL, 'iv', 'selftest-inventory.json'), 'utf8'));

const inventorySections = ['identity', 'lifter', 'mutants'];

function assertSelftestInventory(report, contract = selftestInventory) {
  assert.ok(contract && typeof contract === 'object' && !Array.isArray(contract), 'invalid self-test inventory contract');
  assert.deepEqual(Object.keys(contract).sort(), inventorySections, 'invalid self-test inventory contract sections');
  for (const section of inventorySections) {
    const expected = contract[section];
    assert.ok(Array.isArray(expected) && expected.length > 0 && expected.every(key => typeof key === 'string' && key.length > 0)
      && new Set(expected).size === expected.length, `invalid self-test inventory contract keys: ${section}`);
    const actual = report[section];
    assert.ok(actual && typeof actual === 'object' && !Array.isArray(actual), `invalid self-test inventory: ${section}`);
    assert.deepEqual(Object.keys(actual).sort(), [...expected].sort(), `incomplete self-test inventory: ${section}`);
  }
}

test('independent self-test requires the exact report inventory', () => {
  const full = Object.fromEntries(Object.entries(selftestInventory).map(([name, keys]) =>
    [name, Object.fromEntries(keys.map(key => [key, true]))]));
  assert.doesNotThrow(() => assertSelftestInventory(full));
  assert.throws(() => assertSelftestInventory(full, {}), /inventory contract/);
  for (const name of inventorySections) {
    const keys = selftestInventory[name];
    for (const invalid of [[], [keys[0], keys[0]], [1]]) {
      assert.throws(() => assertSelftestInventory(full, { ...selftestInventory, [name]: invalid }), /inventory contract/);
    }
    const partial = { ...full[name] };
    delete partial[keys[0]];
    for (const invalid of [{}, partial, { ...partial, unexpected: true }]) {
      assert.throws(() => assertSelftestInventory({ ...full, [name]: invalid }), /incomplete self-test inventory/);
    }
  }
});

test('Python self-test producer requires the exact report inventory', async () => {
  const probe = await spawnBounded('python3', ['-B', '-c', `
import json
from pathlib import Path
from unittest.mock import patch
from iv.selftest import _complete_report_inventory
contract = json.loads(Path("iv/selftest-inventory.json").read_text(encoding="utf-8"))
good = {name: dict.fromkeys(keys, True) for name, keys in contract.items()}
assert _complete_report_inventory(good)
for name in ("identity", "mutants", "lifter"):
    keys = contract[name]
    partial = dict(good[name])
    del partial[keys[0]]
    for invalid in ({}, partial, {**partial, "unexpected": True}):
        assert not _complete_report_inventory({**good, name: invalid}), name
    for invalid in ([], [keys[0], keys[0]], [1]):
        with patch.object(Path, "read_text", return_value=json.dumps({**contract, name: invalid})):
            assert not _complete_report_inventory(good), name
with patch.object(Path, "read_text", return_value="{}"):
    assert not _complete_report_inventory(good)
`], { cwd: TOOL, encoding: 'utf8', timeout: 10_000 });
  assert.ifError(probe.error);
  assert.equal(probe.status, 0, probe.stderr);
});

test('independent verifier self-test (identity, mutants, fixtures, lifter, SMT)', { timeout: 900_000 }, async () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'hex-iv-selftest-'));
  try {
    const r = await spawnBounded('python3', ['-m', 'iv', 'selftest', '--out', out], {
      cwd: TOOL, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, timeout: 880_000,
    });
    assert.ifError(r.error);
    const text = (r.stdout || '').trim();
    const start = text.indexOf('{');
    assert.ok(start >= 0, `selftest produced no JSON (status ${r.status}):\n${(r.stderr || '').slice(-2000)}`);
    const res = JSON.parse(text.slice(start));
    assert.ok(!res.skipped, `Independent verifier prerequisites missing: ${res.skipped}`);
    assertSelftestInventory(res);
    for (const [name, verdict] of Object.entries(res.identity)) {
      assert.equal(verdict, 'pass', `identity decompilation of ${name} must pass`);
    }
    for (const [name, verdict] of Object.entries(res.mutants)) {
      assert.ok(['mismatch', 'mismatch-declared-loss'].includes(verdict), `mutant ${name} not detected: ${verdict}`);
    }
    assert.ok(Object.keys(res.fixtures).length >= 12, 'required fixture inventory incomplete');
    for (const [id, detected] of Object.entries(res.fixtures)) {
      assert.equal(detected, true, `regression fixture ${id} no longer detected`);
    }
    for (const [cls, s] of Object.entries(res.lifter)) {
      assert.equal(s.mismatch, 0, `lifter class ${cls} disagrees with Unicorn`);
      assert.equal(s.validated, true, `lifter class ${cls} lacks complete validation`);
      assert.ok(s.valid >= 20, `lifter class ${cls} has too few executed samples`);
    }
    assert.equal(res.smt.identity, 'equivalent');
    assert.equal(res.smt['width-change'], 'nonequivalent-confirmed');
    assert.equal(r.status, 0, 'selftest exit status');
    assert.equal(res.ok, true);
  } finally {
    fs.rmSync(out, { recursive: true, force: true });
  }
});

test('independent verifier requires all requested regimes for a pass', async () => {
  const probe = await spawnBounded('python3', ['-B', '-c', "from iv.verify import Options, _verdict\n\ndef verdict(configs, requested=Options().configs, *, ordering=False):\n    report = {\"abiContract\": {\"hard\": []}, \"ordering\": {\"weakened\": ordering}}\n    result = _verdict(report, configs, {}, True, None, {},\n                      Options(configs=requested), None, None, None)\n    return result, report.get(\"reason\")\n\nmatch = {\"build\": \"ok\", \"mismatches\": 0}\nnan_only = {**match, \"nanPayloadOnly\": 1}\nfailed = {\"build\": \"compile\"}\nall_match = dict.fromkeys(Options().configs, match)\npartial = {**all_match, \"O2sem\": failed, \"O2ub\": failed}\nchecks = [\n    (verdict(all_match), (\"pass\", None)),\n    (verdict(partial), (\"inconclusive\", \"config-not-tested:O2sem,O2ub\")),\n    (verdict({\"O2ub\": match}), (\"inconclusive\", \"config-not-tested:O0,O2sem\")),\n    (verdict({\"O2sem\": match}, (\"O2sem\",)), (\"pass\", None)),\n    (verdict({**all_match, \"O0\": nan_only}), (\"pass-modulo-nan-payload\", None)),\n    (verdict({**partial, \"O0\": nan_only}), (\"inconclusive\", \"config-not-tested:O2sem,O2ub\")),\n    (verdict(partial, ordering=True), (\"ordering-weakened\", None)),\n    (verdict(dict.fromkeys(Options().configs, failed)), (\"not-recompilable\", None)),\n]\nfor got, expected in checks:\n    if got != expected:\n        raise AssertionError(f\"{got!r} != {expected!r}\")\n"], {
    cwd: TOOL,
    encoding: 'utf8',
    timeout: 10_000,
  });
  assert.ifError(probe.error);
  assert.equal(probe.status, 0, probe.stderr);
});

test('independent verifier registry preflight distinguishes unavailable tools from errors', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hex-iv-preflight-'));
  const iv = path.join(root, 'tools/validation/independent-verify/iv');
  const need = ['independent-verify-toolchain'];
  try {
    fs.mkdirSync(iv, { recursive: true });
    fs.writeFileSync(path.join(iv, '__init__.py'), '');
    const check = (body) => {
      fs.writeFileSync(path.join(iv, 'selftest.py'), 'def _missing_tools():\n    ' + body + '\n');
      return checkNeeds(need, root);
    };
    assert.deepEqual(check('return None'), { ok: true, reason: null });
    assert.deepEqual(check('return "solver unavailable"'),
      { ok: false, reason: 'SKIP[needs:independent-verify-toolchain]' });
    assert.throws(() => check('raise RuntimeError("faulty preflight")'), /faulty preflight/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('generated switch arithmetic has defined 32-bit wrapping at integer boundaries', async () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'hex-iv-switch-'));
  try {
    const generator = await spawnBounded('python3', ['-B', '-c',
      'from iv.cgen import generate; print("".join(c.source for c in generate(16, 1, ["switch"]) if c.id in ("f_switch_1", "f_switch_10")))',
    ], { cwd: TOOL, encoding: 'utf8', timeout: 10_000 });
    assert.ifError(generator.error);
    assert.equal(generator.status, 0, generator.stderr);

    const src = path.join(out, 'switch.c');
    const exe = path.join(out, 'switch');
    fs.writeFileSync(src, generator.stdout + `
int main(void) {
  volatile int32_t min = INT32_MIN;
  volatile int32_t max = INT32_MAX;
  if (f_switch_1(3, 1) != 6) return 1;
  if (f_switch_1(3, min + 1) != 6) return 2;
  if (f_switch_1(3, max) != -2) return 3;
  if (f_switch_1(UINT32_MAX, 7) != -7) return 4;
  if (f_switch_1(UINT32_MAX, min) != INT32_MIN) return 5;
  if (f_switch_10(30, min) != 16) return 6;
  if (f_switch_10(30, max) != -2) return 7;
  return 0;
}
`);
    const build = await spawnBounded(process.env.CC || 'clang',
      ['-std=c11', '-pedantic-errors', '-O0', '-ftrapv', src, '-o', exe],
      { encoding: 'utf8', timeout: 10_000 });
    assert.ifError(build.error);
    assert.equal(build.status, 0, build.stderr);

    const result = await spawnBounded(exe, [], { encoding: 'utf8', timeout: 5_000 });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr || result.signal);
  } finally {
    fs.rmSync(out, { recursive: true, force: true });
  }
});


test('independent verifier review regressions: ordering, coverage, inventory', async () => {
  const probe = await spawnBounded('python3', ['-B', '-c', "from iv.recompile import classify_ordering\nfrom iv.corpus import summarize\nfrom iv.verify import VERDICTS, make_plan, Options\nfrom iv.selftest import load_fixtures\nfrom pathlib import Path\nimport tempfile\ndef eq(a,b):\n    if a != b:\n        raise AssertionError(f\"{a!r} != {b!r}\")\nfor word,a,r in [(0xc8a07c41,0,0),(0xc8e07c41,1,0),(0xc8a0fc41,0,1),(0xc8e0fc41,1,1),(0x48207c82,0,0),(0x48607c82,1,0),(0x4820fc82,0,1),(0x4860fc82,1,1)]:\n    c=classify_ordering([word])\n    eq((c[\"acquire\"],c[\"release\"],c[\"lse\"],c[\"exclusive\"]),(a,r,1,0))\neq(classify_ordering([0xd5033bbf,0xd5033f9f,0xd5033fdf])[\"barrier\"],3)\nbase={\"verdict\":\"inconclusive\",\"requestedConfigs\":[\"O0\",\"O2sem\"]}\nok={\"build\":\"ok\",\"comparedVectors\":8}\neq(summarize([{**base,\"configs\":{\"O0\":ok,\"O2sem\":{\"build\":\"compile\"}}}])[\"executionVerified\"],0)\neq(summarize([{**base,\"configs\":{\"O0\":ok,\"O2sem\":ok}}])[\"executionVerified\"],1)\neq(\"fp-contraction-dependent\" in VERDICTS,True)\nwith tempfile.TemporaryDirectory() as d:\n    try:\n        load_fixtures(Path(d))\n    except ValueError:\n        pass\n    else:\n        raise AssertionError(\"empty fixture inventory accepted\")\n"], { cwd: TOOL, encoding: 'utf8', timeout: 10_000 });
  assert.ifError(probe.error);
  assert.equal(probe.status, 0, probe.stderr);
});


test('independent verifier reclassification covers every mismatch and restores exact witness', async () => {
  const probe = await spawnBounded('python3', ['-B', '-c', "from iv.verify import Options, _verdict, _cex\nfrom iv import verify\nfrom iv.reduce import _regs_for_cex\nfrom iv.plan import Regs\nfrom types import SimpleNamespace as NS\ndef eq(a,b):\n    if a != b: raise AssertionError((a,b))\nopts=Options()\nrows={c:{\"build\":\"ok\",\"mismatches\":0,\"mismatchVectors\":[]} for c in opts.configs}\nrows[\"O0\"].update(mismatches=17,mismatchVectors=list(range(17)))\nrows[\"O2sem\"].update(mismatches=1,mismatchVectors=[29])\nseen=[]\nverify._abi_profile_only=lambda subject,dec,opts,work,vecs,cfg: seen.append((cfg,vecs)) or cfg==\"O0\"\nverify._contraction_only=lambda subject,dec,opts,work,vecs,cfg: seen.append((\"fp:\"+cfg,vecs)) or cfg==\"O0\"\nreport={\"abiContract\":{\"hard\":[]},\"ordering\":{\"weakened\":[]}}\neq(_verdict(report,rows,{},True,None,{},opts,None,None,None),\"mismatch\")\neq(seen,[(\"O0\",list(range(17))),(\"O2sem\",[29]),(\"fp:O0\",list(range(17))),(\"fp:O2sem\",[29])])\nregs=Regs(); regs.x[0]=0x1234; regs.v[3]=(1<<127)+17; regs.nzcv=0xf0000000; regs.fpsr=0x10\ngot,seed=_regs_for_cex(None,{\"regsHex\":regs.pack().hex(),\"arenaSeed\":12345})\neq(got.pack(),regs.pack()); eq(seed,12345)\n"], { cwd: TOOL, encoding: 'utf8', timeout: 10_000 });
  assert.ifError(probe.error);
  assert.equal(probe.status, 0, probe.stderr);
});


test('registry retains other results on independent verifier preflight failure', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hex-iv-preflight-report-'));
  try {
    const iv = path.join(root, 'tools/validation/independent-verify/iv');
    fs.mkdirSync(iv, { recursive: true });
    fs.writeFileSync(path.join(iv, '__init__.py'), '');
    fs.writeFileSync(path.join(iv, 'selftest.py'), 'def _missing_tools():\n    raise RuntimeError("broken preflight")\n');
    fs.writeFileSync(path.join(root, 'ok.test.mjs'), 'import {writeFileSync} from "node:fs"; import {test} from "node:test"; test("ok", () => writeFileSync("executed", "yes"));');
    // This synthetic fixture intentionally starts a separate test runner.
    const env = { ...process.env }; delete env.NODE_TEST_CONTEXT;
    const registry = new URL('../tools/validation/run-registry.mjs', import.meta.url).href;
    for (const serial of [true, false]) {
      const entries = [
        {path: 'ok.test.mjs', runner: 'node-test'},
        {path: 'verifier.test.mjs', runner: 'node-test', serial, needs: ['independent-verify-toolchain']},
      ];
      const driver = `import {runRegistry} from ${JSON.stringify(registry)};
        console.log(JSON.stringify(await runRegistry({repoRoot:process.cwd(),batch:true,
          registries:[{owner:'probe',file:'probe.json',tests:${JSON.stringify(entries)}}]})));`;
      const child = await spawnBounded(process.execPath, ['--input-type=module','-e',driver],
        {cwd:root,env,encoding:'utf8',timeout:20000});
      assert.ifError(child.error);
      assert.equal(child.status, 0, child.stderr);
      const result = JSON.parse(child.stdout);
      assert.equal(fs.readFileSync(path.join(root,'executed'),'utf8'), 'yes');
      fs.unlinkSync(path.join(root,'executed'));
      assert.equal(result.passed, 1);
      assert.equal(result.failed, 1);
      assert.equal(result.details.length, 2);
      assert.match(result.details.find(d => d.path === 'verifier.test.mjs').reason, /broken preflight/);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});


test('independent verifier incomplete observations and checkpoint identity regressions', async () => {
  const probe = await spawnBounded('python3', ['-B', '-c', "from pathlib import Path\nfrom tempfile import TemporaryDirectory\nfrom types import SimpleNamespace as NS\nfrom unittest.mock import patch\nimport json, os\nfrom iv import verify, corpus, abi, mutate, selftest\nfrom iv.smt import validate\nfrom iv.plan import Regs\n\ndef eq(got, expected):\n    if got != expected: raise AssertionError((got, expected))\n\nopts=verify.Options(vectors=8, seed=17, garbage=False)\nsubject=NS(words=[], proto=abi.Proto(\"u64\", [\"u64\"]), images=[], ext_kinds=lambda:[], entry=0x1000)\nfull,_=verify.make_plan(subject,opts)\nsub,_=verify.make_plan(subject,opts,only=[5,2])\neq([(v.seed,v.regs.pack()) for v in sub.vectors],[(full.vectors[i].seed,full.vectors[i].regs.pack()) for i in (5,2,13,10)])\neq([(value>>10)&63 for mask,value in validate.CLASSES[\"DP2\"]],[2,3,8,9,10,11])\nok={\"build\":\"ok\",\"mismatches\":0,\"comparedVectors\":2}\nrows={cfg:dict(ok) for cfg in opts.configs}\nfor reason in (\"harnessFailure\",\"oracleConflict\"):\n    report={\"abiContract\":{\"hard\":[]},\"ordering\":{\"weakened\":[]},\"vectors\":{reason:1}}\n    eq(verify._verdict(report,rows,{},[0],None,{},opts,None,None,None),\"inconclusive\")\n    eq(corpus.summarize([{\"verdict\":\"inconclusive\",\"requestedConfigs\":list(opts.configs),\"configs\":rows,\"vectors\":{reason:1}}])[\"executionVerified\"],0)\nreport={\"abiContract\":{\"hard\":[]},\"ordering\":{\"weakened\":[]},\"vectors\":{\"harnessFailure\":1}}\nbad={c:{**ok,\"mismatches\":1,\"mismatchVectors\":[0]} for c in opts.configs}\neq(verify._verdict(report,bad,{},[0],None,{},opts,None,None,None),\"mismatch\")\nvalues=verify.harvest_constants([], \" \".join(str(x*10) for x in range(100))+\" -1\")\neq(len(values),96); eq((1<<64)-1 in values,True)\nwith TemporaryDirectory() as tmp:\n    root=Path(tmp); run=root/\"input\"; run.mkdir(); out=root/\"out\"\n    file=run/\"results.jsonl\"\n    def write(s): file.write_text(json.dumps({\"id\":s,\"verdict\":\"pass\",\"code\":\"int f(void){return 1;}\"})+\"\\n\")\n    write(\"A\")\n    class Pool:\n        def __enter__(self): return self\n        def __exit__(self,*args): pass\n        def imap_unordered(self,fn,jobs): return iter([])\n    with patch.object(mutate.tc,\"runtime_objects\"),patch.object(verify,\"original_exe\"),patch.object(mutate.mp,\"get_context\",return_value=NS(Pool=lambda n:Pool())):\n        args=NS(run=str(run),out=str(out),seed=1,max_subjects=1,jobs=1)\n        eq(mutate.run_mutation_campaign(args),0)\n        for seed,sid in [(99,\"A\"),(1,\"B\")]:\n            args.seed=seed; write(sid)\n            try: mutate.run_mutation_campaign(args)\n            except ValueError: pass\n            else: raise AssertionError(\"incompatible mutation checkpoint accepted\")\n    fixtures=root/\"fixtures\"; fixtures.mkdir()\n    for name in selftest.REQUIRED_FIXTURES:\n        (fixtures/name).write_text(json.dumps({\"id\":\"duplicate\"}))\n    try: selftest.load_fixtures(fixtures)\n    except ValueError: pass\n    else: raise AssertionError(\"duplicate fixture IDs accepted\")\n"], { cwd: TOOL, encoding: 'utf8', timeout: 30_000 });
  assert.ifError(probe.error);
  assert.equal(probe.status, 0, probe.stderr);
});


test('mutation checkpoints bind one immutable corpus snapshot and materialize empty results', async () => {
  const probe = await spawnBounded('python3', ['-B', '-c', "from iv import mutate, verify\nfrom types import SimpleNamespace as NS\nfrom unittest.mock import patch\nfrom tempfile import TemporaryDirectory\nfrom pathlib import Path\nimport hashlib,json\n\ndef eq(a,b):\n    if a != b: raise AssertionError((a,b))\nold=b'{\"id\":\"f\",\"source\":\"old\"}\\n'\nnew=b'{\"id\":\"f\",\"source\":\"new\"}\\n'\nwith TemporaryDirectory() as d:\n    path=Path(d)/\"results.jsonl\"\n    path.write_bytes(old)\n    def swap():\n        data=old\n        path.write_bytes(new)\n        return data\n    with patch.object(Path,\"read_bytes\",side_effect=swap) as read:\n        rows,digest=mutate._read_corpus_snapshot(path)\n        eq(read.call_count,1)\n    eq(path.read_bytes(),new)\n    eq(rows,[{\"id\":\"f\",\"source\":\"old\"}]); eq(digest,hashlib.sha256(old).hexdigest())\n    root=Path(d)\n    class Pool:\n        def __enter__(self): return self\n        def __exit__(self,*args): pass\n        def imap_unordered(self,fn,jobs): return iter([])\n    path.write_bytes(old)\n    with patch.object(mutate.tc,\"runtime_objects\"),patch.object(verify,\"original_exe\"),patch.object(mutate.mp,\"get_context\",return_value=NS(Pool=lambda n:Pool())):\n        args=NS(run=d,out=str(root/\"out\"),seed=1,max_subjects=1,jobs=1)\n        eq(mutate.run_mutation_campaign(args),0)\n        eq((root/\"out\"/\"mutants.jsonl\").read_bytes(),b\"\")\n"], { cwd: TOOL, encoding: 'utf8', timeout: 30_000 });
  assert.ifError(probe.error);
  assert.equal(probe.status, 0, probe.stderr);
});


test('call and memory generators wrap at signed integer boundaries without UB', async () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'hex-iv-overflow-'));
  try {
    const probe = await spawnBounded('python3', ['-B', '-c', "from iv.cgen import gen_calls,gen_effects,gen_memory\nfrom pathlib import Path\nimport subprocess,sys\nclass Pick:\n    def __init__(self,k): self.k=k\n    def choice(self,seq):\n        return self.k if self.k in seq else (\"int64_t\" if \"int64_t\" in seq else seq[0])\nout=Path(sys.argv[1])\ncases=[\n(\"mixed\",gen_calls,\"int32_t ext_m(double d,int64_t x,float f,uint8_t c){ if(x!=INT64_MIN) __builtin_trap(); return 1923601843; }\",\"int main(void){return (uint32_t)probe(0,INT64_MIN,0,0)!=3847203686u;}\"),\n(\"ret_struct_ptr\",gen_effects,\"\",\"int main(void){struct P p; probe(&p,INT64_MAX,1); return (uint64_t)p.b!=(uint64_t)INT64_MAX-1u;}\"),\n(\"struct\",gen_memory,\"\",\"int main(void){struct S s={0};s.f=INT64_MAX;s.b=2; return (uint64_t)probe(&s,0)!=(uint64_t)INT64_MAX+2u;}\"),\n(\"postinc\",gen_memory,\"\",\"int main(void){int64_t a[2];probe(a,INT64_MAX,2);return a[0]!=INT64_MAX||a[1]!=INT64_MIN;}\")\n]\nfor kind,gen,stub,main in cases:\n    src=out/(kind+\".c\"); exe=out/kind\n    src.write_text(gen(Pick(kind),\"probe\")+\"\\n\"+stub+\"\\n\"+main+\"\\n\")\n    subprocess.run([sys.argv[2],\"-std=gnu11\",\"-O0\",\"-ftrapv\",str(src),\"-o\",str(exe)],check=True)\n    subprocess.run([str(exe)],check=True)\n", out, process.env.CC || 'clang'], { cwd: TOOL, encoding: 'utf8', timeout: 30_000 });
    assert.ifError(probe.error);
    assert.equal(probe.status, 0, probe.stderr);
  } finally { fs.rmSync(out, { recursive: true, force: true }); }
});


test('memory corpus uses alignment-safe byte-offset accesses', async () => {
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'hex-iv-alignment-'));
  try {
    const probe = await spawnBounded('python3', ['-B', '-c', "from iv.cgen import generate,gen_memory\nfrom pathlib import Path\nimport subprocess,sys\nout=Path(sys.argv[1])\ncase=next(c for c in generate(16,1,[\"memory-alias\"]) if c.id==\"f_memory_alias_0\")\nsrc=out/\"narrow.c\"; exe=out/\"narrow\"\nsrc.write_text(case.source+\"\"\"\nint main(void) {\n  _Alignas(8) uint8_t b[32]={0};\n  for (uint32_t i=0;i<16;i++) if (f_memory_alias_0(b,i)!=0) return 1;\n  for (uint32_t i=0;i<32;i++) b[i]=1;\n  for (uint32_t i=0;i<16;i++) if (f_memory_alias_0(b,i)!=16843524) return 2;\n  return 0;\n}\n\"\"\")\n# int8 1 + int16 257 + uint16 257 + int32 16843009 = 16843524\nsubprocess.run([sys.argv[2],\"-std=gnu11\",\"-O0\",\"-fsanitize=undefined\",\"-fno-sanitize-recover=all\",str(src),\"-o\",str(exe)],check=True)\nsubprocess.run([str(exe)],check=True)\nclass Pick:\n    def choice(self,seq): return \"multi\" if \"multi\" in seq else \"uint64_t\"\nsrc=out/\"multi.c\"; exe=out/\"multi\"\nsrc.write_text(gen_memory(Pick(),\"probe\")+\"\"\"\nint main(void) {\n  _Alignas(8) uint8_t b[80]={0};\n  probe(b+1,0x0102030405060708ull,1);\n  return b[9]!=8 || b[16]!=1 || b[3]!=(7^1);\n}\n\"\"\")\n# p[2] is byte 3; first store at p+8, then p[2]=7, then xor 1.\nsubprocess.run([sys.argv[2],\"-std=gnu11\",\"-O0\",\"-fsanitize=undefined\",\"-fno-sanitize-recover=all\",str(src),\"-o\",str(exe)],check=True)\nsubprocess.run([str(exe)],check=True)\n" , out, process.env.CC || 'clang'], { cwd: TOOL, encoding: 'utf8', timeout: 30_000 });
    assert.ifError(probe.error);
    assert.equal(probe.status, 0, probe.stderr);
  } finally { fs.rmSync(out, { recursive: true, force: true }); }
});


test('incomplete UB comparisons, fixture preservation, and failed toolchain retry', async () => {
  const probe = await spawnBounded('python3', ['-B', '-c', "from iv import verify,mutate\nfrom iv.reduce import _save_reduction_result\nfrom tempfile import TemporaryDirectory\nfrom pathlib import Path\nfrom types import SimpleNamespace as NS\nfrom unittest.mock import patch\nimport json\n\ndef eq(got, expected):\n    if got != expected: raise AssertionError((got,expected))\nopts=verify.Options()\ndef verdict(rows, vectors=None):\n    report={\"abiContract\":{\"hard\":[]},\"ordering\":{\"weakened\":[]},\"vectors\":vectors or {}}\n    return verify._verdict(report,rows,{},[0],None,{},opts,None,None,None)\nok={\"build\":\"ok\",\"mismatches\":0}\nbad={**ok,\"mismatches\":1,\"mismatchVectors\":[0]}\neq(verdict({\"O0\":bad,\"O2sem\":ok,\"O2ub\":ok}),\"ub-sensitive\")\neq(verdict({\"O0\":bad,\"O2sem\":{**ok,\"budgetSkipped\":1},\"O2ub\":ok}),\"inconclusive\")\neq(verdict({\"O0\":bad,\"O2sem\":ok,\"O2ub\":ok},{\"harnessFailure\":1}),\"inconclusive\")\neq(verdict({\"O0\":bad,\"O2sem\":bad,\"O2ub\":ok},{\"harnessFailure\":1}),\"mismatch\")\nwith TemporaryDirectory() as d:\n    root=Path(d); fx=root/\"fixtures\"; fx.mkdir(); failed=root/\"unreproduced\";failed.mkdir()\n    good={\"id\":\"f@O0\",\"minimized\":True,\"inputs\":{\"x\":[1]}}\n    bad_record={\"id\":\"f@O0\",\"minimized\":False}\n    _save_reduction_result(good,fx,failed)\n    _save_reduction_result(bad_record,fx,failed)\n    eq(json.loads((fx/\"f_O0.json\").read_text()),good)\n    eq(json.loads((failed/\"f_O0.json\").read_text()),bad_record)\n    _save_reduction_result(good,fx,failed)\n    eq((failed/\"f_O0.json\").exists(),False)\n    (root/\"results.jsonl\").write_text(\"\")\n    out=root/\"mutation\"\n    args=NS(run=d,out=str(out),seed=1,max_subjects=1,jobs=1)\n    class Pool:\n        def __enter__(self):return self\n        def __exit__(self,*args):pass\n        def imap_unordered(self,fn,jobs):return iter([])\n    with patch.object(mutate.tc,\"runtime_objects\",side_effect=FileNotFoundError(\"missing clang\")):\n        try:mutate.run_mutation_campaign(args)\n        except FileNotFoundError:pass\n        else:raise AssertionError(\"expected setup failure\")\n    eq((out/\"mutation-manifest.json\").exists(),False)\n    eq((out/\"mutants.jsonl\").exists(),False)\n    with patch.object(mutate.tc,\"runtime_objects\"),patch.object(verify,\"original_exe\"),patch.object(mutate.mp,\"get_context\",return_value=NS(Pool=lambda n:Pool())):\n        eq(mutate.run_mutation_campaign(args),0)\n    eq((out/\"mutants.jsonl\").read_bytes(),b\"\")\n"], { cwd: TOOL, encoding: 'utf8', timeout: 30_000 });
  assert.ifError(probe.error);
  assert.equal(probe.status, 0, probe.stderr);
});


test('partial runtime frames preserve completed observations; source pointers remain aligned', async () => {
  const probe = await spawnBounded('python3', ['-B', '-c', "from iv import verify, corpus, abi\nfrom iv.plan import Regs, CALLREC, parse_results\nfrom types import SimpleNamespace as NS\nimport struct\n\ndef eq(a,b):\n    if a != b: raise AssertionError((a,b))\n\ndef frame(status=0, call=False, block=False):\n    result=struct.pack(\"<IIIIQQQQ\",0x31525649,status,11 if status==1 else 0,int(call),0,0,int(block),0x1000)+Regs().pack()\n    if call: result+=bytes(CALLREC.size)\n    if block: result+=struct.pack(\"<Q\",0x20000000)+bytes(64)\n    return result\n\nfirst=frame(); second=frame(call=True,block=True)\nfor i in range(len(second)):\n    parsed=parse_results(first+second[:i],3)\n    eq([r.status for r in parsed],[0,9,9])\neq([r.status for r in parse_results(first+second+frame(1),3)],[0,0,1])\neq([r.status for r in parse_results(first+frame(4),2)],[0,4])\neq([r.status for r in parse_results(first+frame(99),2)],[0,9])\neq([r.status for r in parse_results(first+b\"BAD!\"+second[4:],2)],[0,9])\nopts=verify.Options()\nok={\"build\":\"ok\",\"mismatches\":0,\"comparedVectors\":4}\nbad={**ok,\"mismatches\":1,\"mismatchVectors\":[0]}\nrows={\"O0\":ok,\"O2sem\":{**ok,\"harnessFailure\":1},\"O2ub\":ok}\nreport={\"abiContract\":{\"hard\":[]},\"ordering\":{\"weakened\":[]},\"vectors\":{}}\neq(verify._verdict(report,rows,{},[0],None,{},opts,None,None,None),\"inconclusive\")\neq(report[\"reason\"],\"candidate-harness-failure:O2sem\")\neq(corpus.summarize([{\"verdict\":\"inconclusive\",\"requestedConfigs\":list(opts.configs),\"configs\":rows}])[\"executionVerified\"],0)\nrows[\"O0\"]=bad\neq(verify._verdict(report,rows,{},[0],None,{},opts,None,None,None),\"inconclusive\")\nrows[\"O2sem\"]={**bad,\"harnessFailure\":1}\neq(verify._verdict(report,rows,{},[0],None,{},opts,None,None,None),\"mismatch\")\nsubject=NS(words=[], proto=abi.Proto(\"u64\", [\"ptr\",\"ptr\"]), images=[], ext_kinds=lambda:[], entry=0x1000,opt=\"O2\")\nplan,_=verify.make_plan(subject,verify.Options(vectors=128,seed=19))\neq(all(v.regs.x[i]%8==0 for v in plan.vectors for i in (0,1)),True)\nsubject.opt=None\nplan,_=verify.make_plan(subject,verify.Options(vectors=128,seed=19))\neq(any(v.regs.x[i]%8 for v in plan.vectors for i in (0,1)),True)\n"], { cwd: TOOL, encoding: 'utf8', timeout: 30_000 });
  assert.ifError(probe.error);
  assert.equal(probe.status, 0, probe.stderr);
});


test('adversarial SMT replay, proof domain, private build directory and prototype parsing', async () => {
  const probe = await spawnBounded('python3', ['-B', '-c', "import os,stat, tempfile\nfrom pathlib import Path\nfrom unittest.mock import patch\nfrom types import SimpleNamespace as NS\nimport z3\nfrom iv import abi,toolchain as tc,verify,observe\nfrom iv.plan import Regs,Result\nfrom iv.smt import equiv,replay\n\ndef eq(a,b):\n    if a!=b:raise AssertionError((a,b))\neq(abi.parse_proto(\"extern int32_t external_fn(int32_t external_arg)\").name,\"external_fn\")\neq(abi.parse_proto(\"int32_t external_fn(int32_t extern_value)\").params,[\"i32\"])\nd=Path(verify.Options().build_dir)\neq(d.stat().st_uid,os.getuid());eq(stat.S_IMODE(d.stat().st_mode),0o700)\ndef path(conds=(), assumptions=()):\n    return NS(state=NS(cond=list(conds),assumptions=list(assumptions)))\na=z3.Bool(\"a\")\neq(equiv._establish_common_domain(z3.Solver(),[path([a],[z3.Not(a)])],[path([a],[z3.Not(a)])]),\"empty-common-domain\")\neq(equiv._establish_common_domain(z3.Solver(),[path([a])],[path()]),\"path-domain-difference\")\neq(equiv._establish_common_domain(z3.Solver(),[],[path()]),\"no-returned-path\")\neq(equiv._establish_common_domain(z3.Solver(),[path([a]),path([z3.Not(a)])],[path()]),None)\nregs=Regs(); subj=NS(proto=abi.Proto(\"u64\",[]),externs=[],ext_kinds=lambda:[],entry=0x1000)\ndef run(status,pred=1,actual=2):\n    orig=Result(0,0,0,0,Regs(),[],{});orig.regs.x[0]=1\n    dec=Result(status,11 if status==1 else 0,0,0,Regs(),[],{});dec.regs.x[0]=actual\n    def execute(exe,plan,work,tag,**kw):return ([orig if tag==\"replay_orig\" else dec],None)\n    with tempfile.TemporaryDirectory() as tmp,patch.object(replay,\"model_vector\",return_value=(regs,[])),patch.object(replay,\"model_overrides\",return_value=[]):\n        return replay.confirm(subj,None,None,None,Path(tmp),{\"orig\":{\"ret.x0\":1},\"dec\":{\"ret.x0\":pred}},execute,lambda plan:[orig])[0]\neq(run(9),\"harness-failure\");eq(run(4),\"harness-failure\");eq(run(1),\"candidate-not-normal\");eq(run(0),\"model-divergence\")\neq(run(0,2),\"confirmed\");eq(run(0,1,1),\"not-reproduced\")\n"], { cwd: TOOL, encoding: 'utf8', timeout: 30_000 });
  assert.ifError(probe.error);
  assert.equal(probe.status, 0, probe.stderr);
});


test('adversarial stack ABI, witness reproducibility and source cache identity', async () => {
  const probe = await spawnBounded('python3', ['-B', '-c', "from iv import abi,observe,verify,corpus\nfrom iv.plan import Regs,Result\nfrom iv.reduce import minimize_inputs\nfrom types import SimpleNamespace as NS\nfrom unittest.mock import patch\nfrom pathlib import Path\nfrom tempfile import TemporaryDirectory\n\ndef eq(a,b):\n    if a!=b: raise AssertionError((a,b))\nregs=Regs()\nsub=NS(proto=abi.Proto(\"void\",[]),externs=[],images=[])\nres=Result(0,0,0,0,regs.copy(),[],{},0x2000)\nok=observe.observe(res,sub,regs)\nres.regs.sp=16\nbad=observe.observe(res,sub,regs)\neq([d[\"kind\"] for d in observe.compare(ok,bad,subject=sub)],[\"abi-violation\"])\nres.entry_used=0\ntry: verify._assert_executed_recompiled(sub,[res])\nexcept verify.VerifierSelfCheckError: pass\nelse: raise AssertionError(\"zero entry accepted\")\nclass Oracle:\n    subject=NS(proto=abi.Proto(\"void\",[]))\n    runs=0\n    def run(self,states):\n        self.runs+=1\n        return [(frozenset([\"memory\"]) if self.runs==1 else None,{}, {}) for st in states]\ngot,trace=minimize_inputs(Oracle(),regs,1,{\"memory\"},max_rounds=0)\neq(got,None);eq(trace[\"reproduced\"],False)\nsubject=NS(digest=lambda:\"same\",source=\"int f(){return 1;}\",opt=\"O2\",name=\"f\")\na=corpus.cache_key(subject,\"code\",verify.Options(),{})\nsubject.source=\"int f(){return 2-1;}\"\neq(a==corpus.cache_key(subject,\"code\",verify.Options(),{}),False)\n"], { cwd: TOOL, encoding: 'utf8', timeout: 30_000 });
  assert.ifError(probe.error);
  assert.equal(probe.status, 0, probe.stderr);
});


test('adversarial decoder rejects reserved encodings and runtime survives corrupted SP', async () => {
  const probe = await spawnBounded('python3', ['-B', '-c', "from iv.smt import symex,validate\nfrom iv.smt.a64 import Unsupported\nfrom iv import abi,verify,observe,toolchain as tc\nfrom iv.subject import build_from_asm\nfrom iv.plan import Plan,Vector,Regs\nfrom tempfile import TemporaryDirectory\nfrom pathlib import Path\n\ndef lift(w):\n    prog=symex.Program(\"test\",{0x1000:w},[],0,0,32,0x1000)\n    st=symex.initial_state(prog,\"test\")\n    symex.exec_insn(symex.Executor(prog,\"test\"),st,w)\n    return st\nfor w in (0xd503233f,0xd50323bf,0x0b008000,0x3ac00800,0x7ac00000,0x1b200000,0x9b420020,0xc85f0020,0xc8407c20,0xc8020020,0xc8dffc20 ^ (1<<15),0xf8600820,0x7d800020):\n    try:lift(w)\n    except Unsupported:pass\n    else:raise AssertionError(hex(w))\nfor w in (0xd503201f,0xc85f7c20,0xc85ffc20,0xc8027c20,0xc802fc20,0xc8dffc20,0xc89ffc20,0x9b427c20,0x9bc27c20):\n    classes={\"HINT\",\"LDAXR\",\"STXR\",\"LDAR\",\"STLR\",\"DP3\"}\n    if not any((w&mask)==value for name in classes for mask,value in validate.CLASSES[name]):\n        raise AssertionError(f\"valid encoding absent from sampling: {w:#x}\")\nwith TemporaryDirectory() as d:\n    root=Path(d);build=str(root/\"build\")\n    subj=build_from_asm(\"sp_bad\",\"add sp,sp,#16\\nret\",abi.Proto(\"void\",[]),root/\"subj\")\n    plan=Plan(subj.images,subj.ext_kinds(),[Vector(Regs(),1),Vector(Regs(),2)],entry=subj.entry)\n    results,_=verify.execute(verify.original_exe(build),plan,root,\"sp_bad\")\n    assert [r.status for r in results]==[0,0],results\n    assert [r.regs.sp for r in results]==[16,16],results\n"], { cwd: TOOL, encoding: 'utf8', timeout: 60_000 });
  assert.ifError(probe.error);
  assert.equal(probe.status, 0, probe.stderr);
});


test('adversarial exact FP reclassification, C literals and deterministic register harness', async () => {
  const probe = await spawnBounded('python3', ['-B', '-c', "from iv import abi,verify,observe,recompile,oracle_unicorn\nfrom iv.subject import build_from_asm\nfrom iv.plan import Regs,Plan,Vector\nfrom tempfile import TemporaryDirectory\nfrom pathlib import Path\n\ndef eq(a,b):\n    if a!=b: raise AssertionError((a,b))\nfor cfg,fc in ((\"O0\",\"O0fc\"),(\"O2sem\",\"O2fc\"),(\"O2ub\",\"O2ubfc\")):\n    eq([x for x in recompile.CONFIGS[cfg] if not x.startswith(\"-ffp-contract\")],\n       [x for x in recompile.CONFIGS[fc] if not x.startswith(\"-ffp-contract\")])\nfor cfg in (\"O2ub\",\"O2fc\"):\n    opts=verify.Options(configs=(cfg,))\n    report={\"abiContract\":{\"hard\":[]},\"ordering\":{\"weakened\":[]}}\n    eq(verify._verdict(report,{cfg:{\"build\":\"ok\",\"mismatches\":1,\"mismatchVectors\":[0]}},{},[0],None,{},opts,None,None,None),\"mismatch\")\nvalues=verify.harvest_constants([],\"077u 0XABCULL 0123UL\")\nassert 63 in values and 0xABC in values and 83 in values\nwith TemporaryDirectory() as d:\n    root=Path(d); build=str(root/\"build\")\n    reg=Regs();reg.x[16]=0x11223344;reg.x[18]=0x55667788\n    for name,asm,want in ((\"x16\",\"mov x0,x16\\nret\",reg.x[16]),(\"x18\",\"mov x0,x18\\nret\",reg.x[18])):\n        subj=build_from_asm(name,asm,abi.Proto(\"u64\",[]),root/name)\n        plan=Plan(subj.images,subj.ext_kinds(),[Vector(reg,1)],entry=subj.entry)\n        rs,_=verify.execute(verify.original_exe(build),plan,root,name)\n        eq(rs[0].status,0);eq(rs[0].regs.x[0],want)\n        eq(oracle_unicorn.run_plan(plan)[0].regs.x[0],want)\n    subj=build_from_asm(\"stub\",\"stp x29,x30,[sp,#-16]!\\nbl ext\\nmov x0,x16\\nldp x29,x30,[sp],#16\\nret\",\n                         abi.Proto(\"u64\",[]),root/\"stub\",externs=[(\"ext\",abi.Proto(\"void\",[]))])\n    plan=Plan(subj.images,subj.ext_kinds(),[Vector(reg,1)],entry=subj.entry)\n    rs,_=verify.execute(verify.original_exe(build),plan,root,\"stub\")\n    eq(rs[0].status,0);eq(rs[0].regs.x[0],0)\n    eq(oracle_unicorn.run_plan(plan)[0].regs.x[0],0)\n"], { cwd: TOOL, encoding: 'utf8', timeout: 60_000 });
  assert.ifError(probe.error);
  assert.equal(probe.status, 0, probe.stderr);
});


test('adversarial common domain, literal coverage and exclusive reservations', async () => {
  const probe = await spawnBounded('python3', ['-B', '-c', "import z3\nfrom types import SimpleNamespace as NS\nfrom iv.smt import equiv,validate,symex\nfrom iv.smt.a64 import Unsupported\na=z3.Bool(\"common\")\ndef p(cond=(),assumptions=()):\n    return NS(state=NS(cond=list(cond),assumptions=list(assumptions)))\nassert equiv._establish_common_domain(z3.Solver(),[p(assumptions=[a])],[p()]) is None\nassert equiv._establish_common_domain(z3.Solver(),[p(assumptions=[a])],[p(assumptions=[z3.Not(a)])])==\"empty-common-domain\"\nfor name in (\"LDR_LIT\",\"STXR\"):\n    s=validate.validate_class(name)\n    assert s[\"validated\"],s\n    if name==\"STXR\": assert s[\"monitorStates\"]==[False,True],s\nex=symex.Executor(symex.Program(\"test\",{},[],0,0,32,0x1000),\"test\")\nst=symex.initial_state(ex.p,\"test\")\nfor address in (symex.STACK_LO-1,symex.STACK_HI-1,(1<<64)-1):\n    try: ex.load(st,z3.BitVecVal(address,64),8)\n    except Unsupported: pass\n    else: raise AssertionError(address)\nst.x[1]=z3.BitVecVal(0x20000000,64)\nsymex.exec_insn(ex,st,0xc85f7c20)\ntry: symex.exec_insn(ex,st,0x88027c20)\nexcept Unsupported: pass\nelse: raise AssertionError(\"different reservation widths accepted\")\n"], { cwd: TOOL, encoding: 'utf8', timeout: 120_000 });
  assert.ifError(probe.error);
  assert.equal(probe.status, 0, probe.stderr);
});


test('adversarial bridge deadlines, worker initialization and fixture inventory', async () => {
  const probe = await spawnBounded('python3', ['-B', '-c', "from pathlib import Path\nfrom tempfile import TemporaryDirectory\nfrom types import SimpleNamespace as NS\nfrom unittest.mock import patch\nfrom iv import corpus, decompiler, reduce\nfrom dataclasses import asdict\nfrom iv.verify import Options\nimport json\nwith TemporaryDirectory() as d:\n    root=Path(d)\n    with patch.object(decompiler,'Decompiler',side_effect=RuntimeError('bad handshake')):\n        corpus._init('bad')\n    row=corpus.run_case(({'id':'f','category':'test','seed':1},'O0',asdict(Options()),root,None,{}))\n    assert row['reason']=='decompiler-init-failed',row\n    fx=root/'fixtures';fx.mkdir()\n    args=NS(fixtures=fx,out=root/'out',live=False)\n    with patch.object(reduce.tc,'runtime_objects'),patch.object(reduce,'original_exe'):\n        assert reduce.run_regress(args)==1\n        (fx/'a.json').write_text('{bad')\n        (fx/'b.json').write_text(json.dumps({'id':'valid'}))\n        (fx/'c.json').write_text(json.dumps({'id':'valid'}))\n        with patch.object(reduce,'check_fixture',return_value={'id':'valid','frozenDetected':True}):\n            assert reduce.run_regress(args)==1\n        rows=json.loads((args.out/'regress.json').read_text())['rows']\n        assert len(rows)==3 and rows[1]['frozenDetected'] and not rows[0]['frozenDetected'] and not rows[2]['frozenDetected']\n    wasm=root/'test.wasm';wasm.write_bytes(b'test')\n    script=root/'stall.mjs';script.write_text(\"process.stdout.write('{'); setInterval(()=>{},1000)\")\n    with patch.object(decompiler,'BRIDGE',script):\n        try: decompiler.Decompiler(wasm,timeout=0.25)\n        except TimeoutError:pass\n        else:raise AssertionError(\"partial bridge response accepted\")\n"], { cwd: TOOL, encoding: 'utf8', timeout: 30_000 });
  assert.ifError(probe.error);
  assert.equal(probe.status, 0, probe.stderr);
});


test('adversarial timer recovery keeps following vectors independent', async () => {
  const probe = await spawnBounded('python3', ['-B', '-c', "from pathlib import Path\nfrom tempfile import TemporaryDirectory\nfrom iv import abi,verify\nfrom iv.subject import build_from_asm\nfrom iv.plan import Plan,Vector,Regs\nwith TemporaryDirectory() as d:\n    root=Path(d)\n    subject=build_from_asm(\"timer\",\"cbz x0, 1f\\n0: b 0b\\n1: ret\",abi.Proto(\"u64\",[\"u64\"]),root/\"subject\")\n    vecs=[]\n    for i in range(8):\n        r=Regs();r.x[0]=i%2;vecs.append(Vector(r,i+1))\n    plan=Plan(subject.images,subject.ext_kinds(),vecs,entry=subject.entry,timeout_ms=50)\n    results,_=verify.execute(verify.original_exe(str(root/\"build\")),plan,root,\"timer\")\n    assert [r.status for r in results]==[0,2]*4,[r.status for r in results]\n"], { cwd: TOOL, encoding: 'utf8', timeout: 60_000 });
  assert.ifError(probe.error);
  assert.equal(probe.status, 0, probe.stderr);
});


test('adversarial original-code isolation and independent upper-bit poisoning', async () => {
  const probe = await spawnBounded('python3', ['-B', '-c', "from pathlib import Path\nfrom tempfile import TemporaryDirectory\nfrom types import SimpleNamespace as NS\nfrom iv import abi,verify,recompile,toolchain as tc\nfrom iv.subject import build_from_source\nfrom iv.plan import Plan,Vector,Regs\ns=NS(proto=abi.Proto(\"u64\",[\"u8\",\"i16\",\"f32\",\"f64\",\"v128\",\"bool\"]),words=[],images=[],ext_kinds=lambda:[],entry=0x1000,opt=None)\nplan,meta=verify.make_plan(s,verify.Options(vectors=64,seed=19,hint_code=\"0xFFFFFFFF 7 42\"))\nn=len(meta)\nfor f,r,m in abi.arg_masks(s.proto):\n    rows=[((getattr(plan.vectors[i].regs,f)[r]),(getattr(plan.vectors[i+n].regs,f)[r])) for i in range(n)]\n    assert all((a&m)==(b&m) for a,b in rows)\n    if m.bit_length() < (64 if f==\"x\" else 128):\n        assert any(a!=b for a,b in rows),(f,r)\nassert all(v.regs.x[2]&255 in (0,1) for v in plan.vectors)\napple,_=verify.make_plan(s,verify.Options(vectors=64),apple_extend=True)\nassert all((apple.vectors[i].regs.x[1]&0xffffffff)==(apple.vectors[i+n].regs.x[1]&0xffffffff) for i in range(n))\nwith TemporaryDirectory() as d:\n    root=Path(d)\n    subj=build_from_source(\"no_original_call\",\"unsigned long f(void){return 42;}\", \"f\",\"O2\",root/\"subj\")\n    plan=Plan(subj.images,subj.ext_kinds(),[Vector(Regs(),1)],entry=subj.entry)\n    build=str(root/\"build\")\n    original,_=verify.execute(verify.original_exe(build),plan,root,\"original\")\n    assert original[0].status==0 and original[0].regs.x[0]==42\n    for cfg in (\"O0\",\"O2sem\",\"O2ub\"):\n        code=\"unsigned long f(void){return ((unsigned long(*)(void))\"+hex(subj.entry)+\"UL)();}\"\n        candidate=recompile.build(subj,code,\"f\",cfg,root/\"candidate\",build)\n        assert candidate.ok,candidate\n        res,_=verify.execute(candidate.exe,plan,root,\"candidate_\"+cfg,linked_dut=True)\n        assert res[0].status==1,(cfg,res[0])\n    # Reading original instruction bytes as data remains supported.\n    code=\"unsigned long f(void){return *(const unsigned int*)\"+hex(subj.entry)+\"UL;}\"\n    candidate=recompile.build(subj,code,\"f\",\"O2sem\",root/\"read\",build)\n    assert candidate.ok,candidate\n    res,_=verify.execute(candidate.exe,plan,root,\"read\",linked_dut=True)\n    assert res[0].status==0 and res[0].regs.x[0]==subj.words[0],res[0]\n"], { cwd: TOOL, encoding: 'utf8', timeout: 60_000 });
  assert.ifError(probe.error);
  assert.equal(probe.status, 0, probe.stderr);
});


test('adversarial candidate-only path restrictions and bridge restart identity', async () => {
  const probe = await spawnBounded('python3', ['-B', '-c', "from pathlib import Path\nfrom tempfile import TemporaryDirectory\nfrom types import SimpleNamespace as NS\nfrom unittest.mock import patch\nfrom iv import decompiler\nfrom iv.smt import equiv\nimport z3\na,b=z3.Bools(\"a b\")\ndef p(cond=(),assumptions=()):\n    return NS(state=NS(cond=list(cond),assumptions=list(assumptions)))\n# The candidate's local restriction would hide an entire feasible bad branch.\nassert equiv._establish_common_domain(z3.Solver(),[p([a]),p([z3.Not(a)])],[p([a],[z3.BoolVal(False)]),p([z3.Not(a)])])==\"path-domain-difference\"\nassert equiv._establish_common_domain(z3.Solver(),[p()],[p(assumptions=[a])])==\"path-domain-difference\"\nassert equiv._establish_common_domain(z3.Solver(),[p(assumptions=[a])],[p()]) is None\nassert equiv._establish_common_domain(z3.Solver(),[p(assumptions=[a])],[p(assumptions=[z3.Not(a)])])==\"empty-common-domain\"\nwith TemporaryDirectory() as d:\n    root=Path(d); wasm=root/\"fake.wasm\";wasm.write_bytes(b\"abc\")\n    script=root/\"bridge.mjs\"\n    script.write_text(\"\"\"\nimport fs from 'node:fs';\nimport crypto from 'node:crypto';\nimport readline from 'node:readline';\nconst wasmSha256=crypto.createHash('sha256').update(fs.readFileSync(process.argv[3])).digest('hex');\nconsole.log(JSON.stringify({hello:'hex-iv-bridge/v1',wasmSha256}));\nconst rl=readline.createInterface({input:process.stdin});\nrl.on('line',line=>{const r=JSON.parse(line);if(r.id==='B'){setInterval(()=>{},1000);return;}console.log(JSON.stringify({id:r.id,pid:process.pid,status:0,code:'ok'}))});\n\"\"\")\n    with patch.object(decompiler,\"BRIDGE\",script):\n        c=decompiler.Decompiler(wasm,timeout=1)\n        try:\n            first=c.decompile(\"A\",[],0,\"f\")\n            try:c.decompile(\"B\",[],0,\"f\")\n            except TimeoutError:pass\n            else:raise AssertionError(\"timeout lost\")\n            assert c.proc is None\n            last=c.decompile(\"C\",[],0,\"f\")\n            assert last[\"id\"]==\"C\" and first[\"pid\"]!=last[\"pid\"]\n            c.close()\n            wasm.write_bytes(b\"changed\")\n            try:c.decompile(\"D\",[],0,\"f\")\n            except RuntimeError:pass\n            else:raise AssertionError(\"changed WASM accepted\")\n        finally:c.close()\n"], { cwd: TOOL, encoding: 'utf8', timeout: 30_000 });
  assert.ifError(probe.error);
  assert.equal(probe.status, 0, probe.stderr);
});


test('adversarial independent poison-B oracle and replay budget accounting', async () => {
  const probe = await spawnBounded('python3', ['-B', '-c', "from iv import abi,verify,corpus\nfrom iv.reduce import _arg_candidates\nfrom iv.plan import Regs,Result\nfrom pathlib import Path\nfrom tempfile import TemporaryDirectory\nfrom unittest.mock import patch\nfrom types import SimpleNamespace as NS\nassert set(_arg_candidates(255,\"bool\"))=={0,1}\ns=NS(id=\"f\",name=\"f\",digest=lambda:\"digest\",proto=abi.Proto(\"u64\",[]),opt=None,externs=[],words=[],images=[],entry=0x1000,ext_kinds=lambda:[])\nplan,_=verify.make_plan(s,verify.Options(vectors=2,garbage=False))\nassert all(v.regs.pack()==Regs().pack() for v in plan.vectors)\ndef result(status=0,value=1):\n    r=Regs();r.x[0]=value\n    return Result(status,0,0,0,r,[],{},0x1000)\ndef run(mode):\n    with TemporaryDirectory() as d,patch.object(verify,\"original_exe\"),patch.object(verify,\"execute\",return_value=([result() for _ in range(4)],NS(err=\"\"))),patch.object(verify.oracle_unicorn,\"available\",return_value=True),patch.object(verify.oracle_unicorn,\"run_plan\",return_value=[result(),result(2 if mode==\"timeout\" else 0,2 if mode==\"conflict\" else 1),result(),result()]) as un,patch.object(verify.recompile,\"build\",return_value=NS(ok=True,exe=Path(d)/\"candidate\",ordering=None,injected_decls=[])),patch.object(verify,\"_execute_normal_first\",return_value=[Result(0,0,0,0,Regs(),[],{},0x2000) for _ in range(4)]),patch.object(verify.tc,\"file_sha256\",return_value=\"digest\"),patch.object(verify.observe,\"compare\",wraps=verify.observe.compare):\n        # Candidate values equal expected, only independent oracle B differs.\n        with patch.object(verify,\"_execute_normal_first\",return_value=[Result(0,0,0,0,result().regs,[],{},0x2000) for _ in range(4)]):\n            report=verify.verify_subject(s,{\"status\":0,\"code\":\"unsigned long f(void){return 1;}\"},verify.Options(vectors=2,configs=(\"O2sem\",),garbage=False),Path(d))\n        assert len(un.call_args.args[0].vectors)==4\n        return report\nfor mode,key in ((\"timeout\",\"oracleIncomplete\"),(\"conflict\",\"oracleConflict\")):\n    rep=run(mode)\n    assert rep[\"verdict\"]==\"inconclusive\" and rep[\"vectors\"][key]==1,rep\n    assert corpus.summarize([rep])[\"executionVerified\"]==0\nassert run(\"normal\")[\"verdict\"]==\"pass\"\n"], { cwd: TOOL, encoding: 'utf8', timeout: 30_000 });
  assert.ifError(probe.error);
  assert.equal(probe.status, 0, probe.stderr);
});


test('adversarial symbolic frame escapes, immutable aliasing and legal bool domain', async () => {
  const probe = await spawnBounded('python3', ['-B', '-c', "import z3\nfrom types import SimpleNamespace as NS\nfrom iv import abi\nfrom iv.smt import equiv,symex\nfrom iv.smt.a64 import Unsupported\nbv=lambda x:z3.BitVecVal(x,64)\ndef state(prog):\n    return symex.initial_state(prog,\"test\")\nprog=symex.Program(\"test\",{},[],0,1,32,0x1000,{0:(0,)})\nex=symex.Executor(prog,\"test\")\ns=state(prog)\ns.x[0]=bv(symex.SP0-32)+z3.ZeroExt(61,z3.Extract(2,0,s.x[1]))\nex.ext_call(s,0)\nassert \"STACK_ESCAPE\" in s.classes\ns=state(prog);s.x[0]=bv(0x20000000)\nex.ext_call(s,0)\nassert \"STACK_ESCAPE\" not in s.classes\nprog.extern_ptr_regs[0]=None\ntry:ex.ext_call(state(prog),0)\nexcept Unsupported:pass\nelse:raise AssertionError(\"unknown external ABI proved\")\nprog=symex.Program(\"test\",{},[(0x1000,b\"abcd\")],0,0,32,0x1000,{},((0x1000,0x1004),))\nex=symex.Executor(prog,\"test\")\ns=state(prog);addr=s.x[0]\ntry:ex.load(s,addr,4)\nexcept Unsupported:pass\nelse:raise AssertionError(\"symbolic immutable read silently removed inputs\")\nsolver=z3.Solver();solver.add(*s.assumptions,addr==bv(0xfff))\nassert solver.check()==z3.sat\ns=state(prog);addr=s.x[0];s.cond.append(addr==bv(0x20000000))\nex.load(s,addr,4)\ntry:ex.store(s,bv(0xfff),z3.BitVecVal(0,32))\nexcept Unsupported:pass\nelse:raise AssertionError(\"write overlapping immutable image accepted\")\nassert z3.simplify(ex.load(s,bv(0x1000),4)).as_long()==0x64636261\nsubject=NS(proto=abi.Proto(\"u64\",[\"bool\",\"ptr\"]))\nsolver=z3.Solver();solver.add(*equiv._shared_abi_constraints(subject),z3.BitVec(\"in_x0\",64)==2)\nassert solver.check()==z3.unsat\nassert equiv._immutable_ranges([(10,b\"abc\"),(12,b\"xyz\"),(20,b\"q\")])==((10,15),(20,21))\n"], { cwd: TOOL, encoding: 'utf8', timeout: 30_000 });
  assert.ifError(probe.error);
  assert.equal(probe.status, 0, probe.stderr);
});


test('adversarial original dynamic stack access cannot shrink the proof domain', async () => {
  const probe = await spawnBounded('python3', ['-B', '-c', "import z3\nfrom pathlib import Path\nfrom tempfile import TemporaryDirectory\nfrom iv import abi\nfrom iv.subject import build_from_asm\nfrom iv.smt import equiv,symex,validate\nfrom iv.smt.a64 import Unsupported\nwith TemporaryDirectory() as d:\n    root=Path(d)\n    asm=\"cmp x0,#8\\nb.hs 1f\\nsub sp,sp,#16\\nadd x1,sp,x0\\nstrb wzr,[x1]\\nadd sp,sp,#16\\nmov x0,#1\\nret\\n1: mov x0,#0\\nret\"\n    orig=build_from_asm(\"dynamic_stack\",asm,abi.Proto(\"u64\",[\"u64\"]),root/\"orig\")\n    dec=build_from_asm(\"wrong\",\"mov x0,#0\\nret\",orig.proto,root/\"dec\")\n    def prog(sub,strict):\n        return symex.Program(sub.id,{sub.entry+4*i:w for i,w in enumerate(sub.words)},[],0,0,32,sub.entry,strict_memory=strict)\n    out=equiv.check(orig,prog(orig,True),prog(dec,True),set(validate.CLASSES))\n    assert out[\"kind\"]==\"unknown\" and \"symbolic access\" in str(out.get(\"detail\")),out\n    # A regular pointer argument within the independently bounded arena\n    # can still support a normal equivalence proof.\n    src=build_from_asm(\"load\",\"ldr x0,[x0,#8]\\nret\",abi.Proto(\"u64\",[\"ptr\"]),root/\"load\")\n    out=equiv.check(src,prog(src,True),prog(src,True),set(validate.CLASSES))\n    assert out[\"kind\"]==\"equivalent\",out\nprog=symex.Program(\"test\",{},[(0x1000,b\"abcd\")],0,0,32,0x1000,protected_ro=((0x1000,0x1004),),strict_memory=True)\nex=symex.Executor(prog,\"test\")\ns=symex.initial_state(prog,\"test\")\naddr=z3.BitVecVal(0x1000,64)+z3.ZeroExt(62,z3.Extract(1,0,s.x[0]))\ntry:ex.load(s,addr,1)\nexcept Unsupported:pass\nelse:raise AssertionError(\"symbolic immutable alias was silently excluded\")\n"], { cwd: TOOL, encoding: 'utf8', timeout: 60_000 });
  assert.ifError(probe.error);
  assert.equal(probe.status, 0, probe.stderr);
});


test('immutable symbolic accesses fail closed and NaN payload allowance preserves sign and quietness', async () => {
  const probe = await spawnBounded('python3', ['-B', '-c', "import z3\nfrom types import SimpleNamespace as NS\nfrom iv import abi, observe\nfrom iv.smt import equiv,symex\nfrom iv.smt.a64 import Unsupported\nfor width, typ, base, sign, quiet in [(32,\"f32\",0x7f800001,1<<31,1<<22),(64,\"f64\",0x7ff0000000000001,1<<63,1<<51)]:\n    subject=NS(proto=abi.Proto(typ,[]))\n    cases=[(base,base^2,True),(base|quiet,(base|quiet)^2,True),(base,base|quiet,False),(base|quiet,(base|quiet)^sign,False),(0,sign,False),(base,base^sign,False)]\n    for a,b,allowed in cases:\n        expected={\"term\":\"return\",\"ret.v0\":a}; actual={\"term\":\"return\",\"ret.v0\":b}\n        got=observe.compare(expected,actual,subject=subject)\n        assert got[0][\"kind\"]==(\"fp-nan-payload\" if allowed else \"return-value\"),got\n        assert z3.is_true(z3.simplify(equiv._fp_return_equal(z3.BitVecVal(a,width),z3.BitVecVal(b,width),width)))==allowed\n    a=z3.BitVec(\"nan_a\",width); b=z3.BitVec(\"nan_b\",width)\n    solver=z3.Solver()\n    solver.add(equiv._fp_return_equal(a,b,width),((a^b)&(sign|quiet))!=0)\n    assert solver.check()==z3.unsat\n# The old nonstrict executor silently excluded this entire feasible table path.\nfor strict in (False,True):\n    p=symex.Program(\"table\",{},[(0x1000,b\"abcd\")],0,0,32,0x1000,protected_ro=((0x1000,0x1004),),strict_memory=strict)\n    ex=symex.Executor(p,\"table\")\n    st=symex.initial_state(p,\"table\")\n    addr=z3.BitVecVal(0x1000,64)+z3.ZeroExt(62,z3.Extract(1,0,st.x[0]))\n    for writing in (False,True):\n        try:\n            if writing: ex.store(st,addr,z3.BitVecVal(0,8))\n            else: ex.load(st,addr,1)\n        except Unsupported:pass\n        else:raise AssertionError(\"symbolic table path excluded or modeled as heap\")\n        sol=z3.Solver();sol.add(*st.cond,*st.assumptions,addr==0x1002)\n        assert sol.check()==z3.sat\n"], { cwd: TOOL, encoding: 'utf8', timeout: 60_000 });
  assert.ifError(probe.error);
  assert.equal(probe.status, 0, probe.stderr);
});


test('AAPCS64 external call preserves only lower 64 bits of v8-v15', async () => {
  const probe = await spawnBounded('python3', ['-B', '-c', "import z3\nfrom iv.smt import symex\np=symex.Program(\"call\",{},[],0,1,32,0x1000,{0:()})\nex=symex.Executor(p,\"call\")\ns=symex.initial_state(p,\"call\")\nold=list(s.v)\nex.ext_call(s,0)\nfor i in range(8,16):\n    low=z3.Extract(63,0,s.v[i])\n    high=z3.Extract(127,64,s.v[i])\n    before=z3.Extract(127,64,old[i])\n    q=z3.Solver();q.add(low!=z3.Extract(63,0,old[i]))\n    assert q.check()==z3.unsat,(i,\"callee-saved low half\")\n    q=z3.Solver();q.add(high!=before)\n    assert q.check()==z3.sat,(i,\"upper half must be free\")\n    assert z3.simplify(high).eq(z3.BitVec(f\"call0_clob_v{i}_hi\",64))\nfor i in range(8,15):\n    q=z3.Solver();q.add(z3.Extract(127,64,s.v[i])!=z3.Extract(127,64,s.v[i+1]))\n    assert q.check()==z3.sat,(i,\"distinct v8-v15 upper halves independent\")\nfor i in (*range(0,8),*range(16,32)):\n    q=z3.Solver();q.add(z3.Extract(63,0,s.v[i])!=z3.Extract(63,0,old[i]))\n    assert q.check()==z3.sat,(i,\"caller-saved low half must be clobbered\")\n    q=z3.Solver();q.add(z3.Extract(127,64,s.v[i])!=z3.Extract(127,64,old[i]))\n    assert q.check()==z3.sat,(i,\"caller-saved high half must be clobbered\")\nfirst=list(s.v)\nex.ext_call(s,0)\nfor i in range(8,16):\n    q=z3.Solver();q.add(z3.Extract(63,0,s.v[i])!=z3.Extract(63,0,old[i]))\n    assert q.check()==z3.unsat,(i,\"low half preserved across successive calls\")\n    q=z3.Solver();q.add(z3.Extract(127,64,s.v[i])!=z3.Extract(127,64,first[i]))\n    assert q.check()==z3.sat,(i,\"successive external clobbers independent\")\n    assert z3.simplify(z3.Extract(127,64,s.v[i])).eq(z3.BitVec(f\"call1_clob_v{i}_hi\",64))\nfor i in (*range(0,8),*range(16,32)):\n    q=z3.Solver();q.add(z3.Extract(63,0,s.v[i])!=z3.Extract(63,0,first[i]))\n    assert q.check()==z3.sat,(i,\"caller-saved registers independent across calls\")\n"], { cwd: TOOL, encoding: 'utf8', timeout: 30_000 });
  assert.ifError(probe.error);
  assert.equal(probe.status, 0, probe.stderr);
});


test('SMT default memory mode is fail-closed and initial private stack bytes remain stable', async () => {
  const probe = await spawnBounded('python3', ['-B', '-c', "import z3\nfrom iv.smt import symex\nfrom iv.smt.a64 import Unsupported\ndef program(**kwargs):\n    return symex.Program(\"test\",{},[],0,0,32,0x1000,**kwargs)\ndef bv(x,w=64): return z3.BitVecVal(x,w)\ndef check_relation(a,b,wanted):\n    solver=z3.Solver(); solver.add(a!=b)\n    assert solver.check()==wanted,(a,b,wanted)\np=program()\nassert p.strict_memory is True\nex=symex.Executor(p,\"test\")\nst=symex.initial_state(p,\"test\")\naddr=st.x[0]\nfor writing in (False,True):\n    before=list(st.assumptions)\n    try:\n        if writing: ex.store(st,addr,bv(1,8))\n        else: ex.load(st,addr,1)\n    except Unsupported: pass\n    else: raise AssertionError(\"default executor silently narrowed symbolic memory domain\")\n    assert st.assumptions==before\nst.cond.append(addr==bv(0x20000000))\nex.store(st,addr,bv(42,8))\ncheck_relation(ex.load(st,addr,1),bv(42,8),z3.unsat)\np=program(strict_memory=False)\nex=symex.Executor(p,\"nonstrict\")\nst=symex.initial_state(p,\"nonstrict\")\nex.load(st,st.x[0],1)\nassert len(st.assumptions)==1\np=program()\nex=symex.Executor(p,\"stack\")\nst=symex.initial_state(p,\"stack\")\na=symex.SP0-16\nsibling=st.clone()\nfirst=ex.load(st,bv(a),4)\ncheck_relation(first,ex.load(st,bv(a),4),z3.unsat)\ncheck_relation(z3.Extract(23,8,first),ex.load(st,bv(a+1),2),z3.unsat)\nassert all(a+k in st.stack for k in range(4))\nex.load(sibling,bv(a+7),1)\ncheck_relation(first,ex.load(sibling,bv(a),4),z3.unsat)\ncheck_relation(ex.load(st,bv(a),1),ex.load(st,bv(a+1),1),z3.sat)\nclone=st.clone()\nex.store(clone,bv(a+1),bv(0x99,8))\ncheck_relation(ex.load(clone,bv(a+1),1),bv(0x99,8),z3.unsat)\ncheck_relation(ex.load(st,bv(a),4),first,z3.unsat)\ncheck_relation(ex.load(clone,bv(a),1),ex.load(st,bv(a),1),z3.unsat)\nother=symex.Executor(p,\"other\")\ncheck_relation(first,other.load(symex.initial_state(p,\"other\"),bv(a),4),z3.sat)\n"], { cwd: TOOL, encoding: 'utf8', timeout: 30_000 });
  assert.ifError(probe.error);
  assert.equal(probe.status, 0, probe.stderr);
});


test('SMT external calls fail closed after possible private stack escape through caller heap writes', async () => {
  const probe = await spawnBounded('python3', ['-B', '-c', "import z3\nfrom iv.smt import symex\np=symex.Program(\"heap-escape\",{},[],0,1,32,0x1000,{0:()})\nex=symex.Executor(p,\"heap-escape\")\ndef state(): return symex.initial_state(p,\"heap-escape\")\ndef bv(v,w=64): return z3.BitVecVal(v,w)\nframe=symex.SP0-16\nheap=0x20000000\nclean=state()\nex.ext_call(clean,0)\nassert \"STACK_ESCAPE\" not in clean.classes\nstack_only=state()\nex.store(stack_only,bv(frame),bv(7))\nex.ext_call(stack_only,0)\nassert \"STACK_ESCAPE\" not in stack_only.classes\nescaped=state()\nex.store(escaped,bv(heap),bv(frame))\nex.ext_call(escaped,0)\nassert \"STACK_ESCAPE\" in escaped.classes\nsplit=state()\nex.store(split,bv(heap+1),bv(frame&0xffffffff,32))\nex.store(split,bv(heap+5),bv(frame>>32,32))\nex.ext_call(split,0)\nassert \"STACK_ESCAPE\" in split.classes\ninitial=state()\nbranch=initial.clone()\nex.store(branch,bv(heap),bv(frame))\nex.ext_call(branch,0)\nex.ext_call(initial,0)\nassert \"STACK_ESCAPE\" in branch.classes and \"STACK_ESCAPE\" not in initial.classes\n"], { cwd: TOOL, encoding: 'utf8', timeout: 30_000 });
  assert.ifError(probe.error);
  assert.equal(probe.status, 0, probe.stderr);
});
