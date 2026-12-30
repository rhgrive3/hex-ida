/*
 * User-installed sandbox plugins plus the stable platform contribution API.
 * User plugins never receive core parser objects directly; platform plugins
 * use the isolated registry exported at the bottom of this module.
 *
 * #2622: script.js/sandbox.js are optional feature code. They must stay out of
 * the startup module graph and load only when a plugin is actually installed
 * or run, so the startup boundary below is dynamic-import only.
 */
import { t, pick } from './i18n.js';
import { recordFallback } from './core/wasm-telemetry.js';
import { stableDigest } from './core/identity/index.js';

const STORE_KEY = 'hex.plugins';
export const MAX_PLUGIN_SOURCE_BYTES = 512 * 1024;
export const PLUGIN_INSTALL_DEADLINE_MS = 15000;
export const MAX_PLUGIN_DEFINITIONS = 64;
export const MAX_PLUGIN_METADATA_BYTES = 8192;
const sourceBytes = (source) => new TextEncoder().encode(String(source || '')).byteLength;

// A persisted v3 manifest must be provably derived from the source it claims:
// install() records digests of the source and of the canonical discovery
// result, and the restore fast path verifies both before trusting the
// persisted definitions (#6080). Without this binding, drifted/corrupted
// metadata executes defs[index] of a DIFFERENT plugin than the displayed name.
function manifestSourceDigest(source) { return stableDigest(source); }
function manifestDefinitionsDigest(definitions) { return stableDigest(definitions); }
function manifestIsBound(record) {
  return record.sourceDigest === manifestSourceDigest(record.source)
    && record.definitionsDigest === manifestDefinitionsDigest(record.definitions);
}
function selectedPluginIsBound(plugin, installation) {
  if (!installation || installation.source !== plugin.source || !Array.isArray(installation.definitions)) return false;
  const definition = installation.definitions.find((candidate) => candidate?.index === plugin.index);
  return !!definition
    && definition.name === plugin.name
    && definition.description === plugin.description;
}

/* Plugin identity is persisted state: only canonical primitives may enter the
   installation/plugin ID namespaces (#5655). A structured or coerced
   installationId would alias a real installation's Map key, and a coerced
   enabled/definition index would enable a definition the user never did. */
function canonicalInstallationId(value, fallback = null) {
  if (typeof value === 'string' && value.trim()) return value;
  return fallback;
}
function canonicalPluginIndex(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}
function canonicalEnabledIndexSet(values) {
  if (!Array.isArray(values)) return null;
  const enabled = new Set();
  for (const value of values) {
    const index = canonicalPluginIndex(value);
    if (index == null) continue;
    enabled.add(index);
  }
  return enabled;
}
function canonicalRestoredDefinitions(definitions) {
  if (!Array.isArray(definitions) || definitions.length === 0 || definitions.length > MAX_PLUGIN_DEFINITIONS) return null;
  let bytes = 0;
  for (const def of definitions) {
    if (!def || typeof def !== 'object' || Array.isArray(def)) return null;
    if (canonicalPluginIndex(def.index) == null) return null;
    if (def.name !== undefined && typeof def.name !== 'string') return null;
    if (def.description !== undefined && typeof def.description !== 'string') return null;
    const name = typeof def.name === 'string' ? def.name.slice(0, 80) : '';
    const desc = typeof def.description === 'string' ? def.description.slice(0, 200) : '';
    bytes += (name.length + desc.length) * 2;
    if (bytes > MAX_PLUGIN_METADATA_BYTES) return null;
  }
  return definitions;
}
let fallbackInstallSeq = 1;

let scriptSandboxPromise = null;
function loadScriptSandbox() {
  if (!scriptSandboxPromise) {
    const pending = Promise.all([
      import('./script.js'),
      import('./sandbox.js'),
    ]).then(
      ([script, sandbox]) => ({ createApi: script.createApi, runInSandbox: sandbox.runInSandbox }),
      (err) => {
        if (scriptSandboxPromise === pending) scriptSandboxPromise = null;
        throw err;
      },
    );
    scriptSandboxPromise = pending;
  }
  return scriptSandboxPromise;
}

