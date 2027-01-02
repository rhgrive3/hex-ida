// PR #10308: exact value oracle for already-proven 64-bit alias loads.
// Objective-C display messages are not standalone C; only the actual
// selected C operand is compiled here. The message selector/backreference
// and call's completeness are asserted by the calling test.
import assert from 'node:assert/strict';
import { assertFixtureC } from './fixture-c-oracle.mjs';

export function checkAliasWordExpression(text, expression, receiver, index, snapshot = false) {
  const decl = 'typedef uint64_t __attribute__((aligned(1), may_alias)) __hex_alias_u64;';
  assert.ok(text.includes(decl), text);
  assert.ok(expression, text);
  const normalized = expression.replace(/\s+/g, '');
  const value = '*(__hex_alias_u64*)&' + receiver + '[' + index + ']';
  const forms = [value, '(' + value + ')'];
  // The product display formatter elides one redundant outer pair
  // surrounding a compound literal. Keep its exact uint64_t type and
  // exact alias access; don't accept a bare alias where a C call needs
  // a normal ABI argument.
  const literals = forms.map(v => '(uint64_t){' + v + '}');
  const valid = snapshot ? [...literals, ...literals.map(v => '(' + v + ')')] : forms;
  assert.ok(valid.includes(normalized), expression);
  return decl;
}

export function executeAliasWordFixture(code) {
  assertFixtureC(code, '', 'alias-word projected value');
}

export function checkAliasReceiver(text, expression, receiver, snapshot = false) {
  const decl = checkAliasWordExpression(text, expression, receiver, 1, snapshot);
  executeAliasWordFixture(decl + '\n' + `
    static uint64_t seen, count;
    static void dispatch(uint64_t x) { seen=x; ++count; }
    // An Objective-C reading-view operand or the RHS of an emitted
    // temporary assignment is not an ordinary C ABI call. Materialize
    // just that actual value before the oracle's surrogate callback.
    static void candidate(uint64_t *${receiver}) {
      ${snapshot ? 'dispatch(' + expression + ');' : 'uint64_t value = ' + expression + '; dispatch(value);'}
    }
    int main(int argc, char **argv) {
      (void)argv;
      for (unsigned i=0;i<64;++i) {
        uint64_t words[]={i+5, UINT64_C(0x8000000000000001) ^ (i * UINT64_C(0x0101010101010101)), i+9};
        uint64_t before[3], wanted;
        memcpy(before,words,sizeof words); memcpy(&wanted,(uint8_t*)words+8,8);
        count=0; candidate(words);
        if (seen!=(wanted^(argc>1)) || count!=1 || memcmp(before,words,sizeof words)) return 1;
      }
      return 0;
    }
  `);
}
