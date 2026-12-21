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

test('#9993: a qualified child belongs to its declared parent, independent of top-level declaration order', () => {
  const top = 'public class Child { }';
  const parents = `public struct Left {
  public struct Child {
    public init()
  }
  public func echo(_ x: Child) -> Child
}
public class Right {
  public class Child {
    public init()
  }
  public func echo(_ x: Child) -> Child
}
public struct Empty { }`;
  for (const declarations of [[top, parents], [parents, top]]) {
    const parsed = parseSwiftInterface(`// swift-module-flags: -module-name Demo
${declarations.join('\n')}
public func resolve(_ x: Child, l: Left.Child, r: Demo.Right.Child?, t: Demo.Child) -> Demo.Left.Child
public func missing(_ x: Empty.Child, l: Demo.Left.Right.Child, r: Other.Right.Child) -> Other.Child
`);
    const unit = swiftInterfaceToSdkIrUnit(JSON.parse(JSON.stringify(parsed)), { baseTid: 0x4310 });
    const type = name => {
      const t = unit.types.find(t => t.name === 'Demo.' + name);
      assert.ok(t, name);
      return makeHexTypeId({ baseTilId: t.tid, kindTag: t.kind });
    };
    const fn = name => unit.functions.find(f => f.name === 'Demo.' + name);
    const [root, left, right] = ['Child', 'Left.Child', 'Right.Child'].map(type);
    assert.equal(new Set([root, left, right]).size, 3);
    assert.equal(unit.types.find(t => t.name === 'Demo.Left.Child').kind, HEX_KIND.STRUCT);
    assert.equal(unit.types.find(t => t.name === 'Demo.Right.Child').kind, HEX_KIND.OBJC_OR_SWIFT_OBJ);
    assert.deepEqual(fn('resolve(_:l:r:t:)').paramHexTypes, [root, left, right, root]);
    assert.equal(fn('resolve(_:l:r:t:)').retHexType, left);
    for (const [parent, child] of [['Left', left], ['Right', right]]) {
      assert.equal(fn(parent + '.Child.init()').retHexType, child);
      assert.deepEqual(fn(parent + '.echo(_:)').paramHexTypes, [child]);
      assert.equal(fn(parent + '.echo(_:)').retHexType, child);
    }
    const unknown = makeHexTypeId({ baseTilId: TIL_PRIM.OBJC_ID, kindTag: HEX_KIND.OBJC_OR_SWIFT_OBJ });
    assert.deepEqual(fn('missing(_:l:r:)').paramHexTypes, [unknown, unknown, unknown]);
    assert.equal(fn('missing(_:l:r:)').retHexType, unknown);
  }
});

test('#9993: ambiguous short names and unrelated paths stay unresolved, including generic parents', () => {
  const unit = swiftInterfaceToSdkIrUnit(parseSwiftInterface(`// swift-module-flags: -module-name Demo
public struct A<T> {
  public struct Child { }
}
public struct B {
  public class Child { }
}
public struct C { }
public func echo(_ x: Child, y: Demo.Child, z: C.Child, a: Demo.A<Swift.Int>.Child, b: B.Child) -> Child
`));
  const unknown = makeHexTypeId({ baseTilId: TIL_PRIM.OBJC_ID, kindTag: HEX_KIND.OBJC_OR_SWIFT_OBJ });
  const [fn] = unit.functions;
  assert.equal(fn.retHexType, unknown);
  assert.deepEqual(fn.paramHexTypes, [unknown, unknown, unknown,
    makeHexTypeId({ baseTilId: 0x1001, kindTag: HEX_KIND.STRUCT }),
    makeHexTypeId({ baseTilId: 0x1003, kindTag: HEX_KIND.OBJC_OR_SWIFT_OBJ })]);
});

test('#9993: unique nested names retain the previous type IDs, display names and signature graph', () => {
  const unit = swiftInterfaceToSdkIrUnit(parseSwiftInterface(`// swift-module-flags: -module-name Demo
public struct A {
  public class Child {
    public init()
    public func echo(_ x: Child) -> Child
  }
  public func own(_ x: Child) -> Child
}
public class Other { }
public func compare(_ x: A.Child, y: Other) -> Demo.A.Child
`), { baseTid: 0x3210 });
  const object = HEX_KIND.OBJC_OR_SWIFT_OBJ;
  assert.deepEqual(unit.types.map(t => [t.tid, t.name, t.kind]), [
    [0x3210, 'Demo.A', HEX_KIND.STRUCT], [0x3211, 'Demo.Child', object], [0x3212, 'Demo.Other', object],
  ]);
  const child = makeHexTypeId({ baseTilId: 0x3211, kindTag: object });
  const other = makeHexTypeId({ baseTilId: 0x3212, kindTag: object });
  assert.deepEqual(unit.functions.map(f => [f.name, f.paramHexTypes, f.retHexType]), [
    ['Demo.Child.init()', [], child], ['Demo.Child.echo(_:)', [child], child],
    ['Demo.A.own(_:)', [child], child], ['Demo.compare(_:y:)', [child, other], child],
  ]);
});

