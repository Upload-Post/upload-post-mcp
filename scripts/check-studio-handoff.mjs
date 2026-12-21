#!/usr/bin/env node
/**
 * The Studio's "Send to ChatGPT" no longer loses the user's files.
 *
 * Before: after staging, the Studio asked ChatGPT by a follow-up message to
 * publish the files, said "staged and sent to ChatGPT" and hid the URLs. When
 * ChatGPT did not deliver that message, nothing was published and the user had
 * nothing left to paste (agent feedback, 18-20 December 2026, mostly the
 * ChatGPT iOS app).
 *
 * Now:
 *   - the message for ChatGPT stays on screen with a copy button after every
 *     hand-off, also one that looked fine. The tap and the timing do not change:
 *     production data (10-20 Dec) showed slow staging publishes as often as
 *     fast, so a second tap would cost everyone for no proven gain;
 *   - list_media_uploads lets the model fetch the staged files back, and
 *     open_upload_studio tells it to.
 *
 * The widget's own script runs against a stand-in for the page and for
 * ChatGPT's bridge (window.openai) whose callTool goes to the real tools of
 * this server; the Upload-Post SDK is an in-memory fake. Run after `npm run build`.
 */
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { buildServer } from "../dist/server.js";
import { UploadPostMcpClient } from "../dist/client.js";
import { withLatestBatch } from "../dist/tools/media_uploads.js";

const STUDIO_URI = "ui://upload-post/video-upload-studio.html";

// A clock the test moves forward to stand for slow uploads.
const realNow = Date.now;
let clock = realNow();
Date.now = () => clock;

