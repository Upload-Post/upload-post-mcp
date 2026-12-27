import { createHash } from "node:crypto";
import { z } from "zod";
import type { McpServer, RegisteredResource, RegisteredTool } from "@modelcontextprotocol/server";
import type { UploadPostMcpClient } from "../client.js";
import { MCP_APP_MIME_TYPE, type SessionContext } from "../client_profile.js";
import { fail, PhotoPlatform, REDDIT_UNAVAILABLE, TextPlatform, VideoPlatform } from "../schemas.js";

/**
 * "Upload-Post composer": an MCP Apps view (SEP-1865, `text/html;profile=mcp-app`)
 * that frames the web app's own composer (`/embed/compose`), prefilled with the
 * post the user asked for. The user sees and changes every option there and
 * publishes from it; the server never publishes anything for this tool.
 *
 * The web app signs in with a one-time code from POST /uploadposts/embed/session.
 * The code goes in the result's `_meta` (for the view), never in `content` or
 * `structuredContent` (which the model reads). Codes are single use and expire
 * after a few minutes, so the view asks an app-only tool for a fresh one when
 * it opens late, reloads, or the composer reports the code was refused.
 *
 * Only advertised to hosts that declare MCP Apps in `initialize` and are not
 * ChatGPT (see buildServer). ChatGPT gets the same composer inside its Studio
 * widget behind UPLOAD_POST_STUDIO_EMBED (see upload_studio.ts).
 */

export const COMPOSER_VIEW_URI = "ui://upload-post/composer.html";
export const COMPOSER_TOOL = "open_composer";
export const COMPOSER_SESSION_TOOL = "create_composer_session";
/** Key of the result `_meta` entry that carries the one-time code. */
export const COMPOSER_META_KEY = "upload-post/composer";
export const COMPOSER_PATH = "/embed/compose";
export const DEFAULT_APP_URL = "https://app.upload-post.com";

/** Origin of the web app that serves the composer (UPLOAD_POST_APP_URL). */
export function appOrigin(): string {
  const raw = process.env.UPLOAD_POST_APP_URL?.trim() || DEFAULT_APP_URL;
  try {
    const url = new URL(raw);
    if (url.protocol === "https:" || url.protocol === "http:") return url.origin;
  } catch {
    /* fall through */
  }
  return DEFAULT_APP_URL;
}

/** UPLOAD_POST_STUDIO_EMBED: the ChatGPT Studio frames the composer (default off). */
export function studioEmbedEnabled(): boolean {
  return /^(1|true|yes|on)$/i.test(process.env.UPLOAD_POST_STUDIO_EMBED?.trim() ?? "");
}

/**
 * Public URL of this MCP server as users add it to their client (no trailing
 * slash): UPLOAD_POST_MCP_PUBLIC_URL, else `<OAUTH_ISSUER>/mcp` on the hosted
 * server, else none (stdio).
 */
export function publicServerUrl(): string | undefined {
  const explicit = process.env.UPLOAD_POST_MCP_PUBLIC_URL?.trim();
  if (explicit) return explicit.replace(/\/$/, "");
  const issuer = process.env.OAUTH_ISSUER?.trim().replace(/\/$/, "");
  return issuer ? `${issuer}/mcp` : undefined;
}

/**
 * Claude serves each connector's views from `<sha256(server URL)[:32]>.claudemcpcontent.com`
 * when the resource sets that as `ui.domain`; without it the sandbox host changes
 * per conversation and the web app (which lists the exact host in its
 * frame-ancestors) cannot be framed. Other hosts have their own formats, so
 * the domain is only set for Claude and only when the server URL is known.
 */
export function claudeSandboxDomain(serverUrl: string): string {
  return `${createHash("sha256").update(serverUrl).digest("hex").slice(0, 32)}.claudemcpcontent.com`;
}

function isClaude(ctx: SessionContext): boolean {
  return /claude/i.test(ctx.profile?.name ?? "");
}

/** `_meta` for the composer resource's content item (where hosts read it). */
export function composerResourceMeta(ctx: SessionContext): { ui: Record<string, unknown> } {
  const ui: Record<string, unknown> = {
    prefersBorder: false,
    // The view itself fetches nothing: tool calls go through the host. It only
    // frames the web app.
    csp: { connectDomains: [], resourceDomains: [], frameDomains: [appOrigin()] },
  };
  const serverUrl = publicServerUrl();
  if (serverUrl && isClaude(ctx)) ui.domain = claudeSandboxDomain(serverUrl);
  return { ui };
}

// --- prefill -------------------------------------------------------------------

