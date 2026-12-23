#!/usr/bin/env node
/**
 * Regression check for what the server answers so a model does not loop:
 *   - uploads run in the background unless asked otherwise (async_upload sent
 *     as true), and the answer says how to follow the request_id;
 *   - get_status / get_job_status say when to stop polling;
 *   - get_media, get_queue_settings, preview_queue and google_business_read
 *     fill in the only profile, or name the profiles when there are several;
 *     get_media without a platform names the valid ones;
 *   - a 429 says how long to wait (Retry-After), and an immediate repeat of the
 *     same tool is answered locally; plan refusals keep upgrade_url;
 *   - get_post_comments with no comments points to the webhook;
 *   - get_suggestions sends TikTok hashtag seeds as one word;
 *   - a failed reply_to_comment points to public_reply_to_comment;
 *   - access log paths are masked and cut; not-initialized logs name methods.
 * The API is replaced by in-memory fakes. Run after `npm run build`.
 */
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { buildServer } from "../dist/server.js";
import { UploadPostMcpClient } from "../dist/client.js";
import { rateLimitClock, resetRateLimitBackoff } from "../dist/rate_limit.js";

process.env.UPLOAD_POST_MCP_ACCESS_LOG = "off";
const { maskLogPath, jsonRpcMethods } = await import("../dist/transport/http.js");

let profiles = [{ username: "solo", social_accounts: { instagram: { handle: "s" } } }];

