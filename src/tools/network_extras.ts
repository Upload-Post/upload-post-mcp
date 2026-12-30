import { z } from "zod";
import FormData from "form-data";
import type { McpServer, RegisteredTool } from "@modelcontextprotocol/server";
import type { UploadPostMcpClient } from "../client.js";
import { compact } from "../client.js";
import { X_ALLOWANCE_NOTE } from "../plan.js";
import { sdkOptionKeys } from "../sdk-options.js";
import { isChatGpt, type SessionContext } from "../client_profile.js";
import { genericResultOutputSchema, numeric, safe } from "../schemas.js";
import { apiConfirmField, callRoute, mergeArgs, paramsField, type Route } from "./resource.js";

/**
 * Network reads and actions beyond publishing, switched on in the API on
 * 2026-11-25: Facebook Page reviews, tags, Insights and video captions (plus
 * live videos and lead forms since 2026-12-30); the
 * Pinterest API v5 gateway; Instagram stories and tagged posts (plus Reel
 * music and, since 2026-12-20, other accounts, collaborations, poll and prompt
 * results and copyright checks); Threads reads
 * (ghost posts; mentions, keyword search, profile discovery, locations,
 * geo-gating and pending replies since Meta approved them on 2026-12-17); X
 * mentions, reads and lists.
 */

const actionEnum = (routes: Record<string, Route>) => z.enum(Object.keys(routes) as [string, ...string[]]);

// ---- Facebook Pages -------------------------------------------------------------

const FB = "/uploadposts/facebook";
const FACEBOOK_READS: Record<string, Route> = {
  ratings: { method: "GET", path: `${FB}/ratings`, othersText: true },
  tagged: { method: "GET", path: `${FB}/tagged`, othersText: true },
  visitor_posts: { method: "GET", path: `${FB}/visitor-posts`, othersText: true },
  insights: { method: "GET", path: `${FB}/insights` },
  video_captions: { method: "GET", path: `${FB}/videos/{video_id}/captions` },
  live_videos: { method: "GET", path: `${FB}/live-videos` },
  live_video: { method: "GET", path: `${FB}/live-videos/{video_id}` },
  lead_forms: { method: "GET", path: `${FB}/lead-forms` },
  leads: { method: "GET", path: `${FB}/leads`, othersText: true },
};

const LIVE = `${FB}/live-videos`;
const FACEBOOK_WRITES: Record<string, Route> = {
  create_live_video: { method: "POST", path: LIVE },
  update_live_video: { method: "POST", path: `${LIVE}/{video_id}` },
  end_live_video: { method: "POST", path: `${LIVE}/{video_id}`, fixed: { end_live_video: true } },
  delete_live_video: { method: "DELETE", path: `${LIVE}/{video_id}` },
  create_lead_form: { method: "POST", path: `${FB}/lead-forms` },
  leads_connect_link: { method: "POST", path: "/uploadposts/oauth/facebook/start", fixed: { facebook_leads: true } },
};
/** The fields each action takes; another one is refused by name, not dropped. */
const FACEBOOK_WRITE_FIELDS: Record<string, string[]> = {
  create_live_video: ["page_id", "status", "title", "description", "planned_start_time"],
  update_live_video: ["page_id", "video_id", "title", "description"],
  end_live_video: ["page_id", "video_id"],
  delete_live_video: ["page_id", "video_id"],
  create_lead_form: ["page_id", "name", "privacy_policy_url", "questions", "follow_up_action_url", "locale"],
  leads_connect_link: ["redirect_url"],
};
const LEAD_QUESTIONS = [
  "FULL_NAME",
  "EMAIL",
  "PHONE",
  "CITY",
  "COUNTRY",
  "ZIP",
  "COMPANY_NAME",
  "JOB_TITLE",
  "FIRST_NAME",
  "LAST_NAME",
] as const;

const FACEBOOK_LIVE_LIMITS =
  "Facebook asks for a Page with at least 100 followers and an account older than 60 days (403 facebook_live_not_eligible); Pages only, not personal profiles or groups. ";
const FACEBOOK_LEADS_ACCESS =
  "Leads need Facebook connected with leads access: until then 403 leads_reconnect_required, and manage_facebook_page leads_connect_link gives the link the user has to open once. ";

// ---- Pinterest API v5 gateway -----------------------------------------------------

/**
 * The Pinterest operations this server offers: the ones every Pinterest connection
 * can run (boards:read/write, pins:read/write, user_accounts:read). Catalogs,
 * Pinterest's beta endpoints, search, terms, product tags, follows and website
 * writes are left out.
 */
const PINTEREST_READ_PATHS = [
  /^boards$/,
  /^boards\/[^/]+$/,
  /^boards\/[^/]+\/pins$/,
  /^boards\/[^/]+\/sections$/,
  /^boards\/[^/]+\/sections\/[^/]+\/pins$/,
  /^pins$/,
  /^pins\/(?!analytics$)[^/]+$/,
  /^pins\/[^/]+\/analytics$/,
  /^media(\/[^/]+)?$/,
  /^user_account$/,
  /^user_account\/analytics(\/top_pins|\/top_video_pins)?$/,
  /^user_account\/(businesses|followers|following|following\/boards|websites|websites\/verification)$/,
  /^users\/[^/]+\/interests\/follow$/,
  /^trends\/keywords\/[^/]+\/top\/[^/]+$/,
  /^trends\/(topics\/featured|editorial_articles|product_categories\/trending|product_categories\/details)$/,
];
const PINTEREST_WRITE_PATHS: Record<string, RegExp[]> = {
  POST: [/^boards$/, /^boards\/[^/]+\/sections$/],
  PATCH: [/^boards\/[^/]+$/, /^boards\/[^/]+\/sections\/[^/]+$/],
  DELETE: [/^boards\/[^/]+$/, /^boards\/[^/]+\/sections\/[^/]+$/],
};