function newInstallId() {
  if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
  return `install_${Date.now().toString(36)}_${(fallbackInstallSeq++).toString(36)}_${Math.random().toString(36).slice(2)}`;
}

function snapshotRegistryState(host) {
  return {
    plugins: host.plugins.slice(),
    installations: new Map(host.installations),
  };
}

function restoreRegistryState(host, snapshot) {
  host.plugins = snapshot.plugins;
  host.installations.clear();
  for (const [id, installation] of snapshot.installations) {
    host.installations.set(id, installation);
  }
}

function saveRegistryOrRollback(host, snapshot) {
  const saved = host.save();
  if (!saved.ok) restoreRegistryState(host, snapshot);
  return saved;
}

function validatePluginUrl(raw) {
  let parsed;
  try {
    parsed = new URL(String(raw ?? '').trim());
  } catch {
    return { ok: false, error: t('plugins.invalidUrl') };
  }
  if (parsed.protocol !== 'https:') {
    return { ok: false, error: t('plugins.httpsOnly') };
  }
  return { ok: true, href: parsed.href };
}

async function boundedResponseText(res, maxBytes = MAX_PLUGIN_SOURCE_BYTES) {
  const rawLength = res.headers?.get?.('content-length');
  if (rawLength != null && rawLength !== '') {
    const n = Number(rawLength);
    if (Number.isFinite(n) && n > maxBytes) throw new Error('PLUGIN_TOO_LARGE');
  }
  if (!res.body?.getReader) {
    if (rawLength == null || String(rawLength).trim() === '') throw new Error('PLUGIN_UNBOUNDED_RESPONSE');
    const n = Number(rawLength);
    if (!Number.isFinite(n) || n < 0 || n > maxBytes) throw new Error('PLUGIN_UNBOUNDED_RESPONSE');
    const text = await res.text();
    if (sourceBytes(text) > maxBytes) throw new Error('PLUGIN_TOO_LARGE');
    return text;
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let total = 0;
  let text = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value?.byteLength || 0;
      if (total > maxBytes) {
        try { await reader.cancel('plugin source exceeds limit'); } catch { recordFallback('plugins:catch_L157'); }
        throw new Error('PLUGIN_TOO_LARGE');
      }
      text += decoder.decode(value, { stream: true });
    }
    text += decoder.decode();
  } finally {
    try { reader.releaseLock?.(); } catch { recordFallback('plugins:catch_L164'); }
  }
  if (sourceBytes(text) > maxBytes) throw new Error('PLUGIN_TOO_LARGE');
  return text;
}

export class PluginHost {
  constructor(app) {
    this.app = app;
    this.plugins = [];
    this.installations = new Map();
    this._clearGeneration = 0;
    this._removedIds = new Set();
    this.ready = this.load();
  }

