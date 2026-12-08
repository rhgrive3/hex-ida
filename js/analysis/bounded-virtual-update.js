// @ts-check
// Classifies a local AAPCS64 call sequence, not the identity of the value or a
// resolved virtual call. The caller must supply a bounded executable byte view.
const u = (w, mask, value) => ((w & mask) >>> 0) === value;
const reg = (w, shift) => (w >>> shift) & 31;
const ldrXUnsigned = (w) => u(w, 0xffc00000, 0xf9400000);
const ldrXPre = (w) => u(w, 0xffe00c00, 0xf8400c00);
const blr = (w) => u(w, 0xfffffc1f, 0xd63f0000);

function callAt(words, i) {
  // Machine x0 is the receiver; a callee-saved base can survive the calls.
  const [table, slot, receiver, invoke] = words.slice(i, i + 4);
  if (invoke == null || !blr(invoke) || !u(receiver, 0xffe0ffff, 0xaa0003e0)) return null;
  const base = reg(receiver,16), tableReg = reg(table,0), calleeReg = reg(slot,0);
  if (base < 19 || base > 28 || tableReg === base || tableReg === 31 || calleeReg === base || calleeReg === 0 || calleeReg === 31
      || reg(table,5) !== base || !ldrXUnsigned(slot) || reg(slot,5) !== tableReg
      || reg(invoke,5) !== calleeReg) return null;
  // A pre-indexed load reads the vtable of the adjusted receiver.
  if (!(ldrXPre(table) || (ldrXUnsigned(table) && ((table >>> 10) & 4095) === 0))) return null;
  return {base,slot:(slot >>> 10) & 4095,adjusted:ldrXPre(table)};
}

export function boundedVirtualUpdate({bytes,textVa,start,windowEnd}) {
  if (!(bytes instanceof Uint8Array) || typeof textVa !== 'bigint' || typeof start !== 'bigint'
      || typeof windowEnd !== 'bigint' || start < textVa || windowEnd <= start
      || windowEnd - start > 1024n || (start - textVa) % 4n !== 0n || (windowEnd - start) % 4n !== 0n
      || windowEnd - textVa > BigInt(bytes.byteLength)) return false;
  const view = new DataView(bytes.buffer,bytes.byteOffset+Number(start-textVa),Number(windowEnd-start));
  const words = Array.from({length:view.byteLength/4},(_,i)=>view.getUint32(i*4,true));
  for (let i=0; i+12<words.length; i++) {
    const getter = callAt(words,i);
    if (!getter) continue;
    // Between the two calls accept exactly two vtable loads and one AAPCS64
    // integer result-to-argument assignment. Independent moves, branches
    // or writes fail closed. The loads can be before or after arithmetic.
    for (const delta of [0,2]) {
      const calc = words[i+4+delta];
      const addSubUnshifted = u(calc,0x3fe0fc00,0x0b000000);
      const deltaReg = reg(calc,16);
      if (!addSubUnshifted || reg(calc,0) !== 1 || reg(calc,5) !== 0
          || deltaReg < 19 || deltaReg > 28 || deltaReg === getter.base) continue;
      const load = i+4+(delta === 0 ? 1 : 0);
      const setter = callAt([words[load],words[load+1],words[i+7],words[i+8]],0);
      if (reg(words[load],0) === deltaReg || reg(words[load+1],0) === deltaReg) continue;
      if (!setter || setter.adjusted || setter.base !== getter.base || setter.slot === getter.slot
          || reg(words[load],0) === 0 || reg(words[load],0) === 1
          || reg(words[load+1],0) === 0 || reg(words[load+1],0) === 1) continue;
      const reread = callAt(words,i+9);
      if (reread && !reread.adjusted && reread.base === getter.base && reread.slot === getter.slot) return true;
    }
  }
  return false;
}
