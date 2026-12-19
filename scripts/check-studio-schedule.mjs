#!/usr/bin/env node
/**
 * The ChatGPT Upload Studio keeps the publish date the user asked for.
 *
 * Before: open_upload_studio took no date and the Studio's own publish button
 * called upload_photos / upload_video / upload_document without scheduledDate,
 * so a post meant for later went out the moment the user pressed it (support
 * tickets 10108 and 10035, December 2026).
 *
 * Now: open_upload_studio accepts scheduledDate / timezone, the widget shows
 * the date, its button schedules, and every publish call and the hand-off
 * message carry both. Without a date nothing changes.
 *
 * The widget's own script runs here against a small stand-in for the page and
 * for ChatGPT's bridge (window.openai), whose callTool goes to the real tools
 * of this server; the Upload-Post SDK is an in-memory fake. Run after
 * `npm run build`.
 */
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { buildServer } from "../dist/server.js";
import { UploadPostMcpClient } from "../dist/client.js";

const STUDIO_URI = "ui://upload-post/video-upload-studio.html";
const WHEN = "2026-12-19T10:30:00+11:00";
const ZONE = "Australia/Sydney";

async function connect() {
  const calls = [];
  const upClient = new UploadPostMcpClient({ apiKey: "test", baseUrl: "https://example.invalid" });
  for (const m of ["upload", "uploadPhotos", "uploadDocument"]) {
    upClient.sdk[m] = async (...args) => {
      calls.push([m, ...args]);
      return { success: true, request_id: "req_1", job_id: "job_1" };
    };
  }
  upClient.sdk.listUsers = async () => ({ success: true, profiles: [{ username: "default", social_accounts: {} }] });
  upClient.request = async () => {
    throw new Error("Upload-Post API error: no network in checks");
  };
  const server = buildServer(upClient);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "openai-mcp", version: "0.0.0-test" });
  await client.connect(clientTransport);
  const html = (await client.readResource({ uri: STUDIO_URI })).contents[0].text;
  return {
    client,
    calls,
    script: html.slice(html.indexOf("<script>") + 8, html.lastIndexOf("</script>")),
    html,
    async close() {
      await client.close();
      await server.close();
    },
  };
}

// --- the page, as much of it as the widget touches ---------------------------
function element(tag = "div") {
  const listeners = {};
  const el = {
    tagName: tag.toUpperCase(),
    children: [],
    value: "",
    textContent: "",
    hidden: false,
    disabled: false,
    checked: false,
    dataset: {},
    style: {},
    classList: { add() {}, remove() {} },
    setAttribute() {},
    removeAttribute() {},
    load() {},
    appendChild(child) {
      el.children.push(child);
      return child;
    },
    addEventListener(name, fn) {
      (listeners[name] ||= []).push(fn);
    },
    fire(name, event = {}) {
      (listeners[name] || []).forEach((fn) => fn({ target: el, preventDefault() {}, ...event }));
    },
    click() {
      el.fire("click");
    },
    querySelectorAll(selector) {
      assert.equal(selector, "input:checked");
      const out = [];
      const walk = (node) =>
        node.children.forEach((c) => {
          if (c.tagName === "INPUT" && c.checked) out.push(c);
          walk(c);
        });
      walk(el);
      return out;
    },
  };
  Object.defineProperty(el, "innerHTML", {
    get: () => "",
    set: () => {
      el.children = [];
    },
  });
  Object.defineProperty(el, "options", { get: () => el.children });
  return el;
}

/** Loads the widget as ChatGPT would after `open_upload_studio(args)`. */
async function openStudio(s, args, file) {
  const opened = await s.client.callTool({ name: "open_upload_studio", arguments: args });
  const byId = {};
  const toolCalls = [];
  const prompts = [];
  const openai = {
    toolInput: args,
    toolOutput: opened.structuredContent,
    widgetState: null,
    setWidgetState(next) {
      openai.widgetState = next;
    },
    async callTool(name, toolArgs) {
      // What actually crosses the bridge: JSON, so undefined fields are gone.
      const sent = JSON.parse(JSON.stringify(toolArgs));
      toolCalls.push([name, sent]);
      return s.client.callTool({ name, arguments: sent });
    },
    async selectFiles() {
      return [file];
    },
    async getFileDownloadUrl({ fileId }) {
      return { downloadUrl: `https://files.example/${fileId}` };
    },
    async sendFollowUpMessage({ prompt }) {
      prompts.push(prompt);
    },
  };
  const window = {
    openai,
    addEventListener() {},
    requestAnimationFrame: (fn) => fn(),
    setTimeout,
    open() {},
  };
  const document = {
    body: { scrollHeight: 100 },
    getElementById: (id) => (byId[id] ||= element()),
    createElement: (tag) => element(tag),
  };
  new Function("window", "document", s.script)(window, document);
  const idle = async () => {
    for (let i = 0; i < 200 && byId.publishButton.disabled; i += 1) await new Promise((r) => setImmediate(r));
    assert.equal(byId.publishButton.disabled, false, "the Studio action finished");
  };
  return {
    opened,
    els: byId,
    toolCalls,
    prompts,
    async pickFile() {
      byId.libraryButton.click();
      for (let i = 0; i < 50 && byId.fileMeta.textContent === "Nothing selected yet."; i += 1) {
        await new Promise((r) => setImmediate(r));
      }
    },
    async publish() {
      byId.publishButton.click();
      await idle();
    },
    async handOff() {
      byId.handoffButton.click();
      await idle();
    },
  };
}

