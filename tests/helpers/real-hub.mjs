import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// #10186, pr-full job 160389349501. A clean checkout has no ignored
// packs. Never race another test's partial build or replace a broken
// published manifest. Consumers still read and validate the files on disk.
async function realHub(name, build) {
  const published = fileURLToPath(new URL(`../../dist/${name}/`, import.meta.url));
  if (fs.existsSync(published)) return published;
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), `hex-${name}-`));
  process.once('exit', () => fs.rmSync(outDir, { recursive: true, force: true }));
  await build({ outDir, quiet: true });
  return outDir;
}

export async function realTilHub() {
  const { buildTilHub } = await import('../../scripts/build-til-hub.mjs');
  return realHub('til-hub', buildTilHub);
}

export async function realHexSigHub() {
  const { runImportRizinSigdb } = await import('../../scripts/import-rizin-sigdb.mjs');
  return realHub('hexsig-hub', runImportRizinSigdb);
}
