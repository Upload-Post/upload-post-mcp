#!/usr/bin/env node
/**
 * Every call to the API names this server and its version, also the ones made
 * through the SDK, which would otherwise announce itself as "npm".
 * Talks to a server on this machine only. Run after `npm run build`.
 */
import assert from "node:assert/strict";
import http from "node:http";
import { readFileSync } from "node:fs";
import { UploadPostMcpClient } from "../dist/client.js";

const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const seen = [];
const api = http.createServer((req, res) => {
  seen.push({ url: req.url, source: req.headers["x-upload-post-source"], key: req.headers["idempotency-key"] });
  req.resume();
  req.on("end", () => {
    res.setHeader("content-type", "application/json");
    res.end('{"success":true}');
  });
});
await new Promise((resolve) => api.listen(0, "127.0.0.1", resolve));
const baseUrl = `http://127.0.0.1:${api.address().port}/api`;

for (const allowLocalFiles of [true, false]) {
  const client = new UploadPostMcpClient({ apiKey: "test", baseUrl, allowLocalFiles });
  await client.sdk.upload("https://example.com/v.mp4", { user: "u", platforms: ["youtube"], title: "t", idempotencyKey: "k1" });
  await client.sdk.listUsers();
  await client.request("GET", "/uploadposts/me");
}
api.close();

assert.equal(seen.length, 6);
for (const call of seen) assert.equal(call.source, `mcp/${version}`, call.url);
assert.equal(seen[0].key, "k1", "the SDK's own headers are kept");
console.log("check-source-header: ok");
