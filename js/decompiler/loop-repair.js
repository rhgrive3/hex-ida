import { COND, inverseCondition, OP } from '../ir.js';
import { renderNZCVCondition } from './flag-semantics.js';

function hex(v) { return BigInt(v).toString(16).toUpperCase(); }
function valueOf(a) { return a && a.value ? a.value : null; }
function same(a, b) { return !!a && !!b && a.id === b.id; }

function constantText(v) {
  if (!v || v.const == null) return null;
  const n = BigInt(v.const);
  const s = BigInt.asIntN(Math.min(64, Number(v.bits || 64)), n);
  return s >= -9n && s <= 99n ? s.toString() : (s < 0n ? s.toString() : `0x${n.toString(16).toUpperCase()}`);
}

function continuationCondition(iv) {
  const term = iv?.conditionInst;
  if (!term || term.op !== OP.CBR) return null;
  const loop = iv.loop;
  const target = term.extra?.target;
  const headerBlock = loop && loop.header != null ? iv._ir?.blocks?.[loop.header] : null;
  const headerAddress = headerBlock ? iv._blockAddress?.(loop.header) : null;
  const branchContinues = target != null && headerAddress != null && BigInt(target) === BigInt(headerAddress);

  let cond = term.cond || term.extra?.cond || null;
  if (!cond) return null;
  if (!branchContinues) {
    cond = inverseCondition(cond);
    if (!cond) return null;
  }
  if (!COND[cond]) return null;

  const flags = valueOf(term.args?.[term.args.length - 1]);
  const cmp = flags?.def;
  if (!cmp || cmp.op !== OP.CMP || cmp.args.length < 2) return null;
  const inside = iv.inside || (iv.phi?.incoming || []).find((x) => loop.nodes.has(x.from))?.value || null;
  const render = (v) => {
    if (same(v, inside)) return iv.name;
    const c = constantText(v);
    return c != null ? c : null;
  };
  const a = render(valueOf(cmp.args[0]));
  const b = render(valueOf(cmp.args[1]));
  if (!a || !b) return null;
  return renderNZCVCondition(cmp.sub || 'sub', cond, a, b, Number(cmp.bits || valueOf(cmp.args[0])?.bits || 64));
}

function termOf(block) {
  const xs = block?.insts || [];
  for (let i = xs.length - 1; i >= 0; i--) if (xs[i].op === OP.CBR) return xs[i];
  return null;
}

function discoverPostTestInduction(result, loop, ordinal) {
  const block = result.ir?.blocks?.[loop.header];
  const term = termOf(block);
  if (!block || !term) return null;
  const flags = valueOf(term.args?.[term.args.length - 1]);
  const cmp = flags?.def;
  if (!cmp || cmp.op !== OP.CMP || cmp.args.length < 2) return null;

  for (const arg of cmp.args) {
    const updated = valueOf(arg);
    const stepDef = updated?.def;
    if (!stepDef || stepDef.op !== OP.BIN || !['add', 'sub'].includes(stepDef.sub)) continue;
    const a = valueOf(stepDef.args?.[0]);
    const b = valueOf(stepDef.args?.[1]);
    let prior = null, step = null;
    if (a && b?.const != null) {
      prior = a;
      step = stepDef.sub === 'add' ? b.const : -b.const;
    } else if (stepDef.sub === 'add' && b && a?.const != null) {
      prior = b;
      step = a.const;
    }
    if (!prior || step == null || step === 0n) continue;

    let init = null, phi = null;
    if (prior.def?.op === OP.PHI) {
      phi = prior.def;
      const incoming = Array.isArray(phi.incoming) ? phi.incoming : [];
      const outside = incoming.filter((x) => !loop.nodes.has(x.from));
      const inside = incoming.filter((x) => loop.nodes.has(x.from));
      if (outside.length !== 1 || inside.length !== 1) continue;
      if (!same(inside[0]?.value, updated)) continue;
      init = outside[0]?.value || null;
    }
    if (!init && prior.const != null) init = prior;
    if (!init) continue;

    // A constant initializer does not by itself prove recurrence. Unknown or
    // out-of-loop BIN provenance must fail closed; only an explicit in-loop
    // definition (or the validated PHI path above) can authorize the rewrite.
    const hasLoopCarriedState = prior.def?.op === OP.PHI
      || (prior.def?.op === OP.BIN && prior.def.block != null && loop.nodes.has(prior.def.block));
    if (phi == null && !hasLoopCarriedState) continue;

    return {
      loop, phi, value: prior, inside: updated,
      name: ordinal ? `i${ordinal}` : 'i', init, step,
      conditionInst: term, initText: constantText(init), conditionText: null,
      discoveredFrom: 'ir-def-use',
    };
  }
  return null;
}

