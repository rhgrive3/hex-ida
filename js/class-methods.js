// @ts-check
/**
 * The methods of a class, once, for every screen that lists or counts them.
 *
 * REG-CLASS-METHOD-COUNT (tests/class-method-counts.test.mjs): bainary-test's
 * IronSource.ISNConfigurationsManager has 15 Swift vtable slots, of which nine
 * hold no implementation and two share one. The class list counted the slots
 * and the class page counted distinct addresses, so one class said 15 and then
 * another number. A slot is a method of the class whether or not its code was
 * found: both screens count slots, and the page marks the ones without code.
 */

/**
 * @typedef {{ addr:bigint|null, slot:number|null, name:string|null, kind:'vtable'|'virtual'|'objc'|'method',
 *   async?:boolean, throws?:boolean, pure?:boolean }} ClassMethod
 */

/** @returns {bigint|null} */
function address(value) {
  if (value == null || typeof value === 'boolean') return null;
  if (typeof value === 'string' && !value.trim()) return null;
  if (typeof value === 'number' && !Number.isSafeInteger(value)) return null;
  try {
    const big = typeof value === 'bigint' ? value : BigInt(value);
    return big >= 0n ? big : null;
  } catch { return null; }
}

/** The code of a method entry. A Swift vtable row also has the `address` of
 * its descriptor, which is data and must never stand in for missing code. */
export function methodCodeAddress(entry) {
  if (!entry || typeof entry !== 'object') return null;
  if ('impl' in entry) return address(entry.impl);
  return address(entry.fnVa ?? entry.imp ?? entry.addr ?? entry.address ?? entry.va);
}

const slotOf = (value) => (Number.isSafeInteger(value) && value >= 0 ? value : null);

/** Instance and class methods from Objective-C metadata. @returns {ClassMethod[]} */
export function objcClassMethods(info) {
  const out = [];
  for (const m of [...(info?.methods || info?.methodList || []), ...(info?.classMethods || [])]) {
    // An unreadable entry is still one of the class's methods.
    out.push({ addr:methodCodeAddress(m), slot:null, name:`${m?.kind || '-'} ${m?.sel || m?.selector || m?.name || '?'}`, kind:'objc' });
  }
  return out;
}

/** Vtable slots of a Swift type, then the methods only its ObjC side names. @returns {ClassMethod[]} */
export function swiftTypeMethods(type, bridge = null) {
  const own = Array.isArray(type?.vtable) && type.vtable.length ? type.vtable
    : Array.isArray(type?.methods) ? type.methods : [];
  /** @type {ClassMethod[]} */
  const out = [];
  const seen = new Set();
  for (const m of own) {
    const addr = methodCodeAddress(m);
    if (addr != null) seen.add(addr);
    const slot = slotOf(m?.index);
    out.push({ addr, slot, name:m?.name || null, kind:slot == null ? 'method' : 'vtable', async:!!m?.async, throws:!!m?.throws });
  }
  // The same code reached through its Objective-C selector is one method.
  for (const m of objcClassMethods(bridge)) if (m.addr == null || !seen.has(m.addr)) out.push(m);
  return out;
}

/** Virtual functions of a C++ class, one per vtable slot. @returns {ClassMethod[]} */
export function cxxVirtualMethods(cls) {
  const list = Array.isArray(cls?.methods) ? cls.methods : [];
  return Array.from(list, (m) => {
    const addr = methodCodeAddress(m);
    return { addr, slot:slotOf(m?.slotIndex), name:null, kind:/** @type {const} */ ('virtual'), pure:addr == null && m?.isPureVirtualBind === true };
  });
}

/** How many virtual functions, without building the rows of 10,000 classes. */
export function cxxVirtualCount(cls) {
  if (Number.isFinite(cls?.methodCount)) return Math.max(0, Math.trunc(cls.methodCount));
  if (Array.isArray(cls?.methods)) return cls.methods.length;
  return Number.isFinite(cls?.vtableSlotCount) ? Math.max(0, Math.trunc(cls.vtableSlotCount)) : 0;
}
