#!/usr/bin/env node
/**
 * Regression check for Messenger DMs (`platform: "facebook"`, the Facebook Page
 * connected to the profile):
 *   - ChatGPT keeps send_dm with Instagram and Bluesky only and its reviewed
 *     list_dm_conversations text (its surface changes only with a new
 *     submission); every other client gets platform 'facebook' and its fields;
 *   - descriptions explain the PSID, the 24-hour window (dm_window_blocked) and
 *     messenger_reconnect_required with its reconnect_url, with no rollout or
 *     allowlist wording, and offer neither templates nor message tags;
 *   - every Messenger field reaches POST /uploadposts/dms/send as given; what
 *     the API would refuse never reaches it;
 *   - sends preview first; typing and read receipts do not.
 * The HTTP layer is replaced by an in-memory fake. Run after `npm run build`.
 */
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { buildServer } from "../dist/server.js";
import { UploadPostMcpClient } from "../dist/client.js";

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

const isPreview = (r) => r.structuredContent?.result?.status === "confirmation_required";
const FB_FIELDS = ["quick_replies", "page_id"];

{
  const s = await connect("openai-mcp");
  const send = s.tools.get("send_dm");
  assert.deepEqual(send.inputSchema.properties.platform.enum, ["instagram", "bluesky"]);
  for (const field of FB_FIELDS) assert.equal(send.inputSchema.properties[field], undefined, `ChatGPT: no ${field}`);
  assert.doesNotMatch(send.description, /messenger/i, "ChatGPT's send_dm text is the reviewed one");
  assert.equal(s.tools.get("list_dm_conversations").inputSchema.properties.page_id, undefined, "ChatGPT: no page_id on list_dm_conversations");
  const r = await s.call("send_dm", { user: "brand", platform: "facebook", recipient_id: "123", message: "hi", confirmed: true });
  assert.ok(r.isError, "ChatGPT cannot send a Messenger DM");
  assert.equal(s.calls.length, 0);
  await s.close();
}

