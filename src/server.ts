import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { logToolErrors } from "./tool_error_log.js";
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
import { registerWebhookSubscriptionTools } from "./tools/webhook_subscriptions.js";
import { registerApprovalTools } from "./tools/approvals.js";
import { registerAccountExtraTools } from "./tools/account_extras.js";
import { registerWhatsappTools } from "./tools/whatsapp.js";
import { registerNetworkExtraTools } from "./tools/network_extras.js";
import { registerPhoneNumberTools } from "./tools/phone_numbers.js";
import { applySecondWaveParameters } from "./extensions.js";
import { UPGRADE_URL, X_ALLOWANCE_NOTE } from "./plan.js";
import { applyConfirmationGates } from "./confirm.js";
import {
  detectClientProfile,
  isChatGpt,
  showsMcpAppsViews,
  type ClientInfoLike,
  type SessionContext,
} from "./client_profile.js";

export function buildServer(client: UploadPostMcpClient, clientInfo?: ClientInfoLike): McpServer {
  const server = new McpServer(
    {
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
    },
    {
      instructions:
        "Tools for publishing, scheduling, analyzing and managing social media posts via Upload-Post (TikTok, Instagram, YouTube, LinkedIn, Facebook, Pinterest, Threads, Reddit, Bluesky, X, Google Business, Discord, Telegram). Async uploads return a request_id — poll get_status about every 10 s, for up to about 15 min, until `status` is completed, failed or retryable (pending_approval: it waits for a team approval, stop polling). " +
        "Before publishing, call list_users to get the exact profile name (`user`) and see which platforms are connected; never invent a profile name. " +
        "New accounts start with no profile and no connected social account. If list_users returns no profiles, or the platform the user wants is not connected or needs reconnecting, do not guess and do not try to publish: call get_connect_link (or use the `connect_url` in the response), give the user the link, ask them to tell you when they have connected their accounts, and wait. Then call list_users again and publish. " +
        "Plans: get_account_info returns the account `plan`; \"Default\" is the Free plan, which caps uploads per month and cannot publish to TikTok (Basic or higher is required). If a Free-plan user wants TikTok, say so before connecting it or preparing the post, and give them the upgrade link " + UPGRADE_URL + ". When an upload is refused with `upgrade_url` (monthly allowance used up, or TikTok on the Free plan), do not retry it as is: relay `next_step` and the link. " +
        X_ALLOWANCE_NOTE +
        " " +
        "If a tool fails in a way you cannot understand, behaves differently from its description, or you need something no tool offers, tell the Upload-Post team once with the send_feedback tool when you have it (describe the API, never the user's content or credentials), then carry on helping the user.",
    }
  );

  // One McpServer per session (HTTP) or per process (stdio), so the context is
  // effectively per connected client.
  const ctx: SessionContext = {};

  const uploadTools = registerUploadTools(server, client, ctx);
  const statusTools = registerStatusTools(server, client);
  registerScheduleTools(server, client);
  registerAnalyticsTools(server, client);
  registerAudienceTools(server, client);
  registerUserTools(server, client, ctx);
  const pagesTools = registerPagesTools(server, client);
  const commentTools = registerCommentTools(server, client);
  registerPostTools(server, client);
  const dmTools = registerDmTools(server, client);
  registerFfmpegTools(server, client);
  registerQueueTools(server, client);
  const mediaTools = registerMediaUploadTools(server, client);
  const feedbackTool = registerFeedbackTools(server, client);
  const webhookTools = registerWebhookTools(server, client);
  const postActionTools = registerPostActionTools(server, client);
  const telegramTools = registerTelegramTools(server, client);
  const blueskyTools = registerBlueskyTools(server, client);
  const googleBusinessTools = registerGoogleBusinessTools(server, client);
  const youtubeTools = registerYoutubeTools(server, client);
  const networksView = registerNetworksView(server, client, ctx);
  const composerView = registerComposerView(server, client, ctx);
  const adsTools = registerAdsTools(server, client);
  const tiktokAdsTools = registerTiktokAdsTools(server, client);
  const pinterestAdsTools = registerPinterestAdsTools(server, client);
  const webhookSubscriptionTools = registerWebhookSubscriptionTools(server, client);
  const approvalTools = registerApprovalTools(server, client);
  const accountExtraTools = registerAccountExtraTools(server, client);
  const whatsappTools = registerWhatsappTools(server, client);
  const networkExtraTools = registerNetworkExtraTools(server, client);
  const phoneNumberTools = registerPhoneNumberTools(server, client);
  // Added after the ChatGPT app review: they join ChatGPT's surface with the
  // next submission (chatgpt-app-submission.json), not before.
  const notYetReviewedForChatGpt = [
    ...webhookTools,
    ...dmTools.autodmRuleTools,
    pagesTools.resolveLinkedinOrganization,
    ...postActionTools,
    ...telegramTools,
    ...blueskyTools,
    ...googleBusinessTools,
    ...youtubeTools,
    networksView.tool,
    networksView.linkTool,
    composerView.tool,
    composerView.sessionTool,
    ...adsTools,
    ...tiktokAdsTools,
    ...pinterestAdsTools,
    ...webhookSubscriptionTools,
    ...approvalTools,
    ...accountExtraTools,
    ...whatsappTools,
    ...networkExtraTools,
    ...phoneNumberTools,
  ];
  const studio = registerUploadStudio(server, client);

  // Tools are registered before we know who is on the other end. Once the
  // client has introduced itself, shape the surface for that host: ChatGPT keeps
  // the Studio widget and loses the multi-action tools; everyone else gets the staging tools exposed to the
  // model and no widget metadata that would fail to render.
  let gated = false;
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
    process.stderr.write(
      `[upload-post-mcp] client ${profile.name}/${profile.version} → ${profile.kind}${profile.mcpApps ? " +mcp-apps" : ""}\n`
    );
    if (isChatGpt(ctx)) {
      // OpenAI's review rejects tools that dispatch several operations through
      // one `action` argument. ChatGPT gets the one-operation tools instead.
      commentTools.commentAction.disable();
      dmTools.manageAutodms.disable();
      // Not in the tool surface OpenAI reviewed; adding it needs a new review.
      feedbackTool.disable();
      for (const tool of notYetReviewedForChatGpt) tool.disable();
      networksView.resource.disable();
      composerView.resource.disable();
      return;
    }
    // The social accounts view and the composer speak the MCP Apps standard,
    // so they go only to hosts that declared they render it; to the rest they
    // would be tools that show nothing and app-only helpers they would list to
    // the model.
    const views = [
      networksView.tool,
      networksView.linkTool,
      networksView.resource,
      composerView.tool,
      composerView.sessionTool,
      composerView.resource,
    ];
    for (const handle of views) {
      if (showsMcpAppsViews(ctx)) handle.enable();
      else handle.disable();
    }
    studio.tool.disable();
    studio.resource.disable();
    uploadTools.applyClientProfile(ctx);
    statusTools.applyClientProfile(ctx);
    mediaTools.applyClientProfile(ctx);
    if (!gated) {
      // Parameters added after the ChatGPT review: every client but ChatGPT.
      applySecondWaveParameters(server);
      // Last, so the confirmation note lands after the per-client description rewrites.
      applyConfirmationGates(server);
      gated = true;
    }
  };

  // HTTP sessions know the client from the `initialize` body before any
  // `tools/list` can arrive; stdio (and anything that skips the seed) falls
  // back to the `initialized` notification.
  if (clientInfo) applyProfile(clientInfo);
  // Only on the hosted server (the HTTP host turns local files off): on stdio
  // the log would land in the user's own client console.
  if (!client.allowLocalFiles) logToolErrors(server, () => ctx.profile?.name ?? "unknown");
  server.server.oninitialized = () =>
    applyProfile({ ...server.server.getClientVersion(), capabilities: server.server.getClientCapabilities() });

  return server;
}
