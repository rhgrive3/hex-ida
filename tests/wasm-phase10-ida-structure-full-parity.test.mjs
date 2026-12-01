import test from 'node:test';
import assert from 'node:assert/strict';
import { structureStateMachine, structureLoops } from '../js/decompiler/ida-structure.js';
import {
  structureStateMachineWasm,
  structureLoopsWasm,
  tagStdSimplifyNegate,
} from '../js/decompiler/ida-structure-wasm-bridge.js';
import { idaStyleText } from '../js/decompiler/ida-style.js';
import {
  resetAllTelemetry,
  getFallbackCounts,
  getWasmCallCounts,
} from '../js/core/wasm-telemetry.js';

function recsFrom(lines) {
  return lines.map((line, idx) => {
    if (line === '') {
      return { src: { row: idx }, indent: 0, code: '', lits: [], cmt: '', kind: 'blank', blank: true, removed: false };
    }
    const m = /^(\s*)(.*)$/.exec(line);
    const indent = Math.floor(m[1].length / 4);
    return {
      src: { row: idx },
      indent,
      code: m[2],
      lits: [],
      cmt: '',
      kind: 'stmt',
      blank: false,
      removed: false,
    };
  });
}

function fmt(recs) {
  if (!recs) return null;
  return recs.map((r) => (r.blank ? '' : `${'    '.repeat(r.indent)}${r.code}`)).join('\n');
}

function assertLoopParity(label, lines, opts = {}) {
  const jsOut = structureLoops(recsFrom(lines), { ...opts, _engine: 'js' });
  resetAllTelemetry();
  const wasmOut = structureLoops(recsFrom(lines), { ...opts, _engine: 'wasm' });
  const fb = getFallbackCounts();
  const calls = getWasmCallCounts();
  assert.equal(Object.keys(fb).length, 0, `${label}: unexpected fallback ${JSON.stringify(fb)}`);
  assert.ok((calls.ida_structure_full ?? 0) >= 1, `${label}: expected ida_structure_full WASM call`);
  assert.equal(fmt(wasmOut), fmt(jsOut), `${label}: JS vs WASM output mismatch`);
  return wasmOut;
}

function assertSmParity(label, lines, bodyIndent = 1, helpers = {}) {
  const jsOut = structureStateMachine(recsFrom(lines), bodyIndent, { ...helpers, _engine: 'js' });
  resetAllTelemetry();
  const wasmOut = structureStateMachine(recsFrom(lines), bodyIndent, { ...helpers, _engine: 'wasm' });
  const fb = getFallbackCounts();
  const calls = getWasmCallCounts();
  assert.equal(Object.keys(fb).length, 0, `${label}: unexpected fallback ${JSON.stringify(fb)}`);
  assert.ok((calls.ida_structure_full ?? 0) >= 1, `${label}: expected ida_structure_full WASM call`);
  assert.equal(fmt(wasmOut), fmt(jsOut), `${label}: JS vs WASM output mismatch`);
  return wasmOut;
}

test('Phase 10 parity: structureStateMachine reducible, return-terminated, float NaN-safe, and bail cases', () => {
  assertSmParity('sm-merge-return', [
    '    unsigned int __hex_state = 0u;',
    '    while (__hex_state != 0xFFFFFFFFu) {',
    '        switch (__hex_state) {',
    '        case 0u:',
    '            if (a == 0) {',
    '                __hex_state = 2u;',
    '                break;',
    '            }',
    '            __hex_state = 1u;',
    '            break;',
    '        case 1u:',
    '            if (b == 0) {',
    '                __hex_state = 2u;',
    '                break;',
    '            }',
    '            work();',
    '            return 1;',
    '        case 2u:',
    '            return 0;',
    '        default:',
    '            __hex_state = 0xFFFFFFFFu;',
    '            break;',
    '        }',
    '    }',
  ], 1, { isVoid: false });

  assertSmParity('sm-float-nan', [
    '    double x;',
    '    unsigned int __hex_state = 0u;',
    '    while (__hex_state != 0xFFFFFFFFu) {',
    '        switch (__hex_state) {',
    '        case 0u:',
    '            if (x < 1.0) {',
    '                __hex_state = 1u;',
    '                break;',
    '            }',
    '            __hex_state = 2u;',
    '            break;',
    '        case 1u:',
    '            a();',
    '            __hex_state = 0xFFFFFFFFu;',
    '            break;',
    '        case 2u:',
    '            b();',
    '            __hex_state = 0xFFFFFFFFu;',
    '            break;',
    '        default:',
    '            __hex_state = 0xFFFFFFFFu;',
    '            break;',
    '        }',
    '    }',
  ], 1, { isVoid: true });

  const bailed = assertSmParity('sm-bail-fallthrough', [
    '    unsigned int __hex_state = 0u;',
    '    while (__hex_state != 0xFFFFFFFFu) {',
    '        switch (__hex_state) {',
    '        case 0u:',
    '            a();',
    '        case 1u:',
    '            __hex_state = 0xFFFFFFFFu;',
    '            break;',
    '        }',
    '    }',
  ], 1, { isVoid: true });
  assert.equal(bailed, null);
});

