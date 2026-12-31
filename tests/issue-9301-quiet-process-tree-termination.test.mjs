import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { runQuietCommand } from '../scripts/run-quiet-command.mjs';

class MockLog extends EventEmitter {
  write() { return true; }
  end() { queueMicrotask(() => this.emit('close')); }
}
function sink() { return { write() {} }; }
function alive(pid) {
  try {
    process.kill(pid, 0);
    if (process.platform === 'linux') {
      try {
        const status = fs.readFileSync(`/proc/${pid}/status`, 'utf8');
        if (/^State:\s*Z\b/m.test(status)) return false;
      } catch {}
    }
    return true;
  } catch (error) { return error?.code !== 'ESRCH'; }
}
async function waitUntil(predicate, timeoutMs = 2000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('condition did not become true before timeout');
}

test('#9301 sink failure terminates the owned POSIX process group, including a TERM-ignoring descendant', { skip: process.platform === 'win32' }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hex-9301-'));
  const pidFile = path.join(root, 'grandchild.pid');
  let log;
  let leader;
  let grandchildPid = null;
  try {
    const grandchildCode = `
      const fs = require('node:fs');
      fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
      process.on('SIGTERM', () => {});
      setInterval(() => {}, 1000);
    `;
    const leaderCode = `
      require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(grandchildCode)}], { stdio:'ignore' });
      setInterval(() => {}, 1000);
    `;
    const promise = runQuietCommand({
      label:'issue-9301', command:process.execPath, args:['-e', leaderCode],
      spawnImpl(command, args, options) { leader = spawn(command, args, options); return leader; },
      createLogStream() { log = new MockLog(); return log; },
      stdout:sink(), stderr:sink(), tempRoot:root,
      terminationGraceMs:40, forceSettleMs:500,
    });
    await waitUntil(() => fs.existsSync(pidFile));
    grandchildPid = Number(fs.readFileSync(pidFile, 'utf8'));
    assert.ok(Number.isInteger(grandchildPid) && grandchildPid > 0);
    assert.equal(alive(leader.pid), true);
    assert.equal(alive(grandchildPid), true);

    const sinkError = Object.assign(new Error('EIO: injected sink failure'), { code:'EIO' });
    log.emit('error', sinkError);
    await assert.rejects(() => promise, (error) => error === sinkError);
    await waitUntil(() => !alive(grandchildPid), 1500);
    assert.equal(alive(leader.pid), false);
    assert.equal(alive(grandchildPid), false);
  } finally {
    try { if (leader?.pid && alive(leader.pid)) process.kill(-leader.pid, 'SIGKILL'); } catch {}
    try { if (grandchildPid && alive(grandchildPid)) process.kill(grandchildPid, 'SIGKILL'); } catch {}
    fs.rmSync(root, { recursive:true, force:true });
  }
});

for (const mode of ['quiet', 'verbose']) {
  test(`CLI-01 parent interruption drains the ${mode} command tree`, {skip:process.platform === 'win32'}, async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(),'hex-interrupt-'));
    const pidFile = path.join(dir,'pid');
    const runner = spawn(process.execPath, ['scripts/run-quiet-command.mjs','--',process.execPath,'-e',
      `process.on("SIGTERM",()=>{});require("node:fs").writeFileSync(process.argv[1],String(process.pid));setInterval(()=>{},1000)`,pidFile],
      {env:{...process.env,HEX_TEST_OUTPUT:mode,TMPDIR:dir},stdio:'ignore'});
    const exit = new Promise(resolve => runner.once('exit', resolve));
    let pid;
    try {
      await waitUntil(() => fs.existsSync(pidFile) && fs.statSync(pidFile).size > 0, 5000);
      pid = Number(fs.readFileSync(pidFile));
      runner.kill('SIGINT');
      assert.equal(await exit,130);
      await waitUntil(() => !alive(pid));
    } finally {
      if (pid && alive(pid)) process.kill(pid,'SIGKILL');
      if (runner.exitCode == null) runner.kill('SIGKILL');
      fs.rmSync(dir,{recursive:true,force:true});
    }
  });
}

for (const mode of ['quiet', 'verbose']) {
  test(`CLI-01 graceful child cleanup cannot pass a cancelled ${mode} command`,
    { skip:process.platform === 'win32' }, async () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hex-interrupt-clean-'));
      const ready = path.join(root, 'ready');
      const stop = new AbortController();
      const output = [];
      const capture = { write(chunk) { output.push(String(chunk)); } };
      let child;
      try {
        const result = runQuietCommand({
          label:'graceful-interrupt', command:process.execPath,
          args:['-e', 'process.on("SIGTERM",()=>process.exit(0));require("node:fs").writeFileSync(process.argv[1],"ready");setInterval(()=>{},1000)', ready],
          spawnImpl(...args) { child = spawn(...args); return child; },
          env:{...process.env, HEX_TEST_OUTPUT:mode}, tempRoot:root,
          stdout:capture, stderr:capture, signal:stop.signal,
        });
        await waitUntil(() => fs.existsSync(ready), 5000);
        stop.abort('SIGINT');
        const outcome = await result;
        assert.equal(outcome.ok, false);
        assert.equal(outcome.status, null);
        assert.equal(outcome.signal, 'SIGINT');
        assert.doesNotMatch(output.join(''), /: PASS/);
        if (mode === 'quiet') assert.match(output.join(''), /cancelled/);
      } finally {
        if (child?.pid && alive(child.pid)) process.kill(child.pid, 'SIGKILL');
        fs.rmSync(root, { recursive:true, force:true });
      }
    });
}

test('CLI-01 abort during child creation does not wait for ordinary completion', async () => {
  const aborter = new AbortController();
  const child = new EventEmitter();
  let signalSent = null;
  child.kill = signal => {
    signalSent = signal;
    queueMicrotask(() => child.emit('close', null, signal));
    return true;
  };
  const result = await runQuietCommand({
    label:'abort-before-listener', command:'unused', signal:aborter.signal,
    env:{HEX_TEST_OUTPUT:'verbose'},
    spawnImpl() {
      // No process was actually launched. The fallback close bounds this
      // fixture even if the abort event is missed by the runner.
      aborter.abort('SIGINT');
      setImmediate(() => child.emit('close', 0, null));
      return child;
    },
  });
  assert.equal(signalSent, 'SIGTERM');
  assert.equal(result.ok, false);
  assert.equal(result.status, null);
  assert.equal(result.signal, 'SIGTERM', 'a real nonzero/signal child outcome is preserved');
});

test('CLI-01 cancellation during the final log close cannot publish PASS', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hex-final-close-'));
  const aborter = new AbortController();
  const log = new MockLog();
  log.end = () => setImmediate(() => { aborter.abort('SIGTERM'); log.emit('close'); });
  try {
    const out = [];
    const result = await runQuietCommand({
      label:'interrupt-close', command:process.execPath, args:['-e','process.exit(0)'],
      signal:aborter.signal, tempRoot:dir, env:{...process.env,HEX_TEST_OUTPUT:'quiet'},
      createLogStream:() => log, stdout:{write(s){out.push(s);}}, stderr:sink(),
    });
    assert.equal(result.ok, false);
    assert.equal(result.status, null);
    assert.equal(result.signal, 'SIGTERM');
    assert.doesNotMatch(out.join(''), /PASS/);
  } finally { fs.rmSync(dir, {recursive:true,force:true}); }
});
