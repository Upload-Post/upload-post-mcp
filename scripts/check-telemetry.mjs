#!/usr/bin/env node
/**
 * Regression check for usage telemetry classification, in-memory aggregation,
 * non-blocking flushing, and /health client/key breakdown.
 */
import assert from "node:assert/strict";
import { createServer, request } from "node:http";
import { classifyClient, normalizeAuthType, UsageTelemetry } from "../dist/telemetry.js";
import { buildServer } from "../dist/server.js";

// 1. Client classification (real production client names, ordering edge cases)
const cases = [
  ["openai-mcp", undefined, "chatgpt", "openai-mcp"],
  ["openai-mcp (Codex)", undefined, "codex", "openai-mcp (Codex)"],
  ["codex-mcp-client", undefined, "codex", "codex-mcp-client"],
  ["claude-code", undefined, "claude-code", "claude-code"],
  ["Claude Code", undefined, "claude-code", "Claude Code"],
  ["Anthropic/ClaudeAI", undefined, "claude-ai", "Anthropic/ClaudeAI"],
  ["claude-ai", undefined, "claude-ai", "claude-ai"],
  ["Cursor", undefined, "cursor", "Cursor"],
  ["cursor-vscode", undefined, "cursor", "cursor-vscode"],
  ["antigravity-client", undefined, "antigravity", "antigravity-client"],
  ["nastya-watcher", "node-fetch/1.0", "other", "nastya-watcher"],
  ["executor-mcp", undefined, "other", "executor-mcp"],
  ["unknown", "openai-mcp/1.0.0", "chatgpt", "openai-mcp"],
  [undefined, undefined, "other", "unknown"],
];

for (const [name, ua, expectedFamily, expectedRaw] of cases) {
  const res = classifyClient(name, ua);
  assert.equal(res.family, expectedFamily, `family for (${name}, ${ua})`);
  assert.equal(res.raw, expectedRaw, `raw for (${name}, ${ua})`);
}

assert.equal(normalizeAuthType("oauth"), "oauth");
assert.equal(normalizeAuthType("apikey"), "apikey");
assert.equal(normalizeAuthType("bearer_raw"), "apikey");

// 2. Opt-in safety: disabled without endpointUrl + internalSecret
let disabledCalls = 0;
const disabled = new UsageTelemetry({
  fetchFn: async () => {
    disabledCalls++;
    return new Response("ok", { status: 200 });
  },
});
assert.equal(disabled.enabled, false);
disabled.recordSession({ keyId: "k1", clientFamily: "chatgpt", clientRaw: "openai-mcp", authType: "oauth" });
disabled.recordToolCall({
  keyId: "k1",
  clientFamily: "chatgpt",
  clientRaw: "openai-mcp",
  authType: "oauth",
  toolName: "upload_video",
  isError: false,
});
await disabled.flush();
assert.equal(disabled.pendingBuckets, 0);
assert.equal(disabledCalls, 0);

// 3. In-memory aggregation + flush + single-retry drop on sustained outage
const receivedBatches = [];
let shouldFail = false;
const fixedNow = () => new Date("2026-12-10T10:15:00Z");
const telemetry = new UsageTelemetry({
  endpointUrl: "http://127.0.0.1:9999/api/internal/mcp/usage",
  internalSecret: "test-secret",
  now: fixedNow,
  fetchFn: async (_url, init) => {
    assert.equal(init.headers["x-internal-secret"], "test-secret");
    if (shouldFail) return new Response("boom", { status: 500 });
    receivedBatches.push(JSON.parse(String(init.body)).entries);
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  },
});
assert.equal(telemetry.enabled, true);

telemetry.recordSession({ keyId: "k1", clientFamily: "codex", clientRaw: "openai-mcp (Codex)", authType: "oauth" });
telemetry.recordToolCall({
  keyId: "k1",
  clientFamily: "codex",
  clientRaw: "openai-mcp (Codex)",
  authType: "oauth",
  toolName: "upload_video",
  isError: false,
});
telemetry.recordToolCall({
  keyId: "k1",
  clientFamily: "codex",
  clientRaw: "openai-mcp (Codex)",
  authType: "oauth",
  toolName: "upload_video",
  isError: true,
});
assert.equal(telemetry.pendingBuckets, 2);

await telemetry.flush();
assert.equal(telemetry.pendingBuckets, 0);
assert.equal(receivedBatches.length, 1);
const byTool = new Map(receivedBatches[0].map((e) => [e.tool_name, e]));
assert.deepEqual(byTool.get(""), {
  date: "2026-12-10",
  key_id: "k1",
  client_family: "codex",
  client_raw: "openai-mcp (Codex)",
  auth_type: "oauth",
  tool_name: "",
  tool_calls: 0,
  tool_errors: 0,
  sessions: 1,
});
assert.deepEqual(byTool.get("upload_video"), {
  date: "2026-12-10",
  key_id: "k1",
  client_family: "codex",
  client_raw: "openai-mcp (Codex)",
  auth_type: "oauth",
  tool_name: "upload_video",
  tool_calls: 2,
  tool_errors: 1,
  sessions: 0,
});

