import assert from 'node:assert/strict';
import fs from 'node:fs';

const plugins = fs.readFileSync(new URL('../js/plugins.js', import.meta.url), 'utf8');
const tools = fs.readFileSync(new URL('../js/tools-base.js', import.meta.url), 'utf8');
const sandbox = fs.readFileSync(new URL('../js/sandbox.js', import.meta.url), 'utf8');

assert.match(plugins, /async run\(id, out, options = \{\}\)/);
assert.match(plugins, /createApi\(this\.app, out, options\)/);
assert.match(plugins, /mode: 'plugin'[\s\S]*signal \}/);
assert.match(tools, /new Sheet\(t\('plugins\.title'\), \{\s*onClose: \(\) => runController\?\.abort\('plugin-sheet-closed'\)/);
const runStart = tools.indexOf('  function runPlugin(p) {');
const runEnd = tools.indexOf('\n  const body = el(\'div\');', runStart);
assert.ok(runStart >= 0 && runEnd > runStart, 'plugin runner scope must be present');
const pluginRun = tools.slice(runStart, runEnd);
assert.match(pluginRun, /plugin-run-replaced/);
assert.match(pluginRun, /const finishStatus = \(label\) => \{\s*terminal = true;/);
assert.match(pluginRun, /const print = \(line\) => \{ if \(!terminal && write\(line\)\) outputEntries\+\+; \};/);
assert.match(pluginRun, /app\.plugins\.run\(p\.id, print, \{ signal:controller\.signal \}\)/);
// Both parent and output sheets must still be present; a resolved or rejected
// callback from a superseded run may not change output or the status line.
assert.match(pluginRun, /const isCurrent = \(\) => \(\s*!controller\.signal\.aborted\s*&& runController === controller\s*&& s\.root\.isConnected\s*&& sheet\.root\.isConnected\s*\);/);
assert.match(pluginRun, /const write = \(line, isError = false\) => \{\s*if \(!isCurrent\(\)\) return false;/);
assert.match(pluginRun, /app\.plugins\.run\(p\.id, print, \{ signal:controller\.signal \}\)\.then\(\(res\) => \{\s*if \(!isCurrent\(\)\) return;/);
assert.match(pluginRun, /\}\)\.catch\(\(err\) => \{\s*if \(!isCurrent\(\)\) return;/);
assert.match(pluginRun, /if \(!controller\.signal\.aborted\) controller\.abort\('plugin-output-sheet-closed'\);/);
assert.match(sandbox, /export function runInSandbox\(\{[\s\S]*signal/);
assert.match(sandbox, /function onAbort\(\)[\s\S]*aborted: true/);
assert.match(sandbox, /signal\.addEventListener\('abort', onAbort, \{ once: true \}\)/);
assert.match(sandbox, /signal\.removeEventListener\('abort', onAbort\)/);

console.log('plugin sandbox cancellation wiring: PASS');

// A sandbox timeout carries a Japanese fallback message even on English pages.
assert.match(tools, /res\.timedOut \? t\('plugins\.runTimeout'\) : res\.error/);