  async load() {
    const loadGeneration = this._clearGeneration;
    let raw = null;
    try { raw = localStorage.getItem(STORE_KEY); } catch { return; }
    if (!raw) return;
    try {
      const list = JSON.parse(raw);
      if (!Array.isArray(list)) return;
      const legacySeen = new Set();
      for (const p of list) {
        if (this._clearGeneration !== loadGeneration) return;
        try {
          if (!p || typeof p.source !== 'string') continue;
          /* A present-but-malformed installationId would alias a canonical
             installation's Map key; skipping the entry beats laundering it (#5655). */
          if (p.installationId != null && canonicalInstallationId(p.installationId) == null) continue;
          // v3 manifest fast path: restore registry directly without sandbox execution
          if (p.v === 3 && Array.isArray(p.definitions) && p.definitions.length > 0 && p.installationId) {
            const definitions = canonicalRestoredDefinitions(p.definitions);
            // #6080: the fast path is only sound while the persisted definitions
            // are provably the discovery result of the persisted source. A
            // manifest without (or failing) the source/definitions binding falls
            // back to real discovery so the executed defs[index] always matches
            // the displayed metadata.
            // #5482: the fast path is likewise bound by install()'s source byte
            // cap — an oversized persisted source must never restore directly
            // into the canonical registry just because its digest is
            // self-consistent.
            if (definitions == null || !manifestIsBound(p)
              || sourceBytes(p.source) > MAX_PLUGIN_SOURCE_BYTES) {
              await this.install(p.source, p.origin || '保存されたもの', {
                silent: true,
                fromLoad: true,
                loadGeneration,
                installationId: p.installationId,
                enabledIndexes: Array.isArray(p.enabledIndexes) ? p.enabledIndexes : null,
              });
              if (this._clearGeneration !== loadGeneration) return;
              continue;
            }
            if (this._clearGeneration !== loadGeneration) return;
            const installationId = canonicalInstallationId(p.installationId, newInstallId());
            const enabled = canonicalEnabledIndexSet(p.enabledIndexes)
              ?? new Set(definitions.map((def) => def.index));
            const all = definitions.map((def) => ({
              id: `${installationId}:${def.index}`,
              installationId,
              name: def.name,
              description: def.description,
              index: def.index,
              source: p.source,
              origin: p.origin || '保存されたもの',
            }));
            const enabledPlugins = all.filter((plugin) => enabled.has(plugin.index));
            const added = enabledPlugins.filter((plugin) => !this._removedIds?.has(plugin.id));
            if (enabledPlugins.length > 0 && added.length === 0) {
              continue;
            }
            this.plugins = this.plugins.filter((existing) => existing.installationId !== installationId);
            this.plugins.push(...added);
            this.installations.set(installationId, {
              v: 3,
              installationId,
              source: p.source,
              origin: p.origin || '保存されたもの',
              definitions,
              enabledIndexes: added.map((plugin) => plugin.index),
              sourceDigest: p.sourceDigest,
              definitionsDigest: p.definitionsDigest,
            });
            continue;
          }

          /* v1/v2 legacy fallback */
          if (!p.installationId) {
            const legacyKey = `${p.origin || ''}\u0000${p.source}`;
            if (legacySeen.has(legacyKey)) continue;
            legacySeen.add(legacyKey);
          }
          await this.install(p.source, p.origin || '保存されたもの', {
            silent: true,
            fromLoad: true,
            loadGeneration,
            installationId: p.installationId || newInstallId(),
            enabledIndexes: Array.isArray(p.enabledIndexes) ? p.enabledIndexes : null,
          });
          if (this._clearGeneration !== loadGeneration) return;
        } catch { continue; }
      }
    } catch { recordFallback('plugins:catch_L269'); }
  }

  save() {
    const list = [];
    const seen = new Set();
    for (const [id, inst] of this.installations.entries()) {
      seen.add(id);
      const activeIndexes = this.plugins.filter((p) => p.installationId === id).map((p) => p.index);
      list.push({
        v: 3,
        installationId: id,
        source: inst.source,
        origin: inst.origin,
        definitions: inst.definitions || [],
        enabledIndexes: activeIndexes,
        ...(inst.sourceDigest == null ? {} : { sourceDigest: inst.sourceDigest }),
        ...(inst.definitionsDigest == null ? {} : { definitionsDigest: inst.definitionsDigest }),
      });
    }
    for (const p of this.plugins) {
      if (seen.has(p.installationId)) continue;
      seen.add(p.installationId);
      const activePlugins = this.plugins.filter((x) => x.installationId === p.installationId);
      const definitions = activePlugins.map((x) => ({ index: x.index, name: x.name, description: x.description }));
      list.push({
        v: 3,
        installationId: p.installationId,
        source: p.source,
        origin: p.origin,
        definitions,
        enabledIndexes: activePlugins.map((x) => x.index),
        sourceDigest: manifestSourceDigest(p.source),
        definitionsDigest: manifestDefinitionsDigest(definitions),
      });
    }
    try {
      localStorage.setItem(STORE_KEY, JSON.stringify(list));
      return { ok: true };
    } catch (error) {
      return { ok: false, error: (error && error.message) || 'plugin storage failed' };
    }
  }

