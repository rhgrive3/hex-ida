import assert from 'node:assert/strict';
import test from 'node:test';
import { CALL_CONV, HEX_KIND, TIL_PRIM, makeHexTypeId, hexPtr } from '../js/analysis/types/core/til-lite-data.js';
import * as swiftParser from '../js/analysis/types/core/swiftinterface-parser.js';
import { parseSwiftInterface, swiftInterfaceToSdkIrUnit } from '../js/analysis/types/core/swiftinterface-parser.js';

test('#9993: Swift quoted defaults and generic closure parameters preserve arity', () => {
  const parsed = parseSwiftInterface('// swift-module-flags: -target arm64-apple-ios17.0 -module-name Example\npublic func greet(message: String = "hello, world: Swift", count: Int) -> Void\npublic func transform(callback: Pair<(Int) -> Int, String>, count: Int) -> Void\npublic func regular(value: Int, name: String) -> Void\n');
  assert.deepEqual(parsed.functions.map((fn) => fn.params.map((p) => p.label)), [['message', 'count'], ['callback', 'count'], ['value', 'name']]);
  assert.equal(parsed.functions[0].qualifiedKey, 'Example.greet(message:count:)');
  assert.equal(parsed.functions[1].params[0].type, 'Pair<(Int) -> Int, String>');
});

test('#9993: Swift signature kind agrees with declared value and object kinds', () => {
  const ir = swiftInterfaceToSdkIrUnit(parseSwiftInterface('// swift-module-flags: -target arm64-apple-ios17.0 -module-name Example\npublic struct Value {\n public var x: Int\n}\npublic class ObjectType {\n}\npublic func combine(value: Value, object: ObjectType) -> Value\n'));
  const f = ir.functions.find((x) => x.name === 'Example.combine(value:object:)');
  const value = ir.types.find((x) => x.name === 'Example.Value');
  const object = ir.types.find((x) => x.name === 'Example.ObjectType');
  assert.ok(f && value && object);
  assert.equal((f.paramHexTypes[0] >>> 21) & 7, value.kind);
  assert.equal(f.paramHexTypes[0] & 0xffff, value.tid);
  assert.equal((f.paramHexTypes[1] >>> 21) & 7, object.kind);
  assert.equal(f.paramHexTypes[1] & 0xffff, object.tid);
  assert.equal((f.retHexType >>> 21) & 7, value.kind);
  assert.equal(f.retHexType & 0xffff, value.tid);
});

for (const [target, abi] of [
  ['x86_64-apple-macosx14.0', CALL_CONV.SYSV_X64_WIN64],
  ['amd64-unknown-linux', CALL_CONV.SYSV_X64_WIN64],
  ['x64-pc-windows', CALL_CONV.SYSV_X64_WIN64],
  ['arm64-apple-ios17.0', CALL_CONV.AAPCS64],
  ['aarch64-unknown-linux', CALL_CONV.AAPCS64],
  ['', CALL_CONV.AAPCS64],
]) {
  test('#9993: consistent C export ABI for ' + (target || 'unspecified target'), () => {
    const flags = '// swift-module-flags: ' + (target ? '-target ' + target + ' ' : '') + '-module-name Example\n';
    const parsed = parseSwiftInterface(flags + '@_cdecl("bridge") public func bridge(_ n: Int) -> Int\npublic func ordinary(_ n: Int) -> Int\n');
    const ir = swiftInterfaceToSdkIrUnit(parsed);
    assert.equal(parsed.functions.find((x) => x.name === 'bridge')?.callConv, abi);
    assert.equal(ir.functions.find((x) => x.name === 'bridge')?.callConv, abi);
    assert.equal(parsed.functions.find((x) => x.name === 'ordinary')?.callConv, CALL_CONV.SWIFTCALL);
    assert.equal(ir.functions.find((x) => x.name === 'Example.bridge(_:)')?.callConv, CALL_CONV.SWIFTCALL);
  });
}

