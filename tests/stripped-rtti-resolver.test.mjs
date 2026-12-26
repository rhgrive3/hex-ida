import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { getWasmCallCount } from '../js/core/wasm-telemetry.js';
import { reindexSlots, projectSlots } from '../js/analysis/cxx/auto-rtti-wasm.js';

import {
  resolveStrippedCxxRtti,
  decodeStrippedPointer,
  splitCppClassPath,
} from '../js/analysis/cxx/stripped-rtti-resolver.js';

function writeCString(buf, off, str) {
  for (let i = 0; i < str.length; i++) buf[off + i] = str.charCodeAt(i);
  buf[off + str.length] = 0;
}

function encodeChainedOffset64(va, imageBase) {
  return (va - imageBase) & 0xfffffffffn;
}

function encodeChainedBind64(ordinal) {
  return (1n << 63n) | (BigInt(ordinal) & 0xffffffn);
}

describe('stripped-rtti-resolver (Track T1)', () => {
  it('handles empty / null / invalid inputs safely (fail-closed)', () => {
    for (const input of [undefined, null, {}, { vtables: [] }]) {
      const res = resolveStrippedCxxRtti(input);
      assert.equal(res.classes.length, 0);
      assert.equal(res.byFunction.size, 0);
      assert.equal(res.byRttiVa.size, 0);
      assert.equal(res.completeness, 'complete');
      assert.equal(res.truncated, false);
    }
  });

  it('decodes Mach-O chained_offset (format 6), arm64e (format 1/7/12), relative32, and PAC pointers', () => {
    const imageBase = 0x100000000n;

    // Format 6 rebase & bind
    const f6Rebase = decodeStrippedPointer(encodeChainedOffset64(0x1001A5384n, imageBase), 0x100200000n, {
      encoding: 'chained_offset',
      pointerFormat: 6,
      imageBase,
    });
    assert.equal(f6Rebase.isBind, false);
    assert.equal(f6Rebase.va, 0x1001A5384n);

    const f6Bind = decodeStrippedPointer(encodeChainedBind64(42), 0x100200000n, {
      encoding: 'chained_offset',
      pointerFormat: 6,
      imageBase,
    });
    assert.equal(f6Bind.isBind, true);
    assert.equal(f6Bind.ordinal, 42);

    // arm64e format 12: auth rebase (bit63=1, bit62=0), unauth rebase (bit63=0, bit62=0), bind (bit62=1)
    const authRebase = decodeStrippedPointer((1n << 63n) | 0x12340n, 0x100200000n, {
      pointerFormat: 12,
      imageBase,
    });
    assert.equal(authRebase.isBind, false);
    assert.equal(authRebase.va, imageBase + 0x12340n);

    const unauthRebase = decodeStrippedPointer(0x55000n, 0x100200000n, {
      pointerFormat: 12,
      imageBase,
    });
    assert.equal(unauthRebase.isBind, false);
    assert.equal(unauthRebase.va, imageBase + 0x55000n);

    const arm64eBind = decodeStrippedPointer((1n << 62n) | 0x12345n, 0x100200000n, {
      pointerFormat: 12,
      imageBase,
    });
    assert.equal(arm64eBind.isBind, true);
    assert.equal(arm64eBind.ordinal, 0x12345);

    const arm64eBindFmt7 = decodeStrippedPointer((1n << 62n) | 0x12345n, 0x100200000n, {
      pointerFormat: 7,
      imageBase,
    });
    assert.equal(arm64eBindFmt7.isBind, true);
    assert.equal(arm64eBindFmt7.ordinal, 0x2345); // 16-bit mask for format 7

    // relative32
    const rel = decodeStrippedPointer(BigInt.asUintN(32, -0x100n), 0x100001000n, {
      encoding: 'relative32',
    });
    assert.equal(rel.isBind, false);
    assert.equal(rel.va, 0x100000f00n);

    // PAC strip on absolute
    const pac = decodeStrippedPointer(0xabcd0001001A5384n, 0x100200000n, {
      encoding: 'absolute',
      stripPac: true,
    });
    assert.equal(pac.va, 0x1001A5384n);
  });

  it('resolves stripped Mach-O chained_offset RTTI, single/VMI inheritance, pure virtual slots, primaryOwner, and ICF sharing', () => {
    const imageBase = 0x100000000n;
    const textLo = 0x100001000n;
    const textHi = 0x100010000n;
    const cstrVa = 0x100020000n;
    const constVa = 0x100030000n;

    const bytes = new Uint8Array(0x4000);
    const dv = new DataView(bytes.buffer);
    const cstrOff = 0x0000;
    const constOff = 0x1000;

    // _ZTS strings
    writeCString(bytes, cstrOff + 0x00, 'N4Game6System4Coin8AbstructE');
    writeCString(bytes, cstrOff + 0x40, 'N4Game6System4Coin7DerivedE');
    writeCString(bytes, cstrOff + 0x80, 'N4Game5Audio5MixerE');
    writeCString(bytes, cstrOff + 0xc0, 'N4Game5Multi3SubE');

    const tiBaseVa = constVa + 0x000n;
    const tiDerivedVa = constVa + 0x040n;
    const tiAudioVa = constVa + 0x080n;
    const tiVmiVa = constVa + 0x0c0n;

    // Base typeinfo (__class_type_info, vptr is chained bind ordinal 1)
    dv.setBigUint64(constOff + 0x000, encodeChainedBind64(1), true);
    dv.setBigUint64(constOff + 0x008, encodeChainedOffset64(cstrVa + 0x00n, imageBase), true);

    // Derived typeinfo (__si_class_type_info -> Base)
    dv.setBigUint64(constOff + 0x040, encodeChainedBind64(2), true);
    dv.setBigUint64(constOff + 0x048, encodeChainedOffset64(cstrVa + 0x40n, imageBase), true);
    dv.setBigUint64(constOff + 0x050, encodeChainedOffset64(tiBaseVa, imageBase), true);

    // Unrelated Audio::Mixer typeinfo (__class_type_info)
    dv.setBigUint64(constOff + 0x080, encodeChainedBind64(1), true);
    dv.setBigUint64(constOff + 0x088, encodeChainedOffset64(cstrVa + 0x80n, imageBase), true);

    // VMI multiple inheritance typeinfo: Multi::Sub inherits from Base + Audio::Mixer
    dv.setBigUint64(constOff + 0x0c0, encodeChainedBind64(3), true);
    dv.setBigUint64(constOff + 0x0c8, encodeChainedOffset64(cstrVa + 0xc0n, imageBase), true);
    dv.setUint32(constOff + 0x0d0, 0, true); // flags
    dv.setUint32(constOff + 0x0d4, 2, true); // base_count = 2
    dv.setBigUint64(constOff + 0x0d8, encodeChainedOffset64(tiBaseVa, imageBase), true);
    dv.setBigInt64(constOff + 0x0e0, 0x02n, true); // offset 0, public
    dv.setBigUint64(constOff + 0x0e8, encodeChainedOffset64(tiAudioVa, imageBase), true);
    dv.setBigInt64(constOff + 0x0f0, (0x10n << 8n) | 0x02n, true); // offset 0x10, public

    // Function VAs
    const fnInherited = 0x100002000n;
    const fnOverridden = 0x100002040n;
    const fnSharedIcf = 0x100002080n;
    const fnAfterPure = 0x1000020c0n;

    // Base vtable at constOff + 0x200: [fnInherited, pureVirtualBind, fnAfterPure]
    const vtBaseOff = 0x200;
    dv.setBigUint64(constOff + vtBaseOff + 0, encodeChainedOffset64(fnInherited, imageBase), true);
    dv.setBigUint64(constOff + vtBaseOff + 8, encodeChainedBind64(99), true); // pure virtual bind
    dv.setBigUint64(constOff + vtBaseOff + 16, encodeChainedOffset64(fnAfterPure, imageBase), true);

    // Derived vtable at constOff + 0x240: [fnInherited, fnOverridden, fnSharedIcf]
    const vtDerivedOff = 0x240;
    dv.setBigUint64(constOff + vtDerivedOff + 0, encodeChainedOffset64(fnInherited, imageBase), true);
    dv.setBigUint64(constOff + vtDerivedOff + 8, encodeChainedOffset64(fnOverridden, imageBase), true);
    dv.setBigUint64(constOff + vtDerivedOff + 16, encodeChainedOffset64(fnSharedIcf, imageBase), true);

    // Audio vtable at constOff + 0x280: [fnSharedIcf]
    const vtAudioOff = 0x280;
    dv.setBigUint64(constOff + vtAudioOff + 0, encodeChainedOffset64(fnSharedIcf, imageBase), true);

    // VMI vtable at constOff + 0x2c0: [fnInherited]
    const vtVmiOff = 0x2c0;
    dv.setBigUint64(constOff + vtVmiOff + 0, encodeChainedOffset64(fnInherited, imageBase), true);

    const image = {
      bytes,
      imageBase,
      sections: [
        { name: '__cstring', segname: '__TEXT', addr: cstrVa, size: 0x1000, offset: cstrOff, fileSize: 0x1000 },
        { name: '__const', segname: '__DATA_CONST', addr: constVa, size: 0x2000, offset: constOff, fileSize: 0x2000 },
      ],
    };

    const res = resolveStrippedCxxRtti({
      vtables: [
        { vtableOff: vtBaseOff, va: constVa + BigInt(vtBaseOff), entryCount: 3, offsetToTop: 0, hasRtti: true, rttiVa: tiBaseVa, encoding: 'chained_offset' },
        { vtableOff: vtDerivedOff, va: constVa + BigInt(vtDerivedOff), entryCount: 3, offsetToTop: 0, hasRtti: true, rttiVa: tiDerivedVa, encoding: 'chained_offset' },
        { vtableOff: vtAudioOff, va: constVa + BigInt(vtAudioOff), entryCount: 1, offsetToTop: 0, hasRtti: true, rttiVa: tiAudioVa, encoding: 'chained_offset' },
        { vtableOff: vtVmiOff, va: constVa + BigInt(vtVmiOff), entryCount: 1, offsetToTop: 0, hasRtti: true, rttiVa: tiVmiVa, encoding: 'chained_offset' },
      ],
      image,
      imageBase,
      textLo,
      textHi,
      pointerFormat: 6,
    });

    assert.equal(res.stats.uniqueClasses, 4);
    assert.equal(res.completeness, 'complete');

    // Inherited function across Base, Derived, VMI -> primaryOwner must be ancestor Base
    const inhLink = res.byFunction.get(fnInherited);
    assert.equal(inhLink.primaryOwner, 'Game::System::Coin::Abstruct');
    assert.equal(inhLink.isShared, false);
    assert.equal(inhLink.slotIndex, 0);

    // Pure virtual bind at slot 1 must not shift fnAfterPure from slot 2
    const afterPureLink = res.byFunction.get(fnAfterPure);
    assert.equal(afterPureLink.primaryOwner, 'Game::System::Coin::Abstruct');
    assert.equal(afterPureLink.slotIndex, 2);

    // Overridden method belongs to Derived
    const ovLink = res.byFunction.get(fnOverridden);
    assert.equal(ovLink.primaryOwner, 'Game::System::Coin::Derived');
    assert.equal(ovLink.slotIndex, 1);

    // Unrelated ICF sharing between Derived and Audio::Mixer -> primaryOwner null, isShared true
    const sharedLink = res.byFunction.get(fnSharedIcf);
    assert.equal(sharedLink.primaryOwner, null);
    assert.equal(sharedLink.isShared, true);
    assert.deepEqual(sharedLink.sharedOwners, ['Game::Audio::Mixer', 'Game::System::Coin::Derived']);

    // VMI class resolved both base classes
    const vmiCls = res.byRttiVa.get(tiVmiVa);
    assert.deepEqual(vmiCls.baseClassNames, ['Game::System::Coin::Abstruct', 'Game::Audio::Mixer']);
  });

  it('guards against cyclic inheritance (A -> B -> A) without infinite loops', () => {
    const cstrVa = 0x20000n;
    const constVa = 0x30000n;
    const bytes = new Uint8Array(0x2000);
    const dv = new DataView(bytes.buffer);
    writeCString(bytes, 0x00, '1A');
    writeCString(bytes, 0x10, '1B');

    // A -> B and B -> A cycle
    const tiA = constVa + 0x00n;
    const tiB = constVa + 0x40n;
    dv.setBigUint64(0x1000 + 0x08, cstrVa + 0x00n, true);
    dv.setBigUint64(0x1000 + 0x10, tiB, true);
    dv.setBigUint64(0x1000 + 0x48, cstrVa + 0x10n, true);
    dv.setBigUint64(0x1000 + 0x50, tiA, true);

    const fn = 0x10000n;
    dv.setBigUint64(0x1000 + 0x80, fn, true);
    dv.setBigUint64(0x1000 + 0x90, fn, true);

    const res = resolveStrippedCxxRtti({
      vtables: [
        { vtableOff: 0x80, va: constVa + 0x80n, entryCount: 1, offsetToTop: 0, hasRtti: true, rttiVa: tiA, encoding: 'absolute' },
        { vtableOff: 0x90, va: constVa + 0x90n, entryCount: 1, offsetToTop: 0, hasRtti: true, rttiVa: tiB, encoding: 'absolute' },
      ],
      image: {
        bytes,
        sections: [
          { name: '__cstring', va: cstrVa, fileOffset: 0, size: 0x1000 },
          { name: '__const', va: constVa, fileOffset: 0x1000, size: 0x1000 },
        ],
      },
      textLo: 0x10000n,
      textHi: 0x11000n,
    });

    assert.equal(res.stats.uniqueClasses, 2);
    assert.equal(res.byFunction.get(fn).isShared, true);
  });

  it('rejects zerofill sections, non-ASCII _ZTS, and splits template names safely', () => {
    assert.deepEqual(
      splitCppClassPath('std::vector<Game::Item>::iterator'),
      ['std', 'vector<Game::Item>', 'iterator'],
    );

    const bytes = new Uint8Array(0x100);
    const dv = new DataView(bytes.buffer);
    // Non-ASCII _ZTS
    bytes[0] = 0xff;
    bytes[1] = 0xfe;
    bytes[2] = 0;
    dv.setBigUint64(0x28, 0x10000n, true);

    const res = resolveStrippedCxxRtti({
      vtables: [
        { vtableOff: 0x40, va: 0x10040n, entryCount: 1, offsetToTop: 0, hasRtti: true, rttiVa: 0x10020n, encoding: 'absolute' },
        // Zerofill section reference (fileSize = 0)
        { vtableOff: 0x0, va: 0x90000n, entryCount: 1, offsetToTop: 0, hasRtti: true, rttiVa: 0x90020n, encoding: 'absolute' },
      ],
      image: {
        bytes,
        sections: [
          { name: '__const', va: 0x10000n, fileOffset: 0, size: 0x100, fileSize: 0x100 },
          { name: '__bss', va: 0x90000n, fileOffset: 0, size: 0x1000, fileSize: 0 },
        ],
      },
      textLo: 0x2000n,
      textHi: 0x3000n,
    });

    assert.equal(res.stats.uniqueClasses, 0);
  });

  it('merges mixed chained_offset + absolute duplicate fnVa and enforces LazyRttiFunctionMap & FastFuncLink contracts', () => {
    const imageBase = 0x100000000n;
    const textLo = 0x100001000n;
    const textHi = 0x100010000n;
    const cstrVa = 0x100020000n;
    const constVa = 0x100030000n;
    const bytes = new Uint8Array(0x4000);
    const dv = new DataView(bytes.buffer);
    const cstrOff = 0x0000;
    const constOff = 0x1000;

    writeCString(bytes, cstrOff + 0x00, 'N4Game5AlphaE');
    writeCString(bytes, cstrOff + 0x40, 'N4Game4BetaE');

    const tiAlpha = constVa + 0x000n;
    const tiBeta = constVa + 0x040n;
    dv.setBigUint64(constOff + 0x000, encodeChainedBind64(1), true);
    dv.setBigUint64(constOff + 0x008, encodeChainedOffset64(cstrVa + 0x00n, imageBase), true);
    dv.setBigUint64(constOff + 0x040, 0n, true);
    dv.setBigUint64(constOff + 0x048, cstrVa + 0x40n, true);

    const fnShared = 0x100002000n;
    const fnOnlyA = 0x100002040n;
    // Alpha vtable uses chained_offset
    dv.setBigUint64(constOff + 0x200, encodeChainedOffset64(fnShared, imageBase), true);
    dv.setBigUint64(constOff + 0x208, encodeChainedOffset64(fnOnlyA, imageBase), true);
    // Beta vtable uses absolute encoding for the same fnShared
    dv.setBigUint64(constOff + 0x240, fnShared, true);

    const options = {
      vtables: [
        { vtableOff: 0x200, va: constVa + 0x200n, entryCount: 2, offsetToTop: 0, hasRtti: true, rttiVa: tiAlpha, encoding: 'chained_offset' },
        { vtableOff: 0x240, va: constVa + 0x240n, entryCount: 1, offsetToTop: 0, hasRtti: true, rttiVa: tiBeta, encoding: 'absolute' },
      ],
      image: {
        bytes,
        imageBase,
        sections: [
          { name: '__cstring', segname: '__TEXT', addr: cstrVa, size: 0x1000, offset: cstrOff, fileSize: 0x1000 },
          { name: '__const', segname: '__DATA_CONST', addr: constVa, size: 0x2000, offset: constOff, fileSize: 0x2000 },
        ],
      },
      imageBase,
      textLo,
      textHi,
      pointerFormat: 6,
    };

    const before=getWasmCallCount('auto_rtti_projection');
    const res=resolveStrippedCxxRtti(options);
    const projected=resolveStrippedCxxRtti({...options,autoWasm:true});
    assert.ok(getWasmCallCount('auto_rtti_projection')>before);
    assert.deepEqual([...projected.byFunction.keys()],[...res.byFunction.keys()]);
    assert.deepEqual([...projected.byFunction],[...res.byFunction]);
    assert.deepEqual(projected.classes.map(c=>c.methods),res.classes.map(c=>c.methods));
    const link=projected.byFunction.get(fnOnlyA);
    assert.equal(projected.byFunction.delete(fnOnlyA),true);
    assert.equal(projected.byFunction.has(fnOnlyA),false);
    projected.byFunction.set(fnOnlyA,link);
    assert.equal(projected.byFunction.get(fnOnlyA),link);
    projected.byFunction.clear();
    assert.equal(projected.byFunction.size,0);

    // Mixed encoding duplicate fnShared must be merged as ICF-shared across Alpha and Beta
    assert.equal(res.byFunction.size, 2);
    const shared = res.byFunction.get(fnShared);
    assert.equal(shared.primaryOwner, null);
    assert.equal(shared.isShared, true);
    assert.deepEqual(shared.sharedOwners, ['Game::Alpha', 'Game::Beta']);

    // FastFuncLink must not leak internal state via Object.keys
    const onlyA = res.byFunction.get(fnOnlyA);
    assert.equal(onlyA.primaryOwner, 'Game::Alpha');
    assert.equal(Object.keys(onlyA).includes('_headPos'), false);
    assert.equal(Object.keys(onlyA).includes('_allOwnersCache'), false);

    // LazyRttiFunctionMap Map contract: delete / set / clear
    assert.equal(res.byFunction.delete(fnOnlyA), true);
    assert.equal(res.byFunction.has(fnOnlyA), false);
    assert.equal(res.byFunction.size, 1);
    res.byFunction.set(fnOnlyA, onlyA);
    assert.equal(res.byFunction.size, 2);
    res.byFunction.clear();
    assert.equal(res.byFunction.size, 0);
    assert.equal(res.byFunction.has(fnShared), false);
  });
});