  async install(source, origin, opts = {}) {
    if (!opts.fromLoad && this.ready) await this.ready;
    if (typeof source !== 'string' || !source.trim()) return { error: t('plugins.emptySource') };
    if (sourceBytes(source) > MAX_PLUGIN_SOURCE_BYTES) return { error: t('plugins.tooLarge') };
    const { runInSandbox } = await loadScriptSandbox();
    const discovered = await runInSandbox({
      source, mode: 'discover', api: Object.create(null), out: () => {}, timeout: 10000,
    });
    if (discovered.error) return { error: t('plugins.discoverError', { error: discovered.error }) };
    if (!Array.isArray(discovered.value) || discovered.value.length > MAX_PLUGIN_DEFINITIONS) {
      return { error: t('plugins.definitionLimit', { max: MAX_PLUGIN_DEFINITIONS }) };
    }
    let totalMetadataBytes = 0;
    for (const def of discovered.value) {
      if (!def || typeof def !== 'object' || Array.isArray(def)) {
        return { error: t('plugins.invalidDefinition') };
      }
      const name = String(def.name || '').slice(0, 80);
      const desc = String(def.description || '').slice(0, 200);
      totalMetadataBytes += (name.length + desc.length) * 2;
      if (totalMetadataBytes > MAX_PLUGIN_METADATA_BYTES) {
        return { error: t('plugins.metadataLimit') };
      }
    }

    const installationId = canonicalInstallationId(opts.installationId, newInstallId());
    const enabled = canonicalEnabledIndexSet(opts.enabledIndexes);
    const definitions = (discovered.value || []).map((def, index) => ({
      index,
      name: def.name,
      description: def.description,
    }));
    const sourceDigest = manifestSourceDigest(source);
    const definitionsDigest = manifestDefinitionsDigest(definitions);
    const all = definitions.map((def) => ({
      id: `${installationId}:${def.index}`,
      installationId,
      name: def.name,
      description: def.description,
      index: def.index,
      source,
      origin: origin || '不明',
    }));
    if (!all.length) return { error: t('plugins.noDefinition') };
    if (opts.fromLoad && opts.loadGeneration != null && this._clearGeneration !== opts.loadGeneration) {
      return { ok: true, added: [], installationId, superseded: true };
    }
    const candidateAdded = enabled ? all.filter((plugin) => enabled.has(plugin.index)) : all;
    const added = opts.fromLoad
      ? candidateAdded.filter((plugin) => !this._removedIds?.has(plugin.id))
      : candidateAdded;
    if (opts.fromLoad && candidateAdded.length > 0 && added.length === 0) {
      return { ok: true, added: [], installationId, suppressedByRemove: true };
    }
    /* A persisted installation may intentionally have no enabled definitions;
       a fresh installation may not. */
    if (!added.length && !enabled) return { error: t('plugins.noDefinition') };
    if (!opts.fromLoad) {
      for (const plugin of added) this._removedIds?.delete(plugin.id);
    }

    const before = !opts.silent ? snapshotRegistryState(this) : null;
    this.installations.set(installationId, {
      v: 3,
      installationId,
      source,
      origin: origin || '不明',
      definitions,
      enabledIndexes: added.map((p) => p.index),
      sourceDigest,
      definitionsDigest,
    });

    this.plugins = this.plugins.filter((existing) => existing.installationId !== installationId);
    this.plugins.push(...added);
    if (!opts.silent) {
      const saved = saveRegistryOrRollback(this, before);
      if (!saved.ok) {
        return { error: t('plugins.saveError', { error: saved.error }), persistenceError: true };
      }
    }
    return { ok: true, added, installationId };
  }

