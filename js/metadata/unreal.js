// @ts-check
import {
  LanguageMetadataProvider, createLanguageMetadataRecord, createLanguageMetadataPage,
  createLanguageMetadataResult, METADATA_DEFAULT_PAGE_SIZE, METADATA_DEFAULT_BUDGET,
} from './provider.js';
import { recordFallback } from '../core/wasm-telemetry.js';

export const UNREAL_PROVIDER_ID = 'metadata.unreal';
export const UNREAL_PROVIDER_VERSION = '1.0.0';
const source = { providerId: UNREAL_PROVIDER_ID, providerVersion: UNREAL_PROVIDER_VERSION, ecosystem: 'unreal' };

function candidate(kind, category, name, module = null) {
  return { kind, name, category, module };
}

// UE-REFLECTION (tests/metadata-entitlements-unreal.test.mjs): a mention
// inside a log message or a malformed Itanium length is not a UHT symbol.
function registration(raw) {
  if (!raw.includes('Z_Construct_')) return null;
  const itanium = /^_?_Z(\d+)(Z_Construct_\w+)v$/.exec(raw);
  if (itanium && Number(itanium[1]) !== itanium[2].length) return null;
  const msvc = /^\?(Z_Construct_\w+)@@Y[\w@]+XZ$/.exec(raw);
  // UHT stores each reflected property as a static NewProp_* member.
  const member = /^_?_ZN(\d+)(Z_Construct_\w+_Statics)(\d+)(NewProp_\w+)E$/.exec(raw);
  if (member && (Number(member[1]) !== member[2].length || Number(member[3]) !== member[4].length)) return null;
  const winMember = /^\?(NewProp_\w+)@(Z_Construct_\w+_Statics)@@[\w@]+$/.exec(raw);
  const property = member ? member[2] + '::' + member[4] : winMember ? winMember[2] + '::' + winMember[1] : null;
  const text = property ?? itanium?.[2] ?? msvc?.[1] ?? raw.replace(/^_/, '').replace(/\(\)$/, '');
  const field = /^Z_Construct_(?:UClass|UScriptStruct)_([A-Za-z]\w*)_Statics::NewProp_([A-Za-z_]\w*)$/.exec(text);
  if (field) return candidate('field', 'property', field[1] + '::' + field[2]);
  const match = /^Z_Construct_(UClass|UScriptStruct|UEnum|UFunction|UPackage)_([A-Za-z_]\w*)$/.exec(text);
  if (!match || match[2].endsWith('_Statics')) return null;
  const [, tag, id] = match;
  if (tag === 'UClass') {
    const name = id.replace(/_NoRegister$/, '');
    return name ? candidate('type', 'class', name) : null;
  }
  if (tag === 'UScriptStruct') return candidate('type', 'struct', id);
  if (tag === 'UPackage') {
    const pkg = /^_Script_([A-Za-z_]\w*)$/.exec(id);
    return pkg ? candidate('module', 'package', pkg[1], pkg[1]) : null;
  }
  const split = id.indexOf('_');
  if (split <= 0 || split === id.length - 1) return null;
  const owner = id.slice(0, split), name = id.slice(split + 1);
  return tag === 'UEnum' ? candidate('type', 'enum', owner + '.' + name, owner)
    : candidate('method', 'function', name.includes('_') ? id : owner + '::' + name);
}

function scriptPath(raw) {
  if (!raw.includes('/Script/')) return null;
  const quoted = /^(?:\/Script\/CoreUObject\.)?(Class|ScriptStruct|Enum|Function)'([^']+)'$/.exec(raw);
  const path = /^\/Script\/([A-Za-z_]\w*)(?:\.([A-Za-z_]\w*)(?::([A-Za-z_]\w*))?)?$/.exec(quoted?.[2] ?? raw);
  if (!path) return null;
  const [, module, type, member] = path;
  if (!type) return quoted ? null : candidate('module', 'package', module, module);
  const owner = module + '.' + type;
  if (quoted && (quoted[1] === 'Function') !== Boolean(member)) return null;
  if (member) return candidate('method', 'function', owner + '::' + member, module);
  return candidate('type', quoted?.[1]?.toLowerCase() ?? 'type', owner, module);
}

function sourceAddress(value) {
  if (typeof value === 'number' && !Number.isSafeInteger(value)) return null;
  if (typeof value === 'string' && !/^(?:0x[0-9a-f]{1,16}|[0-9]{1,20})$/i.test(value)) return null;
  if (!['number', 'string', 'bigint'].includes(typeof value)) return null;
  const address = BigInt(value);
  return address >= 0n && address <= 0xffffffffffffffffn ? '0x' + address.toString(16) : null;
}

function budget(value, limit) {
  if (value === undefined) return limit;
  if (!Number.isSafeInteger(value) || value < 0) throw new RangeError('unreal-invalid-budget');
  return Math.min(value, limit);
}

