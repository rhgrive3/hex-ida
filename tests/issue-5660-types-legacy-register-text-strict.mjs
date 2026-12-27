import assert from 'node:assert/strict';
import test from 'node:test';

import { inferTypes, widthOfRegisterName } from '../js/types-legacy.js';

const STRUCURED_MOV_MODEL = {
  argRegs: [0],
  instructions: [
    {
      row: 0,
      mnemonic: 'mov',
      ops: [
        { k: 'reg', text: ['x19'] },
        { k: 'reg', text: ['x0'] },
      ],
      reads: ['x0'],
      writes: ['x19'],
      isCall: false,
      memory: null,
    },
    {
      row: 1,
      mnemonic: 'ldr',
      ops: [{ k: 'reg', text: 'x1' }],
      reads: ['x19'],
      writes: ['x1'],
      isCall: false,
      memory: { kind: 'load', base: 'x19', disp: 0n, size: 8, stack: false },
    },
  ],
  calls: [],
};

test('#5660 structured register text must not become argument alias evidence', () => {
  const result = inferTypes(STRUCURED_MOV_MODEL);
  // The schema-invalid ['x19']/['x0'] operand text must be ignored entirely:
  // x0 must not launder into a pointer/alias argument identity through the
  // mov-alias path, and the x19-based load must not mint pointer evidence.
  const x0 = result.args.find((arg) => arg.reg === 'x0');
  assert.ok(x0, 'argRegs:[0] must still project an x0 argument record');
  assert.equal(x0.type, 'unknown');
  assert.equal(x0.conf, 0.2);
});

test('#5660 primitive string operand text keeps 64-bit MOV alias tracking', () => {
  const model = {
    argRegs: [0],
    instructions: [
      {
        row: 0,
        mnemonic: 'mov',
        ops: [
          { k: 'reg', text: 'x19' },
          { k: 'reg', text: 'x0' },
        ],
        reads: ['x0'],
        writes: ['x19'],
        isCall: false,
        memory: null,
      },
      {
        row: 1,
        mnemonic: 'ldr',
        ops: [{ k: 'reg', text: 'x1' }],
        reads: ['x19'],
        writes: ['x1'],
        isCall: false,
        memory: { kind: 'load', base: 'x19', disp: 0n, size: 8, stack: false },
      },
    ],
    calls: [],
  };
  const result = inferTypes(model);
  const x0 = result.args.find((arg) => arg.reg === 'x0');
  assert.ok(x0, 'entry argument x0 must be tracked');
  assert.equal(x0.type, 'void *');
  assert.equal(x0.conf, 0.6);
});

test('#5660 W/X width distinction and float width inference stay intact', () => {
  assert.deepEqual(widthOfRegisterName('w0'), { bytes: 4 });
  assert.deepEqual(widthOfRegisterName('x0'), { bytes: 8 });
  assert.deepEqual(widthOfRegisterName(' s0 '), { bytes: 4, float: true });
  assert.deepEqual(widthOfRegisterName('d31'), { bytes: 8, float: true });
  assert.deepEqual(widthOfRegisterName('q0'), { bytes: 16, vector: true });
  assert.equal(widthOfRegisterName('x'), null);
  assert.equal(widthOfRegisterName(''), null);
});

test('#5660 non-string register text must fail closed instead of raw TypeError', () => {
  assert.equal(widthOfRegisterName({ text: 'x0' }), null);
  assert.equal(widthOfRegisterName(['x0']), null);
  assert.equal(widthOfRegisterName(0), null);
  assert.equal(widthOfRegisterName(true), null);
  assert.equal(widthOfRegisterName(null), null);
  assert.equal(widthOfRegisterName(undefined), null);

  // The load-width path inside inferTypes previously raised
  // `(text || "").trim is not a function` for object operand text.
  assert.doesNotThrow(() => {
    inferTypes({
      argRegs: [],
      instructions: [
        {
          row: 0,
          mnemonic: 'ldr',
          ops: [{ k: 'reg', text: {} }],
          reads: [],
          writes: [],
          isCall: false,
          memory: { kind: 'load', base: 'x0', disp: 0n, size: 0, stack: false },
        },
      ],
      calls: [],
    });
  });
});

test('#5660 stringified junk shapes must not mint register identity', () => {
  // 'x0' as a number-ish or nested shape previously laundered through
  // String(text) into canonical register identity.
  assert.equal(widthOfRegisterName(['x0']), null);
  const model = {
    argRegs: [0],
    instructions: [
      {
        row: 0,
        mnemonic: 'mov',
        ops: [
          { k: 'reg', text: { toString() { return 'x0'; } } },
          { k: 'reg', text: 'x19' },
        ],
        reads: ['x19'],
        writes: ['x0'],
        isCall: false,
        memory: null,
      },
    ],
    calls: [],
  };
  const result = inferTypes(model);
  const x0 = result.args.find((arg) => arg.reg === 'x0');
  assert.ok(x0);
  // No alias evidence may be minted for the structured operand.
  assert.equal(x0.type, 'unknown');
});