function makeClient(apiKey = "test") {
  const upClient = new UploadPostMcpClient({ apiKey, baseUrl: "https://example.invalid/api" });
  const state = { http: [], sdk: [], answer: () => ({ status: 200, data: { success: true } }) };
  upClient.http.request = async (cfg) => {
    state.http.push(cfg);
    const a = state.answer(cfg);
    return { headers: {}, ...a };
  };
  upClient.sdk.listUsers = async () => {
    state.sdk.push(["listUsers"]);
    return { success: true, profiles };
  };
  for (const m of ["upload", "uploadPhotos", "uploadText", "uploadDocument"]) {
    upClient.sdk[m] = async (...args) => {
      state.sdk.push([m, args.at(-1)]);
      return state.sdkAnswer ? state.sdkAnswer(m) : { success: true, message: "Upload initiated in background", request_id: "req_1" };
    };
  }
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

// --- 1. uploads in the background by default --------------------------------------
{
  const { upClient, state } = makeClient();
  const s = await connect(upClient);
  const uploads = {
    upload_video: ["upload", { videoPathOrUrl: "https://example.com/v.mp4", user: "solo", platforms: ["youtube"], title: "t" }],
    upload_photos: ["uploadPhotos", { photosPathsOrUrls: ["https://example.com/a.jpg"], user: "solo", platforms: ["instagram"], title: "t" }],
    upload_text: ["uploadText", { title: "t", user: "solo", platforms: ["linkedin"] }],
    upload_document: ["uploadDocument", { documentPathOrUrl: "https://example.com/d.pdf", title: "t", user: "solo" }],
  };
  for (const [tool, [method, args]] of Object.entries(uploads)) {
    state.sdk.length = 0;
    const r = await s.call(tool, { ...args, confirmed: true });
    assert.ok(!r.isError, `${tool}: ${r.text}`);
    const sent = state.sdk.find(([m]) => m === method);
    assert.equal(sent[1].asyncUpload, true, `${tool}: async by default`);
    assert.match(r.result.next_step, /get_status/, `${tool}: says how to follow the request_id`);
    assert.match(r.result.next_step, /15 min/, `${tool}: says when to stop`);

    state.sdk.length = 0;
    await s.call(tool, { ...args, asyncUpload: false, confirmed: true });
    assert.equal(state.sdk.find(([m]) => m === method)[1].asyncUpload, false, `${tool}: asyncUpload false is kept`);
  }
  // A scheduled post (job_id) gets no polling advice.
  state.sdkAnswer = () => ({ success: true, job_id: "job_1", request_id: "req_2", scheduled_date: "2027-01-01T10:00:00Z" });
  const scheduled = await s.call("upload_text", { title: "t", user: "solo", platforms: ["linkedin"], scheduledDate: "2027-01-01T10:00:00Z", confirmed: true });
  assert.equal(scheduled.result.next_step, undefined, "scheduled upload: no polling advice");
  await s.close();
}

// --- 2. status reads say when to stop ------------------------------------------------
{
  const { upClient } = makeClient();
  let answer = {};
  upClient.sdk.getStatus = async () => answer;
  upClient.sdk.getJobStatus = async () => answer;
  const s = await connect(upClient, "openai-mcp");
  const cases = [
    [{ status: "completed", results: [] }, /final state.*do not call this tool again/i],
    [{ status: "failed", results: [] }, /final state.*retry_post/i],
    [{ status: "retryable", results: [] }, /final state/i],
    [{ status: "in_progress", completed: 1, total: 3 }, /check again in about 10 s.*15 min/i],
    [{ status: "processing" }, /check again in about 10 s/i],
    [{ status: "pending", message: "Scheduled job has not executed yet" }, /nothing to poll until its date/i],
    [{ status: "scheduled" }, /nothing to poll until its date/i],
  ];
  for (const tool of ["get_status", "get_job_status"]) {
    for (const [body, expected] of cases) {
      answer = body;
      const r = await s.call(tool, tool === "get_status" ? { requestId: "r" } : { jobId: "j" });
      assert.ok(!r.isError, r.text);
      assert.match(r.result.next_step ?? "", expected, `${tool} ${body.status}: ${r.result.next_step}`);
    }
  }
  // An approval state keeps its own explanation.
  answer = { status: "pending_approval", approval_id: "a1", pending_approval: true };
  const approval = await s.call("get_status", { requestId: "r" });
  assert.match(approval.result.next_step, /approve/i);
  await s.close();
}

// --- 3. a missing profile or platform ------------------------------------------------
{
  const { upClient, state } = makeClient();
  const s = await connect(upClient);

  let r = await s.call("get_media", { user: "solo" });
  assert.ok(r.isError, "get_media without platform fails");
  assert.match(r.text, /`platform` is required.*instagram.*tiktok.*youtube/);
  assert.equal(state.http.length, 0, "nothing sent without a platform");

  profiles = [{ username: "solo" }];
  r = await s.call("get_media", { platform: "instagram" });
  assert.ok(!r.isError, r.text);
  assert.equal(state.http.at(-1).params.user, "solo", "get_media uses the only profile");

  for (const [tool, args, field] of [
    ["get_queue_settings", {}, "profile_username"],
    ["preview_queue", {}, "profile_username"],
    ["preview_queue", { nextSlot: true }, "profile_username"],
  ]) {
    state.http.length = 0;
    r = await s.call(tool, args);
    assert.ok(!r.isError, `${tool}: ${r.text}`);
    assert.equal(state.http.at(-1).params[field], "solo", `${tool} uses the only profile`);
  }
  state.http.length = 0;
  r = await s.call("google_business_read", { action: "location_info" });
  assert.ok(!r.isError, r.text);
  assert.equal(state.http.at(-1).params.user, "solo", "google_business_read uses the only profile");

  // Google's catalogs need no profile: list_users is not even asked.
  state.sdk.length = 0;
  r = await s.call("google_business_read", { action: "categories", params: { region_code: "ES" } });
  assert.ok(!r.isError, r.text);
  assert.equal(state.sdk.length, 0, "catalog reads do not look up profiles");
  assert.equal(state.http.at(-1).params.user, undefined);

  // Several profiles: the error names them and nothing is sent.
  profiles = [{ username: "brand-a" }, { username: "brand-b" }];
  for (const [tool, args] of [
    ["get_media", { platform: "tiktok" }],
    ["get_queue_settings", {}],
    ["preview_queue", {}],
    ["google_business_read", { action: "performance" }],
  ]) {
    state.http.length = 0;
    r = await s.call(tool, args);
    assert.ok(r.isError, `${tool} with several profiles fails`);
    assert.match(r.text, /is required: this account has 2 profiles.*brand-a, brand-b/, `${tool}: ${r.text}`);
    assert.equal(state.http.length, 0, `${tool}: nothing sent`);
  }
  // A given profile is used as is.
  r = await s.call("get_queue_settings", { profile_username: "brand-b" });
  assert.equal(state.http.at(-1).params.profile_username, "brand-b");
  profiles = [{ username: "solo" }];
  await s.close();
}

// --- 5. rate limits ---------------------------------------------------------------------
{
  resetRateLimitBackoff();
  let now = 1_000_000;
  rateLimitClock.now = () => now;
  const { upClient, state } = makeClient("key-a");
  state.answer = () => ({ status: 429, headers: { "retry-after": "30" }, data: { success: false, error: "rate_limited" } });
  const s = await connect(upClient, "openai-mcp");

  let r = await s.call("get_media", { user: "solo", platform: "instagram" });
  assert.ok(r.isError);
  assert.equal(r.result.retry_after_seconds, 30, "Retry-After reaches the model");
  assert.match(r.text, /wait 30 s before calling this tool again/);
  assert.equal(state.http.length, 1);

  // Immediate repeat: answered locally.
  now += 5_000;
  r = await s.call("get_media", { user: "solo", platform: "instagram" });
  assert.ok(r.isError);
  assert.equal(state.http.length, 1, "the repeat does not reach the API");
  assert.ok(r.result.retry_after_seconds <= 25 && r.result.retry_after_seconds >= 24, `remaining wait: ${r.result.retry_after_seconds}`);
  assert.match(r.text, /without calling the API/);

  // Another tool is not held back, nor is the same tool for another key.
  state.answer = () => ({ status: 200, data: { success: true, comments: [{ id: "c" }] } });
  r = await s.call("get_post_comments", { user: "solo", platform: "instagram", postId: "1" });
  assert.ok(!r.isError, "another tool still runs");
  const other = makeClient("key-b");
  const s2 = await connect(other.upClient, "openai-mcp");
  r = await s2.call("get_media", { user: "solo", platform: "instagram" });
  assert.ok(!r.isError, "another key still runs");
  await s2.close();

  // After the wait the call goes through again.
  now += 26_000;
  const before = state.http.length;
  r = await s.call("get_media", { user: "solo", platform: "instagram" });
  assert.ok(!r.isError, r.text);
  assert.equal(state.http.length, before + 1);

  // Retry-After in the body only, and no Retry-After at all.
  state.answer = () => ({ status: 429, data: { success: false, retry_after_seconds: 12 } });
  r = await s.call("get_queue_settings", { profile_username: "solo" });
  assert.equal(r.result.retry_after_seconds, 12);
  state.answer = () => ({ status: 429, data: { success: false } });
  r = await s.call("preview_queue", { profile_username: "solo" });
  assert.equal(r.result.retry_after_seconds, 10, "default wait");

  // The SDK's 429 (status + retryAfter on the error) reads the same.
  upClient.sdk.getStatus = async () => {
    const err = new Error("Upload-Post API error: Too many requests");
    err.status = 429;
    err.retryAfter = 7;
    throw err;
  };
  r = await s.call("get_status", { requestId: "r" });
  assert.equal(r.result.retry_after_seconds, 7);

  // A plan refusal (429 monthly allowance) keeps its own answer and is not held back
  // (this client is ChatGPT, so it carries no upgrade link: check-plan-guidance.mjs).
  state.sdkAnswer = () => {
    throw new Error(
      'Upload-Post API POST /upload_text failed (429): {"success":false,"message":"Over the limit","error_code":"monthly_limit_reached","upgrade_url":"https://app.upload-post.com/pricing?plan=pro"}'
    );
  };
  for (let i = 0; i < 2; i++) {
    r = await s.call("upload_text", { title: "t", user: "solo", platforms: ["linkedin"] });
    assert.ok(r.isError);
    assert.equal(r.result.error_code, "monthly_limit_reached", "plan refusal keeps its answer");
    assert.equal(r.result.upgrade_url, undefined);
    assert.ok(r.result.next_step);
  }
  await s.close();
  rateLimitClock.now = () => Date.now();
}

// --- 6. no comments: no re-reading -----------------------------------------------------
{
  const { upClient, state } = makeClient("key-c");
  state.answer = () => ({ status: 200, data: { success: true, comments: [], next_cursor: null } });
  const s = await connect(upClient);
  let r = await s.call("get_post_comments", { user: "solo", platform: "instagram", postId: "1" });
  assert.match(r.result.next_step, /comment_received/);
  assert.match(r.result.next_step, /do not read the same post again/);
  state.answer = () => ({ status: 200, data: { success: true, comments: [{ id: "c1" }] } });
  r = await s.call("get_post_comments", { user: "solo", platform: "instagram", postId: "1" });
  assert.equal(r.result.next_step, undefined, "comments found: no note");
  await s.close();
}

// --- 8. TikTok hashtag seeds as one word ------------------------------------------------
{
  const { upClient, state } = makeClient("key-d");
  const s = await connect(upClient);
  await s.call("get_suggestions", { user: "solo", platform: "tiktok", type: "hashtags", q: "#coffee  recipe" });
  assert.equal(state.http.at(-1).params.q, "coffeerecipe");
  await s.call("get_suggestions", { user: "solo", platform: "tiktok", type: "keywords", q: "coffee recipe" });
  assert.equal(state.http.at(-1).params.q, "coffee recipe", "keyword seeds keep their spaces");
  await s.close();
}

// --- 9. reply_to_comment is a DM --------------------------------------------------------
{
  const { upClient, state } = makeClient("key-e");
  state.answer = () => ({ status: 400, data: { success: false, error: "Cannot send private reply" } });
  const s = await connect(upClient);
  const r = await s.call("reply_to_comment", { user: "solo", commentId: "1", message: "hi", confirmed: true });
  assert.ok(r.isError);
  assert.match(r.text, /private DM.*public_reply_to_comment/s);
  await s.close();
}

// --- 10. logs -----------------------------------------------------------------------------
{
  assert.equal(maskLogPath("/mcp"), "/mcp");
  assert.equal(maskLogPath("/.well-known/oauth-authorization-server"), "/.well-known/oauth-authorization-server");
  assert.equal(maskLogPath("/x/eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.c2lnbmF0dXJl"), "/x/<jwt>");
  assert.equal(maskLogPath("/k/abcdef0123456789abcdef0123456789"), "/k/<token>");
  assert.ok(maskLogPath("/" + "a/".repeat(200)).length <= 121, "cut to a fixed length");
  assert.equal(jsonRpcMethods({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { secret: "x" } }), "tools/call");
  assert.equal(jsonRpcMethods([{ method: "tools/list" }, { result: {} }]), "tools/list,-");
  assert.doesNotMatch(jsonRpcMethods({ method: "tools/call", params: { arguments: { apiKey: "zzz" } } }), /zzz/);
}

console.log("check-call-guidance: ok");
process.exit(0);
