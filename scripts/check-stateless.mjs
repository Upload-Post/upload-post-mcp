#!/usr/bin/env node
/**
 * MCP 2026-07-28 next to the earlier revisions, on the same URL:
 *   - a tool call is one POST: no `initialize`, no session, a plain JSON answer;
 *   - `server/discover` names the revision, and lists carry how long they last;
 *   - each client still gets its own surface (ChatGPT, MCP Apps hosts, the rest),
 *     read from the request itself, and the same tools as over a session;
 *   - no credential or a bad one is a 401 before anything else, and one caller's
 *     key never serves another's request;
 *   - headers that contradict the body are refused; clients of earlier revisions
 *     get their sessions as before; ChatGPT, and everybody with
 *     UPLOAD_POST_MCP_STATELESS=off, gets the 400 that sends it to `initialize`;
 *   - stdio serves both too.
 * Runs the real server against a fake API on localhost. Run after `npm run build`.
 */
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

const seen = [];
const fakeApi = createServer((req, res) => {
  req.resume();
  const key = String(req.headers.authorization ?? "").replace("Apikey ", "");
  seen.push(`${key} ${req.method} ${req.url}`);
  res.setHeader("content-type", "application/json");
  if (!key.startsWith("good")) res.statusCode = 401;
  // The slower key answers last, so two callers overlap.
  setTimeout(
    () => res.end(JSON.stringify({ success: key.startsWith("good"), profiles: [{ username: key, social_accounts: {} }] })),
    key === "good-slow" ? 60 : 0
  );
});
await new Promise((r) => fakeApi.listen(0, "127.0.0.1", r));
const baseUrl = `http://127.0.0.1:${fakeApi.address().port}/api`;

const mcpPort = 20000 + Math.floor(Math.random() * 20000);
process.env.UPLOAD_POST_MCP_ACCESS_LOG = "off";
process.env.OAUTH_ISSUER = "";
const { runHttp } = await import("../dist/transport/http.js");
const { buildServer } = await import("../dist/server.js");
await runHttp({ port: mcpPort, baseUrl, buildServer });
const url = `http://127.0.0.1:${mcpPort}/mcp`;
// The server logs what nobody caught and lives on; here that is a failed check.
process.on("uncaughtException", () => process.exit(1));

const REVISION = "2026-07-28";
const APPS = { extensions: { "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] } } };
let id = 0;
async function rpc(method, params = {}, { key = "good-a", name = "check", caps = {}, headers = {} } = {}) {
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": REVISION,
      "mcp-method": method,
      ...(params.name ?? params.uri ? { "mcp-name": params.name ?? params.uri } : {}),
      ...(key ? { authorization: `Bearer ${key}` } : {}),
      ...headers,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: ++id,
      method,
      params: {
        ...params,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": REVISION,
          "io.modelcontextprotocol/clientInfo": { name, version: "1" },
          "io.modelcontextprotocol/clientCapabilities": caps,
        },
      },
    }),
  });
  const text = await res.text();
  return { status: res.status, headers: res.headers, body: text ? JSON.parse(text) : undefined };
}
const health = async () => (await fetch(url.replace("/mcp", "/health"))).json();

// One POST, one plain answer, no session.
const call = await rpc("tools/call", { name: "list_users", arguments: {} });
assert.equal(call.status, 200);
assert.match(call.headers.get("content-type"), /application\/json/);
assert.equal(call.headers.get("mcp-session-id"), null);
assert.equal(call.body.result.resultType, "complete");
assert.match(call.body.result.content[0].text, /good-a/);
assert.equal((await health()).sessions, 0);

const discover = await rpc("server/discover");
assert.ok(discover.body.result.supportedVersions.includes(REVISION));
assert.match(discover.body.result.instructions, /list_users/);
assert.ok(discover.body.result.ttlMs > 0);
assert.equal(discover.body.result.capabilities.tools.listChanged, false);