  async installFromUrl(url, options = {}) {
    const checked = validatePluginUrl(url);
    if (!checked.ok) return { error: checked.error };
    // #8940: the byte cap only advances when the server actually produces bytes,
    // so a host that never returns headers, or returns headers then stalls the
    // body stream, left the returned Promise pending forever and pinned the
    // install workflow. Bound the whole remote exchange with a deadline and honor
    // a caller-supplied AbortSignal; both abort the fetch and reject the read.
    const deadlineMs = Number.isFinite(options.timeoutMs) ? Math.max(0, options.timeoutMs) : PLUGIN_INSTALL_DEADLINE_MS;
    const controller = new AbortController();
    const callerSignal = options.signal ?? null;
    let timer = null;
    let rejectBailout = null;
    const TIMEOUT = new Error('PLUGIN_TIMEOUT');
    // A single "bailout" promise rejects the race on EITHER the deadline or a
    // caller abort, so cancellation is prompt even when a remote fetch ignores
    // the AbortSignal (never-resolving headers or a stalled body reader).
    const bailout = new Promise((_, reject) => { rejectBailout = reject; });
    const onCallerAbort = () => {
      controller.abort(callerSignal.reason ?? new Error('PLUGIN_ABORT'));
      rejectBailout(callerSignal.reason ?? new Error('PLUGIN_ABORT'));
    };
    if (callerSignal) {
      if (callerSignal.aborted) return { error: t('plugins.cancelled'), aborted: true };
      callerSignal.addEventListener('abort', onCallerAbort, { once: true });
    }
    if (Number.isFinite(deadlineMs)) {
      timer = setTimeout(() => {
        controller.abort(TIMEOUT);
        rejectBailout(TIMEOUT);
      }, deadlineMs);
    }
    const exchange = (async () => {
      const res = await fetch(checked.href, { credentials: 'omit', referrerPolicy: 'no-referrer', signal: controller.signal });
      const finalUrl = typeof res?.url === 'string' && res.url.trim() !== '' ? res.url.trim() : '';
      if (finalUrl) {
        const finalChecked = validatePluginUrl(finalUrl);
        if (!finalChecked.ok) {
          try { await res.body?.cancel?.(); } catch { recordFallback('plugins:catch_L435'); }
          return { error: t('plugins.redirect') };
        }
      }
      if (!res.ok) {
        try { await res.body?.cancel?.(); } catch { recordFallback('plugins:catch_L440'); }
        return { error: t('plugins.httpError', { status: res.status }) };
      }
      return { ok: true, source: await boundedResponseText(res), origin: finalUrl || checked.href, needsConfirmation: true };
    })();
    // Never leave the losing side of the race as an unhandled rejection: a
    // deadline/caller abort aborts the fetch, but a stalled reader that ignores
    // the signal must not crash the process after we have already returned.
    exchange.catch(() => {});
    try {
      return await Promise.race([exchange, bailout]);
    } catch (err) {
      if (err?.message === 'PLUGIN_TOO_LARGE') return { error: t('plugins.tooLarge') };
      if (err?.message === 'PLUGIN_UNBOUNDED_RESPONSE') return { error: t('plugins.unknownSize') };
      if (callerSignal?.aborted) return { error: t('plugins.cancelled'), aborted: true };
      if (err?.message === 'PLUGIN_TIMEOUT' || err?.name === 'AbortError') return { error: t('plugins.timeout'), timeout: true };
      return { error: t('plugins.fetchError', { error: err?.message || err }) };
    } finally {
      if (timer) clearTimeout(timer);
      if (callerSignal) callerSignal.removeEventListener('abort', onCallerAbort);
    }
  }

  remove(id) {
    const before = snapshotRegistryState(this);
    this.plugins = this.plugins.filter((p) => p.id !== id);
    const referenced = new Set(this.plugins.map((p) => p.installationId));
    for (const instId of [...this.installations.keys()]) {
      if (!referenced.has(instId)) this.installations.delete(instId);
    }
    const saved = saveRegistryOrRollback(this, before);
    if (!saved.ok) {
      return { ok: false, error: saved.error, persistenceError: true };
    }
    if (typeof id === 'string' && id) (this._removedIds ??= new Set()).add(id);
    return { ok: true };
  }

  clear() {
    const before = snapshotRegistryState(this);
    this.plugins = [];
    this.installations.clear();
    const saved = saveRegistryOrRollback(this, before);
    if (!saved.ok) {
      return { ok: false, error: saved.error, persistenceError: true };
    }
    this._clearGeneration += 1;
    this._removedIds?.clear();
    return { ok: true };
  }

