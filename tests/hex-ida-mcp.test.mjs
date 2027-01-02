import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { gunzipSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { fileURLToPath } from 'node:url';
import { File as NodeBufferFile } from 'node:buffer';

import {
  createMcpServer,
  buildArm64DirectCallgraph,
  collectPartialCallSites,
  StdioFrameDecoder,
  encodeFrame,
  unwrapDecompileValue,
  mcpIdaDisplayApplied,
  projectMcpEntryName,
  projectMcpDirectCallNames,
  INLINE_WORKER_BOOTSTRAP,
  McpNodeWorker,
  TOOL_DEFINITIONS,
  MAX_FRAME_BYTES,
  MAX_BINARY_BYTES,
  MAX_SESSIONS,
} from '../scripts/hex-ida-mcp.mjs';
import { makeSampleFile } from '../js/sample.js';
import { makeElf64Fixture } from './universal-binary.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MCP_SCRIPT = path.join(REPO_ROOT, 'scripts', 'hex-ida-mcp.mjs');
const AARCH64_ELF_FIXTURE_MANIFEST = JSON.parse(fs.readFileSync(
  new URL('./fixtures/mcp-aarch64-elf-manifest.json', import.meta.url), 'utf8',
));

function decodeAarch64ElfFixture(name, packed) {
  assert.equal(AARCH64_ELF_FIXTURE_MANIFEST.schema, 1);
  const pin = AARCH64_ELF_FIXTURE_MANIFEST.fixtures[name];
  assert.ok(pin, `Missing pin for embedded AArch64 ELF fixture ${name}`);
  const bytes = gunzipSync(Buffer.from(packed, 'base64'), { maxOutputLength: pin.size });
  assert.equal(bytes.length, pin.size, `AArch64 ELF fixture ${name} size mismatch`);
  assert.equal(
    createHash('sha256').update(bytes).digest('hex'),
    pin.sha256,
    `AArch64 ELF fixture ${name} SHA-256 mismatch`,
  );
  return bytes;
}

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

// Linked freestanding AArch64 Clang 19 -O2 inputs (ld.lld -shared,
// -pie --no-dynamic-linker, and -static; executable entry short_name).
// The shared input leaves printf as a real import; the two executables have
// a local printf with the same name. No compiler is needed to run the test.
// These are the relevant C bodies; my_puts and the local printf just return *p.
// unsigned short_name(void) { return my_puts("nine"); }
// const char *name_of(int n) { return n == 9 ? "nine" : "many"; }
// unsigned short_print(int n) { return printf("greeting: %d\n", n); }
// const char *direct_name(void) { return "nine"; }
// static const volatile unsigned char raw_bytes[] = {1, 0, 7, 81};
// unsigned data_read(int i) { return raw_bytes[i & 3]; }
const LINKED_AARCH64_ELFS = {
  shared: [
    'H4sIAAAAAAACA61WT2wUVRj/5s+2S0vqAtUWbOyYFCwUx5YeaBs0a12rmGJSD01oYobZnenuhN2ZYXYKLJDQkJDgrUsIichBPakn',
    'DxITOLgxHOBGTPBujDcPcLCNCbC8N/O9nZ3nDoXgl935zfu973v/v9+88x/Oz4mCAMwk+BmiEkCWYbqdm4I0eWagD7pIWW7347Ah',
    'xJE1I2Bckt2W4gg4KvpMxeqFGF5H7+vw3zg61mPY6TFZjOGP6P11b+e4TCpkMykphgp6K1x/4nP2x5Cty2d/+Yb8AuNke7VA4rrg',
    '/zM6n0wHnva3Hbpb670V+a3I30N+CPl+5P9GnrX5FvKPuHYmkU/LQiue2rvID8lxfwHXmv53URTDkZPdkbMgKJS/8tvqnqX6KSH7',
    '5Z31bPGHr5auHf71xv4/U+m2dafWjdiFZ0xKmD/b39b5rZYcz9dsvWICfWjOMlKuZ9k+BM9lMCzPLKCbofu65pm6Eb65vodNjeK5',
    'EmWI5WFFt2tQ9EzTt+zijLLb6AHbsk3i070wrEj3V5sb7gBZrkvN5lr6m7768AicoPzdJxuuIly61pC03/+QYN8qqYef+uqvEV9a',
    '33i84dK6tJy9TMtfPN7IKFZpinK0DKRM30lGT1N8cPaX7zMCrG27PPtv5kJ/XRGHAz/2D+qukrpvw7oBHP+aFK0btcGW3sTzqr/D',
    'XrQH9nLxmJaQw4Z6sDyH+M+TphPoD8azPXskvlg+jOO5g3nLPm56M0rOzFu6rczP55SJaXVCPQjIFMq6XVROml7VcmysU0Ynx/IT',
    'e5/RfqiHD5s8n8bVYPnGrDeI6YKGFJ/Xq7hqt7jDO4h8g+Nfj2VTZG8kjGcvjmdUjo9nf0I7M0FORv4s384Fe7qlpWvM3knQl9kE',
    'ffkkQV8WE/Tr8wTdsRJ0p5qgO6AaNbtaq4BatFfUkl4tAT4pT9JZ9cyyrrpln7w5NMlB9c3TpBRQxEmvWIXAy3M0VzcMktekMccP',
    'HQpOpWIS7VBJH76eJ1girYZvIYJZsXy1ACOnwdNPafmab1ZhxMBflRzTt0kvoQMlIo2q1DR3xa++hFZpuaOfvn/k8Acv/50R8CyL',
    'XJ4zbEB0voW288Pyfwv5rzebDgtjec7wEKfbaa7/HaghIqcLDD/m4mUOd6KGiZwOMZxL+H4wexPbmuV0kuEgt078/Mew7gCWv5Pi',
    'OLRJ/5Ntd5z4fSoslzl//s42zcUznRxHx3HOn8/J9zCWyVJ034nfj2Ru/1g7HyEXfUdExLD8oOfZ819Ejv8OsXilox5HpmE8P8/x',
    'VDS/Tv0zLLWf/TZzMf4OOr6C2sPvv5twT5nCD+iFTfb/TEL8TYy/uEn8U9Wf22lADAAA',
  ].join(''),
  pie: [
    'H4sIAAAAAAACA61Vz08TQRR+u1tkoVQahYBK7JpAAmLWolELB4IRQRM0YDzAqW67S7tKd+t2UXoSEw8cwRMx/AFy4OyVI3rzoGcg',
    'yN2DNkagznTfwO5ARRNe2vl2vnnfzJsfb+bV3ZEhURCAmQQfgNauiB43gPzoqX0XwiWglpQRCAOlQz4/HueEIMrIC6irZl1iED2F',
    'V9ZU4vNYFifDJfRegsM6Gusa6tZEMYDz6J2IBHXiP+oYsvk9+ubqof8Yj+3AGNGdgpMzwfc/X6Vt33KaVYSMYxiuaWX6lA69HizT',
    'MohT7RhpjinSl9lyKdoC0DRXLs/LN+SFWDs8p/zHvVJUEeberUrJrxsSXJ4l7XBPXjhNfGn76m4pStvk0MBbWjd3S3HFzCYoR+vr',
    'O6U4/SYnp5diWZI+r9fCymajsLLVIq5sx8LLWy31y5uNdcsbw/BrOyatUF/it0D9f5fLtn8Lmrm5sjVdwwmHsd6KWIPYgPtVD8F9',
    '+bHn9b+OBDu7O0KVhR8xrWeG06cMGilTs5SRkUGlp1ftUW8BMukpzcooLwynYNoWtimd17tTPV3H7GcIvpd5XsZZsjxgFq5oaqBD',
    'DMbdjLNWxGA/rch3cPyFSll3KJ6LVeLpwHjmuXg6q/Rzk+aaeOC/n0fILyIfR36mkpy1+/nErJv8z/jWoQH5fuQTyLchP4T8Y+Sj',
    'yE8gr3P9GMjnkW9C3kb+DecPql60CsUcqBlrWs1qhSxgSXnXAdWxdc3VQHWNGbfCajkzTWhjyrGTeU3XSS6CmrZzOcMiDqQvV0sR',
    'zBK19+UhGDnTVdPQPgOO9jKZKrpGAdp1/BXIcfQaaSVrO26SDGRArpjMT7sFoJWkPYlNecckY1XKSdBNx0ijOw016Ria7n3lyQSS',
    'gxMPbz+4f+fk7qsw3rv+fGXI8jWEvjKXx/Rk/SR3AdOzfGXYxuW1zI1/Fu8CkctvhlFOH+LwXOUNPdCz+4ShcMR8/XYJuWtYj4hB',
    'bDtG3+V764LvI/8uBuNmdhW1EvDvVvCdC3Hrx9YlgRzTj0siold/3/D3+IeRi3M80/dXmT/DUd/a+21RCp4jGkbkiPMz7ovdb0/w',
    'gXh6zPqnqug/of71Mfo/BwwCtpAJAAA=',
  ].join(''),
  static: [
    'H4sIAAAAAAACA62UQWwSQRRA/7C00NZIY2poYiPThCa1TTalTZQ2xHCo1QOXevNEFnYKG90Fl1HhJN7qTUxPpgePciDx5rVHPXrQ',
    'eGyb2rsnoknFGfYvsFuwMfGHnT///f9n/+x85vmdzFaAEHAlAB9AWiky37XTyKvBXohgSQiKMQRjMC7s4EBcGqhHHyJ3dRg1wby+',
    'UI9OYUmpXmmkN455/PMevY/R++DN2/7O9XH4dzE1qwYFmzFuWIUNuqBPgmVYTKwa2o5R5Uu90y5HAWZ2O51X4RfBRiwOjyX/9Ltd',
    'pmT3zYGS/XqkwFJd+GEv2LgsYqX/4Kxdlr5wMP1a2i/P2tPUKCYlkzYIW87Fl1yXuqMonw9D0DqOkNZJNNA6jU01T6KTzePIRPPo',
    'Lvw8jSktGSviGt28jGE9ZPYG3WQ5Q7NoJrNJE+tqQr0FSPKPNKtAnzK7YpQs9NHFteVc4sZfvodzbj86fh7G7nHPwZWpbg6BJHHO',
    '1T3zq7jaGqGe+FnkSR+/1h2Vc/VcH1HPAtbz1lfP4oh1bsroQD/e7dP7yN8hX0G+LJ4rA/u9hPw28nvI55BvIdeRTyN/gJz71mHI',
    '68hnkJeQ7/niQbVLusY1UDmrclDzJdNklphUaibXckIXK9x2Zo4GZhpczUO8Crb2LJurcVaBuI6/imgfxymNYsnmWUszGZi1bPkJ',
    'r4A0sqUddJVtQ7yrO+6Abtgsj+GypKzNNN2ZlbkN/0cIPqvurYH9QvFemBsSPygTyNw7oX+P+O8P8PStKxHMX/Hxb6TfB8PeTwb6',
    'PDBkX7MI32PgOJ5x2PP/cG5JZUj+R4SrF+x/aUT+L4TVC/L/AO7LMDs4BgAA',
  ].join(''),
};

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
  let armElfPath;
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

    armElfPath = path.join(rootDir, 'sized-arm64.elf');
    const armElf = makeElf64Fixture();
    const arm = new DataView(armElf.buffer);
    arm.setUint16(18, 183, true); // EM_AARCH64
    arm.setUint32(0x100, 0x91000400, true); // add x0, x0, #1
    arm.setUint32(0x104, 0xd503201f, true); // nop
    arm.setUint32(0x108, 0xd65f03c0, true); // ret
    arm.setUint32(0x10c, 0xd503201f, true); // executable padding outside the sized symbol
    arm.setBigUint64(0x1a0, 12n, true); // myfunc st_size
    fs.writeFileSync(armElfPath, armElf);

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

  it('distinguishes proven ELF interiors from exact function starts and executable padding', async () => {
    const server = createMcpServer({ rootDir });
    let id = 0;
    const call = async (name, args) => parseToolResult(await server.handleJsonRpc({
      jsonrpc: '2.0', id: ++id, method: 'tools/call', params: { name, arguments: args },
    }));
    try {
      const opened = await call('open_binary', { path: armElfPath });
      assert.equal(opened.isError, false);
      const entry = await call('decompile_function', { address: '0x401000' });
      assert.equal(entry.isError, false, entry.text);
      assert.match(entry.json.code, /myfunc[ (]/);

      const inside = await call('decompile_function', { address: '0x401004' });
      assert.equal(inside.isError, true);
      assert.match(inside.text, /0x401004 is inside myfunc \(0x401000\)/);
      const padding = await call('decompile_function', { address: '0x40100c' });
      assert.equal(padding.isError, true);
      assert.match(padding.text, /No function starts at 0x40100c/);
      assert.doesNotMatch(padding.text, /inside myfunc/);
      assert.equal(opened.json.classCount, 0, 'generic component folders are not recovered classes');
    } finally {
      await server.close();
    }
  });

  for (const [variant, packed] of Object.entries(LINKED_AARCH64_ELFS)) {
    it(`shows exact ELF string addresses in IDA without replay arrays (${variant})`, async () => {
      const pathToELF = path.join(rootDir, `strings-${variant}.elf`);
      fs.writeFileSync(pathToELF, decodeAarch64ElfFixture(variant, packed));
      const server = createMcpServer({ rootDir });
      try {
        let id = 0;
        const call = async (name, args) => {
          const result = parseToolResult(await server.handleJsonRpc({
            jsonrpc:'2.0', id:++id, method:'tools/call',
            params:{ name, arguments:args },
          }));
          assert.equal(result.isError, false, result.text);
          return result.json;
        };
        const info = await call('open_binary', { path:pathToELF });
        assert.equal(info.arch, 'arm64');
        assert.equal(info.format, 'elf');
        const findString = async (query) => {
          const { matches } = await call('search_symbols', { query, kind:'string' });
          const hit = matches.find(x => x.text === query && x.section === '.rodata');
          assert.ok(hit, query);
          return hit.address;
        };
        const nine = await findString('nine');
        const many = await findString('many');
        const format = await findString('greeting: %d');
        const dec = async (name, style) => (await call('decompile_function', { name, style })).code;
        const shortName = await dec('short_name', 'ida');
        // An untyped user callee keeps its actual pointer; only the annotation says text.
        assert.match(shortName, new RegExp(`my_puts\\(\\(void \\*\\)${nine}\\); // ${nine}: "nine"`));
        const choose = await dec('name_of', 'ida');
        assert.ok(choose.includes(`? (void *)${nine} : (void *)${many}`), choose);
        assert.ok(choose.includes(`${nine}: "nine"; ${many}: "many"`), choose);
        const direct = await dec('direct_name', 'ida');
        assert.ok(direct.includes(`return (void *)${nine}; // ${nine}: "nine"`), direct);
        const printf = await dec('short_print', 'ida');
        if (variant === 'shared') {
          assert.ok(printf.includes('printf("greeting: %d\\n", a1)'), printf);
          assert.ok(printf.includes(`string @ ${format}`), printf);
        } else {
          assert.ok(printf.includes(`printf((void *)${format}, a1); // ${format}: "greeting: %d\\n"`), printf);
        }
        for (const code of [shortName, choose, direct, printf]) {
          assert.doesNotMatch(code, /unk_|0x7f, 0x45, 0x4c, 0x46/);
        }
        const raw = await dec('name_of', 'raw');
        assert.match(raw, /0x7f, 0x45, 0x4c, 0x46/);
        assert.match(raw, /unk_/);
        const data = await dec('data_read', 'ida');
        assert.match(data, /\braw_bytes\b/);
        assert.match(data, /0x01, 0x00, 0x07, 0x51/);
      } finally {
        await server.close();
      }
    });
  }

  it('REG-MCP-ELF-PRINTF-TAIL: linked proof requires every exact unsigned caller word', async () => {
    const { initHexEngineWasmAsync } = await import('../js/core/hex-engine-wasm.js');
    const { wasmDecompileArm64Function } = await import('../js/core/hex-engine-bridge.js');
    await initHexEngineWasmAsync();
    const fileBytes = new Uint8Array(decodeAarch64ElfFixture('shared', LINKED_AARCH64_ELFS.shared));
    const words = [0x2a0003e1, 0x90ffff80, 0x910eb400, 0x14000016];
    const emit = (options = {}) => wasmDecompileArm64Function({
      words, fileBytes, baseAddr:0x103ecn, funcName:'short_print', arch:'arm64', pointerSizeBytes:8,
      allowGeneralObjcWasm:true, allowLinkedStorageDisplay:true,
      symbolFor:va => va === 0x10450n ? 'printf' : null, ...options,
    });
    const exact = emit();
    assert.equal(exact?.completeness, 'complete');
    assert.match(exact.pseudocode, /\(int32_t\)a1\)/);
    assert.match(exact.pseudocode, /\bunk_0\b/, 'borrowing proof does not enable global folding');
    const mustRemainUnknown = (options) => {
      const result = emit(options);
      assert.equal(result?.completeness, 'partial');
      assert.match(result.pseudocode, /variadic arguments not fully verified/);
    };
    mustRemainUnknown({ allowLinkedStorageDisplay:false });
    // A DWARF caller snapshot must not confer linked-storage display permission.
    const functionPrototype = { dwarfIntegerFormals: {} };
    mustRemainUnknown({ allowLinkedStorageDisplay:false, globalDataDisplay:false, functionPrototype });
    assert.equal(emit({ functionPrototype })?.completeness, 'complete');
    // These non-canonical numbers coerce into valid uint32 words on a typed
    // copy. They are not file-byte identity evidence for the incoming sequence.
    mustRemainUnknown({ words:[words[0] + 0.5, ...words.slice(1)] });
    mustRemainUnknown({ words:[words[0] + 0x100000000, ...words.slice(1)] });
    mustRemainUnknown({ words:[words[0], words[1] | 0, ...words.slice(2)] });
    const accessor = words.slice();
    Object.defineProperty(accessor, 0, { get:() => words[0] });
    mustRemainUnknown({ words:accessor });

    const mutable = words.slice();
    const stable = emit({
      words:mutable,
      symbolFor:va => {
        if (va !== 0x10450n) return null;
        // Resolve the genuine symbol after changing the caller-owned array;
        // the checked snapshot must still supply the original input register.
        mutable[0] = 0x2a0303e1;
        return 'printf';
      },
    });
    assert.notEqual(mutable[0], words[0], 'the resolver actually changed the caller-owned array');
    assert.equal(stable?.completeness, 'complete');
    assert.match(stable.pseudocode, /\(int32_t\)a1\)/);
    assert.doesNotMatch(stable.pseudocode, /\(int32_t\)a4\)/);
    const sparse = words.slice();
    sparse.length++;
    assert.notEqual(emit({ words:sparse })?.completeness, 'complete');
    const otherCaller = fileBytes.slice();
    const other = new DataView(otherCaller.buffer);
    assert.equal(other.getUint32(0x3ec, true), words[0]);
    other.setUint32(0x3ec, 0x2a0303e1, true);
    mustRemainUnknown({ fileBytes:otherCaller });
  });

  it('leaves invalid ELF string and live backing array references intact', async () => {
    const { projectElfStringDisplay } = await import('../js/decompiler/elf-string-display.js');
    const { openBinary } = await import('../js/binary/index.js');
    const bytes = new Uint8Array(decodeAarch64ElfFixture('static', LINKED_AARCH64_ELFS.static));
    const image = openBinary(bytes, { strings:true, _engine:'js' });
    const nine = image.strings.find(s => s.text === 'nine' && s.section === '.rodata');
    const ident = 'unk_' + nine.address.toString(16);
    const decl = `_Alignas(16) static const uint8_t ${ident}[5] = { 0x6e, 0x69, 0x6e, 0x65, 0x00 };`;
    const code = (...body) => [decl, 'void demo(int i)', '{', ...body.map(l => '    ' + l), '}'].join('\n');
    const simple = code(`inspect(${ident});`);
    assert.match(projectElfStringDisplay(simple, { image, bytes, strings:image.strings }), /: "nine"/);

    // REG-ELF-PRINTF-CONST: the cast alone does not make a function
    // a text consumer. The existing shared ELF test covers imported printf.
    const typed = code(`inspect((const char *)((uint64_t)${ident} + 0));`);
    const lookup = {image, bytes, strings:image.strings};
    assert.equal(projectElfStringDisplay(typed, lookup), typed);
    assert.match(projectElfStringDisplay(typed, {...lookup, textConsumers:new Set(['inspect'])}),
      /inspect\("nine"\); \/\/ string @ 0x/);
    const corrupt = bytes.slice();
    corrupt[Number(nine.fileOffset) + 4] = 1; // no NUL after printable bytes
    const ro = image.sections.find(s => s.name === '.rodata');
    const duplicate = { ...image, sections:[...image.sections, { ...ro }] };
    const writable = { ...image, sections:image.sections.map(s =>
      s === ro ? { ...s, perms:{ ...s.perms, write:true } } : s) };
    const ambiguousScan = [...image.strings, { ...nine, text:'different' }];
    assert.equal(projectElfStringDisplay(simple, { image, bytes:corrupt, strings:image.strings }), simple);
    assert.equal(projectElfStringDisplay(simple, { image:duplicate, bytes, strings:image.strings }), simple);
    assert.equal(projectElfStringDisplay(simple, { image:writable, bytes, strings:image.strings }), simple);
    assert.equal(projectElfStringDisplay(simple, { image, bytes, strings:ambiguousScan }), simple);

    const at = (type, back, source = 'PT_DYNAMIC-RELA') => ({
      ...image, relocations:[{ address:nine.address - BigInt(back), type, source }],
    });
    for (const relocated of [at(1031, 10), at(1024, 10), at(null, 6, 'PT_DYNAMIC-RELR')]) {
      assert.equal(projectElfStringDisplay(simple, { image:relocated, bytes, strings:image.strings }), simple);
    }
    assert.match(projectElfStringDisplay(simple, { image:at(258, 10), bytes, strings:image.strings }), /: "nine"/);
    const partial = { ...image, metadata:{ ...image.metadata, programDynamicPartial:true } };
    assert.equal(projectElfStringDisplay(simple, { image:partial, bytes, strings:image.strings }), simple);

    for (const expr of [`${ident} + i`, `*(uint8_t *)${ident}`, `(char *)0x${nine.address.toString(16)}`]) {
      const raw = code(`inspect(${expr});`);
      assert.equal(projectElfStringDisplay(raw, { image, bytes, strings:image.strings }), raw);
    }
    const mixed = code(`inspect(${ident});`, `inspect(${ident} + i);`);
    const projection = projectElfStringDisplay(mixed, { image, bytes, strings:image.strings });
    assert.match(projection, /: "nine"/);
    assert.ok(projection.includes(decl));
    assert.ok(projection.includes(`inspect(${ident} + i);`));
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

  it('resolves relative paths from the CLI working directory without --root', () => {
    const cli = spawn(process.execPath, [MCP_SCRIPT], {
      cwd: rootDir,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    return new Promise((resolve, reject) => {
      const messages = [];
      const decoder = new StdioFrameDecoder({ onMessage: (msg) => messages.push(msg), onError: reject });
      cli.stdout.on('data', (chunk) => decoder.push(chunk));
      cli.once('error', reject);
      cli.once('close', (code) => {
        try {
          assert.equal(code, 0);
          assert.equal(messages.length, 1);
          const result = parseToolResult(messages[0]);
          assert.equal(result.isError, false, result.text);
          assert.equal(result.json.path, samplePathA);
          resolve();
        } catch (error) { reject(error); }
      });
      cli.stdin.end(encodeFrame({
        jsonrpc: '2.0', id: 1, method: 'tools/call',
        params: { name: 'open_binary', arguments: { path: path.basename(samplePathA) } },
      }));
    });
  });

  it('serves pure JSON-RPC over stdio child process and exits cleanly without hanging', async (t) => {
    const child = spawn(process.execPath, [MCP_SCRIPT, '--root', rootDir], {
      cwd: REPO_ROOT,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    t.after(() => { if (child.exitCode == null && child.signalCode == null) child.kill(); });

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
      params: { name: 'open_binary', arguments: { path: path.basename(samplePathA) } },
    }));
    const calls = [
      ['search_symbols', { query: '', kind: 'function', limit: 1 }],
      ['search_symbols', { query: '', kind: 'function', offset: 1, limit: 1 }],
      ['search_symbols', { query: '', kind: 'class' }],
      ['search_symbols', { query: '', regex: true }],
      ['search_symbols', {}],
      ['decompile_function', { address: '2102ec' }],
      ['decompile_function', { address: '0x100000444' }],
      ['decompile_function', { address: '0xdeadbeef' }],
      ['decompile_function', { address: String(0x100000440n) }],
    ];
    for (const [index, [name, args]] of calls.entries()) {
      child.stdin.write(encodeFrame({
        jsonrpc: '2.0', id: index + 4, method: 'tools/call', params: { name, arguments: args },
      }));
    }

    await waitForCount(3 + calls.length);

    assert.equal(decodeErrors.length, 0, `stdout was contaminated: ${JSON.stringify(decodeErrors)}`);
    assert.equal(received[0].id, 1);
    assert.equal(received[0].result.serverInfo.name, 'hex-ida-mcp');
    assert.equal(received[1].id, 2);
    assert.equal(received[1].result.tools.length, 6);
    assert.equal(received[2].id, 3);
    const openRes = parseToolResult(received[2]);
    assert.equal(openRes.isError, false);
    assert.equal(openRes.json.arch, 'arm64');
    assert.equal(openRes.json.path, samplePathA);
    const [page1, page2, classes, emptyRegex, missingQuery, bareHex, inside, outside, decimal] = received.slice(3).map(parseToolResult);
    assert.equal(page1.isError, false, page1.text);
    assert.equal(page2.isError, false, page2.text);
    assert.equal(page1.json.total, page2.json.total);
    assert.deepEqual(page1.json.matches.map((match) => match.name), ['_add']);
    assert.deepEqual(page2.json.matches.map((match) => match.name), ['_square']);
    assert.equal(classes.isError, false, classes.text);
    assert.ok(openRes.json.classCount > 0, 'sample has recovered class metadata');
    assert.equal(classes.json.total, openRes.json.classCount);
    assert.ok(classes.json.matches.every((match) => match.name.length > 0));
    assert.equal(emptyRegex.isError, true);
    assert.match(emptyRegex.text, /regex pattern must not be empty/i);
    assert.equal(missingQuery.isError, true);
    assert.equal(bareHex.isError, true);
    assert.match(bareHex.text, /Invalid address: 2102ec.*0x2102ec/);
    assert.equal(inside.isError, true);
    assert.match(inside.text, /0x100000444 may be inside _add \(0x100000440\)/);
    assert.equal(outside.isError, true);
    assert.match(outside.text, /0xdeadbeef is outside executable regions/);
    assert.doesNotMatch(outside.text, /inside _add/);
    assert.equal(decimal.isError, false, decimal.text);
    assert.equal(decimal.json.address, '0x100000440');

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

function makeStrippedAarch64Calls(count = 11) {
  const text = 0x100, firstCallee = (count + 3) * 4;
  const textLength = firstCallee + count * 8;
  const data = Math.max(0x280, text + textLength);
  const bytes = new Uint8Array(Math.max(0x300, data + 8));
  bytes.set([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1]);
  const dv = new DataView(bytes.buffer);
  const u16 = (off, x) => dv.setUint16(off, x, true);
  const u32 = (off, x) => dv.setUint32(off, x, true);
  const u64 = (off, x) => dv.setBigUint64(off, BigInt(x), true);
  const va = 0x401000;
  u16(16, 2); u16(18, 183); u32(20, 1); // ET_EXEC, EM_AARCH64
  u64(24, va); u64(32, 64);
  u16(52, 64); u16(54, 56); u16(56, 2);
  const segment = (offset, file, address, length, flags) => {
    u32(offset, 1); u32(offset + 4, flags); // PT_LOAD
    u64(offset + 8, file); u64(offset + 16, address); u64(offset + 24, address);
    u64(offset + 32, length); u64(offset + 40, length); u64(offset + 48, 4);
  };
  // Sectionless and symbol-less, one RX mapping plus BL-shaped read-only data.
  segment(64, text, va, textLength, 5);
  segment(120, data, va + 0x2000, 8, 4);
  const branch = (from, to) => 0x94000000 | ((to - from) / 4 & 0x03ffffff);
  for (let i = 0; i < count; i++) {
    const target = firstCallee + i * 8;
    u32(text + i * 4, branch(i * 4, target));
    u32(text + target, 0x91000000 | ((i + 1) << 10)); // ADD x0, x0, #i+1
    u32(text + target + 4, 0xd65f03c0); // RET
  }
  u32(text + count * 4, branch(count * 4, firstCallee)); // repeat: not a second graph edge
  u32(text + (count + 1) * 4, 0xd2800ba8); // MOV x8, #93
  u32(text + (count + 2) * 4, 0xd4000001); // SVC #0
  u32(data, 0x94000001);
  u32(data + 4, 0xd65f03c0);
  return { bytes, va, targets: Array.from({ length: count }, (_, i) => va + firstCallee + i * 8) };
}

// clang/lld 19 aarch64-linux-gnu: link one DSO defining strlen (mov x0,#1;
// ret), and link a second DSO against it with -shared -e _start and a version
// script exporting only fib, my_puts and blob_in_text. _start: bl strlen;
// bl fib; bl my_puts; ret. fib/my_puts: add x0,x0,#1/#3; ret. blob_in_text
// is an STT_OBJECT (.word 0x94000001, 0xd65f03c0), typed $d despite in .text.
// readelf: _start + AAELF64 $x at 0x10348, fib body at 0x10358, blob at
// 0x10368, ordered R_AARCH64_JUMP_SLOT relocations to all 3 GOT slots.
const AARCH64_ELF_PLT_FIXTURE = [
  'H4sIAAAAAAAAA6VVz0/UQBR+bXdxBdQFQZELi+FgYlIhJv66iIgGzUqUg+KptGxlG3fbTbckix4knDxK4sEj8YQ3T3p0/Q+4SPwH',
  'PHnxosaYuM503utOh92A8SXTr++b96av782beXajeFPXNCAx4D1wbc4Q3DTySz2JCeMuQY49j8ER4HRGslOxqaUxh7yGft1kzkij',
  '8BDPbGpeS2EDrQllPx5rE/2ahp5Giru/s986BrueMVI4idaE5Kcf8HuElJeFL1Ep8w9xUuXuMT+pRP8tfN3BDnwu5ntgEfNNcfcj',
  'v6TwQ2wMML6s8FzTEUeB74Vp9pwuce5d+LzvxPmNr63fH3/yWmfRVhZ17/B14pTVo7Di+vDIc6C6ZtVWozo4lcCxPN+K3EYEFc9x',
  'G3a1VnHNegDwCuuoZ9q55LIl8fK3tyXekHiWq5fDbIyw0TSsXRbgZoz9AjXkvz398CavwYuB2zO/8jODmwV9bHesYHyiEc/NszlH',
  'zMX6AtM3JP0+018LnWIeRzxJAWFwFPtcmk727xDqhxCTPYSOfaiOIGYRd3C+F/VziN//tAKODZynOm2pBdxHarhfVCx6/mM3vFKY',
  'dR3P9gvF4mxh6rI5ZV7cZz3h3ZOcEyQZ5MsKfxR4Ctr2eeRN/tBzST+S8Px16pdh6Nwvp6Bzv/A6duoXMEtrfn2tCuaKv2qW7XoZ',
  '8Mn5KAQzdCu2WatEYMb7XLyySbvqLcezYWDV7FLJ81fYIkEkDJaDatX12QtbO7IdhmW2mngTCBMNmChRX1n1yA6j7u1lzT6cv3bn',
  '1vV9ynFg4VngezDJtp5GOuczaEv5ov16mI0frVZAbrQvCc9I3wHJn+Q4pM8f2seEdO6Tf0ZBXmdD8qe+IaS+IdEUfRzXmiHCSCP1',
  'Nffrhb3/fxbad1hsn9yXQqf/J1HP1SnFv92PQr+r2OcV/QL6Utjt+wx15bsUP61zFbn2uaUjok4HFIqav3mQ7gaQ72+hTyr2av0f',
  'oL9q9xb9RxVeU3AJ9t5dXHbQ/zPq/LzJwt76lSF9z5Bs40H8pMv3ScIu/qexoOq5qfr/BefwV2ogCgAA',
].join('');

async function exerciseAarch64Mcp(bytes, run) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hex-ida-aarch64-test-'));
  const file = path.join(dir, 'fixture.elf');
  fs.writeFileSync(file, bytes);
  const server = createMcpServer({ rootDir: dir });
  const call = async (name, args = {}) => {
    const result = parseToolResult(await server.handleJsonRpc({
      jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args },
    }));
    assert.equal(result.isError, false, result.text);
    return result.json;
  };
  try {
    const opened = await call('open_binary', { path: file });
    await run(opened, call);
    assert.equal((await call('open_binary', { path: file })).cached, true);
  } finally {
    await server.close();
    assert.equal(server.getLiveWorkerCount(), 0);
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

it('REG-MCP-CANONICAL-ENTRY-NAME: IDA display preserves the authoritative ELF _start spelling', async () => {
  const bytes = makeElf64Fixture();
  const view = new DataView(bytes.buffer);
  view.setUint16(18, 183, true); // EM_AARCH64
  bytes.set(new TextEncoder().encode('_start'), 0x126); // replace myfunc in dynstr
  view.setUint32(0x100, 0x91000400, true); // add x0, x0, #1
  view.setUint32(0x104, 0xd503201f, true); // nop
  view.setUint32(0x108, 0xd503201f, true); // nop
  view.setUint32(0x10c, 0xd65f03c0, true); // ret
  await exerciseAarch64Mcp(bytes, async (opened, call) => {
    const exact = await call('search_symbols', { kind: 'function', query: '_start' });
    assert.equal(exact.matches[0].name, '_start');
    const ida = await call('decompile_function', { address: opened.entrypoint });
    const raw = await call('decompile_function', { address: opened.entrypoint, style: 'raw' });
    assert.equal(ida.name, '_start');
    assert.equal(raw.name, '_start');
    assert.match(ida.code, /\b_start\s*\(/);
    assert.match(raw.code, /\bstart\s*\(/);
    assert.doesNotMatch(raw.code, /\b_start\s*\(/);
    const refs = await call('get_xrefs', { address: opened.entrypoint });
    assert.equal(refs.name, '_start');
  });
});

it('REG-MCP-CANONICAL-ENTRY-NAME: render only a unique address-proven synthetic signature', () => {
  const source = 'int sub_21012C(int x)\n{\n    return x + 1;\n}';
  const address = 0x21012cn;
  const sig = { kind: 'sig', addr: address, text: source.split('\n')[0] };
  assert.equal(projectMcpEntryName(source, [sig], address, 'sub_21012c'), source.replace('sub_21012C', 'sub_21012c'));
  assert.equal(projectMcpEntryName(source, [sig], address + 4n, 'sub_210130'), source);
  assert.equal(projectMcpEntryName(source, [sig], address, 'Sub_99'), source);
  assert.equal(projectMcpEntryName(source, [{ ...sig, kind: 'stmt' }], address, 'sub_21012c'), source);
  assert.equal(projectMcpEntryName(source, [sig, sig], address, 'sub_21012c'), source);
  const recursive = source.replace('x + 1', 'sub_21012C(x)');
  assert.equal(projectMcpEntryName(recursive, [sig], address, 'sub_21012c'), recursive);
  const collision = source + '\nint sub_21012c(void);';
  const quoted = source + '\nconst char *s = "sub_21012C";';
  assert.equal(projectMcpEntryName(collision, [sig], address, 'sub_21012c'), collision);
  assert.equal(projectMcpEntryName(quoted, [sig], address, 'sub_21012c'), quoted);
});

it('REG-MCP-CANONICAL-ENTRY-NAME: stripped ELF uses the same synthetic identity in search and IDA', async () => {
  const { bytes, targets } = makeStrippedAarch64Calls(2);
  const suffix = targets[1].toString(16); // includes a lowercase hex letter
  const name = 'sub_' + suffix;
  await exerciseAarch64Mcp(bytes, async (_opened, call) => {
    const search = await call('search_symbols', { kind: 'function', query: name });
    assert.equal(search.matches[0].name, name);
    const addr = search.matches[0].address;
    const ida = await call('decompile_function', { address: addr });
    const raw = await call('decompile_function', { address: addr, style: 'raw' });
    assert.equal(ida.name, name);
    assert.equal(raw.name, name);
    assert.match(ida.code, new RegExp('\\b' + name + '\\s*\\('));
    assert.match(raw.code, new RegExp('\\b' + name + '\\s*\\(', 'i'));
    if (process.env.HEX_ENGINE === 'js') {
      assert.match(raw.code, new RegExp('\\bsub_' + suffix.toUpperCase() + '\\s*\\('));
    }
  });
});

it('REG-MCP-DIRECT-CALL-DISPLAY-NAMES: fold only the spelled operand of a known direct target', () => {
  const entry = 0x401000n, target = 0x40101cn, site = entry + 4n;
  const name = 'sub_40101c', rendered = 'sub_40101C';
  const data = [
    { kind: 'decl', indent: 0, text: 'uint64 sub_40101C (__HEX_ANY_ARGS);' },
    { kind: 'sig', indent: 0, text: 'void sub_401000(void)' },
    { kind: 'ctrl', indent: 0, text: '{' },
    { kind: 'stmt', indent: 1, addr: site, text: 'v1 = sub_40101C(x0);' },
    { kind: 'ctrl', indent: 0, text: '}' },
  ];
  const session = {
    image: { format: 'elf', arch: 'arm64', metadata: { type: 2 } },
    nameByAddr: new Map([[entry, 'sub_401000'], [target, name]]),
    calleesByAddr: new Map([[entry, new Set([target])]]),
    symbols: [],
  };
  const codeFor = (lines) => lines.map((l) => '    '.repeat(l.indent) + l.text).join('\n');
  const proof = (va) => va === target ? [{ caller: entry, site }] : [];
  const code = codeFor(data);
  const check = (value, lines = data, cfg = session, evidence = proof) =>
    projectMcpDirectCallNames(value, lines, entry, cfg, evidence);
  assert.equal(check(code), code.replaceAll(rendered, name));
  const prefix = data.with(3, { ...data[3], text: 'foo_sub_40101C = sub_40101C(x0);' });
  assert.match(check(codeFor(prefix), prefix), /\bfoo_sub_40101C = sub_40101c\(x0\);/);
  assert.equal(check(code, data, session, () => []), code);
  // REG-DISPLAY-FOLD: a nested call shares the row of the outer call.
  const nested = data.with(3, { ...data[3], addr: site + 8n, text: 'f(1, (int)sub_40101C(g(x0)));' });
  assert.match(check(codeFor(nested), nested), /f\(1, \(int\)sub_40101c\(g\(x0\)\)\);/);
  assert.equal(check(codeFor(nested), nested, session, () => []), codeFor(nested));
  // One BL site cannot prove a direct and a nested call, in either order.
  const inner = { ...data[3], addr: site + 8n, text: 'f(sub_40101C(x0));' };
  for (const pair of [[data[3], inner], [inner, data[3]]]) {
    const both = [...data.slice(0, 3), ...pair, data[4]];
    assert.equal(check(codeFor(both), both), codeFor(both));
    const twoSites = (va) => va === target ? [{ caller: entry, site }, { caller: entry, site: site + 4n }] : [];
    assert.equal(check(codeFor(both), both, session, twoSites), codeFor(both).replaceAll(rendered, name));
  }
  assert.equal(check(code, data, session, () => [{ caller: entry + 8n, site }]), code);
  assert.equal(check(code, data, session, () => [{ caller: entry, site: site + 4n }]), code);
  assert.equal(check(code, data, { ...session, symbols: [{ name: '_sub_40101C', address: entry + 8n }] }), code);
  assert.equal(check(code, data, { ...session, nameByAddr: new Map([...session.nameByAddr, [entry + 8n, name]]) }), code);
  const alternatives = [
    'v1 = sub_40101C(x0); // leave sub_40101C',
    'v1 = sub_40101C("sub_40101C");',
    'v1 = sub_40101C(sub_40101c);',
    'v1 = p.sub_40101C(x0);',
    'void (*sub_40101C)(void) = f;',
    'v1 = g(p.sub_40101C(x0));',
    'v1 = g("(sub_40101C(x0)");',
    'v1 = g(sub_40101C);',
    'v1 = g(sub_40101C(sub_40101C(x0)));',
  ];
  for (const text of alternatives) {
    const variant = data.with(3, { ...data[3], text });
    const source = codeFor(variant);
    assert.equal(check(source, variant), source);
  }
  const comment = [...data.slice(0, 3), { kind:'note', indent:1, text:'/* generated comment' },
    data[3], { kind:'note', indent:1, text:'*/' }, data[4]];
  const commented = codeFor(comment);
  assert.equal(check(commented, comment), commented);
});

it('REG-MCP-DIRECT-CALL-DISPLAY-NAMES: catalogue case matches nested caller display, raw remains exact', async () => {
  const { bytes, targets } = makeStrippedAarch64Calls(2);
  await exerciseAarch64Mcp(bytes, async (opened, call) => {
    const address = opened.entrypoint;
    const name = 'sub_' + targets[1].toString(16);
    const search = await call('search_symbols', { kind: 'function', query: name });
    assert.equal(search.matches[0].name, name);
    const before = await call('decompile_function', { address, style: 'raw' });
    const ida = await call('decompile_function', { address, style: 'ida' });
    const after = await call('decompile_function', { address, style: 'raw' });
    assert.deepEqual(after, before);
    assert.match(before.code, /\bsub_40101C\s*\(/);
    assert.match(ida.code, /\bsub_40101c\s*\(/);
    assert.doesNotMatch(ida.code, /\bsub_40101C\b/);
  });
});

it('REG-MCP-AARCH64-ELF-DISCOVERY: projects stripped direct-call starts, xrefs and paths before decompilation', async () => {
  const { bytes, va, targets } = makeStrippedAarch64Calls();
  const hex = (n) => '0x' + n.toString(16);
  await exerciseAarch64Mcp(bytes, async (opened, call) => {
    assert.equal(opened.format, 'elf');
    assert.equal(opened.arch, 'arm64');
    assert.equal(opened.symbolCount, 0, 'fixture is genuinely stripped');
    assert.equal(opened.functionCount, 1 + targets.length);
    assert.equal(opened.callgraphEdges, targets.length);
    const search = await call('search_symbols', { kind: 'function', query: '^sub_', regex: true });
    assert.deepEqual(search.matches.map((fn) => fn.address), [va, ...targets].map(hex));
    assert.ok(search.matches.slice(1).every((fn) => fn.provisional), 'discovery is not declared symbol evidence');
    const xrefs = await call('get_xrefs', { address: hex(va) });
    assert.deepEqual(xrefs.from.map((x) => x.address), targets.map(hex));
    const last = search.matches.at(-1);
    const to = await call('get_xrefs', { name: last.name, direction: 'to' });
    assert.deepEqual(to.to.map((x) => x.address), [hex(va)]);
    const route = await call('find_paths', { from: hex(va), to: last.address });
    assert.deepEqual(route.paths[0].map((n) => n.address), [hex(va), last.address]);
    const dec = await call('decompile_function', { name: last.name, style: 'raw' });
    assert.match(dec.code, new RegExp(last.name, 'i'));
  });
});

it('REG-MCP-AARCH64-ELF-FANOUT: graph and paths retain calls beyond both presentation caps', async () => {
  const { bytes, va, targets } = makeStrippedAarch64Calls(257);
  const hex = (n) => '0x' + n.toString(16);
  await exerciseAarch64Mcp(bytes, async (opened, call) => {
    assert.equal(opened.functionCount, 258);
    assert.equal(opened.callgraphEdges, 257, 'repeated BL deduped, read-only BL bytes ignored');
    const xrefs = await call('get_xrefs', { address: hex(va), direction: 'from', limit: 500 });
    assert.equal(xrefs.fromCount, 257);
    assert.deepEqual(xrefs.from.map((e) => e.address), targets.map(hex));
    const limited = await call('get_xrefs', { address: hex(va), direction: 'from', limit: 4 });
    assert.equal(limited.fromCount, 257);
    assert.equal(limited.from.length, 4);
    const last = hex(targets.at(-1));
    const reach = await call('find_paths', { from: hex(va), to: last, maxExpandedNodes: 1, maxPaths: 1 });
    assert.equal(reach.expandedNodes, 1);
    assert.equal(reach.budgetExhausted, false);
    assert.deepEqual(reach.paths.map((r) => r.map((n) => n.address)), [[hex(va), last]]);
    const missing = await call('find_paths', { from: hex(va), to: hex(va + 0x2004), maxExpandedNodes: 1 });
    assert.equal(missing.found, false);
    assert.equal(missing.expandedNodes, 1);
    assert.equal(missing.budgetExhausted, true);
  });
});

it('REG-MCP-AARCH64-ELF-NODE-CAP: a capped projection keeps exact BL fallback despite a complete scan', () => {
  const va = 0x1000n;
  const bytes = new Uint8Array(28);
  const dv = new DataView(bytes.buffer);
  dv.setUint32(0, 0x94000004, true); // 0x1000 -> 0x1010
  dv.setUint32(4, 0x94000004, true); // 0x1004 -> 0x1014 but site is mapped data
  dv.setUint32(8, 0x94000004, true); // 0x1008 -> 0x1018 but target is provisional
  const functions = [
    { start: va, end: 0x100cn, declaredEnd: true },
    { start: 0x1010n, end: 0x1014n, declaredEnd: true },
    { start: 0x1014n, end: 0x1018n, declaredEnd: true },
    { start: 0x1018n, end: 0x101cn, provisional: true },
  ];
  const graph = (starts) => ({
    numNodes: starts.length,
    nodes: starts,
    edgeSrc: new Uint32Array(),
    edgeDst: new Uint32Array(),
  });
  const opts = { declaredOnly: true, callsComplete: true, skipSite: (pc) => pc === 0x1004n };
  // Simulate the extractor's node-cap result without building 262,144 starts.
  const capped = buildArm64DirectCallgraph(bytes, va, functions, { ...opts, base: graph([va]) });
  assert.deepEqual(Array.from(capped.edgeSrc), [0]);
  assert.deepEqual(Array.from(capped.edgeDst, (i) => capped.nodes[i]), [0x1010n]);
  // Suppressing raw BL is intentional with a complete graph, preserving the
  // indexed scanner's authority if it declined a raw instruction-looking word.
  const full = buildArm64DirectCallgraph(bytes, va, functions, {
    ...opts, base: graph(functions.map((fn) => fn.start)),
  });
  assert.equal(full.edgeDst.length, 0);
});

it('REG-MCP-AARCH64-ELF-SYMBOLS: distinguishes undefined imports, mapped data, bodies and validated PLT thunks', async () => {
  await exerciseAarch64Mcp(decodeAarch64ElfFixture('plt', AARCH64_ELF_PLT_FIXTURE), async (opened, call) => {
    assert.equal(opened.entrypoint, '0x10348');
    const fib = await call('search_symbols', { kind: 'function', query: 'fib' });
    assert.deepEqual(fib.matches.map(({ address, name }) => [address, name]), [
      ['0x10358', 'fib'], ['0x103a0', 'fib@plt'],
    ]);
    const called = await call('get_xrefs', { address: opened.entrypoint });
    assert.equal(called.name, '_start');
    assert.deepEqual(called.from.map(({ address, name }) => [address, name]), [
      ['0x10390', 'strlen@plt'], ['0x103a0', 'fib@plt'], ['0x103b0', 'my_puts@plt'],
    ]);
    assert.equal((await call('get_xrefs', { name: 'fib', direction: 'to' })).toCount, 0);
    assert.equal((await call('get_xrefs', { name: 'fib@plt', direction: 'to' })).toCount, 1);
    const strlen = await call('search_symbols', { kind: 'all', query: 'strlen' });
    assert.deepEqual(strlen.matches.filter((r) => r.kind === 'function').map((r) => r.name), ['strlen@plt']);
    assert.deepEqual(strlen.matches.find((r) => r.kind === 'import'), { kind: 'import', address: null, name: 'strlen' });
    assert.ok(!strlen.matches.some((r) => r.address === '0x0'));
    assert.equal((await call('search_symbols', { kind: 'function', query: 'blob_in_text' })).total, 0);
    assert.equal((await call('search_symbols', { kind: 'symbol', query: 'blob_in_text' })).total, 1);
    assert.equal((await call('search_symbols', { kind: 'function', query: '^\\$', regex: true })).total, 0);
  });
});

it('REG-MCP-AARCH64-ELF-PLT-NAVIGATION: opening a listed thunk decodes its four instructions, never the C body', async () => {
  await exerciseAarch64Mcp(decodeAarch64ElfFixture('plt', AARCH64_ELF_PLT_FIXTURE), async (_opened, call) => {
    const hits = (await call('search_symbols', { kind: 'function', query: 'fib' })).matches;
    assert.equal(hits[0].name, 'fib');
    assert.equal(hits[0].entryKind, undefined);
    const stub = hits[1];
    assert.equal(stub.name, 'fib@plt');
    const byName = await call('decompile_function', { name: stub.name, style: 'ida' });
    const byAddress = await call('decompile_function', { address: stub.address, style: 'raw' });
    assert.equal(stub.entryKind, 'linkage-thunk');
    assert.equal(byName.kind, 'linkage-thunk');
    assert.equal(byName.address, '0x103a0');
    const resolver = await call('decompile_function', { address:'0x10370', style:'ida' });
    assert.equal(resolver.kind, 'linkage-resolver');
    assert.equal(resolver.representation, 'aarch64-disassembly');
    assert.equal(resolver.linkage.byteLength, 32);
    assert.equal(resolver.totalLines, 8);
    assert.match(resolver.code, /^0x10370: stp x16, x30,/);
    assert.match(resolver.code, /0x10380: br x17\n0x10384: nop\n0x10388: nop\n0x1038c: nop$/);
    assert.equal(byName.name, 'fib@plt');
    assert.equal(byName.representation, 'aarch64-disassembly');
    assert.deepEqual(byName.linkage, { linkSymbol: 'fib', gotSlot: '0x304a0', byteLength: 16 });
    assert.equal(byName.idaStyleApplied, false);
    const uniqueShorthand = await call('decompile_function', { name: 'strlen' });
    assert.equal(uniqueShorthand.name, 'strlen@plt');
    assert.equal(uniqueShorthand.representation, 'aarch64-disassembly');
    assert.deepEqual(byAddress, { ...byName, style: 'raw' });
    assert.deepEqual(byName.code.split('\n'), [
      '0x103a0: adrp x16, #0x30000',
      '0x103a4: ldr x17, [x16, #0x4a0]',
      '0x103a8: add x16, x16, #0x4a0',
      '0x103ac: br x17',
    ]);
    const partial = await call('decompile_function', { address: stub.address, maxLines: 1 });
    assert.equal(partial.totalLines, 4);
    assert.equal(partial.returnedLines, 1);
    assert.equal(partial.truncated, true);
    const body = await call('decompile_function', { name: 'fib', style: 'raw' });
    assert.equal(body.address, '0x10358');
    assert.equal(body.representation, undefined);
    assert.match(body.code, /return a1 \+ 1;/);
  });
});

it('REG-MCP-AARCH64-ELF-PLT-NAVIGATION: unverified thunks and interior addresses get no stub recipe', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hex-ida-aarch64-plt-'));
  const file = path.join(dir, 'plt.elf');
  const server = createMcpServer({ rootDir: dir });
  const call = async (name, args) => parseToolResult(await server.handleJsonRpc({
    jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args },
  }));
  try {
    const bytes = decodeAarch64ElfFixture('plt', AARCH64_ELF_PLT_FIXTURE);
    fs.writeFileSync(file, bytes);
    assert.equal((await call('open_binary', { path: file })).isError, false);
    const interior = await call('decompile_function', { address: '0x103a4' });
    assert.equal(interior.isError, true, 'an internal instruction is not the thunk entry');
    const padding = await call('decompile_function', { address: '0x1038c' });
    assert.equal(padding.isError, true, 'PLT0 padding is not a named thunk entry');
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    assert.equal(dv.getUint32(0x3ac, true), 0xd61f0220);
    dv.setUint32(0x3ac, 0xd503201f, true); // nop in place of required br x17
    const damaged = path.join(dir, 'damaged.elf');
    fs.writeFileSync(damaged, bytes);
    assert.equal((await call('open_binary', { path: damaged })).isError, false);
    const exactName = await call('decompile_function', { name: 'fib@plt' });
    assert.equal(exactName.isError, true);
    const exactAddress = await call('decompile_function', { address: '0x103a0' });
    assert.notEqual(exactAddress.json?.representation, 'aarch64-disassembly');

    const collisionBytes = decodeAarch64ElfFixture('plt', AARCH64_ELF_PLT_FIXTURE);
    const symbols = new DataView(collisionBytes.buffer, collisionBytes.byteOffset, collisionBytes.byteLength);
    // Give the two dynamic symbols the same linkage spelling, while their
    // relocations still reference different symbol indices and GOT slots.
    const dynsym = 0x200;
    symbols.setUint32(dynsym + 3 * 24, symbols.getUint32(dynsym + 2 * 24, true), true);
    const collisions = path.join(dir, 'collision.elf');
    fs.writeFileSync(collisions, collisionBytes);
    assert.equal((await call('open_binary', { path: collisions })).isError, false);
    for (const name of ['fib@plt', 'FIB@PLT', 'ib@plt', 'fib@pl']) {
      const ambiguous = await call('decompile_function', { name });
      assert.equal(ambiguous.isError, true);
      assert.match(ambiguous.text, /Ambiguous linkage thunk.*0x103a0, 0x103b0/);
    }
    for (const [address, gotSlot] of [['0x103a0', '0x304a0'], ['0x103b0', '0x304a8']]) {
      const selected = await call('decompile_function', { address });
      assert.equal(selected.isError, false, selected.text);
      assert.equal(selected.json.name, 'fib@plt');
      assert.equal(selected.json.linkage.gotSlot, gotSlot);
    }
  } finally {
    await server.close();
    assert.equal(server.getLiveWorkerCount(), 0);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it('REG-MCP-AARCH64-ELF-TAIL: retains an exact linked tail branch, never an ET_DYN zero sentinel', async () => {
  const bytes = decodeAarch64ElfFixture('plt', AARCH64_ELF_PLT_FIXTURE);
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  dv.setBigUint64(24, 0n, true); // ET_DYN image without program entrypoint
  assert.equal(dv.getUint32(0x364, true), 0xd65f03c0, 'my_puts terminal RET');
  // Replace terminal RET in the declared my_puts extent with B fib (both
  // are defined ELF functions). 0x10358 - 0x10364 = -12 bytes.
  dv.setUint32(0x364, 0x17fffffd, true);
  await exerciseAarch64Mcp(bytes, async (opened, call) => {
    assert.equal(opened.callgraphEdges, 4);
    const all = await call('search_symbols', { kind: 'function', query: '.', regex: true });
    assert.ok(!all.matches.some((r) => r.address === '0x0'));
    const edge = await call('get_xrefs', { name: 'my_puts', direction: 'from' });
    assert.deepEqual(edge.from.map((r) => r.name), ['fib']);
  });
  // Same form with an in-function B to its own start: a loop is not a call.
  dv.setUint32(0x364, 0x17ffffff, true);
  await exerciseAarch64Mcp(bytes, async (opened, call) => {
    assert.equal(opened.callgraphEdges, 3);
    const edge = await call('get_xrefs', { name: 'my_puts', direction: 'from' });
    assert.equal(edge.fromCount, 0);
  });
});

it('REG-MCP-AARCH64-ELF-TWO-TAILS: preserves both out-of-extent branches of a conditional return', async () => {
  const bytes = decodeAarch64ElfFixture('plt', AARCH64_ELF_PLT_FIXTURE);
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  dv.setUint32(0x348, 0x37000040, true); // tbnz w0, #0, 0x10350
  dv.setUint32(0x34c, 0x14000003, true); // b fib at 0x10358
  dv.setUint32(0x350, 0x14000004, true); // b my_puts at 0x10360
  await exerciseAarch64Mcp(bytes, async (opened, call) => {
    assert.equal(opened.callgraphEdges, 2);
    const entry = await call('get_xrefs', { name: '_start', direction: 'from' });
    assert.deepEqual(entry.from.map((r) => r.name), ['fib', 'my_puts']);
  });
});

it('REG-MCP-AARCH64-ELF-UNAVAILABLE: keeps only proven call edges when worker startup fails', async (t) => {
  const send = McpNodeWorker.prototype.postMessage;
  t.mock.method(McpNodeWorker.prototype, 'postMessage', function (msg, transfer) {
    if (msg.t === 'open') throw new Error('intentional test worker open failure');
    return send.call(this, msg, transfer);
  });
  const bytes = decodeAarch64ElfFixture('plt', AARCH64_ELF_PLT_FIXTURE);
  await exerciseAarch64Mcp(bytes, async (opened, call) => {
    assert.equal(opened.functionDiscovery.complete, false);
    assert.deepEqual(opened.functionDiscovery.reasons, ['arm64-elf-discovery-unavailable']);
    assert.equal(opened.callgraphEdges, 3);
    const xrefs = await call('get_xrefs', { name: '_start', direction: 'from' });
    assert.deepEqual(xrefs.from.map((x) => x.name), ['strlen@plt', 'fib@plt', 'my_puts@plt']);
  });
});

it('REG-MCP-AARCH64-ELF-OPEN-LIFECYCLE: reserves the session budget across concurrent opens and closes cleanly', { timeout: 8000 }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hex-ida-aarch64-open-test-'));
  const files = ['a.elf', 'b.elf', 'c.elf'].map((name) => path.join(dir, name));
  for (const file of files) fs.writeFileSync(file, makeStrippedAarch64Calls().bytes);
  const server = createMcpServer({ rootDir: dir, maxSessions: 1 });
  const send = McpNodeWorker.prototype.postMessage;
  let firstWorker;
  const called = new Promise((resolve) => { firstWorker = resolve; });
  t.mock.method(McpNodeWorker.prototype, 'postMessage', function (msg, transfer) {
    if (msg.t === 'open') firstWorker();
    return send.call(this, msg, transfer);
  });
  const open = (i) => server.handleJsonRpc({
    jsonrpc: '2.0', id: i, method: 'tools/call',
    params: { name: 'open_binary', arguments: { path: files[i] } },
  }).then(parseToolResult);
  const pending = [];
  try {
    const pendingA = open(0);
    pending.push(pendingA);
    await called;
    assert.ok(server.getLiveWorkerCount() >= 1, 'open already owns a tracked worker before installation');
    const pendingB = open(1);
    pending.push(pendingB);
    assert.ok((await Promise.all([pendingA, pendingB])).every((res) => !res.isError));
    assert.deepEqual(server.getSessionKeys(), [fs.realpathSync(files[1])]);
    const pendingC = open(2);
    pending.push(pendingC);
    await server.close();
    assert.equal((await pendingC).isError, false);
    assert.deepEqual(server.getSessionKeys(), []);
    assert.equal(server.getLiveWorkerCount(), 0);
  } finally {
    await Promise.allSettled(pending);
    await server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it('REG-MCP-AARCH64-ELF-UNAVAILABLE: failed native worker construction owns no phantom transport', async () => {
  const builtin = createRequire(import.meta.url)('node:worker_threads');
  const realWorker = builtin.Worker;
  builtin.Worker = class {
    constructor() { throw new Error('intentional test native worker constructor failure'); }
  };
  syncBuiltinESMExports();
  try {
    const bytes = decodeAarch64ElfFixture('plt', AARCH64_ELF_PLT_FIXTURE);
    await exerciseAarch64Mcp(bytes, async (opened, call) => {
      assert.equal(opened.functionDiscovery.complete, false);
      assert.equal(opened.callgraphEdges, 3);
      const r = await call('get_xrefs', { name: '_start', direction: 'from' });
      assert.equal(r.fromCount, 3);
    });
  } finally {
    builtin.Worker = realWorker;
    syncBuiltinESMExports();
  }
});

// Clang/LLD 19 aarch64-linux-gnu, -ffreestanding -fno-pic -O0, linked
// static with and without --no-relax (entry name_of), separate local C stubs.
// const char *const names[2] = {"many", "nine"};
// const char *name_of(unsigned x) { return names[x & 1]; }
// const char *fixed_name(void) { return names[1]; }
// if_name stores either C string in a scalar before returning; say_exact
// returns my_puts("many") + 1; copy_text calls memcpy(out, "setting", 8).
// Negatives: ordinary uint32 blob copies, writable table/string and a const
// table with a second value that is not a mapped string address.
const LINKED_AARCH64_TABLES = {
  tableRelaxed: [
    'H4sIAAAAAAACA6VWT2zbVBj/HDet22pK125KERJxWUGtQFEDCNqhIFcUGKgITQytCJDnJk5nrXYi22WJhoQnLkW7LIIDJ0QPSO0B',
    'iQMS2QEJqQd24NIJ0A4c0m5dU0ACLnRGVOGz/bmxnXUt4rWfv/f93u/74/fynt/7L0y/GGMY8FsMvgbHqjFDri0QPtO9R0FsHOL4',
    '5KAT/wA6AjwB+JAepNC+5ojHkF+r8SFdI35trzRm7xkPjQ+FNM9CSAf9nFpvUtKbHQ+HNB+pwvc7vWnmO+G/N1XSKqApmgyGbJqK',
    'NgembJgn+UfyPd58Ml6md0h3oSRQkigplCMooyjPohwP8J/q9+I3n4e1egKuNRLCtW4G+lM8++P53Z0+eFO5i2PVb1nxJwe7/g9i',
    'ccF27KDPdeCexjc8tthsXuUW4tUGCzbO6zHHZ+TvnT7HdsbrrGD78ZofwNruJWZlF+3PVlO15VWxdr84jZ1wHAngY1z0o7uXJlcw',
    'VltMx+fUX+jTBXa9S7DfOIDv1ODmXfHyOjmWsKZXD/CrU/zL6DvEd1ZjMeuGk+tQ/HMe/+XD8hfj1Rhj3cgegu+8/2QP1+fwM1F+',
    'ZL0XAa5ySwPV4Hq3cZy5Weps52C+BuYDRpho4eza+mtgb7wO9q2zYN9+C+xNEew7ObC35pz6rOx6r5XdSFjZWwNW9nbSym4+aGXv',
    'pKzs1gkrG47JejFXMVcS7PUBjJvA8aRgN3pRD6BGfpN+Gw1ct+2EYHNM968bDJxxMYy1zbrYFQ5jbvcK9i9ojzI9V0YYmPD9uDi4',
    'a/97s5msIwdzurkv6oopzc7L/n6M7jeYVrQLsn6Sn5JnFUnjp6en+MxEOpN+BgjJzUvaHP+urBtKUaMxfuTJx2Yzo/fZ99659mcz',
    'ivfQ6eqfU3474vowsEh19RH+AOGfRPCUi7N755Z/LJ8gvEG4z89QnOVInOeoWn9e/DZJeDmCT7nPVl6/veQ+O9rm4ZV95uE0zcMf',
    'bHgezuwT57LDjrX4g4R/SjjXMRTwB/iC8LcJf4/wsyj9gfkfJlxEORp4X39+ZOL/THwfLxH+W+T7WCb88Vi4ng8JtwgfI/wjwr8k',
    'fJzwzwlvRPhfET7IhvFvCD8Vwb8jvBzBfyB8mQ3Pwxbh30dwSOvFvGRKkDblsglpr58rqqqsoWlUVNxmqM8bpu71PA3u7jPSORgu',
    'Q14uSAvzppgrzOHnUM4boC6YjjgcUZNU2YBZvXhB1sgYzrf+DdyoXhg0nGGxWACPVlDKct51AaXgaUOqeB21IpYWTMMF5LKUM91e',
    'oairkgklXdHMgvNpdmtSZTVXqkCuWKqIunTR67jv6/aoUNBlKe8bYgCi0kPnzf9tDMkTkfNrhu495yJ8LmJ3B+484XtS9H4E99x5',
    'CfL3aa37UvSedO/8x8l/LILf7QiePxC5bbX0Q+4p0d7G455u0GCX+7tt5ffPh0cDtYdumUQc3ye/38b28Z8hf/sA/38BAAyGk1gL',
    'AAA=',
  ].join(''),
  tablePageOffset: [
    'H4sIAAAAAAACA6VWT2zbVBj/HCet22oKa5hShERdVtAqUNQAgnYoyBPlr4rQxNCKAHlu4hRrtRPZLks0JDxxKdqFCg6cED0gtQck',
    'DkhkBySkHuDApdM07cAh7dY1BSTgNh+q8Pn5c2K7Le3ESz5/7/u93/fHz37P7+OXpl9OcBwELQE/gGc1uBFmS4TP9HUoiE1ACq8C',
    '9OAPIBniSSBG9BCFDrRAPI78uk2M6AbxG53SuM41FRkfiWiRh4gO+3m13qKkt5KPRrQYqyLwO7tll3rg/puuGHUwNEMFS7VtzZgD',
    'W7Xs0+JjpX5/Pjk/0/uke1HSKFmUYZRjKGMoz6OcCPGfGfTjt1+E9WYarrXS0rU+DgYX2+3PhI3UEryj3cOxpZ94+WYHS0muZ4d9',
    'fgHhWbzDBxlnIbXU4sFNBbbi2954k5fcIF77E1jfvcyt7qL99dpwY2VNbtxPHAXgC3zox3cvn1nFWHtidnx6wW32Su7bh/C9GpjP',
    'qp/Hy7GMNb1xiF+T4l9B3xGxZymRcK57uY7Ev+DzXzsqfzG1lOCc64Wj8AEwfobx83F+/HkjV1jORJ73vu/Ecs9eDuZrYT7gpMku',
    'zq9vvAnu5lvg3j4P7p13wd2Swb1bBHd7zqvPKWwMOIXNtFO4nXEKd7JOYethp3B32Clsn3QK0Zi8H3MNc2XB3chg3DSOZyW3NYA6',
    'gxr5bXo3WvjcdtKSK3B9f2xycI5hGGuHZ9hVAWPuDEju72iPcf1XT3EwGfgJKWDP/q92O9tEDuZkuS+Zmq3MzqvBeoyvN5jWjIuq',
    'eVqcUmc1xRCnp6fE/GQun3sOCCnOK8ac+KFqWlrFoDHx1NNPzObH/mPd+/vaP+043k+7a7BPBe0Y8+Fgkep6gPCHCP8yhg8znO/s',
    'W8G2fJLwFuEBP09xVmJxXqBqg3kJ2hnCazF8il27eYP2Crsm98zD6wfMw1mah7/56DycOyDOFY+d6PKHCP+KcCE5EvIH+Jbw9wj/',
    'iPDzKIOh+R8lXEY5HrrfYH5U4v9G/ACvEv5n7PtYI/zJRLSeTwl3CB8n/HPCvyN8gvBvCG/F+N8TPsRH8R8JfzWG/0x4LYbfIHyF',
    'j87DNuG/xnDImZWSYiuQs9WaDTm/X6zoumqgadV1XGaoP7Bs0+/5Gtjqs3JFGK1BSS0rC/O2XCzP4edQLVmgL9ieeBzZUHTVglmz',
    'clE1yBgtdf8WLlQ/DBresFwpg08razW1xFxAK/vaUup+R6/L1QXbYoBaU4o265Urpq7YUDU1wy57n2ZWk67qxWodipVqXTaVS36H',
    '3S/rUaFgqkopMOQQRKVH9pv/2ziSp2L71wydey7E+ELM7gudeaLnpPj5CPZdeWnyD2jd81L8nLR//hPkPx7D7yXD+w/ETltd/Qjb',
    'Jfa2iZSvWzTYy97bbv5gf3g8VHvklEnEiQPyB238AP8Z8ncP8f8X8BQ/yFgLAAA=',
  ].join(''),
};

for (const [variant, packed] of Object.entries(LINKED_AARCH64_TABLES)) {
  it('REG-MCP-ELF-STRING-TABLE: preserves real linked O0 string references (' + variant + ')', async () => {
    const bytes = decodeAarch64ElfFixture(variant, packed);
    await exerciseAarch64Mcp(bytes, async (_opened, call) => {
      const textAt = async (query) => (await call('search_symbols', { query, kind:'string' })).matches
        .find(row => row.text === query && row.section === '.rodata')?.address;
      const many = await textAt('many');
      const nine = await textAt('nine');
      const setting = await textAt('setting');
      assert.ok(many && nine && setting);
      const dec = async (name, style = 'ida') => (await call('decompile_function', { name, style })).code;
      for (const name of ['name_of', 'fixed_name']) {
        const code = await dec(name);
        assert.match(code, /static const uint64_t names\[2\]/);
        assert.ok(code.includes('[0] = ' + many + ': "many"'), code);
        assert.ok(code.includes('[1] = ' + nine + ': "nine"'), code);
        assert.doesNotMatch(code, /unk_|0x7f, 0x45, 0x4c, 0x46/);
      }
      const raw = await dec('name_of', 'raw');
      assert.match(raw, /\(a1 & 1\)/);
      assert.doesNotMatch(raw, /names @/);
      if (variant === 'tablePageOffset') {
        const backing = /static const uint8_t unk_200000\[(\d+)\] = \{([^}]*)\}/.exec(raw);
        assert.ok(backing, 'raw decompilation keeps the byte backing');
        assert.ok(Number(backing[1]) >= 392, 'the two uint64 words at 376 and 384 must be present');
        const data = Buffer.from(backing[2].match(/0x[0-9a-f]{2}/g).map(hex => Number(hex)));
        assert.deepEqual(data.subarray(376,392), Buffer.from(bytes.subarray(376,392)));
      }
      const branch = await dec('if_name');
      assert.ok(branch.includes(many + ': "many"') && branch.includes(nine + ': "nine"'), branch);
      assert.doesNotMatch(branch, /unk_/);
      const callPlusOne = await dec('say_exact');
      assert.match(callPlusOne, /return my_puts\([^\n]+\) \+ 1;/);
      assert.ok(callPlusOne.includes(many + ': "many"'), callPlusOne);
      assert.doesNotMatch(callPlusOne, /my_puts\("/);
      const copy = await dec('copy_text');
      assert.ok(copy.includes('memcpy(a1, (void *)' + setting + ', 8);'), copy);
      assert.ok(copy.includes(setting + ': "setting"'), copy);
      assert.doesNotMatch(copy, /unk_/);

      for (const name of ['copy_raw', 'copy_mutable', 'read_mutable_table', 'read_broken_table']) {
        assert.doesNotMatch(await dec(name), /names @|: "setting"|: "writable"|: "many"|: "nine"/);
      }
    });
  });
}

it('REG-MCP-ELF-STRING-TABLE: does not guess an ambiguous object or a wider index', async () => {
  const { projectElfStringDisplay } = await import('../js/decompiler/elf-string-display.js');
  const { openBinary } = await import('../js/binary/index.js');
  const bytes = new Uint8Array(decodeAarch64ElfFixture('tablePageOffset', LINKED_AARCH64_TABLES.tablePageOffset));
  const image = openBinary(bytes, { strings:true, _engine:'js' });
  const sym = image.symbols.find(s => s.name === 'names' && s.kind === 'object');
  assert.ok(sym && sym.size === 16n);
  const tableVA = sym.address;
  const ident = 'unk_' + tableVA.toString(16);
  const initial = Array.from(bytes.subarray(Number(image.addressToOffset(tableVA)),
    Number(image.addressToOffset(tableVA)) + 16), x => '0x' + x.toString(16).padStart(2, '0')).join(', ');
  const code = (mask) => [
    '_Alignas(16) static const uint8_t ' + ident + '[16] = { ' + initial + ' };',
    'int64_t lookup(uint32_t a1)',
    '{',
    '    return *(uint64_t *)((uint64_t)' + ident + ' + 8ULL * (a1 & ' + mask + '));',
    '}',
  ].join('\n');
  assert.match(projectElfStringDisplay(code(1), { image, bytes, strings:image.strings }), /names @/);
  const reserved = { ...image, symbols:image.symbols.map(s => s === sym ? { ...s, name:'while' } : s) };
  assert.equal(projectElfStringDisplay(code(1), { image:reserved, bytes, strings:image.strings }), code(1));
  const ambiguous = { ...image, symbols:[...image.symbols, { ...sym, name:'alternate_names' }] };
  assert.equal(projectElfStringDisplay(code(1), { image:ambiguous, bytes, strings:image.strings }), code(1));
  const overlaps = { ...image, symbols:[...image.symbols, { ...sym, name:'tail_alias', address:tableVA + 8n, size:8n }] };
  assert.equal(projectElfStringDisplay(code(1), { image:overlaps, bytes, strings:image.strings }), code(1));
  assert.equal(projectElfStringDisplay(code(3), { image, bytes, strings:image.strings }), code(3));
  const fixed = code(1).replace('*(uint64_t *)((uint64_t)' + ident + ' + 8ULL * (a1 & 1))',
    '((uint64_t *)' + ident + ')[0]');
  assert.match(projectElfStringDisplay(fixed, { image, bytes, strings:image.strings }), /names @/);
  const unaligned = fixed.replaceAll(ident, 'unk_' + (tableVA + 1n).toString(16));
  assert.equal(projectElfStringDisplay(unaligned, { image, bytes, strings:image.strings }), unaligned);
  const padded = fixed.replaceAll(ident, '__hex_unk_ro_' + tableVA.toString(16));
  assert.notEqual(tableVA & 15n, 0n, 'fixture must need an alignment prefix');
  assert.equal(projectElfStringDisplay(padded, { image, bytes, strings:image.strings }), padded);
  const relocated = { ...image, relocations:[{ type:1031, address:tableVA, source:'PT_DYNAMIC-RELA' }] };
  assert.equal(projectElfStringDisplay(code(1), { image:relocated, bytes, strings:image.strings }), code(1));
});

// Freestanding Clang/LLD 19.1.7 (-target aarch64-linux-gnu -O2, static ELF).
// uint64_t combine_three(uint64_t a, uint64_t b, uint64_t c) { return (a + 3*b) ^ (c*5); }
// volatile uint64_t g_counter = 17;
// uint64_t use_three(uint64_t a, uint64_t b, uint64_t c) {
//   g_counter = combine_three(a,b,c); return g_counter + 9;
// }
// Both functions are noinline. ADRP targets 0x220000, while .data's PT_LOAD starts at g_counter.
it('REG-MCP-MAPPED-ADRP-STORAGE: restores the IDA operands without changing the raw producer', async () => {
  const packed = [
    'H4sIAAAAAAACA6VUz2sTQRR+s5ukW0SpNmhPug0RIsrSIPjroC1URQi27qm3dZOM7dJmIpuJRnJwvQm5tCf/AC9NTj0IetLWo3d7',
    'thHBo2IvQcI6Sd6k2U2qSB/JfPu+ed+bx755+/x25o5CCEhT4C10vHdkuuvPIr+t9kMEdw2iYh0Ta0z4kYG4WdADOIWpJWoYR1B3',
    'YHoAlzB+qV8a6a/RwP50ALcweguGdZ1aNQXrUBJBhGB9UvfgG8/H4P8tFSG1e5pS0wjUgIx/2lat3Xb1Q72twkbL91+9BFiHKGlp',
    '0bkWnIeNdnVnU8Z8V6HxRSWNPVVpNFW10dEAubUrXthA3Pv6Q+KZO4pnJiKeub9AurmbIveLqGc2Y575S+Q5p6uf3/z2J/YE3+zm',
    'jYu8k439hbn663HPbFc/bn71/TMnZeEZh61S94Y+T7OOzfRMZl5PXzfSxlVAJrdms2X9CXVLTpHhnp66fDGbvvCX99Hr908/zB/D',
    'Xdk/aSfwNsr+SOvVqQ7lj4v/qYE8ceQTyK8hn0T+UjeXMtT/Kxi/jvEp5O8iL+diUR5scFrhYORtboORKxYKlAm39KzA7azAlRJ3',
    'e089hEdOhZddauQgWYFkvvMTqqzDqMVXXEqhXJJPy1auWGaculBmq6z4lFkOyzsuzXGwStx2ORzdyMBsBOcpPEc9i4T8MdTLjhzM',
    'VXieRvvHUT8T4idQf3NEvYN4untLhm0RyR/ox/C7Ic+fQjw78jaJ7xeSM4ec35/zQ/SPkbz/D/0fDOKlZYAFAAA=',
  ].join('');
  const bytes = decodeAarch64ElfFixture('mappedAdrpStorage', packed);

  // Exercise separate cold sessions in both orders as well as both warm paths.
  for (const first of ['ida', 'raw']) {
    await exerciseAarch64Mcp(bytes, async (_opened, call) => {
      const get = (style) => call('decompile_function', { name:'use_three', style });
      const firstResult = await get(first);
      const ida = first === 'ida' ? firstResult : await get('ida');
      const raw = first === 'raw' ? firstResult : await get('raw');
      assert.equal(ida.completeness, 'partial');
      assert.match(ida.code, /g_counter = combine_three\(a1, a2, a3\);/);
      assert.match(ida.code, /64-bit access at 0x220208; source type unknown/);
      assert.match(ida.code, /return g_counter \+ 9;/);
      assert.equal(raw.completeness, 'partial');
      assert.match(raw.code, /combine_three\(\/\* arguments unknown \*\/\)/);
      assert.doesNotMatch(raw.code, /source type unknown|extern volatile[ ]+[A-Za-z_0-9]+[ ]+g_counter/);
      assert.equal((await get('raw')).code, raw.code, 'preview cache must not replace raw output');
      assert.equal((await get('ida')).code, ida.code, 'raw cache must not replace the IDA preview');
    });
  }
});


// Source-authored display input: struct Cfg { char label[8]; unsigned mode; };
// static const Cfg initial = { "setting", 49 }; memcpy(out, &initial, 12);
// Exercise the same public projection used by IDA display without assuming
// metadata rows or strings from an unrelated binary.
it('REG-MCP-ELF-READONLY-COPY-DISPLAY narrows a named read-only byte copy, without guessing a type', async () => {
  // Reporting-only controls: the returned code remains untouched.
  const rawDisplay = 'int sample(void) { return 1; }';
  const changedDisplay = rawDisplay + ' /* display annotation */';
  assert.equal(mcpIdaDisplayApplied(rawDisplay, rawDisplay, { code: changedDisplay, applied: false }), true);
  assert.equal(mcpIdaDisplayApplied(rawDisplay, rawDisplay, { code: rawDisplay, applied: false }), false);
  assert.equal(mcpIdaDisplayApplied(rawDisplay, changedDisplay, { code: changedDisplay, applied: false }), true);
  assert.equal(mcpIdaDisplayApplied(rawDisplay, rawDisplay, { code: rawDisplay, applied: true }), true);
  const { projectElfStringDisplay } = await import('../js/decompiler/elf-string-display.js');
  const data = [0x73, 0x65, 0x74, 0x74, 0x69, 0x6e, 0x67, 0x00, 0x31, 0x00, 0x00, 0x00];
  const hex = value => '0x' + value.toString(16).padStart(2, '0');

  const section = {
    name:'.rodata', type:1, source:'section-header', index:2, fileOffset:0n, fileSize:128n,
    address:0x100n, size:128n, perms:{ read:true, write:false, execute:false },
  };
  const cfg = { name:'initial', kind:'object', defined:true, address:0x110n, size:12n, sectionIndex:2 };
  const baseImage = {
    format:'elf', arch:'arm64', bits:64, endian:'little', metadata:{ type:3 },
    sections:[section], segments:[{ ...section, source:'PT_LOAD' }],
    symbols:[cfg], imports:[{ name:'memcpy' }], relocations:[],
  };
  const bytes = new Uint8Array(128);
  bytes.set(data, 16);
  const records = [{ address:0x110n, section:'.rodata', encoding:'utf8', text:'setting' }];
  const rawFor = ({ name='initial', alias='', prefix=[], count=12, extra='', prelude='', trailer=[0xee, 0xff] } = {}) => {
    const source = [...prefix, ...data, ...trailer].map(hex);
    const head = '_Alignas(16) static const uint8_t ' + name + '[' + source.length + '] = {';
    const decl = source.length <= 16 ? [head + ' ' + source.join(', ') + ' };']
      : [head, '    ' + source.slice(0, 16).join(', ') + ',', '    ' + source.slice(16).join(', '), '};'];
    return [
    '#include <stdint.h>',
    ...decl,
    ...(alias ? [alias] : []),
    'extern uint64_t memcpy();',
    prelude,
    'void set_cfg(void *a1)',
    '{',
    '    memcpy(a1, initial, ' + count + ');',
    extra,
    '}',
    ].join('\n');
  };
  const run = (code=rawFor(), image=baseImage, strings=records) => projectElfStringDisplay(code, { image, bytes, strings });
  const before = rawFor();
  const expected = '_Alignas(16) static const uint8_t initial[12] = { ' + data.map(hex).join(', ') +
    ' }; // source @ 0x110; NUL-terminated byte prefix: "setting"';
  const result = run();
  assert.ok(result.includes(expected));
  assert.ok(result.includes('    memcpy(a1, initial, 12);'));
  const typed = before.replace('extern uint64_t memcpy();', 'extern void* memcpy(void*, const void*, __SIZE_TYPE__);');
  assert.ok(run(typed).includes(expected));
  assert.ok(!run(typed.replace('const void*', 'float*')).includes(expected));
  assert.ok(!result.includes('0xee'));
  assert.equal(run(rawFor({ extra:'    /* memcpy(initial, unknown, n); */' })).includes(expected), true);
  const staticCopy = rawFor({ name:'unk_100', prefix:Array(16).fill(0) })
    .replace(', initial, 12', ', (void*)((uint64_t)unk_100 + 16), 12');
  assert.ok(run(staticCopy).includes(expected));
  const typedCopy = staticCopy
    .replace('extern uint64_t memcpy();', 'extern void* memcpy(void*, const void*, __SIZE_TYPE__);')
    .replace('    memcpy(a1,', '    v5 = ((uint64_t)memcpy((void*)a1,')
    .replace(', 12);', ', 12));');
  assert.ok(run(typedCopy).includes(expected));
  assert.ok(run(typedCopy).includes('v5 = ((uint64_t)memcpy((void*)a1, (void *)initial, 12));'));
  assert.equal(run(typedCopy.replace(', 12));', ', 12);')), typedCopy.replace(', 12));', ', 12);'));
  assert.ok(run(staticCopy.replace('+ 16)', '+ 0x10)')).includes(expected));
  assert.ok(run(staticCopy).includes('    memcpy(a1, (void *)initial, 12);'));
  const assignedCopy = staticCopy.replace('    memcpy', '    uint64_t t0;\n    t0 = memcpy');
  assert.ok(run(assignedCopy).includes('    t0 = memcpy(a1, (void *)initial, 12);'));
  const alias = rawFor({
    name:'__hex_unk_ro_10d', alias:'#define initial (__hex_unk_ro_10d + 16)', prefix:Array(16).fill(0),
  });
  assert.ok(run(alias).includes(expected));
  assert.ok(!run(alias).includes('__hex_unk_ro_10d'));

  for (const raw of [
    rawFor({ count:11 }), rawFor({ count:'n' }), rawFor({ count:'012' }),
    rawFor({ extra:'    emit(initial);' }),
    rawFor({ extra:'    void (*memcpy)(void *, const void *, int) = fallback;' }),
    rawFor({ prelude:'#define memcpy(a,b,c) replacement(a,b,c)' }),
    rawFor({ prelude:'#define JOIN(a,b) a ## b' }),
    rawFor({ prelude:'// continued comment ??/' }),
    before.replace('extern uint64_t memcpy();', ''),
    before.replace('void *a1)', 'void *a1, copier memcpy)'),
    before.replace('0x31', '0x32'),
    alias.replace('+ 16)', '+ 15)'),
    staticCopy.replace('+ 16)', '+ 17)'),
    staticCopy.replace('+ 16)', '+ 016)'),
    alias.replace('+ 16)', '+ 016)'),
    staticCopy.replace('unk_100[30]', 'unk_100[030]'),
    staticCopy.replace('+ 16)', '+ n)'),
    staticCopy.replace('void set_cfg(void *a1)', 'void set_cfg(void *a1, int initial)'),
    staticCopy.replace('    memcpy(a1', '    emit(unk_100);\n    memcpy(a1'),
    before.replace('initial[14]', 'initial[12]'),
  ]) assert.equal(run(raw), raw);
  for (const image of [
    { ...baseImage, imports:[] },
    { ...baseImage, symbols:[cfg, { name:'memcpy', defined:true }] },
    { ...baseImage, symbols:[cfg, { ...cfg }] },
    { ...baseImage, symbols:[cfg, { ...cfg, name:'alias', address:0x116n }] },
    { ...baseImage, sections:[{ ...section, perms:{read:true, write:true, execute:false} }] },
    { ...baseImage, segments:[{ ...baseImage.segments[0], fileOffset:1n }] },
    { ...baseImage, relocations:[{ address:0x11an, type:257 }] },
  ]) assert.equal(run(before, image), before);
  assert.equal(run(staticCopy, { ...baseImage, symbols:[{ ...cfg, name:'while' }] }), staticCopy);
  assert.equal(run(staticCopy, { ...baseImage, symbols:[{ ...cfg, name:'UINT64_MAX' }] }), staticCopy);
  assert.equal(run(before, baseImage, []), before);
});

// Self-authored static AArch64 ELF, linked with Debian clang-19 / ld.lld-19
// 19.1.7. Compile flags: --target=aarch64-linux-gnu -std=c17 -O2
// -ffreestanding -fno-stack-protector -fno-unwind-tables
// -fno-asynchronous-unwind-tables; one gets -gdwarf-4 -fdebug-compilation-dir=.
// Link: -m aarch64elf -static -e _start -z max-page-size=4096 --build-id=none.
// Tested callers and callees are byte-identical at the same addresses.
// The signed, zero-arg and variadic functions are intentionally not admitted.
// typedef unsigned long u64;
// #define KEEP __attribute__((used, noinline))
// #define SPILL __attribute__((used, noinline, optnone))
// SPILL u64 three_spill(u64 a, u64 b, u64 c) { return a + b * 3UL + c * 5UL; }
// KEEP u64 forward_three(u64 a, u64 b, u64 c) { return 1UL + three_spill(a, b, c); }
// SPILL u64 no_input(void) { return 17UL; }
// KEEP u64 forward_const(u64 x) { return no_input() + x; }
// SPILL u64 variadic_prefix(u64 a, ...) { return 3UL * a; }
// KEEP u64 forward_variadic(u64 a, u64 b, u64 c) { return 1UL + variadic_prefix(a, b, c); }
// SPILL long signed_spill(long a, long b, long c) { return a + b + c; }
// KEEP long forward_signed(long a, long b, long c) { return 1L + signed_spill(a, b, c); }
// volatile u64 sample;
// KEEP void _start(void) {
//   sample = forward_three(11UL, 22UL, 33UL);
//   sample += forward_const(41UL);
//   sample += forward_variadic(4UL, 8UL, 12UL);
//   sample += (u64)forward_signed(0L, 1L, 2L);
// }
it('REG-MCP-DWARF-FORWARDED-OPERANDS: only IDA reuses explicit C call operands', async () => {
  const packed = {
    authoredForwardedDwarf: [
      'H4sIAAAAAAACA61YX2xTVRj/zr27t3/Xbe1kW9jkDkccIpXB+DfWUcZAKSPQQpTExNJu3Vbd2qXtYAaM180XRWMWHyDyR6M8wOTBN',
      '0mICj7x4IOQaEh8GTBAHmEPWs0yv3PvOe3tbTtG4sl6vvP9+X3nO+fc7zv37v1dvbsFQoA3Ab4HyqluReP9TH6jKmeCsi0gYV8JDp',
      'CRrzDY+UEpoPXMNadWZkcYLt+UAnqY2XMK1XmcZNTXKAX0ApNfKIGjsYLI5C8ohRQK4+O44P1MvwzP3hYm4eZMFWTvOCB71wLZP6v',
      '82UcOf/ZtUG+1NtvPPLL4s9M4VnCMtlPXxPDv88d/ujQvwtTjhYVTuDlT88evX6RyRVBv6fofL82hP2ozJ8L0P2h3ZDeO0e/88Z81',
      '2wVRvPlwhep7sFz13a9TfbMe1XevSvXddai+OxbVNyOqvodvQvbBG5C9fxCys/she28vxvgqxroTsjNhjDXsz4JkPYm+CuJ6ZIqr3',
      'BqtxHaSrg+Qmtc2Z/JhXNMRooauC2poZYUa+gHtPADfHZkgWUVCOfJDEzuyBG0m8GclcFIFNTSE+ttM14x8N+i6GXHFNNXdZToqo7',
      'xxr+g5teeeW/6cHODDXkYrYI4c+NJ8wMXAYClgcAnAUClgqAh4iNH+fKh8OJoT9fHh+KLR/8Lo7bwvPpx9RmCwFDC4BGCoFLB42dU',
      'skxtJLlQ+bCWLhVoMDJYCBpcADJUCFodKasgql0cSXdV1y101xI2FQ2gH0bXHs72hw7HNIdRj/dkIe/DBrliGRHRRKRa0FjTqcjhw',
      'KHsJBfrrT3U36OoXGygcwCKBUK+LqAMrsnV51vbRBCFtnhqMz/7xBEHTqW6czeGFMu6cCAAdUImG4CoxMbWDRpFXaivJYN8EL7Hlt',
      'prqrvAcDrbTfai0ibywij10u/Zjd4pqBGkaicUqcyBNB5JspL1ETS3CVL3HyFV3GjlrV44D+RPmg8ZPRui1QOQeXsQ9eXYrdp15No',
      'VdV461vY7daebJTg6I+CzZSRBJ0E5CSEK4jReY3qpFe4X2FgqWLzNFixbCAO2t2iTfYrcvxzorcH+uMVuQf2WjQ5o7ujnEpi1QnLp',
      'CPDm2EuQWt3GJ12lv1/z/xZeos+sIW6LOxglbosbaDiK7zr3oEuVOpn9Zi4mWJOKoFw0Hwjn9QDinH4jGgTxUEO0Z2jupxvo1YdHq',
      '7B88Wp2tFVi0Gmt7iNrM4tG6+PvJCW2mMO1dti+QnM0BQ0J1M+LIbvRBtoGtCd1ezrsVqleD7T2U3cjLSDvCSCdFbQHbGgxr1gD4j',
      'Dol66m2TX8LwVsShpOJQRhIpo5FUv3hzFAqFoMIpCMjo8Mx0NhwejQ+PAxeSMSOrY1E42sH4uOZsVTM2wdR6IN0fDAR62dG43A0ko',
      'pH+uN94dFUDA0hnM5EUpncBH3JRDoDPbFoPJJQ+oYjiUHlaCyVjicTSttWb5t3s9K6YU20bTWMbWrPgfQpYCyhDxQt5EQyHE+MjuV',
      'd85nxHoon3omlOhQ2TW9vD3O+lIn1VkvfgbBVYMqQE887VzB5IxS+t/HbsMelFOiNqU3ba86m6vPCuYpaxhsTkucfbcZ81K5UZ5Py',
      'ecV5+Zy1cH5jBurzXyNGvTHvjPNzvTFbSsU/VAbP4zI+v6XidBBadeluEkL+dVVSQvT3WFLiQdKaTeC7ukzaaH8ibZUD0raAtDkg7',
      'QxIuwLSjoDkdQQkkCelTvuE1IHqV5BvlO2TEkxKrQjZgLJmzeaqtMku9LildpSsZqjtiPIhv57xHYjoQr4zIHUHJH9A2sAUfjSkin',
      'aN/1By2q9KdvmJVIk6uzyBdK9k/0CqxH6P1qOtW5e5NZlblxHZcVVwguH7pOjK1S7jxwtmuYdp+Y7wtox95Zjf+xvA+HGQb43sujc',
      '3/XmWiuQr9QIPGZN8ldZbiuxbC786cm2NfqJFci/+3IZ18fzpYPKivGFyc74EmdycL2EmN+dHksnNeaEyuTkfPmVycx6cZXLz8/8N',
      '/moM55LbEW8mNp4BbzSdBm9/LDo2GB5O9vFhJBpNxY5yLp4YSPJxOpMCb19yZCSWyHDZQCoyEst5iSdwnH53JBOJIh1CgD7SaYkca',
      'xmHlv7Sf8Y6X3gVFFVZvYCbq3xRDS64FUx1nF0J7I75fxoxfiMbv6vN39O5d/XCZmFnlssgnl8ilHzCzbyTzV/UGH6fUByvsdWVwe',
      '9jKfobLI5fVQa/km2IIi6Ob2OydSZ5N0vhW2Xm57SzDL7WrtOup+B3lYn/MMP7yeL7HyqDP+3QaRVZfP1v6VW1qF106vRvkj9nh2F',
      '+XhcGSlZfgK9chZ+z5eYfLYOvZ/+3mn4K/j8ofKKOCBMAAA==',
    ].join(''),
    authoredForwardedPlain: [
      'H4sIAAAAAAACA6WUz2vTcBTAX5p1rU6Y21AnKsu04ERXHYq/MBp1zoMVsQoKIlnaZmu0TUuS/ZAKfpk356UnBa87bMODN0/+mH+B7',
      'qAeu9/uOHaKUOo3zUuXxE4RH01f3uf9yPt+8/J9ciXWF2AYcCQAb8GySCtXtQXk+WAthLLTEKT/IfrfSO0GV5wAnEe3Y2lHhzGOwb',
      'wN4Tz6LsY7GrZv5AXd/hbOoyeQT9TJs3oFFvkBzqvB25+Td3PJSDXCv0vlKXwpNYM51wTmfAjMH82CudokmA+AzHZ1bn21GhLMaXr',
      'P0XsaW/zIil/LhQ9TZRaKa5XKC7o5xXJhZtLiXIDM2v73U+u0nhWzzsL0TxrX30fvad1y4VM1tsKyX1Y6CL+8h/BLuwi/2Eb4hWbC',
      'zzcRfi5E+BJL+JV7YC7fAXPpFpiLN8BcuEZ7vEp7vQxmSaS9ioIJwfA4reXpa9XX12ZrDDNbxq31AdX+ta37alhr6mdIfCZA4vsbS',
      'NxZ3zsa1wbwpn+MMbkg9VM7PXbRZGjsGL3CDIwTIPE09X9HXye1L4HtK7Ed05ZvHn0Ws2z3XlVfVExRH8raWa5XTiiSysVivVzPmW',
      'hP9BQgSWYkdZAbljVdyano47qOH070HPrD+7fne63i523odebVkZ349fnncTe4h3ZD9tKr1VXnBPIu5M+RtyM/iXwCuTPnF5C/Rh5',
      'Bfh35Z+S3kd9HHmn11leRn0N+BHkBedoX/wy5c848Rl6kV4trH2rfY9SQRw2IJnQdoslcNiur1NIfZQ0pQXVaNzT7ztagyiPdUkLp',
      'HlBGjSFNjiYhMgqRlPUz0posi3peyWRgIKeNSFpKrDJQc6Ki5oeMGk7mVN2AYUlTpJSSFPOaTOvVvA4HXRlU5ZSvpA1B1A1JM0CXs',
      'vmMDP8tjPssc59//nMPpcGXH8I9rU2UM2+s7/yD+vY2fP4xf2OYf75Ov269w57y30TA/DQGNuI57zzfmZt9db8GgElc6NFNnu/IwU',
      '3yv2H+y7/k/wJl2rcmMAcAAA==',
    ].join(''),
  };
  for (const [fixture, bytes] of Object.entries(packed)) {
    for (const first of ['raw', 'ida']) {
      await exerciseAarch64Mcp(decodeAarch64ElfFixture(fixture, bytes), async (_opened, call) => {
        const get = (style, name = 'forward_three') => call('decompile_function', { name, style });
        const initial = await get(first);
        const ida = first === 'ida' ? initial : await get('ida');
        const raw = first === 'raw' ? initial : await get('raw');
        const hasDwarf = fixture === 'authoredForwardedDwarf';
        if (hasDwarf) {
          assert.match(ida.code, /\bthree_spill\(a1, a2, a3\)/);
        } else {
          assert.match(ida.code, /\bthree_spill\(\s*(?:\/\* arguments unknown \*\/\s*)?\)/);
        }
        assert.match(raw.code, /\bthree_spill\(\s*(?:\/\* arguments unknown \*\/\s*)?\)/);
        for (const [caller, callee] of [
          ['forward_const', 'no_input'],
          ['forward_variadic', 'variadic_prefix'],
          ['forward_signed', 'signed_spill'],
        ]) {
          const shadow = await get('ida', caller);
          assert.match(shadow.code, new RegExp('\\b' + callee + '\\(\\s*(?:/\\* arguments unknown \\*/\\s*)?\\)'));
        }
        assert.deepEqual(await get('raw'), raw);
        assert.deepEqual(await get('ida'), ida);
      });
    }
  }
});

// REG-ELF-REL32-STRINGS (#10101). Independent AArch64 ET_EXEC assembled
// with clang 19 and ld.lld --no-relax -static -e _start. choose uses
// CMP #3 / B.HI / ADR / LDRSW [X8,W0,UXTW #2] / ADD X0,X8,X9.
// record copies one Q register. scan tests each LDRB with CBNZ.
// _start calls a bare RET then reads W0 with ADD W1,W1,W0,SXTB.
it('REG-ELF-REL32-STRINGS: linked display uses validated string, input and caller evidence', async () => {
  const bytes = gunzipSync(Buffer.from(
    'H4sIAAAAAAAAA6WUPWgUQRTH3+xtPg5FY0gwBOHmIEUUXBJRjKKwRRSEaww2Vsne7iR7xt1JdickgYBbBmy0SmNhbS1oYXGldjaKhYWFglhY2CSCOM64by67S6KID97+3/vte7tvZ+bu3rXWdYsQMGbBM9BZlzR/5y7ymVqvRLEZsNV1APqgX+V2oc4FWtIPyI0OohLs2zda0gUcaaE3Guld+0r3myXdwmqjpu/mJxH0w7+b1/YDtrgUdu4s341iDpEXb8I6TwLgMQOxzkGECWOwyNcSXf9FSvlV+Tfle8obR2H1JcCtBq29mZS7Q/Xbj58Dqd/v1ubfZlI+gK79UMfbKiaDcBpudK9Cll3R7HMNngBkc/VRVy/4iVdSXtAcfuxOfZfypI7dRjb3U8qdZkaPuKr2o4rVu3fUKCOtTrzMkst0lrU7XkxbrVk6fcmZdi7+4Xvz1bJ662nMxruU0BIfUD5cqJ9Efgz5NvIR5KPIHyEfQz6O/Clyc06ayF8gN2fmLHJzTk+ZgZyEB57wwBFsQ4Dj8yhisQrSzUh4baVhKpI8yhUmNmAiAD/kPGWQMF9vbup7sYpXeCJgxUtTtcl8bSmE+VR4Cv2/EXQLc0ooap67lfqhSl7HfnOm938Heb5Vqbcr+XHsn6rw99g/fsC8RR0rzF60PSx4h7meT/91mP00+02RV+01PvTcIe83duaQfgvh+b/0/wKM+IMH+AQAAA==', 'base64'), { maxOutputLength: 1272 });
  assert.equal(createHash('sha256').update(bytes).digest('hex'), '85728b8cc32cefdf22ce30cc22d4cfff026e425ef0d3698b4771c9e82f3a79c9');
  await exerciseAarch64Mcp(bytes, async (_opened, call) => {
    const view = async (name, style = 'ida') => (await call('decompile_function', { name, style })).code;
    const choose = await view('choose');
    assert.match(choose, /"one", "two", "three", "four"/);
    assert.match(choose, /return "many";/);
    assert.match(choose, /return strings_[0-9a-f]+\[a1\];/);
    assert.doesNotMatch(choose, /0x7f, 0x45|unk_/);
    assert.match(await view('record'), /__builtin_memcpy\(.*"abcdefghijklmno", 16\)/);
    assert.match(await view('report'), /scan\("word"\)/);
    const inferred = await call('decompile_function', { name:'_start', style:'ida' });
    if (inferred.completeness === 'partial') assert.ok(inferred.lossReasons.includes(inferred.reason));
    assert.match(inferred.code, /passthrough\((?:0xFA|250)\)/i);
    assert.match(await view('_start'), /scan\(choose\(2\)\)/);
    assert.match(await view('passthrough'), /return a1;/);
    assert.doesNotMatch(await view('passthrough', 'raw'), /return a1;/);
    assert.doesNotMatch(await view('choose', 'raw'), /strings_[0-9a-f]+\[/);
  });
  // PR10314-Q-COPY-STAGING: the same exact immutable source and
  // destination can arrive as a private 128-bit load/store pair.
  // Keep the old byte-evidence proof, never infer an absolute pointer
  // from another spelling or remove a live or narrower temporary.
  const { projectElfStringDisplay } = await import('../js/decompiler/elf-string-display.js');
  const { openBinary } = await import('../js/binary/index.js');
  const exactImage = openBinary(bytes, { strings:true, _engine:'js' });
  const qBacking = Array.from(bytes.subarray(0, 0x130), value =>
    '0x' + value.toString(16).padStart(2, '0')).join(', ');
  const load = '    tmp = __hex_a64_load_q((void *)((uint64_t)unk_200000 + 288));';
  const store = '    __hex_a64_store_q((void *)((uint64_t)a1 + 8), tmp);';
  const staged = [
    '_Alignas(16) static const uint8_t unk_200000[304] = { ' + qBacking + ' };',
    'void copy(void *a1)', '{', '    unsigned __int128 tmp;', load, store, '}',
  ].join('\n');
  const render = (code, image = exactImage, file = bytes) => projectElfStringDisplay(code,
    { image, bytes:file, strings:image.strings });
  const copyPattern = /__builtin_memcpy\(.*"abcdefghijklmno", 16\)/;
  assert.match(render(staged), copyPattern);
  for (const code of [
    staged.replace(store, store + '\n    consume(tmp);'),
    staged.replace(store, '    work();\n' + store),
    staged.replace('    unsigned __int128 tmp;', '    {\n        unsigned __int128 tmp;\n    }'),
    staged.replace('unsigned __int128 tmp;', 'uint64_t tmp;'),
    staged.replace(store, store.replace('tmp', 'other')),
    staged.replace(load, load.replace('unk_200000 + 288', 'unk_200000 + a2')),
  ]) {
    const view = render(code);
    assert.doesNotMatch(view, copyPattern);
    // The old independent address annotation may still apply to a
    // load. Never discard either operation or its private carrier.
    assert.match(view, /tmp = __hex_a64_load_q\(/);
    assert.match(view, /__hex_a64_store_q\(.*,(?: tmp| other)\);/);
    if (code.includes('consume(tmp)')) assert.match(view, /consume\(tmp\)/);
    if (code.includes('work();')) assert.match(view, /work\(\);/);
  }
  const relocatedCopy = { ...exactImage, relocations:[...exactImage.relocations, { address:0x200120n, type:1031 }] };
  assert.equal(render(staged, relocatedCopy), staged);
  const writableCopy = { ...exactImage, sections:exactImage.sections.map(s =>
    s.name === '.rodata' ? { ...s, perms:{ ...s.perms, write:true } } : s) };
  assert.equal(render(staged, writableCopy), staged);
  const nonNul = Buffer.from(bytes);
  nonNul[0x12f] = 0x78;
  assert.equal(render(staged, exactImage, nonNul), staged);

  // REG-ELF-RET-LOW (#10101). Same MOV and BL, but ADD consumes W1
  // instead of W0. No evidence remains that the empty leaf takes X0.
  const ignored = Buffer.from(bytes);
  assert.equal(ignored.readUInt32LE(0x1c8), 0x0b208021);
  ignored.writeUInt32LE(0x0b218021, 0x1c8);
  await exerciseAarch64Mcp(ignored, async (_opened, call) => {
    const caller = await call('decompile_function', { name:'_start', style:'ida' });
    assert.match(caller.code, /passthrough\(\/\* arguments unknown \*\/\)/);
  });
  // An extra read beyond the first NUL needs the original backing address.
  const overread = Buffer.from(bytes);
  assert.equal(overread.readUInt32LE(0x1a4), 0x38401509);
  overread.writeUInt32LE(0x39400509, 0x1a4); // LDRB W9,[X8,#1], no post-increment
  await exerciseAarch64Mcp(overread, async (_opened, call) => {
    const report = await call('decompile_function', { name:'report', style:'ida' });
    assert.doesNotMatch(report.code, /scan\("word"\)/);
    assert.match(report.code, /0x[0-9a-f]+: "word"/);
  });
  const broken = Buffer.from(bytes);
  broken.writeInt32LE(0x7fffffff, 0x150);
  assert.equal(broken.readUInt32LE(0x1c8), 0x0b208021);
  broken.writeUInt32LE(0xd503201f, 0x1c8); // NOP instead of signed low-byte consumption
  await exerciseAarch64Mcp(broken, async (_opened, call) => {
    const view = await call('decompile_function', { name:'choose', style:'ida' });
    assert.doesNotMatch(view.code, /return strings_[0-9a-f]+\[/);
    const ret = await call('decompile_function', { name:'passthrough', style:'ida' });
    assert.doesNotMatch(ret.code, /return a1;/);
  });
});

it('REG-ELF-O0-SLOTS: reject overlap, escaped addresses and conflicting object aliases', async () => {
  const { displayStackSlots, displayGlobalSlots, displayFrameSave } =
    await import('../js/decompiler/linked-arm64-display.js');
  const slot = '((uint32_t *)(stack_frame + 32))[-3]';
  const body = 'void probe(void)\n{\n    uint8_t stack_frame[32];\n    ' + slot + ' = 1;\n';
  assert.match(displayStackSlots(body + '}'), /uint32_t frame_m12;\n    frame_m12 = 1;/);
  for (const extra of ['call(stack_frame);', '((uint64_t *)(stack_frame + 32))[-2] = 0;', 'call(&' + slot + ');']) {
    const source = body + '    ' + extra + '\n}';
    assert.equal(displayStackSlots(source), source);
  }
  const raw = [
    '/* globals */', 'static uint32_t __hex_global_220000_buf[1024] = {0};',
    '#define global_220000 __hex_global_220000_buf',
    'extern uint32 total; /* hex: named global storage at 0x220760 */',
    '    global_220000[472] = global_220000[471]; // global_220000[472]',
  ].join('\n');
  const obj = { name:'total', address:0x220760n, size:4n, defined:true, kind:'object' };
  assert.match(displayGlobalSlots(raw, { symbols:[obj] }), /total = global_220000\[471\]; \/\/ global_220000\[472\]/);
  assert.equal(displayGlobalSlots(raw, { symbols:[obj, { ...obj, name:'alias' }] }), raw);
  const save = ['    uint32_t t8, t9, t7 = 0;', '    uint64 stack_buf[6] = {0}; // [sp+0x30]',
    '    stack_buf[4] = t8;', '    stack_buf[5] = t9;'];
  const lines = save.map(text => ({ kind:'stmt', addr:4n, text:text.trim() }));
  const src = '\n' + save.join('\n');
  assert.match(displayFrameSave(src, lines, () => 0xa9057bfd), /stack_buf\[4\] = X29;/);
  assert.equal(displayFrameSave(src, lines, () => 0xa9057bfc), src);
});

// REG-DARWIN-PRINTF-PAIR. clang -target arm64-apple-macos11 -c, with
// MOV X20,X0 / BL _strlen / STP X20,X0,[SP] / ADRP+ADD X0 / BL _printf.
// The negative control changes only the conversion, retaining the same ABI.
it('REG-DARWIN-PRINTF-PAIR: recover the saved pointer and length only for the matching format', async () => {
  const bytes = gunzipSync(Buffer.from(
    'H4sIAAAAAAAAAzv/6+0/HgYGRgYGCMECxBlgHgRIAvELBtzAD0p3MKLy2aGYCcqPjy9JrShB6IuPD3GNCME0zwbNvBuMEDcBiQZkdfHxycUlRZl56TjMg5kjBKWPIPmJAcldMGAExBIM0IBg4EZRBxL/AZRgA9IRQAEDqIoAqBpmKIaFH7rZxID/hxkufvFnXPm3mmnl32aGiV+YGVYBhacA6ZVAegIQTwTxGRgagv5WO6384u+4Eqhn4gHm+GuqxQqlxanFCqopCkmVJanFXECFKhC36CpA3OUjA6FtRYA0K1BcE0jzIYUJiMnHhAg3ZTS+OBDzI6nnh4cVBLCj8Rly4tNySxjigZGUk5rHEF8AjKuSNCgdX5xZlcqQU5JbYAgmgQEKAMdwQ3qIAgAA', 'base64'), { maxOutputLength: 648 });
  assert.equal(createHash('sha256').update(bytes).digest('hex'), 'fbaf7dadfb2dd01518c04facb48d9600719fa0854572061fa0b51b031cb35086');
  const view = (call) => call('decompile_function', { name:'_print_size', style:'ida' });
  await exerciseAarch64Mcp(bytes, async (_opened, call) => {
    const result = await view(call);
    assert.equal(result.representation, 'symbolic-pseudocode');
    assert.ok(result.code.includes('printf("%s uses %d bytes\\n", a1, (int)strlen(a1));'), result.code);
  });
  const changed = Buffer.from(bytes);
  const pos = changed.indexOf('%d bytes');
  assert.ok(pos > 0);
  changed[pos+1] = 0x66; // %f
  await exerciseAarch64Mcp(changed, async (_opened, call) => {
    const result = await view(call);
    assert.match(result.code, /varargs unknown/);
  });
});

it('REG-ELF-RET-LOW: a missing caller needs an exact BL, its graph edge and a unique range', async () => {
  const { displayRetX0 } = await import('../js/decompiler/linked-arm64-display.js');
  const src = '#include <stdint.h>\nvoid sub_100(uint64_t a1)\n{\n}\n';
  const functions = [{ start:256n, end:260n, size:4 }, { start:260n, end:272n }];
  const words = new Map([[256n, 0xd65f03c0], [264n, 0x97fffffe], [268n, 0x0b20a273]]);
  const apply = callers => displayRetX0(src, 256n, 'sub_100', functions,
    [{ site:264n, caller:null }], site => words.get(site), () => 256n, new Set(callers));
  assert.equal(apply([]), src);
  assert.match(apply([260n]), /return a1; .*signed low 16 bits/);
  functions.push({ start:264n, end:272n, provisional:true });
  assert.equal(apply([260n]), src);
});

it('REG-ARM64-LINKED-STACK-ARGS: exclude incoming stack loads from inferred arity', async () => {
  const { hasOnlyLocalStackAccess } = await import('../js/analysis/query/app-adapter.js');
  const load = { word:0xf94003e8, reads:['sp'], memory:{ stack:true } }; // LDR X8,[SP]
  const ret = { word:0xd65f03c0, isReturn:true };
  assert.equal(hasOnlyLocalStackAccess([load, ret]), false);
  const sub = { word:0xd10043ff, writes:['sp'] }, add = { word:0x910043ff, writes:['sp'] };
  assert.equal(hasOnlyLocalStackAccess([sub, load, add, ret]), true);
  assert.equal(hasOnlyLocalStackAccess([sub, { ...load, word:0xf9400be8 }, add, ret]), false);
  assert.equal(hasOnlyLocalStackAccess([sub, { word:0x910043e9, reads:['sp'] }, add, ret]), false);
});

// Clang/LLD 19, --target=aarch64-linux-gnu -std=c11 -gdwarf-5 -O2
// -ffreestanding -fdebug-compilation-dir=. -fno-stack-protector
// -fno-unwind-tables -fno-asynchronous-unwind-tables, ld.lld --no-relax -e _start.
// int shared_value = 5;
// __attribute__((noinline)) int increment(void) { return ++shared_value; }
// void _start(void) { increment(); for (;;) {} }
it('REG-DWARF-SCALAR-ADDRX: bind signed storage only at the proven linked address', async () => {
  const bytes = gunzipSync(Buffer.from([
    'H4sIAAAAAAACA6VUzU8TQRR/s198lI9CUWgQWEgbMCQbKxqwJggEFLQHSDwQL82WLqWx3ZrdhaBCMHox8aIH40VM9KR/gDHEg/4V',
    'Jh68aWJiPOjNGFJndmfa3W2XanzZmTfvzfvtezPvvdlbSF3kEAJGHLwBIhXQsC3PUP2yVDHBuikQ8dwJ7UDUgstuBmQP76O/ZryZ',
    '2iGKq5Ls4avUfrUSGqrMomd/2MNj1DoGtTgS6w7F7aARD2exCD7cyhcrK8G/032Ahy27sweyCF2wiw7e8+kPh7ffvTrk4dGvcvkJ',
    'Nukh50BdKB6PiHzc6A339se7+rslsxen4Qzw8aXIhWgydD7E9QHwMayYDoVCOEQFiNlM360oHyf7o1Fiie9FQf4NopYWYS+y20+S',
    'aF8eanaON0BXJOsoRnPD8Yq9yz0HXhAFAfUQqSQCR/QiFyZiUQJeOo1XvJMuchAcNFzCoxWPJB5t9NcEkNfXDK2o6RYoeG1B2rRU',
    'w4J5LZNXdXmtoOo5eUszzHxJlxPnlIQyKY9NjGcSJ8HcUA0tm95SC5sa5AqljFpQ1uzkijhcljyWfFa025RDKq9f14ykTD2lUvP0',
    '/3/j2yZy/DImAbtDO4NtQ1DVu10z+QTlLJQwlRfbBsLPuH1Bo6FPkntE6HdHO2HIqTe8GLLLjkdDXKc4iDgitIU/v9h7WZhNfHv6',
    'dqI5MyeAONUKLRxzHRET0k8RpCvisda74oh0mRPwn5TqdR1FTh/+KPv1rXSXOWHUTl8JdvXgSrNdDz6K+LqK0XF7Fmv0UXuW7HJy',
    'k3OvTTX2Q55XpUpOdC01+rjrdG4as+dQjX4cj27XPbA8n8Wjy3UP7IRz1N6ff1AsbRvXf1a1VDxrmc1cWs1kDG2LSXl9vcTWpmWk',
    'S+vrpmaZLlUFl83i9Vqp6LSUo1w31KLGhEJe96wdtHmzaKkZzDew6Kwc7uqsbYhlj/qqrexpTdrR/0/I9VZ733f/uw51K6uJ4lkl',
    'Vt/5+vZ+ub3y8nvpDlUW68Trpv4A/HeqvNoAPxqAn+Xqn99vm6S6Uz69RvHLAXjGFwL8v+bcfRLsfyXA/yeKn27g/1qAf5mvH7+/',
    '83MB+BsUn28QvxkQ/0eKDzWI/579OtbSV95bRx201lj8fZQ/qPuKAmzQp3K/QfyPA/AibailBvg/ebOoQxAKAAA=',
  ].join(''), 'base64'), { maxOutputLength:2576 });
  assert.equal(createHash('sha256').update(bytes).digest('hex'), 'c58dd6590d2905a64ef4b98057a64ac967a9b20201c200c91020e56a04ed1981');
  for (const valid of [true, false]) {
    const input = Buffer.from(bytes);
    assert.equal(input.readBigUInt64LE(0x2bd), 0x22017cn);
    if (!valid) input.writeBigUInt64LE(0x220180n, 0x2bd);
    await exerciseAarch64Mcp(input, async (_opened, call) => {
      const result = await call('decompile_function', { name:'increment', style:'ida' });
      if (valid) {
        assert.match(result.code, /extern int shared_value;/);
        assert.equal(result.completeness, 'complete');
      } else {
        assert.doesNotMatch(result.code, /extern int shared_value;/);
        assert.ok(result.lossReasons.includes('linked-storage-source-type-unproven'));
      }
    });
  }
});

it('REG-ARM64-LINKED-STACK-ARGS: bound FP spills and signed X29 displacements within the private frame', async () => {
  const { hasOnlyLocalStackAccess } = await import('../js/analysis/query/app-adapter.js');
  const ret = { word:0xd65f03c0, isReturn:true };
  const local = word => [{ word:0xd10043ff }, { word, reads:['sp'] }, { word:0x910043ff }, ret];
  assert.equal(hasOnlyLocalStackAccess(local(0xbd400fe0)), true); // LDR S0,[SP,#12]
  assert.equal(hasOnlyLocalStackAccess(local(0xbd4013e0)), false); // first byte beyond frame
  assert.equal(hasOnlyLocalStackAccess(local(0x3dc007e0)), false); // Q load at +16
  const saved = word => [{ word:0xd100c3ff }, { word:0xa9027bfd }, { word:0x910083fd },
    { word, reads:['x29'] }, { word:0xa9427bfd }, { word:0x9100c3ff }, ret];
  assert.equal(hasOnlyLocalStackAccess(saved(0xb85f83a8)), true); // LDUR W8,[X29,#-8]
  assert.equal(hasOnlyLocalStackAccess(saved(0xb84103a8)), false); // caller's SP
  assert.equal(hasOnlyLocalStackAccess(saved(0xb85fe3a8)), false); // overlaps saved X29
  assert.equal(hasOnlyLocalStackAccess(saved(0xb85df3a8)), false); // below SP
});

it('REG-MCP-ELF-STRING-DISPLAY: require a zero-terminated stack-indexed byte scan with no later pointer use', async () => {
  const { isBoundedByteScan } = await import('../scripts/hex-ida-mcp.mjs');
  // SUB, save pointer, zero index, reload both, ADD, LDRB, CBZ, increment
  // the same slot, back edge, reload length, restore SP and return.
  const words = [0xd10043ff, 0xf90007e0, 0xb90007ff, 0x14000001,
    0xf94007e8, 0xb98007e9, 0x8b090108, 0x39400108, 0x340000c8, 0x14000001,
    0xb94007e8, 0x11000508, 0xb90007e8, 0x17fffff7, 0xb94007e0, 0x910043ff, 0xd65f03c0];
  const rows = words.map((word, i) => ({ word, reads:[1,2,4,5,10,12,14].includes(i) ? ['sp'] : [],
    isReturn:i === words.length-1 }));
  assert.equal(isBoundedByteScan(rows), true);
  for (const [index, word] of [[2,0xb9000bff], [7,0x39400508], [8,0x350000c8],
    [11,0x11000908], [13,0x17fffff8], [14,0xf94007e0]]) {
    assert.equal(isBoundedByteScan(rows.map((r, i) => i === index ? { ...r, word } : r)), false);
  }
  for (const read of [{ word:0x39401409, reads:['x0'] }, { word:0xf94007e8, reads:['sp'] }]) {
    assert.equal(isBoundedByteScan([...rows.slice(0,14), read, ...rows.slice(14)]), false);
  }
});

// REG-DWARF-CALL-ABI. Independent call.c built with clang-18
// --target=aarch64-linux-gnu -g -O2 -ffreestanding -fno-builtin
// -c call.c -o call.o -fdebug-compilation-dir=. and ld.lld-19 -static -e _start.
// volatile int total;
// __attribute__((noinline)) int measure(const char *s) {
//   int length = 0;
//   while(s[length]) ++length;
//   total += length;
//   return length;
// }
// __attribute__((noinline)) int choose(int a) {
//   if (a == 4) return measure("tail");
//   return a - 1;
// }
// __attribute__((noinline)) int direct(void) { return measure("direct") + 3; }
// void _start(void){total += choose(4) + direct();}
it('REG-DWARF-CALL-ABI: verify direct and sibling calls without changing raw output', async () => {
  const image = decodeAarch64ElfFixture('authoredDwarfTail', [
    'H4sIAAAAAAACA61XW2wUVRj+z1z2NrN0t0XahpYOpMVis7ts2dKCBYopSEsNpRIDiFlmd2e7Y7c7MDNFFOWmD0p4gPiAMVz1BYwP',
    'PpgoYLw9aeKTRh+MDz5gIhJitCSGkLqec+ZMu5cu1cSTnP92/u/8//x7zj+zx7aMbOUQAndw8BEQ7Su0nOoDzJ4LzLpgWx+ImIah',
    'DjxYF0r8BkAp401sa5f7mB9iuLmhlPEM88/MpoZmqVi2vryMX2bel6EaR3PlHKvArSjj7hAqcDt/sTMe+O/DVvU8ZHRTS9vwKw/v',
    'ARyv9z8y0IcDhL8uFnteBzjjF5+4vgqB5Be565/zyR/aQnDwBMCuNoX/Hv7+K/RnsdiI/XeStZkjn12b4eHs8WLxDNji2TvF4jmQ',
    'ITxz5Iurzvqn16YluE994PjYXbw+zcNjeI9zJFYAGiQSbwj5abxpaeD+zJEvKXaM1tQHPOYyno14xmgtBDQqCD60GwSf7DkA4WMt',
    'lwQ55KdSGK24BEJnArsk+oV30egloX8AKwODVAEURh0dDSLfYTaGGpd2hJfWe6zG0whvziVgqGG99LjENQHwCA014FjLsa1Xwom0',
    'A9+xUZKw6CGiJG3EojeBxaGGTc0uzNcDBOaPIrLxQNNLzXwHWXu0mXgBBETgVjgm4iclylR5GxxrOImaT6ClAEGivIKFRdWbka3q',
    'tiFnPTQEXNNRHDxcR4PXr6QM7tD6IZ9zalqZRC4Tf5kdeVJWLk5sfu4K8BtIdTdTmMj7kEfwebkdZFXmrqC5VS94xSzdlbvC+SaI',
    'v0cU/HwnMRle4IgpABJwt7AgIRn4CRpDaKEePqCgABd0BNmgIf0ecsfQpB9kYg0aNNQiXz+1BiBYd5ZsEkKjKAHBD2iM8G3M6klm',
    '0M+uYBee9+giLh2eD/Ak5WhmT38Xzzp8i1rZ87ezWkxqqjVlaqBCFCxI51QTbMNW86AXbEhatmrakNcK43YOBrWUrhaUdF4tjCuH',
    'NNPSjYIS74vGo31KZ7yvKxVfpcReMMwJ64Ca1mJW2lTtdC6Wzx+ajE1ZZiyvp6gSiffFUnoh5mwUieAY45q9QVXNdG5tIpLXC1OH',
    'I+OFKSWCV3d0K5Fs1tQ0nEohoxNAtmBEUlN63tYLSiStpNV8PppWIoYjGdgho6WmxiNpY/KAnldtnGYEX/4NUfx4hmFp4CAgmdw8',
    'NrZ5T/Lpob1bkrv2jG5JJt0msY9dwt3IaYDPMe42KLfBnWb8PONXGf+Ecbdx/8T4Lcb/RSkBRvTChGauV5jzyMigEl+HXXphMd6i',
    'iIeAU0QvL5Pb2I+8GMr7cGeF3U23hekud9N2u/42uTV0kbsgtDPdfYx+po/IrcqbwkXPBXa33mLl6iVnFqEHi4KEIadvY6GNtm8e',
    'tXF14jJEm37i+R+/2TR0Sn02cfPb74LmawK5jG7eDaI/8JrIe4ZFv+dVkZ8WvYGnxCWek6LsuSmi7SJsF3sCJ8UnPTfEqDQsAnZq',
    'CdwQO7HePCyuHCY0Lt3gZBw86v7cDxnO+++PYqXdx97Cbl7uCFLKV72v6tlu7rFxR2PF2wzK6i9W2Z1o1W+6lZR6q+xdLNuuCvtq',
    'Sv1V/j2UBqC9wr6eUqnK3/mekKvsW0uqUTpGaC24qnO4C89wSd3ciuxl/pXnU2X2yvOZY/bKcwlR08ioNu5ltnbYhmjKsiBKm0Ey',
    'b6TzumXP6moqZWqHXE0vZA1XtmwzaWSzljbnjE2zuEwGy7i1TGq4QTJj1lQntdlIeqFMdtDWi5O2msI8h1VHcrh7PNsPR1dDeyYa',
    'J6SbkDWEJAjpIWQtIb2E9BGyjjo7EIqJd882c6eDs27HWhrr5f/LYDcbupnunvfd7DtQnse/lPtLvgHLvxsrvxdh3ptTx+4mD5Xf',
    'j/P7V+qLS3Ip82P4Z2rk7472Gvi9DP/bAvjuGvhB9kC/L4DfWAO/RoCy/wm18DuZbXWF3WL4Jejhv9++GvHfYK1s/wLxczXi32b4',
    'TQucn4M14neyA3Vm3j4+N47WwH/M8OcXyP9Ujfx3eWHejluZ/9v0rVI99jP8z8wxVHLW6f82xt8pOftlfZoF/nCB/N+vgb/H8MYC',
    '+H8A6rmec6gOAAA=',
  ].join(''));
  const get = (call, name, style = 'ida') => call('decompile_function', { name, style, includeCallSites:true });
  await exerciseAarch64Mcp(image, async (_opened, call) => {
    const raw = await get(call, 'choose', 'raw');
    assert.ok(raw.lossReasons.includes('unknown-call-arguments'));
    const sibling = await get(call, 'choose');
    assert.equal(sibling.completeness, 'complete');
    assert.match(sibling.code, /return measure\("tail"\);/);
    const direct = await get(call, 'direct');
    assert.equal(direct.completeness, 'complete');
    assert.match(direct.code, /measure\(.+\) \+ 3/);
    assert.deepEqual(await get(call, 'choose', 'raw'), raw);
    assert.match((await get(call, '_start')).code, /void _start\(void\)/);
  });
  // The DWARF char type becomes 2 bytes. The same bytes of machine
  // code and the same rendered parameter name are insufficient.
  const bad = Buffer.from(image);
  assert.equal(bad[0x344 + 0x40], 1);
  bad[0x344 + 0x40] = 2;
  await exerciseAarch64Mcp(bad, async (_opened, call) => {
    const sibling = await get(call, 'choose');
    assert.ok(sibling.lossReasons.includes('unknown-call-arguments'));
    assert.ok(sibling.lossReasons.includes('dropped-tail-call'));
    assert.equal((await call('decompile_function', { name:'choose' })).callSites, undefined);
    assert.deepEqual(sibling.callSites, [{ address:'0x21019c', mnemonic:'b', target:'0x210164' }]);
    const direct = await get(call, 'direct');
    assert.ok(direct.lossReasons.includes('unknown-call-arguments'));
    assert.deepEqual(direct.callSites, [{ address:'0x2101b8', mnemonic:'bl', target:'0x210164' }]);
  });
  const indirect = Buffer.from(image);
  assert.equal(indirect.readUInt32LE(0x1b8), 0x97ffffeb);
  indirect.writeUInt32LE(0xd63f0100, 0x1b8); // BLR X8, no known target
  await exerciseAarch64Mcp(indirect, async (_opened, call) => {
    const result = await get(call, 'direct');
    assert.equal(result.completeness, 'partial');
    assert.deepEqual(result.callSites, [{ address:'0x2101b8', mnemonic:'blr', register:'x8' }]);
  });
});

it('REG-ELF-ENTRY-DATA: retain only checked mapped words from the hidden prelude', async () => {
  const { displayReadonlyWords } = await import('../js/decompiler/linked-arm64-display.js');
  const section = { name:'.rodata', source:'section-header', type:1, address:0x1020n, size:12n,
    fileSize:12n, fileOffset:0n, perms:{read:true} };
  const image = { format:'elf', arch:'arm64', bits:64, endian:'little', metadata:{type:2}, relocations:[],
    sections:[section], segments:[{ ...section, source:'PT_LOAD' }] };
  const bytes = Buffer.from('040000000500000006000000', 'hex');
  const run = (code, raw) => displayReadonlyWords(code, raw, { image, bytes });
  const code = 'void f(void)\n{\n    query(&global_1020, 3);\n}';
  const raw = 'static uint64 __hex_global_1020_buf[512] = { 0x500000004ULL, 0x6ULL };\n' +
    '#define global_1020 (__hex_global_1020_buf[0])\n' + code;
  assert.equal(run(code, raw), 'static const uint32_t global_1020[] = { 4, 5, 6 };\n' + code.replace('&', ''));
  const stack = '    ((unsigned int *)stack_buf)[4] = global_1028;';
  assert.equal(run(stack, 'static uint64 global_1028 = 0x6ULL;'),
    'static const uint32_t global_1028 = 6;\n' + stack);
  assert.equal(run(code, raw.replace('0x6ULL', '0x100000006ULL')), code);
  const quoted = 'puts("query(&global_1020, 3)");';
  assert.equal(run(quoted, raw), quoted);
  image.relocations.push({address:0x1020n});
  assert.equal(run(code, raw), code);
  image.relocations.pop();
  section.perms.write = true;
  assert.equal(run(code, raw), code);
});

it('REG-MCP-PARTIAL-CALLS: require proven extents and merge imported and indirect sites', () => {
  const startAddress = 0x1000n;
  const instructions = [
    { address:0x1000n, word:0x94000000, isCall:true, callTarget:0x1000n },
    { address:0x1004n, word:0xd63f0100, isCall:true },
    { address:0x1008n, word:0x94000002, isCall:true, callTarget:0x1010n },
  ];
  const run = (complete, endAddress) => collectPartialCallSites({
    startAddress, endAddress, completeness:{ complete }, model:{ startAddress, instructions },
  }, startAddress, 0x2000n, [{ address:startAddress, type:2, undefinedImport:true, symbol:'_malloc' }], true);
  assert.equal(run(false, 0x100cn), null);
  assert.equal(run(true, 0x2004n), null);
  const pair = [{ address:'0x1000', symbol:'_malloc' }, { address:'0x1004', mnemonic:'blr', register:'x8' }];
  assert.deepEqual(run(true, 0x1008n), pair);
  assert.deepEqual(run(true, 0x100cn), [...pair, { address:'0x1008', mnemonic:'bl', target:'0x1010' }]);
  const local = { address:0x1008n, type:2, pcrel:true, extern:true, length:2, localTarget:0x1080n, symbol:'_score' };
  const mixed = (symbol) => collectPartialCallSites({
    startAddress, endAddress:0x100cn, completeness:{ complete:true },
    model:{ startAddress, instructions:[instructions[0], instructions[1],
      { address:0x1008n, word:0x94000000, isCall:true, callTarget:0x1008n }] },
  }, startAddress, 0x2000n, [{ address:startAddress, type:2, undefinedImport:true, symbol:'_malloc' }, local], true,
  { nameAt:() => symbol, functionAt:() => ({ start:0x1080n }) });
  assert.deepEqual(mixed('_score'), [...pair, { address:'0x1008', symbol:'_score', mnemonic:'bl', target:'0x1080' }]);
  assert.deepEqual(mixed('_other'), pair);
  for (let i = 3; i < 65; ++i) instructions.push({ ...instructions[1], address:startAddress + BigInt(4*i) });
  assert.equal(run(true, 0x2000n), null);
});

it('REG-ELF-O0-STACK-ADDRESS: restore explicit stack backing conversions only for a matching saved address', async () => {
  const { restoreStackAddress } = await import('../js/decompiler/linked-arm64-display.js');
  const plain = `void probe(void)
{
    unsigned __int64 t2 = 0; // [sp+0x8]
    unsigned __int64 stack_buf[4] = {0}; // [sp+0x20]
    t2 = stack_buf;
    read_words(t2);
}`;
  const converted = plain.replace(' = stack_buf;', ' = (uintptr_t)stack_buf;');
  assert.equal(restoreStackAddress(plain, converted), converted);
  assert.equal(restoreStackAddress(plain, plain), plain);
  const shadow = plain.replace('    t2 = stack_buf;', '    {\n    int *t2;\n    t2 = stack_buf;\n    }');
  assert.equal(restoreStackAddress(shadow, converted), shadow);
});
