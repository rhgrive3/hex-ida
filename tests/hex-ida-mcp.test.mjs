import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { File as NodeBufferFile } from 'node:buffer';

import {
  createMcpServer,
  StdioFrameDecoder,
  encodeFrame,
  unwrapDecompileValue,
  INLINE_WORKER_BOOTSTRAP,
  TOOL_DEFINITIONS,
  MAX_FRAME_BYTES,
  MAX_BINARY_BYTES,
  MAX_SESSIONS,
} from '../scripts/hex-ida-mcp.mjs';
import { makeSampleFile } from '../js/sample.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MCP_SCRIPT = path.join(REPO_ROOT, 'scripts', 'hex-ida-mcp.mjs');

/**
 * Build a minimal valid 64-bit little-endian x86_64 ELF binary for non-ARM64 short-circuit tests.
 */
function buildMinimalElf64X86() {
  const buf = new Uint8Array(0x200);
  const dv = new DataView(buf.buffer);
  buf[0] = 0x7f; buf[1] = 0x45; buf[2] = 0x4c; buf[3] = 0x46;
  buf[4] = 2; // ELFCLASS64
  buf[5] = 1; // ELFDATA2LSB
  buf[6] = 1; // EV_CURRENT
  dv.setUint16(16, 2, true);            // e_type = ET_EXEC
  dv.setUint16(18, 62, true);           // e_machine = EM_X86_64
  dv.setUint32(20, 1, true);            // e_version = 1
  dv.setBigUint64(24, 0x401000n, true); // e_entry
  dv.setBigUint64(32, 64n, true);       // e_phoff
  dv.setBigUint64(40, 0n, true);        // e_shoff
  dv.setUint16(52, 64, true);           // e_ehsize
  dv.setUint16(54, 56, true);           // e_phentsize
  dv.setUint16(56, 1, true);            // e_phnum

  const ph = 64;
  dv.setUint32(ph + 0, 1, true);            // p_type = PT_LOAD
  dv.setUint32(ph + 4, 5, true);            // p_flags = PF_R | PF_X
  dv.setBigUint64(ph + 8, 0x100n, true);    // p_offset
  dv.setBigUint64(ph + 16, 0x401000n, true); // p_vaddr
  dv.setBigUint64(ph + 24, 0x401000n, true); // p_paddr
  dv.setBigUint64(ph + 32, 0x20n, true);    // p_filesz
  dv.setBigUint64(ph + 40, 0x20n, true);    // p_memsz
  dv.setBigUint64(ph + 48, 0x1000n, true);  // p_align

  buf[0x100] = 0xc3; // ret
  return buf;
}

async function createSampleBytes() {
  const hadGlobalFile = Object.prototype.hasOwnProperty.call(globalThis, 'File');
  const prevGlobalFile = globalThis.File;
  if (typeof globalThis.File !== 'function' && typeof NodeBufferFile === 'function') {
    globalThis.File = NodeBufferFile;
  }
  try {
    const sampleFile = makeSampleFile();
    return new Uint8Array(await sampleFile.arrayBuffer());
  } finally {
    if (hadGlobalFile) globalThis.File = prevGlobalFile;
    else delete globalThis.File;
  }
}

function parseToolResult(rpcResponse) {
  assert.ok(rpcResponse && rpcResponse.result, `Expected JSON-RPC result, got: ${JSON.stringify(rpcResponse)}`);
  const { content, isError } = rpcResponse.result;
  assert.ok(Array.isArray(content) && content.length > 0);
  const text = content[0].text;
  return { isError: Boolean(isError), text, json: isError ? null : JSON.parse(text) };
}