  async run(id, out, options = {}) {
    if (this.ready) await this.ready;
    const p = this.plugins.find((x) => x.id === id);
    if (!p) return { error: t('plugins.notFound') };
    // The manifest check protects restore, but the public registry objects can
    // still be mutated after load. Never execute a selected entry whose source
    // or display metadata has drifted from its canonical installation record.
    const installation = this.installations.get(p.installationId);
    if (!selectedPluginIsBound(p, installation)) {
      return { error: t('plugins.changed') };
    }
    const signal = options?.signal ?? null;
    if (signal?.aborted) return { error: t('plugins.cancelled'), aborted: true };
    const { createApi, runInSandbox } = await loadScriptSandbox();
    const { api, print } = createApi(this.app, out, options);
    return runInSandbox({ source: p.source, mode: 'plugin', index: p.index, api,
      out: (...args) => print(...args),
      expectedDefinition: { name: p.name, description: p.description }, signal });
  }
}

// REG-PLUGIN-LEGACY-EXAMPLE: installations keep their original source
// after the app updates. Match the two exact examples shipped before #10242
// (8403499e), not labels alone; an edited or imported plugin is not ours.
const LEGACY_EXAMPLES = [
  ['サンプル', '大きい関数を並べる', '命令数の多い関数から順に 30 個。処理の中心を探すときに。', ' 命令'],
  ['Example', 'Largest functions', 'List the 30 largest functions by instruction count.', ' instructions'],
].map(([origin, name, description, unit]) => [origin, `hex.plugin({
  name: ${JSON.stringify(name)},
  description: ${JSON.stringify(description)},
  async run(hex, print) {
    const list = (await hex.functions())
      .filter((f) => f.size)
      .sort((a, b) => Number(b.size - a.size))
      .slice(0, 30);
    for (const f of list) {
      print(hex.hex(f.addr), String(Number(f.size) / 4) + ${JSON.stringify(unit)}, f.name || '');
    }
  },
});`]);

export function isLegacyBundledExample(entry) {
  return entry?.index === 0 && LEGACY_EXAMPLES.some(([origin, source]) =>
    entry.origin === origin && entry.source === source);
}

// REG-PLUGIN-PREVIOUS-SAMPLE: the first bounded sample still lacked a
// partial-size count. Its two stock sources are frozen exactly as shipped
// (before #10259), independent of subsequent UI language or catalog edits.
const PREFIX_LABELS = [
  [
    "サンプル",
    "大きい関数を並べる",
    "索引の先頭最大256件から、バイト数の大きい関数を最大30件表示します。",
    "索引の先頭最大256件を対象とするサンプルです。ファイル全体の順位ではありません。",
    "索引に関数がまだありません。関数の索引を開き、読み込み後に再実行してください。",
    "この範囲でサイズが分かる関数はありません。先頭の関数を最大10件表示します（サイズ順ではありません）。",
  ],
  [
    "Example",
    "Largest functions",
    "List up to 30 functions by byte size among up to the first 256 indexed functions.",
    "Sample limited to the first 256 indexed functions. This is not a whole-file ranking.",
    "No functions are indexed yet. Open the function index, wait for it to load, then run the sample again.",
    "Function sizes are unknown in this sample. Showing up to the first 10 functions, not sorted by size.",
  ],
];
const PREVIOUS_BOUNDED_EXAMPLES = PREFIX_LABELS.map(([origin, name, description, scope, empty, unknownSizes]) => [origin, `hex.plugin({
  name: ${JSON.stringify(name)},
  description: ${JSON.stringify(description)},
  async run(hex, print) {
    // The sandbox counts the whole RPC response, not just the printed rows.
    const functions = await hex.functions(256);
    const list = functions
      .filter((f) => f.size)
      .sort((a, b) => Number(b.size - a.size))
      .slice(0, 30);
    print(${JSON.stringify(scope)});
    if (!functions.length) {
      print(${JSON.stringify(empty)});
      return;
    }
    if (!list.length) {
      print(${JSON.stringify(unknownSizes)});
      for (const f of functions.slice(0, 10)) print(hex.hex(f.addr), f.name || '');
      return;
    }
    for (const f of list) {
      print(hex.hex(f.addr), String(f.size) + ' B', f.name || '');
    }
  },
});`]);

export function isPreviousBundledExample(entry) {
  return entry?.index === 0 && PREVIOUS_BOUNDED_EXAMPLES.some(([origin, source]) =>
    entry.origin === origin && entry.source === source);
}

