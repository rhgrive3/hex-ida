// #9993: run from any working directory inside or outside the source tree. No generated files or network required.
// The case numbers here are 1-based unresolved ordinals at 927c1864; see the ledger for paths.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const root = new URL('../../', import.meta.url);
const mod = path => import(new URL(path, root));
const x86 = name => mod('js/targets/architecture/x86_64/effects/' + name + '.js');
const { createCapstoneX86Session } = await mod('tests/phase5/helpers/capstone-session.mjs');
const { liftX86MachineEffects: lift } = await x86('index');
const { liftX86LeaEffects: lea } = await x86('integer');
const { x86VectorEncodingInfo: encoding, liftX86SimdEffects: simd } = await x86('simd');
const { classifyEvexCategory: category } = await x86('extended-state-evex');
const { decoded, mem, imm, reg } = await mod('tests/phase5/effects/memory/helpers.mjs');
const { classifyAAPCS64Arguments: args, classifyAAPCS64CallReturn: call,
  classifyAAPCS64FunctionReturn: func } = await mod('js/targets/abi/aapcs64-core.js');
const { parseDebugInfo } = await mod('js/analysis/debug/dwarf.js');
const cap = await createCapstoneX86Session();
const decode = hex => {
  const rows = cap.decode(Buffer.from(hex, 'hex'), 0x410000n);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].length, hex.length / 2);
  return { ...rows[0], instructionId: 'check:' + hex };
};
const selected = new Set(process.argv.slice(2));
const cases = [];
const check = (name, run) => cases.push({ name, ids: name.split(','), run });
try {
  check('353,415', () => {
    const vectors = JSON.parse(readFileSync(new URL('tests/fixtures/abi-vectors/arm64-aapcs64.json', root), 'utf8')).vectors;
    for (const bits of [64,128]) {
      const v = vectors.find(v => v.id === 'basic-scalar/long-double-' + bits);
      const a = args(v.input);
      assert.deepEqual(a.arguments, v.expected.arguments);
      assert.deepEqual(a.srcs, v.expected.srcs);
      assert.equal(a.arguments[0].reg, 'v0');
      assert.equal(a.arguments[0].abiClass, 'fp');
      assert.equal(a.arguments[0].bits, bits);
    }
    for (const scalar of ['long double', '_Float128', '__float128', 'const long double', 'volatile __float128']) {
      for (const ptr of [false, true]) {
        const type = scalar + (ptr ? ' *' : '');
        const bits = ptr ? 64 : 128, reg = ptr ? 'x0' : 'v0';
        const proto = {returnType: type, args: [{type, bits, bytes: bits/8}]};
        assert.equal(args({callPrototype:proto}).arguments[0].reg, reg);
        for (const r of [call({callPrototype:proto}), func({functionPrototype:proto})]) {
          assert.deepEqual([r.reg, r.bits], [reg, bits]);
        }
      }
    }
    return '2 independently specified scalar vectors; 10 FP/pointer input and return pairs';
  });
  check('363,364', () => {
    for (const name of ['vbroadcastf32x4','vbroadcastf32x8','vbroadcastf64x4','vbroadcasti32x4','vbroadcasti32x8']) {
      assert.equal(category(name),'simd',name);
    }
    for (const name of ['v4fmaddps','v4fnmaddss']) assert.equal(category(name),'fp',name);
    return '5 broadcasts and 2 arithmetic controls; group-read evidence in x86-evex-43-independent-audit.test.mjs';
  });
  check('365', () => {
    for (const hex of ['0f0e','0f77']) {
      const input = decode(hex), femms = hex === '0f0e';
      const bundle = lift(input);
      const writes = bundle.operations.filter(op=>op.kind==='register-write').map(op=>op.register.registerId);
      assert.ok(writes.includes('fptw'));
      assert.equal(writes.includes('x87-stack'), femms);
      assert.equal(bundle.metadata.mmxDataPreserved, !femms);
      for (const raw of [false,true]) {
        const bad = raw ? {...input,length:3,rawBytes:Uint8Array.of(0xf0,...input.rawBytes)}
          : {...input, detail:{...input.detail, prefixes:{...input.detail.prefixes,legacy:[0xf0]}}};
        assert.equal(lift(bad).completeness, 'partial');
      }
    }
    return 'EMMS/FEMMS independent raw LOCK and metadata LOCK + physical state';
  });
  check('366', () => {
    // f0 in the displacement is not a LOCK prefix. A prefix after REX must still be rejected.
    const r = decode('488d40f0');
    assert.equal(lea(r).completeness,'exact');
    for (const prefix of [[0xf0], [0x48,0xf0], [0x67,0xf0], [0x66,0x67,0xf0]]) {
      const negative = {...r,length:r.length+prefix.length,rawBytes:Uint8Array.of(...prefix,...r.rawBytes)};
      assert.equal(lea(negative).unknownEffects?.reason,'x86-lea-lock-prefix-invalid');
      assert.equal(lift(negative).completeness,'partial');
    }
    assert.equal(lea({...r,detail:{...r.detail,prefixes:{...r.detail.prefixes,legacy:[0xf0]}}}).completeness,'partial');
    return 'LEA displacement preserved; four raw prefixes and one metadata-only LOCK rejected';
  });
  check('367', () => {
    for (const ll of ['18','38','58','78']) {
      const input = decode('62f17c'+ll+'58c1');
      assert.equal(encoding(input).vectorWidthBits,512);
      assert.equal(encoding({...input,detail:{...input.detail,operands:[{type:'memory'}]}}).vectorWidthBits,
        ({'18':128,'38':256,'58':512,'78':null})[ll]);
    }
    for (const hex of ['c5f877','c5fc77']) {
      const r = decode(hex);
      assert.equal(lift(r).completeness,'exact');
      if (hex==='c5f877') assert.equal(simd(r).completeness,'exact');
      else assert.equal(simd(r).unknownEffects.reason,'x86-vzeroall-full-vector-state-unmodelled');
      for (const prefix of [0x66,0xf0,0xf2,0xf3,0x48]) {
        assert.equal(simd({...r,length:r.length+1,rawBytes:Uint8Array.of(prefix,...r.rawBytes)}).completeness,'partial');
      }
      const bytes=Uint8Array.from(r.rawBytes); bytes[1]^=0x08;
      const vector={...r.detail.prefixes.vector,bytes:bytes.slice(0,2)};
      const bad = {...r,rawBytes:bytes,detail:{...r.detail,prefixes:{...r.detail.prefixes,vector}}};
      assert.equal(simd(bad).unknownEffects?.reason, 'x86-'+r.instructionFamily+'-encoding-unmodelled');
    }
    const shift=decode('c5f571d203');
    assert.equal(simd(shift).completeness,'exact-with-intrinsic');
    const ops = shift.detail.operands.map((o,i)=>i===1 ? reg('xmm2',128,'read') : o);
    assert.equal(simd({...shift,detail:{...shift.detail,operands:ops}}).completeness,'partial');
    return 'EVEX 4 rounding modes x register/memory; VZERO + prefixes/reserved bits; shift mixed-width';
  });
  check('417', () => {
    let n=0;
    for (const family of ['rol','ror']) for (const widthBits of [8,16,32,64]) {
      for (const count of [0,1,7,8,15,16,24,31,32,33,63,64,65,255]) {
        const masked=count & (widthBits===64 ? 63 : 31);
        const row=decoded({family,operands:[mem({base:'rax',widthBits,access:'read-write'}),imm(BigInt(count),8,8)]});
        const b=lift(row);
        assert.equal(b.metadata.effectiveCount,masked%widthBits);
        assert.equal(b.operations.filter(op=>op.kind==='memory-read').length,1);
        assert.equal(b.operations.filter(op=>op.kind==='memory-write').length,Number(masked!==0));
        const flags=b.operations.filter(op=>op.kind==='flag-write');
        assert.deepEqual(flags.map(f=>f.flag.flagId).sort(),masked?['RFLAGS.CF','RFLAGS.OF']:[]);
        if (masked) assert.equal(flags.find(f=>f.flag.flagId==='RFLAGS.OF').metadata.definedness,masked===1?'defined':'undefined');
        n++;
      }
    }
    return n+' memory rotate widths and mask/modulo cases';
  });
  check('418', () => {
    const tags=[0x11,0x41,0x3c,0x4a,0x11,0x41], pool=[...new Set([...tags,0x12,0x24])];
    const abbrev=Uint8Array.from([...pool.flatMap((tag,i)=>[1+i,tag,0,0,0]),0]);
    let n=0;
    for (const size of [4,8]) for (const [unit,expected] of tags.entries()) for (const [code,tag] of pool.entries()) {
      const extra = [0,8+size,0,8,8,8+size][unit];
      const offset=(size===8?12:4)+4+size+extra;
      const data=Buffer.alloc(offset+1);
      data.writeUInt32LE(size===8?0xffffffff:offset-3,0);
      if (size===8) data.writeBigUInt64LE(BigInt(offset-11),4);
      let p=size===8?12:4;
      data.writeUInt16LE(5,p); data[p+2]=unit+1; data[p+3]=8;
      if (extra>8) data.writeUInt32LE(offset,offset-size);
      data[offset]=code+1;
      const parsed=parseDebugInfo({debug_info:data,debug_abbrev:abbrev});
      assert.equal(parsed.complete,tag===expected,'unit '+(unit+1)+' tag '+tag);
      if (tag===expected) assert.equal(parsed.dies.get(offset)?.tag,tag);
      else assert.ok(parsed.diagnostics.some(v=>v.includes('unexpected root DIE tag')));
      n++;
    }
    return n+' DWARF v5 offset sizes, unit types and root tags';
  });
  // Reject typos even alongside a valid ID; both aliases of a group run it only once.
  const known = new Set(cases.flatMap(c => c.ids));
  const unknown = [...selected].filter(id => !known.has(id));
  if (unknown.length) throw new Error('Unknown audit case ID: ' + JSON.stringify(unknown));
  for (const { name, ids, run } of cases) {
    if (selected.size && !ids.some(id => selected.has(id))) continue;
    try { console.log(name, 'ok', run()); }
    catch (e) { console.error(name, 'failed:', e); process.exitCode = 1; }
  }
} finally { cap.close(); }
