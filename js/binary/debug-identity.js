// @ts-check
// Which debug file belongs to an image: the GNU build id, the Mach-O UUID and
// the .gnu_debuglink name with its CRC32. A file name is never an identity.
const MAX_NOTE_BYTES = 64 * 1024;
const NT_GNU_BUILD_ID = 3;

const hex = (bytes) => Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');

function buildIdInNotes(r, start, size) {
  let at = start;
  const end = start + size;
  while (at + 12 <= end) {
    const nameSize = r.u32(at), descSize = r.u32(at + 4), type = r.u32(at + 8);
    const desc = at + 12 + ((nameSize + 3) & ~3);
    if (nameSize > size || descSize > size || desc + descSize > end) return null;
    if (type === NT_GNU_BUILD_ID && nameSize === 4 && descSize > 0 && descSize <= 64
      && r.u8(at + 12) === 0x47 && r.u8(at + 13) === 0x4e && r.u8(at + 14) === 0x55 && r.u8(at + 15) === 0) {
      return hex(r.slice(desc, descSize));
    }
    at = desc + ((descSize + 3) & ~3);
  }
  return null;
}

/** Records metadata.buildId and metadata.debugLink of an ELF image. */
export function attachELFDebugIdentity(r, image, sections, programHeaders) {
  const spans = sections.filter((s) => s.type === 7).map((s) => [s.offset, s.size]);
  for (const ph of programHeaders) if (ph.type === 4) spans.push([ph.offset, ph.filesz]);
  for (const [offset, size] of spans) {
    if (size < 16n || size > BigInt(MAX_NOTE_BYTES) || offset + size > BigInt(r.length)) continue;
    const id = buildIdInNotes(r, Number(offset), Number(size));
    if (id) { image.metadata.buildId = id; break; }
  }
  const link = sections.find((s) => s.name === '.gnu_debuglink' && s.type !== 8);
  if (link && link.size >= 8n && link.size <= 4096n && link.offset + link.size <= BigInt(r.length)) {
    const bytes = r.slice(Number(link.offset), Number(link.size));
    const nul = bytes.indexOf(0), at = (nul + 4) & ~3;
    if (nul > 0 && at + 4 <= bytes.length) {
      image.metadata.debugLink = { name:new TextDecoder().decode(bytes.subarray(0, nul)), crc32:r.u32(Number(link.offset) + at) };
    }
  }
}

export const uuidHex = hex;
