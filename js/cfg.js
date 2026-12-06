/*
 * 制御フローグラフ — 「この関数はどう枝分かれして、どこへ帰るのか」。
 *
 * blocks.js が作った Basic Block を辺でつなぎ、
 * if / else / ループ / 途中で帰る（early return）/ 異常時の道 を見分ける。
 *
 * 初心者に見せたいのは、命令の並びではなく道の形:
 *
 *     開始
 *      ↓
 *     条件判定
 *      ├─ 合えば → 処理A ┐
 *      └─ 合わねば → 処理B ┘→ 合流 → 終了
 *
 * ここも日本語は作らない。形と根拠だけを返す。
 * 行き先が実行時に決まる分岐 (br) は「分からない」として残す。埋めない。
 */
import { ROLE } from './blocks.js';
import { analyzeGraph } from './controlflow.js';

export const EDGE = {
  FALL: 'fall',        // そのまま次の行へ
  TAKEN: 'taken',      // 条件に合ったとき飛ぶ先
  JUMP: 'jump',        // 無条件に飛ぶ先
  UNKNOWN: 'unknown',  // 行き先が実行時に決まる
};

/**
 * @param {any} model buildSemanticModel の結果
 * @param {any} opts  { rowOfAddress(addr) }
 */
export function buildCfg(model, opts) {
  const o = opts || {};
  const rowOf = typeof o.rowOfAddress === 'function' ? o.rowOfAddress : (() => null);
  const blocks = model.basicBlocks || [];
  const insnByRow = new Map();
  const nonDataInsns = [];
  for (const i of model.instructions || []) {
    insnByRow.set(i.row, i);
    if (!i.data && typeof i.row === 'number') nonDataInsns.push(i);
  }
  nonDataInsns.sort((a, b) => a.row - b.row);
  const lastNonDataInsnInRange = (startRow, endRow) => {
    let lo = 0, hi = nonDataInsns.length - 1, found = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (nonDataInsns[mid].row <= endRow) { found = mid; lo = mid + 1; }
      else hi = mid - 1;
    }
    if (found >= 0 && nonDataInsns[found].row >= startRow) return nonDataInsns[found];
    return null;
  };

  // Preserve original block indices while indexing row intervals once.
  // Optimized/cold blocks need not be address ordered, so sort a side index and
  // binary-search it rather than repeatedly scanning all blocks.
  const blockIntervals = blocks.map((b, index) => ({ index, start:b.startRow, end:b.endRow }))
    .sort((a, b) => a.start - b.start || a.end - b.end || a.index - b.index);
  const blockPrefixMaxEnd = new Array(blockIntervals.length);
  let maxEndSoFar = -Infinity;
  for (let i = 0; i < blockIntervals.length; i++) {
    if (blockIntervals[i].end > maxEndSoFar) maxEndSoFar = blockIntervals[i].end;
    blockPrefixMaxEnd[i] = maxEndSoFar;
  }
  const blockAtRow = (row) => {
    let lo = 0, hi = blockIntervals.length - 1, candidate = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (blockIntervals[mid].start <= row) { candidate = mid; lo = mid + 1; }
      else hi = mid - 1;
    }
    for (let i = candidate; i >= 0 && blockIntervals[i].start <= row; i--) {
      if (row <= blockIntervals[i].end) return blockIntervals[i].index;
      if (blockPrefixMaxEnd[i] < row) break;
    }
    return -1;
  };
  const physicalFallthrough = (node, term) => {
    // Fallthrough is a property of the instruction stream, not the caller's
    // basicBlocks array order. Require the immediately following listing row to
    // exist and belong to a different block; gaps/truncated listings fail closed.
    const after = Number(term ? term.row : node.endRow) + 1;
    if (!Number.isSafeInteger(after)) return -1;
    const nextInsn = insnByRow.get(after);
    if (!nextInsn || nextInsn.data) return -1;
    const nextBlock = blockAtRow(after);
    return nextBlock >= 0 && nextBlock !== node.index ? nextBlock : -1;
  };

  // Entry authority is the function's start row, not the basicBlocks array
  // position: optimized/cold blocks need not be address ordered, so the real
  // entry can sit at any index. Legacy models without a start row fall back
  // explicitly to the earliest block in row order; a start row no block
  // covers fails closed (-1) instead of silently promoting block 0 (#5989).
  const entryBlock = typeof model.startRow === 'number' && Number.isSafeInteger(model.startRow)
    ? blockAtRow(model.startRow)
    : (blockIntervals.length ? blockIntervals[0].index : -1);

  const nodes = blocks.map((b, i) => ({
    index: i,
    startRow: b.startRow,
    endRow: b.endRow,
    rows: b.rows,
    succ: [],
    pred: [],
    isEntry: i === entryBlock && entryBlock >= 0,
    isExit: false,
    isLoopHeader: !!b.isLoopHeader,
    isJoin: !!b.isJoin,
    terminator: null,
    role: null,
  }));

  const backEdges = [];

  const rawBlocks = blocks;
  const allInsns = model.instructions || [];
  for (let ni = 0; ni < nodes.length; ni++) {
    const node = nodes[ni];
    const rawBlock = rawBlocks[ni];
    // ブロックの最後にある「意味のある」命令を終端とする（スパース範囲でも O(|rows|) / O(log N)）
    let term = null;
    if (Array.isArray(rawBlock?.rows) && rawBlock.rows.length > 0) {
      for (let ri = rawBlock.rows.length - 1; ri >= 0; ri--) {
        const insn = insnByRow.get(rawBlock.rows[ri]);
        if (insn && !insn.data) { term = insn; break; }
      }
    } else if (node.endRow - node.startRow > allInsns.length) {
      let lo = 0, hi = allInsns.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (allInsns[mid].row <= node.endRow) lo = mid + 1;
        else hi = mid;
      }
      for (let k = lo - 1; k >= 0; k--) {
        const insn = allInsns[k];
        if (insn.row < node.startRow) break;
        if (!insn.data) { term = insn; break; }
      }
    } else {
      for (let r = node.endRow; r >= node.startRow; r--) {
        const insn = insnByRow.get(r);
        if (insn && !insn.data) { term = insn; break; }
      }
    }
    // br xN のように、行き先がレジスタで決まる分岐（間接テールコール・条件付き間接分岐を含む）。
    const isIndirectTailCall = !!term && term.isCall && term.isTailCall === true && term.branchTarget == null;
    const indirect = !!term && term.isBranch && (!term.isCall || term.isTailCall === true) &&
      term.branchTarget == null && !term.isReturn;
    node.terminator = term ? {
      row: term.row, address: term.address, mnemonic: term.mnemonic,
      conditional: !!term.isConditional, isReturn: !!term.isReturn,
      target: term.branchTarget != null ? term.branchTarget : null,
      indirect,
    } : null;

    const next = physicalFallthrough(node, term);
    if (!term) {
      if (next >= 0) node.succ.push({ to: next, kind: EDGE.FALL });
      continue;
    }
    if (term.isReturn) { node.isExit = true; continue; }

    if (isIndirectTailCall) {
      node.succ.push({ to: -1, kind: EDGE.UNKNOWN });
      node.isExit = true;
      continue;
    }
    if (term.isCall && term.branchTarget != null) {
      // `markTailCalls` (js/blocks-base.js) classifies a `b` that leaves the
      // function as a tail call. A tail call never returns here, so it has no
      // local fallthrough: the block exits the function. Giving it a `fall`
      // successor fabricated a path onto the physically next block that the
      // Semantic IR control projection cannot explain, so every function whose
      // body contains a tail call lost its semantic IR to
      // `semantic-ssa-control-flow-mismatch`. Use the same proven-exit
      // representation as the out-of-function direct branch below.
      if (term.isTailCall === true) {
        if (term.branchTarget != null) {
          node.succ.push({ to: -1, kind: EDGE.JUMP, target: term.branchTarget, outside: true });
        } else {
          node.succ.push({ to: -1, kind: EDGE.UNKNOWN });
        }
        node.isExit = true;
        continue;
      }
      if (next >= 0) node.succ.push({ to: next, kind: EDGE.FALL });
      else node.isExit = true;
      continue;
    }

    const isUncond = term.isBranch && !term.isCall && !term.isConditional && !term.isReturn;
    if (term.branchTarget != null) {
      const trow = rowOf(term.branchTarget);
      const tblock = trow != null ? blockAtRow(trow) : -1;
      if (tblock >= 0) {
        node.succ.push({ to: tblock, kind: isUncond ? EDGE.JUMP : EDGE.TAKEN, target: term.branchTarget });
      } else {
        // 関数の外へ飛んでいる（末尾呼び出しなど）。ここで道は途切れる。
        node.succ.push({ to: -1, kind: isUncond ? EDGE.JUMP : EDGE.TAKEN, target: term.branchTarget, outside: true });
        // A conditional external target still has a local fallthrough path; it
        // is not an unconditional function exit.
        if (isUncond) node.isExit = true;
      }
      if (!isUncond && next >= 0) node.succ.push({ to: next, kind: EDGE.FALL });
      continue;
    }
    if (indirect) {
      // An unresolved indirect or conditional branch has an unknown taken target (#5364).
      node.succ.push({ to: -1, kind: EDGE.UNKNOWN });
      if (term.isConditional && next >= 0) node.succ.push({ to: next, kind: EDGE.FALL });
      continue;
    }
    if (next >= 0) node.succ.push({ to: next, kind: EDGE.FALL });
    else node.isExit = true;
  }

  for (const node of nodes) {
    for (const s of node.succ) {
      if (s.to >= 0 && nodes[s.to]) nodes[s.to].pred.push({ from: node.index, kind: s.kind });
    }
  }

  const terminating = nodes.filter((n) => n.succ.some((s) => s.to < 0)).map((n) => n.index);
  const graph = analyzeGraph(nodes.map((n) => n.succ.filter((s) => s.to >= 0).map((s) => s.to)), entryBlock, terminating);
  backEdges.push(...graph.backEdges.map((e) => ({ from: e.from, to: e.to })));
  const loopHeaders = new Set(graph.backEdges.map((e) => e.to));
  for (const n of nodes) n.isLoopHeader = loopHeaders.has(n.index);

  // Semantic Block の役割を、対応する Basic Block に添える（見出しに使う）
  for (const sb of model.semantic || []) {
    const i = blockAtRow(sb.startRow);
    if (i >= 0 && !nodes[i].role) nodes[i].role = sb.role;
  }

  return {
    nodes,
    backEdges,
    entry: entryBlock,
    exits: nodes.filter((n) => n.isExit).map((n) => n.index),
    shapes: classifyShapes(nodes, backEdges, model, graph.immediatePostDominators, blockIntervals, blockPrefixMaxEnd),
    dominators: graph.dominators,
    components: graph.components,
    /*
     * 支配関係の計算そのものを添えておく。
     *
     * ir.js が SSA を組むときにも同じものが要る。持ち回さないと、
     * ブロックが 1000 を超える関数で同じ 2 乗の計算を 2 回することになる。
     */
    graph,
  };
}

