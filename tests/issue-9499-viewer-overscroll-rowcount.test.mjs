import '../docs/audit/repro-pr-9993-viewer-rows.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { CodeViewer } from '../js/viewer.js';

function classList(){ return { toggle(){}, add(){}, remove(){} }; }
function installDom(){
  globalThis.__HEX_UI_ROOT__ = { classList: classList(), style: { setProperty(){} } };
  globalThis.getComputedStyle = () => ({ getPropertyValue: () => '' });
  globalThis.requestAnimationFrame = () => 1;
  globalThis.cancelAnimationFrame = () => {};
}

test('#9499 overscroll cannot start pool cleanup at a negative index', () => {
  installDom();
  const viewport = { clientHeight: 240, scrollTop: 300, classList: classList(), addEventListener(){}, removeEventListener(){} };
  const backend = { platformInfo:{capability:{architecture:'arm64',fixedInstructionSize:4,capabilities:{decode:'external'}}}, legacyInfo:null };
  const viewer = new CodeViewer({ viewport, rows:{style:{height:''},appendChild(){}}, backend });
  viewer.region = { id:'text', vmAddr:0x1000n, size:20n, disasm:true, capability:backend.platformInfo.capability };
  viewer.totalRows = 5;
  viewer.totalRowsBig = 5n;
  viewer.windowRows = 5;
  viewer.baseRow = 0;
  viewer.rowH = 24;
  viewer.pool = [{ style: { display:'' } }];
  viewer._ensurePool = () => {};
  viewer._renderFixed = () => {};
  viewer._updateScrubber = () => {};
  assert.doesNotThrow(() => viewer._render());
  assert.equal(viewer.pool[0].style.display, 'none');
  viewer.dispose();
});

test('assembly row height changes preserve logical VA, partial-row offset and selection across a breakpoint', () => {
  installDom();
  let line = 22;
  globalThis.getComputedStyle = () => ({getPropertyValue:()=>String(line),fontSize:'14px'});
  const vp = {clientWidth:1024,clientHeight:360,scrollTop:0,addEventListener(){},removeEventListener(){}};
  const viewer = new CodeViewer({viewport:vp, rows:{style:{}},backend:{}});
  viewer.region = {id:'text',vmAddr:0x100000000n,size:2000000n,disasm:true};
  viewer._setTotalRows(500000n);
  viewer.measure();
  viewer.goToRow(87123,'top');
  vp.scrollTop += 11;
  viewer.selAnchor = viewer.selFocus = 87125;
  const top = viewer.topAddress();
  for (const [w,h] of [[507,24],[1024,22],[1024,22]]) {
    vp.clientWidth=w; line=h; viewer.measure();
    assert.equal(viewer.topAddress(),top);
    assert.equal(vp.scrollTop % h,11);
    assert.equal(viewer.selectedRow,87125);
  }
  viewer.dispose();
});

test('ASM resize observer never reveals a selection using stale row height', () => {
  installDom();
  const previousObserver = globalThis.ResizeObserver;
  let notify, line = 24;
  globalThis.getComputedStyle = () => ({getPropertyValue:()=>String(line),fontSize:'14px'});
  globalThis.ResizeObserver = class {
    constructor(callback) { notify = callback; }
    observe() {}
    disconnect() {}
  };
  try {
    for (const ordering of ['observer-first', 'measure-first']) {
      line = 24;
      const vp = {nodeType:1,clientWidth:678,clientHeight:360,scrollTop:0,classList:classList(),addEventListener(){},removeEventListener(){}};
      const viewer = new CodeViewer({viewport:vp,rows:{style:{}},backend:{}});
      try {
        viewer.region = {id:'text',vmAddr:0x100000000n,size:252n,disasm:true};
        viewer._setTotalRows(63n);
        viewer.measure();
        notify();
        viewer.goToRow(26,'top',11);
        viewer.selAnchor = viewer.selFocus = 40;
        const before = viewer.topAddress();

        line = 22;
        vp.clientWidth = 1366;
        vp.clientHeight = 278;
        if (ordering === 'observer-first') { notify(); viewer.measure(); }
        else { viewer.measure(); notify(); }
        assert.equal(viewer.topAddress(),before,ordering);
        assert.equal(vp.scrollTop % 22,11,ordering);
        assert.equal(viewer.selectedRow,40,ordering);

        // A font-size change with no viewport height change must not suppress
        // ordinary dock behavior later: a visible row that would be clipped
        // by a same-metrics shrink should still be brought into view.
        vp.clientHeight = 360;
        notify();
        line = 24;
        viewer.measure();
        viewer.goToRow(26,'top',11);
        vp.clientHeight = 278;
        notify();
        assert.equal(viewer.topRow(),31,ordering);
        assert.equal(viewer.selectedRow,40,ordering);

        // A selection the reader had already scrolled away from stays there.
        vp.clientHeight = 360;
        notify();
        viewer.goToRow(8,'top',11);
        vp.clientHeight = 278;
        notify();
        assert.equal(viewer.topRow(),8,ordering);
        assert.equal(vp.scrollTop % 24,11,ordering);

        // A text-size change in Hex updates the same visual CSS line height
        // even though JS groups several Hex words per row. After returning to
        // ASM (even opening a different region), ordinary docking still
        // reveals a previously visible selection that would become clipped.
        vp.clientHeight = 360;
        notify();
        line = 22;
        viewer.measure();
        viewer.setMode('hex');
        line = 24;
        viewer.measure();
        assert.ok(viewer.rowH < 24, ordering);
        viewer.setMode('asm');
        viewer.setRegion({id:'next',vmAddr:0x200000000n,size:252n,disasm:true});
        viewer.goToRow(26,'top',11);
        viewer.selAnchor = viewer.selFocus = 40;
        vp.clientHeight = 278;
        notify();
        assert.equal(viewer.topRow(),31,ordering);
        assert.equal(viewer.selectedRow,40,ordering);
      } finally { viewer.dispose(); }
    }
  } finally {
    if (previousObserver === undefined) delete globalThis.ResizeObserver;
    else globalThis.ResizeObserver = previousObserver;
  }
});
