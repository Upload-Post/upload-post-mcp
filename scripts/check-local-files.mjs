#!/usr/bin/env node
/**
 * The stdio server reads files of the user's own machine only when they are
 * what these tools publish (photos, videos, audio, documents, subtitles), in
 * every argument the SDK opens as a file and also when the post is scheduled.
 * Talks to a server on this machine only. Run after `npm run build`.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { buildServer } from "../dist/server.js";
import { UploadPostMcpClient } from "../dist/client.js";
import { assertLocalFileType } from "../dist/local_files.js";

const bodies = [];
const api = http.createServer((req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    bodies.push({ url: req.url, body: Buffer.concat(chunks).toString("latin1") });
    res.setHeader("content-type", "application/json");
    res.end('{"success":true,"request_id":"r1"}');
  });
});
await new Promise((resolve) => api.listen(0, "127.0.0.1", resolve));

const dir = mkdtempSync(join(tmpdir(), "uppost-local-"));
const file = (name, text = `content of ${name}`) => {
  const path = join(dir, name);
  writeFileSync(path, text);
  return path;
};

const server = buildServer(new UploadPostMcpClient({ apiKey: "test", baseUrl: `http://127.0.0.1:${api.address().port}/api` }));
const [a, b] = InMemoryTransport.createLinkedPair();
await server.connect(b);
const client = new Client({ name: "claude-code", version: "0.0.0-test" });
await client.connect(a);
const call = async (name, args) => {
  bodies.length = 0;
  const r = await client.callTool({ name, arguments: args });
  return { isError: r.isError === true, text: JSON.stringify(r) };
};
const later = { user: "demo", scheduledDate: "2027-01-10T10:00:00Z" };

try {
  // --- anything that is not publishable media stays on the machine ---------------
  const env = file(".env", "TOKEN=1");
  const key = file("id_rsa", "KEY");
  const conf = file("settings.JSON", "{}");
  const jpg = file("photo.JPG");
  const mp4 = file("clip.mp4");
  const link = join(dir, "cover.png");
  symlinkSync(key, link);
  const source = file("config.ts", "export const a = 1;");
  for (const [name, args] of [
    ["upload_document", { ...later, title: "t", documentPathOrUrl: env }],
    ["upload_video", { ...later, platforms: ["youtube"], videoPathOrUrl: key }],
    ["upload_video", { user: "demo", addToQueue: true, platforms: ["youtube"], videoPathOrUrl: conf }],
    ["upload_video", { user: "demo", confirmed: true, platforms: ["youtube"], videoPathOrUrl: env }],
    ["upload_photos", { ...later, platforms: ["instagram"], photosPathsOrUrls: [jpg, env] }],
    ["upload_video", { ...later, platforms: ["instagram"], videoPathOrUrl: mp4, platformOptions: { instagramCoverUrl: env } }],
    ["upload_video", { ...later, platforms: ["linkedin"], videoPathOrUrl: mp4, platformOptions: { linkedinSubtitles: key } }],
    ["upload_text", { ...later, platforms: ["x"], title: "hi", platformOptions: { firstCommentMedia: [conf] } }],
    // The name of a link says nothing about the file it leads to.
    ["upload_photos", { ...later, platforms: ["instagram"], photosPathsOrUrls: [link] }],
    ["upload_text", { ...later, platforms: ["x"], title: "hi", platformOptions: { firstCommentMedia: [link] } }],
    // .ts is a video or source code: the content decides.
    ["upload_video", { ...later, platforms: ["youtube"], videoPathOrUrl: source }],
  ]) {
    const r = await call(name, args);
    assert.ok(r.isError, `${name} refuses the file: ${JSON.stringify(args)}`);
    assert.match(r.text, /was not sent: only photos, videos/);
    assert.deepEqual(bodies, [], `${name} sends nothing`);
  }

  // A URL of the user's own network is not fetched either.
  bodies.length = 0;
  const own = await call("upload_text", { ...later, platforms: ["x"], title: "hi", platformOptions: { firstCommentMedia: [`http://127.0.0.1:${api.address().port}/admin`] } });
  assert.ok(own.isError && /must be a public http/.test(own.text), own.text);
  assert.deepEqual(bodies, []);

  // --- media, documents and subtitles publish as always, scheduled ones at once ----
  const pdf = file("deck.pdf");
  const srt = file("subs.srt");
  const stream = file("stream.ts", "G0 transport stream");
  const latest = join(dir, "latest.mp4");
  symlinkSync(mp4, latest);
  for (const [name, args, sent] of [
    ["upload_document", { ...later, title: "t", documentPathOrUrl: pdf }, ["content of deck.pdf"]],
    ["upload_video", { ...later, platforms: ["youtube"], videoPathOrUrl: stream }, ["G0 transport stream"]],
    ["upload_video", { ...later, platforms: ["youtube"], videoPathOrUrl: latest }, ["content of clip.mp4"]],
    ["upload_photos", { ...later, platforms: ["instagram"], photosPathsOrUrls: [jpg, "https://example.com/b.png"] }, ["content of photo.JPG", "https://example.com/b.png"]],
    ["upload_video", { ...later, platforms: ["linkedin"], videoPathOrUrl: mp4, platformOptions: { linkedinSubtitles: srt } }, ["content of clip.mp4", "content of subs.srt"]],
    ["upload_video", { user: "demo", addToQueue: true, platforms: ["youtube"], videoBase64: Buffer.from("inline").toString("base64"), videoFilename: "clip.bin" }, ["inline"]],
  ]) {
    const r = await call(name, args);
    assert.ok(!r.isError, r.text);
    assert.equal(bodies.length, 1);
    for (const text of sent) assert.ok(bodies[0].body.includes(text), `${name} sends ${text}`);
  }

  // A call that fails half way closes the video it had opened.
  const closed = [];
  const destroy = fs.ReadStream.prototype.destroy;
  fs.ReadStream.prototype.destroy = function (...args) { closed.push(String(this.path)); return destroy.apply(this, args); };
  const broken = await call("upload_video", { ...later, platforms: ["youtube"], videoPathOrUrl: mp4, platformOptions: { whopTitle: { a: 1 } } });
  fs.ReadStream.prototype.destroy = destroy;
  assert.ok(broken.isError, broken.text);
  assert.ok(closed.includes(mp4), "the video is closed");

  // A text equal to a file name is still a text.
  const cwd = process.cwd();
  process.chdir(dir);
  file("notes.txt");
  const text = await call("upload_text", { ...later, platforms: ["x"], title: "notes.txt" });
  process.chdir(cwd);
  assert.ok(!text.isError, text.text);
  assert.match(bodies[0].body, /notes\.txt/);

  assert.throws(() => assertLocalFileType("/home/me/id_rsa", new Set([".pdf"])), /only \.pdf can be read/);
} finally {
  await client.close();
  await server.close();
  api.close();
  rmSync(dir, { recursive: true, force: true });
}
console.log("check-local-files: ok");
