// @ts-check
// REG-3D-LEADS (tests/ui/graphics-leads.test.mjs): the engine had five 3D
// classifiers, and no screen showed what they found or whether they had run.
import { Sheet, el, list, tapRow, noteBox, para, button, disclosure } from '../../ui.js';
import { pick } from '../../i18n.js';
import { addrHex } from '../../format.js';
import { prettyName } from '../../rtti.js';
import { regionContainingAddress } from '../../binary/region-lookup.js';
import { GRAPHICS_GROUPS, knownGraphics, runGraphics } from '../../analysis/auto-graphics-report.js';
import { COVERAGE_LABELS } from '../auto-report-view.js';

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
const label = (table, key) => Object.hasOwn(table, key) ? pick(...table[key]) : String(key);
const groupLabel = field => label(GROUP_LABELS, field);
const familyLabel = value => FAMILY_LABELS[value] ?? pick('特定の API に限らない名前', 'Not tied to one API');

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

/** Matched name, where it was read, its kind and who refers to it. */
export function graphicsEvidence(hit, place = 'other') {
  const callers = Array.isArray(hit.callers) ? hit.callers : [];
  const symbol = hit.source === 'symbol';
  const n = callers.length;
  // An empty list is an answer only if the index behind it was complete.
  const references = n
    ? hit.xrefsComplete
      ? symbol ? pick(`呼び出し元 ${n} 件（すべて）`, `${n} caller${n === 1 ? '' : 's'} (complete)`)
        : pick(`参照元 ${n} 件（すべて）`, `${n} reference${n === 1 ? '' : 's'} (complete)`)
      : symbol ? pick(`呼び出し元 ${n} 件（ほかにもある可能性）`, `${n} caller${n === 1 ? '' : 's'} (there may be more)`)
        : pick(`参照元 ${n} 件（ほかにもある可能性）`, `${n} reference${n === 1 ? '' : 's'} (there may be more)`)
    : hit.xrefsComplete
      ? symbol ? pick('直接の呼び出し元なし', 'No direct callers') : pick('コードからの直接の参照なし', 'No direct code references')
      : pick('参照元は未確認', 'References not checked');
  const at = hit.addr == null ? '' : ' ' + addrHex(hit.addr);
  return {
    name:prettyName(hit.name) || hit.name,
    kind:`${label(KIND_LABELS, hit.kind)} · ${familyLabel(hit.api ?? hit.engine)}`,
    source:(!symbol ? pick('文字列', 'String') : place === 'import' ? pick('外部 API のシンボル名', 'Imported symbol')
      : pick('シンボル名', 'Symbol')) + at,
    references, callers,
  };
}

/** Count for a group: a group cut at its limit says so. */
export const graphicsCount = group => group.limited
  ? pick(`${group.total} 件以上`, `${group.total}+`) : pick(`${group.total} 件`, String(group.total));

function gapText(gaps) {
  const names = gaps.map(gap => Object.hasOwn(COVERAGE_LABELS, gap) ? pick(...COVERAGE_LABELS[gap]) : '').filter(Boolean);
  return pick(`調べた範囲は一部です。${names.length ? `未完了: ${names.join('、')}。` : ''}ほかにも候補があるかもしれません。`,
    `Partial scan.${names.length ? ` Incomplete: ${names.join(', ')}.` : ''} There may be more leads.`);
}

function candidateRows(app, hit, open) {
  const place = hit.source === 'symbol' ? placeOf(app, hit.addr) : 'other';
  const evidence = graphicsEvidence(hit, place), rows = list();
  rows.classList.add('graphics-lead');
  const head = el('li', 'graphics-lead-head');
  const main = el('div');
  main.append(el('span', 'mono', evidence.name));
  // The engine matched the recorded spelling, not the demangled one.
  if (evidence.name !== hit.name) main.append(el('span', 'sub mono', pick('一致した名前 ', 'Matched ') + hit.name));
  main.append(el('span', 'sub', evidence.kind), el('span', 'sub', evidence.source), el('span', 'sub', evidence.references));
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
      sub:(hit.source === 'symbol' ? pick('呼び出し位置 ', 'Call at ') : pick('参照位置 ', 'Reference at ')) + addrHex(site),
    }));
  }
  return rows;
}

/** Everything below the status line, from a result of knownGraphics / runGraphics. */
export function renderGraphics(host, app, { groups, gaps }, open) {
  host.replaceChildren();
  const total = GRAPHICS_GROUPS.reduce((sum, { field }) => sum + groups[field].total, 0);
  if (gaps.length) host.append(noteBox(gapText(gaps)));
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
        if (group.limited) body.append(para(pick(`参照元のあるものを優先して ${group.total} 件だけ表示しています。`,
          `Showing ${group.total}, referenced ones first.`)));
        const append = start => {
          for (const hit of group.matches.slice(start, start + PAGE)) body.append(candidateRows(app, hit, open));
          const rest = group.matches.length - start - PAGE;
          if (rest <= 0) return;
          const more = button(pick(`続きを表示（あと ${rest} 件）`, `Show more (${rest})`), 'chip', () => { more.remove(); append(start + PAGE); });
          body.append(more);
        };
        append(0);
      },
    });
    section.dataset.group = field;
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
  sheet.body.append(noteBox(pick(
    '名前や文字列が一致しただけの候補です。その働きをするとは限りません。コードを開いて確かめてください。名前が残っていない処理は出ません。',
    'These are name and string matches only. They do not prove what the code does, so open the code to check. Code without names is not listed.')), host);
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
