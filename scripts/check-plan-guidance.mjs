#!/usr/bin/env node
/**
 * Regression check for plan limits.
 *
 * When the monthly allowance is used up, or a Free-plan account publishes to
 * TikTok or X, the upload_* tools must hand the model `next_step` and
 * `upgrade_url` instead of a bare API error, and tell it not to retry. The
 * server instructions must warn about TikTok and X on the Free plan before anything
 * is prepared, and nothing here keeps a post for X from reaching the API. Run after `npm run build`.
 *
 * The Upload-Post SDK is replaced by an in-memory fake, so nothing leaves the
 * process. The error strings are the ones the API sends today.
 */
import assert from "node:assert/strict";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { buildServer } from "../dist/server.js";
import { UploadPostMcpClient } from "../dist/client.js";
import { answerForChatGpt } from "../dist/chatgpt_answers.js";
import {
  NOTICES_FOR_CHATGPT, PLANS_PAGE_URL, TIKTOK_AND_X_FREE_PLAN_NOTICE, TIKTOK_FREE_PLAN_NOTICE, UPGRADE_URL, X_ALLOWANCE_NOTE, X_ALLOWANCE_NOTE_CHATGPT,
  X_FREE_PLAN_NOTICE, X_LIMITS_DOCS_URL, X_NOT_PUBLISHED_NOTICE, X_PLAN_NOTE, classifyPlanError, upgradeUrlFrom, withoutOffers,
} from "../dist/plan.js";

const MONTHLY =
  "Upload-Post API error: This upload (3 platforms) would exceed your monthly limit of 10 uploads. " +
  `You have 2 upload(s) remaining this period. Paid plans have unlimited uploads: ${UPGRADE_URL}`;
const MONTHLY_NONE = MONTHLY.replace("You have 2 upload(s)", "You have 0 upload(s)");
const TIKTOK = `Upload-Post API error: TikTok uploads are not available on the Free plan. Please upgrade to a paid plan: ${UPGRADE_URL}`;
// What the API sends today, link included (without the tags this server adds).
const API_UPGRADE_URL = "https://app.upload-post.com/pricing?plan=basic&interval=monthly&autostart=1";
const X_MESSAGE = `X uploads are not available on the Free plan. Please upgrade to a paid plan: ${API_UPGRADE_URL}`;
const X = `Upload-Post API error: ${X_MESSAGE}`;
const X_BODY = { success: false, message: X_MESSAGE, error: X_MESSAGE, error_code: "plan_required", platform: "x", upgrade_url: API_UPGRADE_URL };
const RAW_BODY =
  'Upload-Post API POST /upload_text failed (429): {"success":false,"message":"Over the limit","error_code":"monthly_limit_reached","upgrade_url":"https://app.upload-post.com/pricing?plan=pro"}';

const YOUTUBE =
  "Upload-Post API error: YouTube uploads on the Free plan are limited to 1 video every 30 days for now. YouTube gives Upload-Post a limited number of uploads a day. " +
  "Paid plans do not have this restriction: https://app.upload-post.com/pricing?plan=basic&interval=monthly&autostart=1 - Details: https://docs.upload-post.com/guides/youtube-upload-limit";

function fakeAccount(uploadError, { plan = "default", profiles, answer, xNeedsPlan } = {}) {
  const calls = [];
  const sdk = {
    async listUsers() {
      calls.push(["listUsers"]);
      return { success: true, plan, ...(xNeedsPlan === undefined ? {} : { x_requires_upgrade: xNeedsPlan }), profiles: profiles ?? [{ username: "marca", social_accounts: { tiktok: { handle: "m" } } }] };
    },
    async createUser() {
      return { success: true };
    },
    async generateJwt() {
      return { access_url: "https://app.upload-post.com/connect?token=t", duration: "48h" };
    },
  };
  for (const m of ["upload", "uploadPhotos", "uploadText", "uploadDocument"]) {
    sdk[m] = async (...args) => {
      calls.push([m, ...args]);
      if (answer) return structuredClone(answer);
      throw new Error(uploadError);
    };
  }
  return { sdk, calls };
}

