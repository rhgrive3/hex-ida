import test from 'node:test';
import assert from 'node:assert/strict';
import { CodeViewer } from '../../../js/viewer.js';

function classList(){return{toggle(){},add(){},remove(){}};}
function fakeElement(tag='div'){
  return{tagName:tag,style:{display:'',top:'',height:''},className:'',classList:classList(),textContent:'',nodeValue:'',append(){},appendChild(){},closest(){return null;}};
}
function installDom(){
  globalThis.__HEX_UI_ROOT__={classList:classList(),style:{setProperty(){}}};
  globalThis.getComputedStyle=()=>({getPropertyValue:()=>''});
  globalThis.requestAnimationFrame=()=>1;
  globalThis.cancelAnimationFrame=()=>{};
  globalThis.document={createElement:fakeElement,createTextNode:(value)=>({nodeValue:value}),documentElement:globalThis.__HEX_UI_ROOT__};
}
function makeViewerBackend(base=0x1000n){
  const calls=[];
  const backend={
    platformInfo:{capability:{architecture:'x86_64',fixedInstructionSize:null,capabilities:{decode:'external-structured-v1'}}},
    legacyInfo:null,
    peek(){throw new Error('x86 asm must not use legacy peek/chunk path');},
    request(){throw new Error('x86 asm must not use legacy chunk request');},
    async disassembleAt(address,{length,signal}){
      calls.push({address:BigInt(address),length,signal});
      if(signal?.aborted)throw Object.assign(new Error('aborted'),{name:'AbortError'});
      const start=BigInt(address),end=start+BigInt(length),out=[];
      let cur=start;
      const widths=[1,2,3,5,7,15];let i=0;
      while(cur<end){let width=widths[i++%widths.length];if(cur+BigInt(width)>end)break;out.push({address:cur,length:width,rawBytes:Uint8Array.from({length:width},()=>0x90),mnemonic:'nop',opStr:''});cur+=BigInt(width);}
      return{supported:true,found:out.length>0,instructions:out,bytesRead:length};
    },
    async readAt(){return Uint8Array.of(0xcc);},
  };
  backend.calls=calls;return backend;
}
function viewport(){return{clientHeight:240,scrollTop:0,classList:classList(),addEventListener(){},removeEventListener(){}};}
function rows(){return{style:{height:''},appendChild(){}};}
async function settle(){await new Promise((resolve)=>setTimeout(resolve,0));await new Promise((resolve)=>setTimeout(resolve,0));}

test('x86 region never materializes region.size/4 rows and rowData uses actual decoded lengths',async()=>{
  installDom();const backend=makeViewerBackend();const viewer=new CodeViewer({viewport:viewport(),rows:rows(),backend});
  const region={id:'x86',vmAddr:0x1000n,size:1n<<40n,disasm:true,capability:{architecture:'x86_64',fixedInstructionSize:null,capabilities:{decode:'external-structured-v1'}}};
  viewer.setRegion(region);
  assert.equal(viewer.totalRows,0,'before bounded async decode exact global instruction count is unknown');
  assert.notEqual(viewer.totalRows,Number(region.size/4n));
  await settle();
  assert.ok(viewer.totalRows>0&&viewer.totalRows<=4096);
  assert.ok(backend.calls.length<=2,'initial decode plus at most one bounded neighbour prefetch');
  assert.ok(backend.calls.every((call)=>call.length<=2062));
  const first=viewer.rowData(0);
  assert.equal(first.address,0x1000n);
  assert.equal(first.length,1);
  assert.equal(first.bytes,'90');
  const second=viewer.rowData(1);
  assert.equal(second.address,0x1001n);
  assert.equal(second.length,2);
  assert.equal(second.bytes,'90 90');
  assert.equal(viewer.rowOfAddress(0x1002n),1,'inside known instruction resolves to containing proven row');
  assert.equal(viewer.rowAddress(2),0x1003n);
  viewer._render();
  const m=viewer.instrumentation();
  assert.ok(m.domRows<=viewer.visibleRows()+12);
  assert.ok(m.retainedPages<=8);
  assert.ok(m.retainedInstructions<=16384);
  console.log(JSON.stringify({
    logicalSourceBytes:region.size.toString(),
    decodeRequests:m.decodeRequestCount,
    requestedDecodeBytes:m.requestedDecodeBytes,
    decodedInstructions:m.decodedInstructionCount,
    retainedPages:m.retainedPages,
    retainedInstructions:m.retainedInstructions,
    domRows:m.domRows,
    visibleRows:m.visibleRows,
    overscanRows:m.overscanRows,
  }));
  viewer.dispose();
});

