import fs from "node:fs";
import { pathToFileURL } from "node:url";
import http from "node:http";
import https from "node:https";
import { Readable } from "node:stream";
import { loadConfig } from "../core/config.mjs";
import { createDecisionCache } from "../core/decision-cache.mjs";
import { createPipeline } from "../core/pipeline.mjs";

/**
 * Pruning proxy.
 *
 * Why this exists: not every host exposes a hook that can rewrite an assembled
 * model request. Codex is the clearest case — its hook system is stable and
 * enabled, but its events (PreToolUse, PermissionRequest, PostToolUse,
 * PreCompact, PostCompact, SessionStart, SessionEnd, SubagentStart/Stop,
 * Interrupt) describe tool and session lifecycle, not the message array. The
 * supported way to influence what Codex sends to a model is to point a
 * `model_provider` at a different `base_url`.
 *
 * This server is that `base_url`. It accepts an OpenAI-shaped request (Responses
 * or Chat Completions), prunes stale tool output, and forwards a byte-identical
 * stream back. Anything unexpected — a body it cannot parse, a host it cannot
 * reach, an internal error — results in the *original* request being forwarded
 * unchanged.
 *
 * Latency policy: by default (`JEV_PRUNING_BACKGROUND=true`) the proxy applies
 * only decisions that are already cached, so a model request never waits on
 * OpenJEV. New tool output is classified in the background and takes effect on
 * the following request.
 */

const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "host",
  "content-length",
]);

const HEADER_NAME_TOKEN = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

function hopByHopHeaders(headers) {
  const excluded = new Set(HOP_BY_HOP);
  const connection = headers?.connection;
  const values = Array.isArray(connection) ? connection : connection == null ? [] : [connection];
  for (const value of values) {
    for (const rawToken of String(value).split(",")) {
      const token = rawToken.trim();
      if (token && HEADER_NAME_TOKEN.test(token)) excluded.add(token.toLowerCase());
    }
  }
  return excluded;
}

const DEFAULT_MAX_BODY_BYTES = 32 * 1024 * 1024;
const DEFAULT_UPSTREAM_TIMEOUT_MS = 120_000;
const DEFAULT_PROXY_LOCK_WAIT_MS = 150;
const LOOPBACK_HOST_RE = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/i;

function isLoopbackHostHeader(value) {
  return typeof value === "string" && LOOPBACK_HOST_RE.test(value.trim());
}

function isAllowedOriginHeader(value) {
  if (value === undefined) return true;
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  if (!trimmed || trimmed.toLowerCase() === "null") return false;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    return LOOPBACK_HOST_RE.test(parsed.host);
  } catch {
    return false;
  }
}

function isCrossSiteRequest(req) {
  const secFetchSite = req.headers?.["sec-fetch-site"];
  if (typeof secFetchSite !== "string") return false;
  return secFetchSite.split(",").some((token) => token.trim().toLowerCase() === "cross-site");
}

function resolveUpstreamTimeoutMs(options = {}) {
  const raw = options.upstreamTimeoutMs ?? process.env.JEV_PROXY_UPSTREAM_TIMEOUT_MS ?? DEFAULT_UPSTREAM_TIMEOUT_MS;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error("jev-prune proxy upstream timeout must be a positive integer");
  }
  return value;
}

function resolveProxyLockWaitMs(options = {}) {
  const raw = options.cacheLockTimeoutMs ?? options.maxWaitMs ?? DEFAULT_PROXY_LOCK_WAIT_MS;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error("jev-prune proxy cache lock wait must be a positive integer");
  }
  return value;
}

function resolveMaxBodyBytes(options = {}) {
  const raw = options.maxBodyBytes ?? process.env.JEV_PROXY_MAX_BODY_BYTES ?? DEFAULT_MAX_BODY_BYTES;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error("jev-prune proxy max body size must be a positive integer");
  }
  return value;
}

function declaredContentLength(req) {
  const value = req.headers["content-length"];
  if (value == null) return null;
  if (Array.isArray(value) || !/^\d+$/.test(String(value))) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : Number.POSITIVE_INFINITY;
}

