// @ts-check
// REG-3D-LEADS (tests/ui/graphics-leads.test.mjs): the engine had five 3D
// classifiers, and no screen showed what they found or whether they had run.
import { Sheet, el, list, tapRow, para, button, disclosure } from '../../ui.js';
import { pick } from '../../i18n.js';
import { addrHex } from '../../format.js';
import { prettyName } from '../../rtti.js';
import { regionContainingAddress } from '../../binary/region-lookup.js';
import { libraryInfoAt, isFoldable } from '../../analysis/library-code.js';
import { GRAPHICS_GROUPS, knownGraphics, runGraphics } from '../../analysis/auto-graphics-report.js';
import { COVERAGE_LABELS } from '../auto-report-view.js';
import { noteButton } from '../primitives.js';

const PAGE = 20;

/** @type {Record<string, [string, string]>} */
const GROUP_LABELS = {
  depthState:['深度の設定', 'Depth state'],
  boneCoords:['ボーン・骨格', 'Bones and skeletons'],
  visibility:['見える・見えないの判定', 'Visibility and occlusion'],
  viewProj:['カメラと画面座標の変換', 'View and projection'],
  aimAssist:['照準の補助', 'Aim assist'],
};
/** @type {Record<string, [string, string]>} */
const KIND_LABELS = {
  depthEnable:['深度テストの切り替え', 'Depth test on/off'], depthWrite:['深度の書き込み', 'Depth writes'],
  depthFunc:['深度の比べ方', 'Depth comparison'], depthStateBind:['深度設定の適用', 'Depth state binding'],
  boneTransform:['ボーンの位置と向き', 'Bone transform'], boneMatrix:['ボーン行列', 'Bone matrix'],
  skeletonRef:['骨格', 'Skeleton'], skinning:['スキニング', 'Skinning'],
  occlusionQuery:['遮蔽の問い合わせ', 'Occlusion query'], frustumCull:['視野の外を省く処理', 'Frustum culling'],
  lineOfSight:['視線の判定', 'Line of sight'], visibilityState:['表示状態', 'Visibility state'],
  worldToScreen:['3D 座標から画面座標', 'World to screen'], viewMatrix:['ビュー行列', 'View matrix'],
  projectionMatrix:['射影行列', 'Projection matrix'], viewProjMatrix:['ビュー射影行列', 'View-projection matrix'],
  aimAssistCore:['照準の補助', 'Aim assist'], aimMagnetism:['照準の吸い付き', 'Aim magnetism'],
  aimFriction:['照準の減速', 'Aim slowdown'], aimGeometry:['照準の補助の範囲', 'Aim assist range'],
};
/** @type {Record<string, string>} */
const FAMILY_LABELS = { d3d:'Direct3D', gl:'OpenGL', metal:'Metal', vulkan:'Vulkan', unity:'Unity', unreal:'Unreal Engine',
  raylib:'raylib', directx:'DirectX', glm:'GLM' };
// REG-3D-LABEL (tests/ui/graphics-leads.test.mjs): a newer report can
// include unknown categories. Never render internal keys or inherited methods.
const label = (table, key) => Object.hasOwn(table, key) ? pick(...table[key]) : pick('分類未確認', 'Unclassified');
const groupLabel = field => label(GROUP_LABELS, field);
const familyLabel = value => Object.hasOwn(FAMILY_LABELS, value) ? FAMILY_LABELS[value] : pick('特定の API に限らない名前', 'Not tied to one API');

// An imported API has two entries, its stub and the pointer the stub reads.
// Without the place, the second one looked like an unused duplicate.
const IMPORT_SECTION = /^(?:__stubs|__objc_stubs|__auth_stubs|__got|__auth_got|__la_symbol_ptr|__nl_symbol_ptr|\.plt(?:\..*)?|\.got(?:\..*)?|\.idata)$/i;
/** @returns {'import' | 'function' | 'other'} */
function placeOf(app, addr) {
  if (addr == null) return 'other';
  const region = regionContainingAddress(app.store?.get?.('regions') || [], BigInt(addr));
  const kind = app.symbols?.exact?.(BigInt(addr))?.kind;
  if (kind === 1 || kind === 2 || IMPORT_SECTION.test(String(region?.section || region?.name || '').trim())) return 'import';
  return region?.exec && app.symbols?.isFunctionStart?.(BigInt(addr)) ? 'function' : 'other';
}

