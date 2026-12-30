import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { gunzipSync } from 'node:zlib';

import { createMcpServer } from '../scripts/hex-ida-mcp.mjs';

// REG-MACHO-OBJECT-BRANCH26: tiny self-authored Clang/LLD 19.1.7 fixtures.
// Keep the compiler-emitted bytes so the test needs neither an SDK nor an
// optional toolchain. Regenerate with:
// clang -target arm64-apple-macos11 -O2 -fno-builtin -c t1.c -o t1.o
// clang -target arm64-apple-macos11 -c controls.s -o controls.o
// clang -target arm64-apple-macos11 -O2 -fno-builtin -c local.c -o local.o
// ld64.lld -arch arm64 -platform_version macos 11.0 11.0 -e _main -o linked t1.o local.o
/* t1.c
extern unsigned long strlen(const char*);
extern int puts(const char*);
extern int printf(const char*, ...);
int add3(int x) { return x + 3; }
int greet(const char *name) {
  if (!name) return puts("no name");
  return printf("%lu", strlen(name));
}
int examples(const char *name) {
  int x = greet(name);
  return x + add3(x);
}
*/
/* controls.s
.text
.globl _self_probe
.p2align 2
_self_probe:
  .long 0x94000000
  ret
.globl _plain
_plain:
  add w0, w0, #7
  ret
.data
.globl _pointer
_pointer:
  .quad _some_external_data
*/
/* local.c
__attribute__((noinline)) unsigned long strlen(const char *p) {
  unsigned long n = 0;
  while (p[n]) n++;
  return n;
}
__attribute__((noinline)) int puts(const char *p) { return p[0]; }
__attribute__((noinline)) int printf(const char *p, ...) { return p[0]; }
int main(void) { return 0; }
*/

// REG-MACHO-OBJECT-LOCAL-BL: Clang 19.1.7 local direct call and controls.
// clang -target arm64-apple-macos11 -O2 -c local-pos.c -o local-pos.o
// clang -target arm64-apple-macos11 -O2 -c local-zero.c -o local-zero.o
// clang -target arm64-apple-macos11 -O2 -c global-hidden.c -o global-hidden.o
// ld64.lld -arch arm64 -platform_version macos 11.0 11.0 -e _greet -o local-pos-linked local-pos.o
/* local-pos.c
__attribute__((noinline, used)) static int score(int x);
__attribute__((noinline)) int greet(int x) { return score(x) + 1; }
__attribute__((noinline, used)) static int score(int x) { return x + 3; }
*/
/* local-zero.c
__attribute__((noinline, used)) static int score(int x) { return x + 3; }
__attribute__((noinline)) int greet(int x) { return score(x) + 1; }
*/
/* global-hidden.c
__attribute__((noinline, visibility("hidden"))) int score(int x) { return x + 3; }
__attribute__((noinline)) int greet(int x) { return score(x) + 1; }
*/
// clang -target arm64-apple-macos11 -O2 -fno-builtin -c external.c -o external.o
/* external.c
extern int compute_extra(int x);
extern unsigned long strlen(const char *s);
__attribute__((noinline)) int unknown_call_probe(int x) { return compute_extra(x) + 1; }
__attribute__((noinline)) unsigned long known_call_probe(const char *s) { return strlen(s) + 1; }
__attribute__((noinline)) int branch_only_probe(int x) { return compute_extra(x); }
extern void *malloc(unsigned long n);
extern void *memcpy(void *dst, const void *src, unsigned long n);
__attribute__((noinline)) char *make_buf(void) {
  char *p = malloc(4);
  if (p) memcpy(p, "ink", 4);
  return p;
}
*/
const fixtureManifest = JSON.parse(await readFile(
  new URL('./fixtures/macho-object-branch26-manifest.json', import.meta.url), 'utf8',
));

