import { capturePanelBinary } from './binary-snapshot.js';
import { cxxVirtualCount } from '../../class-methods.js';
import { prettyName } from '../../rtti.js';
import { COVERAGE_LABELS, coverageReason, groupReportRows, reportPreset, reportSections, serverDecisionNote, savedPlace, storedValueNote, structuralReason, supportingGapNotes } from '../auto-report-view.js';
import { Sheet, el, list, groupRow, tapRow, para, toast } from '../../ui.js';
import { addrHex, clipAround, evidenceExcerpt } from '../../format.js';
import { goalLabel } from '../../goals.js';
import { recordPinpointEvidence } from '../../analysis/pinpoint-evidence-store.js';
import { VERDICT } from '../../evidence.js';
import { investigationServiceFor } from '../../analysis/investigation-service.js';
import { closureName } from '../../analysis/cxx/auto-rtti-wasm.js';
import { pick } from '../../i18n.js';
import { noteButton, reasonText, statusNotice, statusCodeDetails, uiButton } from '../primitives.js';
import { proofText, reasonText as candidateReason, valueForm } from '../../narrate.js';
import { showField } from './field-access.js';
import { appendJevAlternativeAction } from '../jev-advisory.js';
import { showPatchEditor } from '../../tools.js';
import { answerInstruction, candidateInstruction, findingCodeSite } from '../finding-site.js';
import { claimConclusion, claimEvidence, siteRole } from '../result-evidence.js';
import { codePlate, evidenceView, saveButton, toolButton } from '../result-view.js';
import { patchStart } from '../value-producer.js';
import { editedFunction } from '../patch-hazards.js';
import { leaveSheet } from '../kept-sheet.js';
import { notifyMission } from '../mission.js';
import { pinpointMatchesAddress, validatedLocationSiteAddresses, verdictDisplayLabel } from '../function-analysis-presentation.js';

function isAbort(error) { return error?.name === 'AbortError' || error?.code === 'ABORT_ERR'; }
function functionLabel(app, address, fallback = null) {
  if (address == null) return pick('不明な関数', 'Unknown function');
  try {
    const big = typeof address === 'bigint' ? address : BigInt(address);
    return prettyName(app.symbols?.nameAt?.(big) || fallback) || `sub_${big.toString(16).toUpperCase()}`;
  } catch {
    return prettyName(app.symbols?.nameAt?.(address)) || String(address);
  }
}
function verdictLabel(verdict) {
  return verdictDisplayLabel(Object.values(VERDICT).includes(verdict) ? verdict : VERDICT.NONE);
}
const REASON_LABELS = {
  'string-ref':['文字列を参照', 'Refers to a string'],
  'name-match':['名前が一致', 'Name match'],
  'class-owner':['クラス名が一致', 'Class name matches'],
  'callee-name':['呼び先の名前が一致', 'Callee name match'],
  'caller-name':['呼び元の名前が一致', 'Caller name match'],
  'calls-match':['有力候補を呼ぶ', 'Calls a candidate'],
  'called-by-match':['有力候補から呼ばれる', 'Called by a candidate'],
  'increase-shape':['加算して書き戻す形（対象は未特定）', 'Adds and writes back (target not identified)'],
  'crypto-const':['暗号定数を参照', 'References crypto constant'],
  'size-penalty':['関数が大きい', 'Large function'],
  vendor:['外部ライブラリ', 'Vendor library'],
  numeric:['数値の計算', 'Arithmetic'],
  store:['メモリへ書き込む', 'Memory writes'],
  compare:['値を比べる', 'Comparisons'],
  popular:['よく呼ばれる', 'Widely called'],
  'state-key':['保存時の名前が一致する値を扱う', 'Handles a value saved under a matching key'],
  'field-label':['名前の付いた項目を書き換える', 'Changes a field shown under a matching label'],
  'value-form':['受け取った量で値を書き換える形（何の値かは不明）', 'Changes a stored value by a given amount (which value is unknown)'],
  countdown:['残り時間を減らして0と比べる', 'Counts a stored time down to zero'],
};
function clipDetail(value, max = 36, word = '') {
  return clipAround(value, max, word);
}
function safeAddrHex(value) {
  if (value == null) return '';
  if (typeof value === 'boolean') return String(value);
  if (typeof value === 'string' && !value.trim()) return '';
  if (typeof value === 'number' && !Number.isInteger(value)) return String(value);
  try { return addrHex(typeof value === 'bigint' ? value : BigInt(value)); } catch { return String(value); }
}
function reasonLabel(code) {
  const entry = Object.hasOwn(REASON_LABELS, code) ? REASON_LABELS[code] : null;
  return entry ? pick(entry[0], entry[1]) : structuralReason(code, pick) || (code ? pick('分類未確認の手がかり', String(code)) : '');
}

// REG-TYPE-TEXT (tests/ui/type-name-reason.test.mjs): the name of a C++ type is
// stored as text too, and HP quoted "ZN9EventGame7Capsule16attachLifeEffect…E3$_0"
// as if the game showed it. Say what it is, spelled like the class names.
const TYPE_TEXT = /^(?:Z+N|N)K?(?:S[t\d]_?)?\d+[A-Za-z_]\w.*E/;
function referencedType(text) {
  if (typeof text !== 'string' || !TYPE_TEXT.test(text)) return null;
  const name = closureName(text)?.className;
  return name && name !== text ? name : null;
}

export function formatCandidateReason(reason) {
  if (!reason) return '';
  if (typeof reason === 'string') return reasonLabel(reason);
  const code = String(reason.code || '');
  const d = (reason.detail && typeof reason.detail === 'object') ? reason.detail : {};
  const strText = evidenceExcerpt(d.text ?? d.string ?? reason.text ?? reason.string ?? '', 36, d.term);
  const symName = clipDetail(prettyName(d.name ?? reason.name ?? ''), 36, d.term);
  const fieldName = clipDetail(d.field ?? reason.field ?? '');
  const callerName = clipDetail(prettyName(d.fromName ?? d.caller ?? reason.caller ?? (code === 'caller-name' && symName ? symName : null) ?? safeAddrHex(d.from)));
  const calleeName = clipDetail(prettyName(d.toName ?? d.callee ?? reason.callee ?? (code === 'callee-name' && symName ? symName : null) ?? safeAddrHex(d.to)));
  const algoName = clipDetail(d.name ?? d.algo ?? reason.algo ?? '');

  switch (code) {
    case 'string-ref': {
      const type = referencedType(d.text);
      if (type) return pick(`型の名前「${clipDetail(type, 36, d.term)}」を参照`, `Refers to the type name “${clipDetail(type, 36, d.term)}”`);
      return strText
        ? pick(`"${strText}" を参照`, `Refers to "${strText}"`)
        : reasonLabel(code);
    }
    case 'name-match': {
      const target = symName || clipDetail(d.term ?? '');
      return target
        ? pick(`関数名 "${target}" が一致`, `Name matches "${target}"`)
        : reasonLabel(code);
    }
    case 'class-owner': {
      const owner = symName || clipDetail(d.owner, 36, d.term);
      return owner ? pick(`クラス名「${owner}」が一致`, `Class name matches “${owner}”`) : reasonLabel(code);
    }
    case 'callee-name':
    case 'calls-match':
      return calleeName
        ? pick(`${calleeName} を呼ぶ`, `Calls ${calleeName}`)
        : reasonLabel(code);
    case 'caller-name':
    case 'called-by-match':
      return callerName
        ? pick(`${callerName} から呼ばれる`, `Called by ${callerName}`)
        : reasonLabel(code);
    case 'crypto-const':
      return algoName
        ? pick(`暗号定数（${algoName}）を参照`, `References crypto constant (${algoName})`)
        : reasonLabel(code);
    case 'store': {
      if (fieldName) return pick(`${fieldName} へ書き込む`, `Writes ${fieldName}`);
      const n = Number(d.n);
      return Number.isFinite(n) && n > 0
        ? pick(`メモリへ書き込み（${n} か所）`, `Memory writes (${n})`)
        : reasonLabel(code);
    }
    case 'compare': {
      const n = Number(d.n);
      return Number.isFinite(n) && n > 0
        ? pick(`値を比較（${n} か所）`, `Comparisons (${n})`)
        : reasonLabel(code);
    }
    case 'state-key': {
      const key = clipDetail(d.key);
      if (!key) return reasonLabel(code);
      if (d.serializer) return pick(`「${key}」という名前で値を保存・送信・復元`, `Saves, sends or restores a value as “${key}”`);
      if (d.updates) return pick(`「${key}」として保存される値を計算して更新`, `Computes and updates the value saved as “${key}”`);
      return d.writes ? pick(`「${key}」として保存される値へ書き込む`, `Writes the value saved as “${key}”`)
        : pick(`「${key}」として保存される値を参照`, `Uses the value saved as “${key}”`);
    }
    case 'field-label': {
      // REG-MEMBER-DELEGATE (pinpoint-3d-generic.test.mjs): the call
      // site is in this function, the inferred store is in its callee.
      if (d.delegated) return candidateReason(reason);
      const label = clipDetail(d.label);
      if (!label) return reasonLabel(code);
      return d.keyed ? pick(`「${label}」という名前の値を計算して保存`, `Computes and stores the value named “${label}”`)
        : pick(`「${label}」の隣で使われる項目を書き換える（推定）`, `Changes the field used next to “${label}” (inferred)`);
    }
    case 'value-form':
      // The shared sentence continues "because …"; a list entry starts one.
      return valueForm(d).replace(/^it ([a-z])/, (_, c) => c.toUpperCase());
    case 'countdown':
      return d.shared ? pick('全体で共有する残り時間を減らして0と比べる（用途は未確認）',
        'Counts a program-wide time down to zero (purpose unverified)') : reasonLabel(code);
    case 'conditioned-state-check':
      return pick('設定と対応する読み出しが分岐に使われる候補（用途未確認）',
        'Candidate branch consumes a related state read (purpose unverified)');
    case 'virtual-update':
      return pick('同じ対象を読み直す更新の形（値の用途は未確認）',
        'Read–update–reread pattern on the same receiver (purpose unverified)');
    case 'partial-numeric':
      return pick('開始位置からの限られた範囲で数値計算を観測（用途未確認）',
        'Arithmetic observed in a bounded window (purpose unverified)');
    case 'numeric': {
      const ops = [d.mul, d.div, d.fmul, d.farith].map(Number).filter((x) => Number.isFinite(x) && x > 0).reduce((a, b) => a + b, 0);
      return ops > 0
        ? pick(`数値演算（${ops} 回）`, `Arithmetic (${ops} ops)`)
        : reasonLabel(code);
    }
    case 'popular': {
      const n = Number(d.n);
      return Number.isFinite(n) && n > 0
        ? pick(`${n}か所から呼ばれる`, `Called from ${n} places`)
        : reasonLabel(code);
    }
    case 'vendor': {
      const vendor = clipDetail(d.vendor ?? symName ?? '');
      return vendor
        ? pick(`外部ライブラリ（${vendor}）`, `Vendor library (${vendor})`)
        : reasonLabel(code);
    }
    case 'size-penalty': {
      const n = Number(d.n);
      return Number.isFinite(n) && n > 0
        ? pick(`大規模な関数（${n} 命令）`, `Large function (${n} insns)`)
        : reasonLabel(code);
    }
    default: {
      const base = reasonLabel(code);
      const concrete = fieldName || symName || strText || algoName;
      if (concrete && base) return `${base} (${concrete})`;
      return concrete || base;
    }
  }
}

