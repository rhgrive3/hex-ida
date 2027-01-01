// Ordinary touch-menu release guard: cancelled touches and subsequent gestures
// must not consume unrelated clicks. No analysis or file fixture is loaded.
import assert from 'node:assert/strict';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
const root = process.env.ORDINARY_UI_BASELINE || resolve(import.meta.dirname, '../..');
const { attachTouchLongPress } = await import(pathToFileURL(resolve(root, 'js/ui/primitives.js')));
const pointer = (type, pointerId = 1, isPrimary = true) => Object.assign(new Event(type, { cancelable:true }), {
  pointerType:'touch', isPrimary, pointerId, clientX:20, clientY:30,
});
const click = () => new Event('click', { cancelable:true });

test('REG-ORDINARY-LONG-PRESS-CANCEL: document click guard belongs only to the completed touch gesture', async () => {
  const prior = globalThis.document;
  const doc = new EventTarget();
  const el = new EventTarget();
  globalThis.document = doc;
  let fired;
  const detach = attachTouchLongPress(el, () => fired(), { ms:1 });
  const hold = async () => {
    const awaiting = new Promise(resolve => { fired = resolve; });
    el.dispatchEvent(pointer('pointerdown'));
    await awaiting;
  };
  try {
    await hold();
    el.dispatchEvent(pointer('pointercancel'));
    const subsequent = click();
    doc.dispatchEvent(subsequent);
    assert.equal(subsequent.defaultPrevented,false,'a cancelled gesture cannot emit a release click');
    await hold();
    doc.dispatchEvent(pointer('pointerdown',2,false));
    el.dispatchEvent(pointer('pointercancel',2,false));
    el.dispatchEvent(pointer('pointerup'));
    const release = click();
    doc.dispatchEvent(release);
    assert.equal(release.defaultPrevented,true,'ordinary finger release click must still be swallowed');
    await hold();
    el.dispatchEvent(pointer('pointerup'));
    doc.dispatchEvent(pointer('pointerdown',2));
    const next = click();
    doc.dispatchEvent(next);
    assert.equal(next.defaultPrevented,false,'new gesture must not inherit a missed release click');
    await hold();
    detach();
    const afterDetach = click();
    doc.dispatchEvent(afterDetach);
    assert.equal(afterDetach.defaultPrevented,false,'unmounted menu must release document guard');
  } finally {
    detach();
    if (prior === undefined) delete globalThis.document;
    else globalThis.document = prior;
  }
});
