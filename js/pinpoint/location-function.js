// @ts-check
/*
 * Pinpoint location / function 経路と共通ヘルパ（Lane L3: P7 移行モジュール）。
 *
 * 非 field 経路（pinpointLocation, pinpointFunction,
 * groupSites, pickMethodsToRead, detectFieldRmwPatterns）のみを抽出した正規モジュール。
 * field のランキング核（pinpointField / narrowedPriorCount / byRecallLane / bestVerdict）は
 * js/pinpoint/rank-core.js へ単一化済みのため、ここには含めない。
 */
import { utf8ByteLength } from '../core/utf8.js';
import { autoVerificationAllowed } from '../analysis/auto-control-wasm.js';
import { wasmVerifyCandidate } from '../analysis/auto-verify-wasm.js';
import { decodeArm64Behavior } from '../analysis/wasm-behavior-classifier.js';
import { decodeArm64AbiV2Buffer } from '../analysis/wasm-abi-scanner.js';
import { decodeArm64Fingerprint } from '../analysis/wasm-func-fingerprint.js';
import { autoWasmRequired } from '../core/wasm-auto-batch.js';
import { analyzeCryptoInsnDensity } from '../analysis/crypto-entropy.js';
import { scanArm64RmwFields, classifyArm64Behavior, inferArm64Abi, fingerprintArm64Func } from '../analysis/wasm-suite.js';
import {
  matchField, typeFits, matchText, matchName, normalizeFieldName, fieldRole,
  extractCallableLeaf, numericSymbolRole, dedupeFunctionCandidates,
} from '../goals.js';
import { extractCandidateReasons, recordPinpointEvidence } from '../analysis/pinpoint-evidence-store.js';
import { evidence, exclusiveLR, rarityLR, EXCLUSIVE_MAX_STRINGS, isIdentifying, manualEvidence, objectUnknown, VERDICT, verdictRank } from '../evidence.js';
import { verifyFunctionHandlesField, selfRegisters } from '../verify.js';
import { findValueUpdates, constantComparisons, stripHeavyIrRefs } from '../dataflow.js';
import { composePinpointFields } from '../pinpoint-fields.js';
import { vendorsOf, vendorOf, vendorConflicts, vendorOwnsState } from '../vendors.js';
import { evidenceFor as shapeEvidenceFor, byGoal as shapesByGoal } from '../shapes.js';
import { autoChangeAt, autoProofTally, autoShapeTargets } from '../analysis/auto-purpose-wasm.js';
import { describePurpose, changeAt } from '../purpose.js';
import { collectCxxRttiGoalSeeds } from '../analysis/cxx/rtti-goal-seeder.js';
import { expandVaLocalityCoreFunctions } from '../analysis/va-locality-expander.js';
import { WorkBudget } from '../platform/work-budget.js';
import { stringLookup } from '../role.js';

const STRINGS_BY_FN_CACHE = new WeakMap();
/** @param {any} program @param {any} strings */
function getCachedStringsByFunction(program, strings) {
  if (!program || typeof program.collectStringsByFunction !== 'function' || !Array.isArray(strings) || strings.length === 0) {
    return null;
  }
  const hit = STRINGS_BY_FN_CACHE.get(program);
  if (hit && hit.stringsRef === strings && hit.stringsLen === strings.length) return hit.map;
  const map = program.collectStringsByFunction(strings);
  STRINGS_BY_FN_CACHE.set(program, { stringsRef: strings, stringsLen: strings.length, map });
  return map;
}

const MAX_CANDIDATES = 400;
const VERIFY_ROUND = 4;
const MAX_ROUNDS = 3;
function resultLimit(value, fallback = 12) {
  if (value == null) return fallback;
  return Number.isSafeInteger(value) && value >= 0 ? value : fallback;
}

function isCancellationError(err) {
  if (!err || typeof err !== 'object') return false;
  if (err.reason === 'per-function-budget-exceeded' || err.message === 'per-function-budget-exceeded') return false;
  return err.name === 'AbortError'
    || err.code === 'ABORT_ERR'
    || err.code === 'pinpoint-analysis-aborted'
    || err.type === 'cancelled'
    || err.reason === 'cancelled';
}

function spent(o) {
  if (o.autoWasm) return !autoVerificationAllowed(o.budget);
  const b = o.budget;
  if (!b) return false;
  return !(b.left > 0);
}

function charge(o, n) {
  if (o.autoWasm) { autoVerificationAllowed(o.budget, true); return; }
  if (o.budget && o.budget.left != null) o.budget.left -= (n || 1);
}

function methodsOfClass(fields, className) {
  const info = fields ? fields.classInfo(className) : null;
  return info ? (info.methods || []) : [];
}

/**
 * どのメソッドを読むか。全部読むのは重すぎるので、当たりそうなものから。
 *   - 目的の言葉を含むもの（applyDamage: / addCoin:）
 *   - 値を変えそうな動詞（set / add / update / reset / consume / gain）
 *   - それ以外は最初に出てくるもの
 */
export function pickMethodsToRead(methods, goal, n) {
  const scored = [];
  for (const m of methods || []) {
    if (m.addr == null || !m.sel) continue;
    let score = 0;
    if (matchName(goal, m.sel)) score += 3;
    if (/^(set|add|sub|inc|dec|update|apply|consume|gain|use|reset|recover|heal|damage|take|spend|earn)/i.test(m.sel)) score += 2;
    if (/^(?:init(?:$|With|:)|copyWith|encodeWith|(?:dealloc|description|isEqual:?|hash)$)/i.test(m.sel)) score -= 3;
    scored.push({ m, score });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, n).map((x) => x.m);
}

/* ── 「どこを変えればいいか」 ─────────────────────────────
   決まった値について、コード全体からその位置を触っている命令を集め、
   関数ごとにまとめる。同じクラスのメソッドの中にあるものが本命。 */

function accessGroupKey(offset, size) {
  const offKey = offset.toString();
  const wanted = Number(size) || 0;
  return wanted > 0 ? `${offKey}:${wanted}` : offKey;
}

function readAccessGroup(groups, offset, size) {
  if (!groups) return null;
  const offKey = offset.toString();
  const wanted = Number(size) || 0;
  const compKey = wanted > 0 ? `${offKey}:${wanted}` : offKey;
  const hasKey = (k) => (groups.has ? groups.has(k) : Object.hasOwn(groups, k));
  const getKey = (k) => (groups.get ? groups.get(k) : groups[k]);
  if (hasKey(compKey)) {
    const hit = getKey(compKey);
    return Array.isArray(hit) ? hit : null;
  }
  if (compKey !== offKey && hasKey(offKey)) {
    const hit = getKey(offKey);
    if (!Array.isArray(hit)) return null;
    if (wanted <= 0) return hit;
    return hit.filter((site) => site?.size == null || site.size === wanted || (wanted > 8 && site.size === 8));
  }
  return null;
}

async function collectChangeSites(top, o, fields = o.fields) {
  const req = [{ offset: top.offset, size: top.size || 0 }];
  const res = o.signal ? await o.scanAccess(req, { signal: o.signal }) : await o.scanAccess(req);
  const list = readAccessGroup(res, top.offset, top.size || 0) || [];
  return groupSites(list, o.program, fields, top.className);
}

/**
 * 読み書きしている命令を、関数ごとにまとめる。
 * 同じクラスのメソッドの中にあるものが本命なので、それを先頭に持ってくる。
 */
export function groupSites(list, program, fields, className) {
  const byFunc = new Map();

  for (const s of list || []) {
    // REG-LOCATION-RANGE-ONLY (tests/location-write-site.test.mjs): a range
    // for a known start cannot identify the function containing 0x1010.
    // Keep each site separate when the caller only supplies functionRange.
    const fn = typeof program?.functionStartOf === 'function' ? program.functionStartOf(s.addr) : null;
    const key = fn != null ? fn.toString() : 's' + s.addr.toString();
    if (!byFunc.has(key)) {
      const owner = fn != null && fields ? fields.ownerOf(fn) : null;
      byFunc.set(key, {
        addr: fn, owner, first: s.addr, firstStore: null, addrs: [], loads: 0, stores: 0,
        sameClass: !!(owner && className && owner.className === className),
        subclass: !!(owner && className && isRelated(fields, owner.className, className)),
      });
    }
    const e = byFunc.get(key);
    if (s.addr != null && !e.addrs.includes(s.addr)) e.addrs.push(s.addr);
    if (s.kind === 'load') e.loads++; else { e.stores++; e.firstStore ??= s.addr; }
  }

  const out = Array.from(byFunc.values());
  out.sort(bySiteRelevance);
  return out.slice(0, 40);
}

/*
 * REG-LOCATION-WRITE-SITE (tests/location-write-site.test.mjs).
 * STR w8,[x0,x9] with x9=25756 is a proven write to x0@25756, but the
 * displacement scan only sees immediate offsets. Its verified update still
 * names the instruction, so add that writer to the sites it was missing from.
 */
export function writeSites(top, program, fields) {
  const sites = top?.sites || [];
  const known = new Set(sites.flatMap((s) => (s.stores ? (s.addrs?.length ? s.addrs : [s.first]) : [])));
  const missing = [...new Set((top?.updates || []).map((u) => u.store?.address)
    .filter((addr) => typeof addr === 'bigint' && !known.has(addr)))];
  if (!missing.length) return sites;
  const merged = new Map(sites.map((s) => [s.addr ?? s.first, s]));
  for (const group of groupSites(missing.map((addr) => ({ addr, kind: 'store' })), program, fields, top.className)) {
    const key = group.addr ?? group.first, listed = merged.get(key);
    // The function may be listed for its other accesses. It stays one row.
    merged.set(key, listed ? { ...listed, stores: listed.stores + group.stores,
      firstStore: listed.firstStore ?? group.firstStore, addrs: [...(listed.addrs || [listed.first]), ...group.addrs] } : group);
  }
  return [...merged.values()].sort(bySiteRelevance).slice(0, 40);
}

/** 同じクラスの中で、書き込んでいるものが最優先。そこが「変える場所」。 */
function bySiteRelevance(a, b) {
  return (b.sameClass - a.sameClass) || (b.subclass - a.subclass) || (b.stores - a.stores) || (b.loads - a.loads);
}

/** 親子関係にあるクラスか（親の値を子のメソッドが触るのは普通のこと）。 */
function isRelated(fields, a, b) {
  if (!fields || !a || !b) return false;
  let cur = fields.classInfo(a);
  for (let i = 0; i < 8 && cur; i++) {
    if (cur.name === b) return true;
    cur = cur.superName ? fields.classInfo(cur.superName) : null;
  }
  cur = fields.classInfo(b);
  for (let i = 0; i < 8 && cur; i++) {
    if (cur.name === a) return true;
    cur = cur.superName ? fields.classInfo(cur.superName) : null;
  }
  return false;
}

/* ────────────────────────────────────────────────────────────
   クラス表がないバイナリで、名前のない「場所」を特定する
   ────────────────────────────────────────────────────────────

   Swift だけで書かれたアプリ、C++ のゲーム、名前を潰したアプリには
   Objective-C のクラス表がない。名前が 1 つも読めないので、上のやり方は使えない。

   しかし、名前が読めなくても **形** は読める。ゲームの数値はどれも

       読む → 計算する → 同じ場所へ書き戻す

   という形をしていて、しかも「ダメージ %d」のような文言を参照している関数の
   中にある。この 2 つが重なる場所は、そう多くない。だから

       目的の文言を参照している関数を逆アセンブルし、
       その中で読んで計算して書き戻している場所を集め、
       同じ場所を触っている命令がコード全体にいくつあるかを数える

   ところまでやれば、「+0x20 にある 4 バイトの値」までは特定できる。
   名前が付けられない以上「確定」とは呼ばないが、
   「ここを書き換えれば変わります」と言うには十分な材料になる。 */

/**
 * @param {any} opts pinpointField と同じ。加えて
 *   ranked  rank.js の候補（この中の関数を読みにいく）
 */
