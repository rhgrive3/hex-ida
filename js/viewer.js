/*
 * Virtualized code viewer.
 *
 * Fixed-width targets keep the exact O(1) row/address mapping used by the
 * legacy ARM64 viewer. Variable-width targets use a bounded address-first
 * decode index: rows are only a local projection of proven instruction
 * boundaries and never become semantic addresses.
 */
import { prettyName } from './rtti.js';
import { recordFallback } from './core/wasm-telemetry.js';
import { LRU } from './lru.js';
import { CHUNK_ROWS } from './backend.js';
import { addrText, bytesHex, bytesAscii, mnemonicClass } from './format.js';
import { EMPTY_INDEX } from './symbols.js';
import { lang } from './i18n.js';
import { uiRoot } from './ui-root.js';
import { BRANCH_REACH, UP_LANE, layoutBranches, directJumpKind, instructionCategory, instructionNote, instructionTarget, variableInstructionNote, isImmediateBranchInstruction, supportsBeginnerInstructionNotes } from './viewer/architecture-presentation.js';
import { VariableInstructionIndex, VARIABLE_DECODE_PAGE_BYTES, isUnmappedDecode } from './viewer/variable-instruction-index.js';

const WINDOW_PX = 6_000_000;
const OVERSCAN = 6;
const IDLE_MS = 140;
const PREFETCH_CHUNKS = 1;
const HEX_ROW_BYTES = 4;
const OPS_TOK_RE = /(#?-?0x[0-9a-f]+|#-?\d+)|\b([xw](?:30|[12]\d|\d)|[vqds](?:3[01]|[12]\d|\d)|sp|lr|fp|r(?:[abcd]x|[sd]i|[bs]p)|e(?:[abcd]x|[sd]i|[bs]p)|r(?:1[0-5]|[89])[dwb]?|xmm(?:1[0-5]|\d))\b/gi;
const TARGET_MN_RE = /^(?:b|bl|b\.[a-z0-9]+|cbz|cbnz|tbz|tbnz|adrp|adr|callq?|jmpq?|j[a-z0-9]+|jal|loop(?:e|ne)?)$/i;
const HEX_TARGET_RE = /^#?0x[0-9a-f]+$/i;
const MAX_SAFE_ROW = BigInt(Number.MAX_SAFE_INTEGER);
// The arrows beside the code, in px from the left edge of the listing. The
// text starts right of GUTTER; css/screens/code.css pads the rows to match.
const GUTTER = 40;
const laneX = lane => GUTTER - 10.5 - lane * 4;
/** Arrows are redrawn once per this many rows of scrolling, not per frame. */
const BRANCH_STEP = 32;
const VARIABLE_BLOCK_BITS = 12n; // 4 KiB of code: more than twice BRANCH_REACH instructions

const BIGINT_STR_RE = /^(?:0[xX][0-9a-fA-F]+|0[bB][01]+|0[oO][0-7]+|[+-]?\d+)$/;

// REG-HEX-CELL-TEXT (tests/ui/scroll-rows.browser.mjs): scrolling six lines
// replaced 80 text nodes inside recycled spans. Reuse only a single text
// node: joining a split " XX" would otherwise leave the second "XX" behind.
function paintByteText(cell, value) {
  const text = cell.firstChild;
  if (text?.nodeType !== 3 || text.nextSibling) cell.textContent = value;
  else if (text.data !== value) text.data = value;
}

// REG-HEX-WORDS (design-refresh.browser): 16 bytes share a visual line,
// while a click, patch, search hit or selection still names one 4-byte word.
// Do not coalesce worker requests or lose the last partial word.
function paintByteCells(el, bytes, hex, ascii, joined) {
  if (el._hex === hex && el._ascii === ascii) return;
  el._hex = hex;
  el._ascii = ascii;
  // Recycle the byte cells with their parent. Scrolling a full page should
  // not allocate a fresh subtree for every word entering the virtual window.
  if (el._h.childElementCount !== bytes.length || el._s.childElementCount !== bytes.length) {
    el._h.textContent = '';
    el._s.textContent = '';
    for (let i = 0; i < bytes.length; i++) {
      el._h.appendChild(document.createElement('span'));
      el._s.appendChild(document.createElement('span'));
    }
  }
  for (let i = 0; i < bytes.length; i++) {
    const value = bytes[i];
    const kind = value === 0 ? 'zero' : value === 255 ? 'ff' :
      value >= 32 && value <= 126 ? 'text' : value < 32 || value === 127 ? 'ctrl' : 'raw';
    const pos = i * (joined ? 2 : 3);
    const digit = el._h.children[i];
    const letter = el._s.children[i];
    if (digit.className !== 'byte-' + kind) digit.className = letter.className = 'byte-' + kind;
    const pair = (i && !joined ? ' ' : '') + hex.slice(pos, pos + 2);
    paintByteText(digit, pair);
    paintByteText(letter, ascii[i]);
  }
}

function rowIdentity(rowBig) { return rowBig <= MAX_SAFE_ROW ? Number(rowBig) : rowBig; }
function tryRowBig(row) {
  if (typeof row === 'bigint') return row;
  if (typeof row === 'number') return Number.isFinite(row) ? BigInt(Math.trunc(row)) : null;
  if (typeof row === 'string') {
    const trimmed = row.trim();
    if (!trimmed || !BIGINT_STR_RE.test(trimmed)) return null;
    return BigInt(trimmed);
  }
  return null;
}
function toRowBig(row) {
  const parsed = tryRowBig(row);
  return parsed == null ? 0n : parsed;
}
function tryAddrBig(addr) {
  if (typeof addr === 'bigint') return addr;
  if (typeof addr === 'number') return Number.isSafeInteger(addr) ? BigInt(addr) : null;
  if (typeof addr === 'string') {
    const trimmed = addr.trim();
    if (!trimmed || !BIGINT_STR_RE.test(trimmed)) return null;
    return BigInt(trimmed);
  }
  return null;
}
function sameRow(a, b) { if (a == null || b == null) return false; if (typeof a === 'bigint' || typeof b === 'bigint') return toRowBig(a) === toRowBig(b); return a === b; }
function bigMin(a, b) { return a < b ? a : b; }
function bigMax(a, b) { return a > b ? a : b; }

function isAbort(error) { return error?.name === 'AbortError' || error?.code === 'ABORT_ERR'; }

function findVariableRow(rows, target) {
  const n = rows.length;
  if (!n) return -1;
  let lo = 0, hi = n;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (rows[mid].address < target) lo = mid + 1;
    else hi = mid;
  }
  if (lo < n && rows[lo].address === target) return lo;
  if (lo > 0) {
    let prev = lo - 1;
    const prevAddr = rows[prev].address;
    while (prev > 0 && rows[prev - 1].address === prevAddr) prev--;
    for (let i = prev; i < lo; i++) {
      const entry = rows[i];
      if (entry.address < target && target < entry.address + BigInt(entry.length)) return i;
    }
  }
  return -1;
}

/** Whether a visible branch goes to this row. */
function isJumpEntry(blocks, local) {
  for (const block of blocks || []) if (block.layout.targets.has(local - block.at)) return true;
  return false;
}

export class CodeViewer {
  constructor(opts) {
    this.vp = opts.viewport;
    this.rowsEl = opts.rows;
    this.instructionDetail = opts.instructionDetail;
    this.backend = opts.backend;
    this.memoryProfile = opts.backend?.memoryProfile;
    this.onTopChange = opts.onTopChange || (() => {});
    this.onSelect = opts.onSelect || (() => {});
    this.onLongPress = opts.onLongPress || (() => {});
    this.onRangeChange = opts.onRangeChange || (() => {});
    this.onJumpTarget = opts.onJumpTarget || null;
    this.onVariableBoundaryNotice = opts.onVariableBoundaryNotice || null;

    this.region = null;
    this.mode = 'asm';
    this.modeAddressAnchor = null;
    this.hexJoined = false;
    this.showNotes = false;
    this.noteStyle = 'ja';
    this.symbols = EMPTY_INDEX;
    this.bookmarks = null;
    this.commentFor = null;
    this.slotCommentsFor = null;
    this.patchFor = null;
    this.onReselect = opts.onReselect || null;
    this.onFollowRow = opts.onFollowRow || null;
    this.highlightedReg = null;
    this._onDocKeyDown = null;
    this.blockOverlay = null;
    this.blockRegionId = null;
    this._cfgBranchTargets = null;
    this._regionBranchTargets = null;
    this._regionBranchTargetsRegion = null;
    this._regionBranchTargetsGen = null;
    this._program = null;
    this._relocMap = null;
    this._isRelocatableObject = false;
    this._ctx = null;
    this.totalRows = 0;
    this.totalRowsBig = 0n;
    this.pageRow = 0n;
    this.windowRows = 0;
    this.baseRow = 0;
    this._settledScrollTop = 0;
    this._observedViewportHeight = 0;
    this._observedLineHeight = 0;
    this.rowH = 24;
    this.pool = [];
    this.selAnchor = -1;
    this.selFocus = -1;
    this.rangeMode = false;
    this._selLo = -1;
    this._selHi = -1;
    this.markedRow = -1;
    this.frame = 0;
    this.idleTimer = 0;
    this.lastTopRow = -1;
    this.disposed = false;

    this.variableRows = Object.freeze([]);
    this.variableError = null;
    this.variableNavigation = 0;
    this.variablePending = false;
    this.variablePendingAddress = null;
    this._variableNavController = null;
    this._selectionGeneration = 0;
    this._pendingAddressTarget = null;
    this.variableIndex = new VariableInstructionIndex({
      ...(this.memoryProfile ? {
        maxPages: this.memoryProfile.variablePages,
        maxInstructions: this.memoryProfile.variablePages * VARIABLE_DECODE_PAGE_BYTES,
        maxPrefetchPages: 0,
      } : {}),
      // REG-DECODE-DIAGNOSTIC (tests/phase5/viewer/viewer-variable.test.mjs):
      // preserve the reason for an unsupported CPU or unmapped read before
      // the page index converts an empty result into a generic marker.
      disassembleAt:async (address, options) => {
        const result = await this.backend.disassembleAt(address, options);
        // REG-DECODE-EXTENT (tests/phase5/viewer/viewer-variable.test.mjs):
        // found:false plus a row must reject before assigning a miss code.
        const unmapped = isUnmappedDecode(result);
        if (result?.error) {
          const error = new Error(result.error.message || String(result.error));
          if (unmapped) error.code = 'UNMAPPED_ADDRESS';
          throw error;
        }
        return result;
      },
      onPublish:() => this._variablePublished(),
    });

    this._listenerController = typeof AbortController === 'function' ? new AbortController() : null;
    this._scrubberController = null;
    this._resetPointerGesture = null;
    this._onScroll = this._onScroll.bind(this);
    this._render = this._render.bind(this);
    const scrollOpts = this._listenerController ? { passive:true, signal:this._listenerController.signal } : { passive:true };
    this.vp.addEventListener('scroll', this._onScroll, scrollOpts);
    this._bindPointer();
    if (!opts.deferMeasure) this.measure();
    if (typeof ResizeObserver === 'function' && this.vp.nodeType === 1) {
      this.sizeObserver = new ResizeObserver(() => {
        if (this.disposed) return;
        const height = this.vp.clientHeight;
        const oldHeight = this._observedViewportHeight;
        const oldLineHeight = this._observedLineHeight;
        this._observedViewportHeight = height;
        if (!height) return;
        const lineHeight = this._observedLineHeight = this._styleLineHeight();
        if (this.mode === 'hex' && this._wordCount() !== this.wordsPerLine) this.measure();
        // Docking the assistant can add a toolbar above the listing. Preserve
        // a visible selection on ordinary shrinks, but not during a change
        // in ASM row geometry: measure() owns the viewport anchor then.
        // Compare CSS, applied metrics, and the prior observed metrics so
        // neither callback ordering scrolls using mixed row geometries.
        if (this.mode === 'asm' && height < oldHeight && this.selectedRow >= 0
          && lineHeight === this.rowH && lineHeight === oldLineHeight) {
          const offset = Number(toRowBig(this.selectedRow) - toRowBig(this.topRow()));
          if (offset >= this.visibleRows() && offset < Math.ceil(oldHeight / this.rowH)) this.revealRow(this.selectedRow);
        }
        this.invalidate();
      });
      this.sizeObserver.observe(this.vp);
    }
  }

  architectureId() {
    return String(this.region?.capability?.architecture
      || this.backend?.platformInfo?.capability?.architecture
      || this.backend?.legacyInfo?.capability?.architecture
      || 'arm64').toLowerCase();
  }

  fixedInstructionSize() {
    const cap = this.region?.capability || this.backend?.platformInfo?.capability || this.backend?.legacyInfo?.capability || null;
    if (cap && Object.prototype.hasOwnProperty.call(cap, 'fixedInstructionSize')) {
      const n = cap.fixedInstructionSize;
      return Number.isInteger(n) && n > 0 ? n : null;
    }
    return this.region?.disasm === false ? null : 4;
  }

  isVariableAsm() {
    if (!this.region || this.mode !== 'asm' || this.region.disasm === false) return false;
    const cap = this.region?.capability || this.backend?.platformInfo?.capability || this.backend?.legacyInfo?.capability || null;
    const decode = cap?.capabilities?.decode ?? cap?.decode ?? null;
    return this.fixedInstructionSize() == null && decode !== 'unsupported' && this.architectureId() !== 'unknown';
  }

  _fixedWidth() { return this.mode === 'hex' ? HEX_ROW_BYTES : (this.fixedInstructionSize() || HEX_ROW_BYTES); }
  _bigRows() { return this.totalRowsBig > MAX_SAFE_ROW; }

  _setTotalRows(totalBig) {
    this.totalRowsBig = totalBig;
    this.pageRow = 0n;
    this.totalRows = totalBig <= MAX_SAFE_ROW ? Number(totalBig) : Number(MAX_SAFE_ROW);
  }

  instrumentation() {
    return Object.freeze({
      ...this.variableIndex.metrics(),
      domRows:this.pool.length,
      visibleRows:this.visibleRows(),
      overscanRows:this.memoryProfile?.overscan ?? OVERSCAN,
      localProjectedRows:this.variableRows.length,
    });
  }

  _wordCount() {
    if (this.mode !== 'hex' || !this.vp.clientWidth || typeof getComputedStyle !== 'function') return 1;
    const size = parseFloat(getComputedStyle(this.vp).fontSize) || 14;
    return this.vp.clientWidth >= Math.max(680, size * 50) ? 4 : 2;
  }