// Failure handling: 1st failure requeues, 2nd consecutive failure drops so memory stays bounded.
shouldFail = true;
telemetry.recordSession({ keyId: "k2", clientFamily: "cursor", clientRaw: "Cursor", authType: "apikey" });
await telemetry.flush();
assert.equal(telemetry.pendingBuckets, 1, "first failure should requeue once");
await telemetry.flush();
assert.equal(telemetry.pendingBuckets, 0, "second consecutive failure should drop to bound memory");

// 4. Live HTTP /health uniqueKeys + clients breakdown + automatic upstream flush
const ingested = [];
const mockUpstream = createServer((req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    if (req.url === "/api/uploadposts/me") {
      res.statusCode = 200;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ email: "test@example.com" }));
      return;
    }
    if (req.url === "/api/internal/mcp/usage") {
      assert.equal(req.headers["x-internal-secret"], "s-check");
      const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      ingested.push(...parsed.entries);
      res.statusCode = 200;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    res.statusCode = 404;
    res.end();
  });
});

await new Promise((resolve) => mockUpstream.listen(0, "127.0.0.1", resolve));
const upstreamPort = mockUpstream.address().port;

process.env.OAUTH_UPSTREAM_BASE_URL = `http://127.0.0.1:${upstreamPort}`;
process.env.OAUTH_INTERNAL_SECRET = "s-check";
process.env.UPLOAD_POST_MCP_USAGE_FLUSH_MS = "150";
process.env.UPLOAD_POST_MCP_VALIDATE_API_KEYS = "false";

const { isLocalRequest, runHttp } = await import("../dist/transport/http.js");
const probe = createServer();
await new Promise((r) => probe.listen(0, "127.0.0.1", r));
const mcpPort = probe.address().port;
await new Promise((r) => probe.close(r));

await runHttp({ port: mcpPort, baseUrl: `http://127.0.0.1:${upstreamPort}/api`, buildServer });

const httpReq = (method, path, headers, body) =>
  new Promise((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port: mcpPort, method, path, headers }, (res) => {
      const bufs = [];
      res.on("data", (c) => bufs.push(c));
      res.on("end", () =>
        resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(bufs).toString("utf8") })
      );
    });
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });

const initSession = async (apiKey, clientName) => {
  const r = await httpReq(
    "POST",
    "/mcp",
    {
      authorization: `ApiKey ${apiKey}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: clientName, version: "1.0.0" },
      },
    })
  );
  assert.equal(r.status, 200);
  return r.headers["mcp-session-id"];
};

const sidCodex = await initSession("key-user-a", "openai-mcp (Codex)");
const sidClaude = await initSession("key-user-b", "claude-code");
await initSession("key-user-a", "openai-mcp (Codex)");
assert.ok(sidCodex && sidClaude);

const healthRes = await httpReq("GET", "/health", {});
assert.equal(healthRes.status, 200);
const health = JSON.parse(healthRes.text);
assert.equal(health.sessions, 3);
assert.equal(health.uniqueKeys, 2);
assert.deepEqual(health.clients, { codex: 2, "claude-code": 1 });

// Those figures are only for the machine itself: whoever asks through a proxy,
// or from another address, gets that the server is up and nothing else.
for (const [path, headers] of [
  ["/health", { "x-forwarded-for": "203.0.113.7" }],
  ["/health", { forwarded: "for=203.0.113.7" }],
  ["/healthz", { "x-forwarded-for": "203.0.113.7" }],
  ["/healthz", {}],
]) {
  const r = await httpReq("GET", path, headers);
  assert.equal(r.status, 200);
  assert.equal(r.headers["content-type"], "application/json");
  assert.deepEqual(JSON.parse(r.text), { ok: true }, `${path} ${JSON.stringify(headers)}`);
}
const from = (remoteAddress, headers = {}) => isLocalRequest({ socket: { remoteAddress }, headers });
for (const ip of ["127.0.0.1", "::1", "::ffff:127.0.0.1"]) assert.equal(from(ip), true, ip);
for (const ip of ["10.0.1.5", "172.18.0.2", "::ffff:10.0.1.5", "203.0.113.7", "fd00::1", undefined]) {
  assert.equal(from(ip), false, String(ip));
}

// Call a tool on sidCodex (triggers telemetry hook even if upstream returns 404/error).
await httpReq(
  "POST",
  "/mcp",
  {
    authorization: "ApiKey key-user-a",
    "mcp-session-id": sidCodex,
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
  },
  JSON.stringify({
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: { name: "get_me", arguments: {} },
  })
);

// Wait for periodic flush to deliver entries to mockUpstream.
const deadline = Date.now() + 3000;
while (Date.now() < deadline && !ingested.some((e) => e.tool_name === "get_me")) {
  await new Promise((r) => setTimeout(r, 80));
}

assert.ok(ingested.some((e) => e.client_family === "codex" && e.sessions >= 1), "codex session flushed");
assert.ok(ingested.some((e) => e.client_family === "claude-code" && e.sessions >= 1), "claude-code session flushed");
assert.ok(
  ingested.some((e) => e.client_family === "codex" && e.tool_name === "get_me" && e.tool_calls >= 1),
  "codex tool call flushed"
);

console.log("telemetry OK");
process.exit(0);
