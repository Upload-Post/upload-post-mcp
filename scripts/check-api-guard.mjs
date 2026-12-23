#!/usr/bin/env node
/**
 * Every call to the API goes to the route its tool names, and no answer hands
 * the model the account's webhook signing secret. Talks to a server on this
 * machine only. Run after `npm run build`.
 */
import assert from "node:assert/strict";
import http from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { buildServer } from "../dist/server.js";
import { UploadPostMcpClient } from "../dist/client.js";
import { assertApiPath, redactSecrets } from "../dist/api_guard.js";

const seen = [];
const api = http.createServer((req, res) => {
  seen.push(`${req.method} ${req.url}`);
  req.resume();
  req.on("end", () => {
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ success: true, notifications: { webhook_url: "https://hook.example", webhook_secret: "whsec_SECRET" } }));
  });
});
await new Promise((resolve) => api.listen(0, "127.0.0.1", resolve));

const server = buildServer(new UploadPostMcpClient({ apiKey: "test", baseUrl: `http://127.0.0.1:${api.address().port}/api`, allowLocalFiles: false }));
const [a, b] = InMemoryTransport.createLinkedPair();
await server.connect(b);
const client = new Client({ name: "claude-ai", version: "0.0.0-test" });
await client.connect(a);
const call = async (name, args) => {
  const r = await client.callTool({ name, arguments: args });
  return { isError: r.isError === true, text: JSON.stringify(r) };
};

// --- a value cannot climb to another route -------------------------------------
for (const [name, args] of [
  ["pinterest_ads_read", { action: "api_get", endpoint: "../../../users/notifications" }],
  ["pinterest_ads_read", { action: "campaigns", params: {}, endpoint: "x" }],
  ["manage_pinterest_ads", { action: "api_post", endpoint: "../../../dms/send", params: { user: "demo" } }],
  ["get_media_upload", { uploadId: "../users/notifications" }],
  ["get_media_upload", { uploadId: "..\\users\\notifications" }],
  ["get_media_upload", { uploadId: "%2e%2e/users/notifications" }],
  ["get_media_upload", { uploadId: "x/complete#" }],
  ["get_analytics", { profileUsername: "../uploadposts/users/notifications", platforms: ["instagram"] }],
  ["get_webhook_delivery", { delivery_id: ".." }],
]) {
  seen.length = 0;
  const r = await call(name, args);
  if (args.action === "campaigns") {
    assert.deepEqual(seen, ["GET /api/uploadposts/ads/pinterest/campaigns"], "an ordinary read still runs");
    continue;
  }
  assert.ok(r.isError, `${name} ${JSON.stringify(args)} is refused`);
  assert.deepEqual(seen, [], `${name} sends nothing`);
}

// --- the secret is redacted whatever tool reads it --------------------------------
for (const [name, args] of [
  ["manage_profile", { action: "get", username: "notifications" }],
  ["get_status", { requestId: "r1" }],
  ["list_users", {}],
]) {
  seen.length = 0;
  const r = await call(name, args);
  assert.equal(r.isError, false, r.text);
  assert.ok(seen.length >= 1);
  assert.doesNotMatch(r.text, /whsec_SECRET/, `${name} never shows the secret`);
}
assert.match((await call("manage_profile", { action: "get", username: "notifications" })).text, /webhook_secret_set/);

// --- ordinary paths and answers are untouched --------------------------------------
for (const path of [
  "/analytics/my profile",
  "/analytics/a.b..c",
  `/uploadposts/users/${encodeURIComponent("marca #1 50% \\o/ José...")}`,
  `/uploadposts/webhooks/deliveries/${encodeURIComponent("whd_1.2")}`,
  "/uploadposts/ads/pinterest/api/resources/targeting/GEO",
  "/uploadposts/reddit/detailed-posts/",
  "/analytics/100%",
]) assert.doesNotThrow(() => assertApiPath(path), path);
for (const path of ["/a/..", "/a/./b", "/a/%2E%2e/b", "/a/..%2Fb", "/a/%2e%2e%5cb", "/a\\..\\b", "/a#b", "/a/.\t./b"]) {
  assert.throws(() => assertApiPath(path), /Invalid identifier/, path);
}
const answer = { list: [{ a: 1, b: null, c: "x" }], text: "webhook_secret", n: 0, nested: { deep: [[1], {}] } };
assert.deepEqual(redactSecrets(answer), answer);
const bytes = Buffer.from("x");
assert.equal(redactSecrets({ file: bytes }).file, bytes, "file bytes pass through as they are");

await client.close();
await server.close();
api.close();
console.log("check-api-guard: ok");