test('#9993: Swift nested generic declarations, operators and defaults preserve sibling boundaries', () => {
  const parsed = parseSwiftInterface(`// swift-module-flags: -module-name Demo
public func transform<T: Sequence<Result<Int, Error>>>(_ xs: T, body: (Int) -> Bool) rethrows -> Int
public func convert<T: Container<(Int) -> Bool>>(_ v: T) -> Bool
public func \`繰り返す\`(_ s: String) -> String
public func << (_ x: Int, _ y: Int) -> Int
public func check(ok: Bool = 1 < 2, mask: Int = 3 << 1, when: Bool = 1 <= 2) -> Bool
public func after() -> Int
`);
  assert.deepEqual(parsed.functions.map((f) => f.qualifiedKey), [
    'Demo.transform(_:body:)', 'Demo.convert(_:)', 'Demo.繰り返す(_:)', 'Demo.<<(_:_:)',
    'Demo.check(ok:mask:when:)', 'Demo.after()',
  ]);
  assert.deepEqual(parsed.functions.map((f) => f.returnType), ['Int', 'Bool', 'String', 'Int', 'Bool', 'Int']);
  assert.deepEqual(parseSwiftInterface('public func broken<T: Sequence<Int>(_ x: T) -> Void').functions, []);
});

test('#9993: Swift collection spellings, declared kinds, optionals and pointers survive SDK IR lowering', () => {
  const collections = ['String', 'Swift.String?', 'Array<Swift.UInt8>', 'Swift.Dictionary<Int, String>', 'Set<Float>',
    '[Int]', '[String: Int]', 'Swift.Optional<Array<UInt16>>', 'Swift.UnsafeBufferPointer<UInt8>', 'UnsafeRawBufferPointer'];
  const params = collections.map((t, i) => 'p' + i + ': ' + t).join(', ');
  const parsed = parseSwiftInterface(`// swift-module-flags: -module-name Demo
public enum Mode { }
public class C { }
public func inspect(${params}, item: Mode, obj: C, i: Swift.Optional<Swift.UInt32>, p: Swift.UnsafePointer<Int>, q: UnsafeMutablePointer<Int>) -> Mode
`);
  const ir = swiftInterfaceToSdkIrUnit(parsed);
  const [fn] = ir.functions;
  assert.equal(fn.paramHexTypes.length, collections.length + 5);
  const val = makeHexTypeId({baseTilId:TIL_PRIM.VOID, kindTag:HEX_KIND.STRUCT});
  assert.deepEqual(fn.paramHexTypes.slice(0, collections.length), collections.map(() => val));
  assert.deepEqual(fn.paramHexTypes.slice(collections.length), [
    makeHexTypeId({baseTilId: ir.types[0].tid, kindTag: HEX_KIND.STRUCT}),
    makeHexTypeId({baseTilId: ir.types[1].tid, kindTag: HEX_KIND.OBJC_OR_SWIFT_OBJ}),
    makeHexTypeId({baseTilId: TIL_PRIM.U32}), hexPtr(TIL_PRIM.VOID, {isConst:true}), hexPtr(TIL_PRIM.VOID),
  ]);
  assert.equal(fn.retHexType, fn.paramHexTypes[collections.length]);
});

test('#9993: Swift scan limit is public; nested comments and string delimiters cannot inject declarations', () => {
  assert.equal(swiftParser.SWIFT_PARSER_MAX_DEPTH, 64);
  const source = `/* /* nested */ public func hidden() -> Int */
public struct Outer {
  public struct Inner { }
  public func f(value: String = "https://a/,):") -> String
}
public func after() -> Int
/* unterminated public func fake() -> Int`;
  assert.deepEqual(parseSwiftInterface(source,{maxDepth:0}).types, []);
  assert.deepEqual(parseSwiftInterface(source,{maxDepth:1}).functions.map((f) => f.name), ['after']);
  assert.deepEqual(parseSwiftInterface(source,{maxDepth:2}).functions.map((f) => f.name), ['f','after']);
});

test('#9993: Swift C exports and ObjC selectors use target ABI without changing Swift entry', () => {
  for (const [target, conv] of [['x86_64h-apple-macosx', CALL_CONV.SYSV_X64_WIN64], ['arm64-apple-ios', CALL_CONV.AAPCS64]]) {
    const p = parseSwiftInterface('// swift-module-flags: -target ' + target + ' -module-name Demo\n@objc public class C {\n @objc(update:v:) public func update(_ v: Int, v b: String) -> Bool\n}\n@_cdecl("entry") public func bridge() -> Int\n');
    const ir = swiftInterfaceToSdkIrUnit(p);
    assert.equal(ir.selectors[0].callConv, conv);
    assert.equal(ir.functions.find((f)=>f.name==='entry').callConv, conv);
    assert.equal(ir.functions.find((f)=>f.name==='Demo.bridge()').callConv, CALL_CONV.SWIFTCALL);
    assert.equal(ir.selectors[0].paramHexTypes.length,4);
  }
});

