#!/usr/bin/env node
/**
 * Regression check for API errors that must reach the model whole:
 *   - 429 daily_engagement_cap (daily comments/replies/likes of one connected
 *     account on one network): "daily limit reached, resets at ..., do not
 *     retry today", and the same call is answered locally until the reset,
 *     without holding other profiles, networks or actions;
 *   - "not linked / profile not found" errors keep account_email,
 *     account_hint and connect_url (plain tools, uploads and page listings);
 *   - get_media only offers platforms whose media can be listed.
 * The API is replaced by in-memory fakes. Run after `npm run build`.
 */
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { buildServer } from "../dist/server.js";
import { UploadPostMcpClient } from "../dist/client.js";
import { rateLimitClock, resetRateLimitBackoff } from "../dist/rate_limit.js";

process.env.UPLOAD_POST_MCP_ACCESS_LOG = "off";

const profiles = [{ username: "brand", social_accounts: { instagram: { handle: "b" }, youtube: { handle: "y" } } }];

function makeClient(apiKey = "test") {
  const upClient = new UploadPostMcpClient({ apiKey, baseUrl: "https://example.invalid/api" });
  const state = { http: [], answer: () => ({ status: 200, data: { success: true } }) };
  upClient.http.request = async (cfg) => {
    state.http.push(cfg);
    return { headers: {}, ...state.answer(cfg) };
  };
  upClient.sdk.listUsers = async () => ({ success: true, profiles });
  return { upClient, state };
}

async function connect(upClient, name = "claude-ai") {
  const server = buildServer(upClient);
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  const client = new Client({ name, version: "0.0.0-test" });
  await client.connect(ct);
  return {
    async call(tool, args = {}) {
      const res = await client.callTool({ name: tool, arguments: args });
      return {
        isError: res.isError === true,
        text: res.content.map((c) => c.text).join("\n"),
        result: res.structuredContent?.result,
      };
    },
    close: () => client.close(),
  };
}

const HINT =
  "If you see this account connected in the Upload-Post dashboard, you are signed in there with another Upload-Post account: connect it on jo***@gmail.com or sign this client in with that account.";
const CONNECT = "https://app.upload-post.com/manage-users?connect=facebook&profile=brand";

// --- 1. get_media platforms --------------------------------------------------------
{
  const { upClient, state } = makeClient();
  const s = await connect(upClient);
  let r = await s.call("get_media", { user: "brand" });
  assert.ok(r.isError);
  assert.match(r.text, /instagram.*twitch/);
  assert.doesNotMatch(r.text, /telegram|discord/, "no platform the API cannot list");
  for (const platform of ["telegram", "Discord"]) {
    r = await s.call("get_media", { user: "brand", platform });
    assert.ok(r.isError, `${platform}: refused`);
    assert.match(r.text, /does not support media listing/);
  }
  assert.equal(state.http.length, 0, "nothing reached the API");
  await s.close();
}