// Bundled code that is not the game. Engines and graphics libraries are not
// here: their matrix code is what the reader looks for.
const SDK_KINDS = new Set(['ads', 'analytics', 'marketing', 'support', 'purchase']);
function sdkAt(app, addr) {
  const info = addr == null ? null : libraryInfoAt(app, addr);
  return info && isFoldable(info) && SDK_KINDS.has(info.kind) ? info.vendor : null;
}
/** The SDKs that a lead belongs to: it is their function, or only their functions use it. */
export function sdkOf(app, hit) {
  if (hit.role === 'function') return sdkAt(app, hit.addr);
  if (!hit.xrefsComplete || !hit.callers?.length) return null;
  const vendors = hit.callers.map(caller => sdkAt(app, caller.addr));
  return vendors.every(Boolean) ? [...new Set(vendors)].join(pick('、', ', ')) : null;
}

/** @type {Record<string, [string, string]>} */
const SECTION_LABELS = {
  code:['関数と API', 'Functions and APIs'],
  text:['コードが使う文字列', 'Strings used by code'],
  shader:['シェーダーのソース', 'Shader source'],
  sdk:['広告・計測などの SDK の中', 'Inside ad and analytics SDKs'],
  unused:['コードから直接の参照がない文字列', 'Strings without a direct code reference'],
};
const SECTIONS = Object.keys(SECTION_LABELS);
/**
 * REG-3D-SHADER-TEXT (tests/ui/graphics-leads.test.mjs): 16 of the 20 camera
 * rows of a 2D game were texts, and they hid its functions. The engine says what
 * each lead is (`role`); here each kind gets its own heading.
 */
export function graphicsSection(hit, sdk = null) {
  if (sdk) return 'sdk';
  if (hit.role === 'shader') return 'shader';
  if (hit.source !== 'string') return 'code';
  return hit.xrefsComplete && !hit.callers?.length ? 'unused' : 'text';
}

const EXCERPT = 120;
// The string list shows control characters as `\n` and `\t`.
const readable = text => text.replace(/(?:\\r)?\\n|\\r/g, '\n').replace(/\\t/g, '\t');
/** One line of a long text: for a shader, the line that places the vertex. */
export function graphicsExcerpt(text) {
  if (text.length <= EXCERPT) return text;
  const full = readable(text), position = /gl_Position\s*=[^;]*;/.exec(full);
  const line = (position ? position[0] : full).replace(/\s+/g, ' ').trim();
  return line.length > EXCERPT ? line.slice(0, EXCERPT) + '…' : line;
}