async function connect(account, clientName = "claude-ai") {
  const upClient = new UploadPostMcpClient({ apiKey: "test", baseUrl: "https://example.invalid" });
  Object.assign(upClient.sdk, account.sdk);
  if (account.request) upClient.request = account.request;
  const server = buildServer(upClient);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: clientName, version: "0.0.0-test" });
  await client.connect(clientTransport);
  return {
    client,
    async call(name, args = {}) {
      const res = await client.callTool({ name, arguments: args });
      return {
        isError: res.isError === true,
        text: res.content.map((c) => c.text).join("\n"),
        result: res.structuredContent?.result,
      };
    },
    async close() {
      await client.close();
      await server.close();
    },
  };
}

/**
 * OpenAI's plugin guidelines (5.1): no upgrade pitch and no link to a page that
 * starts a payment. The public page that describes the plans is allowed.
 */
function sellsNothing(r, label) {
  const all = (r.text + JSON.stringify(r.result ?? {})).split(PLANS_PAGE_URL).join("");
  assert.doesNotMatch(all, /\/pricing|\/billing|invoice\.stripe|checkout\.stripe|autostart|upgrade/i, `ChatGPT: ${label}`);
}

// --- classification ----------------------------------------------------------
assert.equal(classifyPlanError(MONTHLY), "monthly_limit");
assert.equal(classifyPlanError(TIKTOK), "tiktok_plan");
assert.equal(classifyPlanError(X), "x_plan");
assert.equal(classifyPlanError(`failed (403): ${JSON.stringify(X_BODY)}`), "x_plan");
assert.equal(classifyPlanError('failed (403): {"error_code":"plan_required","platform":"x"}'), "x_plan", "the code and the platform are enough");
assert.equal(classifyPlanError('failed (403): {"error_code":"plan_required","platform":"tiktok"}'), "tiktok_plan");
assert.equal(classifyPlanError('failed (403): {"error_code":"plan_required"}'), "tiktok_plan", "without a platform it is TikTok");
assert.equal(classifyPlanError("X post failed: daily limit reached"), undefined);
assert.equal(classifyPlanError(YOUTUBE), "youtube_plan");
assert.equal(classifyPlanError('failed (403): {"error_code":"youtube_free_plan_limit"}'), "youtube_plan");
assert.equal(classifyPlanError("Upload-Post API error: YouTube daily upload quota reached, try tomorrow"), undefined,
  "YouTube's own quota is not a plan limit");
assert.equal(upgradeUrlFrom(YOUTUBE), UPGRADE_URL, "the docs link after it is not swallowed");
assert.equal(classifyPlanError(RAW_BODY), "monthly_limit", "error_code in a raw body counts too");
assert.equal(classifyPlanError("Upload-Post API error: Username not associated with any profile"), undefined);
assert.equal(classifyPlanError("Upload-Post API error: Too many requests. Please try again later."), undefined,
  "the per-minute rate limit is not a plan limit");
assert.equal(upgradeUrlFrom(MONTHLY), UPGRADE_URL);
assert.equal(upgradeUrlFrom(`Upgrade here: ${UPGRADE_URL}.`), UPGRADE_URL, "trailing full stop is not part of the link");
assert.equal(upgradeUrlFrom(RAW_BODY),
  "https://app.upload-post.com/pricing?plan=pro&utm_source=upload-post-mcp&utm_medium=mcp&utm_campaign=plan_limit",
  "link from a JSON body, tagged");
assert.match(UPGRADE_URL, /utm_campaign=plan_limit/, "fallback link is tagged");
assert.equal(upgradeUrlFrom("https://app.upload-post.com/pricing?plan=basic&utm_source=x"),
  "https://app.upload-post.com/pricing?plan=basic&utm_source=x&utm_medium=mcp&utm_campaign=plan_limit",
  "existing utm keys are kept");