// Every kind of client gets what it got over a session.
async function overSession(name, caps) {
  const client = new Client({ name, version: "1" }, { capabilities: caps });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { authorization: "Bearer good-a" } } })
  );
  const { tools } = await client.listTools();
  const { resources } = await client.listResources();
  const instructions = client.getInstructions();
  await client.close();
  return { tools, resources, instructions };
}
for (const [name, caps] of [["openai-mcp", {}], ["openai-mcp", APPS], ["claude-ai", APPS], ["claude-ai", {}], ["cursor", {}]]) {
  const before = await overSession(name, caps);
  for (let i = 0; i < 2; i++) {
    const { result } = (await rpc("tools/list", {}, { name, caps })).body;
    assert.deepEqual(result.tools, before.tools, `${name}: same tools`);
    assert.equal(result.cacheScope, name === "openai-mcp" ? "public" : "private", name);
    assert.ok(result.ttlMs > 0);
  }
  const { result } = (await rpc("resources/list", {}, { name, caps })).body;
  assert.deepEqual(result.resources, before.resources, `${name}: same resources`);
  for (const { uri } of result.resources) {
    const read = await rpc("resources/read", { uri }, { name, caps });
    assert.ok(read.body.result.contents[0].text.length > 1000, uri);
  }
  process.env.UPLOAD_POST_MCP_STATELESS = "all";
  assert.equal((await rpc("server/discover", {}, { name, caps })).body.result.instructions, before.instructions);
  delete process.env.UPLOAD_POST_MCP_STATELESS;
  assert.equal((await rpc("server/discover", {}, { name, caps })).status, name === "openai-mcp" ? 400 : 200, name);
}
const studio = async (name) =>
  (await rpc("tools/list", {}, { name })).body.result.tools.some((t) => t.name === "open_upload_studio");
assert.equal(await studio("openai-mcp"), true);
assert.equal(await studio("claude-ai"), false);

// Credentials.
assert.equal((await rpc("tools/call", { name: "list_users", arguments: {} }, { key: "" })).status, 401);
assert.equal((await rpc("tools/list", {}, { key: "bad" })).status, 401);
const mixed = await Promise.all(
  Array.from({ length: 40 }, async (_, i) => {
    const key = i % 2 ? "good-slow" : `good-${i}`;
    const res = await rpc("tools/call", { name: "list_users", arguments: {} }, { key });
    return [key, res.body.result.content[0].text];
  })
);
for (const [key, text] of mixed) assert.ok(text.includes(`"${key}"`), `${key} got its own answer`);

// Wrong arguments, unknown tool, contradicting headers.
const invalid = await rpc("tools/call", { name: "get_media", arguments: { limit: "many" } });
assert.equal(invalid.body.result.isError, true);
assert.equal((await rpc("tools/call", { name: "no_such_tool", arguments: {} })).body.error.code, -32602);
assert.equal((await rpc("tools/list", {}, { headers: { "mcp-method": "tools/call" } })).status, 400);

// The SDK's own client picks the new revision on its own.
const auto = new Client({ name: "check", version: "1" }, { versionNegotiation: { mode: "auto" } });
await auto.connect(
  new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { authorization: "Bearer good-auto" } } })
);
assert.equal(auto.getNegotiatedProtocolVersion(), REVISION);
assert.match((await auto.callTool({ name: "list_users", arguments: {} })).content[0].text, /good-auto/);
await auto.close();
const counted = (await health()).stateless;
assert.ok(counted["tools/call"] >= 40 && counted["server/discover"] >= 1);

// Switched off: the 400 that sends a client to `initialize`, and it still works.
process.env.UPLOAD_POST_MCP_STATELESS = "off";
assert.equal((await rpc("server/discover")).status, 400);
const fallback = new Client({ name: "check", version: "1" }, { versionNegotiation: { mode: "auto" } });
await fallback.connect(
  new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { authorization: "Bearer good-old" } } })
);
assert.notEqual(fallback.getNegotiatedProtocolVersion(), REVISION);
assert.match((await fallback.callTool({ name: "list_users", arguments: {} })).content[0].text, /good-old/);
await fallback.close();

// stdio: both kinds of client, and the surface follows the client.
for (const [mode, name, wantsStudio] of [["auto", "openai-mcp", true], ["auto", "claude-code", false], ["legacy", "claude-code", false]]) {
  const client = new Client({ name, version: "1" }, { versionNegotiation: { mode } });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [fileURLToPath(new URL("../dist/index.js", import.meta.url))],
      env: { ...process.env, UPLOAD_POST_API_KEY: "good-stdio", UPLOAD_POST_BASE_URL: baseUrl },
      stderr: "ignore",
    })
  );
  assert.equal(client.getNegotiatedProtocolVersion() === REVISION, mode === "auto", `stdio ${mode}`);
  const { tools } = await client.listTools();
  assert.equal(tools.some((t) => t.name === "open_upload_studio"), wantsStudio, `stdio ${mode} ${name}`);
  assert.match((await client.callTool({ name: "list_users", arguments: {} })).content[0].text, /good-stdio/);
  await client.close();
}

console.log("check-stateless: ok");
process.exit(0);