const fixtures = {
  'external.o': 'H4sIAAAAAAACA5VUvUvsQBCfJH6cH6iPZ6HdaX+iomDhA+VpIRwoYiEojLkY9bhkE2IOTw7ksLL0wD/Cs7Z+z/cqOztrSxsrLU'
    + 'SIOJvd3CU5rnBgdvY3szObmdnJw8fL5yCAAiCWbuJ7vslCSOPECwp0pHcpn5Uk7pWsSYzomxW/5Ye4tbq91R7PjcVTST6pIg50'
    + 'QS1+DtE49r0iO+wQL4rTJeW2mrwnBXk8x3Z1w8cyOymyfcT8StxekTL6iD1V5DamNe9IhJzlNllTgIGmfop4hNeU/DLSiZ9bIj'
    + 'woP/hCemzEcog4E8vpOxRU/zYCDeq0vaIAP4Lqv+s7DR9T+nqkJzz6tv6nEVSVRvAb6jWobfIzTwC3lNPlBED9VYOb80iv/bwJ'
    + 'qsuNt/X/oX+RlRL3jyXbkdZ3tE8n+5huG8xJuShq3ea/S9wPkNsQ9nxeyF+8uX2knxY1zWVFzXMZiffEuZ4lKbNSyjnp6VXzYX'
    + 'vOiIdi89HHsdp6f5UU9jjWWu9pknhYaeW5JnG8LhxHec5LHJHRfGOCdlJYSeGRFAa0TdtwT8HCKRooQFosk5FaL5lYKB8AFjyd'
    + 'GUfoMOsUXc8pmEAzUmLOCUNDt6xI166xae8YEE5W2TeRfgCeDpZvu7PhOhOuIvMvirp36YgEAAA=',
  'local-pos.o': 'H4sIAAAAAAACAzv/6+0/HgYGRgYGCMECxBkghgIDGEgC8QsG3CABSncwovLZoZgJyo+PL0mtKEHoi48PcY0IwTRPAck8kN4XjF'
    + 'DHsTA0IKuLj0/Ozy1ITC6JL80rz8xLiY/3ccFmjgOUXgE0hBlIf2CEu4kJWb0REEtAw4CBgRsuzgQVBzFAYePABDEbpCIAqoYZ'
    + 'imHhRw74W71/5V9mholA5hSgIYJ/qw+uOMAcf42Bh0EQTEOBBITCsAYqzsCBxW8wcaD7dBUgNBs0vtlEgTQfI6o6PkYFuHn8ID'
    + '4TIjxBSvkZkSMivSg1tYQhvjg5vyiVIackt8AQTBpApAGyBOkQYAIAAA==',
  'local-pos-linked': 'H4sIAAAAAAACA+3bT0iTYRwH8N/7bivLZbM8TNQaJmWQbHXaYYdFWykTtVQcUT3M7bUN1xZzo5VSCnmIIhQ6StChP0JBRCdJXB'
    + 'cvHsJLkYcOdciIYnUUVj3P3qfeuQRHXb8f+PHsefc8v+d5fnt3fF6tfflhJVKIU3ns4PGUf5gkh3hE9TzaeTDWc/SE/7T/VDf9'
    + 'RaHNiTyrxTx9/mDfBvO9ZRNk3yJDlY8ZS2vZtDGsPF9e1fM5SvpqaV4zjZd2GcskLsUSERZLDCU3yGcz6fk8NqOvbnJOvV6dHV'
    + '0Bv6+jzziPyJNT1p/vd18pq2Mz0birgrqKPC5ZHzsPN+/zLVKUt628rebRQ+vXEGNN9G9qZG35O0POzEjKGY8NOiOX4xH5fYPc'
    + 'R2en70V//2HfvaXF7ZGVD41H5Dz9jNXFUIo/B9FWZbfY67hd/l6l9oua83Dx81Tx9qDsu2X9mmR/StShghexMLowWzDRNF/3Dl'
    + '+8tjD68lHOxF7zA9WKVqRolDVqkXNajPdPbFcVe/SQHjZZSI+sqZWPrJPz7JX9NQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'
    + 'AAAAAHQKIwup51OalqZmdiHKtKwWzqQ1FtVCES1FB0yUtxhX3vMWe7EVD2oUoip5P34bj52Kcf/eVuzrl+b1+/hsJJxMacT0pd'
    + 'gGSwlr76w5PsNFxt1pu3wuMttJNYvFxfJZHkE5xkLknXKoxWvpFfD+OX08GQ7F2y4mR9riscSwFikfOf952rGv7tzeMxO9tVPf'
    + '7t9yd60OLDTtOjZzfPXt9bu22SfXHj8LJhc/DeXMb5aXh9XuoOXn2POxK5Mr8zfbbxx6+L/fb/E4Aq3maO/E2YDr/fc9LV/nBu'
    + 'vnWj+eNM8shW5ffdDwC66Vz+LAQQAA',
  'local-zero.o': 'H4sIAAAAAAACAzv/6+0/HgYGRgYGCMECxBkghgIDGEgC8QsG3CABSncwovLZoZgJyo+PL0mtKEHoi48PcY0IwTRPAck8kN4XjF'
    + 'DHsTA0IKuLj0/Ozy1ITC6JL80rz8xLiY/3ccFmjgOUXgE0hBlIf2CEu4kJWb0REEtAw4CBgRsuzgQVBzFAYePABDEbpCIAqoYZ'
    + 'imHhRxbgYRA8wBx/7W/1/pV/mRkmAkWmAA0T/Ft9cAVIHKaMA4vbkcQhbsXiDAGI+3QVIDQbNL7ZRIE0HyOqOXyMCnA+P4jPhA'
    + 'hPkFJ+RoR9DPHpRampJQzxxcn5RakMOSW5BYZg0gAiDQD1z69sYAIAAA==',
  'global-hidden.o': 'H4sIAAAAAAACAzv/6+0/HgYGRgYGCMECxBkghgIDGEgC8QsG3CABSncwovLZoZgJyo+PL0mtKEHoi48PcY0IwTRPAck8kN4XjF'
    + 'DHsTA0IKuLj0/Ozy1ITC6JL80rz8xLiY/3ccFmjgOUXgE0hBlIf2CEu4kJWb0REEtAw4CBgRsuzgQVBzFAYePABDEbpCIASQ0M'
    + 'szCQCXgYBA8wx1/7W71/5V9mholAkSlAwwT/Vh9cARKHKePA4nYkcYhbsThDgAHsf10FiB/ZoPHNJgqk+RgR6vhBfCZE+IGk+B'
    + 'kR5oNoeUbkiEgvSk0tYYgvTs4vSmXIKcktMASTBhBpAFOtvtRgAgAA',
  't1.o': 'H4sIAAAAAAACA5VTQUsCQRR+u2uulVmBBzvlwaiLlkUgZFBUEOEhyEOHYBTdTFi3JUcSughdOyR06C907wd07BZdOnvs0r0Cqz'
    + 'fOWx0tDw28efu9975vZmfePH2+fQUBNAA5jaA9io8odMYMWkqDoeOd/KvWj00ygzBj3KrzHo+x7M5h9rfelaKno2/hFBIBHzTU'
    + 'OsYKVX5WdkpD9DydIHmu968zAIXeacXNFzirOedlp8hYZlvN35LPkW/o8t/2je4/9kkuo0XoTAHGu/EE2hTaiSG9TnV1Q1Yt+F'
    + 'CTGPvEGSET6wSUM/3XCML0g8FeGhrcf1/Cc/tCu2tvQRMzNy0DPtBfo3Vw+2LzDmuaol6Jh1VeC+D+Ly5uP6ziQH32ACZgWtV0'
    + 'TqNOvmLBnF3rbi/w97V4cUhL5xvMe5e0OyQvWm4UIO5K8Ywt/XpRasdz8o4yR9KvixYaw/gG8dLESxFvgXgx4kWJF1F4iP0U99'
    + 'O78pt6NGbqqbSpH+VM3Xb3MB5S3tWmwLjADeEIYa+P1wbwqsBGry8X0SYVvRBh73w0wt55znd7s3fOKp4dwMBKZ5bFgbk1XgVm'
    + '1fMV17aqYLMEvkNgONmWg2l8k/wYWL5YXAGbV9zlzpykwkSyA5fgB5woRdl4BAAA',
  'controls.o': 'H4sIAAAAAAACAzv/6+0/HgYGRgYGCMECxBlgHgRIAvELBtxAAkp3MKLy2aGYCcqPjy9JrShB6IuPD3GNCME0TwDJPCZkCRaGBm'
    + 'RufHxKYkkiMt/FMcQR0xwOKD0D6r4FjFDPogEjqNshctxwcSao+AqgBBvIPKCAA1RFAJIaEGYGYlYG7OYTAaYcYI6/xiDDIAim'
    + 'kQDQTD5zIM2HZLAhiM+E8CcXEPMzIvwLUsqPJC8IlYcBWXR3xhfkZ+aVpBYBGTmJmXkM8cWpOWnxBUX5SalAdn5uajww/lKL8h'
    + 'JzICGfU5JbYAgmDUDaAR/5UJZIAgAA',
  'linked': 'H4sIAAAAAAACA+2cTWgTQRTH3+4mZqWxfrUQ8aPrt4LSqggVckiw0aix1VqlKDhNm20TmmxiPjRawYAWPw8GvXnyA0TQi0awoJ'
    + 'KLXyhIBBU8SA9FEKsi9FDFNs7sTps0Vlr1+n7wdua/M/Oy772Z4+Tlj8/DVgABKCK1aawjAXSDwnowh5qbGiE7nJtde12NDfAb'
    + 'AkwM81MrMD9NruamcdY7ShZwbeYm8deExNVkvDCt1J9DMvzdL9JisV8TpIolIW2xeDSgdfzB30/uz1qkixFLPpuQhHYooPlIQG'
    + 'sPj+NPNhn+7DMKWpwgb0b+PVvqt7nqtjQV8sP8pMSx+RrRQkldFtGhmknUiflJ8rhs1E5RLbPvdALsoG0ZGG0xMrd/oZyawvNb'
    + 'nYhFq4OB1mrf4aCPj8/l3+Hx1FXu3r2m7vL+k93O5V2ptXydEWOZboJeXgCLMBtW0HjZuoGSei2jxlKfdBjtSq5P8fzN57qFxq'
    + 'tMZmNbYWZWIm9SAmTyxyE31CXcGNoIaernYq8E3xUzzKhSpNcLqR7qct6gc9JsvmIy3tP6VhSv6wXIlPO1dO/qc2ZRTeOqoLXV'
    + 'Nc3VRTlZtYse1pnFPmVIvZrq99fKZkg/y+fX04OTY+8BshvGtqlG1mphRfOGVFgaTOi5m8frvoSHtqSwv1ljYmfJDoaNnAM7P5'
    + 'tW+rQV9oNwDhAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAEQRAE+WsEAmawkJCfqEm1LRFXiV/1+tQo'
    + 'bFST3lAkqMZgs9fnWweekDegwc6OqKrGYU8sHg2qGuyLQAu7GyzBCQt9ZKfQxwDrPWW9FxYAMRGPgRYNaPF2iEnQxwb7LXSmbH'
    + 'fb5NFr48zJdMG4r83uIstcj9znL+fazXUl1ye4ruK6n+vlXPdxvZrrF1yv17VxCZ9pBYgeH9FjJUaUZDQFJGJEQCIsHMKjJ+Ok'
    + 'rYQf761Z+gsKFK7j2/h7GrIgg6j/AQAL30+tmc8xAzhbFHH0bwcmwDFazWBA61R9hZHjDZcGr367s6EpXN977dGXpVszA2e+f0'
    + 'hapNZ7d1Ppr5tuHbt5uzn8+GN71vQ2l+sUG5rN+aOZo0e63z046z696vr/jp83b0v7T396sn3w8MMFBz8uflyx6ELPgddXgoma'
    + '58M9n+p/Afy8rlmAQgAA',
};