  _notesLayoutFor() {
    if (!this.showNotes) return false;
    if (this.isVariableAsm()) return this.architectureId() === 'x86_64';
    return !!this.fixedInstructionSize() && supportsBeginnerInstructionNotes(this.architectureId());
  }
  _styleLineHeight(root = uiRoot()) {
    const cs = root && typeof getComputedStyle === 'function' ? getComputedStyle(root) : null;
    return parseFloat(cs?.getPropertyValue('--line-h')) || 24;
  }
  _applyRowHeight() {
    const root = uiRoot();
    this._notesLayout = this._notesLayoutFor();
    root?.classList?.toggle?.('with-notes', this._notesLayout);
    // Explanations sit beside the instruction or in the selection panel.
    // Row geometry must already be correct before the shell is mounted.
    const h = this._styleLineHeight(root);
    // A font, mode, or region change can update CSS row metrics without a
    // ResizeObserver delivery. Refresh the observed metric only at the same
    // viewport height, and store the visual line height (not a Hex word).
    if (h !== this._observedLineHeight && this._observedViewportHeight === this.vp.clientHeight) {
      this._observedLineHeight = h;
    }
    root?.style?.setProperty?.('--row-h', h + 'px');
    const words = this._wordCount();
    if (this.wordsPerLine !== words) this.lastTopRow = -1;
    this.wordsPerLine = words;
    const shell = this.vp.closest?.('.app');
    if (shell) {
      shell.dataset.words = String(words);
      shell.classList.toggle('hex-joined', this.hexJoined);
    }
    const changed = this.rowH !== h / words;
    this.rowH = h / words;
    return changed;
  }
  measure() {
    // Capture logical position in the OLD geometry. A 22 -> 24px
    // breakpoint otherwise reinterprets the same scrollTop as an earlier VA.
    const oldTop = this.totalRows ? this.topRow() : null;
    const oldOffset = Math.max(0, Number(this.vp.scrollTop) || 0) % this.rowH;
    const changed = this._applyRowHeight();
    this._recomputeWindow();
    if (oldTop != null && (changed || this.mode === 'hex')) {
      // Hex preserves its historical group realignment. Unchanged ASM height
      // must not snap a freely scrolled listing to a row edge (#10210).
      const offset = this.mode === 'hex' ? 0 : (oldOffset < this.rowH ? oldOffset : Math.max(0, this.rowH - 1));
      this.goToRow(oldTop, 'top', offset);
    }
  }
  _recomputeWindow() {
    const maxWindowRows = Math.max(1, Math.floor(WINDOW_PX / this.rowH));
    const big = this._bigRows();
    this.windowRows = big ? maxWindowRows : Math.min(this.totalRows, maxWindowRows);
    this.maxBase = big ? Math.max(0, maxWindowRows - this.visibleRows()) : Math.max(0, this.totalRows - this.windowRows);
    this.baseRow = Math.min(this.baseRow, this.maxBase);
    const words = this.wordsPerLine || 1;
    this.rowsEl.style.height = (Math.ceil(this.windowRows / words) * words * this.rowH) + 'px';
    // CSS breakpoints can expand the viewport before the debounced measure.
    // Keep the old ASM anchor physically reachable using the larger of the
    // old pixel extent and the new CSS line extent until measure remaps it.
    // Do not anticipate row grouping in Hex, which is decided by JS.
    this.rowsEl.style.minHeight = this.mode === 'asm' && this.windowRows > 0
      ? 'min(' + WINDOW_PX + 'px, calc(' + this.windowRows + ' * var(--line-h, ' + this.rowH + 'px)))'
      : '';
    this.invalidate();
  }

  visibleRows() { return Math.max(1, Math.floor(this.vp.clientHeight / this.rowH)); }

  topRow() {
    if (!this.totalRows) return 0;
    const rawSt = Number(this.vp.scrollTop);
    const st = Number.isFinite(rawSt) ? Math.max(0, rawSt) : 0;
    const rowH = Number.isFinite(this.rowH) && this.rowH > 0 ? this.rowH : 24;
    const local = Math.max(0, this.baseRow + Math.floor(st / rowH));
    if (this._bigRows()) return rowIdentity(bigMax(0n, bigMin(this.totalRowsBig - 1n, this.pageRow + BigInt(local))));
    return Math.max(0, Math.min(this.totalRows - 1, local));
  }

  rowOfAddress(addr) {
    if (!this.region || addr == null) return null;
    const address = tryAddrBig(addr);
    if (address == null) return null;
    const rel = address - this.region.vmAddr;
    if (rel < 0n || rel >= this.region.size) return null;
    if (this.isVariableAsm()) {
      const found = findVariableRow(this.variableRows, address);
      if (found >= 0) return found;
      return this.variableRows.length === 0 && this.variableError?.address === address ? 0 : null;
    }
    const fixed = this.fixedInstructionSize();
    const width = this.mode === 'hex' ? HEX_ROW_BYTES : fixed;
    if (!width) return null;
    const w = BigInt(width);
    if (this.mode !== 'hex' && fixed != null && rel % w !== 0n) return null;
    return rowIdentity(rel / w);
  }

  topAddress() {
    if (!this.region) return null;
    return this.rowAddress(this.topRow());
  }

  rowAddress(row) {
    if (!this.region) return null;
    // Use the same exact row identity as goToRow; numeric strings may exceed 2^53.
    let norm = tryRowBig(row);
    // Preserve historical text-only, fractional display labels without routing
    // integer strings through Number or treating empty text as the first row.
    if (norm == null && typeof row === 'string' && row.trim()) {
      const n = Math.trunc(Number(row));
      if (Number.isSafeInteger(n)) norm = BigInt(n);
    }
    if (norm == null) return null;
    if (this.isVariableAsm()) return this.variableRows[Number(norm)]?.address ?? (Number(norm) === 0 ? this.variableError?.address ?? null : null);
    const width = this.mode === 'hex' ? HEX_ROW_BYTES : this.fixedInstructionSize();
    if (!width) return null;
    return this.region.vmAddr + norm * BigInt(width);
  }

  setRegion(region) {
    const architecture = String(region?.capability?.architecture
      || this.backend?.platformInfo?.capability?.architecture
      || this.backend?.legacyInfo?.capability?.architecture
      || 'arm64').toLowerCase();
    this.variableNavigation++;
    this._abortVariableNavigation('region-changed');
    this.variablePending = false;
    this.variablePendingAddress = null;
    this._pendingAddressTarget = null;
    this.variableIndex.configureRegion(region, { architecture });
    this.region = region;
    this._paintedRegion = null;
    this.modeAddressAnchor = null;
    this.variableRows = Object.freeze([]);
    this.variableError = null;
    this._setTotalRows(region ? (this.mode === 'hex' ? (region.size + 3n) / 4n
      : (this.fixedInstructionSize() ? (region.size + BigInt(this.fixedInstructionSize() - 1)) / BigInt(this.fixedInstructionSize()) : 0n)) : 0n);
    this.baseRow = 0;
    this.selAnchor = -1;
    this.selFocus = -1;
    this.rangeMode = false;
    this.markedRow = -1;
    if (this.blockRegionId && (!region || this.blockRegionId !== region.id)) {
      this.blockOverlay = null;
      this.blockRegionId = null;
      this._cfgBranchTargets = null;
    }
    const backendGen = this.backend?.gen ?? null;
    if (!region || this._regionBranchTargetsRegion !== region || this._regionBranchTargetsGen !== backendGen) {
      this._regionBranchTargets = region ? new Set() : null;
      this._regionBranchTargetsRegion = region || null;
      this._regionBranchTargetsGen = backendGen;
    }
    // The address column is as wide as the longest address of this region, so
    // the branch arrows end next to the addresses they point at.
    if (region) {
      const last = BigInt(region.vmAddr ?? 0) + BigInt(region.size ?? 0);
      this.vp.closest?.('.app')?.style?.setProperty('--addr-digits', String(last.toString(16).length));
    }
    this.lastTopRow = -1;
    this.vp.scrollTop = 0;
    if (!!this._notesLayout !== this._notesLayoutFor()) {
      this._applyRowHeight();
      for (const el of this.pool) { el._note = null; el._fn = null; el._cls = null; }
    }
    this._recomputeWindow();
    this.invalidate();
    this.onRangeChange();
    if (region && this.mode === 'asm' && this.fixedInstructionSize() == null && region.disasm !== false) {
      this._navigateVariable(region.vmAddr, { trusted:true, where:'top' });
    }
  }

  setMode(mode) {
    if (this.mode === mode) return;
    this._pendingAddressTarget = null;
    const previousMode = this.mode;
    const top = this.topRow();
    const visible = this.visibleRows();
    const sel = this.selectedRow;
    const selectedAddr = sel >= 0 ? this.rowAddress(sel) : null;
    const markedAddr = this.markedRow >= 0 ? this.rowAddress(this.markedRow) : null;
    const hadRangeSel = this.selAnchor >= 0 && this.selFocus >= 0 && this.selAnchor !== this.selFocus;
    const rangeAnchorAddr = hadRangeSel ? this.rowAddress(this.selAnchor) : null;
    const rangeFocusAddr = hadRangeSel ? this.rowAddress(this.selFocus) : null;
    const selVisible = sel >= 0 && selectedAddr != null
      && toRowBig(sel) >= toRowBig(top)
      && toRowBig(sel) < toRowBig(top) + BigInt(visible);
    const visibleAnchor = selVisible ? selectedAddr : (this.topAddress() ?? selectedAddr);
    // REG-HEX-WORDS: keep the visual offset when changing the line width.
    const anchorLine = selVisible ? Math.floor(Number(toRowBig(sel) - toRowBig(top)) / (this.wordsPerLine || 1)) : 0;
    let anchor = visibleAnchor;
    const leavingVariableAsm = previousMode === 'asm' && this.isVariableAsm();
    if (previousMode === 'hex' && mode === 'asm' && this.modeAddressAnchor != null && visibleAnchor != null) {
      const rowStart = BigInt(visibleAnchor);
      const saved = BigInt(this.modeAddressAnchor);
      if (saved >= rowStart && saved < rowStart + BigInt(HEX_ROW_BYTES)) anchor = saved;
    }
    if (leavingVariableAsm && mode === 'hex') this.modeAddressAnchor = visibleAnchor;
    else if (previousMode !== 'hex' || mode !== 'asm') this.modeAddressAnchor = null;
    if (leavingVariableAsm) {
      this._abortVariableNavigation('mode-changed');
      this.variablePending = false;
      this.variablePendingAddress = null;
      this.variableIndex.cancelAll('mode-changed');
    }
    this.variableNavigation++;
    this.mode = mode;
    this._applyRowHeight();
    const anchorOffsetRows = anchorLine * (this.wordsPerLine || 1);
    this.vp.classList.toggle('mode-asm', mode === 'asm');
    this.vp.classList.toggle('mode-hex', mode === 'hex');
    for (const el of this.pool) { el._hex = null; el._ops = null; el._mn = null; el._note = null; }
    this._noteEpoch = (this._noteEpoch || 0) + 1;
    if (this.region) {
      if (mode === 'hex') {
        this._setTotalRows((this.region.size + 3n) / 4n);
        this.baseRow = 0;
        this._recomputeWindow();
        if (anchor != null) {
          const rel = BigInt(anchor) - this.region.vmAddr;
          if (rel >= 0n && rel < this.region.size) {
            const targetRow = rowIdentity(rel / 4n);
            const topTarget = anchorOffsetRows > 0
              ? this.clampRow(this._rowPlus(targetRow, -anchorOffsetRows))
              : targetRow;
            this.goToRow(topTarget, 'top');
          }
        }
      } else if (this.fixedInstructionSize()) {
        const width = this.fixedInstructionSize();
        this._setTotalRows((this.region.size + BigInt(width - 1)) / BigInt(width));
        this.baseRow = 0;
        this._recomputeWindow();
        if (anchor != null) {
          const targetRow = this.rowOfAddress(anchor);
          if (targetRow != null) {
            const topTarget = anchorOffsetRows > 0
              ? this.clampRow(this._rowPlus(targetRow, -anchorOffsetRows))
              : targetRow;
            this.goToRow(topTarget, 'top');
          } else {
            this.goToAddress(anchor);
          }
        }
      } else {
        this.totalRows = this.variableRows.length;
        this.totalRowsBig = BigInt(this.totalRows);
        this.pageRow = 0n;
        this.baseRow = 0;
        this._recomputeWindow();
        if (anchor != null) this._navigateVariable(anchor, { trusted:this.variableIndex.knownEntry(anchor) != null, where:'top' });
        else this._navigateVariable(this.region.vmAddr, { trusted:true, where:'top' });
      }
      const remappedMark = markedAddr != null ? this.rowOfAddress(markedAddr) : null;
      this.markedRow = remappedMark != null ? remappedMark : -1;
      let queuedPendingSelect = false;
      if (selectedAddr != null) {
        const remapped = this.rowOfAddress(selectedAddr);
        if (remapped != null) {
          this.selAnchor = remapped;
          this.selFocus = remapped;
          if (this.rangeMode) this.onRangeChange?.();
          this.onSelect?.(remapped);
        } else {
          this.selAnchor = -1;
          this.selFocus = -1;
          if (this.rangeMode) { this.rangeMode = false; this.onRangeChange?.(); }
          this.onSelect?.(-1);
          if (this.isVariableAsm()) {
            const sameMark = markedAddr != null && BigInt(markedAddr) === BigInt(selectedAddr);
            this.selectAddressWhenReady(selectedAddr, { select: true, mark: sameMark });
            queuedPendingSelect = true;
          }
        }
      } else if (hadRangeSel) {
        const aRow = rangeAnchorAddr != null ? this.rowOfAddress(rangeAnchorAddr) : null;
        const fRow = rangeFocusAddr != null ? this.rowOfAddress(rangeFocusAddr) : null;
        if (aRow != null && fRow != null) {
          this.selAnchor = aRow;
          this.selFocus = fRow;
          this.onRangeChange?.();
        } else {
          this.selAnchor = -1;
          this.selFocus = -1;
          if (this.rangeMode) { this.rangeMode = false; this.onRangeChange?.(); }
        }
      }
      if (!queuedPendingSelect && markedAddr != null && remappedMark == null && this.isVariableAsm()) {
        this.selectAddressWhenReady(markedAddr, { select: false, mark: true });
      }
    }
    if (mode === 'asm') this.modeAddressAnchor = null;
    this.invalidate();
  }

  setHexJoined(on) {
    this.hexJoined = !!on;
    this.vp.closest?.('.app')?.classList.toggle('hex-joined', this.hexJoined);
    for (const el of this.pool) el._hex = null;
    this.invalidate();
  }

  setNotes(on, style, { measure = true } = {}) {
    const changed = this.showNotes !== !!on;
    this.showNotes = !!on;
    if (style) this.noteStyle = style;
    for (const el of this.pool) el._note = null;
    this._noteEpoch = (this._noteEpoch || 0) + 1;
    if (changed && measure) this.measure(); else this.invalidate();
  }

