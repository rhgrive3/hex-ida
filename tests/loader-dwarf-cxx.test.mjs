import test from 'node:test';
import assert from 'node:assert/strict';
import { analyzedFixture } from './helpers/loader-dwarf.mjs';

// Ground truth: tests/fixtures/loader-truth/mini.cpp and nodes.cpp.
const fields = (def) => def.fields.map((f) => `${f.offset} ${f.type} ${f.name}`);

for (const name of ['a64-dw5.so', 'arm-dw5.so']) {
  test(`C++ prototypes keep references, member pointers and enums (${name})`, async () => {
    const { signature, analysis } = await analyzedFixture(name);
    assert.equal(signature('_Z9take_rrefO5PointM5ShapeiPKS_'), 'int take_rref(struct Point && p, int Shape::* member, const struct Point * q)');
    assert.equal(signature('use_inline'), 'int use_inline(int seed, enum Plain plain)');
    // REG-DWARF-THUNK-VOID: the DIE of Shape's `weight` thunk has no name.
    assert.equal(signature('_ZThn16_N5Shape6weightEv') ?? signature('_ZThn8_N5Shape6weightEv'), null);
    assert.ok(Object.values(analysis.funcPrototypes).every((p) => p.name));
  });

  test(`REG-DWARF-BASE-MEMBERS inherited members are placed in the derived object (${name})`, async () => {
    const { analysis } = await analyzedFixture(name);
    const wide = name.startsWith('a64');
    assert.deepEqual(fields(analysis.dwarfTypes.Shape), wide ? [
      '0 void * * _vptr_Base', '8 int32_t id', '16 void * * _vptr_Other', '24 int64_t mass', '32 struct Point origin', '40 void * callback',
    ] : [
      '0 void * * _vptr_Base', '4 int32_t id', '8 void * * _vptr_Other', '12 int32_t mass', '16 struct Point origin', '24 void * callback',
    ]);
    const point = analysis.dwarfTypes.Point.fields;
    assert.deepEqual(point.map((f) => [f.name, f.offset, f.isBitfield === true]), [['x', 0, false], ['y', 4, false], ['mode', 6, false], ['flags', 4, true], ['rest', 4, true]]);
    assert.equal(point[2].type, 'uint8_t', '`enum class Mode : unsigned char` is unsigned');
  });

  test(`enumerators and globals reached through .debug_addr (${name})`, async () => {
    const { analysis, address } = await analyzedFixture(name);
    assert.deepEqual(analysis.dwarfEnums.get('Mode').enumerators, [{ name:'Idle', value:1n }, { name:'Busy', value:4n }, { name:'Done', value:200n }]);
    assert.deepEqual(analysis.dwarfEnums.get('Plain').enumerators, [{ name:'PlainA', value:-2n }, { name:'PlainB', value:7n }]);
    for (const [symbol, type] of [['global_table', 'int32_t[4]'], ['global_point', 'struct Point'], ['global_names', 'char *[2]']]) {
      const info = analysis.dwarfGlobals.get(address(symbol).toString(16));
      assert.deepEqual([info?.name, info?.cType], [symbol, type]);
    }
  });
}

test('REG-DWARF-SAME-NAME two layouts named Node do not share members', async () => {
  const { analysis, address } = await analyzedFixture('nodes.o');
  const pointee = (symbol) => analysis.dwarfTypes[analysis.functionDwarfTypes[String(address(symbol))].params.n.structName];
  assert.deepEqual(pointee('_ZN2ui4leftEPNS_4NodeE').fields.map((f) => f.name), ['x', 'y', 'child']);
  assert.deepEqual(pointee('_ZN3net7peer_ofEPNS_4NodeE').fields.map((f) => f.name), ['peer', 'name']);
});

test('a template instance has members although its name is not a C identifier', async () => {
  const { analysis, address, signature } = await analyzedFixture('nodes.o');
  assert.equal(signature('_Z4lastR3VecIsLi4EE'), 'int last(struct Vec<short, 4> & v)');
  const { structName } = analysis.functionDwarfTypes[String(address('_Z4lastR3VecIsLi4EE'))].params.v;
  assert.equal(structName, 'Vec_short_4');
  assert.deepEqual(fields(analysis.dwarfTypes[structName]), ['0 int16_t[4] data', '8 int32_t used']);
});

test('REG-DWARF-SAME-NAME layouts that differ only in member types or bases stay apart', async () => {
  const { analysis, address } = await analyzedFixture('members.o');
  const pointee = (symbol) => analysis.dwarfTypes[Object.values(analysis.functionDwarfTypes[String(address(symbol))].params)[0].structName];
  assert.equal(pointee('_ZN2ui5firstEPNS_4PairE').fields[0].isPointer, true);
  assert.equal(pointee('_ZN3net6secondEPNS_4PairE').fields[0].type, 'double');
  assert.equal(pointee('_ZN1a4leftEPNS_4LeafE').fields[0].inheritedFrom, 'Left');
  assert.equal(pointee('_ZN1b5rightEPNS_4LeafE').fields[0].inheritedFrom, 'Right');
});

test('REG-DWARF-ARRAY-COUNT an array counts the same however the compiler writes its length', async () => {
  const { analysis, address } = await analyzedFixture('arrays.so');
  const types = (symbol) => Object.values(analysis.functionDwarfTypes[String(address(symbol))].params).map((p) => p.structName);
  const [first, second] = [types('first'), types('second')];
  assert.deepEqual([first[0], second[0]], ['Buffer', 'Buffer']);
  assert.notEqual(first[1], second[1], 'data[3] and data[4] are different layouts');
});