test('REG-10194-FRAME: saving and restoring FP/LR is not two locals', () => {
  const pair = (mnemonic,mode,disp,writebackDisp) => ({
    mnemonic, ops:[{k:'reg',text:'x29'},{k:'reg',text:'x30'}],
    memory:{kind:mnemonic==='stp'?'store':'load',base:'sp',size:16,stack:true,mode,disp,writebackDisp},
  });
  const save = pair('stp','pre',-16n,-16n), restore = pair('ldp','post',0n,16n);
  const infer = (...instructions)=>inferTypes({instructions}).locals.map(l=>l.slot);
  assert.deepEqual(infer(save,{mnemonic:'bl',isCall:true},restore),[]);
  assert.deepEqual(infer(save, {mnemonic:'str',memory:{base:'sp',size:8,stack:true,disp:0n}}, restore),['sp+0']);
  assert.deepEqual(infer(save),['sp-16']);
  assert.deepEqual(infer(save,pair('ldp','post',0n,32n)),['sp-16','sp+0']);
  assert.deepEqual(infer(save,{...restore,ops:[{text:'x0'},{text:'x1'}]}),['sp-16','sp+0']);
});

test('REG-10194-OBJC: verified declarations survive unused arguments and override register widths', async () => {
  const { inferFunctionTypes } = await import('../js/types.js');
  const method = {imp:42n, selector:'background:', types:'v24@0:8@16',raw:{implementationProven:true}};
  const model = {startAddress:42n, argRegs:[],instructions:[]};
  const infer = (...entries)=>inferFunctionTypes({store:{get:()=> 'arm64'}, objcRuntime:{methodsByIMP:new Map([['42',entries]])}},model);
  const result = infer(method);
  assert.deepEqual(result.args.map(a=>[a.reg,a.type,a.name]),[['x0','id','self'],['x1','SEL','_cmd'],['x2','id','a3']]);
  assert.equal(result.ret.type,'void');
  assert.equal(infer({...method,types:'B24@0:8@16'}).ret.type,'bool');
  for (const entries of [[method,method],[{...method,imp:43n}],[{...method,raw:{implementationProven:false}}],
    [{...method,selector:'noColon'}],[{...method,types:'v24@0:8d16'}],[{...method,types:'garbage'}]]) {
    assert.deepEqual(infer(...entries),inferTypes(model));
  }
});

test('REG-10194-OBJC: the display signature preserves declarations, source rows and custom types', async () => {
  const { objcDisplaySignature } = await import('../js/types.js');
  const declaration = {name:'-[App background:]',types:['id','SEL','id'],returnType:'void'};
  const sig = 'void __App_background__(void)';
  const projection = {pseudocode:sig+'\n{\n}',lines:[{kind:'sig',text:sig,row:3}]};
  const result = objcDisplaySignature(projection,declaration);
  assert.equal(result.lines[0].row,3);
  assert.equal(result.signature,'void __App_background__(id self, SEL _cmd, id a3)');
  assert.equal(result.pseudocode,result.signature+'\n{\n}');
  assert.equal(projection.lines[0].text,sig);
  const custom = {...projection,lines:[{kind:'sig',text:'void __App_background__(Widget *a1)'}]};
  assert.equal(objcDisplaySignature(custom,declaration),custom);
  const objc = 'uint64 -[App handle:](uint64 a3)';
  assert.equal(objcDisplaySignature({pseudocode:objc,lines:[{kind:'sig',text:objc}]},
    {...declaration,name:'-[App handle:]',returnType:'bool'}).signature,'bool -[App handle:](id a3)');
});

test('REG-10194-FRAME: offset pairs preserve other locals even when the frame is large', () => {
  const pair = mnemonic => ({mnemonic, ops:[{text:'x20'},{text:'x19'}],
    memory:{base:'sp',disp:80n,size:16,mode:'offset',stack:true}});
  const local = {mnemonic:'str',memory:{kind:'store',base:'sp',disp:8n,size:8,stack:true}};
  const allocate = {mnemonic:'sub',ops:[{text:'sp'},{text:'sp'},{value:112n}]};
  const frame = [allocate,pair('stp'),local,pair('ldp')];
  assert.deepEqual(inferTypes({instructions:frame.slice(1)}).locals.map(l=>l.slot),['sp+8','sp+80']);
  assert.deepEqual(inferTypes({instructions:frame}).locals.map(l=>l.slot),['sp+8']);
  assert.deepEqual(inferTypes({instructions:[local,...frame]}).locals.map(l=>l.slot),['sp+8','sp+80']);
});