export async function pinpointLocation(opts) {
  const o = opts || {};
  const { fuse, decide, explain, stars, order } = o.autoWasm ? o.autoEvidence : manualEvidence;
  const goal = o.goal;
  const ranked = o.ranked || [];
  const program = o.program;
  const progress = o.onProgress || (() => {});
  const cancelled = o.isCancelled || (() => false);

  const empty = {
    goal, kind: 'location', verdict: VERDICT.NONE, top: null, runnerUp: null,
    candidates: [], universe: 0, missing: ['no-candidate'], checked: 0, changeSites: [],
  };
  // ふるまいの索引があるなら、目的の文言を参照する関数が 1 つも無くても進める
  const haveShapes = !!(o.shapes && o.shapes.size);
  if (!goal || (!haveShapes && (!ranked.length || !o.analyze))) return empty;

  /* 1. 目的に関係する関数を読んで、触っている場所を集める */
  const byKey = new Map();
  let checked = 0;
  const nativeLocations = o.autoWasm ? o.autoEvidence.location : null;
  const models = [];
  const orderedRanked = o.autoWasm
    ? (await import('../analysis/auto-function-wasm.js')).autoLocationSeeds(goal, ranked)
    : ranked.filter((cand) => !vendorOwnsState(goal.id, cand.vendor, goal.text));
  const toAnalyze = o.analyze ? (o.autoWasm ? orderedRanked : orderedRanked.slice(0, 8)) : [];
  for (const cand of toAnalyze) {
    if (cancelled() || spent(o)) break;
    progress({ phase: 'verify-loc', done: checked, all: toAnalyze.length });
    charge(o);
    const range = program ? program.functionRange(cand.addr) : null;
    let model = null;
    try { model = await o.analyze(cand.addr, range ? range.end : null); } catch (err) { if (err?.code === 'AUTO_WASM_REQUIRED') throw err; model = null; }
    // REG-PIN-PUBLISH (pinpoint-check-allowance.test.mjs): a location
    // analyzer can cancel and still return instructions. Do not count them.
    if (cancelled()) break;
    if (!model) continue;
    checked++;

    const owner = o.autoWasm ? nativeLocations.ownerOf(o.fields,cand.addr) : o.fields ? o.fields.ownerOf(cand.addr) : null;
    const ownerClass = owner ? owner.className : null;
    if (o.autoWasm) {
      models.push({model,cand,ownerClass});
      continue;
    }
    const goalStrings = (cand.strings || []).length;
    const rmwTouched = [];
    for (const u of findValueUpdates(model)) {
      const loc = u.location;
      // スタックの一時置き場は「アプリが持っている値」ではないので採らない
      if (loc.stack || loc.key == null) continue;
      // REG-LOCATION-OBJECT: メソッドのクラスが持ち主なのは self を通したときだけ。
      // Fighter のメソッドが引数の +0x28 を書いても、Fighter の値とは限らない。
      const owned = loc.self === true ? ownerClass : null;
      const locIdentity = loc.identity != null ? String(loc.identity) : (owned || null);
      const key = (locIdentity != null ? locIdentity + ':' : '') + loc.base + '@' + loc.disp.toString();
      if (!byKey.has(key)) {
        byKey.set(key, {
          key, kind: 'location',
          className: owned, identity: locIdentity,
          base: loc.base, offset: loc.disp, size: loc.size,
          functions: [], updates: [], compares: [],
          goalStringRefs: 0, evidence: [], verifications: [],
          sites: [], siteCount: 0, fusion: null,
        });
      }
      const e = byKey.get(key);
      if (!e.functions.some((f) => f.addr === cand.addr)) {
        e.functions.push({ addr: cand.addr, name: cand.name || null, strings: goalStrings });
        if (goalStrings) e.goalStringRefs++;
      }
      if (u.kind === 'read-modify-write') {
        if (e.updates.length < 4) e.updates.push(stripHeavyIrRefs(u));
        rmwTouched.push(e);
      }
    }
    // どの場所と比べているかまでは命令からは決められないので、
    // 同じ関数の中で RMW が見つかった場所にだけ、しきい値の判定を添える。
    if (rmwTouched.length) {
      const cmps = constantComparisons(model).slice(0, 4);
      for (const e of new Set(rmwTouched)) {
        for (const cmp of cmps) if (e.compares.length < 4) e.compares.push(cmp);
      }
    }
  }
  /*
   * 2'. ふるまいからも候補を出す。
   *
   * 上の 1 は「目的の文言を参照している関数」から降りてくるやり方なので、
   * 文言が 1 つも残っていないアプリでは何も出せない（The Battle Cats には
   * 「attack」も「攻撃」もバイナリ中に無い）。そこで、コード全体の増減の形から
   * 直接候補を立てる。名前も文言も要らない、この 1 本だけが通る道になる。
   */
  if (o.autoWasm) {
    const shapes = haveShapes ? o.shapeIndex.byGoal(goal.id, 8) : [];
    for (const e of nativeLocations.gather(models, shapes)) byKey.set(e.key, e);
  } else if (o.shapes && o.shapes.size) {
    for (const sh of shapesByGoal(o.shapes, goal.id, 8)) {
      const shIdentity = sh.identityKnown && sh.identity != null ? String(sh.identity) : null;
      const key = shIdentity != null ? ('shape@' + shIdentity + '@' + sh.offset) : ('shape@' + sh.offset);
      if (byKey.has(key)) continue;
      byKey.set(key, {
        key, kind: 'location', fromShape: true,
        className: null, identity: shIdentity,
        base: null, offset: BigInt(sh.offset), size: sh.size || 4,
        functions: [], updates: [], compares: [],
        goalStringRefs: 0, evidence: [], verifications: [],
        sites: (sh.sites || []).map((s) => ({ first: s.addr, addr: null, loads: 0, stores: 1 })),
        // 走査で「ここで変わった」と見えた場所。裏取りはこの住所から始める。
        shapeSites: (sh.sites || []).map((s) => s.addr),
        siteCount: sh.usedAsAmount || (sh.decreases + sh.increases),
        fusion: null, shape: sh, proof: [],
      });
    }
  }

  if (!byKey.size) return Object.assign({}, empty, { checked, missing: ['no-value-change'] });

  /* 2. コード全体で、同じ場所を触っている命令がいくつあるかを数える */
  const diagnostics = [];
  let list = Array.from(byKey.values());
  if (o.scanAccess && !cancelled()) {
    try {
      const toScan = list.slice(0, 8);
      const scannedKeys = new Set(toScan.map((e) => accessGroupKey(e.offset, e.size || 0)));
      const req = toScan.map((e) => ({ offset: e.offset, size: e.size || 0 }));
      const groups = o.signal ? await o.scanAccess(req, { signal: o.signal }) : await o.scanAccess(req);
      for (const e of list) {
        const key = accessGroupKey(e.offset, e.size || 0);
        if (!scannedKeys.has(key)) continue;
        const sites = readAccessGroup(groups, e.offset, e.size || 0);
        if (sites == null) continue;
        e.siteCount = sites.length;
        e.sites = (o.autoWasm ? nativeLocations.groupSites : groupSites)(sites, program, o.fields, null);
      }
    } catch (err) {
      if (err?.code === 'AUTO_WASM_REQUIRED') throw err;
      if (isCancellationError(err)) {
        diagnostics.push({ phase: 'scan-access', cancelled: true, message: String(err?.message || err) });
        return {
          kind: 'location',
          verdict: VERDICT.NONE,
          winner: null,
          candidates: [],
          cancelled: true,
          diagnostics,
        };
      }
      diagnostics.push({
        phase: 'scan-access',
        message: String(err?.message || err),
      });
    }
  }

  /*
   * 2''. 形から立てた候補を、命令まで降りて裏取りする。
   *
   * ここまでの候補は「セクションを 1 回舐めた統計」でしかない。統計は
   * 「+0x30 は 17 か所で減っている」とは言うが、**その 1 か所を開いて見せる**
   * ことはできない。読む人が確かめられないものを答えとは呼べない。
   *
   * そこで上位だけ、その場所を書き換えている関数を実際に逆アセンブルして、
   * 「0x1002f4aa0 の 5 命令がそれだ」というところまで持っていく。
   * 確かめられなかった候補は、確かめられなかったぶん点を下げる。
   */
  if (!cancelled()) await verifyShapes(list, o, progress, cancelled);

  /*
   * 2'''. 同じ場所を指している候補を 1 つにまとめる。
   *
   * 候補は 2 つの入口から立つ（目的の文言を参照する関数の中で見つけた場所と、
   * コード全体のふるまいから立てた場所）。同じ +0x30 が両方から出てくると、
   * 一覧に +0x30 が 2 行並び、しかも **お互いを 2 位として競わせてしまう**。
   * 2 位との差で決着を測っているので、これは「自分自身に負けて絞りきれない」
   * という壊れ方になる。同じ場所は同じ 1 つの主張なので、証拠は足し合わせる。
   *
   * クラス表の無いバイナリでは、場所の身元はずらし幅そのもの
   * （ベースレジスタ名 x8 / x19 は、その関数の中でしか意味を持たない）。
   */
  list = o.autoWasm ? nativeLocations.merge(list, o, goal) : mergeByOffset(list);

  /* 3. 証拠を組む */
  for (const e of list) {
    if (!o.autoWasm) addManualLocationEvidence(e, o, goal);

    /*
     * 命令まで降りて確かめられたこと。ここだけが「開いて見せられる」証拠になる。
     */
    if (e.fromShape && o.autoWasm) {
      const tally = autoProofTally(e);
      for (const [code, strength, detail] of tally.items) e.evidence.push(evidence(code, strength, detail));
    } else if (e.fromShape) {
      const proof = e.proof || [];
      const drains = proof.filter((p) => p.change &&
        (p.change.work === 'drain' || p.change.work === 'feed'));
      const changes = proof.filter((p) => p.change);
      if (drains.length) {
        e.evidence.push(evidence('loc-drain-verified', Math.min(1, drains.length / 2), {
          n: drains.length, address: drains[0].change.address,
          fn: drains[0].fn, from: drains[0].change.amount || null,
          offset: e.offset,
        }));
      } else if (changes.length) {
        e.evidence.push(evidence('loc-rmw', Math.min(1, changes.length / 2), {
          n: changes.length, address: changes[0].change.address,
          op: (changes[0].change.ops || [])[0] || null,
        }));
      }
      const clamped = changes.filter((p) => p.change.clamped);
      if (clamped.length) {
        e.evidence.push(evidence('loc-clamp-verified', Math.min(1, clamped.length / 2), {
          n: clamped.length, address: clamped[0].change.address,
        }));
      }
      /*
       * 上限がもう 1 つの値にある（＝「今の値／上限」の組）。
       * 体力・スタミナ・ゲージだけが持つ形で、所持金やスコアは持たない。
       */
      const capped = changes.find((p) => p.change.cappedBy);
      if (capped) {
        e.evidence.push(evidence('loc-capped-by-field', 1, {
          offset: e.offset, cap: capped.change.cappedBy.disp,
          address: capped.change.address, fn: capped.fn,
        }));
      }
      /*
       * どの裏取りでも「1 ずつしか動いていない」なら、それは数える物であって
       * 体力や所持金ではない（残り回数・添字・フレーム数）。
       * これを入れるまで、1 ずつ減って 0 で止まるカウンタが所持金の 1 位だった。
       */
      const moves = changes.filter((p) => p.change.work !== 'set' && p.change.work !== 'read');
      const byOne = moves.filter((p) => p.change.amount &&
        p.change.amount.kind === 'imm' &&
        (p.change.amount.value === 1 || p.change.amount.value === 1n));
      /*
       * 「よそから来た量」を 1 度も見なかったか。
       *
       * 体力なら、どこかに必ず「別のオブジェクトの値ぶん引く」場所がある。
       * 開いて確かめた場所がぜんぶ ±1 で、外から来た量が 1 つも無いなら、
       * それは数える物のほう。全部が ±1 のときだけを見ていると、量の取れなかった
       * 1 件が混ざるだけで、カウンタが体力の 1 位のまま通ってしまう。
       */
      const fromOutside = moves.some((p) => p.change.amount &&
        (p.change.amount.kind === 'field' || p.change.amount.kind === 'call' ||
         p.change.amount.kind === 'arg'));
      if (moves.length >= 2 && byOne.length * 2 >= moves.length && !fromOutside) {
        e.evidence.push(evidence('loc-counter-verified', 1,
          { n: moves.length, byOne: byOne.length }));
      }
      if (e.verifyTried && !changes.length) {
        // 開いてみたが、その場所を書き換えている命令が 1 つも見当たらなかった
        e.evidence.push(evidence('loc-unverified', 1, { tried: e.verifyTried }));
      }
    }
  }

  /*
   * ここでの選択肢は「目的に関係する処理の中で見つかった場所」そのもの。
   * すでに目的で絞ったあとなので、値の総数から始める必要はない。
   * ただし「この中に無い」ぶんの重みは残しておく。
   */
  if (o.autoWasm) o.autoEvidence.fuseBatch(list, { candidates: list.length, absent: 12 });
  else for (const e of list) e.fusion = fuse(e.evidence, { candidates: list.length, absent: 12 });
  for (const e of list) e.objectUnknown = objectUnknown(e, locationIdentityOf(e));
  order(list);

  /*
   * 名前が読めない以上、「確定」とは呼ばない。
   * 位置と形は確かめられても、それが HP であることの裏付けにはならないため。
   */
  const places = (o.autoWasm ? o.autoEvidence.answering : answeringPlaces)(list, ranked.length);
  const result = decide(places, { maxVerdict: VERDICT.LIKELY, objectUnknown: places[0]?.objectUnknown });
  if (!places.length && list.length) result.missing = ['need-object-identity'];
  for (const e of list) {
    e.probability = e.fusion.probability;
    e.stars = stars(e.fusion, e === result.top ? result.verdict : null);
    e.why = explain(e.fusion);
  }

  // REG-ANSWER-FIRST (tests/goal-own-code.test.mjs): with +8 left out as an
  // answer and +40 chosen, the list still began with +8. The panel shows the
  // answer and then every row but the first: +40 twice and +8 nowhere.
  const listed = result.top ? [result.top, ...list.filter(e => e !== result.top)] : list;

  return {
    goal, kind: 'location',
    verdict: result.verdict,
    top: result.top || null,
    runnerUp: result.runnerUp || null,
    margin: result.margin,
    marginRatio: result.marginRatio,
    missing: result.missing,
    candidates: listed.slice(0, resultLimit(o.limit, 10)),
    universe: list.length,
    checked,
    changeSites: writeSites(result.top, program, o.fields),
    ...(diagnostics.length ? { diagnostics } : {}),
  };
}

/* ────────────────────────────────────────────────────────────
   処理（関数）を 1 個に決める
   ────────────────────────────────────────────────────────────

   「課金の処理はどこ？」のように、答えが値ではなく処理そのものである目的がある。
   こちらも同じやり方で決める。違うのは決め手で、値のときはアクセサの中身、
   処理のときは「その処理が本当にその値を書き換えているか」になる。 */

/**
 *   ranked  rank.js の候補（あれば再利用する）
 *   field   決まった値（あれば、それを触っているかで決め手にする）
 */
function goalShapesFor(o, goal) {
  if (o.autoWasm) return o.shapeIndex.byGoal(goal.id, 8);
  if (!o || !goal) return [];
  if (Array.isArray(o.shapesByGoal)) return o.shapesByGoal;
  if (o.shapesByGoal instanceof Map) return o.shapesByGoal.get(goal.id) || [];
  if (typeof o.shapesByGoal === 'function') return o.shapesByGoal(o.shapes, goal.id, 8) || [];
  if (o.shapesByGoal && typeof o.shapesByGoal === 'object' && Array.isArray(o.shapesByGoal[goal.id])) {
    return o.shapesByGoal[goal.id];
  }
  if (o.shapes && o.shapes.size) return shapesByGoal(o.shapes, goal.id, 8);
  return [];
}

