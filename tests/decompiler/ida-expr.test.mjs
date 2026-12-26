import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { __test, tidyExpressions } from '../../js/decompiler/ida-expr.js';

function runTidy({ sig = 'int f(int a, int b)', params = [], decls = [], stmts = [], ret = 'int', globalTypes = null }) {
  const sigRec = { kind: 'sig', code: sig, indent: 0 };
  const declRecs = decls.map((d) => (typeof d === 'string' ? { kind: 'decl', code: d, indent: 1 } : { kind: 'decl', indent: 1, ...d }));
  const stmtRecs = stmts.map((s) => (typeof s === 'string' ? { kind: 'stmt', code: s, indent: 1 } : { kind: 'stmt', indent: 1, ...s }));
  const recs = [...declRecs, ...stmtRecs];
  const paramMap = new Map(params);
  tidyExpressions({ recs, declRecs, params: paramMap, ret, sigRec, globalTypes });
  return {
    sig: sigRec.code,
    decls: declRecs.filter((r) => !r.removed).map((r) => r.code),
    stmts: stmtRecs.filter((r) => !r.removed).map((r) => r.code),
  };
}

// #9993 A34. The default engine can bypass the JavaScript display parser.
async function checkTextJS(fn) {
  const saved = globalThis.HEX_ENGINE;
  const hadEngine = Object.hasOwn(globalThis, 'HEX_ENGINE');
  try {
    globalThis.HEX_ENGINE = 'js';
    await fn();
  } finally {
    if (hadEngine) globalThis.HEX_ENGINE = saved;
    else delete globalThis.HEX_ENGINE;
  }
}

test('JS display ignores trailing separators but keeps every quoted character', () => checkTextJS(async () => {
  const { __test: expr } = await import('../../js/decompiler/ida-expr.js');
  const render = (text) => expr.print(expr.parseExpr(text, () => true));
  const spaces = ' \t\v\f\u00A0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF';
  for (const ws of spaces) {
    const label = '"東京' + ws + '大阪"';
    const source = 'label(' + label + ',name' + ws + '+2)' + ws + ' ';
    const expected = 'label(' + label + ', name + 2)';
    assert.equal(render(source), expected);
    assert.deepEqual(runTidy({ stmts: [source + ';'] }).stmts, [expected + ';']);
  }
  for (const text of ['name +\u3000', 'name\u200B', '"A\\\u2028B"', '"A\\\u2029B"']) {
    assert.throws(() => render(text));
  }
}));

