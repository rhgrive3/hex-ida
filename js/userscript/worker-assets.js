import { gmFetch } from './network.js';

const NON_CAPSTONE_CLASSIC_WORKERS = new Set(['js/scan-worker.js']);

export async function prepareUserscriptWorkers({
  origin = globalThis.__HEX_API_BASE__,
  manifest = globalThis.__HEX_WORKER_MANIFEST__,
} = {}) {
  if (globalThis.__HEX_WORKER_RUNTIME__) return globalThis.__HEX_WORKER_RUNTIME__;
  if (!origin || !manifest) throw new Error('Hex userscript worker manifest is unavailable.');

  const workerURLs = new Map();
  const createdBlobURLs = [];
  let ownedByRuntime = false;
  try {
    const base = new URL(String(origin));
    const classicPaths = [...new Set(manifest.classicAssets || [])];
    const sourceEntries = await Promise.all(classicPaths.map(async (path) => {
      const response = await gmFetch(assetURL(base, path));
      if (!response.ok) throw new Error(`Could not load Hex worker asset ${path} (${response.status}).`);
      return [path, await response.text()];
    }));
    const sources = new Map(sourceEntries);

    const wasmResponse = await gmFetch(assetURL(base, manifest.wasm || 'capstone.wasm'));
    if (!wasmResponse.ok) throw new Error(`Could not load capstone.wasm (${wasmResponse.status}).`);
    const wasmBlobURL = URL.createObjectURL(new Blob([await wasmResponse.arrayBuffer()], { type: 'application/wasm' }));
    createdBlobURLs.push(wasmBlobURL);

    /* A blob Worker is explicitly allowed by ChatGPT's worker-src policy. Avoid
       relying on a second CSP decision for importScripts(blob:...) inside that
       worker: inline the classic dependency graph into the entry blob instead.
       importScripts executes synchronously in the same global scope, so literal
       local dependencies preserve their execution order when expanded in place. */
    for (const path of manifest.classicEntries || []) {
      let source = inlineImportScripts(path, sources);
      if (!NON_CAPSTONE_CLASSIC_WORKERS.has(path)) {
        source = capstonePrelude(wasmBlobURL) + '\n' + source;
      }
      const url = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
      createdBlobURLs.push(url);
      workerURLs.set(path, url);
    }

    for (const [logicalPath, bundlePath] of Object.entries(manifest.moduleBundles || {})) {
      const response = await gmFetch(assetURL(base, bundlePath));
      if (!response.ok) throw new Error(`Could not load Hex module worker ${logicalPath} (${response.status}).`);
      const source = await response.text();
      const url = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
      createdBlobURLs.push(url);
      workerURLs.set(logicalPath, url);
    }

    const runtime = installWorkerOverride(base, workerURLs, { revoke: createdBlobURLs });
    ownedByRuntime = runtime?.workers === workerURLs;
    if (ownedByRuntime) globalThis.__HEX_WORKER_RUNTIME__ = runtime;
    return runtime;
  } finally {
    if (!ownedByRuntime) revokeBlobURLs(createdBlobURLs);
  }
}

function revokeBlobURLs(urls) {
  for (const url of new Set(urls)) {
    try { URL.revokeObjectURL(url); } catch {}
  }
}

function installWorkerOverride(base, workerURLs, { revoke = [] } = {}) {
  const NativeWorker = globalThis.Worker;
  if (!NativeWorker) throw new Error('Web Workers are unavailable in this browser.');
  if (NativeWorker.__hexUserscriptWorker) return globalThis.__HEX_WORKER_RUNTIME__;

  function HexWorker(url, options) {
    const logical = logicalPath(url, base);
    const local = logical ? workerURLs.get(logical) : null;
    if (!local) return new NativeWorker(url, options);
    return new NativeWorker(local, options);
  }
  HexWorker.prototype = NativeWorker.prototype;
  Object.setPrototypeOf(HexWorker, NativeWorker);
  Object.defineProperty(HexWorker, '__hexUserscriptWorker', { value: true });
  globalThis.Worker = HexWorker;

  let cleaned = false;
  const onPageHide = () => runtime.cleanup();
  const runtime = {
    nativeWorker: NativeWorker,
    workers: workerURLs,
    cleanup() {
      if (cleaned) return;
      cleaned = true;
      if (globalThis.Worker === HexWorker) globalThis.Worker = NativeWorker;
      revokeBlobURLs(revoke);
      if (globalThis.__HEX_WORKER_RUNTIME__ === runtime) delete globalThis.__HEX_WORKER_RUNTIME__;
      // A userscript host can refuse listener removal. The remaining
      // once-listener is inert because cleanup is already committed.
      try {
        if (typeof removeEventListener === 'function') removeEventListener('pagehide', onPageHide);
      } catch {
        globalThis.console?.warn?.('Could not detach worker pagehide listener.');
      }
    },
  };
  try {
    addEventListener('pagehide', onPageHide, { once: true });
  } catch (error) {
    if (globalThis.Worker === HexWorker) globalThis.Worker = NativeWorker;
    throw error;
  }
  return runtime;
}

