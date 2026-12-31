// @ts-check
/**
 * Separate debug files: `.debug` (build id or debuglink CRC), dSYM (UUID) and
 * split DWARF `.dwo`/`.dwp` (dwo id). A file whose identity does not match the
 * open image is refused: its addresses and types describe another build.
 */
import { gnuDebugLinkCrc32 } from '../analysis/debug/dwarf.js';
import { dwarfSectionKey } from '../analysis/debug/dwarf-sections.js';

const MAX_COMPANION_BYTES = 128 * 1024 * 1024;
const MAX_CRC_BYTES = 256 * 1024 * 1024;

/**
 * @param {any} image the open image
 * @param {any} companion the parsed debug file
 * @param {(offset:bigint, length:number) => Promise<Uint8Array>} read reads the debug file
 */
export async function openDebugCompanion(image, companion, read) {
  const refuse = (reason) => ({ matched:false, reason });
  if (!companion || image.format !== companion.format) return refuse('format-mismatch');
  if (image.arch !== companion.arch || image.bits !== companion.bits || image.endian !== companion.endian) return refuse('architecture-mismatch');
  const debug = (companion.sections || []).filter((s) => dwarfSectionKey(s.name, s.segment ?? null) && s.type !== 8 && s.fileSize > 0n);
  const split = debug.some((s) => dwarfSectionKey(s.name)?.dwo);
  let identity = null;
  if (split) identity = 'dwo-id'; // proven unit by unit when parsed
  else if (image.format === 'macho') {
    if (!image.metadata.uuid || !companion.metadata.uuid) return refuse('uuid-missing');
    if (image.metadata.uuid !== companion.metadata.uuid) return refuse('uuid-mismatch');
    identity = 'uuid';
  } else if (image.metadata.buildId && companion.metadata.buildId) {
    if (image.metadata.buildId !== companion.metadata.buildId) return refuse('build-id-mismatch');
    identity = 'build-id';
  } else if (image.metadata.debugLink) {
    if (companion.fileSize > BigInt(MAX_CRC_BYTES)) return refuse('debug-file-too-large');
    const bytes = await read(0n, Number(companion.fileSize));
    if (gnuDebugLinkCrc32(bytes) !== image.metadata.debugLink.crc32) return refuse('debuglink-crc-mismatch');
    identity = 'debuglink-crc';
  } else return refuse('no-identity');

  const base = companion.fileOffset ?? 0n;
  const rows = [];
  let total = 0n;
  for (const optional of [false, true]) {
    for (const section of debug) {
      const kind = dwarfSectionKey(section.name);
      if (kind.optional !== optional) continue;
      total += section.fileSize;
      if (total > BigInt(MAX_COMPANION_BYTES)) return refuse('debug-file-too-large');
      rows.push({ name:section.name, segment:section.segment ?? null, index:section.index, flags:section.flags,
        bytes:await read(base + section.fileOffset, Number(section.fileSize)) });
    }
  }
  return { matched:true, identity, split, image:split ? null : companion, rows };
}