  setBlockOverlay(regionId, map, model = null) {
    this.blockOverlay = map && map.size ? map : null;
    this.blockRegionId = this.blockOverlay ? regionId : null;
    this._cfgBranchTargets = this.blockOverlay ? this._extractModelBranchTargets(model) : null;
    for (const el of this.pool) { el._sblk = null; el._sblkName = null; el._note = null; }
    this._noteEpoch = (this._noteEpoch || 0) + 1;
    this.invalidate();
  }
  clearBlockOverlay() { this.setBlockOverlay(null, null, null); }
  clearBranchTargets() {
    this._branchEpoch = (this._branchEpoch || 0) + 1; // a patch can add or remove a jump
    this._regionBranchTargets = this.region ? new Set() : null;
    this._regionBranchTargetsRegion = this.region || null;
    this._regionBranchTargetsGen = this.backend?.gen ?? null;
    this._cfgBranchTargets = null;
    for (const el of this.pool) el._note = null;
    this._noteEpoch = (this._noteEpoch || 0) + 1;
  }
  setProgram(program) {
    this._program = program || null;
    if (!program) {
      this._regionBranchTargets = this.region ? new Set() : null;
      this._regionBranchTargetsRegion = this.region || null;
      this._regionBranchTargetsGen = this.backend?.gen ?? null;
      this._cfgBranchTargets = null;
    }
    for (const el of this.pool) el._note = null;
    this._noteEpoch = (this._noteEpoch || 0) + 1;
    if (this.region && this.showNotes) this.invalidate();
  }
  _extractModelBranchTargets(model) {
    if (!model) return null;
    const targets = new Set();
    const scanInsns = (insns) => {
      if (!Array.isArray(insns)) return;
      for (const insn of insns) {
        // REG-ARM64-ADRP-MEM-NAME (PR #10074 A->B-2): include direct bl
        // callTarget as well as branchTarget so unnamed internal helpers in
        // stripped binaries suppress fall-through ADRP+LDR pairing before a
        // full program scan completes.
        const bt = insn?.branchTarget;
        if (bt != null) {
          const b = tryAddrBig(bt);
          if (b != null) targets.add(b.toString());
        }
        const ct = insn?.callTarget;
        if (ct != null) {
          const c = tryAddrBig(ct);
          if (c != null) targets.add(c.toString());
        }
      }
    };
    if (Array.isArray(model.blocks)) {
      for (const blk of model.blocks) scanInsns(blk?.instructions);
    }
    if (Array.isArray(model.semantic)) {
      for (const blk of model.semantic) scanInsns(blk?.instructions);
    }
    return targets.size ? targets : null;
  }
  blockAt(row) {
    if (this.isVariableAsm()) return null;
    if (!this.blockOverlay || !this.region || this.blockRegionId !== this.region.id) return null;
    return this.blockOverlay.get(row) || null;
  }
  setSymbols(index) {
    this.symbols = index || EMPTY_INDEX;
    this._ctx = null;
    for (const el of this.pool) { el._note = null; el._fn = null; el._ops = null; }
    this._noteEpoch = (this._noteEpoch || 0) + 1;
    this.invalidate();
  }

  setBookmarks(store) {
    this.bookmarks = store || null;
    this.invalidate();
  }

  /**
   * Staged-patch overlay: fn(address) → { mn, ops, bytes, first } | null.
   * Patched rows show the new instruction and bytes, marked `.patched`.
   */
  setPatchProvider(fn) {
    this.patchFor = typeof fn === 'function' ? fn : null;
    this.clearBranchTargets();
    for (const el of this.pool) { el._hex = null; el._mn = null; el._ops = null; }
    this.invalidate();
  }

  setCommentProvider(fn) {
    this.commentFor = typeof fn === 'function' ? fn : null;
    for (const el of this.pool) el._note = null;
    this._noteEpoch = (this._noteEpoch || 0) + 1;
    this.invalidate();
  }

  setHighlightedReg(reg) {
    const next = reg ? String(reg).toLowerCase() : null;
    if (this.highlightedReg === next) return;
    this.highlightedReg = next;
    this._syncRegHighlights();
  }

  clearHighlightedReg() {
    this.setHighlightedReg(null);
  }

  _syncRegHighlights() {
    const target = this.highlightedReg;
    for (const el of this.pool) {
      if (!el._o || el.style.display === 'none') continue;
      this._applyRegHighlightToRow(el, target);
    }
  }

  _applyRegHighlightToRow(el, target = this.highlightedReg) {
    if (!el._o) return;
    const spans = el._o.querySelectorAll ? el._o.querySelectorAll('.tok-reg') : [];
    for (const s of spans) {
      s.classList.toggle('tok-hit', !!target && s.dataset.reg === target);
    }
    el._opsHlReg = target;
  }

  setRelocations(list, { isRelocatableObject = false } = {}) {
    const map = new Map();
    const addends = new Map();
    const priorityOf = (item) => {
      if (!item) return -1;
      return item.symbol != null ? (item.extern ? 3 : 2) : 1;
    };
    if (Array.isArray(list)) {
      for (const item of list) {
        if (!item || item.address == null) continue;
        try {
          const key = BigInt(item.address).toString();
          if (item.isAddend) {
            const val = Number(item.addend);
            if (Number.isFinite(val) && val !== 0) addends.set(key, val);
            continue;
          }
          const existing = map.get(key);
          if (!existing || priorityOf(item) > priorityOf(existing)) {
            map.set(key, item);
          }
        } catch { recordFallback('viewer:catch_L487'); }
      }
    }
    for (const [key, addend] of addends) {
      const primary = map.get(key);
      if (primary && (primary.addend == null || primary.addend === 0)) {
        map.set(key, { ...primary, addend });
      }
    }
    this._relocMap = map.size > 0 ? map : null;
    this._isRelocatableObject = Boolean(isRelocatableObject);
    this._ctx = null;
  }

  _asmBranchTargets(asmEntry) {
    if (!asmEntry || !Array.isArray(asmEntry.mn) || !Array.isArray(asmEntry.ops)) return null;
    if (!asmEntry._branchTargets) {
      const targets = new Set();
      const arch = this.architectureId();
      for (let i = 0; i < asmEntry.mn.length; i++) {
        if (!isImmediateBranchInstruction(arch, asmEntry.mn[i])) continue;
        const opsStr = String(asmEntry.ops[i] || '');
        const lastOp = opsStr.split(',').pop()?.trim() || '';
        const m = /^#?0x([0-9a-fA-F]+)$/.exec(lastOp);
        if (m) targets.add(BigInt('0x' + m[1]).toString());
      }
      asmEntry._branchTargets = targets;
    }
    // PR #10074 (U22 / B-R2-2): accumulate decoded chunk branch targets once per
    // chunk per region-target Set so cross-chunk incoming branches survive LRU
    // eviction without O(N_branches) re-hashing on every cache-hit row render.
    if (this._regionBranchTargets && asmEntry._regionTargetsMergedFor !== this._regionBranchTargets) {
      asmEntry._regionTargetsMergedFor = this._regionBranchTargets;
      const limit = this.memoryProfile?.branchTargets ?? 200000;
      if (this._regionBranchTargets.size < limit) {
        for (const t of asmEntry._branchTargets) {
          if (this._regionBranchTargets.size >= limit) break;
          this._regionBranchTargets.add(t);
        }
      }
    }
    return asmEntry._branchTargets;
  }
  _isBranchTarget(addr, asmEntry = null) {
    if (addr == null) return false;
    const b = typeof addr === 'bigint' ? addr : (Number.isSafeInteger(addr) && addr >= 0 ? BigInt(addr) : null);
    if (b == null) return false;
    if (this.symbols?.nameAt?.(b)) return true;
    if (this.symbols?.isFunctionStart?.(b)) return true;
    const key = b.toString();
    if (this._asmBranchTargets(asmEntry)?.has(key)) return true;
    if (this._cfgBranchTargets?.has(key)) return true;
    if (this._regionBranchTargets?.has(key)) return true;
    if (this._program?.callersOf?.(b, 1)?.length > 0) return true;
    if (this._program?.refSitesTo?.(b, 1n, 1)?.length > 0) return true;
    if (this.region && this.backend?.peek && typeof this.rowOfAddress === 'function') {
      const row = this.rowOfAddress(b);
      if (row != null) {
        const centerChunk = typeof row === 'bigint' ? Number(row / BigInt(CHUNK_ROWS)) : Math.floor(row / CHUNK_ROWS);
        const maxChunk = typeof this.totalRowsBig === 'bigint' && this.totalRowsBig > 0n
          ? Number((this.totalRowsBig - 1n) / BigInt(CHUNK_ROWS))
          : (this.totalRows ? Math.floor((Number(this.totalRows) - 1) / CHUNK_ROWS) : centerChunk);
        for (let c = Math.max(0, centerChunk - 4); c <= Math.min(maxChunk, centerChunk + 4); c++) {
          const entry = this.backend.peek(this.region.id, c, true);
          if (entry && entry !== asmEntry && this._asmBranchTargets(entry)?.has(key)) return true;
        }
      }
    }
    return false;
  }
  _noteFor(row, idx, mn, ops, asmEntry) {
    const arch = this.architectureId();
    if (!supportsBeginnerInstructionNotes(arch)) return '';
    const prevRowIdx = typeof row === 'bigint' ? row - 1n : row - 1;
    const previous = idx > 0 && asmEntry?.mn
      ? { mnemonic:asmEntry.mn[idx - 1], operands:asmEntry.ops[idx - 1] || '', address:this.rowAddress(prevRowIdx) }
      : null;
    const baseCtx = this._explainCtx();
    const ctx = asmEntry ? { ...baseCtx, isBranchTarget: (a) => this._isBranchTarget(a, asmEntry) } : baseCtx;
    return instructionNote(arch, { mnemonic:mn, operands:ops, address:this.rowAddress(row), style:this.noteStyle, context:ctx, previous });
  }
  /*
   * The 解説 note of a row, recomputed only when its inputs change.
   * _paintBase runs for every visible row on every scroll frame, and the pool
   * shifts rows between elements, so the cache lives on the disassembly chunk
   * (asmEntry), per instruction index. A note is pure in the instruction and
   * the previous one (asmEntry + idx), its address, the architecture, the note
   * style, the explain context (symbol generation, language, relocations) and
   * the known branch targets; everything that used to reset the pooled notes
   * (setNotes, setBlockOverlay, clearBranchTargets, setProgram, chunkArrived,
   * …) also bumps _noteEpoch, which drops every chunk's cache.
   */
  _cachedNoteFor(row,arch,address,mn,ops,fixedCtx) {
    const asm=fixedCtx.asmEntry;
    if(!asm||typeof asm!=='object')return this._noteFor(row,fixedCtx.idx,mn,ops,asm);
    const ctx=this._explainCtx();
    const targets=this._regionBranchTargets;
    const size=targets?targets.size:-1;
    const epoch=this._noteEpoch||0;
    let c=asm._noteCache;
    if(!c||c.viewer!==this||c.epoch!==epoch||c.ctx!==ctx||c.targets!==targets||c.size!==size||c.cfg!==this._cfgBranchTargets||c.program!==this._program||c.arch!==arch||c.style!==this.noteStyle){
      c={viewer:this,epoch,ctx,targets,size,cfg:this._cfgBranchTargets,program:this._program,arch,style:this.noteStyle,
        rows:this.memoryProfile ? new LRU(this.memoryProfile.notesPerChunk) : new Map()};
      asm._noteCache=c;
    }
    const hit=c.rows.get(fixedCtx.idx);
    if(hit&&hit.mn===mn&&hit.ops===ops&&hit.address===address)return hit.note;
    const note=this._noteFor(row,fixedCtx.idx,mn,ops,asm);
    // _noteFor may merge this chunk's and its neighbours' branch targets into
    // the region set. The cache keeps the size it was created with, so any
    // growth drops it on the next lookup and every note is recomputed against
    // the grown set; once the set stops growing the cache settles.
    // REG-LISTING-NOTE-CACHE-TARGET-GROWTH: adopting the grown size here kept
    // notes cached before the growth (stale "address" instead of "label").
    // Test: tests/ui/listing-note-cache-branch-targets.test.mjs.
    c.rows.set(fixedCtx.idx,{mn,ops,address,note});
    return note;
  }
  _explainCtx() {
    if (!this._ctx || this._ctx.gen !== this.symbols.gen || this._ctx.lang !== lang()) {
      const sym = this.symbols;
      const relocMap = this._relocMap;
      const isRelocatableObject = this._isRelocatableObject;
      this._ctx = {
        gen: sym.gen,
        lang: lang(),
        symbolFor: (addr) => { const name = sym.nameAt(addr); return name ? prettyName(name) : name; },
        isBranchTarget: (addr) => this._isBranchTarget(addr),
        isRelocatableObject,
        relocationFor: relocMap
          ? (addr) => {
              if (addr == null) return null;
              try { return relocMap.get(BigInt(addr).toString()) || null; } catch { return null; }
            }
          : null,
      };
    }
    return this._ctx;
  }
  wantAsm() { return this.mode === 'asm' && !!(this.region && this.region.disasm !== false); }

  clampRow(row) {
    if (!this.totalRows) return 0;
    const parsed = tryRowBig(row);
    if (parsed == null) return 0;
    if (this._bigRows()) return rowIdentity(bigMax(0n, bigMin(this.totalRowsBig - 1n, parsed)));
    return Number(bigMax(0n, bigMin(BigInt(this.totalRows - 1), parsed)));
  }

  goToRow(row, where = 'third', inset = 0) {
    if (!this.totalRows) return;
    const parsed = tryRowBig(row);
    if (parsed == null) return;
    if (this._bigRows()) { this._goToRowPaged(parsed, where, inset); return; }
    row = this.clampRow(parsed);
    const vpH = this.vp.clientHeight;
    let lead = 0;
    if (where === 'center') lead = Math.max(0, Math.floor((vpH - this.rowH) / 2));
    else if (where === 'third') lead = Math.max(0, Math.floor(vpH / 3));
    lead = Math.floor(lead / this.rowH) * this.rowH;
    const windowPx = this.windowRows * this.rowH;
    if (this.maxBase > 0) {
      const desiredBase = row - Math.floor(this.windowRows / 2);
      this.baseRow = Math.max(0, Math.min(this.maxBase, desiredBase));
    } else this.baseRow = 0;
    const local = row - row % (this.wordsPerLine || 1) - this.baseRow;
    this._scrollToLocal(local * this.rowH - lead + inset, windowPx, vpH);
  }

  _scrollToLocal(offset, windowPx, vpH) {
    // PR #10210 (tests/ui/workbench-boundaries.browser.mjs): at 110% and
    // 175% zoom the integer clientHeight clamp moved revealRow one device
    // pixel back from the end. Let the scroller clamp end requests itself.
    // Home must stay at zero when the rounded limit is zero but the
    // listing still overflows by one physical pixel (roundedViewportFit).
    const limit = Math.max(0, windowPx - vpH);
    this.vp.scrollTop = this.mode === 'asm' && offset > 0 && offset >= limit && this.vp.scrollHeight
      ? this.vp.scrollHeight : Math.max(0, Math.min(limit, offset));
    this._settledScrollTop = this.vp.scrollTop;
    this.invalidate();
  }

  _goToRowPaged(row, where, inset = 0) {
    const parsed = tryRowBig(row);
    if (parsed == null) return;
    const target = bigMax(0n, bigMin(this.totalRowsBig - 1n, parsed));
    const vpH = this.vp.clientHeight;
    let lead = 0;
    if (where === 'center') lead = Math.max(0, Math.floor((vpH - this.rowH) / 2));
    else if (where === 'third') lead = Math.max(0, Math.floor(vpH / 3));
    lead = Math.floor(lead / this.rowH) * this.rowH;
    const half = Math.floor(this.windowRows / 2);
    const maxBaseBig = this.totalRowsBig > BigInt(this.windowRows) ? this.totalRowsBig - BigInt(this.windowRows) : 0n;
    let base = target - BigInt(half);
    if (base < 0n) base = 0n;
    if (base > maxBaseBig) base = maxBaseBig;
    this.pageRow = base;
    this.baseRow = 0;
    const local = Number(target - target % BigInt(this.wordsPerLine || 1) - base);
    const windowPx = this.windowRows * this.rowH;
    this._scrollToLocal(local * this.rowH - lead + inset, windowPx, vpH);
  }

  _goToKnownVariableAddress(address, where = 'third') {
    const target = tryAddrBig(address);
    if (target == null) return false;
    const row = findVariableRow(this.variableRows, target);
    if (row < 0) return false;
    this.goToRow(row, where);
    return true;
  }

