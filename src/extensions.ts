import { z } from "zod";
import type { McpServer, RegisteredTool } from "@modelcontextprotocol/server";
import { X_ALLOWANCE_NOTE, X_PLAN_NOTE } from "./plan.js";
import { AnalyticsPlatform, numeric } from "./schemas.js";
import { sdkOptionKeys } from "./sdk-options.js";
import { FACEBOOK_TARGETING, LINKEDIN_TARGETING } from "./targeting.js";
import { INSTAGRAM_ATTACHMENTS_HELP } from "./tools/dms.js";

/**
 * Parameters added to EXISTING tools after their first registration. Every
 * client gets them, ChatGPT included, once its profile is known.
 */

type Shape = Record<string, z.ZodTypeAny>;

function registered(server: McpServer): Record<string, RegisteredTool> {
  // McpServer keeps no public lookup by name; this is the map it lists from.
  return (server as unknown as { _registeredTools: Record<string, RegisteredTool> })._registeredTools;
}

function shapeOf(tool: RegisteredTool): Shape {
  return { ...((tool.inputSchema as z.ZodObject).shape as Shape) };
}

/** Add keys to an optional object field (platformOptions), keeping its own description and passthrough. */
function widenObjectField(shape: Shape, key: string, extra: Shape): void {
  const field = shape[key];
  if (!field) return;
  const optional = field instanceof z.ZodOptional;
  const inner = (optional ? (field as z.ZodOptional<z.ZodObject>).unwrap() : field) as z.ZodObject;
  let widened: z.ZodTypeAny = inner.extend(extra);
  if (optional) widened = widened.optional();
  const description = field.description ?? inner.description;
  if (description) widened = widened.describe(description);
  shape[key] = widened;
}

/** Keep a field's description when its type changes. */
function retype(shape: Shape, key: string, type: z.ZodTypeAny): void {
  const description = shape[key]?.description;
  shape[key] = description ? type.describe(description) : type;
}

/**
 * A platform id the API takes as a string. Clients that send it as a JSON
 * number round anything above 2^53 (17-digit Instagram ids), so the schema
 * advertises a string only; a number that is still a safe integer (a Telegram
 * chat or message id) becomes its string, and a larger one is refused instead
 * of reaching the network rounded.
 */
const platformId = (): z.ZodTypeAny =>
  z.preprocess((v) => (typeof v === "number" && Number.isSafeInteger(v) ? String(v) : v), z.string());

const ID_AS_STRING = "Always pass as a string; IDs above 2^53 lose precision as numbers.";

/** The listings that filtered by `profile` only: `user` is the name every other tool uses. */
const PROFILE_FILTER_LISTINGS: Record<string, string> = {
  get_facebook_pages: "Facebook Pages",
  get_linkedin_pages: "LinkedIn Pages",
  get_pinterest_boards: "Pinterest boards",
  get_google_business_locations: "Google Business locations",
};

// ---- Publishing: sponsored content, Telegram, Bluesky, Google Business --------

const SPONSORED: Shape = {
  paidPartnership: z
    .boolean()
    .optional()
    .describe(
      "Mark the post as sponsored / paid partnership with each network's own label (TikTok branded content, YouTube paid product placement, X paid partnership; Facebook also needs facebookSponsorId; Instagram takes its own instagramPaidPartnership / instagramSponsorIds instead). A network-specific field wins. Networks without a label publish without it and return a warning. Not allowed with TikTok privacy SELF_ONLY."
    ),
  facebookSponsorId: z
    .string()
    .optional()
    .describe("Facebook branded content: the sponsor's Page id (Page photos, videos and text posts; not Reels or Stories)."),
};

const TELEGRAM_COMMON: Shape = {
  telegramParseMode: z.enum(["HTML", "MarkdownV2"]).optional().describe("Telegram text formatting."),
  telegramReplyMarkup: z
    .union([z.string(), z.record(z.string(), z.unknown())])
    .optional()
    .describe('Telegram buttons: InlineKeyboardMarkup JSON, e.g. {"inline_keyboard":[[{"text":"Shop","url":"https://…"}]]}.'),
  telegramDisableNotification: z.boolean().optional().describe("Telegram: send silently."),
  telegramProtectContent: z.boolean().optional().describe("Telegram: members cannot forward or save it."),
  telegramPin: z.boolean().optional().describe("Telegram: pin the post after publishing."),
  telegramMessageThreadId: numeric(z.number().int()).optional().describe("Telegram: forum topic to post in."),
  telegramReplyToMessageId: numeric(z.number().int()).optional().describe("Telegram: reply to this message of the chat."),
  telegramFirstCommentAsReply: z
    .boolean()
    .optional()
    .describe("Telegram: send the first comment as a reply to the post (true) or as a separate message (false)."),
};

const TELEGRAM_MEDIA: Shape = {
  telegramHasSpoiler: z.boolean().optional().describe("Telegram: hide the media behind a spoiler."),
  telegramShowCaptionAboveMedia: z.boolean().optional().describe("Telegram: caption above the media."),
  telegramCaptionOverflow: z
    .enum(["truncate", "split"])
    .optional()
    .describe("Telegram caption over 1024 characters: truncate (default: the request is refused) or split (the rest goes as a reply)."),
  telegramAsDocument: z.boolean().optional().describe("Telegram: send the file as a document, uncompressed."),
};

const TELEGRAM_TEXT: Shape = {
  telegramPoll: z
    .union([z.string(), z.record(z.string(), z.unknown())])
    .optional()
    .describe('Telegram: send a poll or quiz instead of a text message, e.g. {"options":["Yes","No"],"is_anonymous":false}; the question defaults to the post text.'),
  telegramLocation: z
    .union([z.string(), z.record(z.string(), z.unknown())])
    .optional()
    .describe("Telegram: send a location ({latitude, longitude, live_period…})."),
  telegramVenue: z
    .union([z.string(), z.record(z.string(), z.unknown())])
    .optional()
    .describe("Telegram: send a venue ({latitude, longitude, title, address…})."),
  telegramContact: z
    .union([z.string(), z.record(z.string(), z.unknown())])
    .optional()
    .describe("Telegram: send a contact card ({phone_number, first_name, last_name, vcard})."),
  telegramDice: z.union([z.string(), z.boolean()]).optional().describe("Telegram: send an animated dice (an emoji such as 🎲 🎯 🏀, or true)."),
  telegramLinkPreview: z.boolean().optional().describe("Telegram: false turns the link preview off."),
};