function replacementRange(lines, term, label) {
  // Generic loop structurer may already have rendered this post-test latch as a
  // for-loop. Replace that whole proven region so the condition observes the
  // post-update SSA value rather than leaking a PHI expression into source.
  let start = lines.findIndex((l) => l.row === term.row && /^for\s*\(/.test(l.text || ''));
  if (start >= 0) {
    const indent = lines[start].indent || 0;
    for (let i = start + 1; i < lines.length; i++) {
      if ((lines[i].indent || 0) === indent && (lines[i].text || '') === '}') return { start, end: i + 1 };
    }
    return null;
  }

  // Faithful/linear form: if (cond) goto header; goto exit;
  const escapedLabel = String(label).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const gotoLabelRe = new RegExp(`\\bgoto\\s+${escapedLabel}\\b`);
  start = lines.findIndex((l) =>
    typeof l.text === 'string' && gotoLabelRe.test(l.text) &&
    !/\belse\b/.test(l.text) && !/[{}]/.test(l.text) &&
    (l.row === term.row || /^if\s*\(/.test(l.text)));
  const isHeading = (l) => l.row === term.row && l.kind !== 'comment' && /^if\s*\(.+\)\s*\{$/.test(l.text || '');
  // A bare goto may share the row of an enclosing heading. Do not borrow
  // an earlier, already closed heading or rescan ordinary linear displays.
  let regionStart = -1;
  if (start > 0 && lines[start].row === term.row && /^\s*goto\b/.test(lines[start].text)) {
    const depth = lines[start].indent || 0;
    for (let i = start - 1; depth > 0 && i >= 0; i--) {
      const prev = lines[i];
      if ((prev.indent || 0) >= depth || prev.kind === 'comment' || !String(prev.text || '').trim()) continue;
      if (isHeading(prev)) regionStart = i;
      break;
    }
  }
  if (start >= 0 && regionStart < 0) {
    let end = start + 1;
    const exitGoto = lines[end] && /^\s*goto\s+(loc_[0-9A-Fa-f]+)\s*;\s*$/.exec(lines[end].text || '');
    if (exitGoto) {
      let nextIdx = end + 1;
      while (nextIdx < lines.length && (!String(lines[nextIdx]?.text || '').trim() || lines[nextIdx]?.kind === 'comment')) {
        nextIdx++;
      }
      const nextLabel = lines[nextIdx] && /^\s*(loc_[0-9A-Fa-f]+):\s*$/.exec(lines[nextIdx].text || '');
      if (nextLabel && nextLabel[1].toLowerCase() === exitGoto[1].toLowerCase()) end++;
    }
    return { start, end };
  }

  // Region structurer form: if (cond) { goto header; } else { ... }
  start = regionStart >= 0 ? regionStart : lines.findIndex(isHeading);
  if (start < 0) return null;
  let hasBackEdge = false;
  let inElse = false;
  let end = -1;
  const indent = lines[start].indent || 0;
  const backEdgeRe = new RegExp(`^goto\\s+${label}\\s*;$`);
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i];
    const text = line.text || '';
    const trimmed = text.trim();
    const lineIndent = line.indent || 0;
    if (lineIndent === indent && /^\}\s*else\b/.test(trimmed)) {
      // Only a bare, empty else can be collapsed; preserve inline text and else-if.
      if (inElse || !/^\}\s*else\s*\{$/.test(trimmed)) return null;
      inElse = true;
      continue;
    }
    if (lineIndent === indent && trimmed === '}') {
      if (!inElse) {
        for (let j = i + 1; j < lines.length; j++) {
          let nt = String(lines[j]?.text || '').trim();
          while (nt.startsWith('/*')) {
            const stop = nt.indexOf('*/', 2);
            if (stop < 0) return null;
            nt = nt.slice(stop + 2).trimStart();
          }
          if (!nt || nt.startsWith('//')) continue;
          if (/^else\b/.test(nt)) return null;
          if (lines[j]?.kind === 'comment') continue;
          break;
        }
      }
      end = i + 1;
      break;
    }
    if (!trimmed) continue;
    if (inElse) return null;
    if (backEdgeRe.test(trimmed)) {
      hasBackEdge = true;
    } else {
      return null;
    }
  }
  return hasBackEdge && end > start ? { start, end } : null;
}