const ComposerMediaType = z.enum(["video", "photos", "text"]);
const ComposerPlatform = z
  .enum([
    ...new Set([...VideoPlatform.options, ...PhotoPlatform.options, ...TextPlatform.options]),
  ] as [string, ...string[]])
  .describe(`Target social platform. ${REDDIT_UNAVAILABLE}`);

export interface ComposerArgs {
  user?: string;
  platforms?: string[];
  mediaType?: "video" | "photos" | "text";
  title?: string;
  description?: string;
  firstComment?: string;
  scheduledDate?: string;
  timezone?: string;
  addToQueue?: boolean;
  mediaUrls?: string[];
  platformOptions?: Record<string, unknown>;
}

export type PrefillValue = string | number | boolean | Array<string | number | boolean>;

// What the composer accepts in a prefill: a flat object of scalars or lists of
// scalars, bounded. Anything else would make it drop the whole prefill.
const MAX_KEYS = 200;
const MAX_KEY_LENGTH = 100;
const MAX_STRING = 20_000;
const MAX_LIST = 50;

function isScalar(v: unknown): v is string | number | boolean {
  return (
    (typeof v === "string" && v.length <= MAX_STRING) ||
    typeof v === "boolean" ||
    (typeof v === "number" && Number.isFinite(v))
  );
}

function acceptable(v: unknown): v is PrefillValue {
  return isScalar(v) || (Array.isArray(v) && v.length <= MAX_LIST && v.every(isScalar));
}

/**
 * The composer prefill: the upload tools' argument names, with `platformOptions`
 * flattened (camelCase keys, as the public API and SDK name them). Options the
 * composer cannot take in a prefill (nested objects such as subtitle lists) are
 * returned in `dropped`, so the model can tell the user to set them there.
 */
export function buildPrefill(args: ComposerArgs): { prefill: Record<string, PrefillValue>; dropped: string[] } {
  const prefill: Record<string, PrefillValue> = {};
  const dropped: string[] = [];
  const put = (key: string, value: unknown): void => {
    if (value === undefined || value === null || value === "") return;
    if (Array.isArray(value) && value.length === 0) return;
    if (Object.keys(prefill).length >= MAX_KEYS || key.length > MAX_KEY_LENGTH || !acceptable(value)) {
      dropped.push(key);
      return;
    }
    prefill[key] = value;
  };
  const mediaType = args.mediaType ?? "video";
  put("user", args.user?.trim());
  put("platforms", args.platforms);
  put("post_type", mediaType);
  put("title", args.title);
  put("description", args.description);
  put("firstComment", args.firstComment);
  put("scheduledDate", args.scheduledDate);
  put("timezone", args.timezone);
  put("addToQueue", args.addToQueue);
  const urls = (args.mediaUrls ?? []).filter((u) => typeof u === "string" && /^https:\/\//i.test(u.trim()));
  if (mediaType === "video") put("video", urls[0]);
  else if (mediaType === "photos") put("photos", urls);
  for (const [key, value] of Object.entries(args.platformOptions ?? {})) {
    // The top-level fields win over a same-named option.
    if (key in prefill) continue;
    put(key, value);
  }
  return { prefill, dropped };
}

/**
 * Hosts whose pages the composer may ask the view to open (`upload-post:open-link`):
 * Upload-Post's own and the networks it publishes to. Anything else is ignored.
 */
export const OPEN_LINK_HOSTS = [
  "upload-post.com",
  "tiktok.com",
  "instagram.com",
  "facebook.com",
  "youtube.com",
  "youtu.be",
  "linkedin.com",
  "x.com",
  "twitter.com",
  "threads.net",
  "threads.com",
  "pinterest.com",
  "reddit.com",
  "bsky.app",
  "business.google.com",
  "t.me",
  "telegram.org",
  "discord.com",
];

/** Whether the view may open `url` for the composer (https, allowed host or a subdomain). */
export function allowedComposerLink(url: string, appOriginValue: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.origin === appOriginValue) return true;
  if (parsed.protocol !== "https:" || parsed.username || parsed.password) return false;
  const host = parsed.hostname.toLowerCase();
  return OPEN_LINK_HOSTS.some((h) => host === h || host.endsWith(`.${h}`));
}

/** base64url of the UTF-8 JSON, as the composer reads it from `#prefill=`. */
export function encodePrefill(prefill: Record<string, unknown>): string {
  return Buffer.from(JSON.stringify(prefill), "utf8").toString("base64url");
}

/** Full composer URL for a code (and prefill). */
export function composerUrl(code: string, prefill?: Record<string, unknown>): string {
  const hash = new URLSearchParams({ code });
  if (prefill && Object.keys(prefill).length) hash.set("prefill", encodePrefill(prefill));
  return `${appOrigin()}${COMPOSER_PATH}#${hash.toString()}`;
}

