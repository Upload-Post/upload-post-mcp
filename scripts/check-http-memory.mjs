#!/usr/bin/env node
/**
 * What one caller can make the hosted server keep in memory or work on: a large
 * `initialize`, a batch full of listings, a path that is a run of slashes.
 * Run after `npm run build`.
 */
import assert from "node:assert/strict";
import { createServer, request } from "node:http";

const fakeApi = createServer((_req, res) => {
  res.setHeader("content-type", "application/json");
  res.end('{"success":true}');
});
await new Promise((r) => fakeApi.listen(0, "127.0.0.1", r));

const port = 20000 + Math.floor(Math.random() * 20000);
process.env.UPLOAD_POST_MCP_ACCESS_LOG = "off";
process.env.OAUTH_ISSUER = "";
const { runHttp } = await import("../dist/transport/http.js");
const { buildServer } = await import("../dist/server.js");
await runHttp({ port, baseUrl: `http://127.0.0.1:${fakeApi.address().port}/api`, buildServer });

const send = (method, path, body, headers = {}) =>
  new Promise((resolve, reject) => {
    const req = request(
      {
        host: "127.0.0.1", port, path, method,
        headers: { authorization: "ApiKey k", "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
      },
      (res) => {
        let data = "";
        res.on("data", (c) => (data += c));
        res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
      }
    );
    req.on("error", reject);
    req.end(body === undefined ? undefined : JSON.stringify(body));
  });
const initialize = (pad = "") => ({
  jsonrpc: "2.0", id: 1, method: "initialize",
  params: { protocolVersion: "2025-03-26", capabilities: { experimental: { pad: { pad } } }, clientInfo: { name: "check", version: "0" } },
});

async function main() {
  let r = await send("POST", "/mcp", initialize("x".repeat(20 * 1024)));
  assert.equal(r.status, 200, r.body);
  const session = { "mcp-session-id": r.headers["mcp-session-id"] };
  r = await send("POST", "/mcp", initialize("x".repeat(70 * 1024)));
  assert.equal(r.status, 413, r.body);
  assert.match(JSON.parse(r.body).error.message, /initialize/);

  // Other calls may still be large.
  const call = { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "nope", arguments: { text: "x".repeat(200 * 1024) } } };
  r = await send("POST", "/mcp", call, session);
  assert.equal(r.status, 200, r.body.slice(0, 300));

  const lists = (n) => Array.from({ length: n }, (_, i) => ({ jsonrpc: "2.0", id: `l${i}`, method: "tools/list" }));
  r = await send("POST", "/mcp", lists(5), session);
  assert.equal(r.status, 400, r.body.slice(0, 300));
  r = await send("POST", "/mcp", lists(3), session);
  assert.equal(r.status, 200, r.body.slice(0, 300));
  assert.equal(r.body.match(/"id":"l\d"/g).length, 3);

  const start = performance.now();
  await Promise.all(Array.from({ length: 50 }, () => send("GET", `${"/".repeat(12_000)}x`)));
  assert.ok(performance.now() - start < 2000, "a run of slashes is cheap");
}

main().then(
  () => { console.log("check-http-memory: ok"); process.exit(0); },
  (err) => { console.error(err); process.exit(1); }
);