/**
 * Repair the canonical post-test loop that a generic region pass can represent
 * incorrectly as a pre-test for-loop. SSA must prove the induction, constant
 * step, self back-edge and single exit. Otherwise the original structure stays.
 */
export function repairCanonicalPostTestLoop(result, blockAddress) {
  if (!result?.semantic || !result.ir || typeof blockAddress !== 'function') return result;
  if ((result.lines || []).some((l) => /\bwhile\s*\(|\bdo\s*\{/.test(l.text || ''))) return result;

  const byHeader = new Map();
  for (const iv of result.ctx?.inductions || []) byHeader.set(iv.loop?.header, iv);
  let ordinal = byHeader.size;

  for (const loop of result.ir.loops || []) {
    if (!loop || loop.nodes?.size !== 1 || loop.exits?.size !== 1 || !loop.nodes.has(loop.header)) continue;
    const block = result.ir.blocks?.[loop.header];
    if (!block || block.succ?.length !== 2 || !block.succ.includes(loop.header)) continue;

    const iv0 = byHeader.get(loop.header) || discoverPostTestInduction(result, loop, ordinal++);
    if (!iv0 || iv0.step == null || !iv0.init) continue;
    const term = iv0.conditionInst || termOf(block);
    if (!term || term.op !== OP.CBR) continue;

    const emittedSideEffects = (result.lines || []).filter((l) =>
      l.row != null && l.row >= block.startRow && l.row <= block.endRow &&
      l.kind === 'stmt' && !/^goto\s+loc_/.test(l.text || ''));
    if (emittedSideEffects.length) continue;

    const iv = { ...iv0, inside: iv0.inside || (iv0.phi?.incoming || []).find((x) => loop.nodes.has(x.from))?.value || null,
      _ir: result.ir, _blockAddress: blockAddress };
    const cond = continuationCondition(iv);
    const init = iv.initText || constantText(iv.init);
    if (!cond || !init) continue;

    const headerAddr = blockAddress(loop.header);
    if (headerAddr == null) continue;
    const label = `loc_${hex(headerAddr)}`;
    const range = replacementRange(result.lines || [], term, label);
    if (!range) continue;

    const type = result.types?.values?.get(iv.value.id)?.name;
    const typeName = !type || type === 'unknown' ? 'int64' : type;
    const ivBits = BigInt(iv.value?.bits || 64);
    const unsignedNeg1 = (1n << ivBits) - 1n;
    const isDec = iv.step === -1n || iv.step === unsignedNeg1;
    const step = iv.step === 1n ? `${iv.name}++;` : isDec ? `${iv.name}--;` : `${iv.name} += ${iv.step};`;
    const indent = result.lines[range.start].indent || 1;
    const replacement = [
      { kind: 'decl', indent, text: `${typeName} ${iv.name} = ${init};`, row: block.startRow, addr: headerAddr, note: null },
      { kind: 'ctrl', indent, text: 'do {', row: block.startRow, addr: headerAddr, note: null },
      { kind: 'stmt', indent: indent + 1, text: step, row: term.row, addr: term.address ?? null, note: null },
      { kind: 'ctrl', indent, text: `} while (${cond});`, row: term.row, addr: term.address ?? null, note: null },
    ];

    result.lines.splice(range.start, range.end - range.start, ...replacement);
    result.pseudocode = result.lines.map((l) => `${'    '.repeat(Math.max(0, l.indent || 0))}${l.text || ''}`).join('\n');
    // Warnings are currently aggregate strings without edge identity. A successful
    // repair proves only this loop/back-edge was rewritten, so deleting every
    // control-flow warning would hide unrelated unresolved edges (#5135). Preserve
    // them fail-closed until diagnostics carry enough identity for scoped removal.
    result.ctx = { ...(result.ctx || {}), loopRepair: iv0.discoveredFrom || 'ssa-post-test' };
  }
  return result;
}