export interface ComposerSessionMeta {
  code: string;
  expires_in: number;
  /** Epoch ms, server clock. */
  expires_at: number;
  app_origin: string;
  path: string;
}

/** Mint a one-time code and wrap it for a result's `_meta`. */
export async function mintComposerSession(
  client: UploadPostMcpClient,
  profile?: string
): Promise<ComposerSessionMeta> {
  const session = await client.createEmbedSession(profile?.trim() || undefined);
  return {
    code: session.code,
    expires_in: session.expires_in,
    expires_at: Date.now() + session.expires_in * 1000,
    app_origin: appOrigin(),
    path: COMPOSER_PATH,
  };
}

function platformList(ids: string[] | undefined): string {
  return ids?.length ? ids.join(", ") : "the platforms the user picks";
}

export function composerSummary(args: ComposerArgs, dropped: string[]): string {
  const kind = args.mediaType === "photos" ? "photo post" : args.mediaType === "text" ? "text post" : "video post";
  return (
    `The Upload-Post composer is open in the chat with a ${kind} for ${platformList(args.platforms)}` +
    (args.user ? ` (profile "${args.user}")` : "") +
    ". The user reviews or changes the options, adds the media if needed and publishes from the composer; nothing is published until they do. " +
    "When they publish, the view adds the request_id to the conversation." +
    (dropped.length
      ? ` Not carried into the composer (set them there): ${dropped.join(", ")}.`
      : "")
  );
}

// --- registration ----------------------------------------------------------------

export interface ComposerViewHandles {
  tool: RegisteredTool;
  sessionTool: RegisteredTool;
  resource: RegisteredResource;
}

export const OPEN_COMPOSER_DESCRIPTION =
  "Open Upload-Post's post composer inside the chat, prefilled with the post: profile, platforms, caption, description, first comment, schedule or queue, and per-platform options such as TikTok privacy and cover frame, YouTube privacy, Instagram format, Pinterest board or Facebook Page. " +
  "The user sees every option, can change any of them, adds the video or images from their computer, and publishes or schedules from the composer; this tool publishes nothing by itself. " +
  "Use it when the user wants to review or adjust the post before it goes out, when an option depends on seeing the media (such as a cover frame), or when the media is a file on the user's computer or attached in the chat. " +
  "When every option is known and the media is a public HTTPS URL, upload_video, upload_photos and upload_text publish directly. " +
  "`platformOptions` takes the same keys as in upload_video / upload_photos / upload_text.";