export function formatCandidateReasons(reasons, maxCount = 2) {
  if (!Array.isArray(reasons) || !reasons.length) return [];
  const limit = Number.isInteger(maxCount) && maxCount > 0 ? maxCount : 2;
  const ordered = [...reasons].sort((a, b) => {
    const ap = Number.isFinite(Number(a?.points)) ? Number(a.points) : 0;
    const bp = Number.isFinite(Number(b?.points)) ? Number(b.points) : 0;
    if ((ap > 0) !== (bp > 0)) return ap > 0 ? -1 : 1;
    return bp - ap;
  });
  const picked = [];
  const seenCodes = new Set();
  const seenTexts = new Set();
  const deferredSameCode = [];

  for (const reason of ordered) {
    const formatted = formatCandidateReason(reason);
    if (!formatted || seenTexts.has(formatted)) continue;
    const code = String(reason?.code || '');
    if (code && seenCodes.has(code)) {
      deferredSameCode.push({ code, formatted, hasDetail: formatted !== reasonLabel(code) });
      continue;
    }
    seenTexts.add(formatted);
    if (code) seenCodes.add(code);
    picked.push(formatted);
    if (picked.length >= limit) return picked;
  }

  for (const item of deferredSameCode) {
    if (!item.hasDetail || seenTexts.has(item.formatted)) continue;
    seenTexts.add(item.formatted);
    picked.push(item.formatted);
    if (picked.length >= limit) break;
  }
  return picked;
}

export function describeStrongestAnswer(app, goal, pin, rankedCandidates = []) {
  const rawAddr = pin?.top?.addr ?? pin?.top?.function ?? pin?.top?.address ?? null;
  const isAddresslessLocationOrField = rawAddr == null && (
    pin?.kind === 'location'
    || pin?.top?.kind === 'location'
    || pin?.kind === 'field'
    || pin?.top?.kind === 'field'
  );
  const topField = rawAddr == null ? fieldOf(pin?.top) : null;
  if (topField || isAddresslessLocationOrField) {
    const locationOffset = !topField && pin?.top?.offset != null ? safeAddrHex(pin.top.offset) : '';
    // className/identity can describe the accessor method, not the object being accessed.
    const locationBase = pin?.top?.base ?? (pin?.top?.fromShape && pin.top.shape?.identityKnown ? pin.top.shape.identity : null);
    const locationName = savedPlace(pin?.top)?.label || (locationOffset ? [locationBase, locationOffset].filter(Boolean).join(' + ') : '');
    const title = pin?.top?.name
      || (topField ? fieldLabel(topField) : null)
      || locationName
      || pin?.top?.field?.name
      || pin?.top?.label
      || goalLabel(goal);
    const reasonsSource = pin?.top?.reasons?.length
      ? pin.top.reasons
      : (pin?.reasons?.length ? pin.reasons : []);
    const identifyingProof = formOnlyReasons(reasonsSource) && hasIdentifyingEvidence(pin.top)
      ? locationProof(pin.top) : '';
    const strongestReason = identifyingProof || formatCandidateReasons(reasonsSource, 1)[0]
      || (topField ? pick(`フィールド候補 ${fieldLabel(topField)}`, `Field candidate ${fieldLabel(topField)}`) : '');
    return { address: null, title: prettyName(String(title)), addrText: '', strongestReason, answerField: topField, formOnly: onlyFormBehind(pin.top, reasonsSource) };
  }
  let matchedCandidate = null;
  if (rawAddr != null && Array.isArray(rankedCandidates)) {
    try {
      const target = BigInt(rawAddr);
      matchedCandidate = rankedCandidates.find((c) => {
        if (c?.addr == null) return false;
        try { return BigInt(c.addr) === target; } catch { return false; }
      }) || null;
    } catch { /* ignore */ }
  }
  if (!matchedCandidate && rawAddr == null && Array.isArray(rankedCandidates) && rankedCandidates.length > 0) {
    matchedCandidate = rankedCandidates[0];
  }
  const address = rawAddr ?? matchedCandidate?.addr ?? null;
  const answerField = address == null ? fieldOf(pin?.top) : null;
  const title = address != null
    ? functionLabel(app, address, pin?.top?.name || matchedCandidate?.name)
    : pin?.top?.name || (answerField ? fieldLabel(answerField) : pin?.top?.field?.name) || goalLabel(goal);
  const addrText = address != null ? safeAddrHex(address) : '';
  const reasonsSource = pin?.top?.reasons?.length
    ? pin.top.reasons
    : (pin?.reasons?.length ? pin.reasons : (matchedCandidate?.reasons || []));
  const strongestReason = formatCandidateReasons(reasonsSource, 1)[0]
    || (answerField ? pick(`${fieldLabel(answerField)} のフィールド参照`, `Field access on ${fieldLabel(answerField)}`) : '');
  return { address, title: prettyName(String(title)), addrText, strongestReason, answerField, formOnly: onlyFormBehind(pin?.top, reasonsSource) };
}
// 全体解析の段階。worker から届く phase 名を、利用者に見せる 6 つの段階へまとめる。
const ANALYSIS_STEPS = Object.freeze([
  { id:'strings', phases:['strings'], ja:'文字列', en:'Text' },
  { id:'program', phases:['program'], ja:'呼び出し', en:'Calls' },
  { id:'shapes', phases:['shapes', 'features', 'map'], ja:'値', en:'Values' },
  { id:'goals', phases:['goals'], ja:'目的', en:'Goals' },
  { id:'pinpoint', phases:['pinpoint'], ja:'候補', en:'Candidates' },
  { id:'deep', phases:['notable', 'deep'], ja:'詳しく', en:'Details' },
]);
export function analysisStepIndex(phase) {
  if (phase === 'done') return ANALYSIS_STEPS.length;
  return ANALYSIS_STEPS.findIndex((step) => step.phases.includes(phase));
}

export function progressView(body, onCancel = null, { note = '' } = {}) {
  const wrap = el('div', 'analysis-progress');
  const head = el('div', 'inv-row');
  const spinner = el('span', 'analysis-progress-spinner');
  spinner.setAttribute('aria-hidden', 'true');
  const label = el('div', 'hint', pick('解析の準備をしています…', 'Preparing analysis…'));
  head.append(spinner, label);
  label.setAttribute('role', 'status');
  label.setAttribute('aria-live', 'polite');
  const pct = el('span', 'progress-pct', '');
  pct.setAttribute('aria-hidden', 'true');
  head.append(pct);
  if (typeof onCancel === 'function') {
    const cancelBtn = el('button', 'btn sm', pick('キャンセル', 'Cancel'));
    cancelBtn.type = 'button';
    cancelBtn.addEventListener('click', () => onCancel());
    head.append(cancelBtn);
  }
  // 割合が届くまでは流れる帯を出し、止まって見えないようにする。
  // 帯は「全体」の進み具合。段階が変わっても 0% に戻らない。
  const bar = el('div', 'progress is-indeterminate');
  bar.setAttribute('role', 'progressbar');
  bar.setAttribute('aria-valuemin', '0');
  bar.setAttribute('aria-valuemax', '100');
  bar.setAttribute('aria-label', label.textContent);
  const fill = el('i');
  bar.append(fill);
  const steps = el('ol', 'analysis-steps');
  steps.setAttribute('aria-hidden', 'true');
  const stepEls = ANALYSIS_STEPS.map((step) => {
    const li = el('li', 'analysis-step', pick(step.ja, step.en));
    li.dataset.status = 'todo';
    steps.append(li);
    return li;
  });
  const foot = el('div', 'analysis-progress-foot');
  const elapsed = el('span', 'analysis-progress-elapsed', '');
  foot.append(el('span', 'analysis-progress-note', note || pick(
    '大きなファイルでは数分以上かかることがあります。閉じると止まります。',
    'Large files can take several minutes or longer. Closing this stops the analysis.',
  )), elapsed);
  wrap.append(head, bar, steps, foot); body.append(wrap);

  const startedAt = Date.now();
  let best = 0;
  let bestIndex = -1;
  const tick = () => {
    // シートを閉じて表示が消えたら、時計も止める。
    if (wrap.isConnected === false && Date.now() - startedAt > 1500) { clearInterval(timer); return; }
    const sec = Math.floor((Date.now() - startedAt) / 1000);
    elapsed.textContent = sec >= 1 ? pick(`${sec} 秒経過`, `${sec}s elapsed`) : '';
  };
  const timer = setInterval(tick, 1000);
  // Browser timers are numbers; Node-based UI tests use an object handle.
  const handle = /** @type {number | {unref?: () => void}} */ (timer);
  if (typeof handle === 'object' && handle !== null) handle.unref?.();

  return {
    update(value = {}) {
      const safeVal = value && typeof value === 'object' ? value : {};
      value = safeVal;
      const phase = String(value.phase || 'analysis');
      const names = {
        strings:pick('アプリ内の言葉を集めています…', 'Collecting text…'),
        program:pick('呼び出しと参照を索引しています…', 'Indexing calls and references…'),
        shapes:pick('値のふるまいを調べています…', 'Analysing value behaviour…'),
        features:pick('値のふるまいを調べています…', 'Analysing value behaviour…'),
        map:pick('値の読み書きをまとめています…', 'Mapping value reads and writes…'),
        pinpoint:pick('候補を命令まで確認しています…', 'Verifying candidates…'),
        goals:pick('目的ごとに候補を比較しています…', 'Comparing candidates…'),
        notable:pick('目立つ処理をまとめています…', 'Collecting notable routines…'),
        deep:pick('有力な関数を詳しく読んでいます…', 'Reading strong candidates…'),
        done:pick('結果をまとめています…', 'Summarising results…'),
      };
      const nextLabel = (Object.hasOwn(names, phase) ? names[phase] : null) || pick('解析しています…', 'Analysing…');
      const index = analysisStepIndex(phase);
      if (index >= 0 && index >= bestIndex) {
        bestIndex = index;
        label.textContent = nextLabel;
        bar.setAttribute('aria-label', nextLabel);
        stepEls.forEach((li, i) => { li.dataset.status = i < index ? 'done' : (i === index ? 'current' : 'todo'); });
      } else if (bestIndex < 0) {
        label.textContent = nextLabel;
        bar.setAttribute('aria-label', nextLabel);
      }
      let frac = 0;
      if (Number(value.all) > 0) frac = Math.max(0, Math.min(1, Number(value.done || 0) / Number(value.all)));
      if (index >= 0 && Number.isFinite(frac)) {
        const overall = Math.round(((Math.min(index, ANALYSIS_STEPS.length) + (index < ANALYSIS_STEPS.length ? frac : 0)) / ANALYSIS_STEPS.length) * 100);
        // 段階の順番が前後しても、帯は後ろに戻さない。
        best = Math.max(best, Math.min(100, overall));
        bar.classList.remove('is-indeterminate');
        fill.style.width = `${best}%`;
        bar.setAttribute('aria-valuenow', String(best));
        pct.textContent = `${best}%`;
      }
    },
    done() { clearInterval(timer); wrap.remove(); },
  };
}
function isAutoDiscoveryComplete(app) {
  if (!app) return false;
  const v6State = app.v6Workbench?.getAutoAnalysisState?.() ?? null;
  const v6Done = v6State?.status === 'done' || v6State?.staged?.status === 'done';
  if (v6Done && app.store?.get?.('symbolsReady') !== false) return true;
  if (app.store?.get?.('symbolsReady') === true && Number(app.symbols?.functionCount ?? 0) > 0 && app.symbols?.guessed === false) return true;
  return false;
}