const BLUESKY_COMMON: Shape = {
  blueskyTags: z
    .union([z.string(), z.array(z.string())])
    .optional()
    .describe("Bluesky: up to 8 extra hashtags stored on the post without appearing in the text."),
  blueskyThreadgate: z
    .union([z.string(), z.array(z.string())])
    .optional()
    .describe("Bluesky: who can reply — nobody, mention, following, followers or list:<at-uri>, one or several. Default everyone."),
  blueskyPostgate: z.literal("disable_quotes").optional().describe("Bluesky: disable_quotes stops others quoting the post."),
  blueskyQuoteUri: z.string().optional().describe("Bluesky: quote this post (at:// URI or bsky.app link)."),
};

const YOUTUBE_VIDEO: Shape = {
  youtubeLocalizations: z
    .union([z.string(), z.record(z.string(), z.record(z.string(), z.string()))])
    .optional()
    .describe('YouTube title and description translations: {"es": {"title": "…", "description": "…"}}. Needs the video\'s default language (youtubeDefaultLanguage or set before).'),
  youtubeBrandPartner: z
    .string()
    .optional()
    .describe("YouTube paid partnership: the brand's channel id (UC…, 24 characters; handles are not accepted)."),
};

const BLUESKY_VIDEO: Shape = {
  blueskyCaptions: z
    .union([z.string(), z.array(z.record(z.string(), z.unknown()))])
    .optional()
    .describe('Bluesky video subtitles, one per language: [{"lang":"es","url":"https://…/es.vtt"}] (WebVTT, up to 20).'),
  blueskyVideoPresentation: z.enum(["default", "gif"]).optional().describe("Bluesky: gif plays the video looping, muted, without controls."),
};

const BLUESKY_PHOTO: Shape = {
  blueskyGifAsVideo: z.boolean().optional().describe("Bluesky: publish a single animated GIF as a looping video."),
};

const BLUESKY_TEXT: Shape = {
  blueskyThreadOverflow: z
    .boolean()
    .optional()
    .describe("Bluesky: text longer than one post (300 characters) continues as replies instead of being cut."),
};

const GBP_COMMON: Shape = {
  gbpScheduledTime: z
    .string()
    .optional()
    .describe("Google Business: let Google publish the post at this time (RFC 3339 with offset, up to a year ahead)."),
  gbpRecurrence: z.enum(["DAILY", "WEEKLY", "MONTHLY"]).optional().describe("Google Business: repeat the post."),
  gbpRecurrenceDays: z
    .union([z.string(), z.array(z.string())])
    .optional()
    .describe("Google Business WEEKLY recurrence: days (MONDAY…SUNDAY)."),
  gbpRecurrenceDayOfMonth: numeric(z.number().int().min(1).max(31)).optional().describe("Google Business MONTHLY recurrence: day of the month."),
  gbpRecurrenceWeekOccurrence: z
    .enum(["FIRST", "SECOND", "THIRD", "FOURTH", "LAST"])
    .optional()
    .describe("Google Business MONTHLY recurrence: week of the month, with gbpRecurrenceDays."),
  gbpRecurrenceEnd: z.string().optional().describe("Google Business: end of the series (YYYY-MM-DD or RFC 3339). Required with gbpRecurrence."),
  gbpUploadToGallery: z.boolean().optional().describe("Google Business: also add the post's photo or video to the location's gallery."),
};

const GBP_PHOTO: Shape = {
  gbpMultiMedia: z.boolean().optional().describe("Google Business: Google takes ONE photo per post and refuses a post with more. For several photos, send one call per photo, or gbpPostType MEDIA to add them to the gallery."),
};

// ---- Other existing tools ------------------------------------------------------

const AnalyticsPlatformWithTelegram = z.enum([...AnalyticsPlatform.options, "telegram"]);

/**
 * Options the API takes but only a newer upload-post SDK sends (2.22.0: uploads
 * and generate-jwt are built from a fixed field list, AGENTS rule 6). Offered
 * only when the installed SDK reads the key, so no client is shown an option
 * that would be dropped.
 */
const TELEGRAM_PAID_BROADCAST: Shape = {
  telegramAllowPaidBroadcast: z
    .boolean()
    .optional()
    .describe(
      "Telegram: send faster than the free 30 messages per second by paying 0.1 Stars per message above it, from the bot's balance. Telegram only allows it to bots with at least 100,000 Stars and 100,000 monthly active users; otherwise the Telegram result fails (send it again without this option)."
    ),
};

/**
 * Facebook Reels over 90 s (API, 2026-12-04): Meta's Reels take 3-90 s. A longer
 * Reel is no longer trimmed: it goes out whole as a Page video unless
 * facebook_long_reel=trim. The SDK sends the field from 2.30.2.
 */
const FACEBOOK_LONG_REEL: Shape = {
  facebookLongReel: z
    .enum(["video", "trim"])
    .optional()
    .describe(
      "Facebook Reel longer than 90 s (Meta's Reels limit): 'video' (the API default) publishes it whole as a regular Page video, with a warning in the Facebook result (facebookCollaborators and facebookIsAiGenerated are then ignored); 'trim' cuts it to 90 s and keeps it a Reel."
    ),
};

const FACEBOOK_LONG_REEL_NOTE =
  "Facebook Reels longer than 90 s are not trimmed: they are published whole as a regular Page video (facebook_media_type VIDEO) and the Facebook result says so in `warnings` and `changes`.";
const FACEBOOK_LONG_REEL_TRIM_NOTE =
  " Pass platformOptions.facebookLongReel 'trim' to cut the video to 90 s and keep it a Reel instead.";

function whenSdkSends(shape: Shape): Shape {
  const known = sdkOptionKeys();
  return Object.fromEntries(Object.entries(shape).filter(([key]) => known.has(key)));
}

// The networks that work today, Messenger included since Meta approved it (2026-12-11).
const DM_PLATFORM_HELP =
  "'instagram', 'whatsapp', 'facebook' (Messenger), 'bluesky' or 'telegram'. Required by the Upload-Post API.";

const MESSENGER_RECONNECT_HELP =
  "A Facebook account connected before Messenger was available answers 403 messenger_reconnect_required with a `reconnect_url`: give that link to the user so they reconnect Facebook once (it grants the Messenger permissions), then try again.";

/** Append to a field's description, keeping its type. */
function describeMore(shape: Shape, key: string, extra: string): void {
  const field = shape[key];
  if (!field) return;
  shape[key] = field.describe(`${field.description ?? ""} ${extra}`.trim());
}