export function registerComposerView(
  server: McpServer,
  client: UploadPostMcpClient,
  ctx: SessionContext
): ComposerViewHandles {
  const resource = server.registerResource(
    "upload-post-composer",
    COMPOSER_VIEW_URI,
    {
      title: "Upload-Post composer",
      description: "Upload-Post's post composer, embedded in the chat and prefilled with the post.",
      mimeType: MCP_APP_MIME_TYPE,
      _meta: composerResourceMeta({}),
    },
    async (uri) => ({
      contents: [
        {
          uri: uri.href,
          mimeType: MCP_APP_MIME_TYPE,
          text: composerViewHtml(appOrigin()),
          // Hosts read `ui` (csp.frameDomains, domain) from the content item.
          _meta: composerResourceMeta(ctx),
        },
      ],
    })
  );

  const tool = server.registerTool(
    COMPOSER_TOOL,
    {
      title: "Open Upload-Post composer",
      description: OPEN_COMPOSER_DESCRIPTION,
      inputSchema: z.object({
        user: z
          .string()
          .optional()
          .describe("Profile name (Upload-Post user) from list_users. Omit to let the user pick it in the composer."),
        platforms: z.array(ComposerPlatform).optional().describe("Platforms to preselect, e.g. ['tiktok','instagram']."),
        mediaType: ComposerMediaType.optional().describe(
          "Kind of post: \"video\" (default), \"photos\" (one image or a carousel) or \"text\"."
        ),
        title: z.string().optional().describe("Caption / title."),
        description: z.string().optional().describe("Description for the platforms that take one."),
        firstComment: z.string().optional().describe("Comment posted under the post right after publishing."),
        scheduledDate: z.string().optional().describe("ISO 8601 date to schedule the post, e.g. '2026-12-25T10:00:00Z'."),
        timezone: z.string().optional().describe("IANA timezone for scheduledDate, e.g. 'Europe/Madrid'."),
        addToQueue: z.boolean().optional().describe("Preselect adding the post to the profile's posting queue."),
        mediaUrls: z
          .array(z.string())
          .optional()
          .describe("Public HTTPS URLs of the media to attach, when there are any (video: the first one)."),
        platformOptions: z
          .record(z.string(), z.unknown())
          .optional()
          .describe(
            "Per-platform options as a flat object with the upload tools' camelCase keys, e.g. { tiktokPrivacyLevel: 'SELF_ONLY', tiktokCoverTimestamp: 3000, youtubePrivacyStatus: 'unlisted', pinterestBoardId: '123', facebookPageId: '456', instagramMediaType: 'REELS' }."
          ),
      }),
      annotations: {
        title: "Open Upload-Post composer",
        readOnlyHint: true,
        openWorldHint: false,
        destructiveHint: false,
      },
      _meta: {
        ui: { resourceUri: COMPOSER_VIEW_URI, visibility: ["model", "app"] },
        // Legacy flat key, still read by hosts on earlier drafts of the spec.
        "ui/resourceUri": COMPOSER_VIEW_URI,
      },
    },
    async (args) => {
      const input = args as ComposerArgs;
      const { prefill, dropped } = buildPrefill(input);
      let session: ComposerSessionMeta;
      try {
        session = await mintComposerSession(client, input.user);
      } catch (err) {
        return fail(err);
      }
      process.stderr.write(
        `[upload-post-mcp] composer opened media=${input.mediaType ?? "video"} platforms=${(input.platforms ?? []).length} ` +
          `client=${ctx.profile?.name ?? "unknown"}\n`
      );
      return {
        content: [{ type: "text" as const, text: composerSummary(input, dropped) }],
        structuredContent: {
          view: "composer",
          mediaType: input.mediaType ?? "video",
          prefill,
          ...(dropped.length ? { not_prefilled: dropped } : {}),
        },
        // Only for the view: the one-time code that signs the composer in.
        _meta: { [COMPOSER_META_KEY]: session },
      };
    }
  );

  const sessionTool = server.registerTool(
    COMPOSER_SESSION_TOOL,
    {
      title: "Refresh composer session",
      description:
        "Create a new one-time sign-in code for the embedded Upload-Post composer. Called by the composer view when its code expired or was already used.",
      inputSchema: z.object({
        user: z.string().optional().describe("Profile the composer was opened for."),
      }),
      annotations: {
        title: "Refresh composer session",
        readOnlyHint: true,
        openWorldHint: false,
        destructiveHint: false,
      },
      // Only the view calls it.
      _meta: { ui: { visibility: ["app"] } },
    },
    async (args) => {
      const { user } = args as { user?: string };
      try {
        const session = await mintComposerSession(client, user);
        return {
          content: [{ type: "text" as const, text: "Composer session created." }],
          structuredContent: { expires_in: session.expires_in },
          _meta: { [COMPOSER_META_KEY]: session },
        };
      } catch (err) {
        return fail(err);
      }
    }
  );

  return { tool, sessionTool, resource };
}

// --- the view ------------------------------------------------------------------------

/** Prefill longer than this (base64url chars) goes by postMessage instead of the URL. */
const MAX_HASH_PREFILL = 6000;