  goToAddress(addr) {
    if (!this.region || addr == null) return false;
    const target = tryAddrBig(addr);
    if (target == null) return false;
    const rel = target - this.region.vmAddr;
    if (rel < 0n || rel >= this.region.size) return false;
    if (this.isVariableAsm()) {
      // REG-DEVICE-LANDING-RACE (workbench-columns.browser): a newer jump
      // supersedes the queued selection even if both addresses decode together.
      if (this._pendingAddressTarget?.address !== target) this._pendingAddressTarget = null;
      if (this._goToKnownVariableAddress(target, 'third')) {
        if (this.variablePending) this._abortVariableNavigation();
        return true;
      }
      this._navigateVariable(target, { trusted:this.symbols?.isFunctionStart?.(target) === true, where:'third' });
      return true;
    }
    const row = this.rowOfAddress(target);
    if (row == null) return false;
    this.goToRow(row, 'third');
    return true;
  }

  _abortVariableNavigation(reason = 'superseded-navigation') {
    if (this._variableNavController && !this._variableNavController.signal.aborted) {
      this._variableNavController.abort(reason);
    }
    this._variableNavController = null;
    this.variablePending = false;
    this.variablePendingAddress = null;
  }

  _beginVariableNavigation(reason = 'superseded-navigation') {
    this._abortVariableNavigation(reason);
    const controller = new AbortController();
    this._variableNavController = controller;
    return controller;
  }

  _navigateVariable(address, { trusted = false, where = 'third' } = {}) {
    if (!this.region || this.mode !== 'asm' || this.fixedInstructionSize() != null) return;
    const requestGeneration = ++this.variableNavigation;
    const controller = this._beginVariableNavigation('superseded-navigation');
    this.variableError = null;
    this.variablePending = true;
    this.variablePendingAddress = BigInt(address);
    this._variableTargetOptions = { trusted, where };
    if (this.backend?.uiSuspended) return;
    this.invalidate();
    this.variableIndex.navigate(address, { trusted, signal: controller.signal }).then((result) => {
      if (requestGeneration !== this.variableNavigation || controller.signal.aborted || this.disposed || !this.region) return;
      this.variablePending = false;
      this.variablePendingAddress = null;
      if (result.status === 'ambiguous' || result.status === 'unknown' || result.status === 'undecodable') {
        this.variableError = { address:BigInt(address), status:result.status, bytes:null };
        this._loadVariableErrorByte(this.variableError, requestGeneration);
      } else this.variableError = null;
      this._syncVariableRows(result.address ?? address);
      if (!this._goToKnownVariableAddress(result.address ?? address, where)) this.invalidate();
      this._applyPendingAddressTarget();
    }).catch((error) => {
      if (isAbort(error) || controller.signal.aborted || requestGeneration !== this.variableNavigation) return;
      this.variablePending = false;
      this.variablePendingAddress = null;
      this.variableError = { address:BigInt(address), status:'decode-error', bytes:null, error:String(error?.message || error) };
      this._loadVariableErrorByte(this.variableError, requestGeneration);
      this._syncVariableRows(address);
    });
  }

  _loadVariableErrorByte(marker, generation) {
    if (!marker || typeof this.backend?.readAt !== 'function') return;
    Promise.resolve().then(() => this.backend.readAt(marker.address, 1, false)).then((result) => {
      if (generation !== this.variableNavigation || this.variableError !== marker) return;
      if (result?.error) throw new Error(result.error.message || String(result.error));
      const raw = result?.bytes ?? result;
      const bytes = raw instanceof Uint8Array ? raw : Array.isArray(raw) ? Uint8Array.from(raw) : null;
      if (bytes?.length) marker.bytes = bytes.slice(0, 1);
      this.invalidate();
    }).catch(error => {
      if (isAbort(error) || error?.stale || this.disposed || generation !== this.variableNavigation || this.variableError !== marker) return;
      marker.error = [marker.error, error?.message || String(error)].filter(Boolean).join(' · ');
      this.invalidate();
    });
  }

  _variablePublished() {
    if (!this.region || this.mode !== 'asm' || this.fixedInstructionSize() != null) return;
    // REG-X86-DISJOINT (viewer-variable.test.mjs): another consumer may
    // still publish an abandoned jump's page. Only navigation moves the view.
    this._syncVariableRows(this.topAddress() ?? this.variableIndex.currentAddress ?? this.region.vmAddr);
  }

  _syncVariableRows(anchor) {
    if (!this.region || this.mode !== 'asm' || this.fixedInstructionSize() != null) return;
    const oldAddress = this.topAddress();
    const oldAnchorAddr = this.selAnchor >= 0 ? this.rowAddress(this.selAnchor) : null;
    const oldFocusAddr = this.selFocus >= 0 ? this.rowAddress(this.selFocus) : null;
    const oldMarkedAddr = this.markedRow >= 0 ? this.rowAddress(this.markedRow) : null;
    const rows = this.variableIndex.localRows(anchor);
    const errorIsUnresolved = this.variableError
      && !this.variableIndex.knownEntry(this.variableError.address)
      && !this.variableIndex.containingEntry(this.variableError.address);
    this.variableRows = errorIsUnresolved ? Object.freeze([]) : rows;
    this.totalRows = this.variableRows.length + (this.variableRows.length === 0 && this.variableError ? 1 : 0);
    this.totalRowsBig = BigInt(this.totalRows);
    this.pageRow = 0n;
    this.baseRow = 0;
    if (oldAnchorAddr != null || oldFocusAddr != null) {
      const nextAnchor = oldAnchorAddr != null ? findVariableRow(this.variableRows, oldAnchorAddr) : -1;
      const nextFocus = oldFocusAddr != null ? findVariableRow(this.variableRows, oldFocusAddr) : -1;
      if (nextAnchor >= 0 && nextFocus >= 0) {
        this.selAnchor = nextAnchor;
        this.selFocus = nextFocus;
      } else {
        const wasRange = this.rangeMode;
        this.selAnchor = -1;
        this.selFocus = -1;
        if (wasRange) { this.rangeMode = false; this.onRangeChange?.(); }
      }
    }
    if (oldMarkedAddr != null) {
      const nextMarked = findVariableRow(this.variableRows, oldMarkedAddr);
      this.markedRow = nextMarked >= 0 ? nextMarked : -1;
    }
    this._recomputeWindow();
    if (oldAddress != null) this._goToKnownVariableAddress(oldAddress, 'top');
    this.invalidate();
  }

  _requestVariableForward() {
    if (!this.isVariableAsm() || !this.variableRows.length) return;
    const last = this.variableRows.at(-1);
    const page = this.variableIndex._pageContaining(last.address);
    if (!page || page.status !== 'ok') return;
    const generation = this.variableNavigation;
    this.variableIndex.ensurePage(page.nextAddress, { priority:'current', protect:false }).catch(error => {
      if (generation === this.variableNavigation) this._reportBoundaryError('forward', page.nextAddress, error);
    });
  }

  _reportBoundaryError(direction, address, error) {
    if (this.disposed || !this.isVariableAsm() || isAbort(error) || error?.stale) return;
    const status = error?.message || String(error);
    // REG-BOUNDARY-NOTICE (tests/phase5/viewer/viewer-variable.test.mjs):
    // a failed next page must identify forward IO, not a previous boundary.
    if (this.onVariableBoundaryNotice) this.onVariableBoundaryNotice({
      address:error?.decodeAddress ?? address, direction, status, cause:error?.cause ?? error,
    });
    else console.warn('[viewer] disassembly failed', status);
  }

  selectAddressWhenReady(addr, { select = true, mark = false, onApplied = null } = {}) {
    if (addr == null) return false;
    const target = BigInt(addr);
    const row = this.rowOfAddress(target);
    if (row != null) {
      this._pendingAddressTarget = null;
      if (mark) this.mark(row);
      if (select) this.select(row, false);
      if (typeof onApplied === 'function') onApplied(row);
      return true;
    }
    this._pendingAddressTarget = { address: target, select: Boolean(select), mark: Boolean(mark), onApplied, generation: this._selectionGeneration };
    return false;
  }

  _applyPendingAddressTarget() {
    const pending = this._pendingAddressTarget;
    if (!pending) return false;
    // REG-SELECTION-GENERATION (full-review-track-02.test.mjs): a tap
    // during x86 decode supersedes the queued jump, including its callback.
    if (pending.select && pending.generation !== this._selectionGeneration) {
      this._pendingAddressTarget = null;
      return false;
    }
    const row = this.rowOfAddress(pending.address);
    if (row == null) return false;
    this._pendingAddressTarget = null;
    if (pending.mark) this.mark(row);
    if (pending.select) this.select(row, false);
    if (typeof pending.onApplied === 'function') pending.onApplied(row);
    return true;
  }

  scrollByRows(n) {
    if (this.isVariableAsm() && this.totalRows) {
      const target = this.topRow() + n;
      if (target >= this.totalRows) { this.goToRow(this.totalRows - 1, 'top'); this._requestVariableForward(); return; }
      if (target < 0 && this.variableRows.length) {
        const first = this.variableRows[0];
        const navGen = this.variableNavigation;
        const region = this.region;
        const controller = this._beginVariableNavigation('superseded-previous-boundary');
        let readAddress = first.address;
        this.variableIndex.previousBoundary(first.address, { signal: controller.signal }).then(async (result) => {
          if (navGen !== this.variableNavigation || controller.signal.aborted || this.disposed || this.region !== region || !this.isVariableAsm()) return;
          if (result.status !== 'proven') {
            if (this.topRow() > 0) this.goToRow(0, 'top');
            if (typeof this.onVariableBoundaryNotice === 'function') {
              // REG-BOUNDARY-PAYLOAD (tests/phase5/viewer/viewer-variable.test.mjs):
              // ambiguous at 0x1000 keeps the original two-field notice.
              this.onVariableBoundaryNotice({ address:first.address, status:result.status });
            } else if (!this.variableRows.length) {
              this.variableError = { address: first.address, status: result.status, bytes: null };
              this.invalidate();
            }
            return;
          }
          readAddress = result.address;
          await this.variableIndex.ensurePage(result.address, { priority:'current', protect:false, signal: controller.signal });
          if (navGen !== this.variableNavigation || controller.signal.aborted || this.disposed || this.region !== region || !this.isVariableAsm()) return;
          const prevFirstRow = findVariableRow(this.variableRows, first.address);
          if (prevFirstRow > 0) {
            this.goToRow(Math.max(0, prevFirstRow + n), 'top');
          } else {
            this._goToKnownVariableAddress(result.address, 'top');
          }
        }).catch(error => {
          if (navGen === this.variableNavigation && !controller.signal.aborted) this._reportBoundaryError('backward', readAddress, error);
        });
        return;
      }
    }
    this.goToRow(this._rowPlus(this.topRow(), n), 'top');
  }
  scrollByPages(n) { this.scrollByRows(n * Math.max(1, this.visibleRows() - 2)); }
  _rowPlus(row, n) {
    if (typeof row === 'bigint' || this._bigRows()) {
      const delta = Number(n);
      return toRowBig(row) + BigInt(Number.isFinite(delta) ? Math.trunc(delta) : 0);
    }
    return row + n;
  }
  _chunkOf(row) { return typeof row === 'bigint' ? Number(row / BigInt(CHUNK_ROWS)) : Math.floor(row / CHUNK_ROWS); }
  revealRow(row) {
    if (!this.totalRows) return;
    row = this.clampRow(row);
    const top = this.topRow(), visible = this.visibleRows();
    const words = this.wordsPerLine || 1;
    if (words > 1) {
      // REG-HEX-WORDS: moving from word 76 to 80 in a 20-line dump must
      // scroll by one whole line, even when the last line is only partly visible.
      const full = Math.max(words, Math.floor(visible / words) * words);
      const start = this._rowPlus(row, -Number(toRowBig(row) % BigInt(words)));
      if (start < top) this.goToRow(start, 'top');
      else if (this._rowPlus(start, words) > this._rowPlus(top, full)) this.goToRow(this._rowPlus(start, words - full), 'top');
      return;
    }
    if (row <= top) this.goToRow(row, 'top');
    else if (row >= this._rowPlus(top, visible - 1)) this.goToRow(this.clampRow(visible <= 1 ? row : this._rowPlus(row, 2 - visible)), 'top');
  }
  mark(row) { this.markedRow = row; this.invalidate(); }

  selectionRange() {
    if (!this.totalRows || this.selAnchor < 0 || this.selFocus < 0) return null;
    const start = bigMin(this.selAnchor, this.selFocus), end = bigMax(this.selAnchor, this.selFocus);
    const count = typeof start === 'bigint' || typeof end === 'bigint' ? toRowBig(end) - toRowBig(start) + 1n : end - start + 1;
    const out = { start, end, count };
    if (this.isVariableAsm()) {
      const first = this.variableRows[start], last = this.variableRows[end];
      if (!first || !last) return null;
      out.startAddress = first.address;
      out.endAddress = last.address;
      out.endLength = last.length;
      out.endExclusive = last.address + BigInt(last.length);
    }
    return out;
  }
  get selectedRow() { return this.selAnchor >= 0 && sameRow(this.selAnchor, this.selFocus) ? this.selAnchor : -1; }
  _setSelection(anchor, focus, range) {
    this._selectionGeneration++;
    // REG-X86-DISJOINT (viewer-variable.test.mjs): cancel before decode
    // replaces the rows, not just before applying the deferred selection.
    // Reverse boundary requests also own a controller, without a pending address.
    if (this.variablePending || this._variableNavController) {
      this._abortVariableNavigation('selection-changed');
      this._pendingAddressTarget = null;
    }
    const wasRange = this.rangeMode;
    this.rangeMode = range;
    if (!sameRow(anchor, this.selAnchor) || !sameRow(focus, this.selFocus)) {
      this.selAnchor = anchor;
      this.selFocus = focus;
      // REG-SELECTION-GENERATION (design-refresh.browser.mjs): publish
      // the painted instruction before notifying listeners. After a remap
      // the same row may hold another address, so clear until the next paint.
      let line = null;
      if (this.mode === 'asm' && this.selectedRow >= 0 && this._paintedRegion === this.region) {
        const address = addrText(this.rowAddress(anchor), 1);
        line = this.pool.find(el => sameRow(el._row, anchor) && el._addr === address && el.style.display !== 'none');
      }
      this._showInstruction(line, this._notesInRow);
      this.invalidate();
    }
    if (range || wasRange) this.onRangeChange();
  }
  select(row, notify = true) {
    if (!this.totalRows) return;
    row = this.clampRow(row);
    this._setSelection(row, row, false);
    if (notify) this.onSelect(row);
  }
  deselect() { this._setSelection(-1, -1, false); }
  beginRange(row) {
    if (!this.totalRows) return;
    row = this.clampRow(row);
    this._setSelection(row, row, true);
  }
  extendTo(row) {
    if (!this.totalRows) return;
    row = this.clampRow(row);
    this._setSelection(this.selAnchor < 0 ? row : this.selAnchor, row, true);
  }
  extendByRows(n) { if (!this.totalRows) return; const from=this.selFocus>=0?this.selFocus:this.topRow(); const row=this.clampRow(this._rowPlus(from,n)); this.extendTo(row); this.revealRow(row); }
  extendByPages(n) { this.extendByRows(n * Math.max(1, this.visibleRows() - 2)); }
  extendToRow(row) { this.extendTo(row); this.revealRow(this.selFocus); }
  selectAllRows() { if (!this.totalRows || this.isVariableAsm()) return; this._setSelection(0, this._bigRows() ? this.totalRowsBig - 1n : this.totalRows - 1, true); }
  clearRange() { this.deselect(); }

