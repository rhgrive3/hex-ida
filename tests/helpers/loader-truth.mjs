import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';

/** Compiler-produced binaries; sources and build script sit beside them. */
export function loaderTruth(name) {
  return new Uint8Array(gunzipSync(readFileSync(new URL(`../fixtures/loader-truth/${name}.gz`, import.meta.url))));
}
