import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { RegisteredResource, RegisteredTool } from "@modelcontextprotocol/sdk/server/mcp.js";
import { PhotoPlatform, REDDIT_ENABLED, REDDIT_UNAVAILABLE, VideoPlatform, schedulingFields } from "../schemas.js";
import type { UploadPostMcpClient } from "../client.js";
import { DEFAULT_PROFILE, profilesOf } from "../connect.js";
import {
  appOrigin,
  buildPrefill,
  COMPOSER_META_KEY,
  COMPOSER_PATH,
  OPEN_LINK_HOSTS,
  allowedComposerLink,
  mintComposerSession,
  studioEmbedEnabled,
} from "./composer.js";

// The URI keeps its historical "video" name: ChatGPT caches the template by URI.
const UPLOAD_STUDIO_URI = "ui://upload-post/video-upload-studio.html";
const WIDGET_DOMAIN = (
  process.env.UPLOAD_POST_WIDGET_DOMAIN ??
  process.env.OAUTH_ISSUER ??
  "https://mcp.upload-post.com"
).replace(/\/$/, "");
const DEFAULT_R2_CONNECT_DOMAINS = [
  "https://0de16d5f5e344fe4757ecd62640a9ea3.r2.cloudflarestorage.com",
  "https://upload-post-schedulers-eu3.0de16d5f5e344fe4757ecd62640a9ea3.r2.cloudflarestorage.com",
  "https://346a933178393d200f7a17065933e0bd.r2.cloudflarestorage.com",
  "https://upload-post-schedulers-eu3.346a933178393d200f7a17065933e0bd.r2.cloudflarestorage.com",
];
const R2_CONNECT_DOMAINS = (
  process.env.UPLOAD_POST_R2_CONNECT_DOMAINS ??
  process.env.UPLOAD_POST_R2_CONNECT_DOMAIN ??
  DEFAULT_R2_CONNECT_DOMAINS.join(",")
)
  .split(",")
  .map((domain) => domain.trim().replace(/\/$/, ""))
  .filter(Boolean);

/** REELS/STORIES for video, IMAGE (feed)/STORIES for photos. */
const InstagramMediaType = z.enum(["REELS", "STORIES", "IMAGE"]);
const StudioMediaType = z.enum(["video", "photos", "document"]);
const StudioPlatform = z
  .enum([
    ...new Set([...VideoPlatform.options, ...PhotoPlatform.options]),
  ] as [string, ...string[]])
  .describe(`Target social platform. ${REDDIT_UNAVAILABLE}`);

/** Max images per carousel in the Studio (Instagram's carousel limit). */
export const STUDIO_MAX_PHOTOS = 10;

const PROFILE_LOOKUP_TIMEOUT_MS = 2500;

/**
 * Best-effort default profile lookup when `open_upload_studio` is called
 * without `user`: prefers `"default"` if present, otherwise the account's sole
 * profile. Read-only, short timeout, never fails `open_upload_studio`.
 */
async function resolveDefaultStudioUser(client: UploadPostMcpClient): Promise<string> {
  if (typeof client?.sdk?.listUsers !== "function") return "";
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const res = await Promise.race([
      client.sdk.listUsers(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("profile lookup timeout")), PROFILE_LOOKUP_TIMEOUT_MS);
        timer.unref?.();
      }),
    ]);
    const names = profilesOf(res)
      .map((p) => String(p.username ?? "").trim())
      .filter(Boolean);
    if (names.includes(DEFAULT_PROFILE)) return DEFAULT_PROFILE;
    if (names.length === 1) return names[0];
    return "";
  } catch {
    return "";
  } finally {
    if (timer) clearTimeout(timer);
  }
}

const resourceMeta = {
  ui: {
    prefersBorder: true,
    domain: WIDGET_DOMAIN,
    csp: {
      connectDomains: R2_CONNECT_DOMAINS,
      resourceDomains: [],
    },
  },
  "openai/widgetDescription":
    "A compact Upload-Post uploader that stages a local video, one or more images for a carousel, or a PDF document for LinkedIn, in Upload-Post/R2, then publishes through upload_video, upload_photos or upload_document.",
  "openai/widgetPrefersBorder": true,
  "openai/widgetDomain": WIDGET_DOMAIN,
  "openai/widgetCSP": {
    connect_domains: R2_CONNECT_DOMAINS,
    resource_domains: [],
  },
};

/**
 * UPLOAD_POST_STUDIO_EMBED on: the widget may also frame the web app's
 * composer, so both CSP forms (MCP Apps `ui.csp` and `openai/widgetCSP`) list
 * its origin. Off: the reviewed metadata, untouched.
 */
function studioResourceMeta(embed: boolean): typeof resourceMeta {
  if (!embed) return resourceMeta;
  const origin = appOrigin();
  return {
    ...resourceMeta,
    ui: { ...resourceMeta.ui, csp: { ...resourceMeta.ui.csp, frameDomains: [origin] } },
    "openai/widgetCSP": { ...resourceMeta["openai/widgetCSP"], frame_domains: [origin] },
  } as typeof resourceMeta;
}

export interface UploadStudioHandles {
  tool: RegisteredTool;
  resource: RegisteredResource;
}

/**
 * ChatGPT-only. The widget uses the Apps SDK bridge (`window.openai`,
 * `text/html+skybridge`); `buildServer` disables both handles for other hosts.
 */
export function registerUploadStudio(server: McpServer, client?: UploadPostMcpClient): UploadStudioHandles {
  // Read per session (buildServer), so the switch needs no code change.
  const embed = studioEmbedEnabled() && client !== undefined;
  const meta = studioResourceMeta(embed);
  const html = embed ? studioEmbedHtml(appOrigin()) : uploadStudioHtml;
  const resource = server.registerResource(
    "upload-post-video-upload-studio",
    UPLOAD_STUDIO_URI,
    {
      title: "Upload-Post Upload Studio",
      description: "Browser UI for uploading and publishing a video, a photo, a photo carousel or a PDF document (LinkedIn) with Upload-Post.",
      mimeType: "text/html+skybridge",
      _meta: meta,
    },
    async (uri) => ({
      contents: [
        {
          uri: uri.href,
          mimeType: "text/html+skybridge",
          text: html,
          _meta: meta,
        },
      ],
    })
  );

  const tool = server.registerTool(
    "open_upload_studio",
    {
      title: "Open upload studio",
      description:
        "Open the upload studio in the user's browser for local or attached videos, images (one photo or a carousel of up to " +
        STUDIO_MAX_PHOTOS +
        " images) AND PDF documents for LinkedIn. Use this when the file is on the user's device and not in this conversation, or when passing a conversation file to upload_video (`videoFile`), upload_photos (`photoFiles`) or upload_document (`documentFile`) does not work. Do not try upload_video, upload_photos or upload_document with /mnt/data, sandbox, or other mounted local paths first: a hosted MCP server cannot read files on the client's machine. Pass `mediaType: \"photos\"` for images/carousels, `\"document\"` for a PDF (published to LinkedIn as a native document post; a title is required) and `\"video\"` (default) for a video. The Studio lets the user select the file(s) in the browser, stages them unchanged in short-lived Upload-Post storage, and publishes them through Upload-Post; for photos it can also hand the staged media URLs back to you, in order, to pass to upload_photos (for example to set a different caption per platform), and for a document it can hand back the staged URL to pass to upload_document. If the user asked for a publish date or time, pass `scheduledDate` (and `timezone`): the Studio then schedules the post for that date; without it the Studio's publish button publishes right away. " +
        REDDIT_UNAVAILABLE,
      inputSchema: {
        mediaType: StudioMediaType.optional().describe(
          "What the user wants to publish: \"video\" (default), \"photos\" (one image or a carousel) or \"document\" (a PDF for LinkedIn)."
        ),
        user: z.string().optional().describe("Optional Upload-Post profile name to prefill."),
        platforms: z
          .array(StudioPlatform)
          .optional()
          .describe(`Optional platforms to preselect. ${REDDIT_UNAVAILABLE}`),
        title: z.string().optional().describe("Optional caption/title to prefill."),
        description: z.string().optional().describe("Optional description to prefill."),
        firstComment: z.string().optional().describe("Optional first comment to prefill."),
        instagramMediaType: InstagramMediaType.optional().describe(
          "Instagram format to preselect: REELS or STORIES for video, IMAGE (feed) or STORIES for photos."
        ),
        scheduledDate: schedulingFields.scheduledDate.describe(
          "ISO 8601 date the user wants the post published, e.g. '2026-12-25T10:00:00Z'. The Studio shows it and schedules the post for that date instead of publishing right away. Omit to publish as soon as the user presses the button."
        ),
        timezone: schedulingFields.timezone,
      },
      outputSchema: {
        mediaType: StudioMediaType,
        user: z.string(),
        platforms: z.array(StudioPlatform),
        title: z.string(),
        description: z.string(),
        firstComment: z.string(),
        instagramMediaType: InstagramMediaType,
        scheduledDate: z.string(),
        timezone: z.string(),
      },
      annotations: {
        title: "Open upload studio",
        readOnlyHint: true,
        openWorldHint: false,
        destructiveHint: false,
      },
      _meta: {
        ui: {
          resourceUri: UPLOAD_STUDIO_URI,
          visibility: ["model", "app"],
        },
        "openai/outputTemplate": UPLOAD_STUDIO_URI,
        "openai/widgetAccessible": true,
        "openai/toolInvocation/invoking": "Opening upload studio…",
        "openai/toolInvocation/invoked": "Upload studio opened",
      },
    },
    async (args) => {
      const input = args as {
        mediaType?: z.infer<typeof StudioMediaType>;
        user?: string;
        platforms?: string[];
        title?: string;
        description?: string;
        firstComment?: string;
        instagramMediaType?: z.infer<typeof InstagramMediaType>;
        scheduledDate?: string;
        timezone?: string;
      };
      const mediaType = input.mediaType ?? "video";
      // A date the user asked for travels with the Studio: without it the
      // publish button would send the post out right away.
      const scheduledDate = input.scheduledDate?.trim() || "";
      const timezone = scheduledDate ? input.timezone?.trim() || "" : "";
      const explicitUser = input.user?.trim() || "";
      const user = explicitUser || (client ? await resolveDefaultStudioUser(client) : "");
      const title = input.title ?? input.description ?? "";
      const igDefault = mediaType === "photos" ? "IMAGE" : "REELS";
      const ig = input.instagramMediaType;
      // REELS is video-only and IMAGE photo-only; fall back to that kind's default.
      const instagramMediaType =
        !ig || (mediaType === "photos" ? ig === "REELS" : ig === "IMAGE") ? igDefault : ig;
      // A document is a LinkedIn-only post, whatever platforms were asked for.
      const platforms =
        mediaType === "document" ? ["linkedin"] : input.platforms?.length ? input.platforms : ["instagram"];
      // With the embed switch on, a one-time code for the web composer, for the
      // widget only (`_meta`). Without one the widget keeps its own form.
      let composerMeta: Record<string, unknown> | undefined;
      // The web composer has no document mode: a PDF keeps the widget's own form.
      if (embed && client && mediaType !== "document") {
        try {
          const session = await mintComposerSession(client, user || undefined);
          const { prefill } = buildPrefill({
            user: user || undefined,
            platforms,
            mediaType,
            title,
            description: input.description ?? title,
            firstComment: input.firstComment,
            scheduledDate: scheduledDate || undefined,
            timezone: timezone || undefined,
            platformOptions: { instagramMediaType },
          });
          composerMeta = { [COMPOSER_META_KEY]: { ...session, prefill } };
        } catch (err) {
          process.stderr.write(
            `[upload-post-mcp] studio composer session failed: ${err instanceof Error ? err.message.slice(0, 200) : "error"}\n`
          );
        }
      }
      return {
        structuredContent: {
          mediaType,
          user,
          platforms,
          title,
          description: input.description ?? title,
          firstComment: input.firstComment ?? "",
          instagramMediaType,
          scheduledDate,
          timezone,
        },
        ...(composerMeta ? { _meta: composerMeta } : {}),
        content: [
          {
            type: "text",
            text:
              (mediaType === "photos"
                ? "Upload-Post photo studio is ready. The user selects one image or several for a carousel."
                : mediaType === "document"
                ? "Upload-Post document studio is ready. The user selects a PDF to publish to LinkedIn."
                : "Upload-Post video studio is ready.") +
              (scheduledDate
                ? ` Its publish button will schedule the post for ${scheduledDate}${timezone ? ` (${timezone})` : ""}, not publish it now.`
                : "") +
              STUDIO_LOST_HANDOFF_TEXT,
          },
        ],
      };
    }
  );

  return { tool, resource };
}

