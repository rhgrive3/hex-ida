import assert from 'node:assert/strict';
import { parseSwiftInterface as parse, swiftInterfaceToSdkIrUnit as ir } from '../../js/analysis/types/core/swiftinterface-parser.js';
import { makeHexTypeId, TIL_PRIM } from '../../js/analysis/types/core/til-lite-data.js';
// PR #9993, batch 4: repeated ownership qualifiers, real nested comments,
// parentheses in literals, closure types, init/rethrows, nested scan limit.
const header = '// swift-module-flags: -target arm64-apple-ios17.0 -module-name Demo\n';
const declarations = String.raw`
/* outer /* closed */ public func fake() -> Int */
public func url(s: String = "https://a/b/*c*/)\"", n: Int) -> Int // line comment
public struct S {
  public init?(x: Int)
  public func map(_ body: (Int, Int) -> Int, other: Swift.UInt8) async rethrows -> Int where T : P
}
public func number(x: borrowing __shared UInt16?, y: @Sendable @escaping Int64!) -> __owned Int32
`;
const parsed = parse(header + declarations);
assert.deepEqual(parsed.functions.map(f => f.qualifiedKey),
  ['Demo.url(s:n:)', 'Demo.S.init(x:)', 'Demo.S.map(_:other:)', 'Demo.number(x:y:)']);
assert.deepEqual(parsed.functions.map(f=>f.returnType), ['Int', 'S', 'Int', '__owned Int32']);
assert.equal(parsed.functions[2].params[0].type, '(Int, Int) -> Int');
const number = ir(parsed).functions.find(f => f.name.endsWith('.number(x:y:)'));
const scalar = baseTilId => makeHexTypeId({baseTilId});
assert.deepEqual(number.paramHexTypes, [scalar(TIL_PRIM.U16), scalar(TIL_PRIM.I64)]);
assert.equal(number.retHexType, scalar(TIL_PRIM.I32));
for (const n of [1,63,64,65,80]) {
  const src = Array.from({length:n},(_,i) => 'public struct T'+i+' {\n').join('') + 'public func nested() -> Int\n' + '}\n'.repeat(n) + 'public func after() -> Int\n';
  const {types, functions} = parse(src);
  assert.equal(types.length,Math.min(n,64));
  assert.deepEqual(functions.map(f=>f.name), n < 64 ? ['nested','after'] : ['after']);
}
console.log('#9993 Swift batch 4: 15 assertions passed');
