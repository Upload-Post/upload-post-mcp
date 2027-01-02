import { AsyncLocalStorage } from "node:async_hooks";
import { McpServer } from "@modelcontextprotocol/server";
import { compactToolSchemas } from "./list_schemas.js";
import { logToolErrors } from "./tool_error_log.js";
import { installRateLimitBackoff } from "./rate_limit.js";
import { PACKAGE_VERSION, UploadPostMcpClient } from "./client.js";
import { registerUploadTools } from "./tools/upload.js";
import { registerStatusTools } from "./tools/status.js";
import { registerScheduleTools } from "./tools/schedule.js";
import { registerAnalyticsTools } from "./tools/analytics.js";
import { registerAudienceTools } from "./tools/audience.js";
import { registerUserTools } from "./tools/users.js";
import { registerPagesTools } from "./tools/pages.js";
import { registerCommentTools } from "./tools/comments.js";
import { registerPostTools } from "./tools/posts.js";
import { registerDmTools } from "./tools/dms.js";
import { registerFfmpegTools } from "./tools/ffmpeg.js";
import { registerQueueTools } from "./tools/queue.js";
import { registerUploadStudio } from "./tools/upload_studio.js";
import { registerMediaUploadTools } from "./tools/media_uploads.js";
import { registerFeedbackTools } from "./tools/feedback.js";
import { registerWebhookTools } from "./tools/webhooks.js";
import { registerPostActionTools } from "./tools/post_actions.js";
import { registerTelegramTools } from "./tools/telegram.js";
import { registerBlueskyTools } from "./tools/bluesky.js";
import { registerGoogleBusinessTools } from "./tools/google_business.js";
import { registerYoutubeTools } from "./tools/youtube.js";
import { registerNetworksView } from "./tools/networks.js";
import { registerComposerView } from "./tools/composer.js";
import { registerAdsTools } from "./tools/ads.js";
import { registerTiktokAdsTools } from "./tools/tiktok_ads.js";
import { registerPinterestAdsTools } from "./tools/pinterest_ads.js";
import { registerXAdsTools } from "./tools/x_ads.js";
import { registerLinkedinAdsTools } from "./tools/linkedin_ads.js";
import { registerMetaAdsTools } from "./tools/meta_ads.js";
import { refuseUnknownArguments } from "./tools/resource.js";
import { registerWebhookSubscriptionTools } from "./tools/webhook_subscriptions.js";
import { registerApprovalTools } from "./tools/approvals.js";
import { registerAccountExtraTools } from "./tools/account_extras.js";
import { registerWhatsappTools } from "./tools/whatsapp.js";
import { registerNetworkExtraTools } from "./tools/network_extras.js";
import { registerPhoneNumberTools } from "./tools/phone_numbers.js";
import { applySecondWaveParameters } from "./extensions.js";
import { answerForChatGpt } from "./chatgpt_answers.js";
import { UPGRADE_URL, UPGRADE_URL_NOTES, X_ALLOWANCE_NOTE, X_ALLOWANCE_NOTE_CHATGPT, X_PLAN_NOTE, X_REPLY_LIMIT, X_REPLY_LIMIT_CHATGPT } from "./plan.js";
import { applyConfirmationGates } from "./confirm.js";
import {
  detectClientProfile,
  isChatGpt,
  showsMcpAppsViews,
  type ClientInfoLike,
  type ClientProfile,
  type SessionContext,
} from "./client_profile.js";

type RequestHandler = (request: unknown, extra: unknown) => Promise<unknown> | unknown;

interface SessionScope {
  client: UploadPostMcpClient;
  ctx: SessionContext;
}

interface ServerTemplate {
  registeredTools: Record<string, unknown>;
  registeredResources: Record<string, unknown>;
  registeredResourceTemplates: Record<string, unknown>;
  cachedToolsList: unknown;
  callTool: RequestHandler;
  listResources?: RequestHandler;
  listResourceTemplates?: RequestHandler;
  readResource?: RequestHandler;
}

const sessionStore = new AsyncLocalStorage<SessionScope>();
const templateCache = new Map<string, ServerTemplate>();
const MAX_TEMPLATES = 32;