test('#9993: do not infer a Swift primitive or struct from an arbitrary qualified spelling', () => {
  const p = parseSwiftInterface('// swift-module-flags: -target arm64-apple-ios17 -module-name Demo\n@_cdecl("entry") public func f(_ n: Models.Int, b: CoreGraphics.CGFloat, range: Swift.Range<Int>, x: Swift.AnyObject) -> Swift.Int\n');
  const f = p.functions[0];
  f.callConv = CALL_CONV.SYSV_X64_WIN64;
  const c = swiftInterfaceToSdkIrUnit(p).functions.find((fn) => fn.name === 'entry');
  assert.equal(c.callConv, CALL_CONV.SYSV_X64_WIN64);
  const obj = makeHexTypeId({baseTilId: TIL_PRIM.OBJC_ID, kindTag: HEX_KIND.OBJC_OR_SWIFT_OBJ});
  assert.deepEqual(c.paramHexTypes, [obj, makeHexTypeId({baseTilId:TIL_PRIM.F64}),
    makeHexTypeId({baseTilId:TIL_PRIM.VOID,kindTag:HEX_KIND.STRUCT}), obj]);
  f.callConv = CALL_CONV.SWIFTCALL;
  assert.equal(swiftInterfaceToSdkIrUnit(p).functions.find((fn)=>fn.name==='entry').callConv, CALL_CONV.AAPCS64);
});

test('#9993: default expressions cannot swallow later parameters or the next declaration', () => {
  for (const expr of [
    '1<2', '(1<2)', 'a<b', '(a<b)', '1>2', '(1>2)', 'pred(1>2, then: true)', '{ a,b in a > b }',
    '1 << 2', '1<=2', 'a<b && c>d', 'Pair<Int, String>(1, "")',
    'Box<(Int, Bool) -> Bool, Dictionary<String, Int>>.zero', '{ a, b in a<b }',
    'found || (1>2 && ready(3, v: 2))', '1 < 2', '3<<1',
  ]) {
    const source = 'public func f(x: Bool = ' + expr + ', y: Int = 1) -> Bool\npublic func next() -> Int\n';
    const fs = parseSwiftInterface(source).functions;
    assert.deepEqual(fs.map(f=>f.qualifiedKey), ['Swift.f(x:y:)', 'Swift.next()'], expr);
    assert.deepEqual(fs[0].params.map(p=>p.type), ['Bool', 'Int'], expr);
  }
});

test('#9993: local nominal types take precedence over opaque Swift collection fallbacks', () => {
  const unit = swiftInterfaceToSdkIrUnit(parseSwiftInterface(`// swift-module-flags: -module-name Demo
public enum Result<T, E> { }
public struct Range<T> { }
public class Set<T> { }
public struct Container {
  public struct Child { }
}
public func local(_ a: Result<Int, Bool>, b: Swift.Optional<Range<Int>>, c: Set<Int>?, d: Demo.Set<Int>) -> Result<Int, Bool>
public func external(_ a: Swift.Result<Int, Bool>, b: Swift.Range<Int>, c: Swift.Set<Int>, d: [Demo.Set<Int>]) -> Other.Result<Int, Bool>
public func nested(_ x: Container.Child) -> Demo.Container.Child
`), {baseTid: 0x5000});
  const declared = (name) => {
    const type = unit.types.find((t) => t.name === 'Demo.' + name);
    assert.ok(type, name);
    return makeHexTypeId({baseTilId: type.tid, kindTag: type.kind});
  };
  const [local, external, nested] = unit.functions;
  const value = makeHexTypeId({baseTilId: TIL_PRIM.VOID, kindTag: HEX_KIND.STRUCT});
  assert.deepEqual(local.paramHexTypes, [declared('Result'), declared('Range'), declared('Set'), declared('Set')]);
  assert.equal(local.retHexType, declared('Result'));
  assert.deepEqual(external.paramHexTypes, [value, value, value, value]);
  assert.equal(external.retHexType, makeHexTypeId({baseTilId: TIL_PRIM.OBJC_ID, kindTag: HEX_KIND.OBJC_OR_SWIFT_OBJ}));
  assert.deepEqual(nested.paramHexTypes, [declared('Child')]);
  assert.equal(nested.retHexType, declared('Child'));
});