it('REG-RTTI-PROJECTION: collision chains survive native rehash and retain original head positions',()=>{
  const oldKeys=Int32Array.of(0,4,36,0), oldHeads=Int32Array.of(0,83,91,0);
  const keys=new Int32Array(8), heads=new Int32Array(8);
  reindexSlots(oldKeys,oldHeads,keys,heads,2);
  const base=0x8100000000000000n;
  const slots=projectSlots(keys,base,base,base+64n);
  assert.equal(slots.size,2);
  assert.equal(heads[slots.get(base+4n)],83);
  assert.equal(heads[slots.get(base+36n)],91);
  assert.throws(()=>projectSlots(keys,base,base,base+36n),{code:'AUTO_WASM_REQUIRED'});
  assert.throws(()=>reindexSlots(oldKeys,oldHeads,keys,heads,3),{code:'AUTO_WASM_REQUIRED'});
});

it('REG-RTTI-SLOT-PLAN: native section and boundary decisions preserve unaligned and duplicate markers',()=>{
  const base=0x8020000000000001n, table=base+128n;
  const bytes=new Uint8Array(256), view=new DataView(bytes.buffer);
  writeCString(bytes,0,'3Box');
  view.setBigUint64(40,base,true);
  for(let i=0;i<6;++i) view.setBigUint64(128+8*i,0x4000n+BigInt(i*4),true);
  const options={
    sections:[{va:base+240n,bytes:new Uint8Array(8)},{va:base,bytes:new Uint8Array(256)},{va:base,bytes}],
    vtables:[
      {va:table,entryCount:2,hasRtti:true,rttiVa:base+32n},
      {rttiVa:table+8n}, {rttiVa:table+20n}, {rttiVa:table+32n},
      {va:table+40n,hasRtti:true}, {va:table+40n,hasRtti:true},
    ],
    textLo:0x4000n,textHi:0x4100n,stripPac:false,
  };
  const before=getWasmCallCount('auto_rtti_slot_plan');
  const expected=resolveStrippedCxxRtti(options);
  const result=resolveStrippedCxxRtti({...options,autoWasm:true});
  assert.deepEqual([...result.byFunction.keys()],[0x4000n,0x4004n,0x4008n]);
  assert.deepEqual([...result.byFunction],[...expected.byFunction]);
  assert.equal(getWasmCallCount('auto_rtti_slot_plan'),before+1);
  assert.throws(()=>resolveStrippedCxxRtti({...options,autoWasm:true,
    vtables:[...options.vtables,{rttiVa:(1n<<64n)+table+16n}]}),{code:'AUTO_WASM_REQUIRED'});
});