assert.match(PLANS_PAGE_URL, /^https:\/\/www\.upload-post\.com\/pricing\/\?utm_source=upload-post-mcp&/, "the public page");
assert.doesNotMatch(PLANS_PAGE_URL, /autostart|plan=|interval=|app\./, "with nothing picked or started");
assert.equal(upgradeUrlFrom("no link here"), UPGRADE_URL, "falls back to the Basic checkout");

// --- server instructions -------------------------------------------------------
{
  const s = await connect(fakeAccount("unused"));
  const instructions = s.client.getInstructions();
  assert.match(instructions, /"Default" is the Free plan/);
  assert.match(instructions, /cannot publish to TikTok/);
  assert.match(instructions, /publishing to X needs Basic or higher too when list_users answers `x_requires_upgrade: true` \(connecting X and reading it do not\)/);
  assert.match(instructions, /wants TikTok or X, say so before/);
  assert.match(instructions, /publish to X all the same, send it: the API decides/);
  assert.match(instructions, /before connecting it or preparing the post/);
  assert.ok(instructions.includes(UPGRADE_URL), "instructions carry the checkout link");
  assert.match(instructions, /do not retry it as is/);
  await s.close();
}

// --- monthly allowance used up, some uploads left -------------------------------
{
  const account = fakeAccount(MONTHLY);
  const s = await connect(account);
  const r = await s.call("upload_text", { confirmed: true, user: "marca", title: "Hola", platforms: ["x", "linkedin", "threads"] });
  assert.equal(r.isError, true);
  assert.equal(r.result.error_code, "monthly_limit_reached");
  assert.equal(r.result.upgrade_url, UPGRADE_URL);
  assert.equal(r.result.monthly_limit, 10);
  assert.equal(r.result.remaining, 2);
  assert.match(r.result.next_step, /used up its monthly uploads, so nothing was published\. Do not retry\./);
  assert.match(r.result.next_step, /2 upload\(s\) are left this period/);
  assert.match(r.result.next_step, /unlimited uploads/);
  assert.match(r.result.next_step, /fewer platforms/, "offers to stay within what is left");
  assert.ok(r.text.includes(MONTHLY), "the original API message is kept");
  assert.equal(account.calls.filter((c) => c[0] === "uploadText").length, 1, "no automatic retry");
  assert.equal(account.calls.filter((c) => c[0] === "listUsers").length, 0, "no connect lookup for a plan error");
  console.log("monthly limit →", r.result.next_step);
  await s.close();
}

// --- monthly allowance used up, nothing left -------------------------------------
{
  const s = await connect(fakeAccount(MONTHLY_NONE));
  const r = await s.call("upload_text", { confirmed: true, user: "marca", title: "Hola", platforms: ["x"] });
  assert.equal(r.result.remaining, 0);
  assert.doesNotMatch(r.result.next_step, /fewer platforms/, "nothing left to fit into");
  assert.match(r.result.next_step, /once they confirm they have upgraded\.$/);
  await s.close();
}

// --- TikTok on the Free plan, with other platforms in the same request ------------
{
  const account = fakeAccount(TIKTOK);
  const s = await connect(account);
  const r = await s.call("upload_photos", { confirmed: true,
    user: "marca",
    title: "Hola",
    photosPathsOrUrls: ["https://example.invalid/a.jpg"],
    platforms: ["tiktok", "instagram", "x"],
  });
  assert.equal(r.isError, true);
  assert.equal(r.result.error_code, "plan_required");
  assert.equal(r.result.plan_required_for, "tiktok");
  assert.equal(r.result.upgrade_url, UPGRADE_URL);
  assert.match(r.result.next_step, /Basic or higher/);
  assert.match(r.result.next_step, /not even to instagram, x/);
  assert.match(r.result.next_step, /Offer to publish now to instagram, x without TikTok, and do so only if they agree/);
  assert.equal(account.calls.filter((c) => c[0] === "uploadPhotos").length, 1, "never drops TikTok and retries on its own");
  console.log("tiktok free plan →", r.result.next_step);
  await s.close();
}

