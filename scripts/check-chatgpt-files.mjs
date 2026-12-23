#!/usr/bin/env node
/**
 * Files of the ChatGPT conversation (`_meta["openai/fileParams"]`):
 *   - each file schema has the shape OpenAI's scanner requires;
 *   - the temporary link reaches the SDK as the media URL;
 *   - the thumbnail is sent as a file, and a scheduled document goes through staging;
 *   - a new link for the same file keeps the idempotency key;
 *   - links that are not https, and two sources at once, are refused;
 *   - the images of an Instagram DM go through staging, and all of them are
 *     stored before anything is sent.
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
const dms = [];
upClient.request = async (method, path, { body } = {}) => {
  if (path === "/uploadposts/dms/send") {
    dms.push(body);
    return { success: true, message_id: "m1" };
  }
  if (path === "/uploadposts/media-uploads") {
    staged.push(body);
    return { success: true, upload_id: "u1", upload_url: "https://r2.example/put?sig=secret", headers: {} };
  }
  if (path === "/uploadposts/media-uploads/u1/complete") return { success: true, media_url: "https://r2.example/staged" };
  return { success: true, profiles: [] };
};
const http = [];
let putFails = false;
let content = "bytes";
axios.defaults.adapter = async (config) => {
  http.push({ method: config.method, url: config.url, bytes: config.data?.length });
  if (config.method === "put" && putFails) throw new Error(`failed ${config.url}`);
  return { status: 200, statusText: "OK", headers: { "content-type": "application/octet-stream" }, data: Buffer.from(content, "latin1"), config };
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
assert.equal(fields, 8);

const file = (id, extra = {}) => ({ download_url: `https://files.example/${id}?sig=1`, file_id: id, ...extra });
async function call(name, args) {
  const res = await client.callTool({ name, arguments: { user: "demo", title: "t", ...args } });
  return { error: res.isError ? res.content[0].text : undefined, sent: sdkCalls.at(-1), result: res.structuredContent?.result };
}
const video = { platforms: ["youtube"], videoFile: file("v") };
const later = { scheduledDate: "2030-01-01T10:00:00Z" };

let r = await call("upload_video", { ...video, youtubeThumbnailFile: file("t") });
assert.equal(r.error, undefined);
assert.equal(r.sent.media, "https://files.example/v?sig=1");
assert.ok(Buffer.isBuffer(r.sent.options.youtubeThumbnail), "the thumbnail goes as bytes, not as a link that expires");
assert.equal(r.sent.options.youtubeThumbnailUrl, undefined);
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

r = await call("upload_video", { ...video, ...later, youtubeThumbnailFile: file("t") });
assert.equal(r.sent.media, "https://files.example/v?sig=1", "the API copies a scheduled video itself");
assert.equal(r.sent.options.youtubeThumbnail.toString(), "bytes");

putFails = true;
r = await call("upload_document", { ...later, documentFile: file("d") });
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

// One cover for every platform that takes one, under each platform's own field.
content = "\x89PNG....";
r = await call("upload_video", { platforms: ["instagram", "tiktok", "youtube", "threads"], videoFile: file("v"), coverFile: file("c") });
assert.equal(r.error, undefined);
assert.equal(r.sent.options.instagramCoverUrl, "https://r2.example/staged");
assert.equal(r.sent.options.tiktokCoverImageUrl, "https://r2.example/staged");
assert.equal(r.sent.options.thumbnailUrl, "https://r2.example/staged");
assert.deepEqual([staged.at(-1).filename, staged.at(-1).content_type, staged.at(-1).media_type], ["chatgpt-image.png", "image/png", "image"]);
assert.ok(!("coverFile" in r.sent.options));
r = await call("upload_video", {
  platforms: ["instagram"],
  videoFile: file("v"),
  coverFile: file("c"),
  platformOptions: { instagramCoverUrl: "https://example.com/mine.jpg" },
});
assert.equal(r.sent.options.instagramCoverUrl, "https://example.com/mine.jpg", "an explicit cover wins");
assert.equal(r.sent.options.thumbnailUrl, undefined, "no generic cover when no platform reads it");

// One subtitle file for every platform that takes one, in the format each reads.
content = "\r\n1\r\n00:00:00,000 --> 00:00:01,500\r\nHi, all\r\n\r\n2\r\n00:00:02,000 --> 00:00:03,000\r\nBye\r\n";
r = await call("upload_video", {
  platforms: ["youtube", "x", "bluesky", "linkedin", "instagram"],
  videoFile: file("v"),
  subtitleFile: file("s", { file_name: "en.srt" }),
  subtitleLanguage: "en",
});
assert.equal(r.error, undefined);
const srt = "1\n00:00:00,000 --> 00:00:01,500\nHi, all\n\n2\n00:00:02,000 --> 00:00:03,000\nBye";
const vtt = "WEBVTT\n\n00:00:00.000 --> 00:00:01.500\nHi, all\n\n00:00:02.000 --> 00:00:03.000\nBye";
assert.deepEqual(r.sent.options.youtubeSubtitles, [{ language: "en", url: "https://r2.example/staged" }]);
assert.equal(r.sent.options.xSubtitles, srt);
assert.equal(r.sent.options.xSubtitlesLanguage, "EN");
assert.equal(r.sent.options.linkedinSubtitlesText, srt);
assert.deepEqual(r.sent.options.blueskyCaptions, [{ lang: "en", vtt }]);
assert.ok(!("subtitleFile" in r.sent.options) && !("subtitleLanguage" in r.sent.options));
assert.match(r.result.subtitles_note, /^instagram: no subtitle file/);
content = "WEBVTT\n\nNOTE made by hand\n\nintro\n00:00.000 --> 00:01.500 align:start\nHola\n\n01:00:02.000 --> 01:00:03.000\nAdiós".normalize();
r = await call("upload_video", {
  platforms: ["x", "linkedin"],
  videoFile: file("v"),
  subtitleFile: file("s", { mime_type: "text/vtt" }),
  subtitleLanguage: "es",
});
assert.match(r.sent.options.xSubtitles, /^1\n00:00:00,000 --> 00:00:01,500\nHola\n\n2\n01:00:02,000 --> 01:00:03,000\n/);
assert.equal(r.sent.options.linkedinSubtitlesText, undefined, "LinkedIn only takes English");
assert.match(r.result.subtitles_note, /LinkedIn only takes English/);
content = "bytes";

// Images of the conversation in an Instagram DM: Meta downloads them itself, so
// it gets our staged copy with the type read from the bytes.
const dm = { platform: "instagram", recipient_id: "17841400000000000" };
const sendDm = async (args) => {
  const res = await client.callTool({ name: "send_dm", arguments: { user: "demo", ...dm, ...args } });
  return res.isError ? res.content[0].text : undefined;
};
content = "\x89PNG....";
let stagedBefore = staged.length;
assert.equal(await sendDm({ image_files: [file("p", { mime_type: "application/octet-stream" })] }), undefined);
assert.deepEqual(dms.at(-1), { user: "demo", ...dm, attachments: [{ type: "image", url: "https://r2.example/staged" }] }, "no text needed");
assert.deepEqual([staged.at(-1).filename, staged.at(-1).content_type, staged.at(-1).media_type], ["chatgpt-image.png", "image/png", "image"]);
content = "\xff\xd8....";
assert.equal(await sendDm({ message: "Here you go", image_files: [file("p1"), file("p2")] }), undefined);
assert.equal(dms.at(-1).message, "Here you go");
assert.equal(dms.at(-1).attachments.length, 2);
assert.ok(!("image_files" in dms.at(-1)));
assert.equal(staged.length, stagedBefore + 3);

const sentBefore = dms.length;
stagedBefore = staged.length;
const url = { type: "image", url: "https://example.com/a.jpg" };
for (const [args, expected] of [
  [{ image_files: [file("p")], attachments: url }, /only one of/],
  [{ platform: "bluesky", recipient_id: "alice.bsky.social", message: "hi", image_files: [file("p")] }, /Instagram only/],
  [{ platform: "whatsapp", recipient_id: "+34600111222", message: "hi", image_files: [file("p")] }, /Instagram only/],
  [{ image_files: [{ download_url: "/mnt/data/p.png", file_id: "p" }] }, /did not provide a download link/],
  [{ recipient_id: undefined, image_files: [file("p")] }, /recipient_id/],
  [{ image_files: [file("p")], buttons: [{ title: "Go", url: "https://example.com" }] }, /buttons need `message`/],
]) {
  assert.match((await sendDm(args)) ?? "", expected, String(expected));
}
assert.equal(staged.length, stagedBefore, "a refused DM stores nothing");
content = "RIFF....WEBP";
assert.match(await sendDm({ message: "hi", image_files: [file("p")] }), /must be a JPEG or PNG image/, "Instagram DMs take no WebP");
content = "\xff\xd8" + "x".repeat(8 * 1024 * 1024);
assert.match(await sendDm({ message: "hi", image_files: [file("p")] }), /up to 8 MB/);
assert.equal(dms.length, sentBefore, "a refused DM sends nothing, not even its text");
content = "bytes";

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
  ["upload_video", { ...video, coverFile: file("c") }, /JPEG, PNG or WebP/],
  ["upload_video", { ...video, subtitleFile: file("s") }, /subtitleLanguage/],
  ["upload_video", { ...video, subtitleFile: file("s"), subtitleLanguage: "en" }, /\.srt or \.vtt/],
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
