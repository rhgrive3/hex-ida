import { recordFallback } from '../core/wasm-telemetry.js';
import { validateRenderProvenance, renderRecordWitnesses } from '../decompiler/phase8/render-provenance.js';
import { addrHex, parseAddress } from '../format.js';
import { decompiledText } from '../decompile.js';
import { isPseudocodeVarName } from '../decompiler/ida-style-lines.js';
import { scanLineCodeState, objcSelectorOffsets } from '../decompiler/wasm-user-overlay.js';
import { formatCleanViewLines } from '../decompiler/clean-view.js';
import { createReadingProjector, readingLine } from '../decompiler/reading-view.js';
import { explainDecompiledLine } from '../decompiler/line-notes.js';
import { compactPseudoC } from './pseudocode-compact.js';
import { idaStyleLines } from '../decompiler/ida-style.js';
import { tidyDeclinedLines } from '../decompiler/declined-tidy.js';
import { debugLayoutsWasm } from '../decompiler/ida-batch-wasm.js';
import { cStringLiteral } from '../decompiler/string-literals.js';
import { nameDataSlots } from '../decompiler/data-slots.js';
import { h, noteButton, uiButton, plainTextInput } from './primitives.js';
import { glideTo } from './view-sync.js';
import { createDeclarationFold } from './pseudocode-decl-fold.js';
import { decompilerUncertainty, unknownResult } from './unknown-result-display.js';
import { emptyBodyEnd, markPseudocodeLayout, repeatedLossNote } from './pseudocode-quiet.js';
import { WIDE_WINDOW } from './window-size.js';

export { isPseudocodeVarName };

const EMPTY = Object.freeze([]);

function safeBigInt(value) {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number') return Number.isSafeInteger(value) ? BigInt(value) : null;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    try { return BigInt(trimmed); } catch { return null; }
  }
  return null;
}

/*
 * Display-only C highlighting. Each token is a child span of its line, so the
 * line's text (what Copy and the provenance map see) stays byte-identical.
 */
const C_TOKEN = /(\/\*[\s\S]*?(?:\*\/|$)|\/\/.*$)|("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')|(^\s*#(?:include|define|ifdef|ifndef|if|elif|else|endif|pragma)\b)|(\b0[xX][0-9a-fA-F]+(?:[uUlL]{1,3})?\b|\b\d+(?:\.\d+)?(?:[eE][+-]?\d+)?(?:[fFlLuU]{1,3})?\b)|\b(if|else|while|for|do|return|break|continue|switch|case|default|goto|typedef|struct|union|enum|sizeof|const|static|extern)\b|\b(void|bool|char|short|int|long|float|double|unsigned|signed|size_t|uintptr_t|intptr_t|u?int(?:8|16|32|64|128)(?:_t)?|__int(?:8|16|32|64|128)|_(?:BYTE|WORD|DWORD|QWORD|OWORD))\b|\b(__hex_(?:state|nzcv|stack_frame)\w*)\b|\b([A-Za-z_]\w*)(?=\s*\()|\b([A-Za-z_]\w*)\b/g;
const C_TOKEN_CLASS = ['tok-cmt', 'tok-str', 'tok-pp', 'tok-num', 'tok-kw', 'tok-type', 'tok-internal', 'tok-fn', 'tok-id'];
const CMT_ADDR_RE = /^(\/\*\s*(?:block|entry|case)\s+)(0x[0-9a-fA-F]+)(\s*\*\/)$/;

// REG-10194-WRAP (workbench-columns): going to an instruction rebuilds
// the view. Retain both modes only for the lifetime of the open file.
const wrapsByFile = new WeakMap();
const readingFiles = new WeakSet();

// An explicit "Open in pseudo-C" overrides this file's last reading mode.
export function resetReadingMode(file) {
  readingFiles.delete(file);
}

// The legend stays outside <pre> so Copy and line navigation still use C.
export function createReadingControls(text, code, redraw, { quickWrap = false, file = null } = {}) {
  // REG-READING-LABELS: the phone inspector reads this as plain text.
  // Keep the copy contract visible without concatenating glossary entries.
  const hint = h('div', 'ui-hint ui-reading-hint', text(
    '演算はC準拠。一部はC表記。標準コピーは元の疑似C。',
    'C arithmetic, some C syntax. Default copy uses original pseudo-C.',
  ));
  hint.hidden = !readingFiles.has(file);
  // Keep independent wrap choices for C and the longer annotated spelling.
  // REG-DEVICE-WRAP (tests/ui/pseudocode-layout.browser.mjs): main on
  // a 320px phone spans 1522px. Follow the shell until the reader chooses
  // a setting. Leave the legacy sheet's independent control alone.
  const wide = quickWrap ? globalThis.matchMedia?.(WIDE_WINDOW) : null;
  const wraps = wrapsByFile.get(file) ?? { c: undefined, reading: true };
  if (file && typeof file === 'object') wrapsByFile.set(file, wraps);
  const updateWrap = () => {
    const enabled = hint.hidden ? (wraps.c ?? wide?.matches === false) : wraps.reading;
    code.classList.toggle('wrap', enabled);
    wrap.setAttribute('aria-pressed', String(enabled));
    shortcut?.setAttribute('aria-pressed', String(enabled));
  };
  const wrap = uiButton(text('折り返し', 'Wrap'), {
    cls: 'ui-secondary-action', pressed: false,
    onClick: () => {
      const mode = hint.hidden ? 'c' : 'reading';
      wraps[mode] = !code.classList.contains('wrap');
      updateWrap();
    },
  });
  // The compact toolbar and the display menu share the same wrap preference.
  const shortcut = quickWrap ? uiButton('', {
    cls: 'ui-secondary-action ui-quick-wrap', icon: 'wrap', iconOnly: true,
    ariaLabel: text('折り返し', 'Wrap'), pressed: false, onClick: () => wrap.click(),
  }) : null;
  const button = uiButton(text('JS風に読む', 'JS-style view'), {
    cls: 'ui-secondary-action', pressed: !hint.hidden,
    onClick: () => {
      hint.hidden = !hint.hidden;
      if (file && typeof file === 'object') {
        if (hint.hidden) resetReadingMode(file);
        else readingFiles.add(file);
      }
      button.setAttribute('aria-pressed', String(!hint.hidden));
      updateWrap();
      redraw();
    },
  });
  updateWrap();
  wide?.addEventListener('change', updateWrap);
  return {
    hint, button, wrap, shortcut,
    get enabled() { return !hint.hidden; },
    destroy() { wide?.removeEventListener('change', updateWrap); },
  };
}

/** @param {any} row @param {any} content @param {any} [opts] */
export function appendHighlighted(row, content, opts = {}) {
  const { isSig = false, resolveCallee = null, onOpenCallee = null, onOpenAddress = null, onBookmarkAddress = null, resolveString = null, onOpenString = null, text = null, commentState = null } = (opts && typeof opts === 'object') ? opts : {};
  const txt = typeof text === 'function' ? text : ((_ja, en) => en);
  const indent = commentState && !row.classList.contains('prelude')
    ? markPseudocodeLayout(row, content, commentState) : 0;
  const original = content;
  let memoryAt = -1;
  let keywordAt = -1;
  let typeEnd = -1;
  let pointerCasts = false;
  if (opts?.reading && !commentState?.inBlockComment) {
    content = opts.reader ? opts.reader.line(original, opts.index, isSig) : readingLine(original, isSig);
    if (content !== original) {
      row.title = original.trim();
      row.dataset.originalC = original;
      // REG-READER-LINK: retain actual memory.read(p) and Pointer<4
      // inside initializers. The address grammar never consumes a member
      // access, so only a newly introduced memory. denotes a helper.
      const source = original.split('//', 1)[0];
      if (!source.includes('memory.')) memoryAt = content.indexOf('memory.');
      // REG-READER-POINTER-LINK (pseudocode-quiet.test.mjs): in
      // printf(Pointer<const char>(label), 21), only printf and label
      // navigate. A source Pointer<4 or Pointer<int>(input) still names a symbol.
      pointerCasts = content.includes('Pointer<') && !source.includes('Pointer<');
      if (content.trimStart().startsWith('}; let frame: stack_frame;')) keywordAt = content.indexOf('let');
      // REG-READER-KEYWORDS (pseudocode-quiet.test.mjs): keep the warning
      // before "function" a comment, and never link "let (x, y, z)" as a call.
      if (isSig || /^\s*(?:let (?:\w+: |\()|type stack_frame = )/.test(content)) {
        keywordAt = isSig ? content.indexOf('function ') : content.search(/\S/);
        typeEnd = content.indexOf('=');
        if (typeEnd < 0) typeEnd = content.length;
      } else if (/^\s*\w+: Pointer</.test(content)) {
        typeEnd = content.indexOf('<');
      }
    }
  }
  // REG-PSEUDO-CONTINUATION: preserve the literal spaces for selection
  // and Copy. Wrapped panes set their visual width independently of the text.
  if (indent) row.append(h('span', 'ui-code-indent', content.slice(0, indent)));
  let last = indent;
  if (commentState?.inBlockComment) {
    const closeIdx = content.indexOf('*/');
    if (closeIdx < 0) {
      if (content.length > 0) row.append(h('span', 'tok-cmt', content));
      return;
    }
    const end = closeIdx + 2;
    row.append(h('span', 'tok-cmt', content.slice(0, end)));
    commentState.inBlockComment = false;
    last = end;
  }
  C_TOKEN.lastIndex = last;
  for (let match = C_TOKEN.exec(content); match; match = C_TOKEN.exec(content)) {
    if (!match[0]) { C_TOKEN.lastIndex++; continue; }
    if (match.index > last) {
      const gap = content.slice(last, match.index);
      // REG-C-DISPLAY-WRAP: Wrap already supplies the base indent and
      // two spaces. Keep those characters selectable without painting twice.
      if (indent && gap.includes('\n')) {
        const parts = gap.split('\n');
        row.append(parts[0]);
        for (const part of parts.slice(1)) {
          const width = Math.min(indent + 2, part.length - part.trimStart().length);
          row.append('\n', h('span', 'ui-code-indent', part.slice(0, width)), part.slice(width));
        }
      } else row.append(h('span', null, gap));
    }
    const group = match.slice(1).findIndex(value => value !== undefined);
    let cls = C_TOKEN_CLASS[group] || null;
    const tokenText = match[0];
    if (match.index === keywordAt) cls = 'tok-kw';
    if ((memoryAt >= 0 && (match.index === memoryAt || match.index === memoryAt + 'memory.'.length)) ||
        (tokenText === 'Pointer' && content[match.index + 7] === '<' &&
          (match.index < typeEnd || pointerCasts))) cls = 'tok-type';
    if (cls === 'tok-cmt' && typeof onOpenAddress === 'function') {
      const addrMatch = CMT_ADDR_RE.exec(tokenText);
      if (addrMatch) {
        let addrBig = null;
        try { addrBig = BigInt(addrMatch[2]); } catch { addrBig = null; }
        if (addrBig != null) {
          const link = h('span', 'tok-cmt tok-addr-link', addrMatch[2]);
          link.setAttribute('role', 'link');
          link.tabIndex = 0;
          link.setAttribute('data-addr', addrMatch[2]);
          link.title = typeof onBookmarkAddress === 'function'
            ? txt(`${addrMatch[2]} の命令へ移動（Shift+クリックでブックマーク）`, `Jump to ${addrMatch[2]} (Shift+click to bookmark)`)
            : txt(`${addrMatch[2]} の命令へ移動`, `Jump to ${addrMatch[2]}`);
          link.addEventListener('click', (event) => {
            event.stopPropagation();
            if (event.shiftKey && typeof onBookmarkAddress === 'function') {
              onBookmarkAddress(addrBig);
              return;
            }
            onOpenAddress(addrBig);
          });
          if (typeof onBookmarkAddress === 'function') {
            link.addEventListener('contextmenu', (event) => {
              event.preventDefault();
              event.stopPropagation();
              onBookmarkAddress(addrBig);
            });
          }
          link.addEventListener('keydown', (event) => {
            if (event.key === 'Enter' || event.key === ' ') {
              event.preventDefault();
              event.stopPropagation();
              onOpenAddress(addrBig);
            }
          });
          row.append(h('span', 'tok-cmt', addrMatch[1]), link, h('span', 'tok-cmt', addrMatch[3]));
          last = match.index + tokenText.length;
          continue;
        }
      }
    }
    if (cls === 'tok-fn' && !isSig && typeof resolveCallee === 'function' && typeof onOpenCallee === 'function') {
      let addr = null;
      try { addr = resolveCallee(tokenText); } catch { addr = null; }
      if (addr != null) {
        const link = h('span', 'tok-fn tok-fn-link', tokenText);
        link.tabIndex = 0;
        link.setAttribute('role', 'link');
        link.setAttribute('data-tok', tokenText);
        link.title = txt(`${tokenText} の疑似Cを開く`, `Open pseudocode for ${tokenText}`);
        link.addEventListener('click', (event) => {
          event.stopPropagation();
          onOpenCallee(addr, tokenText);
        });
        link.addEventListener('keydown', (event) => {
          if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            event.stopPropagation();
            onOpenCallee(addr, tokenText);
          }
        });
        row.append(link);
        last = match.index + tokenText.length;
        continue;
      }
    }
    if (cls === 'tok-str' && typeof resolveString === 'function' && typeof onOpenString === 'function') {
      let strAddr = null;
      try { strAddr = resolveString(tokenText); } catch { strAddr = null; }
      if (strAddr != null) {
        const link = h('span', 'tok-str tok-str-link', tokenText);
        link.tabIndex = 0;
        link.setAttribute('role', 'link');
        link.setAttribute('data-str-addr', '0x' + strAddr.toString(16));
        link.title = txt(`この文字列（0x${strAddr.toString(16)}）を開く`, `Open this string (0x${strAddr.toString(16)})`);
        const open = (event) => { event.stopPropagation(); onOpenString(strAddr, tokenText); };
        link.addEventListener('click', open);
        link.addEventListener('keydown', (event) => {
          if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); open(event); }
        });
        row.append(link);
        last = match.index + tokenText.length;
        continue;
      }
    }
    if (cls === 'tok-cmt' && commentState && tokenText.startsWith('/*') && !tokenText.endsWith('*/')) {
      commentState.inBlockComment = true;
    }
    const span = h('span', cls, tokenText);
    if (cls === 'tok-cmt' && opts?.lossNotes) repeatedLossNote(span, tokenText, opts.lossNotes);
    if (cls === 'tok-id' || cls === 'tok-internal' || cls === 'tok-fn') {
      span.setAttribute('data-tok', tokenText);
    }
    row.append(span);
    last = match.index + tokenText.length;
  }
  if (last < content.length) row.append(h('span', null, content.slice(last)));
}

/**
 * Advance the block-comment state over one line exactly as appendHighlighted
 * would, without building any nodes. Used for lines shown as plain text.
 */
/* The provenance view's own answer to "is this name in the code on screen",
   from its line texts (the folded preamble is plain text, with no tokens).
   Keyed by the view's code element; see pseudocodeHasIdentifier. */
const identifierCheckers = new WeakMap();

// REG-READER-CLEAN-ROWS (#10286): reserve a1_u32 even if its declaration
// folds into an if. A saved rename must pass the same check before folding.
export function trackPseudocodeIdentifiers(code, lines) {
  identifierCheckers.set(code, name => codeTextHasIdentifier(
    lines.map(line => typeof line === 'string' ? line : line?.text).join('\n'), name));
}

