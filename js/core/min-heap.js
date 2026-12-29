// @ts-check
// Each worklist contains either numeric indices or string block IDs. Native
// comparisons preserve both orders without coercing the keys to a common type.
function createMinHeap(emptyValue) {
  const heap = [];
  const push = (item) => {
    heap.push(item);
    let index = heap.length - 1;
    while (index > 0) {
      const parent = (index - 1) >>> 1;
      if (heap[index] >= heap[parent]) break;
      const tmp = heap[index];
      heap[index] = heap[parent];
      heap[parent] = tmp;
      index = parent;
    }
  };
  const pop = () => {
    if (heap.length === 0) return emptyValue;
    const top = heap[0];
    const last = heap.pop();
    if (heap.length > 0) {
      heap[0] = last;
      let index = 0;
      while (true) {
        const left = index * 2 + 1;
        const right = left + 1;
        let smallest = index;
        if (left < heap.length && heap[left] < heap[smallest]) smallest = left;
        if (right < heap.length && heap[right] < heap[smallest]) smallest = right;
        if (smallest === index) break;
        const tmp = heap[index];
        heap[index] = heap[smallest];
        heap[smallest] = tmp;
        index = smallest;
      }
    }
    return top;
  };
  return {
    push,
    pop,
    get size() { return heap.length; },
  };
}

export function createIndexMinHeap() {
  return createMinHeap(-1);
}

export function createLexicalMinPriorityQueue(initialItems = []) {
  const queue = createMinHeap(undefined);
  for (let i = 0; i < initialItems.length; i++) queue.push(initialItems[i]);
  return queue;
}