test('#9993: an initializer belongs to its owner, not to a same-name nested type', () => {
  const unit = swiftInterfaceToSdkIrUnit(parseSwiftInterface(`// swift-module-flags: -module-name Demo
public struct Owner {
  public class Owner {
    public init()
  }
  public init()
}
`));
  assert.deepEqual(unit.functions.map(f => [f.name, f.retHexType]), [
    ['Demo.Owner.Owner.init()', makeHexTypeId({ baseTilId: 0x1001, kindTag: HEX_KIND.OBJC_OR_SWIFT_OBJ })],
    ['Demo.Owner.init()', makeHexTypeId({ baseTilId: 0x1000, kindTag: HEX_KIND.STRUCT })],
  ]);
});

test('#9993: a local extension joins the exact parent; an external extension supplies no local child', () => {
  const extensions = `extension Demo.Left.Child {
  public func echo(_ x: Child) -> Child
}
extension Other.Child { }`;
  const types = `public struct Child { }
public struct Left {
  public class Child { }
}`;
  for (const parts of [[types, extensions], [extensions, types]]) {
    const parsed = parseSwiftInterface(parts.join('\n') + '\npublic func other() -> Other.Child', { moduleName: 'Demo' });
    const unit = swiftInterfaceToSdkIrUnit(parsed);
    const nested = unit.types.filter(t => t.name.endsWith('.Left.Child'));
    assert.equal(nested.length, 1);
    assert.equal(nested[0].name, 'Demo.Left.Child');
    assert.equal(nested[0].kind, HEX_KIND.OBJC_OR_SWIFT_OBJ);
    const child = makeHexTypeId({ baseTilId: nested[0].tid, kindTag: nested[0].kind });
    const echo = unit.functions.find(f => f.name === 'Demo.Left.Child.echo(_:)');
    assert.deepEqual(echo.paramHexTypes, [child]);
    assert.equal(echo.retHexType, child);
    assert.equal(unit.functions.find(f => f.name === 'Demo.other()').retHexType,
      makeHexTypeId({ baseTilId: TIL_PRIM.OBJC_ID, kindTag: HEX_KIND.OBJC_OR_SWIFT_OBJ }));
  }
});

test('#9993: a same-name alias can explicitly expose a unique nested nominal without a new type ID', () => {
  for (const scope of ['global', 'member']) {
    for (const prefix of ['', 'Demo.']) {
      const alias = 'public typealias Choice = ' + prefix + 'Outer.Choice';
      const global = scope === 'global';
      const source = `// swift-module-flags: -module-name Demo
public struct Outer { public enum Choice { } }
${global ? alias : ''}
public struct Menu {
  ${global ? '' : alias}
  public func view(_ x: Choice, b: ${global ? 'Demo' : 'Menu'}.Choice, c: Outer.Choice) -> Choice
}
public func other(_ x: Demo.${global ? '' : 'Menu.'}Choice) -> ${global ? '' : 'Menu.'}Choice
`;
      const parsed = JSON.parse(JSON.stringify(parseSwiftInterface(source)));
      const unit = swiftInterfaceToSdkIrUnit(parsed);
      const choice = makeHexTypeId({ baseTilId: 0x1001, kindTag: HEX_KIND.STRUCT });
      assert.deepEqual(unit.types.map(t => t.name), ['Demo.Outer', 'Demo.Choice', 'Demo.Menu']);
      const [view, other] = unit.functions;
      assert.deepEqual([...view.paramHexTypes, view.retHexType], Array(4).fill(choice));
      assert.deepEqual([other.paramHexTypes[0], other.retHexType], [choice, choice]);
    }
  }
});