// Keep the shipped 256-row sample recognizable in both languages. Never
// replace a persisted installation or run different code in its place.
export function prefixExampleSource(translate = t) {
  return `hex.plugin({
  name: ${JSON.stringify(translate('plugins.exampleName'))},
  description: ${JSON.stringify(translate('plugins.exampleDescription'))},
  async run(hex, print) {
    // The sandbox counts the whole RPC response, not just the printed rows.
    const functions = await hex.functions(256);
    const known = functions.filter((f) => f.size);
    const list = known
      .sort((a, b) => Number(b.size - a.size))
      .slice(0, 30);
    print(${JSON.stringify(translate('plugins.exampleSampleScope'))});
    if (!functions.length) {
      print(${JSON.stringify(translate('plugins.exampleNoFunctions'))});
      return;
    }
    if (!list.length) {
      print(${JSON.stringify(translate('plugins.exampleUnknownSizes'))});
      for (const f of functions.slice(0, 10)) print(hex.hex(f.addr), f.name || '');
      return;
    }
    if (known.length < functions.length) {
      print(${JSON.stringify(translate('plugins.examplePartialSizes'))}
        .replace('{available}', String(known.length))
        .replace('{sampled}', String(functions.length))
        .replace('{shown}', String(list.length)));
    }
    for (const f of list) {
      print(hex.hex(f.addr), String(f.size) + ' B', f.name || '');
    }
  },
});`;
}

const PREFIX_EXAMPLES = PREFIX_LABELS.map(([origin, name, description, scope, empty, unknown]) => {
  const historical = {
    'plugins.exampleName': name, 'plugins.exampleDescription': description,
    'plugins.exampleSampleScope': scope, 'plugins.exampleNoFunctions': empty,
    'plugins.exampleUnknownSizes': unknown,
    'plugins.examplePartialSizes': origin === 'サンプル'
      ? '対象{sampled}件のうちサイズが分かるのは{available}件です。その中から{shown}件を表示します。'
      : 'Sizes are known for {available} of {sampled} sampled functions; showing {shown} of those.',
  };
  return [origin, prefixExampleSource(key => historical[key])];
});

export function isPrefixBundledExample(entry) {
  return entry?.index === 0 && PREFIX_EXAMPLES.some(([origin, source]) =>
    entry.origin === origin && entry.source === source);
}

// #10273: selecting a prefix before sorting hid every larger row after 256.
// Only the top 30 travel over RPC. Estimates retain their own display marker.
export function examplePluginSource() {
  return `hex.plugin({
  name: ${JSON.stringify(t('plugins.exampleName'))},
  description: ${JSON.stringify(pick('索引をサイズ順に並べて上位30件を表示します。', 'Show the 30 largest indexed functions.'))},
  async run(hex, print) {
    const rows = await hex.functions({ limit: 30, sort: 'size' });
    if (!rows.length) {
      print(${JSON.stringify(t('plugins.exampleNoFunctions'))});
      return;
    }
    const known = rows.filter(f => (f.size ?? f.estimatedSize) > 0);
    if (!known.length) {
      print(${JSON.stringify(t('plugins.exampleUnknownSizes'))});
      for (const f of rows.slice(0, 10)) print(hex.hex(f.addr), f.name.slice(0, 256));
      return;
    }
    print(${JSON.stringify(pick('索引のサイズ上位（~ は推定値）', 'Largest indexed functions (~ means estimated)'))}, known.length);
    if (!rows.indexComplete) print(${JSON.stringify(pick('関数の索引は未完成です。', 'Function indexing is incomplete.'))});
    for (const f of known) {
      const bytes = f.size == null ? '~' + String(f.estimatedSize) : String(f.size);
      print(hex.hex(f.addr), bytes + ' B', f.name.length > 256 ? f.name.slice(0, 255) + '…' : f.name);
    }
  },
});`;
}

// Preserve the original string export for callers that import the default example.
export const EXAMPLE_PLUGIN = examplePluginSource();

export {
  PlatformPluginRegistry, platformPlugins,
  registerFormat, registerArchitecture, registerAnalyzer, registerKnowledgeProvider,
  registerSignatureProvider, registerRecognitionProvider,
  registerViewContribution, registerGoalProvider,
} from './platform/plugin-api.js';
