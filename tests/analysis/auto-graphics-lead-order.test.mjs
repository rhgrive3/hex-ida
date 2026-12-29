/** REG-3D-ONE-API and REG-3D-SHADER-TEXT: one imported API is one lead, and code
 * comes before texts. A 2D cocos2d-x game listed _glClearDepthf twice, the second
 * time "without callers", and 16 texts among its 20 camera rows. Names and
 * addresses are from that game, OpenMW (ELF) and Luanti. */
import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyGraphics } from '../../js/analysis/auto-graphics-report.js';

const STUB = 1, SLOT = 2;
const SHADER = '\\t\\t\\nattribute vec4 a_position;\\t\\nvoid main()\\n{\\n    gl_Position = CC_MVPMatrix * a_position;\\n}';
/** symbols: [addr, name, kind, function start]; calls and reads: { addr: [caller, site] } */
function input(symbols, { calls = {}, reads = {}, texts = [] } = {}) {
  const rows = [...symbols].sort((a, b) => a[0] - b[0]);
  const users = table => address => Object.assign((table[Number(address)] ?? []).map(([addr, site]) => ({ addr:addr == null ? null : BigInt(addr), site:BigInt(site) })), { complete:true });
  return {
    symbols:{ addrs:BigUint64Array.from(rows, row => BigInt(row[0])), names:rows.map(row => row[1]), kinds:Uint8Array.from(rows, row => row[2]),
      nameAt:addr => rows.find(row => BigInt(row[0]) === addr)?.[1] ?? null,
      nearest:site => ({ name:rows.findLast(row => BigInt(row[0]) <= site)?.[1] }), isFunctionStart:addr => rows.some(row => BigInt(row[0]) === addr && row[3]) },
    program:{ callersOf:users(calls), functionsReferencing:users(reads) },
    strings:texts.map(([addr, text]) => ({ text, addr:BigInt(addr), byteLength:text.length })),
  };
}
const brief = group => group.matches.map(hit => [hit.role, hit.name, Number(hit.addr), hit.callers.map(c => Number(c.addr)), (hit.also ?? []).map(a => Number(a.addr))]);

test('a stub and its pointer slot are one lead that keeps the callers and the slot address', async () => {
  const { depthState } = await classifyGraphics(input([
    [0x101AC31A8, '_glClearDepthf', STUB, true], [0x101AC3250, '_glDepthMask', STUB, true],
    [0x1022D24E0, '_glClearDepthf', SLOT], [0x1022D2550, '_glDepthMask', SLOT],
  ], { calls:{ 0x101AC31A8:[[0x10185C8CC, 0x10185C9DC]], 0x101AC3250:[[0x10044082C, 0x10044087C], [0x10185C8CC, 0x10185C9C8]] } }));
  assert.equal(depthState.total, 2);
  assert.deepEqual(depthState.byKind.depthWrite, 2);
  assert.deepEqual(brief(depthState), [
    ['import', '_glClearDepthf', 0x101AC31A8, [0x10185C8CC], [0x1022D24E0]],
    ['import', '_glDepthMask', 0x101AC3250, [0x10044082C, 0x10185C8CC], [0x1022D2550]]]);
  assert.ok(depthState.matches.every(hit => hit.xrefsComplete));
});

test('code that reads the slot itself is a user of the API; the stub is not', async () => {
  const { depthState } = await classifyGraphics(input([[0x1000, '_glDepthFunc', STUB, true], [0x9000, '_glDepthFunc', SLOT]],
    { calls:{ 0x1000:[[0x4000, 0x4010]] }, reads:{ 0x9000:[[0x1000, 0x1004], [0x5000, 0x5020], [0x4000, 0x4020]] } }));
  assert.deepEqual(depthState.matches[0].callers.map(c => [Number(c.addr), Number(c.site), c.via ?? null]), [[0x4000, 0x4010, null], [0x5000, 0x5020, 'pointer']]);
  // Armagetron Advanced (ELF): the .plt entry is in no function.
  const elf = await classifyGraphics(input([[0x2B260, 'glDepthFunc', 0], [0x20EE60, 'glDepthFunc', SLOT]],
    { calls:{ 0x2B260:[[0xC4010, 0xC4660]] }, reads:{ 0x20EE60:[[null, 0x2B264], [null, 0x2B268]] } }));
  assert.deepEqual(elf.depthState.matches[0].callers.map(c => Number(c.site)), [0xC4660]);
});