  _rowInBounds(row) {
    if (typeof row === 'bigint') return row >= 0n && row < this.totalRowsBig;
    return row >= 0 && (this._bigRows() ? BigInt(row) < this.totalRowsBig : row < this.totalRows);
  }
  _rowChunk(row) {
    if (typeof row === 'bigint') return { chunk: Number(row / BigInt(CHUNK_ROWS)), idx: Number(row % BigInt(CHUNK_ROWS)) };
    const chunk = Math.floor(row / CHUNK_ROWS);
    return { chunk, idx: row - chunk * CHUNK_ROWS };
  }

  rowData(row) {
    if (!this.region || !this._rowInBounds(row)) return null;
    if (this.isVariableAsm()) {
      const entry = this.variableRows[row];
      if (!entry) {
        if (!this.variableError) return null;
        return { row, address:this.variableError.address, bytes:this.variableError.bytes ? bytesHex(this.variableError.bytes, 0, this.variableError.bytes.length, true) : null, mnemonic:'???', operands:this.variableError.error || '', length:this.variableError.bytes?.length ?? 0, status:this.variableError.status };
      }
      return { row, address:entry.address, bytes:bytesHex(entry.bytes, 0, entry.length, true), mnemonic:entry.mnemonic, operands:entry.opStr, length:entry.length, decoded:entry.decoded };
    }
    const { chunk, idx } = this._rowChunk(row);
    const entry=this.backend.peek(this.region.id,chunk,false);
    const out={ row, address:this.rowAddress(row), bytes:null, mnemonic:null, operands:null };
    const width = this._fixedWidth();
    if (entry?.bytes) { const off=idx*width, n=Math.min(width,entry.bytes.length-off); if(n>0) out.bytes=bytesHex(entry.bytes,off,n,true); }
    const asm=this.backend.peek(this.region.id,chunk,true);
    if (asm?.mn) { out.mnemonic=asm.mn[idx]||''; out.operands=asm.ops[idx]||''; }
    else if (entry?.error && this.mode === 'asm') { out.mnemonic='???'; out.operands=entry.error; }
    const patch = out.address != null && this.patchFor ? this.patchFor(out.address) : null;
    if (patch) {
      out.original = { bytes: out.bytes, mnemonic: out.mnemonic, operands: out.operands };
      out.patched = true;
      if (patch.bytes) out.bytes = bytesHex(patch.bytes, 0, patch.bytes.length, true);
      out.mnemonic = patch.mn; out.operands = patch.ops;
    }
    return out;
  }

  // REG-IPAD-DECODE: navigation owns the address and boundary evidence.
  // Region, mode and selection changes clear pending navigation as usual.
  resumeTransientRows() {
    if (this.disposed || this.backend?.uiSuspended) return;
    if (this.variablePending && this.variablePendingAddress != null) {
      this._navigateVariable(this.variablePendingAddress, this._variableTargetOptions);
    }
    this.invalidate();
  }

  // REG-IPAD-PRESSURE: keep the logical window and selection for pageshow,
  // but discard the decoded rows, note context and branch SVG together.
  releaseTransientRows() {
    if (this.backend?.uiSuspended) {
      // Stop the producer before releasing its worker, even when pageshow
      // arrives before the rejection has reached the navigation promise.
      this._variableNavController?.abort('viewer-suspended');
      this.variableIndex.cancelAll('viewer-suspended');
    }
    if (this.frame) cancelAnimationFrame(this.frame);
    this.frame = 0;
    clearTimeout(this.idleTimer);
    this._resetPointerGesture?.();
    this._regionBranchTargets = this.region ? new Set() : null;
    this._ctx = this._scrollTimeline = this._slotComments = null;
    this._noteEpoch = (this._noteEpoch || 0) + 1;
    this.branches?.remove();
    this.branches = this._drawnBranches = this._variableBlocks = null;
    this._branchBlocks = [];
    for (const el of this.pool) el.remove();
    this.pool.length = 0;
    if (!this.disposed && !this.backend?.uiSuspended) this.invalidate();
  }

  invalidate() {
    if (!this.disposed && !this.backend?.uiSuspended && !this.frame) this.frame=requestAnimationFrame(this._render);
  }
  _onScroll() { this.invalidate(); clearTimeout(this.idleTimer); this.idleTimer=setTimeout(() => this._rebase(), IDLE_MS); }
  _rebase() {
    const big = this._bigRows();
    if ((!big && !this.maxBase) || !this.totalRows || this.isVariableAsm()) return;
    // Wait for settled layout rather than rebasing an existing page to zero.
    if (!(Number.isFinite(this.rowH) && this.rowH > 0 && Number.isFinite(this.vp.clientHeight)
      && Number.isFinite(this.vp.scrollTop))) return;
    const windowPx = this.windowRows * this.rowH;
    const vpH = Math.max(0, this.vp.clientHeight);
    const st = Math.max(0, this.vp.scrollTop);
    const maxScroll = Math.max(1, windowPx - vpH);
    const prevSt = Number.isFinite(this._settledScrollTop) ? this._settledScrollTop : st;
    const visible = this.visibleRows();
    const atStart = big ? (this.pageRow === 0n && this.baseRow === 0) : (this.baseRow === 0);
    const maxPage = big ? (this.totalRowsBig > BigInt(this.windowRows) ? this.totalRowsBig - BigInt(this.windowRows) : 0n) : 0n;
    const atEnd = big ? this.pageRow >= maxPage : this.baseRow >= this.maxBase;
    const jumpThreshold = Math.max(vpH * 2, this.rowH * 40);
    const isScrollbarJump = Math.abs(st - prevSt) > jumpThreshold
      || (st <= 1 && !atStart)
      || (st >= maxScroll - 1 && !atEnd);
    if (isScrollbarJump) {
      const frac = Math.max(0, Math.min(1, st / maxScroll));
      const desiredScroll = Math.round(frac * maxScroll);
      const localRow = Math.floor(desiredScroll / this.rowH);
      if (big) {
        const totalSpan = this.totalRowsBig > BigInt(visible) ? this.totalRowsBig - BigInt(visible) : 0n;
        const scaled = BigInt(Math.round(frac * 1_000_000));
        const desiredTop = (totalSpan * scaled) / 1_000_000n;
        let page = desiredTop - BigInt(localRow);
        if (page < 0n) page = 0n;
        if (page > maxPage) page = maxPage;
        this.pageRow = page;
        this.baseRow = 0;
        this.vp.scrollTop = desiredScroll;
        this._settledScrollTop = this.vp.scrollTop;
        this.invalidate();
        return;
      }
      const totalSpan = Math.max(0, this.totalRows - visible);
      const desiredTop = Math.round(frac * totalSpan);
      const newBase = Math.max(0, Math.min(this.maxBase, desiredTop - localRow));
      this.baseRow = newBase;
      this.vp.scrollTop = desiredScroll;
      this._settledScrollTop = this.vp.scrollTop;
      this.invalidate();
      return;
    }
    const lo = windowPx * 0.25, hi = windowPx * 0.75 - vpH;
    if (st > lo && st < hi) { this._settledScrollTop = st; return; }
    const target = Math.max(0, (windowPx - vpH) / 2);
    let delta = Math.round((st - target) / this.rowH);
    if (big) {
      let page = this.pageRow + BigInt(delta);
      if (page < 0n) page = 0n;
      if (page > maxPage) page = maxPage;
      const shift = Number(page - this.pageRow);
      if (!shift) { this._settledScrollTop = st; return; }
      this.pageRow = page;
      this.vp.scrollTop = st - shift * this.rowH;
      this._settledScrollTop = this.vp.scrollTop;
      this.invalidate();
      return;
    }
    const newBase = Math.max(0, Math.min(this.maxBase, this.baseRow + delta));
    delta = newBase - this.baseRow;
    if (!delta) { this._settledScrollTop = st; return; }
    this.baseRow = newBase;
    this.vp.scrollTop = st - delta * this.rowH;
    this._settledScrollTop = this.vp.scrollTop;
    this.invalidate();
  }

  // REG-UI-READ-SELECTION (tests/ui/design-refresh.browser.mjs): on a
  // 320px phone the stp operand and note run past the fixed row. Reuse
  // the painted strings without measuring rows or changing scroll offsets.
  _showInstruction(row, noteShown = false) {
    this.onInstruction?.(row);
    const detail = this.instructionDetail;
    if (!detail) return;
    if (!row || !row._mn || row._mn === '…' || noteShown) {
      if (!detail.hidden) detail.hidden = true;
      return;
    }
    const code = row._mn + (row._ops ? ' ' + row._ops : '');
    const note = row._note || '';
    if (detail.firstElementChild.textContent !== code) detail.firstElementChild.textContent = code;
    if (detail.lastElementChild.textContent !== note) detail.lastElementChild.textContent = note;
    if (detail.hidden) detail.hidden = false;
  }

  _atScrollEnd() {
    // PR #10210 (tests/ui/workbench-boundaries.browser.mjs): at 90% the
    // physical limit can be 1 CSS px short, while at 150% a 0.67px gap
    // still leaves one real scroll step. Ask the browser for scroll progress.
    // Read after pool cleanup to flush layout. A cached timeline can still
    // report the previous listing's 0% until the next frame. At the origin
    // a fresh timeline distinguishes an inactive (fitting) scroller from
    // one with a single physical step left.
    const scrollTop = this.vp.scrollTop;
    if (Number.isFinite(this.vp.scrollTopMax)) return scrollTop >= this.vp.scrollTopMax;
    if (typeof ScrollTimeline === 'function' && this.vp.nodeType === 1) {
      if (!this._scrollTimeline || scrollTop === 0) {
        this._scrollTimeline = new ScrollTimeline({ source: this.vp, axis: 'y' });
      }
      const time = this._scrollTimeline.currentTime;
      if (time === null) return true;
      const percent = time?.value;
      // Converting the timeline to percent can yield 99.99999999999997.
      if (Number.isFinite(percent)) return percent >= 100 - 2 * Number.EPSILON * 100;
    }
    // Older engines without scroll progress expose the painted edges.
    const dpr = globalThis.devicePixelRatio || 1;
    const rows = this.rowsEl.getBoundingClientRect?.();
    const viewport = this.vp.getBoundingClientRect?.();
    return rows && viewport
      ? Math.round(rows.bottom * dpr) <= Math.round(viewport.bottom * dpr)
      : scrollTop + this.vp.clientHeight >= this.windowRows * this.rowH;
  }

  _render() {
    this.frame=0;
    // Read the viewport dimensions together before updating the row pool.
    const rowH=Number.isFinite(this.rowH)&&this.rowH>0?this.rowH:24;
    const rawVpH=Number(this.vp.clientHeight);
    const canvasWidth=this.vp.clientWidth;
    const showBranches=this.mode==='asm' && canvasWidth>=340;
    const vpH=Number.isFinite(rawVpH)&&rawVpH>0?rawVpH:0;
    const rawScrollTop=Number(this.vp.scrollTop);
    const scrollTop=Number.isFinite(rawScrollTop)?Math.max(0,rawScrollTop):0;
    const trackH=this.track?this.track.clientHeight:0;
    const visible=Math.max(1,Math.floor(vpH/rowH));

    if(!this.region||!this.totalRows){
      if (this.rowsEl.style.clipPath) this.rowsEl.style.clipPath = '';
      if(this.branches) this._drawBranches(0, 0);
      this._showInstruction(null);
      if(this.region&&this.isVariableAsm()&&this.variablePending){
        const skeletonCount=Math.max(1,Math.min(24,visible));
        this._selLo=-1; this._selHi=-1;
        this._ensurePool(skeletonCount);
        for(let i=0;i<skeletonCount;i++){
          this._paintBase(this.pool[i],-1,i*rowH,i===0?this.variablePendingAddress:null,null,'…','',null);
        }
        for(let i=skeletonCount;i<this.pool.length;i++) if(this.pool[i].style.display!=='none')this.pool[i].style.display='none';
        return;
      }
      for(const el of this.pool) if(el.style.display!=='none')el.style.display='none';
      return;
    }

    this._selLo=this.selAnchor<0?-1:bigMin(this.selAnchor,this.selFocus); this._selHi=this.selAnchor<0?-1:bigMax(this.selAnchor,this.selFocus);
    const windowRows=Number.isSafeInteger(this.windowRows)?Math.max(0,this.windowRows):0;
    // One past the window is an empty interval, not its last visible row.
    // Allow a whole hex line (four logical words) at the clipped edge.
    const overscan = this.memoryProfile?.overscan ?? OVERSCAN;
    const firstLocal=Math.max(0,Math.min(windowRows,Math.floor(scrollTop/rowH)-overscan));
    const count=Math.min(windowRows-firstLocal,Math.ceil(vpH/rowH)+overscan*2);
    let startRow,endRow;
    if(this._bigRows()){
      startRow=this.pageRow+BigInt(this.baseRow+firstLocal);
      endRow=bigMin(this.totalRowsBig,startRow+BigInt(Math.max(0,count)));
    } else {
      startRow=this.baseRow+firstLocal;
      endRow=Math.min(this.totalRows,startRow+Math.max(0,count));
    }
    const rowCount=Math.max(0,Number(endRow-startRow));
    this._ensurePool(rowCount);
    this._turnPool(startRow,rowCount);
    const frameArch = this.architectureId();
    const frameIsVarAsm = this.isVariableAsm();
    this._compactSlots = canvasWidth < 640;
    this._frameArch = frameArch;
    this._frameIsVarAsm = frameIsVarAsm;
    this._branchBlocks = showBranches ? this._collectBranchBlocks(startRow, endRow, frameArch, frameIsVarAsm) : [];
    try {
      if(frameIsVarAsm) this._renderVariable(startRow,endRow);
      else this._renderFixed(startRow,endRow);
    } finally {
      this._frameArch = null;
      this._frameIsVarAsm = null;
    }
    this._drawBranches(firstLocal, showBranches ? rowCount : 0);
    if (this.instructionDetail) {
      const selected = this.selectedRow;
      const inWindow = this.mode === 'asm' && selected >= startRow && selected < endRow;
      // From 890px (see code-canvas in theme.css) the selected row itself shows
      // its whole explanation, so a second copy below would only repeat it.
      this._paintedRegion = this.region;
      this._notesInRow = this._notesLayout && canvasWidth >= 890;
      this._showInstruction(inWindow ? this.pool[Number(toRowBig(selected) - toRowBig(startRow))] : null, this._notesInRow);
    }
    for(let i=rowCount;i<this.pool.length;i++) if(this.pool[i].style.display!=='none')this.pool[i].style.display='none';

    // REG-ASM-EDGE (tests/ui/workbench-boundaries.browser.mjs): a 684px
    // viewport shows 31 × 22px instructions and 2px of the next. Clip the
    // painted listing at a row boundary even after a partial wheel scroll.
    // Keep the viewport, scroll range and overscan pool at their real sizes.
    const bottom = scrollTop + vpH;
    const finalTop = (windowRows - 1) * rowH;
    let clip = '';
    // PR #10210: read physical scroll progress only after recycling and
    // hiding old rows. On cached switches they can extend the scroll range.
    // Equal integer clientHeight and listing height can still leave one
    // physical pixel of overflow at fractional zoom.
    if (this.mode === 'asm' && vpH >= rowH && windowRows > 0) {
      const edge = Math.min(finalTop, Math.floor(bottom / rowH) * rowH);
      if (edge < bottom && (bottom <= finalTop || !this._atScrollEnd())) {
        clip = `inset(0 0 calc(100% - ${edge}px) 0)`;
      }
    }
    if (this.rowsEl.style.clipPath !== clip) this.rowsEl.style.clipPath = clip;

    const localTop=Math.max(0,this.baseRow+Math.floor(scrollTop/rowH));
    const top=this._bigRows()
      ? rowIdentity(bigMax(0n,bigMin(this.totalRowsBig-1n,this.pageRow+BigInt(localTop))))
      : Math.max(0,Math.min(this.totalRows-1,localTop));
    if(!sameRow(top,this.lastTopRow)){this.lastTopRow=top;this.onTopChange(top,this.rowAddress(top));}
    this._updateScrubber(trackH,visible,top);
  }

