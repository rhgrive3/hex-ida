import assert from 'node:assert/strict';
import test from 'node:test';
import childProcess from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { syncBuiltinESMExports } from 'node:module';

import { decodeRiscv64InstructionWord, riscvInstructionLength } from '../../../js/targets/architecture/riscv64/instruction-word.js';
import { buildCorpus, loadCorpus } from '../../../tools/validation/phase8/build-corpus.mjs';

const DIRECT_RISCV_TRANSFERS = new Set(['jal', 'beq', 'bne', 'blt', 'bge', 'bltu', 'bgeu']);

function bytesOf(entry) {
  return Uint8Array.from(Buffer.from(entry.bytes, 'hex'));
}

test('frozen RISC-V corpus has relocation-resolved direct control transfers', () => {
  const corpus = loadCorpus();
  const failures = [];

  for (const entry of corpus.functions.filter((item) => item.architectureId === 'riscv64')) {
    const bytes = bytesOf(entry);
    for (let offset = 0; offset < bytes.length;) {
      const length = riscvInstructionLength(bytes[offset] | (bytes[offset + 1] << 8));
      assert.ok(length === 2 || length === 4, `${entry.id}: unsupported instruction length at +${offset}`);
      const fields = decodeRiscv64InstructionWord(bytes.subarray(offset, offset + length));
      if (fields?.supported && DIRECT_RISCV_TRANSFERS.has(fields.op) && fields.imm === 0n) {
        failures.push(`${entry.id}@+${offset}:${fields.op}`);
      }
      offset += length;
    }
  }

  assert.deepEqual(failures, [],
    'the Phase 8 source corpus contains no intentional self-loop; zero direct branch displacements here mean ET_REL relocation placeholders leaked into frozen product evidence');
});

test('#10194 corpus links through the exact executable identified for caching', (t) => {
  const original = process.env.LD_LLD;
  const originalPath = process.env.PATH;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'phase8-linker-'));
  t.after(() => {
    if (original === undefined) delete process.env.LD_LLD;
    else process.env.LD_LLD = original;
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const commands = [];
  // Stop at the link command. No host compiler or linker is required.
  t.mock.method(childProcess, 'spawnSync', (command, args) => {
    commands.push([command, args]);
    if (args.includes('-nostdlib')) throw new Error('reached final link');
    return { status: 0, stdout: 'phase8-test-tool' };
  });
  syncBuiltinESMExports();
  try {
    const build = (useCache) => buildCorpus({ clang: process.execPath, architectures: ['x86_64'], useCache });
    const checkLink = () => {
      for (const useCache of [true, false]) {
        assert.throws(() => build(useCache), /reached final link/);
        assert.ok(commands.at(-1)[1].includes(`--ld-path=${process.execPath}`));
      }
    };
    process.env.LD_LLD = process.execPath;
    checkLink();

    // A regular file with no execute bit must not shadow a later PATH hit.
    const name = path.basename(process.execPath);
    const shadow = path.join(dir, name);
    fs.writeFileSync(shadow, '', { mode: 0o600 });
    process.env.PATH = [dir, path.dirname(process.execPath)].join(path.delimiter);
    process.env.LD_LLD = name;
    if (process.platform !== 'win32') {
      checkLink();
      process.env.LD_LLD = shadow;
      assert.throws(() => build(false), /LD_LLD is unavailable/);
    }
    process.env.LD_LLD = dir;
    assert.throws(() => build(true), /LD_LLD is unavailable/);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});
