// @ts-check
/**
 * Function names and addresses from the runtime table every Go program keeps.
 *
 * REG-GO-PCLNTAB-FUNCTIONS (tests/loader-go-functions.test.mjs): a stripped Go
 * program opened with one function (its entry point) and no names, although
 * `.gopclntab` lists all of them. The parser existed, but nothing called it.
 */
import { relocatedPointerSlots } from '../binary/elf-relocation-target.js';
import { resolveMachOPointer } from '../binary/macho-dyld.js';
import { relocatedPointerAt } from '../binary/relocated-slots.js';
import { parseGoFunctions, parsePclntabHeader } from '../metadata/go.js';

const MAX_TABLE_BYTES = 64 * 1024 * 1024;
const MAX_MODULE_BYTES = 8 * 1024 * 1024;
const MAX_FUNCTIONS = 400_000;
const TABLE_NAMES = new Set(['.gopclntab', '__gopclntab', '.data.rel.ro.gopclntab']);
const MODULE_NAMES = ['.go.module', '__go_module', '.noptrdata', '__noptrdata', '.data.rel.ro', '.data', '__data'];

const word = (view, at, width, little) => (width === 8 ? view.getBigUint64(at, little) : BigInt(view.getUint32(at, little)));

/**
 * Words 20..23 of `runtime.moduledata` (Go 1.16 and later) are minpc, maxpc,
 * text and etext; word 0 points to the table. Go 1.18 and later store entry
 * addresses relative to that text, and recent linkers leave it out of the
 * table's own header.
 */
function moduleText(bytes, address, tableAddress, width, little, pointerAt) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const read = (at) => {
    const raw = word(view, at, width, little);
    return pointerAt(address + BigInt(at), raw) ?? raw;
  };
  for (let at = 0; at + 24 * width <= bytes.length; at += width) {
    if (read(at) !== tableAddress) continue;
    const [minpc, maxpc, text, etext] = [20, 21, 22, 23].map((i) => read(at + i * width));
    if (text !== 0n && text <= minpc && minpc < maxpc && text < etext && maxpc <= etext) return text;
  }
  return null;
}

/**
 * @param {any} image
 * @param {(offset:bigint, size:number) => Promise<Uint8Array|null>} readRange file bytes relative to the image
 * @returns {Promise<{functions:Array<{address:bigint, name:string}>, complete:boolean}|null>}
 */
export async function readGoFunctions(image, readRange) {
  const sections = image?.sections || [];
  const table = sections.find((section) => TABLE_NAMES.has(section?.name));
  const size = Number(table?.fileSize ?? 0);
  if (!table || size < 16 || size > MAX_TABLE_BYTES || table.fileOffset == null) return null;
  const bytes = await readRange(BigInt(table.fileOffset), size);
  if (!bytes || bytes.length !== size) return null;
  const header = parsePclntabHeader(bytes);
  if (!header.valid || header.ptrSize * 8 !== image.bits || header.little !== (image.endian !== 'big')) return null;

  if (header.version === '1.18' || header.version === '1.20+') {
    const slots = relocatedPointerSlots(image);
    let text = null;
    for (const name of MODULE_NAMES) {
      const section = text == null ? sections.find((s) => s?.name === name) : null;
      const length = Math.min(Number(section?.fileSize ?? 0), MAX_MODULE_BYTES);
      if (!section || length < 24 * header.ptrSize || section.fileOffset == null) continue;
      const data = await readRange(BigInt(section.fileOffset), length);
      if (data) text = moduleText(data, section.address, table.address, header.ptrSize, header.little,
        (address, raw) => (image.format === 'macho' ? resolveMachOPointer(image, raw, { address }) : relocatedPointerAt(slots, address, raw)));
    }
    if (text == null && header.textStart === 0n) return null;
    header.textStart = text ?? header.textStart;
  }
  const parsed = parseGoFunctions(bytes, header, {
    maxRecords:MAX_FUNCTIONS, maxBytesScanned:MAX_TABLE_BYTES * 2, maxOutputBytes:MAX_TABLE_BYTES,
    maxEstimatedHeapBytes:512 * 1024 * 1024,
  });
  const functions = [];
  for (const { entryPC, name } of parsed.functions) {
    if (image.sectionAt(entryPC)?.perms?.execute) functions.push({ address:entryPC, name });
  }
  return functions.length ? { functions, complete:parsed.completeness.complete && functions.length === parsed.functions.length } : null;
}
