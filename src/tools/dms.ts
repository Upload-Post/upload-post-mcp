import { z } from "zod";
import type { McpServer, RegisteredTool } from "@modelcontextprotocol/server";
import type { UploadPostMcpClient } from "../client.js";
import { compact } from "../client.js";
import { isChatGpt, type SessionContext } from "../client_profile.js";
import { withFileSlot } from "../hosted_guard.js";
import { genericResultOutputSchema, numeric, safe, withOthersTextNote } from "../schemas.js";
import { chatGptFileSchema, stageChatGptImage, type ChatGptFile } from "./chatgpt_files.js";

/** Defaults of list_dm_conversations when the caller sets none. */
export const DM_CONVERSATIONS_DEFAULT_LIMIT = 10;
export const DM_MESSAGES_DEFAULT_LIMIT = 5;

/** What an Instagram DM can carry by URL (Meta's messaging API). */
const INSTAGRAM_ATTACHMENT_TYPES = ["image", "video", "audio", "file"] as const;
const INSTAGRAM_MAX_ATTACHMENTS = 10;
/** Meta takes only these images in a DM; anything else fails after the text was already sent. */
const INSTAGRAM_IMAGE_LIMITS = { extensions: ["jpg", "png"], maxBytes: 8 * 1024 * 1024 };

/** Shared with extensions.ts, which rewrites the description of `attachments`. */
export const INSTAGRAM_ATTACHMENTS_HELP =
  "Instagram: one file or up to 10, { type: image|video|audio|file, url (public https) }: image JPEG/PNG up to 8 MB, video MP4/MOV/WebM/AVI/OGG, audio AAC/M4A/WAV/MP4 and file (PDF only) up to 25 MB; several images arrive as one message, any other mix as one message per file.";

// passthrough: other networks put more keys in the same objects (caption, filename...).
const mediaAttachment = z
  .object({
    type: z.enum(INSTAGRAM_ATTACHMENT_TYPES),
    url: z.string().describe("Public https URL of the file."),
  })
  .passthrough();

