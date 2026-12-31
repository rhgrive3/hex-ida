import assert from 'node:assert/strict';

// REG-RESULT-PREVIEW-MOUNT: loading is tied to the owner, not document insertion.
export async function checkPreviewMount(page) {
  const result = await page.evaluate(async () => {
    const { codePlate } = await import('/js/ui/result-view.js');
    const root = document.body.appendChild(document.createElement('div'));
    try {
      const make = () => {
        let settle;
        const pending = new Promise(resolve => { settle = resolve; });
        const app = {
          store:{ get:key => key === 'architecture' ? 'arm64' : [{ id:'sample', vmAddr:0n, size:4n, exec:true }] },
          symbols:{ functionAt:() => ({ end:4n }) },
          backend:{ fetchChunk:() => pending },
        };
        const plate = codePlate(app, { address:0n, functionStart:0n }, { name:'Preview', onOpen() {} });
        return { plate, settle, waiting:plate.querySelector('.is-waiting') };
      };
      const [lateMount, empty, moved, removed, earlyMount] = Array.from({ length:5 }, make);
      const destination = root.appendChild(document.createElement('div'));
      destination.append(moved.waiting);
      removed.waiting.remove();
      root.append(earlyMount.plate);
      for (const item of [lateMount, moved, removed, earlyMount]) item.settle({ mn:['sample'], ops:['text'] });
      empty.settle(null);
      // All settled promises run before the next task; no time-based polling.
      await new Promise(resolve => setTimeout(resolve, 0));
      root.append(lateMount.plate, empty.plate, removed.plate);
      return {
        readyBeforeMount:lateMount.plate.querySelector('.asm-mn')?.textContent ?? null,
        emptyBeforeMount:empty.plate.querySelector('.ui-finding-excerpt') === null,
        movedKept:destination.firstChild === moved.waiting,
        removedKept:removed.plate.querySelector('.ui-finding-excerpt') === null,
        readyAfterMount:earlyMount.plate.querySelector('.asm-mn')?.textContent ?? null,
      };
    } finally { root.remove(); }
  });
  assert.deepEqual(result, {
    readyBeforeMount:'sample', emptyBeforeMount:true, movedKept:true, removedKept:true, readyAfterMount:'sample',
  });
}