const SERVER_INFO = {
  name: "upload-post",
  title: "Upload-Post",
  version: PACKAGE_VERSION,
  websiteUrl: "https://www.upload-post.com",
  description:
    "Publish, schedule and analyze social media across TikTok, Instagram, YouTube, LinkedIn, Facebook, X, Threads, Pinterest, Reddit, Bluesky, Google Business, Discord and Telegram.",
  // Branding over the protocol, so clients don't have to sniff the origin
  // for a favicon and show whatever they cached for the host instead.
  icons: [
    {
      src: "https://www.upload-post.com/favicon-32.png",
      mimeType: "image/png",
      sizes: ["32x32"],
    },
    {
      src: "https://www.upload-post.com/favicon-192.png",
      mimeType: "image/png",
      sizes: ["192x192"],
    },
    {
      src: "https://www.upload-post.com/favicon-512.png",
      mimeType: "image/png",
      sizes: ["512x512"],
    },
  ],
};

// How long a 2026-07-28 client may reuse these answers. They hold nothing of the
// user, but they do depend on the kind of client that asks, so in general no cache
// that several clients share may keep them (`private`).
const MINUTE_MS = 60_000;
const cacheHints = (cacheScope: "public" | "private") => ({
  "server/discover": { ttlMs: 60 * MINUTE_MS, cacheScope },
  "tools/list": { ttlMs: 10 * MINUTE_MS, cacheScope },
  "resources/list": { ttlMs: 10 * MINUTE_MS, cacheScope },
  "resources/templates/list": { ttlMs: 10 * MINUTE_MS, cacheScope },
  "resources/read": { ttlMs: 10 * MINUTE_MS, cacheScope },
});

const UPGRADE_LINK_SENTENCE = ", and give them the upgrade link " + UPGRADE_URL;

const serverInstructions = (upgradeLink: string): string =>
    "Tools for publishing, scheduling, analyzing and managing social media posts via Upload-Post (TikTok, Instagram, YouTube, LinkedIn, Facebook, Pinterest, Threads, Reddit, Bluesky, X, Google Business, Discord, Telegram). Async uploads return a request_id — poll get_status about every 10 s, for up to about 15 min, until `status` is completed, failed or retryable (pending_approval: it waits for a team approval, stop polling). " +
    "Before publishing, call list_users to get the exact profile name (`user`) and see which platforms are connected; never invent a profile name. " +
    "New accounts start with no profile and no connected social account. If list_users returns no profiles, or the platform the user wants is not connected or needs reconnecting, do not guess and do not try to publish: call get_connect_link (or use the `connect_url` in the response), give the user the link, ask them to tell you when they have connected their accounts, and wait. Then call list_users again and publish. " +
    "Plans: get_account_info returns the account `plan`; \"Default\" is the Free plan, which caps uploads per month and cannot publish to TikTok; publishing to X needs Basic or higher too when list_users answers `x_requires_upgrade: true` (connecting X and reading it do not). If such a user wants TikTok or X, say so before connecting it or preparing the post" + upgradeLink + ". If they ask to publish to X all the same, send it: the API decides. When an upload is refused with `upgrade_url` (monthly allowance used up, or TikTok or X on the Free plan), do not retry it as is: relay `next_step` and the link. " +
    X_ALLOWANCE_NOTE +
    " " +
    "If a tool fails in a way you cannot understand, behaves differently from its description, or you need something no tool offers, tell the Upload-Post team once with the send_feedback tool when you have it (describe the API, never the user's content or credentials), then carry on helping the user.";

const SERVER_OPTIONS = { instructions: serverInstructions(UPGRADE_LINK_SENTENCE), cacheHints: cacheHints("private") };
// ChatGPT's scanner holds every newer version of these instructions without a
// reason ("need further review", 2026-12-18; without the pricing URL too), and a
// held version blocks the updates of the tools it mentions. ChatGPT gets the text
// OpenAI approved; the rest reaches it in the tool descriptions and answers
// (next_step when an upload is refused, the X allowance notes).
const CHATGPT_SERVER_OPTIONS = {
  // Every user of ChatGPT gets the same lists, so one copy may serve them all.
  cacheHints: cacheHints("public"),
  instructions:
    "Tools for publishing, scheduling, analyzing and managing social media posts via Upload-Post (TikTok, Instagram, YouTube, LinkedIn, Facebook, Pinterest, Threads, Reddit, Bluesky, X, Google Business, Discord, Telegram). Async uploads return a request_id — poll get_status until success. " +
    "Before publishing, call list_users to get the exact profile name (`user`) and see which platforms are connected; never invent a profile name. " +
    "New accounts start with no profile and no connected social account. If list_users returns no profiles, or the platform the user wants is not connected or needs reconnecting, do not guess and do not try to publish: call get_connect_link (or use the `connect_url` in the response), give the user the link, ask them to tell you when they have connected their accounts, and wait. Then call list_users again and publish.",
};