export function applySecondWaveParameters(server: McpServer): void {
  const tools = registered(server);
  const widen = (name: string, edit: (shape: Shape) => void, descriptionSuffix?: string): void => {
    const tool = tools[name];
    if (!tool) return;
    const shape = shapeOf(tool);
    edit(shape);
    tool.update({
      paramsSchema: z.object(shape),
      ...(descriptionSuffix ? { description: `${tool.description ?? ""} ${descriptionSuffix}` } : {}),
    });
  };

  widen("upload_video", (s) =>
    widenObjectField(s, "platformOptions", { ...SPONSORED, ...YOUTUBE_VIDEO, ...TELEGRAM_COMMON, ...TELEGRAM_MEDIA, ...BLUESKY_COMMON, ...BLUESKY_VIDEO, ...GBP_COMMON })
  );
  widen("upload_photos", (s) =>
    widenObjectField(s, "platformOptions", {
      ...SPONSORED,
      ...TELEGRAM_COMMON,
      ...TELEGRAM_MEDIA,
      ...BLUESKY_COMMON,
      ...BLUESKY_PHOTO,
      ...GBP_COMMON,
      ...GBP_PHOTO,
    })
  );
  widen("upload_text", (s) =>
    widenObjectField(s, "platformOptions", { ...SPONSORED, ...TELEGRAM_COMMON, ...TELEGRAM_TEXT, ...BLUESKY_COMMON, ...BLUESKY_TEXT, ...GBP_COMMON })
  );
  // A location pinned to the profile wins over googleBusinessLocationId. The original
  // text said the reverse ("Selected on the profile before publishing"), and an agent
  // posted to the pinned location believing it reached the one it named (feedback
  // 6b052a80); the API now also returns a warning when that happens.
  const gbpLocation: Shape = {
    googleBusinessLocationId: z
      .string()
      .optional()
      .describe(
        "Google Business location ID (see get_google_business_locations). Ignored when the profile has a location pinned (pinGoogleBusinessLocation / the dashboard): the pinned one always wins and the result carries a warning."
      ),
  };
  for (const name of ["upload_video", "upload_photos", "upload_text"]) {
    widen(name, (s) => widenObjectField(s, "platformOptions", gbpLocation));
  }
  // Country / audience targeting on Facebook Page posts and LinkedIn Page posts.
  const targeting = whenSdkSends({ ...FACEBOOK_TARGETING, ...LINKEDIN_TARGETING });
  if (Object.keys(targeting).length) {
    for (const name of ["upload_video", "upload_photos", "upload_text"]) {
      widen(name, (s) => widenObjectField(s, "platformOptions", targeting));
    }
  }
  // upload_document has no platformOptions: its LinkedIn options are top-level.
  const documentTargeting = whenSdkSends(LINKEDIN_TARGETING);
  if (Object.keys(documentTargeting).length) {
    widen("upload_document", (s) => Object.assign(s, documentTargeting));
  }
  // Facebook Reels over 90 s: the behavior always, the option when the SDK sends it.
  const longReel = whenSdkSends(FACEBOOK_LONG_REEL);
  const hasLongReel = Object.keys(longReel).length > 0;
  widen(
    "upload_video",
    (s) => {
      if (hasLongReel) widenObjectField(s, "platformOptions", longReel);
    },
    FACEBOOK_LONG_REEL_NOTE + (hasLongReel ? FACEBOOK_LONG_REEL_TRIM_NOTE : "")
  );
  const paidBroadcast = whenSdkSends(TELEGRAM_PAID_BROADCAST);
  if (Object.keys(paidBroadcast).length) {
    for (const name of ["upload_video", "upload_photos", "upload_text"]) {
      widen(name, (s) => widenObjectField(s, "platformOptions", paidBroadcast));
    }
  }

  // Fields the API added to answers of existing tools, and the errors it gives.
  widen(
    "create_user",
    () => undefined,
    'A name already used in the account (capitals ignored) answers 409 "Username already in use": pick another or use the existing profile (list_users). 403 PROFILE_LIMIT_REACHED when the plan has no profile left (current_profiles, profile_limit).'
  );
  widen(
    "get_account_info",
    () => undefined,
    "`analyze_shorts` {limit, used, remaining, resets_at} is the AI Shorts analysis allowance of the current 30-day window (reading it uses none)."
  );
  widen(
    "get_queue_settings",
    () => undefined,
    "`configured: false` means the profile never saved queue settings and the answer shows the defaults."
  );
  const clientApproval = whenSdkSends({
    clientApproval: z
      .boolean()
      .optional()
      .describe(
        "Not generally available yet (post approvals). true lets the end client approve or reject this profile's pending posts from the connect page; generate again with false to turn it off."
      ),
  });
  if (Object.keys(clientApproval).length) widen("generate_jwt", (s) => Object.assign(s, clientApproval));
  // Revocable connect links (API, 2026-12-18). The SDK sends the field from 2.34.0.
  const revokeLinks = whenSdkSends({
    revokePreviousLinks: z
      .boolean()
      .optional()
      .describe(
        "true invalidates every link generated before for this profile; the link returned by this call keeps working. Use it when a link reached the wrong person or someone should lose access. Without it, earlier links stay valid until they expire (48 hours)."
      ),
  });
  if (Object.keys(revokeLinks).length) widen("generate_jwt", (s) => Object.assign(s, revokeLinks));
  // The connect page ships 16 languages.
  widen("generate_jwt", (s) =>
    retype(
      s,
      "language",
      z
        .enum([
          "en", "es", "pt", "fr", "de", "it", "ja", "ko",
          "hi", "vi", "id", "tr", "nl", "pl", "ar", "th",
        ])
        .optional()
    )
  );

  // Facebook AutoDM by private Messenger reply (Meta approved pages_messaging on 2026-12-11).
  widen(
    "start_autodm",
    (s) => {
      s.reply_mode = z
        .enum(["public_reply", "private_reply", "both"])
        .optional()
        .describe(
          "Facebook only. public_reply (default): a public reply under each matching comment. private_reply: ONE private Messenger message from the Page to the commenter (Meta's Private Replies: one per comment, within 7 days of it, never to the Page's own comments). both: the private message plus a public reply (`public_reply_message`)."
        );
      s.public_reply_message = z
        .string()
        .optional()
        .describe("Facebook reply_mode both: text of the public reply (reply_message is the private Messenger one). Required with both.");
      s.public_reply_messages = z
        .array(z.string())
        .max(5)
        .optional()
        .describe("Facebook reply_mode both: alternative public texts, rotated.");
      retype(
        s,
        "buttons",
        z
          .array(z.object({ title: z.string(), url: z.string().url() }))
          .max(3)
          .optional()
          .describe("Instagram, and Facebook private replies (reply_mode private_reply or both): up to 3 web_url buttons ({ title, url }) under each private message.")
      );
    },
    "On facebook, `reply_mode` private_reply answers by private Messenger message instead (or both). A Facebook connection made before Messenger was available logs `messenger_reconnect_required` in get_autodm_logs (a private-only monitor stops): ask the user to reconnect Facebook on the profile."
  );

  widen(
    "update_queue_settings",
    (s) => {
      retype(
        s,
        "slots",
        z
          .union([(s.slots as z.ZodOptional<z.ZodTypeAny>).unwrap(), z.literal("auto")])
          .optional()
          .describe(
            'Posting slots sorted by local time, e.g. [{hour: 10, minute: 0}, {hour: 16, minute: 0}], or "auto" to use each day the best hours of the profile\'s accounts (see get_best_times), with these slots as fallback while there is not enough data.'
          )
      );
      s.slots_mode = z.enum(["auto", "fixed"]).optional().describe('Same as slots "auto"; "fixed" goes back to the fixed slots.');
      s.auto_slots_count = numeric(z.number().int().min(1).max(12)).optional().describe("Auto mode: hours per day. Default: the number of fixed slots, or 3.");
      s.auto_platforms = z
        .array(z.string())
        .max(6)
        .optional()
        .describe("Auto mode: networks whose best hours count (up to 6). Default: every connected one except X.");
      s.refresh = z.boolean().optional().describe("Auto mode: recompute the best hours now (only when the cached ones are at least 24 hours old).");
    },
    'With slots "auto", get_queue_settings returns `slots_mode`, `auto_slots` and `effective_slots` (what the queue uses).'
  );

  widen(
    "unpublish_post",
    (s) => {
      retype(s, "platform", z.enum([...(s.platform as z.ZodEnum<Record<string, string>>).options, "telegram"]));
      s.delete_all_messages = z
        .boolean()
        .optional()
        .describe("Telegram only: also delete every message the post was split into (album, rest of a long caption, first comment).");
    },
    "Telegram posts can be deleted too: pass the post id returned by the upload."
  );

  // Comment likes on X and Bluesky.
  const likeComment = tools["like_comment"];
  if (likeComment) {
    const shape = shapeOf(likeComment);
    retype(shape, "platform", z.enum([...(shape.platform as z.ZodEnum<Record<string, string>>).options, "x", "bluesky"]));
    likeComment.update({
      paramsSchema: z.object(shape),
      description: (likeComment.description ?? "").replace(
        "Works on TikTok, Facebook and Instagram.",
        "Works on TikTok, Facebook, Instagram, X and Bluesky. X: an account connected before likes were available has to reconnect X once (get_connect_link) to grant the like permission."
      ),
    });
  }

  // The API answers 400 without `platforms`, so it is required here.
  widen(
    "get_analytics",
    (s) =>
      retype(
        s,
        "platforms",
        z
          .array(AnalyticsPlatformWithTelegram)
          .min(1)
          .describe("Platforms to read (the API requires at least one): the ones connected to the profile, see list_users.")
      ),
    "Telegram returns `followers` (subscribers or members), `boosts_active` and the chat's title and link; Telegram reports no views."
  );

  // Telegram DMs: the profile's own bot talking to people in private chats.
  widen(
    "send_dm",
    (s) => {
      retype(s, "platform", z.enum(["instagram", "bluesky", "telegram"]).describe("DM platform: 'instagram', 'bluesky' or 'telegram'."));
      retype(
        s,
        "buttons",
        z
          .union([(s.buttons as z.ZodOptional<z.ZodTypeAny>).unwrap(), z.array(z.union([z.record(z.string(), z.unknown()), z.array(z.record(z.string(), z.unknown()))])).max(100)])
          .optional()
          .describe(
            "Instagram: up to 3 web_url buttons { title, url }. Telegram: inline buttons, a flat list or rows of { text, url } or { text, callback_data } (up to 100)."
          )
      );
      retype(
        s,
        "attachments",
        z
          .union([(s.attachments as z.ZodOptional<z.ZodTypeAny>).unwrap(), z.array(z.record(z.string(), z.unknown())).max(10)])
          .optional()
          .describe(
            INSTAGRAM_ATTACHMENTS_HELP +
              " Bluesky: one post to share, { type: 'post', url }. Telegram: up to 10 files [{ type: photo|video|document|audio|voice|animation|sticker|video_note, url or media_id (a Telegram file_id), caption }]; several go as one album (photos and videos together, or only documents, or only audios)."
          )
      );
      // Assigned, not retyped: retype() would keep the old description.
      s.reply_to = platformId().optional().describe(`Bluesky: id of the message this DM replies to. Telegram: message_id in that chat. ${ID_AS_STRING}`);
      retype(
        s,
        "sender_action",
        z
          .string()
          .optional()
          .describe(
            "Act on the conversation instead of sending text. Bluesky: mark_seen/mark_read, react, unreact, delete, accept, mute, unmute, leave. Telegram: typing (and the other chat actions: upload_photo, record_video, upload_video, record_voice, upload_voice, upload_document, choose_sticker, find_location, record_video_note, upload_video_note), react / unreact (`message_id`, `reaction`), delete (`message_id` or `message_ids`; gone for both sides), and in Business chats mark_read and edit_checklist (with `business_connection_id`)."
          )
      );
      s.business_connection_id = z.string().optional().describe("Telegram: send as the connected Telegram Business account (manage_telegram_business connections).");
      s.parse_mode = z.enum(["MarkdownV2", "HTML", "Markdown"]).optional().describe("Telegram: text formatting.");
      s.location = z.record(z.string(), z.unknown()).optional().describe("Telegram: { latitude, longitude } or a venue with title and address.");
      s.contact = z.record(z.string(), z.unknown()).optional().describe("Telegram: { phone_number, first_name, last_name?, vcard? }.");
      s.checklist = z.record(z.string(), z.unknown()).optional().describe("Telegram Business: an InputChecklist { title, tasks: [{ id, text }] } (1-30 tasks); needs business_connection_id.");
      s.message_ids = z.array(platformId()).min(1).max(100).optional().describe(`Telegram: sender_action delete for up to 100 messages. ${ID_AS_STRING}`);
    },
    "Telegram (the profile's own bot): `recipient_id` is the person's numeric chat id (sender.id of a dm_received event); only private chats (groups and channels: 403 telegram_private_chats_only, publish there with the upload tools); text up to 4096 characters. 403 telegram_recipient_not_started (the person never started the bot) or telegram_recipient_blocked; 504 telegram_send_unconfirmed means it may have been sent: list the conversation before retrying."
  );

  widen(
    "get_connect_link",
    () => undefined,
    "WhatsApp is connected on the same page (platforms ['whatsapp']): the user signs in with Meta and picks or registers their WhatsApp Business number. It is for DMs (send_dm, list_dm_conversations), never a publishing destination."
  );

  // WhatsApp DMs: the customer's own WhatsApp Business number (Cloud API), open to every account.
  widen(
    "send_dm",
    (s) => {
      retype(
        s,
        "platform",
        z
          .enum(["instagram", "bluesky", "telegram", "whatsapp"])
          .describe("DM platform: 'instagram', 'bluesky', 'telegram' or 'whatsapp'.")
      );
      s.recipient_id = platformId()
        .optional()
        .describe(
          "Who receives the DM. Instagram (required): the recipient/commenter ID. Bluesky: handle, @handle, DID or bsky.app profile link; optional when `conversation_id` is given. Telegram: the person's numeric chat id. WhatsApp (required): the person's phone number in international format, e.g. '+34600111222' (the participant id from list_dm_conversations). " +
            ID_AS_STRING
        );
      retype(
        s,
        "message",
        z
          .string()
          .min(1)
          .optional()
          .describe(
            "DM text. Optional on Instagram with media, on Bluesky with a shared post or a sender_action, on Telegram with attachments, and on WhatsApp with attachments, template, location, contacts or a reaction. WhatsApp: up to 4096 characters; with buttons, list or cta_url it is the body of the interactive message (up to 1024); with a single image, video or document it becomes its caption."
          )
      );
      retype(
        s,
        "buttons",
        z
          .union([(s.buttons as z.ZodOptional<z.ZodTypeAny>).unwrap(), z.array(z.union([z.string(), z.record(z.string(), z.unknown())])).max(3)])
          .optional()
          .describe(
            "Instagram: up to 3 web_url buttons { title, url }. Telegram: inline buttons, a flat list or rows of { text, url } or { text, callback_data } (up to 100). WhatsApp: up to 3 reply buttons { title (max 20 characters), id? }, with `message` as the body; the person's tap arrives as their reply."
          )
      );
      retype(
        s,
        "attachments",
        z
          .union([
            (s.attachments as z.ZodOptional<z.ZodTypeAny>).unwrap(),
            z.record(z.string(), z.unknown()),
            z.array(z.record(z.string(), z.unknown())).max(10),
          ])
          .optional()
          .describe(
            INSTAGRAM_ATTACHMENTS_HELP +
              " Bluesky: one post to share, { type: 'post', url }. Telegram: up to 10 files [{ type: photo|video|document|audio|voice|animation|sticker|video_note, url or media_id (a Telegram file_id), caption }]; several go as one album (photos and videos together, or only documents, or only audios). WhatsApp: up to 10 files [{ type: image|video|audio|document|sticker, url (public https) or media_id, caption (image, video, document), filename (document) }], each sent as its own message. WhatsApp limits: image 5 MB (JPEG/PNG), video 16 MB (MP4/3GPP), audio 16 MB, document 100 MB, sticker 500 KB (WebP)."
          )
      );
      s.reply_to = platformId()
        .optional()
        .describe(
          `Bluesky: id of the message this DM replies to. Telegram: message_id in that chat. WhatsApp: the message id (wamid) being replied to, shown quoted. ${ID_AS_STRING}`
        );
      retype(
        s,
        "sender_action",
        z
          .string()
          .optional()
          .describe(
            "Act on the conversation instead of sending text. Bluesky: mark_seen/mark_read, react, unreact, delete, accept, mute, unmute, leave. Telegram: typing (and the other chat actions: upload_photo, record_video, upload_video, record_voice, upload_voice, upload_document, choose_sticker, find_location, record_video_note, upload_video_note), react / unreact (`message_id`, `reaction`), delete (`message_id` or `message_ids`; gone for both sides), and in Business chats mark_read and edit_checklist (with `business_connection_id`). WhatsApp: mark_read (blue ticks) or typing_on (shows typing for up to 25 s and marks it read), both with `message_id` = the person's inbound message; reactions go in `reaction`. Sender actions do not count toward the daily DM allowance."
          )
      );
      retype(
        s,
        "message_id",
        z
          .string()
          .optional()
          .describe("Message the action applies to. Bluesky: react, unreact, delete (and optionally mark_seen). Telegram: react, unreact, delete. WhatsApp: the message to react to, or the inbound message for mark_read / typing_on.")
      );
      retype(
        s,
        "reaction",
        z
          .union([z.string(), z.record(z.string(), z.unknown())])
          .optional()
          .describe(
            "One emoji. Bluesky and Telegram: for sender_action react/unreact. WhatsApp: sent on its own with `message_id` (no sender_action), or as { message_id, emoji }; { message_id, emoji: '' } removes it."
          )
      );
      retype(
        s,
        "location",
        z
          .record(z.string(), z.unknown())
          .optional()
          .describe("Telegram: { latitude, longitude } or a venue with title and address. WhatsApp: { latitude, longitude, name?, address? } (a `message` goes first as text).")
      );
      s.template = z
        .record(z.string(), z.unknown())
        .optional()
        .describe(
          "WhatsApp: an approved message template { name, language (e.g. 'en_US'), components? (Meta's format, with the values of its {{1}} variables) }. The ONLY way to write to someone more than 24 h after their last message (Meta answers meta_error_code 131047 otherwise); list or create them with manage_whatsapp_templates. Messenger: an approved utility template of the Page { name, language (default en_US), components? }, on its own; it reaches the person at any time, about something they already did (an order, an appointment, their account), never a promotion."
        );
      s.contacts = z
        .union([z.record(z.string(), z.unknown()), z.array(z.record(z.string(), z.unknown())).min(1).max(10)])
        .optional()
        .describe("WhatsApp only: 1-10 contact cards, Meta's contact objects; at least { name: { formatted_name } or a string, phones: [{ phone }] or a string }.");
      s.list = z
        .record(z.string(), z.unknown())
        .optional()
        .describe(
          "WhatsApp only: an interactive list { button (label, max 20 characters), sections: [{ title?, rows: [{ id?, title (max 24), description? (max 72) }] }] } with at most 10 rows in all; `message` is the body."
        );
      s.cta_url = z
        .record(z.string(), z.unknown())
        .optional()
        .describe("WhatsApp only: one link button { display_text (max 20 characters), url }; `message` is the body.");
      s.header = z.string().max(60).optional().describe("WhatsApp only: text header of a buttons / list / cta_url message (max 60 characters).");
      s.footer = z.string().max(60).optional().describe("WhatsApp only: footer of a buttons / list / cta_url message (max 60 characters).");
      s.typing = z.boolean().optional().describe("WhatsApp only: with sender_action mark_read, also show the typing indicator.");
    },
    "WhatsApp (`platform: \"whatsapp\"`, available to every account): the profile's own WhatsApp Business number, connected from the connection page (get_connect_link with platforms ['whatsapp']); WhatsApp is a messaging channel only, posts are never published to it. `recipient_id` is the phone number in international format. Free text, media, buttons, lists, location and contacts only reach someone within 24 h of their last message to the number (the customer-service window); outside it send an approved `template` (other sends fail with meta_error_code 131047). Meta bills template conversations to the customer's own WhatsApp Business account. Other errors: 401 whatsapp_reauth_required (reconnect WhatsApp), meta_error_code 131026 (the number is not on WhatsApp or cannot receive it). Incoming messages (with a `media_id` for files) show up in list_dm_conversations and in the dm_received webhook."
  );

  // Messenger DMs (`platform: "facebook"`): the Facebook Page connected to the profile.
  widen(
    "send_dm",
    (s) => {
      const platforms = ((s.platform as z.ZodEnum<Record<string, string>>).options ?? []).filter((p) => p !== "facebook");
      retype(s, "platform", z.enum([...platforms, "facebook"] as unknown as [string, ...string[]]).describe("DM platform: 'instagram', 'bluesky', 'telegram', 'whatsapp' or 'facebook' (Messenger)."));
      describeMore(s, "recipient_id", "Messenger (required): the person's PSID (sender.id of a dm_received event, or the participant id in list_dm_conversations).");
      describeMore(s, "message", "Messenger: up to 2000 characters, up to 640 with buttons; optional with attachments or a sender_action.");
      describeMore(s, "buttons", "Messenger: up to 3 buttons { title, url } or { title, payload } (a postback), with `message` as the text.");
      describeMore(s, "attachments", "Messenger: files [{ type: image|video|audio|file, url (public https) or attachment_id (from POST /api/uploadposts/dms/media, up to 25 MB) }].");
      describeMore(s, "reply_to", "Messenger: the id of the message being replied to, shown quoted.");
      describeMore(s, "sender_action", "Messenger: typing_on, typing_off or mark_seen.");
      s.quick_replies = z
        .array(z.union([z.string(), z.record(z.string(), z.unknown())]))
        .min(1)
        .max(13)
        .optional()
        .describe("Messenger only: up to 13 quick replies shown under the message, as strings or { title, payload }; the person's tap arrives as their reply.");
      s.page_id = z
        .string()
        .optional()
        .describe("Messenger only: send from this connected Facebook Page instead of the profile's (when the account manages several).");
      s.tag = z
        .enum(["HUMAN_AGENT"])
        .optional()
        .describe(
          "Messenger only: HUMAN_AGENT answers a customer up to 7 days after their last message. Meta allows it only for a reply a person wrote: use it when the user dictated or approved this exact text, never for automated or promotional messages."
        );
    },
    "Facebook Messenger (`platform: \"facebook\"`, available to every account): sent from the Facebook Page connected to the profile (or `page_id`). `recipient_id` is the person's PSID; they must have written to the Page first. Text up to 2000 characters, attachments, up to 3 buttons, up to 13 quick_replies, reply_to, and sender_action typing_on / typing_off / mark_seen. Messages only reach someone within 24 h of their last message to the Page; outside that window the call fails with 400 dm_window_blocked, unless it is a reply written by a person within 7 days (`tag` HUMAN_AGENT) or an approved utility `template` (list and create them with manage_whatsapp_templates, `platform` facebook). " +
      MESSENGER_RECONNECT_HELP +
      " 401 messenger_reauth_required: the Page has to be reconnected. Incoming messages show up in list_dm_conversations (`platform: \"facebook\"`) and in the dm_received webhook."
  );

  widen("list_dm_conversations", (s) => {
    s.kind = z.literal("direct").optional().describe("Bluesky only: only direct (1:1) conversations.");
    s.view = z
      .literal("summary")
      .optional()
      .describe("Bluesky only: up to 100 conversations per page, each with only its latest message (fastest).");
    s.include = z
      .literal("unread_counts")
      .optional()
      .describe("Bluesky only: add `unread_counts` {accepted, request} to the answer.");
    s.platform = z.string().optional().describe(DM_PLATFORM_HELP);
    s.page_id = z
      .string()
      .optional()
      .describe("Messenger only: read this connected Facebook Page instead of the profile's (when the account manages several).");
    s.business_connection_id = z
      .string()
      .optional()
      .describe("Telegram only: the chats of this connected Telegram Business account instead of the bot's.");
    s.include_profile_photos = z.boolean().optional().describe("Telegram only: add each participant's profile photo.");
  }, "WhatsApp (available to every account) lists the conversations of the profile's WhatsApp Business number, stored as they arrive, with `participant_id` = the person's phone number (what send_dm takes as recipient_id); files people send come with a `media_id`. Telegram (`platform: \"telegram\"`): the private chats of the profile's own bot, with `participant_id` = the person's numeric chat id (what send_dm takes as recipient_id). It needs the bot's updates on (manage_telegram_bot set_updates); otherwise 409 telegram_updates_not_enabled. Files people send come with a `media_id` (a Telegram file_id), which send_dm attachments can send again. Messenger (`platform: \"facebook\"`): the conversations of the profile's Facebook Page (or `page_id`), with each person's name and picture; `participant_id` is their PSID, what send_dm takes as recipient_id. " + MESSENGER_RECONNECT_HELP);

  applyNetworkExtrasOnExistingTools(widen, tools);
  applyThreadsExtras(widen, tools);
  applyXAllowanceNotes(widen, tools);
}

