#!/usr/bin/env node
/**
 * Regression check for the embedded composer (`open_composer`, MCP Apps view
 * `ui://upload-post/composer.html`) and the ChatGPT Studio's embed switch.
 *
 * - who gets it: hosts that declare MCP Apps, never ChatGPT (its Studio widget
 *   is its composer), never plain clients;
 * - the resource content item carries `ui.csp.frameDomains` (and `ui.domain`
 *   only for Claude, only when the server URL is known);
 * - the handler asks POST /uploadposts/embed/session with the session's key and
 *   act-as owner, and the one-time code travels only in the result's `_meta`;
 * - the refresh tool is app-only;
 * - UPLOAD_POST_STUDIO_EMBED unset: the ChatGPT Studio resource and result are
 *   byte-identical to scripts/fixtures/chatgpt-studio-resource.json; set: both
 *   CSP forms list the app origin and the result carries a code in `_meta`,
 *   and ChatGPT's tools/list is the same as with the switch off.
 *
 * HTTP is answered by an in-memory axios adapter, so nothing leaves the process.
 * Run after `npm run build`, without UPLOAD_POST_* / OAUTH_ISSUER variables set.
 */
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { buildServer } from "../dist/server.js";
import { UploadPostMcpClient } from "../dist/client.js";
import {
  COMPOSER_META_KEY,
  COMPOSER_SESSION_TOOL,
  COMPOSER_TOOL,
  COMPOSER_VIEW_URI,
  allowedComposerLink,
  buildPrefill,
  claudeSandboxDomain,
  composerUrl,
  encodePrefill,
} from "../dist/tools/composer.js";

const MCP_APP_MIME = "text/html;profile=mcp-app";
const APPS = { extensions: { "io.modelcontextprotocol/ui": { mimeTypes: [MCP_APP_MIME] } } };
const APP = "https://app.upload-post.com";
const STUDIO_URI = "ui://upload-post/video-upload-studio.html";
const STUDIO_FIXTURE = JSON.parse(
  readFileSync(new URL("./fixtures/chatgpt-studio-resource.json", import.meta.url), "utf8")
);

for (const v of ["UPLOAD_POST_APP_URL", "UPLOAD_POST_STUDIO_EMBED", "UPLOAD_POST_MCP_PUBLIC_URL", "OAUTH_ISSUER"]) {
  assert.equal(process.env[v], undefined, `run without ${v} set`);
}

/** axios adapter that records requests and answers embed/session. */
function fakeApi(answer = () => ({ status: 200, data: { success: true, code: "CODE-ONE-TIME-123", expires_in: 300 } })) {
  const calls = [];
  const adapter = async (config) => {
    const header = (name) => (typeof config.headers.get === "function" ? config.headers.get(name) : config.headers[name]);
    const call = {
      method: config.method,
      url: `${config.baseURL ?? ""}${config.url}`,
      body: typeof config.data === "string" ? JSON.parse(config.data) : config.data,
      authorization: header("Authorization"),
      actAs: header("X-Act-As-User"),
    };
    calls.push(call);
    const { status, data } = answer(call);
    return { data, status, statusText: String(status), headers: {}, config, request: {} };
  };
  return { calls, adapter };
}

async function session(clientName, capabilities, { api = fakeApi(), actAsUser, seed = false } = {}) {
  const upClient = new UploadPostMcpClient({ apiKey: "test-key", baseUrl: "https://example.invalid/api", actAsUser });
  upClient.http.defaults.adapter = api.adapter;
  const server = buildServer(upClient, seed ? { name: clientName, version: "1.0.0" } : undefined);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: clientName, version: seed ? "1.0.0" : "0.0.0-test" }, capabilities ? { capabilities } : undefined);
  await client.connect(clientTransport);
  const toolList = (await client.listTools()).tools;
  const tools = new Map(toolList.map((t) => [t.name, t]));
  const resources = (await client.listResources()).resources;
  return {
    client,
    tools,
    toolList,
    resources,
    api,
    call: (name, args = {}) => client.callTool({ name, arguments: args }),
    async close() {
      await client.close();
      await server.close();
    },
  };
}

