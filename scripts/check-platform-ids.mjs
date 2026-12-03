#!/usr/bin/env node
/**
 * Regression check for platform ids that must travel as strings:
 *   - send_dm advertises recipient_id, reply_to and message_ids as strings only
 *     (a 17-digit Instagram id sent as a JSON number is rounded above 2^53);
 *   - a string id reaches the API intact, a safe-integer number (a Telegram
 *     chat id) becomes its string, and a number past 2^53 is refused before
 *     the API instead of going out rounded;
 *   - delete_comment and hide_comment describe postId for Facebook and send it
 *     as `post_id`, which is how the API finds the Page.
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

const BIG_IGSID = "17841400000000659"; // > 2^53: as a JSON number it would become ...660

for (const clientName of ["claude-ai", "openai-mcp"]) {
  const s = await connect(clientName);
  const props = s.tools.get("send_dm").inputSchema.properties;
  assert.equal(props.recipient_id.type, "string", `${clientName}: recipient_id is a string`);
  assert.equal(props.recipient_id.anyOf, undefined, `${clientName}: recipient_id offers no number`);
  assert.equal(props.reply_to.type, "string", `${clientName}: reply_to is a string`);
  await s.close();
}

const s = await connect("claude-ai");
const props = s.tools.get("send_dm").inputSchema.properties;
assert.match(props.recipient_id.description, /Always pass as a string; IDs above 2\^53 lose precision/);
assert.match(props.reply_to.description, /Always pass as a string/);
assert.deepEqual(props.message_ids.items, { type: "string" }, "message_ids are strings");

// A 17-digit IGSID as a string reaches the API untouched.
let r = await s.call("send_dm", { user: "brand", platform: "instagram", recipient_id: BIG_IGSID, message: "hi", confirmed: true });
assert.ok(!r.isError, JSON.stringify(r.content));
assert.equal(s.calls.at(-1).url, "/uploadposts/dms/send");
assert.equal(s.calls.at(-1).data.recipient_id, BIG_IGSID);
assert.ok(JSON.stringify(s.calls.at(-1).data).includes(`"${BIG_IGSID}"`), "sent as the exact string");

// The same id as a number is already rounded: refused, nothing sent.
s.calls.length = 0;
r = await s.call("send_dm", { user: "brand", platform: "instagram", recipient_id: Number(BIG_IGSID), message: "hi", confirmed: true });
assert.ok(r.isError, "an id past 2^53 as a number is refused");
assert.equal(s.calls.length, 0);

// Small numeric ids (Telegram chat and message ids) still work, as strings.
r = await s.call("send_dm", {
  user: "brand",
  platform: "telegram",
  recipient_id: 42,
  sender_action: "delete",
  message_ids: [5, "6"],
  confirmed: true,
});
assert.ok(!r.isError, JSON.stringify(r.content));
assert.equal(s.calls.at(-1).data.recipient_id, "42");
assert.deepEqual(s.calls.at(-1).data.message_ids, ["5", "6"]);
r = await s.call("send_dm", { user: "brand", platform: "telegram", recipient_id: 42, message: "hi", reply_to: 7, confirmed: true });
assert.ok(!r.isError, JSON.stringify(r.content));
assert.equal(s.calls.at(-1).data.reply_to, "7");

// Facebook comment moderation: postId is documented and sent as post_id.
for (const tool of ["delete_comment", "hide_comment"]) {
  const t = s.tools.get(tool);
  assert.match(t.inputSchema.properties.postId.description, /Facebook: the post id `\{pageId\}_\{postId\}`/, `${tool}: postId on Facebook`);
  assert.match(t.description, /Facebook: also pass `postId`/, `${tool}: description`);
  s.calls.length = 0;
  r = await s.call(tool, { user: "brand", platform: "facebook", commentId: "111_222", postId: "999_111", confirmed: true });
  assert.ok(!r.isError, JSON.stringify(r.content));
  assert.equal(s.calls.length, 1, `${tool}: one API call`);
  assert.equal(s.calls[0].data.post_id, "999_111", `${tool}: post_id reaches the API`);
  assert.equal(s.calls[0].data.comment_id, "111_222");
}
assert.equal(s.calls.at(-1).url, "/uploadposts/comments/action");
await s.close();

console.log("check-platform-ids: ok");
