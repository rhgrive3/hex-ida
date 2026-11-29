/**
 * IDA-style view: stack slots of the emulated frame become local variables.
 *
 * The faithful output keeps the machine stack as memory:
 *
 *     uint8_t __hex_stack_frame[4096] = {0};
 *     uint64 sp = (uintptr_t)(__hex_stack_frame + sizeof(__hex_stack_frame));
 *     sp = sp - 32;
 *     *(uint32_t *)((uintptr_t)(sp) + 12) = (uint32_t)x0;
 *     x8 = *(uint32_t *)((uintptr_t)(sp) + 12);
 *
 * Hex-Rays shows such a slot as a local (`int v3; // [sp+Ch]`). This pass does
 * the same where it keeps the meaning: a slot that is read and written only at
 * one known offset and width, never overlaps another access and is never
 * reachable through an address that leaves the function, becomes a variable
 * that starts at 0 (the frame starts zeroed). A slot that only saves a
 * callee-saved register for the epilogue is a variable even next to an escaped
 * buffer: no C object reaches it.
 *
 * The frame pointer (`x29 = sp + 16;`) is followed as a second base. Anything
 * unexpected leaves the function unchanged.
 */

const LIT = String.raw`(0[xX][0-9A-Fa-f]+|\d+)(?:[uU]?[lL]{0,2})`;
const TYPE_WIDTH = new Map([
  ['uint64', 8], ['uint64_t', 8], ['int64_t', 8], ['int64', 8], ['uint32_t', 4], ['int32_t', 4], ['uint32', 4], ['int32', 4],
  ['uint16_t', 2], ['int16_t', 2], ['uint8_t', 1], ['int8_t', 1], ['uint128', 16], ['double', 8], ['float', 4],
]);
const FLOATS = new Set(['double', 'float']);
const CALLEE_SAVED_RE = /^(?:x(?:19|2[0-9]|30)|fp|lr|d(?:[89]|1[0-5]))$/;
const num = (s) => Number(BigInt(s));
const countName = (code, v) => new RegExp(String.raw`(?<![A-Za-z0-9_])${v}(?![A-Za-z0-9_])`).test(code);
const hex = (n) => (n < 0 ? `m${(-n).toString(16).toUpperCase()}` : n.toString(16).toUpperCase());

class Bail extends Error {}
const bail = () => { throw new Bail(); };

/** `*(T *)((uintptr_t)(B) + C)`, `*(T *)((uintptr_t)(B) - C)` and `*(T *)(uintptr_t)B`. */
function derefRe(base) {
  return new RegExp(String.raw`(&\s*)?\*\(\s*([A-Za-z_][A-Za-z0-9_]*)\s*\*\s*\)\s*(?:\(\s*\(uintptr_t\)\s*\(\s*${base}\s*\)\s*([+-])\s*${LIT}\s*\)|\(uintptr_t\)\s*${base}\b(?!\s*[-+*/%&|^<>[(.]))`, 'g');
}

/**
 * Stack-protector checks (`if (canary != guard) __stack_chk_fail();`) are left
 * out, as Hex-Rays does: they only fire when memory is already corrupted. The
 * canary slot's store and loads go with them; the guard reads become dead code.
 */