it('REG-RTTI-SLOT-PLAN: later pages can shorten relative32 scans without cutting guaranteed slots',async()=>{
  const {planSlots}=await import('../js/analysis/cxx/auto-rtti-wasm.js');
  const table=0x2000n;
  const tables=new Array(196609);
  tables[0]={va:table,hasRtti:true,rttiVa:0x1000n,entryCount:1,encoding:'relative32'};
  tables[1]={...tables[0],encoding:'absolute'};
  tables[2]={...tables[0],entryCount:10};
  tables[3]={rttiVa:table+24n};
  tables[196608]={rttiVa:table+12n};
  const result=planSlots([],tables,v=>v.va,v=>v,Number,8,0,8,false,0n,new Set());
  assert.equal(result[0].limit,3);
  assert.equal(result[1].limit,3);
  assert.equal(result[2].limit,8);
  assert.equal(result[2].truncated,true);
  assert.equal(result[2].minimum,8);
});

it('REG-RTTI-BATCH: grouped reads keep callbacks, mutable bytes, holes and packed slot order', () => {
  const imageBase=0x100000000n, dataVa=imageBase+0x20000n, count=300;
  const dataBytes=new Uint8Array(count*96), dv=new DataView(dataBytes.buffer);
  const vtables=Array.from({length:count},(_,i)=>{
    const off=i*96;
    writeCString(dataBytes,off,'4Box'+(i%10));
    dv.setBigUint64(off+16,encodeChainedBind64(i),true);
    dv.setBigUint64(off+24,0x20000n+BigInt(off),true);
    dv.setBigUint64(off+64,0x2000n+BigInt(i*16),true);
    dv.setBigUint64(off+80,encodeChainedBind64(9),true);
    return {va:dataVa+BigInt(off+64),entryCount:3,hasRtti:true,rttiVa:dataVa+BigInt(off+16),encoding:'chained_offset'};
  });
  const callbacks=[];
  const domains=['auto_rtti_type','auto_rtti_name','auto_rtti_bases','auto_rtti_slots'];
  const before=domains.map(getWasmCallCount);
  const result=resolveStrippedCxxRtti({
    autoWasm:true,imageBase,dataBytes,dataVa,vtables,textLo:imageBase+0x1000n,textHi:imageBase+0x4000n,
    pointerFormat:6,resolveBindSymbol(index) {
      callbacks.push(index);
      if(index===1) {
        writeCString(dataBytes,192,'3Cat');
        writeCString(dataBytes,288+8,'3Dog');
        dv.setBigUint64(288+24,0x20000n+296n,true);
        dv.setBigUint64(64,0n,true);
        dv.setBigUint64(192+64,0x1000n,true);
      }
      return '__class_type_info';
    },
  });
  assert.deepEqual(callbacks,Array.from({length:count},(_,i)=>i));
  assert.equal(result.byFunction.get(imageBase+0x2000n).primaryOwner,'Box0');
  assert.equal(result.byFunction.get(imageBase+0x1000n).primaryOwner,'Cat');
  assert.equal(result.byFunction.get(imageBase+0x2030n).primaryOwner,'Dog');
  assert.equal(result.byFunction.size,count);
  assert.equal(result.byFunction.has(imageBase+0x2020n),false);
  assert.deepEqual(result.classes.at(-1).methods.map(m=>[m.slotIndex,!!m.isPureVirtualBind]),[[0,false],[2,true]]);
  for(const [i,d] of domains.entries()) {
    const calls=getWasmCallCount(d)-before[i];
    assert.ok(calls>0 && calls<10,d+' used '+calls+' calls');
  }
});

