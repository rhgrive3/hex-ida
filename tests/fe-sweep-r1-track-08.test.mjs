import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';

import { lang, setLang } from '../js/i18n.js';
import { renderBeginnerWorkflowPanel } from '../js/ui/beginner/beginner-workflow-panel.js';
import { rankStarterFunctions } from '../js/ui/beginner/auto-analysis-guide.js';
import { narrateV6Enrichment } from '../js/ui/beginner/enrichment-narrator.js';
import { assessPatchRisk, PATCH_RISK_LEVEL } from '../js/ui/beginner/patch-risk-advisor.js';
import { annotateGlossaryTerms } from '../js/ui/beginner/glossary-translator.js';

const INITIAL_LANG = lang();

afterEach(() => {
  setLang(INITIAL_LANG);
});

function createMiniDom() {
  class MiniEl {
    constructor(tag, doc) {
      this.tagName = String(tag).toUpperCase();
      this.ownerDocument = doc;
      this.className = '';
      this.textContent = '';
      this.parentNode = null;
      this.children = [];
      this.attributes = new Map();
    }
    setAttribute(k, v) { this.attributes.set(String(k), String(v)); }
    appendChild(child) {
      if (child.parentNode && child.parentNode !== this) {
        child.parentNode.removeChild(child);
      }
      child.parentNode = this;
      this.children.push(child);
      return child;
    }
    removeChild(child) {
      const i = this.children.indexOf(child);
      if (i >= 0) this.children.splice(i, 1);
      child.parentNode = null;
      return child;
    }
    replaceChildren(...nodes) {
      for (const c of this.children) c.parentNode = null;
      this.children.length = 0;
      for (const n of nodes) this.appendChild(n);
    }
    contains(node) {
      let cur = node;
      while (cur) {
        if (cur === this) return true;
        cur = cur.parentNode;
      }
      return false;
    }
    addEventListener() {}
    removeEventListener() {}
  }

  const doc = {
    createElement(tag) {
      return new MiniEl(tag, doc);
    },
  };
  return { doc, container: doc.createElement('div') };
}

describe('fe-sweep-r1-track-08: Beginner Workflow UI & Glossary regressions', () => {
  it('T8-1: destroy() does not wipe unrelated children after root was detached from container', () => {
    const { doc, container } = createMiniDom();
    const handle = renderBeginnerWorkflowPanel(container, null, { doc });
    assert.equal(container.children.length, 1);
    assert.equal(container.children[0], handle.root);

    // Host replaces container contents (e.g., on binary switch or view change)
    const replacement = doc.createElement('div');
    replacement.textContent = 'New view';
    container.replaceChildren(replacement);
    assert.equal(handle.root.parentNode, null);

    // Stale destroy() must not clear the replacement view
    handle.destroy();
    assert.equal(container.children.length, 1);
    assert.equal(container.children[0], replacement);
    assert.equal(container.children[0].textContent, 'New view');
  });

  it('T8-2: rankStarterFunctions ignores wasmHints when wasmHints.available === false', () => {
    const ranked = rankStarterFunctions(
      [{ vaHex: '0x1000', name: 'sub_1000', size: 64 }],
      {
        enrichmentsByVa: {
          '0x1000': {
            wasmHints: {
              available: false,
              tags: ['crypto', 'entrypoint'],
              callgraph: { roleName: 'entry' },
              constTableRefs: [{ va: '0x2000' }],
              rmwHitCount: 3,
              jumpTableCount: 2,
              vtableRefs: [{ va: '0x3000' }],
            },
          },
        },
      },
    );

    assert.equal(ranked.length, 1);
    assert.equal(ranked[0].category, 'app_logic');
    // app_logic (+10) + size >= 64 (+10) = 20; no unavailable wasmHints bonuses
    assert.equal(ranked[0].score, 20);
  });

  it('T8-3: narrateV6Enrichment does not falsely flag plain C names when rawName is empty or padded', () => {
    setLang('ja');
    const emptyOpt = narrateV6Enrichment(
      { rawName: 'main', demangledName: 'main' },
      { rawName: '' },
    );
    assert.equal(emptyOpt.badges.some((b) => b.id === 'demangled'), false);
    assert.equal(emptyOpt.glossaryKeys.includes('demangle'), false);

    const paddedRaw = narrateV6Enrichment({ rawName: ' main ', demangledName: 'main' });
    assert.equal(paddedRaw.badges.some((b) => b.id === 'demangled'), false);
    assert.equal(paddedRaw.glossaryKeys.includes('demangle'), false);

    const trulyDemangled = narrateV6Enrichment(
      { rawName: '_ZN3Foo3barEv', demangledName: 'Foo::bar()' },
      { rawName: '' },
    );
    assert.equal(trulyDemangled.badges.some((b) => b.id === 'demangled'), true);
    assert.equal(trulyDemangled.glossaryKeys.includes('demangle'), true);
  });

  it('T8-4: assessPatchRisk detects x86_64 lock-prefixed atomic RMW instructions', () => {
    const res = assessPatchRisk({
      instructions: ['lock cmpxchg [rdi], esi', 'ret'],
    });
    assert.equal(res.isFailSafe, false);
    assert.equal(res.level, PATCH_RISK_LEVEL.MEDIUM);
    assert.ok(res.score >= 25);

    const resXadd = assessPatchRisk({
      instructions: [{ text: '0x1000: lock xadd [rax], rbx' }],
    });
    assert.equal(resXadd.level, PATCH_RISK_LEVEL.MEDIUM);
    assert.ok(resXadd.score >= 25);
  });

  it('T8-5: annotateGlossaryTerms does not false-match an ASCII word split by maxInputLength', () => {
    const truncated = annotateGlossaryTerms('packed data', { maxInputLength: 3 });
    assert.deepEqual(truncated.matchedKeys, []);
    assert.equal(truncated.segments.map((s) => s.text).join(''), 'packed data');
    assert.deepEqual(truncated.segments, [{ text: 'packed data', glossaryKey: null }]);

    // Non-ASCII boundary or whitespace boundary at maxInputLength must still match
    const jaAdj = annotateGlossaryTerms('PAC署名', { maxInputLength: 3 });
    assert.deepEqual(jaAdj.matchedKeys, ['pac']);
    assert.equal(jaAdj.segments.map((s) => s.text).join(''), 'PAC署名');

    const spaceBoundary = annotateGlossaryTerms('PAC check', { maxInputLength: 3 });
    assert.deepEqual(spaceBoundary.matchedKeys, ['pac']);
    assert.equal(spaceBoundary.segments.map((s) => s.text).join(''), 'PAC check');
  });
});