test('#9993: ambiguous, cyclic and undefined aliases cannot acquire another declaration by spelling', () => {
  const unknown = makeHexTypeId({ baseTilId: TIL_PRIM.OBJC_ID, kindTag: HEX_KIND.OBJC_OR_SWIFT_OBJ });
  for (const [aliases, spelling] of [
    ['public typealias Choice = Other.Choice', 'Choice'],
    ['public typealias Choice = Choice', 'Choice'],
    ['public typealias Choice = Outer.Choice>', 'Choice'],
    ['public typealias Choice = Outer.Choice\npublic typealias Choice = Bad.Choice', 'Choice'],
    ['public typealias Choice = Bad.Choice\npublic typealias Choice = Outer.Choice', 'Choice'],
    ['public struct A { public typealias Choice = B.Choice }\npublic struct B { public typealias Choice = A.Choice }', 'A.Choice'],
    ['public class Extra { public class Choice { } }\npublic typealias Choice = Outer.Choice', 'Choice'],
  ]) {
    const unit = swiftInterfaceToSdkIrUnit(parseSwiftInterface(`// swift-module-flags: -module-name Demo
public struct Outer { public enum Choice { } }
${aliases}
public func get(_ x: ${spelling}, y: Demo.${spelling}) -> ${spelling}
`));
    const [fn] = unit.functions;
    assert.deepEqual([...fn.paramHexTypes, fn.retHexType], [unknown, unknown, unknown], aliases);
  }
});

test('#9993: a type sharing its module name keeps its own child when no module-level path exists', () => {
  const choice = tid => makeHexTypeId({ baseTilId: tid, kindTag: HEX_KIND.STRUCT });
  const unknown = makeHexTypeId({ baseTilId: TIL_PRIM.OBJC_ID, kindTag: HEX_KIND.OBJC_OR_SWIFT_OBJ });
  const lower = body => swiftInterfaceToSdkIrUnit(parseSwiftInterface('// swift-module-flags: -module-name Demo\n' + body));
  const tags = fn => [...fn.paramHexTypes, fn.retHexType];
  const root = 'public struct Demo { public enum Choice { } }\n';
  const use = 'public func use(_ x: Demo.Choice, y: Demo.Demo.Choice) -> Demo.Choice';
  assert.deepEqual(tags(lower(root + use).functions[0]), Array(3).fill(choice(0x1001)));
  const scoped = lower('public struct Outer {\n' + root +
    'public func local(_ x: Demo.Choice) -> Demo.Outer.Demo.Choice\n}\n' + use);
  assert.deepEqual(tags(scoped.functions[0]), [choice(0x1002), choice(0x1002)]);
  assert.deepEqual(tags(scoped.functions[1]), [unknown, unknown, unknown]);

  // A real module path wins; a sibling, an extension placeholder, or a
  // shadowing owner without the requested child cannot supply the type.
  const global = makeHexTypeId({ baseTilId: 0x1002, kindTag: HEX_KIND.OBJC_OR_SWIFT_OBJ });
  assert.deepEqual(tags(lower(root + 'public class Choice { }\n' + use).functions[0]), [global, choice(0x1001), global]);
  const shadow = lower(root + 'public struct Outer { public struct Demo { }\n' + use + '\n}');
  assert.deepEqual(tags(shadow.functions[0]), [unknown, choice(0x1001), unknown]);
  const placeholder = lower('public extension Demo { public enum Choice { } }\n' + use);
  assert.deepEqual(tags(placeholder.functions[0]), [unknown, choice(0x1001), unknown]);
});

test('#9993: an extension on a type sharing the module name uses a real local owner in either order', () => {
  const lower = body => swiftInterfaceToSdkIrUnit(parseSwiftInterface('// swift-module-flags: -module-name Demo\n' + body));
  const owner = 'public struct Demo { public class Choice { } }';
  const extension = `extension Demo.Choice {
    public init()
    @objc public func echo(_ x: Choice, y: Demo.Choice) -> Demo.Demo.Choice
  }`;
  const tail = 'public class C { }\npublic func last(_ x: C) -> C';
  for (const first of [false, true]) {
    const source = (first ? [extension, owner, tail] : [owner, extension, tail]).join('\n');
    const unit = lower(source);
    assert.deepEqual(unit, lower(source.replace('extension Demo.Choice', 'extension Demo.Demo.Choice')));
    assert.equal(unit.types.length, 3);
    const child = makeHexTypeId({ baseTilId: first ? 0x1000 : 0x1001, kindTag: HEX_KIND.OBJC_OR_SWIFT_OBJ });
    const next = makeHexTypeId({ baseTilId: 0x1002, kindTag: HEX_KIND.OBJC_OR_SWIFT_OBJ });
    const [init, echo, last] = unit.functions;
    assert.equal(init.retHexType, child);
    assert.deepEqual([...echo.paramHexTypes, echo.retHexType], [child, child, child]);
    assert.deepEqual([...last.paramHexTypes, last.retHexType], [next, next]);

    // A genuine module-level declaration still wins, including when it comes last.
    const actual = lower(source + '\npublic struct Choice { }');
    const root = actual.types.find(t => t.name === 'Demo.Choice');
    const nested = actual.types.find(t => t.name === 'Demo.Demo.Choice');
    const rootTag = makeHexTypeId({ baseTilId: root.tid, kindTag: HEX_KIND.STRUCT });
    const nestedTag = makeHexTypeId({ baseTilId: nested.tid, kindTag: HEX_KIND.OBJC_OR_SWIFT_OBJ });
    assert.equal(actual.functions[0].retHexType, rootTag);
    assert.deepEqual(actual.functions[1].paramHexTypes, [rootTag, rootTag]);
    assert.equal(actual.functions[1].retHexType, nestedTag);
  }
});