test('Phase 10 parity: structureLoops passes 1-12 (loops, O0 load/flag, ternaries, epilogue)', () => {
  assertLoopParity('while1-o0-for', [
    '    uint32_t __hex_nzcv = 0;',
    '    uint32_t local_sp_10 = 0;',
    '    uint32_t local_sp_14 = 0;',
    '    uint64 x8 = 0;',
    '    uint64 x9 = 0;',
    '    local_sp_10 = (uint32_t)0ULL;',
    '    while (1) {',
    '        x8 = local_sp_10;',
    '        x9 = local_sp_14;',
    '        { uint32_t __ca = (uint32_t)x8, __cb = (uint32_t)x9; uint32_t __cr = __ca - __cb; __hex_nzcv = (((__cr >> 31) & 1u) << 3) | ((__cr == 0u) << 2) | ((__ca >= __cb) << 1); }',
    '        if ((((__hex_nzcv >> 3u) & 1u) == (__hex_nzcv & 1u))) {',
    '            break;',
    '        }',
    '        x8 = local_sp_10;',
    '        work(x8);',
    '        x8 = local_sp_10;',
    '        x8 = (uint32_t)(x8 + 1);',
    '        local_sp_10 = (uint32_t)x8;',
    '    }',
    '    return 0;',
  ]);

  assertLoopParity('nested-ternary-push-return', [
    '    int v1 = 0;',
    '    if (a == 0) {',
    '        v1 = 10;',
    '    } else if (a == 1) {',
    '        v1 = 20;',
    '    } else {',
    '        v1 = 30;',
    '    }',
    '    return v1;',
  ]);

  assertLoopParity('factor-tail-and-assign-ternary', [
    '    if (a > 0) {',
    '        v = 10;',
    '        log(v);',
    '    } else {',
    '        v = 20;',
    '        log(v);',
    '    }',
  ]);
});

test('Phase 10 parity: structureLoops passes 13-20 (early exit invert, flatten else, if-goto, inline/move return, unused labels)', () => {
  assertLoopParity('if-goto-and-labels', [
    '    if (a == 0) goto L_EXIT;',
    '    if (b == 0) goto L_EXIT;',
    '    work();',
    'L_EXIT:',
    '    return 0;',
  ]);

  assertLoopParity('invert-early-exit', [
    '    if (a > 0) {',
    '        step1();',
    '        step2();',
    '        return 1;',
    '    }',
    '    return 0;',
  ]);

  assertLoopParity('move-single-ref-return-block', [
    '    if (a > 0) {',
    '        goto L_ERR;',
    '    }',
    '    work();',
    '    return 0;',
    'L_ERR:',
    '    log_err();',
    '    cleanup();',
    '    return -1;',
  ]);
});

test('Phase 10 bridge safety: custom negate fallback, tagged simplifyNegations, oversized cmt, and end-to-end idaStyleText', () => {
  const recs = recsFrom([
    '    if (a == 0) goto L1;',
    '    work();',
    'L1:',
    '    return 0;',
  ]);

  // Untagged custom negate callback cleanly falls back to JS
  resetAllTelemetry();
  const customOut = structureLoopsWasm(recs, { _engine: 'wasm', negate: (c) => `!(${c})` });
  assert.equal(customOut, undefined);
  assert.ok((getFallbackCounts()['ida_structure_full:custom_negate'] ?? 0) >= 1);

  // Tagged standard negate stays in-WASM with 0 fallbacks
  resetAllTelemetry();
  const taggedNeg = tagStdSimplifyNegate((c) => `!(${c})`);
  const taggedOut = structureLoopsWasm(recs, { _engine: 'wasm', negate: taggedNeg });
  assert.ok(Array.isArray(taggedOut));
  assert.equal(Object.keys(getFallbackCounts()).length, 0);

  // Oversized comment cleanly falls back
  resetAllTelemetry();
  const bigCmtRecs = [{ src: null, indent: 1, code: 'return 0;', lits: [], cmt: 'x'.repeat(70000), kind: 'stmt', blank: false, removed: false }];
  assert.equal(structureStateMachineWasm(bigCmtRecs, 1, { _engine: 'wasm' }), undefined);
  assert.ok((getFallbackCounts()['ida_structure_full:cmt_len'] ?? 0) >= 1);

  // End-to-end idaStyleText JS vs WASM parity
  const sample = [
    'uint64_t sub_1000(uint64_t x0, uint64_t x1) {',
    '    unsigned int __hex_state = 0u;',
    '    while (__hex_state != 0xFFFFFFFFu) {',
    '        switch (__hex_state) {',
    '        case 0u:',
    '            if (x0 == 0) {',
    '                __hex_state = 2u;',
    '                break;',
    '            }',
    '            __hex_state = 1u;',
    '            break;',
    '        case 1u:',
    '            x0 = x0 + x1;',
    '            __hex_state = 0xFFFFFFFFu;',
    '            break;',
    '        case 2u:',
    '            return 0;',
    '        default:',
    '            __hex_state = 0xFFFFFFFFu;',
    '            break;',
    '        }',
    '    }',
    '    return x0;',
    '}',
  ].join('\n');
  const jsText = idaStyleText(sample, { _engine: 'js' });
  resetAllTelemetry();
  const wasmText = idaStyleText(sample, { _engine: 'wasm' });
  assert.deepEqual(wasmText, jsText);
  assert.equal(Object.keys(getFallbackCounts()).length, 0);
  assert.ok(((getWasmCallCounts().ida_structure_full ?? 0) + (getWasmCallCounts().ida_style_full ?? 0)) >= 1);
});
