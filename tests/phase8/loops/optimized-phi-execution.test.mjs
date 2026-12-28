import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { decompileSemantic, enhanceSemanticDecompilation } from '../../../js/decompile.js';
import { parseOperands } from '../../../js/arm64.js';
import { decompileDecodedProductFunction } from '../../../tools/validation/phase8/decoded-function-adapter.mjs';
import { closeFunctionOutput } from '../../../js/decompiler/c-output-closure.js';
import { decompileEntry } from '../../../tools/validation/phase8/decompile-corpus.mjs';

const programs = [
  {
    name: 'ordinary_diamond',
    assembly: ['cbz x0, .Lalternate', 'add x0, x0, #9', 'b .Lfinish',
      '.Lalternate:', 'mov x0, #5', '.Lfinish:', 'add x0, x0, #1', 'ret'].join('\n'),
    reference: n => n ? n + 10 : 6,
  },
  {
    name: 'triangle_sum',
    assembly: ['mov x1, #0', 'cbz x0, .Lfinish', '.Lagain:', 'add x1, x1, x0',
      'sub x0, x0, #1', 'cbnz x0, .Lagain', '.Lfinish:', 'mov x0, x1', 'ret'].join('\n'),
    reference: n => n * (n + 1) / 2,
  },
  // REG-PHI-ENTRY-LOOP / REG-RETURN-LOOP-PHI (#10223): the loop header is the
  // function entry, so the argument copy belongs to the call edge, and the value
  // live after the loop is the header PHI. These printed "phi(a1, x0 - 7)" with
  // an unset local and "return 0".
  {
    name: 'entry_remainder',
    assembly: ['.Lagain:', 'cmp x0, #7', 'b.ls .Lfinish', 'sub x0, x0, #7', 'b .Lagain',
      '.Lfinish:', 'ret'].join('\n'),
    reference: n => n ? (n - 1) % 7 + 1 : 0,
  },
  {
    name: 'entry_gcd_84', arguments: n => n + ', 84',
    assembly: ['.Lagain:', 'cbz x1, .Lfinish', 'udiv x2, x0, x1', 'msub x2, x2, x1, x0',
      'mov x0, x1', 'mov x1, x2', 'b .Lagain', '.Lfinish:', 'ret'].join('\n'),
    reference: n => { let a = n, b = 84; while (b) [a, b] = [b, a % b]; return a; },
  },
];
// CC names an executable, not shell syntax. A broken explicit override must not be masked.
const compiler = (process.env.CC ? [process.env.CC] : ['cc', 'gcc', 'clang'])
  .find(bin => spawnSync(bin, ['--version'], {timeout: 2000}).status === 0);