export function registerDmTools(
  server: McpServer,
  client: UploadPostMcpClient
): {
  manageAutodms: RegisteredTool;
  autodmRuleTools: RegisteredTool[];
  /** Conversation files are a ChatGPT feature: every other client loses the field. */
  applyClientProfile(ctx: SessionContext): void;
} {
  const sendDmTool = server.registerTool(
    "send_dm",
    {
      title: "Send a direct message",
      description:
        "Send a DM as a connected Upload-Post profile, on Instagram or Bluesky. " +
        "Instagram: `recipient_id` (from Instagram comments or the DM conversation tools) plus `message`, media in `attachments`, or both; `message` can carry up to 3 link `buttons`. With both, Instagram delivers the text first and the media as a separate message: if the call fails, the text may already be there, so check list_dm_conversations before sending it again. People can only be answered within 24 h of their last message. " +
        "Bluesky: `recipient_id` is the person's handle (e.g. 'alice.bsky.social'), DID or profile link, or pass `conversation_id` (also for group chats) instead. The text may carry links, @mentions (up to 10) and #hashtags, which become clickable; at most 1000 characters. Optional `reply_to` (a message id) and one shared Bluesky post in `attachments`; Bluesky chat takes no images, files or buttons. " +
        "With `sender_action` (Bluesky only) nothing is written: mark_seen/mark_read, react/unreact (`message_id` + one emoji in `reaction`), delete (`message_id`; removes it only for this account), accept (a message request), mute, unmute, leave. Sender actions do not count toward the daily DM allowance. " +
        "Bluesky DMs need the account connected with an app password created with 'Allow access to your direct messages'; otherwise the call returns 403 `bluesky_dm_scope_missing` and the user has to create such an app password and reconnect Bluesky. Other Bluesky errors: 403 `bluesky_recipient_unavailable` (the person does not accept DMs from this account, with `reason`), 404 `bluesky_recipient_not_found`, 400 `bluesky_message_too_long`, 504 `bluesky_send_unconfirmed` (the DM may have gone out: list the conversation before retrying).",
      inputSchema: z.object({
        user: z.string().describe("Upload-Post profile name that owns the connected account."),
        platform: z
          .enum(["instagram", "bluesky"])
          .describe("DM platform: 'instagram' or 'bluesky'."),
        recipient_id: z
          .string()
          .optional()
          .describe(
            "Who receives the DM. Instagram (required): the recipient/commenter ID. Bluesky: handle, @handle, DID or bsky.app profile link; optional when `conversation_id` is given."
          ),
        message: z
          .string()
          .min(1)
          .optional()
          .describe("DM text. On Instagram optional when sending media. On Bluesky optional when sharing a post in `attachments` or using `sender_action`."),
        buttons: z
          .array(z.object({ title: z.string(), url: z.string().url() }))
          .max(3)
          .optional()
          .describe("Instagram only: up to 3 web_url buttons rendered in the DM. Each item is { title, url }."),
        conversation_id: z
          .string()
          .optional()
          .describe("Bluesky only: send to (or act on) this conversation, from list_dm_conversations. Works for group chats."),
        attachments: z
          .union([
            z.object({
              type: z.literal("post").optional().describe("Always 'post'."),
              url: z.string().describe("bsky.app post link or at:// URI of the post to share."),
            }),
            mediaAttachment,
            // Not mediaAttachment again: a shared schema is sent as a `$ref`.
            z.array(z.record(z.string(), z.unknown())).max(INSTAGRAM_MAX_ATTACHMENTS),
          ])
          .optional()
          .describe(`${INSTAGRAM_ATTACHMENTS_HELP} Bluesky: one Bluesky post to share in the DM, { type: 'post', url }.`),
        image_files: z
          .array(chatGptFileSchema())
          .min(1)
          .max(INSTAGRAM_MAX_ATTACHMENTS)
          .optional()
          .describe(
            "Instagram only: the images to send, when they are files of this conversation (attached or generated here). Up to 10, JPEG or PNG, 8 MB each. Use this OR `attachments`."
          ),
        reply_to: z
          .string()
          .optional()
          .describe("Bluesky only: id of the message this DM replies to."),
        sender_action: z
          .enum(["mark_seen", "mark_read", "react", "unreact", "delete", "accept", "mute", "unmute", "leave"])
          .optional()
          .describe(
            "Bluesky only: act on the conversation instead of sending text. react/unreact and delete need `message_id`; mark_read is the same as mark_seen."
          ),
        message_id: z
          .string()
          .optional()
          .describe("Bluesky only: message the sender_action applies to (react, unreact, delete, and optionally mark_seen)."),
        reaction: z
          .string()
          .optional()
          .describe("Bluesky only: a single emoji for sender_action react/unreact."),
      }),
      outputSchema: genericResultOutputSchema,
      annotations: {
        title: "Send a direct message",
        readOnlyHint: false,
        openWorldHint: true,
        destructiveHint: true,
      },
      _meta: { "openai/fileParams": ["image_files"] },
    },
    safe(async (args) => {
      const { image_files: imageFiles, ...rest } = args as { image_files?: ChatGptFile[]; [k: string]: unknown };
      const a = compact(rest as Record<string, unknown>);
      if (imageFiles && a.platform !== "instagram") {
        throw new Error("image_files: Instagram only in this tool. On other networks send media in `attachments`, by public URL.");
      }
      const telegramOnly =
        a.platform === "telegram"
          ? []
          : TELEGRAM_ONLY_DM_FIELDS.filter((k) => a[k] !== undefined && !(a.platform === "whatsapp" && k === "location"));
      if (telegramOnly.length) {
        throw new Error(`${telegramOnly.join(", ")}: Telegram only in this tool.`);
      }
      const whatsappOnly = a.platform === "whatsapp" ? [] : WHATSAPP_ONLY_DM_FIELDS.filter((k) => a[k] !== undefined);
      if (whatsappOnly.length) {
        throw new Error(`${whatsappOnly.join(", ")}: WhatsApp only in this tool.`);
      }
      if (a.template !== undefined && a.platform !== "whatsapp" && a.platform !== "facebook") {
        throw new Error("template: WhatsApp and Messenger (platform 'facebook') only in this tool.");
      }
      const messengerOnly = a.platform === "facebook" ? [] : MESSENGER_ONLY_DM_FIELDS.filter((k) => a[k] !== undefined);
      if (messengerOnly.length) {
        throw new Error(`${messengerOnly.join(", ")}: Messenger (platform 'facebook') only in this tool.`);
      }
      if (a.platform === "facebook") {
        // Only offered outside ChatGPT (extensions.ts widens the platform list).
        validateMessengerDm(a);
      } else if (a.platform === "whatsapp") {
        // Only offered outside ChatGPT (extensions.ts widens the platform list).
        validateWhatsappDm(a);
      } else if (a.platform === "bluesky") {
        if (!a.recipient_id && !a.conversation_id) {
          throw new Error("Bluesky DMs need `recipient_id` (handle, DID or profile link) or `conversation_id`.");
        }
        if (!a.message && !a.attachments && !a.sender_action) {
          throw new Error("Bluesky DMs need `message`, a shared post in `attachments`, or a `sender_action`.");
        }
        if (a.buttons) {
          throw new Error("Bluesky DMs do not support `buttons`: put the link in `message`, where it becomes clickable.");
        }
      } else if (a.platform === "telegram") {
        // Only offered outside ChatGPT (extensions.ts widens the platform list).
        if (a.recipient_id === undefined) {
          throw new Error("Telegram DMs need `recipient_id`: the person's numeric chat id (sender.id of a dm_received event, or the participant id in list_dm_conversations).");
        }
        if (a.conversation_id !== undefined) {
          throw new Error("`conversation_id` is Bluesky only: on Telegram the chat is `recipient_id`.");
        }
        if (!a.message && !a.attachments && !a.location && !a.contact && !a.checklist && !a.sender_action) {
          throw new Error("Telegram DMs need `message`, `attachments`, `location`, `contact`, `checklist` or a `sender_action`.");
        }
      } else {
        const blueskyOnly = BLUESKY_ONLY_DM_FIELDS.filter((k) => a[k] !== undefined);
        if (blueskyOnly.length) {
          throw new Error(`${blueskyOnly.join(", ")}: Bluesky only in this tool. On Instagram send recipient_id with message, attachments or both, and optional buttons.`);
        }
        validateInstagramDm(a, imageFiles);
        if (imageFiles) {
          // Meta downloads the image itself, so it gets our copy, with the real
          // image type, instead of ChatGPT's temporary link. One by one: each
          // plan limits the uploads in progress. Nothing is sent if one fails.
          a.attachments = await withFileSlot(client, { image_files: imageFiles }, async () => {
            const images = [];
            for (const file of imageFiles) {
              images.push({ type: "image", url: await stageChatGptImage(client, file, "image_files", INSTAGRAM_IMAGE_LIMITS) });
            }
            return images;
          });
        }
      }
      return client.request("POST", "/uploadposts/dms/send", { body: a });
    })
  );

  server.registerTool(
    "list_dm_conversations",
    {
      title: "List DM conversations",
      description:
        "DM conversations for a profile on a given platform, newest first, each with its latest messages. " +
        "The response carries `pagination` { next_cursor, has_more }: to read older conversations, call again with `cursor` set to " +
        "`next_cursor` (and the same `since` / `participant_id`) until `has_more` is false. " +
        "Media a message carries comes back in `attachments` (`type`, `url`, plus size and preview fields when the platform gives them); " +
        "content the platform flags `is_unsupported` cannot be retrieved. " +
        "Bluesky (read live, up to 25 conversations per page) adds per conversation `status` (request / accepted), `unread_count`, `muted`, `kind` (direct / group) and per message `direction`, `reactions`, `reply_to` and shared posts in `attachments`; " +
        "use `conversation_id` (+ `messages_cursor`) to page back through one conversation's history, and `status` / `read_state` to filter. " +
        "Bluesky needs the account connected with an app password that allows direct messages, otherwise 403 `bluesky_dm_scope_missing`.",
      inputSchema: z.object({
        user: z.string().describe("Upload-Post profile name that owns the connected account."),
        platform: z
          .string()
          .optional()
          .describe("'instagram', 'whatsapp', 'facebook' (Messenger) or 'bluesky'. Required by the Upload-Post API. Messenger is in a limited rollout: an account without access gets 403 `messenger_not_enabled`, and no plan, setting or reconnect changes that (the user can ask Upload-Post support for access)."),
        limit: numeric(z.number().int().positive().max(200))
          .optional()
          .describe("Conversations per page. Default 10; the API returns at most 50 per page (25 on Bluesky)."),
        cursor: z
          .string()
          .optional()
          .describe("`pagination.next_cursor` from the previous call, to get the next (older) page. Omit for the first page."),
        since: z
          .union([z.string(), z.number()])
          .optional()
          .describe(
            "Only conversations with activity after this moment: Unix timestamp (seconds) or ISO 8601 date, e.g. '2026-11-01T00:00:00Z'."
          ),
        participant_id: z
          .string()
          .optional()
          .describe(
            "Return only the conversation with this person: the other participant's `id` from a previous listing " +
              "(on Instagram, the same id send_dm takes as recipient_id; on WhatsApp, their phone number; on Bluesky, their handle or DID). " +
              "On Bluesky this never opens a new conversation."
          ),
        messages_limit: numeric(z.number().int().positive().max(25))
          .optional()
          .describe(
            "Latest messages returned per conversation, 1-25. Default 5 (10 with participant_id or conversation_id). When raising it, lower `limit` (10-20 conversations): " +
              "a large page with many messages is slow, and Instagram may then answer with text only, without attachments."
          ),
        conversation_id: z
          .string()
          .optional()
          .describe("Bluesky only: return just this conversation (direct or group), with its messages."),
        messages_cursor: z
          .string()
          .optional()
          .describe("Bluesky only, with `conversation_id`: the conversation's `messages.paging.next_cursor` from the previous answer, to read its older messages."),
        status: z
          .enum(["request", "accepted"])
          .optional()
          .describe("Bluesky only: 'request' = message requests not accepted yet, 'accepted' = regular conversations."),
        read_state: z
          .literal("unread")
          .optional()
          .describe("Bluesky only: 'unread' returns only conversations with unread messages."),
      }),
      outputSchema: genericResultOutputSchema,
      annotations: {
        title: "List DM conversations",
        readOnlyHint: true,
        openWorldHint: false,
        destructiveHint: false,
      },
    },
    safe(async (args) => {
      const a = args as Record<string, unknown>;
      // Small pages by default: a full inbox with 10 messages per thread is
      // slow and floods the context. `cursor` still pages through the rest.
      const oneThread = Boolean(a.participant_id || a.conversation_id);
      const answer = await client.request("GET", "/uploadposts/dms/conversations", {
        query: compact({
          ...a,
          limit: a.limit ?? (oneThread ? undefined : DM_CONVERSATIONS_DEFAULT_LIMIT),
          messages_limit: a.messages_limit ?? (oneThread ? undefined : DM_MESSAGES_DEFAULT_LIMIT),
        }),
      });
      return withOthersTextNote(answer);
    })
  );

  const manageAutodms = server.registerTool(
    "manage_autodms",
    {
      title: "Manage automatic DM monitoring",
      description:
        "Control AutoDM monitors, which answer every comment on a post (or only those containing `trigger_keywords`). Instagram answers with a private DM; TikTok, YouTube, Facebook, Threads and Bluesky answer with a public reply under the comment. For action='start', provide profile_username, reply_message and the post (post_url on Instagram; post_id or post_url elsewhere, plus `platform`). For stop/pause/resume/delete/logs, provide monitor_id. For status, optionally set include_inactive=true.",
      inputSchema: z.object({
        action: z.enum(["start", "stop", "pause", "resume", "delete", "status", "logs"]),
        profile_username: z
          .string()
          .optional()
          .describe("Upload-Post profile name. Required when action='start'."),
        platform: autodmPlatformField,
        post_url: z
          .string()
          .optional()
          .describe("Post URL to monitor. Required on Instagram when action='start'."),
        post_id: autodmPostIdField,
        reply_message: z
          .string()
          .optional()
          .describe("Text sent to matching commenters (a DM on Instagram, a public reply elsewhere). Required when action='start'."),
        reply_messages: autodmReplyMessagesField,
        buttons: z
          .array(z.object({ title: z.string(), url: z.string().url() }))
          .max(3)
          .optional()
          .describe("Instagram only, for action='start': up to 3 web_url buttons ({ title, url }) added to each auto-DM."),
        monitoring_interval: numeric(z.number().int().min(15))
          .optional()
          .describe("Minutes between comment checks for action='start'. Minimum is 15. Instagram and TikTok answer within seconds, so there it only paces a backup check."),
        trigger_keywords: z
          .union([z.string(), z.array(z.string())])
          .optional()
          .describe("Optional keyword or keywords; only comments containing these terms are answered (case and accents ignored)."),
        monitor_id: z
          .string()
          .optional()
          .describe("AutoDM monitor ID. Required for stop, pause, resume, delete, and logs."),
        include_inactive: z
          .boolean()
          .optional()
          .describe("For action='status', include stopped and expired monitors when true."),
      }),
      outputSchema: genericResultOutputSchema,
      // `action` can be read-only (status/logs) or destructive (stop/delete). We
      // report the worst case (destructive) so callers default to confirmation.
      annotations: {
        title: "Manage automatic DM monitoring",
        readOnlyHint: false,
        openWorldHint: true,
        destructiveHint: true,
      },
    },
    safe(async (args) => {
      const { action, ...rest } = args as {
        action: string;
        [key: string]: unknown;
      };
      return runAutodm(client, action, rest);
    })
  );

  registerAutodmOperationTools(server, client);
  const autodmRuleTools = registerAutodmRuleTools(server, client);
  return {
    manageAutodms,
    autodmRuleTools,
    applyClientProfile(ctx) {
      if (isChatGpt(ctx)) return;
      const { image_files: _imageFiles, ...shape } = (sendDmTool.inputSchema as z.ZodObject).shape;
      const { "openai/fileParams": _fileParams, ...meta } = sendDmTool._meta ?? {};
      sendDmTool.update({ paramsSchema: z.object(shape), _meta: meta });
    },
  };
}