function findImportScriptsCalls(source) {
  const len = source.length;
  const matches = [];
  const regexKeywords = new Set(['return', 'case', 'throw', 'in', 'of', 'typeof', 'void', 'delete', 'new', 'do', 'else', 'yield', 'await']);
  const regexMayStartAfter = (sig, word) =>
    sig === '' || '([{,;:=!?&|+-*%^~<>'.includes(sig) || (sig === 'word' && regexKeywords.has(word));

  function scanRegexEnd(start) {
    let i = start + 1;
    let inClass = false;
    while (i < len) {
      const c = source[i];
      if (c === '\n' || c === '\r') return null;
      if (c === '\\') { i += 2; continue; }
      if (c === '[') inClass = true;
      else if (c === ']' && inClass) inClass = false;
      else if (c === '/' && !inClass) {
        i++;
        while (i < len && /[a-z]/i.test(source[i])) i++;
        return i;
      }
      i++;
    }
    return null;
  }

  function scanCode(start, stopAtTemplateBrace) {
    let i = start;
    let braceDepth = 0;
    let lastSig = '';
    let lastWord = '';
    while (i < len) {
      const ch = source[i];
      if (/\s/.test(ch)) { i++; continue; }
      if (ch === '/' && source[i + 1] === '/') {
        i += 2;
        while (i < len && source[i] !== '\n') i++;
        continue;
      }
      if (ch === '/' && source[i + 1] === '*') {
        i += 2;
        while (i < len && !(source[i] === '*' && source[i + 1] === '/')) i++;
        i += 2;
        continue;
      }
      if (ch === '\'' || ch === '"') {
        const q = ch;
        i++;
        while (i < len && source[i] !== q) {
          if (source[i] === '\\') i++;
          i++;
        }
        i++;
        lastSig = 'value';
        lastWord = '';
        continue;
      }
      if (ch === '`') {
        i++;
        while (i < len) {
          if (source[i] === '\\') { i += 2; continue; }
          if (source[i] === '`') { i++; break; }
          if (source[i] === '$' && source[i + 1] === '{') {
            const inner = scanCode(i + 2, true);
            i = inner.index + 1;
            continue;
          }
          i++;
        }
        lastSig = 'value';
        lastWord = '';
        continue;
      }
      if (ch === '/' && source[i + 1] !== '/' && source[i + 1] !== '*' && regexMayStartAfter(lastSig, lastWord)) {
        const end = scanRegexEnd(i);
        if (end != null) {
          i = end;
          lastSig = 'value';
          lastWord = '';
          continue;
        }
      }
      if (stopAtTemplateBrace) {
        if (ch === '{') { braceDepth++; lastSig = ch; i++; continue; }
        if (ch === '}') {
          if (braceDepth === 0) return { index: i };
          braceDepth--;
          lastSig = ch;
          i++;
          continue;
        }
      }
      if (source.startsWith('importScripts', i)) {
        const prevChar = i > start ? source[i - 1] : '';
        const afterIdent = i + 'importScripts'.length;
        const nextChar = source[afterIdent] || '';
        if (!/[a-zA-Z0-9_$]/.test(prevChar) && lastSig !== '.' && lastWord !== 'function' && !/[a-zA-Z0-9_$]/.test(nextChar)) {
          let after = afterIdent;
          while (after < len && /\s/.test(source[after])) after++;
          if (source[after] === '(') {
            const callStart = i;
            after++;
            let depth = 1;
            const argsStart = after;
            while (after < len && depth > 0) {
              const c = source[after];
              if (c === '/' && source[after + 1] === '/') {
                after += 2;
                while (after < len && source[after] !== '\n') after++;
                continue;
              }
              if (c === '/' && source[after + 1] === '*') {
                after += 2;
                while (after < len && !(source[after] === '*' && source[after + 1] === '/')) after++;
                after += 2;
                continue;
              }
              if (c === '\'' || c === '"') {
                const q = c;
                after++;
                while (after < len && source[after] !== q) {
                  if (source[after] === '\\') after++;
                  after++;
                }
                after++;
                continue;
              }
              if (c === '(') depth++;
              else if (c === ')') depth--;
              if (depth > 0) after++;
            }
            if (depth !== 0) throw new Error('Unterminated importScripts() call.');
            const argsEnd = after;
            after++;
            let afterParen = after;
            while (afterParen < len && /\s/.test(source[afterParen])) afterParen++;
            if (source[afterParen] === '{') {
              i = after;
              lastSig = ')';
              lastWord = '';
              continue;
            }
            let callEnd = after;
            while (callEnd < len && /[ \t\r\f\v]/.test(source[callEnd])) callEnd++;
            if (source[callEnd] === ';') callEnd++;
            matches.push({ start: callStart, end: callEnd, args: source.slice(argsStart, argsEnd) });
            i = callEnd;
            lastSig = ')';
            lastWord = '';
            continue;
          }
        }
      }
      if (/[A-Za-z_$]/.test(ch)) {
        let end = i + 1;
        while (end < len && /[A-Za-z0-9_$]/.test(source[end])) end++;
        lastWord = source.slice(i, end);
        lastSig = 'word';
        i = end;
        continue;
      }
      lastSig = ch;
      lastWord = '';
      i++;
    }
    return { index: i };
  }

  scanCode(0, false);
  return matches;
}