function collectShapeSeedFunctions(o, goal) {
  const byKey = new Map();
  const list = goalShapesFor(o, goal);
  for (const sh of list.slice(0, 8)) {
    if (!sh) continue;
    const sites = Array.isArray(sh.sites) ? sh.sites : [];
    for (const s of sites) {
      const siteAddr = typeof s === 'object' && s != null ? s.addr : s;
      if (siteAddr == null) continue;
      let addr;
      try { addr = typeof siteAddr === 'bigint' ? siteAddr : BigInt(siteAddr); } catch { continue; }
      const range = o.program?.functionRange?.(addr);
      const start = range?.start ?? o.program?.functionStartOf?.(addr) ?? o.symbols?.functionStartAt?.(addr) ?? addr;
      let fnAddr;
      try { fnAddr = typeof start === 'bigint' ? start : BigInt(start); } catch { continue; }
      const key = fnAddr.toString();
      const existing = byKey.get(key);
      if (existing) {
        existing.sites++;
        if ((sh.score ?? 0) > existing.score) {
          existing.score = sh.score ?? existing.score;
          existing.offset = sh.offset ?? existing.offset;
        }
      } else if (byKey.size < 12) {
        byKey.set(key, { addr: fnAddr, offset: sh.offset ?? null, score: sh.score ?? 0.7, sites: 1 });
      }
    }
  }
  return byKey;
}

function mergeManualFunctions(o,goal,ranked,shapeSeeds,rttiSeeds,stringsByFunc,candidates,candByKey) {
  const build = c => buildFunctionCandidate(c, goal, o);
  for (const rawCand of ranked.slice(0,60)) {
    if (!rawCand || rawCand.addr == null) continue;
    const built = build(rawCand);
    const existing = candByKey.get(built.key);
    if (existing) {
      if (Array.isArray(rawCand.strings) && rawCand.strings.length) {
        const seenTexts = new Set((existing.strings || []).map((s) => s?.text));
        for (const s of rawCand.strings) {
          if (s && !seenTexts.has(s.text)) {
            existing.strings.push(s);
            seenTexts.add(s.text);
          }
        }
      }
      continue;
    }
    candidates.push(built);
    candByKey.set(built.key, built);
  }

  // Attach shape-site seeds (works even when ranked is empty / zero-string binaries).
  for (const [key, seed] of shapeSeeds.entries()) {
    const strength = Math.max(0.4, Math.min(1, seed.score || 0.7));
    const evItem = evidence('fn-shape-site', strength, {
      offset: seed.offset, goal: goal.id, sites: seed.sites,
    });
    const existing = candByKey.get(key);
    if (existing) {
      if (!existing.evidence.some((e) => e.code === 'fn-shape-site')) existing.evidence.push(evItem);
    } else {
      const name = typeof o.symbols?.nameAt === 'function' ? (o.symbols.nameAt(seed.addr) || null) : null;
      const cand = build({ addr: seed.addr, name, reasons: [], strings: [] });
      cand.evidence.push(evItem);
      candidates.push(cand);
      candByKey.set(key, cand);
    }
  }

  // Attach C++ RTTI class/vtable seeds with monotonic strength scaling so relative
  // IR specificity + structural complexity differentiation survives fuse().
  const normalizeRttiStrength = (raw) => {
    const s = typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? raw : 0.2;
    return Math.max(0.12, Math.min(0.98, s / (s + 0.85)));
  };
  for (const seed of rttiSeeds) {
    const key = seed.addr.toString();
    const evOwner = evidence('fn-owner-class', normalizeRttiStrength(seed.rankScore), {
      className: seed.className,
      slotIndex: seed.slotIndex,
      via: seed.via,
    });
    const existing = candByKey.get(key);
    if (existing) {
      const idx = existing.evidence.findIndex((e) => e.code === 'fn-owner-class' && e.detail?.via === 'cxx-rtti');
      if (idx >= 0) existing.evidence[idx] = evOwner;
      else if (!existing.evidence.some((e) => e.code === 'fn-owner-class' && e.detail?.className === seed.className)) {
        existing.evidence.push(evOwner);
      }
    } else {
      const name = typeof o.symbols?.nameAt === 'function' ? (o.symbols.nameAt(seed.addr) || null) : null;
      const fnStrs = stringsByFunc ? (stringsByFunc.get(seed.addr) || []).map((text) => ({ text })) : [];
      const cand = build({ addr: seed.addr, name, reasons: [], strings: fnStrs });
      const idx = cand.evidence.findIndex((e) => e.code === 'fn-owner-class' && e.detail?.via === 'cxx-rtti');
      if (idx >= 0) cand.evidence[idx] = evOwner;
      else if (!cand.evidence.some((e) => e.code === 'fn-owner-class' && e.detail?.className === seed.className)) {
        cand.evidence.push(evOwner);
      }
      candidates.push(cand);
      candByKey.set(key, cand);
    }
  }
}

/*
 * REG-TEXT-FOCUS (tests/pinpoint-text-focus.test.mjs)
 *
 * 「この文言を使うのはこの関数だけ」は、文言が少ない関数でこそ意味がある。
 * 数百の文言を使う関数には、どの目的の言葉もたまたま混ざる。公開ゲームでは
 * EasyRPG の設定画面を組み立てる関数 (文言 82 個、うち経験値は 5 個) が
 * 「レベル」と「ダメージ」の両方で、fheroes2 の宝物の説明文を並べる関数
 * (268 個のうち 4 個) が「アイテム」で「有力」になっていた。
 * 目的に結びつける根拠が文言だけのときは、その関数が使う文言の 4 分の 1 以上が
 * 目的の話をしていなければ、有力と言わず候補として残す。命令・名前・クラス・
 * 値の動きなど、文言以外の根拠が目的に結びついていれば対象にしない。
 * 自動解析の判定は auto_function.cpp の TextFocus。
 */
const MAX_FUNCTION_REFS = 8192;
/** その関数の命令が指している文言（重複あり、出てくる順）。 */
function functionTexts(addr, o) {
  const { program, strings } = o;
  if (!Array.isArray(strings) || !strings.length ||
      typeof program?.refsFrom !== 'function' || typeof program.functionStartOf !== 'function') return [];
  const textAt = stringLookup(strings), texts = [];
  // The end can be unknown, so stop at the first site another function owns.
  for (const { site, target } of program.refsFrom(addr, null, MAX_FUNCTION_REFS)) {
    if (program.functionStartOf(site) !== addr) break;
    const text = textAt(target)?.text;
    if (typeof text === 'string' && text) texts.push(text);
  }
  return texts;
}

function namedInPassing(c, texts, goal) {
  if (c.evidence.some((e) => isIdentifying(e.code) && e.code !== 'fn-string-ref' && e.code !== 'fn-string-exclusive')) return false;
  const distinct = [...new Set(texts)];
  const named = distinct.filter((text) => matchText(goal, text)).length;
  return named > 0 && named * 4 < distinct.length;
}

