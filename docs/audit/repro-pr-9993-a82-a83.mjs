// node docs/audit/repro-pr-9993-a82-a83.mjs [checkout root]
// Standalone, local C++17 + Node. Match *labels only*: no actual functions
// named by these records are looked up in a program, loaded or called.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = process.argv[2] ? resolve(process.argv[2]) : fileURLToPath(new URL('../../', import.meta.url));
const { knownCallSignature } = await import(pathToFileURL(join(root, 'js/decompiler/call-prototypes.js')));
const returns = [null, 'void', 'int', 'long', 'size', 'ptr', 'double', 'float', 'uint', 'uint64'];
const params = [null, 'int', 'long', 'size', 'ptr', 'double', 'float', 'uint', 'uint64', 'char'];
const prefixes = ['', '_', '___', 'j_', 'imp__', '__imp___j__', 'j_imp__j_', 'imp.', 'imp___stubs__'];
const suffixes = ['', '@ver2', '$scope', '@@2.0', '(int)', '()  '];

// A82 retained a one-argument display but lacked the following concrete types.
// A83 supplies the single pointer parameter and the displayed return type.
const refinements = new Map([['objc_loadWeak', 'ptr'], ['objc_release', 'void'], ['objc_retain', 'ptr']]);
const quoted = values => values.map(v => JSON.stringify(v)).join(', ');
const program = String.raw`
#include "decompiler/known_call_sigs_table.hpp"
#include <cassert>
#include <cstdio>
#include <cstring>
#include <string>
using namespace hex_known_sigs;
int main() {
  static_assert(kSigCount == sizeof(kSigs) / sizeof(kSigs[0]));
  const char* prefixes[] = {${quoted(prefixes)}};
  const char* suffixes[] = {${quoted(suffixes)}};
  for (unsigned i = 0; i < kSigCount; ++i) {
    const auto& sig = kSigs[i];
    assert(!i || std::strcmp(kSigs[i-1].name, sig.name) < 0);
    assert(sig.name_len == std::strlen(sig.name));
    assert(lookup_exact(sig.name, sig.name_len) == &sig);
    std::printf("%s %u %u %u %u", sig.name, sig.name_len, sig.ret, sig.flags, sig.param_count);
    for (auto type : sig.params) std::printf(" %u", type);
    std::putchar('\n');
    for (auto prefix : prefixes) for (auto suffix : suffixes) {
      const std::string query = std::string(prefix) + sig.name + suffix;
      assert(lookup(query.data(), query.size()) == &sig);
      const auto near = std::string(prefix) + sig.name + "Panel" + suffix;
      assert(!lookup(near.data(), near.size()));
    }
  }
}
`;

const scratch = mkdtempSync(join(tmpdir(), 'pr9993-labels-'));
try {
  const exe = join(scratch, 'check');
  execFileSync(process.env.CXX || 'c++', ['-std=c++17', '-I', join(root, 'cpp/src'), '-x', 'c++', '-', '-o', exe],
    { input: program, timeout: 60000 });
  const lines = execFileSync(exe, { encoding: 'utf8', timeout: 10000 }).trim().split('\n');
  assert.equal(lines.length, 568);
  for (const line of lines) {
    const [name, ...fields] = line.split(' ');
    const js = knownCallSignature(name);
    assert.equal(js?.name, name);
    const flags = Number(js.variadic) + 2 * Number(js.paramTypes != null);
    assert.deepEqual(fields.map(Number), [
      Buffer.byteLength(name), returns.indexOf(js.retType), flags, js.arity,
      ...Array.from({ length: 8 }, (_, i) => params.indexOf(js.paramTypes?.[i] ?? null)),
    ], name);
    if (refinements.has(name)) {
      assert.deepEqual([js.arity, js.retType, js.paramTypes], [1, refinements.get(name), ['ptr']]);
      refinements.delete(name);
    }
    for (const prefix of prefixes) for (const suffix of suffixes) {
      assert.deepEqual(knownCallSignature(prefix + name + suffix), js);
      assert.equal(knownCallSignature(prefix + name + 'Panel' + suffix), null);
    }
  }
  assert.equal(refinements.size, 0);
  const cases = lines.length * prefixes.length * suffixes.length;
  console.log('A82/A83: %d rows, %d spellings, %d distinct-name controls, 3 type refinements', lines.length, cases, cases);
} finally {
  rmSync(scratch, { recursive: true, force: true });
}

