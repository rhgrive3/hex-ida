import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';

// Replace only the external renderer with authored caption replies. The exported
// display routine and its actual metadata/label helpers are exercised as-is.
const url = new URL('../../../js/decompiler/ida-style-wasm-bridge.js?staged-captions', import.meta.url);
const hooks = registerHooks({
  resolve(spec, ctx, next) {
    if (ctx.parentURL !== url.href) return next(spec, ctx);
    // #9993: exercise the shared line formatter and engine retirement check.
    if (spec === '../core/wasm-scratch.js' || spec === './ida-style-lines.js') return next(spec, ctx);
    // #10178: captions have no inferred typedefs. Import the real error
    // helper and fail if a caption unexpectedly asks for native placement.
    if (spec === '../core/wasm-auto-batch.js') return next(spec, ctx);
    const stub = {
      './ida-batch-wasm.js': 'export function typedefIndexWasm(){throw Error("Unexpected typedef lookup in caption fixture")}',
      '../core/hex-engine-bridge.js': 'export const getEngineMode=()=>"wasm", recordWasmCall=()=>{}, recordFallback=s=>{throw Error(s)};',
      '../core/hex-engine-wasm.js': 'export const getHexEngineExports=o=>o.fixture, isWasmBulkMemorySupported=()=>true;',
    }[spec];
    if (!stub) throw Error('Unexpected display dependency: ' + spec);
    return { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(stub) };
  },
  load(id, ctx, next) {
    const mod = next(id, ctx);
    if (id !== url.href) return mod;
    const src = Buffer.from(mod.source).toString();
    const start = src.indexOf('function invokeStyleCoreOnce(ex, params) {');
    const end = src.indexOf('\n}', start);
    assert.ok(start >= 0 && end > start && end < src.indexOf('export function idaStyleCoreWasm('));
    const stub = 'function invokeStyleCoreOnce(ex, params) { return ex.reply(params.inRecs); }';
    return { ...mod, source: src.slice(0, start) + stub + src.slice(end + 2) };
  },
});
const { idaStyleCoreWasm } = await import(url).finally(() => hooks.deregister());

const caption = (row, text = 'Shelf', kind = 'stmt') => ({
  text, row, addr: 'tag' + row, kind, source: { rows: [row], addresses: ['tag' + row], title: 'T' + row },
});
const unused = () => assert.fail('No engine should run');
function show(lines, stages, revise) {
  let stage = 0;
  const fixture = {
    hex_ida_style_core: unused, hex_engine_scratch_alloc: unused, hex_engine_scratch_reset: unused, memory: {},
    reply(input) {
      const recs = stages[stage++].map(entry => {
        const [idx, replacement] = Array.isArray(entry) ? entry : [entry];
        const r = idx === -1 ? { src: null, indent: 0, code: '', kind: 'label' } : input[idx];
        const code = replacement ?? r.code;
        return { src: r.src, _srcIdx: idx, code, indent: r.indent, kind: r.kind,
          cmt: '', lits: [], blank: r.kind === 'blank' || !code.trim(), _synthetic: idx === -1 };
      });
      return { status: 'ok', recs,
        meta: { outFlags: stages.length === 1 ? 1 : 0, outSigIdx: 0, outOpenIdx: 1,
          outCloseIdx: recs.length - 1, outBodyIndent: 0, outWorkUsed: 0 } };
    },
  };
  const saved = structuredClone(lines);
  const out = idaStyleCoreWasm(lines, { fixture }, revise && { runAnnotateNames: ({ recs }) => revise(recs) });
  assert.equal(stage, stages.length);
  assert.deepEqual(lines, saved);
  return out;
}
function check(line, text, rows) {
  assert.equal(line.text, text);
  assert.equal(line.row, rows[0]);
  assert.deepEqual(line.source, { rows, addresses: rows.map(n => 'tag' + n), title: 'T' + rows[0] });
}
const shelf = () => [caption(1, 'Header'), caption(2, 'Start'), caption(91), caption(7), caption(33, 'Pear'), caption(4, 'End')];

test('#9993 B247 one-stage: merge only the skipped contributor into its changed caption', () => {
  const out = show(shelf(), [[0, 1, [3, 'Group'], 4, 5]]);
  check(out[2], 'Group', [7, 91]);
  check(out[3], 'Pear', [33]);
});

test('#9993 B247 two-stage: only the surviving equal title contributes after renumbering', () => {
  const out = show(shelf(), [[0, 1, 3, 4, 5], [0, 1, [3, 'Group'], 4]]);
  check(out[2], 'Group', [33, 7]);
  check(out[3], 'End', [4]);
});

test('#9993 B247 two-stage: a replacement can equal the old title at its new index', () => {
  const out = show(shelf(), [[0, 1, 3, 4, 5], [0, 1, [3, 'Shelf'], 4]]);
  check(out[2], 'Shelf', [33, 7]);
});

test('#9993 B247 two-stage: a retained title never absorbs a dropped row from the previous numbering', () => {
  const out = show(shelf(), [[0, 1, 3, 4, 5], [0, 1, 3, 4]]);
  check(out[2], 'Pear', [33]);
});

test('#9993 B247 inserted title and changed body order do not replace the actual contributing row', () => {
  const out = show(shelf(), [[0, 1, 2, 3, 4, 5], [0, 1, [-1, 'Header'], [3, 'Combined'], 4, 5]],
    ([first, second, last]) => [second, first, last]);
  assert.equal(out[2].text, 'Header');
  assert.equal(out[2].source, undefined);
  check(out[3], 'Combined', [91, 7]);
  check(out[4], 'Pear', [33]);
});

test('#9993 B247 retain later improvement: blank captions and declarations are not contributors', () => {
  const lines = [caption(1), caption(9, ' '), caption(10, 'Label', 'decl'), caption(11), caption(12)];
  check(show(lines, [[0, [4, 'Combined']]])[1], 'Combined', [12, 11]);
});

test('#9993 B247 retain later improvement: staged contributors keep order without duplicates', () => {
  const lines = shelf();
  lines[4].source.rows.push(7);
  lines[4].source.addresses.push('tag7');
  const out = show(lines, [[0, 1, [3, 'First group'], 4, 5], [0, 1, [3, 'Both groups'], 4]]);
  check(out[2], 'Both groups', [33, 7, 91]);
});

test('#9993 B247 unchanged, repeated or reordered headings keep separate origins; plain strings stay plain', () => {
  const out = show(shelf(), [[0, 1, 3, 3, 2, 5]]);
  check(out[2], 'Shelf', [7]);
  check(out[3], 'Shelf', [7]);
  check(out[4], 'Shelf', [91]);
  check(out[5], 'End', [4]);
  assert.deepEqual(show(['Header', 'One', 'Two'], [[0, [2, 'Group']]]), ['Header', 'Group']);
});

test('#9993 B247 two-stage: an inserted section can put the adjusted title beyond the first list', () => {
  const extra = n => ({ src: caption(n, 'New'), code: 'New', indent: 0, kind: 'stmt' });
  const out = show(shelf(), [[0, 1, 2, 3, 4, 5], [0, 1, 2, 3, 4, [6, 'Group'], 7]],
    recs => [...recs, extra(50), extra(51)]);
  check(out[5], 'Group', [51, 50]);
  check(out[6], 'End', [4]);
});

test('#9993 B247 retain later improvement: a second pass preserves metadata when it only changes captions', () => {
  const out = show(shelf(), [[0, 1, [3, 'Group'], 4, 5], [0, 1, [2, 'Renamed'], 3, 4]]);
  check(out[2], 'Renamed', [7, 91]);
  check(out[3], 'Pear', [33]);
});