/** Matched name, where it was read, its kind and who refers to it. */
export function graphicsEvidence(hit, place = 'other') {
  const callers = Array.isArray(hit.callers) ? hit.callers : [];
  const symbol = hit.source === 'symbol';
  const n = callers.length;
  // REG-3D-ONE-API: a read of the pointer slot or of the name is no call.
  const calls = symbol && callers.every(caller => !caller.via || caller.via === 'call');
  // An empty list is an answer only if the index behind it was complete.
  const references = n
    ? hit.xrefsComplete
      ? calls ? pick(`呼び出し元 ${n} 件（すべて）`, `${n} caller${n === 1 ? '' : 's'} (complete)`)
        : pick(`参照元 ${n} 件（すべて）`, `${n} reference${n === 1 ? '' : 's'} (complete)`)
      : calls ? pick(`呼び出し元 ${n} 件（ほかにもある可能性）`, `${n} caller${n === 1 ? '' : 's'} (there may be more)`)
        : pick(`参照元 ${n} 件（ほかにもある可能性）`, `${n} reference${n === 1 ? '' : 's'} (there may be more)`)
    : hit.xrefsComplete
      ? symbol ? pick('直接の呼び出し元なし', 'No direct callers') + (/^[-+]\[/.test(hit.name) ? pick('（セレクター経由の呼び出しは含みません）', ' (calls by selector are not included)') : '') : pick('コードからの直接の参照なし', 'No direct code references')
      : pick('参照元は未確認', 'References not checked');
  const at = hit.addr == null ? '' : ' ' + addrHex(hit.addr);
  // REG-3D-ONE-API: the other entries of the same API, such as its pointer slot.
  const also = Array.isArray(hit.also) ? hit.also : [];
  const rest = also.length - 3;
  const places = also.slice(0, 3).map(entry => (entry.source === 'string' ? pick('文字列 ', 'string ') : '') + (entry.addr == null ? '?' : addrHex(entry.addr)));
  return {
    name:hit.role === 'shader' ? graphicsExcerpt(hit.name) : prettyName(hit.name) || hit.name,
    kind:`${label(KIND_LABELS, hit.kind)} · ${familyLabel(hit.api ?? hit.engine)}`,
    also:places.length ? pick(`同じ名前の場所 ${places.join('、')}${rest > 0 ? ` ほか ${rest} 件` : ''}`,
      `Same name at ${places.join(', ')}${rest > 0 ? ` and ${rest} more` : ''}`) : '',
    source:(hit.role === 'shader' ? pick(`シェーダーのソース（${hit.name.length} 文字）`, `Shader source (${hit.name.length} characters)`)
      : !symbol ? pick('文字列', 'String') : hit.role === 'function' ? pick('関数', 'Function')
      : hit.name.includes('objc_msgSend$') ? pick('Objective-C のメソッド呼び出し', 'Objective-C method call') : place === 'import' ? pick('外部 API のシンボル名', 'Imported symbol')
      : pick('シンボル名', 'Symbol')) + at,
    references, callers,
  };
}

/** Count for a group: a group cut at its limit says so. */
export const graphicsCount = group => group.limited
  ? pick(`${group.total} 件以上`, `${group.total}+`) : pick(`${group.total} 件`, String(group.total));

/** One short sentence; the rest of the caveat is behind the button after it. */
function shortNote(words, more) {
  const line = el('p', 'rs-foot graphics-note', words);
  line.append(noteButton(more));
  return line;
}

function gapNote(gaps) {
  const names = gaps.map(gap => Object.hasOwn(COVERAGE_LABELS, gap) ? pick(...COVERAGE_LABELS[gap]) : '').filter(Boolean);
  return shortNote(pick('調べた範囲は一部です。', 'Partial scan.'), [
    pick('ほかにも候補があるかもしれません。', 'There may be more leads.'),
    names.length ? pick(`未完了: ${names.join('、')}`, `Incomplete: ${names.join(', ')}`) : '']);
}

/** @type {Record<string, [string, string]>} */
const SITE_LABELS = { call:['呼び出し位置 ', 'Call at '], reference:['参照位置 ', 'Reference at '],
  pointer:['ポインターの読み取り位置 ', 'Pointer read at '], text:['名前の参照位置 ', 'Name used at '] };

function candidateRows(app, hit, open, sdk = null) {
  const place = hit.role === 'import' ? 'import' : hit.source === 'symbol' ? placeOf(app, hit.addr) : 'other';
  const evidence = graphicsEvidence(hit, place), rows = list();
  rows.classList.add('graphics-lead');
  const head = el('li', 'graphics-lead-head');
  const main = el('div');
  main.append(el('span', 'mono', evidence.name));
  // The engine matched the recorded spelling, not the demangled one.
  if (hit.role !== 'shader' && evidence.name !== hit.name) main.append(el('span', 'sub mono', pick('一致した名前 ', 'Matched ') + hit.name));
  main.append(el('span', 'sub', evidence.kind), el('span', 'sub', evidence.source), el('span', 'sub', evidence.references));
  if (evidence.also) main.append(el('span', 'sub', evidence.also));
  if (sdk) main.append(el('span', 'sub', 'SDK: ' + sdk));
  if (hit.role === 'shader') main.append(fullText(hit.name));
  head.append(main);
  rows.append(head);
  if (place === 'function') {
    rows.append(tapRow(pick('この関数のコードを開く', 'Open this function'), { sub:addrHex(hit.addr), right:'›', onTap:() => open(hit.addr) }));
  }
  for (const caller of evidence.callers) {
    const site = caller.site ?? caller.addr;
    if (site == null) continue;
    const name = caller.addr == null ? pick('不明な関数', 'Unknown function')
      : prettyName(app.symbols?.nameAt?.(caller.addr) || caller.name) || 'sub_' + BigInt(caller.addr).toString(16).toUpperCase();
    rows.append(tapRow(name, {
      mono:true, right:'›', onTap:() => open(site),
      sub:pick(...SITE_LABELS[caller.via ?? (hit.source === 'symbol' ? 'call' : 'reference')]) + addrHex(site),
    }));
  }
  return rows;
}

function fullText(text) {
  const more = button(pick('ソースの全文を表示', 'Show the full source'), 'chip', () => {
    const open = more.nextElementSibling;
    if (open) open.remove();
    else more.after(el('pre', 'mono graphics-source', readable(text).trim()));
    more.setAttribute('aria-expanded', String(!open));
  });
  more.setAttribute('aria-expanded', 'false');
  return more;
}

/** The leads of one group by section, with the texts no code reads last. */
function appendLeads(body, app, matches, open) {
  const rows = matches.map(hit => { const sdk = sdkOf(app, hit); return { hit, sdk, section:graphicsSection(hit, sdk) }; });
  const count = section => rows.filter(row => row.section === section).length;
  const queue = SECTIONS.flatMap(section => rows.filter(row => row.section === section));
  const unused = count('unused');
  const append = (start, end) => {
    for (let i = start; i < Math.min(start + PAGE, end); ++i) {
      const { hit, sdk, section } = queue[i];
      if (section !== queue[i - 1]?.section) body.append(el('h4', 'graphics-section', label(SECTION_LABELS, section) + pick(`（${count(section)}）`, ` (${count(section)})`)));
      body.append(candidateRows(app, hit, open, sdk));
    }
    if (start + PAGE < end) {
      const more = button(pick(`続きを表示（あと ${end - start - PAGE} 件）`, `Show more (${end - start - PAGE})`), 'chip', () => { more.remove(); append(start + PAGE, end); });
      body.append(more);
    } else if (end < queue.length) {
      const more = button(pick(`コードから直接の参照がない文字列も表示（${unused} 件）`, `Show strings without a direct code reference (${unused})`), 'chip', () => { more.remove(); append(end, queue.length); });
      body.append(more);
    }
  };
  append(0, queue.length - unused || queue.length);
}

/** Everything below the status line, from a result of knownGraphics / runGraphics. */
export function renderGraphics(host, app, { groups, gaps }, open) {
  host.replaceChildren();
  const total = GRAPHICS_GROUPS.reduce((sum, { field }) => sum + groups[field].total, 0);
  if (gaps.length) host.append(gapNote(gaps));
  if (!total) {
    // openmw is a 3D game and has no match: absence of a name is not absence of 3D.
    host.append(para((gaps.length ? pick('調べた範囲では見つかりませんでした。', 'Nothing found in the scanned part.')
      : pick('該当する名前や文字列は見つかりませんでした。', 'No matching names or strings were found.'))
      + pick('3D の処理がないという意味ではありません。', ' This does not mean there is no 3D code.')));
  }
  let opened = false;
  for (const { field } of GRAPHICS_GROUPS) {
    const group = groups[field];
    const section = disclosure(groupLabel(field) + pick(`（${graphicsCount(group)}）`, ` (${graphicsCount(group)})`), {
      open:!opened && group.total > 0,
      build:body => {
        if (!group.total) {
          body.append(para(gaps.length ? pick('調べた範囲では見つかりませんでした。', 'Nothing found in the scanned part.') : pick('見つかりませんでした。', 'Nothing found.')));
          return;
        }
        if (group.limited) body.append(para(pick(`関数と、参照元のあるものを優先して ${group.total} 件だけ表示しています。`,
          `Showing ${group.total}, functions and referenced ones first.`)));
        appendLeads(body, app, group.matches, open);
      },
    });
    section.dataset.group = field;
    if (!group.total) section.classList.add('is-empty');
    opened ||= group.total > 0;
    host.append(section);
  }
}

export function showGraphicsLeads(app) {
  const controller = new AbortController(), { signal } = controller;
  const sheet = new Sheet(pick('3D 関連の候補', '3D leads'), { onClose:() => {
    controller.abort('graphics-leads-closed');
    unsubscribe?.();
    document.removeEventListener('hex:auto-report-updated', refresh);
  } });
  const file = app.store.get('file'), epoch = app.backend?.gen, slice = app.sliceIndex;
  const current = () => !signal.aborted && app.store.get('file') === file && app.backend?.gen === epoch && app.sliceIndex === slice;
  const host = el('div', 'graphics-leads');
  host.setAttribute('aria-live', 'polite');
  sheet.body.append(shortNote(pick('関数名・外部 API 名・文字列を手がかりにした候補です。', 'These leads come from function names, imported API names and strings.'), [
    pick('描画処理かどうかは未確認です。コードを開いて確かめてください。', 'Their graphics role is unverified, so open the code to check.'),
    pick('名前のない関数も参照元として表示されます。', 'Unnamed functions can appear as callers or references.')]), host);
  const open = address => {
    if (!current()) return;
    sheet.close();
    app.goToAddress(address, { announce:true });
  };
  let running = false, shown = null, waiting = null;
  function refresh() {
    if (!current() || running) return;
    const known = knownGraphics(app);
    if (known) {
      if (!sameGroups(known, shown)) renderGraphics(host, app, shown = known, open);
      return;
    }
    if (shown) return;
    // Do not start a second scan beside the automatic one; its result comes here.
    const staged = app.getAutoAnalysisState?.()?.staged;
    const automatic = staged?.status === 'running' || staged?.overviewRunning === true;
    // Progress arrives many times a second: keep the button and its focus.
    if (waiting === automatic) return;
    waiting = automatic;
    if (automatic) host.replaceChildren(para(pick('まだ調べていません。自動分析が終わると、ここに結果が出ます。',
      'Not checked yet. Results appear here when the automatic analysis finishes.')));
    else host.replaceChildren(para(pick('まだ調べていません。', 'Not checked yet.')), button(pick('調べる', 'Check now'), 'btn-primary', run));
  }
  async function run() {
    if (running || !current()) return;
    running = true;
    host.replaceChildren(para(pick('名前と文字列を調べています…', 'Checking names and strings…')));
    try {
      const result = await runGraphics(app, { signal });
      running = false;
      if (current()) renderGraphics(host, app, shown = result, open);
    } catch (error) {
      running = false;
      if (!current() || error?.name === 'AbortError') return;
      host.replaceChildren(para(error?.code === 'AUTO_WASM_REQUIRED'
        ? pick('必要な WASM 処理を実行できませんでした。ページを再読み込みしてください。', 'A required WASM operation failed. Reload the page and try again.')
        : pick('調べられませんでした。もう一度お試しください。', 'The check failed. Try again.')),
      button(pick('再試行', 'Retry'), 'btn-primary', run));
    }
  }
  document.addEventListener('hex:auto-report-updated', refresh);
  const unsubscribe = app.subscribeAutoAnalysis?.(refresh);
  refresh();
  return sheet;
}

// knownGraphics() builds a new wrapper for the same report each time. Redrawing
// it would close the groups the reader has opened.
const sameGroups = (a, b) => Boolean(b) && a.gaps.join() === b.gaps.join()
  && GRAPHICS_GROUPS.every(({ field }) => a.groups[field] === b.groups[field]);