function decodePinnedFixture(name) {
  assert.ok(Object.hasOwn(fixtures, name), `unknown Mach-O fixture: ${name}`);
  assert.ok(Object.hasOwn(fixtureManifest.fixtures, name), `unpinned Mach-O fixture: ${name}`);
  const { size, sha256 } = fixtureManifest.fixtures[name];
  const bytes = gunzipSync(Buffer.from(fixtures[name], 'base64'), { maxOutputLength: size });
  assert.equal(bytes.length, size, `Mach-O fixture size: ${name}`);
  assert.equal(createHash('sha256').update(bytes).digest('hex'), sha256, `Mach-O fixture hash: ${name}`);
  return bytes;
}

test('REG-MACHO-OBJECT-BRANCH26: pin all compiler-emitted Mach-O fixtures', () => {
  assert.equal(fixtureManifest.schema, 1);
  assert.deepEqual(Object.keys(fixtureManifest.fixtures).sort(), Object.keys(fixtures).sort());
  for (const name of Object.keys(fixtures)) decodePinnedFixture(name);
});

async function runFixture(t, name, adjustFixture = null) {
  const rootDir = await mkdtemp(join(tmpdir(), 'hex-macho-object-'));
  const file = join(rootDir, name);
  const server = createMcpServer({ rootDir });
  t.after(async () => {
    await server.close();
    await rm(rootDir, { recursive: true, force: true });
  });
  const fixture = decodePinnedFixture(name);
  if (adjustFixture) adjustFixture(fixture);
  await writeFile(file, fixture);
  let id = 0;
  const invoke = async (toolName, args = {}) => {
    const response = await server.handleJsonRpc({
      jsonrpc: '2.0', id: ++id, method: 'tools/call',
      params: { name: toolName, arguments: { path: file, ...args } },
    });
    assert.ok(!response.error, JSON.stringify(response.error));
    const { content, isError } = response.result;
    return isError ? { error: content[0].text } : JSON.parse(content[0].text);
  };
  assert.equal((await invoke('open_binary')).arch, 'arm64');
  const session = server.getSession(file);
  assert.ok(session);
  return {
    session,
    invoke,
    decompile: (symbol) => invoke('decompile_function', { name: symbol, style: 'raw' }),
  };
}

