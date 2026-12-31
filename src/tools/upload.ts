import { z } from "zod";
import { ignoredPlatformOptions, restOnlyFields, withIgnoredOptionsWarning, withSdkKeys } from "../sdk-options.js";
import { createHash, randomUUID } from "node:crypto";
import { writeFile, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { McpServer } from "@modelcontextprotocol/server";
import { isChatGpt, localFileGuidance, showsMcpAppsViews, type SessionContext } from "../client_profile.js";
import type { UploadPostMcpClient } from "../client.js";
import { safeUpload } from "../connect.js";
import { chatGptFileSchema, chatGptFileUrl, readChatGptFile, runsLater, stageChatGptFile, stageChatGptImage, withoutDownloadUrls, type ChatGptFile } from "./chatgpt_files.js";
import { isSrtOrVtt, toSrt, toVtt } from "../subtitles.js";
import { normalizeTargetingOptions } from "../targeting.js";
import { registerOwnFile, releaseOwnFile, resolveFirstCommentMedia } from "../hosted_guard.js";
import {
  PhotoPlatform,
  REDDIT_UNAVAILABLE,
  TextPlatform,
  VideoPlatform,
  genericResultOutputSchema,
  numeric,
  schedulingFields,
} from "../schemas.js";

/** One TikTok draft idea for every account type (inbox and Business is_draft). */
const TIKTOK_DRAFT_DESCRIPTION =
  "Send to TikTok drafts/inbox. Same flag for every TikTok account; do not pick a different field for Business.";

/**
 * Max decoded size accepted for inline (base64) video bytes, in MB.
 * Caps memory use of the MCP process; override with UPLOAD_POST_MAX_INLINE_MB.
 * Big videos should still be passed as a public URL, not inlined.
 */
// Upload-Post may strip links from X text (caption, title and first comment);
// get_status reports it in `warnings`. Kept plain: no URLs or paid add-ons in
// tool metadata.
const FIRST_COMMENT_DESCRIPTION =
  "Comment auto-posted under the post right after publishing. Supported on every platform that has comments, TikTok included. Use `platformOptions.<platform>FirstComment` to override it for one platform. " +
  "X: links can be removed from X posts and first comments, depending on the account, so a 'link in the first comment' may go out without the URL; check `warnings` in get_status after publishing.";

// The API never uses the generic description on TikTok.
const GENERIC_DESCRIPTION =
  "Description for the platforms that take one, unless a per-platform override is set. TikTok ignores it: set `platformOptions.tiktokDescription` for the TikTok description; the TikTok title comes from `platformOptions.tiktokTitle`, or `title`.";

const MAX_INLINE_MB = Number(process.env.UPLOAD_POST_MAX_INLINE_MB ?? 100);

/** Keys shared by video, photo and text posts. */
const commonPlatformOptionFields = {
  replyToId: z
    .string()
    .optional()
    .describe(
      "Publish as a reply to an existing post (X: tweet ID; Bluesky: post URL or AT-URI). On X's Pay-Per-Use tier a reply to an author the account has not engaged with is rejected with 403."
    ),
  xReplyToId: z
    .string()
    .optional()
    .describe("Alias of replyToId, scoped to X: the tweet ID to reply to."),
  facebookPageId: z.string().optional().describe("Facebook Page ID to publish to (see get_facebook_pages)."),
  linkedinPageId: z
    .string()
    .optional()
    .describe("Alias of targetLinkedinPageId: LinkedIn organization/page ID to publish to."),
  targetLinkedinPageId: z
    .string()
    .optional()
    .describe("LinkedIn organization/page ID to publish to (see get_linkedin_pages)."),
  linkedinVisibility: z
    .enum(["PUBLIC", "CONNECTIONS", "LOGGED_IN", "CONTAINER"])
    .optional()
    .describe("LinkedIn post visibility."),
  googleBusinessLocationId: z
    .string()
    .optional()
    .describe(
      "Google Business location ID (see get_google_business_locations). Selected on the profile before publishing."
    ),
  gbpPostType: z
    .enum(["MEDIA", "PHOTO", "GALLERY"])
    .optional()
    .describe(
      "Publish into the Google Business location's photo gallery instead of creating a Local Post. Omitting it keeps the Local Post behaviour."
    ),
  gbpMediaCategory: z
    .enum([
      "COVER",
      "PROFILE",
      "LOGO",
      "EXTERIOR",
      "INTERIOR",
      "PRODUCT",
      "AT_WORK",
      "FOOD_AND_DRINK",
      "MENU",
      "COMMON_AREA",
      "ROOMS",
      "TEAMS",
      "ADDITIONAL",
    ])
    .optional()
    .describe("Google Business gallery category for the uploaded photo. Only used with gbpPostType. Defaults to ADDITIONAL."),
  xReplySettings: z
    .enum(["everyone", "following", "mentionedUsers", "subscribers", "verified"])
    .optional()
    .describe("Who can reply on X."),
  xCommunityId: z.string().optional().describe("X community ID to post into."),
  xLongTextAsPost: z.boolean().optional().describe("Post long X text as a single post instead of a thread."),
  threadsLongTextAsPost: z.boolean().optional().describe("Post long Threads text as a single post instead of a thread."),
  threadsTopicTag: z.string().optional().describe("Threads topic tag."),
  brandContentToggle: z.boolean().optional().describe("TikTok branded content disclosure."),
  brandOrganicToggle: z.boolean().optional().describe("TikTok brand organic disclosure."),
  // NOTE: uploads go through the `upload-post` npm SDK, which appends form
  // fields from a fixed allowlist. `tiktok_first_comment` has to be added there
  // before this reaches the API; the generic `firstComment` already does.
  tiktokFirstComment: z
    .string()
    .optional()
    .describe(
      "First comment posted under the TikTok post, overriding the shared `firstComment` for TikTok only. Requires the 'comments' capability on the profile's TikTok account (see the `capabilities` array in list_users)."
    ),
};

// The location tag is identical on video and photo posts: TikTok wants the id
// and the name together, or neither.
const tiktokLocationFields = {
  tiktokLocationId: z
    .string()
    .optional()
    .describe(
      "Location to tag — pass a `location_id` from tiktok_location_search. Must be sent together with tiktokLocationName. Needs the `location` capability (see tiktokMusicId)."
    ),
  tiktokLocationName: z
    .string()
    .optional()
    .describe(
      "Name of the tagged location, from tiktok_location_search. TikTok requires it whenever tiktokLocationId is set."
    ),
};

const INSTAGRAM_RECONNECT_NOTE =
  "Needs the newer Instagram connection: an Instagram account connected before it fails with 400 instagram_reconnect_required and a `connect_url`, checked before anything is uploaded — ask the user to reconnect Instagram once (get_connect_link), then publish again.";

// Poll, comment prompt and the Paid partnership label are identical on video
// and photo posts. Each one is refused by older Instagram connections.
const instagramPostExtrasFields = {
  instagramPoll: z
    .array(z.string().min(1).max(25))
    .min(2)
    .max(4)
    .optional()
    .describe(
      "A poll on the Instagram post: 2-4 options, 1-25 characters each, e.g. ['Yes', 'No']. The caption is the question, so the post needs a non-empty caption. Feed photos, carousels and Reels; not Stories. One add-on per post: not together with instagramCommentPrompt. Read the votes later with instagram_account_read action 'poll'. " +
        INSTAGRAM_RECONNECT_NOTE
    ),
  instagramPollExtended: z
    .boolean()
    .optional()
    .describe("true keeps the instagramPoll open longer than Instagram's default of 3 days. Only together with instagramPoll."),
  instagramCommentPrompt: z
    .boolean()
    .optional()
    .describe(
      "true turns the caption into a prompt that people answer in the comments. Needs a non-empty caption. Feed photos, carousels and Reels; not Stories. One add-on per post: not together with instagramPoll. Read the answers later with instagram_account_read action 'prompt_responses'. " +
        INSTAGRAM_RECONNECT_NOTE
    ),
  instagramPaidPartnership: z
    .boolean()
    .optional()
    .describe(
      "true adds Instagram's 'Paid partnership' label to the post. instagramSponsorIds turns it on too (do not send false with it). " +
        INSTAGRAM_RECONNECT_NOTE
    ),
  instagramSponsorIds: z
    .array(z.string().regex(/^\d+$/, "instagramSponsorIds are numeric Instagram user ids."))
    .min(1)
    .max(2)
    .optional()
    .describe(
      "Up to 2 brands of the 'Paid partnership' label, as numeric Instagram user ids (instagram_account_read action 'business_discovery' with the brand's username returns its id); sending them turns the label on. " +
        INSTAGRAM_RECONNECT_NOTE
    ),
};

const VideoPlatformOptions = z
  .object({
    ...commonPlatformOptionFields,
    // TikTok
    tiktokPrivacyLevel: z
      .string()
      .optional()
      .describe(
        "TikTok privacy value: PUBLIC_TO_EVERYONE, MUTUAL_FOLLOW_FRIENDS, FOLLOWER_OF_CREATOR, SELF_ONLY. TikTok decides per account which of these are available (a private account has no PUBLIC_TO_EVERYONE); asking for another one fails with error_code tiktok_privacy_unavailable listing the allowed ones. Omit it to keep the account's own default."
      ),
    tiktokDisableDuet: z.boolean().optional().describe("Disable duets on TikTok."),
    tiktokDisableComment: z.boolean().optional().describe("Disable comments on TikTok."),
    tiktokDisableStitch: z.boolean().optional().describe("Disable stitch on TikTok."),
    tiktokCoverTimestamp: numeric(z.number()).optional().describe("Cover frame timestamp in ms."),
    tiktokIsAigc: z.boolean().optional().describe("TikTok AI-generated content flag."),
    tiktokPostMode: z
      .enum(["DIRECT_POST", "MEDIA_UPLOAD"])
      .optional()
      .describe(
        `${TIKTOK_DRAFT_DESCRIPTION} MEDIA_UPLOAD (or tiktokUploadToDraft=true) sends the video to drafts/inbox. DIRECT_POST publishes now.`
      ),
    // Capability-gated TikTok keys. The TikTok account object returned by
    // list_users carries a `capabilities` array (music, location, cover_image,
    // cover_timestamp, draft, photo_privacy, video_privacy, inbox_fallback,
    // profile_analytics). When the connection lacks the capability the
    // field is ignored, the post still publishes and the response includes a
    // per-field warning; reconnecting the TikTok account enables it.
    tiktokMusicId: z
      .string()
      .optional()
      .describe(
        "Commercial Music Library track to add to the video — pass a track `id` from tiktok_music_trending (the `id` field, not `commercial_music_id`). Available on connections that declare the `music` capability (see `capabilities` on the TikTok account in list_users); otherwise the field is ignored, the post still publishes and the response includes a per-field warning — reconnect the TikTok account to enable it."
      ),
    tiktokMusicVolume: numeric(z.number().int().min(0).max(100))
      .optional()
      .describe("Volume of the added music track, 0-100. Defaults to 50 when music is set."),
    tiktokMusicStart: numeric(z.number().int().min(0))
      .optional()
      .describe("Start offset of the music track, in milliseconds."),
    tiktokMusicEnd: numeric(z.number().int().min(0))
      .optional()
      .describe("End offset of the music track, in milliseconds."),
    tiktokOriginalSoundVolume: numeric(z.number().int().min(0).max(100))
      .optional()
      .describe(
        "Volume of the video's own audio when music is added, 0-100. Defaults to 50 so the original audio is not muted."
      ),
    ...tiktokLocationFields,
    tiktokCoverImageUrl: z
      .string()
      .optional()
      .describe(
        "Custom cover image URL. Takes priority over tiktokCoverTimestamp. Needs the `cover_image` capability (see tiktokMusicId)."
      ),
    tiktokIsAiGenerated: z
      .boolean()
      .optional()
      .describe("Disclose the video as AI-generated content."),
    tiktokUploadToDraft: z
      .boolean()
      .optional()
      .describe(`${TIKTOK_DRAFT_DESCRIPTION} Set true, or tiktokPostMode=MEDIA_UPLOAD.`),
    // Instagram
    instagramMediaType: z
      .enum(["REELS", "STORIES"])
      .optional()
      .describe("Instagram video placement. Use REELS for Reels, STORIES for Stories. A Story longer than 60 seconds is trimmed to its first 60 seconds: tell the user before publishing."),
    instagramShareToFeed: z.boolean().optional().describe("Also show the Reel in the feed."),
    instagramCoverUrl: z.string().optional().describe("Custom cover image URL for the Reel."),
    instagramThumbOffset: z.string().optional().describe("Frame offset for the auto-generated thumbnail."),
    instagramCollaborators: z.string().optional().describe("Comma-separated collaborator usernames."),
    instagramUserTags: z.string().optional().describe("Comma-separated user tags."),
    instagramLocationId: z.string().optional().describe("Instagram location ID."),
    instagramAudioName: z
      .string()
      .optional()
      .describe(
        "Renames the video's OWN sound as it shows on the Reel (e.g. 'Original audio by brand'). It adds no music: to add a track from Instagram's library use instagramAudioId."
      ),
    // Music from Instagram's library. Reels only, and only on connections
    // whose Instagram account lists `audio` in `capabilities` (list_users).
    instagramAudioId: z
      .string()
      .regex(/^\d+$/, "instagramAudioId is the numeric audio_id returned by instagram_account_read action 'audio'.")
      .optional()
      .describe(
        "Music from Instagram's library to add to the Reel — pass the numeric `audio_id` of a result of instagram_account_read with action 'audio' (trending tracks, a search by song or artist, or original sounds). Reels only (instagramMediaType REELS, the default for videos); on a Story Instagram's part fails with instagram_audio_reels_only. Needs the `audio` capability on the Instagram account (see `capabilities` in list_users): an account connected before the current Instagram connection lacks it and Instagram's part of the upload fails with 400 instagram_reconnect_required and a `connect_url` — ask the user to reconnect Instagram once (get_connect_link), then publish again."
      ),
    instagramAudioVolume: numeric(z.number().int().min(1).max(100))
      .optional()
      .describe("Volume of the instagramAudioId track, 1-100 (Instagram's default: 100). Only with instagramAudioId."),
    instagramVideoVolume: numeric(z.number().int().min(1).max(100))
      .optional()
      .describe(
        "Volume of the video's own sound while the instagramAudioId track plays, 1-100 (Instagram's default: 100). Lower it to let the music lead. Only with instagramAudioId."
      ),
    instagramShareMode: z
      .enum(["TRIAL_REELS_SHARE_TO_FOLLOWERS_IF_LIKED", "TRIAL_REELS_DONT_SHARE_TO_FOLLOWERS"])
      .optional()
      .describe(
        "Publish the Reel as a Trial Reel, shown to non-followers first. TRIAL_REELS_SHARE_TO_FOLLOWERS_IF_LIKED shares it with followers if it performs well; TRIAL_REELS_DONT_SHARE_TO_FOLLOWERS never does. Instagram only offers trial Reels to some accounts."
      ),
    instagramIsAiGenerated: z
      .boolean()
      .optional()
      .describe(
        "Label the Instagram post as AI-generated. Sent as the generic is_ai_generated, which other platforms in the same post read too (it is the same media)."
      ),
    ...instagramPostExtrasFields,
    // YouTube
    youtubePrivacyStatus: z
      .enum(["public", "private", "unlisted"])
      .optional()
      .describe("YouTube visibility for the uploaded video."),
    youtubePlaylistId: z
      .union([z.string(), z.array(z.string())])
      .optional()
      .describe("One YouTube playlist ID, or an array of playlist IDs, to add the uploaded video to."),
    youtubeThumbnailUrl: z.string().optional().describe("Custom thumbnail image URL for the YouTube video."),
    youtubeTags: z
      .union([z.string(), z.array(z.string())])
      .optional()
      .describe("YouTube video tags, as an array or comma-separated string."),
    youtubeCategoryId: z.string().optional().describe("YouTube category ID, e.g. '22' for People & Blogs."),
    youtubeEmbeddable: z.boolean().optional().describe("Allow embedding the video on other sites."),
    youtubeLicense: z.enum(["youtube", "creativeCommon"]).optional().describe("YouTube video license."),
    youtubePublicStatsViewable: z.boolean().optional().describe("Show public view stats on the video."),
    youtubeSelfDeclaredMadeForKids: z.boolean().optional().describe("YouTube made-for-kids flag (COPPA)."),
    youtubeContainsSyntheticMedia: z.boolean().optional().describe("YouTube AI/synthetic content disclosure."),
    youtubeDefaultLanguage: z.string().optional().describe("BCP-47 language of title/description."),
    youtubeDefaultAudioLanguage: z.string().optional().describe("BCP-47 language of the audio."),
    youtubeAllowedCountries: z.string().optional().describe("Comma-separated allowed country codes."),
    youtubeBlockedCountries: z.string().optional().describe("Comma-separated blocked country codes."),
    youtubeHasPaidProductPlacement: z.boolean().optional().describe("Paid product placement flag."),
    youtubeRecordingDate: z.string().optional().describe("Recording date, ISO 8601."),
    youtubePublishAt: z
      .string()
      .optional()
      .describe(
        "Native YouTube scheduling: ISO 8601 UTC date-time at which YouTube makes the video public (shows as Scheduled in YouTube Studio). The video is uploaded now as private. Different from scheduledDate, which delays the whole upload."
      ),
    youtubeNotifySubscribers: z
      .boolean()
      .optional()
      .describe("false stops YouTube from notifying subscribers about the new video. Defaults to true."),
    youtubeSubtitles: z
      .array(
        z.object({
          language: z.string().describe("BCP-47 language code, e.g. 'en', 'es'."),
          name: z.string().optional().describe("Display name of the subtitle track."),
          url: z.string().optional().describe("URL of the subtitle file (SRT, VTT, SBV, SUB, ASS, SSA, TTML)."),
        })
      )
      .optional()
      .describe("Subtitle/caption tracks to attach to the YouTube video."),
    // Facebook
    facebookMediaType: z.enum(["REELS", "STORIES", "VIDEO"]).optional().describe("Facebook video placement."),
    facebookVideoState: z.enum(["PUBLISHED", "DRAFT"]).optional().describe("Facebook video state."),
    facebookIsAiGenerated: z
      .boolean()
      .optional()
      .describe(
        "Label the Facebook Reel or video Story as AI-generated. Facebook has no such label for regular Page videos: it is ignored with facebookMediaType VIDEO, and when a Reel longer than 90 s is published as a Page video."
      ),
    thumbnailUrl: z
      .string()
      .optional()
      .describe("Thumbnail URL for normal Facebook page videos (facebookMediaType VIDEO)."),
    // Pinterest
    pinterestBoardId: z.string().optional().describe("Pinterest board ID to publish to (see get_pinterest_boards)."),
    pinterestLink: z.string().optional().describe("Destination link for the pin."),
    pinterestCoverImageUrl: z.string().optional().describe("Cover image URL for the video pin."),
    pinterestCoverImageKeyFrameTime: numeric(z.number()).optional().describe("Key frame time in ms for the cover."),
    // X
    xTaggedUserIds: z.union([z.string(), z.array(z.string())]).optional().describe("X user IDs to tag in the media."),
    xPlaceId: z.string().optional().describe("X location place ID."),
  })
  .passthrough()
  .describe(
    "Flat platform-specific override object with camelCase keys. Per-platform text overrides (youtubeTitle, tiktokTitle, youtubeDescription, instagramFirstComment, …) are also accepted. Unsupported keys are not sent; the result then lists them in `ignored_platform_options`."
  );

const PhotoPlatformOptions = z
  .object({
    ...commonPlatformOptionFields,
    tiktokAutoAddMusic: z.boolean().optional().describe("Auto add music to TikTok photo posts."),
    tiktokDisableComment: z.boolean().optional().describe("Disable comments on TikTok."),
    tiktokPrivacyLevel: z
      .string()
      .optional()
      .describe(
        "TikTok privacy value: PUBLIC_TO_EVERYONE, MUTUAL_FOLLOW_FRIENDS, FOLLOWER_OF_CREATOR, SELF_ONLY. TikTok requires one on photo posts (defaults to PUBLIC_TO_EVERYONE) and decides per account which values are available."
      ),
    tiktokPhotoCoverIndex: numeric(z.number().int().min(0))
      .optional()
      .describe("Index of the cover photo, 0-based. Sent as `photo_cover_index`; picks the cover of a TikTok photo post."),
    tiktokPostMode: z
      .enum(["DIRECT_POST", "MEDIA_UPLOAD"])
      .optional()
      .describe(
        `${TIKTOK_DRAFT_DESCRIPTION} MEDIA_UPLOAD (or tiktokUploadToDraft=true) sends the post to drafts/inbox. DIRECT_POST publishes now.`
      ),
    tiktokUploadToDraft: z
      .boolean()
      .optional()
      .describe(`${TIKTOK_DRAFT_DESCRIPTION} Set true, or tiktokPostMode=MEDIA_UPLOAD.`),
    // TikTok photo posts accept the music track id, the location pair, the AI
    // disclosure and the same draft flag as video. They do NOT accept the
    // volume/trim or custom cover fields — those are video-only.
    tiktokMusicId: z
      .string()
      .optional()
      .describe(
        "Commercial Music Library track to add to the photo post — pass a track `id` from tiktok_music_trending or tiktok_music_search (the `id` field, not `commercial_music_id`). TikTok's photo posts take the id alone: there is no volume or trim. Available on connections that declare the `music` capability (see `capabilities` on the TikTok account in list_users); otherwise the field is ignored, the post still publishes and the response includes a per-field warning."
      ),
    ...tiktokLocationFields,
    tiktokIsAiGenerated: z
      .boolean()
      .optional()
      .describe("Disclose the photo post as AI-generated content."),
    instagramMediaType: z
      .enum(["IMAGE", "STORIES"])
      .optional()
      .describe("Instagram photo placement. Use IMAGE for feed, STORIES for Stories. A Story takes one photo: for several, make one call per photo."),
    instagramCollaborators: z.string().optional().describe("Comma-separated collaborator usernames."),
    instagramUserTags: z.string().optional().describe("Comma-separated user tags."),
    instagramLocationId: z.string().optional().describe("Instagram location ID."),
    instagramIsAiGenerated: z
      .boolean()
      .optional()
      .describe(
        "Label the Instagram post as AI-generated. Sent as the generic is_ai_generated, which other platforms in the same post read too (it is the same media)."
      ),
    ...instagramPostExtrasFields,
    facebookMediaType: z
      .enum(["POSTS", "STORIES"])
      .optional()
      .describe("Facebook photo placement: POSTS (feed, default) or STORIES for a Page photo story."),
    pinterestBoardId: z.string().optional().describe("Pinterest board ID to publish to (see get_pinterest_boards)."),
    pinterestLink: z.string().optional().describe("Destination link for the pin."),
    pinterestAltText: z.string().optional().describe("Pinterest-specific alt text."),
    blueskyGallery: z
      .boolean()
      .optional()
      .describe("Bluesky: publish more than 4 images (up to 10) as one gallery post. Without it Bluesky keeps the first 4."),
    xTaggedUserIds: z.union([z.string(), z.array(z.string())]).optional().describe("X user IDs to tag in the media."),
    xPlaceId: z.string().optional().describe("X location place ID."),
    xThreadImageLayout: z
      .string()
      .optional()
      .describe("Images per X thread post, e.g. '4,4' or '2,3,1'. Total must equal image count."),
    threadsThreadMediaLayout: z
      .string()
      .optional()
      .describe("Media items per Threads post, e.g. '5,5'. Total must equal file count."),
    redditSubreddit: z.string().optional().describe("Reddit only."),
    redditFlairId: z.string().optional().describe("Reddit only."),
  })
  .passthrough()
  .describe(
    "Flat platform-specific override object with camelCase keys. Per-platform text overrides (instagramTitle, xFirstComment, …) are also accepted. Unsupported keys are not sent; the result then lists them in `ignored_platform_options`."
  );

const TextPlatformOptions = z
  .object({
    ...commonPlatformOptionFields,
    facebookLinkUrl: z.string().optional().describe("Link preview URL on Facebook."),
    linkedinLinkUrl: z.string().optional().describe("Link preview URL on LinkedIn."),
    blueskyLinkUrl: z.string().optional().describe("External embed link preview URL on Bluesky."),
    xPostUrl: z.string().optional().describe("URL to attach to the X post."),
    xQuoteTweetId: z
      .string()
      .optional()
      .describe("Tweet ID to quote. X only accepts a post of the connected account itself or one that mentions it, and refuses any other: to share somebody else's post, put its URL in the text."),
    xPollOptions: z
      .union([z.string(), z.array(z.string())])
      .optional()
      .describe("X poll options (2-4)."),
    xPollDuration: numeric(z.number().int()).optional().describe("X poll duration in minutes (5-10080)."),
    xPollReplySettings: z
      .enum(["everyone", "following", "mentionedUsers", "subscribers", "verified"])
      .optional()
      .describe("Who can reply to the X poll."),
    xCardUri: z.string().optional().describe("Card URI for Twitter Cards."),
    redditSubreddit: z.string().optional().describe("Reddit only."),
    redditFlairId: z.string().optional().describe("Reddit only."),
    redditLinkUrl: z.string().optional().describe("Reddit only."),
  })
  .passthrough()
  .describe(
    "Flat platform-specific override object with camelCase keys. Per-platform text overrides (xTitle, linkedinTitle, …) are also accepted. Unsupported keys are not sent; the result then lists them in `ignored_platform_options`."
  );

function truthyFlag(value: unknown): boolean {
  return value === true || value === "true" || value === 1 || value === "1";
}

/**
 * Normalize option names the SDK does not know and resolve routing that is
 * profile state rather than an upload field:
 * - `linkedinPageId` is an MCP-level alias of the SDK's `targetLinkedinPageId`.
 * - `googleBusinessLocationId` is an alias of the SDK's `gbpLocationId`, which
 *   the API reads from the upload form. There is no persistent location
 *   selection: /uploadposts/google-business/locations/select does not exist.
 * - TikTok draft is one idea: `tiktokPostMode=MEDIA_UPLOAD` and
 *   `tiktokUploadToDraft=true` (plus API names `post_mode` /
 *   `tiktok_upload_to_draft`) all map to the same SDK kwargs.
 */
/** JSON with object keys sorted, so equal arguments always serialize the same. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj).filter((k) => obj[k] !== undefined).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

const IDEMPOTENCY_WINDOW_MS = 10 * 60 * 1000;

/** Clock used for the idempotency window; replaceable in tests. */
export const idempotencyClock = { now: (): number => Date.now() };

/**
 * Idempotency-Key of an upload: a hash of the tool, its arguments and a fixed
 * 10-minute time window. A call repeated right after a timeout (the client
 * gave up, the upload went through) gets the first upload back instead of
 * publishing it twice, while the same call made deliberately later publishes
 * again. A repeat that crosses a window boundary is not deduplicated. The API
 * keeps keys per account, so the credential is not part of the hash.
 */
function uploadIdempotencyKey(tool: string, args: unknown): string {
  const window = Math.floor(idempotencyClock.now() / IDEMPOTENCY_WINDOW_MS);
  return `mcp-${tool}-${createHash("sha256").update(canonicalJson([window, withoutDownloadUrls(args)])).digest("hex")}`;
}

const REPEATED_CALL_NOTE =
  "An identical call repeated in the following minutes (same arguments, e.g. after a timeout) returns the earlier result, marked `idempotent_replay: true`, instead of publishing again. To retry the platforms of an upload that failed, use retry_post.";

/**
 * Uploads run in the background unless the caller asks otherwise: the API
 * waits for every platform when `async_upload` is not sent (up to about a
 * minute), which reads as a hung tool call to chat clients.
 */
export function asyncUploadDefault(value: unknown): boolean {
  return typeof value === "boolean" ? value : true;
}

async function resolvePlatformRouting(
  client: UploadPostMcpClient,
  options: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const opts = { ...options };
  if (opts.linkedinPageId && !opts.targetLinkedinPageId) {
    opts.targetLinkedinPageId = opts.linkedinPageId;
  }
  delete opts.linkedinPageId;

  const locationId = opts.googleBusinessLocationId;
  delete opts.googleBusinessLocationId;
  if (locationId && !opts.gbpLocationId) {
    opts.gbpLocationId = String(locationId);
  }

  // One TikTok draft idea: SDK kwargs tiktokPostMode / tiktokUploadToDraft, plus
  // the API names post_mode / tiktok_upload_to_draft. Either one sets both so
  // inbox (MEDIA_UPLOAD) and Business is_draft use the same flag.
  const postMode = opts.tiktokPostMode ?? opts.post_mode;
  const rawDraft = opts.tiktokUploadToDraft ?? opts.tiktok_upload_to_draft;
  if (typeof postMode === "string" && !opts.tiktokPostMode) {
    opts.tiktokPostMode = postMode;
  }
  if (rawDraft !== undefined && opts.tiktokUploadToDraft === undefined) {
    opts.tiktokUploadToDraft = truthyFlag(rawDraft);
  }
  if (opts.tiktokPostMode === "MEDIA_UPLOAD" || truthyFlag(opts.tiktokUploadToDraft)) {
    opts.tiktokPostMode = "MEDIA_UPLOAD";
    opts.tiktokUploadToDraft = true;
  }
  delete opts.post_mode;
  delete opts.tiktok_upload_to_draft;

  // facebookTargeting { countries: [...] } -> Graph's { geo_locations: { countries } }.
  normalizeTargetingOptions(opts);

  return opts;
}

/** Strip a leading `data:<mime>;base64,` prefix if present. */
function stripDataUri(input: string): string {
  const match = /^data:[^;,]*;base64,/i.exec(input);
  return match ? input.slice(match[0].length) : input;
}

function looksLikeHostedAttachmentPath(input: string): boolean {
  const value = input.trim().toLowerCase();
  return (
    value.startsWith("/mnt/data/") ||
    value.includes("/mnt/data/") ||
    value.startsWith("sandbox:/") ||
    value.startsWith("attachment:") ||
    value.startsWith("openai-file:")
  );
}

/** Same test the SDK applies: anything else it opens as a local file. */
function isHttpUrl(value: string): boolean {
  const lower = value.toLowerCase();
  return lower.startsWith("http://") || lower.startsWith("https://");
}

/**
 * The SDK reads any media reference that is not an http(s) URL from the local
 * filesystem. On the hosted (multi-tenant) server that disk is the server's,
 * so such references are refused there before the SDK can open them. Covers
 * the main media argument and the option fields known to be files, with a
 * message that says what to do instead. It is not the only line of defence:
 * every SDK call of the hosted server also goes through `guardSdk`
 * (hosted_guard.ts), which refuses any argument naming a file of this machine,
 * whatever the field is called.
 */
export function assertNoServerPaths(
  client: Pick<UploadPostMcpClient, "allowLocalFiles">,
  media: Record<string, unknown>,
  options: Record<string, unknown> = {}
): void {
  if (client.allowLocalFiles) return;
  const refs: Array<[string, unknown]> = [
    ...Object.entries(media),
    ["instagramCoverUrl", options.instagramCoverUrl],
    ["firstCommentMedia", options.firstCommentMedia],
    // Newer SDKs also read these from disk when they are not http(s) URLs.
    ["linkedinSubtitles", options.linkedinSubtitles],
    ["linkedin_subtitles", options.linkedin_subtitles],
    ["xArticleCoverMedia", options.xArticleCoverMedia],
    ["x_article_cover_media", options.x_article_cover_media],
  ];
  if (Array.isArray(options.youtubeSubtitles)) {
    for (const sub of options.youtubeSubtitles as Array<Record<string, unknown> | null>) {
      if (sub && typeof sub === "object") refs.push(["youtubeSubtitles.file", sub.file]);
    }
  }
  for (const [field, value] of refs) {
    for (const item of Array.isArray(value) ? value : [value]) {
      if (item === undefined || item === null || item === "") continue;
      if (typeof item === "string" && isHttpUrl(item)) continue;
      if (typeof item !== "string" && field !== "youtubeSubtitles.file") continue;
      const studioHint =
        field === "documentPathOrUrl"
          ? 'To publish a PDF from the user\'s device, stage it first (create_media_upload with mediaType "document", or open_upload_studio with mediaType "document" in ChatGPT — the Studio accepts PDFs and stages them for upload_document) and pass the returned media_url.'
          : "To publish a file from the user's device, stage it first (create_media_upload, or open_upload_studio in ChatGPT) and pass the returned media_url.";
      throw new Error(
        `\`${field}\` must be a public http(s) URL. This hosted server cannot read file paths. ${studioHint}`
      );
    }
  }
}

/**
 * Decode inline base64 video bytes to a uniquely-named temp file and return its
 * path. Throws before allocating the full buffer is impossible, so we decode
 * then enforce the size cap. Caller is responsible for unlinking the path.
 */
async function writeInlineVideo(
  videoBase64: string,
  filename?: string
): Promise<string> {
  const buf = Buffer.from(stripDataUri(videoBase64), "base64");
  if (buf.length === 0) {
    throw new Error("videoBase64 decoded to 0 bytes (not valid base64?).");
  }
  const maxBytes = MAX_INLINE_MB * 1024 * 1024;
  if (buf.length > maxBytes) {
    throw new Error(
      `Inline video is ${(buf.length / 1024 / 1024).toFixed(1)} MB, over the ${MAX_INLINE_MB} MB limit. Pass a public URL in videoPathOrUrl instead.`
    );
  }
  const ext = filename?.match(/\.[a-z0-9]+$/i)?.[0] ?? ".mp4";
  const tmpPath = join(tmpdir(), `uppost-${randomUUID()}${ext}`);
  await writeFile(tmpPath, buf);
  // The one local file the hosted server may hand to the SDK: it wrote it itself.
  registerOwnFile(tmpPath);
  return tmpPath;
}

const DATA_URI = /^\s*data:/i;

/** Extension of an image from its first bytes; undefined when it is not one we publish. */
function imageExtension(buf: Buffer): string | undefined {
  if (buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return ".png";
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return ".jpg";
  if (/^GIF8[79]a/.test(buf.toString("latin1", 0, 6))) return ".gif";
  if (buf.toString("latin1", 0, 4) === "RIFF" && buf.toString("latin1", 8, 12) === "WEBP") return ".webp";
  return undefined;
}

/**
 * Photos sent inside the call as `data:image/...;base64,` items are written to
 * temp files the SDK can read, in the same order; URLs and paths stay as they
 * are. An agent that made the image itself, with nobody there to pick a file,
 * has no URL to give. The size is bounded by the body limit of the HTTP server.
 * The caller runs `release` once the upload has been sent.
 */
export async function inlinePhotosToFiles(
  items: string[]
): Promise<{ photos: string[]; release: () => Promise<void> }> {
  const written: string[] = [];
  const release = async () => {
    for (const path of written) {
      releaseOwnFile(path);
      await unlink(path).catch(() => {});
    }
  };
  try {
    const photos: string[] = [];
    let total = 0;
    for (const [i, item] of items.entries()) {
      if (typeof item !== "string" || !DATA_URI.test(item)) {
        photos.push(item);
        continue;
      }
      const buf = Buffer.from(stripDataUri(item.trim()), "base64");
      const ext = imageExtension(buf);
      if (!ext) {
        throw new Error(
          `photosPathsOrUrls[${i}] is not a complete image: send data:image/png;base64,... with the bytes of a PNG, JPEG, WebP or GIF file.`
        );
      }
      total += buf.length;
      if (total > MAX_INLINE_MB * 1024 * 1024) {
        throw new Error(`The inline photos add up to more than ${MAX_INLINE_MB} MB. Pass public URLs instead.`);
      }
      const path = join(tmpdir(), `uppost-${randomUUID()}${ext}`);
      written.push(path);
      await writeFile(path, buf);
      registerOwnFile(path);
      photos.push(path);
    }
    return { photos, release };
  } catch (err) {
    await release();
    throw err;
  }
}

/**
 * platformOptions plus the tool's own arguments. The arguments win, so the
 * profile, text and date that go out are the ones the user was shown; an empty
 * one says nothing, so it does not erase the same field of platformOptions.
 */
function withOwnArguments(options: Record<string, unknown> | undefined, args: Record<string, unknown>): Record<string, unknown> {
  options = withSdkKeys(options);
  const isGiven = (value: unknown) => value !== undefined && !(typeof value === "string" && value.trim() === "");
  return { ...args, ...options, ...Object.fromEntries(Object.entries(args).filter(([, value]) => isGiven(value))) };
}

/**
 * The 4 publish endpoints exposed by the official SDK. We deliberately keep
 * the schema "open" via passthrough so platform-specific overrides documented
 * in the Upload-Post docs (tiktokPrivacyLevel, youtubePrivacyStatus, …) flow
 * through unchanged, even when not strictly typed here.
 */
export interface UploadToolHandles {
  /** Re-shape upload_video guidance for hosts that do not get the Studio widget. */
  applyClientProfile(ctx: SessionContext): void;
}

/**
 * The upload_video input shape, parameterised on the one field whose wording
 * differs per client. Re-registered (not hand-edited) so the generated JSON
 * Schema stays identical apart from that description.
 */
function uploadVideoShape(videoPathOrUrlDescription: string) {
  return {
    videoPathOrUrl: z.string().optional().describe(videoPathOrUrlDescription),
    videoBase64: z
      .string()
      .optional()
      .describe(
        "Video bytes as base64 (or a data: URI). Provide this OR videoPathOrUrl. The server writes it to a temp file, uploads, then deletes it. Capped by UPLOAD_POST_MAX_INLINE_MB (default 100); over HTTP the whole request is also capped by UPLOAD_POST_MCP_MAX_BODY_MB (default 10), so use videoPathOrUrl for anything larger."
      ),
    videoFilename: z
      .string()
      .optional()
      .describe(
        "Optional filename (e.g. 'clip.mp4') used only to pick the temp file extension when videoBase64 is given. Defaults to .mp4."
      ),
    user: z.string().describe("Profile name (Upload-Post user)."),
    platforms: z
      .array(VideoPlatform)
      .min(1)
      .describe(
        "Required array of platform identifiers, e.g. ['instagram']. Never pass a single string."
      ),
    title: z.string().optional().describe("Caption / title."),
    description: z.string().optional().describe(GENERIC_DESCRIPTION),
    firstComment: z
      .string()
      .optional()
      .describe(
        FIRST_COMMENT_DESCRIPTION
      ),
    ...schedulingFields,
    platformOptions: VideoPlatformOptions
      .optional()
      .describe(
        "Platform-specific overrides as a flat object (camelCase keys), e.g. { tiktokPrivacyLevel: 'PUBLIC_TO_EVERYONE', youtubePrivacyStatus: 'public', youtubePlaylistId: 'PLxxxxxxxxxxxx', facebookPageId: '123' }. `youtubePlaylistId` may also be an array or a comma-separated list of playlist IDs to add the uploaded video to. The `tiktokMusic*`, `tiktokLocation*`, and `tiktokCoverImageUrl` keys depend on the TikTok connection's `capabilities` (see list_users); discover valid values with tiktok_music_trending and tiktok_location_search. Music on an Instagram Reel: `instagramAudioId` (an `audio_id` from instagram_account_read action 'audio', with optional `instagramAudioVolume` / `instagramVideoVolume`) needs the `audio` capability on the Instagram account (see list_users); `instagramAudioName` only renames the video's own sound. tiktokPostMode=MEDIA_UPLOAD and tiktokUploadToDraft=true are the same draft/inbox flag for every TikTok account."
      ),
  };
}

const BLUESKY_PHOTO_LIMITS =
  "Bluesky shows at most 4 images per post: with more, the first 4 are published and the result carries a warning, unless `platformOptions.blueskyGallery` is true, which publishes up to 10 as a gallery (the first 10 when more are sent).";

const LINKEDIN_MENTIONS =
  "LinkedIn mentions: write @[Exact Page Name](urn:li:organization:ID), @[Name](urn:li:person:ID) or @company-vanity in the LinkedIn text. A company name must match the Page's name on LinkedIn exactly, capitals included, or it is published as plain text.";

// Kept verbatim: this is the description ChatGPT has always seen, and the
// Studio flow depends on it. Other clients get the variant below.
const UPLOAD_VIDEO_DESCRIPTION_CHATGPT =
  "Publish a video to one or more platforms. Use `videoPathOrUrl` only for public/signed HTTPS URLs, or for absolute local paths when the MCP server runs on the same machine as the file. A hosted MCP server cannot publish attached files passed as `/mnt/data`, sandbox, or other mounted local paths; for a video that is in this conversation (attached by the user or generated here), pass the file itself in `videoFile`, a YouTube thumbnail image from the conversation in `youtubeThumbnailFile`, and YouTube subtitle files in `youtubeSubtitleFiles`. If the file is not in the conversation, or `videoFile` does not work, call `open_upload_studio` so the user selects it in the browser. `videoBase64` is only for clients that can provide raw bytes directly and is capped by UPLOAD_POST_MAX_INLINE_MB (default 100). Returns a `request_id` you can poll with `get_status`. Supports per-platform overrides (tiktokPrivacyLevel, youtubePrivacyStatus, youtubePlaylistId, youtubeThumbnailUrl, youtubeTags, facebookPageId, instagramMediaType, etc.).";

/**
 * For hosts that render the composer view: when the direct tool fits and when
 * the composer does.
 */
const COMPOSER_NOTE =
  "This tool publishes directly, for when every option is known and the media is at a public URL. When the user wants to review or change the options before publishing (for example a TikTok cover frame, privacy, schedule, Pinterest board or Facebook Page), or the media is a file this server cannot read (a chat attachment, or a file on the user's computer when the server is hosted), use open_composer instead.";

function uploadVideoDescriptionOther(ctx: SessionContext): string {
  return (
    "Publish a video to one or more platforms. Use `videoPathOrUrl` only for public/signed HTTPS URLs, or for absolute local paths when the MCP server runs on the same machine as the file. `videoBase64` is only for clients that can provide raw bytes directly and is capped by UPLOAD_POST_MAX_INLINE_MB (default 100). Returns a `request_id` you can poll with `get_status`. Supports per-platform overrides (tiktokPrivacyLevel, youtubePrivacyStatus, youtubePlaylistId, youtubeThumbnailUrl, youtubeTags, facebookPageId, instagramMediaType, etc.). " +
    (showsMcpAppsViews(ctx) ? COMPOSER_NOTE + " " : "") +
    "YouTube subtitles: `platformOptions.youtubeSubtitles` = [{ language, name?, url }] with a public URL of the .srt/.vtt file; for a local file, stage it first with create_media_upload (mediaType `subtitle`) and pass the returned media_url. " +
    LINKEDIN_MENTIONS +
    " " +
    localFileGuidance(ctx) +
    " " +
    REPEATED_CALL_NOTE
  );
}

const VIDEO_PATH_OR_URL_DESCRIPTION_CHATGPT =
  "Public/signed HTTPS URL of the video. Absolute local paths are supported only for local/self-hosted MCP clients sharing the same filesystem. Do not pass `/mnt/data`, sandbox, or other mounted attachment paths; use videoFile for a file of this conversation, or open_upload_studio.";

const VIDEO_PATH_OR_URL_DESCRIPTION_OTHER =
  "Public/signed HTTPS URL of the video (a staged `media_url` from complete_media_upload also works). Absolute local paths are supported only for local/self-hosted MCP clients sharing the same filesystem. Never pass `/mnt/data`, sandbox, or other mounted attachment paths: the server cannot read them.";

const PER_PLATFORM_CAPTIONS =
  "One call can carry a different caption per platform: `title` is the default and `platformOptions.facebookTitle`, `platformOptions.instagramTitle`, `platformOptions.linkedinTitle`, `platformOptions.xTitle`, … override it for that platform.";

const UPLOAD_PHOTOS_DESCRIPTION_CHATGPT =
  "Publish one or more photos (single image or carousel; items are published in array order). Each item in `photosPathsOrUrls` must be a public/signed HTTPS URL (a staged `media_url` works), or an absolute local path only when the MCP server runs on the same machine as the file. A hosted MCP server cannot read images the user attached in the chat (`/mnt/data`, sandbox, or other mounted paths); for images that are in this conversation (attached by the user or generated here), pass the files themselves in `photoFiles`, in carousel order. If they are not in the conversation, or `photoFiles` does not work, call `open_upload_studio` with `mediaType: \"photos\"` so the user selects the image(s) in the browser (several for a carousel) and the Studio stages them, then either publishes them or hands back the staged media URLs in order to pass here. " +
  PER_PLATFORM_CAPTIONS +
  " " +
  BLUESKY_PHOTO_LIMITS +
  " " +
  REDDIT_UNAVAILABLE;

function uploadPhotosDescriptionOther(ctx: SessionContext): string {
  return (
    "Publish one or more photos (single image or carousel; items are published in array order). Each item in `photosPathsOrUrls` must be a public/signed HTTPS URL (a staged `media_url` from complete_media_upload works), or an absolute local path only when the MCP server runs on the same machine as the file. " +
    (showsMcpAppsViews(ctx) ? COMPOSER_NOTE + " " : "") +
    PER_PLATFORM_CAPTIONS +
    " " +
    BLUESKY_PHOTO_LIMITS +
    " " +
    LINKEDIN_MENTIONS +
    " " +
    localFileGuidance(ctx) +
    " " +
    REPEATED_CALL_NOTE
  );
}

const COMPOSER_NOTE_TEXT =
  "This tool publishes directly, for when every option is known. When the user wants to review or change the post before it goes out (for example the schedule, a Pinterest board or a Facebook Page), use open_composer instead.";

const UPLOAD_TEXT_DESCRIPTION =
  "Publish a text-only post. `linkUrl` (or platform-specific *LinkUrl) attaches a link preview where supported. " +
  LINKEDIN_MENTIONS;

const UPLOAD_DOCUMENT_DESCRIPTION =
  "Publish a document (PDF / PPT / PPTX / DOC / DOCX) to LinkedIn. Title is required. `firstComment` posts a comment under the document right after it is published. " +
  LINKEDIN_MENTIONS;

// ChatGPT only: the Studio is the way to publish a PDF the user attached.
const UPLOAD_DOCUMENT_DESCRIPTION_CHATGPT =
  UPLOAD_DOCUMENT_DESCRIPTION +
  " `documentPathOrUrl` must be a public or signed HTTPS URL (a Google Drive link shared with anyone with the link works). For a document that is in this conversation (attached or generated here), pass the file itself in `documentFile`. For a PDF the user keeps on their device, or if `documentFile` does not work, call open_upload_studio with mediaType \"document\". Never pass /mnt/data or another mounted path: a hosted MCP server cannot read those files.";

const HOSTED_PATH_STUDIO_PHOTOS =
  "The MCP server cannot read mounted paths such as /mnt/data, so pass images of this conversation in `photoFiles`. If that does not work, call open_upload_studio with mediaType \"photos\" so the user can select the image(s) in the browser (several for a carousel). The Studio stages them through Upload-Post and publishes them, or returns the staged media URLs in order; pass those URLs to upload_photos. " +
  "With nobody there to select a file (a scheduled task), read the image and pass its bytes as a data:image/png;base64,... item of photosPathsOrUrls, up to about 7 MB per call.";

// ChatGPT only: files of the conversation (see chatgpt_files.ts).
const VIDEO_FILE_FIELDS = ["videoFile", "coverFile", "subtitleFile", "youtubeThumbnailFile", "youtubeSubtitleFiles"];
const PHOTO_FILE_FIELDS = ["photoFiles"];
const DOCUMENT_FILE_FIELDS = ["documentFile"];

function uploadVideoShapeChatGpt() {
  return {
    ...uploadVideoShape(VIDEO_PATH_OR_URL_DESCRIPTION_CHATGPT),
    videoFile: chatGptFileSchema()
      .optional()
      .describe("The video, when it is a file of this conversation (attached or generated here). Provide this OR videoPathOrUrl."),
    coverFile: chatGptFileSchema()
      .optional()
      .describe(
        "Cover of the video on every selected platform that takes one (Instagram, TikTok, YouTube, X, LinkedIn, Facebook Page videos), when it is an image of this conversation (JPEG, PNG or WebP). A different one for YouTube goes in youtubeThumbnailFile."
      ),
    subtitleFile: chatGptFileSchema()
      .optional()
      .describe(
        "Subtitles of the video, when they are a file of this conversation (.srt or .vtt): used on YouTube, X, Bluesky and LinkedIn (LinkedIn takes English only). Needs subtitleLanguage. For several YouTube languages use youtubeSubtitleFiles."
      ),
    subtitleLanguage: z.string().optional().describe("Language of subtitleFile, e.g. 'en' or 'es'."),
    youtubeThumbnailFile: chatGptFileSchema()
      .optional()
      .describe(
        "Custom YouTube thumbnail, when it is an image of this conversation. For an image at a URL use platformOptions.youtubeThumbnailUrl instead."
      ),
    youtubeSubtitleFiles: z
      .array(chatGptFileSchema())
      .min(1)
      .max(20)
      .optional()
      .describe(
        "YouTube subtitle tracks, when they are files of this conversation (.srt, .vtt, .sbv, .sub, .ass, .ssa, .ttml). Give the language of each one in youtubeSubtitleLanguages. For subtitles at a URL use platformOptions.youtubeSubtitles instead."
      ),
    youtubeSubtitleLanguages: z
      .array(z.string())
      .optional()
      .describe("BCP-47 language of each file of youtubeSubtitleFiles, in the same order, e.g. ['en', 'es']."),
  };
}

/** The same cover under the name each platform gives it. */
function coverOptions(url: string, platforms: string[]): Record<string, unknown> {
  return {
    ...(platforms.includes("instagram") ? { instagramCoverUrl: url } : {}),
    ...(platforms.includes("tiktok") ? { tiktokCoverImageUrl: url } : {}),
    // One generic field, read by YouTube, X, LinkedIn and Facebook Page videos.
    ...(platforms.some((p) => ["youtube", "x", "linkedin", "facebook"].includes(p)) ? { thumbnailUrl: url } : {}),
  };
}

/** One subtitle file for every selected platform that takes subtitles, in the format each one reads. */
async function subtitleOptions(
  client: UploadPostMcpClient,
  file: ChatGptFile,
  language: string,
  platforms: string[],
  given: Record<string, unknown> | undefined,
  notes: string[]
): Promise<Record<string, unknown>> {
  const text = (await readChatGptFile(file, "subtitleFile")).toString("utf8");
  if (!isSrtOrVtt(text)) throw new Error("`subtitleFile` must be an .srt or .vtt file.");
  const options: Record<string, unknown> = {};
  if (platforms.includes("youtube") && !given?.youtubeSubtitles) {
    options.youtubeSubtitles = [{ language, url: await stageChatGptFile(client, file, "subtitle", "subtitleFile") }];
  }
  if (platforms.includes("x")) {
    options.xSubtitles = toSrt(text);
    options.xSubtitlesLanguage = language.slice(0, 2).toUpperCase();
  }
  if (platforms.includes("bluesky")) options.blueskyCaptions = [{ lang: language, vtt: toVtt(text) }];
  if (platforms.includes("linkedin")) {
    if (/^en\b/i.test(language)) options.linkedinSubtitlesText = toSrt(text);
    else notes.push("LinkedIn only takes English subtitles, so the LinkedIn post goes without them.");
  }
  const without = platforms.filter((p) => !["youtube", "x", "bluesky", "linkedin"].includes(p));
  if (without.length) {
    notes.push(`${without.join(", ")}: no subtitle file is supported there, so the video goes without it. Burn the subtitles into the video if they are needed.`);
  }
  return options;
}

function withNotes(result: unknown, notes: string[]): unknown {
  if (!notes.length || !result || typeof result !== "object") return result;
  return { ...(result as Record<string, unknown>), subtitles_note: `${notes.join(" ")} Tell the user.` };
}

function uploadPhotosShape() {
  return {
    photosPathsOrUrls: z
      .array(z.string())
      .min(1)
      .describe(
        "Photo URLs (or same-machine local paths), in carousel order. Never `/mnt/data` or sandbox attachment paths."
      ),
    user: z.string(),
    platforms: z
      .array(PhotoPlatform)
      .min(1)
      .describe("Required array of platform identifiers."),
    title: z.string().optional(),
    description: z.string().optional().describe(GENERIC_DESCRIPTION),
    firstComment: z
      .string()
      .optional()
      .describe(
        FIRST_COMMENT_DESCRIPTION
      ),
    altText: z.string().optional(),
    ...schedulingFields,
    platformOptions: PhotoPlatformOptions.optional(),
  };
}

function uploadPhotosShapeChatGpt() {
  const shape = uploadPhotosShape();
  return {
    ...shape,
    photosPathsOrUrls: shape.photosPathsOrUrls.optional(),
    photoFiles: z
      .array(chatGptFileSchema())
      .min(1)
      .optional()
      .describe(
        "The images, in carousel order, when they are files of this conversation (attached or generated here). Provide this OR photosPathsOrUrls."
      ),
  };
}

function uploadDocumentShape() {
  return {
    documentPathOrUrl: z.string(),
    title: z.string(),
    user: z.string(),
    description: z.string().optional(),
    firstComment: z
      .string()
      .optional()
      .describe("Comment posted under the document post right after publishing (e.g. the link you kept out of the post text). Cannot be changed once the post is scheduled."),
    linkedinVisibility: z
      .enum(["PUBLIC", "CONNECTIONS", "LOGGED_IN", "CONTAINER"])
      .optional(),
    targetLinkedinPageId: z.string().optional(),
    ...schedulingFields,
  };
}

function uploadDocumentShapeChatGpt() {
  const shape = uploadDocumentShape();
  return {
    ...shape,
    documentPathOrUrl: shape.documentPathOrUrl.optional(),
    documentFile: chatGptFileSchema()
      .optional()
      .describe("The document, when it is a file of this conversation (attached or generated here). Provide this OR documentPathOrUrl."),
  };
}

/** `_meta` for the clients that get no file parameters. */
function withoutFileParams(meta: Record<string, unknown> | undefined): Record<string, unknown> {
  const { "openai/fileParams": _fileParams, ...rest } = meta ?? {};
  return rest;
}

export function registerUploadTools(
  server: McpServer,
  client: UploadPostMcpClient,
  ctx: SessionContext = {}
): UploadToolHandles {
  const uploadVideoTool = server.registerTool(
    "upload_video",
    {
      title: "Upload video",
      description: UPLOAD_VIDEO_DESCRIPTION_CHATGPT,
      inputSchema: uploadVideoShapeChatGpt(),
      outputSchema: genericResultOutputSchema,
      annotations: {
        title: "Upload video",
        readOnlyHint: false,
        openWorldHint: true,
        destructiveHint: false,
      },
      _meta: {
        ui: {
          visibility: ["model", "app"],
        },
        "openai/widgetAccessible": true,
        "openai/fileParams": VIDEO_FILE_FIELDS,
        "openai/toolInvocation/invoking": "Uploading video…",
        "openai/toolInvocation/invoked": "Upload started",
      },
    },
    safeUpload(client, async (args) => {
      const { videoPathOrUrl: videoUrlArg, videoFile, coverFile, subtitleFile, subtitleLanguage, youtubeThumbnailFile, youtubeSubtitleFiles, youtubeSubtitleLanguages, videoBase64, videoFilename, platformOptions: optionsArg, ...rest } =
        args as {
          videoPathOrUrl?: string;
          videoFile?: ChatGptFile;
          coverFile?: ChatGptFile;
          subtitleFile?: ChatGptFile;
          subtitleLanguage?: string;
          youtubeThumbnailFile?: ChatGptFile;
          youtubeSubtitleFiles?: ChatGptFile[];
          youtubeSubtitleLanguages?: string[];
          videoBase64?: string;
          videoFilename?: string;
          platformOptions?: Record<string, unknown>;
          [k: string]: unknown;
        };
      if (videoFile && (videoUrlArg || videoBase64)) {
        throw new Error("Provide only one of videoFile, videoPathOrUrl or videoBase64.");
      }
      const videoPathOrUrl = videoFile ? chatGptFileUrl(videoFile, "videoFile") : videoUrlArg;
      if (!videoPathOrUrl && !videoBase64) {
        throw new Error(
          isChatGpt(ctx) ? "Provide videoFile, videoPathOrUrl or videoBase64." : "Provide either videoPathOrUrl or videoBase64."
        );
      }
      if (videoPathOrUrl && videoBase64) {
        throw new Error(
          "Provide only one of videoPathOrUrl or videoBase64, not both."
        );
      }
      if (videoPathOrUrl && looksLikeHostedAttachmentPath(videoPathOrUrl)) {
        throw new Error(
          isChatGpt(ctx)
            ? "This looks like a hosted attachment path. The MCP server cannot read mounted paths such as /mnt/data. Pass a file of this conversation in `videoFile`. If that does not work, use open_upload_studio so the user can select the file in the browser and stage it through Upload-Post, then publish from the returned media URL."
            : "This looks like a hosted attachment path. The MCP server cannot read mounted paths such as /mnt/data. " + localFileGuidance(ctx)
        );
      }

      if (youtubeThumbnailFile && optionsArg?.youtubeThumbnailUrl) {
        throw new Error("Provide only one of youtubeThumbnailFile or platformOptions.youtubeThumbnailUrl.");
      }
      if (youtubeSubtitleFiles && optionsArg?.youtubeSubtitles) {
        throw new Error("Provide only one of youtubeSubtitleFiles or platformOptions.youtubeSubtitles.");
      }
      if ((youtubeSubtitleFiles?.length ?? 0) !== (youtubeSubtitleLanguages?.length ?? 0)) {
        throw new Error("Provide one language in youtubeSubtitleLanguages for each file of youtubeSubtitleFiles.");
      }
      if (subtitleFile && !/^[a-z]{2,3}(-[a-z0-9]+)*$/i.test(subtitleLanguage ?? "")) {
        throw new Error("Provide the language of subtitleFile in subtitleLanguage, e.g. 'en' or 'es'.");
      }
      // Sent as a file: a link would be dead if the upload waits (YouTube's
      // daily limit, a retry, a scheduled date), and the API keeps files.
      const youtubeThumbnail = youtubeThumbnailFile
        ? await readChatGptFile(youtubeThumbnailFile, "youtubeThumbnailFile")
        : undefined;
      let platformOptions = optionsArg;
      if (youtubeSubtitleFiles) {
        const tracks: Array<{ language: string; url: string }> = [];
        for (const [i, file] of youtubeSubtitleFiles.entries()) {
          tracks.push({
            language: (youtubeSubtitleLanguages as string[])[i],
            url: await stageChatGptFile(client, file, "subtitle", "youtubeSubtitleFiles"),
          });
        }
        platformOptions = { ...optionsArg, youtubeSubtitles: tracks };
      }
      const platforms = (rest.platforms as string[]) ?? [];
      const notes: string[] = [];
      if (coverFile) {
        platformOptions = { ...coverOptions(await stageChatGptImage(client, coverFile, "coverFile"), platforms), ...platformOptions };
      }
      if (subtitleFile) {
        const subtitles = await subtitleOptions(client, subtitleFile, subtitleLanguage as string, platforms, platformOptions, notes);
        platformOptions = { ...subtitles, ...platformOptions };
      }

      const options = {
        ...(await resolvePlatformRouting(client, withOwnArguments(platformOptions, rest))),
        ...(youtubeThumbnail ? { youtubeThumbnail } : {}),
        asyncUpload: asyncUploadDefault(rest.asyncUpload),
        idempotencyKey: uploadIdempotencyKey("upload_video", args),
      } as never;
      const ignored = ignoredPlatformOptions(platformOptions);
      const extraFields = restOnlyFields(platformOptions);

      assertNoServerPaths(
        client,
        videoPathOrUrl ? { videoPathOrUrl } : {},
        options as unknown as Record<string, unknown>
      );
      await resolveFirstCommentMedia(options as unknown as Record<string, unknown>);

      if (videoBase64) {
        const tmpPath = await writeInlineVideo(videoBase64, videoFilename);
        try {
          return withNotes(withIgnoredOptionsWarning(await client.withFormFields(extraFields, () => client.sdk.upload(tmpPath, options)), ignored), notes);
        } finally {
          releaseOwnFile(tmpPath);
          await unlink(tmpPath).catch(() => {});
        }
      }
      return withNotes(withIgnoredOptionsWarning(await client.withFormFields(extraFields, () => client.sdk.upload(videoPathOrUrl as string, options)), ignored), notes);
    })
  );

  const uploadPhotosTool = server.registerTool(
    "upload_photos",
    {
      title: "Upload photos / carousel",
      description: UPLOAD_PHOTOS_DESCRIPTION_CHATGPT,
      inputSchema: uploadPhotosShapeChatGpt(),
      outputSchema: genericResultOutputSchema,
      annotations: {
        title: "Upload photos / carousel",
        readOnlyHint: false,
        openWorldHint: true,
        destructiveHint: false,
      },
      _meta: {
        ui: {
          visibility: ["model", "app"],
        },
        // The Upload Studio publishes staged images through this tool.
        "openai/widgetAccessible": true,
        "openai/fileParams": PHOTO_FILE_FIELDS,
        "openai/toolInvocation/invoking": "Uploading photos…",
        "openai/toolInvocation/invoked": "Upload started",
      },
    },
    safeUpload(client, async (args) => {
      const { photosPathsOrUrls: photoUrlsArg, photoFiles, platformOptions, ...rest } = args as {
        photosPathsOrUrls?: string[];
        photoFiles?: ChatGptFile[];
        platformOptions?: Record<string, unknown>;
        [k: string]: unknown;
      };
      if (photoFiles && photoUrlsArg) {
        throw new Error("Provide only one of photoFiles or photosPathsOrUrls, with every image in it.");
      }
      const photosPathsOrUrls = photoFiles ? photoFiles.map((file) => chatGptFileUrl(file, "photoFiles")) : photoUrlsArg;
      if (!photosPathsOrUrls) throw new Error("Provide photoFiles or photosPathsOrUrls.");
      const hosted = photosPathsOrUrls.filter(
        (item) => typeof item === "string" && looksLikeHostedAttachmentPath(item)
      );
      if (hosted.length) {
        const which =
          hosted.length === 1 ? `"${hosted[0]}" looks` : `${hosted.length} items look`;
        throw new Error(
          `${which} like a hosted attachment path. ` +
            (isChatGpt(ctx)
              ? HOSTED_PATH_STUDIO_PHOTOS
              : "The MCP server cannot read mounted paths such as /mnt/data. " + localFileGuidance(ctx))
        );
      }
      const options = {
        ...(await resolvePlatformRouting(client, withOwnArguments(platformOptions, rest))),
        asyncUpload: asyncUploadDefault(rest.asyncUpload),
        idempotencyKey: uploadIdempotencyKey("upload_photos", args),
      } as never;
      assertNoServerPaths(
        client,
        { photosPathsOrUrls: photosPathsOrUrls.filter((item) => !DATA_URI.test(item)) },
        options as unknown as Record<string, unknown>
      );
      await resolveFirstCommentMedia(options as unknown as Record<string, unknown>);
      const ignored = ignoredPlatformOptions(platformOptions);
      const extraFields = restOnlyFields(platformOptions);
      const { photos, release } = await inlinePhotosToFiles(photosPathsOrUrls);
      try {
        return withIgnoredOptionsWarning(await client.withFormFields(extraFields, () => client.sdk.uploadPhotos(photos, options)), ignored);
      } finally {
        await release();
      }
    })
  );

  const uploadTextTool = server.registerTool(
    "upload_text",
    {
      title: "Upload text post",
      description: UPLOAD_TEXT_DESCRIPTION,
      inputSchema: z.object({
        title: z.string().describe("Post text / caption."),
        user: z.string(),
        platforms: z
          .array(TextPlatform)
          .min(1)
          .describe("Required array of platform identifiers."),
        linkUrl: z
          .string()
          .optional()
          .describe("Generic link preview URL (LinkedIn, Bluesky, Facebook)."),
        ...schedulingFields,
        platformOptions: TextPlatformOptions.optional(),
      }),
      outputSchema: genericResultOutputSchema,
      annotations: {
        title: "Upload text post",
        readOnlyHint: false,
        openWorldHint: true,
        destructiveHint: false,
      },
    },
    safeUpload(client, async (args) => {
      const { platformOptions, ...rest } = args as {
        platformOptions?: Record<string, unknown>;
        [k: string]: unknown;
      };
      const options = {
        ...(await resolvePlatformRouting(client, withOwnArguments(platformOptions, rest))),
        asyncUpload: asyncUploadDefault(rest.asyncUpload),
        idempotencyKey: uploadIdempotencyKey("upload_text", args),
      } as never;
      // Text posts take files too (firstCommentMedia): same hosted-path guard.
      assertNoServerPaths(client, {}, options as unknown as Record<string, unknown>);
      await resolveFirstCommentMedia(options as unknown as Record<string, unknown>);
      const ignored = ignoredPlatformOptions(platformOptions);
      const extraFields = restOnlyFields(platformOptions);
      return withIgnoredOptionsWarning(await client.withFormFields(extraFields, () => client.sdk.uploadText(options)), ignored);
    })
  );

  const uploadDocumentTool = server.registerTool(
    "upload_document",
    {
      title: "Upload document (LinkedIn)",
      description: UPLOAD_DOCUMENT_DESCRIPTION_CHATGPT,
      inputSchema: uploadDocumentShapeChatGpt(),
      outputSchema: genericResultOutputSchema,
      annotations: {
        title: "Upload document (LinkedIn)",
        readOnlyHint: false,
        openWorldHint: true,
        destructiveHint: false,
      },
      _meta: {
        ui: {
          visibility: ["model", "app"],
        },
        // The Upload Studio publishes a staged PDF through this tool.
        "openai/widgetAccessible": true,
        "openai/fileParams": DOCUMENT_FILE_FIELDS,
        "openai/toolInvocation/invoking": "Uploading document…",
        "openai/toolInvocation/invoked": "Upload started",
      },
    },
    safeUpload(client, async (args) => {
      const { documentPathOrUrl: documentUrlArg, documentFile, ...rest } = args as {
        documentPathOrUrl?: string;
        documentFile?: ChatGptFile;
        [k: string]: unknown;
      };
      if (documentFile && documentUrlArg) {
        throw new Error("Provide only one of documentFile or documentPathOrUrl.");
      }
      const documentPathOrUrl = !documentFile
        ? documentUrlArg
        : runsLater(rest)
          ? await stageChatGptFile(client, documentFile, "document", "documentFile")
          : chatGptFileUrl(documentFile, "documentFile");
      if (!documentPathOrUrl) throw new Error("Provide documentFile or documentPathOrUrl.");
      if (looksLikeHostedAttachmentPath(documentPathOrUrl)) {
        throw new Error(
          isChatGpt(ctx)
            ? 'This looks like a hosted attachment path. The MCP server cannot read mounted paths such as /mnt/data. Pass a file of this conversation in `documentFile`. If that does not work, call open_upload_studio with mediaType "document" so the user can select the PDF in the browser; the Studio stages it and publishes it with upload_document (or returns the staged media URL to pass here).'
            : "This looks like a hosted attachment path. The MCP server cannot read mounted paths such as /mnt/data. " + localFileGuidance(ctx)
        );
      }
      assertNoServerPaths(client, { documentPathOrUrl }, rest);
      await resolveFirstCommentMedia(rest as Record<string, unknown>);
      return client.sdk.uploadDocument(documentPathOrUrl, {
        ...rest,
        asyncUpload: asyncUploadDefault(rest.asyncUpload),
        idempotencyKey: uploadIdempotencyKey("upload_document", args),
      } as never);
    })
  );

  return {
    applyClientProfile(profileCtx) {
      // ChatGPT keeps the Studio-oriented upload texts: its Studio widget is how chat attachments get staged.
      if (isChatGpt(profileCtx)) {
        uploadTextTool.update({ description: `${UPLOAD_TEXT_DESCRIPTION} ${REPEATED_CALL_NOTE}` });
        return;
      }
      uploadVideoTool.update({
        description: uploadVideoDescriptionOther(profileCtx),
        paramsSchema: z.object(uploadVideoShape(VIDEO_PATH_OR_URL_DESCRIPTION_OTHER)),
        _meta: withoutFileParams(uploadVideoTool._meta),
      });
      uploadPhotosTool.update({
        description: uploadPhotosDescriptionOther(profileCtx),
        paramsSchema: z.object(uploadPhotosShape()),
        _meta: withoutFileParams(uploadPhotosTool._meta),
      });
      uploadDocumentTool.update({
        description: UPLOAD_DOCUMENT_DESCRIPTION,
        paramsSchema: z.object(uploadDocumentShape()),
        _meta: withoutFileParams(uploadDocumentTool._meta),
      });
      uploadTextTool.update({
        description: showsMcpAppsViews(profileCtx)
          ? `${UPLOAD_TEXT_DESCRIPTION} ${COMPOSER_NOTE_TEXT} ${REPEATED_CALL_NOTE}`
          : `${UPLOAD_TEXT_DESCRIPTION} ${REPEATED_CALL_NOTE}`,
      });
    },
  };
}