/** Fields only Bluesky takes among Instagram's options (`attachments` is on both, with other types). */
const BLUESKY_ONLY_DM_FIELDS = ["conversation_id", "reply_to", "sender_action", "message_id", "reaction"];
const TELEGRAM_ONLY_DM_FIELDS = ["business_connection_id", "parse_mode", "location", "contact", "checklist", "message_ids"];
const WHATSAPP_ONLY_DM_FIELDS = ["contacts", "list", "cta_url", "header", "footer", "typing", "flow", "carousel", "location_request", "call_button"];
const WHATSAPP_SENDER_ACTIONS = ["mark_read", "typing_on"];
const MESSENGER_ONLY_DM_FIELDS = ["quick_replies", "page_id", "tag"];
/** What the API would leave out of a Messenger template send without a word. */
const NOT_WITH_MESSENGER_TEMPLATE = ["message", "attachments", "buttons", "quick_replies", "reply_to", "sender_action", "tag"];
const MESSENGER_SENDER_ACTIONS = ["typing_on", "typing_off", "mark_seen"];

/** The API drops an attachment it cannot use without a word: say why here instead. */
function validateInstagramDm(a: Record<string, unknown>, imageFiles: ChatGptFile[] | undefined): void {
  if (imageFiles && a.attachments !== undefined) {
    throw new Error("Provide only one of image_files or attachments, with every file in it.");
  }
  const attachments = a.attachments === undefined ? [] : Array.isArray(a.attachments) ? a.attachments : [a.attachments];
  if (attachments.length > INSTAGRAM_MAX_ATTACHMENTS) {
    throw new Error(`Instagram DMs take up to ${INSTAGRAM_MAX_ATTACHMENTS} attachments.`);
  }
  for (const item of attachments as Array<{ type?: unknown; url?: unknown }>) {
    const type = item.type ?? "image";
    if (!INSTAGRAM_ATTACHMENT_TYPES.includes(type as never)) {
      throw new Error(`attachments type '${String(type)}' is not available on Instagram: use image, video, audio or file.`);
    }
    if (typeof item.url !== "string" || !/^https?:\/\/\S+$/i.test(item.url.trim())) {
      throw new Error("Instagram attachments need `url`: a public https link to the file itself. A local or chat file path does not work.");
    }
  }
  if (!a.recipient_id || (!a.message && !attachments.length && !imageFiles)) {
    throw new Error("Instagram DMs need `recipient_id` and `message`, `attachments` or both.");
  }
  if (a.buttons && !a.message) {
    throw new Error("Instagram buttons need `message`: the text shown above them.");
  }
}