async function connect(clientName = "openai-mcp") {
  const requests = [];
  const upClient = new UploadPostMcpClient({ apiKey: "test", baseUrl: "https://example.invalid" });
  for (const m of ["upload", "uploadPhotos", "uploadDocument"]) {
    upClient.sdk[m] = async () => ({ success: true, request_id: "req_1", job_id: "job_1" });
  }
  upClient.sdk.listUsers = async () => ({ success: true, profiles: [{ username: "default", social_accounts: {} }] });
  let listing = { success: true, uploads: [], count: 0 };
  upClient.request = async (method, path, options = {}) => {
    requests.push([method, path, options.query]);
    if (method === "GET" && path === "/uploadposts/media-uploads") return listing;
    throw new Error("Upload-Post API error: no network in checks");
  };
  const server = buildServer(upClient);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: clientName, version: "0.0.0-test" });
  await client.connect(clientTransport);
  // Only ChatGPT gets the Studio; other clients still get list_media_uploads.
  const html = clientName === "openai-mcp" ? (await client.readResource({ uri: STUDIO_URI })).contents[0].text : "";
  return {
    client,
    requests,
    setListing(next) {
      listing = next;
    },
    script: html.slice(html.indexOf("<script>") + 8, html.lastIndexOf("</script>")),
    html,
    async close() {
      await client.close();
      await server.close();
    },
  };
}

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
    querySelectorAll() {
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

/**
 * Opens the Studio as ChatGPT would. `stagingMs` is how long staging each file
 * takes; `clipboard` stands for navigator.clipboard (null: none).
 */
async function openStudio(s, args, files, { stagingMs = 0, clipboard = null, followUpThrows = false } = {}) {
  const opened = await s.client.callTool({ name: "open_upload_studio", arguments: args });
  const byId = {};
  const toolCalls = [];
  const prompts = [];
  const copied = [];
  let selection = null;
  const openai = {
    toolInput: args,
    toolOutput: opened.structuredContent,
    widgetState: null,
    setWidgetState(next) {
      openai.widgetState = next;
    },
    async callTool(name, toolArgs) {
      const sent = JSON.parse(JSON.stringify(toolArgs));
      toolCalls.push([name, sent]);
      return s.client.callTool({ name, arguments: sent });
    },
    async selectFiles() {
      return files;
    },
    async getFileDownloadUrl({ fileId }) {
      clock += stagingMs;
      return { downloadUrl: `https://files.example/${fileId}` };
    },
    async sendFollowUpMessage({ prompt }) {
      if (followUpThrows) throw new Error("bridge timeout");
      prompts.push(prompt);
    },
  };
  const window = {
    openai,
    addEventListener() {},
    requestAnimationFrame: (fn) => fn(),
    setTimeout,
    open() {},
    getSelection: () => ({
      removeAllRanges() {
        selection = null;
      },
      addRange(range) {
        selection = range;
      },
    }),
  };
  const document = {
    body: { scrollHeight: 100 },
    getElementById: (id) => (byId[id] ||= element()),
    createElement: (tag) => element(tag),
    createRange: () => ({
      selectNodeContents(node) {
        this.node = node;
      },
    }),
    execCommand: () => false,
  };
  const navigator = clipboard === null ? {} : { clipboard };
  if (clipboard) {
    clipboard.writeText ||= async (text) => {
      copied.push(text);
    };
  }
  new Function("window", "document", "navigator", s.script)(window, document, navigator);
  const settle = async () => {
    for (let i = 0; i < 200; i += 1) await new Promise((r) => setImmediate(r));
  };
  const idle = async () => {
    for (let i = 0; i < 400 && byId.publishButton.disabled; i += 1) await new Promise((r) => setImmediate(r));
    assert.equal(byId.publishButton.disabled, false, "the Studio action finished");
  };
  return {
    opened,
    els: byId,
    toolCalls,
    prompts,
    copied,
    selection: () => selection,
    async pickFiles() {
      byId.libraryButton.click();
      await settle();
    },
    async handOff() {
      byId.handoffButton.click();
      await idle();
    },
    async copy() {
      byId.copyButton.click();
      await settle();
    },
  };
}

const PHOTOS = [
  { fileId: "f-1", fileName: "one.jpg", mimeType: "image/jpeg" },
  { fileId: "f-2", fileName: "two.jpg", mimeType: "image/jpeg" },
  { fileId: "f-3", fileName: "three.jpg", mimeType: "image/jpeg" },
  { fileId: "f-4", fileName: "four.jpg", mimeType: "image/jpeg" },
];
const PHOTO_ARGS = { mediaType: "photos", user: "default", platforms: ["instagram"], title: "Market day" };
const PHOTO_URLS = PHOTOS.map((f) => `https://files.example/${f.fileId}`);

const s = await connect();

// --- fast staging: one tap sends, and the message stays on screen ------------
{
  const studio = await openStudio(s, PHOTO_ARGS, PHOTOS, { stagingMs: 100 });
  await studio.pickFiles();
  assert.match(s.html, /<button id="copyButton" type="button" hidden>Copy message for ChatGPT<\/button>/, "no copy button before anything is staged");
  await studio.handOff();
  assert.equal(studio.prompts.length, 1, "sent on the first tap");
  assert.ok(PHOTO_URLS.every((u) => studio.prompts[0].includes(u)), "with every staged URL");
  assert.ok(
    studio.prompts[0].indexOf(PHOTO_URLS[0]) < studio.prompts[0].indexOf(PHOTO_URLS[3]),
    "in the order the user chose"
  );
  // Before: the URLs were hidden after a send that looked fine.
  assert.equal(studio.els.result.style.display, "block", "the message stays on screen");
  assert.equal(studio.els.result.textContent, studio.prompts[0], "the exact message ChatGPT got");
  assert.equal(studio.els.copyButton.hidden, false, "with a copy button");
  assert.match(studio.els.statusText.textContent, /^Sent to ChatGPT\. If ChatGPT does not answer about your images in a few seconds, tap Copy message for ChatGPT/);
  assert.equal(studio.els.statusText.dataset.tone, "ok");
  assert.doesNotMatch(studio.els.statusText.textContent, /staged and sent/, "no unconditional success line");
}

// --- slow staging: still one tap (no second tap), message kept on screen -----
{
  const studio = await openStudio(s, PHOTO_ARGS, PHOTOS, { stagingMs: 15000 }); // 4 photos = 60 s
  await studio.pickFiles();
  await studio.handOff();
  assert.equal(studio.prompts.length, 1, "sent on the first tap however long staging took");
  assert.doesNotMatch(s.html, /Send to ChatGPT now/, "the button never asks for a second tap");
  assert.equal(studio.els.result.textContent, studio.prompts[0]);
  assert.equal(studio.els.copyButton.hidden, false);
}
{
  const studio = await openStudio(
    s,
    { mediaType: "video", user: "default", platforms: ["tiktok"], title: "Clip" },
    [{ fileId: "f-v", fileName: "clip.mp4", mimeType: "video/mp4" }],
    { stagingMs: 30000 }
  );
  await studio.pickFiles();
  await studio.handOff();
  assert.equal(studio.prompts.length, 1);
  assert.match(studio.prompts[0], /videoPathOrUrl: https:\/\/files\.example\/f-v/);
  assert.match(studio.els.statusText.textContent, /^Sent to ChatGPT\. If ChatGPT does not answer about your video in a few seconds/);
}

// --- the bridge refuses: the message is there to copy -------------------------
{
  const studio = await openStudio(s, PHOTO_ARGS, PHOTOS.slice(0, 1), { followUpThrows: true });
  await studio.pickFiles();
  await studio.handOff();
  assert.equal(studio.prompts.length, 0);
  assert.match(studio.els.statusText.textContent, /could not receive it automatically \(bridge timeout\)\. Copy the message below/);
}

// --- one photo: singular wording ---------------------------------------------
{
  const studio = await openStudio(s, PHOTO_ARGS, PHOTOS.slice(0, 1));
  await studio.pickFiles();
  await studio.handOff();
  assert.match(studio.els.statusText.textContent, /answer about your image in a few seconds/);
}

// --- copy: the clipboard when allowed, a selection when not -------------------
{
  const studio = await openStudio(s, PHOTO_ARGS, PHOTOS.slice(0, 2), { clipboard: {} });
  await studio.pickFiles();
  await studio.handOff();
  await studio.copy();
  assert.deepEqual(studio.copied, [studio.prompts[0]], "copies the whole message ChatGPT was sent");
  assert.equal(studio.els.copyButton.textContent, "Copied");
  assert.equal(studio.els.statusText.textContent, "Copied. Paste it in the chat and send it.");

  // A new staged message relabels the button.
  await studio.handOff();
  assert.equal(studio.els.copyButton.textContent, "Copy message for ChatGPT");
}
{
  const refusing = {
    async writeText() {
      throw new Error("NotAllowedError");
    },
  };
  const studio = await openStudio(s, PHOTO_ARGS, PHOTOS.slice(0, 1), { clipboard: refusing });
  await studio.pickFiles();
  await studio.handOff();
  await studio.copy();
  assert.equal(studio.selection()?.node, studio.els.result, "the message is left selected to copy by hand");
  assert.equal(studio.els.statusText.textContent, "Select the message above, copy it, and paste it in the chat.");
}

// --- a new action hides the previous message --------------------------------
{
  const studio = await openStudio(s, PHOTO_ARGS, PHOTOS.slice(0, 1));
  await studio.pickFiles();
  await studio.handOff();
  assert.equal(studio.els.copyButton.hidden, false);
  studio.els.publishButton.click();
  assert.equal(studio.els.copyButton.hidden, true, "hidden while the next action runs");
  for (let i = 0; i < 400 && studio.els.publishButton.disabled; i += 1) await new Promise((r) => setImmediate(r));
}

// --- open_upload_studio tells the model how to recover -----------------------
{
  const opened = await s.client.callTool({ name: "open_upload_studio", arguments: PHOTO_ARGS });
  assert.match(opened.content[0].text, /pressed Send to ChatGPT in the Studio but no message with the staged media URLs reached you, call list_media_uploads and use its latest_batch\.media_urls/);
}

// --- list_media_uploads -------------------------------------------------------
for (const name of ["openai-mcp", "claude-ai", "claude-code"]) {
  const c = name === "openai-mcp" ? s : await connect(name);
  const tool = (await c.client.listTools()).tools.find((t) => t.name === "list_media_uploads");
  assert.ok(tool, `${name}: list_media_uploads is offered`);
  assert.deepEqual(tool._meta.ui.visibility, ["model", "app"], `${name}: the model can call it`);
  assert.equal(tool.annotations.readOnlyHint, true, `${name}: read only`);
  assert.equal(tool.annotations.destructiveHint, false);
  assert.equal(tool.annotations.openWorldHint, false);
  assert.deepEqual(tool.inputSchema.required ?? [], [], `${name}: no required argument`);
  assert.match(tool.description, /latest_batch/);
  if (c !== s) await c.close();
}
{
  const t0 = Date.parse("2026-12-20T10:00:00Z");
  const at = (sec) => new Date(t0 + sec * 1000).toISOString();
  const up = (id, sec, extra = {}) => ({
    upload_id: id,
    media_type: "image",
    source: "mcp_chatgpt",
    filename: `${id}.jpg`,
    created_at: at(sec),
    media_url: `https://r2.example/get/${id}`,
    ...extra,
  });
  s.setListing({
    success: true,
    count: 6,
    // Newest first, as the API answers.
    uploads: [
      up("c3", 40),
      up("c2", 20),
      up("c1", 0),
      up("old", -3600), // an earlier session, more than 3 min before
      up("v", -30, { media_type: "video" }),
      up("x", -7200, { source: "ffmpeg" }),
    ],
  });
  s.requests.length = 0;
  const res = await s.client.callTool({ name: "list_media_uploads", arguments: { mediaType: "image", limit: 10 } });
  assert.notEqual(res.isError, true, JSON.stringify(res.content));
  assert.deepEqual(s.requests, [["GET", "/uploadposts/media-uploads", { include_url: "true", media_type: "image", limit: 10 }]]);
  const out = res.structuredContent.result ?? res.structuredContent;
  assert.deepEqual(out.latest_batch.upload_ids, ["c1", "c2", "c3"], "the newest selection, oldest first");
  assert.deepEqual(out.latest_batch.media_urls, ["https://r2.example/get/c1", "https://r2.example/get/c2", "https://r2.example/get/c3"]);
  assert.equal(out.latest_batch.count, 3);
  assert.equal(out.latest_batch.staged_at, at(0));
  assert.equal(out.uploads.length, 6, "every upload is still listed");

  s.requests.length = 0;
  await s.client.callTool({ name: "list_media_uploads", arguments: {} });
  assert.deepEqual(s.requests, [["GET", "/uploadposts/media-uploads", { include_url: "true" }]], "no filters invented");

  s.setListing({ success: true, uploads: [], count: 0 });
  const empty = await s.client.callTool({ name: "list_media_uploads", arguments: {} });
  const emptyOut = empty.structuredContent.result ?? empty.structuredContent;
  assert.equal(emptyOut.latest_batch, null);
  assert.match(emptyOut.message, /Nothing staged in the last 24 hours/);

  const bad = await s.client.callTool({ name: "list_media_uploads", arguments: { limit: 500 } });
  assert.equal(bad.isError, true, "limit above 50 is refused");
}
{
  // Grouping rules on their own.
  const t = (sec) => new Date(Date.parse("2026-12-20T10:00:00Z") + sec * 1000).toISOString();
  const kinds = withLatestBatch({
    uploads: [
      { upload_id: "v1", media_type: "video", source: "mcp_chatgpt", created_at: t(10), media_url: "u-v1" },
      { upload_id: "p1", media_type: "image", source: "mcp_chatgpt", created_at: t(5), media_url: "u-p1" },
    ],
  });
  assert.deepEqual(kinds.latest_batch.upload_ids, ["v1"], "a different kind is another selection");
  const sources = withLatestBatch({
    uploads: [
      { upload_id: "a", media_type: "image", source: "mcp_chatgpt", created_at: t(10), media_url: "u-a" },
      { upload_id: "b", media_type: "image", source: "ffmpeg", created_at: t(5), media_url: "u-b" },
    ],
  });
  assert.deepEqual(sources.latest_batch.upload_ids, ["a"], "a different source is another selection");
  const unsorted = withLatestBatch({
    uploads: [
      { upload_id: "first", media_type: "image", source: "s", created_at: t(0), media_url: "u1" },
      { upload_id: "last", media_type: "image", source: "s", created_at: t(60), media_url: "u2" },
    ],
  });
  assert.deepEqual(unsorted.latest_batch.media_urls, ["u1", "u2"], "order comes from created_at, not from the answer");
  assert.equal(withLatestBatch({}).latest_batch, null, "a malformed answer does not throw");
}

await s.close();
Date.now = realNow;
console.log("check-studio-handoff: ok");
