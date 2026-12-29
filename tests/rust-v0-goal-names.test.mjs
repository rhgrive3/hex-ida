/*
 * REG-RUST-V0-NAME and REG-EMBEDDED-LIBRARY.
 *
 * Automatic analysis of cryptography's _rust.abi3.so (ELF arm64) reported a
 * "likely" defence value in pyo3's PyGetSetDef collector and used the crate
 * hash 8xXCd10qIOL as cooldown evidence ("Cd"). OpenSSL's QUIC encryption
 * level was a "likely" player level. Games link the same libraries.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { GOALS, goalFromPreset, matchField, matchName, matchText, numericSymbolRole } from '../js/goals.js';
import { prettyName, rustV0Callable } from '../js/rtti.js';
import { matchPresets } from '../js/analysis/auto-rank-presets.js';
import { selectorMaskBatch } from '../js/analysis/auto-rank-text.js';
import { autoPresetFieldMatches, autoPresetTextMatches, rankCandidates, rankDictionary } from '../js/rank.js';
import { autoLocationSeeds } from '../js/analysis/auto-function-wasm.js';
import { vendorConflicts, vendorOf, vendorOwnsState } from '../js/vendors.js';

function mode(engine, fn) {
  const before = globalThis.HEX_ENGINE;
  try {
    globalThis.HEX_ENGINE = engine;
    return fn();
  } finally {
    if (before === undefined) delete globalThis.HEX_ENGINE;
    else globalThis.HEX_ENGINE = before;
  }
}

const CLONE = '_RNvXsz_NtCs8xXCd10qIOL_17cryptography_x5096commonNtB5_19AlgorithmParametersNtNtCs25zxrg8kZAJ_4core5clone5Clone5clone';
const GET_SET_DEF = '_RNvXNtNtCsjrVUpNcU0Zh_5alloc3vec21spec_from_iter_nestedINtB4_3VecNtNtCs80kNXpOKY49_8pyo3_ffi11descrobject11PyGetSetDefEINtB2_18SpecFromIterNestedB11_INtNtNtNtCs25zxrg8kZAJ_4core4iter8adapters3map3MapINtNtNtNtCsjPaSTdtKURI_3std11collections4hash3map4IterRNtNtNtB2w_3ffi5c_str4CStrNtNtNtCsjkwXswovY79_4pyo37pyclass18create_type_object16GetSetDefBuilderENCNvMB4v_NtB4v_13PyTypeBuilder31finalize_methods_and_properties0EE9from_iterB4z_';

// Expected names are those of LLVM's independent rustc-v0 demangler.
const SYMBOLS = [
  [CLONE, 'AlgorithmParameters', 'clone', 'cryptography_x509'],
  [GET_SET_DEF, 'Vec', 'from_iter', 'alloc'],
  ['_RNvNtCsfta3sCcdpqB_17cryptography_rust6fernet21unverified_token_data', 'fernet', 'unverified_token_data', 'cryptography_rust'],
  ['_RINvCs55waj8VygP0_3pem5parseReECsfta3sCcdpqB_17cryptography_rust', 'pem', 'parse', 'pem'],
  ['_RINvMNtCs25zxrg8kZAJ_4core3stre12trim_matchesNvMNtNtB5_4char7methodsc13is_whitespaceECs55waj8VygP0_3pem', '', 'trim_matches', 'core'],
  ['_RNvMNtCs123_4game6playerNtB2_6Player8add_coin', 'Player', 'add_coin', 'game'],
  ['__RNvMNtCs123_4game6playerNtB2_6Player8add_coin.llvm.42', 'Player', 'add_coin', 'game'],
];

test('REG-RUST-V0-NAME: a complete v0 symbol yields its callable, enclosing type and crate', () => {
  for (const [name, owner, leaf, root] of SYMBOLS) {
    const { special, ...parts } = rustV0Callable(name);
    assert.deepEqual(parts, { leaf, owner, root }, name);
    assert.equal(special, '');
    assert.equal(prettyName(name), (owner ? owner + '::' : '') + leaf);
  }
  assert.equal(prettyName('_RNCNvCs1_4game4tick0B3_'), 'game::tick::{closure}');
  // Truncation never leaves a half-read name.
  for (let n = 2; n < CLONE.length; ++n) assert.equal(rustV0Callable(CLONE.slice(0, n)), null, String(n));
  for (const name of ['_RewardCoin', '__RewardCoin', '_RC4_set_key', '_RNG_next', '_RunLevel', '_R', '', null,
    '_RNvB_4game', '_RNvNvB2_1a1b', '_RNvC4game99x']) assert.equal(rustV0Callable(name), null, String(name));
});

test('REG-RUST-V0-NAME: goals read the words of a Rust symbol in the engine and in manual JS', () => {
  const names = [...SYMBOLS.map(row => row[0]), '_RewardCoin', '_RunLevel', '__ZN6Player7addCoinEi'];
  const expected = new Map([
    ['_RNvMNtCs123_4game6playerNtB2_6Player8add_coin', ['money']],
    ['__RNvMNtCs123_4game6playerNtB2_6Player8add_coin.llvm.42', ['money']],
    [CLONE, []],
    [GET_SET_DEF, []],
  ]);
  const native = mode('wasm', () => matchPresets(rankDictionary(), names, 1));
  const masks = mode('wasm', () => selectorMaskBatch(rankDictionary(), names));
  const fields = mode('wasm', () => autoPresetFieldMatches(names));
  for (const [i, name] of names.entries()) {
    const manual = GOALS.map(g => goalFromPreset(g.id)).filter(g => matchName(g, name)).map(g => g.id);
    const automatic = GOALS.filter(g => native.get(g.id).has(i)).map(g => g.id);
    assert.deepEqual(automatic, manual, name);
    assert.deepEqual(GOALS.filter((g, j) => masks[i] & 1 << j).map(g => g.id), manual, name);
    for (const { id } of GOALS) assert.equal(!!matchField(goalFromPreset(id), name), fields.get(id).has(i), id + ' / ' + name);
    if (expected.has(name)) assert.deepEqual(manual, expected.get(name), name);
    for (const { id } of GOALS) {
      const hit = native.get(id).get(i);
      if (hit) assert.equal(['non-value', 'neutral', 'value'][hit.flags & 3], numericSymbolRole(goalFromPreset(id), name), id + ' / ' + name);
    }
  }
  // Ordinary names that merely begin with _R keep their matches.
  assert.ok(matchName(goalFromPreset('money'), '_RewardCoin'));
  assert.ok(matchName(goalFromPreset('level'), '_RunLevel'));
  const cooldown = goalFromPreset('cooldown');
  assert.equal(matchText(cooldown, CLONE), null);
  assert.equal(matchField(cooldown, CLONE), null);
  const label = mode('wasm', () => autoPresetTextMatches(SYMBOLS.map(row => row[0])));
  assert.ok(GOALS.every(g => !label.get(g.id).size), 'a mangled symbol is not a label');
});

function rank(id, names, autoWasm) {
  const addrs = names.map((_, i) => 0x1000n + BigInt(i) * 16n);
  const symbols = { addrs, names, symbolCount:names.length, functionCount:names.length,
    functionStartAt:a => a, nameAt:a => names[addrs.indexOf(a)], renames:new Map() };
  const program = { functionsReferencing:() => [], functionRange:start => ({ start, end:start + 16n }),
    calleesOf:() => [], callersOf:() => [], callCountOf:() => 1,
    statsOf:() => ({ total:8, numeric:1, load:1, store:1, cmp:1, covered:true }) };
  return mode('auto', () => rankCandidates({ goal:goalFromPreset(id), strings:[], symbols, program, autoWasm, limit:12 }))
    .candidates.map(c => names[addrs.indexOf(c.addr)]);
}

test('REG-EMBEDDED-LIBRARY: a game function outranks the internals of a linked library', () => {
  const library = ['ossl_qrl_enc_level_set_key_update', 'ZSTD_compressionLevel_set', 'mbedtls_level_set'];
  for (const autoWasm of [false, true]) {
    assert.equal(rank('level', [...library, 'player_level_set'], autoWasm)[0], 'player_level_set');
    assert.deepEqual(rank('cooldown', [CLONE, 'updateCooldown'], autoWasm), ['updateCooldown']);
  }
  for (const [name, vendor] of [
    ['ossl_qrl_enc_level_set_key_update', 'OpenSSL'], ['_ssl3_write_bytes', 'OpenSSL'],
    ['ZSTD_litLengthPrice.constprop.1.isra.0', 'Zstandard'], ['FSE_writeNCount', 'Zstandard'],
    ['LZ4_compress_default', 'LZ4'], ['_mbedtls_ssl_read', 'Mbed TLS'],
  ]) {
    const hit = vendorOf(name);
    assert.equal(hit?.vendor, vendor, name);
    assert.equal(vendorConflicts('level', hit), true, name);
    // The library is still the right answer for its own subject.
    for (const id of ['network', 'crypto', 'save']) assert.equal(vendorConflicts(id, hit), false, name);
  }
  // Similar application names stay application code.
  for (const name of ['huf_attack', 'FSEManager', 'LZ4Player', 'OsslLevel', 'player_ossl_level', 'i2dLevel']) {
    assert.equal(vendorOf(name), null, name);
  }
});

test('REG-LIBRARY-STATE: a value stored by a known library is not the state of the application', () => {
  const kinds = [null, 'library', 'engine', 'runtime', 'crypto', 'ads', 'purchase', 'system'];
  const ranked = kinds.flatMap((kind, i) => ['high', 'low'].map((confidence, j) =>
    ({ addr:BigInt(i * 2 + j), vendor:kind ? { kind, confidence } : null })));
  for (const { id } of GOALS) {
    const goal = goalFromPreset(id);
    const expected = ranked.filter(c => !vendorOwnsState(id, c.vendor)).slice(0, 8);
    assert.deepEqual(mode('auto', () => autoLocationSeeds(goal, ranked)), expected, id);
    assert.ok(expected.some(c => !c.vendor), id);
    assert.ok(!expected.some(c => c.vendor?.kind === 'library' && c.vendor.confidence === 'high'), id);
  }
  const quic = { addr:1n, vendor:vendorOf('ossl_quic_handle_frames') }, app = { addr:2n, vendor:vendorOf('refreshLoginToken') };
  assert.deepEqual(mode('auto', () => autoLocationSeeds(goalFromPreset('login'), [quic, app])), [app]);
});
