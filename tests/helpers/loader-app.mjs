import { openBinary } from '../../js/binary/index.js';
import { describeBinaryImage } from '../../js/platform/describe.js';
import { analysisFromBinaryImage } from '../../js/platform/analysis-result.js';
import { SymbolIndex } from '../../js/symbols.js';

/** The state the analysis layer sees after a file is opened. */
export async function openedApp(bytes) {
  const image = await openBinary(bytes, {});
  const described = describeBinaryImage(image, { name:'fixture' });
  const slice = described.slices[0];
  const values = { regions:slice.regions, architecture:image.arch };
  return {
    image, slice,
    symbols:new SymbolIndex(analysisFromBinaryImage(image)),
    imageBase:slice.info.textVM,
    currentSlice:() => slice,
    store:{ get:(key) => values[key] },
    backend:{ file:new Blob([bytes]) },
  };
}