function readBodyBounded(req, maxBodyBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;

    const cleanup = () => {
      req.off("data", onData);
      req.off("end", onEnd);
      req.off("error", onError);
      req.off("aborted", onAborted);
    };
    const finish = (value) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(value);
    };
    const fail = (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };
    const onData = (chunk) => {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += bytes.length;
      if (total > maxBodyBytes) {
        finish({ tooLarge: true, body: null });
        return;
      }
      chunks.push(bytes);
    };
    const onEnd = () => finish({ tooLarge: false, body: Buffer.concat(chunks, total) });
    const onError = (error) => fail(error);
    const onAborted = () => fail(new Error("request aborted"));

    req.on("data", onData);
    req.on("end", onEnd);
    req.on("error", onError);
    req.on("aborted", onAborted);
  });
}

function rejectOversizedRequest(req, res) {
  res.writeHead(413, { "content-type": "text/plain; charset=utf-8", connection: "close" });
  res.end("request body too large");
  // Discard any bytes already in flight without retaining them, then close the
  // connection after the 413 is flushed so a slow sender cannot pin resources.
  req.resume();
  res.once("finish", () => {
    if (!req.complete) req.destroy();
  });
}

function groupForToolName(name) {
  const tool = String(name || "").toLowerCase();
  if (tool.includes("read") || tool === "cat") return { group: "file" };
  if (tool.includes("edit") || tool.includes("write") || tool.includes("patch")) return { group: "diff" };
  if (tool.includes("grep") || tool.includes("search") || tool.includes("glob") || tool.includes("find")) {
    return { group: "search" };
  }
  if (tool.includes("shell") || tool.includes("bash") || tool.includes("exec") || tool.includes("command")) {
    return { group: "command" };
  }
  return { group: "other" };
}

/** Extracts prunable items from an OpenAI Responses API request body. */
export function extractResponsesInput(body) {
  const input = Array.isArray(body.input) ? body.input : null;
  if (!input) return null;
  const items = [];
  const refs = [];
  let position = 0;
  for (let i = 0; i < input.length; i += 1) {
    const entry = input[i];
    if (!entry || typeof entry !== "object") {
      continue;
    }
    const isToolResult = entry.type === "function_call_output" || entry.type === "local_shell_call_output" || entry.role === "tool";
    if (isToolResult) {
      const text =
        typeof entry.output === "string"
          ? entry.output
          : typeof entry.content === "string"
            ? entry.content
            : JSON.stringify(entry.output ?? entry.content ?? "");
      const callId = entry.call_id || entry.id || `out_${i}`;
      items.push({
        id: String(callId),
        role: "tool",
        tool: entry.name || entry.tool || "tool",
        text,
        position,
        meta: groupForToolName(entry.name || entry.tool),
        flags: {},
      });
      refs.push({ index: i, kind: "responses" });
      position += 1;
      continue;
    }
    const isMessage = entry.type === "message" || typeof entry.role === "string";
    const role = entry.role === "user" ? "user" : entry.role === "system" || entry.role === "developer" ? entry.role : "assistant";
    // Reasoning/function-call entries are assistant-side and never pruned, but
    // they still occupy a position so boundaries are correct.
    items.push({
      id: String(entry.id || `entry_${i}`),
      role: isMessage ? role : "assistant",
      tool: null,
      text: "",
      position,
      meta: {},
      flags: {},
    });
    refs.push({ index: i, kind: isMessage ? "other" : "asis" });
    position += 1;
  }
  return { items, refs };
}

/** Extracts prunable items from an OpenAI Chat Completions request body. */
export function extractChatMessages(body) {
  const messages = Array.isArray(body.messages) ? body.messages : null;
  if (!messages) return null;
  const items = [];
  const refs = [];
  let position = 0;

  // Chat Completions requires every tool_call to be answered by a tool message,
  // so a pruned tool message is rewritten rather than removed.
  for (let i = 0; i < messages.length; i += 1) {
    const message = messages[i];
    if (!message || typeof message !== "object") continue;
    if (message.role === "tool") {
      const text = typeof message.content === "string" ? message.content : JSON.stringify(message.content ?? "");
      items.push({
        id: String(message.tool_call_id || `tool_${i}`),
        role: "tool",
        tool: message.name || "tool",
        text,
        position,
        meta: groupForToolName(message.name),
        flags: {},
      });
      refs.push({ index: i, kind: "chat" });
      position += 1;
      continue;
    }
    const role = message.role === "user" ? "user" : message.role === "system" || message.role === "developer" ? message.role : "assistant";
    items.push({
      id: `msg_${i}`,
      role,
      tool: null,
      text: typeof message.content === "string" ? message.content : "",
      position,
      meta: {},
      flags: {},
    });
    refs.push({ index: i, kind: "asis" });
    position += 1;
  }
  return { items, refs };
}