describe('Hex-IDA Local Stdio MCP Server (Track D)', () => {
  let tmpDir;
  let rootDir;
  let outsideDir;
  let samplePathA;
  let samplePathB;
  let elfPath;
  let outsideFilePath;
  let symlinkEscapePath;

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hex-ida-mcp-test-'));
    rootDir = path.join(tmpDir, 'workspace');
    outsideDir = path.join(tmpDir, 'outside');
    fs.mkdirSync(rootDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });

    const sampleBytes = await createSampleBytes();
    samplePathA = path.join(rootDir, 'sample-a.macho');
    samplePathB = path.join(rootDir, 'sample-b.macho');
    fs.writeFileSync(samplePathA, sampleBytes);
    fs.writeFileSync(samplePathB, sampleBytes);

    elfPath = path.join(rootDir, 'tiny-x86_64.elf');
    fs.writeFileSync(elfPath, buildMinimalElf64X86());

    outsideFilePath = path.join(outsideDir, 'secret.macho');
    fs.writeFileSync(outsideFilePath, sampleBytes);

    symlinkEscapePath = path.join(rootDir, 'escape-link.macho');
    fs.symlinkSync(outsideFilePath, symlinkEscapePath);
  });

  after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('exports expected constants, tool definitions, and CJS worker bootstrap', () => {
    assert.equal(MAX_FRAME_BYTES, 4 * 1024 * 1024);
    assert.equal(MAX_BINARY_BYTES, 128 * 1024 * 1024);
    assert.equal(MAX_SESSIONS, 2);
    const names = TOOL_DEFINITIONS.map((t) => t.name);
    assert.deepEqual(names, [
      'open_binary',
      'search_symbols',
      'get_class_tree',
      'decompile_function',
      'get_xrefs',
      'find_paths',
    ]);
    assert.match(INLINE_WORKER_BOOTSTRAP, /require\('node:worker_threads'\)/);
    assert.match(INLINE_WORKER_BOOTSTRAP, /globalThis\.location\s*=\s*entryUrl/);
    assert.match(INLINE_WORKER_BOOTSTRAP, /capstone\.js/);
    assert.match(INLINE_WORKER_BOOTSTRAP, /await import\(entryUrl\.href\)/);
  });

  it('unwraps decompile values including indented line object arrays', () => {
    assert.equal(unwrapDecompileValue('int f(void) { return 1; }'), 'int f(void) { return 1; }');
    assert.equal(unwrapDecompileValue({ code: 'void g(void) {}' }), 'void g(void) {}');
    assert.equal(
      unwrapDecompileValue({
        lines: [
          { indent: 0, text: 'int f(int x) {' },
          { indent: 1, text: 'return x + 1;' },
          { indent: 0, text: '}' },
        ],
      }),
      'int f(int x) {\n    return x + 1;\n}',
    );
  });

  it('skips and drains oversized >4 MiB Content-Length and NDJSON frames and resyncs cleanly', () => {
    const messages = [];
    const errors = [];
    const decoder = new StdioFrameDecoder({
      maxFrameBytes: 1024,
      onMessage: (m, mode) => messages.push({ m, mode }),
      onError: (e) => errors.push(e),
    });

    const oversizedLen = 2500;
    const header = Buffer.from(`Content-Length: ${oversizedLen}\r\n\r\n`, 'ascii');
    const garbage1 = Buffer.alloc(1000, 0x41);
    const garbage2 = Buffer.alloc(1500, 0x42);
    const validFrame = encodeFrame({ jsonrpc: '2.0', id: 7, method: 'ping' }, 'content-length');

    decoder.push(header);
    decoder.push(garbage1);
    decoder.push(Buffer.concat([garbage2, validFrame]));

    assert.equal(errors.length, 1);
    assert.equal(errors[0].code, -32600);
    assert.equal(messages.length, 1);
    assert.equal(messages[0].m.id, 7);
    assert.equal(messages[0].m.method, 'ping');

    const ndMessages = [];
    const ndErrors = [];
    const ndDecoder = new StdioFrameDecoder({
      maxFrameBytes: 128,
      onMessage: (m, mode) => ndMessages.push({ m, mode }),
      onError: (e) => ndErrors.push(e),
    });
    ndDecoder.push(Buffer.from(`{"big":"${'x'.repeat(200)}`, 'utf8'));
    ndDecoder.push(Buffer.from(`${'y'.repeat(100)}"}\n{"jsonrpc":"2.0","id":9,"method":"ping"}\n`, 'utf8'));

    assert.equal(ndErrors.length, 1);
    assert.equal(ndErrors[0].code, -32600);
    assert.equal(ndMessages.length, 1);
    assert.equal(ndMessages[0].m.id, 9);
    assert.equal(ndMessages[0].mode, 'ndjson');
  });

  it('enforces --root confinement, symlink escape rejection, size limit, and no-active-session error', async () => {
    const server = createMcpServer({ rootDir, maxBinaryBytes: 64 * 1024 });
    try {
      const noSession = parseToolResult(await server.handleJsonRpc({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'search_symbols', arguments: { query: 'main' } },
      }));
      assert.equal(noSession.isError, true);
      assert.match(noSession.text, /No binary is currently open/i);

      for (const protoTool of ['toString', 'constructor', 'valueOf', '__proto__']) {
        const res = parseToolResult(await server.handleJsonRpc({
          jsonrpc: '2.0',
          id: 99,
          method: 'tools/call',
          params: { name: protoTool, arguments: {} },
        }));
        assert.equal(res.isError, true, `prototype property ${protoTool} must be rejected as Unknown tool`);
        assert.match(res.text, /Unknown tool/i);
      }

      const traversal = parseToolResult(await server.handleJsonRpc({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'open_binary', arguments: { path: '../outside/secret.macho' } },
      }));
      assert.equal(traversal.isError, true);
      assert.match(traversal.text, /Access denied/i);

      const symlinkEscape = parseToolResult(await server.handleJsonRpc({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'open_binary', arguments: { path: symlinkEscapePath } },
      }));
      assert.equal(symlinkEscape.isError, true);
      assert.match(symlinkEscape.text, /Access denied/i);

      const tinyLimitServer = createMcpServer({ rootDir, maxBinaryBytes: 1024 });
      try {
        const tooBig = parseToolResult(await tinyLimitServer.handleJsonRpc({
          jsonrpc: '2.0',
          id: 4,
          method: 'tools/call',
          params: { name: 'open_binary', arguments: { path: samplePathA } },
        }));
        assert.equal(tooBig.isError, true);
        assert.match(tooBig.text, /exceeds maximum size limit/i);
      } finally {
        await tinyLimitServer.close();
      }
    } finally {
      await server.close();
    }
  });

  it('short-circuits decompile_function on non-ARM64 binaries without spawning workers', async () => {
    const server = createMcpServer({ rootDir });
    try {
      const opened = parseToolResult(await server.handleJsonRpc({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'open_binary', arguments: { path: elfPath } },
      }));
      assert.equal(opened.isError, false);
      assert.equal(opened.json.format, 'elf');
      assert.equal(opened.json.arch, 'x86_64');

      const dec = parseToolResult(await server.handleJsonRpc({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'decompile_function', arguments: { address: '0x401000' } },
      }));
      assert.equal(dec.isError, true);
      assert.match(dec.text, /ARM64/i);
      assert.equal(server.getLiveWorkerCount(), 0, 'must not spawn any worker for non-ARM64 binary');
    } finally {
      await server.close();
    }
  });

  it('runs all 6 tools end-to-end on a real ARM64 Mach-O binary including Wave 5 IDA-style decompilation', async () => {
    const server = createMcpServer({ rootDir });
    try {
      // 1. open_binary
      const opened = parseToolResult(await server.handleJsonRpc({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'open_binary', arguments: { path: samplePathA } },
      }));
      assert.equal(opened.isError, false);
      assert.equal(opened.json.format, 'macho');
      assert.equal(opened.json.arch, 'arm64');
      assert.equal(opened.json.bits, 64);
      assert.ok(opened.json.functionCount >= 3, `expected >=3 functions, got ${opened.json.functionCount}`);
      assert.ok(opened.json.symbolCount >= 3);
      assert.ok(opened.json.stringCount >= 1);
      assert.ok(opened.json.callgraphEdges >= 1);

      // 2. search_symbols (omitting path -> active session)
      const searched = parseToolResult(await server.handleJsonRpc({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'search_symbols', arguments: { query: 'main', kind: 'function' } },
      }));
      assert.equal(searched.isError, false);
      assert.ok(searched.json.matches.length >= 1, 'expected to find main function');
      const mainFn = searched.json.matches[0];
      assert.match(mainFn.address, /^0x[0-9a-f]+$/);

      // 3. get_class_tree
      const tree = parseToolResult(await server.handleJsonRpc({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'get_class_tree', arguments: { hideSdk: true, hideNoise: false } },
      }));
      assert.equal(tree.isError, false);
      assert.equal(tree.json.rootId, 'root');
      assert.ok(Array.isArray(tree.json.nodes));

      // 4. get_xrefs on main -> has outgoing callees
      const xrefs = parseToolResult(await server.handleJsonRpc({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'get_xrefs', arguments: { address: mainFn.address, direction: 'both' } },
      }));
      assert.equal(xrefs.isError, false);
      assert.ok(xrefs.json.from.length >= 1, 'expected main to have at least one callee');
      const callee = xrefs.json.from[0];

      // 5. find_paths from main to callee
      const paths = parseToolResult(await server.handleJsonRpc({
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: { name: 'find_paths', arguments: { from: mainFn.address, to: callee.address, maxDepth: 4 } },
      }));
      assert.equal(paths.isError, false);
      assert.equal(paths.json.found, true);
      assert.ok(paths.json.paths.length >= 1);
      assert.equal(paths.json.paths[0][0].address, mainFn.address);
      assert.equal(paths.json.paths[0][paths.json.paths[0].length - 1].address, callee.address);

      // 6. decompile_function (Wave 5 IDA-style + maxLines truncation)
      const dec = parseToolResult(await server.handleJsonRpc({
        jsonrpc: '2.0',
        id: 6,
        method: 'tools/call',
        params: { name: 'decompile_function', arguments: { address: callee.address, style: 'ida', maxLines: 200 } },
      }));
      assert.equal(dec.isError, false, `decompile failed: ${dec.text}`);
      assert.equal(dec.json.style, 'ida');
      assert.ok(typeof dec.json.code === 'string' && dec.json.code.includes('{') && dec.json.code.includes('}'));

      const decTrunc = parseToolResult(await server.handleJsonRpc({
        jsonrpc: '2.0',
        id: 7,
        method: 'tools/call',
        params: { name: 'decompile_function', arguments: { address: callee.address, style: 'raw', maxLines: 2 } },
      }));
      assert.equal(decTrunc.isError, false);
      assert.equal(decTrunc.json.style, 'raw');
      assert.equal(decTrunc.json.returnedLines, 2);
      assert.equal(decTrunc.json.truncated, true);
    } finally {
      await server.close();
      assert.equal(server.getLiveWorkerCount(), 0, 'all workers must terminate cleanly on close()');
    }
  });

  it('enforces simple-path cycle avoidance and maxExpandedNodes budget in find_paths', async () => {
    const server = createMcpServer({ rootDir });
    try {
      await server.handleJsonRpc({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'open_binary', arguments: { path: samplePathA } },
      });
      const session = server.getSession(fs.realpathSync(samplePathA));
      // Inject a cyclic synthetic subgraph to verify cycle rejection & expansion cap
      session.calleesByAddr.set(0x9000n, new Set([0x9004n, 0x9008n]));
      session.calleesByAddr.set(0x9004n, new Set([0x9000n, 0x9008n, 0x900cn]));
      session.calleesByAddr.set(0x9008n, new Set([0x9000n, 0x9004n, 0x900cn]));

      const cyclic = parseToolResult(await server.handleJsonRpc({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'find_paths', arguments: { from: '0x9000', to: '0x900c', maxDepth: 6, maxPaths: 5 } },
      }));
      assert.equal(cyclic.isError, false);
      assert.equal(cyclic.json.found, true);
      for (const p of cyclic.json.paths) {
        const addrs = p.map((n) => n.address);
        assert.equal(new Set(addrs).size, addrs.length, 'every path must be a simple path without repeated nodes');
      }

      const capped = parseToolResult(await server.handleJsonRpc({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'find_paths', arguments: { from: '0x9000', to: '0xdead', maxDepth: 6, maxExpandedNodes: 2 } },
      }));
      assert.equal(capped.isError, false);
      assert.equal(capped.json.found, false);
      assert.equal(capped.json.expandedNodes, 2);
      assert.equal(capped.json.budgetExhausted, true);
    } finally {
      await server.close();
    }
  });

  it('evicts oldest binary at LRU limit (2) while keeping the surviving binary worker alive', async () => {
    const server = createMcpServer({ rootDir, maxSessions: 2 });
    try {
      const openA = parseToolResult(await server.handleJsonRpc({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'open_binary', arguments: { path: samplePathA } },
      }));
      assert.equal(openA.isError, false);
      const searchA = parseToolResult(await server.handleJsonRpc({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'search_symbols', arguments: { query: 'add', kind: 'function', path: samplePathA } },
      }));
      assert.ok(searchA.json.matches.length >= 1, 'expected to find _add function');
      const targetAddr = searchA.json.matches[0].address;

      const decA = parseToolResult(await server.handleJsonRpc({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'decompile_function', arguments: { path: samplePathA, address: targetAddr } },
      }));
      assert.equal(decA.isError, false, `decompile A failed: ${decA.text}`);
      assert.ok(server.getLiveWorkerCount() >= 1);

      const openB = parseToolResult(await server.handleJsonRpc({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'open_binary', arguments: { path: samplePathB } },
      }));
      assert.equal(openB.isError, false);
      const decB1 = parseToolResult(await server.handleJsonRpc({
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: { name: 'decompile_function', arguments: { path: samplePathB, address: targetAddr } },
      }));
      assert.equal(decB1.isError, false, `decompile B1 failed: ${decB1.text}`);

      // Open C (ELF) -> evicts A (LRU), must keep B's worker alive!
      const openC = parseToolResult(await server.handleJsonRpc({
        jsonrpc: '2.0',
        id: 6,
        method: 'tools/call',
        params: { name: 'open_binary', arguments: { path: elfPath } },
      }));
      assert.equal(openC.isError, false);
      assert.equal(server.getSessionKeys().length, 2);
      assert.ok(!server.getSessionKeys().includes(fs.realpathSync(samplePathA)), 'session A must be evicted');
      assert.ok(server.getSessionKeys().includes(fs.realpathSync(samplePathB)), 'session B must survive');
      assert.ok(server.getLiveWorkerCount() >= 1, 'session B worker must remain alive after evicting session A');

      const decB2 = parseToolResult(await server.handleJsonRpc({
        jsonrpc: '2.0',
        id: 7,
        method: 'tools/call',
        params: { name: 'decompile_function', arguments: { path: samplePathB, address: targetAddr } },
      }));
      assert.equal(decB2.isError, false, `surviving session B decompile failed: ${decB2.text}`);

      // Re-opening sampleB with same (null) arch hits cache, while explicit arch bypasses cache
      const openBCache = parseToolResult(await server.handleJsonRpc({
        jsonrpc: '2.0',
        id: 8,
        method: 'tools/call',
        params: { name: 'open_binary', arguments: { path: samplePathB } },
      }));
      assert.equal(openBCache.json.cached, true);
      const openBArch = parseToolResult(await server.handleJsonRpc({
        jsonrpc: '2.0',
        id: 9,
        method: 'tools/call',
        params: { name: 'open_binary', arguments: { path: samplePathB, arch: 'arm64' } },
      }));
      assert.equal(openBArch.isError, false);
      assert.equal(openBArch.json.cached, false);
    } finally {
      await server.close();
      assert.equal(server.getLiveWorkerCount(), 0);
    }
  });

  it('serves pure JSON-RPC over stdio child process and exits cleanly without hanging', async () => {
    const child = spawn(process.execPath, [MCP_SCRIPT, '--root', rootDir], {
      cwd: REPO_ROOT,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const received = [];
    const decodeErrors = [];
    const outDecoder = new StdioFrameDecoder({
      onMessage: (msg) => received.push(msg),
      onError: (err) => decodeErrors.push(err),
    });
    child.stdout.on('data', (chunk) => outDecoder.push(chunk));

    const waitForCount = (count, timeoutMs = 15_000) => new Promise((resolve, reject) => {
      const start = Date.now();
      const poll = () => {
        if (received.length >= count) return resolve();
        if (Date.now() - start > timeoutMs) {
          return reject(new Error(`Timed out waiting for ${count} responses (got ${received.length})`));
        }
        setTimeout(poll, 20);
      };
      poll();
    });

    child.stdin.write(encodeFrame({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '0.1' } },
    }));
    child.stdin.write(encodeFrame({ jsonrpc: '2.0', method: 'notifications/initialized' }));
    child.stdin.write(encodeFrame({ jsonrpc: '2.0', id: 2, method: 'tools/list' }));
    child.stdin.write(encodeFrame({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'open_binary', arguments: { path: samplePathA } },
    }));

    await waitForCount(3);

    assert.equal(decodeErrors.length, 0, `stdout was contaminated: ${JSON.stringify(decodeErrors)}`);
    assert.equal(received[0].id, 1);
    assert.equal(received[0].result.serverInfo.name, 'hex-ida-mcp');
    assert.equal(received[1].id, 2);
    assert.equal(received[1].result.tools.length, 6);
    assert.equal(received[2].id, 3);
    const openRes = parseToolResult(received[2]);
    assert.equal(openRes.isError, false);
    assert.equal(openRes.json.arch, 'arm64');

    const exitCode = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        reject(new Error('MCP server hung on stdin EOF'));
      }, 5000);
      child.once('exit', (code) => {
        clearTimeout(timer);
        resolve(code);
      });
      child.stdin.end();
    });
    assert.equal(exitCode, 0);
  });
});
