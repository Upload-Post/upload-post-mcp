#!/usr/bin/env node
/**
 * Regression check for the X Ads tools (x_ads_read, manage_x_ads):
 *   - the two tools together reach every public X Ads operation of the API, and
 *     nothing else; they stay two tools, grouped by `action`;
 *   - ChatGPT gets both with the same actions, parameters and text as every
 *     other client (there is no gateway action to drop), without prices or upgrades;
 *   - each action uses the documented route with the API's field names, and the ad
 *     account choice goes in the X-Ads-Account-Id header (connect_account and
 *     disconnect name the account they act on instead);
 *   - what can spend money, publish or cannot be undone (resume, ACTIVE creates
 *     and boosts, budget and bid changes, promoting a post, a public post,
 *     deletes, disconnect) is behind the confirmation step; deletes also need the
 *     API's confirm: true, in ChatGPT too; paused creates, pausing, sending media
 *     to X and making a website card run at once;
 *   - an id under the wrong name reaches the API, which refuses it: no post is made
 *     without its video or its card;
 *   - the daily X allowance, over for the day, does not hold back the rest of the tool;
 *   - the descriptions keep the rules X enforces, also for clients that cut them.
 * The HTTP layer is replaced by an in-memory fake. Run after `npm run build`.
 */
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { buildServer } from "../dist/server.js";
import { UploadPostMcpClient } from "../dist/client.js";

const X = "/uploadposts/ads/x";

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

// Every public X Ads operation: the action that reaches it. Ids are the arguments below.
const IDS = {
  grant_id: "g_1",
  campaign_id: "c1",
  line_item_id: "l1",
  targeting_id: "t1",
  promoted_post_id: "pp1",
  audience_id: "au1",
  lead_form_id: "lf1",
  media_key: "13_2135",
  card_id: "cd1",
};
const READS = {
  accounts: "GET /accounts",
  account: "GET /account",
  account_access: "GET /account/access",
  grant_accounts: "GET /grants/g_1/accounts",
  funding_instruments: "GET /funding-instruments",
  promotable_users: "GET /promotable-users",
  campaigns: "GET /campaigns",
  campaign: "GET /campaigns/c1",
  line_items: "GET /line-items",
  line_item: "GET /line-items/l1",
  targeting: "GET /targeting",
  targeting_options: "GET /targeting/options/locations",
  promoted_posts: "GET /promoted-posts",
  posts: "GET /posts",
  media: "GET /media/13_2135",
  cards: "GET /cards",
  card: "GET /cards/cd1",
  insights: "GET /insights",
  audiences: "GET /audiences",
  audience: "GET /audiences/au1",
  lead_forms: "GET /lead-forms",
  lead_form: "GET /lead-forms/lf1",
};
const WRITES = {
  connect: "POST /connect",
  connect_account: "POST /accounts",
  disconnect: "DELETE /accounts/18ce54abc1d",
  boost: "POST /boost",
  create_campaign: "POST /campaigns",
  update_campaign: "PATCH /campaigns/c1",
  pause_campaign: "POST /campaigns/c1/pause",
  resume_campaign: "POST /campaigns/c1/resume",
  delete_campaign: "DELETE /campaigns/c1",
  create_line_item: "POST /line-items",
  update_line_item: "PATCH /line-items/l1",
  pause_line_item: "POST /line-items/l1/pause",
  resume_line_item: "POST /line-items/l1/resume",
  delete_line_item: "DELETE /line-items/l1",
  add_targeting: "POST /targeting",
  delete_targeting: "DELETE /targeting/t1",
  promote_posts: "POST /promoted-posts",
  delete_promoted_post: "DELETE /promoted-posts/pp1",
  create_post: "POST /posts",
  upload_media: "POST /media",
  create_card: "POST /cards",
  delete_card: "DELETE /cards/cd1",
  create_audience: "POST /audiences",
  update_audience_users: "POST /audiences/au1/users",
  delete_audience: "DELETE /audiences/au1",
};
/** Ids each action sends besides the ones in its path (create_post: for the API to refuse). */
const SENT_IDS = {
  line_items: ["campaign_id"],
  targeting: ["line_item_id"],
  promoted_posts: ["line_item_id"],
  connect_account: ["account_id", "grant_id"],
  create_line_item: ["campaign_id"],
  add_targeting: ["line_item_id"],
  promote_posts: ["line_item_id"],
  create_card: ["media_key"],
  create_post: ["media_key", "card_id"],
};
const NAMED_IDS = ["account_id", ...Object.keys(IDS)];