/**
 * 道の形を見分ける。
 * 見分けられなかったものは何も返さない（「たぶん if」とは言わない）。
 */
function classifyShapes(nodes, backEdges, model, ipdom, blockIntervals, blockPrefixMaxEnd) {
  const shapes = [];
  const errorBlocks = new Set();
  for (const sb of model.semantic || []) {
    if (sb.role !== ROLE.ERROR_HANDLING) continue;
    const row = sb.startRow;
    let lo = 0, hi = blockIntervals.length - 1, upper = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (blockIntervals[mid].start <= row) { upper = mid; lo = mid + 1; }
      else hi = mid - 1;
    }
    for (let i = upper; i >= 0; i--) {
      if (blockPrefixMaxEnd[i] < row) break;
      if (row <= blockIntervals[i].end) errorBlocks.add(blockIntervals[i].index);
    }
  }

  const backEdgeLatches = new Set();
  for (const b of backEdges) {
    backEdgeLatches.add(b.from);
    shapes.push({
      kind: 'loop', header: b.to, latch: b.from,
      startRow: nodes[b.to] ? nodes[b.to].startRow : null,
      endRow: nodes[b.from] ? nodes[b.from].endRow : null,
    });
  }

  for (const n of nodes) {
    const taken = n.succ.find((s) => s.kind === EDGE.TAKEN);
    const fall = n.succ.find((s) => s.kind === EDGE.FALL);
    if (!taken || !fall) continue;
    if (backEdgeLatches.has(n.index)) continue;    // ループの判定はもう入れた

    const a = taken.to, c = fall.to;
    if (a < 0 || c < 0) continue;

    /*
     * どちらかの道がすぐ ret へ行くなら「途中で帰る」形。
     * 両方が帰る場合は、短いほうを「途中で帰る道」とみなす
     * （長いほうが本筋で、短いほうが打ち切りなのがふつう）。
     */
    const exitDistance = (start) => {
      let cur = start;
      for (let step = 0; step < 3 && cur >= 0 && nodes[cur]; step++) {
        if (nodes[cur].isExit) return step;
        const succs = nodes[cur].succ;
        let onlyTo = -1;
        let count = 0;
        for (let k = 0; k < succs.length; k++) {
          if (succs[k].to >= 0) {
            onlyTo = succs[k].to;
            if (++count > 1) return -1;
          }
        }
        if (count !== 1) return -1;
        cur = onlyTo;
      }
      return -1;
    };
    const distA = exitDistance(a);
    const distC = exitDistance(c);
    if (distA >= 0 && (distC < 0 || distA < distC)) {
      shapes.push({ kind: 'early-return', at: n.index, path: a, other: c, error: errorBlocks.has(a) });
      continue;
    }
    if (distC >= 0 && (distA < 0 || distC < distA)) {
      shapes.push({ kind: 'early-return', at: n.index, path: c, other: a, error: errorBlocks.has(c) });
      continue;
    }

    // 両方の道が同じ場所に合流するなら if / if-else
    const pd = ipdom && ipdom[n.index] != null ? ipdom[n.index] : -1;
    const merge = ipdom != null ? pd : firstMerge(nodes, a, c, 32);
    if (merge >= 0) {
      shapes.push({
        kind: merge === a || merge === c ? 'if' : 'if-else',
        // TAKEN is the true branch; FALL is the false branch.
        at: n.index, thenBlock: a, elseBlock: c, merge,
        error: errorBlocks.has(a) || errorBlocks.has(c),
      });
    }
  }
  return shapes;
}