function pinterestEndpoint(raw: string): string {
  return String(raw ?? "").trim().replace(/^\/+/, "").replace(/^v5\//, "").split("?")[0].replace(/\/+$/, "");
}

/** The reads of PINTEREST_READ_PATHS one by one, with their path ids as `{name}`. */
const PINTEREST_READ_ENDPOINTS = [
  "boards",
  "boards/{board_id}",
  "boards/{board_id}/pins",
  "boards/{board_id}/sections",
  "boards/{board_id}/sections/{section_id}/pins",
  "pins",
  "pins/{pin_id}",
  "pins/{pin_id}/analytics",
  "media",
  "media/{media_id}",
  "user_account",
  "user_account/analytics",
  "user_account/analytics/top_pins",
  "user_account/analytics/top_video_pins",
  "user_account/businesses",
  "user_account/followers",
  "user_account/following",
  "user_account/following/boards",
  "user_account/websites",
  "user_account/websites/verification",
  "users/{username}/interests/follow",
  "trends/keywords/{region}/top/{trend_type}",
  "trends/topics/featured",
  "trends/editorial_articles",
  "trends/product_categories/trending",
  "trends/product_categories/details",
] as const;

const PINTEREST_OFFERED =
  `Reads: ${PINTEREST_READ_ENDPOINTS.join(", ")}. ` +
  "Writes: POST boards (create a board), POST boards/{board_id}/sections, PATCH boards/{board_id}, PATCH boards/{board_id}/sections/{section_id}, DELETE boards/{board_id}, DELETE boards/{board_id}/sections/{section_id}.";

// ---- Instagram, Threads ----------------------------------------------------------

const INSTAGRAM_READS: Record<string, Route> = {
  stories: { method: "GET", path: "/uploadposts/instagram/stories" },
  tagged: { method: "GET", path: "/uploadposts/instagram/tagged", othersText: true },
  audio: { method: "GET", path: "/uploadposts/instagram/audio" },
  business_discovery: { method: "GET", path: "/uploadposts/instagram/business-discovery" },
  collaboration_invites: { method: "GET", path: "/uploadposts/instagram/collaboration-invites", othersText: true },
  collaborative_media: { method: "GET", path: "/uploadposts/instagram/collaborative-media" },
  poll: { method: "GET", path: "/uploadposts/instagram/media/{media_id}/poll" },
  prompt_responses: { method: "GET", path: "/uploadposts/instagram/media/{media_id}/prompt-responses", othersText: true },
  copyright: { method: "GET", path: "/uploadposts/instagram/media/{media_id}/copyright" },
};

/** The fields each Instagram read takes; anything else an agent sends is dropped. */
const INSTAGRAM_READ_FIELDS: Record<string, string[]> = {
  stories: [],
  tagged: ["limit", "after"],
  audio: ["audio_type", "q", "audio_id"],
  business_discovery: ["username", "media_limit", "after"],
  collaboration_invites: ["limit", "after"],
  collaborative_media: ["media_id", "limit", "after"],
  poll: ["media_id"],
  prompt_responses: ["media_id", "limit", "after"],
  copyright: ["media_id"],
};

/** Fields an Instagram read cannot run without (path ids are also checked by callRoute). */
const INSTAGRAM_READ_REQUIRED: Record<string, string[]> = {
  business_discovery: ["username"],
  poll: ["media_id"],
  prompt_responses: ["media_id"],
  copyright: ["media_id"],
};

/** `text` only when the installed upload-post SDK sends the platformOptions key `key`. */
const sdkSends = (key: string, text: string): string => (sdkOptionKeys().has(key) ? text : "");

const TH = "/uploadposts/threads";
const THREADS_READS: Record<string, Route> = {
  mentions: { method: "GET", path: `${TH}/mentions`, othersText: true },
  search: { method: "GET", path: `${TH}/search` },
  recent_searches: { method: "GET", path: `${TH}/search/recent` },
  profile: { method: "GET", path: `${TH}/profiles/{username}` },
  profile_posts: { method: "GET", path: `${TH}/profiles/{username}/posts` },
  locations: { method: "GET", path: `${TH}/locations` },
  location: { method: "GET", path: `${TH}/locations/{location_id}` },
  ghost_posts: { method: "GET", path: `${TH}/ghost-posts` },
  geo_gating: { method: "GET", path: `${TH}/geo-gating` },
  pending_replies: { method: "GET", path: `${TH}/pending-replies`, othersText: true },
};

// ---- X -------------------------------------------------------------------------------

const X_READ_KINDS = [
  "search_recent",
  "counts_recent",
  "liking_users",
  "reposted_by",
  "quote_posts",
  "reposts_of_me",
  "bookmarks",
  "followers",
  "following",
  "owned_lists",
  "followed_lists",
  "pinned_lists",
  "list",
  "list_posts",
  "list_members",
  "list_followers",
  "trends",
  "trend_locations",
  "personalized_trends",
  "post_analytics",
  "media_analytics",
] as const;

const X_PAID =
  "X bills every post, user or list it returns, so mentions and reads spend the daily X allowance of the Upload-Post plan (403 x_read_payment_required while the subscription payment is pending). " +
  X_ALLOWANCE_NOTE +
  " Each answer carries `billing` with what X charges. Answers are cached for a few minutes (`cached: true` costs nothing). ";

/**
 * ChatGPT reviews every model-callable operation on its own, so its
 * pinterest_api_read takes `endpoint` from the list of offered reads (each one
 * named, its path ids as fields) instead of a free path.
 */
const PINTEREST_READ_DESCRIPTION_CHATGPT =
  "Read-only Pinterest API v5 reads with the profile's Pinterest connection; nothing here changes anything. `endpoint` picks the read; the ids in its path go in the fields of the same name (board_id, section_id, pin_id, media_id, username, region, trend_type), and `query` takes Pinterest's query parameters for that read (checked against Pinterest's description: an unknown one answers 400 invalid_parameter). The answer is Pinterest's, in `data`. " +
  "The reads: boards (the account's boards), boards/{board_id} (one board), boards/{board_id}/pins (its Pins), boards/{board_id}/sections (its sections), boards/{board_id}/sections/{section_id}/pins (the Pins of a section); " +
  "pins (the account's Pins), pins/{pin_id} (one Pin), pins/{pin_id}/analytics (a Pin's metrics: start_date, end_date, metric_types); media (the account's media uploads), media/{media_id} (one upload and its status); " +
  "user_account (the account), user_account/analytics (the account's metrics: start_date, end_date), user_account/analytics/top_pins and user_account/analytics/top_video_pins (its best Pins: start_date, end_date, sort_by), user_account/businesses (business accounts it can act for), user_account/followers, user_account/following, user_account/following/boards, user_account/websites (its claimed websites), user_account/websites/verification (the code to verify a website); " +
  "users/{username}/interests/follow (the interests a user follows); trends/keywords/{region}/top/{trend_type} (top trending keywords of a region), trends/topics/featured, trends/editorial_articles, trends/product_categories/trending and trends/product_categories/details (Pinterest's trend lists). " +
  "Reads are cached (analytics and trends 1 h, the rest 60 s; refresh: true skips it) and count toward a daily limit (429 pinterest_daily_limit_reached). 403 pinterest_reconnect_required: reconnect Pinterest.";

const PINTEREST_PATH_IDS = {
  board_id: "The board, for the boards/{board_id}/... reads (id from the boards read).",
  section_id: "The board section, for boards/{board_id}/sections/{section_id}/pins (id from boards/{board_id}/sections).",
  pin_id: "The Pin, for pins/{pin_id} and pins/{pin_id}/analytics.",
  media_id: "The media upload, for media/{media_id}.",
  username: "The Pinterest username, for users/{username}/interests/follow.",
  region: "Two-letter region of trends/keywords/{region}/top/{trend_type}, e.g. US, GB, DE, FR, ES.",
} as const;

const pinterestReadShapeChatGpt = () => ({
  user: z.string().describe("Upload-Post profile name with Pinterest connected."),
  endpoint: z.enum(PINTEREST_READ_ENDPOINTS).describe("The Pinterest read; fill the ids in its path with the fields of the same name."),
  ...Object.fromEntries(Object.entries(PINTEREST_PATH_IDS).map(([k, text]) => [k, z.string().optional().describe(text)])),
  trend_type: z.enum(["growing", "monthly", "yearly", "seasonal"]).optional().describe("For trends/keywords/{region}/top/{trend_type}."),
  query: z.record(z.string(), z.unknown()).optional().describe("Pinterest's query parameters of that read, e.g. { start_date: '2026-11-01', end_date: '2026-11-24', metric_types: 'IMPRESSION,SAVE' }."),
  refresh: z.boolean().optional().describe("true: skip Upload-Post's cache."),
});

/** `boards/{board_id}/pins` with board_id "123": `boards/123/pins`. */
function fillPinterestEndpoint(template: string, fields: Record<string, unknown>): string {
  return template.replace(/\{(\w+)\}/g, (_, name: string) => {
    const value = fields[name];
    if (value === undefined || value === null || String(value).trim() === "") throw new Error(`\`${name}\` is required for ${template}.`);
    return encodeURIComponent(String(value).trim());
  });
}

export interface NetworkExtraTools {
  tools: RegisteredTool[];
  /** ChatGPT: pinterest_api_read with `endpoint` from the list of offered reads. */
  applyClientProfile(ctx: SessionContext): void;
}

export function registerNetworkExtraTools(server: McpServer, client: UploadPostMcpClient): NetworkExtraTools {
  /** ChatGPT: `endpoint` is one of PINTEREST_READ_ENDPOINTS, its path ids in their own fields. */
  let pinterestTemplated = false;
  const facebookRead = server.registerTool(
    "facebook_page_read",
    {
      title: "Read a Facebook Page: reviews, tags, Insights, captions, live videos, leads",
      description:
        "Live reads of the Facebook Page connected to a profile. The Page is `page_id`, else the Page pinned to the profile, the account's default Page or its only Page (400 facebook_page_required when it cannot tell). " +
        "ratings: reviews and recommendations (created_time, recommendation_type, review_text, rating, reviewer) plus `summary` {overall_star_rating, rating_count} on the first page; read only. " +
        "tagged: posts in which others tagged the Page. visitor_posts (include_hidden): posts visitors left on the Page; Pages of Meta's New Pages Experience (most Pages today) have none and answer 410 facebook_feature_unavailable. " +
        "Lists page with limit (1-100, default 25) and `after` = the previous `next_cursor` while has_more. " +
        "insights: Meta's Insights on demand, metric (required, comma-separated current Meta metric names; an unknown one answers 400 invalid_metric with allowed_metrics), object_id (a post PAGEID_POSTID or a video of the Page; without it the Page), period (day, week, days_28, month, lifetime, total_over_range), since / until (Unix or YYYY-MM-DD), breakdown. " +
        "video_captions (video_id): the caption tracks of a video of the Page; change them with manage_facebook_video_captions. Reads are cached briefly (`cached: true`). " +
        "live_videos (limit 1-50, broadcast_status: comma-separated, e.g. LIVE,SCHEDULED_UNPUBLISHED,VOD): the Page's live videos, newest first. live_video (video_id): one of them with its status, viewers and the encoder's stream_server and stream_key (the key is a secret: show it only to the user). Create, end or delete them with manage_facebook_page. " +
        FACEBOOK_LIVE_LIMITS +
        "lead_forms (default 50): the Page's instant forms; reading them also turns on the lead_received webhook for that Page. leads (form_id, limit 1-100): the people who filled in a form; with form_id read live from Facebook, without it the ones Upload-Post received by webhook, newest first. They are personal data: show them only to the user. " +
        FACEBOOK_LEADS_ACCESS,
      inputSchema: z.object({
        action: actionEnum(FACEBOOK_READS),
        user: z.string().describe("Upload-Post profile name with Facebook connected."),
        page_id: z.string().optional().describe("The Facebook Page id, when the profile manages several."),
        video_id: z.string().optional().describe("video_captions: id of a video of the Page. live_video: id of the live video."),
        params: paramsField("limit, after, include_hidden, metric, object_id, period, since, until, breakdown, broadcast_status, form_id."),
      }),
      outputSchema: genericResultOutputSchema,
      annotations: { title: "Read a Facebook Page", readOnlyHint: true, openWorldHint: true, destructiveHint: false },
    },
    safe(async (args) => {
      const a = args as { action: string };
      return callRoute(client, FACEBOOK_READS[a.action], mergeArgs(args as Record<string, unknown>));
    })
  );

  const facebookCaptions = server.registerTool(
    "manage_facebook_video_captions",
    {
      title: "Manage the captions of a Facebook Page video",
      description:
        "Add, choose or delete the caption tracks of a video of the profile's Facebook Page. Send `srt` (the SubRip text, UTF-8, up to 200 KB) with `locale` (e.g. en_US) to add a track (Facebook refuses a locale the video already has: delete it first), `default_locale` (a locale or 'none') to pick the one shown by default, and/or `delete_locales` with confirm: true to remove tracks. The video must belong to the Page (403 facebook_video_not_owned). Read the tracks with facebook_page_read video_captions.",
      inputSchema: z.object({
        user: z.string().describe("Upload-Post profile name with Facebook connected."),
        video_id: z.string().describe("Id of a video of the Page."),
        page_id: z.string().optional().describe("The Facebook Page id, when the profile manages several."),
        srt: z.string().max(200_000).optional().describe("Caption track to add, as SubRip (.srt) text. Needs `locale`."),
        locale: z.string().optional().describe("Locale of `srt`, e.g. en_US or es_ES."),
        default_locale: z.string().optional().describe("Locale shown by default, or 'none'."),
        delete_locales: z.array(z.string()).optional().describe("Locales to delete. Needs confirm: true."),
        confirm: apiConfirmField,
      }),
      outputSchema: genericResultOutputSchema,
      annotations: { title: "Manage Facebook video captions", readOnlyHint: false, openWorldHint: true, destructiveHint: true },
    },
    safe(async (args) => {
      const a = args as {
        user: string;
        video_id: string;
        page_id?: string;
        srt?: string;
        locale?: string;
        default_locale?: string;
        delete_locales?: string[];
        confirm?: boolean;
      };
      if (a.srt && !a.locale) throw new Error("`locale` is required with `srt`.");
      if (!a.srt && !a.default_locale && !a.delete_locales?.length) {
        throw new Error("Send `srt` + `locale`, `default_locale` or `delete_locales`.");
      }
      // The API reads this route as a form (multipart), like the file upload it takes.
      const form = new FormData();
      form.append("user", a.user);
      if (a.page_id) form.append("page_id", a.page_id);
      if (a.srt) {
        form.append("locale", a.locale as string);
        form.append("captions_file", Buffer.from(a.srt, "utf8"), { filename: "captions.srt", contentType: "application/x-subrip" });
      }
      if (a.default_locale) form.append("default_locale", a.default_locale);
      if (a.delete_locales?.length) form.append("delete_locales", JSON.stringify(a.delete_locales));
      if (a.confirm !== undefined) form.append("confirm", String(a.confirm));
      return client.request("POST", `${FB}/videos/${encodeURIComponent(a.video_id)}/captions`, { body: form });
    })
  );

  const facebookPage = server.registerTool(
    "manage_facebook_page",
    {
      title: "Facebook Page: go live and collect leads",
      description:
        "Live videos and lead forms of the Facebook Page connected to a profile (`page_id`, else the profile's Page; 400 messenger_page_unresolved when it cannot tell). Read them with facebook_page_read. " +
        "create_live_video: Upload-Post does not send video, it returns stream_server and stream_key for the user's encoder (OBS or any RTMPS encoder; the key is a secret, share it only with the user). status LIVE_NOW (public as soon as the encoder sends video), UNPUBLISHED (only the Page sees it, for a test) or SCHEDULED_UNPUBLISHED (announced for planned_start_time, 10 minutes to 7 days ahead); title, description. " +
        "update_live_video (video_id, title and/or description). end_live_video (video_id): stops it for everyone; it cannot be resumed. delete_live_video (video_id): cannot be undone. " +
        FACEBOOK_LIVE_LIMITS +
        "create_lead_form (name, privacy_policy_url https, questions, follow_up_action_url, locale): an instant form for Facebook lead ads; Facebook does not let a form be edited afterwards. New leads arrive in the lead_received webhook and in facebook_page_read leads. " +
        "leads_connect_link (redirect_url optional): the link that connects Facebook with leads access; give it to the user. " +
        FACEBOOK_LEADS_ACCESS +
        "403 facebook_live_permission: the connection lacks a permission or a role on the Page.",
      inputSchema: z.object({
        action: actionEnum(FACEBOOK_WRITES),
        user: z.string().describe("Upload-Post profile name with Facebook connected."),
        page_id: z.string().optional().describe("The Facebook Page id, when the profile manages several."),
        video_id: z.string().optional().describe("update_live_video / end_live_video / delete_live_video: id of the live video."),
        status: z
          .enum(["LIVE_NOW", "UNPUBLISHED", "SCHEDULED_UNPUBLISHED"])
          .optional()
          .describe("create_live_video (required): what happens when video arrives."),
        title: z.string().max(255).optional().describe("create_live_video / update_live_video."),
        description: z.string().max(5000).optional().describe("create_live_video / update_live_video."),
        planned_start_time: z
          .string()
          .optional()
          .describe("create_live_video with SCHEDULED_UNPUBLISHED (required): ISO 8601 date with its offset, or unix seconds."),
        name: z.string().max(200).optional().describe("create_lead_form (required): internal name of the form."),
        privacy_policy_url: z.string().optional().describe("create_lead_form (required): https link to the user's privacy policy. Ask for it; never make one up."),
        questions: z
          .array(z.enum(LEAD_QUESTIONS))
          .min(1)
          .max(10)
          .optional()
          .describe("create_lead_form: what the form asks. Default FULL_NAME and EMAIL."),
        follow_up_action_url: z.string().optional().describe("create_lead_form: link shown after the form is sent."),
        locale: z.string().optional().describe("create_lead_form: language of the form, e.g. en_US or es_ES."),
        redirect_url: z.string().optional().describe("leads_connect_link: where the user lands after connecting."),
      }),
      outputSchema: genericResultOutputSchema,
      annotations: { title: "Manage a Facebook Page", readOnlyHint: false, openWorldHint: true, destructiveHint: true },
    },
    safe(async (args) => {
      const { action, user, confirmed: _confirmed, ...rest } = args as { action: string; user: string } & Record<string, unknown>;
      const a = compact(rest);
      const extra = Object.keys(a).filter((k) => !FACEBOOK_WRITE_FIELDS[action].includes(k));
      if (extra.length) throw new Error(`${extra.join(", ")}: not a field of ${action}.`);
      if (action === "create_live_video") {
        if (!a.status) throw new Error("`status` is required: LIVE_NOW, UNPUBLISHED or SCHEDULED_UNPUBLISHED.");
        if ((a.status === "SCHEDULED_UNPUBLISHED") !== (a.planned_start_time !== undefined)) {
          throw new Error("`planned_start_time` goes with status SCHEDULED_UNPUBLISHED, which needs it.");
        }
      }
      if (action === "update_live_video" && a.title === undefined && a.description === undefined) {
        throw new Error("Send `title` and/or `description`.");
      }
      if (action === "create_lead_form" && (!a.name || !a.privacy_policy_url)) {
        throw new Error("`name` and `privacy_policy_url` are required to create a lead form.");
      }
      if (action === "delete_live_video") {
        if (!a.video_id) throw new Error("`video_id` is required for this action.");
        const query = compact({ user, page_id: a.page_id });
        return client.request("DELETE", `${LIVE}/${encodeURIComponent(String(a.video_id))}`, { query });
      }
      // The connect link names the profile `profile`; every other route, `user`.
      return callRoute(client, FACEBOOK_WRITES[action], { ...a, [action === "leads_connect_link" ? "profile" : "user"]: user });
    })
  );

  const pinterestRead = server.registerTool(
    "pinterest_api_read",
    {
      title: "Read the Pinterest API v5",
      description:
        "Pinterest's own API v5 read with the profile's Pinterest connection: `endpoint` is the path of Pinterest's reference without the leading slash (e.g. user_account/analytics, boards/{board_id}/pins, trends/keywords/US/top/growing) and `query` its own query parameters (checked against Pinterest's description: an unknown one answers 400 invalid_parameter). The answer is Pinterest's, in `data`. " +
        PINTEREST_OFFERED +
        " Reads are cached (analytics and trends 1 h, the rest 60 s; refresh: true skips it) and count toward a daily limit (429 pinterest_daily_limit_reached). 403 pinterest_reconnect_required: reconnect Pinterest. To publish, save or delete Pins use the upload tools, save_post and unpublish_post.",
      inputSchema: z.object({
        user: z.string().describe("Upload-Post profile name with Pinterest connected."),
        endpoint: z.string().describe("Pinterest API v5 path without the leading slash, e.g. 'user_account/analytics'."),
        query: z.record(z.string(), z.unknown()).optional().describe("Pinterest's query parameters, e.g. { start_date: '2026-11-01', end_date: '2026-11-24', metric_types: 'IMPRESSION,SAVE' }."),
        refresh: z.boolean().optional().describe("true: skip Upload-Post's cache."),
      }),
      outputSchema: genericResultOutputSchema,
      annotations: { title: "Read the Pinterest API v5", readOnlyHint: true, openWorldHint: true, destructiveHint: false },
    },
    safe(async (args) => {
      const a = args as { user: string; endpoint: string; query?: Record<string, unknown>; refresh?: boolean };
      const endpoint = pinterestTemplated
        ? fillPinterestEndpoint(a.endpoint, args as Record<string, unknown>)
        : pinterestEndpoint(a.endpoint);
      if (!PINTEREST_READ_PATHS.some((re) => re.test(endpoint))) {
        throw new Error(`Pinterest read '${endpoint}' is not offered here. ${PINTEREST_OFFERED}`);
      }
      return client.request("GET", `/uploadposts/pinterest/api/${endpoint}`, {
        query: { ...(a.query ?? {}), user: a.user, ...(a.refresh ? { refresh: true } : {}) },
      });
    })
  );

  const pinterestWrite = server.registerTool(
    "manage_pinterest_api",
    {
      title: "Change Pinterest boards and sections (API v5)",
      description:
        "Pinterest's own API v5 writes with the profile's Pinterest connection: create, update or delete boards and board sections. `method` POST, PATCH or DELETE; `endpoint` the Pinterest path without the leading slash; `body` Pinterest's JSON (e.g. { name, description, privacy } for a board, { name } for a section), checked against Pinterest's description (400 invalid_body). DELETE needs confirm: true and cannot be undone. " +
        "Offered: POST boards, POST boards/{board_id}/sections, PATCH boards/{board_id}, PATCH boards/{board_id}/sections/{section_id}, DELETE boards/{board_id}, DELETE boards/{board_id}/sections/{section_id}. " +
        "A write that got no answer from Pinterest returns 502 pinterest_write_outcome_unknown and is never retried: read before sending it again.",
      inputSchema: z.object({
        user: z.string().describe("Upload-Post profile name with Pinterest connected."),
        method: z.enum(["POST", "PATCH", "DELETE"]),
        endpoint: z.string().describe("Pinterest API v5 path without the leading slash, e.g. 'boards' or 'boards/123/sections'."),
        body: z.record(z.string(), z.unknown()).optional().describe("Pinterest's JSON body (POST and PATCH)."),
        confirm: apiConfirmField,
      }),
      outputSchema: genericResultOutputSchema,
      annotations: { title: "Change Pinterest boards and sections", readOnlyHint: false, openWorldHint: true, destructiveHint: true },
    },
    safe(async (args) => {
      const a = args as { user: string; method: "POST" | "PATCH" | "DELETE"; endpoint: string; body?: Record<string, unknown>; confirm?: boolean };
      const endpoint = pinterestEndpoint(a.endpoint);
      if (!(PINTEREST_WRITE_PATHS[a.method] ?? []).some((re) => re.test(endpoint))) {
        throw new Error(`Pinterest ${a.method} '${endpoint}' is not offered here. See the tool description for the writes it takes.`);
      }
      // The API reads `user` and `confirm` from the query string; the body is Pinterest's own.
      const query: Record<string, unknown> = { user: a.user };
      if (a.method === "DELETE" && a.confirm !== undefined) query.confirm = a.confirm;
      return client.request(a.method, `/uploadposts/pinterest/api/${endpoint}`, {
        query,
        ...(a.method === "DELETE" ? {} : { body: a.body ?? {} }),
      });
    })
  );

  const instagramRead = server.registerTool(
    "instagram_account_read",
    {
      title: "Read Instagram: stories, tagged posts, Reel music, other accounts, collaborations, polls, copyright",
      description:
        "Reads of the Instagram account connected to a profile. stories: its stories of the last 24 hours (id, media_type, media_product_type, media_url, thumbnail_url, permalink, timestamp, caption; cached 2 minutes). tagged: public posts where other accounts tagged it (id, caption, media_type, media_url, permalink, timestamp, username, like_count, comments_count; limit 1-50, `after` = the previous next_cursor; cached 5 minutes). For the account's own posts use get_media. " +
        "audio: music from Instagram's library to put on a Reel. audio_type music (licensed tracks, the default) or original_sound (sounds from other Reels); without `q` it returns what is trending, with `q` (song, artist or keywords, up to 100 characters) a search, with `audio_id` that one audio's details. Answers { audio_type, query, trending, cached, audio: [{ audio_id, title, display_artist, duration_in_ms, audio_type, on_platform_audio_preview_link, ig_username, is_ads_eligible }] } (cached 10 minutes). Pass the chosen `audio_id` as platformOptions.instagramAudioId in upload_video (Reels only), with optional instagramAudioVolume / instagramVideoVolume. " +
        "audio needs the `audio` capability on the Instagram account (see `capabilities` in list_users). " +
        "business_discovery (username, required): public data of another Instagram Business or Creator account: `account` { id, username, name, biography, website, profile_picture_url, followers_count, follows_count, media_count } and `items` = its recent public posts (id, caption, media_type, media_product_type, permalink, timestamp, like_count, comments_count, view_count; media_limit 0-50, default 12; `after` = the previous next_cursor). Personal and age-gated accounts return nothing. Cached 15 minutes. `account.id` is the Instagram user id platformOptions.instagramSponsorIds takes. " +
        "collaboration_invites: posts, Reels and carousels other accounts invited this account to co-author (limit 1-50, default 10; `after`); answer one with post_action platform 'instagram', action accept_collaboration or decline_collaboration and its media id. " +
        "collaborative_media: posts of other accounts this account already co-authors, with their counters (limit 1-50, default 25; `after`); `media_id` looks up one. " +
        "poll (media_id): the options and share of votes of a poll published with platformOptions.instagramPoll; `poll` is null when the post has none. prompt_responses (media_id): the comments answering a post published with platformOptions.instagramCommentPrompt (id, text, timestamp, username; limit 1-50, default 25; `after`). " +
        "copyright (media_id): Meta's copyright check of a video or Reel the account published: `status`, `matches_found` and, when found, `copyright_matches` (owner, policy to block or mute per country, matched segments); cached 5 minutes. A photo or carousel answers 400 instagram_copyright_video_only. " +
        "Lists answer `items` and `next_cursor`. Every read but stories and tagged needs the newer Instagram connection: an account connected before it answers 400 instagram_reconnect_required with a `connect_url` — ask the user to reconnect Instagram once (get_connect_link), then try again. 403 instagram_permission_missing means Instagram has not granted that permission for the account yet; 429 instagram_rate_limited means Instagram's rate limit: try later.",
      inputSchema: z.object({
        action: actionEnum(INSTAGRAM_READS),
        user: z.string().describe("Upload-Post profile name with Instagram connected. Sent as `profile`."),
        limit: numeric(z.number().int().min(1).max(50))
          .optional()
          .describe("tagged, collaboration_invites, collaborative_media, prompt_responses: items per page (1-50)."),
        after: z.string().optional().describe("tagged, business_discovery, collaboration_invites, collaborative_media, prompt_responses: next_cursor of the previous page."),
        audio_type: z
          .enum(["music", "original_sound"])
          .optional()
          .describe("audio: music (licensed tracks, default) or original_sound (sounds from other Reels)."),
        q: z.string().max(100).optional().describe("audio: song title, artist or keywords. Omit to get what is trending."),
        audio_id: z
          .string()
          .regex(/^\d+$/, "audio_id is numeric.")
          .optional()
          .describe("audio: one audio's details, by its numeric audio_id."),
        username: z
          .string()
          .regex(/^@?[A-Za-z0-9._]{1,30}$/, "username is an Instagram username (letters, numbers, . and _).")
          .optional()
          .describe("business_discovery (required): the other account's Instagram username, with or without @."),
        media_limit: numeric(z.number().int().min(0).max(50))
          .optional()
          .describe("business_discovery: how many recent posts to include, 0-50 (default 12)."),
        media_id: z
          .string()
          .regex(/^\d+$/, "media_id is the numeric Instagram media id.")
          .optional()
          .describe("poll, prompt_responses, copyright (required): the numeric Instagram media id of the post (as returned by the upload or get_media). collaborative_media: look up only this post."),
      }),
      outputSchema: genericResultOutputSchema,
      annotations: { title: "Read Instagram", readOnlyHint: true, openWorldHint: true, destructiveHint: false },
    },
    safe(async (args) => {
      const { action, user, ...rest } = args as { action: string; user: string } & Record<string, unknown>;
      for (const key of INSTAGRAM_READ_REQUIRED[action] ?? []) {
        if (rest[key] === undefined || rest[key] === "") throw new Error(`\`${key}\` is required for action '${action}'.`);
      }
      const fields: Record<string, unknown> = { profile: user };
      for (const key of INSTAGRAM_READ_FIELDS[action] ?? []) fields[key] = rest[key];
      try {
        return await callRoute(client, INSTAGRAM_READS[action], fields);
      } catch (err) {
        if (action === "business_discovery" && err instanceof Error && /invalid user id/i.test(err.message)) {
          err.message += ` Instagram only returns Business and Creator accounts: "${String(rest.username)}" is a personal or private account, or the username is misspelled. Do not retry with the same username.`;
        }
        throw err;
      }
    })
  );

  server.registerTool(
    "threads_read",
    {
      title: "Read Threads: mentions, search, profiles, locations, ghost posts, pending replies",
      description:
        "Reads of Threads with the account connected to a profile. Lists answer `items`, `next_cursor`, `previous_cursor` and `has_more`; answers are cached briefly (`cached: true`). " +
        "mentions: public posts by other profiles that tag the account. " +
        "search (q, required, up to 200 characters): public Threads posts by keyword, or by topic tag with search_mode TAG; search_type TOP|RECENT, media_type TEXT|IMAGE|VIDEO, author_username (exact). Threads counts every search that returns posts against 2,200 per account per rolling 24 h (all apps together); sensitive keywords return nothing. recent_searches: the account's recently searched keywords ({query, timestamp}). " +
        "profile (username): a public Threads profile (name, biography, follower_count, is_verified and the likes / quotes / replies / reposts / views of the last 7 days); profile_posts (username): its posts. Only public profiles with at least 1,000 followers; 1,000 lookups per account per rolling 24 h. " +
        "locations (q, or latitude + longitude): places to tag (id, name, address, city, country, latitude, longitude, postal_code), not paginated; location (location_id): one place." +
        sdkSends("threadsLocationId", " Tag a post with the id: platformOptions.threadsLocationId on upload.") +
        " " +
        "ghost_posts: the account's ghost posts (text posts Threads archives 24 hours after publishing) with ghost_post_status (ACTIVE or ARCHIVED) and ghost_post_expiration_timestamp. " +
        "geo_gating: `eligible` true when the account can limit posts to some countries" +
        sdkSends("threadsAllowlistedCountryCodes", " (platformOptions.threadsAllowlistedCountryCodes on upload)") +
        ". " +
        "pending_replies (post_id, the numeric Threads media id of a post published with reply approvals on): its replies waiting for approval; approval_status pending|ignored, reverse; not cached. Approve or ignore each with approve_comment / ignore_comment. " +
        "To reply to a post found by mentions, search or profile_posts, call create_comment with platform threads and postId = its numeric `id`. " +
        "Paging: limit (1-100, default 25; not on pending_replies) and after / before = the next_cursor / previous_cursor of a previous answer (search: after only); since / until (Unix or YYYY-MM-DD) on mentions, search, profile_posts, ghost_posts and pending_replies. " +
        "A Threads account connected before a permission was available answers 403 threads_reconnect_required with `required_permission`: ask the user to reconnect Threads once (get_connect_link), then try again.",
      inputSchema: z.object({
        action: actionEnum(THREADS_READS),
        user: z.string().describe("Upload-Post profile name with Threads connected."),
        username: z.string().optional().describe("profile, profile_posts: the exact Threads username, without @."),
        location_id: z.string().optional().describe("location: the numeric Threads location id."),
        params: paramsField(
          "q, search_type, search_mode, media_type, author_username, latitude, longitude, post_id, approval_status, reverse, limit, after, before, since, until."
        ),
      }),
      outputSchema: genericResultOutputSchema,
      annotations: { title: "Read Threads", readOnlyHint: true, openWorldHint: true, destructiveHint: false },
    },
    safe(async (args) => {
      const a = args as { action: string };
      return callRoute(client, THREADS_READS[a.action], mergeArgs(args as Record<string, unknown>));
    })
  );

  const xRead = server.registerTool(
    "x_read",
    {
      title: "Read X: mentions, search, followers, lists, trends, analytics",
      description:
        X_PAID +
        "mentions: posts that @mention the account (not only replies), newest first, each with the author's verified, verified_type (blue, business, government, none) and followers_count; filters verified_only, verified_type (comma-separated), min_followers and replies (include, exclude, only) apply to the `limit` (5-100) mentions scanned, so a page can hold fewer; page with cursor = pagination.next_cursor. " +
        "Every other action is one X read (`data`, `includes`, `meta` are X's): search_recent (query, last 7 days; start_time, end_time, since_id, until_id, sort_order), counts_recent (query, granularity minute|hour|day), liking_users / reposted_by / quote_posts (post_id; quote_posts takes exclude), bookmarks, followers, following, owned_lists, followed_lists, pinned_lists, list / list_posts / list_members / list_followers (list_id), trends (woeid, limit 1-50), trend_locations, personalized_trends, post_analytics (ids, up to 100; start_time, end_time, granularity hourly|daily|weekly|total), media_analytics (media_keys). Page with cursor = pagination.next_cursor. " +
        "liking_users, reposts_of_me (reposts of the account's posts), bookmarks, followers/following and the lists need X permissions Upload-Post asks since 2026-11-25: an X account connected before that answers 403 x_reconnect_required (with `scope`) until the user reconnects X once; mentions, search_recent, counts_recent, reposted_by, quote_posts, trends and the analytics work with the existing connection.",
      inputSchema: z.object({
        action: z.enum(["mentions", ...X_READ_KINDS]),
        user: z.string().describe("Upload-Post profile name with X connected."),
        params: paramsField("query, post_id, list_id, woeid, ids, media_keys, limit, cursor, start_time, end_time, granularity, verified_only, verified_type, min_followers, replies..."),
      }),
      outputSchema: genericResultOutputSchema,
      annotations: { title: "Read X", readOnlyHint: true, openWorldHint: true, destructiveHint: false },
    },
    safe(async (args) => {
      const a = args as { action: string };
      const fields = mergeArgs(args as Record<string, unknown>);
      if (a.action === "mentions") return callRoute(client, { method: "GET", path: "/uploadposts/x/mentions", othersText: true }, fields);
      const othersText = a.action === "quote_posts";
      return callRoute(client, { method: "GET", path: "/uploadposts/x/read/{kind}", othersText }, { ...fields, kind: a.action });
    })
  );

  const xLists = server.registerTool(
    "manage_x_lists",
    {
      title: "Manage X lists",
      description:
        "Create, update and delete the X account's lists and their members (needs X connected or reconnected on or after 2026-11-25). create (name 1-25 characters, description up to 100, private), update (list_id, name, description, private), delete (list_id, confirm: true; cannot be undone), add_member / remove_member (list_id, user_id = numeric X user id). Read lists with x_read owned_lists and list_members. Needs the X list.write permission (403 x_reconnect_required for accounts connected before it: reconnect X). Each call counts toward the daily X write limit shared with replies, edits, reposts and likes (429 x_daily_write_limit); 502 x_write_outcome_unknown means X did not answer: check before retrying.",
      inputSchema: z.object({
        action: z.enum(["create", "update", "delete", "add_member", "remove_member"]),
        user: z.string().describe("Upload-Post profile name with X connected."),
        list_id: z.string().optional().describe("Every action but create."),
        name: z.string().max(25).optional(),
        description: z.string().max(100).optional(),
        private: z.boolean().optional(),
        user_id: z.string().optional().describe("add_member / remove_member: numeric X user id."),
        confirm: apiConfirmField,
      }),
      outputSchema: genericResultOutputSchema,
      annotations: { title: "Manage X lists", readOnlyHint: false, openWorldHint: true, destructiveHint: true },
    },
    safe(async (args) => callRoute(client, { method: "POST", path: "/uploadposts/x/lists" }, args as Record<string, unknown>))
  );

  const instagramMessaging = server.registerTool(
    "manage_instagram_messaging_profile",
    {
      title: "Instagram ice breakers and persistent menu",
      description:
        "The ice breakers (questions offered when someone opens a chat with the Instagram account for the first time) and the persistent menu of its inbox. Only accounts connected with Instagram Login; one connected through a Facebook Page answers 400 instagram_connection_unsupported. " +
        "get (fields: ice_breakers and/or persistent_menu, default both). set: each field sent replaces what Instagram had for it, the other stays; ice_breakers = up to 4 { question, payload } (the default locale) or [{ locale, call_to_actions: [{ question, payload }] }] with a `default` entry; persistent_menu = [{ locale (default 'default'), call_to_actions: [{ type: 'postback', title, payload } | { type: 'web_url', title, url }] }] with one `default` entry (Meta recommends at most 5 items). delete (fields, confirm: true). Tapping an ice breaker or a postback item arrives as a dm_received webhook with its payload.",
      inputSchema: z.object({
        action: z.enum(["get", "set", "delete"]),
        user: z.string().describe("Upload-Post profile name with Instagram connected."),
        fields: z.array(z.enum(["ice_breakers", "persistent_menu"])).optional().describe("get / delete: which ones."),
        ice_breakers: z.array(z.record(z.string(), z.unknown())).optional().describe("set: see the description."),
        persistent_menu: z.array(z.record(z.string(), z.unknown())).optional().describe("set: see the description."),
        confirm: apiConfirmField,
      }),
      outputSchema: genericResultOutputSchema,
      annotations: { title: "Instagram ice breakers and persistent menu", readOnlyHint: false, openWorldHint: true, destructiveHint: true },
    },
    safe(async (args) => {
      const { action, ...rest } = args as { action: string; fields?: string[] } & Record<string, unknown>;
      const path = "/uploadposts/dms/instagram/profile";
      if (action === "get") return callRoute(client, { method: "GET", path }, rest);
      if (action === "delete") {
        if (!rest.fields || !(rest.fields as string[]).length) throw new Error("`fields` is required to delete.");
        return client.request("DELETE", path, { body: rest });
      }
      if (rest.ice_breakers === undefined && rest.persistent_menu === undefined) throw new Error("Send ice_breakers and/or persistent_menu.");
      return client.request("POST", path, { body: rest });
    })
  );

  return {
    tools: [facebookRead, facebookCaptions, facebookPage, pinterestRead, pinterestWrite, instagramRead, xRead, xLists, instagramMessaging],
    applyClientProfile(ctx) {
      if (!isChatGpt(ctx)) return;
      pinterestTemplated = true;
      pinterestRead.update({ description: PINTEREST_READ_DESCRIPTION_CHATGPT, paramsSchema: z.object(pinterestReadShapeChatGpt()) });
    },
  };
}
