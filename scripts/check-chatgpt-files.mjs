#!/usr/bin/env node
/**
 * Files of the ChatGPT conversation (`_meta["openai/fileParams"]`):
 *   - each file schema has the shape OpenAI's scanner requires;
 *   - the temporary link reaches the SDK as the media URL;
 *   - a scheduled post's thumbnail and document go through staging first;
 *   - a new link for the same file keeps the idempotency key;
 *   - links that are not https, and two sources at once, are refused.
 * No network: the SDK, the API client and axios are fakes. Run after `npm run build`.
 */
import assert from "node:assert/strict";
import axios from "axios";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { buildServer } from "../dist/server.js";
import { UploadPostMcpClient } from "../dist/client.js";
import { idempotencyClock } from "../dist/tools/upload.js";

idempotencyClock.now = () => 2000 * 600_000 + 1000;
const upClient = new UploadPostMcpClient({ apiKey: "test", baseUrl: "https://example.invalid/api" });
const sdkCalls = [];
for (const method of ["upload", "uploadPhotos", "uploadDocument"]) {
  upClient.sdk[method] = async (media, options) => {
    sdkCalls.push({ method, media, options });
    return { success: true, request_id: "r1" };
  };
}
const staged = [];
upClient.request = async (method, path, { body } = {}) => {
  if (path === "/uploadposts/media-uploads") {
    staged.push(body);
    return { success: true, upload_id: "u1", upload_url: "https://r2.example/put?sig=secret", headers: {} };
  }
  if (path === "/uploadposts/media-uploads/u1/complete") return { success: true, media_url: "https://r2.example/staged" };
  return { success: true, profiles: [] };
};
const http = [];
let putFails = false;
axios.defaults.adapter = async (config) => {
  http.push({ method: config.method, url: config.url, bytes: config.data?.length });
  if (config.method === "put" && putFails) throw new Error(`failed ${config.url}`);
  return { status: 200, statusText: "OK", headers: { "content-type": "application/octet-stream" }, data: Buffer.from("bytes"), config };
};

const server = buildServer(upClient, { name: "openai-mcp", version: "1.0.0" });
const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
await server.connect(serverTransport);
const client = new Client({ name: "openai-mcp", version: "1.0.0" });
await client.connect(clientTransport);

const { tools } = await client.listTools();
let fields = 0;
for (const tool of tools) {
  for (const name of tool._meta?.["openai/fileParams"] ?? []) {
    fields += 1;
    const prop = tool.inputSchema.properties[name];
    const file = prop.type === "array" ? prop.items : prop;
    assert.equal(file.type, "object", `${tool.name}.${name} is an inline object, not a $ref`);
    assert.deepEqual(Object.keys(file.properties).sort(), ["download_url", "file_id", "file_name", "mime_type"]);
    assert.deepEqual([...file.required].sort(), ["download_url", "file_id"]);
    assert.ok(!(tool.inputSchema.required ?? []).includes(name), `${tool.name}.${name} is optional`);
  }
}
assert.equal(fields, 5);

const file = (id, extra = {}) => ({ download_url: `https://files.example/${id}?sig=1`, file_id: id, ...extra });
async function call(name, args) {
  const res = await client.callTool({ name, arguments: { user: "demo", title: "t", ...args } });
  return { error: res.isError ? res.content[0].text : undefined, sent: sdkCalls.at(-1) };
}
const video = { platforms: ["youtube"], videoFile: file("v") };
const later = { scheduledDate: "2030-01-01T10:00:00Z" };

let r = await call("upload_video", { ...video, youtubeThumbnailFile: file("t") });
assert.equal(r.error, undefined);
assert.equal(r.sent.media, "https://files.example/v?sig=1");
assert.equal(r.sent.options.youtubeThumbnailUrl, "https://files.example/t?sig=1");
assert.ok(!("videoFile" in r.sent.options) && !("youtubeThumbnailFile" in r.sent.options));
assert.equal(staged.length, 0, "an immediate post stages nothing");
const key = r.sent.options.idempotencyKey;
r = await call("upload_video", {
  ...video,
  videoFile: { ...file("v"), download_url: "https://files.example/v?sig=2" },
  youtubeThumbnailFile: file("t"),
});
assert.equal(r.sent.options.idempotencyKey, key, "a new link for the same file keeps the key");
r = await call("upload_video", { ...video, videoFile: file("v2"), youtubeThumbnailFile: file("t") });
assert.notEqual(r.sent.options.idempotencyKey, key, "another file, another key");

