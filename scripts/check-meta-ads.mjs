#!/usr/bin/env node
/**
 * Regression check for the Meta Ads tools (meta_ads_read, manage_meta_ads):
 *   - two tools grouped by `action`, and nothing beyond the operations listed here;
 *   - ChatGPT gets both with the same actions, parameters and text as every other
 *     client (there is no gateway action to drop), without prices or upgrades;
 *   - each action uses the documented route with the API's field names, and the ad
 *     account choice goes in the X-Ads-Account-Id header (connect_account and
 *     disconnect name the account they act on instead);
 *   - what can spend money or cannot be undone (resume, active creates and boosts,
 *     budget, spend cap and end date changes, archive, deletes, disconnect) is
 *     behind the confirmation step; deletes also need the API's confirm: true, in
 *     ChatGPT too; paused creates, a dry run, pausing and renaming run at once;
 *   - a field an action does not take is refused by name, also inside budget,
 *     schedule, targeting and link_ad;
 *   - a limit that seconds do not end does not hold back the rest of the tool;
 *   - the descriptions keep the rules Meta enforces, also for clients that cut them.
 * The HTTP layer is replaced by an in-memory fake. Run after `npm run build`.
 */
import assert from "node:assert/strict";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { buildServer } from "../dist/server.js";
import { UploadPostMcpClient } from "../dist/client.js";

const META = "/uploadposts/ads/meta";

async function connect(name) {
  const calls = [];
  /** What the API answers to the next calls; without any, a plain success. */
  const answers = [];
  const upClient = new UploadPostMcpClient({ apiKey: "test", baseUrl: "https://example.invalid/api" });
  upClient.http.request = async (cfg) => {
    calls.push(cfg);
    return answers.shift() ?? { status: 200, data: { success: true } };
  };
  const server = buildServer(upClient);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name, version: "0.0.0-test" });
  await client.connect(clientTransport);
  const tools = new Map((await client.listTools()).tools.map((t) => [t.name, t]));
  return {
    calls,
    answers,
    tools,
    call: (toolName, args) => client.callTool({ name: toolName, arguments: args }),
    async close() {
      await client.close();
      await server.close();
    },
  };
}

const last = (s) => s.calls[s.calls.length - 1];
const isPreview = (r) => r.structuredContent?.result?.status === "confirmation_required";
const preview = (r) => r.structuredContent.result.action;
const account = (cfg) => cfg.headers?.["X-Ads-Account-Id"];
const text = (r) => r.content[0].text;

// Every operation offered: the action that reaches it. Ids are the arguments below.
const IDS = { grant_id: "grant_0001", page_id: "55", campaign_id: "11", adset_id: "22", ad_id: "33", creative_id: "44", video_id: "66" };
const READS = {
  accounts: "GET /accounts",
  video: "GET /videos/66",
  account: "GET /account",
  grant_accounts: "GET /grants/grant_0001/adaccounts",
  pages: "GET /pages",
  page_posts: "GET /pages/55/posts",
  campaigns: "GET /campaigns",
  campaign: "GET /campaigns/11",
  adsets: "GET /adsets",
  adset: "GET /adsets/22",
  ads: "GET /ads",
  ad: "GET /ads/33",
  insights: "GET /insights",
  interests: "GET /targeting/interests",
};
const WRITES = {
  connect: "POST /connect",
  connect_account: "POST /accounts",
  disconnect: "DELETE /accounts/act_123",
  boost: "POST /boost",
  create_campaign: "POST /campaigns",
  update_campaign: "PATCH /campaigns/11",
  pause_campaign: "POST /campaigns/11/pause",
  resume_campaign: "POST /campaigns/11/resume",
  archive_campaign: "POST /campaigns/11/archive",
  delete_campaign: "DELETE /campaigns/11",
  create_adset: "POST /adsets",
  update_adset: "PATCH /adsets/22",
  pause_adset: "POST /adsets/22/pause",
  resume_adset: "POST /adsets/22/resume",
  archive_adset: "POST /adsets/22/archive",
  delete_adset: "DELETE /adsets/22",
  upload_video: "POST /videos",
  create_creative: "POST /creatives",
  create_ad: "POST /ads",
  update_ad: "PATCH /ads/33",
  pause_ad: "POST /ads/33/pause",
  resume_ad: "POST /ads/33/resume",
  archive_ad: "POST /ads/33/archive",
  delete_ad: "DELETE /ads/33",
};
/** Ids each action reads, in its path or outside it. */
const SENT_IDS = {
  adsets: ["campaign_id"],
  ads: ["campaign_id", "adset_id"],
  connect_account: ["grant_id"],
  boost: ["page_id"],
  create_adset: ["campaign_id"],
  create_creative: ["page_id"],
  create_ad: ["adset_id", "creative_id"],
};
const pathIds = (expected) => Object.keys(IDS).filter((id) => expected.split("/").includes(IDS[id]));