test('REG-MACHO-OBJECT-BRANCH26: relocated ARM64 branch immediates do not invent worker function starts', async (t) => {
  const { session, decompile } = await runFixture(t, 't1.o');
  const branchRelocs = session.image.relocations.filter((r) => r.type === 2);
  assert.equal(branchRelocs.length, 6);
  const text = session.image.sections.find((s) => s.name === '__text');
  for (const r of branchRelocs) {
    const offset = Number(text.fileOffset + r.address - text.address);
    const word = new DataView(session.bytes.buffer, session.bytes.byteOffset + offset, 4).getUint32(0, true);
    assert.equal(word & 0x03ffffff, 0, 'link-time placeholder bits remain untouched');
  }
  await decompile('_greet'); // Start the real legacy worker and its wrapped discovery pass.
  assert.deepEqual(Array.from(session.runtime.app.symbols.funcs), [0n, 0x8n, 0x44n]);
});

test('REG-MACHO-OBJECT-BRANCH26: Mach-O decompilation and TU do not publish unrelocated ARM64 control flow', async (t) => {
  const { session, decompile } = await runFixture(t, 't1.o');
  const result = await decompile('_greet');
  assert.equal(result.error, 'Decompilation failed at 0x8: macho-object-relocations-unapplied');
  const { query } = session.runtime;
  const snapshot = await query.snapshot();
  const direct = await query.decompile(snapshot, 0x8n);
  assert.equal(direct.value, null);
  assert.equal(direct.status.completeness, 'unsupported');
  assert.equal(direct.status.reason, 'macho-object-relocations-unapplied');
  const unit = await query.translationUnit(snapshot, [0x8n]);
  assert.equal(unit.value, null);
  assert.equal(unit.status.completeness, 'unsupported');
  assert.equal(unit.status.reason, 'macho-object-relocations-unapplied');
  const add = await decompile('_add3');
  assert.equal(add.completeness, 'complete');
  assert.match(add.code, /\breturn (?:\(uint32_t\))?a1 \+ 3;/);
});