function applyToResponses(body, extracted, plan) {
  const droppedById = new Map(
    plan.decisions.filter((decision) => decision.action === "drop").map((decision) => [decision.id, decision]),
  );
  if (droppedById.size === 0) return { changed: false };
  let changed = false;
  extracted.refs.forEach((ref, index) => {
    if (ref.kind !== "responses") return;
    const item = extracted.items[index];
    const decision = droppedById.get(item.id);
    if (!decision) return;
    const entry = body.input[ref.index];
    if (!entry) return;
    const tokens = decision.tokens ?? item.tokens ?? 0;
    const marker = `[jev-prune] this tool output (${tokens} tokens) was omitted: superseded, duplicated or verbose.`;
    if (
      Object.prototype.hasOwnProperty.call(entry, "output") ||
      entry.type === "function_call_output" ||
      entry.type === "local_shell_call_output"
    ) {
      entry.output = marker;
    } else {
      entry.content = marker;
    }
    changed = true;
  });
  return { changed };
}

function applyToChat(body, extracted, plan) {
  const droppedById = new Map(
    plan.decisions.filter((decision) => decision.action === "drop").map((decision) => [decision.id, decision]),
  );
  if (droppedById.size === 0) return { changed: false };
  let changed = false;
  extracted.refs.forEach((ref, index) => {
    if (ref.kind !== "chat") return;
    const item = extracted.items[index];
    const decision = droppedById.get(item.id);
    if (!decision) return;
    const message = body.messages[ref.index];
    if (!message) return;
    const tokens = decision.tokens ?? item.tokens ?? 0;
    message.content = `[jev-prune] this tool output (${tokens} tokens) was omitted: superseded, duplicated or verbose.`;
    changed = true;
  });
  return { changed };
}