export async function pinpointFunction(opts) {
  const o = opts || {};
  const { fuse, decide, explain, stars, order, score } = o.autoWasm ? o.autoEvidence : manualEvidence;
  const goal = o.goal;
  const ranked = o.ranked || [];
  const progress = o.onProgress || (() => {});
  const cancelled = o.isCancelled || (() => false);

  if (!goal) {
    return { goal, kind: 'function', verdict: VERDICT.NONE, top: null, candidates: [], checked: 0 };
  }
  const native = o.autoWasm ? (await import('../analysis/auto-function-wasm.js')).autoFunctions(o, goal, ranked) : null;
  const shapeSeeds = native ? native.shapeSeeds(o, goalShapesFor(o, goal)) : collectShapeSeedFunctions(o, goal);
  const cxxRtti = o.cxxRtti || o.wasmAnalysis?.cxxRtti || null;
  if (!ranked.length && !shapeSeeds.size && !cxxRtti?.classes?.length) {
    return { goal, kind: 'function', verdict: VERDICT.NONE, top: null, candidates: [], checked: 0 };
  }
  const stringsByFunc = o.stringsByFunc instanceof Map
    ? o.stringsByFunc
    : o.autoWasm ? null : getCachedStringsByFunction(o.program, o.strings);
  const rttiSeeds = cxxRtti
    ? collectCxxRttiGoalSeeds(goal, {
      cxxRtti, rttiGoals: o.rttiGoals, autoWasm: o.autoWasm,
      wasmAnalysis: o.wasmAnalysis,
      program: o.program,
      matchText,
      vendorOf,
      vendorConflicts,
      stringsByFunc,
      maxSeeds: 24,
      maxPerClass: 3,
    })
    : [];
  if (!ranked.length && !shapeSeeds.size && !rttiSeeds.length) {
    return { goal, kind: 'function', verdict: VERDICT.NONE, top: null, candidates: [], checked: 0 };
  }

  // 事前オッズは「関数の総数」から。1 万個あるなら 1/10000 から始める。
  const universe = native ? native.universe : Math.max(50, o.functionCount || (o.symbols ? o.symbols.functionCount : 0) || 2000);

  const candidates = [];
  const candByKey = new Map();
  if (native) native.mergeFunctions(native,o,goal,shapeSeeds,rttiSeeds,stringsByFunc,candidates,candByKey);
  else mergeManualFunctions(o,goal,ranked,shapeSeeds,rttiSeeds,stringsByFunc,candidates,candByKey);

  // Expand stripped core functions in the same linked-library VA neighborhood when
  // matching candidates are thin named wrappers (e.g. ObjC/C API shims).
  // Guard 1: only activate VA-locality fallback when normal search/RTTI yielded sparse candidates.
  if (native && o.program && o.symbols) {
    const build = native.build;
    for (const lc of native.localCores(candidates, o)) {
      const cand = build({ addr:lc.addr, name:null, reasons:[], strings:[] });
      cand.evidence.push(evidence('fn-va-locality-core', lc.strength, lc.detail));
      candidates.push(cand);
      candByKey.set(cand.key, cand);
    }
  } else if (o.program && o.symbols && candidates.length <= 4) {
    const wrapperAnchors = candidates
      .filter((c) => c.name && c.evidence.some((e) => e.code === 'fn-name-exact' || e.code === 'fn-name-match' || e.code === 'fn-owner-class' || e.code === 'fn-selector'))
      .slice(0, 3);
    if (wrapperAnchors.length > 0) {
      const localCores = expandVaLocalityCoreFunctions(wrapperAnchors, {
        program: o.program,
        symbols: o.symbols,
        excludeKeys: new Set(candByKey.keys()),
        maxOut: 4,
      });
      for (const lc of localCores) {
        const key = lc.addr.toString();
        if (candByKey.has(key)) continue;
        const cand = buildFunctionCandidate({ addr: lc.addr, name: null, reasons: [], strings: [] }, goal, o);
        const strength = Math.max(0.25, Math.min(0.92, lc.score / (lc.score + 40)));
        cand.evidence.push(evidence('fn-va-locality-core', strength, {
          anchor: lc.anchorAddr, anchorName: lc.anchorName, distKb: Math.round(lc.distKb), size: lc.size, callees: lc.callees, via: lc.via,
        }));
        candidates.push(cand);
        candByKey.set(key, cand);
      }
    }
  }

  if (o.autoWasm) o.autoEvidence.fuseBatch(candidates, { candidates: universe });
  else for (const c of candidates) c.fusion = fuse(c.evidence, { candidates: universe });
  order(candidates);
  let result = decide(candidates);

  // Multi-hop BFS caller expansion (direct + indirect) up to 4 hops with deterministic work budget.
  const expandedCallers = [];
  let callerBfsPartial = false;
  const callerBfsReasons = [];
  const canExpand = o.program && (typeof o.program.callersOf === 'function' || typeof o.program.indirectCallersOf === 'function');
  if (native && canExpand) {
    const bfs = native.callers(o, native, candidates, candByKey, callerBfsReasons, () => cancelled() || spent(o));
    callerBfsPartial = bfs.partial;
    expandedCallers.push(...bfs.expanded);
    if (expandedCallers.length) {
      order(candidates);
      result = decide(candidates);
    }
  } else if (canExpand) {
    const maxHops = Math.max(1, Math.min(4, Number(o.maxCallerHops) || 4));
    const nodeBudget = Math.max(2, Number(o.callerNodeBudget) || 64);
    const bfsBudget = o.callerWorkBudget instanceof WorkBudget
      ? o.callerWorkBudget
      : new WorkBudget({ maxUnits: Math.max(16, Number(o.callerWorkBudget) || (nodeBudget * 32)) });
    const perNodeLimit = 16;

    const seedPool = [
      ...candidates.filter((c) => (c.strings || []).length > 0),
      ...candidates.filter((c) => (c.strings || []).length === 0),
    ].slice(0, 6);

    const directLogOddsOf = (cand) => {
      let lo = 0;
      for (const item of (cand.fusion?.items || [])) {
        if (Number(item?.applied) > 0) lo += Number(item.applied);
      }
      return lo;
    };
    const visited = new Set(seedPool.map((s) => s.key));
    let frontier = seedPool.map((s) => ({
      addr: s.addr,
      key: s.key,
      name: s.name || null,
      hop: 0,
      pathProven: true,
      inheritedLogOdds: directLogOddsOf(s),
      hasWriteStats: !!(s.stats && (s.stats.store > 0 || s.stats.atomic > 0)),
    }));
    let nodesVisited = 0;

    for (let hop = 1; hop <= maxHops && frontier.length > 0; hop++) {
      if (bfsBudget.exhausted) {
        callerBfsPartial = true;
        callerBfsReasons.push('caller-work-budget');
        break;
      }
      const nextFrontier = [];
      // Prioritize nodes with write stats first at each hop (deterministic tie-break by addr).
      frontier.sort((a, b) => {
        if (a.hasWriteStats !== b.hasWriteStats) return Number(b.hasWriteStats) - Number(a.hasWriteStats);
        return a.addr < b.addr ? -1 : a.addr > b.addr ? 1 : 0;
      });

      for (const node of frontier) {
        if (cancelled() || spent(o)) {
          callerBfsPartial = true;
          callerBfsReasons.push('caller-cancelled');
          break;
        }
        if (!bfsBudget.trySpend(1)) {
          callerBfsPartial = true;
          callerBfsReasons.push('caller-work-budget');
          break;
        }
        if (nodesVisited >= nodeBudget) {
          callerBfsPartial = true;
          callerBfsReasons.push('caller-node-budget');
          break;
        }

        const direct = typeof o.program.callersOf === 'function'
          ? (o.program.callersOf(node.addr, { limit: perNodeLimit, budget: bfsBudget }) || [])
          : [];
        const indirect = (o.program.edgeKinds && typeof o.program.callersOf === 'function')
          ? (o.program.callersOf(node.addr, {
              limit: perNodeLimit,
              include: o.program.edgeKinds.CANDIDATE,
              budget: bfsBudget,
              fields: o.fields,
              vtables: o.vtables,
              selRefs: o.selRefs,
            }) || [])
          : (typeof o.program.indirectCallersOf === 'function'
              ? (o.program.indirectCallersOf(node.addr, perNodeLimit, { budget: bfsBudget, fields: o.fields, vtables: o.vtables, selRefs: o.selRefs }) || [])
              : []);
        if (direct.complete === false || indirect.complete === false || direct.budgetExhausted || indirect.budgetExhausted || bfsBudget.exhausted) {
          callerBfsPartial = true;
          if (direct.incompleteReason) callerBfsReasons.push(direct.incompleteReason);
          if (indirect.incompleteReason) callerBfsReasons.push(indirect.incompleteReason);
          if (direct.budgetExhausted || indirect.budgetExhausted || bfsBudget.exhausted) {
            callerBfsReasons.push('caller-work-budget');
          }
        }

        const edges = [];
        for (const c of direct) {
          const ek = (c && (c.kind || c.edgeKind)) || 'direct';
          edges.push({ edge: c, edgeKind: ek, isProven: ek === 'direct' || ek === 'indirect-resolved' || ek === 'tail' });
        }
        for (const c of indirect) {
          const ek = (c && (c.kind || c.edgeKind)) || 'address-taken';
          edges.push({ edge: c, edgeKind: ek, isProven: ek === 'direct' || ek === 'indirect-resolved' || ek === 'tail' });
        }
        if (edges.length > 0) {
          const nodeCand = candByKey.get(node.key);
          if (nodeCand) nodeCand.hasExpandedCallers = true;
        }

        // Enrich edges with stats to prioritize store/RMW callers first.
        const enrichedEdges = [];
        for (const { edge, edgeKind, isProven } of edges) {
          const rawAddr = typeof edge === 'object' && edge != null ? edge.addr : edge;
          if (rawAddr == null) continue;
          let callerAddr;
          try { callerAddr = typeof rawAddr === 'bigint' ? rawAddr : BigInt(rawAddr); } catch { continue; }
          if (callerAddr === node.addr) continue;
          const callerKey = callerAddr.toString();
          if (visited.has(callerKey)) continue;
          const range = typeof o.program.functionRange === 'function' ? o.program.functionRange(callerAddr) : null;
          const stats = (range && typeof o.program.statsOf === 'function')
            ? o.program.statsOf(range.start, range.end)
            : null;
          const hasWriteStats = !!(stats && (stats.store > 0 || stats.atomic > 0));
          enrichedEdges.push({ edge, edgeKind, isProven, callerAddr, callerKey, stats, hasWriteStats });
        }
        enrichedEdges.sort((a, b) => {
          if (a.hasWriteStats !== b.hasWriteStats) return Number(b.hasWriteStats) - Number(a.hasWriteStats);
          if (a.isProven !== b.isProven) return a.isProven ? -1 : 1;
          return a.callerAddr < b.callerAddr ? -1 : a.callerAddr > b.callerAddr ? 1 : 0;
        });

        for (const item of enrichedEdges) {
          if (visited.has(item.callerKey)) continue;
          if (nodesVisited >= nodeBudget) {
            callerBfsPartial = true;
            callerBfsReasons.push('caller-node-budget');
            break;
          }
          visited.add(item.callerKey);
          nodesVisited++;

          const callerName = typeof o.symbols?.nameAt === 'function' ? (o.symbols.nameAt(item.callerAddr) || null) : null;
          let cand = candByKey.get(item.callerKey);
          const effectiveProven = Boolean(node.pathProven && item.isProven);
          const rawStrength = Math.max(0.15, (effectiveProven ? 0.52 : 0.44) - (hop - 1) * 0.05);
          const decayFactor = effectiveProven ? 0.78 : 0.72;
          const evCode = effectiveProven ? 'fn-callee-match' : 'fn-callee-candidate';
          const baseLr = effectiveProven ? 2.8 : 1.85;
          const maxTransitiveStrength = node.inheritedLogOdds > 0
            ? (node.inheritedLogOdds * decayFactor) / Math.log(baseLr)
            : 0;
          const evStrength = Math.max(0, Math.min(rawStrength, maxTransitiveStrength));
          const evItem = evidence(evCode, evStrength, {
            to: node.addr,
            toName: node.name || null,
            site: item.edge?.site ?? null,
            hop,
            edgeKind: item.edgeKind,
            confidence: effectiveProven ? 'proven' : 'candidate',
            candidate: !effectiveProven,
            via: `${hop}-hop-${item.edgeKind}`,
          });

          if (!cand) {
            cand = buildFunctionCandidate({
              addr: item.callerAddr,
              name: callerName,
              stats: item.stats,
              reasons: [],
              strings: [],
            }, goal, o);
            cand.hop = hop;
            cand.edgeKind = item.edgeKind;
            cand.hasWriteStats = item.hasWriteStats;
            cand.evidence.push(evItem);
            cand.fusion = fuse(cand.evidence, { candidates: universe });
            candidates.push(cand);
            candByKey.set(item.callerKey, cand);
            expandedCallers.push(cand);
          } else {
            if (cand.hop == null) cand.hop = hop;
            if (!cand.edgeKind) cand.edgeKind = item.edgeKind;
            if (item.hasWriteStats) cand.hasWriteStats = true;
            if (!cand.evidence.some((e) => e.code === evCode && e.detail?.to === node.addr)) {
              cand.evidence.push(evItem);
              cand.fusion = fuse(cand.evidence, { candidates: universe });
            }
          }

          nextFrontier.push({
            addr: item.callerAddr,
            key: item.callerKey,
            name: callerName,
            hop,
            pathProven: effectiveProven,
            inheritedLogOdds: Math.log(baseLr) * evStrength,
            hasWriteStats: item.hasWriteStats,
          });
        }
        if (callerBfsPartial) break;
      }
      frontier = nextFrontier;
      if (callerBfsPartial) break;
    }

    if (expandedCallers.length) {
      expandedCallers.sort((a, b) => Number(!!b.hasWriteStats) - Number(!!a.hasWriteStats));
      order(candidates);
      result = decide(candidates);
    }
  }

  let checked = 0;
  const diagnostics = [];
  let aborted = false;
  if (o.analyze) {
    const seen = new Set();
    async function verifyTargets(targets, phase) {
      const dirty = [];
      for (const c of targets) {
        if (cancelled() || spent(o)) break;
        seen.add(c.key);
        progress({ phase: 'verify-fn', done: checked, all: checked + targets.length });
        charge(o);
        const beforeLen = c.evidence.length;
        // REG-PIN-PUBLISH (pinpoint-check-allowance.test.mjs): a
        // verification that crosses the deadline before resuming must
        // publish neither its proof records nor a checked function.
        const draft = { ...c, evidence: c.evidence.slice(), verifications: c.verifications.slice() };
        try {
          await verifyFunctionCandidate(draft, goal, o);
          if (cancelled()) { aborted = true; break; }
          Object.assign(c, draft);
        } catch (err) {
          if (err?.code === 'AUTO_WASM_REQUIRED') throw err;
          if (isCancellationError(err)) {
            aborted = true;
            diagnostics.push({ phase, key: c.key, cancelled: true, message: String(err?.message || err) });
            break;
          }
          if (cancelled()) { aborted = true; break; }
          diagnostics.push({ phase, key: c.key, message: String(err?.message || err) });
        }
        if (c.evidence.length !== beforeLen) dirty.push(c);
        checked++;
      }
      if (dirty.length) {
        if (o.autoWasm) o.autoEvidence.fuseBatch(dirty, { candidates: universe });
        else for (const c of dirty) c.fusion = fuse(c.evidence, { candidates: universe });
        order(candidates);
        result = decide(candidates);
      }
    }
    for (let round = 0; round < MAX_ROUNDS; round++) {
      if (aborted || cancelled() || spent(o)) break;
      let targets;
      if (native) {
        targets = native.verify(candidates, seen, result.verdict === VERDICT.CONFIRMED, VERIFY_ROUND);
      } else {
        const topLo = candidates[0]?.fusion?.logOdds ?? -Infinity;
        const hasChallengingUnverified = candidates.some((cand, idx) => idx > 0 && !seen.has(cand.key) && !cand.verified && ((cand.fusion?.rawLogOdds ?? cand.fusion?.logOdds ?? -Infinity) + Math.log(4000)) >= (topLo - Math.log(20)));
        if (result.verdict === VERDICT.CONFIRMED && !hasChallengingUnverified) break;
        targets = candidates.filter((c) => !seen.has(c.key)).slice(0, VERIFY_ROUND);
      }
      if (!targets.length) break;
      await verifyTargets(targets, 'verify-fn');
    }
    if (!aborted && expandedCallers.length && result.verdict !== VERDICT.CONFIRMED && !cancelled() && !spent(o)) {
      const pendingCallers = native ? native.verify(expandedCallers, seen, false, Infinity) : expandedCallers.filter((c) => !seen.has(c.key));
      await verifyTargets(pendingCallers, 'verify-fn-caller');
    }
  }

  // Structural relay demotion & write-function promotion (strictly structural, no name lists).
  let structuralDirty = native ? native.relay(candidates, goal) : false;
  if (!native) for (const c of candidates) {
    const hasVerifiedWrite = c.evidence.some((e) =>
      e.code === 'fn-writes-field' || e.code === 'fn-field-rmw-clamped' ||
      e.code === 'fn-field-rmw' || e.code === 'fn-store-observed'
    );
    const hasFormula = c.evidence.some((e) => e.code === 'fn-formula-verified');
    const hasExactName = c.evidence.some((e) => e.code === 'fn-name-exact' || e.code === 'fn-selector');
    const hasWriteStats = !!(c.hasWriteStats || (c.stats && c.stats.covered !== false && (c.stats.store > 0 || c.stats.atomic > 0)));
    const analyzedNoWrite = c.instructions > 0 && !hasVerifiedWrite;
    const statsNoWrite = !!(c.stats && c.stats.covered !== false && c.stats.total > 0 && c.stats.store === 0 && (c.stats.atomic || 0) === 0);
    const hasStringRef = (c.strings || []).length > 0 || c.evidence.some((e) => e.code === 'fn-string-ref' || e.code === 'fn-string-exclusive');

    if (hasStringRef && !hasVerifiedWrite && !hasFormula && !hasExactName &&
        (analyzedNoWrite || (statsNoWrite && goal.expects?.store))) {
      c.isStringRelay = true;
      if (!c.evidence.some((e) => e.code === 'fn-string-relay')) {
        c.evidence.push(evidence('fn-string-relay', 1, { reason: 'string-only-no-store', hop: c.hop ?? 0 }, 0.08));
        structuralDirty = true;
      }
    }

    if ((c.hop ?? 0) >= 1 && (hasVerifiedWrite || (hasWriteStats && goal.expects?.store))) {
      if (!c.evidence.some((e) => e.code === 'fn-caller-write-target')) {
        const lrBoost = hasVerifiedWrite ? 5.0 : 2.6;
        c.evidence.push(evidence('fn-caller-write-target', 1, {
          hop: c.hop,
          edgeKind: c.edgeKind || 'direct',
          verified: hasVerifiedWrite,
        }, lrBoost));
        structuralDirty = true;
      }
    }
  }
  if (structuralDirty) {
    if (o.autoWasm) o.autoEvidence.fuseBatch(candidates, { candidates: universe });
    else for (const c of candidates) c.fusion = fuse(c.evidence, { candidates: universe });
    order(candidates);
    result = decide(candidates);
  }

  let inPassing = false;
  if (result.top && verdictRank(result.verdict) > verdictRank(VERDICT.AMBIGUOUS)) {
    const texts = functionTexts(result.top.addr, o);
    inPassing = native ? native.namedInPassing(result.top, texts) : namedInPassing(result.top, texts, goal);
  }
  const relay = !!(goal.expects?.store && result.top?.isStringRelay);
  const value = goal.expects?.call ? null : namedValue(ranked, candidates);
  const finished = o.autoWasm
    ? o.autoEvidence.finishFunctions(candidates, result, o.analyze, spent(o) || aborted, inPassing, value, relay) : null;
  if (finished) result = finished.result;
  else if (o.analyze && result.verdict === VERDICT.CONFIRMED && candidates.length >= 2) {
    const topLo = candidates[0]?.fusion?.logOdds ?? -Infinity;
    const unverifiedKeys = new Set();
    for (let i = 1; i < candidates.length; i++) {
      const cand = candidates[i];
      if (!cand || cand.verified || cand.verifications?.length) continue;
      const candUpper = (cand.fusion?.rawLogOdds ?? cand.fusion?.logOdds ?? -Infinity) + Math.log(4000);
      if (candUpper >= topLo - Math.log(20)) {
        unverifiedKeys.add(cand.key);
      }
    }
    if (unverifiedKeys.size > 0) {
      const missing = Array.isArray(result.missing) ? result.missing.slice() : [];
      if (!missing.includes('unverified-contender')) missing.push('unverified-contender');
      if ((spent(o) || aborted) && !missing.includes('verification-budget')) missing.push('verification-budget');
      const pTop = result.top?.fusion?.probability ?? 0;
      const canLikely = pTop >= 0.85 && (result.margin ?? 0) >= Math.log(4);
      result = {
        ...result,
        verdict: canLikely ? VERDICT.LIKELY : VERDICT.AMBIGUOUS,
        missing,
      };
    }
  }
  if (!finished && inPassing) {
    result = { ...result, verdict: VERDICT.AMBIGUOUS, missing: [...result.missing, 'need-text-focus'] };
  }
  // REG-RELAY-UNSETTLED: as finish_functions (auto_fusion.cpp).
  if (!finished && relay && verdictRank(result.verdict) > verdictRank(VERDICT.AMBIGUOUS)) {
    result = { ...result, verdict: VERDICT.AMBIGUOUS, missing: [...result.missing, 'no-value-change'] };
  }

  const dedupedCandidates = finished ? finished.candidates : dedupeFunctionCandidates(candidates);
  for (const c of dedupedCandidates) {
    c.score = score(c.fusion);
    c.probability = c.fusion.probability;
    c.stars = stars(c.fusion, c === result.top ? result.verdict : null);
    c.why = explain(c.fusion);
    c.pinpointReasons = extractCandidateReasons(c);
  }
  const tiedVerified = finished ? finished.tiedVerified : dedupedCandidates.filter(
    (c) => c.fusion && c.fusion.verified > 0 && c.fusion.probability >= CONFIRM_P).length;
  // REG-NAMED-VALUE-FIRST: the rule and its counts are in finish_functions (auto_fusion.cpp).
  const named = finished ? finished.named
    : verdictRank(result.verdict) <= verdictRank(VERDICT.AMBIGUOUS) && tiedVerified < 2 ? pickNamedValue(value) : null;
  if (named) {
    const others = dedupedCandidates.filter(c => c !== named);
    dedupedCandidates.splice(0, dedupedCandidates.length, named, ...others);
    // The reasons are about the answer: that the texts of the function replaced here
    // are about something else (need-text-focus) says nothing about this one.
    const missing = result.top === named ? result.missing : [...decide([named, ...others.slice(0, 1)]).missing,
      ...result.missing.filter(m => m === 'verification-budget')];
    // "Nothing ties this to the goal" is not true of a value next to its name.
    result = { ...result, missing:missing.filter(m => m !== 'need-name-evidence'), verdict:VERDICT.AMBIGUOUS, top:named, runnerUp:others[0] ?? null, margin:0, marginRatio:1 };
    named.stars = stars(named.fusion, result.verdict);
  }
  const finalCandidates = dedupedCandidates.slice(0, resultLimit(o.limit, 12));
  if (o.evidenceStore) {
    recordPinpointEvidence(o.evidenceStore, {
      goal,
      query: goal?.text || '',
      epoch: o.epoch ?? 0,
      candidates: finalCandidates,
      pinpointResult: { candidates: finalCandidates },
    });
  }

  /*
   * 「絞りきれていません」には 2 通りある。
   *   決め手が無くて並んでいる  … まだ何も分かっていない
   *   どれも命令で確かめられた  … その処理が本当に複数ある
   *
   * 攻撃力の計算が sub_100036588（アップ・コンボ）と sub_10003950C（ダウン・無効）に
   * 分かれているのは、絞り込みの失敗ではなく、そういう作りだという答え。
   * 数えておいて、画面で言い分けられるようにする。
   */
  const uniqueBfsReasons = [...new Set(callerBfsReasons.filter(Boolean))];

  return {
    goal, kind: 'function',
    verdict: result.verdict,
    top: result.top || null,
    runnerUp: result.runnerUp || null,
    margin: result.margin,
    marginRatio: result.marginRatio,
    missing: result.missing,
    tiedVerified,
    // The probabilities compare texts and forms, not the reason this answer was chosen for.
    ...(named ? { namedValue: true } : null),
    candidates: finalCandidates,
    partial: callerBfsPartial,
    ...(uniqueBfsReasons.length ? { partialReason: uniqueBfsReasons[0], completeness: { complete: !callerBfsPartial, partial: callerBfsPartial, reasons: uniqueBfsReasons } } : { completeness: { complete: true, partial: false, reasons: [] } }),
    universe, checked,
    ...(diagnostics.length ? { diagnostics } : {}),
  };
}