/** What the API would refuse on Messenger (platform 'facebook'), refused before the call with the reason. */
function validateMessengerDm(a: Record<string, unknown>): void {
  if (a.recipient_id === undefined) {
    throw new Error("Messenger DMs need `recipient_id`: the person's PSID (sender.id of a dm_received event, or the participant id in list_dm_conversations).");
  }
  if (a.conversation_id !== undefined) {
    throw new Error("`conversation_id` is Bluesky only: on Messenger the chat is `recipient_id` (the person's PSID).");
  }
  for (const key of ["message_id", "reaction"]) {
    if (a[key] !== undefined) throw new Error(`\`${key}\` is not available on Messenger: sender_action takes typing_on, typing_off or mark_seen.`);
  }
  if (a.sender_action !== undefined && !MESSENGER_SENDER_ACTIONS.includes(String(a.sender_action))) {
    throw new Error("sender_action on Messenger is typing_on, typing_off or mark_seen.");
  }
  if (a.template !== undefined) {
    if (!(a.template as { name?: unknown } | null)?.name) {
      throw new Error("Messenger `template` needs the `name` of an approved utility template (manage_whatsapp_templates with platform 'facebook' lists them).");
    }
    const together = NOT_WITH_MESSENGER_TEMPLATE.filter((k) => a[k] !== undefined);
    if (together.length) throw new Error(`A Messenger template is sent on its own, without ${together.join(", ")}.`);
    return;
  }
  const text = typeof a.message === "string" ? a.message : "";
  if (a.buttons !== undefined && !text) {
    throw new Error("Messenger buttons need `message`: the text shown above them (up to 640 characters).");
  }
  if (a.buttons !== undefined && text.length > 640) {
    throw new Error("Messenger text with buttons is limited to 640 characters.");
  }
  if (text.length > 2000) {
    throw new Error("Messenger text is limited to 2000 characters: split it into several messages.");
  }
  if (!text && a.attachments === undefined && a.sender_action === undefined) {
    throw new Error("Messenger DMs need `message`, `attachments`, a `template` or a `sender_action`.");
  }
}