test('#9993 B7 normal quoted Japanese tokens retain their spaces in the native lexer', async () => {
  await checkTextJS(() => {
    const label = '"東京\u00a0大阪\u3000駅"';
    const render = (text) => __test.print(__test.parseExpr(text, () => true));
    assert.equal(render('label(' + label + ',name\u3000+2)'), 'label(' + label + ', name + 2)');
    assert.deepEqual(__test.parseType('unsigned\u3000int'), { k: 'int', w: 32, s: false });
    assert.throws(() => render('"東京\\\u2028大阪"'));
  });

  const candidates = [...new Set([process.env.CLANGXX, process.env.CXX, 'clang++', 'g++'].filter(Boolean))];
  const failures = [];
  const cxx = candidates.find(cc => {
    const probe = spawnSync(cc, ['--version'], { encoding: 'utf8' });
    if (probe.status === 0) return true;
    failures.push(cc + ': ' + (probe.error?.message ?? (probe.stderr?.trim() || 'exit ' + probe.status)));
    return false;
  });
  assert.ok(cxx, 'C++20 compiler required for the native quoted-label fixture: ' + failures.join('; '));
  const root = fileURLToPath(new URL('../..', import.meta.url));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hex-quoted-label-'));
  try {
    const harness = path.join(dir, 'label.cpp');
    const binary = path.join(dir, 'label');
    fs.writeFileSync(harness, String.raw`
#include "hex_ida_expr.hpp"
#include <cassert>
#include <string>
#include <string_view>

int main() {
  HexExprToken tokens[24]{};
  const std::string label = "\"東京\u00a0大阪\u3000駅\"";
  const std::string expression = "label(" + label + ",name + 2)";
  const auto count = hex_expr_tokenize(expression.data(), expression.size(), tokens, 24);
  assert(count > 0);
  int strings = 0;
  for (int i = 0; i < count; ++i) {
    const auto& tok = tokens[i];
    if (tok.kind == HEX_EXPR_TOK_STR) {
      assert(std::string_view(expression.data() + tok.off, tok.len) == label);
      ++strings;
    }
  }
  assert(strings == 1);

  const std::string separator = "name\u3000+2";
  assert(hex_expr_tokenize(separator.data(), separator.size(), tokens, 24) == -HEX_ERR_INVALID_ARG);
  const std::string type = "unsigned\u3000int";
  HexExprTypeOut type_out{};
  char type_name[24]{};
  assert(hex_expr_parse_type(type.data(), type.size(), type_name, sizeof(type_name), &type_out) == -HEX_ERR_INVALID_ARG);
  const std::string escaped = "\"東京\\\u2028大阪\"";
  assert(hex_expr_tokenize(escaped.data(), escaped.size(), tokens, 24) == HEX_EXPR_ERR_PARSE);
}
`);
    execFileSync(cxx, [
      '-std=c++20', '-O0', '-I' + path.join(root, 'cpp/include'), harness,
      path.join(root, 'cpp/src/decompiler/ida_expr_wasm.cpp'), '-o', binary,
    ], { stdio: 'pipe' });
    execFileSync(binary, [], { stdio: 'pipe' });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('JS display recognizes statement shapes containing Unicode separators', () => checkTextJS(() => {
  for (const ws of [' ', '\u3000', '\u2028', '\u2029']) {
    const term = 'name' + ws + '+2';
    const stmts = ['return (' + term + ');', 'case 2: return ' + term + ';',
      'if (' + term + ') {', 'while (' + term + ') {', '} while (' + term + ');', 'switch (' + term + ') {'];
    const expected = ['return name + 2;', 'case 2: return name + 2;',
      'if (name + 2) {', 'while (name + 2) {', '} while (name + 2);', 'switch (name + 2) {'];
    for (const [i, stmt] of stmts.entries()) {
      assert.deepEqual(runTidy({ stmts: [stmt] }).stmts, [expected[i]]);
    }
  }
}));

test('JS display treats dollars in quoted initializers as literal text', () => checkTextJS(() => {
  for (const ws of [' ', '\u3000', '\u2028', '\u2029']) {
    const label = '"東京' + ws + '$& $$ 大阪"';
    const out = runTidy({
      sig: 'int f(int name)', params: [['name', 'int']],
      decls: ['unsigned long long other = (unsigned int)label(' + label + ',name+2);'],
      stmts: ['return (unsigned int)other;'],
    });
    assert.deepEqual(out.decls, ['unsigned int other = label(' + label + ', name + 2);']);
    assert.deepEqual(out.stmts, ['return other;']);
  }
}));

test('JS display preserves quoted text when reprinting an initializer after a local is split', () => checkTextJS(() => {
  const label = '"東京　$&大阪"';
  const recs = ['unsigned long long num = 1;', 'num = name;',
    'int other = label(' + label + ', (unsigned char)num);', 'return other;']
    .map((code, i) => ({ kind: i % 2 ? 'stmt' : 'decl', code, indent: 1 }));
  tidyExpressions({
    sigRec: { kind: 'sig', code: 'int f(int name)', indent: 0 }, ret: 'int',
    recs, declRecs: [recs[0], recs[2]], params: new Map([['name', 'int']]),
  });
  const split = /^(\w+) = name;$/.exec(recs[1].code)?.[1];
  assert.ok(split && split !== 'num');
  assert.equal(recs[2].code, 'int other = label(' + label + ', (unsigned char)' + split + ');');
}));

test('JS display formats Japanese labels equally in text and source lines', () => checkTextJS(async () => {
  const { idaStyleText, idaStyleLines } = await import('../../js/decompiler/ida-style.js');
  for (const ws of [' ', '\u3000', '\u2028', '\u2029']) {
    const label = '"東京　大阪"';
    const decl = 'int other = label(' + label + ',name' + ws + '+2)' + ws + ';';
    const expected = 'int other = label(' + label + ', name + 2);';
    const lines = ['int f(int name)', '{', decl, 'return other;', '}'].map((text, row) => ({
      text, row, kind: ['sig', 'ctrl', 'decl', 'stmt', 'ctrl'][row], indent: row === 2 || row === 3 ? 1 : 0,
    }));
    const source = lines.map((line) => '    '.repeat(line.indent) + line.text).join('\n');
    assert.equal(idaStyleText(source).code.split('\n')[2], '    ' + expected);
    const output = idaStyleLines(lines);
    assert.equal(output.applied, true);
    assert.equal(output.lines.find((line) => line.row === 2)?.text, expected);
  }
}));

test('JS display separates comma declarations with Unicode whitespace but keeps the label contents', () => checkTextJS(async () => {
  const { idaStyleText } = await import('../../js/decompiler/ida-style.js');
  for (const ws of [' ', '\u3000', '\u2028', '\u2029']) {
    const lhs = '"東京' + ws + '大阪"', rhs = '"京都' + ws + '福岡"';
    const arg = ',name' + ws + '+2' + ws + ')';
    const decl = 'int other = label(' + lhs + arg + ', more = label(' + rhs + arg + ';';
    const text = idaStyleText(['int f(int name)', '{', '    ' + decl, '    return other + more;', '}'].join('\n'));
    assert.equal(text.applied, true);
    assert.deepEqual(text.code.split('\n').slice(2, 4), [
      '    int other = label(' + lhs + ', name + 2);',
      '    int more = label(' + rhs + ', name + 2);',
    ]);
  }
}));

// #9993: literal table indexes start over on every source line.
const checkMergedLabels = (check) => checkTextJS(async () => {
  const { idaStyleText } = await import('../../js/decompiler/ida-style.js');
  const render = (rows, ret = 'int') => {
    const text = [ret + ' f(int name)', '{', ...rows.map((row) => '    ' + row), '}'].join('\n');
    const out = idaStyleText(text);
    assert.equal(out.applied, true);
    return out.code.split('\n').slice(2, -1).map((row) => row.trim());
  };
  check(render);
});

test('JS merged text keeps all three quoted fields in a conditional', () => checkMergedLabels((render) => {
  for (const ws of [' ', '\u3000', '\u2028', '\u2029']) {
    const yes = '"東京' + ws + '駅"', no = '"大阪' + ws + '駅"';
    const rows = ['if (match("京都",name))', '    return ' + yes + ';', 'return ' + no + ';'];
    assert.deepEqual(render(rows, 'const char *'), ['return match("京都", name) ? ' + yes + ' : ' + no + ';']);
  }
  assert.deepEqual(render(["if (name) return 'A';", "return 'B';"]), ["return name ? 'A' : 'B';"]);
}));

test('JS merged text carries a quoted value to empty and occupied rows', () => checkMergedLabels((render) => {
  const prefix = ['const char * temp;', 'temp = "東京";'];
  assert.deepEqual(render([...prefix, 'return label(temp);']), ['return label("東京");']);
  assert.deepEqual(render([...prefix, 'return pair(temp,"大阪",temp);']), ['return pair("東京", "大阪", "東京");']);
  const two = ['const char * temp;', 'temp = choose("東", "西");', 'return label("駅",temp);'];
  assert.deepEqual(render(two), ['return label("駅", choose("東", "西"));']);
}));

test('JS merged text keeps the literal owner in conditions, loops and indexes', () => checkMergedLabels((render) => {
  const decl = 'const char * temp;', assign = 'temp = "東";';
  const guard = [decl, assign, 'if (check(temp,"西")) {', '    return 1;', '}', 'return 0;'];
  assert.deepEqual(render(guard), ['return check("東", "西") ? 1 : 0;']);
  const loop = [decl, 'do {', '    report(name);', '    ' + assign, '} while (match(temp,"西"));', 'return name;'];
  assert.ok(render(loop).includes('while ( match("東", "西") );'));
  const indexed = ['unsigned long long temp;', "temp = 'Z';", "items[temp] = 'A';", 'return name;'];
  assert.deepEqual(render(indexed), ["items['Z'] = 'A';", 'return name;']);
}));

test('JS merged text rebases literals during the typed follow-up pass', () => checkMergedLabels((render) => {
  const prefix = ['int temp;', 'temp = strcmp("東京", "大阪");'];
  assert.deepEqual(render([...prefix, 'return label("京都",temp);']), ['return label("京都", strcmp("東京", "大阪"));']);
  const guard = [...prefix, "if (temp == 'A') {", '    return 1;', '}', 'return 0;'];
  assert.deepEqual(render(guard), ['return strcmp("東京", "大阪") == \'A\' ? 1 : 0;']);
  const indexed = ['int temp;', "temp = name == 'Z';", "items[temp] = 'A';", 'return name;'];
  assert.deepEqual(render(indexed), ["items[(name == 'Z')] = 'A';", 'return name;']);
}));

test('JS merged text distinguishes original names from local literal indexes', () => checkMergedLabels((render) => {
  const prefix = ['const char * temp;', 'temp = "東京";'];
  assert.deepEqual(render([...prefix, 'return pair(__hexlit0__,__hexlit00__,temp);']),
    ['return pair(__hexlit0__, __hexlit00__, "東京");']);
  assert.deepEqual(render(['const char * temp;', 'temp = __hexlit0__;', 'return pair(temp,"大阪");']),
    ['return pair(__hexlit0__, "大阪");']);
  const first = 'case 0: return pair(__hexlit00__, "東京");';
  const last = 'default: return pair("東京", "東京");';
  const out = render(['switch (name) {', '    ' + first, '    ' + last, '}']);
  assert.ok(out.includes(first) && out.includes(last));
}));

test('JS merged text treats only unquoted LS and PS as inter-token spaces', () => checkMergedLabels((render) => {
  for (const ws of [' ', '\u3000', '\u2028', '\u2029']) {
    const a = '"東' + ws + '京"', b = '"大' + ws + '阪"';
    const rows = ['const char * temp;', 'temp = ' + a + ';'];
    const pair = 'pair(temp,' + ws + b + ')';
    assert.deepEqual(render([...rows, 'return ' + pair + ';']), ['return pair(' + a + ', ' + b + ');']);
    const guard = [...rows, 'if (' + pair + ') {', '    return 1;', '}', 'return 0;'];
    assert.deepEqual(render(guard), ['return pair(' + a + ', ' + b + ') ? 1 : 0;']);
    assert.deepEqual(render(['return' + ws + 'name;']), ['return name;']);
    const tail = ' /* 京' + ws + '都 */ // 上' + ws + '野';
    assert.deepEqual(render(['return label(' + a + ', name + 2);' + tail]),
      ['return label(' + a + ', name + 2);' + tail]);
  }
}));

test('JS quoted notes: carry a single comment when removing an assignment', () => checkMergedLabels((render) => {
  for (const sep of [' ', '\u3000', '\u2028', '\u2029']) {
    const note = ' // 東' + sep + '側';
    const start = ['const char * temp;', 'temp = "東京";' + note];
    assert.deepEqual(render([...start, 'return label(temp,"大阪");']),
      ['return label("東京", "大阪");' + note]);
    assert.deepEqual(render([...start, 'return label(temp,"大阪");' + note]),
      ['return label("東京", "大阪");' + note]);
    const typed = ['int temp;', 'temp = strcmp("東京", "大阪");' + note, 'return label("駅",temp);'];
    assert.deepEqual(render(typed), ['return label("駅", strcmp("東京", "大阪"));' + note]);
  }
}));

test('JS quoted notes: different notes retain their original expressions', () => checkMergedLabels((render) => {
  for (const [ret, decl, assign, use] of [
    ['const char *', 'const char * temp;', '"東京"', 'temp'],
    ['int', 'const char * temp;', '"東京"', 'label(temp)'],
    ['int', 'int temp;', 'strcmp("東京", "大阪")', 'temp'],
    ['int', 'int temp;', 'strcmp("東京", "大阪")', 'label(temp)'],
  ]) {
    const rows = [decl, 'temp = ' + assign + '; // 名前', 'return ' + use + '; // 表示'];
    const out = render(rows, ret);
    assert.ok(out.some((r) => r.endsWith(assign + '; // 名前')), out.join('\n'));
    assert.ok(out.includes(rows[2]), out.join('\n'));
  }
}));

test('JS quoted notes: keep a note on the common return of a branch', () => checkMergedLabels((render) => {
  const rows = ['const char * temp;', 'if (name) {', '    temp = "東京"; // 東',
    '} else {', '    temp = "大阪"; // 西', '}', 'return temp; // 行先'];
  const out = render(rows, 'const char *');
  for (const i of [2, 4, 6]) assert.ok(out.includes(rows[i].trim()), out.join('\n'));
}));

test('JS quoted notes: retain the trailing note in the direct return pass', () => checkMergedLabels((render) => {
  for (const type of ['unsigned int', 'char', 'short']) {
    const rows = [type + ' temp;', 'temp = label("東京"); // 東　側'];
    const folded = render([...rows, 'return temp;']);
    assert.equal(folded.filter((s) => s.includes('// 東　側')).length, 1);
    assert.ok(folded.some((s) => s.includes('"東京"') && s.endsWith('// 東　側')));
    assert.deepEqual(render([...rows, 'return temp; // 東　側']), folded);
    const distinct = render([...rows, 'return temp; // 入口']);
    assert.ok(distinct.includes(rows[1]) && distinct.includes('return temp; // 入口'));
  }
}));

test('JS quoted notes: braced branches own their case notes, not the switch or break', () => checkMergedLabels((render) => {
  const cities = ['東京', '大阪', '京都', '神戸'];
  for (const verb of ['return ', '']) {
    const rows = cities.flatMap((city, i) => [
      (i === 3 ? '} else {' : (i ? '} else if' : 'if') + ' (name == ' + i + ') {') + ' // 枝　' + city,
      '    ' + verb + 'label("' + city + '"); // 式　' + city,
    ]);
    const result = render([...rows, '} // 終了', ...(verb ? [] : ['return name;'])]);
    const expected = cities.flatMap((city, i) => [
      (i === 3 ? 'default:' : 'case ' + i + ':') + ' // 枝　' + city,
      verb + 'label("' + city + '"); // 式　' + city,
    ]);
    assert.deepEqual(result.filter((s) => s.includes('//')), [...expected, '} // 終了']);
    assert.equal(result.filter((s) => s === 'break;').length, verb ? 0 : 4);
  }
}));

test('JS quoted notes: else and closing notes survive removal of an assignment or braces', () => checkMergedLabels((render) => {
  for (const branch of [' // その他', '']) for (const end of [' // 終了', '']) {
    if (!branch && !end) continue;
    for (const assign of [false, true]) {
      const op = assign ? 'temp = ' : 'return ';
      const rows = [...(assign ? ['const char * temp;'] : []), 'if (name) {',
        '    ' + op + '"東京";', '} else {' + branch, '    ' + op + '"大阪";',
        '}' + end, ...(assign ? ['return temp;'] : [])];
      const out = render(rows, 'const char *');
      for (const row of [branch && 'else' + branch, end && '}' + end].filter(Boolean)) {
        assert.ok(out.includes(row), out.join('\n'));
      }
      assert.equal(out.filter((row) => row.includes('//')).length, Number(!!branch) + Number(!!end));
    }
  }
}));

test('JS quoted notes: protect outer notes in nested and inverted branches', () => checkMergedLabels((render) => {
  for (const cond of ['name', 'test("東京")']) {
    const out = render(['if (' + cond + ') {', '    return "甲";',
      '} else { // 他', '    if (check(name)) {', '        return "乙";', '    }',
      '} // 終', 'return "丙";'], 'const char *');
    assert.deepEqual(out.filter((s) => s.includes('//')), ['else // 他', '} // 終']);
  }
  const out = render(['if (name > 0) { // 正', '    if (check(name)) {',
    '        return "甲";', '    } else {', '        return "乙";', '    }',
    '} else { // 非正', '    return "丙";', '}'], 'const char *');
  assert.deepEqual(out.filter((s) => s.includes('//')), ['if ( name > 0 ) // 正', 'else // 非正']);
}));

test('JS quoted notes: a return ternary must not erase any annotated row', () => checkMergedLabels((render) => {
  for (const closed of [false, true]) {
    const body = ['if (temp) {', '    return 1;', ...(closed ? ['} else {', '    return 0;', '}'] : ['}', 'return 0;'])];
    for (let i = 0; i < body.length; i++) {
      const rows = ['int temp;', 'temp = strcmp("東京","大阪"); // 都市',
        ...body.map((s, j) => i === j ? s + ' // 判定' : s)];
      const out = render(rows);
      assert.deepEqual(out.filter((s) => s.includes('//')).map((s) => s.slice(s.indexOf('//'))),
        ['// 都市', '// 判定'], out.join('\n'));
    }
  }
}));

/* ── Rewrites that MUST happen ────────────────────────────────────────────── */

test('removes redundant casts on same-type values, double casts, and outer parens', () => {
  const out = runTidy({
    params: [['arr', 'int *'], ['x', 'unsigned int']],
    decls: ['unsigned __int64 v1 = ((unsigned __int64)(unsigned __int64)arr);'],
    stmts: [
      'x = ((unsigned int)x);',
      'x = ((x + 1));',
      'return (int)(v1 >> 32) + (int)x;',
    ],
  });
  assert.equal(out.decls[0], 'unsigned __int64 v1 = arr;');
  assert.equal(out.stmts[0], '++x;');
});

test('removes sink casts on integer assignments, declarations, returns, and known helper calls', () => {
  const out = runTidy({
    params: [['v12', 'unsigned __int128'], ['v13', 'unsigned __int128']],
    decls: [
      'unsigned __int64 v1;',
      'unsigned int v2;',
      'unsigned int v3 = (unsigned int)v1;',
    ],
    stmts: [
      'v1 = (unsigned __int64)printf(__hexlit0__, 1);',
      'v2 = (unsigned int)vaddvq_u32(vaddq_u32(v12, v13));',
      'return (int)v2;',
    ],
  });
  assert.equal(out.decls[2], 'unsigned int v3 = v1;');
  assert.equal(out.stmts[0], 'v1 = printf(__hexlit0__, 1);');
  assert.equal(out.stmts[1], 'v2 = vaddvq_u32(vaddq_u32(v12, v13));');
  assert.equal(out.stmts[2], 'return v2;');
});

test('removes redundant second cast under usual arithmetic conversions while keeping unsigned ops unsigned', () => {
  const out = runTidy({
    params: [['a', 'int'], ['b', 'int'], ['c', 'int'], ['v1', 'unsigned int'], ['v2', 'unsigned int']],
    decls: ['unsigned __int128 q0;'],
    stmts: [
      'q0 = ((unsigned __int128)0x400000004ULL << 64) | (unsigned __int128)0x400000004ULL;',
      'return (((unsigned int)b + (unsigned int)a) << 1) - c;',
      'return (((unsigned __int64)v2 * (unsigned __int64)(v1 - 2)) >> 1) + v1 - 1;',
    ],
  });
  assert.equal(out.stmts[0], 'q0 = ((unsigned __int128)0x400000004ULL << 64) | 0x400000004ULL;');
  assert.equal(out.stmts[1], 'return (((unsigned int)b + a) << 1) - c;');
  assert.equal(out.stmts[2], 'return ((unsigned __int64)v2 * (v1 - 2) >> 1) + v1 - 1;');
});

test('preserves 64-bit width with LL/ULL multipliers for scale shifts and products', () => {
  const out = runTidy({
    params: [['v1', 'unsigned int'], ['s1', 'int'], ['u64', 'unsigned __int64']],
    decls: ['unsigned __int64 p;', '__int64 q;'],
    stmts: [
      'p = ((unsigned __int64)v1 << 2);',
      'q = (__int64)((unsigned __int64)v1 << 32) >> 30;',
      'q = (__int64)((unsigned __int64)s1 << 32) >> 29;',
      'q = (__int64)(u64 << 32) >> 30;',
      'q = (__int64)s1 * 8;',
      'p = (unsigned __int64)v1 * 8;',
      'return (int)((p + (unsigned __int64)q) >> 32);',
    ],
  });
  assert.deepEqual(out.stmts.slice(0, 6), [
    'p = 4ULL * v1;',
    'q = 4LL * (int)v1;',
    'q = 8LL * s1;',
    'q = 4LL * (int)u64;',
    'q = 8LL * s1;',
    'p = 8ULL * v1;',
  ]);
});

test('simplifies literal casts, helper/variadic fixed args, shift-by-zero, and mask equality', () => {
  const out = runTidy({
    params: [['x', 'int'], ['v2', 'unsigned int']],
    decls: ['double d;', 'unsigned int r;'],
    stmts: [
      'r = (unsigned int)x * 10 + 10;',
      'r = (unsigned int)x - 1;',
      'd = (double)__hex_u32_to_f32((unsigned int)0x7F7FFFFF);',
      '__printf_chk((unsigned int)1, __hexlit0__, 1);',
      'if (((unsigned int)x & 1) == 0) {',
      'if (((unsigned __int64)v2 & 1) != 0) {',
      'r = (v2 >> 0) + 1;',
    ],
  });
  assert.deepEqual(out.stmts, [
    'r = x * 10u + 10;',
    'r = x - 1u;',
    'd = __hex_u32_to_f32(0x7F7FFFFF);',
    '__printf_chk(1, __hexlit0__, 1);',
    'if ((x & 1) == 0) {',
    'if ((v2 & 1) != 0) {',
    'r = v2 + 1;',
  ]);
});

test('strips widening cast on switch when all case labels fit in inner type range', () => {
  const out = runTidy({
    params: [['v2', 'unsigned int']],
    stmts: [
      { code: 'switch ((unsigned __int64)v2) {', indent: 1 },
      { code: 'case 0: goto loc_1;', indent: 2 },
      { code: 'case 40: goto loc_2;', indent: 2 },
      { code: 'default: goto loc_3;', indent: 2 },
      { code: '}', indent: 1 },
    ],
  });
  assert.equal(out.stmts[0], 'switch (v2) {');
});

test('strips integer cast around pointer arithmetic and redundant void* casts on pointer args', () => {
  const out = runTidy({
    params: [['v2', 'const void *']],
    decls: ['unsigned __int8 stack_buf[64] = {0};'],
    stmts: [
      'memmove((void *)(unsigned __int64)(stack_buf + 49), (const void *)v2, 9);',
      'return memcmp((const void *)stack_buf, (const void *)(unsigned __int64)(stack_buf + 16), 12);',
    ],
  });
  assert.equal(out.stmts[0], 'memmove(stack_buf + 49, v2, 9);');
  assert.equal(out.stmts[1], 'return memcmp(stack_buf, stack_buf + 16, 12);');
});

test('narrows 64-bit local when inline block only reads (unsigned int)v or bit-test reads low 32 bits', () => {
  const out = runTidy({
    params: [['n', 'int']],
    decls: [
      'unsigned __int64 v1 = n;',
      'unsigned __int64 v2;',
      'unsigned __int128 q0 = 0;',
    ],
    stmts: [
      'if (((v1 >> 31) & 1) != 0) {',
      'return 0;',
      '}',
      'v2 = (unsigned int)v1;',
      '{ unsigned int __el = (unsigned int)v2; unsigned __int128 __vr = 0; for (int __k = 0; __k < 4; ++__k) __vr |= (unsigned __int128)__el << (__k * 32); q0 = __vr; }',
      'v2 = (unsigned int)(v2 - 1);',
      'return (int)v2;',
    ],
  });
  assert.equal(out.decls[0], 'unsigned int v1 = n;');
  assert.equal(out.decls[1], 'unsigned int v2;');
  assert.ok(out.stmts.includes('--v2;'), `expected --v2; in ${JSON.stringify(out.stmts)}`);
});

/* ── MUST NOT REWRITE (semantic preservation) ─────────────────────────────── */

test('never breaks signed/unsigned comparisons, divisions, or right shifts', () => {
  const out = runTidy({
    sig: 'int f(unsigned int u1, unsigned int u2, int s1)',
    params: [['u1', 'unsigned int'], ['u2', 'unsigned int'], ['s1', 'int']],
    stmts: [
      'if (u1 > 100 || u2 > 100) {',
      'if ((int)u1 < 1) {',
      'if ((int)u1 >= (int)u2) {',
      'if ((unsigned int)s1 < 3) {',
      'return (int)u1 / (int)u2;',
      'return (int)u1 >> 1;',
      'return (unsigned int)s1 >> 1;',
    ],
  });
  assert.deepEqual(out.stmts, [
    'if (u1 > 100 || u2 > 100) {',
    'if ((int)u1 < 1) {',
    'if ((int)u1 >= (int)u2) {',
    'if ((unsigned int)s1 < 3) {',
    'return (int)u1 / (int)u2;',
    'return (int)u1 >> 1;',
    'return (unsigned int)s1 >> 1;',
  ]);
});

test('never drops 32-bit wraparound casts on 64-bit variables or sign-change-then-widen casts', () => {
  const out = runTidy({
    params: [['x', 'unsigned __int64'], ['y', 'int'], ['p', 'unsigned __int64']],
    decls: ['unsigned __int64 v1;'],
    stmts: [
      'v1 = p + 16;',
      'v1 = (unsigned int)(v1 + 1);',
      'v1 = x + (unsigned int)y;',
      'v1 = x + (unsigned int)p;',
      'return (int)(v1 >> 32);',
    ],
  });
  assert.equal(out.decls[0], 'unsigned __int64 v1;');
  assert.equal(out.stmts[1], 'v1 = (unsigned int)(v1 + 1);');
  assert.equal(out.stmts[2], 'v1 = x + (unsigned int)y;');
  assert.equal(out.stmts[3], 'v1 = x + (unsigned int)p;');
});

test('never drops 128-bit shift cast or pointer-to-integer cast or negative-case switch cast', () => {
  const out = runTidy({
    params: [['v1', 'unsigned int']],
    decls: ['unsigned __int128 q0;', 'unsigned __int64 p;'],
    stmts: [
      'q0 = ((unsigned __int128)0x100000001ULL << 64) | (unsigned __int128)0x100000001ULL;',
      'p = (unsigned __int64)malloc(20);',
      { code: 'switch ((unsigned __int64)v1) {', indent: 1 },
      { code: 'case -1: goto loc_1;', indent: 2 },
      { code: 'case 0: goto loc_2;', indent: 2 },
      { code: '}', indent: 1 },
    ],
  });
  assert.match(out.stmts[0], /\(unsigned __int128\)0x100000001ULL << 64/);
  assert.equal(out.stmts[1], 'p = (unsigned __int64)malloc(20);');
  assert.equal(out.stmts[2], 'switch ((unsigned __int64)v1) {');
});

test('never rewrites truncating literal cast to suffix and bails cleanly on unparseable statements', () => {
  const out = runTidy({
    params: [['x', 'unsigned __int64']],
    decls: ['unsigned __int64 v1;'],
    stmts: [
      'v1 = (unsigned int)0x80000000800000ULL;',
      '((void (*)(unsigned __int64))x)(v1);',
    ],
  });
  assert.equal(out.stmts[0], 'v1 = (unsigned int)0x80000000800000ULL;');
  assert.equal(out.stmts[1], '((void (*)(unsigned __int64))x)(v1);');
});

test('infers signed int and __int64 locals when used as signed with no unsigned-dependent ops', () => {
  const out = runTidy({
    params: [['n', 'int'], ['depth', 'int'], ['lim', '__int64']],
    decls: [
      'unsigned __int64 v1 = n;',
      'unsigned int v2 = depth;',
      'unsigned __int64 v3;',
    ],
    stmts: [
      'if ((int)v2 < 1) {',
      'return v1;',
      '}',
      'v2 = v2 + 2;',
      'if ((v1 & 1) == 0) {',
      'v1 = (unsigned int)((int)((int)v1 >= 0 ? v1 : v1 + 1) >> 1);',
      'v1 = (unsigned int)(v1 + 1);',
      '}',
      'v2 -= 2;',
      'v3 = lim;',
      'if ((__int64)v3 > 10) {',
      'v3 = (__int64)v3 - 1;',
      '}',
      'return (int)v1 + (int)v2;',
    ],
  });
  assert.equal(out.decls[0], 'int v1 = n;');
  assert.equal(out.decls[1], 'int v2 = depth;');
  assert.equal(out.decls[2], '__int64 v3;');
  assert.equal(out.stmts[0], 'if (v2 < 1) {');
  assert.equal(out.stmts[5], 'v1 = (v1 >= 0 ? v1 : v1 + 1) >> 1;');
  assert.equal(out.stmts[6], '++v1;');
  assert.equal(out.stmts[10], 'if (v3 > 10) {');
});

test('never promotes unsigned local to signed when unsigned op or zero-extending 64-bit use exists', () => {
  const out = runTidy({
    params: [['x', 'int']],
    decls: [
      'unsigned int v1 = x;',
      'unsigned int v2 = x;',
      'unsigned __int64 wide;',
    ],
    stmts: [
      'if ((int)v1 < 1) {',
      'return 1;',
      '}',
      'if (v1 < 8) {',
      'return 2;',
      '}',
      'if ((int)v2 < 1) {',
      'return 3;',
      '}',
      'wide = v2;',
      'return (int)(wide >> 32);',
    ],
  });
  assert.equal(out.decls[0], 'unsigned int v1 = x;');
  assert.equal(out.decls[1], 'unsigned int v2 = x;');
  assert.equal(out.stmts[0], 'if ((int)v1 < 1) {');
  assert.equal(out.stmts[3], 'if (v1 < 8) {');
  assert.equal(out.stmts[6], 'if ((int)v2 < 1) {');
});

test('strips redundant pointer, global, stack_buf, fits32, zero-offset, and builtin casts safely', () => {
  const out = runTidy({
    params: [['p', 'unsigned __int64'], ['a5', 'int'], ['x', 'unsigned __int64']],
    decls: [
      'unsigned __int8 stack_buf[64] = {0};',
      'unsigned __int64 v1;',
      'unsigned __int64 v2;',
      'unsigned __int64 v3;',
    ],
    stmts: [
      'v1 = (unsigned __int64)&global_13050;',
      'if ((unsigned __int64)&global_13050 == v1) {',
      'puts((const char *)&global_1F20);',
      'free((void *)p);',
      'v2 = (unsigned int)(x & 0xFF);',
      'v3 = *(_DWORD *)((unsigned __int64)stack_buf + 16);',
      'v3 = *(_DWORD *)((unsigned __int64)p + 0);',
      'v3 = __builtin_clzll((unsigned __int64)x);',
      'v1 = (int)0xFFFFFFFF;',
      '}',
      'v2 = (unsigned __int64)&global_13050 - (unsigned __int64)&global_13058;',
      'return a5 > 0 ? (unsigned __int64)(a5 > 1) + 4 : 3;',
    ],
  });
  assert.equal(out.stmts[0], 'v1 = &global_13050;');
  assert.equal(out.stmts[1], 'if (&global_13050 == v1) {');
  assert.equal(out.stmts[2], 'puts(&global_1F20);');
  assert.equal(out.stmts[3], 'free(p);');
  assert.equal(out.stmts[4], 'v2 = x & 0xFF;');
  assert.equal(out.stmts[5], 'v3 = *(_DWORD *)(stack_buf + 16);');
  assert.equal(out.stmts[6], 'v3 = *(_DWORD *)p;');
  assert.equal(out.stmts[7], 'v3 = __builtin_clzll(x);');
  assert.equal(out.stmts[8], 'v1 = -1;');
  assert.equal(out.stmts[10], 'v2 = (unsigned __int64)&global_13050 - (unsigned __int64)&global_13058;');
  assert.equal(out.stmts[11], 'return a5 > 0 ? (a5 > 1) + 4 : 3;');
});

test('parses for loops, narrows mutual copy cycles, and promotes loop vars to signed int', () => {
  const out = runTidy({
    params: [['m', 'int'], ['n', 'int']],
    decls: [
      'unsigned __int64 v1;',
      'unsigned __int64 v2 = 0;',
      'unsigned int v3;',
      'unsigned int v4;',
      'unsigned int v5 = m;',
      'unsigned int v6 = n;',
    ],
    stmts: [
      'for (v3 = 0; (int)v3 < (int)v5; ++v3) {',
      'v1 = v2;',
      'for (v4 = 0; (int)v4 < (int)v6; ++v4) {',
      'v1 = (unsigned int)(v1 + 1);',
      '}',
      'v2 = v1;',
      '}',
      'return v2;',
    ],
  });
  assert.equal(out.decls[0], 'unsigned int v1;');
  assert.equal(out.decls[1], 'unsigned int v2 = 0;');
  assert.equal(out.decls[2], 'int v3;');
  assert.equal(out.decls[3], 'int v4;');
  assert.equal(out.decls[4], 'int v5 = m;');
  assert.equal(out.decls[5], 'int v6 = n;');
  assert.equal(out.stmts[0], 'for (v3 = 0; v3 < v5; ++v3) {');
  assert.equal(out.stmts[2], 'for (v4 = 0; v4 < v6; ++v4) {');
  assert.equal(out.stmts[3], '++v1;');
});

test('narrows fits32 locals passed to printf and with dead initializers, and promotes signed-only params', () => {
  const out = runTidy({
    sig: 'int f(unsigned int a1, unsigned int a2, unsigned __int64 a3)',
    params: [['a1', 'unsigned int'], ['a2', 'unsigned int'], ['a3', 'unsigned __int64']],
    decls: ['unsigned __int64 v2 = a3;'],
    stmts: [
      'v2 = 0;',
      'while ((int)a1 > 0) {',
      'v2 = (unsigned int)(v2 + 1);',
      'if ((unsigned int)v2 == 5) {',
      'v2 = 0xFFFFFFFF;',
      'break;',
      '}',
      'a1 = a1 - 1;',
      '}',
      '__printf_chk(1, __hexlit0__, v2);',
      'return (int)a2 < 0 ? 0 : (int)a2;',
    ],
  });
  assert.equal(out.decls[0], 'unsigned int v2 = a3;');
  assert.match(out.sig, /\bint a1\b/);
  assert.match(out.sig, /\bint a2\b/);
  assert.equal(out.stmts[1], 'while (a1 > 0) {');
  assert.equal(out.stmts[2], '++v2;');
  assert.equal(out.stmts[3], 'if (v2 == 5) {');
  assert.equal(out.stmts[10], 'return a2 < 0 ? 0 : a2;');
});

test('parses function-pointer casts and strips redundant ptr, void*, sub_*, shift, and small-uint casts while protecting float and ptr-sub', () => {
  const out = runTidy({
    params: [
      ['p', 'const int *'],
      ['vp', 'void *'],
      ['buf', 'const char *'],
      ['p1', 'int *'],
      ['p2', 'int *'],
      ['fn', 'unsigned __int64'],
      ['f', 'double'],
      ['c', 'unsigned __int8'],
      ['idx', 'unsigned int'],
    ],
    decls: [
      'unsigned __int8 stack_buf[64] = {0};',
      'unsigned __int64 tid;',
      'int r;',
      'unsigned int u;',
      'unsigned __int64 off;',
    ],
    stmts: [
      'r = *(_DWORD *)((unsigned __int64)p + 0) + *(_DWORD *)((unsigned __int64)vp + 4);',
      'if ((unsigned __int64)buf == 0) {',
      'return 0;',
      '}',
      'r = pthread_create((pthread_t *)(unsigned __int64)(stack_buf + 40), (const pthread_attr_t *)0, (void *(*)(void *))(unsigned __int64)&global_1000, (void *)stack_buf);',
      'pthread_join((pthread_t)tid, (void **)0);',
      'r = (unsigned int)((unsigned __int64 (*)(unsigned __int64))fn)(tid);',
      'r = (unsigned int)sub_17AC(5);',
      'off = (unsigned __int64)idx << 4;',
      'if ((unsigned int)c <= 64) {',
      'u = (unsigned int)(int)f;',
      '}',
      'off = ((unsigned __int64)p1 - (unsigned __int64)p2) >> 2;',
      'r = *(_DWORD *)(vp + off);',
      'return (unsigned __int64)sub_1D5C(r);',
    ],
  });
  assert.equal(out.stmts[0], 'r = *(_DWORD *)p + *(_DWORD *)(vp + 4);');
  assert.equal(out.stmts[1], 'if (buf == 0) {');
  assert.equal(out.stmts[4], 'r = pthread_create((pthread_t *)(stack_buf + 40), 0, (void *(*)(void *))&global_1000, stack_buf);');
  assert.equal(out.stmts[5], 'pthread_join(tid, 0);');
  assert.equal(out.stmts[6], 'r = ((unsigned __int64 (*)(unsigned __int64))fn)(tid);');
  assert.equal(out.stmts[7], 'r = sub_17AC(5);');
  assert.equal(out.stmts[8], 'off = 16ULL * idx;');
  assert.equal(out.stmts[9], 'if (c <= 64) {');
  assert.equal(out.stmts[10], 'u = (int)f;');
  assert.doesNotMatch(out.stmts[10], /=\s*(?:\(unsigned int\)\s*)?f;/);
  assert.equal(out.stmts[12], 'off = ((unsigned __int64)p1 - (unsigned __int64)p2) >> 2;');
  assert.equal(out.stmts[14], 'return sub_1D5C(r);');
});

test('W4-L2: strips case/default return casts, UAC-ordered literal casts, pointer typedef casts, recursive self-call casts, and inline-block casts', () => {
  const out = runTidy({
    sig: 'int rec_fn(unsigned __int64 a1, int a2, unsigned int u32, unsigned __int64 u64, unsigned __int64 u64b)',
    params: [
      ['a1', 'unsigned __int64'],
      ['a2', 'int'],
      ['u32', 'unsigned int'],
      ['u64', 'unsigned __int64'],
      ['u64b', 'unsigned __int64'],
    ],
    decls: [
      'unsigned int stack_buf[32] = {0};',
      '_DWORD *p = (_DWORD *)malloc(16);',
      'unsigned __int64 v64 = 0;',
      'unsigned __int128 v128 = 0;',
      'unsigned int __hex_nzcv = 0;',
    ],
    stmts: [
      'switch (u32) {',
      'case 0: return (int)((unsigned int)a1 == 1);',
      'case 1: return (int)0xFFFFFFFF;',
      'default: return (int)0xFFFFFFFF;',
      '}',
      'v64 = u64 == 0 ? 64 : (unsigned __int64)__builtin_clzll(u64);',
      'v64 |= (unsigned __int64)(u64 != 0);',
      'if ((unsigned __int64)(u64 + u64b < u64) == 0) {',
      'v64 = u64 << ((unsigned int)(v64 - 12) & 63);',
      '}',
      'if ((unsigned int)_setjmp(&global_1000) == 0) {',
      'v64 = (((unsigned __int64)u32 >> 1) & 3) + (0 - (unsigned int)a2);',
      '}',
      'v128 = (0 & (unsigned __int128)0xFFFFFFFFFFFFFFFFULL) | ((unsigned __int128)u64 << 64);',
      '{ unsigned int __ca = (unsigned int)a2, __cb = (unsigned int)1; unsigned int __cr = __ca - __cb; __hex_nzcv = ((unsigned int)((__cr >> 63) & 1u) << 3) | (unsigned int)((((__ca ^ __cb) & (__ca ^ __cr)) >> 63) & 1u); }',
      'printf(__hexlit0__, (int)(__int16)a2);',
      'sub_1748((_DWORD *)(stack_buf + 4));',
      'return (unsigned int)(rec_fn((unsigned int)a1, (unsigned int)a2 - (unsigned int)1, u32, u64, u64b) * a2);',
    ],
    ret: 'int',
  });
  assert.match(out.sig, /unsigned int a1/);
  assert.equal(out.decls[1], '_DWORD *p = malloc(16);');
  assert.equal(out.stmts[1], 'case 0: return a1 == 1;');
  assert.equal(out.stmts[2], 'case 1: return -1;');
  assert.equal(out.stmts[3], 'default: return -1;');
  assert.equal(out.stmts[5], 'v64 = u64 == 0 ? 64 : __builtin_clzll(u64);');
  assert.equal(out.stmts[6], 'v64 |= u64 != 0;');
  assert.equal(out.stmts[7], 'if (u64 + u64b < u64 == 0) {');
  assert.equal(out.stmts[8], 'v64 = u64 << ((v64 - 12) & 63);');
  assert.equal(out.stmts[10], 'if (_setjmp(&global_1000) == 0) {');
  assert.equal(out.stmts[11], 'v64 = ((u32 >> 1) & 3) + (0u - a2);');
  assert.equal(out.stmts[13], 'v128 = (unsigned __int128)u64 << 64;');
  assert.equal(out.stmts[14], '{ unsigned int __ca = a2, __cb = 1; unsigned int __cr = __ca - __cb; __hex_nzcv = (((__cr >> 63) & 1u) << 3) | ((((__ca ^ __cb) & (__ca ^ __cr)) >> 63) & 1u); }');
  assert.equal(out.stmts[15], 'printf(__hexlit0__, (__int16)a2);');
  assert.equal(out.stmts[16], 'sub_1748(stack_buf + 4);');
  assert.equal(out.stmts[17], 'return rec_fn(a1, a2 - 1u, u32, u64, u64b) * a2;');
});

test('W4-L2 safety: preserves float-to-int-to-uint saturation, signed/unsigned cmp/shift/div, 32-bit truncation in 64-bit exprs, and non-matching pointer casts', () => {
  const out = runTidy({
    sig: 'unsigned int safe_fn(double d, int s, unsigned int u, unsigned __int64 x64, unsigned __int64 y64, int *ip, void *vp)',
    params: [
      ['d', 'double'],
      ['s', 'int'],
      ['u', 'unsigned int'],
      ['x64', 'unsigned __int64'],
      ['y64', 'unsigned __int64'],
      ['ip', 'int *'],
      ['vp', 'void *'],
    ],
    decls: [
      'unsigned __int8 stack_buf[8] = {0};',
      'unsigned __int64 r64;',
      'unsigned int r32;',
    ],
    stmts: [
      'r64 = (x64 >> 32) + (unsigned int)x64 * 4ULL;',
      'if ((unsigned int)(x64 + y64) == 0) {',
      'r64 = (unsigned int)s;',
      '}',
      'if (u > 100 || (int)u < 0 || (unsigned int)s < 10) {',
      'r32 = ((int)u >> 1) + ((unsigned int)s >> 1) + ((int)u / (int)u) + ((unsigned int)s % 3);',
      '}',
      'r32 = *(_DWORD *)ip + *(_BYTE *)(stack_buf + 1);',
      '{ unsigned __int64 __ca = (unsigned __int64)vp; }',
      'if ((r64 >> 32) != 0) {', 'return 1;', '}', 'return (unsigned int)(int)d;',
    ],
    ret: 'unsigned int',
  });
  assert.equal(out.stmts[0], 'r64 = (x64 >> 32) + (unsigned int)x64 * 4ULL;');
  assert.equal(out.stmts[1], 'if ((unsigned int)(x64 + y64) == 0) {');
  assert.equal(out.stmts[2], 'r64 = (unsigned int)s;');
  assert.equal(out.stmts[4], 'if (u > 100 || (int)u < 0 || (unsigned int)s < 10) {');
  assert.match(out.stmts[5], /\(int\)u >> 1/);
  assert.match(out.stmts[5], /\(unsigned int\)s >> 1/);
  assert.match(out.stmts[5], /\(int\)u \/ \(int\)u/);
  assert.match(out.stmts[5], /\(unsigned int\)s % 3/);
  assert.equal(out.stmts[7], 'r32 = *(_DWORD *)ip + *(_BYTE *)(stack_buf + 1);');
  assert.equal(out.stmts[8], '{ unsigned __int64 __ca = (unsigned __int64)vp; }');
  assert.equal(out.stmts[12], 'return (int)d;');
});

test('W5-L2: narrows fitsSigned 64-bit locals, tracks curU32/globalU32/globalI32, and strips compound/float/char/NEON/sub_* casts', () => {
  const out = runTidy({
    sig: 'int w5_fn(int n, unsigned int u, unsigned __int64 x64, void *vp, unsigned __int64 cb, double d, float f)',
    params: [
      ['n', 'int'],
      ['u', 'unsigned int'],
      ['x64', 'unsigned __int64'],
      ['vp', 'void *'],
      ['cb', 'unsigned __int64'],
      ['d', 'double'],
      ['f', 'float'],
    ],
    decls: [
      'unsigned __int64 s64 = n;',
      'unsigned __int64 v1 = 0;',
      'unsigned __int64 v2 = 0;',
      'unsigned __int64 v3 = 0;',
      'unsigned __int64 v4 = 0;',
      'unsigned __int64 i = 0;',
      'unsigned int r32 = 0;',
      'double dr = 0.0;',
      'unsigned __int128 v8 = 0;',
      'unsigned __int128 v10 = 0;',
    ],
    stmts: [
      'if ((int)s64 >= 1) {',
      '((void (*)(unsigned __int64))cb)(s64);',
      '}',
      'v1 = (x64 >> 48) & 0x7FFF;',
      'if (u > 0) {',
      'r32 += (int)u;',
      '}',
      'if ((unsigned int)v1 == u) {',
      'v4 -= (unsigned int)v1;',
      '}',
      'v2 = pthread_create((pthread_t *)vp, 0, (void *(*)(void *))cb, vp);',
      'if ((unsigned int)v2 != 0) {',
      'return -1;',
      '}',
      'do {',
      'v3 = *(_BYTE *)vp;',
      '} while ((unsigned int)v3 != 0);',
      'for (i = 0; i != 10; ++i) {',
      'v3 = (unsigned int)(u == (unsigned int)i ? i : 0);',
      '}',
      'r32 = (int)(u & 0xFF00) >> 8;',
      'dr = 1.0 / (double)f;',
      'if (vp == (void *)0) {',
      'return r32 + (unsigned int)sub_3750(vp, 0);',
      '}',
      '{ unsigned __int128 __vr = 0; for (int __k = 0; __k < 8; ++__k) { unsigned __int8 __a = (unsigned __int8)(v10 >> (0 + __k * 8)); __vr |= (unsigned __int128)(unsigned __int16)((unsigned __int16)__a << 0) << (__k * 16); } v10 = __vr; }',
      '{ unsigned __int128 __vr = 0; for (int __k = 0; __k < 4; ++__k) { unsigned int __a = (v8 >> (__k * 32)), __b = (unsigned int)(unsigned __int16)(v10 >> (0 + __k * 16)); __vr |= (unsigned __int128)(unsigned int)(__a + __b) << (__k * 32); } v8 = __vr; }',
      'return (int)(v1 + (v4 >> 32));',
    ],
    ret: 'int',
  });
  assert.equal(out.decls[0], 'int s64 = n;');
  assert.equal(out.stmts[0], 'if (s64 >= 1) {');
  assert.equal(out.stmts[5], 'r32 += u;');
  assert.equal(out.stmts[7], 'if (v1 == u) {');
  assert.equal(out.stmts[8], 'v4 -= v1;');
  assert.equal(out.stmts[11], 'if (v2 != 0) {');
  assert.equal(out.stmts[16], '} while (v3 != 0);');
  assert.equal(out.stmts[18], 'v3 = u == i ? i : 0;');
  assert.equal(out.stmts[20], 'r32 = (u & 0xFF00) >> 8;');
  assert.equal(out.stmts[21], 'dr = 1.0 / f;');
  assert.equal(out.stmts[22], 'if (vp == 0) {');
  assert.equal(out.stmts[23], 'return r32 + sub_3750(vp, 0);');
  assert.doesNotMatch(out.stmts[25], /\(unsigned __int16\)/);
  assert.doesNotMatch(out.stmts[26], /\(unsigned int\)\(__a \+ __b\)/);
});

test('W5-L2 return casts: strips redundant float, char, and _Bool return casts', () => {
  const fOut = runTidy({
    sig: 'float f_fn(float x)',
    params: [['x', 'float']],
    stmts: ['return (float)(0.5 + (double)x * 1.5);'],
    ret: 'float',
  });
  assert.equal(fOut.stmts[0], 'return 0.5 + x * 1.5;');

  const cOut = runTidy({
    sig: 'char c_fn(char c, unsigned int v)',
    params: [['c', 'char'], ['v', 'unsigned int']],
    stmts: ['return v < 26 ? (unsigned int)c + 32 : (unsigned int)c;'],
    ret: 'char',
  });
  assert.equal(cOut.stmts[0], 'return v < 26 ? (unsigned int)c + 32 : c;');

  const bOut = runTidy({
    sig: '_Bool b_fn(unsigned int v)',
    params: [['v', 'unsigned int']],
    stmts: ['return (int)(v & 1);'],
    ret: '_Bool',
  });
  assert.equal(bOut.stmts[0], 'return v & 1;');
});

test('W5-L2 safety: preserves POSIX extern-uint64 (int) casts, signed cmp on curU32, high-bit mask shift, and addr-taken vars', () => {
  const out = runTidy({
    sig: 'int w5_safe(int fd, void *addr, int s, unsigned int u, unsigned __int64 x64)',
    params: [
      ['fd', 'int'],
      ['addr', 'void *'],
      ['s', 'int'],
      ['u', 'unsigned int'],
      ['x64', 'unsigned __int64'],
    ],
    decls: [
      'unsigned __int64 v1 = 0;',
      'unsigned __int64 v2 = 0;',
      'unsigned int r32 = 0;',
    ],
    stmts: [
      'if ((int)bind(fd, addr, 16) >= 0 && (int)setsockopt(fd, 1, 2, addr, 4) >= 0 && (int)listen(fd, 5) >= 0) {',
      'v1 = (x64 >> 48) & 0x7FFF;',
      'x64 = v1 << 40;',
      'if ((unsigned int)v1 == s) {',
      'r32 = (int)(u & 0x80000000) >> 8;',
      '}',
      'v2 = (unsigned int)u;',
      'sub_1000(&v2);',
      'if ((unsigned int)v2 == u) {',
      'return r32;',
      '}',
      '}',
      'return -1;',
    ],
    ret: 'int',
  });
  assert.match(out.stmts[0], /\(int\)bind\(/);
  assert.match(out.stmts[0], /\(int\)setsockopt\(/);
  assert.match(out.stmts[0], /\(int\)listen\(/);
  assert.equal(out.stmts[3], 'if ((unsigned int)v1 == s) {');
  assert.equal(out.stmts[4], 'r32 = (int)(u & 0x80000000) >> 8;');
  assert.equal(out.stmts[8], 'if ((unsigned int)v2 == u) {');
});

test('W6-L2: fixes return stack_buf[N] array tracking and strips safe O0 casts (int promotion, float, u128, div2, 1b shifts, varargs, void*, tern ptr)', () => {
  const out = runTidy({
    sig: 'int w6_o0(unsigned int a1, unsigned __int64 a2, int s, unsigned int u, char *p, unsigned __int64 u64)',
    params: [
      ['a1', 'unsigned int'],
      ['a2', 'unsigned __int64'],
      ['s', 'int'],
      ['u', 'unsigned int'],
      ['p', 'char *'],
      ['u64', 'unsigned __int64'],
    ],
    decls: [
      'unsigned int stack_buf[16] = {0};',
      'unsigned __int8 bbuf[32] = {0};',
      'unsigned __int64 v2 = s;',
      'unsigned __int64 v7 = 0;',
      'unsigned __int128 q = 0;',
      'unsigned int acc = 0;',
      'double d = 0.0;',
      'float f = 0.0f;',
    ],
    stmts: [
      'stack_buf[9] = (unsigned int)v2;',
      'if (((a1 >> 31) & 1ULL) == 0 && (int)a1 < 10) {',
      'if (bit_extract(a2, 31, 1) == 0 && (int)a2 < 10) {',
      'v7 = u64 >> (v7 & 63);',
      'if ((__int64)v7 > 5) {',
      'q = ((unsigned __int128)u64 & 0xFFFFFFFFFFFFFFFFULL) | ((unsigned __int128)v2 << 64);',
      'acc = (int)(__int8)(s & 0x7F) >> 1;',
      'acc = ((unsigned __int8)(s & 1) & 1) != 0 ? 1 : 0;',
      'acc = ((int)(((unsigned int)s >> 31) + s) >> 1);',
      'acc = (unsigned int)(acc + (unsigned int)fastcall_func(5, 6, 7));',
      'acc += (unsigned int)stdcall_func(3, 4);',
      'acc = ((unsigned int)__getauxval(16) >> 8) & 1;',
      'd = (double)__hex_u32_to_f32(0x3F800000);',
      'f = (float)(double)__hex_u32_to_f32(0x3F800000);',
      'f = sub_914((float)2.0);',
      'printf(__hexlit0__, (unsigned __int64)sub_8E0(0x64));',
      'sub_14E8((_BYTE *)(bbuf + 20), 0);',
      'fread((void *)u64, 1, 16, (FILE *)p);',
      'acc = *(p + (unsigned __int64)u);',
      '}',
      '}',
      '}',
      'return stack_buf[9];',
    ],
    ret: 'int',
  });
  assert.match(out.sig, /\bint a1\b/);
  assert.match(out.sig, /\bint a2\b/);
  assert.equal(out.decls[3], '__int64 v7 = 0;');
  assert.equal(out.stmts[0], 'stack_buf[9] = v2;');
  assert.equal(out.stmts[1], 'if (((a1 >> 31) & 1ULL) == 0 && a1 < 10) {');
  assert.equal(out.stmts[2], 'if (bit_extract(a2, 31, 1) == 0 && a2 < 10) {');
  assert.equal(out.stmts[4], 'if (v7 > 5) {');
  assert.equal(out.stmts[5], 'q = u64 | ((unsigned __int128)v2 << 64);');
  assert.equal(out.stmts[6], 'acc = (__int8)(s & 0x7F) >> 1;');
  assert.equal(out.stmts[7], 'acc = (s & 1 & 1) != 0 ? 1 : 0;');
  assert.equal(out.stmts[8], 'acc = s / 2;');
  assert.equal(out.stmts[9], 'acc = acc + fastcall_func(5, 6, 7);');
  assert.equal(out.stmts[10], 'acc += stdcall_func(3, 4);');
  assert.equal(out.stmts[11], 'acc = (__getauxval(16) >> 8) & 1;');
  assert.equal(out.stmts[12], 'd = __hex_u32_to_f32(0x3F800000);');
  assert.equal(out.stmts[13], 'f = __hex_u32_to_f32(0x3F800000);');
  assert.equal(out.stmts[14], 'f = sub_914(2.0f);');
  assert.equal(out.stmts[15], 'printf(__hexlit0__, sub_8E0(0x64));');
  assert.equal(out.stmts[16], 'sub_14E8(bbuf + 20, 0);');
  assert.equal(out.stmts[17], 'fread(u64, 1, 16, (FILE *)p);');
  assert.equal(out.stmts[18], 'acc = *(p + u);');

  const retPtr = runTidy({
    sig: 'void *ret_opaque(int v1)',
    params: [['v1', 'int']],
    stmts: ['return (void *)(v1 == 0 ? &global_13050 : &global_13058);'],
    ret: 'void *',
  });
  assert.equal(retPtr.stmts[0], 'return v1 == 0 ? &global_13050 : &global_13058;');
});

test('W6-L2 safety: preserves double-precision promotion, non-exact float literals, POSIX casts, and high-bit shift sign', () => {
  const out = runTidy({
    sig: 'int w6_safe(unsigned int a1, int s, unsigned int u)',
    params: [['a1', 'unsigned int'], ['s', 'int'], ['u', 'unsigned int']],
    decls: ['double d = 0.0;', 'float f = 0.0f;'],
    stmts: [
      'd = __hex_u32_to_f32(0x7F7FFFFF) + (double)__hex_u32_to_f32(0x749DC5AE);',
      'f = sub_914((float)0.1);',
      'if (((a1 >> 31) & 3) == 0 && (int)a1 < 10) {',
      'if ((int)socket(2, 1, 0) >= 0 && (int)connect(s, 0, 16) >= 0 && (int)accept(s, 0, 0) >= 0) {',
      'if (u > 100) {', 'return (int)u < 0 ? (unsigned int)s < 3 : (uint8_t)s;', '}',
      '}',
      '}',
      'return -1;',
    ],
    ret: 'int',
  });
  assert.match(out.sig, /\bunsigned int a1\b/);
  assert.equal(out.stmts[0], 'd = __hex_u32_to_f32(0x7F7FFFFF) + (double)__hex_u32_to_f32(0x749DC5AE);');
  assert.equal(out.stmts[1], 'f = sub_914((float)0.1);');
  assert.equal(out.stmts[2], 'if (((a1 >> 31) & 3) == 0 && (int)a1 < 10) {');
  assert.match(out.stmts[3], /\(int\)socket\(/);
  assert.match(out.stmts[3], /\(int\)connect\(/);
  assert.match(out.stmts[3], /\(int\)accept\(/);
  assert.equal(out.stmts[5], 'return (int)u < 0 ? (unsigned int)s < 3 : (uint8_t)s;');
});

test('W7-L2: strips redundant O0 casts (sizeof, same-addr sub, zeroVars, 1b-array, 1c ptr/FILE*, ptr sink, double ptr(u64), mprotect == 0, folded lit)', () => {
  const out = runTidy({
    // REG-10201: only a matching pointee type makes the dp cast redundant.
    // part3-c5.test.mjs also tests the original int * initializer in WASM.
    sig: 'int w7_fn(_DWORD *arr, void *buf, int size, const char *path)',
    params: [['arr', '_DWORD *'], ['buf', 'void *'], ['size', 'int'], ['path', 'const char *']],
    decls: [
      'unsigned __int8 __hex_stack_frame[4096] = {0};',
      'unsigned __int64 sp = (unsigned __int64)(__hex_stack_frame + sizeof(__hex_stack_frame));',
      'unsigned __int64 v_zero = (unsigned __int64)&global_14050 - (unsigned __int64)&global_14050;',
      'unsigned int stack_buf[32] = {0};',
      'unsigned __int64 fp;',
      'unsigned __int64 bp = ((unsigned __int64)(unsigned __int64)buf);',
      '_DWORD *dp = (_DWORD *)arr;',
      'unsigned __int64 p64;',
      'void *vp;',
    ],
    stmts: [
      'v_zero = (__int64)((v_zero >> 63) + ((__int64)v_zero >> 3)) >> 1;',
      'while ((int)stack_buf[1] < 10) {',
      'stack_buf[1] = stack_buf[1] + 1;',
      '}',
      'fp = (unsigned __int64)fopen(path, "r");',
      'if (fp != 0) {',
      'fileno(fp);',
      'fclose((FILE *)fp);',
      '}',
      'if (bp != 0) {',
      'memset(bp, 0, 8);',
      'stack_buf[0] = *(_BYTE *)bp;',
      '}',
      'p64 = (unsigned __int64)(stack_buf + 4);',
      'vp = (void *)(unsigned __int64)size;',
      'if ((unsigned int)mprotect() == 0) {',
      'return (unsigned int)(5 * 10) + ((unsigned __int8)0xFF >= 0 ? size : 0);',
      '}',
      'return (int)(p64 >> 32) + (int)dp[0];',
    ],
    ret: 'int',
  });
  assert.equal(out.decls[1], 'unsigned __int64 sp = __hex_stack_frame + sizeof(__hex_stack_frame);');
  assert.equal(out.decls[2], 'unsigned __int64 v_zero = 0ULL;');
  assert.equal(out.decls[3], 'int stack_buf[32] = {0};');
  assert.equal(out.decls[4], 'FILE *fp;');
  assert.equal(out.decls[5], '_BYTE *bp = buf;');
  assert.equal(out.decls[6], '_DWORD *dp = arr;');
  assert.equal(out.stmts[0], 'v_zero = 0LL;');
  assert.equal(out.stmts[1], 'while (stack_buf[1] < 10) {');
  assert.equal(out.stmts[4], 'fp = fopen(path, "r");');
  assert.equal(out.stmts[7], 'fclose(fp);');
  assert.equal(out.stmts[11], 'stack_buf[0] = *bp;');
  assert.equal(out.stmts[13], 'p64 = stack_buf + 4;');
  assert.equal(out.stmts[14], 'vp = (void *)size;');
  assert.equal(out.stmts[15], 'if (mprotect() == 0) {');
  assert.equal(out.stmts[16], 'return 50u + (0xFF >= 0 ? size : 0);');
});

test('W7-L2 safety: preserves POSIX < 0 / >= 0 casts, unsigned array reads, and pointer-arithmetic stride casts', () => {
  const out = runTidy({
    sig: 'int w7_safe(int fd, unsigned __int64 u64)',
    params: [['fd', 'int'], ['u64', 'unsigned __int64']],
    decls: [
      'unsigned int stack_buf[16] = {0};',
      'unsigned __int64 v;',
    ],
    stmts: [
      'u64 = stack_buf[10];',
      'if (((u64 >> 32) & 1ULL) == 0 && (int)stack_buf[10] < 3) {',
      'if ((int)bind(fd, 0, 16) >= 0 && (int)setsockopt(fd, 1, 2, 0, 4) >= 0 && (int)listen(fd, 5) >= 0) {',
      'return *(_DWORD *)((unsigned __int64)stack_buf + (int)stack_buf[10] * 4);',
      '}',
      '}',
      'return (int)recv(fd, 0, 8, 0) < 0 ? -1 : 0;',
    ],
    ret: 'int',
  });
  assert.equal(out.decls[0], 'unsigned int stack_buf[16] = {0};');
  assert.match(out.stmts[1], /\(int\)stack_buf\[10\] < 3/);
  assert.match(out.stmts[2], /\(int\)bind\(/);
  assert.match(out.stmts[2], /\(int\)setsockopt\(/);
  assert.match(out.stmts[2], /\(int\)listen\(/);
  assert.match(out.stmts[3], /\(unsigned __int64\)stack_buf/);
  assert.match(out.stmts[6], /\(int\)recv\(/);
});

// The registry can run the native engine. Exercise the fallback itself here.
function testJS(name, fn) {
  test(name, () => {
    const saved = globalThis.HEX_ENGINE;
    const hadEngine = Object.hasOwn(globalThis, 'HEX_ENGINE');
    try {
      globalThis.HEX_ENGINE = 'js';
      fn();
    } finally {
      if (hadEngine) globalThis.HEX_ENGINE = saved;
      else delete globalThis.HEX_ENGINE;
    }
  });
}

testJS('JS fallback respects product and shift precedence', () => {
  for (const [source, expected] of [
    ['(a * b) >> c', 'a * b >> c'],
    ['a << (b / c)', 'a << b / c'],
    ['(a % b) << c', 'a % b << c'],
    ['(a + b) << c', '(a + b) << c'],
    ['(a >> b) * c', '(a >> b) * c'],
    ['a >> (b >> c)', 'a >> (b >> c)'],
  ]) {
    const tree = __test.parseExpr(source, () => true);
    assert.equal(__test.print(tree), expected);
    assert.deepEqual(__test.parseExpr(expected, () => true), tree);
  }
});

testJS('JS fallback handles local shifts before rendering starts', () => {
  for (const stmts of [['return v << 40;'], ['v <<= 0x1Fu;', 'return v;']]) {
    const decls = ['unsigned __int64 v = x;'];
    const out = runTidy({
      sig: 'unsigned __int64 probe(unsigned __int64 x)',
      ret: 'unsigned __int64', params: [['x', 'unsigned __int64']], decls, stmts,
    });
    assert.deepEqual(out.decls, decls);
    assert.deepEqual(out.stmts, stmts);
  }
});

testJS('JS fallback retains shift signedness except at a direct unsigned sink', () => {
  const stmts = [
    'y = (int32_t)(x & 0x7FFFFFFFu) >> 1;',
    'y = (int)(1 & x) >> 0x1Fu;',
    'y = ((int32_t)(x & 1) >> 1) - 1 < 0;',
    'y = (int32_t)(x & 0x80000000u) >> 1;',
    'y = (int32_t)(x & 1) >> c;',
    'y = (int32_t)((x | 1u) & 1) >> 1;',
    'return (int32_t)(x & 1) >> 1;',
  ];
  const out = runTidy({
    sig: 'int f(unsigned int x, unsigned int c)', params: [['x', 'unsigned int'], ['c', 'unsigned int']],
    decls: ['unsigned int y;'], stmts,
  });
  assert.deepEqual(out.stmts, ['y = (x & 0x7FFFFFFFu) >> 1;', 'y = (1 & x) >> 0x1Fu;', ...stmts.slice(2)]);
  const opposite = 'return ((unsigned int)(a & 1) >> 1) - 1 < 0;';
  assert.equal(runTidy({ sig: 'int f(int a)', params: [['a', 'int']], stmts: [opposite] }).stmts[0], opposite);
  const assignment = 'y = (int32_t)(x & 1) >> 1;';
  for (const type of ['int', 'unsigned long long']) {
    const probe = runTidy({
      sig: 'int f(unsigned int x)', params: [['x', 'unsigned int']],
      decls: [type + ' y;'], stmts: [assignment, 'return (unsigned int)y;'],
    });
    assert.equal(probe.stmts[0], assignment);
  }
});

testJS('JS fallback does not shrink a shift to fewer bits than its count requires', () => {
  const f = { sig: 'int f(unsigned long long x, unsigned int c)', params: [['x', 'unsigned long long'], ['c', 'unsigned int']] };
  const decls = ['unsigned long long v = x;'];
  for (const stmts of [
    ['v <<= 40;', 'return (unsigned int)v;'],
    ['return (unsigned int)((v + 1) << 32);'],
    ['return (unsigned int)(v << (c & 63));'],
    ['v <<= c;', 'return (unsigned int)v;'],
    ['return (unsigned int)(v >> 40);'],
  ]) {
    const out = runTidy({ ...f, decls, stmts });
    assert.equal(out.sig, f.sig);
    assert.deepEqual(out.decls, decls);
  }
  for (const count of ['31', '(c & 31)']) {
    const narrow = runTidy({ ...f, decls, stmts: ['v <<= ' + count + ';', 'return (int)v;'] });
    assert.deepEqual(narrow.decls, ['unsigned int v = x;']);
  }
  const cast = runTidy({
    sig: 'int f(unsigned int x)', params: [['x', 'unsigned int']],
    stmts: ['return (unsigned int)((unsigned long long)x << 40);'],
  });
  assert.equal(cast.stmts[0], 'return (unsigned long long)x << 40;');
});

test('#9993 B4 / 337: small explicit display widths still cap all output', async () => {
  const { regNode, render } = await import('../../js/expr.js');
  const value = regNode('reference_value', 0);
  for (const width of [1, 2, 3, 4, 8]) {
    assert.equal(render(value, { maxLen: width }).length, width);
  }
  assert.equal(render(value, { maxLen: 64 }), 'reference_value');
});