export function createPruningProxy(options = {}) {
  const proxyLockWaitMs = resolveProxyLockWaitMs(options);
  let pipeline = options.pipeline;
  if (!pipeline) {
    const defaultConfig = loadConfig();
    const defaultCache = createDecisionCache({
      path: defaultConfig.cachePath,
      policyVersion: defaultConfig.policyVersion,
      lockTimeoutMs: proxyLockWaitMs,
    });
    pipeline = createPipeline({ config: defaultConfig, cache: defaultCache });
  }
  const config = pipeline.config;
  const upstream = options.upstream || process.env.JEV_PROXY_UPSTREAM || "https://api.openai.com";
  const upstreamUrl = new URL(upstream);
  const maxBodyBytes = resolveMaxBodyBytes(options);
  const upstreamTimeoutMs = resolveUpstreamTimeoutMs(options);

  function saveProxyState() {
    let cacheResult;
    if (pipeline.cache && typeof pipeline.cache.save === "function") {
      cacheResult = pipeline.cache.save({ maxWaitMs: proxyLockWaitMs });
      if (pipeline.metrics && typeof pipeline.metrics.save === "function") {
        pipeline.metrics.save({ maxWaitMs:proxyLockWaitMs });
      }
    } else {
      cacheResult = pipeline.saveState();
    }
    if (cacheResult && cacheResult.saved === false && cacheResult.error) {
      process.stderr.write(`[jev-prune] proxy cache save failed: ${cacheResult.error}\n`);
    }
    return cacheResult;
  }

  function isPrunableJsonRequest(req) {
    if (req.method !== "POST") return false;
    const encoding = String(req.headers["content-encoding"] || "").trim().toLowerCase();
    if (encoding && encoding !== "identity") return false;
    const contentType = String(req.headers["content-type"] || "").trim().toLowerCase();
    if (!contentType) return false;
    const mediaType = contentType.split(";")[0].trim();
    return mediaType === "application/json" || mediaType.endsWith("+json");
  }

  async function pruneRequestBody(rawBody) {
    // Returns the body to forward. Any failure returns the original bytes.
    if (typeof pipeline.refreshMode === "function") pipeline.refreshMode();
    if (!config.usable) return rawBody;
    const isBuffer = Buffer.isBuffer(rawBody);
    const bodyText = isBuffer ? rawBody.toString("utf8") : rawBody;
    let parsed;
    try {
      parsed = JSON.parse(bodyText);
    } catch {
      return rawBody;
    }
    if (!parsed || typeof parsed !== "object") return rawBody;

    const extracted = extractChatMessages(parsed) || extractResponsesInput(parsed);
    if (!extracted || extracted.items.length === 0) return rawBody;
    if (!extracted.items.some((item) => item.role === "tool")) return rawBody;

    try {
      const { plan } = await pipeline.run(extracted.items, {
        scope: `proxy:${upstreamUrl.host}`,
        taskText: lastUserText(parsed),
        mode: config.mode,
        // Background mode: never make the model request wait for OpenJEV.
        allowBlockingRequests: !config.background,
      });

      if (config.background && plan.stats.cacheMisses > 0) {
        void Promise.resolve(
          pipeline.prewarm(extracted.items, { scope: `proxy:${upstreamUrl.host}`, taskText: lastUserText(parsed), mode: config.mode }),
        ).then(() => { saveProxyState(); }).catch(() => {});
      }

      if (config.mode !== "active") {
        saveProxyState();
        return rawBody;
      }

      const applied = extractChatMessages(parsed)
        ? applyToChat(parsed, extracted, plan)
        : applyToResponses(parsed, extracted, plan);
      saveProxyState();
      if (!applied.changed) return rawBody;
      const serialized = JSON.stringify(parsed);
      return isBuffer ? Buffer.from(serialized, "utf8") : serialized;
    } catch {
      return rawBody;
    }
  }

  async function handle(req, res) {
    if (!isLoopbackHostHeader(req.headers?.host)) {
      res.writeHead(403, { "content-type": "text/plain; charset=utf-8" }).end("forbidden host");
      return;
    }
    if (!isAllowedOriginHeader(req.headers?.origin) || isCrossSiteRequest(req)) {
      res.writeHead(403, { "content-type": "text/plain; charset=utf-8" }).end("forbidden origin");
      return;
    }

    const requestTarget = typeof req.url === "string" ? req.url : "";
    if (!requestTarget.startsWith("/") || requestTarget.startsWith("//")) {
      res.writeHead(400, { "content-type": "text/plain; charset=utf-8" }).end("unsupported request target");
      return;
    }

    let target;
    try {
      target = new URL(requestTarget, upstreamUrl);
    } catch {
      res.writeHead(400, { "content-type": "text/plain; charset=utf-8" }).end("bad request target");
      return;
    }
    if (target.origin !== upstreamUrl.origin) {
      res.writeHead(400, { "content-type": "text/plain; charset=utf-8" }).end("cross-origin request target rejected");
      return;
    }

    const contentLength = declaredContentLength(req);
    if (contentLength !== null && contentLength > maxBodyBytes) {
      rejectOversizedRequest(req, res);
      return;
    }

    let bodyResult;
    try {
      bodyResult = await readBodyBounded(req, maxBodyBytes);
    } catch {
      if (!res.headersSent) {
        res.writeHead(400);
        res.end("bad request");
      } else if (!res.destroyed) {
        res.destroy();
      }
      return;
    }
    if (bodyResult.tooLarge) {
      rejectOversizedRequest(req, res);
      return;
    }
    const rawBody = bodyResult.body;

    const forwardedHeaders = {};
    const requestHopByHop = hopByHopHeaders(req.headers);
    for (const [key, value] of Object.entries(req.headers)) {
      if (requestHopByHop.has(key.toLowerCase())) continue;
      forwardedHeaders[key] = value;
    }

    let outgoingBody = rawBody;
    if (rawBody && rawBody.length > 0 && isPrunableJsonRequest(req)) {
      try {
        outgoingBody = await pruneRequestBody(rawBody);
      } catch {
        outgoingBody = rawBody;
      }
    }

    const transport = target.protocol === "http:" ? http : https;
    let activeUpstreamResponse = null;
    let upstreamTimedOut = false;
    const outgoingLength = Buffer.byteLength(outgoingBody);
    const omitContentLength = outgoingLength === 0 && (req.method === "GET" || req.method === "HEAD");
    const upstreamHeaders = omitContentLength
      ? forwardedHeaders
      : { ...forwardedHeaders, "content-length": outgoingLength };

    const upstreamRequest = transport.request(
      {
        protocol: target.protocol,
        hostname: target.hostname,
        port: target.port || (target.protocol === "http:" ? 80 : 443),
        path: `${target.pathname}${target.search}`,
        method: req.method,
        headers: upstreamHeaders,
      },
      (upstreamResponse) => {
        activeUpstreamResponse = upstreamResponse;
        upstreamResponse.on("error", (error) => {
          if (!res.headersSent) {
            res.writeHead(502, { "content-type": "application/json" });
            res.end(
              JSON.stringify({
                error: { message: `jev-prune proxy upstream error: ${String(error && error.message ? error.message : error).slice(0, 200)}` },
              }),
            );
          } else if (!res.destroyed) {
            res.destroy(error);
          }
        });
        if (res.destroyed || res.writableEnded) {
          upstreamResponse.destroy();
          return;
        }
        const responseHeaders = {};
        const responseHopByHop = hopByHopHeaders(upstreamResponse.headers);
        for (const [key, value] of Object.entries(upstreamResponse.headers)) {
          if (responseHopByHop.has(key.toLowerCase())) continue;
          responseHeaders[key] = value;
        }
        res.writeHead(upstreamResponse.statusCode || 502, responseHeaders);
        upstreamResponse.pipe(res);
      },
    );

    upstreamRequest.setTimeout(upstreamTimeoutMs, () => {
      upstreamTimedOut = true;
      abortUpstream();
      if (!res.headersSent) {
        res.writeHead(504, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "jev-prune proxy upstream timeout" } }));
      } else if (!res.destroyed) {
        res.destroy();
      }
    });

    upstreamRequest.on("error", (error) => {
      if (upstreamTimedOut) return;
      // An unreachable upstream is reported as a normal upstream error; the
      // request itself was never blocked by pruning.
      if (!res.headersSent) {
        res.writeHead(502, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            error: { message: `jev-prune proxy upstream error: ${String(error && error.message ? error.message : error).slice(0, 200)}` },
          }),
        );
      } else if (!res.destroyed) {
        res.destroy(error);
      }
    });

    const abortUpstream = () => {
      if (!upstreamRequest.destroyed) upstreamRequest.destroy();
      if (activeUpstreamResponse && !activeUpstreamResponse.destroyed) activeUpstreamResponse.destroy();
    };
    req.on("aborted", abortUpstream);
    res.on("close", () => {
      if (!res.writableEnded) abortUpstream();
    });
    upstreamRequest.end(outgoingBody);
  }

  async function listen({ host = process.env.JEV_PROXY_HOST || "127.0.0.1", port = process.env.JEV_PROXY_PORT || 8787 } = {}) {
    // #10194 CLI-R2-006 (tests/audit-track-r2-06-jev-context.test.mjs):
    // reject 65536 before listen, but keep port 0 for ephemeral sockets.
    if (typeof port === "string" && /^\d+$/.test(port)) port = Number(port);
    if (!Number.isInteger(port) || port < 0 || port > 65535) {
      throw new RangeError("JEV_PROXY_PORT must be an integer between 0 and 65535");
    }
    const server = http.createServer((req, res) => {
      handle(req, res).catch(() => {
        if (!res.headersSent) {
          res.writeHead(500, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: { message: "jev-prune proxy internal error" } }));
        } else if (!res.destroyed) {
          res.destroy();
        }
      });
    });
    return new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, host, () => {
        server.off("error", reject);
        resolve(server);
      });
    });
  }

  return { listen, handle, pruneRequestBody, pipeline };
}