for (const phase8Optimize of [false, true]) test('edge copies preserve ordinary CFG results, optimize=' + phase8Optimize, () => {
  const functions = [];
  for (const { name, assembly } of programs) {
    const { result, failure } = decompileEntry({ id:name, function:name, architectureId:'arm64',
      representation:'assembly', optimization:'O1', assembly }, { phase8Optimize });
    assert.ok(result, failure);
    closeFunctionOutput(result);
    assert.doesNotMatch(result.pseudocode, /\bphi\(/);
    assert.match(result.pseudocode, /\b(?:local_)?phi_\d+\b\s*=/);
    functions.push(result.pseudocode);
  }
  assert.ok(compiler, 'A working host C compiler (CC, cc, gcc, or clang) is required for these fixtures');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hex-phi-execution-'));
  try {
    const source = functions.join('\n') + '\nint main(void) {\n' +
      programs.flatMap(({ name, reference, arguments: args = String }) => Array.from({ length:128 }, (_, n) =>
        'if (' + name + '(' + args(n) + ') != ' + reference(n) + ') return ' + (n % 254 + 1) + ';')).join('\n') + '\nreturn 0;\n}';
    const executable = path.join(dir, 'check');
    for (const flag of ['-O0', '-O2']) {
      const built = spawnSync(compiler, ['-std=gnu11', flag, '-Werror=implicit-function-declaration',
        '-x', 'c', '-o', executable, '-'], { input:source, encoding:'utf8' });
      assert.equal(built.status, 0, built.stderr?.slice(0, 2600) + '\n' + source.slice(0, 3300));
      const executed = spawnSync(executable, [], { timeout:3000 });
      assert.equal(executed.status, 0, 'bad result or did not terminate: ' + executed.error + '\n' + functions.join('\n'));
    }
  } finally {
    fs.rmSync(dir, { recursive:true, force:true });
  }
});

test('optimized merges retain proven local copies beside an opaque branch', () => {
  const base = 0x100000n;
  const outside = [0x1403fffb, 'b', '#0x200000'];
  // Diamond followed either by a conditional exit to undecoded code or by a
  // return that makes the identical external instruction unreachable.
  const common = [
    [0xb4000060, 'cbz', 'x0, #0x10000c'],
    [0xd1000c01, 'sub', 'x1, x0, #3'],
    [0x14000002, 'b', '#0x100010'],
    [0xd28001a1, 'mov', 'x1, #13'],
  ];
  const observable = [
    ...common, [0xb4000041, 'cbz', 'x1, #0x100018'], outside,
    [0xaa0103e0, 'mov', 'x0, x1'], [0xd65f03c0, 'ret', ''],
  ];
  const unreachable = [
    ...common, [0xaa0103e0, 'mov', 'x0, x1'], [0xd65f03c0, 'ret', ''], [0x1403fffa, 'b', '#0x200000'],
  ];
  function build(entries, phase8Optimize) {
    return decompileDecodedProductFunction({
      name:'opaque_phi_example', architecture:'arm64', platform:'linux', mode:'a64',
      binaryId:'authored-opaque-phi-regression', sliceId:'synthetic',
      decoderSemanticVersion:'arm64-known-words', instructions:entries.map(([word,mnemonic,opStr], i) => ({
        word, mnemonic, opStr, ops:parseOperands(opStr), address:base+BigInt(i*4), length:4,
        size:4, mode:'a64', instructionId:'opaque-'+i,
        isBranch:mnemonic === 'b' || mnemonic === 'cbz', isConditional:mnemonic === 'cbz', isReturn:mnemonic === 'ret',
        branchTarget:mnemonic === 'b' || mnemonic === 'cbz' ? BigInt(opStr.split('#').at(-1)) : null,
      })),
    }, { phase8Optimize, deterministicTransforms:true });
  }
  const ordinary = build(unreachable, true);
  assert.ok(!ordinary.lossReasons?.includes('opaque-external-branch'), ordinary.pseudocode);
  assert.match(ordinary.pseudocode, /local_phi_\d+\s*=/);
  assert.doesNotMatch(ordinary.warnings.join('\n'), /merged values may be unresolved/);
  const deferred = build(observable, true);
  assert.ok(deferred.partial);
  assert.ok(deferred.lossReasons.includes('opaque-external-branch'));
  closeFunctionOutput(deferred);
  const assigned = /^\s*(local_phi_\d+)\s*=(?!=)/m.exec(deferred.pseudocode);
  assert.ok(assigned, deferred.pseudocode);
  assert.match(deferred.pseudocode, new RegExp('return\\s+' + assigned[1] + '\\b'));
  assert.doesNotMatch(deferred.pseudocode, /\b__hex_unresolved_merge\(\d+\)/);
  assert.ok(compiler, 'A working host C compiler (CC, cc, gcc, or clang) is required for these fixtures');
  {
    const syntax = spawnSync(compiler, ['-std=gnu11', '-Werror=implicit-function-declaration', '-fsyntax-only', '-x', 'c', '-'],
      { input:deferred.pseudocode, encoding:'utf8' });
    assert.equal(syntax.status, 0, syntax.stderr);
  }
  const lowerLegacy = build(observable, false);
  assert.match(lowerLegacy.pseudocode, /\bphi_\d+\s*=/);
  assert.doesNotMatch(lowerLegacy.warnings.join('\n'), /merged values may be unresolved/);
  // An invalid predecessor cannot authorize edge assignment. Here the
  // optimizer must expose an unresolved value, not a fake bare local.
  const ir = lowerLegacy.ir;
  const join = ir.values.find(v => v.id === Number(assigned[1].split('_').at(-1)))?.def;
  assert.ok(join?.incoming.length >= 2);
  join.incoming = [{ ...join.incoming[0], from:ir.blocks.length }, ...join.incoming.slice(1)];
  const rows = new Map();
  for (const ins of ir.instructions) {
    if (!rows.has(ins.row)) rows.set(ins.row, { row:ins.row, address:ins.address, mnemonic:'nop', ops:[] });
  }
  const model = { arch:'arm64', name:'synthetic_invalid_predecessor', instructions:[...rows.values()] };
  const opts = { ir, phase8Optimize:true, profile:'deep' };
  const uncertain = enhanceSemanticDecompilation(decompileSemantic(model,opts),model,opts);
  closeFunctionOutput(uncertain);
  assert.ok(uncertain.partial);
  assert.match(uncertain.pseudocode, /\b__hex_unresolved_merge\(\d+\)/);
  assert.doesNotMatch(uncertain.pseudocode, /\b(?:local_)?phi_\d+\b/);
  assert.match(uncertain.pseudocode, /\b__hex_unresolved_merge\s*\(__HEX_ANY_ARGS\);/);

  assert.match(uncertain.warnings.join('\n'), /has no executable definition/);
  {
    const syntax = spawnSync(compiler, ['-std=gnu11', '-Werror=implicit-function-declaration', '-fsyntax-only', '-x', 'c', '-'],
      { input:uncertain.pseudocode, encoding:'utf8' });
    assert.equal(syntax.status, 0, syntax.stderr);
  }

});