export function investigationNoticeCoverage(result, { discoveryDone = false } = {}) {
  const strings = result?.context?.strings;
  const lanes = result?.completeness?.lanes;
  const staleDiscovery = reason => discoveryDone &&
    (reason === 'function-discovery-incomplete' || reason === 'functions-partial');
  if (Array.isArray(lanes)) {
    return lanes.map(row => ({
      lane: row.lane,
      reasons: row.reasons.filter(reason => !(row.lane === 'program' && staleDiscovery(reason))),
    })).filter(row => row.reasons.length);
  }
  const candidateCount = Array.isArray(result?.ranked?.candidates) ? result.ranked.candidates.length : null;
  const reasons = (result?.completeness?.reasons || [])
    .map(reason => String(reason || '').trim()).filter(Boolean)
    .map(reason => reason === 'result-limit' && strings?.complete === false && strings.truncationReason === reason
      ? 'result-budget' : reason)
    .filter(reason => !staleDiscovery(reason) && !(candidateCount === 0 && reason === 'result-limit'));
  return reasons.length ? [{ lane: null, reasons }] : [];
}

// REG-GOAL-STATE (tests/ui/results-screens.browser.mjs): three sentences of
// scan bookkeeping stood above the answer. One line says that something is
// missing; what exactly is one tap away.
function shortNotice(notice, words) {
  const folded = notice.querySelector('details'), message = notice.querySelector('p');
  if (!folded || !message) return;
  notice.classList.add('rs-scan-state');
  notice.replaceChildren(...[el('span', 'rs-scan-line', words), notice.querySelector('.ui-status-action'), folded].filter(Boolean));
  folded.append(message);
}

export function appendCompleteness(body, result, { onContinue = null, app = null, previousCount = null } = {}) {
  if (result?.completeness?.complete) return null;
  const strings = result?.context?.strings;
  const lanes = investigationNoticeCoverage(result, { discoveryDone: isAutoDiscoveryComplete(app) });
  const rawReasons = lanes.flatMap(row => row.reasons);
  if ((result?.completeness?.reasons || []).length && !rawReasons.length) return null;
  const typedLanes = lanes.filter(row => row.lane !== null);
  // Both consumers resume only the string cursor, not RTTI or other evidence.
  const canContinueStrings = strings != null
    ? strings.complete !== true && strings.canContinue !== false
    : rawReasons.some(reason => reason === 'strings-partial' || reason === 'input-budget');
  const coverage = [];
  if (strings?.complete === false && typeof strings.canContinue === 'boolean') {
    coverage.push(strings.canContinue
      ? pick('文字列の走査はここで一時停止しています。', 'String scanning is paused.')
      : pick('この画面では文字列の走査を再開できません。', 'String scanning cannot be resumed from this view.'));
  }
  if (strings?.totalRegions > 0 && Number.isFinite(strings.scannedRegions) && Number.isFinite(strings.scannedBytes)) {
    const regions = `${strings.scannedRegions} / ${strings.totalRegions}`;
    const bytes = strings.scannedBytes.toLocaleString('en-US');
    coverage.push(pick(`文字列の走査済み領域 ${regions}（${bytes} バイト）`, `String regions scanned ${regions} (${bytes} bytes).`));
    if (strings.complete === true) coverage.push(pick('文字列走査は完了しました。', 'String scanning is complete.'));
  }
  if (previousCount != null && strings?.length >= previousCount) {
    const added = (strings.length - previousCount).toLocaleString();
    coverage.push(pick(`新たに見つかった文字列は ${added} 件です。`, `New strings found: ${added}.`));
  }
  for (const row of typedLanes) {
    const title = Object.hasOwn(COVERAGE_LABELS, row.lane) ? pick(...COVERAGE_LABELS[row.lane]) : pick('解析', 'Analysis');
    coverage.push(`${title}: ${[...new Set(row.reasons.map(coverageReason))].join(' ')}`);
  }
  if (!rawReasons.length && !coverage.length) coverage.push(pick('一部のみ確認済みです。未走査の範囲にも候補がある可能性があります。', 'Partial scan. Unscanned areas may still contain matches.'));
  const label = pick('続きを調べる', 'Continue scanning');
  const notice = statusNotice(typedLanes.length ? [] : rawReasons, {
    lead: coverage.join(' '),
    actionLabel: label,
    onAction: typeof onContinue === 'function' && canContinueStrings ? async () => {
      const button = notice.querySelector('.ui-status-action');
      if (button.disabled) return;
      button.disabled = true;
      button.textContent = pick('文字列を走査中…', 'Scanning strings…');
      try { await onContinue(); }
      finally { button.disabled = false; button.textContent = label; }
    } : null,
  });
  const details = typedLanes.length ? statusCodeDetails(rawReasons) : null;
  if (details) notice.append(details);
  shortNotice(notice, canContinueStrings
    ? pick('文字列はまだ全部調べていません。', 'Not all text has been checked yet.')
    : pick('調べられなかった部分があります。', 'Some parts could not be checked.'));
  body.append(notice);
  return notice;
}
/* The shape-only lead sample is bounded on purpose. Disclose it, but as a
   plain note: it does not make the confirmed-match scan partial, and no
   further scanning can lift it, so there is nothing to continue. */
export function appendLeadSampling(body, result) {
  const sampling = result?.leadSampling ?? result?.ranked?.leadSampling ?? null;
  if (!sampling?.capped) return null;
  const notice = statusNotice([sampling.reason || 'increase-shapes-capped']);
  shortNotice(notice, pick('形だけの候補は一部です。', 'Form-only leads are a sample.'));
  body.append(notice);
  return notice;
}
function productRouter() {
  return (typeof window !== 'undefined' && window.__hexUi?.router) || null;
}

/* The answer is a function, so open its workspace. goToFunction alone only
   moved the hidden code view: the sheet closed and the screen stayed on
   Investigate, so the tap looked like it did nothing. */
function openFunction(app, sheet, address, tab = 'overview', isCurrent = null, at = null) {
  if (address == null) return;
  const target = BigInt(address);
  const router = productRouter();
  if (router && isCurrent) {
    const query = at == null || BigInt(at) === target ? '' : `?addr=${BigInt(at).toString()}`;
    leaveSheet(sheet, () => router.navigate(`/function/${target.toString()}/${tab}${query}`), isCurrent);
    return;
  }
  sheet.close();
  if (router) { router.navigate(`/function/${target.toString()}/${tab}`); return; }
  if (typeof app.goToFunction === 'function') app.goToFunction(target);
  else app.goToAddress?.(target, { announce:true });
}

function openAddress(app, sheet, address, isCurrent = null) {
  if (address == null) return;
  const target = BigInt(address);
  const router = productRouter();
  const go = () => {
    app.goToAddress?.(target, { announce:true });
    router?.navigate(`/code/${target.toString()}`);
  };
  if (router && isCurrent) { leaveSheet(sheet, go, isCurrent); return; }
  sheet.close();
  go();
}

/** @param {unknown} value */
function navigableAddress(value) {
  if (typeof value === 'number' && !Number.isSafeInteger(value)) return null;
  if (typeof value === 'string' && !/^(?:[0-9]+|0x[\da-f]+)$/i.test(value.trim())) return null;
  if (typeof value !== 'bigint' && typeof value !== 'number' && typeof value !== 'string') return null;
  const address = BigInt(value);
  return address >= 0n ? address : null;
}

/* A field answer has no single function; links to accesses require a known offset. */
function fieldOf(top) {
  const field = top?.field;
  if (!field || !top?.className || field.physicalOffsetKnown === false || top.physicalOffsetKnown === false) return null;
  const offset = navigableAddress(field.offset);
  return offset != null ? { className:String(top.className), field } : null;
}
/** The reason behind a memory location that has no ranked reason of its own. */
function locationProof(top) {
  const rows = (Array.isArray(top?.evidence) ? top.evidence : []).filter(row => row?.lr > 1);
  const best = rows.sort((a, b) => Number(!!b.id) - Number(!!a.id) || b.lr - a.lr)[0];
  return best ? proofText(best) : '';
}