/* ────────────────────────────────────────────────────────────
   形から立てた候補を、逆アセンブルで裏取りする
   ──────────────────────────────────────────────────────────── */

/* 裏取りに開く関数の数と、開く候補の数。ここを増やすと確実に遅くなる。 */
const VERIFY_CANDIDATES = 4;
const VERIFY_FUNCTIONS = 3;

/**
 * 候補の中の「形から出たもの」について、その位置を書き換えている関数を実際に開き、
 * 何をしているのかを命令から取り出して e.proof に積む。
 */
async function verifyShapes(list, o, progress, cancelled) {
  if (!o.analyze) return;
  const targets = o.autoWasm ? autoShapeTargets(list, VERIFY_CANDIDATES) : list.filter((e) => e.fromShape && (e.shapeSites || []).length)
    .slice(0, VERIFY_CANDIDATES);
  if (!targets.length) return;
  const program = o.program || null;
  let done = 0;
  for (const e of targets) {
    e.proof = [];
    e.verifyTried = 0;
    const seen = new Set();
    for (const site of e.shapeSites) {
      if (cancelled() || spent(o)) return;
      if (e.proof.length >= VERIFY_FUNCTIONS) break;
      const range = program ? program.functionRange(site) : null;
      const start = range ? range.start : null;
      if (start == null || seen.has(start.toString())) continue;
      seen.add(start.toString());
      progress({ phase: 'verify-shape', done: done++, all: targets.length * VERIFY_FUNCTIONS });
      charge(o);
      e.verifyTried++;
      let model = null;
      try { model = await o.analyze(start, range.end != null ? range.end : null); }
      catch (err) { if (err?.code === 'AUTO_WASM_REQUIRED') throw err; model = null; }
      // REG-PIN-SHAPE-CANCEL (pinpoint-precision-tempo.test.mjs):
      // cancellation while returning a valid +0x20 decrement leaves zero
      // proofs. A completed analysis of the same instructions yields one.
      if (cancelled()) return;
      if (!model) continue;
      const native = o.autoWasm ? autoChangeAt(model, start, e.offset, o.textAt) : null;
      const purpose = native ? native.purpose : describePurpose({
        model, addr: start, fields: o.fields, textAt: o.textAt || null,
      });
      if (!purpose) continue;
      const change = native ? native.change : changeAt(purpose, e.offset);
      /*
       * その場所を触っていなければ、証拠にはしない。
       * 走査の側の取り違え（分岐をまたいだ追跡）はここで落ちる。
       */
      if (!change) continue;
      e.proof.push({ fn: start, change, purpose, site });
      if (!e.functions.some((f) => f.addr === start)) {
        e.functions.push({ addr: start, name: null, strings: 0 });
      }
    }
    /*
     * 大きさは、実際に読み書きしている命令に合わせる。
     *
     * 見出しに「8 バイト」と出しながら、そのすぐ下の裏取りが
     * 「4 バイトを減らす」と言っている、という食い違いがここで消える。
     * 走査や別の候補が見た大きさより、開いて数えたほうが確か。
     */
    if (o.autoWasm) {
      const { size } = autoProofTally(e);
      if (size) { e.size = size; e.sizeVerified = true; }
      continue;
    }
    const tally = new Map();
    for (const p of e.proof) {
      const s = p.change.size;
      if (s) tally.set(s, (tally.get(s) || 0) + 1);
    }
    let best = null;
    for (const [s, n] of tally) if (!best || n > best[1]) best = [s, n];
    if (best) { e.size = best[0]; e.sizeVerified = true; }
  }
}

/**
 * 同じずらし幅を指している候補を 1 つにたたむ。
 *
 * 残すのは「材料の多いほう」。目的の文言を参照する関数から出たものは
 * 読んだ命令と比較を持っているので、そちらを台にして、ふるまい側の
 * 裏取り（proof / shape / 走査で数えた場所）を足し込む。
 */
function addManualLocationEvidence(e, o, goal) {
  if (e.updates.length) {
    const last = e.updates[0].steps.length ? e.updates[0].steps[e.updates[0].steps.length - 1] : null;
    e.evidence.push(evidence('loc-rmw', 1, {
      n: e.updates.length,
      address: e.updates[0].store.address,
      op: last ? last.op : null,
    }));
    if (e.updates.some((u) => u.steps && u.steps.length)) {
      e.evidence.push(evidence('loc-arith', 1, { n: e.updates.length }));
    }
  }
  if (e.compares.length) {
    e.evidence.push(evidence('loc-guard', Math.min(1, e.compares.length / 2), {
      value: e.compares[0].value,
    }));
  }
  if (e.goalStringRefs) {
    e.evidence.push(evidence('loc-in-goal-fn', Math.min(1, e.goalStringRefs / 2), {
      n: e.goalStringRefs,
      name: e.functions[0] ? e.functions[0].name : null,
      addr: e.functions[0] ? e.functions[0].addr : null,
    }));
  }
  if (e.functions.length >= 2) {
    e.evidence.push(evidence('loc-shared', Math.min(1, e.functions.length / 3), { n: e.functions.length }));
  }
  if (e.size === 4 || e.size === 8) e.evidence.push(evidence('loc-size', 0.8, { size: e.size }));
  if (e.base) e.evidence.push(evidence('loc-not-stack', 1, { base: e.base }));

  /*
   * コード全体でのふるまい。名前が 1 つも残っていないアプリでは、
   * これが「その値がその目的のものだ」と言える唯一の手がかりになる。
   */
  if (o.shapes) {
    const sh = shapeEvidenceFor(o.shapes, Number(e.offset), goal.id);
    if (sh) {
      e.shape = sh.shape;
      /*
       * そのふるまいが、どれだけ珍しいか。
       *
       * 走査で見えた位置は 342 個あって、そのうち体力の形（減って・増えて・
       * 0 で止まって・減らす量がよそから来る）に当てはまるのは 4 個しかない。
       * ここを固定の ×7 で数えていたので、いくら形が合っていても
       * 「文言を参照している関数の中にあった」に負けていた。
       * 珍しさは測れるのだから、測った値を使う。
       */
      for (const c of sh.codes) {
        let lr = null;
        if (SHAPE_CODES.has(c.code)) {
          const matched = shapeMatchCount(o.shapes, goal.id);
          if (matched <= 0) continue;
          lr = rarityLR(o.shapes.size, matched);
          if (!(lr > 0)) continue;
        }
        e.evidence.push(evidence(c.code, c.strength, c.detail, lr));
      }
    }
  }
}

function locationIdentityOf(e) {
  if (!e) return null;
  if (e.className) return String(e.className);
  if (e.identity != null) return String(e.identity);
  if (e.shape && e.shape.identityKnown && e.shape.identity != null) return String(e.shape.identity);
  return null;
}

/* 持ち主の分かる場所と分からない場所を 1 つにまとめると、証拠の一部は別の物の
 * ものかもしれない。REG-LOCATION-OBJECT ではこれも持ち主不明として扱う。 */
function mixesOwners(a, b) {
  return a.ownerMixed === true || b.ownerMixed === true ||
    (locationIdentityOf(a) == null) !== (locationIdentityOf(b) == null);
}

function mergeByOffset(list) {
  const byOffset = new Map();
  const out = [];
  for (const e of list) {
    const key = e.offset != null ? e.offset.toString() : e.key;
    const buckets = byOffset.get(key);
    const eId = locationIdentityOf(e);
    let hit = null;
    if (buckets) {
      if (eId != null) {
        hit = buckets.find((b) => locationIdentityOf(b) === eId) ||
          buckets.find((b) => locationIdentityOf(b) == null) ||
          null;
      } else if (buckets.length === 1) {
        hit = buckets[0];
      } else {
        hit = buckets.find((b) => locationIdentityOf(b) == null) || null;
      }
    }
    if (!hit) {
      if (buckets) buckets.push(e);
      else byOffset.set(key, [e]);
      out.push(e);
      continue;
    }
    if (mixesOwners(hit, e)) hit.ownerMixed = true;
    if (!hit.className && e.className) hit.className = e.className;
    if (hit.identity == null && e.identity != null) hit.identity = e.identity;
    // 大きさは、実際に開いて数えたほうを優先する（見出しと裏取りを食い違わせない）
    if (e.sizeVerified && !hit.sizeVerified) { hit.size = e.size; hit.sizeVerified = true; }
    else if (!hit.size && e.size) hit.size = e.size;
    if (!hit.base && e.base) hit.base = e.base;
    if (e.fromShape) {
      hit.fromShape = true;
      hit.shape = hit.shape || e.shape;
      hit.shapeSites = (hit.shapeSites || []).concat(e.shapeSites || []);
      hit.proof = (hit.proof || []).concat(e.proof || []);
      if (e.verifyTried) hit.verifyTried = (hit.verifyTried || 0) + e.verifyTried;
    } else {
      hit.updates = hit.updates.concat(e.updates);
      hit.compares = hit.compares.concat(e.compares);
    }
    for (const f of e.functions) {
      const existing = hit.functions.find((x) => x.addr === f.addr);
      if (!existing) hit.functions.push(f);
      else if ((f.strings || 0) > (existing.strings || 0)) existing.strings = f.strings;
    }
    hit.goalStringRefs = hit.functions.filter((f) => (f.strings || 0) > 0).length;
    if ((e.siteCount || 0) > (hit.siteCount || 0)) {
      hit.siteCount = e.siteCount;
      if (e.sites && e.sites.length) hit.sites = e.sites;
    }
  }
  return out;
}

