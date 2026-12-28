// @ts-check
import { demangleSymbol } from '../analysis/types/core/symbol-demangler.js';
import { SYM_DEFINED } from '../symbols.js';

// UE-NATIVE (tests/metadata-engine-bindings.test.mjs). Z_Construct_* and
// execJump have real code addresses too. Neither identifies AHero::Jump.
function methodName(raw) {
  if (/^[A-Za-z_]\w*::[A-Za-z_]\w*(?:\(.*\)(?: const)?)?$/.test(raw)) return raw.split('(')[0];
  if (!/^\?\w+@\w+@@[A-Z][\w@?$]*Z$/.test(raw) && !/^_?_ZN[KVR]*\d/.test(raw)) return null;
  const text = demangleSymbol(raw);
  // The manual JS demangler cannot render every MSVC template argument.
  // The two identifiers are still explicit in ordinary member functions.
  const member = /^\?(\w+)@(\w+)@@[AEIMQUYSCK][\w@?$]+Z$/.exec(raw);
  if (!text && member) return member[2] + '::' + member[1];
  return text && /(?:^| )([A-Za-z_]\w*::[A-Za-z_]\w*)\(/.exec(text)?.[1];
}

function unique(map, key, value) {
  if (!map.has(key)) map.set(key, value);
  else if (map.get(key) !== value) map.set(key, null);
}

export function bindUnrealMethods(provider, symbols) {
  const { completeness } = provider.probe();
  const records = [...provider.records], names = new Map();
  const result = { records, names, limited: false };
  if (!completeness.present || !symbols?.names?.length || !symbols.kinds) return result;
  if (symbols.capped || provider.context.symbolsCapped || completeness.scanned < symbols.names.length) {
    result.limited = true;
    return result;
  }
  const classes = new Set(), registrations = new Map();
  for (const record of records) {
    if (record.descriptor.origin !== 'uht-symbol') continue;
    if (record.kind === 'type') classes.add(record.name);
    if (record.kind === 'method') registrations.set(record.name.replace('::', '_'), record);
  }
  if (!classes.size && !registrations.size) return result;
  const methods = new Map(), addresses = new Map(), byRegistration = new Map();
  const exports = new Set(), rawNames = new Map();
  let candidates = 0;
  for (let i = 0; i < symbols.names.length; i++) {
    const raw = symbols.names[i], addr = symbols.addrs[i];
    if (symbols.kinds[i] !== SYM_DEFINED || !symbols._functionRegion(addr)) continue;
    if (!/^(?:\?|_?_ZN|\w+::)/.test(raw)) continue;
    if (raw.length > 1024 || ++candidates > 50000) {
      result.limited = true;
      return result;
    }
    const name = methodName(raw);
    if (!name) continue;
    // PR10226: aliases removed upstream must still veto both bodies and wrappers.
    unique(addresses, addr, symbols.hasSharedSymbolAddressAt?.(i) ? null : name);
    unique(methods, name, addr);
    unique(byRegistration, name.replace('::', '_'), name);
    rawNames.set(name, raw);
    if (symbols.isExported(i) && raw.startsWith('?')) exports.add(addr);
  }
  const additions = [];
  for (const [name, addr] of methods) {
    if (addr == null || addresses.get(addr) !== name) continue;
    const [owner, method] = name.split('::');
    const key = owner + '_' + method;
    const registered = registrations.get(key);
    const wrapper = owner + '::exec' + method;
    const wrapperAddr = methods.get(wrapper);
    if (registered) {
      if (byRegistration.get(key) !== name) continue;
    } else if (!classes.has(owner) || wrapperAddr == null || wrapperAddr === addr ||
               (!symbols.isFunctionStart(wrapperAddr) && !exports.has(wrapperAddr)) || addresses.get(wrapperAddr) !== wrapper) continue;
    if (!symbols.isFunctionStart(addr)) {
      if (!exports.has(addr)) continue;
      additions.push(addr);
    }
    names.set(addr, name);
  }
  // UE-NATIVE: UE5 SerialCOM exports leaf getters without .pdata entries.
  // Use the existing overlap guard so an export cannot split a known body.
  if (additions.length) symbols.addFunctions(additions, { source: 'heuristic', confirmed: false });
  const bodies = new Map();
  for (const [addr, name] of names) {
    if (!symbols.isFunctionStart(addr)) { names.delete(addr); continue; }
    const registration = registrations.get(name.replace('::', '_'));
    if (registration) bodies.set(registration, { ...registration, name, body: addr });
    else {
      const wrapper = name.replace('::', '::exec');
      records.push({ kind: 'method', name, body: addr, descriptor: {
        category: 'exec + native', raw: rawNames.get(wrapper), sourceAddress: '0x' + methods.get(wrapper).toString(16),
      } });
    }
  }
  result.records = records.map(record => bodies.get(record) ?? record);
  symbols.setRecoveredFunctionNames(names);
  return result;
}