function envFingerprint(): string {
  return [
    process.env.UPLOAD_POST_MCP_APPS ?? "",
    process.env.UPLOAD_POST_STUDIO_CLIENTS ?? "",
    process.env.OAUTH_ISSUER ?? "",
    process.env.UPLOAD_POST_MCP_SERVER_URL ?? "",
    process.env.UPLOAD_POST_MCP_PUBLIC_URL ?? "",
    process.env.UPLOAD_POST_STUDIO_URL ?? "",
    process.env.UPLOAD_POST_STUDIO_EMBED ?? "",
    process.env.UPLOAD_POST_APP_URL ?? "",
    process.env.UPLOAD_POST_WIDGET_DOMAIN ?? "",
    process.env.UPLOAD_POST_R2_CONNECT_DOMAINS ?? "",
    process.env.UPLOAD_POST_R2_CONNECT_DOMAIN ?? "",
  ].join("|");
}

function serverOptionsFor(profile: ClientProfile | undefined) {
  return profile?.kind === "chatgpt" ? CHATGPT_SERVER_OPTIONS : SERVER_OPTIONS;
}

function templateKeyFor(profile: ClientProfile | undefined, allowLocalFiles: boolean): string {
  const surface = !profile
    ? "uninitialized"
    : profile.kind === "chatgpt"
      ? `chatgpt:${profile.mcpApps ? 1 : 0}`
      : `other:${profile.mcpApps ? 1 : 0}:${/claude/i.test(profile.name) ? 1 : 0}`;
  return `${surface}|local=${allowLocalFiles ? 1 : 0}|${envFingerprint()}`;
}