// --- Two grouped tools, the same in ChatGPT and everywhere else -------------------
const s = await connect("claude-ai");
const gpt = await connect("openai-mcp");
for (const [label, session] of [["claude-ai", s], ["ChatGPT", gpt]]) {
  const names = [...session.tools.keys()].filter((n) => /(^|_)x_ads/.test(n)).sort();
  assert.deepEqual(names, ["manage_x_ads", "x_ads_read"], `${label}: X Ads is two tools, never one per action`);
  const read = session.tools.get("x_ads_read");
  const manage = session.tools.get("manage_x_ads");
  assert.deepEqual(read.inputSchema.properties.action.enum, Object.keys(READS), `${label}: every read`);
  assert.deepEqual(manage.inputSchema.properties.action.enum, Object.keys(WRITES), `${label}: every write`);
  assert.equal(read.annotations.readOnlyHint, true);
  assert.equal(manage.annotations.readOnlyHint, false);
  assert.equal(manage.annotations.destructiveHint, true);
  for (const [tool, actions] of [[read, READS], [manage, WRITES]]) {
    assert.doesNotMatch(tool.description, /https?:\/\//, `${label} ${tool.name}: no URLs in the description`);
    assert.doesNotMatch(tool.description, /not generally available|x_ads_disabled|allow-?list|upgrade|pricing|subscri|your plan/i, `${label} ${tool.name}: no availability notes, prices or upgrades`);
    for (const action of Object.keys(actions)) {
      const grouped = action.replace(/^(pause|resume)_.*/, "$1_*");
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
  for (const name of ["x_ads_read", "manage_x_ads"]) {
    assert.deepEqual(strip(gpt.tools.get(name)), strip(s.tools.get(name)), `ChatGPT's ${name} is the one every client gets`);
  }
  assert.ok(!("confirmed" in gpt.tools.get("manage_x_ads").inputSchema.properties));
  assert.ok("confirm" in gpt.tools.get("manage_x_ads").inputSchema.properties, "ChatGPT keeps the API's confirm for deletes");
}

// --- The rules an agent has to read before it calls ---------------------------------
const manageText = s.tools.get("manage_x_ads").description;
for (const [rule, why] of [
  [/spend the user's money/, "it spends the user's money"],
  [/Upload-Post never does/, "Upload-Post never charges it"],
  [/created PAUSED unless params\.status is ACTIVE/, "everything is created paused"],
  [/create_campaign [^:]*: it takes no daily budget, that goes on each line item/, "a campaign takes no daily budget"],
  [/create_line_item \([^)]*daily_budget_amount_local_micro[^)]*all required/, "the line item requires it"],
  [/5500000 = 5\.50/, "money is in micros"],
  [/Every line item of a campaign has the same objective/, "one objective per campaign"],
  [/FOLLOWERS needs product_type PROMOTED_ACCOUNT/, "FOLLOWERS needs PROMOTED_ACCOUNT"],
  [/Without targeting X serves the ad WORLDWIDE/, "no targeting is worldwide"],
  [/write_outcome_unknown[^.]*NEVER send it again, look first/, "an unknown outcome is never repeated"],
  [/website card or a link in its text, not both: X does not take a video's button as a link/, "what a post needs to send people to a website"],
  [/upload_media \(params media_url.*x_ads_read media until ready, create_card \(params media_key, title up to 70 characters, https url.*create_post with its card_uri, promote_posts/, "the order of a website card"],
  [/mp4 or mov up to 200 MB, jpg, png or webp up to 5 MB/, "what file a card takes"],
  [/upload_media and create_card neither publish nor spend/, "a card costs nothing"],
  [/create_post \([^)]*made_with_ai[^)]*AI label/, "how to add X's AI label"],
  [/only details\.label_refused true means the same post may go without it/, "when a post may lose its label"],
]) assert.match(manageText, rule, `manage_x_ads says: ${why}`);
// Some clients cut a long description (Claude Code: 4,096 characters when it loads the tool upfront, 2,048 in older
// versions). What a website ad needs comes before the cut; the order of a card is also in `params`, which nobody cuts.
assert.match(manageText.slice(0, 2048), /WEBSITE_CLICKS \(post with a website card or a link in its text\)/, "the rule comes early");
assert.match(manageText.slice(0, 4096), /create_post with its card_uri, promote_posts.*delete_card \(card_id\) cannot be undone and need confirm: true/, "cards and deletes fit in what those clients read");
assert.match(manageText.slice(0, 4096), /connect: returns authorize_url.*X must be reconnected there/, "what connecting does to publishing fits too");
for (const session of [s, gpt]) {
  assert.match(
    session.tools.get("manage_x_ads").inputSchema.properties.params.description,
    /upload_media \{media_url\}, x_ads_read media until ready, create_card \{media_key, title, url\}, create_post \{text, card_uri\}, promote_posts/,
    "`params` has the order of a website card"
  );
}
const readText = s.tools.get("x_ads_read").description;
assert.match(readText, /media \(media_key\)[^;]*processing \(ask again after check_after_seconds\), ready or failed/, "x_ads_read says: when a file is ready");
assert.match(readText, /cards \(params name, ids\), card \(card_id\)[^;]*card_uri goes in manage_x_ads create_post/, "x_ads_read says: what a card is for");
assert.match(readText, /Search with params q in English/, "x_ads_read says: search in English");
assert.match(readText, /for a country always send location_type COUNTRIES/, "x_ads_read says: countries need location_type");

// --- Every action reaches its route, with the account in the header -----------------
for (const [tool, actions] of [["x_ads_read", READS], ["manage_x_ads", WRITES]]) {
  for (const [action, expected] of Object.entries(actions)) {
    const args = { action, account_id: "18ce54abc1d", params: { name: "n" } };
    // Every id at once: only the ones the action reads may reach the API.
    for (const [id, value] of Object.entries(IDS)) if (id in s.tools.get(tool).inputSchema.properties) args[id] = value;
    if (action === "connect_account") args.params.grant_id = "g_1";
    if (tool === "manage_x_ads" && SENT_IDS[action]?.includes("media_key")) args.params.media_key = IDS.media_key;
    if (tool === "x_ads_read") args.kind = "locations";
    else Object.assign(args, { confirm: true, confirmed: true });
    const before = s.calls.length;
    const r = await s.call(tool, args);
    assert.ok(!r.isError, `${action}: ${JSON.stringify(r.content)}`);
    assert.equal(s.calls.length, before + 1, `${action}: one request`);
    const cfg = last(s);
    assert.equal(`${cfg.method} ${cfg.url.replace(X, "")}`, expected, `${action}: route`);
    assert.ok(cfg.url.startsWith(`${X}/`), `${action}: under ${X}`);
    const connection = ["connect", "connect_account", "disconnect"].includes(action);
    assert.equal(account(cfg), connection ? undefined : "18ce54abc1d", `${action}: account header`);
    const sent = { ...cfg.params, ...(cfg.data ?? {}) };
    if (!connection) assert.ok(!("account_id" in sent), `${action}: the account goes only in the header`);
    for (const key of ["kind", "confirmed", "action", "params"]) assert.ok(!(key in sent), `${action}: ${key} is not sent`);
    assert.equal("confirm" in sent, action.startsWith("delete_"), `${action}: confirm goes only with deletes`);
    if (action !== "connect") {
      assert.deepEqual(NAMED_IDS.filter((id) => id in sent), SENT_IDS[action] ?? [], `${action}: only the ids it reads`);
    }
  }
}

// --- Reads --------------------------------------------------------------------------
s.calls.length = 0;
let r = await s.call("x_ads_read", { action: "insights", profile_username: "my-profile", params: { entity: "LINE_ITEM", entity_ids: ["l1", "l2"], granularity: "DAY" } });
assert.ok(!r.isError, JSON.stringify(r.content));
assert.equal(account(last(s)), undefined);
assert.deepEqual(last(s).params, { profile_username: "my-profile", entity: "LINE_ITEM", entity_ids: "l1,l2", granularity: "DAY" }, "lists go comma-separated");

r = await s.call("x_ads_read", { action: "targeting_options", kind: "locations", params: { q: "Spain", location_type: "COUNTRIES" } });
assert.equal(last(s).url, `${X}/targeting/options/locations`);
assert.deepEqual(last(s).params, { q: "Spain", location_type: "COUNTRIES" });

s.calls.length = 0;
for (const args of [{ action: "campaign" }, { action: "targeting" }, { action: "targeting_options" }, { action: "grant_accounts" }, { action: "media" }, { action: "card" }]) {
  r = await s.call("x_ads_read", args);
  assert.ok(r.isError, `${args.action} needs its id`);
}
assert.equal(s.calls.length, 0, "a call without its id reaches nothing");

// --- Creates: paused unless asked -----------------------------------------------------
const boost = {
  post_id: "1990000000000000001",
  daily_budget_amount_local_micro: 10000000,
  end_time: "2027-01-08T00:00:00Z",
  targeting: [{ targeting_type: "LANGUAGE", targeting_value: "en" }],
};
r = await s.call("manage_x_ads", { action: "boost", profile_username: "my-profile", campaign_id: "stray", params: boost });
assert.ok(!isPreview(r) && !r.isError, "a paused boost spends nothing: no confirmation");
assert.deepEqual(last(s).data, boost, "the body is the user's: no stray ids, no status added");
assert.deepEqual(last(s).params, { profile_username: "my-profile" });

const lineItem = { objective: "FOLLOWERS", product_type: "PROMOTED_ACCOUNT", placements: ["ALL_ON_TWITTER"], daily_budget_amount_local_micro: 5000000, start_time: "2027-01-01T00:00:00Z", end_time: "2027-01-08T00:00:00Z" };
r = await s.call("manage_x_ads", { action: "create_line_item", campaign_id: "c1", params: lineItem });
assert.ok(!isPreview(r));
assert.deepEqual(last(s).data, { ...lineItem, campaign_id: "c1" }, "lists stay lists in a body");

s.calls.length = 0;
for (const status of [{ status: "ACTIVE" }, { status: "active" }, { entity_status: "ACTIVE" }]) {
  r = await s.call("manage_x_ads", { action: "boost", params: { ...boost, ...status } });
  assert.ok(isPreview(r), `a boost with ${JSON.stringify(status)} starts spending`);
}
assert.match(preview(r), /1990000000000000001.*daily_budget_amount_local_micro 10000000.*LANGUAGE.*start.* spending/);
const { targeting: _targeting, ...worldwide } = boost;
r = await s.call("manage_x_ads", { action: "boost", params: { ...worldwide, status: "ACTIVE" } });
assert.match(preview(r), /NO targeting, so X serves it worldwide/, "the preview says it goes worldwide");
r = await s.call("manage_x_ads", { action: "create_campaign", params: { name: "Sale", status: "ACTIVE" } });
assert.ok(isPreview(r), "an ACTIVE campaign can spend money");
r = await s.call("manage_x_ads", { action: "create_line_item", campaign_id: "c1", params: { ...lineItem, status: "ACTIVE" } });
assert.ok(isPreview(r), "an ACTIVE line item can spend money");

// X has no paused promoted posts, and a public post reaches followers.
r = await s.call("manage_x_ads", { action: "promote_posts", line_item_id: "l1", params: { post_ids: ["1", "2"] } });
assert.ok(isPreview(r), "a promoted post is active from the start");
assert.match(preview(r), /1, 2 in line item l1/);
r = await s.call("manage_x_ads", { action: "create_post", params: { text: "Hello", promoted_only: false } });
assert.ok(isPreview(r), "a public post needs confirmation");
assert.match(preview(r), /PUBLIC post.*Hello/);

// --- Status, edits and deletes --------------------------------------------------------
for (const kind of ["campaign", "line_item"]) {
  r = await s.call("manage_x_ads", { action: `resume_${kind}`, [`${kind}_id`]: "x1" });
  assert.ok(isPreview(r), `resume_${kind} needs confirmation`);
  assert.match(preview(r), /start spending/);
  r = await s.call("manage_x_ads", { action: `update_${kind}`, [`${kind}_id`]: "x1", params: { total_budget_amount_local_micro: null } });
  assert.ok(isPreview(r), "removing the total cap needs confirmation");
  r = await s.call("manage_x_ads", { action: `update_${kind}`, [`${kind}_id`]: "x1", params: { status: "ACTIVE" } });
  assert.ok(isPreview(r), `activating through update_${kind} needs confirmation`);
}
for (const kind of ["campaign", "line_item", "targeting", "promoted_post", "audience", "card"]) {
  r = await s.call("manage_x_ads", { action: `delete_${kind}`, [`${kind}_id`]: "x1", confirm: true });
  assert.ok(isPreview(r), `delete_${kind} needs confirmation`);
  assert.match(preview(r), /cannot be undone/);
  r = await s.call("manage_x_ads", { action: `delete_${kind}`, [`${kind}_id`]: "x1", confirmed: true });
  assert.ok(r.isError, `delete_${kind} also needs the API's confirm: true`);
}
r = await s.call("manage_x_ads", { action: "disconnect", account_id: "18ce54abc1d" });
assert.ok(isPreview(r), "disconnecting needs confirmation");
assert.equal(s.calls.length, 0, "nothing was sent before confirmation");

r = await s.call("manage_x_ads", { action: "update_line_item", line_item_id: "l1", params: { name: "New name", advertiser_domain: null } });
assert.ok(!isPreview(r), "renaming spends nothing");
assert.deepEqual(last(s).data, { name: "New name", advertiser_domain: null }, "null empties a field");
r = await s.call("manage_x_ads", { action: "pause_line_item", line_item_id: "l1" });
assert.ok(!isPreview(r) && !r.isError, "pausing stops spending: no confirmation");
r = await s.call("manage_x_ads", { action: "delete_campaign", campaign_id: "c1", confirm: true, confirmed: true });
assert.equal(last(s).params.confirm, true);

// --- A website card: from the address of a video to the promoted post -------------------
const upload = { media_url: "https://example.com/film.mp4", name: "Dinner", idempotency_key: "film-1" };
const card = { media_key: "13_2135", title: "Post everywhere at once", url: "https://example.com/", name: "Dinner card", idempotency_key: "card-1" };
const adPost = { text: "Post less, sleep more", card_uri: "card://2135", promoted_only: true, made_with_ai: true, name: "Dinner", idempotency_key: "post-1" };
for (const [label, session] of [["claude-ai", s], ["ChatGPT", gpt]]) {
  session.calls.length = 0;
  for (const [action, params, path] of [["upload_media", upload, "/media"], ["create_card", card, "/cards"], ["create_post", adPost, "/posts"]]) {
    r = await session.call("manage_x_ads", { action, account_id: "18ce54abc1d", params });
    assert.ok(!isPreview(r) && !r.isError, `${label}: ${action} publishes and spends nothing, so it asks nothing`);
    assert.equal(`${last(session).method} ${last(session).url}`, `POST ${X}${path}`);
    assert.deepEqual(last(session).data, params, `${label}: ${action} sends the user's fields as they are`);
    assert.equal(account(last(session)), "18ce54abc1d");
  }
  r = await session.call("x_ads_read", { action: "media", account_id: "18ce54abc1d", media_key: "13_2135" });
  assert.equal(last(session).url, `${X}/media/13_2135`);
  r = await session.call("x_ads_read", { action: "cards", params: { name: "Dinner", ids: ["2135", "2136"] } });
  assert.deepEqual(last(session).params, { name: "Dinner", ids: "2135,2136" }, `${label}: a lost card is looked for by name or by id`);
  assert.equal(session.calls.length, 5, `${label}: one request per step`);
}

// An argument the tool does not have is named, never dropped: this post would have gone without its label.
for (const session of [s, gpt]) {
  const before = session.calls.length;
  r = await session.call("manage_x_ads", { action: "create_post", made_with_ai: true, params: { text: "Hello" } });
  assert.ok(r.isError && /made_with_ai/.test(JSON.stringify(r)) && session.calls.length === before, "an unknown argument is refused by name");
}
r = await s.call("manage_x_ads", { action: "create_card", media_key: "13_2135", params: { title: "Hello", url: "https://example.com/" } });
assert.equal(last(s).data.media_key, "13_2135", "create_card takes media_key where x_ads_read does");

// The video or the card under the wrong name: the API gets it and refuses it, or the ad would be made without it.
r = await s.call("manage_x_ads", { action: "create_post", card_id: "2135", params: { text: "Hello", media_key: "13_2135" } });
assert.deepEqual(last(s).data, { text: "Hello", media_key: "13_2135", card_id: "2135" }, "nothing of the post is dropped");

// A public post asks first, whatever it carries.
s.calls.length = 0;
r = await s.call("manage_x_ads", { action: "create_post", params: { ...adPost, promoted_only: false } });
assert.ok(isPreview(r), "a public post with a card needs confirmation");
assert.equal(s.calls.length, 0);

// The plan's daily X allowance, used up: nothing to wait for in seconds, and an ad can still be paused.
s.answers.push({ status: 429, headers: {}, data: { success: false, message: "Daily X budget of your plan reached.", code: "x_daily_budget_reached", details: { code: "x_daily_budget_reached", retry_after: 14400 } } });
r = await s.call("manage_x_ads", { action: "create_post", params: adPost });
assert.ok(r.isError);
assert.match(r.content[0].text, /failed \(429\): \{.*"code":"x_daily_budget_reached".*\}$/, "the API's own answer, with its code");
assert.doesNotMatch(r.content[0].text, /before calling this tool again/, "not told as a wait for the whole tool");
r = await s.call("manage_x_ads", { action: "pause_line_item", line_item_id: "l1" });
assert.ok(!r.isError, "the allowance does not stop pausing an ad");
assert.equal(last(s).url, `${X}/line-items/l1/pause`);

// --- Connection -----------------------------------------------------------------------
r = await s.call("manage_x_ads", { action: "connect", profile_username: "my-profile", params: { redirect_url: "https://example.com/done" } });
assert.ok(!isPreview(r), "the authorization link spends nothing");
assert.deepEqual(last(s).data, { profile_username: "my-profile", redirect_url: "https://example.com/done" });
r = await s.call("manage_x_ads", { action: "connect_account", account_id: "18ce54abc1e", profile_username: "client-a", params: { grant_id: "g_1", default: true } });
assert.deepEqual(last(s).data, { grant_id: "g_1", default: true, account_id: "18ce54abc1e", profile_username: "client-a" });
r = await s.call("manage_x_ads", { action: "disconnect", account_id: "18ce54abc1d", profile_username: "client-a", confirmed: true });
assert.equal(last(s).url, `${X}/accounts/18ce54abc1d`);
assert.deepEqual(last(s).params, { profile_username: "client-a" });

// --- ChatGPT runs the same calls --------------------------------------------------------
r = await gpt.call("manage_x_ads", { action: "boost", params: boost });
assert.ok(!r.isError, JSON.stringify(r.content));
assert.equal(last(gpt).url, `${X}/boost`);
gpt.calls.length = 0;
r = await gpt.call("manage_x_ads", { action: "delete_campaign", campaign_id: "c1" });
assert.ok(r.isError, "ChatGPT: a delete without confirm: true is refused");
assert.equal(gpt.calls.length, 0);
r = await gpt.call("manage_x_ads", { action: "delete_campaign", campaign_id: "c1", confirm: true });
assert.equal(last(gpt).method, "DELETE");

await s.close();
await gpt.close();
console.log(`check-x-ads: ok (${Object.keys(READS).length} reads, ${Object.keys(WRITES).length} writes)`);