// --- 2. daily engagement cap ------------------------------------------------------------
{
  resetRateLimitBackoff();
  let now = Date.parse("2026-12-18T20:00:00Z");
  rateLimitClock.now = () => now;
  const { upClient, state } = makeClient("key-cap");
  const capped = (platform, action) => ({
    status: 429,
    headers: { "retry-after": "14400" },
    data: {
      success: false,
      error: "Daily limit reached: this YouTube account can send up to 300 comments and public replies per day through Upload-Post.",
      error_code: "daily_engagement_cap",
      platform,
      action,
      limit: 300,
      used: 300,
      resets_at: "2026-12-19T00:00:00Z",
      retry_after_seconds: 14400,
    },
  });
  state.answer = () => capped("youtube", "comment");
  const s = await connect(upClient);
  const args = { user: "brand", platform: "youtube", message: "hi", postId: "v1", confirmed: true };

  let r = await s.call("create_comment", args);
  assert.ok(r.isError);
  assert.equal(r.result.error_code, "daily_engagement_cap");
  assert.equal(r.result.retry_after_seconds, 14400, "Retry-After reaches the model");
  assert.equal(r.result.resets_at, "2026-12-19T00:00:00Z");
  assert.equal(r.result.limit, 300);
  assert.equal(r.result.used, 300);
  assert.match(r.text, /Daily limit for this account on YouTube reached/);
  assert.match(r.text, /resets at 2026-12-19T00:00:00Z/);
  assert.match(r.text, /Do not retry today/);
  assert.doesNotMatch(r.text, /wait \d+ s before/, "not told as a short rate limit");
  assert.equal(state.http.length, 1);

  // An hour later the same call is answered locally, with the cap's answer.
  now += 3_600_000;
  r = await s.call("create_comment", { ...args, message: "other wording" });
  assert.ok(r.isError);
  assert.equal(state.http.length, 1, "the repeat does not reach the API");
  assert.equal(r.result.error_code, "daily_engagement_cap");
  assert.equal(r.result.retry_after_seconds, 10800, "remaining wait");
  assert.match(r.text, /without calling the API/);
  assert.match(r.text, /Do not retry today/);

  // Another network, another profile and another action are not held back.
  state.answer = () => ({ status: 200, data: { success: true } });
  r = await s.call("create_comment", { ...args, platform: "instagram" });
  assert.ok(!r.isError, `another network: ${r.text}`);
  r = await s.call("create_comment", { ...args, user: "brand-b" });
  assert.ok(!r.isError, `another profile: ${r.text}`);
  state.answer = () => capped("facebook", "like");
  r = await s.call("comment_action", { user: "brand", platform: "facebook", action: "like", commentId: "c1" });
  assert.equal(r.result?.error_code, "daily_engagement_cap", r.text);
  assert.match(r.text, /likes/);
  state.answer = () => ({ status: 200, data: { success: true } });
  r = await s.call("comment_action", { user: "brand", platform: "facebook", action: "hide", commentId: "c1" });
  assert.ok(!r.isError, `another action: ${r.text}`);
  const before = state.http.length;
  r = await s.call("comment_action", { user: "brand", platform: "facebook", action: "like", commentId: "c2" });
  assert.equal(state.http.length, before, "the capped action stays held");

  // A plain 429 on the same tool still gets the short wait.
  state.answer = () => ({ status: 429, headers: { "retry-after": "20" }, data: { success: false, error: "rate_limited" } });
  r = await s.call("get_post_comments", { user: "brand", platform: "instagram", postId: "1" });
  assert.equal(r.result.error_code, "rate_limited");
  assert.equal(r.result.retry_after_seconds, 20);

  // After the reset the call goes through again.
  now += 3 * 3_600_000 + 1_000;
  state.answer = () => ({ status: 200, data: { success: true } });
  r = await s.call("create_comment", args);
  assert.ok(!r.isError, r.text);

  // No Retry-After and no resets_at: wait until 00:00 UTC.
  state.answer = () => ({ status: 429, data: { success: false, error_code: "daily_engagement_cap", platform: "linkedin", action: "comment" } });
  now = Date.parse("2026-12-19T22:30:00Z");
  r = await s.call("create_comment", { ...args, platform: "linkedin" });
  assert.equal(r.result.retry_after_seconds, 5400);
  assert.equal(r.result.resets_at, "2026-12-20T00:00:00Z");
  assert.match(r.text, /on LinkedIn reached/);
  await s.close();
  rateLimitClock.now = () => Date.now();
  resetRateLimitBackoff();
}

// --- 3. not linked: account hint and connect_url -------------------------------------
{
  const { upClient, state } = makeClient("key-hint");
  const notLinked = {
    success: false,
    message: `Profile 'brand' does not have a Facebook account linked (Upload-Post account: jo***@gmail.com. If you see it connected in the dashboard, you are signed in there with another Upload-Post account.)`,
    account_email: "jo***@gmail.com",
    account_hint: HINT,
    connect_url: CONNECT,
  };
  state.answer = () => ({ status: 400, data: notLinked });
  const s = await connect(upClient);
  let r = await s.call("get_post_comments", { user: "brand", platform: "facebook", postId: "1" });
  assert.ok(r.isError);
  assert.equal(r.result.connect_url, CONNECT);
  assert.equal(r.result.account_email, "jo***@gmail.com");
  assert.equal(r.result.account_hint, HINT);
  assert.ok(r.text.includes(CONNECT), "connect_url in the text");
  assert.ok(r.text.includes("connect it on jo***@gmail.com"), "account hint in the text");
  assert.match(r.result.next_step, /Do not retry before that/);

  // Page listings report "not connected" as an empty list, with the same fields.
  state.answer = () => ({ status: 404, data: notLinked });
  r = await s.call("get_facebook_pages", { user: "brand" });
  assert.ok(!r.isError, r.text);
  assert.equal(r.result.connected, false);
  assert.equal(r.result.connect_url, CONNECT);
  assert.equal(r.result.account_hint, HINT);
  assert.match(r.result.next_step, /connect_url/);

  // Uploads: the SDK error keeps the body on err.response.
  upClient.sdk.uploadText = async () => {
    const err = new Error(`Upload-Post API error: ${notLinked.message.replace("does not have a Facebook account linked", "has no facebook account configured")}`);
    err.status = 400;
    err.response = { ...notLinked };
    throw err;
  };
  r = await s.call("upload_text", { title: "t", user: "brand", platforms: ["facebook"], confirmed: true });
  assert.ok(r.isError);
  assert.equal(r.result.account_email, "jo***@gmail.com");
  assert.equal(r.result.account_hint, HINT);
  assert.ok(r.result.connect_url, "a connect link");
  assert.ok(r.result.next_step.includes(HINT), "next_step carries the hint");
  assert.ok(r.text.includes(HINT));

  // An error without the fields is unchanged.
  state.answer = () => ({ status: 400, data: { success: false, message: "Invalid postId" } });
  r = await s.call("get_post_comments", { user: "brand", platform: "facebook", postId: "1" });
  assert.ok(r.isError);
  assert.equal(r.result, undefined);
  await s.close();
}

console.log("engagement caps + account hints OK");
