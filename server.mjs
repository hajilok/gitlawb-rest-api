#!/usr/bin/env node
// gitlawb-opengateway-proxy
// ============================================================================
// Tiny zero-dependency OpenAI-compatible proxy in front of the free, no-auth
// Gitlawb Opengateway (Xiaomi MiMo). Point Hermes, OpenClaw, 9router, or any
// other OpenAI-compatible client at:
//
//   http://localhost:19911/v1
//
// Endpoints:
//   GET  /v1/models             -> proxied from the upstream gateway
//   POST /v1/chat/completions   -> proxied (supports stream: true)
//   GET  /health                -> sanity check
//
// Env vars (all optional):
//   PORT             default 19911
//   UPSTREAM_BASE    default https://opengateway.gitlawb.com/v1/xiaomi-mimo
//   MERGE_REASONING  "1" -> fold reasoning_content into content as
//                    <think>...</think> blocks (for clients that don't
//                    understand the reasoning_content field). Default: off,
//                    pass through unchanged.
//   DROP_KEEPALIVE   "1" (default) -> drop the upstream's empty keepalive
//                    chunks that some strict OpenAI clients choke on.
//   DEBUG            "1" -> log requests/responses to stderr.
// ============================================================================

import http from "node:http";
import { URL } from "node:url";

const PORT = Number(process.env.PORT || 19911);
const UPSTREAM = (process.env.UPSTREAM_BASE || "https://opengateway.gitlawb.com/v1/xiaomi-mimo").replace(/\/$/, "");
const MERGE_REASONING = process.env.MERGE_REASONING === "1";
const DROP_KEEPALIVE = process.env.DROP_KEEPALIVE !== "0";
const DEBUG = process.env.DEBUG === "1";

const FALLBACK_MODELS = [
  "mimo-v2.5-pro",
  "mimo-v2.5",
  "mimo-v2-pro",
  "mimo-v2-omni",
  "mimo-v2-flash",
];

const log = (...args) => DEBUG && console.error("[proxy]", ...args);