  _renderVariable(startRow,endRow) {
    for(let r=startRow,i=0;r<endRow;r++,i++) this._paintVariableRow(this.pool[i],r,(r-this.baseRow)*this.rowH,isJumpEntry(this._branchBlocks,r-this.baseRow));
    if(endRow >= this.totalRows - Math.max(2, OVERSCAN) && this.variableRows.length) this._requestVariableForward();
  }

  _renderFixed(startRow,endRow) {
    if(startRow>=endRow)return;
    const wantAsm=this.wantAsm();
    this._slotComments = wantAsm && this.slotCommentsFor && supportsBeginnerInstructionNotes(this._frameArch)
      ? this.slotCommentsFor(this.rowAddress(startRow), this.rowAddress(this._rowPlus(endRow,-1)) + 4n) : null;
    const big=typeof startRow==='bigint';
    const globalBase=big?this.pageRow+BigInt(this.baseRow):0;
    const firstChunk=big?Number(startRow/BigInt(CHUNK_ROWS)):Math.floor(startRow/CHUNK_ROWS);
    const lastChunk=big?Number((endRow-1n)/BigInt(CHUNK_ROWS)):Math.floor((endRow-1)/CHUNK_ROWS);
    const maxChunk=big?Number((this.totalRowsBig-1n)/BigInt(CHUNK_ROWS)):Math.floor((this.totalRows-1)/CHUNK_ROWS);
    const margin = this.memoryProfile ? 0 : PREFETCH_CHUNKS;
    this.backend.pruneVisibleChunks?.(this.region.id,firstChunk,lastChunk,margin);
    let chunkIdx=-1,entry=null,asmEntry=null;
    for(let r=startRow,i=0;r<endRow;r++,i++){
      const el=this.pool[i],c=big?Number(r/BigInt(CHUNK_ROWS)):Math.floor(r/CHUNK_ROWS);
      if(c!==chunkIdx){
        chunkIdx=c;
        entry=this.backend.peek(this.region.id,c,false);
        asmEntry=wantAsm?this.backend.peek(this.region.id,c,true):null;
        // REG-HEX-TO-ASM and REG-HEX-RECOVERY (tests/audit-9993-backend.test.mjs):
        // a failed hex read must allow the first ASM request. If both
        // modes failed, repaint must not enqueue either one again.
        if(!entry || (wantAsm ? !asmEntry && !entry.error : entry.missingBytes && !entry.hexError)){
          this.backend.request(this.region.id,c,wantAsm,{priority:'visible'});
        }
      }
      const words = this.wordsPerLine || 1;
      const col = words === 1 ? 0 : big ? Number(r % BigInt(words)) : r % words;
      if (el._col !== col && el.dataset) { el._col = col; el.dataset.col = String(col); }
      const local = big ? Number(r - globalBase) : r - this.baseRow;
      this._paintFixedRow(el,r,entry,asmEntry,(local - col) * this.rowH,isJumpEntry(this._branchBlocks,local));
    }
    for(let c=Math.max(0,firstChunk-margin);c<=Math.min(maxChunk,lastChunk+margin);c++){if(c>=firstChunk&&c<=lastChunk)continue;this.backend.request(this.region.id,c,wantAsm,{priority:'prefetch'});}
  }

  _ensurePool(n) {
    // A landscape ASM listing should not retain a portrait hex pool.
    if (this.memoryProfile) while (this.pool.length > n) this.pool.pop().remove();
    if (this.pool.length >= n) return;
    const needed = n - this.pool.length;
    const container = needed > 1 && typeof document.createDocumentFragment === 'function'
      ? document.createDocumentFragment()
      : this.rowsEl;
    while(this.pool.length<n){
      /** @type {HTMLDivElement & { _a?: HTMLSpanElement, _h?: HTMLSpanElement, _m?: HTMLSpanElement, _o?: HTMLSpanElement, _s?: HTMLSpanElement, _n?: HTMLSpanElement, _f?: HTMLElement, _nt?: Text, _bt?: HTMLElement, _row?: number, _addr?: string | null, _hex?: string | null, _mn?: string | null, _ops?: string | null, _ascii?: string | null, _top?: number, _cls?: string, _note?: string | null, _fn?: string | null, _sblk?: string | null, _sblkName?: string | null }} */
      const el=document.createElement('div');el.className='row';
      const a=document.createElement('span');a.className='c-addr';const h=document.createElement('span');h.className='c-hex';const m=document.createElement('span');m.className='c-mn';const o=document.createElement('span');o.className='c-ops';const s=document.createElement('span');s.className='c-ascii';
      const note=document.createElement('span');note.className='c-note';const f=document.createElement('i');f.className='fnname';const bt=document.createElement('i');bt.className='sblkname';const nt=document.createTextNode('');note.append(f,bt,nt);el.append(a,h,m,o,s,note);
      el._a=a;el._h=h;el._m=m;el._o=o;el._s=s;el._n=note;el._f=f;el._nt=nt;el._bt=bt;el._row=-1;el._addr=null;el._hex=null;el._mn=null;el._ops=null;el._ascii=null;el._top=-1;el._cls='';el._note=null;el._fn=null;el._sblk=null;el._sblkName=null;
      container.appendChild(el);this.pool.push(el);
    }
    if (container !== this.rowsEl) this.rowsEl.appendChild(container);
  }

  /**
   * REG-SCROLL-ROWS (tests/ui/scroll-rows.browser.mjs): element i always showed
   * row i of the window, so one step of one row rewrote all of them: 30 rows of
   * six cells to bring in one. A row that stays keeps its element; those that
   * left go to the other end, in the document too, so the order that is read
   * and copied stays the order on the screen. _paintBase compares every field,
   * so a wrong guess here costs time and never shows a wrong row.
   */
  _turnPool(startRow,count) {
    const { pool } = this, shown = pool[0]?._row;
    if (shown == null || shown < 0) return;
    const by = Number(toRowBig(startRow) - toRowBig(shown));
    if (!by || Math.abs(by) >= count || Math.abs(by) >= pool.length || typeof pool[0].after !== 'function') return;
    if (by > 0) {
      const left = pool.splice(0, by);
      pool[pool.length - 1].after(...left);
      pool.push(...left);
    } else {
      const left = pool.splice(by);
      pool[0].before(...left);
      pool.unshift(...left);
    }
  }

  _paintVariableRow(el,row,top,jumpEntry=false) {
    const entry=this.variableRows[row]||null, marker=!entry?this.variableError:null;
    this._paintBase(el,row,top,entry?.address??marker?.address??null,entry?.bytes??marker?.bytes??null,entry?.mnemonic??(marker?'???':''),entry?.opStr??marker?.error??'',null,jumpEntry);
  }

  _paintFixedRow(el,row,entry,asmEntry,top,jumpEntry=false) {
    const width = this._fixedWidth();
    const { idx } = this._rowChunk(row),off=idx*width,avail=entry?.bytes?Math.min(width,entry.bytes.length-off):0;
    const bytes=avail>0?entry.bytes.subarray(off,off+avail):null;
    let mn='',ops='';if(this.mode==='asm'){if(asmEntry?.mn){mn=asmEntry.mn[idx]||'';ops=asmEntry.ops[idx]||'';}else if(entry?.error){mn='???';ops=entry.error;}else mn='…';}
    this._paintBase(el,row,top,this.rowAddress(row),bytes,mn,ops,{idx,asmEntry},jumpEntry);
  }

  _paintBase(el,row,top,address,bytes,mn,ops,fixedCtx,jumpEntry=false) {
    const patch=address!=null&&this.patchFor?this.patchFor(address):null;
    let patchWas='';
    if(patch){if(this.mode==='asm'&&mn&&mn!=='…'&&mn!=='???')patchWas=(lang()==='ja'?'// 元: ':'// was: ')+(mn+(ops?' '+ops:''));if(patch.bytes)bytes=patch.bytes;if(this.mode==='asm'){mn=patch.mn;ops=patch.ops;}fixedCtx=null;}
    if(el.style.display==='none')el.style.display='';if(el._top!==top){el.style.top=top+'px';el._top=top;}el._row=row;
    const addr=address==null?'':addrText(address, this.mode === 'asm' ? 1 : 8);if(el._addr!==addr){el._a.textContent=addr;el._addr=addr;}
    let hex=null,ascii=null;if(bytes?.length){hex=bytesHex(bytes,0,bytes.length,!this.hexJoined);if(this.mode==='hex')ascii=bytesAscii(bytes,0,bytes.length);}
    const isVarAsm=this._frameIsVarAsm!=null?this._frameIsVarAsm:this.isVariableAsm();
    const arch=this._frameArch!=null?this._frameArch:this.architectureId();
    if (this.mode === 'hex' && bytes?.length && el.dataset && this.wordsPerLine > 1) {
      paintByteCells(el, bytes, hex, ascii, this.hexJoined);
    }
    const placeholder=isVarAsm?'··':'·· ·· ·· ··',hexText=hex===null?placeholder:hex;if(el._hex!==hexText){el._h.textContent=hexText;el._hex=hexText;}
    if(this.mode==='hex'){const t=ascii===null?'':ascii;if(el._ascii!==t){el._s.textContent=t;el._ascii=t;}}
    if(this.mode==='asm'){if(el._mn!==mn){el._m.textContent=mn;el._mn=mn;}this._setOps(el,ops,mn);}else if(el._mn!==''){el._m.textContent='';el._mn='';this._setOps(el,'','');}
    const isFnStart=address!=null&&this.symbols.functionCount>0&&this.symbols.isFunctionStart(address);const blk=this.mode==='asm'&&row>=0?this.blockAt(row):null;
    const rawComment=address!=null&&this.commentFor?this.commentFor(address):null;
    const slot = !patch && fixedCtx && this.mode === 'asm' && this._slotComments?.get(String(address));
    const comment = typeof rawComment === 'string' ? rawComment.trim() : '';
    const annotation = slot ? (comment ? comment + ' · ' + slot : slot) : comment;
    // Keep the name itself in view on phones. The selection inspector
    // still receives the complete note and any annotation written by the user.
    const compact = slot && !comment && this._compactSlots ? slot.slice(slot.indexOf(' ') + 1) : null;
    const userComment=(annotation?'// '+annotation:'')+(patchWas?(comment?'  ':'')+patchWas:'');
    const inlineFn=!this._notesLayout&&this.mode==='asm'&&isFnStart?(prettyName(this.symbols.nameAt(address))||''):'';
    if(this._notesLayout&&this.mode==='asm'){
      const fnName=isFnStart?(prettyName(this.symbols.nameAt(address))||''):'';if(el._fn!==fnName){el._f.textContent=fnName?fnName:'';el._fn=fnName;}
      const blkName=blk?.title||'';if(el._sblkName!==blkName){el._bt.textContent=blkName?blkName:'';el._sblkName=blkName;}
      let note = userComment;
      if (!note && !patch && mn && mn !== '…' && mn !== '???') {
        if (fixedCtx) note = this._cachedNoteFor(row, arch, address, mn, ops, fixedCtx);
        else if (isVarAsm) note = variableInstructionNote(arch, this.variableRows[row]?.decoded);
      }
      if (el._note !== note || el._compact !== compact) { el._nt.nodeValue = compact || note; el._note = note; }
    }else if((userComment||inlineFn)&&this.mode==='asm'){
      if(el._fn!==inlineFn){el._f.textContent=inlineFn?inlineFn:'';el._fn=inlineFn;}
      if(el._sblkName!==''){el._bt.textContent='';el._sblkName='';}
      if(el._note!==userComment||el._compact!==compact){el._nt.nodeValue=compact||userComment;el._note=userComment;}
    }else if(el._note!==''||el._fn!==''||el._sblkName!==''){el._nt.nodeValue='';el._note='';el._f.textContent='';el._fn='';el._bt.textContent='';el._sblkName='';}
    let cls='row';if(this.mode==='asm'){const k=mnemonicClass(mn);if(k)cls+=' '+k;if(!mn||mn==='…')cls+=' pending';const cg=instructionCategory(arch,mn);if(cg)cls+=' cat-'+cg;if(isFnStart)cls+=' fnstart';if(jumpEntry)cls+=' jump-entry';if(blk)cls+=' sblk sblk-'+blk.pos+' sblk-lv-'+blk.level;}else if(!bytes?.length)cls+=' pending';
    if(patch)cls+=' patched'+(patch.first?' patched-first':'');
    if(address!=null&&this.bookmarks?.has?.(address))cls+=' bookmarked';
    if((userComment||inlineFn)&&this.mode==='asm')cls+=' has-comment';
    // #10273: the visible text may be compacted. Clear the full note
    // as well when the virtual row is reused for another address.
    if (el._n && el._noteTitle !== el._note) {
      el._n.title = el._note || '';
      el._noteTitle = el._note;
    }
    el._compact = compact;
    if (slot) cls+=' has-slot-comment';
    if(row>=0&&row>=this._selLo&&row<=this._selHi){cls+=' sel';if(sameRow(this._selLo,this._selHi))cls+=' sel-one';else{if(sameRow(row,this._selLo))cls+=' sel-first';if(sameRow(row,this._selHi))cls+=' sel-last';}}if(row>=0&&sameRow(row,this.markedRow))cls+=' hit';if(el._cls!==cls){el.className=cls;el._cls=cls;}
  }