test('REG-X86-DISJOINT: selection supersedes a pending previous boundary', async () => {
  installDom();
  const backend = makeViewerBackend();
  const viewer = new CodeViewer({ viewport:viewport(), rows:rows(), backend });
  try {
    viewer.setRegion({ id:'x86', vmAddr:0x1000n, size:0x10000n, disasm:true, capability:backend.platformInfo.capability });
    await settle();
    let release, signal;
    viewer.variableIndex.previousBoundary = (_addr, opts) => {
      signal = opts.signal;
      return new Promise(resolve => { release = resolve; });
    };
    viewer.scrollByRows(-1);
    viewer.select(1);
    assert.equal(signal.aborted, true);
    let loads = 0;
    viewer.variableIndex.ensurePage = async () => { loads++; };
    release({ status:'proven', address:0xff0n });
    await settle();
    assert.equal(loads, 0);
    assert.equal(viewer.selectedRow, 1);
  } finally { viewer.dispose(); }
});

test('REG-X86-DISJOINT: a newer selection keeps its window when an old jump decodes', async () => {
  installDom();
  for (const shared of [false, true]) {
    const backend = makeViewerBackend();
    const published = [];
    const viewer = new CodeViewer({ viewport: viewport(), rows: rows(), backend, onSelect: row => published.push(row) });
    try {
      viewer.setRegion({ id: 'x86', vmAddr: 0x1000n, size: 0x10000n, disasm: true, capability: backend.platformInfo.capability });
      await settle();
      const target = 0x9000n;
      const decode = backend.disassembleAt;
      let release;
      const gate = new Promise(resolve => { release = resolve; });
      backend.disassembleAt = async (address, options) => {
        const result = await decode(address, options);
        if (address === target) await gate;
        return result;
      };
      viewer.symbols = { isFunctionStart: address => address === target };
      assert.equal(viewer.goToAddress(target), true);
      assert.equal(viewer.selectAddressWhenReady(target, { onApplied: row => published.push(row) }), false);
      const other = shared ? viewer.variableIndex.ensurePage(target, { protect: false }) : null;
      viewer.select(1);
      release();
      if (other) assert.equal((await other).start, target);
      await settle();
      assert.equal(viewer.topAddress(), 0x1000n);
      assert.equal(viewer.selectedRow, 1);
      assert.equal(viewer.rowAddress(viewer.selectedRow), 0x1001n);
      assert.deepEqual(published, [1]);
      assert.equal(viewer.variablePending, false);
      assert.equal(viewer.goToAddress(target), true);
      viewer.selectAddressWhenReady(target, { onApplied: row => published.push(row) });
      await settle();
      assert.equal(viewer.rowAddress(viewer.selectedRow), target);
      assert.deepEqual(published, [1, 0]);
    } finally { viewer.dispose(); }
  }
});

test('x86 asm -> hex -> asm preserves the top visible address anchor instead of row identity',async()=>{
  installDom();const backend=makeViewerBackend();const vp=viewport();const viewer=new CodeViewer({viewport:vp,rows:rows(),backend});
  viewer.setRegion({id:'x86',vmAddr:0x1000n,size:0x10000n,disasm:true,capability:{architecture:'x86_64',fixedInstructionSize:null,capabilities:{decode:'external-structured-v1'}}});
  await settle();
  const anchor=viewer.rowAddress(5);assert.ok(anchor!=null);
  viewer.goToRow(5,'top');
  assert.equal(viewer.topAddress(),anchor);
  viewer.setMode('hex');
  assert.equal(viewer.mode,'hex');
  const hexTop=viewer.topAddress();
  assert.ok(hexTop<=anchor&&anchor<hexTop+4n,'hex mode restores the byte row containing the asm address anchor');
  viewer.setMode('asm');await settle();
  const asmTop=viewer.topAddress();
  const proven=viewer.variableIndex.knownEntry(anchor)||viewer.variableIndex.containingEntry(anchor);
  assert.ok(proven);
  assert.equal(asmTop,proven.address,'asm mode restores the same proven instruction anchor');
  viewer.dispose();
});

test('selection exposes real address/length truth for variable rows',async()=>{
  installDom();const viewer=new CodeViewer({viewport:viewport(),rows:rows(),backend:makeViewerBackend()});
  viewer.setRegion({id:'x86',vmAddr:0x1000n,size:0x1000n,disasm:true,capability:{architecture:'x86_64',fixedInstructionSize:null,capabilities:{decode:'external-structured-v1'}}});
  await settle();viewer.beginRange(1);viewer.extendTo(3);const range=viewer.selectionRange();
  assert.equal(range.count,3);assert.equal(range.startAddress,viewer.rowAddress(1));assert.equal(range.endAddress,viewer.rowAddress(3));assert.ok(range.endLength>=1&&range.endLength<=15);assert.equal(range.endExclusive,range.endAddress+BigInt(range.endLength));
  viewer.dispose();
});