test('REG-MACHO-OBJECT-BRANCH26: known first object function wins display identity but ltmp0 remains a raw alias', async (t) => {
  const { session } = await runFixture(t, 't1.o');
  const zero = session.image.functions.find((f) => f.address === 0n);
  assert.equal(zero?.name, '_add3');
  assert.ok(session.image.symbols.some((s) => s.address === 0n && s.name === 'ltmp0'));
});

test('REG-MACHO-OBJECT-BRANCH26: unrelated data relocation and real unrelocated BL-to-self preserve decompilation', async (t) => {
  const { session, decompile } = await runFixture(t, 'controls.o');
  assert.deepEqual(session.image.relocations.map((r) => [r.section, r.symbol]), [['__data', '_some_external_data']]);
  const plain = await decompile('_plain');
  assert.equal(plain.completeness, 'complete');
  assert.match(plain.code, /\breturn (?:\(uint32_t\))?a1 \+ 7;/);
  const recursive = await decompile('_self_probe');
  assert.ok(!recursive.error, recursive.error);
  assert.equal(recursive.name, '_self_probe');
  assert.match(recursive.code, /\bself_probe\(\);/);
  const program = session.runtime.app.programScan;
  assert.deepEqual(Array.from(program.callFrom), [0n]);
  assert.deepEqual(Array.from(program.callTo), [0n]);
});