/** What the API would refuse on WhatsApp, refused before the call with the reason. */
function validateWhatsappDm(a: Record<string, unknown>): void {
  if (a.recipient_id === undefined) {
    throw new Error("WhatsApp DMs need `recipient_id`: the person's phone number in international format (e.g. '+34600111222'), or their id from list_dm_conversations.");
  }
  if (a.conversation_id !== undefined) {
    throw new Error("`conversation_id` is Bluesky only: on WhatsApp the chat is `recipient_id` (the phone number).");
  }
  if (a.sender_action !== undefined) {
    if (!WHATSAPP_SENDER_ACTIONS.includes(String(a.sender_action))) {
      throw new Error("sender_action on WhatsApp is mark_read or typing_on; to react, send `reaction` with `message_id`.");
    }
    if (!a.message_id) {
      throw new Error("WhatsApp mark_read / typing_on need `message_id`: the id of the person's (inbound) message.");
    }
    return;
  }
  if (a.reaction !== undefined) {
    const target = typeof a.reaction === "object" && a.reaction ? (a.reaction as Record<string, unknown>).message_id : undefined;
    if (!a.message_id && !target) {
      throw new Error("A WhatsApp reaction needs `message_id`: the message to react to.");
    }
    return;
  }
  const interactive =
    a.buttons !== undefined ||
    a.list !== undefined ||
    a.cta_url !== undefined ||
    a.flow !== undefined ||
    a.carousel !== undefined ||
    a.location_request !== undefined ||
    a.call_button !== undefined;
  if (interactive && !a.message) {
    throw new Error("WhatsApp buttons, list, cta_url, flow, carousel, location_request and call_button need `message`: the body text of the interactive message.");
  }
  if (interactive && a.attachments !== undefined) {
    throw new Error("WhatsApp interactive messages cannot carry attachments: send the file in a separate send_dm.");
  }
  if (!a.message && !a.attachments && !a.template && !a.location && !a.contacts) {
    throw new Error("WhatsApp DMs need `message`, `attachments`, `template`, `location`, `contacts`, a `reaction` or a `sender_action`.");
  }
}

/** /uploadposts/autodms/<action>: status and logs are GETs, the rest POSTs. */
async function runAutodm(
  client: UploadPostMcpClient,
  action: string,
  params: Record<string, unknown>
): Promise<unknown> {
  const path = `/uploadposts/autodms/${action}`;
  if (action === "status" || action === "logs") {
    const answer = await client.request("GET", path, { query: compact(params) });
    return action === "logs" ? withOthersTextNote(answer) : answer;
  }
  return client.request("POST", path, { body: compact(params) });
}

const monitorIdField = z.string().describe("AutoDM monitor ID (from list_autodms or start_autodm).");

const autodmPlatformField = z
  .enum(["instagram", "tiktok", "youtube", "facebook", "threads", "bluesky"])
  .optional()
  .describe(
    "Network of the post. Default instagram, which answers with a private DM. tiktok, youtube, facebook, threads and bluesky have no private reply to a comment, so matching comments get a PUBLIC reply under the comment instead."
  );
const autodmPostIdField = z
  .string()
  .optional()
  .describe(
    "Post to watch on tiktok/youtube/facebook/threads/bluesky (instead of post_url): TikTok video id, YouTube video id, Facebook post id ('{pageId}_{postId}'), Threads post id, Bluesky at:// URI. A TikTok or YouTube URL is also accepted."
  );
const autodmReplyMessagesField = z
  .array(z.string().min(1))
  .max(5)
  .optional()
  .describe(
    "Public replies only: up to 5 alternative texts, rotated across comments so TikTok and YouTube do not see the same reply over and over."
  );

/**
 * One tool per AutoDM operation, each with its own schema and annotations.
 * manage_autodms stays registered alongside them for clients that already call it,
 * except ChatGPT, whose review rejects multi-action tools (see server.ts).
 */