test('the vtable slots of one inherited method do not push out other leads', async () => {
  const inherited = '_ZN3osg11NodeVisitor5applyERNS_18OcclusionQueryNodeE';
  const slots = Array.from({ length:300 }, (_, i) => [0xCDEF88 + i * 0x410, inherited, SLOT]);
  const { visibility } = await classifyGraphics(input([[0x401650, inherited, 0], ...slots, [0xF00000, 'IsOccluded', 0]]));
  assert.equal(visibility.total, 2);
  assert.ok(!visibility.limited);
  assert.equal(visibility.matches[0].also.length, 300);
  assert.equal(visibility.matches[0].role, 'import');
});

test('two functions with one name stay two leads', async () => {
  const { viewProj } = await classifyGraphics(input([[0x1000, 'GetViewMatrix', 0, true], [0x2000, 'GetViewMatrix', 0, true], [0x9000, 'GetViewMatrix', SLOT]],
    { calls:{ 0x2000:[[0x4000, 0x4010]] } }));
  assert.deepEqual(brief(viewProj).map(row => row.slice(0, 3)), [['function', 'GetViewMatrix', 0x2000], ['function', 'GetViewMatrix', 0x1000], ['import', 'GetViewMatrix', 0x9000]]);
});

test('functions come first, then texts that code reads, shader source, and unread texts', async () => {
  const method = '+[UADSARUtils arCamera:viewMatrixForOrientation:]', selector = 'arCamera:viewMatrixForOrientation:';
  const { viewProj } = await classifyGraphics(input([[0x1000, method, 0, true], [0x2000, '_objc_msgSend$' + selector, STUB, true]], {
    calls:{ 0x2000:[[0x3000, 0x3010]] }, reads:{ 0x5100:[[0x4000, 0x4004]], 0x5200:[[0x4100, 0x4104]], 0x5400:[[0x1000, 0x1010]] },
    texts:[[0x5000, 'viewMatrix'], [0x5100, SHADER], [0x5200, 'CC_MVPMatrix'], [0x5300, selector], [0x5400, method]],
  }));
  assert.deepEqual(brief(viewProj), [
    ['import', '_objc_msgSend$' + selector, 0x2000, [0x3000], [0x5300]],
    // The method only reads its own name to log it, so it still has no caller.
    ['function', method, 0x1000, [], [0x5400]],
    ['text', 'CC_MVPMatrix', 0x5200, [0x4100], []],
    ['shader', SHADER, 0x5100, [0x4000], []],
    ['text', 'viewMatrix', 0x5000, [], []]]);
});

test('an API name that is loaded by name stays beside the import', async () => {
  const { depthState } = await classifyGraphics(input([[0x1000, 'glDepthMask', 0], [0x9000, 'glDepthMask', SLOT]],
    { calls:{ 0x1000:[[0x4000, 0x4010]] }, reads:{ 0x5000:[[0x4500, 0x4504]] }, texts:[[0x5000, 'glDepthMask']] }));
  assert.deepEqual(brief(depthState), [['import', 'glDepthMask', 0x1000, [0x4000], [0x9000]], ['text', 'glDepthMask', 0x5000, [0x4500], []]]);
});

test('long shader texts and an unavailable operation', async () => {
  // 300 texts of 60 kB are more than one engine batch, so they are not compared by name.
  const long = SHADER + ' '.repeat(60000);
  const { viewProj } = await classifyGraphics(input([], { texts:Array.from({ length:300 }, (_, i) => [0x10000 + i * 0x10000, long]) }));
  assert.equal(viewProj.total, 64);
  assert.equal(viewProj.limited, true);
  assert.equal(viewProj.matches[0].role, 'shader');
  const old = globalThis.HEX_ENGINE;
  globalThis.HEX_ENGINE = 'js';
  try { await assert.rejects(classifyGraphics(input([[1, 'glDepthMask', STUB]])), { code:'AUTO_WASM_REQUIRED' }); }
  finally { if (old === undefined) delete globalThis.HEX_ENGINE; else globalThis.HEX_ENGINE = old; }
});
