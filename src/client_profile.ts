/**
 * The subset of MCP `clientInfo` this server cares about, plus the HTTP
 * User-Agent when there is one. ChatGPT sends `openai-mcp/1.0.0` in both, so
 * matching either keeps the Studio alive if one of them ever changes.
 */
export interface ClientInfoLike {
  name?: unknown;
  version?: unknown;
  userAgent?: unknown;
  /** `initialize` → `params.capabilities`, to read the MCP Apps extension. */
  capabilities?: unknown;
}

/**
 * Per-session view of the connected MCP client, resolved from the
 * `initialize` handshake (`clientInfo`).
 *
 * The hosted Upload Studio widget speaks the ChatGPT Apps SDK bridge
 * (`text/html+skybridge` + `window.openai`). Any other host that honours
 * `_meta.ui.resourceUri` (claude.ai, VS Code, …) tries to render it as an MCP
 * App, fails, and shows the user "Upload Post MCP cannot be reached". So the
 * Studio is only advertised to ChatGPT; everyone else gets the plain media
 * staging tools and text guidance instead.
 */
export type ClientKind = "chatgpt" | "other";

export interface ClientProfile {
  kind: ClientKind;
  name: string;
  version: string;
  /**
   * The client declared the MCP Apps extension (`io.modelcontextprotocol/ui`)
   * with the `text/html;profile=mcp-app` type in `initialize`, so it renders
   * `ui://` views. Only then are MCP Apps views advertised to it.
   */
  mcpApps: boolean;
}

export interface SessionContext {
  /** Undefined until the client has completed `initialize`. */
  profile?: ClientProfile;
}

const DEFAULT_STUDIO_CLIENT_PATTERN = "openai|chatgpt";

function studioClientPattern(): RegExp {
  const raw = process.env.UPLOAD_POST_STUDIO_CLIENTS?.trim() || DEFAULT_STUDIO_CLIENT_PATTERN;
  try {
    return new RegExp(raw, "i");
  } catch {
    return new RegExp(DEFAULT_STUDIO_CLIENT_PATTERN, "i");
  }
}

/** MCP Apps extension id and resource type (SEP-1865, spec 2026-01-26). */
export const MCP_APPS_EXTENSION = "io.modelcontextprotocol/ui";
export const MCP_APP_MIME_TYPE = "text/html;profile=mcp-app";

/**
 * Whether `initialize` capabilities declare MCP Apps support. The spec makes
 * `mimeTypes` required, so a declaration that lists types but not ours does
 * not count. `UPLOAD_POST_MCP_APPS=off` turns every MCP Apps view off.
 */
export function supportsMcpApps(capabilities: unknown): boolean {
  if (/^(0|false|no|off)$/i.test(process.env.UPLOAD_POST_MCP_APPS?.trim() ?? "")) return false;
  const extensions = (capabilities as { extensions?: unknown } | null | undefined)?.extensions;
  if (!extensions || typeof extensions !== "object") return false;
  const ui = (extensions as Record<string, unknown>)[MCP_APPS_EXTENSION];
  if (!ui || typeof ui !== "object") return false;
  const mimeTypes = (ui as { mimeTypes?: unknown }).mimeTypes;
  return Array.isArray(mimeTypes) && mimeTypes.includes(MCP_APP_MIME_TYPE);
}

export function detectClientProfile(info: ClientInfoLike | undefined): ClientProfile {
  const name = (info?.name ?? "").toString();
  const version = (info?.version ?? "").toString();
  const userAgent = (info?.userAgent ?? "").toString();
  const pattern = studioClientPattern();
  const kind: ClientKind = pattern.test(name) || pattern.test(userAgent) ? "chatgpt" : "other";
  return {
    kind,
    name: name || "unknown",
    version: version || "unknown",
    mcpApps: supportsMcpApps(info?.capabilities),
  };
}

export function isChatGpt(ctx: SessionContext): boolean {
  return ctx.profile?.kind === "chatgpt";
}

/**
 * MCP Apps views built on the open standard (not the ChatGPT-only Studio).
 * ChatGPT is left out on purpose: its tool surface is the reviewed one, and
 * these views join it with the next app submission.
 */
export function showsMcpAppsViews(ctx: SessionContext): boolean {
  return ctx.profile?.kind === "other" && ctx.profile.mcpApps === true;
}

/**
 * Text handed to models on hosts without the Studio, explaining how to get a
 * local/attached file into Upload-Post.
 */
export const LOCAL_FILE_GUIDANCE =
  "A hosted MCP server cannot read files on the user's machine or chat attachments (`/mnt/data`, sandbox paths). " +
  "To publish a local file: (1) if this client can run HTTP requests itself (for example a coding agent with a shell), " +
  "stage it with `create_media_upload` (returns `upload_id` + `upload_url`), PUT the raw file bytes to `upload_url` with the same Content-Type, " +
  "call `complete_media_upload` and pass the returned `media_url` as the media URL; (2) otherwise ask the user for a public HTTPS URL of the file, " +
  "or tell them to publish it from the dashboard at https://app.upload-post.com. Staged media is deleted after 24 hours.";

/**
 * The same guidance for hosts that render MCP Apps views, where the composer
 * view (`open_composer`) lets the user add the file in the chat itself.
 */
export const LOCAL_FILE_GUIDANCE_COMPOSER =
  "A hosted MCP server cannot read files on the user's machine or chat attachments (`/mnt/data`, sandbox paths). " +
  "To publish a local or attached file, call `open_composer`: Upload-Post's composer opens in the chat, prefilled with the post, and the user adds the file there and publishes. " +
  "A client that can run HTTP requests itself (for example a coding agent with a shell) can instead stage the file with `create_media_upload` (returns `upload_id` + `upload_url`), PUT the raw file bytes to `upload_url` with the same Content-Type, " +
  "call `complete_media_upload` and pass the returned `media_url` as the media URL. Staged media is deleted after 24 hours.";

/** Local-file guidance for this client: with the composer where it renders. */
export function localFileGuidance(ctx: SessionContext): string {
  return showsMcpAppsViews(ctx) ? LOCAL_FILE_GUIDANCE_COMPOSER : LOCAL_FILE_GUIDANCE;
}