const s = await connect("claude-ai");
const send = s.tools.get("send_dm");
assert.ok(send.inputSchema.properties.platform.enum.includes("facebook"));
for (const p of ["instagram", "bluesky", "telegram", "whatsapp"]) assert.ok(send.inputSchema.properties.platform.enum.includes(p), `send_dm still takes ${p}`);
for (const field of FB_FIELDS) assert.ok(send.inputSchema.properties[field], `send_dm accepts ${field}`);
assert.match(send.description, /Messenger \(`platform: "facebook"`, available to every account\)/);
assert.match(send.description, /PSID/);
assert.match(send.description, /dm_window_blocked/);
assert.match(send.description, /messenger_reconnect_required/);
assert.match(send.description, /reconnect_url/);
assert.match(send.inputSchema.properties.recipient_id.description, /Messenger \(required\): the person's PSID/);
assert.match(send.inputSchema.properties.sender_action.description, /typing_on, typing_off or mark_seen/);
const list = s.tools.get("list_dm_conversations");
assert.match(list.inputSchema.properties.platform.description, /'facebook' \(Messenger\)/);
assert.ok(list.inputSchema.properties.page_id, "list_dm_conversations takes page_id");
assert.match(list.description, /messenger_reconnect_required/);
const fbText = [send, list].map((t) => JSON.stringify(t)).join(" ");
assert.doesNotMatch(fbText, /messenger_not_enabled|limited rollout|HUMAN_AGENT|utility/i, "no rollout wording, templates or tags");
assert.doesNotMatch(fbText, /Messenger[^.]*template/i, "Messenger templates are not offered");

// Every Messenger field reaches /dms/send as given.
const dm = {
  user: "brand",
  platform: "facebook",
  recipient_id: "6543210987654321",
  message: "Pick one",
  buttons: [{ title: "Shop", url: "https://example.com" }, { title: "Talk to us", payload: "HUMAN" }],
  reply_to: "m_abc",
  page_id: "1122334455",
};
let r = await s.call("send_dm", dm);
assert.ok(isPreview(r), "a Messenger DM asks first");
assert.match(JSON.stringify(r.structuredContent), /Messenger DM/);
assert.equal(s.calls.length, 0);
r = await s.call("send_dm", { ...dm, confirmed: true });
assert.ok(!r.isError, JSON.stringify(r.content));
assert.equal(s.calls[0].method, "POST");
assert.equal(s.calls[0].url, "/uploadposts/dms/send");
assert.deepEqual(s.calls[0].data, dm);

const bodies = [
  { message: "Size?", quick_replies: ["S", "M", { title: "L", payload: "SIZE_L" }] },
  { attachments: [{ type: "image", url: "https://example.com/a.jpg" }, { type: "file", attachment_id: "998877" }] },
  { message: "x".repeat(2000) },
];
for (const extra of bodies) {
  s.calls.length = 0;
  const body = { user: "brand", platform: "facebook", recipient_id: "6543210987654321", ...extra };
  r = await s.call("send_dm", body);
  assert.ok(isPreview(r), `${Object.keys(extra).join("+")} previews first`);
  r = await s.call("send_dm", { ...body, confirmed: true });
  assert.ok(!r.isError, JSON.stringify(r.content));
  assert.deepEqual(s.calls[0].data, body, `${Object.keys(extra).join("+")} is sent as given`);
}

// Typing and read receipts run straight away.
for (const action of ["typing_on", "typing_off", "mark_seen"]) {
  s.calls.length = 0;
  const body = { user: "brand", platform: "facebook", recipient_id: "6543210987654321", sender_action: action };
  r = await s.call("send_dm", body);
  assert.ok(!r.isError && !isPreview(r), `${action} needs no preview`);
  assert.deepEqual(s.calls[0].data, body);
}

// Refused before the API.
s.calls.length = 0;
const refused = [
  [{ message: "hi" }, "recipient_id is required"],
  [{ recipient_id: "1", conversation_id: "c1", message: "hi" }, "conversation_id is Bluesky only"],
  [{ recipient_id: "1" }, "something to send"],
  [{ recipient_id: "1", sender_action: "react", message_id: "m" }, "no reactions on Messenger"],
  [{ recipient_id: "1", sender_action: "mark_read" }, "mark_read is not a Messenger action"],
  [{ recipient_id: "1", buttons: [{ title: "Shop", url: "https://example.com" }] }, "buttons need a text"],
  [{ recipient_id: "1", message: "x".repeat(641), buttons: [{ title: "Shop", url: "https://example.com" }] }, "640 with buttons"],
  [{ recipient_id: "1", message: "x".repeat(2001) }, "2000 characters"],
  [{ recipient_id: "1", message: "hi", quick_replies: Array.from({ length: 14 }, (_, i) => `q${i}`) }, "13 quick replies"],
  [{ recipient_id: "1", template: { name: "t" } }, "template is WhatsApp only"],
  [{ recipient_id: "1", message: "hi", parse_mode: "HTML" }, "parse_mode is Telegram only"],
];
for (const [extra, why] of refused) {
  r = await s.call("send_dm", { user: "brand", platform: "facebook", confirmed: true, ...extra });
  assert.ok(r.isError, why);
}
r = await s.call("send_dm", { user: "brand", platform: "instagram", recipient_id: "1", message: "hi", quick_replies: ["a"], confirmed: true });
assert.ok(r.isError, "quick_replies is Messenger only");
r = await s.call("send_dm", { user: "brand", platform: "whatsapp", recipient_id: "+34600111222", message: "hi", page_id: "1", confirmed: true });
assert.ok(r.isError, "page_id is Messenger only");
assert.equal(s.calls.length, 0);

// The Page inbox.
r = await s.call("list_dm_conversations", { user: "brand", platform: "facebook", page_id: "1122334455", participant_id: "6543210987654321" });
assert.ok(!r.isError, JSON.stringify(r.content));
assert.equal(s.calls[0].url, "/uploadposts/dms/conversations");
assert.deepEqual(s.calls[0].params, { user: "brand", platform: "facebook", page_id: "1122334455", participant_id: "6543210987654321" });

await s.close();
console.log("check-messenger-dms: ok");
