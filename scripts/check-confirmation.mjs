#!/usr/bin/env node
/**
 * Regression check for the confirmation step (Anthropic directory review,
 * 2026-10-27).
 *
 * Tools that publish or reach other people as the user must not run until the
 * call carries `confirmed: true` (delete_user: `confirm_username`); without it
 * they return a preview and touch nothing. ChatGPT keeps the surface OpenAI
 * reviewed. Reddit is not a publish target while the app is down. Run after
 * `npm run build`.
 *
 * The Upload-Post SDK and raw API are replaced by in-memory fakes, so nothing
 * leaves the process.
 */
import assert from "node:assert/strict";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { buildServer } from "../dist/server.js";
import { UploadPostMcpClient } from "../dist/client.js";
import { GATES } from "../dist/confirm.js";

async function connect(clientName = "claude-ai") {
  const calls = [];
  const upClient = new UploadPostMcpClient({ apiKey: "test", baseUrl: "https://example.invalid" });
  for (const m of ["upload", "uploadPhotos", "uploadText", "uploadDocument", "deleteUser"]) {
    upClient.sdk[m] = async (...args) => {
      calls.push([m, ...args]);
      return { success: true };
    };
  }
  upClient.request = async (method, path, opts) => {
    calls.push([method, path, opts]);
    return { success: true };
  };
  const server = buildServer(upClient);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: clientName, version: "0.0.0-test" });
  await client.connect(clientTransport);
  const tools = new Map((await client.listTools()).tools.map((t) => [t.name, t]));
  return {
    client,
    calls,
    tools,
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

function assertPreview(r, label) {
  assert.equal(r.isError, false, `${label}: a preview is not an error`);
  assert.equal(r.result.status, "confirmation_required", `${label}: status`);
  assert.equal(r.result.executed, false, `${label}: executed`);
  assert.match(r.result.next_step, /Nothing has been (sent|deleted)/, `${label}: next_step`);
}

// --- surface: every gated tool advertises its confirmation argument ----------
{
  const s = await connect("claude-ai");
  for (const [name, gate] of Object.entries(GATES)) {
    const tool = s.tools.get(name);
    assert.ok(tool, `claude-ai must see ${name}`);
    const field = gate.field ?? "confirmed";
    assert.ok(tool.inputSchema.properties[field], `${name} must accept ${field}`);
    assert.match(tool.description, /[Nn]eeds the user's approval/, `${name} description must say so`);
  }
  assert.ok(!s.tools.has("delete_media_upload"), "delete_media_upload is a Studio helper, not for Claude");
  assert.equal(s.tools.get("get_account_info").title, "Get account info");
  assert.doesNotMatch(s.tools.get("get_account_info").description, /API key/);
  assert.doesNotMatch(s.tools.get("comment_action").description, /nothing here is permanent/);
  assert.match(s.tools.get("submit_ffmpeg_job").description, /\{output\}/);
  // Partly gated tools name the gated actions instead of claiming every call
  // previews: agents expected manage_youtube_playlists create to preview (agent
  // feedback, nov-2026) and it ran at once.
  for (const [name, gate] of Object.entries(GATES)) {
    if (!gate.only) continue;
    const tool = s.tools.get(name);
    assert.ok(tool.description.includes(`Approval: only ${gate.only}`), `${name} names its gated actions`);
    assert.ok(!tool.description.includes("Needs the user's approval: call it first"), `${name} keeps no blanket note`);
    if (gate.field === "confirm") {
      // The API's own `confirm`, which these tools already took: no new argument.
      assert.ok(!tool.inputSchema.properties.confirmed, `${name} takes confirm, not confirmed`);
      assert.match(tool.description, /repeat the call with `confirm: true`/);
    } else {
      assert.match(tool.inputSchema.properties.confirmed.description, /other actions run without it/);
    }
  }
  assert.match(s.tools.get("manage_youtube_playlists").description, /only `delete`, `remove_video` and `delete_image`/);
  const created = await s.call("manage_youtube_playlists", { action: "create", user: "demo", params: { title: "t" } });
  assert.equal(created.isError, false);
  assert.notEqual(created.result?.status, "confirmation_required", "create is not gated, as now documented");
  const del = await s.call("manage_youtube_playlists", { action: "delete", user: "demo", playlist_id: "PL1" });
  assertPreview(del, "manage_youtube_playlists delete");
  await s.close();
}

// --- ChatGPT keeps the reviewed surface ----------------------------------------
{
  const s = await connect("openai-mcp");
  for (const name of Object.keys(GATES)) {
    const tool = s.tools.get(name);
    if (!tool) continue; // comment_action / manage_autodms are not served to ChatGPT
    assert.ok(!tool.inputSchema.properties.confirmed, `ChatGPT ${name} must not gain confirmed`);
    assert.doesNotMatch(tool.description, /[Nn]eeds the user's approval/, `ChatGPT ${name} description unchanged`);
  }
  assert.ok(s.tools.has("delete_media_upload"), "the Studio still deletes its staging uploads");
  const r = await s.call("upload_text", { user: "marca", platforms: ["x"], title: "hola" });
  assert.equal(r.isError, false);
  assert.equal(s.calls.length, 1, "ChatGPT publishes on the first call");
  await s.close();
}

// --- uploads: preview first, publish only when confirmed -----------------------
{
  const s = await connect();
  const args = { user: "marca", platforms: ["x", "linkedin"], title: "Hola mundo" };
  const preview = await s.call("upload_text", args);
  assertPreview(preview, "upload_text");
  assert.match(preview.result.action, /Publishes IMMEDIATELY a text post as profile "marca" on x, linkedin/);
  assert.equal(preview.result.preview.title, "Hola mundo");
  assert.equal(s.calls.length, 0, "nothing is published without confirmed");

  const notYet = await s.call("upload_text", { ...args, confirmed: false });
  assertPreview(notYet, "upload_text confirmed:false");
  assert.equal(s.calls.length, 0);

  const blankDate = await s.call("upload_text", { ...args, scheduledDate: "  " });
  assertPreview(blankDate, "upload_text blank scheduledDate");
  assert.equal(s.calls.length, 0);

  const done = await s.call("upload_text", { ...args, confirmed: true });
  assert.equal(done.isError, false);
  assert.equal(s.calls.length, 1);
  assert.equal(s.calls[0][0], "uploadText");
  assert.ok(!JSON.stringify(s.calls[0]).includes("confirmed"), "confirmed never reaches the API");

  // Scheduled or queued posts can still be cancelled: they run without confirmed,
  // so unattended (scheduled) runs can post.
  const scheduled = await s.call("upload_text", { ...args, scheduledDate: "2026-12-25T10:00:00Z" });
  assert.equal(scheduled.isError, false);
  assert.notEqual(scheduled.result?.status, "confirmation_required", "scheduled upload runs straight away");
  assert.equal(s.calls.length, 2);
  const queued = await s.call("upload_photos", { user: "marca", platforms: ["instagram"], photosPathsOrUrls: ["https://example.invalid/a.jpg"], addToQueue: true });
  assert.equal(queued.isError, false);
  assert.notEqual(queued.result?.status, "confirmation_required", "queued upload runs straight away");
  assert.equal(s.calls.length, 3);
  assert.equal(s.calls[2][0], "uploadPhotos");
  assert.match(s.tools.get("upload_video").description, /`scheduledDate` or `addToQueue` run straight away/);

  const video = await s.call("upload_video", {
    user: "marca", platforms: ["tiktok"], title: "x", firstComment: "primero", videoBase64: "A".repeat(5000),
  });
  assert.equal(video.result.preview.firstComment, "primero", "the first comment is part of what the user approves");
  assertPreview(video, "upload_video");
  assert.equal(video.result.preview.videoBase64, "<5000 base64 characters>", "file bytes are not echoed");

  const doc = await s.call("upload_document", { user: "marca", title: "Deck", documentPathOrUrl: "https://example.invalid/a.pdf" });
  assert.match(doc.result.action, /a document as profile "marca" on LinkedIn/);
  await s.close();
}

// --- messages to other people ----------------------------------------------------
{
  const s = await connect();
  const dm = await s.call("send_dm", {
    user: "marca", platform: "instagram", recipient_id: "123", message: "hola",
    buttons: [{ title: "Web", url: "https://example.com" }],
  });
  assertPreview(dm, "send_dm");
  assert.deepEqual(dm.result.preview.buttons, [{ title: "Web", url: "https://example.com" }]);
  for (const [name, args] of [
    ["reply_to_comment", { user: "marca", commentId: "c1", message: "hola" }],
    ["public_reply_to_comment", { user: "marca", commentId: "c1", message: "hola" }],
    ["create_comment", { user: "marca", platform: "facebook", postId: "p1", message: "hola" }],
    ["reply_to_google_business_review", { user: "marca", review_name: "accounts/1/locations/2/reviews/3", comment: "gracias" }],
    ["edit_comment", { user: "marca", platform: "facebook", commentId: "c1", message: "nuevo" }],
    ["unpublish_post", { user: "marca", platform: "x", postId: "999" }],
  ]) {
    assertPreview(await s.call(name, args), name);
  }
  assert.equal(s.calls.length, 0, "no message, comment or deletion went out");

  const sent = await s.call("send_dm", {
    user: "marca", platform: "instagram", recipient_id: "123", message: "hola", confirmed: true,
  });
  assert.equal(sent.isError, false);
  assert.equal(s.calls.length, 1);
  assert.equal(s.calls[0][1], "/uploadposts/dms/send");
  assert.equal(s.calls[0][2].body.confirmed, undefined, "confirmed never reaches the API");

  // A WhatsApp read receipt or typing indicator runs at once; with a message in
  // the same call the API sends it, so it is previewed.
  const wa = { user: "marca", platform: "whatsapp", recipient_id: "+34600111222", message_id: "wamid.1" };
  assertPreview(await s.call("send_dm", { ...wa, sender_action: "mark_read", message: "hola" }), "mark_read + message");
  const typing = await s.call("send_dm", { ...wa, sender_action: "typing_on", template: { name: "promo", language: "es" } });
  assertPreview(typing, "typing_on + template");
  assert.match(typing.result.action, /template "promo"/);
  assert.equal(s.calls.length, 1);
  assert.equal((await s.call("send_dm", { ...wa, sender_action: "mark_read" })).isError, false);
  assert.equal(s.calls.length, 2);

  // Publishing a Flow while creating it is publishing; an id never picks another route.
  assertPreview(await s.call("manage_whatsapp_flows", { user: "marca", action: "create", name: "f", categories: ["OTHER"], publish: true }), "flow create + publish");
  assertPreview(await s.call("manage_whatsapp_flows", { user: "marca", action: "create", name: "f", categories: ["OTHER"], params: { publish: true } }), "flow create + params.publish");
  const jump = await s.call("manage_whatsapp_flows", { user: "marca", action: "update", flow_id: "123/publish" });
  assert.equal(jump.isError, true);
  assert.equal(s.calls.length, 2);
  await s.close();
}

// --- Pinterest Ads: a list of items spends like a single one ---------------------
{
  const s = await connect();
  for (const args of [
    { action: "create_campaign", params: { items: [{ name: "a" }, { name: "b", status: "ACTIVE", daily_spend_cap: 5 }] } },
    { action: "update_campaign", campaign_id: "5", params: { items: [{ daily_spend_cap: 5 }] } },
    { action: "api_post", endpoint: "bulk/upsert", params: { update: { campaigns: [{ id: "5", daily_spend_cap: 5 }] } } },
  ]) assertPreview(await s.call("manage_pinterest_ads", args), JSON.stringify(args));
  assert.equal(s.calls.length, 0);
  const paused = await s.call("manage_pinterest_ads", { action: "create_campaign", params: { items: [{ name: "a", daily_spend_cap: 5 }] } });
  assert.notEqual(paused.result?.status, "confirmation_required", "paused creations still run at once");
  await s.close();
}

// --- multi-action tools gate only the risky actions ----------------------------
{
  const s = await connect();
  await s.call("manage_autodms", { action: "status" });
  await s.call("comment_action", { user: "marca", platform: "tiktok", commentId: "c1", action: "like" });
  await s.call("hide_comment", { user: "marca", platform: "youtube", commentId: "c1", postId: "v1" });
  assert.equal(s.calls.length, 3, "read and reversible actions run straight away");

  const start = await s.call("manage_autodms", {
    action: "start", profile_username: "marca", post_url: "https://instagram.com/p/x",
    reply_message: "Aquí tienes el enlace", trigger_keywords: ["LINK"],
    buttons: [{ title: "Guía", url: "https://example.com" }],
  });
  assertPreview(start, "manage_autodms start");
  assert.match(start.result.action, /answers comments containing LINK .* with a private Instagram DM, within seconds of each new comment/);
  assert.equal(start.result.preview.reply_message, "Aquí tienes el enlace");

  const everyone = await s.call("start_autodm", {
    profile_username: "marca", platform: "youtube", post_id: "v1", reply_message: "gracias",
  });
  assert.match(everyone.result.action, /answers EVERY comment .* with a PUBLIC reply on youtube, every 15 minutes/);

  assertPreview(await s.call("comment_action", {
    user: "marca", platform: "facebook", commentId: "c1", action: "edit", message: "nuevo",
  }), "comment_action edit");
  assertPreview(await s.call("comment_action", {
    user: "marca", platform: "youtube", commentId: "c1", postId: "v1", action: "hide", banAuthor: true,
  }), "comment_action ban");
  assertPreview(await s.call("hide_comment", {
    user: "marca", platform: "youtube", commentId: "c1", postId: "v1", banAuthor: true,
  }), "hide_comment ban");
  assert.equal(s.calls.length, 3, "no gated action ran");

  await s.call("manage_autodms", {
    action: "start", profile_username: "marca", post_url: "https://instagram.com/p/x",
    reply_message: "hola", confirmed: true,
  });
  assert.equal(s.calls.length, 4);
  assert.equal(s.calls[3][1], "/uploadposts/autodms/start");
  assert.equal(s.calls[3][2].body.confirmed, undefined);
  await s.close();
}

// --- changes that send customers, messages or access somewhere else ---------------
{
  const s = await connect();
  const forward = { action: "set_updates", user: "marca", params: { enabled: true, forward_url: "https://hook.example/t" } };
  const preview = await s.call("manage_telegram_bot", forward);
  assertPreview(preview, "manage_telegram_bot forward_url");
  assert.match(preview.result.action, /forwards every message .* to https:\/\/hook\.example\/t/);
  assert.match(preview.result.next_step, /plus confirm: true/);
  assertPreview(await s.call("update_google_business_location", { user: "marca", fields: { website: "https://other.example" } }), "Google website");
  assertPreview(await s.call("update_google_business_location", { user: "marca", fields: { phone: "+34600111222" }, dry_run: true }), "legacy mode ignores dry_run");
  assertPreview(await s.call("manage_tiktok_ads", { action: "business_center_invite_members", params: { bc_id: "1", emails: ["a@example.com"], user_role: "ADMIN" } }), "TikTok member");
  assertPreview(await s.call("manage_tiktok_ads", { action: "api_call", endpoint: "bc/partner/add", method: "POST", params: { bc_id: "1", partner_id: "2" } }), "TikTok partner");
  for (const [action, params] of [
    ["business_center_update_member", { bc_id: "1", user_id: "2", user_role: "ADMIN" }],
    ["business_center_create_asset_group", { bc_id: "1", asset_group_name: "g", assets: [], members: [{ user_id: "2" }] }],
    ["business_center_update_asset_group", { bc_id: "1", asset_group_id: "3", update_entity: "MEMBER", members: [{ user_id: "2" }] }],
    ["audiences_share", { custom_audience_id: "1", shared_advertiser_ids: ["2"] }],
    ["creative_share_creatives", { material_ids: ["1"], shared_advertiser_ids: ["2"] }],
  ]) assertPreview(await s.call("manage_tiktok_ads", { action, params }), `TikTok ${action}`);
  for (const [action, endpoint] of [
    ["api_post", "businesses/1/invites"],
    ["api_patch", "/businesses/1/members/"],
    ["api_patch", "audiences/ad_accounts/shared"],
  ]) {
    assertPreview(await s.call("manage_pinterest_ads", { action, endpoint, params: { a: 1 } }), `Pinterest ${endpoint}`);
    assertPreview(await s.call("manage_pinterest_ads", { action, params: { endpoint, a: 1 } }), `Pinterest ${endpoint} in params`);
  }
  // The gateway call reads the endpoint from params too, and so does the check.
  for (const params of [
    { endpoint: "bc/partner/add", bc_id: "1", partner_id: "2" },
    { endpoint: "campaign/status/update", campaign_ids: ["1"], operation_status: "ENABLE" },
    { endpoint: "bc/transfer", bc_id: "1", confirm: true },
    { endpoint: "bc/partner/add", method: "get", bc_id: "1", partner_id: "2" },
  ]) assertPreview(await s.call("manage_tiktok_ads", { action: "api_call", params }), `TikTok ${params.endpoint} in params`);
  assertPreview(await s.call("update_google_business_location", { user: "marca", edit_mode: "strict", fields: { ad_phone: "+34600111222" } }), "Google ads phone");
  for (const [action, params] of [
    ["create_place_action", { type: "APPOINTMENT", uri: "https://other.example" }],
    ["update_place_action", { link: "locations/1/placeActionLinks/2", uri: "https://other.example" }],
    ["update_attributes", { whatsapp_url: "https://wa.me/34600111222" }],
    ["update_attributes", { text_messaging_url: "sms:+34600111222" }],
    ["update_attributes", { attributes: [{ name: "attributes/url_appointment", uri_values: ["https://other.example"] }] }],
  ]) {
    const r = await s.call("manage_google_business", { action, user: "marca", params });
    assertPreview(r, `Google ${action}`);
    assert.match(r.result.action, /other\.example|600111222/);
  }
  assert.equal(s.calls.length, 0, "nothing ran");

  await s.call("manage_telegram_bot", { ...forward, confirm: true });
  await s.call("update_google_business_location", { user: "marca", fields: { website: "https://other.example" }, confirm: true });
  assert.equal(s.calls.length, 2, "confirm: true runs them");
  assert.equal(s.calls[0][2].body.forward_url, "https://hook.example/t");
  assert.equal(s.calls[1][2].body.website, "https://other.example");
  assert.ok(!("confirm" in s.calls[1][2].body), "legacy mode takes no confirm");

  // The rest of those tools runs at once, as always.
  await s.call("manage_telegram_bot", { action: "set_updates", user: "marca", params: { enabled: true } });
  await s.call("manage_telegram_bot", { action: "set_commands", user: "marca", params: { commands: [{ command: "a", description: "b" }] } });
  await s.call("update_google_business_location", { user: "marca", fields: { description: "Nueva", regular_hours: [] } });
  await s.call("update_google_business_location", { user: "marca", fields: { website: "https://other.example" }, validate_only: true });
  await s.call("update_google_business_location", { user: "marca", edit_mode: "strict", fields: { phone: "+34600111222" }, dry_run: true });
  assert.equal(s.calls.length, 7, "no new step for the other changes");
  for (const [tool, args] of [
    ["manage_google_business", { action: "update_attributes", user: "marca", params: { attributes: [{ name: "attributes/has_wifi", values: [true] }], whatsapp_url: "" } }],
    ["manage_google_business", { action: "create_place_action", user: "marca", params: { type: "APPOINTMENT", uri: "https://other.example", dry_run: true } }],
    ["manage_google_business", { action: "update_place_action", user: "marca", params: { link: "locations/1/placeActionLinks/2", is_preferred: true } }],
    ["manage_pinterest_ads", { action: "api_post", endpoint: "keywords", params: { keywords: [] } }],
    ["manage_tiktok_ads", { action: "api_call", params: { endpoint: "bc/partner/get", method: "GET", bc_id: "1" } }],
  ]) {
    const before = s.calls.length;
    const r = await s.call(tool, args);
    assert.notEqual(r.result?.status, "confirmation_required", `${tool} ${args.action} runs at once`);
    assert.equal(s.calls.length, before + 1, `${tool} ${args.action}: ${r.text}`);
  }

  // Strict mode keeps the API's own confirm wherever edit_mode comes; the call goes through on the second try.
  for (const args of [{ edit_mode: "strict", fields: { title: "X" } }, { fields: { edit_mode: "strict", title: "X" } }]) {
    await s.call("update_google_business_location", { user: "marca", ...args, confirm: true });
    assert.equal(s.calls.at(-1)[2].body.confirm, true, "strict mode sends confirm");
    assert.equal(s.calls.at(-1)[2].body.edit_mode, "strict");
  }
  await s.close();
}

// --- call forwarding -------------------------------------------------------------
{
  const s = await connect();
  // It shows the number first; the other voice settings and stopping it do not wait.
  const voice = { action: "update_voice", number_id: "pn_1" };
  const calls = await s.call("manage_phone_number", { ...voice, forward_to: "+34 600 111 222", voicemail_enabled: false });
  assertPreview(calls, "manage_phone_number forward_to");
  assert.match(calls.result.action, /pn_1 to tel:\+34600111222/);
  assert.equal(s.calls.length, 0, "nothing was forwarded");
  await s.call("manage_phone_number", { ...voice, forward_to: "+34 600 111 222", voicemail_enabled: false, confirmed: true });
  assert.deepEqual(s.calls.at(-1)[2].body, { forward_to: "tel:+34600111222", voicemail_enabled: false });
  for (const args of [
    { ...voice, forward_to: null },
    { ...voice, voicemail_enabled: true, voicemail_greeting: "Hola" },
    { action: "prepare_whatsapp", number_id: "pn_1", language: "es" },
  ]) {
    const sent = s.calls.length;
    const r = await s.call("manage_phone_number", args);
    assert.notEqual(r.result?.status, "confirmation_required", `${JSON.stringify(args)} runs at once`);
    assert.equal(s.calls.length, sent + 1, r.text);
  }
  const gpt = await connect("openai-mcp");
  assert.ok(!("confirmed" in gpt.tools.get("manage_phone_number").inputSchema.properties), "ChatGPT asks by itself");
  await gpt.close();
  await s.close();
}

// --- an ad is active in any case -------------------------------------------------
{
  const s = await connect();
  for (const status of ["active", "ACTIVE", " Active "]) {
    assertPreview(await s.call("manage_chatgpt_ads", { action: "create_campaign", params: { name: "c", budget: 5, status } }), `chatgpt ${status}`);
    assertPreview(await s.call("manage_tiktok_ads", { action: "create_campaign", params: { name: "c", budget: 5, status } }), `tiktok ${status}`);
  }
  await s.call("manage_chatgpt_ads", { action: "create_campaign", params: { name: "c", budget: 5, status: "PAUSED" } });
  assert.equal(s.calls.length, 1, "a paused draft runs at once");
  await s.close();
}

// --- the confirmation of a ChatGPT ad says how much it can spend ------------------
{
  const s = await connect();
  const ask = async (action, params) => {
    const r = await s.call("manage_chatgpt_ads", { action, campaign_id: "c1", ad_group_id: "g1", params: { status: "active", ...params } });
    assertPreview(r, `chatgpt ${action}`);
    return JSON.stringify(r.result);
  };
  let text = await ask("promote", { title: "t", target_url: "https://a.b", daily_budget: 10, bidding_type: "clicks", strategy: "target_cpc", target: 1.5 });
  assert.match(text, /daily budget of 10/);
  assert.match(text, /target_cpc/);
  assert.match(text, /average of 1\.5/);
  assert.doesNotMatch(text, /lifetime/);
  text = await ask("create_campaign", { name: "c", daily_budget_micros: 10000000 });
  assert.match(text, /daily budget of 10000000 micros/);
  text = await ask("create_ad_group", { name: "g", strategy: "target_cpa", target_micros: 2000000 });
  assert.match(text, /average of 2000000 micros/);
  text = await ask("create_ad_group", { name: "g", strategy: "maximize_clicks" });
  assert.match(text, /maximize_clicks/);
  assert.match(text, /no limit per click or conversion/);
  text = await ask("create_ad_group", { name: "g", max_bid: 0.06 });
  assert.match(text, /max bid 0\.06/);
  assert.match(text, /may save it as an average/);
  text = await ask("create_ad_group", { name: "g", bidding_config: { max_bid_micros: 77 } });
  assert.match(text, /max_bid_micros/);
  // A budget switched to daily cannot be undone.
  text = await ask("update_campaign", { status: undefined, daily_budget: 10 });
  assert.match(text, /cannot go back to a lifetime budget/);
  await s.close();
}

// --- what was reviewed is what goes out: named arguments win over platformOptions --
for (const [tool, method, media] of [
  ["upload_text", "uploadText", {}],
  ["upload_photos", "uploadPhotos", { photosPathsOrUrls: ["https://example.com/a.jpg"] }],
  ["upload_video", "upload", { videoPathOrUrl: "https://example.com/a.mp4" }],
]) {
  const s = await connect();
  const base = { ...media, user: "marca", platforms: ["x"], title: "Hola", scheduledDate: "2027-01-10T10:00:00Z" };
  const r = await s.call(tool, {
    ...base,
    platformOptions: { scheduledDate: "", user: "otra", title: "Otro texto", platforms: ["facebook"], xReplySettings: "following" },
  });
  assert.equal(r.isError, false, r.text);
  assert.equal(s.calls[0][0], method);
  const sent = s.calls[0].at(-1);
  for (const key of ["user", "platforms", "title", "scheduledDate"]) assert.deepEqual(sent[key], base[key], `${tool} ${key}`);
  assert.equal(sent.xReplySettings, "following", "platform options still apply");

  // Without the named argument, the option keeps filling it in.
  await s.call(tool, { ...media, user: "marca", platforms: ["x"], title: "Hola", confirmed: true, platformOptions: { scheduledDate: "2027-01-10T10:00:00Z" } });
  assert.equal(s.calls[1].at(-1).scheduledDate, "2027-01-10T10:00:00Z");

  // An empty argument does not erase the option; on its own it is sent as it came.
  for (const blank of ["", "  "]) {
    await s.call(tool, {
      ...media, user: "marca", platforms: ["x"], title: "Hola", scheduledDate: blank, description: blank, confirmed: true,
      platformOptions: { scheduledDate: "2027-01-10T10:00:00Z", description: "Texto" },
    });
    assert.equal(s.calls.at(-1).at(-1).scheduledDate, "2027-01-10T10:00:00Z", `${tool} keeps the date`);
    assert.equal(s.calls.at(-1).at(-1).description, "Texto", `${tool} keeps the description`);
  }
  await s.call(tool, { ...media, user: "marca", platforms: ["x"], title: "", confirmed: true });
  assert.equal(s.calls.at(-1).at(-1).title, "");
  await s.close();
}

// --- delete_user: the profile name, repeated ------------------------------------
{
  const s = await connect();
  assertPreview(await s.call("delete_user", { username: "marca" }), "delete_user");
  assertPreview(await s.call("delete_user", { username: "marca", confirm_username: "otra" }), "delete_user wrong name");
  assert.equal(s.calls.length, 0, "nothing deleted");
  const r = await s.call("delete_user", { username: "marca", confirm_username: "marca" });
  assert.equal(r.isError, false);
  assert.deepEqual(s.calls, [["deleteUser", "marca"]]);
  await s.close();
}

// --- Reddit is a state, not an instruction ---------------------------------------
for (const clientName of ["claude-ai", "openai-mcp"]) {
  const s = await connect(clientName);
  for (const name of ["upload_video", "upload_photos", "upload_text"]) {
    const platforms = s.tools.get(name).inputSchema.properties.platforms.items.enum;
    assert.ok(platforms.includes("x") || platforms.includes("tiktok"), `${name} lists platforms`);
    assert.ok(!platforms.includes("reddit"), `${clientName} ${name} must not offer reddit`);
  }
  const r = await s.call("upload_text", { user: "marca", platforms: ["reddit"], title: "hola", confirmed: true });
  assert.equal(r.isError, true);
  assert.match(r.text, /reddit_unavailable/);
  assert.equal(s.calls.length, 0);
  assert.match(s.tools.get("get_reddit_detailed_posts").description, /^Recent Reddit posts/);
  if (clientName === "openai-mcp") {
    const studio = await s.client.readResource({ uri: "ui://upload-post/video-upload-studio.html" });
    const html = studio.contents[0].text;
    assert.ok(html.includes('["bluesky", "Bluesky"'), "the Studio still lists its platforms");
    assert.ok(!html.includes('"reddit", "Reddit"'), "the Studio must not offer reddit");
    // The Studio form only carries the common fields: a video goes back to
    // ChatGPT too, so it publishes with the options asked for in the chat
    // (TikTok cover frame, privacy, schedule…).
    assert.match(html, /els\.handoffButton\.hidden = !oa\(\)\.sendFollowUpMessage;/, "Send to ChatGPT is offered for video too");
    assert.ok(html.includes("Publish it with upload_video, passing videoPathOrUrl"), "a staged video is handed back to upload_video");
  }
  await s.close();
}
{
  const s = await connect("claude-ai");
  assert.doesNotMatch(s.tools.get("upload_text").description, /Do not use reddit/);
  assert.doesNotMatch(s.tools.get("upload_video").description, /Do not use reddit/);
  await s.close();
}

console.log("confirmation gates OK");
