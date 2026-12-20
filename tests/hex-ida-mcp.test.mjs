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
  StdioFrameDecoder,
  encodeFrame,
  unwrapDecompileValue,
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
