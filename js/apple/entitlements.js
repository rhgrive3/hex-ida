// @ts-check
// The code-signing parser has already validated SuperBlob extents and overlaps.
// Decode only the plist subset used in entitlement dictionaries. No DOM or DTD
// processing, so the same parser works in workers and on the main thread.
import { recordFallback } from '../core/wasm-telemetry.js';

const slots = [
  { type: 5, magic: 0xfade7171, format: 'xml' },
  { type: 7, magic: 0xfade7172, format: 'der' },
];
const utf8 = new TextDecoder('utf-8', { fatal: true });
const MAX_BYTES = 1024 * 1024;

function requireShape(ok) {
  if (!ok) throw new SyntaxError('invalid-entitlements');
}

function integer(value) {
  // Keep values outside the JS safe integer range lossless in JSON.
  return Number.isSafeInteger(Number(value)) ? Number(value) : value.toString();
}

function put(dict, key, value) {
  requireShape(typeof key === 'string' && key.length && !Object.hasOwn(dict, key));
  dict[key] = value;
}

function unescapeXml(text) {
  const names = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
  return text.replace(/&(?:(amp|lt|gt|quot|apos|#\d{1,7}|#x[\da-fA-F]{1,6});)?/g, (_, entity) => {
    requireShape(entity);
    if (entity[0] !== '#') return names[entity];
    const code = entity[1] === 'x' ? parseInt(entity.slice(2), 16) : Number(entity.slice(1));
    requireShape(code === 9 || code === 10 || code === 13
      || (code >= 32 && code <= 0xd7ff) || (code >= 0xe000 && code <= 0xfffd)
      || (code >= 0x10000 && code <= 0x10ffff));
    return String.fromCodePoint(code);
  });
}

function readXml(bytes, visit) {
  let end = bytes.length;
  while (end && bytes[end - 1] === 0) end--;
  const text = utf8.decode(bytes.subarray(0, end));
  requireShape(!/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(text));
  let pos = 0;
  function take(pattern) {
    pattern.lastIndex = pos;
    const match = pattern.exec(text);
    if (match) pos = pattern.lastIndex;
    return match;
  }
  function space() {
    take(/(?:[ \r\n\t]|<!--(?:[^-]|-(?!-))*-->)*/y);
  }
  function value(depth, key = false) {
    visit(depth);
    space();
    const tag = take(/<(dict|array|key|string|true|false|integer|data)\s*(\/?)>/y);
    requireShape(tag && (tag[1] === 'key') === key);
    const [, kind, empty] = tag;
    const end = '</' + kind + '>';
    if (kind === 'array' || kind === 'dict') {
      const obj = kind === 'array' ? [] : Object.create(null);
      if (empty) return obj;
      space();
      while (!text.startsWith(end, pos)) {
        if (Array.isArray(obj)) obj.push(value(depth + 1));
        else put(obj, value(depth + 1, true), value(depth + 1));
        space();
      }
      pos += end.length;
      return obj;
    }
    let body = '';
    if (!empty) {
      body = take(/[^<]*/y)[0];
      requireShape(text.startsWith(end, pos));
      pos += end.length;
    }
    if (kind === 'true' || kind === 'false') {
      requireShape(!body.trim());
      return kind === 'true';
    }
    if (kind === 'integer') {
      requireShape(/^-?\d{1,20}$/.test(body.trim()));
      return integer(BigInt(body.trim()));
    }
    if (kind === 'data') {
      const base64 = body.replace(/\s/g, '');
      requireShape(base64.length % 4 === 0 && /^[a-zA-Z0-9+/]*={0,2}$/.test(base64));
      return { base64 };
    }
    return unescapeXml(body);
  }
  space();
  take(/<\?xml\s+[^<>?]*\?>/y);
  space();
  take(/<!DOCTYPE\s+plist\s+PUBLIC\s+"[^"<>]*"\s+"[^"<>]*"\s*>/y);
  space();
  requireShape(take(/<plist(?:\s+version=(?:"1\.0"|'1\.0'))?\s*>/y));
  const dict = value(0);
  space();
  requireShape(take(/<\/plist>/y));
  space();
  requireShape(pos === text.length);
  return dict;
}

function readDer(bytes, visit) {
  let pos = 0;
  function header(limit, expected) {
    requireShape(pos + 2 <= limit);
    const tag = bytes[pos++];
    requireShape(expected == null || tag === expected);
    let n = bytes[pos++];
    if (n >= 128) {
      const width = n - 128;
      requireShape(width > 0 && width <= 3 && pos + width <= limit && bytes[pos] !== 0);
      n = 0;
      for (let i = 0; i < width; i++) n = n * 256 + bytes[pos++];
      requireShape(n >= 128);
    }
    requireShape(pos + n <= limit);
    return { tag, end: pos + n };
  }
  function value(limit, depth) {
    visit(depth);
    const { tag, end } = header(limit);
    if (tag === 0xb0 || tag === 0x31) {
      const obj = Object.create(null);
      while (pos < end) {
        const pair = header(end, 0x30);
        requireShape(bytes[pos] === 0x0c);
        const key = value(pair.end, depth + 1);
        put(obj, key, value(pair.end, depth + 1));
        requireShape(pos === pair.end);
      }
      return obj;
    }
    if (tag === 0x30) {
      const items = [];
      while (pos < end) items.push(value(end, depth + 1));
      return items;
    }
    const data = bytes.subarray(pos, end);
    pos = end;
    if (tag === 0x0c) return utf8.decode(data);
    if (tag === 1) {
      requireShape(data.length === 1 && (data[0] === 0 || data[0] === 255));
      return data[0] !== 0;
    }
    requireShape(tag === 2 && data.length > 0 && data.length <= 8);
    let n = data[0] & 128 ? -1n : 0n;
    for (const b of data) n = (n << 8n) | BigInt(b);
    return integer(n);
  }
  // Apple application 16 wraps the version and a context-specific dictionary.
  if (bytes[0] === 0x70) {
    const { end } = header(bytes.length, 0x70);
    requireShape(end === bytes.length && value(end, 0) === 1);
  }
  const dict = value(bytes.length, 0);
  requireShape(pos === bytes.length);
  return dict;
}

export function decodeEntitlements(bytes, blobs) {
  const result = [];
  for (const { type, magic, format } of slots) {
    const matches = blobs.filter(blob => blob.type === type);
    if (!matches.length) continue;
    const [blob] = matches;
    const entry = { format, slot: type, offset: blob.provenance.blobOffset + 8n, size: blob.length - 8 };
    // ENT-SLOTS (tests/metadata-entitlements-unreal.test.mjs): two slot 5
    // entries or DER in slot 5 cannot identify a unique XML dictionary.
    if (matches.length !== 1 || blob.magic !== magic) {
      result.push({ ...entry, status: 'malformed', reason: 'ambiguous-or-invalid-slot' });
      continue;
    }
    let remaining = 16384;
    function visit(depth) {
      if (depth > 32 || --remaining < 0) throw new RangeError('size-limit');
    }
    try {
      if (entry.size > MAX_BYTES) throw new RangeError('size-limit');
      const payload = bytes.subarray(blob.offset + 8, blob.offset + blob.length);
      const values = (format === 'xml' ? readXml : readDer)(payload, visit);
      requireShape(values && typeof values === 'object' && Object.getPrototypeOf(values) === null);
      result.push({ ...entry, status: 'parsed', values });
    } catch (error) {
      const limited = error instanceof RangeError;
      if (limited) recordFallback('entitlements:size-limit');
      result.push({ ...entry, status: limited ? 'partial' : 'malformed', reason: limited ? 'size-limit' : 'invalid-or-unsupported-plist' });
    }
  }
  return result;
}