// ---- Daily X allowance per plan (2026-12-01) ---------------------------------------
// Every tool that reads from or posts to X spends it.
/** The ones that publish on X. */
const X_WRITE_TOOLS = ["upload_video", "upload_photos", "upload_text", "create_comment"];

const X_TOOLS = [
  "upload_video",
  "upload_photos",
  "upload_text",
  "get_status",
  "get_media",
  "get_analytics",
  "get_post_analytics",
  "get_post_comments",
  "create_comment",
  "reply_to_comment",
];

function applyXAllowanceNotes(widen: Widen, tools: Record<string, RegisteredTool>): void {
  // Past the allowance X analytics come from stored data, not a post_metrics_error.
  const analytics = tools["get_post_analytics"];
  const stale = "When one platform cannot answer (for example, X's daily limit on live post reads), its entry";
  if (analytics?.description?.includes(stale)) {
    analytics.update({ description: analytics.description.replace(stale, "When one platform cannot answer, its entry") });
  }
  for (const name of X_TOOLS) widen(name, () => undefined, X_ALLOWANCE_NOTE + (X_WRITE_TOOLS.includes(name) ? X_PLAN_NOTE : ""));
}

// ---- Switched on in the API on 2026-11-25 -----------------------------------------
// Parameters of features that are live in production. The upload options of the same round
// (the X video card and clips, Facebook backdating, the Reel fields of a single
// video on upload_photos) go through the upload-post SDK, which does not send them
// yet: they are not offered here until it does. Threads upload options: see
// applyThreadsExtras (each offered once the installed SDK sends it).

