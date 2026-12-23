#!/usr/bin/env node
/**
 * Media in Instagram DMs (send_dm, platform 'instagram'):
 *   - `attachments` takes image, video, audio and file by public URL, one or up
 *     to 10, with or without `message`, and reaches the API as given;
 *   - what the API would drop without a word (other types, no usable URL) is
 *     refused before anything is sent;
 *   - the media fields of the other networks keep every key they had;
 *   - `image_files` is for ChatGPT only (check-chatgpt-files covers it).
 * The HTTP layer is replaced by an in-memory fake. Run after `npm run build`.
 */
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { buildServer } from "../dist/server.js";
import { UploadPostMcpClient } from "../dist/client.js";

const calls = [];
const upClient = new UploadPostMcpClient({ apiKey: "test", baseUrl: "https://example.invalid/api" });
upClient.http.request = async (cfg) => {
  calls.push(cfg);
  return { status: 200, data: { success: true, message_id: "m1" } };
};
const server = buildServer(upClient);
const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
await server.connect(serverTransport);
const client = new Client({ name: "claude-ai", version: "0.0.0-test" });
await client.connect(clientTransport);

const tool = (await client.listTools()).tools.find((t) => t.name === "send_dm");
const { properties } = tool.inputSchema;
assert.ok(!("image_files" in properties), "no conversation files outside ChatGPT");
assert.match(properties.attachments.description, /Instagram: one file or up to 10/);
assert.match(properties.attachments.description, /Bluesky: one Bluesky post/);
assert.ok(!JSON.stringify(tool.inputSchema).includes("$ref"), "every schema is inline");
assert.match(tool.description, /text may already be there/, "says what a failed call may have sent");

const base = { user: "brand", platform: "instagram", recipient_id: "17841400000000000" };
const send = (args) => client.callTool({ name: "send_dm", arguments: args });
const image = { type: "image", url: "https://example.com/a.jpg" };

// A DM with media asks for approval first, and the preview shows the media.
let r = await send({ ...base, attachments: image });
assert.equal(r.structuredContent.result.status, "confirmation_required");
assert.deepEqual(r.structuredContent.result.preview.attachments, image);
assert.equal(calls.length, 0);

for (const body of [
  { attachments: image },
  { message: "Here is the photo", attachments: image },
  { message: "Look", attachments: image, buttons: [{ title: "Go", url: "https://example.com" }] },
  { attachments: Array.from({ length: 10 }, () => image) },
  {
    attachments: [
      { type: "video", url: "https://example.com/v.mp4" },
      { type: "audio", url: "https://example.com/a.m4a" },
      { type: "file", url: "https://example.com/menu.pdf" },
    ],
  },
]) {
  calls.length = 0;
  r = await send({ ...base, ...body, confirmed: true });
  assert.ok(!r.isError, JSON.stringify(r.content));
  assert.equal(calls[0].url, "/uploadposts/dms/send");
  assert.deepEqual(calls[0].data, { ...base, ...body });
}

calls.length = 0;
for (const [args, expected] of [
  [{}, /`message`, `attachments` or both/],
  [{ attachments: [] }, /`message`, `attachments` or both/],
  [{ recipient_id: undefined, attachments: image }, /recipient_id/],
  [{ message: "hi", attachments: { type: "post", url: "https://bsky.app/profile/a.bsky.social/post/3k" } }, /'post' is not available on Instagram/],
  [{ message: "hi", attachments: { type: "sticker", url: "https://example.com/s.webp" } }, /'sticker' is not available on Instagram/],
  [{ message: "hi", attachments: [image, { type: "document", url: "https://example.com/a.pdf" }] }, /'document' is not available on Instagram/],
  [{ message: "hi", attachments: { type: "image", url: "/mnt/data/a.jpg" } }, /public https link/],
  [{ message: "hi", attachments: [{ type: "image" }] }, /public https link/],
  [{ attachments: image, buttons: [{ title: "Go", url: "https://example.com" }] }, /buttons need `message`/],
]) {
  r = await send({ ...base, ...args, confirmed: true });
  assert.ok(r.isError, `refused: ${JSON.stringify(args)}`);
  assert.match(r.content[0].text, expected);
}
r = await send({ ...base, attachments: Array.from({ length: 11 }, () => image), confirmed: true });
assert.ok(r.isError, "10 files at most");
assert.equal(calls.length, 0, "a refused DM sends nothing");

// The other networks keep the keys Instagram does not have.
for (const body of [
  { platform: "whatsapp", recipient_id: "+34600111222", attachments: { ...image, caption: "A", filename: "a.jpg" } },
  { platform: "whatsapp", recipient_id: "+34600111222", attachments: [{ ...image, caption: "A" }] },
  { platform: "telegram", recipient_id: "42", attachments: { type: "video", url: "https://example.com/v.mp4", caption: "clip" } },
  { platform: "facebook", recipient_id: "123", attachments: { type: "file", attachment_id: "998877" } },
  { platform: "bluesky", recipient_id: "alice.bsky.social", attachments: { type: "post", url: "https://bsky.app/profile/a.bsky.social/post/3k" } },
]) {
  calls.length = 0;
  r = await send({ user: "brand", ...body, confirmed: true });
  assert.ok(!r.isError, JSON.stringify(r.content));
  assert.deepEqual(calls[0].data, { user: "brand", ...body });
}

await client.close();
await server.close();
console.log("check-instagram-dms: ok");