function registerAutodmOperationTools(server: McpServer, client: UploadPostMcpClient): void {
  server.registerTool(
    "start_autodm",
    {
      title: "Start an AutoDM or comment auto-reply",
      description:
        "Watch one of the profile's posts and automatically answer everyone who comments on it (optionally only comments containing `trigger_keywords`, e.g. 'comment POST'). On Instagram (default) the answer is a private DM with `reply_message` and up to 3 link buttons. On tiktok, youtube, facebook, threads and bluesky it is a PUBLIC reply under each matching comment; links in TikTok replies are not clickable, so point people to the bio. Instagram and TikTok answer new comments within seconds; youtube, facebook, threads and bluesky check for them every `monitoring_interval` minutes (15 minimum). At most 25 replies per interval (10 on YouTube), and the monitor stops after 15 days. Returns the monitor ID used by the other AutoDM tools. For Instagram DMs on EVERY post of the account, story replies, story mentions or DM keywords, use create_autodm_rule instead: rules cover the whole account, never expire and work only through Instagram webhooks.",
      inputSchema: z.object({
        profile_username: z.string().describe("Upload-Post profile name that owns the connected account."),
        platform: autodmPlatformField,
        post_url: z
          .string()
          .optional()
          .describe("Post URL to watch. Required on Instagram; on the other networks post_id is preferred."),
        post_id: autodmPostIdField,
        reply_message: z.string().min(1).describe("Text sent to matching commenters: a DM on Instagram, a public reply elsewhere."),
        reply_messages: autodmReplyMessagesField,
        buttons: z
          .array(z.object({ title: z.string(), url: z.string().url() }))
          .max(3)
          .optional()
          .describe("Instagram only: up to 3 web_url buttons ({ title, url }) added to each DM."),
        monitoring_interval: numeric(z.number().int().min(15))
          .optional()
          .describe("Minutes between comment checks. Minimum is 15. Instagram and TikTok answer within seconds, so there it only paces a backup check."),
        trigger_keywords: z
          .union([z.string(), z.array(z.string())])
          .optional()
          .describe("Keyword or keywords; when set, only comments containing them are answered (case and accents ignored)."),
      }),
      outputSchema: genericResultOutputSchema,
      annotations: {
        title: "Start an AutoDM or comment auto-reply",
        readOnlyHint: false,
        openWorldHint: true,
        destructiveHint: false,
      },
    },
    safe(async (args) => runAutodm(client, "start", args as Record<string, unknown>))
  );

  server.registerTool(
    "list_autodms",
    {
      title: "List AutoDMs and comment auto-replies",
      description:
        "List the account's AutoDM and comment auto-reply monitors (one post each) with their `platform`, state and counters. Active ones only, unless `include_inactive` is true. Account-wide Instagram rules (every post, stories, DM keywords; no expiry) are listed by list_autodm_rules.",
      inputSchema: z.object({
        include_inactive: z
          .boolean()
          .optional()
          .describe("Also list stopped and expired monitors."),
      }),
      outputSchema: genericResultOutputSchema,
      annotations: {
        title: "List AutoDMs and comment auto-replies",
        readOnlyHint: true,
        openWorldHint: false,
        destructiveHint: false,
      },
    },
    safe(async (args) => runAutodm(client, "status", args as Record<string, unknown>))
  );

  server.registerTool(
    "get_autodm_logs",
    {
      title: "Get AutoDM logs",
      description: "Read the activity log of one AutoDM monitor: comments seen and DMs sent or failed.",
      inputSchema: z.object({ monitor_id: monitorIdField }),
      outputSchema: genericResultOutputSchema,
      annotations: {
        title: "Get AutoDM logs",
        readOnlyHint: true,
        openWorldHint: false,
        destructiveHint: false,
      },
    },
    safe(async (args) => runAutodm(client, "logs", args as Record<string, unknown>))
  );

  server.registerTool(
    "pause_autodm",
    {
      title: "Pause an AutoDM",
      description: "Pause an AutoDM monitor: no DMs are sent until resume_autodm.",
      inputSchema: z.object({ monitor_id: monitorIdField }),
      outputSchema: genericResultOutputSchema,
      annotations: {
        title: "Pause an AutoDM",
        readOnlyHint: false,
        openWorldHint: false,
        destructiveHint: false,
      },
    },
    safe(async (args) => runAutodm(client, "pause", args as Record<string, unknown>))
  );

  server.registerTool(
    "resume_autodm",
    {
      title: "Resume an AutoDM",
      description:
        "Resume a paused or stopped AutoDM monitor, so it sends DMs to new matching comments again. A monitor runs for 15 days at most: 409 monitor_expired means it has to be created again with start_autodm, and 409 monitor_already_active that another monitor covers the post.",
      inputSchema: z.object({ monitor_id: monitorIdField }),
      outputSchema: genericResultOutputSchema,
      annotations: {
        title: "Resume an AutoDM",
        readOnlyHint: false,
        openWorldHint: true,
        destructiveHint: false,
      },
    },
    safe(async (args) => runAutodm(client, "resume", args as Record<string, unknown>))
  );

  server.registerTool(
    "stop_autodm",
    {
      title: "Stop an AutoDM",
      description:
        "Stop an AutoDM monitor: it stops sending DMs and shows as stopped in list_autodms (with `include_inactive`). For a temporary break use pause_autodm; to remove it entirely use delete_autodm.",
      inputSchema: z.object({ monitor_id: monitorIdField }),
      outputSchema: genericResultOutputSchema,
      annotations: {
        title: "Stop an AutoDM",
        readOnlyHint: false,
        openWorldHint: false,
        destructiveHint: true,
      },
    },
    safe(async (args) => runAutodm(client, "stop", args as Record<string, unknown>))
  );

  server.registerTool(
    "delete_autodm",
    {
      title: "Delete an AutoDM",
      description: "Permanently delete an AutoDM monitor with its stats and logs. Cannot be undone.",
      inputSchema: z.object({ monitor_id: monitorIdField }),
      outputSchema: genericResultOutputSchema,
      annotations: {
        title: "Delete an AutoDM",
        readOnlyHint: false,
        openWorldHint: false,
        destructiveHint: true,
      },
    },
    safe(async (args) => runAutodm(client, "delete", args as Record<string, unknown>))
  );
}

const ruleIdField = z.string().min(1).describe("AutoDM rule ID (`rule_id` from list_autodm_rules or create_autodm_rule).");

/** /uploadposts/autodms/rules[/<action>]: list is a GET, create and the actions POSTs. */
function runAutodmRule(
  client: UploadPostMcpClient,
  action: "create" | "list" | "pause" | "resume" | "delete",
  params: Record<string, unknown>
): Promise<unknown> {
  if (action === "list") {
    return client.request("GET", "/uploadposts/autodms/rules", { query: compact(params) });
  }
  const path = action === "create" ? "/uploadposts/autodms/rules" : `/uploadposts/autodms/rules/${action}`;
  return client.request("POST", path, { body: compact(params) });
}

/**
 * Account-wide AutoDM rules: one rule answers comments on every post of the
 * account (present and future). Instagram also covers story replies, story
 * mentions and DM keywords; Instagram and Facebook run on Meta webhooks, while
 * TikTok, YouTube, Threads and Bluesky rules poll the account and answer with a
 * public reply. They never expire.
 */