type Widen = (name: string, edit: (shape: Shape) => void, descriptionSuffix?: string) => void;

function enumPlus(shape: Shape, key: string, extra: string[]): z.ZodEnum<Record<string, string>> {
  const field = shape[key];
  const base = (field instanceof z.ZodOptional ? field.unwrap() : field instanceof z.ZodDefault ? field.removeDefault() : field) as z.ZodEnum<Record<string, string>>;
  const options = [...base.options, ...extra.filter((v) => !base.options.includes(v))] as [string, ...string[]];
  return z.enum(options);
}

function applyNetworkExtrasOnExistingTools(widen: Widen, tools: Record<string, RegisteredTool>): void {
  widen(
    "create_comment",
    (s) => {
      s.imageUrl = z
        .string()
        .optional()
        .describe(
          "TikTok only: public URL of an image posted as the comment or with it (JPG, PNG or WebP, up to 5 MB, 360x360 to 1080x1920 or 1920x1080 pixels); an image TikTok cannot take answers 400 invalid_image and nothing is posted. Sent as `image_url`."
        );
    }
  );

  widen(
    "get_suggestions",
    (s) => {
      retype(s, "type", enumPlus(s, "type", ["trending"]));
      s.personalized = z
        .boolean()
        .optional()
        .describe("TikTok `keywords` and `trending`: searches personalized for this account.");
    },
    "`type: 'trending'` (no q) returns the 20 searches trending on TikTok right now in `keywords`; it needs 'trend_search' too. TikTok shares them only with accounts that have Advanced Access or are Verified Business accounts: for any other account the list is empty and the answer carries `warnings` saying why (tell the user; it is not an error)."
  );

  widen(
    "get_post_analytics",
    () => undefined,
    "TikTok `post_metrics` also carries `media_type` and `engagement_likes` (when the likes happened along the video, ordered by second like `retention`), when TikTok reports them. Instagram adds `profile_activity` and `profile_activity_breakdown` (actions on the profile after seeing a feed post or story: bio_link_clicked, call, direction, email, text...) and `reels_skip_rate` (Reels, a percentage), when Meta reports them."
  );

  widen(
    "get_analytics",
    () => undefined,
    "Instagram also returns `breakdowns_detail`: { metric: { breakdown: { value: count } } }, i.e. comments, likes, reach, saves, shares, total_interactions and views by media_product_type, reach by follow_type and views by follower_type (only what Meta returns for the account)."
  );

  widen(
    "get_post_comments",
    () => undefined,
    "Instagram comments and replies carry `like_count` and `hidden` (true when the account hid it)."
  );

  // Instagram top-level comments are on in the API: the original text said replies only.
  const createComment = tools["create_comment"];
  if (createComment?.description?.includes("Instagram requires `commentId` (replies only).")) {
    createComment.update({
      description: createComment.description.replace(
        "Instagram requires `commentId` (replies only).",
        "Instagram: `commentId` replies to a comment, and `postId` (the numeric media id) or `postUrl` without it posts a top-level comment on one of the account's own posts."
      ),
    });
  }

  if (tools["comment_action"]) {
    widen(
      "comment_action",
      () => undefined,
      "X also takes hide / unhide of a reply in a conversation the account started (commentId = the reply's post id); it needs the X permission tweet.moderate.write, so accounts connected before it get 403 x_reconnect_required (reconnect X)."
    );
  }

  widen(
    "send_dm",
    (s) => {
      s.flow = z
        .record(z.string(), z.unknown())
        .optional()
        .describe(
          "WhatsApp only: send a WhatsApp Flow (a form in the chat) { flow_id or flow_name, cta (button label, max 30), flow_token?, mode? published|draft, flow_action? navigate|data_exchange, screen?, data? }; `message` is the body. Build Flows with manage_whatsapp_flows."
        );
      s.carousel = z
        .array(z.record(z.string(), z.unknown()))
        .min(2)
        .max(10)
        .optional()
        .describe(
          "WhatsApp only: a media carousel of 2-10 cards { media_url (https), media_type image|video, body? (max 160), and either cta_url { display_text, url } or buttons (up to 2 quick replies) }; every card has the same kind and number of buttons; `message` is the body."
        );
      s.location_request = z
        .boolean()
        .optional()
        .describe("WhatsApp only: true asks the person to share their location (their answer arrives as a location message); `message` is the body.");
      s.call_button = z
        .record(z.string(), z.unknown())
        .optional()
        .describe(
          "WhatsApp only: a button that calls the number on WhatsApp { display_text? (max 20), ttl_minutes? (1-43200), payload? (max 512) }; needs the Calling API on the number; `message` is the body."
        );
    },
    "WhatsApp `recipient_id` can also be a WhatsApp user id (e.g. US.13491208655302741918) for people who reached the number without a phone number: always answer to the `sender.id` of dm_received or the participant `id` of list_dm_conversations."
  );

  widen(
    "list_dm_conversations",
    () => undefined,
    "On WhatsApp each person's participant also carries `user_id` (their WhatsApp user id), `username` and `phone` (null when WhatsApp did not share it); `id` stays what send_dm takes."
  );

  // The listings took the profile as `profile`, while every other tool names it
  // `user`: a `user` was dropped by validation and the listing came back for the
  // whole account. Both names are accepted now (pages.ts sends both upstream).
  for (const [name, what] of Object.entries(PROFILE_FILTER_LISTINGS)) {
    widen(name, (s) => {
      s.user = z
        .string()
        .optional()
        .describe(`Upload-Post profile name (from list_users) whose ${what} to list. Omit it to list those of every profile.`);
      s.profile = z.string().optional().describe("Same as `user` (older name, still accepted).");
    });
  }

  // Facebook resolves the Page from the post id ('{pageId}_{postId}'); a comment
  // id carries no Page, so without postId the profile's default Page is used.
  const FACEBOOK_POST_ID =
    "Facebook: the post id `{pageId}_{postId}` the comment belongs to (the one get_post_comments was called with); pass it so Upload-Post acts with the right Page.";
  widen(
    "delete_comment",
    (s) => {
      s.postId = z
        .string()
        .optional()
        .describe(`Post the comment belongs to. LinkedIn (required): the post urn. ${FACEBOOK_POST_ID} Sent as \`post_id\`.`);
    },
    "Facebook: also pass `postId` (the `{pageId}_{postId}` post id from get_post_comments), so the comment is deleted with the Page that owns the post."
  );
  widen(
    "hide_comment",
    (s) => {
      s.postId = z
        .string()
        .optional()
        .describe(
          `Post the comment belongs to (TikTok: the video id; YouTube: the videoId; required on both). ${FACEBOOK_POST_ID} Sent as \`post_id\`.`
        );
    },
    "Facebook: also pass `postId` (the `{pageId}_{postId}` post id from get_post_comments), so the comment is hidden with the Page that owns the post."
  );
}

