// @ts-check
/**
 * Data words the loader binds to the C++ runtime, as address-ordered columns:
 * the first word of every typeinfo object, and the virtual functions that have
 * no body. They say where class records are without a guess about the bytes.
 */
const TYPEINFO_VTABLE = /^_{1,2}ZTVN10__cxxabiv1\d+__(?:class|si_class|vmi_class)_type_infoE$/;
const BODYLESS = /^_{2,3}cxa_(?:pure|deleted)_virtual$/;

/** @returns {{typeinfos:BigUint64Array, bodyless:BigUint64Array}|null} */
export function cxxRuntimeSlots(image) {
  const typeinfos = new Set(), bodyless = new Set();
  for (const entry of image?.imports || []) {
    const out = TYPEINFO_VTABLE.test(entry?.name) ? typeinfos : BODYLESS.test(entry?.name) ? bodyless : null;
    for (const site of out ? entry.sites || [] : []) {
      if (typeof site?.address === 'bigint' && site.kind !== 'lazy-bind') out.add(site.address);
    }
  }
  if (!typeinfos.size) return null;
  return { typeinfos:BigUint64Array.from(typeinfos).sort(), bodyless:BigUint64Array.from(bodyless).sort() };
}