/** 2 つの道が最初に出会うブロック。見つからなければ -1。 */
function lastInternalSuccessor(succs) {
  for (let i = succs.length - 1; i >= 0; i--) {
    if (succs[i].to >= 0) return succs[i].to;
  }
  return -1;
}

function firstMerge(nodes, a, b, depth) {
  const seen = new Set();
  let cur = a;
  for (let i = 0; i < depth && cur >= 0 && nodes[cur]; i++) {
    seen.add(cur);
    cur = lastInternalSuccessor(nodes[cur].succ);
  }
  cur = b;
  for (let i = 0; i < depth && cur >= 0 && nodes[cur]; i++) {
    if (seen.has(cur)) return cur;
    cur = lastInternalSuccessor(nodes[cur].succ);
  }
  return -1;
}

/**
 * 画面に並べるための一次元の道順。
 * ブロックごとに「深さ」と「印」を付けて返すので、UI は木のように描くだけでよい。
 *
 * @returns {Array<{index:number, depth:number, marker:string, startRow:number, endRow:number, role:string|null}>}
 */
export function outline(cfg) {
  const out = [];
  const shapeAt = new Map();
  for (const s of cfg.shapes || []) {
    if (s.kind === 'if' || s.kind === 'if-else' || s.kind === 'early-return') shapeAt.set(s.at, s);
  }
  const loopHeaders = new Set((cfg.shapes || []).filter((s) => s.kind === 'loop').map((s) => s.header));
  const loopLatches = new Set((cfg.shapes || []).filter((s) => s.kind === 'loop').map((s) => s.latch));

  let depth = 0;
  for (const n of cfg.nodes) {
    const isLoopHeader = loopHeaders.has(n.index);
    const isLoopLatch = loopLatches.has(n.index);
    let marker = '';
    if (isLoopHeader) marker = 'loop-start';
    else if (isLoopLatch) marker = 'loop-end';
    else if (shapeAt.has(n.index)) marker = shapeAt.get(n.index).kind;
    else if (n.isExit) marker = 'exit';
    else if (n.isJoin) marker = 'join';

    out.push({
      index: n.index, depth, marker,
      startRow: n.startRow, endRow: n.endRow,
      role: n.role,
      succ: n.succ.map((s) => ({ to: s.to, kind: s.kind })),
      isExit: n.isExit,
    });
    if (isLoopHeader && isLoopLatch) {
      // 1-block self-loop: both header and latch, depth remains balanced
    } else if (marker === 'loop-start' || marker === 'if' || marker === 'if-else') depth = Math.min(depth + 1, 3);
    else if (marker === 'loop-end' || marker === 'join') depth = Math.max(depth - 1, 0);
  }
  return out;
}
