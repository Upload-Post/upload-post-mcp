#!/usr/bin/env node
/**
 * Regression check for the Pinterest Ads tools (pinterest_ads_read, manage_pinterest_ads):
 *   - ChatGPT sees them, like every other client;
 *   - each action hits the documented route with the API's field names, and the
 *     ad account choice goes in the X-Ads-Account-Id header, never in the URL;
 *   - the gateway keeps Pinterest's paths (slashes included) and bodies (lists too);
 *   - what can spend money or cannot be undone (resume, archive, disconnect,
 *     budget and bid changes, ACTIVE creates, gateway deletes) is behind the
 *     confirmation step; gateway deletes also need the API's confirm: true;
 *     pausing, renaming and paused creates run at once.
 * The HTTP layer is replaced by an in-memory fake. Run after `npm run build`.
 */
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { buildServer } from "../dist/server.js";
import { UploadPostMcpClient } from "../dist/client.js";

const P = "/uploadposts/ads/pinterest";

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
const account = (cfg) => cfg.headers?.["X-Ads-Account-Id"];

// --- ChatGPT sees the same tools ------------------------------------------------
{
  const s = await connect("openai-mcp");
  for (const name of ["pinterest_ads_read", "manage_pinterest_ads"]) assert.ok(s.tools.has(name), `ChatGPT sees ${name}`);
  // OpenAI's scanner refuses operations that are not exposed one by one: ChatGPT
  // gets every named action, without the gateway (and its endpoint / confirm).
  const read = s.tools.get("pinterest_ads_read");
  const manage = s.tools.get("manage_pinterest_ads");
  assert.deepEqual(read.inputSchema.properties.action.enum, ["accounts", "account", "grant_ad_accounts", "campaigns", "ad_groups", "ads", "insights", "pins"]);
  const manageActions = manage.inputSchema.properties.action.enum;
  for (const a of ["api_post", "api_patch", "api_delete"]) assert.ok(!manageActions.includes(a), `ChatGPT's manage_pinterest_ads has no ${a}`);
  for (const kind of ["campaign", "ad_group", "ad"]) {
    for (const verb of ["create", "update", "pause", "resume", "archive"]) assert.ok(manageActions.includes(`${verb}_${kind}`), `ChatGPT keeps ${verb}_${kind}`);
  }
  for (const a of ["connect", "connect_account", "disconnect"]) assert.ok(manageActions.includes(a), `ChatGPT keeps ${a}`);
  assert.ok(!("endpoint" in read.inputSchema.properties) && !("endpoint" in manage.inputSchema.properties), "ChatGPT: no endpoint");
  assert.ok(!("confirm" in manage.inputSchema.properties), "ChatGPT: no confirm (only api_delete read it)");
  for (const tool of [read, manage]) {
    assert.doesNotMatch(tool.description, /api_get|api_post|api_patch|api_delete|operations:|any GET|any other|endpoint/, `ChatGPT's ${tool.name}: no gateway in the description`);
  }
  assert.equal(read.annotations.readOnlyHint, true);
  assert.equal(manage.annotations.destructiveHint, true);
  let r = await s.call("pinterest_ads_read", { action: "api_get", endpoint: "audiences" });
  assert.ok(r.isError, "ChatGPT: api_get is refused");
  r = await s.call("manage_pinterest_ads", { action: "api_delete", endpoint: "audiences/1", confirm: true });
  assert.ok(r.isError, "ChatGPT: api_delete is refused");
  assert.equal(s.calls.length, 0, "ChatGPT: a refused gateway call reaches nothing");
  r = await s.call("pinterest_ads_read", { action: "campaigns", ad_account_id: "549755885175", endpoint: "audiences" });
  assert.ok(!r.isError, JSON.stringify(r.content));
  assert.equal(s.calls.at(-1).url, `${P}/campaigns`, "ChatGPT: named reads still run");
  assert.deepEqual(s.calls.at(-1).params, {}, "ChatGPT: a stray endpoint is dropped");
  r = await s.call("manage_pinterest_ads", { action: "pause_campaign", campaign_id: "c1" });
  assert.ok(!r.isError, JSON.stringify(r.content));
  assert.equal(s.calls.at(-1).url, `${P}/campaigns/c1/pause`);
  await s.close();
}