test('#9993: fallback extensions move their declared descendants together, not their siblings', () => {
  const lower = body => swiftInterfaceToSdkIrUnit(parseSwiftInterface(body, { moduleName: 'Demo' }));
  const root = 'public struct Demo { public class Choice { } }';
  const branch = 'extension Demo.Choice { public struct Seed { } }';
  const leaf = 'extension Demo.Choice.Seed { public func use(_ x: Seed, y: Demo.Demo.Choice.Seed) -> Seed }';
  const tail = 'public class C { }\npublic func last(_ x: C) -> C';
  for (const order of [[root, branch, leaf], [root, leaf, branch], [branch, root, leaf],
    [branch, leaf, root], [leaf, root, branch], [leaf, branch, root]]) {
    const source = [...order, tail].join('\n');
    const unit = lower(source);
    assert.deepEqual(unit, lower(source.replaceAll('extension Demo.Choice', 'extension Demo.Demo.Choice')));
    const [use, last] = unit.functions;
    const seed = unit.types.find(t => t.name === 'Demo.Seed');
    const value = makeHexTypeId({ baseTilId: seed.tid, kindTag: HEX_KIND.STRUCT });
    assert.deepEqual([...use.paramHexTypes, use.retHexType], [value, value, value]);
    assert.deepEqual(unit.types.map(t => t.tid), [0x1000, 0x1001, 0x1002, 0x1003]);
    assert.equal(last.retHexType, makeHexTypeId({ baseTilId: 0x1003, kindTag: HEX_KIND.OBJC_OR_SWIFT_OBJ }));
  }
  const unknown = makeHexTypeId({ baseTilId: TIL_PRIM.OBJC_ID, kindTag: HEX_KIND.OBJC_OR_SWIFT_OBJ });
  const missing = lower(`public struct Demo { }
extension Demo.Demo.Missing { public struct Seed { } }
extension Demo.Missing.Seed { public func missing() -> Seed }
`);
  assert.equal(missing.functions[0].retHexType, unknown);
  const sibling = lower([root, branch, 'extension Other.Choice.Seed { public func external() -> Seed }'].join('\n'));
  assert.equal(sibling.functions[0].retHexType, unknown);
});

test('#9993: short and fully qualified extension paths can alternate without extra nominal rows', () => {
  const lower = body => swiftInterfaceToSdkIrUnit(parseSwiftInterface(body, { moduleName: 'Demo' }));
  const owner = 'public struct Demo { public class Choice { } }';
  const pieces = [
    'extension Demo.Choice { public struct Seed { } }',
    'extension Demo.Choice.Seed { public enum State { } }',
    'extension Demo.Choice.Seed.State { public func state(_ s: State, seed: Seed) -> Choice }',
  ];
  const tail = 'public class C { }\npublic func last(_ x: C) -> C';
  const full = line => line.replace('extension Demo.', 'extension Demo.Demo.');
  const order = (parts, first) => (first ? [owner, ...parts, tail] : [...parts].reverse().concat(owner, tail)).join('\n');
  for (const first of [true, false]) {
    const canonical = lower(order(pieces.map(full), first));
    assert.equal(canonical.types.length, 5);
    for (let mask = 0; mask < 8; mask++) {
      const mixed = pieces.map((line, i) => (mask & (1 << i)) ? full(line) : line);
      assert.deepEqual(lower(order(mixed, first)), canonical, 'qualification mask ' + mask);
    }
  }
});
