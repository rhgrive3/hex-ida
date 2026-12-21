// @ts-check
/*
 * Patch files: save the staged patch list, load it back, and print it in a
 * plain "offset → bytes" list other patchers (on-device offset patchers,
 * Theos tweaks, scripts) can consume.
 *
 * The JSON file always carries the original bytes. Loading never trusts the
 * file: the caller re-reads the binary and only stages entries whose original
 * bytes still match (fail closed, like PatchSet.apply()).
 */

export const PATCH_FILE_FORMAT = 'hex-patches';
export const PATCH_FILE_VERSION = 1;
const MAX_PATCH_FILE_ENTRIES = 10000;
const MAX_PATCH_BYTES = 1 << 20;

function hexBytes(bytes) { return Array.from(bytes || [], (b) => (Number(b) & 255).toString(16).padStart(2, '0').toUpperCase()).join(''); }
function addrText(v) { if (v == null) return null; try { return '0x' + BigInt(v).toString(16); } catch { return null; } }

function bytesFromHex(text, name) {
  if (typeof text !== 'string') throw new TypeError(`${name} must be hex bytes`);
  const tokens = text.trim().split(/[\s,]+/).filter(Boolean);
  if (!tokens.length) throw new TypeError(`${name} must be hex bytes`);
  const parts = [];
  for (const tok of tokens) {
    if (!/^(?:0x)?[0-9a-f]+$/i.test(tok)) throw new TypeError(`${name} must be hex bytes`);
    const body = tok.replace(/^0x/i, '');
    if (!body.length || body.length % 2) throw new TypeError(`${name} must be hex bytes`);
    parts.push(body);
  }
  const clean = parts.join('');
  if (clean.length / 2 > MAX_PATCH_BYTES) throw new RangeError(`${name} is too large`);
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  return out;
}

function bigintOf(value, name) {
  if (typeof value === 'bigint') return value;
  if (typeof value === 'number' && Number.isSafeInteger(value)) return BigInt(value);
  if (typeof value === 'string' && /^(?:0x[0-9a-f]+|\d+)$/i.test(value.trim())) return BigInt(value.trim());
  throw new TypeError(`${name} must be an integer`);
}

/**
 * @param {Array<{offset:bigint,before:Uint8Array,after:Uint8Array,addr?:any,text?:string,source?:string,enabled?:boolean}>} entries
 */
export function buildPatchFile(entries, { fileName = null, fileSize = null, architecture = null } = {}) {
  return {
    format: PATCH_FILE_FORMAT,
    version: PATCH_FILE_VERSION,
    target: { name: fileName || null, size: fileSize == null ? null : Number(fileSize), architecture: architecture || null },
    patches: (entries || []).map((it) => ({
      offset: addrText(it.offset),
      address: addrText(it.addr),
      before: hexBytes(it.before),
      after: hexBytes(it.after),
      text: typeof it.text === 'string' ? it.text : null,
      source: typeof it.source === 'string' ? it.source : null,
      enabled: it.enabled !== false,
    })),
  };
}

export function serializePatchFile(entries, meta) {
  return JSON.stringify(buildPatchFile(entries, meta), null, 2) + '\n';
}

/**
 * Parse and validate a patch file. Returns
 *   { ok:true, target, entries:[{offset,before,after,addr,text,source,enabled}] }
 *   { ok:false, error }
 */
export function parsePatchFile(text) {
  let doc;
  try { doc = JSON.parse(String(text ?? '')); } catch { return { ok: false, error: 'not-json' }; }
  if (!doc || typeof doc !== 'object' || doc.format !== PATCH_FILE_FORMAT) return { ok: false, error: 'not-a-patch-file' };
  if (doc.version !== PATCH_FILE_VERSION) return { ok: false, error: 'unsupported-version' };
  if (!Array.isArray(doc.patches)) return { ok: false, error: 'missing-patches' };
  if (doc.patches.length > MAX_PATCH_FILE_ENTRIES) return { ok: false, error: 'too-many-patches' };
  const entries = [];
  for (let i = 0; i < doc.patches.length; i++) {
    const raw = doc.patches[i];
    try {
      if (!raw || typeof raw !== 'object') throw new TypeError('entry must be an object');
      const offset = bigintOf(raw.offset, 'offset');
      if (offset < 0n) throw new RangeError('offset must be non-negative');
      const before = bytesFromHex(raw.before, 'before');
      const after = bytesFromHex(raw.after, 'after');
      if (before.length !== after.length) throw new RangeError('before/after length differ');
      const addr = raw.address == null ? null : bigintOf(raw.address, 'address');
      if (addr != null && addr < 0n) throw new RangeError('address must be non-negative');
      entries.push({
        offset, before, after, addr,
        text: typeof raw.text === 'string' ? raw.text.slice(0, 4096) : null,
        source: typeof raw.source === 'string' ? raw.source.slice(0, 16384) : null,
        enabled: raw.enabled !== false,
      });
    } catch (err) {
      return { ok: false, error: `invalid-entry-${i}: ${err?.message || err}` };
    }
  }
  const target = doc.target && typeof doc.target === 'object' ? {
    name: typeof doc.target.name === 'string' ? doc.target.name : null,
    size: Number.isSafeInteger(doc.target.size) ? doc.target.size : null,
    architecture: typeof doc.target.architecture === 'string' ? doc.target.architecture : null,
  } : { name: null, size: null, architecture: null };
  return { ok: true, target, entries };
}

/**
 * Plain list: one patch per line, file offset first (what offset patchers
 * expect), then the virtual address, bytes and the instruction text.
 *   0x4000  0x100004000  1F2003D5  // nop
 * `imageBase` adds an "address − image base" column when known.
 */
export function formatPatchList(entries, { imageBase = null } = {}) {
  const rows = [];
  let base = null;
  try { base = imageBase == null ? null : BigInt(imageBase); } catch { base = null; }
  for (const it of entries || []) {
    const cols = ['0x' + BigInt(it.offset).toString(16)];
    if (it.addr != null) {
      const addr = BigInt(it.addr);
      cols.push('0x' + addr.toString(16));
      if (base != null && addr >= base) cols.push('rva=0x' + (addr - base).toString(16));
    }
    cols.push(hexBytes(it.after));
    const safeText = typeof it.text === 'string' ? it.text.replace(/[\r\n\u2028\u2029]+/g, ' ').replace(/[\u0000-\u001F\u007F]/g, '').trim() : '';
    const text = safeText ? '  // ' + safeText : '';
    rows.push(cols.join('  ') + text + (it.enabled === false ? '  (disabled)' : ''));
  }
  return rows.join('\n') + (rows.length ? '\n' : '');
}