function registerAutodmRuleTools(server: McpServer, client: UploadPostMcpClient): RegisteredTool[] {
  const create = server.registerTool(
    "create_autodm_rule",
    {
      title: "Create an account-wide AutoDM rule (Instagram, Facebook, TikTok, YouTube, Threads, Bluesky)",
      description:
        "Create a rule that AUTOMATICALLY sends private Instagram DMs as the user, with nobody reviewing each message, to everyone who triggers it on the whole Instagram account: comments on ANY post or reel (present and future), and optionally replies to the account's stories, mentions of the account in other people's stories, and DMs containing a keyword. " +
        "Unlike start_autodm (one post, stops after 15 days), a rule never expires: it runs until paused or deleted. Use it when the user wants 'every post', stories or DM keywords; use start_autodm for a single post. " +
        "`triggers`: 'comment' (default), 'story_reply', 'story_mention', 'dm_keyword' (needs `trigger_keywords`, otherwise every DM would be answered). `trigger_keywords` limit comment, story-reply and DM triggers to messages containing them (case and accents ignored); a story mention has no text, so keywords do not apply to it. " +
        "Limits: up to 10 rules per Instagram account; up to 150 DMs per account every 15 minutes and the plan's daily DM allowance (what does not fit is queued and sent later, within Instagram's reply windows; `dm_quota` in the list says how much of the allowance is left); one DM per comment; each person gets at most one DM per rule every `per_user_cooldown_hours` (default 24; story and DM triggers never less than 24). Replies inside a thread, the account's own comments and live-video comments are not answered. A post with its own active start_autodm monitor is handled by that monitor, not by the rule. " +
        "Works only through Instagram webhooks (no polling): creating a rule subscribes the account to them, and if Instagram refuses, no rule is created and the call returns 502 `webhook_subscription_failed` (the user must reconnect Instagram). Other errors: 409 `duplicate_rule`, `rule_limit_reached` or `rule_creation_in_progress`; 503 `account_rules_disabled`. " +
        "Facebook (`platform` 'facebook'): the rule watches every post of the profile's Facebook Page and answers each new top-level comment (only the 'comment' trigger) by `reply_mode`: 'private_reply' (default; ONE private Messenger message from the Page per comment, within 7 days, never to the Page's own comments), 'public_reply' (a reply under the comment) or 'both' (the private message, then `public_reply_message` in public, skipped if Facebook refuses the private one). Up to 2000 characters (640 with `buttons`, which only ride on the private message). If the Facebook connection manages several Pages, pass `page_id` (from get_facebook_pages); otherwise the call fails with `messenger_page_unresolved`. 403 `messenger_reconnect_required` means the Facebook connection lacks the Messenger permissions: the user must reconnect Facebook. Up to 10 rules per Page. " +
        "TikTok, YouTube, Threads and Bluesky (`platform` 'tiktok', 'youtube', 'threads', 'bluesky'): these networks have no comment webhooks, so the rule checks the account every `monitoring_interval` minutes (default and minimum 15; YouTube 30; up to 1440) and answers each new comment with a PUBLIC reply under it (only the 'comment' trigger and reply_mode 'public_reply'; no `buttons`). TikTok, Threads and Bluesky watch the account's own posts of the last 7 days (the newest 10; posts older than 48 h at most hourly); YouTube reads the newest comment threads of the whole channel. Only comments written after the rule was created (or resumed) and less than 7 days old are answered; the account's own comments are skipped; same per-person cooldown and daily allowance as Instagram. Reply length: TikTok 150, YouTube 1000, Threads 500, Bluesky 300 characters; `reply_messages` adds more texts (up to 5 in total with `reply_message`) that are rotated so the account does not post the same reply over and over. TikTok needs a TikTok Business connection with comment access and Threads needs permission to read replies: otherwise the call returns 400 `reconnect_required` or `threads_read_replies_required` and the user must reconnect that network. The rule's `polling` block in list_autodm_rules shows `last_poll_at`, `next_poll_at` and `last_error`. X and LinkedIn are not supported.",
      inputSchema: z.object({
        profile_username: z.string().describe("Upload-Post profile name that owns the connected account (Instagram, Facebook Page, TikTok, YouTube, Threads or Bluesky)."),
        platform: z
          .enum(["instagram", "facebook", "tiktok", "youtube", "threads", "bluesky"])
          .optional()
          .describe("Network of the rule. Default 'instagram'. 'facebook' watches every post of the profile's Facebook Page; 'tiktok', 'youtube', 'threads' and 'bluesky' answer new comments with a public reply."),
        reply_message: z
          .string()
          .min(1)
          .max(2000)
          .describe("DM text sent to whoever triggers the rule. Instagram: up to 1000 characters, or 640 when `buttons` are set. Facebook: the private Messenger message (or the public reply with reply_mode 'public_reply'), up to 2000 characters, 640 with `buttons`. TikTok, YouTube, Threads, Bluesky: the public reply under the comment, up to 150 (TikTok), 1000 (YouTube), 500 (Threads) or 300 (Bluesky) characters."),
        reply_messages: z
          .array(z.string().min(1))
          .max(5)
          .optional()
          .describe("TikTok, YouTube, Threads, Bluesky: extra public reply texts; each comment gets one of `reply_message` + `reply_messages` (up to 5 in total), rotated so the account does not repeat the same text."),
        monitoring_interval: numeric(z.number().int().min(1).max(1440))
          .optional()
          .describe("TikTok, YouTube, Threads, Bluesky: minutes between two checks of the account, up to 1440. Default and minimum 15 (YouTube 30); lower values are raised to the minimum."),
        reply_mode: z
          .enum(["private_reply", "public_reply", "both"])
          .optional()
          .describe("Facebook: 'private_reply' (default): one private Messenger message per comment; 'public_reply': a public reply under the comment; 'both': the private message plus `public_reply_message`. TikTok, YouTube, Threads, Bluesky: only 'public_reply' (their default)."),
        public_reply_message: z
          .string()
          .optional()
          .describe("Facebook with reply_mode 'both': the public reply posted under the comment (e.g. 'Sent you the link by DM!')."),
        page_id: z
          .string()
          .regex(/^\d+$/)
          .optional()
          .describe("Facebook only: numeric id of the Page the rule watches (from get_facebook_pages). Needed when the profile's Facebook connection manages several Pages and none is pinned to the profile."),
        triggers: z
          .array(z.enum(["comment", "story_reply", "story_mention", "dm_keyword"]))
          .min(1)
          .optional()
          .describe("What starts a DM. Default ['comment']. 'dm_keyword' requires trigger_keywords. Facebook, TikTok, YouTube, Threads and Bluesky rules accept only 'comment'."),
        trigger_keywords: z
          .union([z.string(), z.array(z.string())])
          .optional()
          .describe("Keyword or keywords (up to 20). When set, only comments, story replies and DMs containing one of them are answered."),
        buttons: z
          .array(z.object({ title: z.string(), url: z.string().url() }))
          .max(3)
          .optional()
          .describe("Up to 3 web_url buttons ({ title, url }) added to each DM (Facebook: private messages only; not on TikTok, YouTube, Threads or Bluesky)."),
        per_user_cooldown_hours: numeric(z.number().int().min(0).max(720))
          .optional()
          .describe("Whole hours before the same person can get this rule's DM again, 0-720. Default 24. Story and DM triggers always wait at least 24."),
      }),
      outputSchema: genericResultOutputSchema,
      annotations: {
        title: "Create an account-wide AutoDM rule (Instagram, Facebook, TikTok, YouTube, Threads, Bluesky)",
        readOnlyHint: false,
        openWorldHint: true,
        destructiveHint: false,
        idempotentHint: false,
      },
    },
    safe(async (args) => runAutodmRule(client, "create", args as Record<string, unknown>))
  );

  const list = server.registerTool(
    "list_autodm_rules",
    {
      title: "List account-wide AutoDM rules",
      description:
        "List the account's AutoDM rules (Instagram, Facebook, TikTok, YouTube, Threads, Bluesky) (the account-wide ones from create_autodm_rule; per-post monitors are in list_autodms). Each rule carries `status` (active, paused, reconnect_required, disabled, or stopped with a `stop_reason` such as account_disconnected), its triggers and keywords, `stats` per trigger (replies sent, skipped by cooldown, failed), DMs still `pending` in the queue, and a `webhook` block: `subscribed`, `receiving_events`, `last_event_at`, `error` and a `hint`. If `receiving_events` is false or `error` is set, Instagram is not delivering events and the rule cannot answer: tell the user, usually to reconnect Instagram. TikTok, YouTube, Threads and Bluesky rules carry a `polling` block instead (`mode` recent_posts or channel, `interval_minutes`, `lookback_days`, `max_posts`, `watched_posts`, `last_poll_at`, `next_poll_at`, `last_error`), plus `reply_messages` and `monitoring_interval`; `stop_reason` reconnect_required means the user must reconnect that network.",
      inputSchema: z.object({
        profile_username: z.string().optional().describe("Only the rules of this Upload-Post profile."),
      }),
      outputSchema: genericResultOutputSchema,
      annotations: {
        title: "List account-wide AutoDM rules",
        readOnlyHint: true,
        openWorldHint: false,
        destructiveHint: false,
      },
    },
    safe(async (args) => runAutodmRule(client, "list", args as Record<string, unknown>))
  );

  const pause = server.registerTool(
    "pause_autodm_rule",
    {
      title: "Pause an AutoDM rule",
      description: "Pause an account-wide AutoDM rule: it sends no DMs until resume_autodm_rule. Its settings and stats are kept.",
      inputSchema: z.object({ rule_id: ruleIdField }),
      outputSchema: genericResultOutputSchema,
      annotations: {
        title: "Pause an AutoDM rule",
        readOnlyHint: false,
        openWorldHint: false,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    safe(async (args) => runAutodmRule(client, "pause", args as Record<string, unknown>))
  );

  const resume = server.registerTool(
    "resume_autodm_rule",
    {
      title: "Resume an AutoDM rule",
      description:
        "Resume a paused account-wide AutoDM rule (any network create_autodm_rule supports), so it AUTOMATICALLY replies again, as the user, to everyone who triggers it, as the rule was set up (private DMs and/or public replies). Re-checks the network's webhook subscription where the rule needs one: 502 `webhook_subscription_failed` means the user must reconnect that network; 409 `rule_stopped` (with `stop_reason`) means the connected account is no longer on that profile, so create a new rule instead.",
      inputSchema: z.object({ rule_id: ruleIdField }),
      outputSchema: genericResultOutputSchema,
      annotations: {
        title: "Resume an AutoDM rule",
        readOnlyHint: false,
        openWorldHint: true,
        destructiveHint: false,
        idempotentHint: true,
      },
    },
    safe(async (args) => runAutodmRule(client, "resume", args as Record<string, unknown>))
  );

  const remove = server.registerTool(
    "delete_autodm_rule",
    {
      title: "Delete an AutoDM rule",
      description: "Permanently delete an account-wide AutoDM rule with its stats and queued DMs. Cannot be undone; use pause_autodm_rule for a break.",
      inputSchema: z.object({ rule_id: ruleIdField }),
      outputSchema: genericResultOutputSchema,
      annotations: {
        title: "Delete an AutoDM rule",
        readOnlyHint: false,
        openWorldHint: false,
        destructiveHint: true,
      },
    },
    safe(async (args) => runAutodmRule(client, "delete", args as Record<string, unknown>))
  );

  return [create, list, pause, resume, remove];
}