it('REG-RTTI-BATCH: only numeric format 6 suppresses chained decoding for absolute descriptors', () => {
  const imageBase=0x100000000n, dataVa=imageBase+0x20000n;
  const low=new Uint8Array(16), high=new Uint8Array(64);
  writeCString(low,0,'3Cat');
  writeCString(high,0,'3Box');
  new DataView(high.buffer).setBigUint64(24,0x20000n,true);
  const read=pointerFormat=>resolveStrippedCxxRtti({
    autoWasm:true,imageBase,pointerFormat,
    sections:[{va:0x20000n,bytes:low},{va:dataVa,bytes:high}],
    vtables:[{va:dataVa+40n,hasRtti:true,rttiVa:dataVa+16n,encoding:'absolute'}],
  }).classes[0].className;
  assert.equal(read(6),'Cat');
  assert.equal(read('6'),'Box');
});

it('REG-RTTI-BATCH: a repeated symbol cannot mask a mode switch in a bind callback', () => {
  const dataVa=0x20000n, dataBytes=new Uint8Array(128), dv=new DataView(dataBytes.buffer);
  writeCString(dataBytes,0,'3Cat');
  const vtables=[16,48].map((offset,i)=>{
    dv.setBigUint64(offset,encodeChainedBind64(i),true);
    dv.setBigUint64(offset+8,dataVa,true);
    return {rttiVa:dataVa+BigInt(offset),hasRtti:true};
  });
  const saved=globalThis.HEX_ENGINE;
  try {
    let calls=0;
    assert.throws(()=>resolveStrippedCxxRtti({
      autoWasm:true,dataVa,dataBytes,vtables,imageBase:0x1000n,
      resolveBindSymbol() {
        if(++calls===2) globalThis.HEX_ENGINE='js';
        return '__class_type_info';
      },
    }), {code:'AUTO_WASM_REQUIRED',domain:'auto_rtti_bases'});
    assert.equal(calls,2);
  } finally {
    if(saved===undefined) delete globalThis.HEX_ENGINE;
    else globalThis.HEX_ENGINE=saved;
  }
});

