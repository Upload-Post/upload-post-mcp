#!/usr/bin/env node
/**
 * upload_photos takes images inside the call as data: URIs: an agent that made
 * the image itself, with nobody there to pick a file (a scheduled task), has no
 * URL to give. The bytes go out in order, nothing stays on disk, and the preview
 * does not echo them. Talks to a server on this machine only. Run after `npm run build`.
 */
import assert from "node:assert/strict";
import http from "node:http";
import { readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { buildServer } from "../dist/server.js";
import { UploadPostMcpClient } from "../dist/client.js";

const bodies = [];
let fail = false;
const api = http.createServer((req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    bodies.push(Buffer.concat(chunks).toString("latin1"));
    res.statusCode = fail ? 400 : 200;
    res.setHeader("content-type", "application/json");
    res.end(fail ? '{"success":false,"error":"no"}' : '{"success":true,"request_id":"r1"}');
  });
});
await new Promise((resolve) => api.listen(0, "127.0.0.1", resolve));

const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("first image")]);
const jpg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from("second image")]);
const uri = (buf, type = "image/png") => `data:${type};base64,${buf.toString("base64")}`;
const leftovers = () => readdirSync(tmpdir()).filter((f) => /^uppost-[0-9a-f-]{36}\.(png|jpg|gif|webp)$/.test(f));
const later = { user: "demo", platforms: ["instagram"], scheduledDate: "2027-01-10T10:00:00Z" };

for (const allowLocalFiles of [false, true]) {
  const where = allowLocalFiles ? "local" : "hosted";
  const server = buildServer(new UploadPostMcpClient({ apiKey: "test", baseUrl: `http://127.0.0.1:${api.address().port}/api`, allowLocalFiles }));
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(b);
  // ChatGPT asks for the user's approval itself; other clients get our preview.
  const client = new Client({ name: allowLocalFiles ? "claude-code" : "openai-mcp", version: "1.0.0" });
  await client.connect(a);
  const before = leftovers();
  const call = async (args) => {
    bodies.length = 0;
    const r = await client.callTool({ name: "upload_photos", arguments: args });
    assert.deepEqual(leftovers(), before, `${where}: no image stays on disk`);
    return { isError: r.isError === true, text: JSON.stringify(r) };
  };

  // Bytes and URLs in the order of the carousel, under the extension of the content.
  const ok = await call({ ...later, photosPathsOrUrls: [uri(png), "https://example.com/b.png", uri(jpg, "image/png")] });
  assert.ok(!ok.isError, ok.text);
  assert.equal(bodies.length, 1);
  assert.ok(bodies[0].includes("first image") && bodies[0].includes("second image"), `${where}: the bytes are sent`);
  assert.ok(bodies[0].indexOf("first image") < bodies[0].indexOf("second image"), `${where}: in order`);
  assert.ok(bodies[0].includes("https://example.com/b.png"));
  assert.match(bodies[0], /filename="[^"]+\.png"[\s\S]*filename="[^"]+\.jpg"/);

  // Not an image, or cut short: refused, and nothing is sent.
  for (const bad of [uri(Buffer.from("TOKEN=1")), "data:image/png;base64,", "data:text/plain,hello"]) {
    const r = await call({ ...later, photosPathsOrUrls: [uri(png), bad] });
    assert.ok(r.isError, `${where}: ${bad}`);
    assert.match(r.text, /photosPathsOrUrls\[1\] is not a complete image/);
    assert.deepEqual(bodies, []);
  }

  if (allowLocalFiles) {
    // A post going out now is previewed first, without echoing the bytes.
    const preview = await call({ user: "demo", platforms: ["instagram"], photosPathsOrUrls: [uri(png)] });
    assert.match(preview.text, /confirmation_required/);
    assert.match(preview.text, /<\d+ base64 characters>/);
    assert.ok(!preview.text.includes(png.toString("base64")), `${where}: the bytes are not echoed`);
    assert.deepEqual(bodies, []);
  }

  // The API refuses the post: the files go all the same.
  fail = true;
  assert.ok((await call({ ...later, photosPathsOrUrls: [uri(png)] })).isError);
  fail = false;

  if (!allowLocalFiles) {
    const path = await call({ ...later, photosPathsOrUrls: ["/etc/hosts", uri(png)] });
    assert.ok(path.isError && /cannot read file paths/.test(path.text), path.text);
    const mounted = await call({ ...later, photosPathsOrUrls: ["/mnt/data/a.png"] });
    assert.ok(mounted.isError && /data:image\/png;base64/.test(mounted.text), "the refusal of a mounted path says how to send the bytes");
  }
  await client.close();
  await server.close();
}
api.close();
console.log("check-inline-photos: ok");