function inlineImportScripts(entryPath, sources, stack = []) {
  if (stack.includes(entryPath)) {
    throw new Error(`Hex classic worker importScripts cycle: ${[...stack, entryPath].join(' -> ')}`);
  }
  const source = sources.get(entryPath);
  if (source == null) throw new Error(`Hex worker source missing from manifest: ${entryPath}`);
  const nextStack = [...stack, entryPath];
  const text = String(source);
  const calls = findImportScriptsCalls(text);
  if (!calls.length) return text;

  let out = '';
  let cursor = 0;
  for (const call of calls) {
    out += text.slice(cursor, call.start);
    const strippedArgs = String(call.args).replace(/(['"])([^'"]+)\1|\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, (m, q) => (q ? m : ''));
    const matches = [...strippedArgs.matchAll(/(['"])([^'"]+)\1/g)];
    const residue = strippedArgs
      .replace(/(['"])([^'"]+)\1/g, '')
      .replace(/[\s,]/g, '');
    if (!matches.length || residue) {
      throw new Error(`Hex userscript only supports literal local importScripts arguments in ${entryPath}.`);
    }
    out += matches.map((match) => {
      const specifier = match[2];
      if (/^[a-zA-Z][a-zA-Z\d+.-]*:/.test(specifier) || specifier.startsWith('//')) {
        throw new Error(`External importScripts dependency is not supported in ${entryPath}: ${specifier}`);
      }
      const resolved = resolveLogical(entryPath, specifier);
      const inlined = inlineImportScripts(resolved, sources, nextStack);
      return `\n/* Hex userscript inlined importScripts(${JSON.stringify(specifier)}) from ${entryPath}. */\n${inlined}\n`;
    }).join('\n');
    cursor = call.end;
  }
  out += text.slice(cursor);
  return out;
}

function resolveLogical(fromPath, specifier) {
  if (/^[a-zA-Z][a-zA-Z\d+.-]*:/.test(specifier)) return specifier;
  const base = new URL('/' + fromPath.replace(/^\/+/, ''), 'https://hex.invalid');
  return new URL(specifier, base).pathname.replace(/^\//, '');
}

function logicalPath(value, base) {
  try {
    const url = new URL(String(value), location.href);
    const prefix = '/userscript-assets/';
    if (url.origin !== base.origin || !url.pathname.startsWith(prefix)) return null;
    return decodeURIComponent(url.pathname.slice(prefix.length));
  } catch { return null; }
}

function assetURL(base, path) {
  return new URL('/userscript-assets/' + String(path).replace(/^\/+/, ''), base).href;
}

function capstonePrelude(wasmBlobURL) {
  return `
;(() => {
  const __HexNativeURL = globalThis.URL;
  const __hexWasmURL = ${JSON.stringify(wasmBlobURL)};
  globalThis.URL = class HexWorkerURL extends __HexNativeURL {
    constructor(path, base) {
      if (typeof path === 'string' && /(?:^|\\/)capstone\\.wasm(?:[?#].*)?$/.test(path)) {
        super(__hexWasmURL);
        return;
      }
      super(path, base);
    }
  };
})();`;
}
