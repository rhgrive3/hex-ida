import assert from 'node:assert/strict';
import test from 'node:test';
import { eliminateDeadPreCallStores } from '../../../js/decompiler/ida-precall-dce.js';

// Authored display rows only. Check both the full body and the separately
// filtered list; neither view should lose the only body under a heading.
function display(header, gap, { second = false, view = 'list', keep = true } = {}) {
  const row = code => ({ code, indent: 1, removed: false });
  const head = row(header);
  const line = row('count = 1;');
  const notes = gap.map(r => typeof r === 'string' ? row(r) : { ...row(''), ...r });
  const tail = (second ? ['printTitle();', 'count = 2;', 'return count;'] : ['return other;']).map(row);
  const body = [head, ...notes, line, ...tail];
  const before = structuredClone(body);
  let current;
  if (view === 'list') current = body.filter(r => !r.removed);
  if (view === 'body') current = [line, ...tail];
  if (view === 'filtered') current = body.filter(r => !r.removed && r.kind !== 'decl');
  if (view === 'same') current = body;
  const changed = eliminateDeadPreCallStores(body, current, new Set(['count']));
  assert.equal(changed, !keep);
  if (!keep) before[notes.length + 1].removed = true;
  assert.deepEqual(body, before);
  if (current && current !== body) {
    assert.equal(current.includes(line), keep);
    assert.deepEqual(current.slice(-tail.length), tail);
  }
}
test('#9993 B246 do and else keep the next body across empty, removed and comment-only rows', () => {
  for (const heading of ['do', 'else', '} else', '  do  ']) {
    for (const gap of [[], ['// note'], ['/* note */'], [{blank:true}, {removed:true, code:'hidden'}, '/* 見出し */']]) {
      display(heading, gap);
    }
  }
});
test('#9993 B246 the full list protects a heading missing from the selected rows in either pass', () => {
  for (const second of [false, true]) {
    display('if (visible)', ['// title', '  '], {second, view:'body'});
    display('if (visible)', [{removed:true,code:'hidden'}, '// title'], {second,view:'body'});
    display('while (ready)', ['/* first */', '// second'], {second, view:'body'});
  }
});
test('#9993 B246 the filtered list independently protects a visible body in either pass', () => {
  for (const second of [false, true]) {
    display('if (visible)', [{code:'int heading;', kind:'decl'}, '/* caption */'], {second, view:'filtered'});
  }
});
test('#9993 B246 a headed row before and after a comment stays distinct from an unrelated later row', () => {
  for (const second of [false,true]) for (const view of ['list','body','same','default']) {
    display('for (;;)', ['/* nearer */', '  ', '// later'], {second, view});
    display('if (visible)', ['// caption', 'printBody();', '/* later */'], {second, view, keep:false});
    display('printHeader();', ['/* do */', '// if (visible)'], {second, view, keep:false});
  }
});
test('#9993 B246 adjacent notes may be combined but must not swallow real intervening text', () => {
  for (const second of [false,true]) {
    display('if (visible)', ['/* first */  /* second */  // more'], {second});
    display('if (visible)', ['/* first */ printBody(); /* second */'], {second,keep:false});
    display('if (visible)', ['// first\nprintBody();'], {second,keep:false});
  }
});

test('#9993 B246 spacing between adjacent comments matches spacing around a heading', () => {
  for (const gap of ['\u3000','\u00a0','\u2003','\t','  ']) for (const second of [false,true]) {
    display('if (visible)', ['/* first */' + gap + '/* second */'], {second});
    display('if (visible)', ['/* first */' + gap + '// second'], {second,view:'body'});
    display('if (visible)', ['/* first */' + gap + 'printBody(); /* second */'], {second,keep:false});
    display('if (visible)', ['/* first */' + gap + '見出し /* second */'], {second,keep:false});
  }
});