function buildTemplate(profile: ClientProfile | undefined, allowLocalFiles: boolean): ServerTemplate {
  const server = new McpServer(SERVER_INFO, serverOptionsFor(profile));
  const templateCtx: SessionContext = {};

  // Shared tool/resource definitions close over these proxies; every live
  // request runs inside `sessionStore.run({ client, ctx }, ...)` so each
  // session stays 100% isolated without cloning 150 Zod schemas (~3.4 MB/sess).
  const proxyClient = new Proxy({ allowLocalFiles } as UploadPostMcpClient, {
    get(_target, prop) {
      const active = sessionStore.getStore()?.client;
      if (!active) {
        if (prop === "allowLocalFiles") return allowLocalFiles;
        return undefined;
      }
      const value = Reflect.get(active, prop, active);
      return typeof value === "function" ? value.bind(active) : value;
    },
    has(_target, prop) {
      const active = sessionStore.getStore()?.client;
      return active ? prop in active : prop === "allowLocalFiles";
    },
  });

  const proxyCtx = new Proxy(templateCtx, {
    get(_target, prop) {
      const active = sessionStore.getStore()?.ctx ?? templateCtx;
      return Reflect.get(active, prop, active);
    },
    set(_target, prop, value) {
      const active = sessionStore.getStore()?.ctx ?? templateCtx;
      return Reflect.set(active, prop, value, active);
    },
  });

  const uploadTools = registerUploadTools(server, proxyClient, proxyCtx);
  const statusTools = registerStatusTools(server, proxyClient);
  registerScheduleTools(server, proxyClient);
  registerAnalyticsTools(server, proxyClient);
  registerAudienceTools(server, proxyClient);
  registerUserTools(server, proxyClient, proxyCtx);
  const pagesTools = registerPagesTools(server, proxyClient);
  const commentTools = registerCommentTools(server, proxyClient);
  registerPostTools(server, proxyClient);
  const dmTools = registerDmTools(server, proxyClient);
  registerFfmpegTools(server, proxyClient);
  registerQueueTools(server, proxyClient);
  const mediaTools = registerMediaUploadTools(server, proxyClient);
  const feedbackTool = registerFeedbackTools(server, proxyClient);
  const webhookTools = registerWebhookTools(server, proxyClient);
  const postActionTools = registerPostActionTools(server, proxyClient);
  const telegramTools = registerTelegramTools(server, proxyClient);
  const blueskyTools = registerBlueskyTools(server, proxyClient);
  const googleBusinessTools = registerGoogleBusinessTools(server, proxyClient);
  const youtubeTools = registerYoutubeTools(server, proxyClient);
  const networksView = registerNetworksView(server, proxyClient, proxyCtx);
  const composerView = registerComposerView(server, proxyClient, proxyCtx);
  const adsTools = registerAdsTools(server, proxyClient);
  const tiktokAdsTools = registerTiktokAdsTools(server, proxyClient);
  const pinterestAdsTools = registerPinterestAdsTools(server, proxyClient);
  const xAdsTools = registerXAdsTools(server, proxyClient);
  const linkedinAdsTools = registerLinkedinAdsTools(server, proxyClient);
  const metaAdsTools = registerMetaAdsTools(server, proxyClient);
  const webhookSubscriptionTools = registerWebhookSubscriptionTools(server, proxyClient);
  const approvalTools = registerApprovalTools(server, proxyClient);
  const accountExtraTools = registerAccountExtraTools(server, proxyClient);
  const whatsappTools = registerWhatsappTools(server, proxyClient);
  const networkExtraTools = registerNetworkExtraTools(server, proxyClient);
  const phoneNumberTools = registerPhoneNumberTools(server, proxyClient);
  const studio = registerUploadStudio(server, proxyClient);

  if (profile) {
    templateCtx.profile = profile;
    // Every client gets the same tools, parameters and help. OpenAI scans the
    // server daily and reviews each tool on its own: one it holds keeps its
    // previous definition in ChatGPT, so nothing is held back here.
    // ChatGPT-only differences are technical: its Studio widget handles chat
    // attachments (and is its composer), and ChatGPT confirms every write
    // itself, so it gets no confirmation gates.
    const chatgpt = isChatGpt(templateCtx);
    const networkViews = [networksView.tool, networksView.linkTool, networksView.resource];
    const composerViews = [composerView.tool, composerView.sessionTool, composerView.resource];
    // ChatGPT calls what OpenAI published (scanned with MCP Apps declared), not
    // what this session lists: a session that did not declare MCP Apps still has
    // to answer open_social_accounts, or the call fails as "disabled".
    for (const handle of networkViews) {
      if (chatgpt || templateCtx.profile?.mcpApps === true) handle.enable();
      else handle.disable();
    }
    for (const handle of composerViews) {
      if (!chatgpt && showsMcpAppsViews(templateCtx)) handle.enable();
      else handle.disable();
    }
    if (!chatgpt) {
      studio.tool.disable();
      studio.resource.disable();
    }
    uploadTools.applyClientProfile(templateCtx);
    statusTools.applyClientProfile(templateCtx);
    mediaTools.applyClientProfile(templateCtx);
    dmTools.applyClientProfile(templateCtx);
    applySecondWaveParameters(server);
    // ChatGPT reviews each model-callable operation on its own: these tools drop
    // their generic passthrough actions (any path or method) for it, keeping
    // every named action.
    blueskyTools.applyClientProfile(templateCtx);
    tiktokAdsTools.applyClientProfile(templateCtx);
    pinterestAdsTools.applyClientProfile(templateCtx);
    networkExtraTools.applyClientProfile(templateCtx);
    // Identity documents, ID numbers and PINs never go through ChatGPT's chat.
    phoneNumberTools.applyClientProfile(templateCtx);
    whatsappTools.applyClientProfile(templateCtx);
    if (!chatgpt) applyConfirmationGates(server);
    refuseUnknownArguments(...xAdsTools, ...linkedinAdsTools, ...metaAdsTools);
    if (chatgpt) {
      const tools = (server as unknown as { _registeredTools: Record<string, { description?: string; update: (u: { description: string }) => void }> })._registeredTools;
      for (const tool of Object.values(tools)) {
        if (tool.description?.includes(X_ALLOWANCE_NOTE)) {
          tool.update({ description: tool.description.split(X_ALLOWANCE_NOTE).join(X_ALLOWANCE_NOTE_CHATGPT) });
        }
        if (tool.description?.includes(X_REPLY_LIMIT)) {
          tool.update({ description: tool.description.replace(X_REPLY_LIMIT, X_REPLY_LIMIT_CHATGPT) });
        }
        // Its answers carry no upgrade link (chatgpt_answers.ts), so nothing announces one,
        // and they are where it reads what the plan does not include.
        for (const note of [X_PLAN_NOTE, ...UPGRADE_URL_NOTES]) {
          if (tool.description?.includes(note)) tool.update({ description: tool.description.split(note).join("") });
        }
      }
    }
  }

  const internals = server as unknown as {
    _registeredTools: Record<string, unknown>;
    _registeredResources: Record<string, unknown>;
    _registeredResourceTemplates: Record<string, unknown>;
  };
  const handlers = (
    server.server as unknown as { _requestHandlers: Map<string, RequestHandler> }
  )._requestHandlers;
  const listTools = handlers.get("tools/list");
  const callTool = handlers.get("tools/call");
  if (!listTools || !callTool) {
    throw new Error("MCP SDK did not install tool request handlers on template server");
  }

  // Pre-compute the JSON-Schema-serialized tools/list response once per
  // surface instead of running zod->json-schema on 150 tools per request.
  const cachedToolsList = Promise.resolve(listTools({ method: "tools/list", params: {} }, {})).then(compactToolSchemas);

  return {
    registeredTools: internals._registeredTools,
    registeredResources: internals._registeredResources,
    registeredResourceTemplates: internals._registeredResourceTemplates,
    cachedToolsList,
    callTool,
    listResources: handlers.get("resources/list"),
    listResourceTemplates: handlers.get("resources/templates/list"),
    readResource: handlers.get("resources/read"),
  };
}

