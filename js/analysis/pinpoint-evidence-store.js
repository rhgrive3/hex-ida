// @ts-check
/*
 * L4 → L5 証拠ストア契約 (docs/lanes/bainary-test-remediation-prompts.md §0.3)。
 * 目的検索（Pinpoint）1 回分の上位候補と根拠を保持し、L5 がダックタイピングで読む。
 */
import { pick } from '../i18n.js';
import { evidenceExcerpt } from '../format.js';
import { reasonText } from '../narrate.js';

function toBigIntOrNull(value) {
  if (value == null) return null;
  if (typeof value === 'bigint') return value >= 0n ? value : null;
  if (typeof value === 'number') return Number.isSafeInteger(value) && value >= 0 ? BigInt(value) : null;
  if (typeof value === 'string') {
    const s = value.trim();
    if (/^(?:\d+|0[xX][0-9a-fA-F]+)$/.test(s)) {
      try {
        const v = BigInt(s);
        return v >= 0n ? v : null;
      } catch { return null; }
    }
  }
  return null;
}

function toAddrKey(addrKey) {
  const b = toBigIntOrNull(addrKey);
  return b != null ? b.toString() : null;
}

// REG-RESULT-HARDENED (tests/ui/issue-bainary-L5-evidence-tab.test.mjs):
// Number(null) fabricated a direct hit, and hop || 1 erased a measured 0.
function hopCount(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function normalizeReason(r) {
  if (!r || typeof r !== 'object') return null;
  const kind = String(r.kind || 'string-ref');
  const text = String(r.text || '');
  const sourceAddress = toBigIntOrNull(r.sourceAddress);
  const hop = hopCount(r.hop);
  const weight = Number.isFinite(Number(r.weight)) ? Number(r.weight) : 0;
  return { kind, text, sourceAddress, hop, weight };
}

function formatHex(addr) {
  return addr != null ? '0x' + addr.toString(16) : '';
}

function reasonFromEvidenceItem(ev) {
  if (!ev || typeof ev !== 'object') return null;
  const code = String(ev.code || '');
  const d = ev.detail && typeof ev.detail === 'object' ? ev.detail : {};
  const weight = Number.isFinite(Number(ev.lr)) ? Math.round(Math.log(Math.max(0.01, Number(ev.lr))) * 100) / 100 : (Number(ev.strength) || 0);
  const hop = hopCount(d.hop);
  const sourceAddress = toBigIntOrNull(d.sourceAddress ?? d.site ?? d.to ?? d.addr);

  if (code === 'fn-string-ref' || code === 'fn-string-exclusive') {
    // REG-EVIDENCE-CUT (tests/evidence-strings.test.mjs): a silent cut at 48
    // showed "… Webview url is not v" as if the program held that text.
    const snippet = d.text ? evidenceExcerpt(d.text, 48, d.term) : '';
    return {
      kind: 'string-ref',
      text: snippet
        ? pick(`文字列 "${snippet}" を参照`, `References string "${snippet}"`)
        : pick('関連する文字列を参照', 'References related string'),
      sourceAddress,
      hop,
      weight,
    };
  }
  if (code === 'fn-field-rmw' || code === 'fn-field-rmw-clamped') {
    const count = Number(d.count) || 1;
    return {
      kind: 'rmw',
      text: code === 'fn-field-rmw-clamped'
        ? pick(`上限/下限クランプ付きの RMW 命令（${count} 件）`, `Clamped read-modify-write (${count})`)
        : pick(`フィールドの RMW 命令（${count} 件）`, `Field read-modify-write (${count})`),
      sourceAddress,
      hop,
      weight,
    };
  }
  if (code === 'fn-store-observed' || code === 'fn-writes-field') {
    const n = Number(d.n ?? d.stores) || 1;
    return {
      kind: 'store',
      text: code === 'fn-writes-field' && d.name
        ? pick(`フィールド ${d.name} へ書き込み（${n} 回）`, `Writes field ${d.name} (${n})`)
        : pick(`メモリ書き込み命令を検出（${n} 回）`, `Store instruction observed (${n})`),
      sourceAddress,
      hop,
      weight,
    };
  }
  if (code === 'fn-callee-match' || code === 'fn-indirect-caller') {
    const edgeKind = d.edgeKind || 'direct';
    const isIndirect = edgeKind !== 'direct' || code === 'fn-indirect-caller';
    const targetHex = formatHex(toBigIntOrNull(d.to));
    const distance = hop == null ? pick('（段数不明）', ' (hops unknown)') : pick(`（${hop}段先）`, ` at hop ${hop}`);
    return {
      kind: isIndirect ? 'indirect-caller' : 'caller-hop',
      text: isIndirect
        ? pick(
          `間接呼び出し（${edgeKind}）${distance}${targetHex ? ` → ${targetHex}` : ''}`,
          `Indirect caller (${edgeKind})${distance}${targetHex ? ` → ${targetHex}` : ''}`,
        )
        : pick(
          `直接呼び出し${distance}${targetHex ? ` → ${targetHex}` : ''}`,
          `Direct caller${distance}${targetHex ? ` → ${targetHex}` : ''}`,
        ),
      sourceAddress,
      hop,
      weight,
    };
  }
  if (code === 'fn-selector' || code === 'fn-name-exact' || code === 'fn-owner-class') {
    const label = d.sel || d.name || d.className || '';
    return {
      kind: 'field-name',
      text: label
        ? pick(`シンボル/セレクタ名一致: ${label}`, `Name/selector match: ${label}`)
        : pick('シンボル/セレクタ名が一致', 'Name/selector match'),
      sourceAddress,
      hop,
      weight,
    };
  }
  if (code === 'fn-shape-site' || code === 'fn-numeric' || code === 'fn-formula-verified') {
    return {
      kind: 'type-fit',
      text: code === 'fn-formula-verified'
        ? pick('計算式と即値が命令に一致', 'Formula constants match instructions')
        : pick('数値・構造パターンが一致', 'Numeric/structural pattern match'),
      sourceAddress,
      hop,
      weight,
    };
  }
  return null;
}

/** REG-EVIDENCE-RAW-CODES: "calls-match: calls-match" told the reader nothing. */
function describeReason(r) {
  const d = r.detail && typeof r.detail === 'object' ? r.detail : {};
  const unnamed = addr => { const at = toBigIntOrNull(addr); return at == null ? undefined : 'sub_' + at.toString(16).toUpperCase(); };
  return reasonText({ ...r, detail:{ ...d, toName:d.toName ?? unnamed(d.to), fromName:d.fromName ?? unnamed(d.from) } });
}

export function extractCandidateReasons(candidate) {
  if (!candidate || typeof candidate !== 'object') return [];
  if (Array.isArray(candidate.pinpointReasons) && candidate.pinpointReasons.length) {
    return candidate.pinpointReasons.map(normalizeReason).filter(Boolean);
  }
  const out = [];
  const seen = new Set();
  for (const ev of candidate.evidence || []) {
    const r = reasonFromEvidenceItem(ev);
    if (!r) continue;
    const key = `${r.kind}:${r.hop}:${r.sourceAddress ?? ''}:${r.text}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(r);
  }
  if (!out.length && Array.isArray(candidate.reasons)) {
    for (const r of candidate.reasons) {
      if (!r) continue;
      const kind = r.code === 'string-ref' || r.code === 'formula' ? 'string-ref'
        : (r.code === 'store' ? 'store' : (r.code === 'name' || r.code === 'field' ? 'field-name' : String(r.code || 'string-ref')));
      const text = r.detail?.text
        ? `"${evidenceExcerpt(r.detail.text, 48, r.detail.term)}"`
        : describeReason(r) || String(r.code || kind);
      out.push({
        kind,
        text,
        sourceAddress: toBigIntOrNull(r.detail?.addr ?? r.detail?.site),
        hop: hopCount(r.detail?.hop ?? r.hop),
        weight: Number(r.points) || 0,
      });
    }
  }
  return out;
}

export function createPinpointEvidenceStore() {
  const entries = new Map();
  // REG-RESULT-HARDENED: 0x1000 can recur on another file or slice.
  // Capture the active source on record, before Evidence is first visited.
  let readSource = null;
  let source = null;
  function syncSource() {
    if (!readSource) return;
    const current = readSource();
    if (source && (current.file !== source.file || current.binaryId !== source.binaryId
        || current.sliceIndex !== source.sliceIndex || current.generation !== source.generation)) {
      entries.clear();
    }
    source = current;
  }

  return {
    bindSource(read) {
      readSource = read;
      syncSource();
    },
    get(addrKey) {
      syncSource();
      const key = toAddrKey(addrKey);
      return key != null ? (entries.get(key) || null) : null;
    },
    list() {
      syncSource();
      return Array.from(entries.values()).sort((a, b) => (a.rank ?? Infinity) === (b.rank ?? Infinity) ? 0 : (a.rank ?? Infinity) - (b.rank ?? Infinity));
    },
    clear() {
      entries.clear();
    },
    record(entry) {
      if (!entry || typeof entry !== 'object') return null;
      const address = toBigIntOrNull(entry.address ?? entry.addr);
      if (address == null) return null;
      syncSource();
      const key = address.toString();
      const normalized = {
        address,
        binaryId:entry.binaryId ?? source?.binaryId ?? null,
        sliceIndex:entry.sliceIndex ?? source?.sliceIndex ?? null,
        goalId: entry.goalId != null ? String(entry.goalId) : null,
        query: String(entry.query ?? ''),
        rank: entry.rank === null ? null : Number.isFinite(Number(entry.rank)) && Number(entry.rank) >= 1 ? Math.trunc(Number(entry.rank)) : (entries.size + 1),
        score: Number.isFinite(Number(entry.score)) ? Number(entry.score) : 0,
        epoch: Number.isSafeInteger(entry.epoch) ? entry.epoch : source?.generation ?? null,
        reasons: Array.isArray(entry.reasons) ? entry.reasons.map(normalizeReason).filter(Boolean) : [],
      };
      entries.set(key, normalized);
      return normalized;
    },
  };
}

export function recordPinpointEvidence(store, {
  goal = null,
  query = '',
  epoch = null,
  binaryId = null,
  sliceIndex = null,
  candidates = [],
  pinpointResult = null,
  maxEntries = 20,
  ranks = null,
} = {}) {
  if (!store || typeof store.clear !== 'function' || typeof store.record !== 'function') return [];
  store.clear();

  const goalId = goal && !goal.free && goal.id ? String(goal.id) : null;
  const queryText = String(query || goal?.text || goal?.ja || goal?.en || '');
  const merged = [];
  const seen = new Set();

  const addCandidate = (c) => {
    if (!c || typeof c !== 'object') return;
    const addr = toBigIntOrNull(c.addr ?? c.address);
    if (addr == null) return;
    const key = addr.toString();
    if (seen.has(key)) return;
    seen.add(key);
    merged.push({ addr, candidate: c });
  };

  if (Array.isArray(pinpointResult?.candidates)) {
    for (const c of pinpointResult.candidates) addCandidate(c);
  }
  if (Array.isArray(candidates)) {
    for (const c of candidates) addCandidate(c);
  }

  const limit = Math.max(1, Number(maxEntries) || 20);
  const recorded = [];
  for (let i = 0; i < merged.length && recorded.length < limit; i++) {
    const { addr, candidate } = merged[i];
    const score = Number.isFinite(Number(candidate.score))
      ? Number(candidate.score)
      : (Number.isFinite(Number(candidate.fusion?.logOdds))
        ? Math.round(Number(candidate.fusion.logOdds) * 100) / 100
        : 0);
    const entry = store.record({
      address: addr,
      goalId,
      query: queryText,
      // REG-EVIDENCE-RANK: the place in the list on screen, or none for a row without a number.
      rank: ranks ? ranks.get(addr.toString()) ?? null : recorded.length + 1,
      score,
      epoch, binaryId, sliceIndex,
      reasons: extractCandidateReasons(candidate),
    });
    if (entry) recorded.push(entry);
  }
  return recorded;
}