/* 「命令で確かめたうえで、ほぼ確実」と言える確率。 */
const CONFIRM_P = 0.99;

/* ふるまいが「その目的の値である」と名指ししている証拠。珍しさから尤度比を作る。 */
const SHAPE_CODES = new Set(['loc-damage-source', 'loc-resource-drain', 'loc-self-resource']);

/* その目的のふるまいに当てはまる位置が、走査で見えた中に何個あるか。 */
const shapeMatchCache = new WeakMap();
function shapeMatchCount(shapes, goalId) {
  let per = shapeMatchCache.get(shapes);
  if (!per) { per = new Map(); shapeMatchCache.set(shapes, per); }
  if (!per.has(goalId)) per.set(goalId, shapesByGoal(shapes, goalId, 64).length);
  return per.get(goalId);
}

/* rank.js の理由コード → 尤度比つきの証拠へ翻訳する。
   点数のままだと、候補の数を考えに入れられないため。 */
const REASON_TO_EVIDENCE = {
  'string-ref': 'fn-string-ref',
  'name-match': 'fn-name-match',
  'callee-name': 'fn-callee-match',
  'caller-name': 'fn-caller-match',
  'calls-match': 'fn-callee-match',
  'called-by-match': 'fn-caller-match',
  numeric: 'fn-numeric',
  popular: 'fn-called-often',
  'size-penalty': 'fn-too-large',
  vendor: 'third-party-class',
  'crypto-const': 'fn-crypto-const',
  'state-key': 'fn-state-key',
  'field-label': 'fn-field-label',
  'value-form': 'fn-value-form',
  countdown: 'fn-countdown',
};

/** The first ranked function with its points for a saved key, a label and a visible change, and the one that leads()
 * marks. That is read from the merged candidates: a ranked row may be empty (REG-FN-MERGE). */
function namedValue(ranked, candidates) {
  const reasons = ranked[0]?.reasons ?? [], points = code => Math.max(0, ...reasons.filter(r => r.code === code).map(r => r.points));
  return { first:ranked[0] && candidates.find(c => c.addr === ranked[0].addr), key:points('state-key'), label:points('field-label'), change:points('value-form'),
    answer:candidates.find(c => c.evidence.some(e => e.code === 'fn-value-form' && e.detail?.answers)) };
}
/** Manual mode only: the same choice as finish_functions (auto_fusion.cpp). */
function pickNamedValue(value) {
  const first = value?.change >= 12 ? value.first : null;
  return (value?.key >= 12 && first) || value?.answer || (value?.label >= 12 && first) || null;
}

function buildFunctionCandidate(c, goal, o) {
  const ev = [];
  const owner = o.fields ? o.fields.ownerOf(c.addr) : null;

  for (const r of c.reasons || []) {
    let code = Object.hasOwn(REASON_TO_EVIDENCE, r.code) ? REASON_TO_EVIDENCE[r.code] : null;
    if (!code) continue;
    if (r.code === 'vendor') {
      code = c.vendor && c.vendor.confidence && c.vendor.confidence !== 'high'
        ? 'library-prefix-class'
        : 'third-party-class';
      ev.push(evidence(code, 1, r.detail));
      continue;
    }
    if (code === 'fn-numeric' && ev.some((e) => e.code === 'fn-numeric')) continue;
    // 元の配点を 0..1 の濃さに直す（配点の最大で割る）
    const strength = Math.max(0.2, Math.min(1, Math.abs(r.points) / 25));
    const detailObj = code === 'fn-string-ref' && r.detail?.text ? { ...r.detail, sourceKey: `string:${r.detail.text}` } : r.detail;
    ev.push(evidence(code, strength, detailObj));
  }

  /*
   * 開発者が書いた文言による名指し。
   *
   * 「攻撃力アップ:%d 基ダ×(100+%d+[コンボ:%d])÷100」を参照している関数が、
   * 17MB の中にこの 1 個しかない ——「攻撃力の計算はここ」と言い切れる材料は、
   * クラス名が残っていないアプリではこれしかない。上の rank 由来の証拠は
   * 「文字列を参照している」までしか見ておらず、何個の関数が参照しているかを
   * 捨てていたので、ここで排他性から尤度比を作り直す。
   *
   * 別々の文言はそれぞれ独立した観測として数える（同じ文言の重複は数えない）。
   */
  const fnRole = c.name ? numericSymbolRole(goal, c.name) : 'neutral';
  const hasVendorConflict = !!(c.vendor && vendorConflicts(goal.id, c.vendor, goal.text));
  const total = Math.max(50, o.functionCount || (o.symbols ? o.symbols.functionCount : 0) || 2000);
  if (total > 0 && fnRole !== 'non-value' && !hasVendorConflict) {
    const seenText = new Set();
    const named = [];
    for (const s of c.strings || []) {
      if (!s || s.users == null || s.users <= 0 || seenText.has(s.text)) continue;
      seenText.add(s.text);
      const lr = exclusiveLR(total, s.users, s.score || 0, s.text);
      if (lr <= 1) continue;
      named.push({ s, lr });
    }
    // 効きの強い（＝いちばん排他的な）ものから、決められた本数だけ数える
    named.sort((a, b) => b.lr - a.lr);
    for (const { s, lr } of named.slice(0, EXCLUSIVE_MAX_STRINGS)) {
      ev.push(evidence('fn-string-exclusive', 1,
        { text: s.text, term: s.term, addr: s.addr, site: s.site, users: s.users, of: total, sourceKey: `string:${s.text}` }, lr));
    }
  }
  if (owner) {
    const m = matchName(goal, owner.sel || '');
    if (m) ev.push(evidence('fn-selector', m.score, { sel: owner.sel, className: owner.className }));
    const cm = matchText(goal, owner.className);
    if (cm) ev.push(evidence('fn-owner-class', cm.score, { className: owner.className }));
  }
  if (c.name) {
    const leaf = extractCallableLeaf(c.name).leaf;
    if (matchName(goal, c.name) || (leaf && matchName(goal, leaf))) {
      const norm = normalizeFieldName(leaf || c.name.replace(/^[-+]\[[^\s]+\s|\]$/g, ''));
      const m = matchField(goal, norm);
      if ((m && m.exact) || numericSymbolRole(goal, c.name) === 'value') {
        ev.push(evidence('fn-name-exact', 1, { name: c.name }));
      }
    }
  }

  return {
    key: c.addr.toString(),
    kind: 'function',
    addr: c.addr,
    name: c.name || null,
    owner,
    stats: c.stats || null,
    strings: c.strings || [],
    evidence: ev,
    verifications: [],
    updates: [],
    fusion: null,
  };
}

/*
 * 文言に書かれている計算式の数字が、命令の即値として実在するか。
 *
 * 「攻撃力アップ:%d 基ダ×(100+%d+[コンボ:%d])÷100」の 100 が、
 * その文言を参照している関数の中に即値として 12 個ある——これは偶然ではない。
 * 開発者の書いた説明と、コンパイラが吐いた命令が、別々の出どころで一致している。
 *
 * 小さい数（0〜9）は何にでも出るので数えない。
 */
const FORMULA_MIN_CONST = 10;