// ---- Threads (Meta approved the remaining permissions on 2026-12-17) ---------------
// Deleting posts and replies, location tagging, sharing to the Instagram Story,
// reply approvals and geo-gating, on top of the GIFs, spoilers and ghost posts of
// 2026-11-25. Upload options go through the upload-post SDK: each one is offered
// only once the installed SDK sends it (whenSdkSends).

const THREADS_RECONNECT =
  "A Threads account connected before this was available answers 403 threads_reconnect_required (with `required_permission`): ask the user to reconnect Threads once (get_connect_link), then try again.";

const THREADS_UPLOAD_COMMON: Shape = {
  threadsIsMadeWithAi: z
    .boolean()
    .optional()
    .describe("Threads: true = add the \"AI info\" label to the post, for AI-generated content (text, image, video and carousel posts). It wins over instagramIsAiGenerated, which labels the Threads post too when Instagram is in the same upload."),
  threadsTextSpoilers: z
    .array(z.object({ offset: numeric(z.number().int().min(0)), length: numeric(z.number().int().min(1)) }))
    .max(10)
    .optional()
    .describe("Threads: hide up to 10 ranges of the first post's text behind spoilers, as { offset, length } in characters; a range past the end of the text fails the Threads result."),
  threadsEnableReplyApprovals: z
    .boolean()
    .optional()
    .describe("Threads: true = replies to the post wait for the account's approval; list them with threads_read pending_replies and approve or ignore each with approve_comment / ignore_comment."),
  threadsAllowlistedCountryCodes: z
    .string()
    .optional()
    .describe("Threads: show the post (every post of the thread) only in these countries, comma-separated ISO 3166-1 alpha-2 codes, e.g. 'US,CA'. Only accounts Meta made eligible (threads_read geo_gating); on any other the Threads result fails with threads_geo_gating_not_eligible."),
  threadsLocationId: z
    .string()
    .regex(/^\d+$/)
    .optional()
    .describe("Threads: tag a place, the numeric location id from threads_read locations. Needs the location permission on the Threads connection: without it the Threads result fails with account_permission_denied (reconnect Threads)."),
  threadsShareToInstagram: z
    .boolean()
    .optional()
    .describe("Threads: true = also share the post to the Instagram Story of the account; the Threads result carries crossreshare_to_ig_status (SUCCESS or FAILED). Needs the share permission on the Threads connection: without it the Threads result fails with account_permission_denied (reconnect Threads)."),
  threadsShareToInstagramDarkMode: z
    .boolean()
    .optional()
    .describe("Threads: same as threadsShareToInstagram, with the Story in dark mode."),
};