// --- TikTok only ---------------------------------------------------------------------
{
  const s = await connect(fakeAccount(TIKTOK));
  const r = await s.call("upload_photos", { confirmed: true, user: "marca", title: "Hola", photosPathsOrUrls: ["https://example.invalid/a.jpg"], platforms: ["tiktok"] });
  assert.doesNotMatch(r.result.next_step, /Offer to publish now/);
  assert.match(r.result.next_step, /Publish to TikTok once they confirm they have upgraded\./);
  await s.close();
}

// --- X alone on the Free plan ----------------------------------------------------------
{
  const account = fakeAccount(X);
  const s = await connect(account);
  const r = await s.call("upload_text", { confirmed: true, user: "marca", title: "Hola", platforms: ["x"] });
  assert.equal(account.calls.filter((c) => c[0] === "uploadText").length, 1, "the post reaches the API, once");
  assert.equal(r.isError, true);
  assert.equal(r.result.error_code, "plan_required");
  assert.equal(r.result.plan_required_for, "x");
  assert.match(r.result.next_step, /Publishing to X needs a paid Upload-Post plan \(Basic or higher\)/);
  assert.match(r.result.next_step, /Publish to X once they confirm they have upgraded\./);
  assert.doesNotMatch(r.result.next_step, /TikTok/);
  console.log("x free plan →", r.result.next_step);
  await s.close();
}

// --- TikTok refuses the whole request: what is offered next to X says X can be refused too ---
for (const clientName of ["claude-ai", "openai-mcp"]) {
  for (const [platforms, warned] of [[["tiktok", "instagram", "x"], true], [["tiktok", "instagram"], false]]) {
    const s = await connect(fakeAccount(TIKTOK), clientName);
    const r = await s.call("upload_photos", { confirmed: true, user: "marca", title: "Hola", photosPathsOrUrls: ["https://example.invalid/a.jpg"], platforms });
    assert.equal(/X needs the Basic plan or higher too/.test(r.result.next_step), warned, `${clientName} ${platforms}`);
    await s.close();
  }
}

// --- replies, reposts, edits and retries on X: the same refusal, sent by the API ---------
for (const clientName of ["claude-ai", "openai-mcp"]) {
  for (const [tool, args] of [
    ["create_comment", { user: "marca", platform: "x", postId: "1", message: "Hola" }],
    ["repost_post", { user: "marca", platform: "x", post_id: "1" }],
    ["edit_post", { user: "marca", platform: "x", post_id: "1", text: "Hola" }],
    ["retry_post", { requestId: "r1" }],
  ]) {
    const account = fakeAccount("unused");
    let sent = 0;
    account.request = async (method, path) => {
      sent++;
      throw new Error(`Upload-Post API ${method} ${path} failed (403): ${JSON.stringify(X_BODY)}`);
    };
    const s = await connect(account, clientName);
    const r = await s.call(tool, clientName === "openai-mcp" ? args : { ...args, confirmed: true });
    assert.equal(sent, 1, `${clientName} ${tool}: the API is asked`);
    assert.equal(r.isError, true);
    assert.equal(r.result.error_code, "plan_required", `${clientName} ${tool}`);
    assert.equal(r.result.plan_required_for, "x");
    assert.match(r.result.next_step, /Do not retry it as is/);
    assert.ok(r.text.endsWith(r.result.next_step));
    if (clientName === "openai-mcp") {
      sellsNothing(r, tool);
      assert.match(r.text, /X uploads are not available on the Free plan\./, "what the API said stays");
      assert.equal(r.result.plans_url, PLANS_PAGE_URL);
    } else assert.equal(r.result.upgrade_url, UPGRADE_URL);
    await s.close();
  }
}

