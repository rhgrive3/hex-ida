import { openBinary } from '../../js/binary/index.js';
import { analysisFromBinaryImage } from '../../js/platform/analysis-result.js';
import { loaderTruth } from './loader-truth.mjs';

const isDebug = (section) => /^(\.z?debug_|__debug_)/.test(section.name) && section.fileSize > 0n && section.type !== 8;

export function debugRows(image, bytes) {
  return image.sections.filter(isDebug).map((s) => ({ name:s.name, segment:s.segment, index:s.index, flags:s.flags,
    bytes:bytes.subarray(Number(s.fileOffset), Number(s.fileOffset + s.fileSize)) }));
}

/** What the worker hands to the analysis for one fixture. */
export async function analyzedFixture(name) {
  const bytes = loaderTruth(name);
  const image = await openBinary(bytes, {});
  const analysis = analysisFromBinaryImage(image, { dwarfSections:debugRows(image, bytes) });
  const address = (symbol) => image.symbols.find((s) => s.name === symbol && s.defined)?.address;
  return { bytes, image, analysis, address, signature:(symbol) => analysis.funcPrototypes[String(address(symbol))]?.signature ?? null };
}