export class UnrealMetadataProvider extends LanguageMetadataProvider {
  constructor(context = {}) {
    super({ id: UNREAL_PROVIDER_ID, version: UNREAL_PROVIDER_VERSION, ecosystem: 'unreal' });
    this.context = context;
  }

  probe() {
    if (this.result) return this.result;
    const { symbols, strings, binaryIdentity, architecture, platform, options = {}, symbolAddresses } = this.context;
    const inputs = [Array.isArray(symbols) ? symbols : [], Array.isArray(strings) ? strings : []];
    const maxRecords = budget(options.maxRecords, 20000);
    const maxItems = budget(options.maxItems, 500000);
    let remaining = budget(options.maxBytesScanned, METADATA_DEFAULT_BUDGET.maxBytesScanned);
    const seen = new Set(), records = [];
    const counts = { type: 0, method: 0, field: 0, module: 0 };
    let scanned = 0, capped = false, oversized = false, present = false;
    scan: for (const [group, items] of inputs.entries()) {
      for (let i = 0; i < items.length; i++) {
        if (scanned >= maxItems) { capped = true; break scan; }
        const item = items[i];
        const raw = typeof item === 'string' ? item : group ? item?.text : item?.name ?? item?.symbol;
        if (typeof raw === 'string' && raw.length * 2 > remaining) { capped = true; break scan; }
        scanned++;
        if (typeof raw !== 'string') continue;
        remaining -= raw.length * 2;
        if (raw.length > 1024) { oversized = true; continue; }
        const hit = group ? scriptPath(raw) : registration(raw);
        if (!hit) continue;
        present = true;
        const { kind, category, name, module } = hit;
        const entityId = 'unreal:' + kind + ':' + name;
        if (seen.has(entityId)) continue;
        if (records.length >= maxRecords) { capped = true; break scan; }
        seen.add(entityId);
        const address = item?.address ?? item?.addr ?? (group ? null : symbolAddresses?.[i]);
        const origin = group ? 'script-path' : 'uht-symbol';
        // Registration helpers and strings identify the evidence location only.
        records.push(createLanguageMetadataRecord({
          ...source, kind, entityId, name, evidenceIds: [origin + ':' + i],
          descriptor: { category, module, origin, raw, sourceAddress: sourceAddress(address) },
        }));
        counts[kind]++;
      }
    }
    const reasons = ['reflection-names-only'];
    if (capped || oversized) {
      recordFallback('unreal:size-limit');
      reasons.push(capped ? 'scan-budget' : 'name-size-limit');
    }
    if (strings?.truncated || strings?.complete === false || this.context.symbolsCapped) reasons.push('input-incomplete');
    // PR10226 (metadata-engine-bindings.test.mjs): U_Serial_Read can
    // mean U_Serial::Read or U::Serial_Read. Use the entire bounded scan,
    // including classes registered later. A unique native body may resolve
    // a remaining unsplit name in bindUnrealMethods.
    const classes = new Set(records.filter(r => r.descriptor.origin === 'uht-symbol'
      && r.descriptor.category === 'class').map(r => r.name));
    this.records = Object.freeze(records.map(record => {
      const id = record.name;
      if (record.kind !== 'method' || record.descriptor.origin !== 'uht-symbol' || id.includes('::')) return record;
      let split = -1;
      for (let i = 1; i < id.length - 1; ++i) {
        if (id[i] !== '_' || !classes.has(id.slice(0, i))) continue;
        if (split >= 0) return record;
        split = i;
      }
      if (split < 0) return record;
      const name = id.slice(0, split) + '::' + id.slice(split + 1);
      return createLanguageMetadataRecord({ ...record, name, entityId:'unreal:method:' + name });
    }));
    this.result = createLanguageMetadataResult({
      identity: { ...source, verdict: 'identity-unavailable', method: 'unreal-reflection', binaryIdentity, architecture, platform },
      counts,
      completeness: {
        present, declared: inputs[0].length + inputs[1].length,
        scanned, parsed: records.length, complete: false, capped: capped || oversized, reasons,
      },
    });
    return this.result;
  }

  page(kind, { cursor = 0, limit = METADATA_DEFAULT_PAGE_SIZE } = {}) {
    this.probe();
    const start = typeof cursor === 'string' && /^\d{1,16}$/.test(cursor) ? Number(cursor) : cursor;
    if (!Number.isSafeInteger(start) || start < 0 || !Number.isSafeInteger(limit) || limit < 1) throw new RangeError('unreal-invalid-page');
    const all = kind ? this.records.filter(record => record.kind === kind) : this.records;
    const end = start + Math.min(limit, METADATA_DEFAULT_PAGE_SIZE);
    const more = end < all.length;
    return createLanguageMetadataPage({ records: all.slice(start, end), truncated: more, nextCursor: more ? end : null });
  }

  symbols(scope, options) { return this.page(null, options); }
  types(scope, options) { return this.page('type', options); }
  methods(scope, options) { return this.page('method', options); }
  fields(scope, options) { return this.page('field', options); }
}