export function dropStackProtector(body) {
  const live = body.filter((r) => !r.blank && !r.removed);
  if (!live.some((r) => /\b__stack_chk_fail\s*\(/.test(r.code))) return null;
  const drop = new Set();
  const slotKeys = new Set();
  for (let i = 0; i < live.length; i++) {
    const h = live[i];
    if (!/^if\s*\(.*\)\s*\{$/.test(h.code)) continue;
    let end = -1;
    for (let k = i + 1; k < live.length; k++) {
      if (live[k].indent < h.indent) break;
      if (live[k].indent === h.indent) { end = k; break; }
    }
    if (end < 0 || live[end].code !== '}') continue;
    const inner = live.slice(i + 1, end);
    const call = inner.findIndex((r) => /^(?:[A-Za-z_][A-Za-z0-9_]*\s*=\s*)?__stack_chk_fail\s*\([^;]*\);$/.test(r.code));
    if (call < 0) continue;
    // only register spills before the call, nothing after it but the end of the block
    if (!inner.slice(0, call).every((r) => r.indent === h.indent + 1 && /^\*\([^=]*\)\s*=\s*x(?:19|2\d)\s*;$/.test(r.code))) continue;
    if (inner.slice(call + 1).length) continue;
    // the test compares a stack slot with the guard: remember the slot
    const m = /^if\s*\(\s*([A-Za-z_][A-Za-z0-9_]*)\s*!=\s*0\s*\)\s*\{$/.exec(h.code);
    if (!m) continue;
    for (let k = i - 1; k >= 0 && k >= i - 8; k--) {
      const sm = new RegExp(String.raw`^${m[1]}\s*=\s*\*\(uint64 \*\)\(\(uintptr_t\)\(sp\) \+ (\d+)\);$`).exec(live[k].code);
      if (sm) { slotKeys.add(sm[1]); drop.add(live[k]); break; }
    }
    for (let k = i; k <= end; k++) drop.add(live[k]);
  }
  if (!drop.size) return null;
  // the prologue store of the canary into its slot
  for (const key of slotKeys) {
    const re = new RegExp(String.raw`^\*\(uint64 \*\)\(\(uintptr_t\)\(sp\) \+ ${key}\)\s*=\s*([A-Za-z_][A-Za-z0-9_]*);$`);
    const rd = new RegExp(String.raw`\(\(uintptr_t\)\(sp\) \+ ${key}\)`);
    const uses = live.filter((r) => !drop.has(r) && rd.test(r.code));
    if (uses.length === 1 && re.test(uses[0].code) && uses[0].indent === live[0].indent) drop.add(uses[0]);
  }
  return body.filter((r) => !drop.has(r));
}

export function promoteStackSlots(body, bodyIndent) {
  try {
    return run(body, bodyIndent);
  } catch (e) {
    if (e instanceof Bail) return null;
    throw e;
  }
}

function run(body, bodyIndent) {
  const frameAt = body.findIndex((r) => !r.blank && /^uint8_t\s+__hex_stack_frame\[\d+\]\s*=\s*\{\s*0\s*\};$/.test(r.code));
  const spAt = body.findIndex((r) => !r.blank && /^uint64\s+sp\s*=\s*\(uintptr_t\)\(__hex_stack_frame\s*\+\s*(?:sizeof\(__hex_stack_frame\)|\d+)\);$/.test(r.code));
  if (frameAt < 0 || spAt < 0) return null;
  const recs = body.filter((r, i) => !r.blank && !r.removed && i !== frameAt && i !== spAt);
  if (recs.some((r) => /^[A-Za-z_]\w*:$|^goto\b|\bswitch\s*\(|^case\b/.test(r.code) || /__hex_stack_frame/.test(r.code))) return null;
  const isDecl = (r) => r.kind === 'decl' && r.indent === bodyIndent;

  /* 1. the stack pointer's distance from its entry value at every record */
  const delta = new Map();
  let D = 0;
  let mainD = 0;
  const stack = [];
  const endsWithReturn = (from) => {
    // the rest of this block, after an epilogue `sp = sp + C;`, must only leave
    const ind = recs[from].indent;
    for (let j = from + 1; j < recs.length; j++) {
      const n = recs[j];
      if (n.indent < ind) return false;
      if (n.indent > ind) return false;
      // register reloads and a second pop may follow (`sp += 0x570; x29 = *sp; sp += 32;`)
      const reload = /^[A-Za-z_][A-Za-z0-9_]*\s*=\s*\*\(uint64 \*\)\s*(?:\(\(uintptr_t\)\(sp\) \+ (?:0[xX][0-9A-Fa-f]+|\d+)\)|\(uintptr_t\)sp);$/.test(n.code);
      const pop = /^sp\s*=\s*sp\s*\+\s*(?:0[xX][0-9A-Fa-f]+|\d+)[uUlL]*;$/.test(n.code);
      if (/\bsp\b/.test(n.code) && !reload && !pop) return false;
      if (/^return\b/.test(n.code)) return true;
      if (/[{}]/.test(n.code)) return false;
    }
    return false;
  };
  for (let i = 0; i < recs.length; i++) {
    const r = recs[i];
    if (/^\}/.test(r.code)) {
      const top = stack.pop();
      if (!top) bail();
      // a block that adjusted the stack must have returned
      if (D !== top.D && !top.returned) bail();
      D = top.D;
      if (/\{$/.test(r.code)) stack.push({ D, returned: false });
    }
    delta.set(r, D);
    const adj = new RegExp(String.raw`^sp\s*=\s*sp\s*([+-])\s*${LIT};$`).exec(r.code);
    if (adj) {
      const c = num(adj[2]);
      if (adj[1] === '-') {
        if (r.indent !== bodyIndent || stack.length) bail();
        D += c;
        mainD = Math.max(mainD, D);
      } else {
        if (!endsWithReturn(i) && !(r.indent === bodyIndent && !stack.length && recs.slice(i + 1).every((x) => !/\bsp\b/.test(x.code)))) bail();
        D -= c;
        if (stack.length) stack[stack.length - 1].returned = true;
      }
      r._frameAdjust = true;
      continue;
    }
    if (/\bsp\s*(?:[-+*/%&|^]?=(?!=)|\+\+|--)/.test(r.code.replace(derefRe('sp'), ' ')) && !/^sp\s*=\s*sp\s*[+-]/.test(r.code)) bail();
    if (/^return\b/.test(r.code) && stack.length) stack[stack.length - 1].returned = true;
    if (/\{$/.test(r.code) && !/^\}/.test(r.code)) stack.push({ D, returned: false });
  }
  if (stack.length) bail();

  /* 2. frame pointers: `F = sp + K;` once at the top level */
  const fps = new Map(); // name -> key of its value
  for (const r of recs) {
    const m = new RegExp(String.raw`^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*sp(?:\s*\+\s*${LIT})?;$`).exec(r.code);
    if (!m || r.indent !== bodyIndent || m[1] === 'sp') continue;
    const name = m[1];
    if (!CALLEE_SAVED_RE.test(name) || name !== 'x29') continue;
    if (fps.has(name)) { fps.set(name, null); continue; }
    fps.set(name, { key: (m[2] ? num(m[2]) : 0) - delta.get(r), def: r });
  }
  for (const [name, fp] of fps) if (!fp) fps.delete(name);
  for (const [name, fp] of fps) {
    // every other write is an epilogue restore; every read lies between def and restore
    const defAt = recs.indexOf(fp.def);
    let ok = true;
    for (let i = 0; i < recs.length && ok; i++) {
      const r = recs[i];
      if (r === fp.def || isDecl(r)) continue;
      if (!new RegExp(String.raw`\b${name}\b`).test(r.code)) continue;
      const restore = new RegExp(String.raw`^${name}\s*=\s*[^;]*;$`).test(r.code);
      if (restore) {
        if (i < defAt) { ok = false; break; }
        // nothing reads it again before the block returns
        for (let j = i + 1; j < recs.length; j++) {
          const n = recs[j];
          if (n.indent !== r.indent) { ok = false; break; }
          if (new RegExp(String.raw`\b${name}\b`).test(n.code)) { ok = false; break; }
          if (/^return\b/.test(n.code)) break;
        }
        continue;
      }
      // the save of the entry value (`*(sp + 16) = x29;`) comes before the def
      if (i < defAt) {
        const save = new RegExp(String.raw`^\*[^=]*=\s*${name};$|^local_sp_[0-9A-Fa-f]+\s*=\s*${name};$`).test(r.code);
        if (!save) ok = false;
        continue;
      }
      if (new RegExp(String.raw`=\s*${name};$`).test(r.code)) ok = false; // copied or stored away
    }
    if (!ok) bail();
  }

  /* 3. every use of the frame: direct slot accesses and escaping addresses */
  const accesses = [];
  const escapes = [];
  const bases = [['sp', null], ...[...fps].map(([n, fp]) => [n, fp])];
  for (const r of recs) {
    if (isDecl(r) || r._frameAdjust) continue;
    let rest = r.code;
    for (const [base, fp] of bases) {
      const re = derefRe(base);
      let m;
      while ((m = re.exec(r.code)) !== null) {
        const [, amp, type, sign, lit] = m;
        const w = TYPE_WIDTH.get(type);
        if (!w || amp) bail();
        const c = lit ? (sign === '-' ? -num(lit) : num(lit)) : 0;
        const key = fp ? fp.key + c : c - delta.get(r);
        const after = r.code.slice(m.index + m[0].length);
        const isStore = /^\s*=(?!=)/.test(after);
        if (/^\s*(?:[-+*/%&|^]=|\+\+|--)/.test(after) || /(?:\+\+|--)\s*$/.test(r.code.slice(0, m.index))) bail();
        accesses.push({ r, at: m.index, len: m[0].length, text: m[0], type, w, key, isStore });
      }
      rest = rest.replace(re, ' ');
    }
    // what is left is an address of the frame
    for (const [base, fp] of bases) {
      const are = new RegExp(String.raw`\b${base}\b(?:\s*([+-])\s*${LIT})?`, 'g');
      let m;
      while ((m = are.exec(rest)) !== null) {
        if (fp && r === fp.def) continue;
        if (fp && new RegExp(String.raw`^${base}\s*=`).test(r.code)) continue; // a restore
        if (fp && new RegExp(String.raw`=\s*${base};$`).test(r.code)) continue; // the entry-value save
        if (!fp && fps.size && [...fps.values()].some((f) => f.def === r)) continue;
        const c = m[2] ? (m[1] === '-' ? -num(m[2]) : num(m[2])) : 0;
        const key = fp ? fp.key + c : c - delta.get(r);
        // the address may only be passed on, never stored for a later dereference
        const target = new RegExp(String.raw`^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*${base}\b`).exec(r.code);
        if (target) {
          // registers holding the address (and their copies) may be indexed upwards: that
          // stays inside the escaped region, which keeps its memory. They may not go down.
          // followed in text order (twice, for loops): a copy holds it, any other write ends it
          let holding = new Set();
          const start = recs.indexOf(r);
          for (let pass = 0; pass < 2; pass++) {
            for (let k = pass ? 0 : start; k < recs.length; k++) {
              const x = recs[k];
              if (x === r) { holding.add(target[1]); continue; }
              for (const v of holding) {
                const below = new RegExp(String.raw`\(uintptr_t\)\s*\(\s*${v}\s*\)\s*-|\b${v}\s*-\s*[A-Za-z0-9_(]|-=`);
                if (countName(x.code, v) && below.test(x.code)) bail();
              }
              const wm = /^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*);$/.exec(x.code);
              if (!wm) continue;
              const cm = /^(?:\([^()]*\)\s*)*([A-Za-z_][A-Za-z0-9_]*)$/.exec(wm[2].trim());
              if (cm && holding.has(cm[1])) holding.add(wm[1]);
              else holding.delete(wm[1]);
            }
          }
        }
        escapes.push(key);
      }
    }
  }
  if (!accesses.length && !escapes.length) {
    // the stack pointer only moves: nothing lives in the frame
    return body.filter((r, i) => i !== frameAt && i !== spAt && !r._frameAdjust).map((r) => { delete r._frameAdjust; return r; });
  }
  if (!accesses.length) { for (const r of recs) delete r._frameAdjust; return null; }
  // an escaped address can come back through memory or a call: then no pointer may
  // be dereferenced below its base anywhere (that could reach a promoted slot)
  if (escapes.length) {
    const fpNames = new Set(fps.keys());
    for (const r of recs) {
      for (const m of r.code.matchAll(/\(uintptr_t\)\s*\(\s*([A-Za-z_][A-Za-z0-9_]*)\s*\)\s*-/g)) {
        if (m[1] !== 'sp' && !fpNames.has(m[1])) bail();
      }
    }
  }

  /* 4. which slots become variables */
  const slots = new Map();
  for (const a of accesses) {
    const s = slots.get(a.key) ?? { key: a.key, w: a.w, types: new Set(), list: [], ok: true };
    if (s.w !== a.w) s.ok = false;
    s.types.add(a.type);
    s.list.push(a);
    slots.set(a.key, s);
  }
  const all = [...slots.values()].sort((a, b) => a.key - b.key);
  for (let i = 0; i < all.length; i++) {
    for (let j = i + 1; j < all.length && all[j].key < all[i].key + all[i].w; j++) { all[i].ok = false; all[j].ok = false; }
    const ts = [...all[i].types];
    if (ts.length > 1 && ts.some((t) => FLOATS.has(t))) all[i].ok = false;
  }
  const minEscape = escapes.length ? Math.min(...escapes) : Infinity;
  const isSpill = (s) => {
    // one store of a callee-saved register's entry value, loads back into it only
    const stores = s.list.filter((a) => a.isStore);
    if (stores.length !== 1) return false;
    const sm = /=\s*([A-Za-z_][A-Za-z0-9_]*);$/.exec(stores[0].r.code);
    if (!sm || !CALLEE_SAVED_RE.test(sm[1]) || stores[0].r.indent !== bodyIndent) return false;
    const reg = sm[1];
    const storeAt = recs.indexOf(stores[0].r);
    if (recs.slice(0, storeAt).some((x) => !isDecl(x) && new RegExp(String.raw`^${reg}\s*=`).test(x.code))) return false;
    return s.list.every((a) => a.isStore || new RegExp(String.raw`^${reg}\s*=\s*\*`).test(a.r.code));
  };
  const chosen = all.filter((s) => s.ok && (s.key + s.w <= minEscape || isSpill(s)));
  // what stays memory becomes one local byte array when it lies inside this frame
  const chosenKeys = new Set(chosen.map((s) => s.key));
  const rest = accesses.filter((a) => !chosenKeys.has(a.key));
  let region = null;
  if (rest.length || escapes.length) {
    const lo = Math.min(...rest.map((a) => a.key), ...escapes);
    const hi = Math.max(...rest.map((a) => a.key + a.w), ...escapes);
    if (lo < 0 && hi <= 0) region = { lo, size: -lo };
  }
  if (!chosen.length && !region) return null;

  /* 5. rewrite */
  const used = new Set();
  for (const r of body) for (const m of String(r.code ?? '').matchAll(/[A-Za-z_][A-Za-z0-9_]*/g)) used.add(m[0]);
  const nameOf = new Map();
  for (const s of chosen) {
    let n = `local_frame_${hex(s.key + mainD)}`;
    while (used.has(n)) n += '_';
    used.add(n);
    nameOf.set(s.key, n);
    s.type = [...s.types][0];
  }
  const byRec = new Map();
  for (const s of chosen) for (const a of s.list) {
    if (!byRec.has(a.r)) byRec.set(a.r, []);
    byRec.get(a.r).push({ ...a, name: nameOf.get(s.key), slotType: s.type });
  }
  let bufName = null;
  if (region) {
    bufName = 'stack_buf';
    while (used.has(bufName)) bufName += '_';
    used.add(bufName);
    const at = (key) => (key - region.lo ? `${bufName} + ${key - region.lo}` : bufName);
    for (const a of rest) {
      if (!byRec.has(a.r)) byRec.set(a.r, []);
      byRec.get(a.r).push({ ...a, text: `*(${a.type} *)(${at(a.key)})`, raw: true });
    }
    region.at = at;
  }
  const before = new Map(recs.map((r) => [r, r.code]));
  for (const [r, list] of byRec) {
    list.sort((a, b) => b.at - a.at);
    let code = r.code;
    for (const a of list) {
      const repl = a.raw ? a.text : a.isStore || a.type === a.slotType ? a.name : `((${a.type})${a.name})`;
      code = code.slice(0, a.at) + repl + code.slice(a.at + a.len);
    }
    r.code = code;
  }
  const decls = chosen.map((s) => {
    const ref = body[spAt];
    return { ...ref, code: `${s.type === 'uint64_t' ? 'uint64' : s.type} ${nameOf.get(s.key)} = 0;`, lits: [], cmt: '', kind: 'decl', indent: bodyIndent, blank: false, frameSlot: s.key + mainD };
  });

  // addresses inside the array
  if (region) {
    let ok = true;
    for (const r of recs) {
      if (isDecl(r) || r._frameAdjust || !ok) continue;
      if ([...fps.values()].some((fp) => fp.def === r)) continue;
      for (const [base, fp] of bases) {
        if (fp && (new RegExp(String.raw`^${base}\s*=`).test(r.code) || new RegExp(String.raw`=\s*${base};$`).test(r.code))) continue;
        r.code = r.code.replace(new RegExp(String.raw`(?<![A-Za-z0-9_])${base}(?![A-Za-z0-9_])(?:\s*([+-])\s*${LIT})?`, 'g'), (all, sign, lit) => {
          const c = lit ? (sign === '-' ? -num(lit) : num(lit)) : 0;
          const key = fp ? fp.key + c : c - delta.get(r);
          if (key < region.lo || key > 0) { ok = false; return all; }
          return `(uintptr_t)(${region.at(key)})`;
        });
      }
    }
    if (!ok) {
      // put everything back: the array view does not cover every use
      for (const [r, code] of before) r.code = code;
      return null;
    }
    const ref = body[spAt];
    decls.unshift({ ...ref, code: `uint8_t ${bufName}[${region.size}] = {0};`, lits: [], cmt: `// [sp+0x${hex(region.lo + mainD)}]`, kind: 'decl', indent: bodyIndent, blank: false });
  }

  // the frame itself goes when nothing reaches it any more
  const fpDead = (name, fp) => {
    const others = recs.filter((x) => x !== fp.def && !isDecl(x) && new RegExp(String.raw`\b${name}\b`).test(x.code));
    return others.every((x) => new RegExp(String.raw`^${name}\s*=`).test(x.code) || new RegExp(String.raw`=\s*${name};$`).test(x.code));
  };
  for (const [name, fp] of fps) if (fpDead(name, fp)) fp.def.removed = true;
  const spLeft = recs.some((x) => !x.removed && !x._frameAdjust && !isDecl(x) && /\bsp\b/.test(x.code));
  const out = [];
  body.forEach((r, i) => {
    if (i === spAt) {
      if (spLeft) out.push(r);
      out.push(...decls);
      return;
    }
    if (i === frameAt) { if (spLeft) out.push(r); return; }
    if (r.removed) return;
    if (r._frameAdjust && !spLeft) return;
    out.push(r);
  });
  for (const r of out) delete r._frameAdjust;
  return out;
}