r = await call("upload_video", { ...video, ...later, youtubeThumbnailFile: file("t", { mime_type: "image/png" }) });
assert.equal(r.error, undefined);
assert.equal(r.sent.media, "https://files.example/v?sig=1", "the API copies a scheduled video itself");
assert.equal(r.sent.options.youtubeThumbnailUrl, "https://r2.example/staged");
assert.deepEqual(staged.at(-1), {
  filename: "chatgpt-image.png", content_type: "image/png", content_length: 5, media_type: "image", source: "mcp_chatgpt_file",
});
assert.deepEqual(http.map((h) => h.method), ["get", "put"]);

putFails = true;
r = await call("upload_video", { ...video, ...later, youtubeThumbnailFile: file("t") });
assert.match(r.error, /could not store the file/);
assert.ok(!r.error.includes("secret"), "the signed upload URL stays out of the error");
putFails = false;

r = await call("upload_photos", { platforms: ["instagram"], photoFiles: [file("a"), file("b")] });
assert.deepEqual(r.sent.media, ["https://files.example/a?sig=1", "https://files.example/b?sig=1"], "carousel order");

r = await call("upload_document", { documentFile: file("d", { file_name: "deck.pdf" }) });
assert.equal(r.sent.media, "https://files.example/d?sig=1");
r = await call("upload_document", { ...later, documentFile: file("d", { file_name: "deck.pdf" }) });
assert.equal(r.sent.media, "https://r2.example/staged");
assert.equal(staged.at(-1).content_type, "application/pdf");

// Subtitles always go through staging, named so the API knows their format.
r = await call("upload_video", {
  ...video,
  youtubeSubtitleFiles: [file("s1", { file_name: "es.srt", mime_type: "application/octet-stream" }), file("s2", { mime_type: "text/vtt" })],
  youtubeSubtitleLanguages: ["es", "en"],
});
assert.equal(r.error, undefined);
assert.deepEqual(r.sent.options.youtubeSubtitles, [
  { language: "es", url: "https://r2.example/staged" },
  { language: "en", url: "https://r2.example/staged" },
]);
assert.deepEqual(staged.slice(-2).map((s) => [s.filename, s.content_type, s.media_type]), [
  ["es.srt", "application/x-subrip", "subtitle"],
  ["subtitles.vtt", "text/vtt", "subtitle"],
]);
assert.ok(!("youtubeSubtitleFiles" in r.sent.options) && !("youtubeSubtitleLanguages" in r.sent.options));

// URLs still work as before.
r = await call("upload_video", { platforms: ["youtube"], videoPathOrUrl: "https://example.com/v.mp4" });
assert.equal(r.sent.media, "https://example.com/v.mp4");

const before = sdkCalls.length;
for (const [name, args, expected] of [
  ["upload_video", { ...video, videoPathOrUrl: "https://example.com/v.mp4" }, /only one of/],
  ["upload_video", { platforms: ["youtube"] }, /Provide videoFile/],
  ["upload_video", { platforms: ["youtube"], videoFile: { download_url: "/mnt/data/v.mp4", file_id: "v" } }, /open_upload_studio/],
  ["upload_video", { ...video, youtubeThumbnailFile: file("t"), platformOptions: { youtubeThumbnailUrl: "https://example.com/t.png" } }, /only one of/],
  ["upload_video", { ...video, youtubeSubtitleFiles: [file("s")] }, /one language/],
  ["upload_photos", { platforms: ["instagram"] }, /Provide photoFiles/],
  ["upload_photos", { platforms: ["instagram"], photoFiles: [file("a")], photosPathsOrUrls: ["https://example.com/b.jpg"] }, /only one of/],
  ["upload_document", {}, /Provide documentFile/],
]) {
  const { error } = await call(name, args);
  assert.match(error ?? "", expected, `${name}: ${expected}`);
}
assert.equal(sdkCalls.length, before, "a refused call publishes nothing");

await client.close();
await server.close();
console.log("check-chatgpt-files: ok");
