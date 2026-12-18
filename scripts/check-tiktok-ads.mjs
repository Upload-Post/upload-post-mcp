#!/usr/bin/env node
/**
 * Regression check for the TikTok Ads tools (tiktok_ads_read, manage_tiktok_ads):
 *   - ChatGPT sees them, like every other client;
 *   - each action hits the documented route with the API's field names, and the
 *     ad account choice goes in the query string;
 *   - everything is created paused unless the user asks for active, and a boost
 *     also pauses its ad group and ad;
 *   - what can spend money or cannot be undone (resume, delete, disconnect,
 *     budget changes, active creates) is behind the confirmation step; deletes
 *     also need the API's confirm: true; pausing and paused drafts run at once;
 *   - the Spark authorization of the profile's own post is not offered;
 *   - the gateway (capabilities, api_operations, api_get, api_call) sends
 *     TikTok's own paths and fields, and api_call asks for confirmation only
 *     when it can spend money or cannot be undone;
 *   - the routes of every area are actions <area>_<verb>_<object> (reads in
 *     tiktok_ads_read, writes in manage_tiktok_ads), describe_actions answers
 *     them locally, and money and irreversible actions follow the API's lists.
 * The HTTP layer is replaced by an in-memory fake. Run after `npm run build`.
 */
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { buildServer } from "../dist/server.js";
import { UploadPostMcpClient } from "../dist/client.js";

const T = "/uploadposts/ads/tiktok";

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

// --- ChatGPT sees the same tools ------------------------------------------------
{
  const s = await connect("openai-mcp");
  for (const name of ["tiktok_ads_read", "manage_tiktok_ads"]) assert.ok(s.tools.has(name), `ChatGPT sees ${name}`);
  // OpenAI's scanner refuses operations that are not exposed one by one: ChatGPT
  // gets only the hand-written actions, each documented in the description; no
  // gateway, no generated area actions, no describe_actions.
  const read = s.tools.get("tiktok_ads_read");
  const manage = s.tools.get("manage_tiktok_ads");
  const readActions = read.inputSchema.properties.action.enum;
  const manageActions = manage.inputSchema.properties.action.enum;
  for (const a of ["api_operations", "api_get"]) assert.ok(!readActions.includes(a), `ChatGPT's tiktok_ads_read has no ${a}`);
  assert.ok(!manageActions.includes("api_call"), "ChatGPT's manage_tiktok_ads has no api_call");
  for (const p of ["endpoint", "method"]) {
    assert.ok(!(p in read.inputSchema.properties) && !(p in manage.inputSchema.properties), `ChatGPT's TikTok Ads tools take no ${p}`);
  }
  assert.deepEqual(readActions, ["accounts", "account", "identities", "spark_posts", "campaigns", "adgroups", "ads", "insights", "campaign_insights", "adgroup_insights", "ad_insights", "locations", "interests", "audiences", "pixels", "capabilities"]);
  for (const a of ["boost", "create_campaign", "update_adgroup", "resume_ad", "delete_ad", "create_pixel", "connect", "disconnect", "create_lookalike_audience"]) assert.ok(manageActions.includes(a), `ChatGPT keeps ${a}`);
  assert.equal(manageActions.length, 24, "ChatGPT's manage_tiktok_ads: the 24 hand-written actions");
  assert.ok(!readActions.includes("describe_actions"), "ChatGPT: no describe_actions");
  assert.ok(![...readActions, ...manageActions].some((a) => /^(reporting|measurement|smart_plus|ads_extras|audiences|catalogs|commerce|creative|account|business_center|engagement)_/.test(a)), "ChatGPT: no area actions");
  for (const tool of [read, manage]) {
    assert.doesNotMatch(tool.description, /api_operations|api_get|api_call|any GET|any other|own paths|endpoint|describe_actions|[Aa]rea action|_\*/, `ChatGPT's ${tool.name}: only its own actions in the description`);
    assert.ok(tool.description.length < 3500, `ChatGPT's ${tool.name}: a short description (${tool.description.length})`);
  }
  assert.equal(read.annotations.readOnlyHint, true);
  assert.equal(manage.annotations.destructiveHint, true);
  let r = await s.call("tiktok_ads_read", { action: "api_get", endpoint: "campaign/get" });
  assert.ok(r.isError, "ChatGPT: api_get is refused");
  r = await s.call("manage_tiktok_ads", { action: "api_call", endpoint: "campaign/create", params: {} });
  assert.ok(r.isError, "ChatGPT: api_call is refused");
  assert.equal(s.calls.length, 0, "ChatGPT: a refused gateway call reaches nothing");
  r = await s.call("tiktok_ads_read", { action: "describe_actions", params: { area: "reporting" } });
  assert.ok(r.isError, "ChatGPT: describe_actions is refused");
  r = await s.call("tiktok_ads_read", { action: "reporting_get_report_task", params: { task_id: "t1" } });
  assert.ok(r.isError, "ChatGPT: a read area action is refused");
  r = await s.call("manage_tiktok_ads", { action: "smart_plus_create_campaign", params: {} });
  assert.ok(r.isError, "ChatGPT: a write area action is refused");
  assert.equal(s.calls.length, 0, "ChatGPT: refused actions reach nothing");
  r = await s.call("manage_tiktok_ads", { action: "pause_campaign", campaign_id: "c1" });
  assert.ok(!r.isError, JSON.stringify(r.content));
  assert.equal(s.calls.at(-1).url, `${T}/campaigns/c1/pause`, "ChatGPT: the hand-written writes still run");
  r = await s.call("tiktok_ads_read", { action: "campaigns", advertiser_id: "7300", endpoint: "campaign/get" });
  assert.ok(!r.isError, JSON.stringify(r.content));
  assert.equal(s.calls.at(-1).url, `${T}/campaigns`, "ChatGPT: named reads still run");
  assert.deepEqual(s.calls.at(-1).params, { advertiser_id: "7300" }, "ChatGPT: a stray endpoint is dropped");
  await s.close();
}