it('REG-RTTI-PACKED-OWNERS: reject a cyclic slot chain and malformed batch lengths', async () => {
  const {getHexEngineExports}=await import('../js/core/hex-engine-wasm.js');
  const ex=getHexEngineExports(), ptr=ex.hex_engine_scratch_alloc(17000);
  assert.ok(ptr);
  try {
    const words=new Int32Array(ex.memory.buffer,ptr,4250);
    // Three slots link 2 -> 1 -> 0. Slot 2 belongs to a secondary table,
    // so the primary slot must remain 5 even though its index is smaller.
    const rows=[1,3,3, 0,1,0, 0,0,-8, 0x1000,2, -1,7,0,0x10005,1,0x20001, 0,0,0];
    const run=()=>ex.hex_auto_rtti_owners(ptr,4*(15+rows.length),2,0,rows.length,3);
    words.fill(0);
    words.set(rows,3);
    words[3+15]=2;
    assert.equal(run(),-1);
    words.set(rows,3);
    assert.equal(run(),0x40000002);
    assert.deepEqual([...words.slice(12,14)],[-2,5]);
    assert.deepEqual([...words.slice(20,22)],[1,0]);
    words[0]=2;
    words[1]=1;
    assert.equal(ex.hex_auto_rtti_slots(ptr,28,1,1,8,5,0,0,0n,0n,1n,2n,0),-1);
    words[2]=537;
    assert.equal(ex.hex_auto_rtti_type(ptr,984,0n,0n,0n,0n,8,0,0,0,0,1,4),-1);
    words[16992/4]=258;
    assert.equal(ex.hex_auto_rtti_name(ptr,17000,0x40000001),-1);
  } finally { ex.hex_engine_scratch_reset(); }
});