// REG-C-WRAP-FIND (#10286): keep the unbroken text searchable, including
// function-pointer calls where the break after '(' adds new whitespace.
export function paintedStatement(row, line, content) {
  if (!line?.wrappedText) return content;
  row.dataset.unwrapped = content;
  return '    '.repeat(Math.max(0, line.indent || 0)) + line.wrappedText;
}

/** true/false from the view that owns `codeEl`, or null when it has none. */
export function codeElementHasIdentifier(codeEl, name) {
  const check = codeEl ? identifierCheckers.get(codeEl) : undefined;
  return typeof check === 'function' ? check(name) : null;
}

function advanceCommentState(content, commentState) {
  if (!commentState) return;
  let last = 0;
  if (commentState.inBlockComment) {
    const closeIdx = content.indexOf('*/');
    if (closeIdx < 0) return;
    commentState.inBlockComment = false;
    last = closeIdx + 2;
  }
  C_TOKEN.lastIndex = last;
  for (let match = C_TOKEN.exec(content); match; match = C_TOKEN.exec(content)) {
    if (!match[0]) { C_TOKEN.lastIndex++; continue; }
    if (match[1] !== undefined && match[0].startsWith('/*') && !match[0].endsWith('*/')) commentState.inBlockComment = true;
  }
}

// REG-READER-FRAME (pseudocode-light-view.test.mjs): build a JS clipboard
// from the active function model. Folded locals and pending DOM chunks count,
// but the C preamble, inline explanations and navigation controls do not.
export function createReadingRows(lines, lineAt, prelude, signature) {
  const at = i => i < lines.length ? lineAt(i).trim() : '';
  return {
    line: createReadingProjector(at),
    copy() {
      const project = createReadingProjector(at);
      const state = { inBlockComment: false };
      const body = [];
      for (let i = 0; i < lines.length; i++) {
        const source = lineAt(i);
        if (i >= prelude) {
          const isSig = i === signature || (lines[i]?.kind === 'sig' && source.trim() !== '{');
          body.push(state.inBlockComment ? source : project(source, i, isSig));
        }
        advanceCommentState(source, state);
      }
      return body.join('\n');
    },
  };
}

export function attachTokenHighlight(codeEl, opts = {}) {
  const { onHighlightChange } = (opts && typeof opts === 'object') ? opts : {};
  const notifyChange = typeof onHighlightChange === 'function' ? onHighlightChange : null;
  if (!codeEl || typeof codeEl.addEventListener !== 'function') {
    return {
      clear() {},
      next() {},
      prev() {},
      destroy() {},
      get activeToken() { return null; },
      get count() { return 0; },
      get index() { return -1; },
    };
  }
  let tokenIndex = null;
  let activeToken = null;
  let activeNodes = [];
  let activeIdx = -1;
  const ensureIndex = () => {
    if (tokenIndex) return tokenIndex;
    tokenIndex = new Map();
    for (const node of codeEl.querySelectorAll('[data-tok]')) {
      const tok = node.getAttribute('data-tok');
      if (!tok) continue;
      let list = tokenIndex.get(tok);
      if (!list) { list = []; tokenIndex.set(tok, list); }
      list.push(node);
    }
    return tokenIndex;
  };
  const emit = () => {
    notifyChange?.({ token: activeToken, count: activeNodes.length, index: activeIdx });
  };
  const setCurrent = (nextIdx, scroll = false) => {
    if (!activeNodes.length) {
      activeIdx = -1;
      return;
    }
    if (activeIdx >= 0 && activeIdx < activeNodes.length) {
      activeNodes[activeIdx].classList.remove('tok-hit-current');
    }
    activeIdx = ((nextIdx % activeNodes.length) + activeNodes.length) % activeNodes.length;
    const current = activeNodes[activeIdx];
    current.classList.add('tok-hit-current');
    if (scroll) current.scrollIntoView?.({ block: 'nearest' });
  };
  const clear = ({ silent = false } = {}) => {
    const hadActive = activeToken != null || activeNodes.length > 0;
    for (const node of activeNodes) {
      node.classList.remove('tok-hit');
      node.classList.remove('tok-hit-current');
    }
    activeNodes = [];
    activeToken = null;
    activeIdx = -1;
    if (!silent && hadActive) emit();
  };
  const next = () => {
    if (!activeNodes.length) return;
    setCurrent(activeIdx + 1, true);
    emit();
  };
  const prev = () => {
    if (!activeNodes.length) return;
    setCurrent(activeIdx - 1, true);
    emit();
  };
  const onClick = (event) => {
    const target = event.target?.closest?.('[data-tok]');
    if (!target || !codeEl.contains(target)) {
      if (activeToken != null) clear();
      return;
    }
    if (target.classList.contains('tok-fn-link') || target.classList.contains('tok-addr-link')) return;
    const tok = target.getAttribute('data-tok');
    if (!tok) return;
    if (activeToken === tok) {
      clear();
      return;
    }
    clear({ silent: true });
    const matches = ensureIndex().get(tok) || [];
    for (const node of matches) node.classList.add('tok-hit');
    activeToken = tok;
    activeNodes = matches;
    const clickedIdx = matches.indexOf(target);
    setCurrent(clickedIdx >= 0 ? clickedIdx : 0, false);
    emit();
  };
  const onKeyDown = (event) => {
    if (event.key !== 'Escape' || activeToken == null || event.defaultPrevented) return;
    if (typeof document !== 'undefined' && document.querySelector?.('.sheet:not(.parked), .menu, .dialog, .hex-popover:not([data-open="false"]), .hex-drawer:not([data-open="false"]), .hex-modal:not([data-open="false"])')) return;
    event.preventDefault();
    clear();
  };
  codeEl.addEventListener('click', onClick);
  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    document.addEventListener('keydown', onKeyDown);
  }
  const refresh = () => {
    tokenIndex = null;
    if (activeToken == null) return;
    const prevCurrent = (activeIdx >= 0 && activeIdx < activeNodes.length) ? activeNodes[activeIdx] : null;
    const matches = ensureIndex().get(activeToken) || [];
    for (const node of matches) node.classList.add('tok-hit');
    activeNodes = matches;
    if (!matches.length) {
      activeIdx = -1;
    } else {
      const keptIdx = prevCurrent ? matches.indexOf(prevCurrent) : -1;
      setCurrent(keptIdx >= 0 ? keptIdx : 0, false);
    }
    emit();
  };
  return {
    clear: () => clear(),
    next,
    prev,
    refresh,
    destroy: () => {
      clear({ silent: true });
      tokenIndex = null;
      codeEl.removeEventListener?.('click', onClick);
      if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
        document.removeEventListener('keydown', onKeyDown);
      }
    },
    get activeToken() { return activeToken; },
    get count() { return activeNodes.length; },
    get index() { return activeIdx; },
  };
}

// The self-contained typedef/comment/preprocessor header every result starts with.
// Folded by default so the function itself is the first thing on screen.
function lineTextOf(line) {
  return typeof line === 'string' ? line : String(line?.text ?? '');
}

function scanBracesOutsideStrings(line, inBlockComment) {
  let delta = 0;
  let inStr = null;
  let blockComment = inBlockComment;
  let code = '';
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    const next = line[i + 1];
    if (blockComment) {
      if (ch === '*' && next === '/') { blockComment = false; code += ' '; i++; }
      continue;
    }
    if (inStr) {
      code += ch;
      if (ch === '\\' && i + 1 < line.length) { code += line[++i]; continue; }
      if (ch === inStr) inStr = null;
      continue;
    }
    if (ch === '/' && next === '*') { blockComment = true; code += ' '; i++; continue; }
    if (ch === '/' && next === '/') break;
    if (ch === '"' || ch === "'") { inStr = ch; code += ch; continue; }
    if (ch === '{') delta++;
    else if (ch === '}') delta--;
    code += ch;
  }
  return { delta, inBlockComment: blockComment, code: code.trim() };
}

function isStaticInlineHelperLine(trimmed) {
  if (!/^static\s+(?:inline\b|__inline__\b|__HEX_UNUSED\b)/.test(trimmed)) return false;
  if (!trimmed.includes('{')) return false;
  const { delta } = scanBracesOutsideStrings(trimmed, false);
  return delta === 0 && /\}\s*(?:\/\/.*|\/\*.*\*\/)?$/.test(trimmed);
}

