#!/usr/bin/env node
/**
 * Answers that carry what people outside the account wrote (comments, direct
 * messages, SMS, reviews, mentions) start with a line telling the model those
 * texts are data. The rest of the answer is what the API sent, and answers
 * without such texts, and errors, are left alone.
 * The HTTP layer is replaced by an in-memory fake. Run after `npm run build`.
 */
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { buildServer } from "../dist/server.js";
import { UploadPostMcpClient } from "../dist/client.js";
import { OTHERS_TEXT_NOTE, withOthersTextNote } from "../dist/schemas.js";

let answer = { status: 200, data: {} };
const api = new UploadPostMcpClient({ apiKey: "test", baseUrl: "https://example.invalid/api", allowLocalFiles: false });
api.http.request = async () => answer;

async function connect(name) {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await buildServer(api, { name, version: "1" }).connect(serverTransport);
  const client = new Client({ name, version: "1" });
  await client.connect(clientTransport);
  return client;
}

const user = "brand";
const marked = [
  ["get_post_comments", { user, postId: "1" }],
  ["list_dm_conversations", { user, platform: "instagram" }],
  ["get_autodm_logs", { monitor_id: "m" }],
  ["get_webhook_delivery", { delivery_id: "whd_1" }],
  ["list_webhook_deliveries", { event: "dm_received", include_payload: true }],
  ["phone_numbers_read", { action: "messages", number_id: "pn_1" }],
  ["phone_numbers_read", { action: "calls", number_id: "pn_1" }],
  ["phone_numbers_read", { action: "codes", number_id: "pn_1" }],
  ["get_google_business_reviews", { user }],
  ["google_business_read", { action: "get_review", user, params: { review_name: "r" } }],
  ["google_business_read", { action: "batch_reviews", user, params: { location_ids: "1" } }],
  ["youtube_read", { action: "comments", user, params: { video_id: "v" } }],
  ["youtube_read", { action: "comment_replies", user, params: { parent_id: "c" } }],
  ["youtube_read", { action: "live_chat", user, params: { broadcast_id: "b" } }],
  ["facebook_page_read", { action: "ratings", user }],
  ["facebook_page_read", { action: "visitor_posts", user }],
  ["instagram_account_read", { action: "tagged", user }],
  ["instagram_account_read", { action: "collaboration_invites", user }],
  ["instagram_account_read", { action: "prompt_responses", user, media_id: "1" }],
  ["threads_read", { action: "mentions", user }],
  ["threads_read", { action: "pending_replies", user, params: { post_id: "1" } }],
  ["x_read", { action: "mentions", user }],
  ["x_read", { action: "quote_posts", user, params: { post_id: "1" } }],
  ["linkedin_ads_read", { action: "leads" }],
  ["bluesky_read", { action: "notifications", user }],
  ["bluesky_read", { action: "post_thread", user, params: { uri: "at://x" } }],
  ["bluesky_read", { action: "post_engagement", user, params: { post_id: "at://x", type: "quotes" } }],
];
// Tools that ChatGPT does not list, or lists without these actions.
const markedElsewhere = [
  ["manage_autodms", { action: "logs", monitor_id: "m" }],
  ["manage_telegram_payments", { action: "owned_gifts", user }],
  ["manage_telegram_business", { action: "gifts", user }],
];
const unmarked = [
  ["list_webhook_deliveries", { event: "dm_received" }],
  ["list_autodms", {}],
  ["phone_numbers_read", { action: "list" }],
  ["x_read", { action: "followers", user }],
  ["google_business_read", { action: "location_info", user }],
  ["youtube_read", { action: "quota" }],
  ["linkedin_ads_read", { action: "lead_forms" }],
  ["threads_read", { action: "geo_gating", user }],
  ["bluesky_read", { action: "own_profile", user }],
];

for (const name of ["claude-ai", "openai-mcp"]) {
  const client = await connect(name);
  const data = { success: true, comments: [{ id: "1", text: "hi" }], next_cursor: null };
  answer = { status: 200, data };
  for (const [tool, args] of name === "openai-mcp" ? marked : [...marked, ...markedElsewhere]) {
    const res = await client.callTool({ name: tool, arguments: args });
    const label = `${name} ${tool} ${args.action ?? ""}`;
    assert.equal(res.isError, undefined, `${label}: ${res.content[0].text}`);
    const { content_note, ...rest } = res.structuredContent.result;
    assert.equal(content_note, OTHERS_TEXT_NOTE, label);
    assert.deepEqual(rest, data, `${label}: the API's answer is kept`);
    assert.equal(res.content.length, 1, `${label}: still one text`);
    const parsed = JSON.parse(res.content[0].text);
    assert.deepEqual(parsed, res.structuredContent.result, `${label}: and still JSON`);
    assert.equal(Object.keys(parsed)[0], "content_note", `${label}: the note comes before the texts`);
  }
  for (const [tool, args] of unmarked) {
    const res = await client.callTool({ name: tool, arguments: args });
    assert.deepEqual(res.structuredContent.result, data, `${name} ${tool} ${args.action}: unchanged`);
  }
  // Nothing to warn about in an empty list: what is left to read is our own advice.
  answer = { status: 200, data: { success: true, comments: [], next_cursor: null } };
  const empty = await client.callTool({ name: "get_post_comments", arguments: { user, postId: "1" } });
  const { next_step, ...rest } = empty.structuredContent.result;
  assert.match(next_step, /do not read the same post again soon/);
  assert.deepEqual(rest, answer.data, `${name}: no note without comments`);
  answer = { status: 404, data: { success: false, error: "post not found" } };
  const failed = await client.callTool({ name: "get_post_comments", arguments: { user, postId: "1" } });
  assert.equal(failed.isError, true);
  assert.ok(!JSON.stringify(failed).includes("content_note"), "an error is not marked");
}

// Lists and plain text keep their type.
for (const value of [[{ text: "hi" }], "text", null, undefined, 3]) assert.equal(withOthersTextNote(value), value);

console.log("check-others-text: OK");
process.exit(0);
