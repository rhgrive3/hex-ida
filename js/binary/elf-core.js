import * as original from './elf-core-original.js';
import { applyAarch64MappingSymbols, suppressElfMappingSymbolFunctionNames } from './elf-aarch64-mapping.js';
export * from './elf-core-original.js';
export function parseELF(input, options = {}) {
  return suppressElfMappingSymbolFunctionNames(applyAarch64MappingSymbols(original.parseELF(input, options)));
}
