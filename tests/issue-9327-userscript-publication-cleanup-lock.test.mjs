import assert from 'node:assert/strict';
import * as realFs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { publishUserscriptFiles } from '../scripts/userscript-publication.mjs';

async function exists(file) { try { await realFs.lstat(file); return true; } catch (e) { if (e?.code === 'ENOENT') return false; throw e; } }

test('#9327 artifact cleanup failure retains recovery lock and blocks the next publisher', async () => {
  const dir = await realFs.mkdtemp(path.join(os.tmpdir(), 'hex-9327-'));
  try {
    const files = [path.join(dir, 'hex.user.js'), path.join(dir, 'hex-release.user.js')];
    await realFs.writeFile(files[0], 'OLD1');
    await realFs.writeFile(files[1], 'OLD2');
    const injected = Object.assign(new Error('backup cleanup EIO'), { code:'EIO' });
    const io = {
      ...realFs,
      async unlink(file) {
        if (String(file).endsWith('.backup')) throw injected;
        return realFs.unlink(file);
      },
    };
    const entries = [
      { path:files[0], expected:Buffer.from('OLD1'), content:Buffer.from('NEW1') },
      { path:files[1], expected:Buffer.from('OLD2'), content:Buffer.from('NEW2') },
    ];
    await assert.rejects(
      () => publishUserscriptFiles(entries, { io, containmentRoot:dir }),
      (error) => error instanceof AggregateError
        && /userscript-publication-cleanup-failed/.test(error.message)
        && error.errors.some((item) => item === injected || /backup cleanup EIO/.test(item?.message || '')),
    );
    const lock = path.join(dir, '.userscript-publication.lock');
    assert.equal(await exists(lock), true);
    assert.ok((await realFs.readdir(dir)).some((name) => name.endsWith('.backup')));
    await assert.rejects(() => publishUserscriptFiles(entries, { containmentRoot:dir }), (error) => error?.code === 'EEXIST');
  } finally {
    await realFs.rm(dir, { recursive:true, force:true });
  }
});


test('#9327 successful publication does not treat consumed stage files as cleanup failures', async () => {
  const dir = await realFs.mkdtemp(path.join(os.tmpdir(), 'hex-9327-success-'));
  try {
    const files = [path.join(dir, 'hex.user.js'), path.join(dir, 'hex-release.user.js')];
    await realFs.writeFile(files[0], 'OLD1');
    await realFs.writeFile(files[1], 'OLD2');
    const entries = [
      { path:files[0], expected:Buffer.from('OLD1'), content:Buffer.from('NEW1') },
      { path:files[1], expected:Buffer.from('OLD2'), content:Buffer.from('NEW2') },
    ];
    await publishUserscriptFiles(entries, { containmentRoot:dir });
    assert.equal(await realFs.readFile(files[0], 'utf8'), 'NEW1');
    assert.equal(await realFs.readFile(files[1], 'utf8'), 'NEW2');
    assert.equal(await exists(path.join(dir, '.userscript-publication.lock')), false);
    assert.deepEqual((await realFs.readdir(dir)).sort(), ['hex-release.user.js', 'hex.user.js']);
  } finally {
    await realFs.rm(dir, { recursive:true, force:true });
  }
});

for (const suffix of ['.lock', '.stage']) {
  test(`B-R2-001/002 fstat failure cleans the owned ${suffix} only`, async () => {
    const dir = await realFs.mkdtemp(path.join(os.tmpdir(), 'hex-fstat-'));
    const files = ['loader','version'].map(name => path.join(dir,name));
    try {
      for (const file of files) await realFs.writeFile(file,'old');
      const io = {...realFs, async open(file, flags) {
        const handle = await realFs.open(file,flags);
        if (file.endsWith(suffix)) handle.stat = async () => { throw new Error('fstat failed'); };
        return handle;
      }};
      await assert.rejects(publishUserscriptFiles(files.map(file => ({
        path:file, expected:Buffer.from('old'), content:'new',
      })),{io}), /fstat failed/);
      assert.deepEqual((await realFs.readdir(dir)).sort(),['loader','version']);
      for (const file of files) assert.equal(await realFs.readFile(file,'utf8'),'old');
    } finally { await realFs.rm(dir,{recursive:true,force:true}); }
  });
}