it('REG-RTTI-COLUMNS: wide slot indices survive batched decoding and link to the original table', () => {
  const imageBase=0x100000000n, dataVa=imageBase+0x20000n;
  const last=65536, end=128+8*(last+1);
  const dataBytes=new Uint8Array(end+64), dv=new DataView(dataBytes.buffer);
  writeCString(dataBytes,0,'3Cat');
  dv.setBigUint64(24,0x20000n,true);
  dv.setBigUint64(128+8*last,0x1000n,true);
  dv.setBigUint64(end+16,0x1000n,true);
  const options={
    imageBase,dataVa,dataBytes,textLo:imageBase+0x1000n,textHi:imageBase+0x2000n,
    maxSlotsPerVtable:last+1,
    vtables:[128,end+16].map((offset,i)=>({
      hasRtti:true,encoding:'chained_offset',entryCount:i?1:last+1,
      rttiVa:dataVa+16n,va:dataVa+BigInt(offset),offsetToTop:i?-8:0,
    })),
  };
  const before=getWasmCallCount('auto_rtti_slots');
  const result=resolveStrippedCxxRtti({...options,autoWasm:true});
  const manual=resolveStrippedCxxRtti(options);
  const fn=result.byFunction.get(imageBase+0x1000n);
  assert.equal(fn.slotIndex,last);
  assert.deepEqual(fn.allOwners,manual.byFunction.get(fn.fnVa).allOwners);
  assert.deepEqual(result.classes[0].methods,manual.classes[0].methods);
  assert.equal(getWasmCallCount('auto_rtti_slots')-before,1);
});

