// @ts-check
import { enginePdbLayouts } from './engine-pdb.js';

self.onmessage = async ({ data }) => {
  const { id, file } = data;
  try {
    const { binary, pdb, wanted } = file;
    for (const input of [binary, pdb]) {
      if (!(input instanceof Blob) || input.size > 128 * 1024 * 1024) throw new Error('PE / PDB limit 128 MiB');
    }
    const result = enginePdbLayouts(new Uint8Array(await binary.arrayBuffer()), new Uint8Array(await pdb.arrayBuffer()), wanted);
    self.postMessage({ id, ok: true, result });
  } catch (error) {
    self.postMessage({ id, ok: false, error: { message: error.message } });
  }
};
