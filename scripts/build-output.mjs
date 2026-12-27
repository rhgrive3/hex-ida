import fs from 'node:fs';
import path from 'node:path';

// #10194 B-R7-003/B-R8-009: preserve the previous build if bundling or
// publication fails. All entries are siblings owned by one builder. A fixed
// backup directory prevents overlapping builds from deleting another's
// outputs and retains recoverable bytes on rollback failure.
// Regression: tests/ci/issue-10194-build-audit.test.mjs.
export async function replaceBuildOutputs(outputs, publish) {
  const parent = path.dirname(outputs[0]);
  const lock = path.join(parent, `.tmp-${path.basename(outputs[0])}-previous`);
  // Only the child spawned by runPrebuild can participate in its transaction.
  const nested = process.env.HEX_PREBUILD_LOCK === lock &&
    fs.existsSync(path.join(lock, `parent-${process.ppid}`));
  const backup = nested ? lock + '-child' : lock;
  fs.mkdirSync(backup, { mode: 0o700 });
  const moved = [];
  let keepBackup = false;
  try {
    for (const file of outputs) {
      if (path.dirname(file) !== parent) throw new Error('Build outputs must be siblings');
      const prior = fs.lstatSync(file, { throwIfNoEntry: false });
      const saved = path.join(backup, path.basename(file));
      if (prior) fs.renameSync(file, saved);
      moved.push({ file, saved, prior });
    }
    return await publish();
  } catch (error) {
    const errors = [error];
    for (const { file, saved, prior } of moved.reverse()) {
      try {
        fs.rmSync(file, { recursive: true, force: true });
        if (prior) fs.renameSync(saved, file);
      } catch (rollbackError) {
        keepBackup = true;
        errors.push(rollbackError);
      }
    }
    if (keepBackup) throw new AggregateError(errors, `Build rollback failed. Previous outputs retained in ${backup}`);
    throw error;
  } finally {
    if (!keepBackup) fs.rmSync(backup, { recursive: true, force: true });
  }
}