it('REG-RTTI-INDEX-WINDOW: repeated keys fit one upload and a full prefix rehashes before resuming', async () => {
  const {indexSlots}=await import('../js/analysis/cxx/auto-rtti-wasm.js');
  const state={
    slotFnOff:Int32Array.of(4,4,-1,4,4,4,4,4,4),slotNext:new Int32Array(9),
    htKey:new Int32Array(4),htHead:new Int32Array(4),htCount:0,htLimit:3,slotCount:9,
    rehash() {
      const keys=new Int32Array(8), heads=new Int32Array(8);
      reindexSlots(this.htKey,this.htHead,keys,heads,this.htCount);
      this.htKey=keys;
      this.htHead=heads;
      this.htLimit=6;
    },
  };
  const before=getWasmCallCount('auto_rtti_index');
  indexSlots(state);
  assert.equal(state.htCount,1);
  assert.deepEqual([...state.slotNext],[-1,0,-1,1,3,4,5,6,7]);
  assert.equal(getWasmCallCount('auto_rtti_index')-before,1);

  state.htKey.fill(0);
  state.htCount=0;
  state.slotFnOff.set([4,36,4,68,4,-1,100,36,4]);
  indexSlots(state);
  const keys=projectSlots(state.htKey,0n,1n,101n);
  assert.equal(state.htCount,4);
  assert.equal(state.htKey.length,8);
  assert.deepEqual([...state.slotNext],[-1,-1,0,-1,2,-1,-1,1,4]);
  assert.deepEqual([4n,36n,68n,100n].map(va=>state.htHead[keys.get(va)]),[8,7,3,6]);
});

it('REG-RTTI-COLUMNS: a wide table exceeding the decoder budget fails closed', () => {
  const imageBase=0x100000000n, dataVa=imageBase+0x20000n;
  const dataBytes=new Uint8Array(128+8*250001);
  writeCString(dataBytes,0,'3Cat');
  new DataView(dataBytes.buffer).setBigUint64(24,0x20000n,true);
  assert.throws(()=>resolveStrippedCxxRtti({
    autoWasm:true,imageBase,dataVa,dataBytes,textLo:imageBase+0x1000n,textHi:imageBase+0x2000n,
    maxSlotsPerVtable:250001,
    vtables:[{hasRtti:true,encoding:'chained_offset',entryCount:1,rttiVa:dataVa+16n,va:dataVa+128n}],
  }),{code:'AUTO_WASM_REQUIRED',domain:'auto_rtti_slots'});
});