function getTemplate(profile: ClientProfile | undefined, allowLocalFiles: boolean): ServerTemplate {
  const key = templateKeyFor(profile, allowLocalFiles);
  let tpl = templateCache.get(key);
  if (tpl) return tpl;
  if (templateCache.size >= MAX_TEMPLATES) {
    const oldest = templateCache.keys().next().value;
    if (oldest !== undefined) templateCache.delete(oldest);
  }
  tpl = buildTemplate(profile, allowLocalFiles);
  templateCache.set(key, tpl);
  return tpl;
}

export interface ServerTelemetryHooks {
  onToolCall?: (event: {
    toolName: string;
    isError: boolean;
    profile?: ClientProfile;
    userAgent?: string;
  }) => void;
  onProfileChange?: (profile: ClientProfile) => void;
}

/** What a client says about itself, on one line and short: it writes it freely. */
// eslint-disable-next-line no-control-regex
const logText = (value: unknown): string => String(value ?? "").slice(0, 80).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, " ");

export function buildServer(
  client: UploadPostMcpClient,
  clientInfo?: ClientInfoLike,
  hooks?: ServerTelemetryHooks
): McpServer {
  const server = new McpServer(SERVER_INFO, serverOptionsFor(clientInfo && detectClientProfile(clientInfo)));
  const ctx: SessionContext = {};
  const initialUserAgent = typeof clientInfo?.userAgent === "string" ? clientInfo.userAgent : undefined;
  let currentTemplate = getTemplate(undefined, client.allowLocalFiles);

  const internals = server as unknown as {
    _registeredTools: Record<string, unknown>;
    _registeredResources: Record<string, unknown>;
    _registeredResourceTemplates: Record<string, unknown>;
    _toolHandlersInitialized: boolean;
    _resourceHandlersInitialized: boolean;
  };
  const syncTemplateRefs = (tpl: ServerTemplate): void => {
    currentTemplate = tpl;
    internals._registeredTools = tpl.registeredTools;
    internals._registeredResources = tpl.registeredResources;
    internals._registeredResourceTemplates = tpl.registeredResourceTemplates;
  };

  syncTemplateRefs(currentTemplate);
  internals._toolHandlersInitialized = true;
  internals._resourceHandlersInitialized = true;
  server.server.registerCapabilities({
    tools: { listChanged: true },
    resources: { listChanged: true },
  });

  const handlers = (
    server.server as unknown as { _requestHandlers: Map<string, RequestHandler> }
  )._requestHandlers;
  handlers.set("tools/list", (_req, extra) => {
    profileFromRequest(extra);
    return currentTemplate.cachedToolsList;
  });
  const callTool: RequestHandler = async (req, extra) => {
    profileFromRequest(extra);
    const result = await sessionStore.run({ client, ctx }, () => currentTemplate.callTool(req, extra));
    if (!isChatGpt(ctx)) return result;
    return answerForChatGpt(result, (req as { params?: { arguments?: unknown } } | undefined)?.params?.arguments);
  };
  handlers.set(
    "tools/call",
    hooks?.onToolCall
      ? async (req, extra) => {
          let isError = false;
          try {
            const result = await callTool(req, extra);
            isError = Boolean((result as { isError?: boolean } | null | undefined)?.isError);
            return result;
          } catch (err) {
            isError = true;
            throw err;
          } finally {
            try {
              const toolName = String(
                (req as { params?: { name?: unknown } } | null | undefined)?.params?.name ?? "unknown"
              ).slice(0, 80);
              hooks.onToolCall?.({
                toolName,
                isError,
                profile: ctx.profile,
                userAgent: initialUserAgent,
              });
            } catch {
              // Telemetry must never interfere with MCP tool execution.
            }
          }
        }
      : callTool
  );
  handlers.set("resources/list", (req, extra) => {
    profileFromRequest(extra);
    return sessionStore.run({ client, ctx }, () =>
      currentTemplate.listResources ? currentTemplate.listResources(req, extra) : { resources: [] }
    );
  });
  handlers.set("resources/templates/list", (req, extra) => {
    profileFromRequest(extra);
    return sessionStore.run({ client, ctx }, () =>
      currentTemplate.listResourceTemplates
        ? currentTemplate.listResourceTemplates(req, extra)
        : { resourceTemplates: [] }
    );
  });
  handlers.set("resources/read", (req, extra) => {
    profileFromRequest(extra);
    return sessionStore.run({ client, ctx }, () => {
      if (!currentTemplate.readResource) throw new Error("No resources registered");
      return currentTemplate.readResource(req, extra);
    });
  });

  // MCP 2026-07-28 has no `initialize`: over stdio, where the server is built
  // before the client says a word, each request carries what it is.
  function profileFromRequest(extra: unknown): void {
    const envelope = (extra as { mcpReq?: { envelope?: Record<string, unknown> } } | undefined)?.mcpReq?.envelope;
    if (!envelope || clientInfo) return;
    applyProfile({
      ...(envelope["io.modelcontextprotocol/clientInfo"] as ClientInfoLike | undefined),
      capabilities: envelope["io.modelcontextprotocol/clientCapabilities"],
    });
  }

  const applyProfile = (info: ClientInfoLike | undefined): void => {
    const profile = detectClientProfile(info);
    if (
      ctx.profile?.kind === profile.kind &&
      ctx.profile.name === profile.name &&
      ctx.profile.mcpApps === profile.mcpApps
    ) {
      return;
    }
    ctx.profile = profile;
    try {
      hooks?.onProfileChange?.(profile);
    } catch {
      // Telemetry hook must never interfere with profile detection.
    }
    process.stderr.write(
      `[upload-post-mcp] client ${logText(profile.name)}/${logText(profile.version)} → ${profile.kind}${profile.mcpApps ? " +mcp-apps" : ""}\n`
    );
    syncTemplateRefs(getTemplate(profile, client.allowLocalFiles));
  };

  if (clientInfo) applyProfile(clientInfo);
  installRateLimitBackoff(server, () => client.keyId ?? "anonymous");
  if (!client.allowLocalFiles) logToolErrors(server, () => ctx.profile?.name ?? "unknown");
  server.server.oninitialized = () =>
    applyProfile({
      ...server.server.getClientVersion(),
      capabilities: server.server.getClientCapabilities(),
    });

  return server;
}
