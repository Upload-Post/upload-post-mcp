#!/usr/bin/env node
/**
 * ChatGPT gets the same tools, parameters and help as every other client:
 * OpenAI scans the server daily and reviews each tool on its own, so nothing
 * is held back for it. The only differences are technical:
 *   - ChatGPT gets the Studio widget (open_upload_studio, delete_media_upload)
 *     instead of the MCP Apps composer (open_composer, create_composer_session);
 *   - upload/staging tool texts point ChatGPT at the Studio;
 *   - ChatGPT gets no confirmation gates (it confirms every write itself).
 * Run after `npm run build`, without UPLOAD_POST_* variables set.
 */
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { buildServer } from "../dist/server.js";
import { UploadPostMcpClient } from "../dist/client.js";

// What a host that renders MCP Apps declares in `initialize` (ChatGPT does too).
const MCP_APPS_CAPS = { extensions: { "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] } } };

async function surfaceFor(name, capabilities) {
  const upClient = new UploadPostMcpClient({ apiKey: "test", baseUrl: "https://example.invalid/api" });
  const server = buildServer(upClient, { name, version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name, version: "1.0.0" }, capabilities ? { capabilities } : undefined);
  await client.connect(clientTransport);
  const { tools } = await client.listTools();
  const { resources } = await client.listResources();
  await client.close();
  await server.close();
  // As it goes over the wire: undefined keys are not sent.
  return { tools: JSON.parse(JSON.stringify(tools)), resources: resources.map((r) => r.uri) };
}

async function toolsFor(name, capabilities) {
  return (await surfaceFor(name, capabilities)).tools;
}

const STUDIO_ONLY = ["open_upload_studio", "delete_media_upload"];
const COMPOSER_ONLY = ["open_composer", "create_composer_session"];
// Texts that point ChatGPT at the Studio, and the confirmation gates ChatGPT does not need.
const TEXT_MAY_DIFFER = new Set(["upload_video", "upload_photos", "upload_document", "create_media_upload", "complete_media_upload", "get_media_upload"]);

const names = (list) => list.map((t) => t.name).sort();
const strip = (t) => {
  const { description, _meta, ...rest } = t;
  const props = { ...(rest.inputSchema?.properties ?? {}) };
  delete props.confirmed;
  delete props.confirm_username;
  for (const [k, v] of Object.entries(props)) {
    if (v && typeof v === "object") props[k] = { ...v, description: undefined };
  }
  const required = (rest.inputSchema?.required ?? []).filter((k) => k !== "confirmed" && k !== "confirm_username");
  return JSON.parse(JSON.stringify({ ...rest, inputSchema: { ...rest.inputSchema, properties: props, required } }));
};

for (const caps of [undefined, MCP_APPS_CAPS]) {
  const chatgpt = await toolsFor("openai-mcp", caps);
  const claude = await toolsFor("claude-ai", caps);
  const label = caps ? "with MCP Apps" : "without MCP Apps";
  const expected = names(claude).filter((n) => !COMPOSER_ONLY.includes(n)).concat(STUDIO_ONLY).sort();
  assert.deepEqual(names(chatgpt), [...new Set(expected)].sort(), `ChatGPT has every tool other clients have (${label})`);
  for (const tool of claude) {
    if (COMPOSER_ONLY.includes(tool.name)) continue;
    const mine = chatgpt.find((t) => t.name === tool.name);
    if (TEXT_MAY_DIFFER.has(tool.name)) {
      assert.deepEqual(Object.keys(strip(mine).inputSchema.properties ?? {}).sort(), Object.keys(strip(tool).inputSchema.properties ?? {}).sort(), `ChatGPT's ${tool.name} takes the same parameters (${label})`);
      continue;
    }
    assert.deepEqual(strip(mine), strip(tool), `ChatGPT's ${tool.name} has the same schema (${label})`);
    if (!tool.description?.includes("confirm")) {
      // ChatGPT's X note drops the upgrade suggestion and the docs URL (held by OpenAI's scanner).
      const X_NOTE_TAIL = /, suggest upgrading the plan and point them to https:\/\/docs\.upload-post\.com\/guides\/x-usage-limits\./g;
      assert.equal(mine.description, tool.description?.replace(X_NOTE_TAIL, "."), `ChatGPT's ${tool.name} has the same description (${label})`);
      assert.ok(!mine.description?.includes("suggest upgrading"), `ChatGPT's ${tool.name}: no upsell in the description`);
    }
  }
}

const send = (await toolsFor("openai-mcp")).find((t) => t.name === "send_dm");
assert.ok(send.inputSchema.properties.platform.enum.includes("whatsapp"), "ChatGPT can send WhatsApp DMs");
// Server instructions: ChatGPT keeps the version OpenAI approved.
async function instructionsFor(name) {
  const upClient = new UploadPostMcpClient({ apiKey: "test", baseUrl: "https://example.invalid/api" });
  const server = buildServer(upClient, { name, version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name, version: "1.0.0" });
  await client.connect(clientTransport);
  const text = client.getInstructions();
  await client.close();
  await server.close();
  return text;
}
const chatgptInstructions = await instructionsFor("openai-mcp");
const otherInstructions = await instructionsFor("claude-ai");
assert.ok(otherInstructions.includes("app.upload-post.com/pricing"), "other clients get the upgrade link");
assert.ok(!chatgptInstructions.includes("app.upload-post.com/pricing"), "ChatGPT's instructions carry no pricing URL");
// The text OpenAI approved, byte for byte (newer versions are held by its scanner).
assert.equal(
  chatgptInstructions,
  "Tools for publishing, scheduling, analyzing and managing social media posts via Upload-Post (TikTok, Instagram, YouTube, LinkedIn, Facebook, Pinterest, Threads, Reddit, Bluesky, X, Google Business, Discord, Telegram). Async uploads return a request_id — poll get_status until success. Before publishing, call list_users to get the exact profile name (`user`) and see which platforms are connected; never invent a profile name. New accounts start with no profile and no connected social account. If list_users returns no profiles, or the platform the user wants is not connected or needs reconnecting, do not guess and do not try to publish: call get_connect_link (or use the `connect_url` in the response), give the user the link, ask them to tell you when they have connected their accounts, and wait. Then call list_users again and publish.",
  "ChatGPT gets the approved server instructions"
);

const apps = await surfaceFor("openai-mcp", MCP_APPS_CAPS);
assert.ok(apps.resources.includes("ui://upload-post/video-upload-studio.html"), "ChatGPT keeps the Studio resource");

console.log(`check-chatgpt-surface: ok (ChatGPT has the same tools as every other client, ${(await toolsFor("openai-mcp")).length} tools)`);