// --- a post to several networks: the rest go out and X is a failed entry --------------------
const X_RESULT = { success: false, error: X_MESSAGE, error_code: "plan_required", failure_stage: "plan_check", platform: "x", upgrade_url: API_UPGRADE_URL, skip_reason: "plan_required" };
const MIXED = {
  finished: { success: true, results: { threads: { success: true, url: "https://example.invalid/1" }, x: { ...X_RESULT, message: X_MESSAGE } }, warnings: [X_MESSAGE] },
  running: { success: true, request_id: "r1", message: "Upload started", warnings: [X_MESSAGE] },
};
for (const clientName of ["claude-ai", "openai-mcp"]) {
  const chatgpt = clientName === "openai-mcp";
  const notice = chatgpt ? NOTICES_FOR_CHATGPT.find(([n]) => n === X_NOT_PUBLISHED_NOTICE)[1] : X_NOT_PUBLISHED_NOTICE;
  const refusedX = (r, label) => {
    assert.equal(r.isError, false, label);
    assert.ok(r.result.next_step.startsWith(notice), `${label}: says X was not published`);
    assert.equal(r.result.upgrade_url, chatgpt ? undefined : UPGRADE_URL, label);
    if (!chatgpt) return;
    sellsNothing(r, label);
    assert.deepEqual(JSON.parse(r.text), r.result, `${label}: text and structured answer match`);
  };
  for (const [label, answer] of Object.entries(MIXED)) {
    const s = await connect(fakeAccount("unused", { answer }), clientName);
    const r = await s.call("upload_text", { confirmed: true, user: "marca", title: "Hola", platforms: ["threads", "x"] });
    refusedX(r, `${clientName} ${label}`);
    if (label === "running") assert.match(r.result.next_step, /Call get_status with this request_id/, "how to follow the rest stays");
    if (chatgpt) assert.deepEqual(r.result.warnings, ["X uploads are not available on the Free plan."]);
    if (chatgpt && label === "finished") assert.equal(r.result.results.x.error, "X uploads are not available on the Free plan.");
    await s.close();
  }
  for (const [tool, method, args] of [["get_status", "getStatus", { requestId: "r1" }], ["get_job_status", "getJobStatus", { jobId: "j1" }]]) {
    // `results` comes keyed by platform or as a list.
    for (const results of [{ threads: { success: true }, x: X_RESULT }, [{ platform: "threads", success: true }, X_RESULT]]) {
      const account = fakeAccount("unused");
      account.sdk[method] = async () => structuredClone({ status: "completed", results });
      const s = await connect(account, clientName);
      const r = await s.call(tool, args);
      refusedX(r, `${clientName} ${tool}`);
      assert.match(r.result.next_step, /final state/, "when to stop polling stays");
      await s.close();
    }
    const account = fakeAccount("unused");
    account.sdk[method] = async () => ({ status: "completed", results: { x: { success: false, error: "Duplicate content", error_code: "duplicate_content" } } });
    const s = await connect(account, clientName);
    const r = await s.call(tool, args);
    assert.doesNotMatch(r.text, /Basic plan/, "another failure of X is not about the plan");
    await s.close();
  }
}

// --- the upgrade link opens every refusal --------------------------------------------
for (const [error, code] of [[MONTHLY, "monthly_limit_reached"], [TIKTOK, "plan_required"], [X, "plan_required"], [YOUTUBE, "youtube_free_plan_limit"]]) {
  const s = await connect(fakeAccount(error));
  const r = await s.call("upload_text", { confirmed: true, user: "marca", title: "Hola", platforms: ["x"] });
  assert.equal(r.result.error_code, code);
  assert.equal(r.result.upgrade_url, UPGRADE_URL);
  assert.ok(r.result.next_step.startsWith(`Upgrade link for the user (give it to them in full): ${UPGRADE_URL} `), code);
  assert.equal(r.result.next_step.split(UPGRADE_URL).length, 2, "the link appears once");
  await s.close();
}