// --- who sees the composer ---------------------------------------------------------
{
  const claude = await session("claude-ai", APPS);
  const tool = claude.tools.get(COMPOSER_TOOL);
  assert.ok(tool, "an MCP Apps host gets open_composer");
  assert.equal(tool.title, "Open Upload-Post composer");
  assert.equal(tool._meta.ui.resourceUri, COMPOSER_VIEW_URI);
  assert.deepEqual(tool._meta.ui.visibility, ["model", "app"]);
  assert.ok(!/https?:\/\//.test(tool.description), "no URLs in the description");
  for (const field of ["user", "platforms", "mediaType", "title", "description", "firstComment", "scheduledDate", "timezone", "addToQueue", "platformOptions"]) {
    assert.ok(tool.inputSchema.properties[field], `open_composer takes ${field}`);
  }
  assert.deepEqual(tool.inputSchema.properties.mediaType.enum, ["video", "photos", "text"]);
  const refresh = claude.tools.get(COMPOSER_SESSION_TOOL);
  assert.ok(refresh, "the refresh helper is registered for the view");
  assert.deepEqual(refresh._meta.ui.visibility, ["app"], "the refresh helper is for the view only");
  assert.ok(claude.resources.some((r) => r.uri === COMPOSER_VIEW_URI && r.mimeType === MCP_APP_MIME));

  // The direct tools point at the composer for review and local files.
  for (const name of ["upload_video", "upload_photos", "upload_text"]) {
    assert.match(claude.tools.get(name).description, /open_composer/, `${name} mentions open_composer to MCP Apps hosts`);
  }
  assert.match(claude.tools.get("upload_video").description, /call `open_composer`/, "local-file guidance names the composer");
  assert.match(claude.tools.get("create_media_upload").description, /open_composer/);
  const withView = [...claude.tools.keys()];
  await claude.close();

  for (const [name, caps] of [
    ["claude-ai", undefined],
    ["cursor-vscode", undefined],
    ["Claude Code", { extensions: { "io.modelcontextprotocol/ui": { mimeTypes: ["text/html+other"] } } }],
  ]) {
    const s = await session(name, caps);
    assert.ok(!s.tools.has(COMPOSER_TOOL) && !s.tools.has(COMPOSER_SESSION_TOOL), `${name} without MCP Apps: no composer tools`);
    assert.ok(!s.resources.some((r) => r.uri === COMPOSER_VIEW_URI), `${name} without MCP Apps: no composer resource`);
    for (const t of ["upload_video", "upload_photos", "upload_text", "create_media_upload"]) {
      assert.doesNotMatch(s.tools.get(t).description, /open_composer/, `${name}: ${t} does not name a tool it lacks`);
    }
    assert.ok(withView.includes("upload_video") && s.tools.has("upload_video"));
    await s.close();
  }

  for (const caps of [APPS, undefined]) {
    const chatgpt = await session("openai-mcp", caps);
    assert.ok(!chatgpt.tools.has(COMPOSER_TOOL) && !chatgpt.tools.has(COMPOSER_SESSION_TOOL), "ChatGPT never gets the composer tools");
    const uris = chatgpt.resources.map((r) => r.uri);
    assert.ok(uris.includes(STUDIO_URI), "ChatGPT keeps its Studio");
    assert.ok(!uris.includes(COMPOSER_VIEW_URI), "ChatGPT does not list the composer view");
    await assert.rejects(chatgpt.client.readResource({ uri: COMPOSER_VIEW_URI }), "ChatGPT cannot read the composer view");
    await chatgpt.close();
  }

  process.env.UPLOAD_POST_MCP_APPS = "off";
  const off = await session("claude-ai", APPS);
  assert.ok(!off.tools.has(COMPOSER_TOOL), "UPLOAD_POST_MCP_APPS=off turns the composer off");
  await off.close();
  delete process.env.UPLOAD_POST_MCP_APPS;
}

// --- the resource: frameDomains on the content item, ui.domain only for Claude -----
{
  const s = await session("claude-ai", APPS);
  const read = await s.client.readResource({ uri: COMPOSER_VIEW_URI });
  const item = read.contents[0];
  assert.equal(item.mimeType, MCP_APP_MIME);
  assert.deepEqual(item._meta.ui.csp.frameDomains, [APP], "the content item lets the view frame the app");
  assert.deepEqual(item._meta.ui.csp.connectDomains, [], "the view itself fetches nothing");
  assert.equal(item._meta.ui.domain, undefined, "no ui.domain while the server URL is unknown");
  const html = item.text;
  assert.ok(html.includes(`var APP_ORIGIN = "${APP}"`), "the view knows the app origin");
  for (const needle of [
    "ui/initialize",
    "sandbox.csp.frameDomains",
    "ui/open-link",
    "ui/update-model-context",
    "ui/message",
    "ui/notifications/size-changed",
    "event.origin === APP_ORIGIN",
    "upload-post:resize",
    "upload-post:published",
    "upload-post:error",
    "upload-post:prefill",
    "upload-post:theme",
    '&theme=" + theme',
    "upload-post:open-link",
    "allowedComposerLink(d.url, APP_ORIGIN)",
    "pending_approval",
    "ui/request-display-mode",
    "MIN_HEIGHT = 640",
    COMPOSER_SESSION_TOOL,
  ]) {
    assert.ok(html.includes(needle), `the view handles ${needle}`);
  }
  new Function(html.match(/<script>([\s\S]*?)<\/script>/)[1]); // parses
  await s.close();

  process.env.UPLOAD_POST_MCP_PUBLIC_URL = "https://mcp.example.com/mcp";
  process.env.UPLOAD_POST_APP_URL = "https://compose.example.com/some/path";
  const claude = await session("claude-ai", APPS);
  const c = (await claude.client.readResource({ uri: COMPOSER_VIEW_URI })).contents[0];
  assert.equal(c._meta.ui.domain, claudeSandboxDomain("https://mcp.example.com/mcp"), "Claude gets its sandbox host");
  assert.match(c._meta.ui.domain, /^[0-9a-f]{32}\.claudemcpcontent\.com$/);
  assert.deepEqual(c._meta.ui.csp.frameDomains, ["https://compose.example.com"], "UPLOAD_POST_APP_URL, origin only");
  await claude.close();
  const other = await session("some-ide", APPS);
  const o = (await other.client.readResource({ uri: COMPOSER_VIEW_URI })).contents[0];
  assert.equal(o._meta.ui.domain, undefined, "other hosts: no Claude-format domain");
  await other.close();
  delete process.env.UPLOAD_POST_MCP_PUBLIC_URL;
  delete process.env.UPLOAD_POST_APP_URL;
  // The hosted server: OAUTH_ISSUER gives the URL users add, and the sandbox host
  // must be the one the web app allows in its frame-ancestors.
  process.env.OAUTH_ISSUER = "https://mcp.upload-post.com/";
  const hosted = await session("claude-ai", APPS);
  const h = (await hosted.client.readResource({ uri: COMPOSER_VIEW_URI })).contents[0];
  assert.equal(h._meta.ui.domain, "6afa9cdea1e7a0ec987cda2a5c0e3cd9.claudemcpcontent.com", "same host as the web app's frame-ancestors");
  await hosted.close();
  delete process.env.OAUTH_ISSUER;
  // The documented example: https://example.com/mcp -> c3d80a4e...
  assert.equal(claudeSandboxDomain("https://example.com/mcp"), "c3d80a4ed901ee05b21755a88273b4a4.claudemcpcontent.com");
}

// --- the handler: auth, act-as, code only in _meta ----------------------------------
{
  const s = await session("claude-ai", APPS, { actAsUser: "owner@example.com" });
  const res = await s.call(COMPOSER_TOOL, {
    user: "brand",
    platforms: ["tiktok", "youtube"],
    title: "Hello",
    scheduledDate: "2026-12-25T10:00:00Z",
    timezone: "Europe/Madrid",
    platformOptions: {
      tiktokCoverTimestamp: 3000,
      tiktokPrivacyLevel: "SELF_ONLY",
      youtubePrivacyStatus: "unlisted",
      youtubeTags: ["a", "b"],
      youtubeSubtitles: [{ language: "en", url: "https://x.test/a.srt" }],
      title: "ignored: the top-level title wins",
    },
  });
  assert.ok(!res.isError, JSON.stringify(res));
  assert.equal(s.api.calls.length, 1, "one call to the API");
  const call = s.api.calls[0];
  assert.equal(call.method, "post");
  assert.equal(call.url, "https://example.invalid/api/uploadposts/embed/session");
  assert.equal(call.authorization, "Apikey test-key", "the session's API key");
  assert.equal(call.actAs, "owner@example.com", "acting as the team owner, like every other call");
  assert.deepEqual(call.body, { profile: "brand" });
  const meta = res._meta[COMPOSER_META_KEY];
  assert.equal(meta.code, "CODE-ONE-TIME-123");
  assert.equal(meta.expires_in, 300);
  assert.ok(meta.expires_at > Date.now() + 290_000, "expires_at in epoch ms");
  assert.equal(meta.app_origin, APP);
  assert.equal(meta.path, "/embed/compose");
  const visible = JSON.stringify({ content: res.content, structuredContent: res.structuredContent });
  assert.ok(!visible.includes("CODE-ONE-TIME-123"), "the code never reaches content or structuredContent");
  assert.match(res.content[0].text, /composer is open/);
  assert.match(res.content[0].text, /youtubeSubtitles/, "options left out are named for the model");
  const sc = res.structuredContent;
  assert.equal(sc.view, "composer");
  assert.deepEqual(sc.prefill, {
    user: "brand",
    platforms: ["tiktok", "youtube"],
    post_type: "video",
    title: "Hello",
    scheduledDate: "2026-12-25T10:00:00Z",
    timezone: "Europe/Madrid",
    tiktokCoverTimestamp: 3000,
    tiktokPrivacyLevel: "SELF_ONLY",
    youtubePrivacyStatus: "unlisted",
    youtubeTags: ["a", "b"],
  });
  assert.deepEqual(sc.not_prefilled, ["youtubeSubtitles"]);

  // The refresh helper: a fresh code, again only in _meta.
  const fresh = await s.call(COMPOSER_SESSION_TOOL, { user: "brand" });
  assert.equal(fresh._meta[COMPOSER_META_KEY].code, "CODE-ONE-TIME-123");
  assert.ok(!JSON.stringify({ c: fresh.content, s: fresh.structuredContent }).includes("CODE-ONE-TIME-123"));
  assert.equal(s.api.calls.length, 2);
  await s.close();

  // No profile: the body is empty and the composer lets the user pick.
  const plain = await session("claude-ai", APPS);
  await plain.call(COMPOSER_TOOL, { mediaType: "text", title: "Hi" });
  assert.deepEqual(plain.api.calls[0].body, {});
  assert.equal(plain.api.calls[0].actAs, undefined, "no act-as header without an owner");
  await plain.close();

  // API errors surface as tool errors, without a code.
  const missing = await session("claude-ai", APPS, {
    api: fakeApi(() => ({ status: 404, data: { success: false, error: "profile_not_found" } })),
  });
  const err = await missing.call(COMPOSER_TOOL, { user: "nope" });
  assert.equal(err.isError, true);
  assert.match(err.content[0].text, /profile_not_found/);
  assert.equal(err._meta, undefined);
  await missing.close();
}

// --- links the composer may ask the view to open -----------------------------------
{
  const ok = (u) => allowedComposerLink(u, APP);
  assert.ok(ok("https://app.upload-post.com/pricing"));
  assert.ok(ok("https://www.upload-post.com/help") && ok("https://www.tiktok.com/@a/video/1") && ok("https://youtu.be/x"));
  assert.ok(!ok("http://www.tiktok.com/"), "https only");
  assert.ok(!ok("https://tiktok.com.evil.test/"), "suffix match on the host, not the string");
  assert.ok(!ok("https://evil.test/?u=upload-post.com"));
  assert.ok(!ok("https://user:pw@upload-post.com/"));
  assert.ok(!ok("javascript:alert(1)") && !ok("not a url"));
}

// --- prefill helpers ---------------------------------------------------------------
{
  const { prefill, dropped } = buildPrefill({
    mediaType: "photos",
    mediaUrls: ["https://cdn.test/1.jpg", "file:///etc/passwd", "https://cdn.test/2.jpg"],
    platformOptions: { pinterestBoardId: "123", nested: { a: 1 }, long: "x".repeat(20_001) },
  });
  assert.deepEqual(prefill, { post_type: "photos", photos: ["https://cdn.test/1.jpg", "https://cdn.test/2.jpg"], pinterestBoardId: "123" });
  assert.deepEqual(buildPrefill({ mediaUrls: ["https://cdn.test/v.mp4", "https://cdn.test/w.mp4"] }).prefill, {
    post_type: "video",
    video: "https://cdn.test/v.mp4",
  });
  assert.deepEqual(dropped, ["nested", "long"]);
  const encoded = encodePrefill({ title: "Ñandú 🚀" });
  assert.ok(/^[A-Za-z0-9_-]+$/.test(encoded), "base64url");
  assert.deepEqual(JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")), { title: "Ñandú 🚀" });
  assert.equal(composerUrl("C D", { a: 1 }), `${APP}/embed/compose#code=C+D&prefill=${encodePrefill({ a: 1 })}`);
}

// --- ChatGPT Studio: switch off = unchanged, on = composer inside ---------------------
async function studioCapture() {
  const s = await session("openai-mcp", undefined, { seed: true });
  const list = (await s.client.listResources()).resources;
  const read = await s.client.readResource({ uri: STUDIO_URI });
  const call = await s.call("open_upload_studio", { user: "u", platforms: ["tiktok"], title: "t" });
  const tools = JSON.stringify(JSON.parse(JSON.stringify(s.toolList)), null, 1);
  await s.close();
  return { list, read, call, tools, api: s.api };
}
{
  const off = await studioCapture();
  // ChatGPT always lists the social accounts view too; the Studio itself is unchanged.
  const offList = off.list.filter((r) => r.uri !== "ui://upload-post/social-accounts.html");
  // After a deliberate change to the Studio widget: UPDATE_STUDIO_FIXTURE=1 rewrites the fixture.
  if (process.env.UPDATE_STUDIO_FIXTURE) {
    const fresh = JSON.parse(JSON.stringify({ list: offList, read: off.read, call: off.call }));
    writeFileSync(new URL("./fixtures/chatgpt-studio-resource.json", import.meta.url), JSON.stringify(fresh, null, 1) + "\n");
    Object.assign(STUDIO_FIXTURE, fresh);
  }
  assert.equal(
    JSON.stringify({ list: offList, read: off.read, call: off.call }, null, 1),
    JSON.stringify(STUDIO_FIXTURE, null, 1),
    "UPLOAD_POST_STUDIO_EMBED unset: Studio resource and result byte-identical"
  );
  assert.equal(off.api.calls.length, 0, "switch off: no session minted");

  process.env.UPLOAD_POST_STUDIO_EMBED = "on";
  const on = await studioCapture();
  delete process.env.UPLOAD_POST_STUDIO_EMBED;
  assert.equal(on.tools, off.tools, "switch on: ChatGPT's tools/list does not change");
  const item = on.read.contents[0];
  assert.equal(item.mimeType, "text/html+skybridge");
  assert.deepEqual(item._meta.ui.csp.frameDomains, [APP], "MCP Apps CSP form");
  assert.deepEqual(item._meta["openai/widgetCSP"].frame_domains, [APP], "Apps SDK CSP form");
  assert.deepEqual(
    item._meta["openai/widgetCSP"].connect_domains,
    STUDIO_FIXTURE.read.contents[0]._meta["openai/widgetCSP"].connect_domains,
    "the staging domains stay"
  );
  assert.ok(item.text.includes('id="upComposer"') && item.text.includes("openai:set_globals"), "the widget frames the composer");
  assert.ok(item.text.includes('id="publishButton"'), "the Studio form stays as the fallback");
  assert.ok(item.text.includes('hash += "&theme=" + openai.theme'), "the composer follows ChatGPT's theme");
  for (const sc of item.text.matchAll(/<script>([\s\S]*?)<\/script>/g)) new Function(sc[1]);
  assert.deepEqual(on.call.structuredContent, STUDIO_FIXTURE.call.structuredContent, "same structuredContent");
  assert.deepEqual(on.call.content, STUDIO_FIXTURE.call.content, "same text for the model");
  const meta = on.call._meta[COMPOSER_META_KEY];
  assert.equal(meta.code, "CODE-ONE-TIME-123");
  assert.deepEqual(meta.prefill, {
    user: "u",
    platforms: ["tiktok"],
    post_type: "video",
    title: "t",
    description: "t",
    instagramMediaType: "REELS",
  });
  assert.deepEqual(on.api.calls.map((c) => c.body), [{ profile: "u" }]);
}

console.log("check-composer-view: ok");
