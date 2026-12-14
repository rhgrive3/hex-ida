import assert from 'node:assert/strict';
import test from 'node:test';
import { CALL_CONV } from '../js/analysis/types/core/til-lite-data.js';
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