  /*
   * REG-BRANCH-LANES (tests/ui/branch-lanes.test.mjs): the arrows are worked
   * out per block of decoded code and kept with it, never from the rows on
   * screen. layoutBranches() in architecture-presentation.js decides the lane.
   */
  _branchLayout(asm, chunk, arch) {
    const epoch = this._branchEpoch || 0;
    const gen = this.symbols?.gen;
    const had = asm._branchLayout;
    if (had && had.viewer === this && had.epoch === epoch && had.gen === gen && had.arch === arch) return had.layout;
    const width = this.fixedInstructionSize();
    const start = this.region.vmAddr + BigInt(chunk) * BigInt(CHUNK_ROWS) * BigInt(width);
    const jumps = [];
    for (let i = 0; i < asm.mn.length; i++) {
      const address = start + BigInt(i * width);
      const patch = this.patchFor?.(address);
      const jump = this._jumpOf(arch, address, patch ? patch.mn : asm.mn[i], patch ? patch.ops : asm.ops[i]);
      if (!jump) continue;
      const bytes = Number(jump.to - address);
      jumps.push({ from: i, to: jump.leaves || bytes % width ? null : i + bytes / width, down: bytes > 0, always: jump.always });
    }
    const layout = layoutBranches(jumps, CHUNK_ROWS);
    asm._branchLayout = { viewer: this, epoch, gen, arch, layout };
    return layout;
  }
  _jumpOf(arch, address, mn, ops) {
    const kind = mn ? directJumpKind(arch, mn) : '';
    if (!kind) return null;
    const token = String(ops || '').split(',').pop().trim();
    if (!HEX_TARGET_RE.test(token)) return null;
    const to = BigInt(token.replace(/^#/, ''));
    if (to === address) return null;
    const here = this.symbols?.functionStartAt?.(address) ?? null;
    const there = this.symbols?.isFunctionStart?.(to) ? to : this.symbols?.functionStartAt?.(to) ?? null;
    const inside = to >= this.region.vmAddr && to < this.region.vmAddr + this.region.size;
    return { to, always: kind === 'always', leaves: !inside || (there != null && there !== here) };
  }
  /** Variable-width code has no numbered chunks: blocks are 4 KiB of addresses. */
  _variableBranchBlocks(arch) {
    const rows = this.variableRows, epoch = this._branchEpoch || 0, gen = this.symbols?.gen;
    const had = this._variableBlocks;
    if (had && had.rows === rows && had.epoch === epoch && had.gen === gen) return had.blocks;
    const blocks = [];
    let block = null, id = null;
    const close = (end) => {
      if (block) blocks.push({ at: block.at, layout: layoutBranches(block.jumps, end - block.at) });
    };
    for (let i = 0; i < rows.length; i++) {
      const entry = rows[i];
      const next = (entry.address - this.region.vmAddr) >> VARIABLE_BLOCK_BITS;
      if (next !== id) { close(i); block = { at: i, jumps: [] }; id = next; }
      const jump = this._jumpOf(arch, entry.address, entry.mnemonic, entry.opStr);
      if (!jump) continue;
      const row = jump.leaves ? -1 : findVariableRow(rows, jump.to);
      const exact = row >= 0 && rows[row].address === jump.to;
      block.jumps.push({ from: i - block.at, to: exact ? row - block.at : null, down: jump.to > entry.address, always: jump.always });
    }
    close(rows.length);
    this._variableBlocks = { rows, epoch, gen, blocks };
    return blocks;
  }
  /** The blocks whose jumps can reach the rows on screen, counted in window rows. */
  _collectBranchBlocks(startRow, endRow, arch, variable) {
    if (!this.wantAsm() || startRow >= endRow || !directJumpKind(arch, arch === 'x86_64' ? 'jmp' : 'b')) return [];
    if (variable) {
      const from = startRow - this.baseRow - BRANCH_REACH, to = endRow - this.baseRow + BRANCH_REACH;
      const all = this._variableBranchBlocks(arch);
      return all.map(({ at, layout }) => ({ at: at - this.baseRow, layout }))
        .filter((block, i) => block.at <= to && (all[i + 1] ? all[i + 1].at - this.baseRow : Infinity) > from);
    }
    if (typeof this.backend?.peek !== 'function') return [];
    const base = typeof startRow === 'bigint' ? this.pageRow + BigInt(this.baseRow) : this.baseRow;
    const blocks = [];
    for (let c = Math.max(0, this._chunkOf(startRow) - 1), last = this._chunkOf(this._rowPlus(endRow, -1)) + 1; c <= last; c++) {
      const asm = this.backend.peek(this.region.id, c, true);
      if (!asm?.mn || !asm.ops) continue;
      const at = typeof base === 'bigint' ? Number(BigInt(c) * BigInt(CHUNK_ROWS) - base) : c * CHUNK_ROWS - base;
      blocks.push({ at, layout: this._branchLayout(asm, c, arch) });
    }
    return blocks;
  }
  // REG-CODE-BRANCH: the arrows use the same virtual offsets as the row pool.
  // Drawn for whole steps of rows, so an ordinary scroll frame changes nothing.
  _drawBranches(firstLocal, count) {
    if (!count || !this.rowsEl.ownerDocument) {
      if (this.branches && this.branches.style.display !== 'none') this.branches.style.display = 'none';
      this._drawnBranches = null;
      return;
    }
    const blocks = this._branchBlocks || [];
    const from = Math.floor(firstLocal / BRANCH_STEP) * BRANCH_STEP;
    const to = Math.ceil((firstLocal + count) / BRANCH_STEP) * BRANCH_STEP;
    const chosen = this.selectedRow < 0 ? -1
      : Number(toRowBig(this.selectedRow) - toRowBig(this.pageRow) - BigInt(this.baseRow));
    const drawn = this._drawnBranches;
    if (drawn && drawn.from === from && drawn.to === to && drawn.rowH === this.rowH && drawn.rows === this.windowRows && drawn.chosen === chosen
      && drawn.blocks.length === blocks.length
      && blocks.every((block, i) => block.at === drawn.blocks[i].at && block.layout === drawn.blocks[i].layout)) return;
    this._drawnBranches = { from, to, rowH: this.rowH, rows: this.windowRows, chosen, blocks };

    const doc = this.rowsEl.ownerDocument;
    const svg = tag => doc.createElementNS('http://www.w3.org/2000/svg', tag);
    if (!this.branches) {
      this.branches = svg('svg');
      this.branches.setAttribute('class', 'branch-gutter');
      this.branches.setAttribute('aria-hidden', 'true');
      this.rowsEl.appendChild(this.branches);
    }
    // One path each: always taken, taken on a condition, the selected line's.
    const paths = ['', '', ''];
    const rowH = this.rowH;
    const y = row => (Math.max(-.5, Math.min(this.windowRows - .5, row)) - from) * rowH + Math.floor(rowH / 2) + .5;
    const join = (path, x, row, end) => {
      const dir = Math.sign(end - row);
      paths[path] += `M${GUTTER} ${y(row)}H${x + 3}q-3 0 -3 ${3 * dir}V${y(end) - 3 * dir}`;
    };
    const arrive = (path, x, row, dir) => {
      paths[path] += `M${x} ${y(row) - 3 * dir}q0 ${3 * dir} 3 ${3 * dir}H${GUTTER - 1}`;
      // The head stays solid where its line is dashed.
      paths[path === 1 ? 0 : path] += `M${GUTTER - 4} ${y(row) - 3}l3 3-3 3`;
    };
    const stub = (path, row, down) => {
      const dir = down ? 1 : -1, x = GUTTER - 4.5; // between the first lane and the text
      paths[path] += `M${x} ${y(row) - 5 * dir}v${10 * dir}M${x - 3} ${y(row) + 2 * dir}l3 ${3 * dir} 3 ${-3 * dir}`;
    };
    for (const { at, layout } of blocks) {
      for (const line of layout.lines) {
        if (at + line.high < from || at + line.low > to) continue;
        const x = laneX(line.lane), end = at + line.to;
        // Like IDA: a jump that always happens is solid, a conditional one dashed.
        // REG-BRANCH-CONDITION (tests/ui/branch-lanes.test.mjs): the b.ne at the
        // end of a loop was solid because it jumps up, and a b.eq because a b
        // to the same place shares its lane. Each start says it for itself.
        const styleOf = always => always ? 0 : 1;
        const whole = chosen === end;
        let any = whole;
        for (const source of line.from) {
          const on = whole || chosen === at + source;
          any ||= on;
          join(on ? 2 : styleOf(line.sure.has(source)), x, at + source, end);
        }
        arrive(any ? 2 : styleOf(line.always), x, end, line.down ? 1 : -1);
      }
      for (const jump of layout.stubs) {
        const row = at + jump.from;
        if (row < from || row > to) continue;
        const on = chosen === row;
        stub(on ? 2 : 0, row, jump.down);
        if (on && jump.to != null && Math.abs(jump.to - jump.from) <= BRANCH_REACH) {
          // No lane was free. The selected one may still show its way, outside the others.
          join(2, laneX(UP_LANE + 1), row, at + jump.to);
          arrive(2, laneX(UP_LANE + 1), at + jump.to, jump.down ? 1 : -1);
        }
      }
    }
    const layer = this.branches;
    layer.style.display = '';
    layer.style.top = from * rowH + 'px';
    layer.style.height = Math.min(to, this.windowRows) * rowH - from * rowH + 'px';
    paths.forEach((d, i) => {
      let path = layer.children[i];
      if (!path) { path = svg('path'); layer.appendChild(path); }
      if (d !== path.getAttribute('d')) path.setAttribute('d', d);
      // Dashes that fit a row a whole number of times: two starts on one line
      // then fall on each other instead of filling each other's gaps.
      const dash = i === 1 ? `${rowH / (2 * Math.max(1, Math.round(rowH / 6)))}` : '';
      if (path.style.strokeDasharray !== dash) path.style.strokeDasharray = dash;
    });
  }

  /** The lines that jump to this one, nearest first; for the selected line only. */
  jumpsInto(row) {
    const target = toRowBig(row);
    const out = [];
    const local = Number(target - toRowBig(this.pageRow) - BigInt(this.baseRow));
    for (const { at, layout } of this._branchBlocks || []) {
      if (!layout.targets.has(local - at)) continue;
      for (const line of layout.lines) if (at + line.to === local) for (const from of line.from) out.push(at + from - local);
      for (const jump of layout.stubs) if (jump.to != null && at + jump.to === local && layout.targets.has(jump.to)) out.push(at + jump.from - local);
    }
    return [...new Set(out)].sort((a, b) => Math.abs(a) - Math.abs(b) || a - b)
      .map(delta => this.rowAddress(this._rowPlus(row, delta))).filter(address => address != null);
  }

  /**
   * What the pane below the code says about one line: its meaning in words and
   * the address it names. The words do not depend on the 解説 column being on.
   */
  lineFacts(row) {
    const data = this.rowData(row);
    if (!data?.mnemonic || data.address == null) return null;
    const arch = this.architectureId();
    if (this.isVariableAsm()) {
      return { ...data, note: variableInstructionNote(arch, data.decoded),
        target: instructionTarget(arch, { mnemonic: data.mnemonic, operands: data.operands, address: data.address }) };
    }
    const before = toRowBig(row) > 0n ? this.rowData(this._rowPlus(row, -1)) : null;
    const previous = before?.mnemonic ? { mnemonic: before.mnemonic, operands: before.operands || '', address: before.address } : null;
    const facts = { mnemonic: data.mnemonic, operands: data.operands || '', address: data.address, previous, context: this._explainCtx() };
    return { ...data, note: instructionNote(arch, { ...facts, style: this.noteStyle }), target: instructionTarget(arch, facts) };
  }

  _targetLabel(address, name, called) {
    if (name) return prettyName(name) || name;
    let target;
    try { target = BigInt(address); } catch { return ''; }
    const hex = target.toString(16).toUpperCase();
    return (called || (this.symbols?.functionCount > 0 && this.symbols.isFunctionStart(target)) ? 'sub_' : 'loc_') + hex;
  }

  _setOps(el,str,mn='') {
    const isTargetMn=!!mn&&TARGET_MN_RE.test(mn);
    const isJump=isTargetMn&&!/^adrp?$/i.test(mn);
    // The label depends on the known functions, so a row painted before they
    // were found is repainted once their number changes.
    // REG-JUMP-LABEL (#10182): the same row painted "b #0x2000" (loc_2000) and
    // then "bl #0x2000" must become sub_2000, so a call counts as another label.
    const called=isJump&&/^(?:bl|call)/i.test(mn);
    const labels=isJump?(this.symbols?.functionCount||0)*2+Number(called):0;
    if(el._ops===str&&el._opsTarget===isTargetMn&&el._opsLabels===labels){
      if(el._opsHlReg!==this.highlightedReg)this._applyRegHighlightToRow(el,this.highlightedReg);
      return;
    }
    el._ops=str;el._opsTarget=isTargetMn;el._opsLabels=labels;el._opsHlReg=this.highlightedReg;const target=el._o;if(!str){target.textContent='';return;}
    // REG-X86-GOT-LABEL (tests/issue-4183-viewer-hex-navigation.test.mjs):
    // In call [rip + 0x2f1b] the displacement must remain literal. Only
    // link a whole final operand, also excluding the bit index in TBZ.
    const lastOperand = isTargetMn ? str.lastIndexOf(',') + 1 : -1;
    const targetOperand = isTargetMn ? str.slice(lastOperand).trim() : '';
    OPS_TOK_RE.lastIndex=0;let m=OPS_TOK_RE.exec(str);if(!m){target.textContent=str;return;}
    const container=typeof document.createDocumentFragment==='function'?document.createDocumentFragment():target;
    if(container===target)target.textContent='';
    let last=0;
    while(m){
      const idx=m.index;
      if(idx>last)container.appendChild(document.createTextNode(str.slice(last,idx)));
      const s=document.createElement('span');
      if(m[1]){
        const isTarget=idx>=lastOperand&&m[1]===targetOperand&&HEX_TARGET_RE.test(m[1]);
        s.className=isTarget?'tok-imm tok-target':'tok-imm';
        if(isTarget){
          const rawAddr=m[1].startsWith('#')?m[1].slice(1):m[1];
          s.dataset.targetAddr=rawAddr;
          try{const symName=this.symbols?.nameAt?.(BigInt(rawAddr))||'';if(symName)s.title=symName;}catch { recordFallback('viewer:catch_L1035'); }
        }
        // A jump reads as the name of its destination, as in the function list:
        // "bl strlen", "bl sub_275C", "b.eq loc_834". The address stays in the title.
        const label=isTarget&&isJump?this._targetLabel(s.dataset.targetAddr,s.title,called):'';
        if(label){s.classList.add('tok-label');s.title='0x'+addrText(BigInt(s.dataset.targetAddr),1);s.textContent=label;}
        else s.textContent=m[1];
        // Show the target's name next to its address ("adrp x0, #0x10d80 name").
        // It used to be only a hover title, which a touch screen never shows.
        if(!label&&isTarget&&s.title){const n=document.createElement('span');n.className='tok-target-name';n.textContent=' '+s.title;s.appendChild(n);}
      }else{
        const reg=m[2].toLowerCase();
        s.className=this.highlightedReg&&this.highlightedReg===reg?'tok-reg tok-hit':'tok-reg';
        s.dataset.reg=reg;
        s.textContent=m[2];
      }
      container.appendChild(s);
      last=idx+m[0].length;
      if(m[0].length===0)OPS_TOK_RE.lastIndex++;
      m=OPS_TOK_RE.exec(str);
    }
    if(last<str.length)container.appendChild(document.createTextNode(str.slice(last)));
    if(container!==target){target.textContent='';target.appendChild(container);}
  }

  attachScrubber(track,thumb) {
    this._scrubberController?.abort();
    this._scrubberController = typeof AbortController === 'function' ? new AbortController() : null;
    const sigOpts = this._scrubberController ? { signal: this._scrubberController.signal } : undefined;
    this.track=track;this.thumb=thumb;let dragging=false;let activePointerId=null;
    const navigate=(clientY)=>{if(!Number.isFinite(clientY))return;const rect=track.getBoundingClientRect(),thumbH=this._thumbHeight(rect.height),usable=Math.max(1,rect.height-thumbH),y=Math.max(0,Math.min(usable,clientY-rect.top-thumbH/2)),frac=y/usable;if(!Number.isFinite(frac))return;
      if(this.isVariableAsm()&&this.region){const span=this.region.size>0n?this.region.size-1n:0n;const scaled=BigInt(Math.floor(frac*1_000_000));const target=this.region.vmAddr+(span*scaled)/1_000_000n;this.goToAddress(target);}
      else if(this._bigRows()){const visibleBig=BigInt(this.visibleRows());const span=this.totalRowsBig>visibleBig?this.totalRowsBig-visibleBig:0n;const scaled=BigInt(Math.floor(frac*1_000_000));this.goToRow((span*scaled)/1_000_000n,'top');}
      else {const span=Math.max(0,this.totalRows-this.visibleRows());this.goToRow(Math.round(frac*span),'top');}}
    const end=(e)=>{if(e&&activePointerId!=null&&e.pointerId!=null&&e.pointerId!==activePointerId)return;const pid=activePointerId;dragging=false;activePointerId=null;track.classList.remove('dragging');if(pid!=null){try{if(track.hasPointerCapture?.(pid))track.releasePointerCapture(pid);}catch { recordFallback('viewer:catch_L1062'); }}};
    track.addEventListener('pointerdown',(e)=>{if(!this.region)return;if(e.pointerType==='mouse'&&e.button!==0)return;dragging=true;activePointerId=e.pointerId;track.classList.add('dragging');try{track.setPointerCapture?.(e.pointerId);}catch { recordFallback('viewer:catch_L1063'); }navigate(e.clientY);e.preventDefault();},sigOpts);
    track.addEventListener('pointermove',(e)=>{if(!dragging||(activePointerId!=null&&e.pointerId!==activePointerId))return;navigate(e.clientY);e.preventDefault();},sigOpts);
    track.addEventListener('pointerup',end,sigOpts);track.addEventListener('pointercancel',end,sigOpts);track.addEventListener('lostpointercapture',end,sigOpts);
    this._scrubberController?.signal?.addEventListener('abort',()=>end(),{once:true});
  }
  _thumbHeight(trackH, visible = this.visibleRows()) { if(this.isVariableAsm())return Math.max(28,Math.round(trackH*0.08));if(!this.totalRows)return 28;const frac=Math.min(1,visible/this.totalRows);return Math.max(28,Math.round(trackH*frac)); }
  _updateScrubber(measuredTrackH = null, measuredVisible = null, measuredTop = null) {
    if(!this.track||!this.region)return;const trackH=measuredTrackH!=null?measuredTrackH:this.track.clientHeight;if(!trackH)return;
    const visible=measuredVisible!=null?measuredVisible:this.visibleRows();
    const top=measuredTop!=null?measuredTop:this.topRow();
    const thumbH=this._thumbHeight(trackH,visible);let frac=0;
    if(this.isVariableAsm()){const address=this.rowAddress(top)??this.region.vmAddr;frac=BigInt(this.region.size)>0n?Number(((BigInt(address)-BigInt(this.region.vmAddr))*1_000_000n)/BigInt(this.region.size))/1_000_000:0;}
    else if(this.totalRows){if(this._bigRows()){const address=this.rowAddress(top);frac=address!=null&&BigInt(this.region.size)>0n?Number(((BigInt(address)-BigInt(this.region.vmAddr))*1_000_000n)/BigInt(this.region.size))/1_000_000:0;}else{const span=Math.max(1,this.totalRows-visible);frac=Math.max(0,Math.min(1,top/span));}}
    const y=Math.round(Math.max(0,Math.min(1,frac))*Math.max(0,trackH-thumbH)),style=this.thumb.style,h=thumbH+'px',t=y+'px';if(style.height!==h)style.height=h;if(style.top!==t)style.top=t;
  }

  _bindPointer() {
    const LONG_PRESS_MS = 500;
    const MOVE_TOLERANCE = 10;
    const CONTEXT_SUPPRESS_MS = 800;
    let gesture = null;
    let suppressContextUntil = 0;
    let suppressTargetJumpUntil = 0;
    let swallowTrailingClick = false;
    let lastTargetJump = 0;
    let registerPointerUp = false;
    let lastShiftPointerUp = 0;

    const rowFrom = (target) => {
      if (!this.totalRows) return -1;
      const el = target?.closest ? target.closest('.row') : null;
      return !el || el._row == null ? -1 : el._row;
    };
    const clearTimer = () => {
      if (!gesture?.timer) return;
      clearTimeout(gesture.timer);
      gesture.timer = 0;
    };
    const reset = ({ suppressClick = false } = {}) => {
      clearTimer();
      gesture = null;
      if (suppressClick) suppressTargetJumpUntil = Date.now() + 450;
    };
    this._resetPointerGesture = reset;
    const focus = (row) => {
      if (this.rangeMode) this.extendTo(row);
      else this.select(row, false);
    };
    const activate = (row, shiftKey = false) => {
      if (shiftKey || this.rangeMode) this.extendTo(row);
      else {
        // A click/tap on the row that is already selected asks for its detail.
        const again = sameRow(this.selectedRow, row);
        this.select(row, true);
        if (again && typeof this.onReselect === 'function') {
          // A tap's trailing click would land on the new sheet's backdrop and
          // close it at once; swallow it (the mouse path waits it out instead).
          if (this.lastPointerType && this.lastPointerType !== 'mouse') swallowTrailingClick = true;
          this.onReselect(row);
        }
      }
    };
    const toggleRegister = (row, reg) => {
      // #10172: tapping mov's register after stp used to leave patch and
      // bookmark actions on stp. Publish the selection without reopening
      // the detail sheet on the second tap (REG-UI-READ-SELECTION).
      if (row >= 0) this.select(row);
      this.setHighlightedReg(this.highlightedReg === reg ? null : reg);
    };
    const openContext = (row, x, y) => {
      focus(row);
      this.onLongPress(row, x, y);
    };

    const signal = this._listenerController?.signal;
    const passiveOpts = signal ? { passive: true, signal } : { passive: true };
    const plainOpts = signal ? { signal } : undefined;

    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      const clearTrailing = () => { swallowTrailingClick = false; };
      const swallowClick = (e) => {
        if (!swallowTrailingClick) return;
        swallowTrailingClick = false;
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation?.();
      };
      const docOpts = signal ? { capture: true, signal } : { capture: true };
      const docPassiveOpts = signal ? { capture: true, passive: true, signal } : { capture: true, passive: true };
      document.addEventListener('pointerdown', clearTrailing, docPassiveOpts);
      document.addEventListener('click', swallowClick, docOpts);
    }

    this.vp.addEventListener('pointerdown', (e) => {
      registerPointerUp = false;
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      if (e.isPrimary === false) {
        if (gesture) {
          gesture.moved = true;
          clearTimer();
        }
        return;
      }
      const row = rowFrom(e.target);
      if (row < 0) return;
      reset();
      gesture = {
        pointerId: e.pointerId,
        row,
        x: e.clientX,
        y: e.clientY,
        moved: false,
        longFired: false,
        timer: 0,
      };
      gesture.timer = setTimeout(() => {
        if (this.disposed || !gesture || gesture.pointerId !== e.pointerId) return;
        gesture.timer = 0;
        gesture.longFired = true;
        swallowTrailingClick = true;
        suppressContextUntil = Date.now() + CONTEXT_SUPPRESS_MS;
        suppressTargetJumpUntil = Date.now() + 450;
        openContext(gesture.row, gesture.x, gesture.y);
      }, LONG_PRESS_MS);
    }, passiveOpts);

    this.vp.addEventListener('pointermove', (e) => {
      if (!gesture || e.pointerId !== gesture.pointerId) return;
      if (Math.abs(e.clientX - gesture.x) >= MOVE_TOLERANCE ||
          Math.abs(e.clientY - gesture.y) >= MOVE_TOLERANCE) {
        gesture.moved = true;
        suppressTargetJumpUntil = Date.now() + 450;
        clearTimer();
      }
    }, passiveOpts);

    this.vp.addEventListener('pointerup', (e) => {
      this.lastPointerType = e.pointerType || null;
      if (!gesture || e.pointerId !== gesture.pointerId) return;
      const active = gesture;
      clearTimer();
      gesture = null;
      if (active.longFired) {
        suppressContextUntil = Date.now() + CONTEXT_SUPPRESS_MS;
        suppressTargetJumpUntil = Date.now() + 450;
        return;
      }
      if (active.moved ||
          Math.abs(e.clientX - active.x) >= MOVE_TOLERANCE ||
          Math.abs(e.clientY - active.y) >= MOVE_TOLERANCE) {
        suppressTargetJumpUntil = Date.now() + 450;
        return;
      }
      const row = rowFrom(e.target);
      if (row >= 0 && row === active.row) {
        const shift = !!e.shiftKey;
        if (shift) {
          lastShiftPointerUp = Date.now();
          activate(row, true);
          return;
        }
        const regEl = e.target?.closest ? e.target.closest('.tok-reg') : null;
        if (!this.rangeMode && regEl?.dataset?.reg) {
          registerPointerUp = true;
          toggleRegister(row, regEl.dataset.reg);
          return;
        }
        const targetEl = e.target?.closest ? e.target.closest('.tok-target') : null;
        if (!this.rangeMode && targetEl?.dataset?.targetAddr && typeof this.onJumpTarget === 'function') {
          try {
            lastTargetJump = Date.now();
            this.select(row, false);
            this.onJumpTarget(BigInt(targetEl.dataset.targetAddr), row);
            return;
          } catch { recordFallback('viewer:catch_L1196'); }
        }
        activate(row, false);
      }
    }, passiveOpts);

    this.vp.addEventListener('click', (e) => {
      if (gesture?.moved || gesture?.longFired) {
        suppressTargetJumpUntil = Date.now() + 450;
        reset();
        return;
      }
      if (e.shiftKey) {
        if (Date.now() - lastShiftPointerUp >= 80) {
          const row = rowFrom(e.target);
          if (row >= 0) this.extendTo(row);
        }
        return;
      }
      if (this.rangeMode) return;
      const now = Date.now();
      if (now < suppressTargetJumpUntil) return;
      const regEl = e.target?.closest ? e.target.closest('.tok-reg') : null;
      if (regEl?.dataset?.reg) {
        // REG-SELECTION-GESTURE (full-review-track-02.test.mjs): a
        // busy phone delivered click 606 ms after pointerup. Consume the
        // duplicate gesture without blocking keyboard activation.
        if (registerPointerUp && e.detail) { registerPointerUp = false; return; }
        toggleRegister(rowFrom(regEl), regEl.dataset.reg);
        return;
      }
      if (typeof this.onJumpTarget !== 'function' || now - lastTargetJump < 300) return;
      const targetEl = e.target?.closest ? e.target.closest('.tok-target') : null;
      if (!targetEl?.dataset?.targetAddr) return;
      const row = rowFrom(targetEl);
      if (row < 0) return;
      try {
        lastTargetJump = now;
        this.select(row, false);
        this.onJumpTarget(BigInt(targetEl.dataset.targetAddr), row);
      } catch { recordFallback('viewer:catch_L1228'); }
    }, plainOpts);

    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      this._onDocKeyDown = (e) => {
        if (e.key !== 'Escape' || !this.highlightedReg || e.defaultPrevented) return;
        if (document.querySelector('.sheet:not(.parked), .menu, .dialog, .hex-popover:not([data-open="false"]), .hex-drawer:not([data-open="false"]), .hex-modal:not([data-open="false"])')) return;
        e.preventDefault();
        this.clearHighlightedReg();
      };
      document.addEventListener('keydown', this._onDocKeyDown);
    }

    this.vp.addEventListener('pointercancel', () => {
      suppressTargetJumpUntil = Date.now() + 450;
      reset();
    }, plainOpts);
    this.vp.addEventListener('pointerleave', (e) => {
      if (!gesture || (e?.pointerId != null && e.pointerId !== gesture.pointerId)) return;
      clearTimer();
    }, passiveOpts);
    const outsideTarget = typeof window !== 'undefined' && typeof window.addEventListener === 'function'
      ? window
      : (typeof document !== 'undefined' && typeof document.addEventListener === 'function' ? document : null);
    if (outsideTarget) {
      const onOutsideEnd = (e) => {
        if (!gesture || (e?.pointerId != null && e.pointerId !== gesture.pointerId)) return;
        reset({ suppressClick: gesture.moved || gesture.longFired });
      };
      outsideTarget.addEventListener('pointerup', onOutsideEnd, passiveOpts);
      outsideTarget.addEventListener('pointercancel', onOutsideEnd, passiveOpts);
    }
    // ダブルクリック: 分岐・呼び出し先のある行なら、その行き先へ移動する。
    // 書き換え（行内エディタ）はメニュー・A キー・「書き換え」ボタンから。
    this.vp.addEventListener('dblclick', (e) => {
      if (this.mode !== 'asm' || this.rangeMode || typeof this.onJumpTarget !== 'function') return;
      if (this.lastPointerType && this.lastPointerType !== 'mouse' && this.lastPointerType !== 'pen') return;
      if (e.target?.closest?.('.inline-patch, .inline-patch-hint')) return;
      // The first click already followed a target token: this row is the destination.
      if (Date.now() - lastTargetJump < 600) return; // clock-ok: double-click debounce after a target jump (UI only)
      const row = rowFrom(e.target);
      if (row < 0) return;
      const selector = '.tok-target[data-target-addr]';
      let targetEl = e.target?.closest?.(selector);
      if (!targetEl) {
        // A click elsewhere on the row is unambiguous only for a single target.
        const targets = e.target?.closest?.('.row')?.querySelectorAll?.(selector);
        if (targets?.length !== 1) return;
        targetEl = targets[0];
      }
      if (!targetEl?.dataset?.targetAddr) return;
      let target;
      try { target = BigInt(targetEl.dataset.targetAddr); } catch { return; }
      e.preventDefault();
      lastTargetJump = Date.now(); // clock-ok: double-click debounce stamp (UI only)
      this.onFollowRow?.(row);
      this.select(row, false);
      this.onJumpTarget(target, row);
    }, plainOpts);
    this.vp.addEventListener('contextmenu', (e) => {
      const row = rowFrom(e.target);
      if (row < 0) return;
      e.preventDefault();
      if (Date.now() < suppressContextUntil) return;
      reset();
      openContext(row, e.clientX, e.clientY);
    }, plainOpts);
  }