export function composerViewHtml(origin: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>Upload-Post composer</title>
<style>
  :root {
    --bg: var(--color-background-primary, #ffffff);
    --bg2: var(--color-background-secondary, #f5f5f4);
    --fg: var(--color-text-primary, #1c1917);
    --fg2: var(--color-text-secondary, #57534e);
    --line: var(--color-border-primary, #e7e5e4);
    --ok: var(--color-text-success, #15803d);
    --danger: var(--color-text-danger, #b91c1c);
    --accent: #2563eb;
    --radius: var(--border-radius-md, 10px);
    color-scheme: light dark;
  }
  @media (prefers-color-scheme: dark) {
    :root:not([data-theme="light"]) {
      --bg: var(--color-background-primary, #1c1917);
      --bg2: var(--color-background-secondary, #292524);
      --fg: var(--color-text-primary, #fafaf9);
      --fg2: var(--color-text-secondary, #a8a29e);
      --line: var(--color-border-primary, #44403c);
      --ok: var(--color-text-success, #4ade80);
      --danger: var(--color-text-danger, #f87171);
      --accent: #60a5fa;
    }
  }
  :root[data-theme="dark"] {
    --bg: var(--color-background-primary, #1c1917);
    --bg2: var(--color-background-secondary, #292524);
    --fg: var(--color-text-primary, #fafaf9);
    --fg2: var(--color-text-secondary, #a8a29e);
    --line: var(--color-border-primary, #44403c);
    --ok: var(--color-text-success, #4ade80);
    --danger: var(--color-text-danger, #f87171);
    --accent: #60a5fa;
  }
  * { box-sizing: border-box; }
  html, body { margin: 0; background: var(--bg); color: var(--fg); }
  body { font: 14px/1.4 var(--font-sans, system-ui, -apple-system, "Segoe UI", sans-serif); }
  #status { display: flex; align-items: center; gap: 8px; padding: 10px 14px; font-size: 13px; color: var(--fg2); }
  #status:empty, #status[hidden] { display: none; }
  #status.error { color: var(--danger); }
  #frameBox:empty { display: none; }
  #tools { display: flex; justify-content: flex-end; padding: 6px 10px 0; }
  #tools[hidden] { display: none; }
  #tools button { font-size: 12px; padding: 4px 10px; }
  #frame { display: block; width: 100%; height: 640px; min-height: 640px; border: 0; background: var(--bg); }
  .card { margin: 10px; padding: 12px 14px; border: 1px solid var(--line); border-radius: var(--radius); background: var(--bg); }
  .card[hidden] { display: none; }
  .card p { margin: 0 0 10px; }
  .title { font-weight: 600; }
  .title.ok { color: var(--ok); }
  .muted { color: var(--fg2); font-size: 12px; word-break: break-all; }
  .actions { display: flex; gap: 8px; flex-wrap: wrap; }
  button { font: inherit; cursor: pointer; border-radius: 8px; padding: 6px 12px; border: 1px solid var(--line); background: var(--bg2); color: var(--fg); }
  button.primary { background: var(--accent); border-color: var(--accent); color: #fff; }
  button:disabled { opacity: .6; cursor: default; }
  a { color: var(--accent); word-break: break-all; }
</style>
</head>
<body>
<div id="status" role="status" aria-live="polite">Opening the composer…</div>
<div id="tools" hidden><button id="fullscreen" type="button">Full screen</button></div>
<div id="frameBox"></div>
<div id="done" class="card" hidden>
  <p class="title ok" id="doneTitle"></p>
  <p class="muted" id="doneDetail"></p>
  <div class="actions">
    <button id="continue" class="primary" type="button">Continue in the chat</button>
    <button id="again" type="button">Compose another post</button>
  </div>
</div>
<div id="fallback" class="card" hidden>
  <p id="fallbackText"></p>
  <div class="actions"><button id="openTab" class="primary" type="button">Open the composer in a new tab</button></div>
  <p class="muted" id="fallbackLink"></p>
</div>
<script>
(function () {
  "use strict";
  var APP_ORIGIN = ${JSON.stringify(origin)};
  var COMPOSE_PATH = ${JSON.stringify(COMPOSER_PATH)};
  var SESSION_TOOL = ${JSON.stringify(COMPOSER_SESSION_TOOL)};
  var META_KEY = ${JSON.stringify(COMPOSER_META_KEY)};
  var MAX_HASH_PREFILL = ${MAX_HASH_PREFILL};
  var READY_TIMEOUT_MS = 20000;
  var EXPIRY_MARGIN_MS = 30000;
  var MIN_HEIGHT = 640;
  var OPEN_LINK_HOSTS = ${JSON.stringify(OPEN_LINK_HOSTS)};
  ${allowedComposerLink.toString()}
  var $ = function (id) { return document.getElementById(id); };

  // --- MCP Apps bridge: JSON-RPC over postMessage with the host -----------
  var nextId = 1;
  var waiting = {};
  var hostCaps = {};
  function post(msg) { window.parent.postMessage(msg, "*"); }
  function request(method, params, timeoutMs) {
    var id = nextId++;
    post({ jsonrpc: "2.0", id: id, method: method, params: params || {} });
    return new Promise(function (resolve, reject) {
      waiting[id] = { resolve: resolve, reject: reject };
      setTimeout(function () {
        if (waiting[id]) { delete waiting[id]; reject(new Error("The chat did not answer in time.")); }
      }, timeoutMs || 60000);
    });
  }
  function notify(method, params) { post({ jsonrpc: "2.0", method: method, params: params || {} }); }

  window.addEventListener("message", function (event) {
    // Messages from the composer: only from our iframe and the app's origin.
    if (frame && event.source === frame.contentWindow) {
      if (event.origin === APP_ORIGIN) onComposerMessage(event.data);
      return;
    }
    if (event.source !== window.parent) return;
    var m = event.data;
    if (!m || m.jsonrpc !== "2.0") return;
    if (m.method === undefined && m.id !== undefined) {
      var w = waiting[m.id];
      if (!w) return;
      delete waiting[m.id];
      if (m.error) w.reject(new Error(m.error.message || "Request failed")); else w.resolve(m.result || {});
      return;
    }
    if (m.id !== undefined) {
      if (m.method === "ping" || m.method === "ui/resource-teardown") post({ jsonrpc: "2.0", id: m.id, result: {} });
      else post({ jsonrpc: "2.0", id: m.id, error: { code: -32601, message: "Method not found" } });
      return;
    }
    if (m.method === "ui/notifications/tool-input") toolArgs = (m.params && m.params.arguments) || {};
    else if (m.method === "ui/notifications/tool-result") onToolResult(m.params || {});
    else if (m.method === "ui/notifications/host-context-changed") applyContext(m.params || {});
  });

  function applyContext(ctx) {
    Object.keys(ctx).forEach(function (k) { hostContext[k] = ctx[k]; });
    renderFullscreen();
    if (ctx.theme === "dark" || ctx.theme === "light") {
      document.documentElement.setAttribute("data-theme", ctx.theme);
      // The composer follows the chat's theme, also when it changes while open.
      if (frame && frame.contentWindow) frame.contentWindow.postMessage({ type: "upload-post:theme", theme: ctx.theme }, APP_ORIGIN);
    }
    var vars = ctx.styles && ctx.styles.variables;
    if (vars) Object.keys(vars).forEach(function (k) { if (vars[k]) document.documentElement.style.setProperty(k, vars[k]); });
  }
  function callTool(name, args) {
    return request("tools/call", { name: name, arguments: args }).then(function (res) {
      if (res && res.isError) throw new Error(textOf(res) || "The request failed.");
      return res;
    });
  }
  function textOf(res) {
    return ((res && res.content) || []).map(function (c) { return c && c.type === "text" ? c.text : ""; }).join(" ").trim();
  }

  // --- state ---------------------------------------------------------------
  var toolArgs = {};
  var prefill = null;
  var session = null;       // { code, expires_at } from the tool result, used once
  var granted = null;       // frameDomains covers the app: true / false / null = not reported
  var initialized = false;
  var resultSeen = false;
  var started = false;
  var frame = null;
  var readySeen = false;
  var retried = false;
  var readyTimer = null;
  var pendingPrefill = null;
  var published = null;
  var hostContext = {};

  function setStatus(text, isError) {
    var s = $("status");
    s.className = isError ? "error" : "";
    s.textContent = text || "";
  }

  // Which origins the host lets this view frame (MCP Apps: hostCapabilities.sandbox.csp.frameDomains).
  function covers(entry) {
    if (typeof entry !== "string") return false;
    entry = entry.replace(/\\/$/, "");
    if (entry === APP_ORIGIN) return true;
    var m = /^https:\\/\\/\\*\\.([^/:]+)(:\\d+)?$/.exec(entry);
    if (!m) return false;
    var app = new URL(APP_ORIGIN);
    if ((m[2] || "") !== (app.port ? ":" + app.port : "")) return false;
    return app.protocol === "https:" && app.hostname.slice(-(m[1].length + 1)) === "." + m[1];
  }
  function frameGrant(caps) {
    var list = caps && caps.sandbox && caps.sandbox.csp && caps.sandbox.csp.frameDomains;
    if (!Array.isArray(list)) return null;
    return list.some(covers);
  }

  function profile() {
    return (prefill && typeof prefill.user === "string" && prefill.user) || toolArgs.user || undefined;
  }
  function b64url(s) {
    var bytes = new TextEncoder().encode(s);
    var bin = "";
    for (var i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin).replace(/\\+/g, "-").replace(/\\//g, "_").replace(/=+$/, "");
  }
  // The chat's theme (MCP Apps hostContext.theme), for the composer to match it.
  function hostTheme() {
    return hostContext.theme === "dark" || hostContext.theme === "light" ? hostContext.theme : "";
  }
  function buildUrl(code, maxPrefill) {
    var hash = "code=" + encodeURIComponent(code);
    var enc = prefill && Object.keys(prefill).length ? b64url(JSON.stringify(prefill)) : "";
    var inHash = !!enc && enc.length <= maxPrefill;
    if (inHash) hash += "&prefill=" + enc;
    var theme = hostTheme();
    if (theme) hash += "&theme=" + theme;
    return { url: APP_ORIGIN + COMPOSE_PATH + "#" + hash, prefillLeft: enc && !inHash };
  }

  function sessionOf(res) {
    var m = res && res._meta && res._meta[META_KEY];
    return m && typeof m.code === "string" && m.code ? m : null;
  }
  function freshSession() {
    var user = profile();
    return callTool(SESSION_TOOL, user ? { user: user } : {}).then(function (res) {
      var s = sessionOf(res);
      if (!s) throw new Error(textOf(res) || "No session came back.");
      return s;
    });
  }
  // The code from the tool result if it is still good, else a new one. Codes are single use.
  function takeSession() {
    var s = session;
    session = null;
    if (s && (!s.expires_at || s.expires_at - Date.now() > EXPIRY_MARGIN_MS)) return Promise.resolve(s);
    return freshSession();
  }

  function onToolResult(result) {
    resultSeen = true;
    if (result.isError) {
      setStatus(textOf(result) || "Could not open the composer.", true);
      return;
    }
    var sc = result.structuredContent || {};
    prefill = sc.prefill && typeof sc.prefill === "object" ? sc.prefill : null;
    session = sessionOf(result);
    maybeStart();
  }
  function maybeStart() {
    if (!initialized || !resultSeen || started) return;
    if ($("status").className === "error") return;
    started = true;
    open();
  }

  // --- the iframe ------------------------------------------------------------
  function clearFrame() {
    if (readyTimer) { clearTimeout(readyTimer); readyTimer = null; }
    if (frame) { frame.remove(); frame = null; }
    readySeen = false;
    pendingPrefill = null;
    renderFullscreen();
  }
  function open() {
    clearFrame();
    $("done").hidden = true;
    hideFallback();
    if (granted === false) {
      setStatus("");
      showFallback("This chat does not allow the composer to load inside it. You can open it in a new tab instead.");
      return;
    }
    setStatus("Opening the composer…");
    takeSession().then(load, function (e) {
      setStatus("Could not open the composer: " + e.message, true);
      showFallback("You can try opening it in a new tab.");
    });
  }
  function load(s) {
    clearFrame();
    var built = buildUrl(s.code, MAX_HASH_PREFILL);
    pendingPrefill = built.prefillLeft ? prefill : null;
    frame = document.createElement("iframe");
    frame.id = "frame";
    frame.title = "Upload-Post composer";
    frame.style.height = MIN_HEIGHT + "px";
    frame.src = built.url;
    $("frameBox").appendChild(frame);
    renderFullscreen();
    reportSize();
    setStatus("Loading the composer…");
    // Not reported: load it anyway and keep a way out on screen until it answers.
    if (granted === null) showFallback("If the composer does not appear, open it in a new tab.");
    readyTimer = setTimeout(function () {
      if (readySeen) return;
      setStatus("The composer is taking longer than expected to load.");
      showFallback("If it does not appear, open it in a new tab.");
    }, READY_TIMEOUT_MS);
  }

  function onComposerMessage(d) {
    if (!d || typeof d !== "object" || typeof d.type !== "string") return;
    if (d.type === "upload-post:ready") {
      readySeen = true;
      if (readyTimer) { clearTimeout(readyTimer); readyTimer = null; }
      setStatus("");
      hideFallback();
      if (pendingPrefill && frame) {
        frame.contentWindow.postMessage({ type: "upload-post:prefill", data: pendingPrefill }, APP_ORIGIN);
        pendingPrefill = null;
      }
    } else if (d.type === "upload-post:resize") {
      var h = Number(d.height);
      // At least MIN_HEIGHT: the composer's dialogs are position:fixed and not in its height.
      if (frame && isFinite(h) && h > 0) {
        frame.style.height = Math.min(Math.max(Math.ceil(h), MIN_HEIGHT), 5000) + "px";
        reportSize();
      }
    } else if (d.type === "upload-post:published") {
      onPublished(d);
    } else if (d.type === "upload-post:error") {
      onComposerError(typeof d.message === "string" && d.message ? d.message : "Something went wrong in the composer.");
    } else if (d.type === "upload-post:open-link") {
      if (typeof d.url === "string" && allowedComposerLink(d.url, APP_ORIGIN)) openLink(d.url);
    }
  }
  function onComposerError(message) {
    // Before "ready" the composer only fails on its sign-in code (used or expired,
    // e.g. when the chat is reloaded): get a new one, once.
    if (!readySeen && !retried) {
      retried = true;
      setStatus("Refreshing the composer session…");
      clearFrame();
      freshSession().then(load, function (e) {
        setStatus("Could not open the composer: " + e.message, true);
        showFallback("You can try opening it in a new tab.");
      });
      return;
    }
    setStatus(message, true);
    if (!readySeen) showFallback("You can try opening it in a new tab.");
  }

  // --- published -------------------------------------------------------------
  function onPublished(d) {
    var platforms = Array.isArray(d.platforms) ? d.platforms.map(String) : [];
    var scheduled = d.scheduled === true;
    var pending = d.pending_approval === true;
    var rid = d.request_id === undefined || d.request_id === null ? "" : String(d.request_id);
    published = { request_id: rid, scheduled: scheduled, pending_approval: pending, platforms: platforms };
    clearFrame();
    setStatus("");
    hideFallback();
    var where = platforms.length ? platforms.join(", ") : "the selected platforms";
    $("doneTitle").textContent = pending
      ? "Sent for team approval (" + where + ")."
      : (scheduled ? "Scheduled for " : "Sent to ") + where + ".";
    $("doneDetail").textContent = rid ? "Request ID: " + rid : "";
    $("continue").disabled = false;
    $("continue").textContent = "Continue in the chat";
    $("done").hidden = false;
    reportSize();
    // Context for the model's next turn; a message is sent only on the button.
    request("ui/update-model-context", {
      content: [{ type: "text", text:
        "From the Upload-Post composer the user " + (pending ? "sent for team approval" : scheduled ? "scheduled" : "submitted") + " a post to " + where +
        (rid ? " (request_id " + rid + ")" : "") + "." +
        (pending ? " It waits for a team approval before it is published; list_pending_approvals shows it."
          : scheduled ? " It is scheduled; list_scheduled shows it."
          : (rid ? " get_status with this request_id reports its progress." : "")) }],
      structuredContent: { composer_published: published }
    }).catch(function () {});
  }
  $("continue").addEventListener("click", function () {
    var b = $("continue");
    if (!published) return;
    b.disabled = true;
    request("ui/message", { role: "user", content: [{ type: "text", text:
      "I " + (published.pending_approval ? "sent for approval" : published.scheduled ? "scheduled" : "published") + " the post from the Upload-Post composer" +
      (published.request_id ? " (request_id " + published.request_id + ")" : "") + "." }] })
      .then(function (res) {
        if (res && res.isError) { b.disabled = false; return; }
        b.textContent = "Sent";
      }, function () { b.disabled = false; });
  });
  $("again").addEventListener("click", function () { retried = false; open(); });

  // --- full screen, where the host offers it (ui/request-display-mode) -----------
  function renderFullscreen() {
    var modes = hostContext.availableDisplayModes;
    var can = Array.isArray(modes) && modes.indexOf("fullscreen") >= 0 && !!frame;
    $("tools").hidden = !can;
    $("fullscreen").textContent = hostContext.displayMode === "fullscreen" ? "Exit full screen" : "Full screen";
  }
  $("fullscreen").addEventListener("click", function () {
    var mode = hostContext.displayMode === "fullscreen" ? "inline" : "fullscreen";
    request("ui/request-display-mode", { mode: mode }).then(function (res) {
      if (res && res.mode) { hostContext.displayMode = res.mode; renderFullscreen(); }
    }, function () {});
  });

  // --- new-tab fallback ----------------------------------------------------------
  function showFallback(text) {
    $("fallbackText").textContent = text;
    $("fallback").hidden = false;
  }
  function hideFallback() {
    $("fallback").hidden = true;
    $("fallbackLink").textContent = "";
  }
  function openLink(url) {
    var fallback = function () {
      var w = null;
      try { w = window.open(url, "_blank", "noopener"); } catch (e) { w = null; }
      return !!w;
    };
    if (hostCaps.openLinks) {
      return request("ui/open-link", { url: url }, 120000).then(function (res) { return !(res && res.isError) || fallback(); }, fallback);
    }
    return Promise.resolve(fallback());
  }
  $("openTab").addEventListener("click", function () {
    var b = $("openTab");
    b.disabled = true;
    // A new code: the one in the iframe is spent.
    freshSession()
      .then(function (s) {
        var url = buildUrl(s.code, Infinity).url;
        return openLink(url).then(function (opened) {
          var box = $("fallbackLink");
          box.textContent = "";
          if (opened) { box.textContent = "Opened in a new tab."; return; }
          box.appendChild(document.createTextNode("If no tab opened, use this link: "));
          var a = document.createElement("a");
          a.href = url; a.target = "_blank"; a.rel = "noopener noreferrer"; a.textContent = APP_ORIGIN + COMPOSE_PATH;
          box.appendChild(a);
        });
      })
      .catch(function (e) { $("fallbackLink").textContent = "Could not open it: " + e.message; })
      .then(function () { b.disabled = false; });
  });

  // --- size and start ------------------------------------------------------------
  var lastH = 0;
  function reportSize() {
    // The content's own height (not scrollHeight, which never drops below the
    // frame the host gave us), so the view also shrinks after publishing.
    var h = Math.ceil(document.body.getBoundingClientRect().height);
    if (h === lastH) return;
    lastH = h;
    notify("ui/notifications/size-changed", { width: Math.ceil(document.documentElement.scrollWidth), height: h });
  }
  if (typeof ResizeObserver === "function") new ResizeObserver(reportSize).observe(document.body);

  request("ui/initialize", {
    appInfo: { name: "Upload-Post composer", version: "1.0.0" },
    appCapabilities: {},
    protocolVersion: "2026-01-26"
  }).then(function (res) {
    hostCaps = res.hostCapabilities || {};
    granted = frameGrant(hostCaps);
    applyContext(res.hostContext || {});
  }, function () {}).then(function () {
    initialized = true;
    notify("ui/notifications/initialized", {});
    reportSize();
    maybeStart();
  });
})();
</script>
</body>
</html>`;
}