test('REG-MACHO-OBJECT-BRANCH26: linked sibling of the same ARM64 object still decompiles both arms', async (t) => {
  const { session, invoke, decompile } = await runFixture(t, 'linked');
  assert.equal(session.image.relocations.length, 0);
  const expected = ['_printf', '_puts', '_strlen'];
  const xrefs = () => invoke('get_xrefs', { name:'_greet', direction:'from' });
  assert.deepEqual((await xrefs()).from.map((f) => f.name).sort(), expected);
  const greet = await decompile('_greet');
  assert.deepEqual((await xrefs()).from.map((f) => f.name).sort(), expected);
  assert.equal(greet.completeness, 'complete');
  assert.match(greet.code, /if \(!?\(?a1 == 0\)\)?\s*\{/);
  assert.match(greet.code, /\bstrlen\(a1\)/);
  assert.match(greet.code, /\bprintf\("%lu"/);
  assert.match(greet.code, /\bputs\("no name"\)/);
});

test('REG-MACHO-OBJECT-BRANCH26: cold and warmed MCP call graphs reject relocated call placeholders and keep aliases searchable', async (t) => {
  const { session, invoke, decompile } = await runFixture(t, 't1.o');
  const callees = () => invoke('get_xrefs', { name:'_greet', direction:'from' });
  assert.deepEqual((await callees()).from, []);
  const add3 = await decompile('_add3'); // Unaffected _add3 still warms the worker's ProgramIndex.
  assert.equal(add3.name, '_add3');
  assert.deepEqual((await callees()).from, []);
  assert.equal(session.runtime.app.programScan.callCount, 0);
  assert.equal((await invoke('get_xrefs', { address:'0x18', direction:'to' })).toCount, 0);
  const aliases = await invoke('search_symbols', { query:'ltmp0', kind:'symbol' });
  assert.ok(aliases.matches.some((r) => r.address === '0x0' && r.name === 'ltmp0'));
  const { app, backend } = session.runtime;
  const { id } = app.codeRegion();
  const meta = await backend.call('getScanMeta', { regionId:id });
  assert.equal(meta.hasObjectBranchRelocations, true);
  const zeroBudget = await backend.scanProgram(id, null, { architecture:'arm64', callLimit:0 });
  assert.equal(zeroBudget.callCount, 0);
  assert.equal(zeroBudget.callsCapped, false, 'ignored placeholder edges do not consume call budget');
});

test('REG-MACHO-OBJECT-LOCAL-BL: local nonzero call projection matches independent linked output', async (t) => {
  const object = await runFixture(t, 'local-pos.o');
  const linked = await runFixture(t, 'local-pos-linked');
  const before = new Uint8Array(object.session.bytes);
  const callees = (fixture) => fixture.invoke('get_xrefs', { name:'_greet', direction:'from' });
  assert.deepEqual((await callees(object)).from, [], 'object graph still treats relocation as pending');
  const cold = await object.decompile('_greet');
  const control = await linked.decompile('_greet');
  assert.ok(!cold.error, cold.error);
  assert.ok(!control.error, control.error);
  // The legacy JS mode numbers SSA call temporaries per function/run. The
  // normalized object must preserve the same call, result and argument evidence.
  const stable = (code) => code
    .replace(/\bcall_[0-9]+\b/g, 'call_result')
    .replace(/\b(local_x(?:29|30))_[0-9]+\b/g, '$1');
  assert.equal(stable(cold.code), stable(control.code));
  assert.match(cold.code, /\b_?score\((?:a1|\/\* arguments unknown \*\/)\)/);
  assert.match(cold.code, / \+ 1;/);
  assert.equal(cold.completeness, control.completeness);
  const again = await object.decompile('_greet');
  assert.equal(stable(again.code), stable(cold.code));
  assert.deepEqual((await callees(object)).from, [], 'object projection does not fabricate published xrefs');
  assert.deepEqual((await callees(linked)).from.map((row) => row.name), ['_score']);
  assert.deepEqual(object.session.bytes, before, 'raw input bytes remain immutable');
  const { app, backend, info } = object.session.runtime;
  const relocation = info.slices[0].info.relocations.find((r) => r.type === 2);
  assert.equal(relocation.address, 0x8n);
  assert.equal(relocation.localTarget, 0x18n);
  const raw = await backend.readAt(relocation.address, 4, false);
  assert.deepEqual(Array.from(raw.bytes), [0, 0, 0, 0x94], 'global backend still reads original BL encoding');
  assert.equal(app.patches?.size ?? 0, 0, 'query projection does not mutate user patches');
  const readAt = backend.readAt.bind(backend);
  try {
    // Identical four bytes at an unproven file mapping must not authorize the
    // projection (or expose the already warm projected decompile cache).
    backend.readAt = async (...args) => {
      const read = await readAt(...args);
      return { ...read, fileOffset:read.fileOffset + 4n };
    };
    const wrongMapping = await object.decompile('_greet');
    assert.equal(wrongMapping.error, 'Decompilation failed at 0x0: macho-object-relocations-unapplied');
  } finally {
    delete backend.readAt;
  }
});

test('REG-MACHO-OBJECT-LOCAL-BL: defined external and VA-zero native bridge cases stay unavailable', async (t) => {
  for (const [fixture, localTarget] of [['global-hidden.o', undefined], ['local-zero.o', 0n]]) {
    const { session, decompile } = await runFixture(t, fixture);
    const result = await decompile('_greet');
    assert.equal(result.error, 'Decompilation failed at 0x8: macho-object-relocations-unapplied', fixture);
    const relocation = session.runtime.info.slices[0].info.relocations.find((r) => r.type === 2);
    assert.equal(relocation.symbol, '_score');
    assert.equal(relocation.localTarget, localTarget, fixture);
  }
});

test('REG-MACHO-OBJECT-BRANCH26: explicit relocation assembly preserves unresolved branch and page sites', async (t) => {
  const { session, invoke, decompile } = await runFixture(t, 't1.o');
  const call = (args = {}) => invoke('decompile_function', { name:'_greet', style:'relocations', ...args });
  const xrefs = () => invoke('get_xrefs', { name:'_greet', direction:'from' });
  const before = new Uint8Array(session.bytes);
  assert.deepEqual((await xrefs()).from, []);
  const view = await call();
  assert.ok(!view.error, view.error);
  assert.equal(view.kind, 'relocation-listing');
  assert.equal(view.representation, 'aarch64-disassembly');
  assert.equal(view.completeness, 'partial');
  assert.equal(view.reason, 'macho-object-relocations-unapplied');
  assert.deepEqual(view.extent, { kind:'analysis-window', endAddress:'0x44' });
  assert.equal(view.idaStyleApplied, false);
  assert.equal(view.truncated, false);
  assert.match(view.code, /0x18: bl "_strlen" ; link target, address unresolved/);
  assert.match(view.code, /0x40: b "_puts" ; link target, address unresolved/);
  for (const relocation of view.relocations) {
    assert.equal(relocation.targetAddress, null);
    assert.equal(Object.hasOwn(relocation, 'prototype'), false);
    const type = relocation.records[0].type;
    if (type === 3 || type === 4) {
      const registers = type === 3 ? 'x0, ' : 'x0, x0, ';
      assert.ok(view.code.includes(`${relocation.address}: ${relocation.mnemonic} ${registers}<relocation pending>`));
    }
  }
  const symbolic = view.relocations.filter((r) => r.kind.startsWith('direct-'));
  assert.deepEqual(symbolic.map((r) => [r.kind, r.records[0].symbol, r.records[0].symbolDefinition]), [
    ['direct-call', '_strlen', 'undefined-external'],
    ['direct-call', '_printf', 'undefined-external'],
    ['direct-branch', '_puts', 'undefined-external'],
  ]);
  const short = await call({ maxLines:1 });
  assert.equal(short.returnedLines, 1);
  assert.equal(short.totalLines, view.totalLines);
  assert.equal(short.truncated, true);
  assert.equal(short.code.split('\n').length, 1);
  assert.deepEqual(short.relocations, []);
  assert.match((await decompile('_greet')).error, /macho-object-relocations-unapplied/);
  assert.deepEqual((await xrefs()).from, []);
  assert.deepEqual(session.bytes, before);
  assert.match((await call({ address:'0xc' })).error, /exact-function-start-and-analysis-window-unavailable/);
  assert.match((await call({ name:'_add3' })).error, /no-code-relocations/);
});

test('REG-MACHO-OBJECT-BRANCH26: symbolic calls need undefined nlist slots, not an address or standard prototype', async (t) => {
  const ext = await runFixture(t, 'external.o');
  const inspect = (file, name) => file.invoke('decompile_function', { name, style:'relocations' });
  for (const [name, symbol, kind] of [
    ['_unknown_call_probe', '_compute_extra', 'direct-call'],
    ['_known_call_probe', '_strlen', 'direct-call'],
    ['_branch_only_probe', '_compute_extra', 'direct-branch'],
  ]) {
    const view = await inspect(ext, name);
    assert.ok(!view.error, view.error);
    assert.deepEqual(view.relocations.map((r) => [r.kind, r.targetAddress, r.records[0]]),
      [[kind, null, { type:2, symbol, symbolDefinition:'undefined-external' }]]);
    assert.match((await ext.decompile(name)).error, /macho-object-relocations-unapplied/);
  }
  const buffer = await inspect(ext, '_make_buf');
  assert.ok(!buffer.error, buffer.error);
  assert.deepEqual(buffer.relocations.filter((r) => r.kind === 'direct-call').map((r) => r.records[0].symbol), ['_malloc', '_memcpy']);
  assert.match(buffer.code, /^0x4c: adrp x1, <relocation pending>/m);
  assert.match(buffer.code, /^0x50: add x1, x1, <relocation pending>/m);
  assert.match((await ext.decompile('_make_buf')).error, /macho-object-relocations-unapplied/);
  const staticObject = await runFixture(t, 'local-pos.o');
  const staticView = await inspect(staticObject, '_greet');
  assert.ok(!staticView.error, staticView.error);
  assert.deepEqual(staticView.relocations.map((r) => [r.targetAddress, r.records[0].symbol, r.records[0].symbolDefinition]),
    [[null, '_score', 'defined-in-object']]);
  const linked = await runFixture(t, 'local-pos-linked');
  assert.match((await inspect(linked, '_greet')).error, /requires-unlinked-little-endian-arm64-macho/);
  assert.ok(!(await linked.decompile('_greet')).error);
});

test('REG-MACHO-OBJECT-BRANCH26: mismatched page forms stay opaque and expose no placeholder address', async (t) => {
  const { invoke } = await runFixture(t, 'external.o', (bytes) => {
    const word = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    // Pinned compiler fixture: replace ADRP with plain ADR and set the
    // LSL #12 bit in the following ADD, retaining their nlist relocations.
    const textOffset = 488;
    assert.equal(word.getUint32(textOffset + 0x4c, true), 0x90000001);
    assert.equal(word.getUint32(textOffset + 0x50, true), 0x91000021);
    word.setUint32(textOffset + 0x4c, 0x10000001, true);
    word.setUint32(textOffset + 0x50, 0x91400021, true);
  });
  const view = await invoke('decompile_function', { name:'_make_buf', style:'relocations' });
  assert.ok(!view.error, view.error);
  assert.equal(view.completeness, 'partial');
  const symbolic = await invoke('decompile_function', { name:'_make_buf', style:'ida' });
  assert.match(symbolic.error, /macho-object-relocations-unapplied/);
  assert.match(view.code, /^0x4c: adr <relocation pending>/m);
  assert.match(view.code, /^0x50: add <relocation pending>/m);
  for (const row of view.relocations) assert.equal(row.targetAddress, null);
});

test('REG-MACHO-OBJECT-BRANCH26: page registers follow encoding and a provisional MOV is still ADD', async (t) => {
  const textOffset = 488;
  for (const probe of [
    { adrp:0x90000017, add:0x910002f1, text:['adrp x23, ', 'add x17, x23, '] },
    { adrp:0x9000001f, add:0x910003ff, text:['adrp xzr, ', 'add sp, sp, '] },
  ]) {
    const { invoke } = await runFixture(t, 'external.o', (bytes) => {
      const word = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      assert.equal(word.getUint32(textOffset + 0x4c, true), 0x90000001);
      assert.equal(word.getUint32(textOffset + 0x50, true), 0x91000021);
      word.setUint32(textOffset + 0x4c, probe.adrp, true);
      word.setUint32(textOffset + 0x50, probe.add, true);
    });
    const view = await invoke('decompile_function', { name:'_make_buf', style:'relocations' });
    assert.ok(!view.error, view.error);
    assert.ok(view.code.includes(`0x4c: ${probe.text[0]}<relocation pending>`));
    assert.ok(view.code.includes(`0x50: ${probe.text[1]}<relocation pending>`));
    const pageOff = view.relocations.find((r) => r.address === '0x50');
    assert.equal(pageOff?.targetAddress, null);
    assert.equal(pageOff?.mnemonic, 'add');
  }
});

test('REG-OBJECT-DISPLAY: import names are symbolic and never change raw bytes or raw eligibility', async t => {
  const ext = await runFixture(t, 'external.o');
  const before = Buffer.from(ext.session.bytes);
  const view = await ext.invoke('decompile_function', { name:'_known_call_probe', style:'ida' });
  assert.ok(!view.error, view.error);
  assert.equal(view.representation, 'symbolic-pseudocode');
  assert.equal(view.completeness, 'partial');
  assert.match(view.code, /strlen\(/);
  assert.doesNotMatch(view.code, /sub_[\da-f]+|0x40000/i);
  assert.match((await ext.decompile('_known_call_probe')).error, /macho-object-relocations-unapplied/);
  assert.deepEqual(Buffer.from(ext.session.bytes), before);
  const copy = await ext.invoke('decompile_function', { name:'_make_buf', style:'ida', includeCallSites:true });
  assert.ok(!copy.error, copy.error);
  assert.equal(copy.representation, 'symbolic-pseudocode');
  assert.deepEqual(copy.callSites.map(s => s.symbol).sort(), ['_malloc', '_memcpy']);
  assert.ok(copy.callSites.every(s => /^0x[0-9a-f]+$/.test(s.address) && !('target' in s)));
  assert.match(copy.code, /malloc\(/);
  assert.match(copy.code, /memcpy\(/);
  const branch = await ext.invoke('decompile_function', { name:'_branch_only_probe', style:'ida' });
  assert.match(branch.error, /macho-object-relocations-unapplied/);
});

test('REG-MACHO-IMPORT-MARKER: symbolic imports preserve _score_at_ab_x without leaking the relocation token', async t => {
  const ext = await runFixture(t, 'external.o', bytes => {
    const offset = bytes.indexOf('_compute_extra\0');
    assert.ok(offset >= 0);
    assert.equal(bytes.write('_score_at_ab_x',offset),'_compute_extra'.length);
  });
  const name = '_unknown_call_probe';
  const view = await ext.invoke('decompile_function', {name,style:'ida',includeCallSites:true});
  assert.ok(!view.error,view.error);
  assert.equal(view.representation,'symbolic-pseudocode');
  assert.equal(view.completeness,'partial');
  assert.match(view.code,/\b_*score_at_ab_x\(/);
  assert.doesNotMatch(view.code,/alias_at_|40000[0-9a-f]{2}/i);
  assert.deepEqual(view.callSites.map(s => s.symbol),['_score_at_ab_x']);
  const {query} = ext.session.runtime;
  const address = ext.session.image.functions.find(f => f.name === name).address;
  const unit = await query.translationUnit(await query.snapshot(),[address],{allowLinkedStorageDisplay:true});
  assert.equal(unit.value,null);
  assert.equal(unit.status.reason,'macho-object-relocations-unapplied');
});

test('REG-MACHO-OBJECT-BRANCH26: a missing relocation table cannot prove any local BL', async (t) => {
  for (const remaining of [0, 1]) {
    const { session, decompile } = await runFixture(t, 't1.o', bytes => {
      // mach_header_64, LC_SEGMENT_64, first section_64 (__text).
      const text = 32 + 72;
      assert.equal(bytes.toString('ascii', text, text + 6), '__text');
      bytes.writeUInt32LE(bytes.length - 8 * remaining, text + 56);
    });
    assert.match((await decompile('_greet')).error, /macho-object-relocations-unapplied/);
    assert.equal(session.runtime.app.currentSlice().info.objectRelocationsComplete, false);
    assert.deepEqual(Array.from(session.runtime.app.symbols.funcs), [0n, 0x8n, 0x44n]);
  }
});
