#!/usr/bin/env node
/**
 * The hosted server, end to end, started the way production starts it: from
 * the package directory, next to its own package.json, README.md and LICENSE.
 *
 *   - A post whose text is exactly one of those names ("README.md" as a title)
 *     is published like any other: the server works from an empty directory,
 *     so plain text is never taken for one of its files.
 *   - A real path of the machine is still refused, in any field, before
 *     anything is sent to the API.
 *
 * Runs the real HTTP server against a fake API on localhost.
 * Usage: npm run build && node scripts/check-hosted-text.mjs
 */
import assert from "node:assert/strict";
import { createServer, request } from "node:http";
import { existsSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
process.chdir(root);
const ownNames = ["package.json", "README.md", "LICENSE"].filter((n) => existsSync(n));
assert.ok(ownNames.length >= 2, "the package directory holds the server's own files");

const KEY = "good-key";
const uploads = [];
const fakeApi = createServer((req, res) => {
  let body = "";
  req.setEncoding("latin1");
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    res.setHeader("content-type", "application/json");
    if (req.url.startsWith("/api/uploadposts/me")) return res.end(JSON.stringify({ success: true }));
    if (req.url.startsWith("/api/upload")) {
      uploads.push({ url: req.url, body });
      return res.end(JSON.stringify({ success: true, request_id: `req-${uploads.length}` }));
    }
    res.end(JSON.stringify({ success: true }));
  });
});
await new Promise((r) => fakeApi.listen(0, "127.0.0.1", r));
const apiPort = fakeApi.address().port;

const mcpPort = 20000 + Math.floor(Math.random() * 20000);
process.env.UPLOAD_POST_MCP_ACCESS_LOG = "off";
process.env.OAUTH_ISSUER = "";
delete process.env.UPLOAD_POST_MCP_ALLOW_LOCAL_FILES;

const { runHttp } = await import("../dist/transport/http.js");
const { buildServer } = await import("../dist/server.js");
await runHttp({ port: mcpPort, baseUrl: `http://127.0.0.1:${apiPort}/api`, buildServer });

function post(headers, payload) {
  const body = JSON.stringify(payload);
  return new Promise((resolve, reject) => {
    const req = request(
      {
        host: "127.0.0.1",
        port: mcpPort,
        path: "/mcp",
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "content-length": Buffer.byteLength(body),
          authorization: `ApiKey ${KEY}`,
          ...headers,
        },
      },
      (res) => {
        let data = "";
        res.on("data", (c) => (data += c));
        res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
      }
    );
    req.on("error", reject);
    req.end(body);
  });
}

/** The JSON-RPC answer, whether it came as JSON or as one SSE event. */
function answer(raw) {
  const text = raw.body.trim();
  if (text.startsWith("{")) return JSON.parse(text);
  const data = text.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trim());
  return JSON.parse(data[data.length - 1]);
}

let nextId = 10;
async function callTool(session, name, args) {
  const raw = await post(
    { "mcp-session-id": session, "mcp-protocol-version": "2025-03-26" },
    // confirmed: the user already approved the preview (publishing tools ask first).
    { jsonrpc: "2.0", id: nextId++, method: "tools/call", params: { name, arguments: { ...args, confirmed: true } } }
  );
  assert.equal(raw.status, 200, raw.body);
  const result = answer(raw).result;
  const text = (result?.content ?? []).map((c) => c.text ?? "").join("\n");
  return { isError: Boolean(result?.isError), text };
}

async function main() {
  // The server left the package directory for an empty one.
  assert.notEqual(process.cwd(), root, "the hosted server does not work from its package directory");
  assert.deepEqual(readdirSync(process.cwd()), [], "its working directory is empty");

  const init = await post(
    {},
    {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "check", version: "0" } },
    }
  );
  assert.equal(init.status, 200, init.body);
  const session = init.headers["mcp-session-id"];
  assert.ok(session);

  // 1. Text that happens to be a file name of the server is published.
  for (const name of [...ownNames, "dist/index.js", "node_modules"]) {
    const before = uploads.length;
    const r = await callTool(session, "upload_text", { user: "demo", platforms: ["linkedin"], title: name });
    assert.equal(r.isError, false, `${name}: ${r.text}`);
    assert.equal(uploads.length, before + 1, `${name} reached the API`);
    assert.ok(uploads[before].body.includes(name), `${name} was sent as the text`);
  }

  // 2. A real path is refused wherever it is, and nothing is sent.
  const realFile = join(root, "package.json");
  const refused = [
    ["upload_text", { user: "demo", platforms: ["linkedin"], title: "t", platformOptions: { firstCommentMedia: realFile } }],
    ["upload_video", { videoPathOrUrl: realFile, user: "demo", platforms: ["youtube"], title: "t" }],
    [
      "upload_video",
      { videoPathOrUrl: "https://example.com/v.mp4", user: "demo", platforms: ["youtube"], title: "t", platformOptions: { youtubeThumbnail: realFile } },
    ],
    [
      "upload_video",
      { videoPathOrUrl: "https://example.com/v.mp4", user: "demo", platforms: ["telegram"], title: "t", platformOptions: { telegramCover: "/etc/hosts" } },
    ],
  ];
  for (const [tool, args] of refused) {
    const before = uploads.length;
    const r = await callTool(session, tool, args);
    assert.equal(r.isError, true, `${tool} ${JSON.stringify(args.platformOptions ?? {})}: ${r.text}`);
    assert.match(r.text, /cannot read file paths|public http\(s\) URL/);
    assert.ok(!r.text.includes(realFile), "the answer does not repeat the path");
    assert.equal(uploads.length, before, "nothing was sent to the API");
  }

  // 3. A title that is an absolute path of a real file is refused too (it is
  //    indistinguishable from a path), and the answer says how to get past it.
  const before = uploads.length;
  const r = await callTool(session, "upload_text", { user: "demo", platforms: ["linkedin"], title: realFile });
  assert.equal(r.isError, true);
  assert.match(r.text, /plain text/);
  assert.equal(uploads.length, before);

  console.log("check-hosted-text: OK");
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