const s = await connect("claude-ai");
const read = s.tools.get("tiktok_ads_read");
const manage = s.tools.get("manage_tiktok_ads");
assert.ok(read && manage, "claude-ai sees both TikTok Ads tools");
assert.equal(read.annotations.readOnlyHint, true);
assert.equal(manage.annotations.destructiveHint, true);
assert.match(manage.description, /spend the user's money/);
assert.match(manage.description, /created PAUSED/);
assert.match(manage.description, /Upload-Post never does/);
for (const tool of [read, manage]) {
  assert.doesNotMatch(tool.description, /https?:\/\//, `${tool.name}: no URLs in the description`);
  assert.doesNotMatch(tool.description, /authoriz\w*-post|biz\.spark|post_auth_code|Not generally available/, `${tool.name}: nothing that is not offered`);
}
assert.ok(!manage.inputSchema.properties.action.enum.includes("authorize_post"), "no Spark authorization of the own post");

// --- Reads ----------------------------------------------------------------------
s.calls.length = 0;
let r = await s.call("tiktok_ads_read", { action: "spark_posts", profile_username: "my-profile", params: { identity_id: "id-1", count: 20 } });
assert.ok(!r.isError, JSON.stringify(r.content));
assert.equal(last(s).method, "GET");
assert.equal(last(s).url, `${T}/spark/posts`);
assert.deepEqual(last(s).params, { profile_username: "my-profile", identity_id: "id-1", count: 20 });

r = await s.call("tiktok_ads_read", { action: "ads", advertiser_id: "7300", campaign_id: "c1", ad_id: "stray" });
assert.equal(last(s).url, `${T}/ads`);
assert.deepEqual(last(s).params, { advertiser_id: "7300", campaign_id: "c1" }, "a list filters by its parents only");

r = await s.call("tiktok_ads_read", { action: "campaign_insights", campaign_id: "c/1", params: { breakdown: "day", start_date: "2026-11-18" } });
assert.equal(last(s).url, `${T}/campaigns/c%2F1/insights`);
assert.deepEqual(last(s).params, { breakdown: "day", start_date: "2026-11-18" });

r = await s.call("tiktok_ads_read", { action: "ad_insights" });
assert.ok(r.isError, "ad_insights needs ad_id");

// --- Creates: paused by default -------------------------------------------------
s.calls.length = 0;
const boost = {
  identity_id: "5f39abca-0000-4000-8000-000000000001", post_id: "7311111111111111111", goal: "reach",
  budget: { amount: 20, type: "daily" }, targeting: { countries: ["ES"] },
};
r = await s.call("manage_tiktok_ads", { action: "boost", profile_username: "my-profile", params: boost });
assert.ok(!isPreview(r) && !r.isError, "a paused boost spends nothing: no confirmation");
assert.equal(last(s).method, "POST");
assert.equal(last(s).url, `${T}/boost`);
assert.deepEqual(last(s).params, { profile_username: "my-profile" });
assert.deepEqual(last(s).data, { ...boost, status: "paused", pause_all_levels: true }, "boost: campaign, ad group and ad paused");

r = await s.call("manage_tiktok_ads", { action: "boost", params: { ...boost, pause_all_levels: false } });
assert.equal(last(s).data.pause_all_levels, false, "the user can keep only the campaign paused");

s.calls.length = 0;
r = await s.call("manage_tiktok_ads", { action: "boost", params: { ...boost, status: "active" } });
assert.ok(isPreview(r), "an active boost spends money");
assert.match(r.structuredContent.result.action, /STARTS.*7311111111111111111.*TikTok charges/);
assert.equal(s.calls.length, 0, "nothing sent before confirmation");
r = await s.call("manage_tiktok_ads", { action: "boost", params: { ...boost, status: "active" }, confirmed: true });
assert.deepEqual(last(s).data, { ...boost, status: "active" }, "an approved active boost is sent as asked (no pause_all_levels)");

r = await s.call("manage_tiktok_ads", { action: "create_adgroup", campaign_id: "c1", ad_id: "stray", params: { name: "ES", goal: "reach", budget: { amount: 25 }, targeting: { countries: ["ES"] } } });
assert.ok(!isPreview(r));
assert.equal(last(s).url, `${T}/adgroups`);
assert.deepEqual(last(s).data, { name: "ES", goal: "reach", budget: { amount: 25 }, targeting: { countries: ["ES"] }, campaign_id: "c1", status: "paused" });

r = await s.call("manage_tiktok_ads", { action: "create_ad", adgroup_id: "g1", params: { name: "Ad", identity_id: "id-1", post_id: "p1" } });
assert.deepEqual(last(s).data, { name: "Ad", identity_id: "id-1", post_id: "p1", adgroup_id: "g1", status: "paused" });

// --- Status, edits and deletes --------------------------------------------------
s.calls.length = 0;
r = await s.call("manage_tiktok_ads", { action: "pause_campaign", campaign_id: "c1", advertiser_id: "7300" });
assert.ok(!isPreview(r) && !r.isError, "pausing stops spending: no confirmation");
assert.equal(last(s).url, `${T}/campaigns/c1/pause`);
assert.deepEqual(last(s).params, { advertiser_id: "7300" });

s.calls.length = 0;
r = await s.call("manage_tiktok_ads", { action: "resume_campaign", campaign_id: "c1" });
assert.ok(isPreview(r), "resume needs confirmation");
assert.match(r.structuredContent.result.action, /start spending/);
assert.equal(s.calls.length, 0);
r = await s.call("manage_tiktok_ads", { action: "resume_campaign", campaign_id: "c1", confirmed: true });
assert.equal(last(s).url, `${T}/campaigns/c1/resume`);

r = await s.call("manage_tiktok_ads", { action: "update_adgroup", adgroup_id: "g1", params: { budget: 40 } });
assert.ok(isPreview(r), "a budget change needs confirmation");
r = await s.call("manage_tiktok_ads", { action: "update_ad", ad_id: "a1", params: { name: "New name" } });
assert.ok(!isPreview(r), "renaming spends nothing");
assert.equal(last(s).method, "PATCH");
assert.equal(last(s).url, `${T}/ads/a1`);
assert.deepEqual(last(s).data, { name: "New name" });

s.calls.length = 0;
r = await s.call("manage_tiktok_ads", { action: "delete_ad", ad_id: "a1" });
assert.ok(isPreview(r), "delete needs confirmation");
r = await s.call("manage_tiktok_ads", { action: "delete_ad", ad_id: "a1", confirmed: true });
assert.ok(r.isError, "delete also needs the API's confirm: true");
assert.equal(s.calls.length, 0);
r = await s.call("manage_tiktok_ads", { action: "delete_ad", ad_id: "a1", confirm: true, confirmed: true });
assert.equal(last(s).url, `${T}/ads/a1/delete`);
assert.deepEqual(last(s).data, { confirm: true });

r = await s.call("manage_tiktok_ads", { action: "delete_audience", audience_id: "aud1", confirm: true, confirmed: true });
assert.equal(last(s).url, `${T}/audiences/aud1/delete`);

// --- Connection -----------------------------------------------------------------
r = await s.call("manage_tiktok_ads", { action: "connect", profile_username: "my-profile" });
assert.ok(!isPreview(r), "the authorization link spends nothing");
assert.equal(last(s).url, `${T}/connect`);
assert.deepEqual(last(s).params, { profile_username: "my-profile" });

s.calls.length = 0;
r = await s.call("manage_tiktok_ads", { action: "disconnect", advertiser_id: "7300", profile_username: "my-profile" });
assert.ok(isPreview(r), "disconnecting needs confirmation");
assert.match(r.structuredContent.result.action, /Unlinks TikTok ad account 7300 from profile "my-profile"/);
r = await s.call("manage_tiktok_ads", { action: "disconnect", advertiser_id: "7300", profile_username: "my-profile", confirmed: true });
assert.equal(last(s).method, "DELETE");
assert.equal(last(s).url, `${T}/accounts/7300`);
assert.deepEqual(last(s).params, { profile_username: "my-profile" });

// --- Pixels -----------------------------------------------------------------------
r = await s.call("tiktok_ads_read", { action: "pixels", advertiser_id: "7300", ad_id: "a1" });
assert.ok(!r.isError, JSON.stringify(r.content));
assert.equal(last(s).method, "GET");
assert.equal(last(s).url, `${T}/pixels`);
assert.deepEqual(last(s).params, { advertiser_id: "7300" }, "the pixels are the ad account's: no other id is sent");

r = await s.call("manage_tiktok_ads", { action: "create_pixel", params: { name: "acme.example" } });
assert.ok(!isPreview(r) && !r.isError, "a pixel spends nothing: no confirmation");
assert.equal(last(s).url, `${T}/pixels`);
assert.deepEqual(last(s).data, { name: "acme.example" }, "a pixel has no status");

r = await s.call("manage_tiktok_ads", { action: "create_ad", adgroup_id: "g1", params: { name: "Ad", identity_id: "id-1", post_id: "p1", pixel_id: "7400" } });
assert.equal(last(s).data.pixel_id, "7400", "the pixel that tracks an ad goes with it");

r = await s.call("tiktok_ads_read", { action: "insights", params: { level: "ad", ids: "a1", web_events: true } });
assert.equal(last(s).params.web_events, true);

// --- Gateway: any TikTok Marketing API operation --------------------------------
assert.match(read.description, /api_operations/);
assert.match(read.description, /capabilities/);
assert.match(manage.description, /api_call/);
assert.match(manage.description, /created PAUSED \(operation_status DISABLE\)/);
assert.match(manage.description, /money .*confirm: true .*may be unavailable/);
for (const tool of [read, manage]) {
  assert.doesNotMatch(tool.description, /allow-?list|telegram|environment variable|switch(ed)? on/i, `${tool.name}: nothing internal (public repo)`);
}
assert.ok(manage.inputSchema.properties.action.enum.includes("api_call"));
for (const a of ["capabilities", "api_operations", "api_get"]) assert.ok(read.inputSchema.properties.action.enum.includes(a), a);

s.calls.length = 0;
r = await s.call("tiktok_ads_read", { action: "capabilities", advertiser_id: "7300", campaign_id: "stray" });
assert.ok(!r.isError, JSON.stringify(r.content));
assert.equal(last(s).url, `${T}/capabilities`);
assert.deepEqual(last(s).params, { advertiser_id: "7300" });

r = await s.call("tiktok_ads_read", { action: "api_operations", endpoint: "stray", params: { area: "reporting", q: "report" } });
assert.equal(last(s).url, `${T}/api`);
assert.deepEqual(last(s).params, { area: "reporting", q: "report" });

r = await s.call("tiktok_ads_read", {
  action: "api_get", endpoint: "/open_api/v1.3/report/integrated/get/", profile_username: "my-profile",
  params: { report_type: "BASIC", dimensions: ["campaign_id"], filtering: { campaign_ids: ["1"] }, page: 2 },
});
assert.equal(last(s).method, "GET");
assert.equal(last(s).url, `${T}/api/report/integrated/get/`);
assert.deepEqual(last(s).params, {
  profile_username: "my-profile", report_type: "BASIC", dimensions: '["campaign_id"]', filtering: '{"campaign_ids":["1"]}', page: 2,
}, "TikTok reads lists and objects of a GET as JSON");

r = await s.call("tiktok_ads_read", { action: "api_get", endpoint: "campaign/../oauth2" });
assert.ok(r.isError, "no path tricks in the endpoint");
assert.equal(s.calls.length, 3);

s.calls.length = 0;
const create = { campaign_name: "Winter", objective_type: "TRAFFIC", budget_mode: "BUDGET_MODE_DAY", budget: 50, idempotency_key: "w-1" };
r = await s.call("manage_tiktok_ads", { action: "api_call", endpoint: "campaign/create", advertiser_id: "7300", params: create });
assert.ok(!isPreview(r) && !r.isError, "a paused create spends nothing: no confirmation");
assert.equal(last(s).method, "POST");
assert.equal(last(s).url, `${T}/api/campaign/create/`);
assert.deepEqual(last(s).params, { advertiser_id: "7300" });
assert.deepEqual(last(s).data, create, "TikTok's body goes as is (the API makes it DISABLE)");

r = await s.call("manage_tiktok_ads", { action: "api_call", method: "GET", endpoint: "adgroup/get", params: { fields: ["adgroup_id"] } });
assert.ok(!isPreview(r));
assert.equal(last(s).method, "GET");
assert.deepEqual(last(s).params, { fields: '["adgroup_id"]' });

s.calls.length = 0;
const previews = [
  [{ endpoint: "campaign/status/update", params: { campaign_ids: ["1"], operation_status: "ENABLE" } }, /status ENABLE: it can start spending/],
  [{ endpoint: "campaign/status/update", params: { campaign_ids: ["1"], operation_status: "DELETE" } }, /Deletes through TikTok's campaign\/status\/update/],
  [{ endpoint: "dmp/custom_audience/delete", params: { custom_audience_ids: ["1"] } }, /cannot be undone/],
  [{ endpoint: "/bc/transfer/", params: { bc_id: "1", transfer_type: "RECHARGE", cash_amount: 10 } }, /moves or commits money\. TikTok charges/],
  [{ endpoint: "adgroup/budget/update", params: { budget: [{ adgroup_id: "1", budget: 40 }] } }, /Changes budget through/],
  [{ endpoint: "term/confirm", params: { term_type: "LEAD_GEN" } }, /cannot be undone/],
];
for (const [args, text] of previews) {
  r = await s.call("manage_tiktok_ads", { action: "api_call", ...args });
  assert.ok(isPreview(r), `${args.endpoint} needs confirmation`);
  assert.match(r.structuredContent.result.action, text);
}
assert.equal(s.calls.length, 0, "nothing sent before confirmation");

r = await s.call("manage_tiktok_ads", {
  action: "api_call", endpoint: "campaign/status/update", confirm: true, confirmed: true,
  params: { campaign_ids: ["1"], operation_status: "DELETE" },
});
assert.equal(last(s).url, `${T}/api/campaign/status/update/`);
assert.deepEqual(last(s).data, { campaign_ids: ["1"], operation_status: "DELETE", confirm: true }, "the API's confirm goes in the body");

// --- Area actions: every area's routes, typed ------------------------------------
const AREAS = ["reporting", "measurement", "smart_plus", "ads_extras", "audiences", "catalogs", "commerce", "creative", "account", "business_center", "engagement"];
const readActions = read.inputSchema.properties.action.enum;
const manageActions = manage.inputSchema.properties.action.enum;
for (const area of AREAS) {
  assert.ok(readActions.some((a) => a.startsWith(`${area}_`)), `${area}: read actions`);
  assert.ok(manageActions.some((a) => a.startsWith(`${area}_`)), `${area}: write actions`);
}
for (const a of [...readActions, ...manageActions]) assert.match(a, /^[a-z0-9_]+$/, `${a}: snake_case`);
assert.equal(new Set([...readActions, ...manageActions]).size, readActions.length + manageActions.length, "no action in both tools");
assert.ok(readActions.length + manageActions.length > 350, "every area route is an action");
for (const a of manageActions) assert.doesNotMatch(a, /^[a-z_]+_(list|get)_/, `${a}: reads belong to tiktok_ads_read`);
assert.match(read.description, /describe_actions/);
assert.match(read.description, /reconnect_required_for/);
assert.match(manage.description, /reconnect_required_for/);
assert.match(manage.description, /tiktok_ads_budget_locked/);
assert.match(manage.description, /created PAUSED \(operation_status DISABLE\) unless params\.operation_status is ENABLE/);
for (const tool of [read, manage]) {
  assert.doesNotMatch(tool.description, /\bTIKTOK_[A-Z_]+|\b\d{12,}\b/, `${tool.name}: no internal names or account ids`);
}

// describe_actions is answered locally
s.calls.length = 0;
r = await s.call("tiktok_ads_read", { action: "describe_actions" });
assert.ok(!r.isError, JSON.stringify(r.content));
assert.deepEqual(r.structuredContent.result.areas.map((x) => x.area), AREAS);
r = await s.call("tiktok_ads_read", { action: "describe_actions", params: { area: "business_center" } });
assert.ok(r.structuredContent.result.actions.every((x) => x.action.startsWith("business_center_")));
r = await s.call("tiktok_ads_read", { action: "describe_actions", params: { action: "account_transfer_business_center_funds" } });
const transfer = r.structuredContent.result.actions[0];
assert.equal(transfer.tool, "manage_tiktok_ads");
assert.equal(transfer.tiktok_endpoint, "/bc/transfer/");
assert.ok(transfer.required_params.includes("bc_id"));
assert.ok(transfer.flags.some((f) => /moves or commits money/.test(f)));
r = await s.call("tiktok_ads_read", { action: "describe_actions", params: { action: "catalogs_delete" } });
assert.ok(r.structuredContent.result.actions[0].flags.some((f) => /confirm: true/.test(f)));
r = await s.call("tiktok_ads_read", { action: "describe_actions", params: { action: "nope" } });
assert.ok(r.isError, "unknown action");
assert.equal(s.calls.length, 0, "describe_actions calls nothing");

// reads: path ids from params, lists and objects JSON-encoded, the account in the query
r = await s.call("tiktok_ads_read", {
  action: "reporting_get_creative_fatigue", advertiser_id: "7300", adgroup_id: "g1", campaign_id: "stray",
  params: { ad_material_ids: ["m1", "m2"], filtering: { status: "ALL" } },
});
assert.ok(!r.isError, JSON.stringify(r.content));
assert.equal(last(s).method, "GET");
assert.equal(last(s).url, `${T}/reports/creative-fatigue`);
assert.deepEqual(last(s).params, { advertiser_id: "7300", ad_material_ids: '["m1","m2"]', filtering: '{"status":"ALL"}', adgroup_id: "g1" });

r = await s.call("tiktok_ads_read", { action: "catalogs_get_feed", params: { catalog_id: "c1", feed_id: "f/1", bc_id: "b1" } });
assert.equal(last(s).url, `${T}/catalogs/c1/feeds/f%2F1`);
assert.deepEqual(last(s).params, { bc_id: "b1" });
r = await s.call("tiktok_ads_read", { action: "catalogs_get_feed", params: { catalog_id: "c1" } });
assert.ok(r.isError, "a missing path id is refused");

r = await s.call("tiktok_ads_read", { action: "business_center_list_members", profile_username: "my-profile", params: { bc_id: "b1", page: 2 } });
assert.equal(last(s).url, `${T}/business-centers/b1/members`);
assert.deepEqual(last(s).params, { profile_username: "my-profile", page: 2 });

r = await s.call("tiktok_ads_read", { action: "audiences_search_location_targeting", params: { objective_type: "REACH", placements: ["PLACEMENT_TIKTOK"], search_type: "FUZZY_SEARCH", keywords: ["Madrid"] } });
assert.equal(last(s).method, "POST", "a search that only reads is a POST of the read tool");
assert.equal(last(s).url, `${T}/targeting/locations/search`);
assert.deepEqual(last(s).data.keywords, ["Madrid"]);

// writes: paused creates run at once, the API makes them DISABLE
s.calls.length = 0;
const spc = { objective_type: "WEB_CONVERSIONS", campaign_name: "Sales", budget_mode: "BUDGET_MODE_INFINITE" };
r = await s.call("manage_tiktok_ads", { action: "smart_plus_create_campaign", advertiser_id: "7300", params: spc });
assert.ok(!isPreview(r) && !r.isError, "a paused Smart+ create spends nothing");
assert.equal(last(s).url, `${T}/smart-plus/campaigns`);
assert.deepEqual(last(s).params, { advertiser_id: "7300" });
assert.deepEqual(last(s).data, spc, "the body goes as is (the API sends operation_status DISABLE)");

r = await s.call("manage_tiktok_ads", { action: "smart_plus_create_campaign", params: { ...spc, advertiser_id: "7300" } });
assert.deepEqual(last(s).params, { advertiser_id: "7300" }, "params.advertiser_id picks the account where TikTok has no such field");
assert.deepEqual(last(s).data, spc);

r = await s.call("manage_tiktok_ads", { action: "smart_plus_pause_campaign", campaign_id: "c1" });
assert.ok(!isPreview(r), "pausing runs at once");
assert.equal(last(s).url, `${T}/smart-plus/campaigns/c1/pause`);

s.calls.length = 0;
r = await s.call("manage_tiktok_ads", { action: "smart_plus_resume_campaign", campaign_id: "c1" });
assert.ok(isPreview(r), "resume can spend");
assert.match(r.structuredContent.result.action, /start spending/);
r = await s.call("manage_tiktok_ads", { action: "ads_extras_update_adgroup_budgets", params: { budget: [{ adgroup_id: "g1", budget: 40 }] } });
assert.ok(isPreview(r), "budget change");
r = await s.call("manage_tiktok_ads", { action: "account_update", params: { bc_id: "b1", advertiser_budgets: [{ advertiser_id: "1", budget: 5 }] } });
assert.ok(isPreview(r), "ad account budgets");
assert.match(r.structuredContent.result.action, /ad account budgets/);
r = await s.call("manage_tiktok_ads", { action: "smart_plus_update_campaign", campaign_id: "c1", params: { operation_status: "ENABLE" } });
assert.ok(isPreview(r), "enabling");
assert.equal(s.calls.length, 0, "nothing sent before confirmation");

// irreversible: confirmation, then the API's confirm
r = await s.call("manage_tiktok_ads", { action: "catalogs_delete", params: { catalog_id: "c1", bc_id: "b1" } });
assert.ok(isPreview(r));
assert.match(r.structuredContent.result.action, /cannot be undone/);
r = await s.call("manage_tiktok_ads", { action: "catalogs_delete", params: { catalog_id: "c1", bc_id: "b1" }, confirmed: true });
assert.ok(r.isError, "needs confirm: true");
assert.equal(s.calls.length, 0);
r = await s.call("manage_tiktok_ads", { action: "catalogs_delete", confirm: true, confirmed: true, params: { catalog_id: "c1", bc_id: "b1" } });
assert.equal(last(s).url, `${T}/catalogs/c1/delete`);
assert.deepEqual(last(s).data, { bc_id: "b1", confirm: true });
for (const action of ["ads_extras_end_split_test", "business_center_unassign_asset", "catalogs_migrate", "account_sign_terms", "commerce_grant_gmv_max_exclusive_authorization", "engagement_transfer_leads_to_business_center"]) {
  r = await s.call("manage_tiktok_ads", { action, params: { split_test_id: "1", bc_id: "b1", catalog_id: "c1" } });
  assert.ok(isPreview(r), `${action} needs confirmation`);
  assert.match(r.structuredContent.result.action, /cannot be undone/, action);
}

// money: confirmation, the API's confirm; the body's advertiser_id is TikTok's target
s.calls.length = 0;
for (const action of ["account_transfer_business_center_funds", "commerce_create_gmv_max_campaign", "commerce_create_gmv_max_session", "ads_extras_promote_split_test", "ads_extras_create_reach_frequency_adgroup", "ads_extras_update_reach_frequency_adgroup", "ads_extras_cancel_reach_frequency_orders", "business_center_create_advertiser", "business_center_disable_advertiser", "business_center_create_billing_group", "business_center_update_billing_group"]) {
  r = await s.call("manage_tiktok_ads", { action, params: { bc_id: "b1", campaign_id: "c1", split_test_id: "1", adgroup_id: "g1", target_advertiser_id: "1", billing_group_id: "1" } });
  assert.ok(isPreview(r), `${action} needs confirmation`);
  assert.match(r.structuredContent.result.action, /moves or commits money\. TikTok charges/, action);
}
assert.equal(s.calls.length, 0);
const funds = { bc_id: "b1", advertiser_id: "7400", transfer_type: "RECHARGE", cash_amount: 10 };
r = await s.call("manage_tiktok_ads", { action: "account_transfer_business_center_funds", advertiser_id: "7300", params: funds, confirmed: true });
assert.ok(r.isError && /confirm: true/.test(r.content[0].text), "money needs the API's confirm too");
assert.match(r.content[0].text, /tiktok_ads_spend_ops_disabled/);
r = await s.call("manage_tiktok_ads", { action: "account_transfer_business_center_funds", advertiser_id: "7300", params: funds, confirm: true, confirmed: true });
assert.equal(last(s).method, "POST");
assert.equal(last(s).url, `${T}/business-centers/b1/transfer`);
assert.deepEqual(last(s).params, { advertiser_id: "7300" }, "the connection's ad account");
assert.deepEqual(last(s).data, { advertiser_id: "7400", transfer_type: "RECHARGE", cash_amount: 10, confirm: true }, "TikTok's target ad account");

// api_call keeps the same money list as the API (GMV Max creates included)
for (const endpoint of ["campaign/gmv_max/create", "campaign/gmv_max/session/create", "business/spark_ad/create"]) {
  r = await s.call("manage_tiktok_ads", { action: "api_call", endpoint, params: {} });
  assert.match(r.structuredContent.result.action, /moves or commits money/, endpoint);
}
for (const endpoint of ["gmv_max/exclusive_authorization/create", "bc/pixel/transfer", "catalog/eventsource/unbind"]) {
  r = await s.call("manage_tiktok_ads", { action: "api_call", endpoint, params: {} });
  assert.match(r.structuredContent.result.action, /cannot be undone/, endpoint);
}

// An answer that may be a file: JSON stays JSON, a file comes back described (base64 up to 1 MB).
{
  const { decodeAnswer } = await import("../dist/client.js");
  const { AREA_ROUTES } = await import("../dist/tools/tiktok_ads_routes.js");
  assert.ok(AREA_ROUTES.account_get_business_center_invoice_task.f?.split(",").includes("binary"), "invoice task may answer the xlsx");
  assert.ok(AREA_ROUTES.reporting_download_report_task.f?.split(",").includes("binary"), "report task download may answer the file");
  assert.deepEqual(decodeAnswer(Buffer.from('{"success":true,"data":{"status":"PROCESSING"}}'), "application/json; charset=utf-8"),
    { success: true, data: { status: "PROCESSING" } });
  const xlsx = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
  assert.deepEqual(decodeAnswer(Buffer.from("PK\u0003\u0004"), xlsx),
    { success: true, file: { content_type: xlsx, size_bytes: 4, content_base64: Buffer.from("PK\u0003\u0004").toString("base64") } });
  assert.equal(decodeAnswer(Buffer.from("a,b\n"), "text/csv"), "a,b\n");
  const big = decodeAnswer(Buffer.alloc(1024 * 1024 + 1), "application/zip");
  assert.equal(big.file.content_base64, undefined);
  assert.equal(big.file.size_bytes, 1024 * 1024 + 1);
  assert.deepEqual(decodeAnswer({ already: "parsed" }, "application/json"), { already: "parsed" });
}

await s.close();
console.log("check-tiktok-ads: ok");