const KINDS = [
  {
    mediaType: "photos",
    file: { fileId: "f-photo", fileName: "lunch.jpg", mimeType: "image/jpeg" },
    tool: "upload_photos",
    sdk: "uploadPhotos",
    button: "photo",
    platforms: ["facebook"],
  },
  {
    mediaType: "video",
    file: { fileId: "f-video", fileName: "reel.mp4", mimeType: "video/mp4" },
    tool: "upload_video",
    sdk: "upload",
    button: "video",
    platforms: ["instagram"],
  },
  {
    mediaType: "document",
    file: { fileId: "f-doc", fileName: "deck.pdf", mimeType: "application/pdf" },
    tool: "upload_document",
    sdk: "uploadDocument",
    button: "document",
    platforms: ["linkedin"],
  },
];

const s = await connect();

// --- the tool takes the date and says what the button will do ----------------
{
  const tool = (await s.client.listTools()).tools.find((t) => t.name === "open_upload_studio");
  assert.ok(tool.inputSchema.properties.scheduledDate, "open_upload_studio accepts scheduledDate");
  assert.ok(tool.inputSchema.properties.timezone, "open_upload_studio accepts timezone");
  assert.ok(!(tool.inputSchema.required || []).includes("scheduledDate"), "scheduledDate stays optional");
  assert.match(tool.description, /scheduledDate/, "the description tells the model to pass the date");
  assert.match(tool.description, /publishes right away/, "and what happens without it");
}

for (const kind of KINDS) {
  const base = { mediaType: kind.mediaType, user: "default", platforms: kind.platforms, title: "Saturday lunch" };

  // --- with a date: shown, scheduled, never published now --------------------
  {
    const studio = await openStudio(s, { ...base, scheduledDate: WHEN, timezone: ZONE }, kind.file);
    assert.equal(studio.opened.structuredContent.scheduledDate, WHEN);
    assert.equal(studio.opened.structuredContent.timezone, ZONE);
    assert.match(studio.opened.content[0].text, /schedule the post for 2026-12-19T10:30:00\+11:00 \(Australia\/Sydney\), not publish it now/);

    assert.equal(studio.els.publishButton.textContent, `Schedule ${kind.button}`, `${kind.mediaType}: the button says it schedules`);
    assert.equal(studio.els.scheduleNote.hidden, false, `${kind.mediaType}: the date is on screen`);
    assert.equal(studio.els.scheduleNote.textContent, `Scheduled for ${WHEN} (${ZONE}). It will not be published now.`);

    await studio.pickFile();
    assert.equal(studio.els.publishButton.textContent, `Schedule ${kind.button}`, `${kind.mediaType}: still schedules after picking a file`);
    const before = s.calls.length;
    await studio.publish();

    const call = studio.toolCalls.find(([name]) => name === kind.tool);
    assert.ok(call, `${kind.mediaType}: the Studio called ${kind.tool} (got ${studio.toolCalls.map((c) => c[0])}; ${studio.els.result.textContent})`);
    assert.equal(call[1].scheduledDate, WHEN, `${kind.mediaType}: ${kind.tool} carries scheduledDate`);
    assert.equal(call[1].timezone, ZONE, `${kind.mediaType}: ${kind.tool} carries timezone`);

    // ...and it reaches the Upload-Post API call, not only the tool arguments.
    const sdkCall = s.calls.slice(before).find(([name]) => name === kind.sdk);
    assert.ok(sdkCall, `${kind.mediaType}: ${kind.sdk} was called (${studio.els.result.textContent})`);
    const options = sdkCall[sdkCall.length - 1];
    assert.equal(options.scheduledDate, WHEN, `${kind.mediaType}: the API call is scheduled`);
    assert.equal(options.timezone, ZONE);
    assert.match(studio.els.statusText.textContent, /scheduled for 2026-12-19T10:30:00\+11:00 \(Australia\/Sydney\)/i);

    await studio.handOff();
    assert.equal(studio.prompts.length, 1);
    assert.match(studio.prompts[0], /Schedule it, do not publish it now\. scheduledDate: 2026-12-19T10:30:00\+11:00, timezone: Australia\/Sydney/);
  }

  // --- without a date: exactly as before --------------------------------------
  {
    const studio = await openStudio(s, base, kind.file);
    assert.equal(studio.opened.structuredContent.scheduledDate, "");
    assert.equal(studio.opened.structuredContent.timezone, "");
    assert.doesNotMatch(studio.opened.content[0].text, /schedule/i);
    assert.equal(studio.els.publishButton.textContent, `Publish ${kind.button}`);
    assert.equal(studio.els.scheduleNote.hidden, true, `${kind.mediaType}: no date, no note`);

    await studio.pickFile();
    await studio.publish();
    const call = studio.toolCalls.find(([name]) => name === kind.tool);
    assert.ok(call, `${kind.mediaType}: the Studio called ${kind.tool}`);
    assert.ok(!("scheduledDate" in call[1]) && !("timezone" in call[1]), `${kind.mediaType}: no date invented`);

    await studio.handOff();
    assert.doesNotMatch(studio.prompts[0], /Schedule it, do not publish it now/);
    // Every kind reminds ChatGPT to add what was asked in the chat; photos did not.
    assert.match(studio.prompts[0], /Include every option I asked for in this chat \(for example [^)]*scheduledDate\)/);
  }
}

// --- a timezone alone is not a date --------------------------------------------
{
  const opened = await s.client.callTool({
    name: "open_upload_studio",
    arguments: { mediaType: "photos", user: "default", timezone: ZONE, scheduledDate: "   " },
  });
  assert.equal(opened.structuredContent.scheduledDate, "");
  assert.equal(opened.structuredContent.timezone, "");
}

await s.close();
console.log("check-studio-schedule: ok");