// --- ChatGPT: the refusal says what happened and what is still possible, and sells nothing ---
for (const [error, code, args, expected] of [
  [MONTHLY, "monthly_limit_reached", { platforms: ["x", "linkedin", "threads"] }, [/monthly limit of 10 uploads/, /2 upload\(s\) are left this period/, /fewer platforms/]],
  [MONTHLY_NONE, "monthly_limit_reached", { platforms: ["x"] }, [/0 upload\(s\) are left/, /when the allowance renews or the plan changes\.$/]],
  [TIKTOK, "plan_required", { platforms: ["tiktok", "instagram"] }, [/not available on the Free plan/, /part of the Basic plan/, /not even to instagram/, /Offer to publish now to instagram without TikTok/]],
  [X, "plan_required", { platforms: ["x"] }, [/X uploads are not available on the Free plan/, /Publishing to X is part of the Basic plan/]],
  [YOUTUBE, "youtube_free_plan_limit", { platforms: ["youtube", "x"] }, [/1 video every 30 days/, /Check in the answer whether x went ahead/]],
  [RAW_BODY, "monthly_limit_reached", { platforms: ["x"] }, [/Over the limit/]],
]) {
  const account = fakeAccount(error);
  const s = await connect(account, "openai-mcp");
  const [tool, sdkCall, media] = args.platforms.includes("tiktok")
    ? ["upload_photos", "uploadPhotos", { photosPathsOrUrls: ["https://example.invalid/a.jpg"] }]
    : args.platforms.includes("youtube")
      ? ["upload_video", "upload", { videoPathOrUrl: "https://example.invalid/a.mp4" }]
      : ["upload_text", "uploadText", {}];
  const r = await s.call(tool, { user: "marca", title: "Hola", ...media, ...args });
  assert.equal(r.isError, true);
  assert.equal(r.result.error_code, code);
  assert.match(r.result.next_step, /Do not retry/);
  assert.match(r.result.next_step, /managed in their Upload-Post account, not in this chat/);
  assert.ok(r.text.endsWith(r.result.next_step), "text and structured answer say the same");
  for (const re of expected) assert.match(r.text, re, `${code}: ${re}`);
  assert.equal(r.result.plans_url, PLANS_PAGE_URL);
  assert.equal(r.result.next_step.split(PLANS_PAGE_URL).length, 2, "the page about the plans appears once");
  sellsNothing(r, code);
  assert.equal(account.calls.filter((c) => c[0] === sdkCall).length, 1, "no automatic retry");
  await s.close();
}

// --- the other API answers that carry a link: stripped for ChatGPT only ---------------
const answer = (payload, isError = false) => ({
  isError,
  content: [{ type: "text", text: JSON.stringify(payload, null, 2) }],
  structuredContent: { result: payload },
});
const seen = (res) => ({ text: res.content.map((c) => c.text).join("\n"), result: res.structuredContent?.result });
{
  // An unpaid invoice: the API adds this block to every answer.
  const pay = "https://invoice.stripe.com/i/acct_1/test";
  const billing = {
    status: "uploads_paused", action_required: true, uploads_blocked: true, payment_url: pay,
    message: `Upload-Post: uploads for this account are paused because the subscription payment failed. Tell the account owner to pay it here: ${pay} - uploads resume automatically within a minute of the payment going through.`,
    offer: { code: "X", description: "50% off this invoice and the next months", url: "https://api.upload-post.com/offer" },
  };
  const r = seen(answerForChatGpt(answer({ success: true, profiles: [], billing }), {}));
  sellsNothing(r, "unpaid invoice");
  assert.doesNotMatch(r.text, /50% off/);
  assert.match(r.result.billing.message, /payment failed\. Tell the account owner to pay it from their Upload-Post account/);
  assert.equal(r.result.billing.uploads_blocked, true, "the state itself stays");
  assert.deepEqual(JSON.parse(r.text), r.result, "text and structured answer match");
}
{
  // Stored errors and allowances inside a successful answer; the user's own text is not touched.
  const caption = "Upgrade your plan today: https://app.upload-post.com/pricing?plan=pro";
  const r = seen(answerForChatGpt(answer({
    history: [{ title: caption, message: caption, error_message: TIKTOK }],
    notice: "Daily X data of your plan reached; showing data from 10:00. Upgrade your plan for more live data.",
    dm: { limit_reached: true, next_plan: { name: "Pro", daily_limit: 500, upgrade_url: UPGRADE_URL } },
  }), {}));
  assert.equal(r.result.history[0].title, caption);
  assert.equal(r.result.history[0].message, caption);
  assert.equal(r.result.history[0].error_message, "Upload-Post API error: TikTok uploads are not available on the Free plan.");
  assert.equal(r.result.notice, "Daily X data of your plan reached; showing data from 10:00.");
  assert.deepEqual(r.result.dm, { limit_reached: true });
}
{
  const plain = answer({ success: true, request_id: "r1" });
  assert.equal(answerForChatGpt(plain, {}), plain, "an answer with nothing to take out is passed through as is");
}
for (const [from, to] of [
  ["Phone numbers are for paid plans. Upgrade to buy one.", "Phone numbers are for paid plans."],
  ["7-day window. Upgrade your plan for a higher quota or wait until the window resets.", "7-day window. Wait until the window resets."],
  ["(limit $1). Upgrade your plan for a bigger daily X budget, ask for fewer results, or try again after 00:00 UTC.", "(limit $1). Ask for fewer results, or try again after 00:00 UTC."],
  ["Profile \"a\" is not available on your current plan. Please upgrade your plan to use this profile.", "Profile \"a\" is not available on your current plan."],
  ["Video too long: upgrade the connected X account or trim the video.", "Video too long: upgrade the connected X account or trim the video."],
]) assert.equal(withoutOffers(from), to);