function lastUserText(body) {
  const messages = Array.isArray(body.messages) ? body.messages : null;
  if (messages) {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      if (messages[i] && messages[i].role === "user" && typeof messages[i].content === "string") return messages[i].content;
    }
  }
  const input = Array.isArray(body.input) ? body.input : null;
  if (input) {
    for (let i = input.length - 1; i >= 0; i -= 1) {
      const entry = input[i];
      if (entry && entry.role === "user" && (!entry.type || entry.type === "message")) {
        const content = entry.content;
        if (typeof content === "string") return content;
        if (Array.isArray(content)) {
          const text = content.filter((part) => part && typeof part.text === "string").map((part) => part.text).join("\n");
          if (text) return text;
        }
      }
    }
  }
  return "";
}

/** Entry point when executed directly: `node jev-context/proxy/server.mjs`. */
// #10194 CLI-R2-006: a symlink into "jev proxy #" must still listen.
// import.meta.main is unavailable on older supported Node releases.
if (import.meta.main ?? (process.argv[1] && fs.existsSync(process.argv[1])
    && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href)) {
  const { listen } = createPruningProxy();
  listen().then((server) => {
    const address = server.address();
    process.stdout.write(
      `jev-prune proxy listening on http://${address.address}:${address.port} (mode=${
        createPipeline().config.mode
      })\n`,
    );
  }).catch((error) => {
    process.stderr.write(`jev-prune proxy failed: ${error.message}\n`);
    process.exitCode = 1;
  });
}

export { DEFAULT_MAX_BODY_BYTES, HOP_BY_HOP, Readable, hopByHopHeaders };