function cors(headers = {}) {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Api-Key, api-key",
    ...headers,
  };
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, cors({ "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) }));
  res.end(body);
}

async function readBody(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  return Buffer.concat(chunks).toString("utf8");
}

// ----- reasoning_content handling for non-stream responses ------------------
function rewriteNonStreamReasoning(obj) {
  if (!MERGE_REASONING || !obj || !Array.isArray(obj.choices)) return obj;
  for (const ch of obj.choices) {
    const m = ch?.message;
    if (m && typeof m.reasoning_content === "string" && m.reasoning_content.length > 0) {
      const prefix = `<think>\n${m.reasoning_content}\n</think>\n\n`;
      m.content = prefix + (m.content ?? "");
      delete m.reasoning_content;
    }
  }
  return obj;
}

// ----- streaming chunk rewrite ----------------------------------------------
// Some clients don't understand `reasoning_content`. If MERGE_REASONING is set,
// fold each `delta.reasoning_content` into a `<think>` block in `delta.content`
// so the reasoning is visible inline. Otherwise pass through unchanged.
// In all modes, optionally drop pure-keepalive chunks (delta with no fields).
function rewriteStreamLine(line) {
  if (!line.startsWith("data:")) return line;
  const payload = line.slice(5).trim();
  if (!payload || payload === "[DONE]") return line;
  let obj;
  try { obj = JSON.parse(payload); } catch { return line; }

  if (DROP_KEEPALIVE && Array.isArray(obj.choices) && obj.choices.length > 0) {
    const allEmpty = obj.choices.every((c) => {
      const d = c?.delta;
      if (!d) return true;
      // truly empty: no content, no reasoning_content, no role, no tool_calls
      return !d.content && !d.reasoning_content && !d.role && !d.tool_calls && !c.finish_reason;
    });
    if (allEmpty) return null;
  }

  if (MERGE_REASONING && Array.isArray(obj.choices)) {
    for (const ch of obj.choices) {
      const d = ch?.delta;
      if (!d) continue;
      if (typeof d.reasoning_content === "string" && d.reasoning_content.length > 0) {
        const wrapped = (d.content ? d.content : "") + d.reasoning_content;
        // we don't actually know if this is the first/last reasoning chunk so
        // we just stream the raw reasoning text inside delta.content. Clients
        // that render markdown will still see it.
        d.content = wrapped;
        delete d.reasoning_content;
      }
    }
    return "data: " + JSON.stringify(obj);
  }
  return line;
}

const server = http.createServer(async (req, res) => {
  try {
    if (req.method === "OPTIONS") {
      res.writeHead(204, cors());
      return res.end();
    }

    const u = new URL(req.url, `http://${req.headers.host}`);
    log(req.method, u.pathname);

    if (u.pathname === "/" || u.pathname === "/health") {
      return sendJson(res, 200, {
        ok: true,
        upstream: UPSTREAM,
        port: PORT,
        merge_reasoning: MERGE_REASONING,
        drop_keepalive: DROP_KEEPALIVE,
      });
    }

    // GET /v1/models  (also /models for clients that strip the /v1 prefix)
    if (req.method === "GET" && (u.pathname === "/v1/models" || u.pathname === "/models")) {
      try {
        const r = await fetch(`${UPSTREAM}/models`, { signal: AbortSignal.timeout(10000) });
        const text = await r.text();
        res.writeHead(r.status, cors({ "Content-Type": r.headers.get("content-type") || "application/json" }));
        return res.end(text);
      } catch (e) {
        log("models upstream failed, returning fallback:", e.message);
        return sendJson(res, 200, {
          object: "list",
          data: FALLBACK_MODELS.map((id) => ({ id, object: "model", owned_by: "xiaomi" })),
        });
      }
    }

    // POST /v1/chat/completions
    if (req.method === "POST" && (u.pathname === "/v1/chat/completions" || u.pathname === "/chat/completions")) {
      const raw = await readBody(req);
      let body;
      try { body = JSON.parse(raw); }
      catch { return sendJson(res, 400, { error: { message: "Invalid JSON body", type: "invalid_request" } }); }

      if (!body.model) {
        return sendJson(res, 400, { error: { message: "`model` is required", type: "invalid_request" } });
      }

      const stream = !!body.stream;

      let upstream;
        try {
          upstream = await fetch(`${UPSTREAM}/chat/completions`, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "Accept": stream ? "text/event-stream" : "application/json",
              // Disable gzip — undici (Node's built-in fetch) sometimes throws
              // `TypeError: terminated` mid-stream when the upstream gzips a
              // response whose Content-Length doesn't survive decompression.
              "Accept-Encoding": "identity",
            },
            body: JSON.stringify(body),
          });
        } catch (e) {
        return sendJson(res, 502, {
          error: { message: `Upstream fetch failed: ${e.message}`, type: "upstream_error" },
        });
      }

      // Non-streaming: read whole body, optionally rewrite reasoning, forward.
      if (!stream) {
        const text = await upstream.text();
        const ct = upstream.headers.get("content-type") || "application/json";
        if (ct.includes("application/json")) {
          try {
            const obj = JSON.parse(text);
            const out = rewriteNonStreamReasoning(obj);
            const outStr = JSON.stringify(out);
            res.writeHead(upstream.status, cors({ "Content-Type": "application/json", "Content-Length": Buffer.byteLength(outStr) }));
            return res.end(outStr);
          } catch {
            res.writeHead(upstream.status, cors({ "Content-Type": ct }));
            return res.end(text);
          }
        }
        res.writeHead(upstream.status, cors({ "Content-Type": ct }));
        return res.end(text);
      }

      // Streaming: line-by-line SSE pass-through with optional rewrite.
      if (!upstream.body) {
        return sendJson(res, 502, { error: { message: "Upstream returned no body", type: "upstream_error" } });
      }
      res.writeHead(upstream.status, cors({
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        "Connection": "keep-alive",
        "X-Accel-Buffering": "no",
      }));

      const reader = upstream.body.getReader();
      const decoder = new TextDecoder();
      let buf = "";
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          let idx;
          // SSE messages are separated by a blank line, but most servers
          // (including this gateway) send one event per line ending with \n\n.
          while ((idx = buf.indexOf("\n")) !== -1) {
            const line = buf.slice(0, idx);
            buf = buf.slice(idx + 1);
            if (line === "") {
              res.write("\n");
              continue;
            }
            const rewritten = rewriteStreamLine(line);
            if (rewritten === null) continue;
            res.write(rewritten + "\n");
          }
        }
        if (buf.length > 0) {
          const rewritten = rewriteStreamLine(buf);
          if (rewritten !== null) res.write(rewritten);
        }
      } catch (e) {
        log("stream error:", e.message);
      } finally {
        res.end();
      }
      return;
    }

    return sendJson(res, 404, {
      error: {
        message: `No route for ${req.method} ${u.pathname}`,
        available: ["GET /health", "GET /v1/models", "POST /v1/chat/completions"],
        type: "not_found",
      },
    });
  } catch (e) {
    log("handler error:", e.stack || e.message);
    try { sendJson(res, 500, { error: { message: e.message, type: "internal_error" } }); } catch {}
  }
});

server.listen(PORT, () => {
  console.log(`gitlawb-opengateway-proxy v1.0.0`);
  console.log(`  listen   : http://localhost:${PORT}`);
  console.log(`  upstream : ${UPSTREAM}`);
  console.log(`  models   : GET  http://localhost:${PORT}/v1/models`);
  console.log(`  chat     : POST http://localhost:${PORT}/v1/chat/completions`);
  console.log(`  merge_reasoning=${MERGE_REASONING}  drop_keepalive=${DROP_KEEPALIVE}`);
  console.log(`  point any OpenAI-compatible client (Hermes / OpenClaw / 9router) at http://localhost:${PORT}/v1`);
});