// --- Two grouped tools, the same in ChatGPT and everywhere else -------------------
const s = await connect("claude-ai");
const gpt = await connect("openai-mcp");
for (const [label, session] of [["claude-ai", s], ["ChatGPT", gpt]]) {
  const names = [...session.tools.keys()].filter((n) => /(^|_)meta_ads/.test(n)).sort();
  assert.deepEqual(names, ["manage_meta_ads", "meta_ads_read"], `${label}: Meta Ads is two tools, never one per action`);
  const read = session.tools.get("meta_ads_read");
  const manage = session.tools.get("manage_meta_ads");
  assert.deepEqual(read.inputSchema.properties.action.enum, Object.keys(READS), `${label}: every read`);
  assert.deepEqual(manage.inputSchema.properties.action.enum, Object.keys(WRITES), `${label}: every write`);
  assert.equal(read.annotations.readOnlyHint, true);
  assert.equal(read.annotations.destructiveHint, false);
  assert.equal(manage.annotations.readOnlyHint, false);
  assert.equal(manage.annotations.destructiveHint, true);
  for (const [tool, actions] of [[read, READS], [manage, WRITES]]) {
    assert.doesNotMatch(tool.description, /https?:\/\//, `${label} ${tool.name}: no URLs in the description`);
    assert.doesNotMatch(
      JSON.stringify(tool),
      /generally available|_disabled|not_available|allow-?list|access tier|app review|upgrade|pricing|subscription|your plan|audiences|lookalike/i,
      `${label} ${tool.name}: no availability notes, prices or operations it does not have`
    );
    for (const action of Object.keys(actions)) {
      const grouped = action.replace(/^(pause|resume|archive)_.*/, "$1_*");
      assert.ok(tool.description.includes(action) || tool.description.includes(grouped), `${label} ${tool.name}: the description explains ${action}`);
    }
  }
}
{
  // ChatGPT asks before every write itself: it only lacks the `confirmed` step.
  const strip = ({ description, inputSchema }) => {
    const { confirmed, ...properties } = inputSchema.properties;
    return { description: description.split(" Approval: only ")[0], properties };
  };
  for (const name of ["meta_ads_read", "manage_meta_ads"]) {
    assert.deepEqual(strip(gpt.tools.get(name)), strip(s.tools.get(name)), `ChatGPT's ${name} is the one every client gets`);
  }
  assert.ok(!("confirmed" in gpt.tools.get("manage_meta_ads").inputSchema.properties));
  assert.ok("confirm" in gpt.tools.get("manage_meta_ads").inputSchema.properties, "ChatGPT keeps the API's confirm for deletes");
}

// --- The rules an agent has to read before it calls ---------------------------------
// Some clients cut a long description (4,096 characters, 2,048 in older versions): what
// spends money comes before the cut, and `params` repeats what a boost needs.
const manageText = s.tools.get("manage_meta_ads").description;
for (const [rule, why] of [
  [/spend the user's money/, "it spends the user's money"],
  [/bills the spend to their own ad account \(Upload-Post never charges it\)/, "Meta bills it, Upload-Post never does"],
  [/campaign, its ad set and the ad are all ACTIVE/, "the three have to be on"],
  [/Ask the user before you resume anything or create it active/, "the user decides what spends"],
  [/created PAUSED unless params\.status is active/, "everything is created paused"],
  [/whole units \(25\.5 = 25\.50, not cents/, "money is not in cents"],
  [/boost: [^:]*: params platform facebook\|instagram, post_id [^{]*budget \{amount, type daily \(default\)\|lifetime\} and targeting \{countries[^}]*\}, all required/, "what a boost requires"],
  [/without it: from now, with NO end/, "a boost has no end by default"],
  [/To start it, resume the campaign, the ad set and the ad/, "how a boost starts"],
]) assert.match(manageText.slice(0, 2048), rule, `manage_meta_ads says, before the shortest cut: ${why}`);
for (const [rule, why] of [
  [/EU must say who they promote \(dsa_beneficiary\) and who pays \(dsa_payor\)[^.]*ask the user/, "what the EU requires"],
  [/archive_\* stops it for good/, "archiving is not pausing"],
  [/delete_ad cannot be undone and need confirm: true/, "deletes need confirm"],
  [/write_outcome_unknown[^.]*NEVER send it again, look first/, "an unknown outcome is never repeated"],
  [/apart from the Facebook and Instagram connection used to publish/, "publishing is not touched"],
]) assert.match(manageText.slice(0, 4096), rule, `manage_meta_ads says, before the cut: ${why}`);
for (const session of [s, gpt]) {
  assert.match(session.tools.get("manage_meta_ads").inputSchema.properties.params.description, /boost \{platform, post_id, budget \{amount, type\}.*once the user agrees to the spend/, "`params` repeats a boost");
}
const readText = s.tools.get("meta_ads_read").description;
assert.match(readText, /nothing here changes or spends anything/);
assert.match(readText, /fields that end in _amount/, "meta_ads_read says: which amounts are in whole units");
assert.match(readText, /boost_post_id as post_id in manage_meta_ads boost/, "meta_ads_read says: which id a boost takes");
assert.match(readText, /page_posts \(page_id; params platform facebook \(default\)\|instagram/, "meta_ads_read says: how to list the Instagram posts");
assert.match(readText, /boost with the same platform and page_id/, "meta_ads_read says: how to go from an Instagram post to its boost");

// --- Every action reaches its route, with the account in the header -----------------
for (const [tool, actions] of [["meta_ads_read", READS], ["manage_meta_ads", WRITES]]) {
  for (const [action, expected] of Object.entries(actions)) {
    const inPath = pathIds(expected);
    const ids = [...inPath, ...(SENT_IDS[action] ?? [])];
    const args = { action, ...Object.fromEntries(ids.map((id) => [id, IDS[id]])) };
    if (action !== "connect") args.account_id = "act_123";
    if (tool === "manage_meta_ads") Object.assign(args, { confirm: true, confirmed: true });
    const before = s.calls.length;
    const r = await s.call(tool, args);
    assert.ok(!r.isError, `${action}: ${JSON.stringify(r.content)}`);
    assert.equal(s.calls.length, before + 1, `${action}: one request`);
    const cfg = last(s);
    assert.equal(`${cfg.method} ${cfg.url.replace(META, "")}`, expected, `${action}: route`);
    assert.ok(cfg.url.startsWith(`${META}/`), `${action}: under ${META}`);
    const connection = ["connect", "connect_account", "disconnect"].includes(action);
    assert.equal(account(cfg), connection ? undefined : "act_123", `${action}: account header`);
    const sent = { ...cfg.params, ...(cfg.data ?? {}) };
    const expectedFields = {
      ...Object.fromEntries((SENT_IDS[action] ?? []).map((id) => [id, IDS[id]])),
      ...(action === "connect_account" ? { ad_account_id: "act_123" } : {}),
      ...(action.startsWith("delete_") ? { confirm: true } : {}),
    };
    assert.deepEqual(sent, expectedFields, `${action}: only what it reads is sent`);

    // An id it does not read is refused, and so is a field it does not have.
    for (const id of Object.keys(s.tools.get(tool).inputSchema.properties).filter((k) => k in IDS && !ids.includes(k))) {
      const stray = await s.call(tool, { ...args, [id]: IDS[id] });
      assert.ok(stray.isError && text(stray).includes(`\`${id}\``), `${action}: a stray ${id} is refused by name`);
    }
    const wrong = await s.call(tool, { ...args, params: { nope: 1 } });
    assert.ok(wrong.isError && /does not take `nope`: nothing was sent/.test(text(wrong)), `${action}: an unknown field is refused by name`);
    assert.equal(s.calls.length, before + 1, `${action}: a refused call reaches nothing`);
  }
}

// --- Reads --------------------------------------------------------------------------
s.calls.length = 0;
let r = await s.call("meta_ads_read", { action: "insights", profile_username: "my-profile", params: { object_id: "11", level: "ad", since: "2026-12-01", until: "2026-12-31", breakdown: "country", limit: 100 } });
assert.ok(!r.isError, JSON.stringify(r.content));
assert.equal(account(last(s)), undefined);
assert.deepEqual(last(s).params, { profile_username: "my-profile", object_id: "11", level: "ad", since: "2026-12-01", until: "2026-12-31", breakdown: "country", limit: 100 });
r = await s.call("meta_ads_read", { action: "ads", adset_id: "22", params: { effective_status: ["ACTIVE", "PAUSED"] } });
assert.deepEqual(last(s).params, { adset_id: "22", effective_status: "ACTIVE,PAUSED" }, "lists go comma-separated");
r = await s.call("meta_ads_read", { action: "page_posts", page_id: "55", params: { eligible_only: true } });
assert.deepEqual(last(s).params, { eligible_only: true });
r = await s.call("meta_ads_read", { action: "page_posts", page_id: "55", params: { platform: "instagram" } });
assert.ok(!r.isError, JSON.stringify(r.content));
assert.deepEqual(last(s).params, { platform: "instagram" }, "the posts of the Instagram account linked to the Page");
s.calls.length = 0;
for (const action of ["campaign", "adset", "ad", "page_posts", "grant_accounts"]) {
  r = await s.call("meta_ads_read", { action });
  assert.ok(r.isError && /is required for this action/.test(text(r)), `${action} needs its id`);
}
r = await s.call("meta_ads_read", { action: "insights", campaign_id: "11" });
assert.ok(r.isError && /object_id/.test(text(r)), "the API would ignore campaign_id and report the whole account");
assert.equal(s.calls.length, 0);

// --- Creates: paused unless asked -----------------------------------------------------
const boost = {
  platform: "facebook",
  post_id: "55_99",
  budget: { amount: 10, type: "daily" },
  schedule: { start_date: "2027-02-01", end_date: "2027-02-08" },
  targeting: { countries: ["ES"], age_min: 25, interests: [{ id: "600", name: "Cooking" }] },
  dsa_beneficiary: "Example SL",
  dsa_payor: "Example SL",
};
for (const [label, session] of [["claude-ai", s], ["ChatGPT", gpt]]) {
  r = await session.call("manage_meta_ads", { action: "boost", profile_username: "my-profile", params: boost });
  assert.ok(!isPreview(r) && !r.isError, `${label}: a paused boost spends nothing: no confirmation`);
  assert.deepEqual(last(session).data, boost, `${label}: the body is the user's, no status added`);
  assert.deepEqual(last(session).params, { profile_username: "my-profile" });
}
s.calls.length = 0;
for (const status of ["ACTIVE", "active", " Active "]) {
  r = await s.call("manage_meta_ads", { action: "boost", params: { ...boost, status } });
  assert.ok(isPreview(r), `a boost with status "${status}" starts spending`);
}
assert.match(preview(r), /facebook post 55_99.*daily budget of 10 .*from 2027-02-01 until 2027-02-08.*"ES".*start spending.*Meta bills/);
{
  const { schedule: _schedule, ...endless } = boost;
  r = await s.call("manage_meta_ads", { action: "boost", params: { ...endless, status: "active" } });
  assert.match(preview(r), /from now, with NO end date/, "the preview says it never stops");
}
for (const [action, ids, params] of [
  ["create_campaign", {}, { name: "Sale", objective: "OUTCOME_TRAFFIC", budget: { amount: 50, type: "lifetime", currency: "EUR" } }],
  ["create_adset", { campaign_id: "11" }, { name: "Spain", optimization_goal: "LINK_CLICKS", targeting: { countries: ["ES"] }, budget: { amount: 5 } }],
  ["create_ad", { adset_id: "22", creative_id: "44" }, { name: "Ad" }],
]) {
  r = await s.call("manage_meta_ads", { action, ...ids, params: { ...params, status: "active" } });
  assert.ok(isPreview(r), `${action} active can spend money`);
  assert.match(preview(r), /Creates an ACTIVE Meta .*start spending/);
  assert.equal(s.calls.length, 0, "nothing was sent before confirmation");
  r = await s.call("manage_meta_ads", { action, ...ids, params });
  assert.ok(!isPreview(r) && !r.isError, `${action} paused runs at once`);
  assert.deepEqual(s.calls.pop().data, { ...params, ...ids });
}
r = await s.call("manage_meta_ads", { action: "boost", params: { ...boost, status: "active", dry_run: true } });
assert.ok(!isPreview(r) && !r.isError, "a dry run creates nothing: no confirmation");
assert.equal(s.calls.pop().data.dry_run, true);
r = await s.call("manage_meta_ads", { action: "boost", params: { ...boost, dry_run: "true" } });
assert.ok(r.isError && /dry_run/.test(text(r)), "the API only tries with a true that is not text");
const linkAd = { page_id: "55", link: "https://example.com/", message: "Hello", name: "Headline", image_url: "https://example.com/a.jpg", call_to_action: "SHOP_NOW" };
r = await s.call("manage_meta_ads", { action: "create_creative", params: { link_ad: linkAd } });
assert.ok(!isPreview(r) && !r.isError, "a creative spends nothing");
assert.deepEqual(s.calls.pop().data, { link_ad: linkAd });

const upload = { video_url: "https://example.com/ad.mp4", title: "Test", idempotency_key: "upload" };
r = await s.call("manage_meta_ads", { action: "upload_video", params: upload });
assert.ok(!r.isError && !isPreview(r));
assert.deepEqual(s.calls.pop().data, upload);
const video_ad = { ...linkAd, video_id: "66" };
r = await s.call("manage_meta_ads", { action: "create_creative", params: { video_ad } });
assert.ok(!r.isError && !isPreview(r));
assert.deepEqual(s.calls.pop().data, { video_ad });
r = await s.call("manage_meta_ads", { action: "create_creative", params: { video_ad: { ...video_ad, typo: true } } });
assert.ok(r.isError && /typo/.test(text(r)));

// A wrong name inside an object would be dropped by the API: an ad without its end, or with another budget.
for (const [params, name] of [
  [{ ...boost, schedule: { start_date: "2027-02-01", end: "2027-02-08" } }, "end"],
  [{ ...boost, budget: { amount: 10, period: "lifetime" } }, "period"],
  [{ ...boost, targeting: { countries: ["ES"], cities: ["Madrid"] } }, "cities"],
]) {
  r = await s.call("manage_meta_ads", { action: "boost", params });
  assert.ok(r.isError && text(r).includes(`does not take \`${name}\``), `${name} is refused by name`);
}
r = await s.call("manage_meta_ads", { action: "create_creative", params: { link_ad: { ...linkAd, headline: "x" } } });
assert.ok(r.isError && /`headline`/.test(text(r)));
for (const session of [s, gpt]) {
  const before = session.calls.length;
  r = await session.call("manage_meta_ads", { action: "boost", dry_run: true, params: boost });
  assert.ok(r.isError && /dry_run/.test(JSON.stringify(r)) && session.calls.length === before, "an argument outside params is refused by name, never dropped");
}
assert.equal(s.calls.length, 0);

// --- Status, edits and deletes --------------------------------------------------------
const edits = { campaign: [{ budget: { amount: 20 } }, { spend_cap: 500 }], adset: [{ budget: { amount: 20 } }, { end_date: "2027-03-01" }, { end_time: "2027-03-01T10:00:00Z" }], ad: [] };
for (const kind of ["campaign", "adset", "ad"]) {
  const id = { [`${kind}_id`]: "7" };
  r = await s.call("manage_meta_ads", { action: `resume_${kind}`, ...id });
  assert.ok(isPreview(r), `resume_${kind} needs confirmation`);
  assert.match(preview(r), /start spending right away\. Meta bills/);
  r = await s.call("manage_meta_ads", { action: `archive_${kind}`, ...id });
  assert.ok(isPreview(r), `archive_${kind} cannot be undone`);
  for (const params of edits[kind]) {
    r = await s.call("manage_meta_ads", { action: `update_${kind}`, ...id, params });
    assert.ok(isPreview(r), `update_${kind} with ${Object.keys(params)} changes what is spent`);
  }
  r = await s.call("manage_meta_ads", { action: `update_${kind}`, ...id, params: { status: "active" } });
  assert.ok(r.isError || isPreview(r), "an update never turns anything on");
  r = await s.call("manage_meta_ads", { action: `delete_${kind}`, ...id, confirm: true });
  assert.ok(isPreview(r), `delete_${kind} needs confirmation`);
  assert.match(preview(r), /cannot be undone/);
  r = await s.call("manage_meta_ads", { action: `delete_${kind}`, ...id, confirmed: true });
  assert.ok(r.isError, `delete_${kind} also needs the API's confirm: true`);
  assert.equal(s.calls.length, 0, "nothing was sent before confirmation");
  r = await s.call("manage_meta_ads", { action: `pause_${kind}`, ...id, params: { idempotency_key: "p-1" } });
  assert.ok(!isPreview(r) && !r.isError, "pausing stops spending: no confirmation");
  assert.deepEqual(s.calls.pop().data, { idempotency_key: "p-1" });
  r = await s.call("manage_meta_ads", { action: `update_${kind}`, ...id, params: { name: "New name" } });
  assert.ok(!isPreview(r) && !r.isError, "renaming spends nothing");
  assert.deepEqual(s.calls.pop().data, { name: "New name" });
}
r = await s.call("manage_meta_ads", { action: "disconnect", account_id: "act_123" });
assert.ok(isPreview(r), "disconnecting needs confirmation");

// --- Limits that seconds do not end: the same tool still pauses an ad -------------------
for (const details of [{ code: "budget_change_limit", retry_after: 3600 }, { code: "daily_limit_reached" }]) {
  s.answers.push({ status: 429, headers: details.retry_after ? { "retry-after": "3600" } : {}, data: { success: false, message: "Limit.", code: details.code, details } });
  r = await s.call("manage_meta_ads", { action: "update_adset", adset_id: "22", params: { budget: { amount: 20 } }, confirmed: true });
  assert.ok(r.isError && text(r).includes(details.code), "the API's own answer, with its code");
  assert.doesNotMatch(text(r), /before calling this tool again/, `${details.code}: not told as a wait for the whole tool`);
  r = await s.call("manage_meta_ads", { action: "pause_adset", adset_id: "22" });
  assert.ok(!r.isError, `${details.code} does not stop pausing an ad set`);
  assert.equal(last(s).url, `${META}/adsets/22/pause`);
}

// --- Connection -----------------------------------------------------------------------
r = await s.call("manage_meta_ads", { action: "connect", profile_username: "my-profile", params: { redirect_url: "https://example.com/done" } });
assert.ok(!isPreview(r), "the sign-in link spends nothing");
assert.deepEqual(last(s).data, { profile_username: "my-profile", redirect_url: "https://example.com/done" });
r = await s.call("manage_meta_ads", { action: "connect_account", account_id: "act_124", grant_id: "grant_0001", profile_username: "client-a", params: { default: true } });
assert.deepEqual(last(s).data, { default: true, grant_id: "grant_0001", profile_username: "client-a", ad_account_id: "act_124" });
r = await s.call("manage_meta_ads", { action: "disconnect", account_id: "act_123", profile_username: "client-a", confirmed: true });
assert.equal(last(s).url, `${META}/accounts/act_123`);
assert.deepEqual(last(s).params, { profile_username: "client-a" });

// --- ChatGPT: the delete rule holds without the confirmation step ------------------------
gpt.calls.length = 0;
r = await gpt.call("manage_meta_ads", { action: "delete_campaign", campaign_id: "11" });
assert.ok(r.isError, "ChatGPT: a delete without confirm: true is refused");
assert.equal(gpt.calls.length, 0);
r = await gpt.call("manage_meta_ads", { action: "delete_campaign", campaign_id: "11", confirm: true });
assert.equal(last(gpt).method, "DELETE");

await s.close();
await gpt.close();
console.log(`check-meta-ads: ok (${Object.keys(READS).length} reads, ${Object.keys(WRITES).length} writes)`);