/**
 * ChatGPT can drop the Studio's "Send to ChatGPT" follow-up message and still
 * report it sent (agent feedback, December 2026), so the model learns here how
 * to get the staged files back instead of asking the user to start over.
 */
export const STUDIO_LOST_HANDOFF_TEXT =
  " If the user says they pressed Send to ChatGPT in the Studio but no message with the staged media URLs reached you," +
  " call list_media_uploads and use its latest_batch.media_urls (in that order) instead of asking them to upload again.";

const uploadStudioHtml = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <style>
      :root {
        color-scheme: light dark;
        --bg: #f7f4ee;
        --panel: #fffaf2;
        --ink: #211b14;
        --muted: #756b5d;
        --line: #dfd4c2;
        --accent: #ff6a3d;
        --accent-ink: #fff7f0;
        --soft: #efe6d8;
        --ok: #147b52;
        --warn: #a14b10;
        --bad: #b42318;
        font-family: ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      }
      @media (prefers-color-scheme: dark) {
        :root {
          --bg: #151311;
          --panel: #201c18;
          --ink: #f6efe5;
          --muted: #b7aa98;
          --line: #3a3027;
          --soft: #2b251f;
          --accent: #ff7a4f;
          --accent-ink: #1e120d;
          --ok: #54c897;
          --warn: #f5a15d;
          --bad: #ff7a70;
        }
      }
      * { box-sizing: border-box; }
      body {
        margin: 0;
        background: var(--bg);
        color: var(--ink);
      }
      .shell {
        max-width: 980px;
        margin: 0 auto;
        padding: 18px;
      }
      .top {
        display: flex;
        align-items: flex-start;
        justify-content: space-between;
        gap: 16px;
        margin-bottom: 16px;
      }
      .eyebrow {
        margin: 0 0 4px;
        color: var(--muted);
        font-size: 12px;
        letter-spacing: .14em;
        text-transform: uppercase;
      }
      h1 {
        margin: 0;
        font-size: 24px;
        line-height: 1.1;
      }
      .chip {
        border: 1px solid var(--line);
        border-radius: 999px;
        padding: 6px 10px;
        color: var(--muted);
        background: color-mix(in srgb, var(--panel) 78%, transparent);
        font-size: 12px;
        white-space: nowrap;
      }
      .grid {
        display: grid;
        grid-template-columns: minmax(260px, .85fr) minmax(320px, 1.15fr);
        gap: 14px;
      }
      .panel {
        border: 1px solid var(--line);
        border-radius: 22px;
        background: var(--panel);
        box-shadow: 0 18px 40px rgba(49, 35, 16, .08);
      }
      .drop {
        min-height: 360px;
        padding: 16px;
        display: flex;
        flex-direction: column;
        gap: 14px;
      }
      .dropTarget {
        border: 1.5px dashed var(--line);
        border-radius: 18px;
        background: var(--soft);
        min-height: 170px;
        display: grid;
        place-items: center;
        text-align: center;
        padding: 16px;
        transition: border-color .16s ease, transform .16s ease;
      }
      .dropTarget.is-over {
        border-color: var(--accent);
        transform: translateY(-1px);
      }
      .dropTitle {
        margin: 0 0 6px;
        font-size: 17px;
        font-weight: 700;
      }
      .dropHint {
        margin: 0;
        color: var(--muted);
        font-size: 13px;
      }
      .actions {
        display: flex;
        flex-wrap: wrap;
        gap: 8px;
      }
      button {
        appearance: none;
        border: 1px solid var(--line);
        border-radius: 12px;
        background: var(--panel);
        color: var(--ink);
        padding: 10px 12px;
        font: inherit;
        font-weight: 700;
        cursor: pointer;
      }
      button.primary {
        border-color: color-mix(in srgb, var(--accent) 75%, var(--line));
        background: var(--accent);
        color: var(--accent-ink);
      }
      button:disabled {
        cursor: not-allowed;
        opacity: .58;
      }
      #connectButton,
      #upgradeButton {
        margin-top: 12px;
      }
      #connectButton[hidden],
      #upgradeButton[hidden] {
        display: none;
      }
      .fileMeta {
        border: 1px solid var(--line);
        border-radius: 14px;
        padding: 10px;
        color: var(--muted);
        font-size: 13px;
        word-break: break-word;
      }
      video {
        width: 100%;
        max-height: 260px;
        border-radius: 16px;
        background: #000;
      }
      .form {
        padding: 16px;
      }
      .row {
        display: grid;
        grid-template-columns: 1fr 170px;
        gap: 10px;
      }
      label {
        display: block;
        margin: 0 0 6px;
        color: var(--muted);
        font-size: 12px;
        font-weight: 700;
        text-transform: uppercase;
        letter-spacing: .08em;
      }
      input[type="text"], textarea, select {
        width: 100%;
        border: 1px solid var(--line);
        border-radius: 13px;
        background: color-mix(in srgb, var(--panel) 90%, white 10%);
        color: var(--ink);
        padding: 11px 12px;
        font: inherit;
        outline: none;
      }
      textarea {
        min-height: 126px;
        resize: vertical;
      }
      input[type="text"]:focus, textarea:focus, select:focus {
        border-color: var(--accent);
        box-shadow: 0 0 0 3px color-mix(in srgb, var(--accent) 18%, transparent);
      }
      .field {
        margin-bottom: 13px;
      }
      .field[hidden] {
        display: none;
      }
      .platforms {
        display: grid;
        grid-template-columns: repeat(2, minmax(0, 1fr));
        gap: 8px;
      }
      .platform {
        display: flex;
        align-items: center;
        gap: 8px;
        border: 1px solid var(--line);
        border-radius: 12px;
        padding: 9px 10px;
        background: color-mix(in srgb, var(--panel) 86%, var(--soft));
        color: var(--ink);
        font-size: 13px;
        text-transform: none;
        letter-spacing: 0;
      }
      .platform input {
        accent-color: var(--accent);
      }
      .footer {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 12px;
        border-top: 1px solid var(--line);
        margin-top: 14px;
        padding-top: 14px;
      }
      .status {
        color: var(--muted);
        font-size: 13px;
      }
      .status[data-tone="ok"] { color: var(--ok); }
      .status[data-tone="warn"] { color: var(--warn); }
      .status[data-tone="bad"] { color: var(--bad); }
      .hint {
        color: var(--muted);
        font-size: 12px;
        margin: 10px 0 0;
      }
      .scheduleNote {
        border: 1px solid var(--line);
        border-radius: 8px;
        background: var(--soft);
        font-size: 13px;
        margin: 0 0 10px;
        padding: 8px 10px;
      }
      pre {
        display: none;
        white-space: pre-wrap;
        overflow-wrap: anywhere;
        margin: 14px 0 0;
        border: 1px solid var(--line);
        border-radius: 14px;
        padding: 12px;
        background: var(--soft);
        color: var(--ink);
        font-size: 12px;
      }
      .thumbs {
        display: grid;
        grid-template-columns: repeat(auto-fill, minmax(96px, 1fr));
        gap: 8px;
      }
      .thumbs[hidden] { display: none; }
      .thumb {
        position: relative;
        margin: 0;
        aspect-ratio: 1 / 1;
        border: 1px solid var(--line);
        border-radius: 12px;
        overflow: hidden;
        background: var(--soft);
      }
      .thumb img {
        width: 100%;
        height: 100%;
        object-fit: cover;
        display: block;
      }
      .thumbName {
        padding: 8px;
        font-size: 12px;
        color: var(--muted);
        word-break: break-word;
      }
      .thumbIndex {
        position: absolute;
        top: 6px;
        left: 6px;
        min-width: 22px;
        padding: 2px 6px;
        border-radius: 999px;
        background: var(--accent);
        color: var(--accent-ink);
        font-size: 12px;
        font-weight: 700;
        text-align: center;
      }
      .thumbTools {
        position: absolute;
        right: 4px;
        bottom: 4px;
        display: flex;
        gap: 4px;
      }
      .thumbTools button {
        padding: 2px 7px;
        border-radius: 8px;
        font-size: 12px;
        line-height: 1.4;
      }
      @media (max-width: 760px) {
        .shell { padding: 14px; }
        .grid, .row { grid-template-columns: 1fr; }
        .platforms { grid-template-columns: 1fr; }
        .top, .footer { flex-direction: column; align-items: stretch; }
      }
    </style>
  </head>
  <body>
    <div class="shell">
      <header class="top">
        <div>
          <p class="eyebrow">Upload-Post</p>
          <h1 id="studioTitle">Video upload studio</h1>
        </div>
        <div id="statusChip" class="chip">Ready</div>
      </header>

      <main class="grid">
        <section class="panel drop">
          <div id="dropTarget" class="dropTarget">
            <div>
              <p id="dropTitle" class="dropTitle">Select a video, images, or a PDF</p>
              <p id="dropHint" class="dropHint">One video (MP4/MOV recommended), up to 10 images (JPG, PNG, WEBP, GIF, HEIC) for a carousel, or one PDF document for LinkedIn. Files upload to Upload-Post staging only when you publish.</p>
            </div>
          </div>
          <input id="fileInput" type="file" accept="video/*,image/jpeg,image/png,image/webp,image/gif,.pdf,application/pdf" multiple hidden />
          <div class="actions">
            <button id="pickButton" type="button">Choose files</button>
            <button id="libraryButton" type="button">ChatGPT files</button>
          </div>
          <div id="fileMeta" class="fileMeta">Nothing selected yet.</div>
          <video id="preview" controls hidden></video>
          <div id="thumbs" class="thumbs" hidden></div>
        </section>

        <section class="panel form">
          <div class="row">
            <div class="field">
              <label for="profile">Profile</label>
              <input id="profile" type="text" autocomplete="off" placeholder="default" />
            </div>
            <div id="instagramFormatField" class="field">
              <label for="instagramFormat">Instagram</label>
              <select id="instagramFormat"></select>
            </div>
          </div>

          <div class="field">
            <label>Platforms</label>
            <div id="platforms" class="platforms"></div>
          </div>

          <div class="field">
            <label for="caption">Caption</label>
            <textarea id="caption" placeholder="Write the post caption..."></textarea>
          </div>

          <div class="field">
            <label for="firstComment">First comment</label>
            <input id="firstComment" type="text" placeholder="Optional" />
          </div>

          <p id="scheduleNote" class="scheduleNote" hidden></p>

          <div class="footer">
            <div id="statusText" class="status">Waiting for a video, images, or a PDF.</div>
            <div class="actions">
              <button id="handoffButton" type="button" hidden>Send to ChatGPT</button>
              <button id="publishButton" class="primary" type="button">Publish video</button>
            </div>
          </div>
          <p id="handoffHint" class="hint" hidden>Asked ChatGPT for other settings, such as a TikTok cover frame, privacy or a publish date? Use Send to ChatGPT so it publishes with them.</p>
          <pre id="result"></pre>
          <button id="copyButton" type="button" hidden>Copy message for ChatGPT</button>
          <button id="connectButton" class="primary" type="button" hidden>Connect accounts</button>
          <button id="upgradeButton" class="primary" type="button" hidden>Upgrade plan</button>
        </section>
      </main>
    </div>

    <script>
      (function () {
        function oa() {
          return (typeof window !== "undefined" && window.openai) || {};
        }
        // [value, label, video, photos, document]
        var platformDefs = [
          ["instagram", "Instagram", true, true, false],
          ["tiktok", "TikTok", true, true, false],
          ["youtube", "YouTube", true, false, false],
          ["linkedin", "LinkedIn", true, true, true],
          ["facebook", "Facebook", true, true, false],
          ["pinterest", "Pinterest", true, true, false],
          ["threads", "Threads", true, true, false],
${REDDIT_ENABLED ? `          ["reddit", "Reddit", true, true, false],\n` : ""}          ["bluesky", "Bluesky", true, true, false],
          ["x", "X", true, true, false],
          ["google_business", "Google Business", true, true, false],
          ["discord", "Discord", true, true, false],
          ["telegram", "Telegram", true, true, false],
          ["mastodon", "Mastodon", true, true, false],
          ["lemmy", "Lemmy", false, true, false],
          ["wordpress", "WordPress", true, true, false]
        ];
        var instagramFormats = {
          video: [["REELS", "Reels"], ["STORIES", "Stories"]],
          photos: [["IMAGE", "Feed"], ["STORIES", "Stories"]]
        };
        var state = {
          kind: "video",
          // Each item: { file, fileId, fileName, mimeType, size, previewUrl, mediaUrl, stagedAt }
          items: [],
          stagedMediaUrls: [],
          // Last failure of a Studio action, kept in the widget state so the
          // model can see which phase failed and why: { phase, message, detail }.
          lastError: null,
          // Publish date ChatGPT opened the Studio with (open_upload_studio
          // scheduledDate / timezone). Set: every publish call carries it.
          scheduledDate: "",
          timezone: ""
        };
        var dirty = {
          profile: false,
          caption: false,
          firstComment: false,
          platforms: false,
          instagramFormat: false,
          kind: false
        };
        var busy = false;

        var els = {
          studioTitle: document.getElementById("studioTitle"),
          statusChip: document.getElementById("statusChip"),
          statusText: document.getElementById("statusText"),
          fileInput: document.getElementById("fileInput"),
          pickButton: document.getElementById("pickButton"),
          libraryButton: document.getElementById("libraryButton"),
          dropTarget: document.getElementById("dropTarget"),
          fileMeta: document.getElementById("fileMeta"),
          preview: document.getElementById("preview"),
          thumbs: document.getElementById("thumbs"),
          profile: document.getElementById("profile"),
          instagramFormatField: document.getElementById("instagramFormatField"),
          instagramFormat: document.getElementById("instagramFormat"),
          platforms: document.getElementById("platforms"),
          caption: document.getElementById("caption"),
          firstComment: document.getElementById("firstComment"),
          handoffButton: document.getElementById("handoffButton"),
          handoffHint: document.getElementById("handoffHint"),
          scheduleNote: document.getElementById("scheduleNote"),
          publishButton: document.getElementById("publishButton"),
          result: document.getElementById("result"),
          copyButton: document.getElementById("copyButton"),
          connectButton: document.getElementById("connectButton"),
          upgradeButton: document.getElementById("upgradeButton")
        };
        var connectUrl = "";
        var upgradeUrl = "";
        // Kind the platform list and Instagram formats were last drawn for.
        var renderedKind = "";

        function compactObj(obj) {
          var out = {};
          if (!obj || typeof obj !== "object") return out;
          Object.keys(obj).forEach(function (key) {
            var val = obj[key];
            if (val !== undefined && val !== null && val !== "" && (!Array.isArray(val) || val.length > 0)) {
              out[key] = val;
            }
          });
          return out;
        }

        function initialData() {
          var api = oa();
          var persisted = (api.widgetState && api.widgetState.uploadPostStudio) || {};
          return Object.assign(
            {},
            compactObj(persisted.form),
            compactObj(api.toolOutput),
            compactObj(api.toolInput)
          );
        }

        function waitingStatus(kind) {
          if (kind === "photos") return "Waiting for images.";
          if (kind === "document") return "Waiting for a PDF document.";
          return "Waiting for a video, images, or a PDF.";
        }

        function setStatus(text, tone) {
          els.statusText.textContent = text;
          els.statusText.dataset.tone = tone || "";
          els.statusChip.textContent = tone === "ok" ? "Ready" : tone === "bad" ? "Needs attention" : "Working";
          notifyHeight();
        }

        function notifyHeight() {
          var api = oa();
          if (!api.notifyIntrinsicHeight) return;
          window.requestAnimationFrame(function () {
            var current = oa();
            if (current.notifyIntrinsicHeight) current.notifyIntrinsicHeight(document.body.scrollHeight);
          });
        }

        function renderPlatforms(selected) {
          var kindIdx = state.kind === "document" ? 4 : state.kind === "photos" ? 3 : 2;
          var fallbackPlatform = state.kind === "document" ? "linkedin" : "instagram";
          var selectedSet = new Set((selected && selected.length ? selected : [fallbackPlatform]).map(String));
          var available = platformDefs.filter(function (item) {
            return !!item[kindIdx];
          });
          if (!available.some(function (item) { return selectedSet.has(item[0]); })) {
            selectedSet = new Set([fallbackPlatform]);
          }
          els.platforms.innerHTML = "";
          available.forEach(function (item) {
            var value = item[0];
            var label = item[1];
            var wrap = document.createElement("label");
            wrap.className = "platform";
            var input = document.createElement("input");
            input.type = "checkbox";
            input.value = value;
            input.checked = selectedSet.has(value);
            input.addEventListener("change", function () {
              dirty.platforms = true;
              saveState();
            });
            var span = document.createElement("span");
            span.textContent = label;
            wrap.appendChild(input);
            wrap.appendChild(span);
            els.platforms.appendChild(wrap);
          });
        }

        function renderInstagramFormats(value) {
          var isDoc = state.kind === "document";
          if (els.instagramFormatField) els.instagramFormatField.hidden = isDoc;
          els.instagramFormat.disabled = isDoc;
          if (isDoc) {
            els.instagramFormat.innerHTML = "";
            return;
          }
          var options = instagramFormats[state.kind] || instagramFormats.video;
          var keep = options.some(function (item) { return item[0] === value; }) ? value : options[0][0];
          els.instagramFormat.innerHTML = "";
          options.forEach(function (item) {
            var option = document.createElement("option");
            option.value = item[0];
            option.textContent = item[1];
            els.instagramFormat.appendChild(option);
          });
          els.instagramFormat.value = keep;
        }

        function selectedPlatforms() {
          return Array.from(els.platforms.querySelectorAll("input:checked")).map(function (input) {
            return input.value;
          });
        }

        function currentForm() {
          return {
            mediaType: state.kind,
            user: els.profile.value.trim(),
            platforms: selectedPlatforms(),
            title: els.caption.value.trim(),
            description: els.caption.value.trim(),
            firstComment: els.firstComment.value.trim(),
            instagramMediaType: state.kind === "document" ? undefined : els.instagramFormat.value,
            scheduledDate: state.scheduledDate || undefined,
            timezone: (state.scheduledDate && state.timezone) || undefined
          };
        }

        function scheduleLabel() {
          return state.scheduledDate + (state.timezone ? " (" + state.timezone + ")" : "");
        }

        function saveState() {
          var api = oa();
          if (!api.setWidgetState) return;
          api.setWidgetState({
            uploadPostStudio: {
              form: currentForm(),
              files: state.items.map(function (item) {
                return { fileId: item.fileId, fileName: item.fileName, mimeType: item.mimeType };
              }),
              // Staged media URLs (video, carousel images in order, or PDF) so the model can pass them to upload_*.
              stagedMediaUrls: state.stagedMediaUrls,
              lastError: state.lastError || undefined
            }
          });
        }

        // The file input's accept list, with the kind being published first.
        // An Android WebView (the ChatGPT Android app) builds its file picker
        // from the FIRST accept type alone: with a fixed list that began with
        // video/*, photo mode offered only videos. The other kinds stay in the
        // list, so where the whole list is honoured any kind can still be
        // picked and the Studio switches to it. On Android the photo list opens
        // with image/*: a picker built from image/jpeg alone would hide PNG
        // screenshots (an unsupported format still gets the usual message).
        // HEIC is listed except on iPhone and iPad: there, a list without it makes
        // the system hand over a JPEG, which every browser can preview.
        function acceptFor(kind, android, ios) {
          var lists = {
            video: "video/*",
            photos: (android ? "image/*," : "") + "image/jpeg,image/png,image/webp,image/gif" + (ios ? "" : ",.heic,.heif,.avif"),
            document: "application/pdf,.pdf"
          };
          var first = lists[kind] ? kind : "video";
          var rest = ["video", "photos", "document"].filter(function (k) { return k !== first; });
          return [first].concat(rest).map(function (k) { return lists[k]; }).join(",");
        }

        // Re-label the Studio for the kind of media being published.
        function setKind(kind) {
          state.kind = kind === "photos" ? "photos" : kind === "document" ? "document" : "video";
          var agent = navigator.userAgent || "";
          var ios = /iPhone|iPad|iPod/i.test(agent) || (/Macintosh/i.test(agent) && navigator.maxTouchPoints > 1);
          els.fileInput.accept = acceptFor(state.kind, /Android/i.test(agent), ios);
          if (renderedKind !== state.kind || !els.platforms.children.length) {
            renderedKind = state.kind;
            var keepPlatforms = els.platforms.children.length ? selectedPlatforms() : null;
            renderPlatforms(keepPlatforms || initialData().platforms);
            renderInstagramFormats(els.instagramFormat.value || initialData().instagramMediaType);
          }
          var count = state.items.length;
          var photos = state.kind === "photos";
          var doc = state.kind === "document";
          els.studioTitle.textContent = doc
            ? "Document upload studio"
            : photos
            ? (count > 1 ? "Carousel upload studio" : "Photo upload studio")
            : "Video upload studio";
          // With a date from ChatGPT the button schedules; say so, and show the date.
          var verb = state.scheduledDate ? "Schedule " : "Publish ";
          els.publishButton.textContent = verb + (doc
            ? "document"
            : photos
            ? (count > 1 ? "carousel" : "photo")
            : "video");
          els.scheduleNote.hidden = !state.scheduledDate;
          els.scheduleNote.textContent = state.scheduledDate
            ? "Scheduled for " + scheduleLabel() + ". It will not be published now."
            : "";
          // Video, photos, and documents alike: ChatGPT publishes with every option
          // the user asked for in the chat, which the Studio form does not show.
          els.handoffButton.hidden = !oa().sendFollowUpMessage;
          els.handoffHint.hidden = els.handoffButton.hidden;
        }

        function formatBytes(bytes) {
          if (!bytes && bytes !== 0) return "";
          var units = ["B", "KB", "MB", "GB"];
          var size = bytes;
          var unit = 0;
          while (size >= 1024 && unit < units.length - 1) {
            size = size / 1024;
            unit += 1;
          }
          return size.toFixed(unit === 0 ? 0 : 1) + " " + units[unit];
        }

        // --- media selection (pure helpers, exercised by scripts/check-connect-guidance.mjs) ---
        var MAX_PHOTOS = 10;
        var VIDEO_EXT = /\\.(mp4|mov|m4v|webm|mpeg|mpg|avi|mkv)$/i;
        var IMAGE_EXT = /\\.(jpe?g|png|webp|gif|heic|heif|avif)$/i;
        var PDF_EXT = /\\.pdf$/i;
        var IMAGE_TYPES = ["image/jpeg", "image/jpg", "image/png", "image/webp", "image/gif", "image/heic", "image/heif", "image/avif"];

        function fileKind(name, type) {
          var mime = String(type || "").toLowerCase();
          if (mime.indexOf("video/") === 0 || VIDEO_EXT.test(name || "")) return "video";
          if (IMAGE_TYPES.indexOf(mime) >= 0 || IMAGE_EXT.test(name || "")) return "image";
          if (mime.indexOf("image/") === 0) return "unsupported-image";
          if (mime === "application/pdf" || PDF_EXT.test(name || "")) return "document";
          return "";
        }

        function guessImageMime(name, type) {
          var mime = String(type || "").toLowerCase();
          if (IMAGE_TYPES.indexOf(mime) >= 0) return mime === "image/jpg" ? "image/jpeg" : mime;
          var match = /\\.([a-z0-9]+)$/i.exec(name || "");
          var ext = match ? match[1].toLowerCase() : "";
          if (ext === "png") return "image/png";
          if (ext === "webp") return "image/webp";
          if (ext === "gif" || ext === "heic" || ext === "heif" || ext === "avif") return "image/" + ext;
          return "image/jpeg";
        }

        // items: [{ name, type }] -> { kind: "video" | "photos" | "document" } or { error }
        function classifySelection(items) {
          if (!items || !items.length) return { error: "Select a video, images, or a PDF document." };
          var kinds = items.map(function (item) { return fileKind(item.name, item.type); });
          if (kinds.indexOf("unsupported-image") >= 0) {
            return { error: "That image format is not supported. Use JPG, PNG, WEBP, GIF or HEIC." };
          }
          if (kinds.indexOf("") >= 0) {
            return { error: "Only videos, images (JPG, PNG, WEBP, GIF, HEIC), and PDF documents can be published from here." };
          }
          if (kinds.indexOf("document") >= 0) {
            if (items.length > 1) {
              return { error: "Select one PDF document at a time. PDFs can't be mixed with videos or images in one post." };
            }
            return { kind: "document" };
          }
          if (kinds.indexOf("video") >= 0) {
            if (items.length > 1) {
              return { error: "Select one video, or one or more images for a carousel. Videos and images can't be mixed in one post." };
            }
            return { kind: "video" };
          }
          if (items.length > MAX_PHOTOS) {
            return { error: "Select up to " + MAX_PHOTOS + " images per carousel (you picked " + items.length + ")." };
          }
          return { kind: "photos" };
        }

        function parseToolJson(result) {
          if (!result) throw new Error("Tool returned no response.");
          if (result.structuredContent) {
            // Tools wrap payloads via ok() as { result: <payload> }. Unwrap so
            // callers read fields (success, upload_url, …) at the top level,
            // matching the unwrapped JSON we'd get from the text branch below.
            var sc = result.structuredContent;
            return sc && typeof sc === "object" && "result" in sc ? sc.result : sc;
          }
          if (Array.isArray(result.content)) {
            var text = result.content.map(function (item) {
              return item && item.text ? item.text : "";
            }).join("\\n").trim();
            if (text) {
              try {
                return JSON.parse(text);
              } catch (error) {
                throw new Error(text);
              }
            }
          }
          return result;
        }

        // Files up to this size are read into memory before the upload; bigger
        // ones are streamed as they are, so a long video does not exhaust memory.
        // Some mobile file pickers hand over files the browser cannot stream into
        // a request (it fails with a bare network error), while reading them
        // first works.
        var READ_INTO_MEMORY_MAX_BYTES = 200 * 1024 * 1024;
        // Pauses before each new attempt of the staging upload. The signed
        // upload URL stays valid long enough to be reused.
        var PUT_RETRY_DELAYS_MS = [1000, 3000];
        // A stalled staging upload must not spin forever: give up after a
        // base time plus what the file needs at a slow 128 KB/s, at most 1 h.
        var PUT_TIMEOUT_BASE_MS = 120 * 1000;
        var PUT_TIMEOUT_MAX_MS = 60 * 60 * 1000;
        function putTimeoutMs(body) {
          var size = body && typeof body.size === "number" ? body.size
            : body && typeof body.byteLength === "number" ? body.byteLength : 0;
          return Math.min(PUT_TIMEOUT_MAX_MS, PUT_TIMEOUT_BASE_MS + Math.ceil(size / (128 * 1024)) * 1000);
        }
        var UPLOAD_HELP = "Check your connection and try again, or upload it from the Upload-Post dashboard (app.upload-post.com).";

        function errorDetail(error) {
          if (!error) return "unknown error";
          var name = error.name && error.name !== "Error" ? error.name + ": " : "";
          return name + (error.message || String(error));
        }

        // phase: "read" (getting the file from the device) or "upload" (sending it to staging).
        function stagingError(phase, text, detail) {
          var error = new Error(text + "\\nDetails: " + detail);
          error.userMessage = text;
          error.phase = phase;
          error.detail = detail;
          return error;
        }

        function wait(ms) {
          return new Promise(function (resolve) {
            window.setTimeout(resolve, ms);
          });
        }

        async function readUploadBody(file, contentType) {
          if (file.size > READ_INTO_MEMORY_MAX_BYTES || typeof file.arrayBuffer !== "function") {
            return { body: file, mode: "streamed" };
          }
          try {
            return { body: new Blob([await file.arrayBuffer()], { type: contentType }), mode: "read into memory" };
          } catch (error) {
            throw stagingError("read", "Couldn't read the file from your device. Please pick it again.", errorDetail(error));
          }
        }

        // Network errors (fetch rejects with a TypeError) and 5xx answers are
        // retried with the same signed URL; any other answer fails at once.
        async function putToStaging(url, init, label, mode) {
          var tries = PUT_RETRY_DELAYS_MS.length + 1;
          var detail = "";
          var attempt = 0;
          for (; attempt < tries; attempt += 1) {
            if (attempt > 0) {
              setStatus("Upload interrupted, retrying" + label + " (attempt " + (attempt + 1) + " of " + tries + ")…", "warn");
              await wait(PUT_RETRY_DELAYS_MS[attempt - 1]);
            }
            var retryable = false;
            var timeoutMs = putTimeoutMs(init && init.body);
            var controller = typeof AbortController === "function" ? new AbortController() : null;
            var timedOut = false;
            var timer = controller ? setTimeout(function () { timedOut = true; controller.abort(); }, timeoutMs) : null;
            try {
              var res = await fetch(url, controller ? Object.assign({}, init, { signal: controller.signal }) : init);
              if (res.ok) return res;
              detail = "HTTP " + res.status;
              retryable = res.status >= 500;
            } catch (error) {
              detail = timedOut ? "timed out after " + Math.round(timeoutMs / 1000) + " s" : errorDetail(error);
              retryable = !timedOut && !!error && error.name === "TypeError";
            } finally {
              if (timer) clearTimeout(timer);
            }
            if (!retryable) break;
          }
          var made = Math.min(attempt + 1, tries);
          throw stagingError(
            "upload",
            "Couldn't upload the file to Upload-Post. " + UPLOAD_HELP,
            detail + " (" + made + (made === 1 ? " attempt" : " attempts") + ", file " + mode + ")"
          );
        }

        // label: "" for a video/document, " (2 of 5)" style suffix for carousel images.
        async function stageLocalFile(item, mediaType, label) {
          var api = oa();
          var photo = mediaType === "image";
          var doc = mediaType === "document";
          var noun = photo ? "image" : doc ? "document" : "video";
          var defaultMime = photo ? "image/jpeg" : doc ? "application/pdf" : "video/mp4";
          var defaultName = photo ? "chatgpt-image-upload.jpg" : doc ? "chatgpt-document-upload.pdf" : "chatgpt-video-upload.mp4";
          var file = item.file;
          var contentType = item.mimeType || file.type || defaultMime;
          // Read before asking for a staging slot, so a file the device cannot
          // hand over does not leave an unfinished upload behind.
          setStatus("Reading " + noun + label + "…", "warn");
          var upload = await readUploadBody(file, contentType);
          setStatus("Creating Upload-Post upload URL" + label + "…", "warn");
          var created = parseToolJson(await api.callTool("create_media_upload", {
            filename: item.fileName || file.name || defaultName,
            contentType: contentType,
            contentLength: upload.body.size,
            mediaType: mediaType,
            source: "mcp_chatgpt"
          }));
          if (!created.success || !created.upload_url || !created.upload_id) {
            throw new Error(created.message || "Could not create media upload.");
          }

          setStatus("Uploading " + noun + label + " to Upload-Post staging…", "warn");
          var putHeaders = Object.assign({}, created.headers || {});
          if (!putHeaders["Content-Type"]) putHeaders["Content-Type"] = contentType;
          await putToStaging(created.upload_url, {
            method: created.method || "PUT",
            mode: "cors",
            headers: putHeaders,
            body: upload.body
          }, label, upload.mode);

          setStatus("Validating staged media" + label + "…", "warn");
          var completed = parseToolJson(await api.callTool("complete_media_upload", {
            uploadId: created.upload_id
          }));
          if (!completed.success || !completed.media_url) {
            throw new Error(completed.message || "Could not complete media upload.");
          }
          return completed.media_url;
        }

        async function libraryDownloadUrl(item, label) {
          var api = oa();
          if (!item.fileId) {
            throw new Error(
              state.kind === "photos" ? "Select at least one image first."
              : state.kind === "document" ? "Select a PDF document first."
              : "Select a video first."
            );
          }
          if (!api.getFileDownloadUrl) {
            throw new Error("ChatGPT file download URLs are not available in this session.");
          }
          setStatus("Preparing temporary download URL" + label + "…", "warn");
          var ref = await api.getFileDownloadUrl({ fileId: item.fileId });
          var downloadUrl = typeof ref === "string" ? ref : ref.downloadUrl || ref.download_url;
          if (!downloadUrl) {
            throw new Error("ChatGPT did not return a file download URL.");
          }
          return downloadUrl;
        }

        // Stages every selected file one after another (so a carousel never holds
        // more than one unfinished staging slot) and returns the URLs in order.
        // Staged files are reused on a retry within 5 hours and kept in widgetState
        // so ChatGPT can still read the staged URL even if handoff messaging fails.
        async function resolveMediaUrls() {
          var photos = state.kind === "photos";
          var doc = state.kind === "document";
          var total = state.items.length;
          if (!total) {
            throw new Error(
              photos ? "Select at least one image first."
              : doc ? "Select a PDF document first."
              : "Select a video first."
            );
          }
          var stageType = photos ? "image" : doc ? "document" : "video";
          var urls = [];
          for (var i = 0; i < total; i += 1) {
            var item = state.items[i];
            var label = photos && total > 1 ? " (" + (i + 1) + " of " + total + ")" : "";
            if (item.mediaUrl && item.stagedAt && Date.now() - item.stagedAt < 5 * 3600 * 1000) {
              urls.push(item.mediaUrl);
              continue;
            }
            var url = item.file
              ? await stageLocalFile(item, stageType, label)
              : await libraryDownloadUrl(item, label);
            if (item.file) {
              item.mediaUrl = url;
              item.stagedAt = Date.now();
            }
            urls.push(url);
          }
          state.stagedMediaUrls = urls.slice();
          saveState();
          return urls;
        }
        // --- end media selection ---

        function clearSelection() {
          state.items.forEach(function (item) {
            if (item.previewUrl) URL.revokeObjectURL(item.previewUrl);
          });
          state.items = [];
          state.stagedMediaUrls = [];
          els.preview.hidden = true;
          els.preview.removeAttribute("src");
          els.thumbs.hidden = true;
          els.thumbs.innerHTML = "";
        }

        function moveItem(index, delta) {
          var target = index + delta;
          if (target < 0 || target >= state.items.length) return;
          var moved = state.items.splice(index, 1)[0];
          state.items.splice(target, 0, moved);
          renderSelection();
        }

        function removeItem(index) {
          var removed = state.items.splice(index, 1)[0];
          if (removed && removed.previewUrl) URL.revokeObjectURL(removed.previewUrl);
          renderSelection();
        }

        function renderSelection() {
          var photos = state.kind === "photos";
          var doc = state.kind === "document";
          var items = state.items;
          state.stagedMediaUrls = [];
          setKind(state.kind);
          els.preview.hidden = true;
          els.thumbs.innerHTML = "";
          els.thumbs.hidden = !photos || !items.length;
          if (!items.length) {
            els.fileMeta.textContent = "Nothing selected yet.";
            setStatus(waitingStatus(state.kind), "");
            saveState();
            return;
          }
          var fromLibrary = !items[0].file;
          var where = fromLibrary ? " · ChatGPT file library" : " · Upload-Post staging";
          if (doc) {
            var pdf = items[0];
            els.fileMeta.textContent = pdf.fileName + (fromLibrary ? "" : " · " + formatBytes(pdf.size)) + where;
            setStatus(fromLibrary ? "Library PDF selected. Ready to publish to LinkedIn." : "PDF selected. Ready to publish to LinkedIn.", "ok");
            saveState();
            return;
          }
          if (!photos) {
            var video = items[0];
            if (video.previewUrl) {
              els.preview.src = video.previewUrl;
              els.preview.hidden = false;
            }
            els.fileMeta.textContent = video.fileName + (fromLibrary ? "" : " · " + formatBytes(video.size)) + where;
            setStatus(fromLibrary ? "Library video selected. Ready to publish." : "Video selected. Ready to publish.", "ok");
            saveState();
            return;
          }
          items.forEach(function (item, index) {
            var tile = document.createElement("figure");
            tile.className = "thumb";
            if (item.previewUrl) {
              var img = document.createElement("img");
              img.src = item.previewUrl;
              img.alt = item.fileName;
              // Only Safari draws HEIC: elsewhere the tile shows the file's name.
              img.onerror = function () {
                var fallback = document.createElement("div");
                fallback.className = "thumbName";
                fallback.textContent = item.fileName;
                if (img.parentNode) img.parentNode.replaceChild(fallback, img);
              };
              tile.appendChild(img);
            } else {
              var name = document.createElement("div");
              name.className = "thumbName";
              name.textContent = item.fileName;
              tile.appendChild(name);
            }
            var badge = document.createElement("span");
            badge.className = "thumbIndex";
            badge.textContent = String(index + 1);
            tile.appendChild(badge);
            var tools = document.createElement("div");
            tools.className = "thumbTools";
            [["←", "Move earlier", -1], ["→", "Move later", 1]].forEach(function (def) {
              var button = document.createElement("button");
              button.type = "button";
              button.textContent = def[0];
              button.title = def[1];
              button.disabled = items.length < 2 || (def[2] < 0 ? index === 0 : index === items.length - 1);
              button.addEventListener("click", function () { moveItem(index, def[2]); });
              tools.appendChild(button);
            });
            var remove = document.createElement("button");
            remove.type = "button";
            remove.textContent = "×";
            remove.title = "Remove";
            remove.addEventListener("click", function () { removeItem(index); });
            tools.appendChild(remove);
            tile.appendChild(tools);
            els.thumbs.appendChild(tile);
          });
          var totalBytes = items.reduce(function (sum, item) { return sum + (item.size || 0); }, 0);
          var summary = items.length === 1 ? items[0].fileName : items.length + " images, published in this order";
          els.fileMeta.textContent = summary + (fromLibrary ? "" : " · " + formatBytes(totalBytes)) + where;
          setStatus(items.length > 1 ? "Carousel selected. Ready to publish." : "Image selected. Ready to publish.", "ok");
          saveState();
        }

        function setLocalFiles(fileList) {
          var files = Array.from(fileList || []);
          if (!files.length) return;
          var verdict = classifySelection(files.map(function (file) {
            return { name: file.name || "", type: file.type || "" };
          }));
          if (verdict.error) {
            setStatus(verdict.error, "bad");
            return;
          }
          clearSelection();
          dirty.kind = true;
          state.kind = verdict.kind;
          state.items = files.map(function (file, index) {
            var photo = verdict.kind === "photos";
            var doc = verdict.kind === "document";
            return {
              file: file,
              fileId: "",
              fileName: file.name || (photo ? "chatgpt-image-" + (index + 1) + ".jpg" : doc ? "chatgpt-document-upload.pdf" : "chatgpt-video-upload.mp4"),
              mimeType: photo ? guessImageMime(file.name, file.type) : doc ? "application/pdf" : (file.type || "video/mp4"),
              size: file.size,
              previewUrl: doc ? "" : URL.createObjectURL(file)
            };
          });
          renderSelection();
        }

        async function setLibraryFiles() {
          var api = oa();
          if (!api.selectFiles) return;
          var files = await api.selectFiles();
          files = Array.isArray(files) ? files : [];
          if (!files.length) return;
          var described = files.map(function (file) {
            return {
              name: file.fileName || file.file_name || "",
              type: file.mimeType || file.mime_type || "",
              fileId: file.fileId || file.file_id || ""
            };
          });
          var verdict = classifySelection(described);
          if (verdict.error) {
            setStatus(verdict.error, "bad");
            return;
          }
          clearSelection();
          dirty.kind = true;
          state.kind = verdict.kind;
          state.items = described.map(function (file, index) {
            var photo = verdict.kind === "photos";
            var doc = verdict.kind === "document";
            return {
              file: null,
              fileId: file.fileId,
              fileName: file.name || (photo ? "chatgpt-library-image-" + (index + 1) + ".jpg" : doc ? "chatgpt-library-document.pdf" : "chatgpt-library-video.mp4"),
              mimeType: doc ? "application/pdf" : file.type,
              size: 0,
              previewUrl: ""
            };
          });
          renderSelection();
        }

        function syncCapabilities() {
          var api = oa();
          els.libraryButton.hidden = !api.selectFiles;
          els.handoffButton.hidden = !api.sendFollowUpMessage;
          els.handoffHint.hidden = els.handoffButton.hidden;
          var hasCallTool = !!api.callTool;
          if (!hasCallTool) {
            els.publishButton.disabled = true;
            els.handoffButton.disabled = true;
            if (!state.items.length) {
              setStatus("This widget must run inside ChatGPT Apps.", "bad");
            }
          } else {
            if (!busy) {
              els.publishButton.disabled = false;
              els.handoffButton.disabled = false;
            }
            if (!state.items.length && (!els.statusText.textContent || els.statusText.textContent === "This widget must run inside ChatGPT Apps.")) {
              els.statusText.textContent = waitingStatus(state.kind);
              els.statusText.dataset.tone = "";
              els.statusChip.textContent = "Ready";
            }
          }
        }

        function syncFromGlobals() {
          var data = initialData();
          if (!dirty.profile && data.user) {
            els.profile.value = data.user;
          }
          var nextCaption = data.title || data.description || "";
          if (!dirty.caption && nextCaption) {
            els.caption.value = nextCaption;
          }
          if (!dirty.firstComment && data.firstComment) {
            els.firstComment.value = data.firstComment;
          }
          state.scheduledDate = typeof data.scheduledDate === "string" ? data.scheduledDate.trim() : "";
          state.timezone = state.scheduledDate && typeof data.timezone === "string" ? data.timezone.trim() : "";
          if (!dirty.kind && !state.items.length) {
            var nextKind = data.mediaType === "photos" ? "photos" : data.mediaType === "document" ? "document" : "video";
            if (nextKind !== state.kind || !els.platforms.children.length) {
              state.kind = nextKind;
              renderedKind = "";
            }
          }
          if (!dirty.platforms && (data.platforms || !els.platforms.children.length || renderedKind !== state.kind)) {
            renderPlatforms(data.platforms);
          } else if (renderedKind !== state.kind || !els.platforms.children.length) {
            renderPlatforms(els.platforms.children.length ? selectedPlatforms() : data.platforms);
          }
          if (!dirty.instagramFormat && (data.instagramMediaType || !els.instagramFormat.options.length || renderedKind !== state.kind)) {
            renderInstagramFormats(data.instagramMediaType);
          } else if (renderedKind !== state.kind || !els.instagramFormat.options.length) {
            renderInstagramFormats(els.instagramFormat.value || data.instagramMediaType);
          }
          renderedKind = state.kind;
          setKind(state.kind);
          syncCapabilities();
          if (!state.items.length && oa().callTool) {
            els.statusText.textContent = waitingStatus(state.kind);
            els.statusText.dataset.tone = "";
            els.statusChip.textContent = "Ready";
          }
          notifyHeight();
        }

        function applyInitial() {
          els.fileMeta.textContent = "Nothing selected yet.";
          [
            [els.profile, "profile"],
            [els.caption, "caption"],
            [els.firstComment, "firstComment"],
            [els.instagramFormat, "instagramFormat"]
          ].forEach(function (pair) {
            var markDirty = function () {
              dirty[pair[1]] = true;
              saveState();
            };
            pair[0].addEventListener("input", markDirty);
            pair[0].addEventListener("change", markDirty);
          });
          window.addEventListener("openai:set_globals", syncFromGlobals);
          syncFromGlobals();
        }

        function resultText(result) {
          if (!result) return "No response.";
          if (Array.isArray(result.content)) {
            return result.content.map(function (item) {
              return item && item.text ? item.text : JSON.stringify(item);
            }).join("\\n");
          }
          if (result.structuredContent) return JSON.stringify(result.structuredContent, null, 2);
          return JSON.stringify(result, null, 2);
        }

        // upload_* answers "connect your accounts first" with a connect_url
        // (structured) and the same link in the text.
        function findConnectUrl(result) {
          var structured = result && result.structuredContent && result.structuredContent.result;
          if (structured && typeof structured.connect_url === "string") return structured.connect_url;
          var match = /https:\\/\\/app\\.upload-post\\.com\\/(?:connect\\?token=[^\\s"')]+|manage-users)/.exec(resultText(result));
          return match ? match[0].replace(/[.,;:]+$/, "") : "";
        }

        function showConnect(url) {
          connectUrl = url || "";
          els.connectButton.hidden = !connectUrl;
        }

        // A plan refusal (monthly allowance used up, TikTok on the Free plan)
        // carries upgrade_url and next_step in the structured answer.
        function findUpgrade(result) {
          var structured = result && result.structuredContent && result.structuredContent.result;
          if (!structured || typeof structured.upgrade_url !== "string" || !structured.upgrade_url) return null;
          return {
            url: structured.upgrade_url,
            text: typeof structured.next_step === "string" ? structured.next_step : ""
          };
        }

        function showUpgrade(upgrade) {
          upgradeUrl = upgrade && upgrade.url ? upgrade.url : "";
          els.upgradeButton.hidden = !upgradeUrl;
        }

        // Shows the connect or upgrade button the answer calls for; returns
        // the status line to show when the call failed.
        function showResultActions(result, fallback) {
          showConnect(findConnectUrl(result));
          var upgrade = findUpgrade(result);
          showUpgrade(upgrade);
          if (upgradeUrl) {
            return upgrade.text || "Your Upload-Post plan does not allow this upload. Upgrade the plan, then publish again.";
          }
          return connectUrl ? "Connect your social accounts, then publish again." : fallback;
        }

        function requireForm() {
          var form = currentForm();
          if (!form.user) throw new Error("Profile is required.");
          if (!form.platforms.length) throw new Error("Select at least one platform.");
          if (!state.items.length) {
            throw new Error(
              state.kind === "photos" ? "Select at least one image first."
              : state.kind === "document" ? "Select a PDF document first."
              : "Select a video first."
            );
          }
          if (state.kind === "document" && !form.title) {
            throw new Error("Title / caption is required for LinkedIn documents.");
          }
          return form;
        }

        function buildHandoffPrompt(kind, urls, form) {
          var lines = kind === "photos"
            ? [
                "The Upload-Post studio staged " + urls.length + (urls.length === 1 ? " image" : " images (a carousel)") + ".",
                "Publish them with upload_photos, passing photosPathsOrUrls exactly in this order:",
                JSON.stringify(urls),
                "Include every option I asked for in this chat (for example a caption per platform, a Facebook Page, scheduledDate) in the call."
              ]
            : kind === "document"
            ? [
                "The Upload-Post studio staged the PDF document.",
                "Publish it to LinkedIn with upload_document, passing documentPathOrUrl: " + urls[0],
                "Include every option I asked for in this chat (for example title, description, linkedinVisibility, targetLinkedinPageId, firstComment, scheduledDate) in the call."
              ]
            : [
                "The Upload-Post studio staged the video.",
                "Publish it with upload_video, passing videoPathOrUrl: " + urls[0],
                "Include every option I asked for in this chat (for example tiktokCoverTimestamp, privacy, scheduledDate) in the call."
              ];
          if (form.user) lines.push("Profile (user): " + form.user);
          if (kind !== "document" && form.platforms.length) lines.push("Platforms: " + form.platforms.join(", "));
          if (kind !== "document" && form.platforms.indexOf("instagram") >= 0) {
            lines.push("Instagram format (instagramMediaType): " + form.instagramMediaType);
          }
          if (form.title) lines.push((kind === "document" ? "Title / caption: " : "Caption: ") + form.title);
          if (form.firstComment) lines.push("First comment: " + form.firstComment);
          if (form.scheduledDate) {
            lines.push(
              "Schedule it, do not publish it now. scheduledDate: " + form.scheduledDate +
              (form.timezone ? ", timezone: " + form.timezone : "")
            );
          }
          lines.push(
            "The staged " + (kind === "photos" ? "URLs stay" : "URL stays") +
            " valid for a few hours. Ask me for anything still missing" +
            (kind === "document" ? " before publishing." : ", such as a different caption per platform, before publishing.")
          );
          return lines.join("\\n");
        }

        // The message for ChatGPT stays on screen with a copy button, even after
        // ChatGPT says it took it: ChatGPT can drop a follow-up message and still
        // report success (agent feedback, December 2026, mostly the iOS app), and
        // then this text is the only way the user can hand the files over.
        var pendingCopyText = "";

        function showHandoffMessage(prompt) {
          pendingCopyText = prompt;
          els.result.style.display = "block";
          els.result.textContent = prompt;
          els.copyButton.textContent = "Copy message for ChatGPT";
          els.copyButton.hidden = false;
          notifyHeight();
        }

        function selectResultText() {
          try {
            var range = document.createRange();
            range.selectNodeContents(els.result);
            var selection = window.getSelection();
            selection.removeAllRanges();
            selection.addRange(range);
            return true;
          } catch (_error) {
            return false;
          }
        }

        async function copyHandoffMessage() {
          var text = pendingCopyText;
          if (!text) return;
          var copied = false;
          try {
            if (typeof navigator !== "undefined" && navigator.clipboard && navigator.clipboard.writeText) {
              await navigator.clipboard.writeText(text);
              copied = true;
            }
          } catch (_error) {
            copied = false;
          }
          if (!copied) {
            // The chat can sandbox the clipboard; leave the text selected to copy by hand.
            var selected = selectResultText();
            try {
              copied = selected && typeof document.execCommand === "function" && document.execCommand("copy");
            } catch (_error) {
              copied = false;
            }
          }
          if (copied) {
            els.copyButton.textContent = "Copied";
            setStatus("Copied. Paste it in the chat and send it.", "ok");
          } else {
            setStatus("Select the message above, copy it, and paste it in the chat.", "warn");
          }
        }

        async function sendHandoff(urls, form) {
          var kind = state.kind;
          var api = oa();
          var prompt = buildHandoffPrompt(kind, urls, form);
          var noun = kind === "photos" ? "images" : kind === "document" ? "PDF document" : "video";
          showHandoffMessage(prompt);
          if (!api.sendFollowUpMessage) {
            setStatus("Your " + noun + " is staged. Copy the message below and paste it into ChatGPT.", "warn");
            return;
          }
          setStatus("Sending the staged " + noun + " to ChatGPT…", "warn");
          try {
            await api.sendFollowUpMessage({ prompt: prompt });
          } catch (error) {
            setStatus(
              "Staged, but ChatGPT could not receive it automatically (" + errorDetail(error) + "). Copy the message below and paste it in the chat.",
              "warn"
            );
            return;
          }
          setStatus(
            "Sent to ChatGPT. If ChatGPT does not answer about your " + (kind === "photos" && urls.length === 1 ? "image" : noun) +
              " in a few seconds, tap Copy message for ChatGPT and paste it in the chat.",
            "ok"
          );
        }

        // The date ChatGPT opened the Studio with goes on every publish call;
        // without one the payload is the same as before.
        function withSchedule(payload, form) {
          if (!form.scheduledDate) return payload;
          payload.scheduledDate = form.scheduledDate;
          if (form.timezone) payload.timezone = form.timezone;
          return payload;
        }

        async function publish() {
          var form = requireForm();
          var kind = state.kind;
          var urls = await resolveMediaUrls();
          var api = oa();
          if (kind === "document") {
            var docPayload = {
              documentPathOrUrl: urls[0],
              title: form.title,
              user: form.user,
              description: form.description || undefined,
              firstComment: form.firstComment || undefined,
              asyncUpload: true
            };
            withSchedule(docPayload, form);
            setStatus("Calling Upload-Post…", "warn");
            var docResult;
            try {
              docResult = await api.callTool("upload_document", docPayload);
            } catch (err) {
              // If the host blocks direct widget calls to upload_document,
              // hand the already-staged PDF URL back to ChatGPT, and say why.
              await sendHandoff(urls, form);
              els.result.style.display = "block";
              els.result.textContent =
                "The Studio could not publish the document itself (" + errorDetail(err) + "), so it was handed to ChatGPT to publish." +
                (els.result.textContent ? "\\n\\n" + els.result.textContent : "");
              return;
            }
            els.result.style.display = "block";
            els.result.textContent = resultText(docResult);
            var docFailure = showResultActions(docResult, "Upload-Post could not publish this document.");
            if (docResult && docResult.isError) {
              setStatus(docFailure, "bad");
              return;
            }
            setStatus(
              form.scheduledDate
                ? "Document scheduled for " + scheduleLabel() + ". You can close this window."
                : "Document upload queued. You can close this window; request_id is only for optional status checks.",
              "ok"
            );
            return;
          }
          var photos = kind === "photos";
          var platformOptions = {};
          if (form.platforms.indexOf("instagram") >= 0) {
            platformOptions.instagramMediaType = form.instagramMediaType;
          }
          var toolName = photos ? "upload_photos" : "upload_video";
          var payload = photos
            ? {
                photosPathsOrUrls: urls,
                user: form.user,
                platforms: form.platforms,
                title: form.title,
                description: form.description,
                firstComment: form.firstComment || undefined,
                asyncUpload: true,
                platformOptions: platformOptions
              }
            : {
                videoPathOrUrl: urls[0],
                videoFilename: state.items[0].fileName || "chatgpt-video-upload.mp4",
                user: form.user,
                platforms: form.platforms,
                title: form.title,
                description: form.description,
                firstComment: form.firstComment || undefined,
                asyncUpload: true,
                platformOptions: platformOptions
              };
          withSchedule(payload, form);
          setStatus("Calling Upload-Post…", "warn");
          var result = await api.callTool(toolName, payload);
          els.result.style.display = "block";
          els.result.textContent = resultText(result);
          var failure = showResultActions(
            result,
            photos ? "Upload-Post could not publish these images." : "Upload-Post could not publish this video."
          );
          if (result && result.isError) {
            setStatus(failure, "bad");
            return;
          }
          setStatus(
            form.scheduledDate
              ? "Scheduled for " + scheduleLabel() + ". You can close this window."
              : "Upload queued. You can close this window; request_id is only for optional status checks.",
            "ok"
          );
        }

        // Stage the media and hand the URLs back to ChatGPT, which then calls
        // upload_video / upload_photos / upload_document itself with every option
        // the user asked for in the chat (TikTok cover frame, privacy, schedule,
        // a caption per platform…). The Studio form only carries the common fields.
        async function handOff() {
          var kind = state.kind;
          if (!state.items.length) {
            throw new Error(
              kind === "photos" ? "Select at least one image first."
              : kind === "document" ? "Select a PDF document first."
              : "Select a video first."
            );
          }
          var form = currentForm();
          var urls = await resolveMediaUrls();
          await sendHandoff(urls, form);
        }

        els.pickButton.addEventListener("click", function () {
          els.fileInput.click();
        });
        els.fileInput.addEventListener("change", function (event) {
          setLocalFiles(event.target.files);
          event.target.value = "";
        });
        els.libraryButton.addEventListener("click", function () {
          setLibraryFiles().catch(function (error) {
            setStatus(error.message || String(error), "bad");
          });
        });
        ["dragenter", "dragover"].forEach(function (name) {
          els.dropTarget.addEventListener(name, function (event) {
            event.preventDefault();
            els.dropTarget.classList.add("is-over");
          });
        });
        ["dragleave", "drop"].forEach(function (name) {
          els.dropTarget.addEventListener(name, function (event) {
            event.preventDefault();
            els.dropTarget.classList.remove("is-over");
          });
        });
        els.dropTarget.addEventListener("drop", function (event) {
          setLocalFiles(event.dataTransfer && event.dataTransfer.files);
        });
        els.connectButton.addEventListener("click", function () {
          if (!connectUrl) return;
          var api = oa();
          if (api.openExternal) {
            api.openExternal({ href: connectUrl });
          } else {
            window.open(connectUrl, "_blank", "noopener");
          }
        });
        els.upgradeButton.addEventListener("click", function () {
          if (!upgradeUrl) return;
          var api = oa();
          if (api.openExternal) {
            api.openExternal({ href: upgradeUrl });
          } else {
            window.open(upgradeUrl, "_blank", "noopener");
          }
        });

        function runAction(action) {
          busy = true;
          els.publishButton.disabled = true;
          els.handoffButton.disabled = true;
          els.result.style.display = "none";
          els.copyButton.hidden = true;
          showConnect("");
          showUpgrade(null);
          state.lastError = null;
          action()
            .catch(function (error) {
              var message = error && error.message ? error.message : String(error);
              state.lastError = {
                phase: (error && error.phase) || "other",
                message: (error && error.userMessage) || message,
                detail: (error && error.detail) || ""
              };
              els.result.style.display = "block";
              els.result.textContent = message;
              setStatus(state.lastError.message, "bad");
            })
            .finally(function () {
              busy = false;
              var hasCallTool = !!oa().callTool;
              els.publishButton.disabled = !hasCallTool;
              els.handoffButton.disabled = !hasCallTool;
              saveState();
              notifyHeight();
            });
        }
        els.publishButton.addEventListener("click", function () {
          runAction(publish);
        });
        els.handoffButton.addEventListener("click", function () {
          runAction(handOff);
        });
        els.copyButton.addEventListener("click", function () {
          copyHandoffMessage();
        });

        applyInitial();
      })();
    </script>
  </body>
</html>`;


/**
 * The Studio with the web composer on top (UPLOAD_POST_STUDIO_EMBED). The
 * composer replaces the form once it reports `upload-post:ready`; if it does not
 * (origin not allowed, code refused twice, no answer), the form stays.
 */
export function studioEmbedHtml(origin: string): string {
  const snippet = `    <div id="upComposer" hidden>
      <div style="display:flex;justify-content:flex-end;padding:6px 10px 0"><button id="upComposerFull" type="button" hidden>Full screen</button></div>
      <div id="upComposerStatus" class="status"></div>
      <div id="upComposerFrame"></div>
      <div id="upComposerDone" class="panel" hidden>
        <p id="upComposerDoneTitle" class="dropTitle"></p>
        <p id="upComposerDoneDetail" class="dropHint"></p>
      </div>
    </div>
    <script>
      (function () {
        var APP_ORIGIN = ${JSON.stringify(origin)};
        var COMPOSE_PATH = ${JSON.stringify(COMPOSER_PATH)};
        var META_KEY = ${JSON.stringify(COMPOSER_META_KEY)};
        var STUDIO_TOOL = "open_upload_studio";
        var MAX_HASH_PREFILL = 6000;
        var READY_TIMEOUT_MS = 15000;
        var EXPIRY_MARGIN_MS = 30000;
        var openai = window.openai || {};
        var shell = document.querySelector(".shell");
        var box = document.getElementById("upComposer");
        var frameBox = document.getElementById("upComposerFrame");
        var statusEl = document.getElementById("upComposerStatus");
        var frame = null, readySeen = false, started = false, retried = false, timer = null;
        var MIN_HEIGHT = 640;
        var OPEN_LINK_HOSTS = ${JSON.stringify(OPEN_LINK_HOSTS)};
        ${allowedComposerLink.toString()}
        var pendingPrefill = null, lastHeight = MIN_HEIGHT, done = false;

        function height() {
          if (!openai.notifyIntrinsicHeight) return;
          window.requestAnimationFrame(function () { openai.notifyIntrinsicHeight(document.body.scrollHeight); });
        }
        function metaOf(m) {
          var c = m && m[META_KEY];
          return c && typeof c.code === "string" && c.code ? c : null;
        }
        function b64url(s) {
          var bytes = new TextEncoder().encode(s);
          var bin = "";
          for (var i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
          return btoa(bin).replace(/\\+/g, "-").replace(/\\//g, "_").replace(/=+$/, "");
        }
        // Back to the Studio's own form.
        function useForm() {
          if (timer) { clearTimeout(timer); timer = null; }
          if (frame) { frame.remove(); frame = null; }
          if (!done) { box.hidden = true; shell.hidden = false; }
          height();
        }
        // A new code: the widget calls the Studio tool again (its result carries one).
        function fresh() {
          if (typeof openai.callTool !== "function") return Promise.reject(new Error("no callTool"));
          return Promise.resolve(openai.callTool(STUDIO_TOOL, openai.toolInput || {})).then(function (res) {
            var m = metaOf(res && (res._meta || res.meta || res.toolResponseMetadata));
            if (!m) throw new Error("no code");
            return m;
          });
        }
        function load(m) {
          if (frame) frame.remove();
          readySeen = false;
          var hash = "code=" + encodeURIComponent(m.code);
          var enc = m.prefill ? b64url(JSON.stringify(m.prefill)) : "";
          pendingPrefill = null;
          if (enc && enc.length <= MAX_HASH_PREFILL) hash += "&prefill=" + enc;
          else if (enc) pendingPrefill = m.prefill;
          if (openai.theme === "dark" || openai.theme === "light") hash += "&theme=" + openai.theme;
          frame = document.createElement("iframe");
          frame.title = "Upload-Post composer";
          // Loads out of sight; the form stays until the composer is ready.
          frame.style.cssText = "display:block;width:100%;height:0;border:0;visibility:hidden";
          frame.src = APP_ORIGIN + COMPOSE_PATH + "#" + hash;
          frameBox.appendChild(frame);
          box.hidden = false;
          if (timer) clearTimeout(timer);
          timer = setTimeout(function () { if (!readySeen) useForm(); }, READY_TIMEOUT_MS);
        }
        function start() {
          if (started) return;
          var persisted = openai.widgetState && openai.widgetState.uploadPostComposer;
          if (persisted && persisted.published) { started = true; showDone(persisted.published); return; }
          var m = metaOf(openai.toolResponseMetadata);
          if (!m) return;
          started = true;
          if (m.expires_at && m.expires_at - Date.now() < EXPIRY_MARGIN_MS) fresh().then(load, useForm);
          else load(m);
        }
        function showDone(p) {
          done = true;
          if (timer) { clearTimeout(timer); timer = null; }
          if (frame) { frame.remove(); frame = null; }
          var where = p.platforms && p.platforms.length ? p.platforms.join(", ") : "the selected platforms";
          document.getElementById("upComposerDoneTitle").textContent = p.pending_approval
            ? "Sent for team approval (" + where + ")."
            : (p.scheduled ? "Scheduled for " : "Sent to ") + where + ".";
          document.getElementById("upComposerDoneDetail").textContent = p.request_id ? "Request ID: " + p.request_id : "";
          document.getElementById("upComposerDone").hidden = false;
          statusEl.textContent = "";
          box.hidden = false;
          shell.hidden = true;
          height();
        }
        window.addEventListener("message", function (event) {
          if (!frame || event.source !== frame.contentWindow || event.origin !== APP_ORIGIN) return;
          var d = event.data;
          if (!d || typeof d !== "object" || typeof d.type !== "string") return;
          if (d.type === "upload-post:ready") {
            readySeen = true;
            if (timer) { clearTimeout(timer); timer = null; }
            frame.style.visibility = "visible";
            var full = document.getElementById("upComposerFull");
            if (typeof openai.requestDisplayMode === "function") {
              full.hidden = false;
              full.onclick = function () {
                var mode = openai.displayMode === "fullscreen" ? "inline" : "fullscreen";
                Promise.resolve(openai.requestDisplayMode({ mode: mode })).catch(function () {});
              };
            }
            frame.style.height = lastHeight + "px";
            shell.hidden = true;
            statusEl.textContent = "";
            if (pendingPrefill) { frame.contentWindow.postMessage({ type: "upload-post:prefill", data: pendingPrefill }, APP_ORIGIN); pendingPrefill = null; }
            height();
          } else if (d.type === "upload-post:resize") {
            var h = Number(d.height);
            if (isFinite(h) && h > 0) {
              // At least MIN_HEIGHT: the composer's dialogs are position:fixed and not in its height.
              lastHeight = Math.min(Math.max(Math.ceil(h), MIN_HEIGHT), 5000);
              if (readySeen) { frame.style.height = lastHeight + "px"; height(); }
            }
          } else if (d.type === "upload-post:published") {
            var p = {
              request_id: d.request_id === undefined || d.request_id === null ? "" : String(d.request_id),
              scheduled: d.scheduled === true,
              pending_approval: d.pending_approval === true,
              platforms: Array.isArray(d.platforms) ? d.platforms.map(String) : []
            };
            // The widget state is what the model reads of this widget.
            if (openai.setWidgetState) {
              openai.setWidgetState(Object.assign({}, openai.widgetState || {}, { uploadPostComposer: { published: p } }));
            }
            showDone(p);
          } else if (d.type === "upload-post:error") {
            if (!readySeen) {
              // Before "ready" only the sign-in code fails (used or expired): one new code, then the form.
              if (!retried) { retried = true; fresh().then(load, useForm); } else useForm();
              return;
            }
            statusEl.textContent = typeof d.message === "string" ? d.message : "Something went wrong in the composer.";
            statusEl.dataset.tone = "bad";
            height();
          } else if (d.type === "upload-post:open-link") {
            if (typeof d.url === "string" && allowedComposerLink(d.url, APP_ORIGIN)) {
              if (openai.openExternal) openai.openExternal({ href: d.url });
              else window.open(d.url, "_blank", "noopener");
            }
          }
        });
        window.addEventListener("openai:set_globals", start);
        start();
      })();
    </script>
`;
  return uploadStudioHtml.replace(/<\/body>\s*<\/html>\s*$/, `${snippet}  </body>\n</html>`);
}
