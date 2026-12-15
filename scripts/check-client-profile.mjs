#!/usr/bin/env node
/**
 * Regression check for the per-client tool surface.
 *
 * The Upload Studio widget only works in ChatGPT (Apps SDK bridge), so it must
 * never be advertised to any other host — those try to render it as an MCP App
 * and show the user "Upload Post MCP cannot be reached". Run after `npm run build`.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { buildServer } from "../dist/server.js";
import { UploadPostMcpClient } from "../dist/client.js";

async function surfaceFor(clientName) {
  const server = buildServer(
    new UploadPostMcpClient({ apiKey: "test", baseUrl: "https://example.invalid" })
  );
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: clientName, version: "0.0.0-test" });
  await client.connect(clientTransport);
  const tools = new Map((await client.listTools()).tools.map((t) => [t.name, t]));
  const resources = (await client.listResources()).resources.map((r) => r.uri);
  await client.close();
  await server.close();
  return { tools, resources };
}

const chatgpt = await surfaceFor("openai-mcp");
assert.ok(chatgpt.tools.has("open_upload_studio"), "ChatGPT must keep the Studio tool");
assert.ok(
  chatgpt.resources.includes("ui://upload-post/video-upload-studio.html"),
  "ChatGPT must keep the Studio ui:// resource"
);
assert.ok(
  chatgpt.tools.get("upload_video").description.includes("open_upload_studio"),
  "ChatGPT upload_video must point at the Studio"
);

const chatgptPhotos = chatgpt.tools.get("upload_photos");
assert.ok(
  chatgptPhotos.description.includes("open_upload_studio"),
  "ChatGPT upload_photos must point at the Studio for attached images"
);
assert.equal(
  chatgptPhotos._meta["openai/widgetAccessible"],
  true,
  "the Studio publishes photos through upload_photos, so the widget must be allowed to call it"
);
assert.deepEqual(
  chatgpt.tools.get("open_upload_studio").inputSchema.properties.mediaType.enum,
  ["video", "photos", "document"],
  "open_upload_studio must accept mediaType (video | photos | document)"
);
assert.match(
  chatgpt.tools.get("open_upload_studio").description,
  /PDF documents for LinkedIn/,
  "the Studio description must say it takes PDFs, or ChatGPT tells users it cannot (ticket 9736)"
);
const chatgptDocument = chatgpt.tools.get("upload_document");
assert.ok(
  chatgptDocument.description.includes('open_upload_studio with mediaType "document"'),
  "ChatGPT upload_document must point at the Studio for attached PDFs"
);
assert.equal(
  chatgptDocument._meta["openai/widgetAccessible"],
  true,
  "the Studio publishes a staged PDF through upload_document, so the widget must be allowed to call it"
);

for (const name of ["claude-ai", "Claude Code", "cursor-vscode", "unknown-host"]) {
  const { tools, resources } = await surfaceFor(name);
  assert.ok(!tools.has("open_upload_studio"), `${name} must not see the Studio tool`);
  assert.equal(resources.length, 0, `${name} must not see the Studio ui:// resource`);
  const uploadVideo = tools.get("upload_video").description;
  assert.ok(!uploadVideo.includes("open_upload_studio"), `${name} upload_video must not name the Studio`);
  assert.ok(
    uploadVideo.includes("create_media_upload"),
    `${name} upload_video must point at media staging`
  );
  const uploadPhotos = tools.get("upload_photos").description;
  assert.ok(!uploadPhotos.includes("open_upload_studio"), `${name} upload_photos must not name the Studio`);
  assert.ok(
    !tools.get("upload_document").description.includes("open_upload_studio"),
    `${name} upload_document must not name the Studio`
  );
  assert.ok(uploadPhotos.includes("create_media_upload"), `${name} upload_photos must point at media staging`);
  assert.deepEqual(
    tools.get("create_media_upload")._meta.ui.visibility,
    ["model", "app"],
    `${name} must expose media staging to the model`
  );
}

// ChatGPT gets one tool per comment and AutoDM operation: OpenAI's review
// rejects comment_action and manage_autodms for dispatching several operations
// through one `action` argument. Other clients keep them, since some already call them.
for (const name of ["comment_action", "manage_autodms", "send_feedback"]) {
  assert.ok(!chatgpt.tools.has(name), `ChatGPT must not see ${name}`);
  for (const other of ["claude-ai", "Claude Code", "unknown-host"]) {
    assert.ok((await surfaceFor(other)).tools.has(name), `${other} must keep ${name}`);
  }
}
assert.equal(
  chatgpt.tools.get("get_post_analytics").annotations.readOnlyHint,
  false,
  "get_post_analytics stores a copy of the metrics, so it is not read-only"
);
for (const name of [
  "hide_comment", "like_comment", "pin_comment", "edit_comment", "hold_comment",
  "approve_comment", "ignore_comment", "set_post_comments",
  "start_autodm", "list_autodms", "get_autodm_logs", "pause_autodm",
  "resume_autodm", "stop_autodm", "delete_autodm",
]) {
  assert.ok(chatgpt.tools.has(name), `ChatGPT must expose ${name}`);
}

// Annotations declared in the ChatGPT submission must match what the server serves.
const submission = JSON.parse(
  readFileSync(new URL("../chatgpt-app-submission.json", import.meta.url), "utf8")
);
for (const [name, tool] of chatgpt.tools) {
  const declared = submission.tools[name];
  assert.ok(declared, `chatgpt-app-submission.json is missing ${name}`);
  for (const hint of ["readOnlyHint", "openWorldHint", "destructiveHint"]) {
    assert.equal(
      tool.annotations?.[hint],
      declared.annotations[hint],
      `${name}.${hint} differs between the server and chatgpt-app-submission.json`
    );
  }
}

console.log("client profile surfaces OK");
