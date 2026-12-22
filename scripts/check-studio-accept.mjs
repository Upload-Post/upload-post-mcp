#!/usr/bin/env node
/**
 * The Studio's file picker opens on the kind being published (ticket 10197).
 *
 * An Android WebView (the ChatGPT Android app) builds its file picker from the
 * FIRST type of the input's `accept` list alone. The list was fixed and began
 * with video/*, so in photo mode the picker offered only videos. Now the list
 * starts with the Studio's current kind and keeps the other kinds after it.
 *
 * Runs the widget's own `acceptFor` (taken from the served HTML) and checks
 * that `setKind` applies it to the file input.
 * Run after `npm run build`, without UPLOAD_POST_* variables set.
 */
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { buildServer } from "../dist/server.js";
import { UploadPostMcpClient } from "../dist/client.js";

const STUDIO_URI = "ui://upload-post/video-upload-studio.html";
const MCP_APPS_CAPS = { extensions: { "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] } } };

const upClient = new UploadPostMcpClient({ apiKey: "test", baseUrl: "https://example.invalid/api" });
const server = buildServer(upClient, { name: "openai-mcp", version: "1.0.0" });
const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
await server.connect(serverTransport);
const client = new Client({ name: "openai-mcp", version: "1.0.0" }, { capabilities: MCP_APPS_CAPS });
await client.connect(clientTransport);
const { contents } = await client.readResource({ uri: STUDIO_URI });
const html = contents[0].text;
await client.close();

// The widget's own function, as served.
const source = html.match(/function acceptFor\(kind, android, ios\) \{[\s\S]*?\n {8}\}\n/);
assert.ok(source, "the Studio widget defines acceptFor(kind, android, ios)");
const acceptFor = new Function(`${source[0]}; return acceptFor;`)();

const first = (kind, android) => acceptFor(kind, android, false).split(",")[0];
const types = (kind, android, ios = false) => new Set(acceptFor(kind, android, ios).split(","));

// What a first-type-only picker (Android WebView) is built from.
assert.equal(first("photos", true), "image/*", "Android photo mode opens on images, PNG screenshots included");
assert.equal(first("video", true), "video/*", "Android video mode opens on videos");
assert.equal(first("document", true), "application/pdf", "Android document mode opens on PDFs");
assert.ok(first("photos", false).startsWith("image/"), "photo mode lists an image type first everywhere");
assert.equal(first("video", false), "video/*");
assert.equal(first("anything-else", false), "video/*", "an unknown kind falls back to video");

// iPhone and iPad keep the original list: without HEIC in it the system hands over a JPEG.
const BEFORE = new Set("video/*,image/jpeg,image/png,image/webp,image/gif,.pdf,application/pdf".split(","));
for (const kind of ["video", "photos", "document"]) {
  assert.deepEqual(types(kind, false, true), BEFORE, `${kind} on iOS: the original types, reordered`);
  const withHeic = [...BEFORE, ".heic", ".heif", ".avif"];
  assert.deepEqual(types(kind, false), new Set(withHeic), `${kind} on a computer: the same plus HEIC and AVIF`);
  // On Android only image/* is added; every kind stays selectable where the whole list is honoured.
  assert.deepEqual(types(kind, true), new Set([...withHeic, "image/*"]), `${kind} on Android: the same plus image/*`);
}

// setKind applies it to the input, from the user agent, each time the kind changes.
assert.match(
  html,
  /function setKind\(kind\) \{\s*state\.kind = [^\n]+\n[^\n]+\n[^\n]+\n\s*els\.fileInput\.accept = acceptFor\(state\.kind, \/Android\/i\.test\(agent\), ios\);/,
  "setKind sets the file input's accept list for the current kind"
);
// The markup default is the video list: the Studio opens in video mode until told otherwise.
assert.match(html, /<input id="fileInput" type="file" accept="video\/\*,/, "the input starts on the video list");

console.log("check-studio-accept: ok");