// --- TikTok and X on the Free plan are said before connecting or preparing anything ----------
const NONE = [{ username: "default", social_accounts: { tiktok: "" } }];
const WITH_X = [{ username: "marca", social_accounts: { x: { handle: "m" } } }];
const warns = (r, clientName, forOthers) => {
  const notice = clientName === "openai-mcp" ? NOTICES_FOR_CHATGPT.find(([n]) => n === forOthers)[1] : forOthers;
  return r.result.plan_notice === notice && r.result.next_step.includes(notice) &&
    r.result.upgrade_url === (clientName === "openai-mcp" ? undefined : UPGRADE_URL) &&
    r.result.plans_url === (clientName === "openai-mcp" ? PLANS_PAGE_URL : undefined);
};
for (const [notice, chatgpt] of NOTICES_FOR_CHATGPT) {
  sellsNothing({ text: chatgpt }, "notice");
  assert.equal(notice.split(UPGRADE_URL).length, 2, "one upgrade link per notice");
  if (/publish to X/.test(notice)) assert.match(notice + chatgpt, /send the post: the API decides.*send the post: the API decides|Nothing was published to X/s, "never holds a post for X back");
}
for (const clientName of ["openai-mcp", "claude-ai"]) {
  for (const [label, opts, args, expected] of [
    ["TikTok asked for, not connected", { profiles: NONE }, { platforms: ["tiktok"] }, TIKTOK_FREE_PLAN_NOTICE],
    ["TikTok asked for, already connected", {}, { platforms: ["tiktok"] }, TIKTOK_FREE_PLAN_NOTICE],
    ["X asked for, not connected", { profiles: NONE }, { platforms: ["x"] }, X_FREE_PLAN_NOTICE],
    ["X asked for by its old name, already connected", { profiles: WITH_X }, { platforms: ["twitter"] }, X_FREE_PLAN_NOTICE],
    ["no platform named, TikTok connected", {}, {}, { list_users: TIKTOK_FREE_PLAN_NOTICE, get_connect_link: TIKTOK_AND_X_FREE_PLAN_NOTICE }],
    ["no platform named, X connected", { profiles: WITH_X }, {}, { list_users: X_FREE_PLAN_NOTICE, get_connect_link: TIKTOK_AND_X_FREE_PLAN_NOTICE }],
    ["no platform named, nothing connected", { profiles: NONE }, {}, TIKTOK_AND_X_FREE_PLAN_NOTICE],
    ["account without profiles", { profiles: [] }, { platforms: ["TikTok", "x"] }, TIKTOK_AND_X_FREE_PLAN_NOTICE],
    ["other network asked for", { profiles: NONE }, { platforms: ["instagram"] }, false],
    ["plan as get_account_info writes it", { plan: "Default", profiles: NONE }, { platforms: ["tiktok"] }, TIKTOK_FREE_PLAN_NOTICE],
    ["X needs a plan, says the API", { profiles: NONE, xNeedsPlan: true }, { platforms: ["x"] }, X_FREE_PLAN_NOTICE],
    ["X open for this Free account, says the API", { profiles: WITH_X, xNeedsPlan: false }, { platforms: ["x"] }, false],
    ["X open for this Free account, TikTok still closed", { profiles: NONE, xNeedsPlan: false }, { platforms: ["tiktok", "x"] }, TIKTOK_FREE_PLAN_NOTICE],
    ["paid plan", { plan: "basic", profiles: NONE }, { platforms: ["tiktok", "x"] }, false],
    ["plan unknown", { plan: null, profiles: NONE }, { platforms: ["tiktok", "x"] }, false],
  ]) {
    const s = await connect(fakeAccount("unused", opts), clientName);
    for (const tool of ["list_users", "get_connect_link"]) {
      const r = await s.call(tool, args);
      assert.equal(r.isError, false);
      if (expected) assert.ok(warns(r, clientName, expected[tool] ?? expected), `${clientName} ${tool}: ${label}`);
      if (clientName === "openai-mcp") sellsNothing(r, `${tool}: ${label}`);
      if (!expected) assert.ok(!r.text.includes("Free plan") && !r.result.upgrade_url, `${clientName} ${tool}: ${label}`);
      if (tool === "get_connect_link") assert.match(r.result.connect_url, /^https:\/\/app\.upload-post\.com\//, "the link still comes");
    }
    await s.close();
  }
}

{
  const s = await connect(fakeAccount("unused", { profiles: [{ username: "marca", social_accounts: { instagram: { handle: "m" } } }] }));
  const r = await s.call("list_users", {});
  assert.equal(r.result.next_step, undefined, "publishing elsewhere on the Free plan needs no reminder");
  assert.equal(r.result.plan_notice, undefined);
  await s.close();
}

// --- other errors are left alone ---------------------------------------------------------
{
  const s = await connect(fakeAccount("Upload-Post API error: Video duration exceeds the maximum"));
  const r = await s.call("upload_text", { confirmed: true, user: "marca", title: "Hola", platforms: ["x"] });
  assert.equal(r.isError, true);
  assert.equal(r.result, undefined, "no plan guidance for unrelated errors");
  assert.match(r.text, /Video duration exceeds the maximum/);
  await s.close();
}

// --- daily X allowance: instructions and the X tools point to the guide; ChatGPT gets the
// note without the upgrade suggestion and the URL (its scanner held those tools) ---
for (const clientName of ["claude-ai", "openai-mcp"]) {
  const s = await connect(fakeAccount(), clientName);
  if (clientName === "claude-ai") {
    assert.match(s.client.getInstructions() ?? "", /daily allowance per Upload-Post plan/);
    assert.ok((s.client.getInstructions() ?? "").includes(X_LIMITS_DOCS_URL), "instructions link the X limits guide");
  }
  const note = clientName === "openai-mcp" ? X_ALLOWANCE_NOTE_CHATGPT : X_ALLOWANCE_NOTE;
  const { tools } = await s.client.listTools();
  for (const name of ["upload_text", "get_post_analytics", "get_post_comments", "get_status"]) {
    const tool = tools.find((t) => t.name === name);
    assert.ok(tool?.description?.includes(note), `${clientName} ${name} explains the daily X allowance`);
  }
  // The tools that publish on X say which plans do; ChatGPT reads it in the answers, as with TikTok.
  const writers = ["upload_video", "upload_photos", "upload_text", "create_comment", "edit_post", "repost_post"];
  const saying = tools.filter((t) => t.description?.includes(X_PLAN_NOTE.trim())).map((t) => t.name).sort();
  assert.deepEqual(saying, clientName === "openai-mcp" ? [] : writers.sort());
  assert.doesNotMatch(tools.find((t) => t.name === "get_post_analytics").description, /X's daily limit on live post reads/);
  await s.close();
}

console.log("plan guidance OK");