  chunkArrived(regionId,chunk) {
    if(!this.region||regionId!==this.region.id||this.isVariableAsm())return;
    const asm = this.backend?.peek?.(regionId, chunk, true);
    let crossChunkAffectsVisible = false;
    if (asm && this.wantAsm()) {
      const prevSize = this._regionBranchTargets ? this._regionBranchTargets.size : 0;
      const targets = this._asmBranchTargets(asm);
      if (targets && targets.size && this._regionBranchTargets && this._regionBranchTargets.size > prevSize && this.showNotes) {
        const top = this.topRow();
        const loAddr = this.rowAddress(top);
        const hiAddr = this.rowAddress(this._rowPlus(top, this.visibleRows()));
        if (loAddr != null && hiAddr != null) {
          for (const key of targets) {
            const addr = BigInt(key);
            if (addr >= loAddr && addr <= hiAddr) { crossChunkAffectsVisible = true; break; }
          }
        }
      }
    }
    const top=this.topRow();
    const first=this._chunkOf(top)-1,last=this._chunkOf(this._rowPlus(top,this.visibleRows()))+1;
    if(crossChunkAffectsVisible) {
      for (const el of this.pool) el._note = null;
      this._noteEpoch = (this._noteEpoch || 0) + 1;
      this.invalidate();
    } else if(chunk>=first&&chunk<=last) {
      this.invalidate();
    }
  }

  dispose() {
    this.sizeObserver?.disconnect();
    if(this.disposed)return;
    this.disposed=true;
    if (this.memoryProfile) {
      this.releaseTransientRows();
      this.variableRows = Object.freeze([]);
    }
    this.variableNavigation++;this._abortVariableNavigation('viewer-disposed');this.variablePending=false;this.variablePendingAddress=null;this.variableIndex.dispose();clearTimeout(this.idleTimer);if(this.frame)cancelAnimationFrame(this.frame);this.frame=0;this._resetPointerGesture?.();this._resetPointerGesture=null;this._scrubberController?.abort();this._scrubberController=null;this._listenerController?.abort();if(this._onDocKeyDown&&typeof document!=='undefined'&&typeof document.removeEventListener==='function'){document.removeEventListener('keydown',this._onDocKeyDown);this._onDocKeyDown=null;}this.__disposeDragReturnGuard?.();this.vp.removeEventListener('scroll',this._onScroll);
  }
}