// REG-FORM-ONLY: the headline x0 + 0xA8 of 所持金 in battlecats was also the
// headline of HP. Its evidence is that a value is read, added to and written;
// none of it (`id`) identifies the goal, and the card did not say so.
function hasIdentifyingEvidence(top) {
  return Array.isArray(top?.evidence)
    && top.evidence.some(row => row?.id === true && (row.lr == null || row.lr > 1));
}
function onlyFormBehind(top, reasons) {
  // REG-HP-MIXED (tests/ui/investigation-candidate-presentation.test.mjs):
  // the caption may come from the pin or the same-address ranked candidate.
  if (top?.fromSave || hasIdentifyingEvidence(top)) return false;
  if (reasons?.length) return formOnlyReasons(reasons);
  return Array.isArray(top?.evidence) && top.evidence.some(row => row && (row.lr == null || row.lr > 1));
}

function fieldLabel(target) {
  return `${target.className}.${String(target.field.name || '').replace(/^_/, '') || '?'}`;
}

// REG-GOAL-LEAD-NOISE (tests/ui/investigation-candidate-presentation.test.mjs):
// 40 members of one matching class can fill the sheet. Popularity and score
// penalties add no evidence of purpose. Keep unfamiliar or mixed evidence visible.
// REG-FORM-ONLY (tests/ui/investigation-candidate-presentation.test.mjs): 所持金
// in battlecats listed 40 rows, and 21 of them only said that a function adds to
// some stored value. Nothing tied those to money, but they stood between rows
// that quote a text of the question. How often or how large such a function is
// adds no tie either.
const NEUTRAL_REASONS = ['popular', 'size-penalty', 'vendor', 'numeric', 'store', 'compare'];
const isFormOnly = reason => reason?.code === 'value-form' && !reason.detail?.text;
function formOnlyReasons(reasons) {
  return Array.isArray(reasons) && reasons.some(isFormOnly)
    && reasons.every(reason => isFormOnly(reason) || NEUTRAL_REASONS.includes(typeof reason === 'string' ? reason : reason?.code));
}

// How far the recorded evidence ties a function to the question. This words the
// kind of evidence; it is not a verdict and does not change the order.
const TIES = {
  strong:['強い手がかり', 'Strong clue'],
  some:['手がかりあり', 'Clue'],
  weak:['弱い手がかり', 'Weak clue'],
  form:['形だけ', 'Form only'],
};
const TIE_OF = {
  countdown:'strong',
  'string-ref':'some', 'name-match':'some', 'class-owner':'some', 'state-key':'some', 'field-label':'some',
  'callee-name':'some', 'caller-name':'some', 'crypto-const':'some',
  'value-form':'weak', 'calls-match':'weak', 'called-by-match':'weak', 'increase-shape':'weak',
  'virtual-update':'weak', 'partial-numeric':'weak', 'conditioned-state-check':'weak',
};
const TIE_ORDER = ['strong', 'some', 'weak'];
function reasonTie(reason) {
  const code = typeof reason === 'string' ? reason : reason?.code;
  const d = reason?.detail ?? {};
  if (code === 'state-key' && (d.writes || d.updates || d.serializer)) return 'strong';
  if (code === 'field-label' && (d.keyed || d.delegated)) return d.delegated ? 'weak' : 'strong';
  return Object.hasOwn(TIE_OF, code) ? TIE_OF[code] : null;
}
function tieOf(candidate) {
  if (candidate.contradictions?.length) return { kind:'weak', label:pick('矛盾する証拠あり', 'Conflicting evidence') };
  if (candidate.verdict && candidate.verdict !== VERDICT.NONE && candidate.verdict !== VERDICT.AMBIGUOUS) {
    return { kind:'strong', label:verdictLabel(candidate.verdict) };
  }
  if (formOnlyReasons(candidate.reasons)) return { kind:'form', label:pick(...TIES.form) };
  const kinds = (Array.isArray(candidate.reasons) ? candidate.reasons : []).map(reasonTie);
  const kind = TIE_ORDER.find(k => kinds.includes(k));
  return kind ? { kind, label:pick(...TIES[kind]) } : null;
}