test('REG-X86-NOTES: decoded variable rows use localized notes and respect user comments', async () => {
  const { lang, setLang } = await import('../../../js/i18n.js');
  const previous = lang();
  installDom();
  const backend = makeViewerBackend();
  const viewer = new CodeViewer({ viewport:viewport(), rows:rows(), backend });
  try {
    viewer.setRegion({ id:'x86', vmAddr:0x1000n, size:64n, disasm:true, capability:backend.platformInfo.capability });
    await settle();
    const entry = viewer.variableRows[0];
    const decoded = { architecture:'x86_64', opcodeName:'nop', detailAvailable:true };
    viewer.variableRows = [{ ...entry, decoded }];
    setLang('en');
    viewer.setNotes(true);
    viewer._render();
    const painted = viewer.pool[0];
    assert.match(painted._nt.nodeValue, /Do nothing/);
    viewer.variableRows = [{ ...entry, decoded:{ ...decoded, opcodeName:'call', detail:{ operands:[{ type:'memory' }] } } }];
    viewer._paintVariableRow(painted, 0, 0);
    assert.match(painted._nt.nodeValue, /address is stored in memory/);
    viewer.variableRows = [{ ...entry, decoded }];
    setLang('ja');
    viewer._paintVariableRow(painted, 0, 0);
    assert.match(painted._nt.nodeValue, /何もしない/);
    viewer.commentFor = () => 'user';
    viewer._paintVariableRow(painted, 0, 0);
    assert.equal(painted._nt.nodeValue, '// user');
    viewer.commentFor = null;
    for (const change of [{ detailAvailable:false }, { opcodeName:'unsupported' }, { architecture:'arm64' }]) {
      viewer.variableRows = [{ ...entry, decoded:{ ...decoded, ...change } }];
      viewer._paintVariableRow(painted, 0, 0);
      assert.equal(painted._nt.nodeValue, '');
    }
  } finally {
    viewer.dispose();
    setLang(previous);
  }
});

test('REG-DECODE-DIAGNOSTIC: render decoder and byte-read errors at the failing address', async () => {
  installDom();
  const backend = makeViewerBackend();
  backend.disassembleAt = async () => ({ supported:false, error:'decoder unavailable' });
  backend.readAt = async () => { throw new Error('read failed'); };
  const viewer = new CodeViewer({ viewport:viewport(), rows:rows(), backend });
  try {
    viewer.setRegion({ id:'x86', vmAddr:0x1000n, size:64n, disasm:true, capability:backend.platformInfo.capability });
    await settle();
    const row = viewer.rowData(0);
    assert.equal(row.address, 0x1000n);
    assert.equal(row.status, 'decode-error');
    assert.match(row.operands, /decoder unavailable.*read failed/);
    let painted;
    viewer._paintBase = (...args) => { painted = args; };
    viewer._paintVariableRow({}, 0, 0);
    assert.equal(painted[6], row.operands);
    viewer._paintFixedRow({}, 0, { error:'missing capstone.js' }, null, 0);
    assert.equal(painted[6], 'missing capstone.js');
  } finally { viewer.dispose(); }
});

test('REG-RESYNC-ERROR: a failed unanchored decode cannot establish a unique boundary', async () => {
  installDom();
  const backend = makeViewerBackend();
  backend.disassembleAt = async () => { throw new Error('decoder offline'); };
  const viewer = new CodeViewer({ viewport:viewport(), rows:rows(), backend });
  try {
    viewer.setRegion({ id:'x86', vmAddr:0x1000n, size:64n, disasm:true, capability:backend.platformInfo.capability });
    await settle();
    viewer._navigateVariable(0x1004n);
    await settle();
    assert.equal(viewer.rowData(0).address, 0x1004n);
    assert.match(viewer.rowData(0).operands, /decoder offline/);
    backend.disassembleAt = async start => {
      if (start === 0x1001n) throw new Error('candidate offline');
      return { instructions:start === 0x1000n ? [{ address:start, length:4, rawBytes:new Uint8Array(4) }] : [] };
    };
    await assert.rejects(viewer.variableIndex.previousBoundary(0x1004n), /candidate offline/);
    const row = { address:0x1000n, length:4, rawBytes:new Uint8Array(4) };
    backend.disassembleAt = async start => {
      if (start === row.address) return { instructions:[row] };
      throw Object.assign(new Error('partial instruction'), { code:'NO_INSTRUCTION' });
    };
    assert.equal((await viewer.variableIndex.previousBoundary(0x1004n)).address, row.address);
    backend.disassembleAt = async start => ({ instructions:start === row.address ? [row] : [{ address:start, length:0 }] });
    await assert.rejects(viewer.variableIndex.previousBoundary(0x1004n), /invalid-instruction-length/);
  } finally { viewer.dispose(); }
});