// REG-HELPER-BODY-PRELUDE (tests/ui/pseudocode-quiet.test.mjs): bainary-test
// 0x10181a5e4 opened on `static inline unsigned __int128 __hex_a64_load_q(const
// void* p) {`, whose body is on its own rows. The fold stopped there, and 113
// rows of helpers and externs came before the function. The engine's own
// `__hex_` helpers belong to the definitions when a function follows them.
// REG-HELPER-BRACE-ROW (same test): battlecats 0x1000C5D90 opened on
// `static inline uint64_t __hex_a64_fp_to_int(…)`, whose `{` is a row of its
// own, and about 60 rows of helper and externs came before the function.
// Returns the row behind the helper, or `start` when it is not one.
const HELPER_DEFINITION = /^static\s+(?:inline|__inline__|__HEX_UNUSED)\b[^;{}=]*\b__hex_\w+\s*\([^;{}=]*\)\s*(\{?)$/;
function helperDefinitionEnd(lines, start) {
  const header = HELPER_DEFINITION.exec(lineTextOf(lines[start]).trim());
  if (!header) return start;
  const body = header[1] ? start : start + 1;
  if (body !== start && lineTextOf(lines[body]).trim() !== '{') return start;
  let depth = 0;
  let inComment = false;
  for (let i = body; i < lines.length; i++) {
    const scanned = scanBracesOutsideStrings(lineTextOf(lines[i]), inComment);
    inComment = scanned.inBlockComment;
    depth += scanned.delta;
    if (depth === 0) {
      for (let next = i + 1; next < lines.length; next++) {
        const code = lineTextOf(lines[next]).trim();
        if (code.endsWith('{') && !isTypeBlockStart(code) || code === '{') return i + 1;
      }
      return start;
    }
  }
  return start;
}

/** The first row tagged as a signature, helpers of the engine aside. */
function taggedSignature(lines) {
  for (let i = 0; i < lines.length; i++) {
    const end = helperDefinitionEnd(lines, i);
    if (end > i) i = end - 1;
    else if (typeof lines[i] === 'object' && lines[i]?.kind === 'sig') return i;
  }
  return -1;
}

// Storage attributes the decompiler puts in front of a global definition
// (`_Alignas(16) static const uint8_t buf[68] = {`). They do not change what
// kind of line it is, so classify the line without them.
const LEADING_DECL_ATTRS = /^(?:(?:_Alignas|alignas|__attribute__|__declspec)\s*\((?:[^()]|\((?:[^()]|\([^()]*\))*\))*\)\s*)+/;
function withoutLeadingAttrs(trimmed) {
  return LEADING_DECL_ATTRS.test(trimmed) ? trimmed.replace(LEADING_DECL_ATTRS, '') : trimmed;
}

function isTypeBlockStart(rawTrimmed) {
  const trimmed = withoutLeadingAttrs(rawTrimmed);
  // A data definition whose initializer continues on the next lines
  // (`uint8_t unk_200000[368] = {`): the whole block belongs to the prelude.
  if (/=\s*\{\s*$/.test(trimmed) && !/^(?:return|if|else|while|for|do|switch|case)\b/.test(trimmed)) return true;
  if (/^(?:typedef\s+(?:struct|union|enum)\b|(?:struct|union|enum)\b)/.test(trimmed)
    && trimmed.includes('{')
    && !/;\s*$/.test(trimmed)) {
    return true;
  }
  return /^(?:static|extern)\b/.test(trimmed)
    && trimmed.includes('=')
    && trimmed.includes('{')
    && !/;\s*$/.test(trimmed)
    && !/\)\s*\{?\s*$/.test(trimmed);
}

function isPreludeLine(line, hasSigAhead) {
  if (typeof line === 'object' && line?.kind === 'sig') return false;
  const text = withoutLeadingAttrs(lineTextOf(line).trim());
  if (!text) return hasSigAhead;
  if (/^\/\/\s*helper functions\b/i.test(text)) return false;
  if (isStaticInlineHelperLine(text)) return true;
  if (/^(\/\*.*\*\/|\/\/|#(?:if|ifdef|ifndef|elif|else|endif|pragma|include|define)\b)/.test(text)) return true;
  // A helper definition header (`static T sub_x(...)` without `;`) starts real
  // code; folding it would leave its body's `{` orphaned on screen.
  if (/^(?:static|extern)\b/.test(text) && !/;\s*$/.test(text) && /\)\s*\{?\s*$/.test(text)) return false;
  if (/^(?:typedef|static|extern)\b/.test(text) && (hasSigAhead || /;\s*$/.test(text))) return true;
  if (hasSigAhead && /;\s*$/.test(text) && !text.includes('{') && !text.includes('}')) return true;
  return false;
}

export function findSignatureLineIndex(rawLines) {
  if (!Array.isArray(rawLines) || !rawLines.length) return -1;
  let inBlockComment = false;
  let inDefineCont = false;
  let braceDepth = 0;
  for (let i = 0; i < rawLines.length; i++) {
    const raw = lineTextOf(rawLines[i]);
    const trimmed = raw.trim();
    if (inDefineCont) {
      inDefineCont = trimmed.endsWith('\\');
      continue;
    }
    const scanned = scanBracesOutsideStrings(raw, inBlockComment);
    inBlockComment = scanned.inBlockComment;
    if (braceDepth > 0) {
      braceDepth = Math.max(0, braceDepth + scanned.delta);
      continue;
    }
    const code = scanned.code;
    if (!code) continue;
    if (code.startsWith('#')) {
      if (/^#define\b/.test(code) && trimmed.endsWith('\\')) inDefineCont = true;
      continue;
    }
    if (isStaticInlineHelperLine(code)) continue;
    const helperEnd = helperDefinitionEnd(rawLines, i);
    if (helperEnd > i) { i = helperEnd - 1; continue; }
    if (isTypeBlockStart(code)) {
      braceDepth = Math.max(0, scanned.delta);
      continue;
    }
    if (/^(?:typedef|static|extern)\b/.test(withoutLeadingAttrs(code)) && /;\s*$/.test(code)) continue;
    if (/;\s*$/.test(code) && !code.includes('{') && !code.includes('}')) continue;
    return i;
  }
  return -1;
}

function displaySignatureIndex(lines, firstVisible) {
  const tagged = taggedSignature(lines);
  if (tagged >= 0 && lineTextOf(lines[tagged]).trim() !== '{') return tagged;

  // #10201, sub_10056AB64 (tests/ui/pseudocode-first-view.browser.mjs):
  // the bridge tags the brace after a comment-prefixed header.
  const candidate = tagged >= 0 ? tagged - 1 : firstVisible;
  if (candidate < firstVisible) return -1;

  // #10215 (tests/ui/pseudocode-light-view.test.mjs): an untagged static
  // sub_710 can stand alone or precede int target(void) or an ObjC method.
  // Keep it as a fallback until another top-level definition appears.
  let fallback = -1;
  let depth = 0;
  let inComment = false;
  for (let i = candidate; i < lines.length; i++) {
    const scanned = scanBracesOutsideStrings(lineTextOf(lines[i]), inComment);
    inComment = scanned.inBlockComment;
    const topLevel = depth === 0;
    depth = Math.max(0, depth + scanned.delta);
    if (!topLevel) continue;

    const header = withoutLeadingAttrs(scanned.code);
    const isStatic = /^static\b/.test(header);
    const hasBody = header.endsWith('{') || lineTextOf(lines[i + 1]).trim() === '{';
    const isHeader = hasBody && /\(|^[+-]\s*\[/.test(header)
      && !/^(?:#|(?:if|while|for|switch)\b)/.test(header) && !header.includes('=');
    if (i === candidate && (tagged >= 0 || !isStatic)) return isHeader ? i : -1;
    if (!isHeader) continue;
    if (!isStatic) return i;
    fallback = i;
  }
  return fallback;
}

export function preludeLength(lines) {
  if (!Array.isArray(lines) || !lines.length) return 0;
  let firstSig = taggedSignature(lines);
  if (firstSig < 0) {
    firstSig = findSignatureLineIndex(lines);
  }
  const limit = firstSig >= 0 ? firstSig : lines.length;
  const hasSigAhead = firstSig >= 0;
  let count = 0;
  let inBlockComment = false;
  let inDefineCont = false;
  let braceDepth = 0;
  while (count < limit) {
    const line = lines[count];
    if (typeof line === 'object' && line?.kind === 'sig') break;
    const raw = lineTextOf(line);
    const trimmed = raw.trim();
    if (inDefineCont) {
      inDefineCont = trimmed.endsWith('\\');
      count++;
      continue;
    }
    const helperEnd = braceDepth || inBlockComment ? count : helperDefinitionEnd(lines, count);
    if (helperEnd > count) { count = helperEnd; continue; }
    const startedInComment = inBlockComment;
    const scanned = scanBracesOutsideStrings(raw, inBlockComment);
    inBlockComment = scanned.inBlockComment;
    if (braceDepth > 0) {
      braceDepth = Math.max(0, braceDepth + scanned.delta);
      count++;
      continue;
    }
    const code = scanned.code;
    if (!code) {
      if (startedInComment || trimmed !== '' || hasSigAhead) {
        count++;
        continue;
      }
      // Leading/interior blank line without a signature ahead: include if followed by prelude lines.
      let look = count + 1;
      while (look < limit && lineTextOf(lines[look]).trim() === '') look++;
      if (look < limit && isPreludeLine(lines[look], false)) {
        count++;
        continue;
      }
      break;
    }
    if (code.startsWith('#')) {
      if (/^#define\b/.test(code) && trimmed.endsWith('\\')) inDefineCont = true;
      count++;
      continue;
    }
    if (isTypeBlockStart(code)) {
      braceDepth = Math.max(0, scanned.delta);
      count++;
      continue;
    }
    if (!isPreludeLine(code, hasSigAhead)) break;
    count++;
  }
  return count;
}

const REASON_TEXT = {
  'incomplete-map':['この関数は、疑似Cの行と命令の対応表が一部しかありません。', 'The line-to-instruction map for this function is incomplete.'],
  'missing-render-snapshot':['この疑似Cには、命令との対応表が付いていません。', 'This pseudocode carries no line-to-instruction map.'],
  'missing-query-snapshot':['この疑似Cには、命令との対応表が付いていません。', 'This pseudocode carries no line-to-instruction map.'],
  'stale-query-snapshot':['解析結果が更新されました。疑似Cを開き直してください。', 'The analysis changed. Reopen the pseudocode.'],
  'stale-view':['表示が古くなりました。疑似Cを開き直してください。', 'This view is out of date. Reopen the pseudocode.'],
  'invalid-address':['アドレスの形が正しくありません（例: 0x100000450）。', 'Enter an address such as 0x100000450.'],
};

// The render ledger intentionally retains typed BigInt addresses for audit/replay,
// while navigation outcomes cross a UI/query boundary and must be JSON-safe.
// Keep the canonical ledger record untouched and publish only a shallow origin
// view with decimal address identities when necessary.
function navigationWitness(record) {
  const addresses = record?.origin?.addresses;
  if (!Array.isArray(addresses) || !addresses.some(value => typeof value === 'bigint')) return record;
  return Object.freeze({
    ...record,
    origin:Object.freeze({
      ...record.origin,
      addresses:Object.freeze(addresses.map(value => typeof value === 'bigint' ? value.toString() : value)),
    }),
  });
}

/** Navigation over the existing C4-03 map, not a new semantic identity/index.
 * The outer AnalysisQueryAPI snapshot and the inner IR snapshot are distinct:
 * the former guards the lifetime of the latter's immutable query projection.
 * @param {any} query
 * @param {any} [opts]
 */
export function createDecompilerNavigation(query, opts = {}) {
  const { currentSnapshot, isCurrent = () => true, signal } = (opts && typeof opts === 'object') ? opts : {};
  const result = query?.value;
  const map = result?.renderProvenance;
  let reason = null;
  let selected = EMPTY;
  let revision = 0;
  try {
    if (typeof query?.snapshotId !== 'string' || !query.snapshotId || typeof currentSnapshot !== 'function') reason = 'missing-query-snapshot';
    else if (typeof map?.snapshotId !== 'string' || !map.snapshotId) reason = 'missing-render-snapshot';
    else if (map.completeness !== 'complete' || validateRenderProvenance(map).state !== 'complete') reason = 'incomplete-map';
    else if (!map.reverse || typeof map.reverse !== 'object' || Array.isArray(map.reverse)) reason = 'invalid-reverse-map';
    else if (!Array.isArray(result.lines)) reason = 'missing-rendered-lines';
  } catch { reason = 'invalid-map'; }

  const unavailable = value => Object.freeze({ state:'unavailable', reason:value, entities:EMPTY, transforms:EMPTY });
  const check = async () => {
    if (reason) return reason;
    if (signal?.aborted || !isCurrent()) return 'stale-view';
    try {
      const fresh = await currentSnapshot();
      if (signal?.aborted || !isCurrent()) return 'stale-view';
      if (fresh?.snapshotId !== query.snapshotId) return 'stale-query-snapshot';
    } catch { return signal?.aborted ? 'cancelled' : 'snapshot-unavailable'; }
    return null;
  };
  const publish = (refs, recordRefs = [], originKey = null) => {
    const entries = [];
    for (const ref of [...new Set(refs)]) {
      const entity = Object.hasOwn(map.entities, ref) ? map.entities[ref] : null;
      const index = entity?.lineIndex;
      if (!entity || entity.complete !== true || !Number.isSafeInteger(index) || index < 0
          || index >= result.lines.length || entity.entityKey !== ref
          || entity.kind !== (result.lines[index]?.kind ?? null)) return unavailable('unresolved-rendered-entity');
      entries.push(entity);
    }
    const transforms = [];
    for (const index of new Set([...recordRefs, ...entries.flatMap(entity => entity.recordRefs)])) {
      if (!Number.isSafeInteger(index) || index < 0 || index >= map.ledger.length) return unavailable('unresolved-transform-record');
      const record = map.ledger[index];
      if (!record || typeof record !== 'object' || Array.isArray(record)) return unavailable('unresolved-transform-record');
      for (const witness of renderRecordWitnesses(record)) {
        if (record.kind !== 'state-consumer-group' || witness.producedRefs.some(ref => refs.includes(ref))
            || originKey && (witness.originHistory.consumedRefs.includes(originKey) || witness.originHistory.producedRefs.includes(originKey))) {
          transforms.push(navigationWitness(witness));
        }
      }
    }
    selected = Object.freeze(entries.sort((a, b) => a.lineIndex - b.lineIndex));
    return Object.freeze({ state:'ready', reason:null, entities:selected, transforms:Object.freeze(transforms) });
  };

  return Object.freeze({
    available:reason == null,
    reason,
    async checkSnapshot() {
      const refusal = await check();
      return refusal ? unavailable(refusal) : Object.freeze({ state:'ready', reason:null, entities:EMPTY, transforms:EMPTY });
    },
    async selectLine(index) {
      const request = ++revision;
      selected = EMPTY;
      const refusal = await check();
      if (request !== revision) return unavailable('superseded-selection');
      if (refusal) return unavailable(refusal);
      if (!Number.isSafeInteger(index) || index < 0 || index >= result.lines.length) return unavailable('invalid-line');
      return publish([`L${index}:${result.lines[index].kind ?? 'null'}`]);
    },
    async selectLines(indices) {
      const request = ++revision;
      selected = EMPTY;
      const refusal = await check();
      if (request !== revision) return unavailable('superseded-selection');
      if (refusal) return unavailable(refusal);
      if (!Array.isArray(indices) || !indices.length) return unavailable('invalid-line');
      const refs = [];
      for (const index of indices) {
        if (!Number.isSafeInteger(index) || index < 0 || index >= result.lines.length) return unavailable('invalid-line');
        refs.push(`L${index}:${result.lines[index].kind ?? 'null'}`);
      }
      return publish(refs);
    },
    async selectOrigin(kind, value) {
      const request = ++revision;
      selected = EMPTY;
      const refusal = await check();
      if (request !== revision) return unavailable('superseded-selection');
      if (refusal) return unavailable(refusal);
      if (!['addr', 'row', 'ir', 'ssa'].includes(kind)
          || !['string', 'bigint', 'number'].includes(typeof value)
          || typeof value === 'number' && !Number.isSafeInteger(value)) return unavailable('invalid-origin');
      const key = `${kind}:${value}`;
      const refs = Object.hasOwn(map.reverse, key) ? map.reverse[key] : EMPTY;
      if (!Array.isArray(refs)) return unavailable('invalid-reverse-map');
      // Follow the producer's reverse index, and require its forward edge too.
      const field = { addr:'addresses', row:'rows', ir:'ir', ssa:'ssaRefs' }[kind];
      if (refs.some(ref => !Object.hasOwn(map.entities, ref) || !map.entities[ref]?.origins?.[field]?.some(origin => String(origin) === String(value)))) {
        return unavailable('inconsistent-reverse-map');
      }
      const recordRefs = map.transformReverse && Object.hasOwn(map.transformReverse, key) ? map.transformReverse[key] : EMPTY;
      if (!Array.isArray(recordRefs)) return unavailable('invalid-transform-reverse-map');
      for (const index of recordRefs) {
        const record = Array.isArray(map?.ledger) && Number.isInteger(index) && index >= 0 && index < map.ledger.length ? map.ledger[index] : null;
        if (!record || typeof record !== 'object') return unavailable('inconsistent-transform-reverse-map');
        const matches = renderRecordWitnesses(record).some(witness => {
        const history = witness?.originHistory;
        return history
          ? history.consumedRefs?.includes(key) || history.producedRefs?.includes(key)
          : witness?.origin?.[{ addr:'addresses', row:'rows', ir:'ir', ssa:value?.startsWith?.('def:') ? 'ssaDefs' : 'ssaUses' }[kind]]
            ?.some(origin => String(origin) === (kind === 'ssa' ? String(value).replace(/^(def|use):/, '') : String(value)));
        });
        if (!matches) return unavailable('inconsistent-transform-reverse-map');
      }
      return publish(refs, recordRefs, key);
    },
    async openAddress(address, navigate) {
      const selection = selected;
      const request = revision;
      const refusal = await check();
      if (refusal) return unavailable(refusal);
      if (request !== revision || selection !== selected) return unavailable('superseded-selection');
      if (typeof address !== 'bigint' || address < 0n || typeof navigate !== 'function'
          || !selected.some(entity => Array.isArray(entity?.origins?.addresses) && entity.origins.addresses.some(origin => String(origin) === String(address)))) {
        return unavailable('address-not-in-selection');
      }
      navigate(address);
      return Object.freeze({ state:'ready', reason:null, entities:selected });
    },
  });
}

/** Product pseudocode consumer. Text and navigation share the same logical
 * lines; a wrapped display never changes the canonical line/entity mapping.
 */
let provenanceViewSeq = 0;

// The address text that idaStyleLines hands to stringAt (0x…, global_…,
// &global_…, unk_…, with an optional integer suffix) as a BigInt, or null.
export function literalAddressFromRaw(raw) {
  if (typeof raw === 'bigint') return raw;
  if (typeof raw === 'number') return Number.isSafeInteger(raw) && raw >= 0 ? BigInt(raw) : null;
  const cleaned = String(raw ?? '').trim().replace(/^&\s*/, '').replace(/^(?:global|unk)_/, '0x').replace(/[uUlL]+$/, '');
  if (!/^0[xX][0-9A-Fa-f]+$/.test(cleaned)) return null;
  try { return BigInt(cleaned); } catch { return null; }
}

// REG-LOGICAL-RENAME / REG-LEX-BINDINGS (tests/ui/ipad-comfort.test.mjs):
// v1 /* c */ ::item is qualified, [p\nv1:v1] has one local argument,
// and a spliced literal or // comment hides the next physical line.
// Remove splices before lexing and retain original offsets for edits.
function localIdentifiers(source) {
  const splices = [];
  let removed = 0;
  const logical = source.replace(/(?:\\|\?\?\/)\r?\n/g, (splice, at) => {
    splices.push({ at:at - removed, size:splice.length });
    removed += splice.length;
    return '';
  });
  const mask = new Uint8Array(logical.length);
  const literals = logical.includes('[') ? new Uint8Array(logical.length) : null;
  let block = false, offset = 0;
  for (const row of logical.split('\n')) {
    const state = scanLineCodeState(row, block, false, literals?.subarray(offset));
    mask.set(state.mask, offset);
    block = state.nextInBlockComment;
    offset += row.length + 1;
  }
  // Blanking trivia keeps selector offsets aligned with the token stream.
  const code = logical.replace(/[\s\S]/g, (ch, i) => mask[i] ? ch : ' ');
  // REG-QUOTED-SELECTOR (tests/ui/ipad-comfort.test.mjs): [p v1:"x"]
  // needs an argument for selector parsing. Keep literals out of code.
  // REG-LEX-BINDINGS: blank a preceding // note too, or 'note' makes
  // the following [p v1:arg] look like an array subscript.
  const selectors = literals ? objcSelectorOffsets(
    logical.replace(/[\s\S]/g, (ch, i) => mask[i] || literals[i] ? ch : ' '), mask) : null;
  const spans = [];
  let member = false, spliceIndex = 0, shift = 0;
  for (const token of code.matchAll(/([\p{ID_Continue}$]+)|::|->|\S/gu)) {
    const i = token.index, id = token[1];
    while (spliceIndex < splices.length && splices[spliceIndex].at <= i) shift += splices[spliceIndex++].size;
    if (id && !member && !selectors?.has(i) && !/^\s*::/.test(code.slice(i + id.length))) {
      // Never collapse physical rows when an identifier itself is split.
      const split = spliceIndex < splices.length && splices[spliceIndex].at < i + id.length;
      spans.push({ id, start:i + shift, split });
    }
    member = token[0] === '.' || token[0] === '->' || token[0] === '::';
  }
  return spans;
}

export function codeTextHasIdentifier(src, name) {
  return !!name && localIdentifiers(String(src ?? '')).some(span => span.id === name);
}

/** Apply the user's variable names to identifiers the decompiler left
 * unrenamed, e.g. the `a1_i32` copy that the engine adds for a parameter
 * after it has applied the user's names. Identifiers it already renamed are
 * gone from the text, so nothing is renamed twice; a name that would clash
 * with another identifier in the text is skipped. Works on line objects,
 * strings, or one multi-line string. Returns the input when nothing applies.
 */
export function applyUserVarNames(lines, names) {
  if (!(names instanceof Map) || names.size === 0) return lines;
  const single = typeof lines === 'string';
  const list = single ? lines.split('\n') : lines;
  if (!Array.isArray(list)) return lines;
  const texts = list.map(line => typeof line === 'string' ? line : line?.text ?? '');
  const spans = localIdentifiers(texts.join('\n'));
  const idents = new Set(spans.map(span => span.id));
  const split = new Set(spans.filter(span => span.split).map(span => span.id));
  const apply = new Map();
  for (const [from, to] of names) {
    // REG-SPLIT-IDENT (tests/ui/ipad-comfort.test.mjs): v\\\n1 followed
    // by v1 must keep both spellings to avoid a partially renamed local.
    if (!isPseudocodeVarName(from) || split.has(from) || !to || from === to || !idents.has(from)) continue;
    if (!isPseudocodeVarName(to) || idents.has(to)) continue;
    idents.add(to);
    apply.set(from, to);
  }
  if (apply.size === 0) return lines;
  let base = 0, cursor = 0;
  const out = list.map((line, index) => {
    const text = texts[index];
    let next = '', from = 0;
    while (cursor < spans.length && spans[cursor].start < base + text.length) {
      const { start, id } = spans[cursor++];
      if (!apply.has(id)) continue;
      next += text.slice(from, start - base) + apply.get(id);
      from = start - base + id.length;
    }
    base += text.length + 1;
    if (!from) return line;
    next += text.slice(from);
    return typeof line === 'string' ? next : { ...line, text:next };
  });
  return single ? out.join('\n') : out;
}

/** Whether a line of C does something, as opposed to a brace, a label or `uint64_t v1;`. */
export function lineComputes(line, kind = 'stmt') {
  if (kind === 'sig' || kind === 'blank' || kind === 'comment') return false;
  const c = String(line ?? '').replace(/"(?:\\.|[^"\\])*"/g, '""').replace(/\/\*.*?\*\//g, '').replace(/\/\/.*$/, '').trim();
  if (/^(?:\}\s*)?(?:else|do)?\s*[{}]*;?$/.test(c) || /^(?:default|case\b.*|[A-Za-z_]\w*)\s*:$/.test(c)) return false;
  if (/^(?:#|typedef\b|extern\b)/.test(c)) return false;
  return /[()]|\+\+|--|[^=!<>]=[^=]|^(?:return|goto|break|continue)\b/.test(c);
}

export function createDecompilerProvenanceView(query, options = {}) {
  // A mapped instruction is an explicit Assembly target. Token address links
  // remain generic; preserve the callback contract for standalone consumers.
  options = (options && typeof options === 'object') ? options : {};
  const openInstruction = options.onOpenInstruction ?? options.onNavigate;
  const text = options.text ?? ((_ja, en) => en);
  const navigation = createDecompilerNavigation(query, options);
  const uncertainty = decompilerUncertainty(query, text);
  const root = h('div', 'ui-decompiler-provenance');
  const codeId = `ui-pseudocode-${++provenanceViewSeq}`;
  const code = h('pre', 'ui-pseudocode mono');
  code.id = codeId;
  code.tabIndex = 0;
  const foldBar = h('button', 'ui-prelude-fold-bar');
  foldBar.type = 'button';
  foldBar.hidden = true;
  foldBar.setAttribute('role', 'button');
  foldBar.tabIndex = 0;
  foldBar.setAttribute('aria-expanded', 'false');
  foldBar.setAttribute('aria-controls', codeId);
  if (options.hostViewMenu) foldBar.classList.add('in-toolbar');
  /* REG-PRESS-ANSWER (tests/ui/function-press-sync.browser.mjs): the answer to
     a press, the instruction chip and the occurrence counter stand in a bar of
     fixed height that the host gives. In the toolbar and under the code they
     changed the height of the pane the reader had just pressed. */
  const statusHost = options.statusHost ?? null;
  const status = h('p', 'ui-hint');
  status.setAttribute('role', 'status');
  status.setAttribute('aria-live', 'polite');
  const details = h('div', 'ui-code-toolbar ui-provenance-details');
  const toolbarAddr = h('span', 'ui-toolbar-addr');
  toolbarAddr.hidden = true;
  let currentSelectedAddr = null;
  let selectedAddrs = [];
  /* Each clickable code row's own select action, so a menu opened on a row
     (right click / long press) can act on that row, not the one selected
     before. */
  const rowSelectors = new WeakMap();
  const history = h('div', 'ui-provenance-history');
  const controls = h('div', 'ui-code-toolbar');
  const input = h('input', 'mono');
  input.type = 'text';
  input.placeholder = text('命令アドレス 0x…', 'Instruction 0x…');
  input.setAttribute('aria-label', text('命令アドレスから疑似Cの行を探す', 'Find the pseudocode line for an instruction address'));
  input.classList.add('ui-addr-lookup');
  plainTextInput(input, { enterKeyHint: 'go' });
  const rows = [];
  const rowsByOrig = new Map();
  const patchTitles = new Map();
  const markPatched = row => {
    if (!patchTitles.has(row)) patchTitles.set(row, row.title);
    row.classList.add('patched');
    row.title = text('書き換えた命令を含む行', 'Line includes a patched instruction');
  };
  let action = 0;
  let renderSeq = 0;
  let activeOrigIndices = null;
  // A later render chunk can contain more rows for an already selected origin.
  let selectedOrigIndices = null;
  let selectionPainted = false;
  let ensureRenderedThrough = null;
  /** The pressed row when it stands for no original line (a brace, a note). */
  let looseRow = null;
  let nextScroll = 'center';
  /** Viewport height the reader's finger is at, for a line asked for from the assembly. */
  let nextAt = null;
  /** An instruction pressed in the assembly beside the code asks for its line. */
  let fromAssembly = null;
  /** Display position of an original line below the preamble; set by each render. */
  let positionOfOrig = null;
  /** Rows that compute something, so that their missing instructions are a gap. */
  const computingRows = new WeakSet();
  const declarations = createDeclarationFold(codeId, text);
  // The element that scrolls the code: the pane itself, the sheet, or on a
  // phone the whole route.
  const scrollerOfCode = () => {
    const own = code.closest?.('.ui-workspace-content') ? code : (code.closest?.('.sheet-body') ?? code);
    return own === code && code.scrollHeight <= code.clientHeight ? code.closest?.('.ui-route-host') ?? code : own;
  };
  /** The first visible line and how far below the top edge it starts. */
  const takePlace = () => {
    const scroller = code.isConnected ? scrollerOfCode() : null;
    if (typeof scroller?.getBoundingClientRect !== 'function') return null;
    const place = { top: scroller.scrollTop, left: code.scrollLeft, line: null, offset: 0, loose: looseRow ? rows.indexOf(looseRow) : -1 };
    if (!place.top) return place;
    const edge = scroller.getBoundingClientRect().top;
    for (const [idx, row] of rows.entries()) {
      const box = row?.getBoundingClientRect();
      if (!box?.height || box.bottom <= edge) continue;
      return { ...place, line: idx, offset: box.top - edge };
    }
    return place;
  };
  const putPlace = (place) => {
    const scroller = place && code.isConnected ? scrollerOfCode() : null;
    if (typeof scroller?.getBoundingClientRect !== 'function') return;
    ensureRenderedThrough?.([place.line, place.loose].filter((idx) => idx != null && idx >= 0));
    const loose = place.loose >= 0 ? rows[place.loose] : null;
    if (loose) pressLoose(loose, computingRows.has(loose), { quiet: true });
    scroller.scrollTop = place.top;
    code.scrollLeft = place.left;
    const box = place.line == null ? null : rows[place.line]?.getBoundingClientRect();
    if (box?.height) scroller.scrollTop += box.top - scroller.getBoundingClientRect().top - place.offset;
  };
  /* A drag that marks text is not a press on the line. Text that was already
     marked is: an iPad keeps the old selection until after the click, so the
     next tap on any line did nothing. */
  let markedAtPress = '';
  const markedText = () => (typeof window === 'undefined' ? '' : window.getSelection?.()?.toString() || '');
  code.addEventListener('pointerdown', () => { markedAtPress = markedText(); }, true);
  const pressIsNotForLine = (event, row) => {
    const marked = markedText();
    if (marked && marked !== markedAtPress) return true;
    const link = event?.target?.closest?.('.tok-fn-link, .tok-addr-link');
    return !!link && row.contains?.(link) === true;
  };
  const scrollRowIntoView = (row) => {
    declarations.reveal(row);
    const block = nextScroll;
    const at = nextAt;
    nextScroll = 'center';
    nextAt = null;
    if (!row || typeof row.scrollIntoView !== 'function') return;
    const doScroll = () => {
      if (options.signal?.aborted || options.isCurrent?.() === false) return;
      // #10172 N4. The legacy sheet scrolls its body. A workspace must
      // never scroll an ancestor, even when its code pane is short.
      if (!code.clientHeight || !code.contains?.(row)) {
        row.scrollIntoView({ block });
        return;
      }
      // REG-PSEUDO-PHONE-REVEAL (tests/ui/patch-editor-safety.browser.mjs): on a
      // phone the code pane grows with its text and the route scrolls, so
      // `?addr=` selected a line 70px below the screen and showed the top.
      const scroller = scrollerOfCode();
      // Tapping a line that is on screen must leave the page where it is.
      const still = block === 'nearest' || (scroller !== code && scroller.classList.contains('ui-route-host'));
      if (scroller.scrollHeight <= scroller.clientHeight) return;
      const pane = scroller.getBoundingClientRect();
      const line = row.getBoundingClientRect();
      if (still && line.top >= pane.top && line.bottom <= pane.bottom) return;
      if (at != null) {
        // Beside the instruction that was pressed, so the eye moves straight across.
        glideTo(scroller, scroller.scrollTop + line.top - Math.max(pane.top, Math.min(at, pane.bottom - line.height)));
        return;
      }
      scroller.scrollTop += block === 'nearest'
        ? (line.top < pane.top ? line.top - pane.top : line.bottom - pane.bottom)
        : line.top - pane.top - (pane.height - line.height) / 2;
    };
    if (row.isConnected === false) {
      const schedule = typeof requestAnimationFrame === 'function'
        ? requestAnimationFrame
        : (fn) => setTimeout(fn, 0);
      schedule(() => {
        if (row.isConnected === false) {
          setTimeout(doScroll, 0);
        } else {
          doScroll();
        }
      });
      return;
    }
    doScroll();
  };
  const label = value => {
    const addr = safeBigInt(value);
    return addr != null ? addrHex(addr) : String(value);
  };
  const reasonText = reason => {
    const entry = REASON_TEXT[reason];
    return entry ? text(entry[0], entry[1]) : text('対応表を利用できません。', 'Mapping unavailable.');
  };
  const setToolbarAddresses = (addrs, onOpen) => {
    toolbarAddr.replaceChildren();
    if (!Array.isArray(addrs) || !addrs.length) {
      toolbarAddr.hidden = true;
      return;
    }
    const primary = addrs[0];
    const primaryLabel = label(primary);
    const chip = h('button', 'ui-toolbar-addr-chip mono');
    chip.type = 'button';
    chip.setAttribute('data-addr', primaryLabel);
    chip.setAttribute('aria-label', text(`${primaryLabel} のアセンブリへ移動`, `Jump to assembly at ${primaryLabel}`));
    chip.title = addrs.length > 1
      ? text(`${primaryLabel} ほか ${addrs.length - 1} 件の命令へ移動`, `Jump to ${primaryLabel} (+${addrs.length - 1} more)`)
      : text(`${primaryLabel} のアセンブリへ移動`, `Jump to assembly at ${primaryLabel}`);
    const dot = h('span', 'ui-toolbar-addr-dot');
    dot.setAttribute('aria-hidden', 'true');
    const addrText = h('span', 'ui-toolbar-addr-text', primaryLabel);
    const arrow = h('span', 'ui-toolbar-addr-arrow', '↗');
    arrow.setAttribute('aria-hidden', 'true');
    chip.append(dot, addrText);
    if (addrs.length > 1) {
      chip.append(h('span', 'ui-toolbar-addr-more', `+${addrs.length - 1}`));
    }
    chip.append(arrow);
    chip.addEventListener('click', () => { onOpen?.(primary); });
    toolbarAddr.append(chip);
    toolbarAddr.hidden = false;
  };
  // REG-PSEUDO-PAINT (tests/ui/decompiler-provenance-initial-jump.test.mjs):
  // selecting [0, 399] before row 399 arrives must later clear both rows.
  // Resolve both selections against the current groups, including split and
  // merged lines, without keeping a second index of rendered nodes.
  const selectionRows = (active, loose) => {
    const result = new Set();
    if (loose) result.add(loose);
    if (active) for (const oi of active) {
      for (const row of rowsByOrig.get(oi) ?? EMPTY) result.add(row);
    }
    return result;
  };
  const markSelected = (row, on) => {
    row.classList.toggle('selected', on);
    row.setAttribute('aria-current', String(on));
  };
  const paintSelection = (active, loose = null) => {
    const previous = selectionRows(selectedOrigIndices, looseRow);
    const next = selectionRows(active, loose);
    selectedOrigIndices = active;
    looseRow = loose;
    // applyPseudoState in product-base.js can replace the whole selection
    // with one restored row. A late chunk may still carry the old selection,
    // so check for restoration if even one expected mark is missing.
    let checkRestored = !previous.size;
    for (const row of previous) {
      if (!row.classList.contains('selected')) checkRestored = true;
      else if (!next.has(row)) markSelected(row, false);
    }
    if (checkRestored) {
      for (const row of code.querySelectorAll?.('.ui-pseudocode-line.selected') ?? EMPTY) {
        if (!next.has(row)) markSelected(row, false);
      }
    }
    // REG-PSEUDO-PAINT: the first selection gives mapped rows an explicit
    // current state. Keep that work off the initial render of an idle view.
    if (!selectionPainted) {
      selectionPainted = true;
      for (const group of rowsByOrig.values()) for (const row of group) {
        if (!next.has(row) && row.getAttribute('aria-current') == null) row.setAttribute('aria-current', 'false');
      }
    }
    for (const row of next) {
      if (!row.classList.contains('selected')) markSelected(row, true);
    }
  };
  /** The words in the fixed bar; `certainty` is confirmed, inferred, none or unknown. */
  const say = (certainty, words) => {
    status.setAttribute('data-certainty', certainty);
    status.textContent = words;
    if (statusHost) status.title = words;
  };
  /* REG-PRESS-ANSWER (tests/ui/function-press-sync.browser.mjs): pressing `{`,
     the signature or `uint64_t v1;` did nothing at all. Every line now takes
     the selection. "None" is only said of a line that computes nothing; a
     statement whose instructions the engine did not record is "not known". */
  const reportUnmappedWords = () => say('none', text('この命令は疑似Cに現れません', 'This instruction does not appear in the pseudo-C'));
  const pressLoose = (row, computes, { quiet = false } = {}) => {
    action++;
    details.replaceChildren();
    history.replaceChildren();
    setToolbarAddresses([], null);
    currentSelectedAddr = null;
    paintSelection(null, row);
    if (computes) say('unknown', text('この行に対応する命令は分かっていません', 'The instructions of this line are not known'));
    else say('none', text('この行に対応する命令はありません', 'This line has no instructions of its own'));
    if (!quiet) try { options.onSelectNothing?.(); } catch { recordFallback('decompiler-provenance:select-nothing'); }
  };
  code.addEventListener('click', (event) => {
    const row = event?.target?.closest?.('.ui-pseudocode-line');
    if (!row || rowSelectors.has(row) || pressIsNotForLine(event, row)) return;
    pressLoose(row, computingRows.has(row));
  });
  const show = outcome => {
    details.replaceChildren();
    history.replaceChildren();
    setToolbarAddresses([], null);
    paintSelection(new Set(outcome.entities.map(entity => entity.lineIndex)));
    // REG-RESULT-LOSS: an invalid lookup after a selection must also
    // clear the address used by bookmark and assembly actions.
    currentSelectedAddr = null;
    const asked = fromAssembly;
    fromAssembly = null;
    if (outcome.state !== 'ready') {
      status.setAttribute('data-certainty', 'unknown');
      status.textContent = unknownResult(text) + ' · ' + reasonText(outcome.reason);
      return;
    }
    status.setAttribute('data-certainty', 'confirmed');
    const recordsWithHistory = (outcome.transforms ?? EMPTY).filter(record => record.originHistory || record.suppressedRender);
    const changeHistoryPage = async offset => {
      const serial = ++action;
      const current = await navigation.checkSnapshot();
      if (serial !== action) return;
      if (current.state !== 'ready') show(current);
      else showHistory(offset);
    };
    // REG-HISTORY-COLON (tests/phase8/provenance/navigation.test.mjs):
    // adding zero with one shared source leaves no elided references.
    // Omit empty labels rather than printing "Elided expression origins: ".
    const historyLine = (label, refs) => refs.length ? label + refs.join(', ') + '\n' : '';
    const showHistory = offset => {
      history.replaceChildren();
      for (const record of recordsWithHistory.slice(offset, offset + 16)) {
        const item = h('details');
        item.append(h('summary', 'ui-hint', `${record.rule} (${record.proof})`));
        if (record.suppressedRender) {
          item.append(h('p', 'ui-hint', text('初期表示で省略: ', 'Omitted during initial rendering: ') + record.suppressedRender.reason));
          item.append(h('pre', 'mono', historyLine(text('元の命令: ', 'Original instructions: '), record.origin.ir)
            + text('対応する変換前のC行はありません。意味上の削除や等価性の証明ではありません。',
              'No pre-transform C line exists. This is not proof of semantic deletion or equivalence.')));
          history.append(item);
          continue;
        }
        const origins = record.originHistory;
        if (record.renderedRemoval) {
          const removal = record.renderedRemoval;
          item.append(h('p', 'ui-hint',
            (removal.operation === 'suppress' ? text('表示文を非表示化', 'Rendered statement suppressed')
              : text('表示文を削除', 'Rendered statement removed'))
            + text('（変換前の行 ', ' (pre-transform line ') + (removal.lineIndex + 1) + text('）', ')')
            + (record.removedRefs?.length ? '' : text(' — 対応未確定', ' — binding unresolved'))));
        }
        item.append(h('pre', 'mono',
          historyLine(text('変換前: ', 'Consumed: '), origins.consumedRefs)
          + historyLine(text('変換後: ', 'Produced: '), origins.producedRefs)
          + historyLine(text('式の出典から除去: ', 'Elided expression origins: '), origins.elidedRefs)
          + (record.renderedBinding === 'producer-bound'
            ? text('この式を使う表示行に対応しています。IRの削除を意味しません。',
              'Bound to the rendered consumer of this expression. This does not mean canonical IR was deleted.')
            : text('表示行への対応は未確定です。IRの削除を意味しません。',
              'Rendered binding is unresolved. This does not mean canonical IR was deleted.'))));
        history.append(item);
      }
      if (offset > 0) history.append(uiButton(text('前の履歴', 'Previous history'), { onClick:() => changeHistoryPage(offset - 16) }));
      if (offset + 16 < recordsWithHistory.length) history.append(uiButton(text('次の履歴', 'Next history'), { onClick:() => changeHistoryPage(offset + 16) }));
    };
    showHistory(0);
    if (!outcome.entities.length && statusHost && asked != null && !recordsWithHistory.length) {
      reportUnmappedWords();
      return;
    }
    if (!outcome.entities.length) {
      currentSelectedAddr = null;
      status.textContent = recordsWithHistory.length && recordsWithHistory.every(record => record.suppressedRender)
        ? text('初期表示での省略履歴があります。対応する表示行はありません。', 'Initial-render omission history exists. There is no corresponding rendered line.')
        : recordsWithHistory.length
        ? text('変換履歴がありますが、表示行への対応は未確定です。', 'Transform history exists, but its rendered binding is unresolved.')
        : text('この命令に対応する表示行はありません。', 'No rendered line maps to this instruction.');
      return;
    }
    if (statusHost) say('confirmed', text(`${outcome.entities.length} 行が対応します`, `${outcome.entities.length} matching line${outcome.entities.length === 1 ? '' : 's'}`));
    else status.textContent = `${outcome.entities.length} ` + text('行が対応しています。下のアドレスを押すと元の命令へ移動します。', 'matching lines. Press an address below to jump to its instruction.');
    const addresses = [...new Set(outcome.entities.flatMap(entity => Array.isArray(entity?.origins?.addresses) ? entity.origins.addresses : []).map(String))];
    currentSelectedAddr = addresses.length ? safeBigInt(addresses[0]) : null;
    selectedAddrs = addresses.map(safeBigInt).filter((value) => value != null);
    if (currentSelectedAddr != null) { try { options.onSelectAddress?.(currentSelectedAddr, addresses.map(safeBigInt).filter((value) => value != null)); } catch { recordFallback('decompiler-provenance:catch_L715'); } }
    setToolbarAddresses(addresses, async (value) => {
      const serial = ++action;
      const addrBig = safeBigInt(value);
      if (addrBig == null) {
        show({ state:'unavailable', reason:'invalid-address', entities:EMPTY });
        return;
      }
      const opened = await navigation.openAddress(addrBig, address => {
        if (serial === action && !options.signal?.aborted && options.isCurrent?.() !== false) openInstruction?.(address);
      });
      if (serial === action && opened.state !== 'ready') show(opened);
    });
    const records = [...new Set(outcome.entities.flatMap(entity => entity.recordRefs))];
    const kinds = [...new Set(records.map(index => query.value.renderProvenance.ledger[index]?.kind).filter(Boolean))];
    const changeAddressPage = async nextOffset => {
      const serial = ++action;
      const current = await navigation.checkSnapshot();
      if (serial !== action) return;
      if (current.state !== 'ready') show(current);
      else renderAddresses(nextOffset);
    };
    const renderAddresses = offset => {
      details.replaceChildren();
      for (const value of addresses.slice(offset, offset + 64)) {
        details.append(uiButton(label(value), { cls:'ui-secondary-action', onClick:async () => {
          const serial = ++action;
          const addrBig = safeBigInt(value);
          if (addrBig == null) {
            show({ state:'unavailable', reason:'invalid-address', entities:EMPTY });
            return;
          }
          const opened = await navigation.openAddress(addrBig, address => {
            if (serial === action && !options.signal?.aborted && options.isCurrent?.() !== false) openInstruction?.(address);
          });
          if (serial === action && opened.state !== 'ready') show(opened);
        } }));
      }
      if (addresses.length > 64) {
        details.append(h('span', 'ui-hint', `${offset + 1}–${Math.min(offset + 64, addresses.length)} / ${addresses.length}`));
        if (offset > 0) details.append(uiButton(text('前の命令', 'Previous addresses'), { onClick:() => changeAddressPage(offset - 64) }));
        if (offset + 64 < addresses.length) details.append(uiButton(text('次の命令', 'Next addresses'), { onClick:() => changeAddressPage(offset + 64) }));
      }
      if (kinds.length) details.append(h('span', 'ui-hint', text('変換: ', 'Transforms: ') + kinds.join(', ')));
    };
    renderAddresses(0);
  };
  // REG-PRESS-STILL (tests/ui/function-press-sync.browser.mjs): pressing line 40
  // of sub_61F2C centred it under the finger. `reveal` is for a line somebody
  // asked for from elsewhere; a pressed line is already where the reader looks.
  const select = async (operation, { reveal = true } = {}) => {
    const serial = ++action;
    const outcome = await operation();
    if (serial !== action) return;
    if (outcome.state === 'ready' && outcome.entities.length) {
      ensureRenderedThrough?.(outcome.entities.map((e) => e.lineIndex));
    }
    show(outcome);
    if (outcome.state === 'ready' && outcome.entities.length) {
      const targetEntity = outcome.entities.find((e) => rows[e.lineIndex]);
      const row = targetEntity ? rows[targetEntity.lineIndex] : null;
      if (reveal) scrollRowIntoView(row);
      row?.focus?.({ preventScroll:true });
    }
  };
  /* Fallback line map: when the render-provenance map is unavailable, each
     rendered line still carries the instruction addresses it was built from. */
  const sourceLines = Array.isArray(query?.value?.lines) ? query.value.lines : null;
  const sourcePrelude = sourceLines ? preludeLength(sourceLines) : 0;
  const activeLineByOrig = new Map();
  const extractLineAddrs = (line) => {
    if (!line || typeof line !== 'object' || line.kind === 'sig' || line.kind === 'blank') return [];
    // REG-SOURCE-LINE-OPERANDS: `int v2 = a1[8] - a2 * a1[9];` is a declaration
    // and the only line of its four instructions. `int v1;` computes nothing.
    // Regression: tests/ui/decompiler-provenance-initial-jump.test.mjs.
    if (line.kind === 'decl' && !/[^=!<>]=[^=]/.test(String(line.text ?? ''))) return [];
    const raw = line?.source?.addresses?.length ? line.source.addresses : (line?.addr != null ? [line.addr] : []);
    const out = [];
    for (const value of raw) {
      const big = safeBigInt(value);
      if (big != null && big >= 0n) out.push(big);
    }
    return out;
  };
  const sourceAddrsOf = (idx, extraIndices = null) => {
    const seen = new Set();
    const out = [];
    const pushAll = (list) => {
      for (const v of list) {
        const k = v.toString();
        if (!seen.has(k)) { seen.add(k); out.push(v); }
      }
    };
    const indices = Array.isArray(extraIndices) && extraIndices.length ? extraIndices : [idx];
    for (const oi of indices) {
      if (oi >= sourcePrelude) pushAll(extractLineAddrs(sourceLines?.[oi]));
      const activeLine = activeLineByOrig.get(oi);
      if (activeLine) pushAll(extractLineAddrs(activeLine));
    }
    return out;
  };
  const sourceMap = !navigation.available && Array.isArray(sourceLines) && sourceLines.some((_line, i) => sourceAddrsOf(i).length > 0);
  /** The number printed beside an original line. */
  const lineNumberOf = (idx) => {
    const at = positionOfOrig?.(idx);
    return at == null ? null : at + 1;
  };
  const selectSource = (idx, mergedIdxs = null, preferredAddress = null, { reveal = true, quiet = false } = {}) => {
    action++;
    const asked = fromAssembly;
    fromAssembly = null;
    const idxList = Array.isArray(mergedIdxs) && mergedIdxs.length ? mergedIdxs : [idx];
    ensureRenderedThrough?.(idxList);
    details.replaceChildren();
    history.replaceChildren();
    setToolbarAddresses([], null);
    const addrs = sourceAddrsOf(idx, idxList);
    paintSelection(new Set(idxList));
    if (!addrs.length) {
      currentSelectedAddr = null;
      status.setAttribute('data-certainty', 'unknown');
      status.textContent = text('対応する命令は不明です。', 'Source instruction: Unknown.');
      return;
    }
    // A merged display row can expose several original addresses. Preserve
    // the exact requested origin rather than publishing its first neighbor.
    if (preferredAddress != null) {
      let at = addrs.indexOf(preferredAddress);
      if (at < 0) {
        let nearest = null;
        for (let i = 0; i < addrs.length; i++) {
          if (addrs[i] <= preferredAddress && (nearest == null || addrs[i] > nearest)) {
            nearest = addrs[i]; at = i;
          }
        }
      }
      if (at > 0) addrs.unshift(...addrs.splice(at, 1));
    }
    const exact = asked == null || addrs.includes(asked);
    currentSelectedAddr = addrs[0];
    selectedAddrs = addrs;
    if (!quiet) try { options.onSelectAddress?.(currentSelectedAddr, addrs); } catch { recordFallback('decompiler-provenance:catch_L803'); }
    setToolbarAddresses(addrs, (value) => {
      if (!options.signal?.aborted && options.isCurrent?.() !== false) openInstruction?.(value);
    });
    status.setAttribute('data-certainty', 'inferred');
    status.textContent = addrs.length > 1
      ? text(`対応する命令（${addrs.length}件）`, `Source instructions (${addrs.length})`)
      : text('対応する命令', 'Source instruction');
    if (statusHost) {
      const at = lineNumberOf(idx);
      if (asked == null) say('inferred', text(`対応する命令 ${addrs.length}件`, `${addrs.length} matching instruction${addrs.length === 1 ? '' : 's'}`));
      else if (exact) say('inferred', at == null ? text('疑似Cの対応する行です', 'This is its line in the pseudo-C') : text(`疑似Cの ${at} 行目に対応します`, `Matches pseudo-C line ${at}`));
      // The line before an instruction is only its neighbour, and is said to be one.
      else say('unknown', at == null ? text('この命令そのものの行はありません。直前の行を示しています', 'No line of its own. Showing the line before it')
        : text(`この命令そのものの行はありません。直前の ${at} 行目を示しています`, `No line of its own. Showing line ${at}, just before it`));
    }
    if (navigation.reason) { status.setAttribute('data-reason', navigation.reason); if (!statusHost) status.title = navigation.reason; }
    for (const value of addrs.slice(0, 64)) {
      details.append(uiButton(label(value), { cls:'ui-secondary-action', onClick:() => {
        if (!options.signal?.aborted && options.isCurrent?.() !== false) openInstruction?.(value);
      } }));
    }
    if (reveal) scrollRowIntoView(rows[idx]);
  };
  // The nearest line before an address only stands for it while control can run
  // from one to the other. REG-UNMAPPED-INSN: 0x100007728 in sub_10000761C is a
  // landing pad behind the `ret` at 0x100007718 that the engine leaves out;
  // following a reference to it selected `return 1;` as if that were the call.
  const codeBreaks = (Array.isArray(query?.value?.codeBreaks) ? query.value.codeBreaks : [])
    .map(safeBigInt).filter((value) => value != null);
  const flowEndsBetween = (from, to) => codeBreaks.some((value) => value >= from && value < to);
  const NOT_IN_CODE = -2;
  const sourceLineFor = (address) => {
    let visibleExact = -1, visibleNearest = -1, visibleNearestAddr = null;
    let hiddenExact = -1, hiddenNearest = -1, hiddenNearestAddr = null;
    for (let i = 0; sourceLines && i < sourceLines.length; i++) {
      const visible = activeOrigIndices ? activeOrigIndices.has(i) : Boolean(rows[i]);
      for (const value of sourceAddrsOf(i)) {
        if (value === address) {
          if (visible) { visibleExact = i; break; }
          if (hiddenExact < 0) hiddenExact = i;
        } else if (value < address) {
          if (visible && (visibleNearestAddr == null || value > visibleNearestAddr)) {
            visibleNearest = i;
            visibleNearestAddr = value;
          } else if (!visible && (hiddenNearestAddr == null || value > hiddenNearestAddr)) {
            hiddenNearest = i;
            hiddenNearestAddr = value;
          }
        }
      }
      if (visibleExact >= 0) break;
    }
    if (visibleExact >= 0) return visibleExact;
    if (hiddenExact >= 0) return hiddenExact;
    const nearestAddr = hiddenNearestAddr == null || (visibleNearestAddr != null && visibleNearestAddr >= hiddenNearestAddr)
      ? visibleNearestAddr : hiddenNearestAddr;
    if (nearestAddr != null && flowEndsBetween(nearestAddr, address)) return NOT_IN_CODE;
    if (visibleNearest >= 0 && hiddenNearest >= 0) {
      return visibleNearestAddr >= hiddenNearestAddr ? visibleNearest : hiddenNearest;
    }
    return visibleNearest >= 0 ? visibleNearest : hiddenNearest;
  };
  const reportUnmapped = (address) => {
    const asked = fromAssembly;
    fromAssembly = null;
    if (statusHost) {
      setToolbarAddresses([address], (value) => {
        if (!options.signal?.aborted && options.isCurrent?.() !== false) openInstruction?.(value);
      });
      if (asked != null) reportUnmappedWords();
      else say('none', text(`${label(address)} の命令は疑似Cに現れません`, `The instruction at ${label(address)} does not appear in the pseudo-C`));
    } else {
      status.setAttribute('data-certainty', 'unknown');
      status.textContent = text(`${label(address)} の命令は、この疑似Cには出ていません。`, `The instruction at ${label(address)} does not appear in this pseudocode.`);
    }
    try { options.onUnmappedAddress?.(address); } catch { recordFallback('decompiler-provenance:unmapped'); }
  };
  const find = uiButton(text('行へ', 'Go to line'), { cls:'ui-secondary-action ui-addr-lookup-go', ariaLabel:text('命令アドレスの行へ移動', 'Go to the line for this instruction address'), onClick:() => {
    const address = parseAddress(input.value);
    if (address == null || address < 0n) {
      action++;
      show({ state:'unavailable', reason:'invalid-address', entities:EMPTY });
      return;
    }
    if (!navigation.available && sourceMap) {
      const idx = sourceLineFor(address);
      if (idx >= 0) {
        selectSource(idx, null, address);
      } else {
        action++;
        details.replaceChildren();
        history.replaceChildren();
        setToolbarAddresses([], null);
        paintSelection(null);
        currentSelectedAddr = null;
        reportUnmapped(address);
      }
      return;
    }
    return select(() => navigation.selectOrigin('addr', address));
  } });
  input.addEventListener('keydown', event => {
    if (event.isComposing || event.keyCode === 229) return;
    if (event.key === 'Enter') { event.preventDefault(); find.click(); }
  });
  input.disabled = find.disabled = !(navigation.available || sourceMap);
  if (Array.isArray(options.extraToolbarActions)) {
    for (const extra of options.extraToolbarActions) {
      if (extra) controls.append(extra);
    }
  }
  /* Secondary tools live in one "More" menu so the toolbar stays a single
     short row on phones and iPad mini: display toggles (wrap, Clean View,
     type definitions) and the instruction-address → line lookup. The Find bar
     also accepts an address, so the lookup is never the only way in. */
  const viewMenu = h('div', 'ui-view-menu');
  const viewMenuButton = uiButton(text('その他 ▾', 'More ▾'), { cls:'ui-secondary-action ui-view-menu-toggle', ariaLabel:text('表示の切り替えと行への移動', 'Display options and go to line') });
  viewMenuButton.setAttribute('aria-haspopup', 'true');
  viewMenuButton.setAttribute('aria-expanded', 'false');
  const viewMenuPanel = h('div', 'ui-view-menu-panel');
  viewMenuPanel.hidden = true;
  viewMenuPanel.setAttribute('role', 'group');
  viewMenuPanel.setAttribute('aria-label', text('表示の切り替え', 'Display options'));
  /* Keep the dropdown inside the visible viewport. On a landscape phone the
     panel opened below the toolbar and ran ~55px past the bottom edge, so its
     last toggles could not be reached. Open on whichever side has more room
     and scroll inside the panel when neither side fits it whole. */
  const fitViewMenuPanel = () => {
    if (typeof window === 'undefined' || typeof viewMenuButton.getBoundingClientRect !== 'function') return;
    const style = viewMenuPanel.style;
    if (!style) return;
    style.maxHeight = '';
    style.left = '';
    style.right = '';
    style.maxWidth = '';
    viewMenuPanel.classList?.remove?.('opens-up');
    const viewportHeight = window.visualViewport?.height || window.innerHeight || 0;
    const viewportWidth = window.visualViewport?.width || window.innerWidth || 0;
    if (!(viewportHeight > 0)) return;
    const anchor = viewMenuButton.getBoundingClientRect();
    const margin = 8;
    const below = viewportHeight - anchor.bottom - margin - 4;
    const above = anchor.top - margin - 4;
    const needed = viewMenuPanel.scrollHeight || 0;
    const up = needed > below && above > below;
    viewMenuPanel.classList?.toggle?.('opens-up', up);
    const room = Math.max(120, Math.floor(up ? above : below));
    if (needed > room) style.maxHeight = room + 'px';
    if (viewportWidth > margin * 2 && typeof viewMenuPanel.getBoundingClientRect === 'function') {
      const maxAllowedWidth = Math.max(160, Math.floor(viewportWidth - margin * 2));
      let panelRect = viewMenuPanel.getBoundingClientRect();
      if (panelRect.width > maxAllowedWidth) {
        style.maxWidth = maxAllowedWidth + 'px';
        panelRect = viewMenuPanel.getBoundingClientRect();
      }
      if (panelRect.left < margin || panelRect.right > viewportWidth - margin) {
        const clampedViewportLeft = Math.max(
          margin,
          Math.min(panelRect.left, viewportWidth - margin - panelRect.width),
        );
        style.right = 'auto';
        style.left = Math.round(clampedViewportLeft - anchor.left) + 'px';
      }
    }
  };
  const setViewMenuOpen = (open) => {
    viewMenuPanel.hidden = !open;
    viewMenuButton.setAttribute('aria-expanded', String(open));
    if (open) fitViewMenuPanel();
  };
  viewMenuButton.addEventListener('click', () => setViewMenuOpen(viewMenuPanel.hidden));
  viewMenu.addEventListener?.('keydown', (event) => {
    if (event.key === 'Escape' && !viewMenuPanel.hidden) { event.preventDefault?.(); setViewMenuOpen(false); viewMenuButton.focus?.(); }
  });
  let detachOutside = () => {};
  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function' && !options.signal?.aborted) {
    const onOutside = (event) => {
      if (viewMenuPanel.hidden || !viewMenu.isConnected) return;
      if (event?.target && typeof viewMenu.contains === 'function' && viewMenu.contains(event.target)) return;
      setViewMenuOpen(false);
    };
    let outsideDetached = false;
    detachOutside = () => {
      if (outsideDetached) return;
      outsideDetached = true;
      document.removeEventListener('pointerdown', onOutside, true);
    };
    document.addEventListener('pointerdown', onOutside, true);
    options.signal?.addEventListener?.('abort', detachOutside, { once:true });
  }
  viewMenu.append(viewMenuButton, viewMenuPanel);
  const lookupRow = h('div', 'ui-view-menu-lookup');
  lookupRow.append(input, find);
  viewMenuPanel.append(lookupRow);
  const viewToggleNodes = [];
  const addViewToggle = (node) => { if (node) { node.classList.add('ui-view-toggle'); viewMenuPanel.append(node); viewToggleNodes.push(node); } };
  let menuPreludeToggleRef = null;
  if (Array.isArray(options.viewToggles)) for (const node of options.viewToggles) addViewToggle(node);

  let tokenHighlight = null;
  const tokNav = h('span', 'ui-tok-nav');
  tokNav.hidden = true;
  const tokCount = h('span', 'ui-hint mono');
  const tokPrev = uiButton('↑', {
    cls: 'ui-secondary-action',
    ariaLabel: text('前の一致', 'Previous occurrence'),
    onClick: () => tokenHighlight?.prev(),
  });
  const tokNext = uiButton('↓', {
    cls: 'ui-secondary-action',
    ariaLabel: text('次の一致', 'Next occurrence'),
    onClick: () => tokenHighlight?.next(),
  });
  const tokActions = h('span', 'ui-tok-actions');
  tokNav.append(tokCount, tokPrev, tokNext, tokActions);
  if (!statusHost) controls.append(tokNav);
  const syncTokActions = (token) => {
    tokActions.replaceChildren();
    if (!token || typeof options.tokenActions !== 'function') return;
    let actions = null;
    // `NSString` stands for the slot `global_10291F370`: act on that slot.
    const slot = slotTokens.get(token);
    try { actions = options.tokenActions(slot == null ? token : `global_${slot.toString(16).toUpperCase()}`); } catch { actions = null; }
    if (!Array.isArray(actions)) return;
    for (const act of actions) {
      if (!act || typeof act.onClick !== 'function') continue;
      const btn = uiButton(act.label, { cls: 'ui-secondary-action', onClick: () => act.onClick() });
      if (act.title) { btn.title = act.title; btn.setAttribute('aria-label', act.title); }
      tokActions.append(btn);
    }
  };

  let setStringAtImpl = null;
  let styleSkipped = null;
  /** Slot address behind a displayed class name (`NSString`), set with the lines. */
  let slotTokens = new Map();
  let destroyed = false;
  const rawLines = query?.value?.lines;
  let userVarNames = null;
  try { userVarNames = typeof options.userVarNames === 'function' ? options.userVarNames() : null; } catch { userVarNames = null; }
  const normalizedRawLines = Array.isArray(rawLines)
    ? applyUserVarNames(rawLines.map((line, origIdx) => {
      if (typeof line === 'string') return { kind: 'stmt', indent: 0, text: line, row: null, addr: null, note: null, _origIdx: origIdx };
      if (!line || typeof line !== 'object') return { kind: 'blank', indent: 0, text: '', row: null, addr: null, note: null, _origIdx: origIdx };
      return { ...line, text: line.text == null ? '' : String(line.text), _origIdx: origIdx };
    }), userVarNames)
    : null;
  const compilableText = applyUserVarNames((typeof query?.value?.pseudocode === 'string' && query.value.pseudocode)
    || (typeof query?.value?.text === 'string' && query.value.text)
    || (normalizedRawLines
      ? decompiledText({ ...query.value, lines: normalizedRawLines })
      : (() => {
        const val = query?.value;
        const c = typeof val === 'string' ? val : val?.code;
        return typeof c === 'string' ? c : decompiledText(c);
      })()), userVarNames);

  const reading = createReadingControls(text, code, () => renderReading?.(), { quickWrap: options.hostViewMenu, file: options.wrapFile });
  if (reading.shortcut) controls.append(reading.shortcut);
  let renderReading = null;
  let reader = null;
  addViewToggle(reading.wrap);
  if (normalizedRawLines) {
    const indexedRaw = normalizedRawLines;
    const cleanedResult = formatCleanViewLines(indexedRaw, {
      hideTypedefPrelude: false,
      elideDeadSpills: true,
      refineAppleSwift: true,
    });
    const baseClean = Array.isArray(cleanedResult?.lines) ? cleanedResult.lines : indexedRaw;
    let stringAt = typeof options.stringAt === 'function' ? options.stringAt : null;
    const symbolFor = typeof options.symbolFor === 'function' ? options.symbolFor : null;
    // Remember which address each string literal in the view came from, so a
    // tap on the literal can open that string. The output itself is unchanged.
    // Two addresses that read as the same literal leave it ambiguous (null):
    // the tap could not tell which one is meant, so it stays plain text, as
    // resolveStringLiteralAddress does for the string index.
    const literalAddr = new Map();
    const recordingStringAt = (fn) => (fn ? (raw) => {
      const value = fn(raw);
      if (value != null) {
        const big = literalAddressFromRaw(raw);
        if (big != null) {
          try {
            const key = cStringLiteral(String(value));
            if (!literalAddr.has(key)) literalAddr.set(key, big);
            else if (literalAddr.get(key) !== big) literalAddr.set(key, null);
          } catch { recordFallback('decompiler-provenance:literal-addr'); }
        }
      }
      return value;
    } : null);
    let dataSlots = options.dataSlots ?? null;
    const nameSlots = (lines) => {
      const named = nameDataSlots(lines, dataSlots);
      slotTokens = named.tokens;
      if (userVarNames instanceof Map) for (const name of userVarNames.values()) slotTokens.delete(name);
      for (const [literal, address] of named.literals) {
        literalAddr.set(literal, literalAddr.has(literal) && literalAddr.get(literal) !== address ? null : address);
      }
      return named.lines;
    };
    // Independent of the string names, so a late string refresh reuses it.
    // An engine that stopped is not asked again.
    let declined = null;
    const declinedLines = () => {
      const stopped = styleSkipped === 'engine-error'
        || (Array.isArray(query.value.warnings) && query.value.warnings.includes('wasm-style-skipped:engine-error'));
      if (stopped) return baseClean;
      declined ??= tidyDeclinedLines(baseClean, displaySignatureIndex(baseClean, preludeLength(baseClean)));
      return declined;
    };
    const styleLines = () => {
      const pass = options.idaStyle === false ? null
        : idaStyleLines(baseClean, { hideCompilePrelude: false, stringAt: recordingStringAt(stringAt), symbolFor, engineOnly: options.engineOnly === true });
      styleSkipped = pass?.styleSkipped ?? null;
      // Formatting was declined here or in the worker: drop redundant casts only.
      const styled = pass && !styleSkipped ? pass.lines : declinedLines();
      const lines = options.dwarf && options.idaStyle !== false ? debugLayoutsWasm(styled, options.dwarf) ?? styled : styled;
      return applyUserVarNames(nameSlots(lines), userVarNames);
    };
    let cleanLines = styleLines();
    let cleanViewOn = options.cleanView !== false;
    // The line-by-line view reads best with a short note per line; follow the
    // view until the reader decides for themselves.
    let notesOn = options.lineNotes ?? !cleanViewOn;
    let notesTouched = options.lineNotes != null;

    let preludeShown = false;
    let activePreludeCount = 0;
    const menuPreludeToggle = uiButton('', {
      cls: 'ui-secondary-action',
      pressed: false,
      onClick: () => togglePrelude(),
    });
    const syncPreludeUi = (count = activePreludeCount) => {
      activePreludeCount = count;
      const hasPrelude = count > 0;
      // REG-PREAMBLE-LINES (tests/ui/ipad-comfort.test.mjs): a single
      // typedef can span three folded lines. Count lines in both labels.
      const lineCount = `${count} ${count === 1 ? 'line' : 'lines'}`;
      const showLabel = text(`▸ 関数前の定義（${count} 行）を表示`, `▸ Show preamble definitions (${lineCount})`);
      const hideLabel = text(`▾ 関数前の定義（${count} 行）をたたむ`, `▾ Hide preamble definitions (${lineCount})`);
      const hint = text(
        'typedef・#pragma・#define・extern などの定義です。コピーやエクスポートには常に含まれます。',
        'Includes typedef, #pragma, #define, and extern definitions. Always included in Copy and Export.',
      );
      code.classList.toggle('fold-prelude', hasPrelude);
      code.classList.toggle('show-prelude', hasPrelude && preludeShown);
      foldBar.hidden = !hasPrelude;
      foldBar.setAttribute('aria-expanded', String(hasPrelude && preludeShown));
      if (foldBar.classList.contains('in-toolbar')) {
        // Short label in the toolbar; the arrow and aria-expanded carry the state.
        // 「関数前の」 is dropped on narrow phones by CSS so the button fits the row.
        // The visible words are the accessible name (no aria-label that says
        // something else); the arrow is decoration.
        const arrow = h('span', 'ui-fold-arrow');
        arrow.setAttribute('aria-hidden', 'true');
        foldBar.replaceChildren(
          arrow,
          ' ',
          // REG-PREAMBLE-LINES (tests/ui/ipad-comfort.test.mjs): hiding
          // the English noun at <=480px left the button named only "3 lines".
          h('span', 'ui-fold-long', text('関数前の', '')),
          text(`定義 ${count}行`, `Preamble · ${lineCount}`),
        );
        foldBar.removeAttribute('aria-label');
        foldBar.title = (preludeShown ? hideLabel : showLabel) + '\n' + hint;
      } else {
        foldBar.textContent = preludeShown ? hideLabel : showLabel;
        foldBar.title = hint;
      }
      menuPreludeToggle.hidden = !hasPrelude;
      menuPreludeToggle.setAttribute('aria-pressed', String(hasPrelude && preludeShown));
      menuPreludeToggle.setAttribute('aria-expanded', String(hasPrelude && preludeShown));
      menuPreludeToggle.textContent = preludeShown ? hideLabel : showLabel;
      menuPreludeToggle.title = hint;
    };
    let upgradePrelude = null;
    const togglePrelude = () => {
      if (activePreludeCount <= 0) return;
      preludeShown = !preludeShown;
      if (preludeShown) upgradePrelude?.();
      syncPreludeUi(activePreludeCount);
    };
    foldBar.addEventListener('click', togglePrelude);
    foldBar.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault?.();
        togglePrelude();
      }
    });
    addViewToggle(menuPreludeToggle);
    menuPreludeToggleRef = menuPreludeToggle;
    syncPreludeUi(preludeLength(cleanViewOn ? cleanLines : indexedRaw));
    const cleanToggle = uiButton(text('整形表示', 'Clean View'), {
      cls: 'ui-secondary-action',
      pressed: cleanViewOn,
      onClick: () => {
        cleanViewOn = !cleanViewOn;
        cleanToggle.setAttribute('aria-pressed', String(cleanViewOn));
        if (!notesTouched) {
          notesOn = !cleanViewOn;
          notesToggle.setAttribute('aria-pressed', String(notesOn));
        }
        redraw();
      },
    });
    addViewToggle(cleanToggle);
    addViewToggle(reading.button);
    renderReading = () => {
      // REG-READER-SLOTS: even a hidden legend displaced the code and
      // history slots in the default view (navigation.test.mjs, view-sync).
      if (reading.enabled) root.insertBefore(reading.hint, code);
      else reading.hint.remove();
      options.onReadingChange?.(reading.enabled);
      redraw();
    };
    const notesToggle = uiButton(text('行ごとの説明', 'Line notes'), {
      cls: 'ui-secondary-action',
      pressed: notesOn,
      onClick: () => {
        notesOn = !notesOn;
        notesTouched = true;
        notesToggle.setAttribute('aria-pressed', String(notesOn));
        redraw();
      },
    });
    addViewToggle(notesToggle);
    const noteCache = new Map();
    const noteFor = (line) => {
      if (line.kind === 'blank' || line.kind === 'sig') return null;
      if (typeof line.note === 'string' && line.note.trim()) return line.note.trim();
      const key = String(line.text ?? '');
      if (!noteCache.has(key)) {
        const n = explainDecompiledLine(key, { stringAt });
        noteCache.set(key, n ? text(n.ja, n.en) : null);
      }
      return noteCache.get(key);
    };

    const fnComment = typeof options.functionComment === 'string' ? options.functionComment.trim() : '';
    const makeCommentRow = () => {
      const commentRow = h('span', 'ui-pseudocode-line is-fn-comment');
      const commentLines = fnComment.split(/\r?\n/).map(part => `// ${part}`).join('\n');
      commentRow.append(h('span', 'tok-cmt', commentLines), h('span', null, '\n'));
      return commentRow;
    };

    setStringAtImpl = (nextStringAt, nextSlots = dataSlots) => {
      if (destroyed || options.signal?.aborted) return;
      const fn = typeof nextStringAt === 'function' ? nextStringAt : null;
      if (fn === stringAt && nextSlots === dataSlots) return;
      stringAt = fn;
      dataSlots = nextSlots;
      noteCache.clear();
      literalAddr.clear();
      cleanLines = styleLines();
      redraw();
    };
    /* REG-PRESS-STILL (tests/ui/function-press-sync.browser.mjs): names of
       strings arrive after the first paint and draw every row again. The pane
       went back to the top, then jumped to centre the selected line, and the
       assembly was told about a press nobody made. Keep the first visible row
       where it is, and put the selection back without a word. */
    const redraw = () => {
      const place = takePlace();
      const prevAddr = currentSelectedAddr;
      renderActiveLines();
      if (prevAddr != null) {
        if (navigation.available) void select(() => navigation.selectOrigin('addr', prevAddr), { reveal: false });
        else if (sourceMap) {
          const idx = sourceLineFor(prevAddr);
          if (idx >= 0) selectSource(idx, null, prevAddr, { reveal: false, quiet: true });
        }
      }
      putPlace(place);
    };
    const renderActiveLines = () => {
      action++;
      currentSelectedAddr = null;
      details.replaceChildren();
      history.replaceChildren();
      setToolbarAddresses([], null);
      tokenHighlight?.destroy?.();
      tokenHighlight = null;
      tokNav.hidden = true;
      tokCount.textContent = '';
      tokCount.title = '';
      code.replaceChildren();
      rows.length = 0;
      rowsByOrig.clear();
      patchTitles.clear();
      selectedOrigIndices = null;
      selectionPainted = false;
      looseRow = null;
      const activeLines = !cleanViewOn ? indexedRaw
        : options.idaStyle === false || styleSkipped ? cleanLines
        : compactPseudoC(cleanLines, displaySignatureIndex(cleanLines, preludeLength(cleanLines)),
          { wrapExpressions: !reading.enabled });
      // REG-RENAME-LEX: a note containing score cannot block a rename to score.
      trackPseudocodeIdentifiers(code, cleanViewOn ? cleanLines : indexedRaw);
      const activePrelude = preludeLength(activeLines);
      // REG-LONG-LINE-NUMBER (tests/ui/large-function-view.browser.mjs): the C of
      // YWP 0x100E91048 has 13,546 lines, and "2023" broke into "202" and "3".
      const digits = String(activeLines.length - activePrelude).length;
      code.classList.toggle('many-lines', digits > 3);
      if (digits > 3) code.style.setProperty('--line-digits', String(digits));
      const signature = displaySignatureIndex(activeLines, activePrelude);
      const appendFolded = declarations.prepare(activeLines, signature);
      const returnOnlyEnd = query.value.returnsImmediately === true ? emptyBodyEnd(activeLines, signature) : -1;
      syncPreludeUi(activePrelude);
      const renderEpoch = ++renderSeq;
      const origIndicesOf = (lineObj) => {
        const out = [];
        const seen = new Set();
        if (Array.isArray(lineObj?._origIdxs)) {
          for (const v of lineObj._origIdxs) {
            if (Number.isInteger(v) && v >= 0 && !seen.has(v)) { seen.add(v); out.push(v); }
          }
        }
        if (Number.isInteger(lineObj?._origIdx) && lineObj._origIdx >= 0 && !seen.has(lineObj._origIdx)) {
          seen.add(lineObj._origIdx);
          out.push(lineObj._origIdx);
        }
        return out;
      };
      activeOrigIndices = new Set();
      activeLineByOrig.clear();
      const origToActivePos = new Map();
      for (let i = 0; i < activeLines.length; i++) {
        for (const oi of origIndicesOf(activeLines[i])) {
          activeOrigIndices.add(oi);
          if (!origToActivePos.has(oi)) origToActivePos.set(oi, i);
          if (!activeLineByOrig.has(oi)) activeLineByOrig.set(oi, activeLines[i]);
        }
      }
      positionOfOrig = (oi) => {
        const at = origToActivePos.get(oi);
        return at == null || at < activePrelude ? null : at - activePrelude;
      };
      let commentInserted = false;
      const commentState = { inBlockComment: false };
      const INITIAL_SYNC_LINES = 160;
      const CHUNK_LINES = 240;
      const REVEAL_LINES_BELOW = 80;
      // One set of highlight callbacks for the whole view, not one per line.
      const highlightOpts = {
        isSig: false,
        text,
        commentState,
        lossNotes: new Set(),
        resolveCallee: options.resolveCallee || null,
        onOpenCallee: options.onOpenCallee || null,
        onOpenAddress: typeof options.onNavigate === 'function'
          ? (address) => { if (!options.signal?.aborted && options.isCurrent?.() !== false) options.onNavigate(address); }
          : null,
        onBookmarkAddress: typeof options.onBookmarkAddress === 'function'
          ? (address) => { if (!options.signal?.aborted && options.isCurrent?.() !== false) options.onBookmarkAddress(address); }
          : null,
        resolveString: (literal) => {
          if (literalAddr.has(literal)) return literalAddr.get(literal);
          try { return typeof options.resolveStringLiteral === 'function' ? options.resolveStringLiteral(literal) : null; } catch { return null; }
        },
        onOpenString: typeof options.onOpenString === 'function'
          ? (address, literal) => { if (!options.signal?.aborted && options.isCurrent?.() !== false) options.onOpenString(address, literal); }
          : null,
      };
      // While the preamble is folded its lines are plain text: a data blob
      // there (`uint8_t unk_…[2960] = {…}`) would otherwise cost one span per
      // byte and links nobody can see. The row text is the same; tokens are
      // added when the reader unfolds it.
      const plainPrelude = [];
      const lineContentAt = (index) => {
        const rawLine = activeLines[index];
        if (typeof rawLine === 'string') return rawLine;
        if (!rawLine || typeof rawLine !== 'object' || rawLine.kind === 'blank') return '';
        return '    '.repeat(Math.max(0, rawLine.indent || 0)) + (rawLine.text == null ? '' : String(rawLine.text));
      };
      reader = reading.enabled ? createReadingRows(activeLines, lineContentAt, activePrelude, signature) : null;
      // Match the entire display model once per render, without forcing hidden
      // rows into the DOM. Only a goal search needs this extra pass.
      let firstMatch = null;
      let jumpPending = false;
      const jumpToFirst = () => {
        if (renderEpoch !== renderSeq || options.signal?.aborted || !highlights?.indices.length) return;
        if (highlights.indices[0] < activePrelude && !preludeShown) togglePrelude();
        if (firstMatch) revealMatch();
        else jumpPending = true;
      };
      // Choosing the line also shows its instructions in the assembly beside it.
      const revealMatch = () => {
        scrollRowIntoView(firstMatch);
        void rowSelectors.get(firstMatch)?.();
      };
      const highlights = options.prepareLineHighlights?.(activeLines.map((line, i) => {
        const note = notesOn && i >= activePrelude && line && typeof line === 'object' ? noteFor(line) : null;
        return lineContentAt(i) + (note ? '  // ' + note : '');
      }), jumpToFirst, cleanViewOn ? indexedRaw : null, origToActivePos, activePrelude);
      const matchIndices = highlights ? new Set(highlights.indices) : null;
      /* A long folded preamble (a big data initializer can run to tens of
         thousands of lines) is not built before the first paint: the body
         paints first, and the hidden preamble rows follow in plain-text
         slices, inserted before `preludeAnchor` at the top. Body colouring
         starts in the comment state the preamble ends in, so a text-only
         scan of it runs up front. `late` rows always use their own state. */
      const canDefer = typeof document !== 'undefined'
        && typeof document.createDocumentFragment === 'function'
        && typeof document.createTextNode === 'function'
        && typeof code.insertBefore === 'function';
      const deferPrelude = canDefer && !preludeShown && activePrelude > INITIAL_SYNC_LINES;
      const preludeCommentState = { inBlockComment: false };
      let preludeNext = deferPrelude ? 0 : activePrelude;
      let preludeAnchor = null;
      if (deferPrelude) {
        for (let i = 0; i < activePrelude; i++) advanceCommentState(lineContentAt(i), commentState);
        preludeAnchor = document.createTextNode('');
        code.append(preludeAnchor);
      }
      // #10273 (large-function-view.browser): a 13,546-line result
      // exceeded 60 s in layout. Offscreen groups can skip layout, but
      // CSS counters do not cross their containment boundaries. Number
      // rows once, including folded declarations and excluding the prelude.
      let bodyNumber = 0;
      const numberRow = (node) => {
        if (digits > 3) node.setAttribute('data-display-line', String(++bodyNumber));
        return node;
      };
      if (digits > 3 && fnComment && signature < 0) {
        code.prepend(numberRow(makeCommentRow()));
        commentInserted = true;
      }
      const renderChunk = (startIdx, endIdx, late = false) => {
        const frag = typeof document !== 'undefined' && typeof document.createDocumentFragment === 'function'
          ? document.createDocumentFragment()
          : null;
        const group = canDefer && !late && digits > 3 && startIdx >= activePrelude
          ? h('span', 'ui-code-chunk') : null;
        const container = group || frag || code;
        const foldState = late ? preludeCommentState : commentState;
        for (let index = startIdx; index < endIdx; index++) {
        const rawLine = activeLines[index];
        const line = typeof rawLine === 'string'
          ? { kind: 'stmt', indent: 0, text: rawLine, _origIdx: -1 }
          : (rawLine && typeof rawLine === 'object' ? rawLine : { kind: 'blank', indent: 0, text: '', _origIdx: -1 });
        const origIdx = Number.isInteger(line._origIdx) ? line._origIdx : -1;
        const lineStr = line.text == null ? '' : String(line.text);
        const content = line.kind === 'blank' ? '' : '    '.repeat(Math.max(0, line.indent || 0)) + lineStr;
        const rowClasses = ['ui-pseudocode-line'];
        if (index < activePrelude) rowClasses.push('prelude');
        const isSig = index === signature || (line.kind === 'sig' && lineStr.trim() !== '{');
        if (isSig) {
          rowClasses.push('is-sig');
          if (fnComment && !commentInserted) {
            container.append(numberRow(makeCommentRow()));
            commentInserted = true;
          }
        }
        if (!isSig && line.kind === 'decl') {
          rowClasses.push('is-decl');
          if (activeLines[index + 1]?.kind !== 'decl') rowClasses.push('is-decl-last');
        }
        if (line.kind === 'case' || /^\s*(?:case\b|default\s*:)/.test(String(line.text || ''))) rowClasses.push('is-case');
        if (index === returnOnlyEnd) {
          const note = h('span', 'ui-pseudocode-line is-body-note');
          note.append(h('span', 'tok-cmt', '    // ' + text('この関数は何もせずに戻ります（ret のみ）', 'This function does nothing and returns (ret only)')), h('span', null, '\n'));
          container.append(numberRow(note));
        }
        const row = h('span', rowClasses.join(' '));
        if (index >= activePrelude) numberRow(row);
        if (isSig) row.setAttribute('data-certainty', uncertainty.uncertainReturn || uncertainty.fallback ? 'unknown' : 'inferred');
        if (matchIndices?.has(index)) {
          highlights.apply(row, index);
          if (index === highlights.indices[0]) firstMatch = row;
        }
        const hasTail = index + 1 < activeLines.length;
        if (index < activePrelude && (late || !preludeShown)) {
          const startsInComment = foldState.inBlockComment;
          advanceCommentState(content, foldState);
          const plain = hasTail ? content + '\n' : content;
          if (plain) row.append(plain);
          plainPrelude.push({ row, content, startsInComment, hasTail });
        } else {
          highlightOpts.isSig = isSig;
          highlightOpts.reading = reading.enabled && index >= activePrelude;
          highlightOpts.reader = reader;
          highlightOpts.index = index;
          appendHighlighted(row, paintedStatement(row, line, content), highlightOpts);
          if (notesOn && index >= activePrelude) {
            const lineNote = noteFor(line);
            if (lineNote) row.append(h('span', 'tok-cmt ui-line-note', `  // ${lineNote}`));
          }
          if (hasTail) row.append(h('span', null, '\n'));
        }
        if (!isSig && index >= activePrelude && lineComputes(content, line.kind)) computingRows.add(row);
        const mergedOrigIdxs = origIndicesOf(line);
        if (mergedOrigIdxs.length > 0) {
          const primaryOrigIdx = origIdx >= 0 ? origIdx : mergedOrigIdxs[0];
          if (options.isPatched && sourceAddrsOf(primaryOrigIdx, mergedOrigIdxs).some(options.isPatched)) {
            markPatched(row);
          }
          const semanticIdxs = navigation.available
            ? mergedOrigIdxs.filter((oi) => {
              const rawK = sourceLines?.[oi]?.kind ?? line.kind ?? null;
              const ent = query.value.renderProvenance?.entities?.[`L${oi}:${rawK ?? 'null'}`];
              return ent?.role === 'semantic';
            })
            : [];
          if (navigation.available && semanticIdxs.length > 0) {
            row.tabIndex = 0;
            row.setAttribute('role', 'button');
            row.setAttribute('aria-label', text('行の根拠を見る: ', 'Inspect line origins: ') + content.trim());
            const invokeSelect = () => (semanticIdxs.length > 1
              ? select(() => navigation.selectLines(semanticIdxs), { reveal: false })
              : select(() => navigation.selectLine(semanticIdxs[0]), { reveal: false }));
            rowSelectors.set(row, invokeSelect);
            row.addEventListener('click', (event) => {
              if (pressIsNotForLine(event, row)) return;
              return invokeSelect();
            });
            row.addEventListener('keydown', event => {
              if (event.defaultPrevented) return;
              if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); return invokeSelect(); }
            });
          } else if (sourceMap && sourceAddrsOf(primaryOrigIdx, mergedOrigIdxs).length) {
            row.tabIndex = 0;
            row.setAttribute('role', 'button');
            row.classList.add('has-source');
            rowSelectors.set(row, () => selectSource(primaryOrigIdx, mergedOrigIdxs, null, { reveal: false }));
            row.addEventListener('click', (event) => {
              if (pressIsNotForLine(event, row)) return;
              selectSource(primaryOrigIdx, mergedOrigIdxs, null, { reveal: false });
            });
            row.addEventListener('keydown', event => {
              if (event.defaultPrevented) return;
              if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); selectSource(primaryOrigIdx, mergedOrigIdxs, null, { reveal: false }); }
            });
          }
          if (selectedOrigIndices?.size && mergedOrigIdxs.some(oi => selectedOrigIndices.has(oi))) markSelected(row, true);
          for (const oi of mergedOrigIdxs) {
            let group = rowsByOrig.get(oi);
            if (!group) { group = []; rowsByOrig.set(oi, group); }
            if (late) {
              // Keep document order: preamble rows come before any body row
              // that was painted ahead of them.
              if (!rows[oi] || !rows[oi].classList?.contains?.('prelude')) rows[oi] = row;
              let at = 0;
              while (at < group.length && group[at].classList?.contains?.('prelude')) at++;
              group.splice(at, 0, row);
            } else {
              if (!rows[oi]) rows[oi] = row;
              group.push(row);
            }
          }
        }
        if (appendFolded) appendFolded(container, index, row);
        else container.append(row);
      }
        if (group && group.childElementCount) {
          group.style.setProperty('--chunk-rows', String(group.childElementCount));
          const gaps = group.querySelectorAll('.is-group-start').length;
          if (gaps) group.style.setProperty('--chunk-gaps', String(gaps));
          frag.append(group);
        }
        if (frag) {
          if (late && preludeAnchor) code.insertBefore(frag, preludeAnchor);
          else code.append(frag);
        }
        if (jumpPending && firstMatch) {
          jumpPending = false;
          scrollRowIntoView(firstMatch);
          // Selecting can render further rows: wait until this chunk is counted.
          queueMicrotask(() => { if (renderEpoch === renderSeq && !options.signal?.aborted) void rowSelectors.get(firstMatch)?.(); });
        }
        tokenHighlight?.refresh?.();
      };
      const PRELUDE_PLAIN_CHUNK = 2000;
      const renderPreludeThrough = (end) => {
        const target = Math.min(activePrelude, end);
        if (target <= preludeNext) return;
        renderChunk(preludeNext, target, true);
        preludeNext = target;
        if (preludeNext >= activePrelude && preludeAnchor) {
          preludeAnchor.remove?.();
          preludeAnchor = null;
        }
        // Unfolded while rows were still arriving: colour the new ones too.
        if (preludeShown) upgradePrelude?.();
      };
      // The rows are already on screen as plain text when the fold opens, so
      // colour them in slices: a big data blob does not freeze the tap.
      const PRELUDE_UPGRADE_LINES = 200;
      let upgrading = false;
      upgradePrelude = () => {
        if (upgrading || renderEpoch !== renderSeq || !plainPrelude.length) return;
        upgrading = true;
        const state = { inBlockComment: false };
        const opts = { ...highlightOpts, isSig: false, reading: false, commentState: state };
        const step = () => {
          if (renderEpoch !== renderSeq || options.signal?.aborted) { upgrading = false; return; }
          for (const { row, content, startsInComment, hasTail } of plainPrelude.splice(0, PRELUDE_UPGRADE_LINES)) {
            row.replaceChildren();
            state.inBlockComment = startsInComment;
            appendHighlighted(row, content, opts);
            if (hasTail) row.append(h('span', null, '\n'));
          }
          if (plainPrelude.length) { setTimeout(step, 0); return; } // clock-ok: yields between highlight slices (UI only)
          upgrading = false;
          tokenHighlight?.refresh?.();
        };
        step();
      };
      let nextIdx = deferPrelude
        ? Math.min(activeLines.length, activePrelude + INITIAL_SYNC_LINES)
        : Math.min(activeLines.length, Math.max(INITIAL_SYNC_LINES, preludeShown ? 0 : activePrelude + INITIAL_SYNC_LINES));
      renderChunk(deferPrelude ? activePrelude : 0, nextIdx);
      ensureRenderedThrough = (origIndices) => {
        if (renderEpoch !== renderSeq || !Array.isArray(origIndices)) return;
        if (nextIdx >= activeLines.length && preludeNext >= activePrelude) return;
        let maxPos = -1;
        let maxPreludePos = -1;
        for (const oi of origIndices) {
          const pos = origToActivePos.get(oi);
          if (pos == null) continue;
          if (pos > maxPos) maxPos = pos;
          if (pos < activePrelude && pos > maxPreludePos) maxPreludePos = pos;
        }
        if (maxPreludePos >= preludeNext) renderPreludeThrough(maxPreludePos + 1);
        if (maxPos >= 0 && nextIdx < activeLines.length && maxPos + REVEAL_LINES_BELOW >= nextIdx) {
          // REG-REVEAL-CENTRE (tests/ui/decompiler-provenance-initial-jump.test.mjs): with
          // nothing below the line yet, it could only be scrolled to the last
          // row of the pane, and the goal banner pushed it out of sight.
          const targetEnd = Math.min(activeLines.length, maxPos + 1 + REVEAL_LINES_BELOW);
          renderChunk(nextIdx, targetEnd);
          nextIdx = targetEnd;
        }
      };
      if (nextIdx < activeLines.length || preludeNext < activePrelude) {
        const pump = () => {
          if (renderEpoch !== renderSeq || options.signal?.aborted) return;
          if (nextIdx < activeLines.length) {
            const batchEnd = Math.min(activeLines.length, nextIdx + CHUNK_LINES);
            renderChunk(nextIdx, batchEnd);
            nextIdx = batchEnd;
          }
          if (preludeNext < activePrelude) renderPreludeThrough(preludeNext + PRELUDE_PLAIN_CHUNK);
          if (nextIdx < activeLines.length || preludeNext < activePrelude) setTimeout(pump, 0);
          else options.onRowsRendered?.();
        };
        setTimeout(pump, 0);
      }
      if (fnComment && !commentInserted) {
        code.prepend(numberRow(makeCommentRow()));
        commentInserted = true;
      }
      // Rebind Find after the synchronous slice and once after the last
      // asynchronous slice. Scanning the entire view on every chunk is quadratic.
      options.onRowsRendered?.();
      tokenHighlight = options.signal?.aborted ? null : attachTokenHighlight(code, {
        onHighlightChange: ({ token, count, index }) => {
          if (!token || !count) {
            tokNav.hidden = true;
            tokCount.textContent = '';
            tokCount.title = '';
            syncTokActions(null);
            return;
          }
          tokNav.hidden = false;
          tokCount.textContent = `${index + 1}/${count}`;
          tokCount.title = token;
          syncTokActions(token);
        },
      });
    };
    renderActiveLines();
    if (options.signal) {
      if (options.signal.aborted) tokenHighlight?.destroy?.();
      else options.signal.addEventListener?.('abort', () => tokenHighlight?.destroy?.(), { once: true });
    }
  } else {
    options.prepareLineHighlights?.([], null);
    const value = query?.value;
    const content = typeof value === 'string' ? value : value?.code;
    code.textContent = typeof content === 'string' ? content : decompiledText(content);
  }
  const statusMessage = navigation.available
    ? text('行を選ぶと元の命令を表示します。', 'Select a line to see its instructions.')
    : sourceMap ? text('行を押すと元の命令の位置を表示します（対応は未確認）。', 'Tap a line to see its instructions (unverified mapping).')
    : reasonText(navigation.reason) + text('行を選んで元の命令を見る機能は、この関数では使えません。', ' Selecting a line to see its instructions is not available here.');
  status.setAttribute('data-certainty', navigation.available ? 'confirmed' : 'unknown');
  status.textContent = navigation.available ? statusMessage : unknownResult(text) + ' · ' + statusMessage;
  /* The short state stays in the bar; what it rests on is behind the ⓘ, with
     every instruction of the line when there are more than the chip can show. */
  if (statusHost) {
    const mapped = navigation.available || sourceMap;
    say(mapped ? 'none' : 'unknown', mapped ? text('行を押すと、対応する命令を示します', 'Press a line to see its instructions')
      : text('この関数では、行と命令の対応を示せません', 'Lines cannot be matched to instructions in this function'));
    const note = noteButton(navigation.available
      ? text('行と命令の対応は、疑似Cを作るときの記録から示しています。', 'Lines are matched to instructions from the record kept while the pseudo-C was made.')
      : sourceMap ? [
        text('対応は、エンジンが各行に残した命令の位置から示しています。正しいと確かめたものではありません。', 'Lines are matched by the instruction positions the engine left on each line. The match has not been checked.'),
        text('読みやすく並べ替えられた行では、前後の命令とずれることがあります。', 'Where lines were rearranged for reading, neighbouring instructions can be off.'),
      ] : reasonText(navigation.reason), { label: text('行と命令の対応について', 'About matching lines and instructions') });
    note.querySelector('.ui-note-popover')?.append(details, history);
    statusHost.replaceChildren(status, tokNav, toolbarAddr, note);
  }
  if (!navigation.available && navigation.reason) {
    status.setAttribute('data-reason', navigation.reason);
    status.title = navigation.reason;
  }
  if (!statusHost) controls.append(toolbarAddr);
  controls.append(viewMenu);
  /* A host screen that already has its own "•••" menu shows the display
     toggles there (see viewMenuItems) instead of a second "More" menu. The
     address lookup is left out: the host's Find bar accepts 0x… too. */
  if (options.hostViewMenu) viewMenu.hidden = true;
  /* In the product screen the prelude toggle is a toolbar button instead of
     a thin bar of its own above the code: a full 44px touch target that
     costs no extra row. */
  if (options.hostViewMenu) {
    if (typeof viewMenu.before === 'function') (statusHost ? viewMenu : toolbarAddr).before(foldBar);
    else controls.append(foldBar);
    root.append(controls, code, ...(statusHost ? [] : [status, details, history]));
  } else {
    root.append(controls, foldBar, code, status, details, history);
  }
  if (reader) root.insertBefore(reading.hint, code);
  // Keep loss diagnostics outside the source and the transient selection
  // status. Selecting a line must not erase them or change copied code.
  if (uncertainty.message) {
    const notice = h('p', 'ui-partial-note', uncertainty.message);
    notice.setAttribute('data-certainty', 'unknown');
    root.append(notice);
  }
  if (options.initialAddr != null && (navigation.available || sourceMap)) {
    const initAddr = safeBigInt(options.initialAddr);
    if (initAddr != null && initAddr >= 0n) {
      input.value = addrHex(initAddr);
      if (navigation.available) void select(() => navigation.selectOrigin('addr', initAddr));
      else {
        const idx = sourceLineFor(initAddr);
        if (idx >= 0) selectSource(idx, null, initAddr);
        else if (idx === NOT_IN_CODE) reportUnmapped(initAddr);
      }
    }
  }
  return Object.freeze({
    root,
    code,
    foldBar,
    navigation,
    // PR #10217 (pseudocode-light-view.test.mjs): restore the original
    // C tooltip when a patch goes away. Clear before reapplying so any
    // contributing address can mark a merged row, regardless of order.
    refreshPatchMarks: () => {
      if (destroyed || !options.isPatched) return;
      for (const [row, title] of patchTitles) {
        row.classList.remove('patched');
        row.title = title;
      }
      patchTitles.clear();
      for (const [idx, group] of rowsByOrig) {
        if (sourceAddrsOf(idx).some(options.isPatched)) {
          for (const row of group) markPatched(row);
        }
      }
    },
    getCompilableText: () => compilableText,
    styleSkipped: () => styleSkipped,
    reading: normalizedRawLines ? reading : null,
    getReadingText: () => reader?.copy() ?? null,
    setStringAt: (fn, slots) => { if (setStringAtImpl) setStringAtImpl(fn, slots); },
    get tokenHighlight() { return tokenHighlight; },
    selectedAddress: () => currentSelectedAddr,
    /** Every instruction of the selected line, the current one first. */
    selectedAddresses: () => (currentSelectedAddr == null ? [] : [currentSelectedAddr, ...selectedAddrs.filter((a) => a !== currentSelectedAddr)]),
    /** Select the code row that holds `el` (as a click on it would) and
     * resolve to its instruction address; null when that row has none. */
    selectLineAt: async (el) => {
      const row = el?.closest?.('.ui-pseudocode-line');
      const run = row && code.contains(row) ? rowSelectors.get(row) : null;
      if (!run) return null;
      currentSelectedAddr = null;
      await run();
      return currentSelectedAddr;
    },
    /** Display toggles as `menu()` checkbox items (`checked` is on/off).
     * The prelude toggle is left out because the fold toggle next to the
     * code does the same thing in place. */
    viewMenuItems: () => viewToggleNodes
      .filter((node) => !node.hidden && node !== menuPreludeToggleRef)
      .map((node) => ({
        label: String(node.textContent || '').trim(),
        checked: node.getAttribute('aria-pressed') === 'true',
        action: () => node.click(),
      })),
    addressLookup: Object.freeze({ input, button:find }),
    /** Select the line(s) for an instruction address; false when unavailable.
        `scroll: 'nearest'` leaves the screen alone when the line is visible. */
    lookupAddress: (address, { scroll = 'center', from = null, at = null } = {}) => {
      const big = safeBigInt(address);
      if (find.disabled || big == null || big < 0n) {
        if (from === 'assembly') {
          paintSelection(null);
          currentSelectedAddr = null;
          details.replaceChildren();
          setToolbarAddresses([], null);
          say('unknown', text('この命令に対応する行は分かっていません', 'The line of this instruction is not known'));
        }
        return false;
      }
      input.value = addrHex(big);
      nextScroll = scroll;
      nextAt = at;
      fromAssembly = from === 'assembly' ? big : null;
      find.click();
      return true;
    },
    /** Where the reader is, to hand over to the view that replaces this one. */
    takePlace: () => ({ ...takePlace(), selected: currentSelectedAddr }),
    putPlace: (place) => {
      if (!place) return;
      if (place.selected != null && sourceMap && !navigation.available) {
        const idx = sourceLineFor(place.selected);
        if (idx >= 0) selectSource(idx, null, place.selected, { reveal: false, quiet: true });
      }
      putPlace(place);
    },
    destroy: () => {
      destroyed = true;
      renderSeq++;
      detachOutside();
      reading.destroy();
      tokenHighlight?.destroy?.();
      tokenHighlight = null;
    },
  });
}
