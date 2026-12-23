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
 *     API's confirm: true, in ChatGPT too; paused creates and pausing run at once;
 *   - the descriptions keep the rules X enforces.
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
  const upClient = new UploadPostMcpClient({ apiKey: "test", baseUrl: "https://example.invalid/api" });
  upClient.http.request = async (cfg) => {
    calls.push(cfg);
    return { status: 200, data: { success: true } };
  };
  const server = buildServer(upClient);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name, version: "0.0.0-test" });
  await client.connect(clientTransport);
  const tools = new Map((await client.listTools()).tools.map((t) => [t.name, t]));
  return {
    calls,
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
  create_audience: "POST /audiences",
  update_audience_users: "POST /audiences/au1/users",
  delete_audience: "DELETE /audiences/au1",
};
/** Ids each action sends besides the ones in its path. */
const SENT_IDS = {
  line_items: ["campaign_id"],
  targeting: ["line_item_id"],
  promoted_posts: ["line_item_id"],
  connect_account: ["account_id", "grant_id"],
  create_line_item: ["campaign_id"],
  add_targeting: ["line_item_id"],
  promote_posts: ["line_item_id"],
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
]) assert.match(manageText, rule, `manage_x_ads says: ${why}`);
const readText = s.tools.get("x_ads_read").description;
assert.match(readText, /Search with params q in English/, "x_ads_read says: search in English");
assert.match(readText, /for a country always send location_type COUNTRIES/, "x_ads_read says: countries need location_type");

// --- Every action reaches its route, with the account in the header -----------------
for (const [tool, actions] of [["x_ads_read", READS], ["manage_x_ads", WRITES]]) {
  for (const [action, expected] of Object.entries(actions)) {
    const args = { action, account_id: "18ce54abc1d", params: { name: "n" } };
    // Every id at once: only the ones the action reads may reach the API.
    for (const [id, value] of Object.entries(IDS)) if (id in s.tools.get(tool).inputSchema.properties) args[id] = value;
    if (action === "connect_account") args.params.grant_id = "g_1";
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
for (const args of [{ action: "campaign" }, { action: "targeting" }, { action: "targeting_options" }, { action: "grant_accounts" }]) {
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
for (const kind of ["campaign", "line_item", "targeting", "promoted_post", "audience"]) {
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
