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