const FORMULA_ASSET_EXT_RE = /(?:^|[\s"'(\[])(?:[\w.%/-]+\/)?[\w.%-]+\.(?:png|jpe?g|webp|gif|svg|bmp|tga|dds|pvr|astc|ktx|mp3|wav|ogg|m4a|aac|mp4|mov|json|xml|plist|yaml|yml|ini|cfg|csv|tsv|txt|bin|dat|db|sqlite|sql|lua|js|ts|py|rb|sh|cpp|cxx|cc|c|h|hpp|hh|mm|m|swift|kt|java|cs|rs|go|dll|so|dylib|a|o|obj|exe|apk|ipa|zip|gz|tar|pak|bundle|asset|prefab|unity|fbx|ttf|otf|woff2?|fnt|shader|glsl|metal|hlsl|vert|frag|html?|css)(?:$|\b|[\s"')\]:])/i;
const FORMULA_RTTI_RE = /(?:^|\b)_?Z(?:N\d+[A-Za-z_]|K\d+|St|T[A-Z])/;
const FORMULA_LOG_TAG_RE = /^\s*(?:\[[^\]]{1,40}\]\s*|<[A-Za-z0-9_.:-]{1,32}>\s*|(?:ERROR|WARN(?:ING)?|INFO|DEBUG|TRACE|FATAL|LOG|ASSERT(?:ION)?)\s*[:\[])/i;
const FORMULA_SOURCE_LINE_RE = /\.(?:c|cc|cpp|cxx|h|hpp|m|mm|swift|java|kt|cs|rs|go):\d+/i;
const FORMULA_CXX_SIG_RE = /(?:\b[A-Za-z_]\w*::[A-Za-z_~]\w*\s*\(|\b(?:const\s+)?(?:void|bool|int|float|double|char|size_t|u?int\d+_t|auto|std::\w+)\s+[A-Za-z_]\w*::|::[A-Za-z_]\w*<[^>]*>)/;
const FORMULA_SYNTAX_RE = /(?:[+×÷*=<≥≤>]|(?:\d|\)|%[diuoxXfFeEgG])\s*[-\/]\s*(?:\d|\(|%[A-Za-z])|%[-+0 #]*(?:\d+|\*)?(?:\.(?:\d+|\*))?(?:hh|h|ll|l|z|t|j|L)?[diuoxXfFeEgG]|\d+\s*%|\b(?:min|max|clamp|floor|ceil|round|mod)\s*\()/i;
const FORMULA_INSN_RE = /^(?:add|adds|sub|subs|cmp|cmn|ccmp|ccmn|fcmp|fadd|fsub|fmul|fdiv|mov|movz|movn|movk|movzx|movsx|movsxd|fmov|tst|test|imul|mul|idiv|div|inc|dec|lea|addss|subss|mulss|divss|addsd|subsd|mulsd|divsd|comiss|comisd|ucomiss|ucomisd)$/i;
const NUMERIC_MUL_DIV_RE = /^(mul|imul|madd|msub|sdiv|udiv|idiv|div|fmul|fdiv|mulss|divss|mulsd|divsd)$/i;
const NUMERIC_ADD_SUB_RE = /^(add|adds|sub|subs|inc|dec|fadd|fsub|addss|subss|addsd|subsd)$/i;
const CTRL_BOUNDARY_RE = /^(?:b(?:\.|$)|cbz$|cbnz$|tbz$|tbnz$|br$|blr$|bl$|ret$|retq$|retaa$|retab$|jmp$|jmpq$|j[a-z]{1,4}$|call$|callq$)/i;

function isFormulaString(text) {
  if (typeof text !== 'string') return false;
  const s = text.trim();
  if (!s) return false;
  if (FORMULA_RTTI_RE.test(s)) return false;
  if (FORMULA_LOG_TAG_RE.test(s)) return false;
  if (FORMULA_SOURCE_LINE_RE.test(s)) return false;
  if (FORMULA_ASSET_EXT_RE.test(s)) return false;
  if (FORMULA_CXX_SIG_RE.test(s)) return false;
  return FORMULA_SYNTAX_RE.test(s);
}

/*
 * REG-FORMULA-OPERAND (tests/formula-operand.test.mjs)
 *
 * 文言が式に見えても、中の数字が計算に使われるとは限らない。fheroes2 の設定
 * 「# AI movement speed: 0 - 10」の 10 が改行文字 (10) と一致し、設定を書き出す
 * だけの関数が「移動速度の処理」として確定になっていた。演算子の相手か
 * min/max などの引数だけを数える。
 *  - 「0 - 10」「1/40」のように数字どうしを - と / で結んだものは範囲や日付。
 *  - 「AES-100」「images/100」の名前は値ではない。英字の名前は、別の演算子に続く
 *    とき (atk * rate / 100) だけ - と / の相手になる。
 *  - 「<b>100</b>」の < と > は書式。「= 100」「100%」は設定値や割合。
 * 全角の記号は半角と同じに読む。数字の前後 200 文字だけを見る。
 * C++ 側は auto_verify_candidate.hpp の operand()。
 */
const FORMULA_WINDOW = 200;
const FORMULA_CALL_RE = /(?:^|[^A-Za-z0-9_])(?:min|max|clamp|floor|ceil|round|mod)\s*$/i;
const FORMULA_LEFT_RE = new RegExp([
  String.raw`(?:[×÷*≥≤]|[<>=!]=|(?:^|[^+])\+|<)\s*$`,
  String.raw`[A-Za-z0-9_)\]]\s*[-/]=\s*$`,
  String.raw`(?:[)\]}]|(?![\s\u2000-\u206f\u3000-\u303f])[\u0080-\uffff]|%[-+0 #\d.*hlLzjt]{0,8}[diuoxXfFeEgG])\s*[-/]\s*$`,
  String.raw`[×÷*+]\s*[A-Za-z_]\w*\s*/\s*$`,
  String.raw`=\s+[A-Za-z_]\w*\s+/\s*$`,
  String.raw`[×÷*+=]\s*[A-Za-z_]\w*\s+-\s*$`,
].join('|'));
const FORMULA_RIGHT_RE = /^\s*(?:[×÷*≥≤>]|[<=!]=|\+(?!\+)|<(?![A-Za-z/])|[-/]\s*[([%]|[-/]\s*[A-Za-z_]\w*\s*[×÷*+])/;
export function isFormulaOperand(text, start, end) {
  const ascii = (s) => s.replace(/[\uff01-\uff5e]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0));
  const left = ascii(text.slice(Math.max(0, start - FORMULA_WINDOW), start));
  const right = ascii(text.slice(end, end + FORMULA_WINDOW));
  if (FORMULA_LEFT_RE.test(left) || FORMULA_RIGHT_RE.test(right)) return true;
  if (/>\s*$/.test(left) && !/<[A-Za-z/][^<>]*>\s*$/.test(left)) return true;
  let depth = 0;
  for (let i = left.length - 1; i >= 0; i--) {
    if (left[i] === ')') depth++;
    else if (left[i] === '(' && depth-- === 0) {
      const before = left.slice(0, i);
      if (FORMULA_CALL_RE.test(before)) return true;
      // min(x, (100)) の内側の括弧はまとめているだけ。printf(100) は別の関数。
      if (/(?!\s)[A-Za-z0-9_\u0080-\uffff]\s*$/.test(before)) return false;
      depth = 0;
    }
  }
  return false;
}

function regIdentity(op) {
  if (!op) return null;
  if (typeof op === 'string') {
    const s = op.trim().toLowerCase();
    if (s === 'wzr' || s === 'xzr') return 'zr';
    if (s === 'sp' || s === 'wsp') return 'sp';
    if (s === 'fp' || s === 'x29' || s === 'w29') return 'fp';
    const m = /^[wx](\d+)$/.exec(s);
    if (m) return 'x' + m[1];
    if (s === 'rsp' || s === 'esp') return 'sp';
    if (s === 'rbp' || s === 'ebp') return 'fp';
    const x86 = /^(?:[re]?([abcd])x|([abcd])[hl]|[re]?(si|di)l?|r(8|9|1[0-5])[dwb]?|xmm(\d+))$/.exec(s);
    if (x86) {
      if (x86[1] || x86[2]) return 'r' + (x86[1] || x86[2]) + 'x';
      if (x86[3]) return 'r' + x86[3];
      if (x86[4]) return 'r' + x86[4];
      if (x86[5]) return 'xmm' + x86[5];
    }
    return null;
  }
  if (op.k === 'reg') {
    const name = String(op.text || op.name || '').trim().toLowerCase();
    if (op.cls === 'zr' || name === 'wzr' || name === 'xzr') return 'zr';
    if (op.cls === 'sp' || name === 'sp' || name === 'wsp') return 'sp';
    if ((op.cls === 'gp' && op.num === 29) || name === 'fp' || name === 'x29' || name === 'w29') return 'fp';
    if (op.cls === 'gp' && op.num != null) return 'x' + op.num;
    if (name) return regIdentity(name);
  }
  return null;
}

function isImmOperand(op) {
  if (!op) return false;
  if (typeof op === 'string') {
    const s = op.trim();
    return s.startsWith('#') || /pageoff/i.test(s) || /^-?(?:0x[0-9a-f]+|\d+)$/i.test(s);
  }
  return op.k === 'imm';
}

function operandListOf(insn) {
  if (Array.isArray(insn?.ops) && insn.ops.length) return insn.ops;
  if (typeof insn?.operands === 'string' && insn.operands.trim()) {
    return insn.operands.split(',').map((s) => s.trim());
  }
  return [];
}

function countPureNumericArithmetic(insns) {
  let count = 0;
  const adrpRegs = new Set();
  let prevWasAdrp = false;
  let prevAdrpReg = null;

  for (const insn of insns || []) {
    const mn = String(insn?.mnemonic || '').trim();
    if (!mn) {
      prevWasAdrp = false;
      prevAdrpReg = null;
      continue;
    }
    const ops = operandListOf(insn);
    const dstKey = regIdentity(ops[0]);

    if (/^adrp$/i.test(mn)) {
      if (dstKey && dstKey !== 'zr') adrpRegs.add(dstKey);
      prevWasAdrp = true;
      prevAdrpReg = dstKey;
      continue;
    }

    if (NUMERIC_MUL_DIV_RE.test(mn)) {
      count++;
      if (dstKey && dstKey !== 'zr') adrpRegs.delete(dstKey);
      prevWasAdrp = false;
      prevAdrpReg = null;
      continue;
    }

    if (NUMERIC_ADD_SUB_RE.test(mn)) {
      if (/^f(?:add|sub)$/i.test(mn)) {
        count++;
      } else {
        const src1Key = regIdentity(ops[1]);
        const src2Key = regIdentity(ops[2]);
        const isZeroDst = dstKey === 'zr';
        const isStackOrFp = dstKey === 'sp' || dstKey === 'fp' ||
          src1Key === 'sp' || src1Key === 'fp' ||
          src2Key === 'sp' || src2Key === 'fp';
        const isAdrpPageAdd = /^add$/i.test(mn) &&
          isImmOperand(ops[2]) &&
          ((src1Key && adrpRegs.has(src1Key)) || (prevWasAdrp && (!prevAdrpReg || prevAdrpReg === src1Key)));
        if (!isZeroDst && !isStackOrFp && !isAdrpPageAdd) {
          count++;
        }
      }
      if (dstKey && dstKey !== 'zr') adrpRegs.delete(dstKey);
      prevWasAdrp = false;
      prevAdrpReg = null;
      continue;
    }

    if (CTRL_BOUNDARY_RE.test(mn)) {
      adrpRegs.clear();
    } else {
      if (Array.isArray(insn?.writes)) {
        for (const w of insn.writes) {
          const wk = regIdentity(w);
          if (wk) adrpRegs.delete(wk);
        }
      }
      if (!insn?.memory || insn.memory.kind !== 'store') {
        if (dstKey && dstKey !== 'zr') adrpRegs.delete(dstKey);
      }
    }
    prevWasAdrp = false;
    prevAdrpReg = null;
  }
  return count;
}

const RMW_STACK_REGS = new Set(['sp', 'fp', 'x29', 'w29', 'rsp', 'rbp', 'esp', 'ebp', 'rip', 'eip']);
const RMW_LOAD_RE = /^(?:ldr|ldur|ldrsw|ldrh|ldrb|ldursw|mov|movsx|movsxd|movzx|movss|movsd)$/i;
const RMW_STORE_RE = /^(?:str|stur|strh|strb|mov|movss|movsd)$/i;
const RMW_DIRECT_MEM_OP_RE = /^(?:add|sub|adc|sbb|inc|dec)$/i;
const RMW_SUB_RE = /^(?:sub|subs|fsub|subss|subsd|dec|sbb)$/i;
const RMW_ADD_RE = /^(?:add|adds|fadd|addss|addsd|inc|adc)$/i;
const RMW_CLAMP_RE = /^(?:cmp|cmn|fcmp|csel|csinc|csinv|csneg|fmax|fmin|fmaxnm|fminnm|cmov\w+|b\.(?:le|lt|ge|gt|ls|lo|hi|hs|eq|ne)|cbz|cbnz|tbz|tbnz|j(?:le|l|ge|g|be|b|ae|a|s|ns|e|ne))$/i;
const RMW_CALL_RE = /^(?:bl|blr|blraa|blrab|call|callq)$/i;

/** The manual form of answering() in cpp/src/analysis/auto_fusion.cpp (REG-CONTAINER-HEAD). */
function answeringPlaces(list, ranked) {
  return list.filter((e) => !(e.objectUnknown && ((ranked && !(e.fusion.probability >= 0.15)) || Number(e.offset) % 2 !== 0
    || e.evidence.some((x) => x.code === 'loc-container-head'))));
}

/*
 * REG-REFERENCE-COUNT (tests/goal-own-code.test.mjs). ldaxr; sub #1; stlxr
 * releases a shared pointer and is no evidence of a changed game value. Same
 * rule as counts_references() in cpp/src/analysis/auto_verify_candidate.hpp.
 */
function countsReferences(bytes, load, store) {
  if (!(load >= 0 && store > load && store + 4 <= bytes.length)) return false;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const exclusive = (at) => (view.getUint32(at, true) & 0x3f000000) === 0x08000000;
  if (!exclusive(load) || !exclusive(store)) return false;
  for (let at = load + 4; at < store; at += 4) if ((view.getUint32(at, true) & 0x1ffffc00) === 0x11000400) return true;
  return false;
}
const EXCLUSIVE_LOAD_RE = /^lda?xr[bh]?$/;
const STEP_ONE_RE = /,\s*#?(?:0x)?1$/i;

function parseFieldMemRef(insn) {
  if (insn?.memory && !insn.memory.stack && insn.memory.base) {
    const base = String(insn.memory.base).toLowerCase();
    if (RMW_STACK_REGS.has(base)) return null;
    const rawOff = insn.memory.disp ?? insn.memory.offset;
    const off = rawOff != null ? String(rawOff) : '0';
    return { base, offset: off, kind: insn.memory.kind || null };
  }
  const ops = String(insn?.operands || insn?.ops || '');
  const mArm = /\[([xw]\d+|sp|fp)(?:,\s*#(-?0x[0-9a-f]+|-?\d+))?\]/i.exec(ops);
  if (mArm) {
    const base = mArm[1].toLowerCase();
    if (RMW_STACK_REGS.has(base)) return null;
    return { base, offset: (mArm[2] || '0').toLowerCase(), kind: null };
  }
  const mX86 = /\[([re]?(?:ax|bx|cx|dx|si|di|bp|sp)|r(?:[89]|1[0-5])d?)(?:\s*([+-])\s*(0x[0-9a-f]+|\d+))?\]/i.exec(ops);
  if (mX86) {
    const base = mX86[1].toLowerCase();
    if (RMW_STACK_REGS.has(base)) return null;
    const sign = mX86[2] === '-' ? '-' : '';
    const off = mX86[3] ? `${sign}${mX86[3].toLowerCase()}` : '0';
    return { base, offset: off, kind: null };
  }
  return null;
}

/**
 * General-purpose Read-Modify-Write (+ clamp/bounds-check) field detector for
 * ARM64 and x86-64 instruction streams. Excludes stack/frame slots.
 */
export function detectFieldRmwPatterns(insns) {
  const list = Array.isArray(insns) ? insns : [];
  const loads = new Map();
  const fields = [];
  let subRmwCount = 0;
  let addRmwCount = 0;
  let clampedRmwCount = 0;

  for (let i = 0; i < list.length; i++) {
    const insn = list[i];
    const mn = String(insn?.mnemonic || insn?.mn || '').trim().toLowerCase();
    if (!mn) continue;
    if (RMW_CALL_RE.test(mn)) { loads.clear(); continue; }
    const opsText = String(insn?.operands || insn?.ops || '').trim();
    const firstComma = opsText.indexOf(',');
    const dstOp = (firstComma >= 0 ? opsText.slice(0, firstComma) : opsText).trim();
    const mem = parseFieldMemRef(insn);
    const dstIsMem = dstOp.includes('[');

    if (mem && RMW_DIRECT_MEM_OP_RE.test(mn) && dstIsMem) {
      const hasSub = RMW_SUB_RE.test(mn);
      const hasAdd = RMW_ADD_RE.test(mn);
      let clamped = false;
      for (let k = i + 1; k < Math.min(list.length, i + 5); k++) {
        const km = String(list[k]?.mnemonic || list[k]?.mn || '').trim().toLowerCase();
        if (RMW_CLAMP_RE.test(km)) { clamped = true; break; }
      }
      if (hasSub) subRmwCount++; else if (hasAdd) addRmwCount++;
      if (clamped) clampedRmwCount++;
      fields.push({
        base: mem.base, offset: mem.offset, kind: hasSub ? 'sub' : 'add', clamped,
        loadAddr: insn.address ?? insn.addr ?? null,
        storeAddr: insn.address ?? insn.addr ?? null,
      });
      continue;
    }

    if (mem) {
      const key = `${mem.base}:${mem.offset}`;
      const isStore = mem.kind === 'store'
        || (RMW_STORE_RE.test(mn) && (mn.startsWith('st') || dstIsMem));
      const isLoad = !isStore && (mem.kind === 'load' || RMW_LOAD_RE.test(mn));
      if (isLoad) {
        loads.set(key, { idx: i, addr: insn.address ?? insn.addr ?? null });
        continue;
      }
      if (isStore) {
        const prev = loads.get(key);
        if (prev && i - prev.idx <= 16) {
          let hasSub = false, hasAdd = false, clamped = false, byOne = false;
          for (let k = prev.idx + 1; k < i; k++) {
            const km = String(list[k]?.mnemonic || list[k]?.mn || '').trim().toLowerCase();
            if (RMW_SUB_RE.test(km)) hasSub = true;
            if (RMW_ADD_RE.test(km)) hasAdd = true;
            if (/^(?:add|sub)$/.test(km) && STEP_ONE_RE.test(String(list[k]?.operands || list[k]?.ops || '').trim())) byOne = true;
            if (RMW_CLAMP_RE.test(km)) clamped = true;
          }
          const head = list[prev.idx];
          if ((hasSub || hasAdd) && !(byOne && EXCLUSIVE_LOAD_RE.test(String(head?.mnemonic || head?.mn || '').trim().toLowerCase()))) {
            if (!clamped) {
              for (let k = i + 1; k < Math.min(list.length, i + 4); k++) {
                const km = String(list[k]?.mnemonic || list[k]?.mn || '').trim().toLowerCase();
                if (RMW_CLAMP_RE.test(km)) { clamped = true; break; }
              }
            }
            if (hasSub) subRmwCount++; else addRmwCount++;
            if (clamped) clampedRmwCount++;
            fields.push({
              base: mem.base, offset: mem.offset, kind: hasSub ? 'sub' : 'add', clamped,
              loadAddr: prev.addr,
              storeAddr: insn.address ?? insn.addr ?? null,
            });
            loads.delete(key);
          }
        }
        continue;
      }
    }

    if (!dstIsMem && dstOp) {
      const dstBase = dstOp.toLowerCase();
      for (const key of loads.keys()) {
        if (key.startsWith(`${dstBase}:`)) loads.delete(key);
      }
    }
  }
  return { rmwCount: fields.length, subRmwCount, addRmwCount, clampedRmwCount, fields };
}

function verifyFormula(c, insns, goal) {
  if (!goal?.expects?.numeric) return null;
  const wanted = new Map();          // 定数 → それを書いている文言
  for (const s of c.strings || []) {
    if (!s || !s.text || s.users == null || s.users > 2) continue;
    if (!isFormulaString(s.text)) continue;
    for (const m of String(s.text).matchAll(/(?<![A-Za-z0-9_.])(\d+)(?![A-Za-z0-9_]|\.\d)/g)) {
      const v = Number(m[1]);
      if (!(v >= FORMULA_MIN_CONST) || !Number.isSafeInteger(v)) continue;
      if (!isFormulaOperand(String(s.text), m.index, m.index + m[1].length)) continue;
      if (!wanted.has(v)) wanted.set(v, s.text);
    }
  }
  if (!wanted.size) return null;

  const FORMULA_ARITH_RE = /^(?:add|adds|sub|subs|mul|madd|msub|smull|umull|sdiv|udiv|fadd|fsub|fmul|fdiv|fmadd|fmsub|lsl|lsr|asr|imul|idiv|div|shl|shr|sar|addss|addsd|subss|subsd|mulss|mulsd|divss|divsd)$/i;
  const seen = new Map();
  const adrpRegs = new Set();
  let arithmeticInsns = 0;
  for (const i of insns || []) {
    const mn = String(i?.mnemonic || '').trim();
    const ops = operandListOf(i);
    const dstKey = regIdentity(ops[0]);
    if (/^adrp$/i.test(mn)) {
      if (dstKey && dstKey !== 'zr') adrpRegs.add(dstKey);
      continue;
    }
    if (i?.memory || !FORMULA_INSN_RE.test(mn)) {
      if (CTRL_BOUNDARY_RE.test(mn)) adrpRegs.clear();
      else if (dstKey && dstKey !== 'zr' && (!i?.memory || i.memory.kind !== 'store')) adrpRegs.delete(dstKey);
      continue;
    }
    if (/^(?:add|adds|sub|subs)$/i.test(mn)) {
      const src1Key = regIdentity(ops[1]);
      if (dstKey === 'sp' || dstKey === 'fp' || src1Key === 'sp' || src1Key === 'fp') {
        if (dstKey && dstKey !== 'zr') adrpRegs.delete(dstKey);
        continue;
      }
      if (/^add$/i.test(mn) && src1Key && adrpRegs.has(src1Key)) {
        if (dstKey && dstKey !== 'zr') adrpRegs.delete(dstKey);
        continue;
      }
    }
    if (/^movn$/i.test(mn)) {
      if (dstKey && dstKey !== 'zr') adrpRegs.delete(dstKey);
      continue;
    }
    const rawOps = Array.isArray(i.ops) ? i.ops : [];
    const maxImmIdx = /^(?:movk|movz|ccmp|ccmn)$/i.test(mn)
      ? 1
      : (/^(?:add|adds|sub|subs)$/i.test(mn) ? 2 : rawOps.length - 1);
    for (let idx = 0; idx < rawOps.length; idx++) {
      if (idx > maxImmIdx) break;
      const op = rawOps[idx];
      if (!op || op.k !== 'imm' || op.shift || op.kind === 'shift') continue;
      const v = Number(op.value);
      if (!wanted.has(v)) continue;
      seen.set(v, (seen.get(v) || 0) + 1);
      if (FORMULA_ARITH_RE.test(mn)) arithmeticInsns += 1;
    }
    if (dstKey && dstKey !== 'zr') adrpRegs.delete(dstKey);
  }
  if (!seen.size) return null;

  const hits = [...seen.entries()].sort((a, b) => b[1] - a[1]);
  const [value, count] = hits[0];
  // Check if any arithmetic instruction exists in the function alongside the matched constant
  if (arithmeticInsns === 0) {
    for (const i of insns || []) {
      const mn = String(i?.mnemonic || '').trim();
      if (!FORMULA_ARITH_RE.test(mn)) continue;
      const ops = operandListOf(i);
      const d = regIdentity(ops[0]);
      const s1 = regIdentity(ops[1]);
      if (/^(?:add|adds|sub|subs)$/i.test(mn) && (d === 'sp' || d === 'fp' || s1 === 'sp' || s1 === 'fp')) continue;
      arithmeticInsns += 1;
      break;
    }
  }
  const hasArithmetic = arithmeticInsns > 0;
  return {
    verified: hasArithmetic,
    // 何度も出てくるほど、たまたま同じ数字だった見込みは薄い
    strength: Math.min(1, 0.5 + 0.1 * count),
    detail: { value, count, text: wanted.get(value), constants: hits.length, hasArithmetic, arithmeticInsns },
  };
}

/**
 * その関数が、目的の値を本当に書き換えているかを命令で確かめる。
 * 「名前がそれっぽい」から「その値をここで減らしている」へ上げる工程。
 */
async function verifyFunctionCandidate(c, goal, o) {
  const program = o.program;
  const range = program ? program.functionRange(c.addr) : null;
  const model = await o.analyze(c.addr, range ? range.end : null);
  if (!model || o.isCancelled?.()) return;
  c.instructions = (model.instructions || []).length;

  const field = o.field || null;
  const auto = o.autoWasm || model._precomputedEngine === 'wasm-arm64'
    ? wasmVerifyCandidate(model, c, goal, o, true) : null;
  const ownerMismatch = !auto && !!(
    field && c.owner && c.owner.className && field.className &&
    c.owner.className !== field.className &&
    !isRelated(o.fields, c.owner.className, field.className)
  );
  if (auto ? auto.field : field && field.source !== 'cxx' && field.offset != null && !ownerMismatch) {
    const use = verifyFunctionHandlesField(model, BigInt(field.offset));
    if (use.touches) {
      c.evidence.push(evidence(use.writes ? 'fn-writes-field' : 'fn-touches-field', 1, {
        className: field.className, name: field.plain || field.name,
        loads: use.use.loads, stores: use.use.stores,
      }));
      c.updates = use.use.rmw.slice(0, 3).map(stripHeavyIrRefs);
      c.verified = true;
    }
  }

  if (auto) {
    for (const [code, strength, detail] of auto.items) c.evidence.push(evidence(code, strength, detail));
    c.verifications.push(...auto.proofs, { what:'instructions', instructions:c.instructions });
    if (auto.verified) c.verified = true;
    if (!auto.scans) return;
    const { buffer, simhashVersion } = auto.scans;
    const abi = decodeArm64AbiV2Buffer(buffer,32,{ maxBytes:56 });
    if (!abi) autoWasmRequired('abi_scanner','hex_auto_verify_candidate');
    // The 6000-word verifier cap is below both public byte limits.
    // The ABI scanner reports its independent 4096-word cap in its header.
    c.wasmBehavior = decodeArm64Behavior(new DataView(buffer,0,32),false);
    c.wasmAbi = abi;
    c.wasmFingerprint = decodeArm64Fingerprint(new DataView(buffer,88,64),false,simhashVersion);
    return;
  }

  /* 目的が期待している命令の形が、本当にあるか（統計ではなく実物で） */
  const expects = goal.expects || {};
  const insns = model.instructions || [];
  if (!field && expects.store) {
    let set = new Set(['x0', 'rdi', 'rcx']);
    try { const sr = selfRegisters(model); if (sr?.set) set = sr.set; } catch (err) { set = new Set(['x0', 'rdi', 'rcx']); if (c && err) c._selfRegFallback = String(err.message || err); }
    const stores = insns.filter((i) => i.memory && i.memory.kind === 'store' &&
      !i.memory.stack && set.has(i.memory.base));
    if (stores.length) {
      c.evidence.push(evidence('fn-store-observed', 0.55, { n: stores.length, self: true }));
    }
  }
  if (!field && expects.numeric && !c.evidence.some((e) => e.code === 'fn-numeric')) {
    const numCount = countPureNumericArithmetic(insns);
    if (numCount) c.evidence.push(evidence('fn-numeric', Math.min(1, numCount / 3), { n: numCount }));
  }
  if (expects.store) {
    const rmw = detectFieldRmwPatterns(insns);
    if (rmw.clampedRmwCount > 0) {
      c.evidence.push(evidence('fn-field-rmw-clamped', Math.min(1, 0.7 + 0.15 * rmw.clampedRmwCount), {
        count: rmw.clampedRmwCount, fields: rmw.fields.slice(0, 6),
      }));
      c.verifications.push({ what: 'field-rmw', clamped: true, fields: rmw.fields.slice(0, 6) });
    } else if (rmw.rmwCount > 0) {
      c.evidence.push(evidence('fn-field-rmw', Math.min(1, 0.55 + 0.15 * rmw.rmwCount), {
        count: rmw.rmwCount, fields: rmw.fields.slice(0, 6),
      }));
      c.verifications.push({ what: 'field-rmw', clamped: false, fields: rmw.fields.slice(0, 6) });
    }
  }

  // Optional WASM per-function structural analysis when raw ARM64 bytes are available.
  try {
    const fnRawBytes = (() => {
      if (model.rawBytes instanceof Uint8Array && model.rawBytes.length >= 4) return model.rawBytes;
      if (o.codeBytes instanceof Uint8Array && range && o.region?.vmAddr != null) {
        const base = BigInt(o.region.vmAddr);
        const startOff = Number(BigInt(c.addr) - base);
        const endOff = range.end != null ? Number(BigInt(range.end) - base) : startOff;
        if (startOff >= 0 && endOff > startOff && endOff <= o.codeBytes.length) {
          return o.codeBytes.subarray(startOff, endOff);
        }
      }
      return null;
    })();
    if (fnRawBytes && fnRawBytes.length >= 4) {
      const fnArch = o.architecture || o.arch || model.architecture || model.arch || program?.architecture || program?.arch || 'arm64';
      if (expects.store) {
        const wasmRmw = scanArm64RmwFields(fnRawBytes, { arch: fnArch });
        wasmRmw.hits = wasmRmw.hits.filter((h) => !countsReferences(fnRawBytes, h.loadOff, h.storeOff));
        if (!wasmRmw.unsupportedArch && wasmRmw.hits.length) {
          const hasClamped = c.evidence.some((e) => e.code === 'fn-field-rmw-clamped');
          const hasAnyRmw = hasClamped || c.evidence.some((e) => e.code === 'fn-field-rmw');
          const wasmClamped = wasmRmw.hits.filter((h) => h.clamped);
          if (wasmClamped.length && !hasClamped) {
            const prevIdx = c.evidence.findIndex((e) => e.code === 'fn-field-rmw');
            const clampedEv = evidence('fn-field-rmw-clamped', Math.min(1, 0.7 + 0.15 * wasmClamped.length), {
              count: wasmClamped.length,
              fields: wasmClamped.slice(0, 6).map((h) => ({
                base: 'x' + h.baseReg, offset: h.disp, kind: h.opKind === 1 ? 'sub' : 'add', clamped: true,
              })),
            });
            if (prevIdx >= 0) c.evidence[prevIdx] = clampedEv;
            else c.evidence.push(clampedEv);
            c.verifications.push({ what: 'field-rmw', clamped: true, engine: wasmRmw.engine, count: wasmClamped.length });
          } else if (!hasAnyRmw) {
            c.evidence.push(evidence('fn-field-rmw', Math.min(1, 0.55 + 0.15 * wasmRmw.hits.length), {
              count: wasmRmw.hits.length,
              fields: wasmRmw.hits.slice(0, 6).map((h) => ({
                base: 'x' + h.baseReg, offset: h.disp, kind: h.opKind === 1 ? 'sub' : 'add', clamped: false,
              })),
            }));
            c.verifications.push({ what: 'field-rmw', clamped: false, engine: wasmRmw.engine, count: wasmRmw.hits.length });
          }
        }
      }
      const beh = classifyArm64Behavior(fnRawBytes, { arch: fnArch });
      if (beh.valid) c.wasmBehavior = beh;
      const abi = inferArm64Abi(fnRawBytes, { arch: fnArch });
      if (abi.valid) c.wasmAbi = abi;
      const fp = fingerprintArm64Func(fnRawBytes, { arch: fnArch });
      if (fp.valid) c.wasmFingerprint = fp;
    }
  } catch (err) { if (c && err) c._verifyFallback = String(err.message || err); }

  if (expects.crypto || goal?.id === 'crypto') {
    const cd = analyzeCryptoInsnDensity(insns);
    if (cd.hwCryptoCount > 0) {
      c.evidence.push(evidence('fn-crypto-hw-insn', Math.min(1, 0.75 + 0.1 * cd.hwCryptoCount), {
        hwCryptoCount: cd.hwCryptoCount, bitwiseCount: cd.bitwiseCount,
      }));
      c.verifications.push({ what: 'crypto-insn', hwCryptoCount: cd.hwCryptoCount, bitwiseCount: cd.bitwiseCount });
    } else if (cd.highBitwiseDensity || cd.hasXorLoop) {
      c.evidence.push(evidence('fn-crypto-bitwise', Math.min(1, 0.55 + Math.max(cd.bitwiseRatio, cd.hasXorLoop ? 0.25 : 0)), {
        bitwiseCount: cd.bitwiseCount, bitwiseRatio: Math.round(cd.bitwiseRatio * 100) / 100,
        xorCount: cd.xorCount, rotateCount: cd.rotateCount, hasXorLoop: cd.hasXorLoop,
      }));
      c.verifications.push({ what: 'crypto-bitwise', bitwiseCount: cd.bitwiseCount, xorCount: cd.xorCount, rotateCount: cd.rotateCount, hasXorLoop: cd.hasXorLoop });
    }
  }

  /*
   * 文言が書いている計算式を、命令の即値で確かめる。
   * クラス表が無いアプリでは、これが唯一の「逆アセンブルで確かめた」になる。
   */
  const formula = verifyFormula(c, insns, goal);
  if (formula) {
    if (formula.verified) {
      c.evidence.push(evidence('fn-formula-verified', formula.strength, formula.detail));
      c.verifications.push(Object.assign({ what: 'formula' }, formula.detail));
      c.verified = true;
    } else {
      c.evidence.push(evidence('fn-formula-imm-match', formula.strength, formula.detail));
      c.verifications.push(Object.assign({ what: 'formula-imm-only' }, formula.detail));
    }
  }

  c.verifications.push({ what: 'instructions', instructions: c.instructions });
}


export { VERDICT };