test('REG-BOUNDARY-NOTICE: failed forward and backward reads identify direction, address and cause', async () => {
  installDom();
  const backend = makeViewerBackend(), notices = [];
  const viewer = new CodeViewer({ viewport:viewport(), rows:rows(), backend, onVariableBoundaryNotice:n => notices.push(n) });
  try {
    viewer.setRegion({ id:'x86', vmAddr:0x1000n, size:0x10000n, disasm:true, capability:backend.platformInfo.capability });
    await settle();
    const last = viewer.variableRows.at(-1);
    const next = viewer.variableIndex._pageContaining(last.address).nextAddress;
    const cause = new Error('source offline');
    viewer.variableIndex.ensurePage = async () => { throw cause; };
    viewer._requestVariableForward();
    await settle();
    assert.deepEqual(notices[0], { direction:'forward', address:next, status:cause.message, cause });
    viewer.variableIndex.previousBoundary = async () => { throw cause; };
    viewer.scrollByRows(-1);
    await settle();
    assert.deepEqual(notices[1], { direction:'backward', address:0x1000n, status:cause.message, cause });
  } finally { viewer.dispose(); }
});

test('REG-RESYNC-BOUNDS: malformed one-byte candidates cannot prove a unique predecessor', async () => {
  const { VariableInstructionIndex } = await import('../../../js/viewer/variable-instruction-index.js');
  let second;
  const index = new VariableInstructionIndex({ disassembleAt:async address => address === 0x1000n
    ? { instructions:[{ address, length:2, bytes:[1,2] }] } : second });
  index.configureRegion({ vmAddr:0x1000n, size:16n });
  second = { instructions:[{ address:0x1001n, length:2, bytes:[] }] };
  await assert.rejects(index.previousBoundary(0x1002n), /byte-length-mismatch/);
  second.instructions[0].bytes = [1,2];
  await assert.rejects(index.previousBoundary(0x1002n), /partial-final-instruction|outside-request/);
  second = { supported:true, found:false, error:'No mapping at 0x1001' };
  assert.equal((await index.previousBoundary(0x1002n)).address, 0x1000n);
  index.dispose();
});

test('REG-BOUNDARY-PAYLOAD: ordinary misses retain the original address and status notice', async () => {
  installDom();
  const backend = makeViewerBackend(), notices = [];
  const viewer = new CodeViewer({ viewport:viewport(), rows:rows(), backend, onVariableBoundaryNotice:n => notices.push(n) });
  try {
    viewer.setRegion({ id:'x86', vmAddr:0x1000n, size:64n, disasm:true, capability:backend.platformInfo.capability });
    await settle();
    for (const status of ['ambiguous','unknown']) {
      viewer.variableIndex.previousBoundary = async () => ({ status });
      viewer.scrollByRows(-1);
      await settle();
      assert.deepEqual(notices.shift(), { address:0x1000n, status });
    }
  } finally { viewer.dispose(); }
});

for (const mode of ['short read', 'unmapped rows', 'viewer unmapped rows']) {
  test('REG-DECODE-EXTENT: ' + mode + ' cannot establish a unique predecessor', async () => {
    const { VariableInstructionIndex } = await import('../../../js/viewer/variable-instruction-index.js');
    const first = { address:0x1000n, length:2, bytes:[1,2] };
    const disassembleAt = async address => address === first.address
      ? { instructions:[first], readLength:mode === 'short read' ? 1 : 2 }
      : { supported:true, found:false, error:'decoder offline', instructions:mode === 'short read' ? [] : [{ address, length:0 }] };
    let viewer;
    if (mode.startsWith('viewer')) {
      installDom();
      viewer = new CodeViewer({ viewport:viewport(), rows:rows(), backend:{ ...makeViewerBackend(), disassembleAt } });
    }
    const index = viewer?.variableIndex ?? new VariableInstructionIndex({ disassembleAt });
    try {
      index.configureRegion({ vmAddr:0x1000n, size:16n });
      await assert.rejects(index.previousBoundary(0x1002n), mode === 'short read'
        ? /partial-final-instruction|outside-read/ : /unmapped|decoder offline/);
    } finally {
      if (viewer) viewer.dispose();
      else index.dispose();
    }
  });
}