const s = await connect("claude-ai");
const read = s.tools.get("pinterest_ads_read");
const manage = s.tools.get("manage_pinterest_ads");
assert.ok(read && manage, "claude-ai sees both Pinterest Ads tools");
assert.equal(read.annotations.readOnlyHint, true);
assert.equal(manage.annotations.destructiveHint, true);
assert.match(manage.description, /spend the user's money/);
assert.match(manage.description, /created PAUSED/);
assert.match(manage.description, /Upload-Post never does/);
assert.match(manage.description, /publishing connection is not changed/);
for (const tool of [read, manage]) {
  assert.doesNotMatch(tool.description, /https?:\/\//, `${tool.name}: no URLs in the description`);
  assert.doesNotMatch(tool.description, /Not generally available|linkedin/i, `${tool.name}: nothing that is not offered`);
}

// --- Reads ----------------------------------------------------------------------
s.calls.length = 0;
let r = await s.call("pinterest_ads_read", { action: "campaigns", ad_account_id: "549755885175", params: { entity_statuses: ["ACTIVE", "PAUSED"], page_size: 50 } });
assert.ok(!r.isError, JSON.stringify(r.content));
assert.equal(last(s).method, "GET");
assert.equal(last(s).url, `${P}/campaigns`);
assert.equal(account(last(s)), "549755885175", "the account goes in the header");
assert.deepEqual(last(s).params, { entity_statuses: "ACTIVE,PAUSED", page_size: 50 }, "never the account id in the URL");

r = await s.call("pinterest_ads_read", { action: "insights", profile_username: "my-profile", params: { level: "campaign", ids: ["1", "2"], granularity: "TOTAL" } });
assert.equal(last(s).url, `${P}/insights`);
assert.equal(account(last(s)), undefined);
assert.deepEqual(last(s).params, { profile_username: "my-profile", level: "campaign", ids: "1,2", granularity: "TOTAL" });

r = await s.call("pinterest_ads_read", { action: "api_get", endpoint: "resources/targeting/GEO" });
assert.equal(last(s).url, `${P}/api/resources/targeting/GEO`, "the gateway keeps Pinterest's slashes");

r = await s.call("pinterest_ads_read", { action: "grant_ad_accounts", grant_id: "g_1" });
assert.equal(last(s).url, `${P}/grants/g_1/ad-accounts`);

r = await s.call("pinterest_ads_read", { action: "api_get" });
assert.ok(r.isError, "api_get needs endpoint");

// --- Creates: paused unless asked -----------------------------------------------
s.calls.length = 0;
const campaign = { name: "Spring sale", objective_type: "AWARENESS", daily_spend_cap: 25000000 };
r = await s.call("manage_pinterest_ads", { action: "create_campaign", ad_account_id: "549755885175", ad_id: "stray", params: campaign });
assert.ok(!isPreview(r) && !r.isError, "a paused create spends nothing: no confirmation");
assert.equal(last(s).method, "POST");
assert.equal(last(s).url, `${P}/campaigns`);
assert.equal(account(last(s)), "549755885175");
assert.deepEqual(last(s).data, campaign, "only Pinterest's fields (no stray ids, no account in the body)");

r = await s.call("manage_pinterest_ads", { action: "create_ad_group", campaign_id: "c1", params: { name: "ES", billable_event: "IMPRESSION" } });
assert.ok(!isPreview(r));
assert.equal(last(s).url, `${P}/ad-groups`);
assert.deepEqual(last(s).data, { name: "ES", billable_event: "IMPRESSION", campaign_id: "c1" });

r = await s.call("manage_pinterest_ads", { action: "create_ad", ad_group_id: "g1", params: { creative_type: "REGULAR", pin_id: "813" } });
assert.deepEqual(last(s).data, { creative_type: "REGULAR", pin_id: "813", ad_group_id: "g1" });

s.calls.length = 0;
r = await s.call("manage_pinterest_ads", { action: "create_campaign", params: { ...campaign, status: "ACTIVE" } });
assert.ok(isPreview(r), "an ACTIVE create can spend money");
assert.match(r.structuredContent.result.action, /ACTIVE Pinterest campaign.*Pinterest charges/);
assert.equal(s.calls.length, 0, "nothing sent before confirmation");

// --- Status and edits -----------------------------------------------------------
r = await s.call("manage_pinterest_ads", { action: "pause_campaign", campaign_id: "c1", ad_account_id: "549755885175" });
assert.ok(!isPreview(r) && !r.isError, "pausing stops spending: no confirmation");
assert.equal(last(s).url, `${P}/campaigns/c1/pause`);
assert.equal(account(last(s)), "549755885175");

s.calls.length = 0;
r = await s.call("manage_pinterest_ads", { action: "resume_ad_group", ad_group_id: "g1" });
assert.ok(isPreview(r), "resume needs confirmation");
assert.match(r.structuredContent.result.action, /start spending/);
assert.equal(s.calls.length, 0);
r = await s.call("manage_pinterest_ads", { action: "resume_ad_group", ad_group_id: "g1", confirmed: true });
assert.equal(last(s).url, `${P}/ad-groups/g1/resume`);

r = await s.call("manage_pinterest_ads", { action: "archive_ad", ad_id: "a1" });
assert.ok(isPreview(r), "archiving cannot be undone");
assert.match(r.structuredContent.result.action, /cannot be undone/);

r = await s.call("manage_pinterest_ads", { action: "update_ad_group", ad_group_id: "g1", params: { bid_in_micro_currency: 2000000 } });
assert.ok(isPreview(r), "a bid change needs confirmation");
r = await s.call("manage_pinterest_ads", { action: "update_campaign", campaign_id: "c1", params: { name: "New name" } });
assert.ok(!isPreview(r), "renaming spends nothing");
assert.equal(last(s).method, "PATCH");
assert.equal(last(s).url, `${P}/campaigns/c1`);
assert.deepEqual(last(s).data, { name: "New name" });

// --- Gateway writes -------------------------------------------------------------
r = await s.call("manage_pinterest_ads", { action: "api_post", endpoint: "keywords", params: { parent_id: "g1", keywords: [{ value: "linen", match_type: "PHRASE" }] } });
assert.ok(!isPreview(r));
assert.equal(last(s).url, `${P}/api/keywords`);
assert.deepEqual(last(s).data, { parent_id: "g1", keywords: [{ value: "linen", match_type: "PHRASE" }] });

const list = [{ ad_account_id: "549755885175", name: "Sale", objective_type: "AWARENESS" }];
r = await s.call("manage_pinterest_ads", { action: "api_post", endpoint: "campaigns", params: { body: list } });
assert.deepEqual(last(s).data, list, "a list body goes as a list");

s.calls.length = 0;
r = await s.call("manage_pinterest_ads", { action: "api_patch", endpoint: "campaigns", params: { body: [{ id: "c1", status: "ACTIVE" }] } });
assert.ok(isPreview(r), "activating through the gateway needs confirmation");
assert.equal(s.calls.length, 0);

r = await s.call("manage_pinterest_ads", { action: "api_delete", endpoint: "customer_lists/7", confirmed: true });
assert.ok(r.isError, "a gateway delete also needs the API's confirm: true");
assert.equal(s.calls.length, 0);
r = await s.call("manage_pinterest_ads", { action: "api_delete", endpoint: "customer_lists/7", confirm: true, confirmed: true });
assert.equal(last(s).method, "DELETE");
assert.equal(last(s).url, `${P}/api/customer_lists/7`);
assert.equal(last(s).params.confirm, true);

// --- Connection -----------------------------------------------------------------
r = await s.call("manage_pinterest_ads", { action: "connect", profile_username: "my-profile" });
assert.ok(!isPreview(r), "the authorization link spends nothing");
assert.equal(last(s).url, `${P}/connect`);

r = await s.call("manage_pinterest_ads", { action: "connect_account", ad_account_id: "549755885176", params: { grant_id: "g_1" } });
assert.ok(!isPreview(r));
assert.equal(last(s).url, `${P}/accounts`);
assert.equal(account(last(s)), undefined, "here the id names the account to add");
assert.deepEqual(last(s).data, { grant_id: "g_1", ad_account_id: "549755885176" });

s.calls.length = 0;
r = await s.call("manage_pinterest_ads", { action: "disconnect", ad_account_id: "549755885175", profile_username: "my-profile" });
assert.ok(isPreview(r), "disconnecting needs confirmation");
assert.match(r.structuredContent.result.action, /Unlinks Pinterest ad account 549755885175 from profile "my-profile"/);
r = await s.call("manage_pinterest_ads", { action: "disconnect", ad_account_id: "549755885175", profile_username: "my-profile", confirmed: true });
assert.equal(last(s).method, "DELETE");
assert.equal(last(s).url, `${P}/accounts/549755885175`);
assert.deepEqual(last(s).params, { profile_username: "my-profile" });

await s.close();
console.log("check-pinterest-ads: ok");
