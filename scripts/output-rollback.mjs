import fs from 'node:fs';
import path from 'node:path';

// CLI-R8-002, CLI-R9-004. Keep a private snapshot across synchronous
// multi-output operations. A failed rollback leaves the backup for repair.
// This handles exceptions and non-zero child statuses, not process crashes.
export function withOutputRollback(root, name, outputs, publish) {
  const backup = path.join(root, `.tmp-${name}-rollback`);
  fs.mkdirSync(backup, {mode:0o700});
  const entries = [];
  let retain = false;
  try {
    for (const [index, file] of outputs.entries()) {
      const saved = path.join(backup, String(index));
      const prior = fs.lstatSync(file, {throwIfNoEntry:false});
      if (prior) {
        if (!prior.isFile() && !prior.isDirectory()) throw new Error(`Unexpected build output: ${file}`);
        fs.cpSync(file, saved, {recursive:true, verbatimSymlinks:true, preserveTimestamps:true});
      }
      entries.push({file,saved,prior});
    }
    let failure, result;
    try {
      result = publish();
      if (result === 0) return result;
      failure = new Error(`${name} exited with status ${result}`);
    } catch (error) { failure = error; }
    const errors = [failure];
    for (const {file,saved,prior} of entries.reverse()) {
      try {
        fs.rmSync(file, {force:true,recursive:true});
        if (prior) fs.renameSync(saved, file);
      } catch (error) { errors.push(error); }
    }
    if (errors.length > 1) {
      retain = true;
      throw new AggregateError(errors, `Rollback incomplete. Previous outputs retained in ${backup}`);
    }
    if (result !== undefined) return result;
    throw failure;
  } finally {
    if (!retain) fs.rmSync(backup, {recursive:true,force:true});
  }
}