/* The quoted text is what differs between two rows, so it stands out. */
function appendQuoted(host, value) {
  for (const part of value.split(/(「[^」]*」|"[^"]*"|“[^”]*”)/)) {
    if (part) host.append(/^[「"“]/.test(part) ? el('b', 'cand-quote', part) : part);
  }
}

/** One candidate: name, then the strongest reason and how far it goes, then
 * the address and the rest. */
function candidateRow({ rank, tag, name, tie, why, meta, onTap }) {
  const row = tapRow('', { mono:true, right:'›', onTap });
  row.classList.add('cand');
  const main = row.children[0], title = main.children[0];
  if (rank) title.append(el('span', 'cand-rank', rank), ' ');
  if (tag) title.append(el('span', 'cand-tag', tag), ' ');
  title.append(name);
  if (why || tie) {
    const line = el('div', 'cand-why');
    if (tie) line.append(el('span', `cand-tie is-${tie.kind}`, tie.label), ' ');
    appendQuoted(line, why);
    main.append(line);
  }
  if (meta) main.append(el('div', 'sub cand-meta', meta));
  return row;
}

function candidateGroup(candidate, explicitLabel) {
  if (candidate.contradictions?.length || candidate.evidenceIds?.length
      || (candidate.verdict && candidate.verdict !== VERDICT.NONE && candidate.verdict !== VERDICT.AMBIGUOUS)) return 'main';
  if (candidate.structuralOnly) return 'structure';
  if (!Array.isArray(candidate.reasons)) return 'main';
  if (formOnlyReasons(candidate.reasons)) return 'form';
  const codes = candidate.reasons.map(reason => typeof reason === 'string' ? reason : reason?.code);
  // REG-GOAL-CALLEES (investigation-candidate-presentation.test.mjs):
  // keep call neighbours searchable without ranking every helper of main
  // alongside the functions with goal-specific evidence.
  if (codes.includes('called-by-match') && codes.every(code =>
    ['called-by-match', 'popular', 'size-penalty', 'vendor', 'numeric', 'store', 'compare'].includes(code))) return 'callees';
  // REG-DISTINCT-LABELS (tests/ui/investigation-candidate-presentation.test.mjs):
  // a dozen references to the same label must not crowd out mixed evidence.
  // For a quoted label the references themselves are what was requested.
  if (!explicitLabel && codes.includes('string-ref') && codes.every(code =>
    ['string-ref', 'popular', 'size-penalty', 'vendor'].includes(code))) return 'references';
  return codes.some(code => code === 'class-owner' || code === 'name-match')
      && codes.every(code => ['class-owner', 'name-match', 'popular', 'size-penalty', 'vendor'].includes(code))
    ? 'names' : 'main';
}

// REG-GOAL-COUNTS (tests/ui/investigation-candidate-presentation.test.mjs):
// Summarize recorded evidence only. Neither a field name nor a generic
// store instruction establishes a field access or verifies the goal.
function staticEvidence(candidates, top) {
  const codes = new Set();
  for (const row of candidates) {
    for (const reason of Array.isArray(row.reasons) ? row.reasons : []) codes.add(reason?.code ?? reason);
  }
  for (const evidence of Array.isArray(top?.evidence) ? top.evidence : []) codes.add(evidence?.code);
  const callers = candidates.some(row => Number.isSafeInteger(row.calledCount) && row.calledCount > 0) || codes.has('caller-name')
    || codes.has('called-by-match') || codes.has('fn-caller-match');
  const references = candidates.some(row => Array.isArray(row.strings) && row.strings.length)
    || codes.has('string-ref') || codes.has('fn-string-ref') || codes.has('fn-string-exclusive');
  const access = codes.has('access-proven') || codes.has('access-verified') || !!top?.fromSave || !!top?.masked;
  const status = found => found ? pick('あり', 'found') : pick('未確認', 'unknown');
  return pick(`結果全体の静的な証拠 · 呼び出し元 ${status(callers)} · 文字列参照 ${status(references)} · フィールドアクセス ${status(access)}`,
    `Static evidence across results · Callers ${status(callers)} · String references ${status(references)} · Field access ${status(access)}`);
}

// REG-MEMBER-GROWS (tests/member-masked-value.test.mjs): the function that adds
// to an encrypted value is not where the value grows. Its callers are, and one
// of them runs every frame without any text.
function maskedValue({ offset, key, size, reversed, callers }, open) {
  const rows = list(), at = (value, bit) => '+0x' + value.toString(16).toUpperCase()
    + (reversed & bit ? pick(`（${size}バイトを逆順に並べる）`, ` (its ${size} bytes in reverse order)`) : '');
  for (const { addr, site, adds, subtracts } of callers.slice(0, 8)) {
    const where = adds === subtracts ? pick('変える場所 ', 'Changed at ') : adds ? pick('増やす場所 ', 'Raised at ') : pick('減らす場所 ', 'Lowered at ');
    rows.append(tapRow(where + safeAddrHex(site), {
      sub:pick('関数 ', 'Function ') + safeAddrHex(addr), right:'›', onTap:() => open(addr, site),
    }));
  }
  const more = callers.length - 8;
  const head = el('h4', 'rs-label', pick('値が変わる場所（推定）', 'Where the value changes (inferred)'));
  head.append(noteButton(pick('増減の向きは、呼び出し元が渡す量からの推定です。', 'Whether it rises or falls is inferred from the amount each caller passes.')));
  return [el('div', 'hint', pick(`暗号化された値: ${at(offset, 1)} と ${at(key, 2)}を XOR すると元の数値になる（どの数値かは推定）`,
    `Encrypted value: ${at(offset, 1)} XOR ${at(key, 2)} gives the number (which one is inferred)`)),
  ...(callers.length ? [head, rows] : []), ...(more > 0 ? [el('div', 'hint', pick(`ほかに ${more} か所`, `${more} more`))] : [])];
}

// REG-LEAD-PREVIEW (tests/ui/investigation-candidate-presentation.test.mjs):
// A sheet with only weak matches used to show no functions. Preview one per
// kind without giving it a rank or changing the underlying evidence.
function appendCandidateList(host, app, candidates, open, { showStructure = false, explicitLabel = false, ranked = null, answer = null, lead = null, about = [] } = {}) {
  const groups = { main:[], names:[], structure:[], references:[], callees:[], form:[] };
  // REG-HEADLINE-FIRST (tests/ui/investigation-candidate-presentation.test.mjs):
  // the headline is chosen after reading instructions, the list by score before
  // that. For ガチャ in TsumTsum the headline was sub_100981140 while row #1 was
  // sub_100344884, and a headline outside the 40 rows was not listed at all.
  // The function of the headline is therefore the first row; the rest keep
  // their order. Being first does not lend it the verdict of a memory location.
  const isLead = candidate => !!lead && !candidate.structuralOnly && navigableAddress(candidate.addr) === lead.address;
  if (lead) {
    const listed = candidates.find(isLead) ?? { addr:lead.address, reasons:lead.reasons };
    candidates = [listed, ...candidates.filter(candidate => candidate !== listed)];
  }
  let leadEntry = null;
  const ranks = new Map();
  const entries = candidates.map(candidate => {
    // REG-ANSWER-LABEL (tests/ui/investigation-candidate-presentation.test.mjs):
    // a name-only lead may now be the direct answer. Use its resolved
    // verdict instead of "Unverified", never an accessor's field verdict.
    const address = navigableAddress(candidate.addr);
    const matches = answer && address === answer.address && !candidate.structuralOnly;
    const group = matches ? 'main' : candidateGroup(candidate, explicitLabel);
    const rank = groups.main.length + 1;
    const leads = isLead(candidate);
    if (group === 'main' && address != null && !ranks.has(address.toString())) ranks.set(address.toString(), rank);
    const tag = matches ? verdictLabel(answer.verdict)
      : candidate.structuralOnly ? pick('構造候補', 'Structural lead')
      : group !== 'main' ? pick('未確認', 'Unverified') : '';
    const symbol = address == null ? null : app.symbols?.nameAt?.(address);
    const name = matches ? answer.title : prettyName(symbol) || functionLabel(app, candidate.addr);
    // What ties the function to the question comes before what it does.
    const listed = Array.isArray(candidate.reasons) ? candidate.reasons : [];
    const linked = listed.filter(reason => !isFormOnly(reason) && !NEUTRAL_REASONS.includes(reason?.code ?? reason));
    // The reason in front is the one that the word before it rates.
    const best = TIE_ORDER.map(kind => linked.filter(reason => reasonTie(reason) === kind)).find(rows => rows.length);
    const why = formatCandidateReasons(best ?? (linked.length ? linked : listed), 1)[0] ?? '';
    const more = [...formatCandidateReasons(linked, 2), ...formatCandidateReasons(listed, 2)].find(text => text !== why) ?? '';
    const hint = candidate.bodyHint === 'numeric-store'
      ? pick('計算と書き込みを観測（範囲は推定）', 'Arithmetic and writes in an estimated range') : '';
    const same = !leads ? ''
      : lead.location
        ? lead.confirmed ? pick('上のメモリ位置を使う関数', 'Uses the memory location above')
          : pick('上のメモリ位置候補に関連する関数', 'Associated with the candidate location above')
        : lead.confirmed ? pick('上の答えと同じ関数', 'Same function as the answer above')
          : pick('上の候補と同じ関数', 'Same function as the candidate above');
    const meta = [safeAddrHex(candidate.addr), same, more, hint].filter(Boolean).join(' · ');
    const row = shared => candidateRow({
      rank:(tag && !matches) || shared ? '' : `#${rank}`, tag:shared ? '' : tag, name, why:shared ? '' : why, meta,
      tie:shared || candidate.structuralOnly ? null : tieOf(candidate),
      onTap:() => open(candidate.addr, candidate, 'pseudocode', (leads ? lead.at : null)
        ?? candidateInstruction(candidate, { ownerStart:at => editedFunction(app.symbols, at)?.start ?? null })),
    });
    const entry = {
      why,
      preview: !!hint || (candidate.structuralOnly && !!why),
      text: [name, symbol, why, meta].join(' ').normalize('NFC').toLowerCase(),
      row,
    };
    if (leads) leadEntry = entry;
    groups[group].push(entry);
    return entry;
  });
  // A name-only headline must not wait in a folded group.
  if (leadEntry && groups.main[0] !== leadEntry) {
    for (const items of Object.values(groups)) if (items.includes(leadEntry)) items.splice(items.indexOf(leadEntry), 1);
  } else leadEntry = null;
  const rows = items => {
    const result = list();
    result.append(...items.map(item => item.row()));
    return result;
  };
  // REG-FORM-ONLY: 17 of the 27 rows of HP in battlecats had the same sentence.
  // It is the heading of its rows, which then differ by name and address.
  const rowsByReason = items => {
    const result = list(), same = new Map();
    for (const item of items) same.set(item.why, [...(same.get(item.why) ?? []), item]);
    for (const [why, group] of same) {
      result.append(el('li', 'grp', `${why} (${group.length})`), ...group.map(item => item.row(true)));
    }
    return result;
  };
  const original = el('div');
  // REG-AUTO-STRUCTURE (tests/ui/investigation-candidate-presentation.test.mjs):
  // forty text hits could bury a single explained observation. Preview one
  // per group, without assigning a rank or duplicating filter results.
  const preview = items => {
    const index = items.findIndex(item => item.preview);
    if (index < 0 && groups.main.length) return [];
    return items.splice(Math.max(0, index), 1);
  };
  const namePreview = preview(groups.names);
  const visible = [...(leadEntry ? [leadEntry] : []), ...groups.main.slice(0, 3), ...namePreview, ...groups.references.splice(0, 1),
    ...(showStructure ? groups.structure.splice(0) : preview(groups.structure)), ...groups.main.slice(3)];
  if (!visible.length && groups.callees.length) visible.push(groups.callees.shift());
  // REG-GOAL-COUNTS: 40 ranked names yield one preview and 39 folded
  // rows. The pre-cutoff total is for all groups, excluding extra leads.
  const count = el('div', 'hint inv-candidate-count');
  const folded = new Map();
  const totals = [];
  if (ranked && Number.isSafeInteger(ranked.total) && ranked.total >= 0) {
    const total = ranked.total.toLocaleString('en-US');
    totals.push(pick(`順位付け対象 ${total} 件`, `${total} ranked`));
    const names = candidates.filter(c => c.reasons?.some(reason =>
      ['name-match', 'class-owner'].includes(typeof reason === 'string' ? reason : reason?.code))).length;
    if (names) totals.push(pick(`一覧内の名前一致 ${names} 件`, `${names} name matches in list`));
    const extra = ranked.numericLeadCount;
    if (extra > 0) totals.push(pick(`構造候補を ${extra} 件追加`, `${extra} additional structural leads`));
    if (ranked.notes?.some(n => n === 'name-matches-capped' || n === 'class-owner-matches-capped')) {
      totals.push(pick('名前の一致は上限あり', 'Name matches limited'));
    }
    if (ranked.notes?.includes('query-terms-capped')) totals.push(pick('長い質問のため主な語だけで検索', 'Only the main words of this long question were used'));
    const stored = storedValueNote(ranked.notes, ranked.coverageGaps?.storedValues);
    about = [...about, stored, ...supportingGapNotes(ranked.coverageGaps)].filter(Boolean);
  }
  let filtered = null;
  const updateCount = () => {
    let shown = visible.length;
    for (const [details, size] of folded) if (details.open) shown += size;
    shown = filtered ?? shown;
    const rest = filtered == null ? entries.length - shown : 0;
    count.textContent = [pick(`${shown} 件表示 / 一覧 ${entries.length} 件`, `${shown} shown / ${entries.length} listed`),
      ...(rest > 0 ? [pick(`残り ${rest} 件は一覧の下に折りたたみ`, `${rest} folded below the list`)] : [])].join(' · ');
  };
  if (visible.length) original.append(rows(visible));
  // REG-HEADLINE-RANK (tests/ui/investigation-candidate-presentation.test.mjs):
  // for HP in battlecats the card named sub_100062184 and #1 was sub_1002215B4.
  if (leadEntry && groups.main.length) {
    original.prepend(el('div', 'hint cand-order', pick('#1 からは、手がかりの多い順に並べた別の関数です。',
      'From #1 on are other functions, by the score of their clues.')));
  }
  for (const [items, label] of [
    [groups.names, pick('名前の一致', 'Name matches')],
    [groups.references, pick('文字列の参照のみ', 'Text references only')],
    [groups.structure, pick('構造からの候補', 'Structural leads')],
    [groups.callees, pick('候補から呼ばれる関数', 'Called by a match')],
    [groups.form, pick('手がかりが形だけの候補', 'Matched by form only')],
  ]) {
    if (!items.length) continue;
    const more = el('details', 'auto-secondary');
    const summary = el('summary');
    summary.append(el('span', null, `${label} (${items.length})`));
    if (items === groups.names && namePreview.length) summary.append(pick(' ＋ 上に1件', ' + 1 above'));
    more.append(summary);
    if (items === groups.form) {
      more.append(para(pick('値を書き換える形をしているだけで、質問との結び付きは見つかっていません。',
        'These only have the form of code that changes a value. Nothing found ties them to the question.'), 'sub'));
      // The only rows there are must not wait behind a heading.
      if (!visible.length) more.open = true;
    }
    more.append(items === groups.form ? rowsByReason(items) : rows(items));
    folded.set(more, items.length);
    more.addEventListener('toggle', updateCount);
    original.append(more);
  }
  if (ranked) {
    updateCount();
    // How the list was made belongs to the list, not above its rows.
    const line = el('div', 'rs-list-count');
    line.append(count);
    const words = [...(totals.length ? [totals.join(' · ')] : []), ...about];
    if (words.length) line.append(noteButton(words, { label:pick('一覧の作り方', 'How this list was made') }));
    host.append(line);
  }
  if (entries.length <= 8 && !groups.callees.length) {
    host.append(original);
    return ranks;
  }
  const field = el('div', 'field');
  const input = el('input');
  input.type = 'search';
  input.placeholder = pick('候補を絞り込む', 'Filter candidates');
  input.setAttribute('aria-label', input.placeholder);
  input.autocapitalize = 'off';
  input.spellcheck = false;
  const results = el('div');
  results.append(original);
  input.addEventListener('input', () => {
    const query = input.value.trim().normalize('NFC').toLowerCase();
    if (!query) { filtered = null; updateCount(); results.replaceChildren(original); return; }
    const hits = entries.filter(entry => entry.text.includes(query));
    filtered = hits.length;
    updateCount();
    results.replaceChildren(hits.length ? rows(hits)
      : para(pick('一致する候補はありません', 'No matching candidates')));
  });
  field.append(input);
  host.append(field, results);
  return ranks;
}

// #9993: a continuation belongs to this sheet and binary, even after an await.
function scanActions(app, host, sheet, signal, isCurrentBinary, reopen, overview = false) {
  const current = () => !signal.aborted && sheet.root.isConnected && isCurrentBinary();
  const resume = strings => async () => {
    if (!current()) return;
    const count = strings?.length;
    try {
      // REG-GOAL-CURSOR (investigation-candidate-presentation.test.mjs):
      // manual goals may be displaying a shared automatic WASM prefix.
      await investigationServiceFor(app).continueStrings({ signal, autoWasm:overview || strings?.__hexAutoWasm === true });
    } catch (error) {
      if (current() && !isAbort(error)) toast(pick('文字列の続きの解析に失敗しました。', 'Continuing the string scan failed.'));
      return;
    }
    if (current()) reopen(count);
  };
  const failed = error => {
    if (!current() || isAbort(error)) return;
    // REG-GOAL-SCAN-STOP (tests/ux-a5-cancel-classtree-pinpoint.test.mjs):
    // A paused 1/15 scan can coexist with a failed valueShapes worker.
    // Only an explicit stop on this cursor is resumable. Never publish a
    // synthetic report or downgrade AUTO_WASM_REQUIRED to a string limit.
    const code = error?.code ?? error?.reason ?? error?.message;
    const strings = app.stringIndex;
    const canResume = index => !error?.stale && index?.complete === false && index.canContinue === true
        && Number.isSafeInteger(index.__hexEpoch) && index.__hexEpoch === app.backend?.gen
        && (!overview || index.__hexAutoWasm === true);
    const resumable = canResume(strings);
    if (resumable && (code === 'strings-partial' || (['input-budget', 'result-budget', 'result-limit', 'heap-budget'].includes(code)
          && code === strings.truncationReason))) {
      sheet.setTitle(pick('解析結果は一部のみです', 'Partial results'));
      host.replaceChildren(para(pick('文字列の走査が未完了のため、目的別の候補はまだ表示できません。',
        'Goal matches are unavailable while the string scan is incomplete.')));
      appendCompleteness(host, { completeness:{complete:false, reasons:[code]}, context:{strings} },
        {app, onContinue:resume(strings)});
      return;
    }
    if (overview) sheet.setTitle(pick('解析を完了できませんでした', 'Analysis failed'));
    if (code === 'AUTO_WASM_REQUIRED') {
      host.replaceChildren(para(error.domain === 'valueShapes'
        ? pick('WASM で値の変化を解析できませんでした。ページを再読み込みしてください。', 'WASM could not analyse value changes. Reload the page and try again.')
        : pick('必要な WASM 処理を実行できませんでした。ページを再読み込みしてください。', 'A required WASM operation failed. Reload the page and try again.')));
      // The independent valueShapes request may reject before the scan publishes.
      const offerContinuation = () => {
        const index = app.stringIndex;
        if (current() && canResume(index)) appendCompleteness(host,
          { completeness:{complete:false, reasons:['strings-partial']}, context:{strings:index} },
          {app, onContinue:resume(index)});
      };
      if (resumable) offerContinuation();
      else if (app.stringsBusy && app.stringsBusyEpoch === app.backend?.gen) {
        void app.stringsBusy.then(offerContinuation, () => {}); // Keep the original WASM error on scan failure.
      }
      return;
    }
    const retryBtn = el('button', 'ui-primary-action', pick('再試行', 'Retry'));
    retryBtn.type = 'button';
    retryBtn.addEventListener('click', () => { if (current()) reopen(); });
    const reason = error?.stale ? error.message : code;
    host.replaceChildren(reasonText(reason) ? statusNotice(reason) : para(pick('コードと関数は閲覧できます。目的別の候補は取得できませんでした。', 'Code and functions are available. Goal matches could not be loaded.')), retryBtn);
  };
  return {resume, failed};
}

// REG-DROP-CLASS-LABELS: a class name does not establish a function ranking.
async function appendProbabilityClasses(host, app, classes, current) {
  const { probabilityClassLabels } = await import('../../analysis/auto-query.js');
  const related = await probabilityClassLabels(classes, () => !current());
  if (!current() || !related.length) return false;
  const links = list();
  for (const cls of related) {
    const name = cls.className || cls.name;
    const count = cxxVirtualCount(cls);
    links.append(tapRow(name, {
      sub:pick(`仮想関数 ${count} 件`, `${count} virtual functions`), right:'›',
      onTap:async () => {
        const { showClass } = await import('../../panels.js');
        if (current()) showClass(app, name, 'cxx', cls);
      },
    }));
  }
  host.append(el('div', 'sec-title', pick('関連するクラス名（用途は未確認）', 'Related class names (unverified)')),
    para(pick('調べた範囲でドロップ率に直接一致する関数はありません。次の名前は確率に関係しますが、何の確率かは未確認です。',
      'No direct function match in the scanned data. These names suggest probabilities, but their purpose is unknown.')), links);
  return true;
}

export function showCandidates(app, goal, previousCount = null) {
  if (!goal) return null;
  app.lastGoal = goal;
  notifyMission();
  void app.persistAnalysisSession?.(['lastGoal']);
  const { initialGen, isCurrentBinary } = capturePanelBinary(app);
  const controller = new AbortController();
  const sheet = new Sheet(goalLabel(goal), { onClose:() => controller.abort('candidate-sheet-closed') });
  const caution = serverDecisionNote(goal);
  if (caution) sheet.body.append(el('p', 'hint cand-caution', caution));
  const progress = progressView(sheet.body, () => { controller.abort('user-cancelled'); sheet.close(); });
  const host = el('div'); sheet.body.append(host);
  const actions = scanActions(app, host, sheet, controller.signal, isCurrentBinary, count => {
    sheet.destroy();
    showCandidates(app, goal, count);
  });

  // REG-ASK-WHILE-INDEXING (tests/ui/investigation-candidate-presentation.test.mjs):
  // a question asked right after opening YWP ran for 90 s and ended in "the
  // analysis changed, try again", because the function index had been published
  // meanwhile. The file is the same, so ask again here instead of the reader.
  let reruns = 0;
  const run = () => investigationServiceFor(app).investigate(goal, {
    signal:controller.signal,
    onProgress:(value) => { if (isCurrentBinary()) progress.update(value); },
  }).then(async (result) => {
    progress.done();
    if (controller.signal.aborted || !sheet.root.isConnected || !isCurrentBinary()) return;
    const candidates = result.ranked?.candidates || [];
    const functionCandidates = candidates.filter((candidate) => navigableAddress(candidate?.addr) != null);
    const supportedCandidates = functionCandidates.filter((candidate) => !candidate.structuralOnly);
    const pin = result.pin;
    // REG-HEADLINE-MEASURED (tests/ui/investigation-candidate-presentation.test.mjs):
    // "ambiguous" means that several answers were equally strong. For コイン in
    // bainary-test it named sub_100424FC8, which only shows texts, above row #1,
    // which writes the value saved as "coin"; for 即終了 it named x0 + 8 above the
    // function that counts the shared time down. Such a first row leads instead.
    // The verdict stays "ambiguous", and the undecided answer is still listed.
    const measured = pin?.verdict === VERDICT.AMBIGUOUS && supportedCandidates[0]?.reasons?.some(reason =>
      reason.code === 'countdown' || (reason.code === 'state-key' && reason.detail?.writes)) ? supportedCandidates[0] : null;
    const shown = measured && navigableAddress(pin.top?.addr) !== navigableAddress(measured.addr)
      ? { kind:'function', verdict:pin.verdict, top:{ ...measured, kind:'function' } } : pin;
    const recordEvidence = (ranks = null) => recordPinpointEvidence(app?.pinpointEvidence, { goal, query: goal?.text || goalLabel(goal) || '', epoch: initialGen ?? app?.backend?.gen ?? 0, candidates:supportedCandidates, pinpointResult: pin, ranks });
    recordEvidence();
    const findCandidateByAddr = (targetAddr) => {
      const target = navigableAddress(targetAddr);
      return target == null ? null : functionCandidates.find((c) => navigableAddress(c.addr) === target) || null;
    };
    const openCandidateFunction = (targetAddr, candidate = null, tab = 'pseudocode', at = null) => {
      targetAddr = navigableAddress(targetAddr);
      if (targetAddr == null) return;
      const resolvedCandidate = candidate || findCandidateByAddr(targetAddr);
      const matchedPin = pinpointMatchesAddress(pin, targetAddr) ? pin : null;
      app.lastGoalContext = {
        targetAddr: BigInt(targetAddr),
        goal,
        candidate: resolvedCandidate,
        pinpoint: matchedPin,
        fields: result.context?.fields || null,
        setAt: Date.now(),
      };
      notifyMission();
      openFunction(app, sheet, targetAddr, tab, isCurrentBinary, at);
    };
    const resolveAnswer = (answerPin) => {
      const top = answerPin?.top;
      const directAddress = navigableAddress(top?.addr ?? top?.function ?? top?.address);
      const strongest = top && answerPin.verdict !== VERDICT.NONE
        ? describeStrongestAnswer(app, goal, answerPin, directAddress != null ? functionCandidates : [])
        : null;
      const answerField = strongest?.answerField ?? null;
      const isLocation = answerPin?.kind === 'location' || top?.kind === 'location';
      const locationAccess = isLocation
        ? (Array.isArray(top?.functions)
            ? top.functions.map(fn => navigableAddress(fn?.addr)).find(addr => addr != null) ?? null
            : null)
          ?? (validatedLocationSiteAddresses(top).map(navigableAddress).find(addr => addr != null) ?? null)
        : null;
      const jumpAddress = strongest && !answerField
        ? (directAddress ?? locationAccess ?? navigableAddress(top.representativeAddr) ?? navigableAddress(top.examples?.[0]?.fnVa))
        : null;
      return { top, directAddress, strongest, answerField, isLocation, jumpAddress };
    };
    const { top, directAddress, strongest, answerField, isLocation, jumpAddress } = resolveAnswer(shown);
    let leadInstruction = null;
    const hasAnswer = answerField || jumpAddress != null;
    if (hasAnswer) {
      const answer = el('section', 'answer-summary rs-detail');
      // REG-CANDIDATE-CONFIDENCE (tests/ux-a5-cancel-classtree-pinpoint.test.mjs):
      // A likely or ambiguous match is an investigation lead, not a finding.
      const confirmed = shown.verdict === VERDICT.CONFIRMED;
      answer.append(el('h3', null, answerField
        ? confirmed ? pick('見つかったフィールド', 'Field result') : pick('フィールドの候補', 'Field candidate')
        : isLocation
          ? confirmed ? pick('見つかったメモリ位置', 'Memory location result') : pick('メモリ位置の候補', 'Memory location candidate')
          : confirmed ? pick('最も強い答え', 'Strongest answer') : pick('関数の候補', 'Function candidate')));
      const { title, addrText, strongestReason } = strongest;
      const headingText = addrText && !title.includes(addrText) ? `${title} (${addrText})` : title;
      answer.append(el('div', 'fn-name', headingText));

      const ownerStart = address => editedFunction(app.symbols, address)?.start ?? null;
      // Only a site recorded with the field itself; a ranked function is not one.
      const claim = { source:{ goal, top }, address:null, verdict:shown.verdict };
      const fieldSite = answerField ? findingCodeSite(claim, { ownerStart }) : null;
      const target = fieldSite?.functionStart ?? jumpAddress;
      const conclusion = fieldSite ? claimConclusion(claim, { goal:goalLabel(goal), subject:title,
        role:siteRole(claim, fieldSite), functionName:functionLabel(app, target) }) : '';
      const line = el('div', 'hint', [verdictLabel(shown.verdict), conclusion || strongestReason || locationProof(top)].filter(Boolean).join(pick('：', ': ')));
      line.setAttribute('data-verdict', String(shown.verdict));
      answer.append(line);
      if (!confirmed && !answerField && strongest.formOnly) {
        const caution = el('div', 'hint cand-caution', pick('質問との結び付きは見つかっていません。', 'Nothing found ties this to the question.'));
        caution.append(noteButton(pick('値の扱い方の形だけで選んだ候補です。', 'It was chosen only by how it handles a value.')));
        answer.append(caution);
      }
      if (target != null) {
        // REG-SAVED-VALUE-ANSWER: the write itself, not only its function.
        const site = isLocation ? (top.sites || []).find(row => navigableAddress(row?.addr) === jumpAddress) : null;
        // REG-ANSWER-PATCH-SITE (tests/answer-patch-site.test.mjs): Patch
        // opened at the function start, `sub sp, sp, #0x10` for the money
        // answer of battlecats. The reasons name the instruction.
        const code = fieldSite ? { address:fieldSite.address, recorded:fieldSite.address !== target }
          : answerInstruction(top, BigInt(jumpAddress), { ownerStart });
        if (code?.recorded) leadInstruction = code.address;
        const facts = [];
        const writeAddress = navigableAddress(site?.firstStore) ?? null;
        if (writeAddress != null) facts.push([writeAddress, pick('書き込む命令: ', 'Writing instruction: ') + safeAddrHex(writeAddress)]);
        // REG-MEMBER-MASKED: a call that gets the value stored is a place to read, not one to patch.
        const storeCall = navigableAddress(site?.storeCall) ?? null;
        if (storeCall != null) facts.push([storeCall, pick('保存する処理を呼ぶ命令: ', 'Calls the code that stores it: ') + safeAddrHex(storeCall)]);
        if (!isLocation && code?.recorded) {
          facts.push([code.address, pick('値を扱う命令: ', 'Instruction that handles the value: ') + safeAddrHex(code.address)]);
        }
        if (isLocation) {
          facts.push([null, pick('アクセス関数: ', 'Access function: ') + functionLabel(app, jumpAddress) + ' (' + safeAddrHex(jumpAddress) + ')']);
        }
        // The instruction of the first fact is shown as code, as on the page of a finding.
        const owner = code?.recorded ? ownerStart(code.address) : null;
        for (const [address, words] of facts) {
          answer.append(address != null && address === code?.address && owner != null
            ? codePlate(app, { address, functionStart:owner }, { name:functionLabel(app, owner), title:words,
              onOpen:() => openAddress(app, sheet, address, isCurrentBinary) })
            : el('div', 'hint rs-fact', words));
        }
        const quick = el('div', 'inv-actions-row');
        quick.classList.add('rs-actions');
        quick.append(uiButton(pick('コードを開く', 'Open code'), { cls:'ui-primary-action',
          onClick:() => openCandidateFunction(target, null, 'pseudocode', code?.address) }));
        const tools = el('div', 'rs-tools');
        tools.append(
          toolButton(pick('アセンブリ', 'Assembly'), 'code', () => openAddress(app, sheet, code?.address ?? target, isCurrentBinary)),
          toolButton(pick('書き換える', 'Patch'), 'patch', async () => {
            const place = BigInt(code?.address ?? target);
            const start = code?.recorded ? await patchStart(app, place, code.argument) : { address:place };
            if (!isCurrentBinary()) return;
            openAddress(app, sheet, start.address, isCurrentBinary);
            showPatchEditor(app, start.address, null, { valueSite:place, argument:code?.argument });
          }),
          toolButton(pick('呼び出し', 'Calls'), 'callers', () => openCandidateFunction(target, null, 'calls')),
          saveButton(app, target, functionLabel(app, target)),
        );
        quick.append(tools);
        answer.append(quick);
        if (isLocation && top.masked) answer.append(...maskedValue(top.masked, (addr, at) => openCandidateFunction(addr, null, 'pseudocode', at)));
      }
      const evidence = claimEvidence(claim);
      if (evidence.length > 1) {
        const why = el('details', 'rs-answer-why');
        why.append(el('summary', null, pick(`理由を見る（${evidence.length} 件）`, `Why (${evidence.length})`)),
          evidenceView(evidence, address => openAddress(app, sheet, address, isCurrentBinary)));
        answer.append(why);
      }
      if (answerField) {
        const fieldRow = list();
        fieldRow.append(tapRow(pick('このフィールドを使う場所', 'Where this field is used'), {
          right:'›', onTap:() => showField(app, answerField.className, answerField.field),
        }));
        answer.append(fieldRow);
      }
      if (shown !== pin) {
        const other = resolveAnswer(pin);
        if (other.answerField || other.jumpAddress != null) {
          const rows = list();
          rows.append(tapRow(other.strongest.title, {
            sub:[other.answerField ? pick('別の候補（フィールド）', 'Another candidate (field)')
              : other.isLocation ? pick('別の候補（メモリ位置）', 'Another candidate (memory location)') : pick('別の候補（関数）', 'Another candidate (function)'),
              other.strongest.strongestReason].filter(Boolean).join(' · '),
            right:'›', onTap:() => other.answerField ? showField(app, other.answerField.className, other.answerField.field)
              : openCandidateFunction(other.jumpAddress, null, 'pseudocode'),
          }));
          answer.append(rows);
        }
      }
      host.append(answer);
    }
    // Show the actual literal independently of the best function. The
    // saved key in a reason is not itself proof of a string address.
    // REG-LITERAL-PRIORITY (investigation-candidate-presentation): broad
    // money synonyms filled the first three slots before the literal coin.
    // Keep the real address. A substring is not a standalone literal.
    const requested = String(goal.text || '').trim().toLowerCase();
    const direct = new Map(), exact = new Map(), related = new Map();
    const words = (goal.extraTerms || []).map(term => String(term.word ?? '').toLowerCase());
    const order = label => {
      const i = words.indexOf(label.toLowerCase());
      return i < 0 ? Infinity : i;
    };
    for (const match of result.ranked?.matchedStrings || []) {
      if (typeof match?.text !== 'string' || !match.text) continue;
      const at = navigableAddress(match.addr);
      if (at == null) continue;
      const value = match.text.toLowerCase();
      const term = String(match.term || '').toLowerCase();
      if (value === requested) { direct.set(match.text, at); break; }
      if (term && value === term) {
        if (!exact.has(match.text)) {
          exact.set(match.text, at);
          if (exact.size > 3) {
            const last = [...exact.keys()].sort((a,b) => order(a) - order(b)).pop();
            exact.delete(last);
          }
        }
      } else if (related.size < 3 && term && value.includes(term) && !referencedType(match.text)) {
        const label = evidenceExcerpt(match.text, 72, term);
        if (label && !related.has(label)) related.set(label, at);
      }
    }
    const literals = direct.size ? direct : exact.size ? exact : related;
    if (literals.size) {
      const rows = list();
      rows.append(groupRow(literals === related ? pick('関連語を含む文字列', 'Strings containing related terms') : pick('一致した文字列', 'Matching strings')));
      for (const [literal, addr] of [...literals].sort(([a],[b]) => order(a) - order(b))) {
        rows.append(tapRow(literal, {mono:true, sub:addrHex(addr),
          onTap:() => openAddress(app, sheet, addr, isCurrentBinary)}));
      }
      host.append(rows);
    }
    // What is missing qualifies the answer and the list, so it stands between them.
    appendCompleteness(host, result, { app, previousCount, onContinue:actions.resume(result.context?.strings) });

    appendJevAlternativeAction(app, goal, pin, host, controller.signal, {
      rankedCandidates: supportedCandidates,
      onOpenFunction: (addr) => openCandidateFunction(addr, null, 'pseudocode'),
    });

    if (!functionCandidates.length) {
      const current = () => !controller.signal.aborted && sheet.root.isConnected && isCurrentBinary();
      const classes = result.context?.cxxRtti?.classes;
      const hasRelated = goal.dropProbability && !answerField && jumpAddress == null && classes?.length
        && await appendProbabilityClasses(host, app, classes, current);
      if (!current()) return;
      // REG-FREE-TERM (tests/ui/investigation-candidate-presentation.test.mjs):
      // An unrecognized phrase can be just one text term, not a behavior.
      // Report a miss only for the current scan, not the entire file.
      if (!hasRelated && !answerField && jumpAddress == null && result.context?.strings?.complete === false) {
        host.append(para(pick('走査済みの範囲に開ける関数候補はありません。', 'No navigable function candidates in the scanned data.')));
      } else if (!hasRelated && !answerField && jumpAddress == null && goal.free && goal.query?.userPhrase &&
          !goal.query.action && !goal.query.event && goal.extraTerms?.length === 1 &&
          result.ranked?.matchedStrings?.length === 0) {
        const term = clipDetail(goal.extraTerms[0].word);
        host.append(para(pick(`調べた範囲に「${term}」と一致する文字列はありません。対象名を指定してください。`,
          `No text matched “${term}” in the scanned data. Try the name of the object.`)));
      } else if (!hasRelated && (answerField || jumpAddress == null)) {
        const none = para(answerField
          ? pick('関数候補一覧は 0 件です。フィールドへのアクセス箇所は上の項目から確認できます。', 'There are no ranked function candidates. Use the field action above to inspect its accesses.')
          : pick('開ける関数候補はまだありません。別の言い方や英単語で試してください。', 'No navigable function candidates yet. Try different keywords.'));
        if (answerField && shown?.verdict !== VERDICT.CONFIRMED) none.append(noteButton(staticEvidence([], top)));
        host.append(none);
      }
      const stored = storedValueNote(result.ranked?.notes, result.ranked?.coverageGaps?.storedValues);
      for (const line of [stored, ...supportingGapNotes(result.ranked?.coverageGaps)]) if (line) host.append(el('p', 'hint', line));
      appendLeadSampling(host, result);
      return;
    }
    host.append(el('div', 'sec-title', pick('関数候補一覧', 'Ranked function candidates')));
    const unsettled = shown?.verdict !== VERDICT.CONFIRMED && !functionCandidates.some(row => row.verdict === VERDICT.CONFIRMED);
    const ranks = appendCandidateList(host, app, functionCandidates, openCandidateFunction, {
      explicitLabel:!!goal.literalLabel, ranked:result.ranked,
      about:[
        // The list ranks functions, so a field is never its first row.
        ...(answerField ? [pick('この一覧は関数の候補です。上のフィールドとは別に並べているので、#1 と一致するとは限りません。',
          'This list ranks functions apart from the field above, so its #1 need not be about the field.')] : []),
        ...(unsettled ? [staticEvidence(functionCandidates, hasAnswer ? top : null)] : []),
      ],
      lead:jumpAddress != null ? {
        address:jumpAddress, at:leadInstruction, location:isLocation, confirmed:shown.verdict === VERDICT.CONFIRMED,
        reasons:Array.isArray(top.reasons) ? top.reasons : [],
      } : null,
      answer:strongest && directAddress != null && !isLocation && !answerField
        && shown.kind !== 'field' && top.kind !== 'field'
        ? {address:directAddress, verdict:shown.verdict, title:strongest.title} : null,
    });
    // REG-EVIDENCE-RANK (tests/ui/evidence-rank.test.mjs): the evidence tab called row #1 "rank #3".
    recordEvidence(ranks);
    // How the scan was sampled qualifies the list; it is not the answer to lead with.
    appendLeadSampling(host, result);
  }).catch((error) => {
    if (error?.stale && reruns < 2 && !controller.signal.aborted && sheet.root.isConnected && isCurrentBinary()) {
      reruns++;
      return run();
    }
    progress.done();
    actions.failed(error);
  });
  run();
  return sheet;
}

export function showOverview(app, options = {}, previousCount = null) {
  const { onReport, onPartialClose } = options;
  if (!app.store.get('fileInfo')) { toast(pick('先にファイルを開いてください。', 'Open a file first.')); return null; }
  const { isCurrentBinary } = capturePanelBinary(app);
  const controller = new AbortController();
  let partialReport = null;
  const sheet = new Sheet(pick('このアプリを解析しています…', 'Analysing application…'), {
    onClose: () => {
      controller.abort('overview-sheet-closed');
      if (partialReport && app.autoReport === partialReport && isCurrentBinary()) onPartialClose?.();
    },
  });
  const progress = progressView(sheet.body, () => { controller.abort('user-cancelled'); sheet.close(); }, {
    note:pick(
      '大きなファイルでは数分以上かかることがあります。閉じると止まります。',
      'Large files can take several minutes. Closing this stops the scan.',
    ),
  });
  const host = el('div'); sheet.body.append(host);
  const actions = scanActions(app, host, sheet, controller.signal, isCurrentBinary, count => {
    partialReport = null;
    sheet.destroy();
    showOverview(app, options, count);
  }, true);

  // REG-RESULTS-AFTER-EDIT (tests/claude-review-agent-b.test.mjs): saving an edit
  // moves the snapshot while the new analysis runs. The file is the same, so
  // ask again here, as a question does, instead of "the analysis changed".
  let reruns = 0;
  const run = () => investigationServiceFor(app).overview({
    completeScan:true,
    signal:controller.signal,
    onProgress:(value) => { if (isCurrentBinary()) progress.update(value); },
  }).then((result) => {
    progress.done();
    if (controller.signal.aborted || !sheet.root.isConnected || !isCurrentBinary()) return;
    const partial = result.completeness?.complete === false || result.report?.truncated || result.report?.unexamined?.length
      || result.report?.stats?.capped === true || result.report?.stats?.statsComplete === false;
    sheet.setTitle(partial ? pick('解析結果は一部のみです', 'Partial results') : pick('このアプリを解析しました', 'Application overview'));
    app.autoReport = { report:result.report, key:result.context.region?.id ?? null, gen:app.symbols?.gen, snapshotId:result.snapshotId };
    app._syncAutoReportWasmAnalysis?.(result.report);
    void app.persistAnalysisSession?.(['autoReport', 'lastGoal']);
    if (typeof document !== 'undefined' && typeof CustomEvent === 'function') {
      document.dispatchEvent(new CustomEvent('hex:auto-report-updated', {
        detail: { snapshotId: result.snapshotId ?? null, automatic: false },
      }));
    }
    // REG-FINDING-TO-CODE: only a successful current run owns navigation.
    // A partial result must keep the continuation and its cancellation signal.
    if (partial) partialReport = app.autoReport;
    if (!partial && onReport) {
      sheet.close();
      onReport();
      return;
    }
    appendCompleteness(host, result, { app, previousCount, onContinue:actions.resume(result.context?.strings) });
    const report = result.report;
    const summary = list();
    const functionTotal = Number(app?.symbols?.functionCount ?? report?.stats?.functions ?? 0);
    summary.append(tapRow(pick('関数', 'Functions'), { right:functionTotal.toLocaleString(), disabled:true }));
    summary.append(tapRow(pick('文字列', 'Strings'), { right:Number(report?.stats?.strings ?? 0).toLocaleString(), disabled:true }));
    summary.append(tapRow(pick('呼び出し', 'Calls'), { right:Number(report?.stats?.calls ?? 0).toLocaleString(), disabled:true }));
    summary.append(tapRow(pick('参照', 'References'), { right:Number(report?.stats?.refs ?? 0).toLocaleString(), disabled:true }));
    const stored = storedValueNote(report?.notes, report?.coverageGaps?.storedValues);
    if (stored) summary.append(tapRow(stored, { disabled:true }));
    for (const line of supportingGapNotes(report?.coverageGaps)) summary.append(tapRow(line, { disabled:true }));
    if (report.unexamined?.length) {
      summary.append(tapRow(pick('未調査の項目', 'Goals not examined'), { right:String(report.unexamined.length), disabled:true }));
    }
    host.append(summary);

    const goals = groupReportRows([...(report?.confirmed || []), ...(report?.pinned || []), ...(report?.goals || [])]);
    const findings = groupReportRows(report?.findings || []);
    const appendGoals = (parent, items) => {
      if (!items.length) return;
      const rows = list();
      for (const item of items) {
        const pin = item?.pinned ?? item;
        const top = pin?.top;
        const target = fieldOf(top);
        // T5-01 (tests/fe-sweep-r1-track-05.test.mjs): a function goal
        // can carry its address only in best. A field or location must
        // never borrow the address of a different, ranked function.
        const address = top?.kind === 'field' || top?.kind === 'location'
          ? null : top?.addr ?? item?.best?.addr ?? item?.addr ?? item?.address;
        const verdict = pin?.verdict ?? item?.verdict;
        const label = item?.goal ? goalLabel(item.goal) : pick('解析結果', 'Finding');
        if (target) {
          rows.append(tapRow(label, {
            sub:`${fieldLabel(target)} · ${verdictLabel(verdict)}`,
            right:'›',
            onTap:() => showField(app, target.className, target.field),
          }));
          continue;
        }
        const preset = address == null ? reportPreset(item) : null;
        if (preset) {
          rows.append(tapRow(label, {
            // REG-SAVED-VALUE-ANSWER: the report knows the place already, so it says so.
            sub:[savedPlace(top)?.label, verdictLabel(verdict)].filter(Boolean).join(' · '),
            right:pick('個別に調べる', 'Investigate goal'),
            onTap:() => {
              if (!controller.signal.aborted && isCurrentBinary()) showCandidates(app, preset);
            },
          }));
          continue;
        }
        rows.append(tapRow(label, {
          sub:address != null ? `${functionLabel(app, address)} · ${pick('関数', 'Function')} ${safeAddrHex(address)} · ${verdictLabel(verdict)}` : verdictLabel(verdict),
          right:address != null ? '›' : '',
          disabled:address == null,
          onTap:address != null ? () => openFunction(app, sheet, address, 'pseudocode') : null,
        }));
      }
      parent.append(rows);
    };
    const appendFindings = (parent, items) => {
      if (!items.length) return;
      const rows = list();
      for (const finding of items) {
        const users = Array.isArray(finding.users) ? finding.users.length : null;
        const usage = users == null ? '' : users ? pick(` · 参照元 ${users} か所`, ` · ${users} references`) : pick(' · 参照元未確認', ' · no known references');
        rows.append(tapRow(String(finding.text || finding.id || pick('手がかり', 'Evidence')), {
          sub:finding.addr != null ? safeAddrHex(finding.addr) + usage : '',
          right:finding.addr != null ? '›' : '',
          disabled:finding.addr == null,
          onTap:finding.addr != null ? () => openAddress(app, sheet, finding.addr) : null,
        }));
      }
      parent.append(rows);
    };
    if (goals.main.length) {
      host.append(el('div', 'sec-title', pick('目的ごとの結果', 'Goal results')));
      appendGoals(host, goals.main);
    }
    if (findings.main.length) {
      host.append(el('div', 'sec-title', pick('見つかった手がかり', 'Notable evidence')));
      appendFindings(host, findings.main);
    }
    const structural = (report.structuralLeads ?? []).filter(row =>
      row?.structuralOnly && navigableAddress(row.addr) != null);
    if (structural.length) {
      host.append(el('div', 'sec-title', pick('構造からの候補', 'Structural leads')));
      appendCandidateList(host, app, structural, address => openFunction(app, sheet, address), { showStructure:true });
    }
    let hasLeads = structural.length > 0;
    for (const [key, label] of reportSections(pick)) {
      const count = goals[key].length + findings[key].length;
      if (!count) continue;
      hasLeads = true;
      const more = el('details', 'auto-secondary');
      more.append(el('summary', '', label + ' (' + count + ')'));
      appendGoals(more, goals[key]);
      appendFindings(more, findings[key]);
      host.append(more);
    }
    if (!hasLeads && !goals.main.length && !findings.main.length) {
      host.append(para(partial ? pick('調べた範囲では該当なし', 'No matches in the scanned portion')
        : pick('該当する結果はありません', 'No matches')));
    }
  }).catch((error) => {
    if (error?.stale && reruns < 2 && !controller.signal.aborted && sheet.root.isConnected && isCurrentBinary()) {
      reruns++;
      return run();
    }
    progress.done();
    actions.failed(error);
  });
  void run();
  return sheet;
}