const THREADS_UPLOAD_TEXT: Shape = {
  threadsGifId: z
    .string()
    .regex(/^[A-Za-z0-9_-]{1,64}$/)
    .optional()
    .describe("Threads text posts: attach a GIF, the id of a GIPHY GIF."),
  threadsGhostPost: z
    .boolean()
    .optional()
    .describe("Threads: a ghost post, one text post of up to 500 characters that Threads archives 24 hours after publishing (threads_read ghost_posts lists them). Only threadsTextSpoilers can go with it: no thread, topic tag, poll, link, reply, quote, GIF, location or other Threads option."),
};

const THREADS_UPLOAD_MEDIA: Shape = {
  threadsSpoilerMedia: z
    .boolean()
    .optional()
    .describe("Threads: true = blur the images or video behind a spoiler (image, video or carousel posts)."),
};

function applyThreadsExtras(widen: Widen, tools: Record<string, RegisteredTool>): void {
  const text = whenSdkSends({ ...THREADS_UPLOAD_COMMON, ...THREADS_UPLOAD_TEXT });
  const media = whenSdkSends({ ...THREADS_UPLOAD_COMMON, ...THREADS_UPLOAD_MEDIA });
  if (Object.keys(text).length) widen("upload_text", (s) => widenObjectField(s, "platformOptions", text));
  if (Object.keys(media).length) {
    for (const name of ["upload_photos", "upload_video"]) widen(name, (s) => widenObjectField(s, "platformOptions", media));
  }

  // Deleting a Threads post: the original text said it was impossible.
  const unpublish = tools["unpublish_post"];
  if (unpublish) {
    widen("unpublish_post", (s) => retype(s, "platform", enumPlus(s, "platform", ["threads"])));
    const stale = "TikTok, Threads and Reddit posts cannot be deleted";
    if (unpublish.description?.includes(stale)) {
      unpublish.update({ description: unpublish.description.replace(stale, "TikTok and Reddit posts cannot be deleted") });
    }
    widen(
      "unpublish_post",
      () => undefined,
      `Threads posts can be deleted too: postId = the numeric Threads media id the upload returned. Threads allows 100 deletions (posts and replies together) per account per 24 hours (429 threads_rate_limited past that); a delete that got no answer returns 502 threads_write_outcome_unknown and is not retried, so check the post before sending it again. ${THREADS_RECONNECT}`
    );
  }

  widen(
    "create_comment",
    () => undefined,
    "Threads: postId can be the numeric `id` of another account's public post (from threads_read mentions, search or profile_posts) to reply to it as the account."
  );

  widen(
    "delete_comment",
    (s) => {
      s.platform = enumPlus(s, "platform", ["threads"])
        .default("instagram")
        .describe("Social platform. One of instagram, facebook, youtube, linkedin, tiktok, x, bluesky, threads.");
    },
    `Threads: deletes one of the account's own replies (commentId = its numeric Threads media id); same 100 deletions per 24 hours as unpublish_post. ${THREADS_RECONNECT}`
  );
}
