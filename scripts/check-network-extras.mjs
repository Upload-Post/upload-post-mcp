#!/usr/bin/env node
/**
 * Regression check for what the API switched on in production on 2026-11-25:
 * Facebook Page reads and video captions, the Pinterest API v5 gateway,
 * Instagram stories and tagged posts (and, since 2026-12-20, music for
 * Reels, other accounts, collaborations, poll and prompt results, copyright
 * checks and the post extras), Threads reads (and, since Meta approved
 * them on 2026-12-17, Threads post and reply deletes), X mentions, reads,
 * lists and actions, WhatsApp extras, TikTok image comments and trending
 * searches.
 *   - ChatGPT sees all of it, like every other client;
 *   - each tool hits the documented route with the API's field names;
 *   - what is still off in production is not offered: Pinterest catalogs,
 *     beta, search and terms; X reposts_of_me and X DMs; LinkedIn reactions;
 *   - irreversible or public changes wait for the confirmation step.
 * The HTTP layer is replaced by an in-memory fake. Run after `npm run build`.
 */
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { buildServer } from "../dist/server.js";
import { UploadPostMcpClient } from "../dist/client.js";
import { sdkOptionKeys } from "../dist/sdk-options.js";

const NEW_TOOLS = [
  "facebook_page_read",
  "manage_facebook_video_captions",
  "pinterest_api_read",
  "manage_pinterest_api",
  "instagram_account_read",
  "x_read",
  "manage_x_lists",
  "manage_whatsapp_number",
  "manage_whatsapp_flows",
  "manage_instagram_messaging_profile",
];

async function connect(name) {
  const calls = [];
  const upClient = new UploadPostMcpClient({ apiKey: "test", baseUrl: "https://example.invalid/api" });
  upClient.http.request = async (cfg) => {
    calls.push(cfg);
    return { status: 200, data: { success: true } };
  };
  const server = buildServer(upClient);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name, version: "0.0.0-test" });
  await client.connect(clientTransport);
  const tools = new Map((await client.listTools()).tools.map((t) => [t.name, t]));
  return {
    calls,
    tools,
    call: (toolName, args) => client.callTool({ name: toolName, arguments: args }),
    async close() {
      await client.close();
      await server.close();
    },
  };
}

const last = (s) => s.calls[s.calls.length - 1];
const isPreview = (r) => r.structuredContent?.result?.status === "confirmation_required";
const props = (s, tool) => s.tools.get(tool).inputSchema.properties;

// --- ChatGPT sees the same tools -----------------------------------------------
{
  const s = await connect("openai-mcp");
  for (const name of NEW_TOOLS) assert.ok(s.tools.has(name), `ChatGPT sees ${name}`);
  assert.ok(s.tools.has("threads_read"), "ChatGPT sees threads_read (in chatgpt-app-submission.json)");
  assert.equal(s.tools.get("threads_read").annotations.readOnlyHint, true);
  assert.ok("imageUrl" in props(s, "create_comment"), "ChatGPT's create_comment takes imageUrl");
  assert.ok(props(s, "get_suggestions").type.enum.length > 2, "ChatGPT's get_suggestions has the new types");
  assert.ok("flow" in props(s, "send_dm"), "ChatGPT's send_dm takes flow");
  assert.ok(props(s, "unpublish_post").platform.enum.includes("threads"), "ChatGPT's unpublish_post takes Threads");
  assert.ok(props(s, "delete_comment").platform.enum.includes("threads"), "ChatGPT's delete_comment takes Threads");
  // OpenAI's scanner refuses operations that are not exposed one by one: ChatGPT's
  // pinterest_api_read takes one of the offered reads, the path ids as fields.
  const pinterest = s.tools.get("pinterest_api_read");
  const endpoints = props(s, "pinterest_api_read").endpoint.enum;
  assert.ok(endpoints.includes("boards/{board_id}/pins") && endpoints.includes("user_account/analytics"), "ChatGPT: the offered reads");
  assert.ok(!endpoints.some((e) => /catalogs|search|terms|product_tags/.test(e)), "ChatGPT: nothing that is not offered");
  for (const id of ["board_id", "section_id", "pin_id", "media_id", "username", "region", "trend_type"]) assert.ok(id in props(s, "pinterest_api_read"), `ChatGPT: ${id}`);
  assert.doesNotMatch(pinterest.description, /Writes|POST|PATCH|DELETE|any /, "ChatGPT's pinterest_api_read describes only its reads");
  assert.equal(pinterest.annotations.readOnlyHint, true);
  let r = await s.call("pinterest_api_read", { user: "brand", endpoint: "boards/{board_id}/pins", board_id: "12/3", query: { page_size: 5 } });
  assert.ok(!r.isError, JSON.stringify(r.content));
  assert.equal(last(s).url, "/uploadposts/pinterest/api/boards/12%2F3/pins", "ChatGPT: the path id fills its segment, encoded");
  assert.deepEqual(last(s).params, { page_size: 5, user: "brand" });
  await s.call("pinterest_api_read", { user: "brand", endpoint: "trends/keywords/{region}/top/{trend_type}", region: "US", trend_type: "growing" });
  assert.equal(last(s).url, "/uploadposts/pinterest/api/trends/keywords/US/top/growing");
  await s.call("pinterest_api_read", { user: "brand", endpoint: "user_account/analytics", board_id: "stray" });
  assert.equal(last(s).url, "/uploadposts/pinterest/api/user_account/analytics", "ChatGPT: ids the read does not use are ignored");
  const n = s.calls.length;
  r = await s.call("pinterest_api_read", { user: "brand", endpoint: "boards/{board_id}" });
  assert.ok(r.isError && /board_id/.test(r.content[0].text), "ChatGPT: a missing path id is refused");
  r = await s.call("pinterest_api_read", { user: "brand", endpoint: "catalogs" });
  assert.ok(r.isError, "ChatGPT: a free path is refused");
  r = await s.call("pinterest_api_read", { user: "brand", endpoint: "pins/{pin_id}", pin_id: "analytics" });
  assert.ok(r.isError, "ChatGPT: an id cannot turn a read into another one");
  assert.equal(s.calls.length, n, "ChatGPT: refused reads reach nothing");
  await s.close();
}

const s = await connect("claude-ai");
for (const name of [...NEW_TOOLS, "threads_read"]) assert.ok(s.tools.has(name), `claude-ai sees ${name}`);
for (const name of ["facebook_page_read", "pinterest_api_read", "instagram_account_read", "threads_read", "x_read"]) {
  assert.equal(s.tools.get(name).annotations.readOnlyHint, true, `${name} is read-only`);
}

// Nothing that is still off in production is offered or described.
const touched = JSON.stringify(
  [...NEW_TOOLS, "create_comment", "get_suggestions", "send_dm", "post_action", "save_post", "comment_action", "list_dm_conversations", "manage_whatsapp_templates"].map((t) => s.tools.get(t))
);
for (const off of [/catalog/i, /\bterms\b/, /search\/(pins|boards)/, /product_tags/, /pins\/analytics/]) {
  assert.doesNotMatch(touched, off, `no Pinterest operation that is off (${off})`);
}
const everything = JSON.stringify([...s.tools.values()]);
for (const off of [
  /linkedin\/reactions/,
  /threads\/(mentions|search|locations)/,
  /ads\/(meta|tiktok)/,
  /dm\.read|dm\.write|participant_ids/,
]) {
  assert.doesNotMatch(everything, off, `nothing off in production is offered (${off})`);
}
assert.ok(props(s, "x_read").action.enum.includes("reposts_of_me"));
assert.match(s.tools.get("x_read").description, /2026-11-25/);
assert.doesNotMatch(everything, /instagram_mention_received/, "Instagram mention webhooks are off");
assert.ok(!props(s, "send_dm").platform?.enum?.includes?.("x"), "no X DMs");

// --- Facebook Pages -------------------------------------------------------------
await s.call("facebook_page_read", { action: "ratings", user: "brand", params: { limit: 10 } });
assert.equal(last(s).method, "GET");
assert.equal(last(s).url, "/uploadposts/facebook/ratings");
assert.deepEqual(last(s).params, { user: "brand", limit: 10 });
await s.call("facebook_page_read", { action: "insights", user: "brand", params: { metric: "page_media_view", object_id: "1_2" } });
assert.equal(last(s).url, "/uploadposts/facebook/insights");
await s.call("facebook_page_read", { action: "video_captions", user: "brand", video_id: "987" });
assert.equal(last(s).url, "/uploadposts/facebook/videos/987/captions");

let n = s.calls.length;
let r = await s.call("manage_facebook_video_captions", { user: "brand", video_id: "987", srt: "1\n00:00:00,000 --> 00:00:01,000\nHi\n", locale: "en_US" });
assert.ok(isPreview(r), "changing captions waits for confirmation");
assert.equal(s.calls.length, n, "nothing sent before confirmation");
await s.call("manage_facebook_video_captions", { user: "brand", video_id: "987", srt: "1\n00:00:00,000 --> 00:00:01,000\nHi\n", locale: "en_US", confirmed: true });
assert.equal(last(s).method, "POST");
assert.equal(last(s).url, "/uploadposts/facebook/videos/987/captions");
assert.equal(typeof last(s).data.getHeaders, "function", "captions go as multipart");
assert.match(last(s).data.getBuffer().toString(), /name="captions_file"; filename="captions.srt"/);

// --- Pinterest ---------------------------------------------------------------------
await s.call("pinterest_api_read", { user: "brand", endpoint: "/user_account/analytics", query: { start_date: "2026-11-01", end_date: "2026-11-24" } });
assert.equal(last(s).url, "/uploadposts/pinterest/api/user_account/analytics");
assert.deepEqual(last(s).params, { start_date: "2026-11-01", end_date: "2026-11-24", user: "brand" });
await s.call("pinterest_api_read", { user: "brand", endpoint: "trends/keywords/US/top/growing" });
assert.equal(last(s).url, "/uploadposts/pinterest/api/trends/keywords/US/top/growing");
for (const endpoint of ["catalogs", "catalogs/feeds", "search/pins", "terms/related", "pins/analytics", "pins/1/product_tags", "merchant/1/status"]) {
  n = s.calls.length;
  r = await s.call("pinterest_api_read", { user: "brand", endpoint });
  assert.equal(r.isError, true, `${endpoint} is not offered`);
  assert.equal(s.calls.length, n, `${endpoint}: nothing sent`);
}
await s.call("manage_pinterest_api", { user: "brand", method: "POST", endpoint: "boards/123/sections", body: { name: "Autumn" } });
assert.equal(last(s).method, "POST");
assert.equal(last(s).url, "/uploadposts/pinterest/api/boards/123/sections");
assert.deepEqual(last(s).data, { name: "Autumn" });
assert.deepEqual(last(s).params, { user: "brand" });
for (const [method, endpoint] of [["PATCH", "pins/1"], ["POST", "user_account/following/someone"], ["POST", "user_account/websites"], ["POST", "catalogs"]]) {
  n = s.calls.length;
  r = await s.call("manage_pinterest_api", { user: "brand", method, endpoint });
  assert.equal(r.isError, true, `${method} ${endpoint} is not offered`);
  assert.equal(s.calls.length, n);
}
n = s.calls.length;
r = await s.call("manage_pinterest_api", { user: "brand", method: "DELETE", endpoint: "boards/123", confirm: true });
assert.ok(isPreview(r), "deleting a board waits for confirmation");
assert.equal(s.calls.length, n);
await s.call("manage_pinterest_api", { user: "brand", method: "DELETE", endpoint: "boards/123", confirm: true, confirmed: true });
assert.equal(last(s).method, "DELETE");
assert.deepEqual(last(s).params, { user: "brand", confirm: true });

// --- Instagram, Threads -----------------------------------------------------------
await s.call("instagram_account_read", { action: "tagged", user: "brand", limit: 10 });
assert.equal(last(s).url, "/uploadposts/instagram/tagged");
assert.deepEqual(last(s).params, { profile: "brand", limit: 10 });
// Reel music: the audio read takes only its own fields; the id goes to upload_video.
await s.call("instagram_account_read", { action: "audio", user: "brand" });
assert.equal(last(s).url, "/uploadposts/instagram/audio");
assert.deepEqual(last(s).params, { profile: "brand" }, "no q = trending");
await s.call("instagram_account_read", { action: "audio", user: "brand", audio_type: "original_sound", q: "summer vibes", limit: 10 });
assert.deepEqual(last(s).params, { profile: "brand", audio_type: "original_sound", q: "summer vibes" }, "tagged's limit is not sent");
await s.call("instagram_account_read", { action: "audio", user: "brand", audio_id: "1234567890" });
assert.deepEqual(last(s).params, { profile: "brand", audio_id: "1234567890" });
await s.call("instagram_account_read", { action: "stories", user: "brand", q: "stray" });
assert.deepEqual(last(s).params, { profile: "brand" }, "stories takes no audio fields");
{
  const n = s.calls.length;
  const bad = await s.call("instagram_account_read", { action: "audio", user: "brand", audio_id: "abc" });
  assert.ok(bad.isError, "a non-numeric audio_id is refused");
  assert.equal(s.calls.length, n);
  const read = s.tools.get("instagram_account_read");
  assert.deepEqual(props(s, "instagram_account_read").action.enum, [
    "stories",
    "tagged",
    "audio",
    "business_discovery",
    "collaboration_invites",
    "collaborative_media",
    "poll",
    "prompt_responses",
    "copyright",
  ]);
  assert.deepEqual(props(s, "instagram_account_read").audio_type.enum, ["music", "original_sound"]);
  assert.match(read.description, /instagramAudioId/);
  assert.match(read.description, /instagram_reconnect_required/);
  assert.match(read.description, /`audio` capability/);
  assert.match(s.tools.get("list_users").description, /Instagram account object carries a `capabilities` array/);
  const video = s.tools.get("upload_video").inputSchema.properties.platformOptions.properties;
  for (const key of ["instagramAudioId", "instagramAudioVolume", "instagramVideoVolume"]) assert.ok(key in video, `upload_video takes ${key}`);
  assert.match(video.instagramAudioId.description, /instagram_account_read/);
  assert.match(video.instagramAudioId.description, /Reels only/);
  assert.match(video.instagramAudioId.description, /reconnect Instagram/);
  assert.match(video.instagramAudioName.description, /adds no music/);
  assert.equal(video.instagramAudioVolume.minimum, 1);
  assert.equal(video.instagramVideoVolume.maximum, 100);
  for (const key of ["instagramAudioId", "instagramAudioVolume", "instagramVideoVolume"]) {
    assert.ok(sdkOptionKeys().has(key), `the installed SDK sends ${key}`);
  }
}
// Opened on 2026-12-20 for the newer Instagram connection: reads of other accounts,
// collaborations, poll and prompt results and copyright, each with its own fields.
for (const [args, url, params] of [
  [{ action: "business_discovery", username: "@brand.co", media_limit: 5, limit: 9 }, "/uploadposts/instagram/business-discovery", { profile: "brand", username: "@brand.co", media_limit: 5 }],
  [{ action: "collaboration_invites", limit: 20, after: "c1", media_id: "77" }, "/uploadposts/instagram/collaboration-invites", { profile: "brand", limit: 20, after: "c1" }],
  [{ action: "collaborative_media", media_id: "77" }, "/uploadposts/instagram/collaborative-media", { profile: "brand", media_id: "77" }],
  [{ action: "poll", media_id: "178", limit: 5 }, "/uploadposts/instagram/media/178/poll", { profile: "brand" }],
  [{ action: "prompt_responses", media_id: "178", limit: 5, after: "c2" }, "/uploadposts/instagram/media/178/prompt-responses", { profile: "brand", limit: 5, after: "c2" }],
  [{ action: "copyright", media_id: "179", username: "stray" }, "/uploadposts/instagram/media/179/copyright", { profile: "brand" }],
]) {
  const r = await s.call("instagram_account_read", { user: "brand", ...args });
  assert.ok(!r.isError, JSON.stringify(r.content));
  assert.equal(last(s).method, "GET");
  assert.equal(last(s).url, url, `instagram_account_read ${args.action}`);
  assert.deepEqual(last(s).params, params, `${args.action} sends only its own fields`);
}
{
  const n = s.calls.length;
  for (const args of [
    { action: "business_discovery" },
    { action: "poll" },
    { action: "prompt_responses" },
    { action: "copyright" },
    { action: "copyright", media_id: "17x" },
    { action: "business_discovery", username: "no spaces" },
    { action: "business_discovery", username: "brand", media_limit: 51 },
  ]) {
    const bad = await s.call("instagram_account_read", { user: "brand", ...args });
    assert.ok(bad.isError, `refused: ${JSON.stringify(args)}`);
  }
  assert.equal(s.calls.length, n, "refused reads reach nothing");
  const read = s.tools.get("instagram_account_read").description;
  for (const text of [/instagram_copyright_video_only/, /newer Instagram connection/, /reconnect Instagram once/, /instagramSponsorIds/, /accept_collaboration/, /instagramPoll/, /instagramCommentPrompt/]) {
    assert.match(read, text);
  }
  const videoOpts = props(s, "upload_video").platformOptions.properties;
  const photoOpts = props(s, "upload_photos").platformOptions.properties;
  const opened = JSON.stringify([
    s.tools.get("instagram_account_read"),
    s.tools.get("post_action"),
    ...["instagramPoll", "instagramPollExtended", "instagramCommentPrompt", "instagramPaidPartnership", "instagramSponsorIds"].flatMap((k) => [videoOpts[k], photoOpts[k]]),
  ]);
  for (const word of [/Unified Login/i, /allowlist/i, /feature switch/i, /App Review/i, /INSTAGRAM_UL/]) {
    assert.doesNotMatch(opened, word, `nothing internal in what opened (${word})`);
  }
  assert.doesNotMatch(everything, /Unified Login|App Review|INSTAGRAM_UL/, "nothing internal in any tool");
}
// The post extras on uploads: offered on video and photo posts, with the rules
// the API enforces before anything is uploaded.
{
  const EXTRAS = ["instagramPoll", "instagramPollExtended", "instagramCommentPrompt", "instagramPaidPartnership", "instagramSponsorIds"];
  for (const tool of ["upload_video", "upload_photos"]) {
    const opts = props(s, tool).platformOptions.properties;
    for (const key of EXTRAS) assert.ok(key in opts, `${tool} takes ${key}`);
    assert.equal(opts.instagramPoll.minItems, 2);
    assert.equal(opts.instagramPoll.maxItems, 4);
    assert.equal(opts.instagramPoll.items.maxLength, 25);
    assert.equal(opts.instagramSponsorIds.maxItems, 2);
    for (const key of ["instagramPoll", "instagramCommentPrompt"]) {
      assert.match(opts[key].description, /not Stories/);
      assert.match(opts[key].description, /non-empty caption/);
    }
    assert.match(opts.instagramPoll.description, /not together with instagramCommentPrompt/);
    assert.match(opts.instagramPoll.description, /action 'poll'/);
    assert.match(opts.instagramSponsorIds.description, /business_discovery/);
    for (const key of ["instagramPoll", "instagramCommentPrompt", "instagramPaidPartnership", "instagramSponsorIds"]) {
      assert.match(opts[key].description, /instagram_reconnect_required/);
      assert.match(opts[key].description, /reconnect Instagram once/);
    }
  }
  assert.ok(!("instagramPoll" in props(s, "upload_text").platformOptions.properties), "no Instagram poll on text posts");
  for (const key of EXTRAS) assert.ok(sdkOptionKeys().has(key), `the installed SDK sends ${key} (upload-post 2.35.0 or later)`);
}
await s.call("threads_read", { action: "ghost_posts", user: "brand", params: { limit: 5 } });
assert.equal(last(s).url, "/uploadposts/threads/ghost-posts");
assert.deepEqual(last(s).params, { limit: 5, user: "brand" });
await s.call("threads_read", { action: "search", user: "brand", params: { q: "coffee", search_mode: "TAG", search_type: "RECENT" } });
assert.equal(last(s).url, "/uploadposts/threads/search");
assert.deepEqual(last(s).params, { q: "coffee", search_mode: "TAG", search_type: "RECENT", user: "brand" });
await s.call("threads_read", { action: "profile_posts", user: "brand", username: "meta", params: { limit: 10 } });
assert.equal(last(s).url, "/uploadposts/threads/profiles/meta/posts");
assert.deepEqual(last(s).params, { limit: 10, user: "brand" }, "the username goes in the path only");
await s.call("threads_read", { action: "location", user: "brand", location_id: "123" });
assert.equal(last(s).url, "/uploadposts/threads/locations/123");
await s.call("threads_read", { action: "pending_replies", user: "brand", params: { post_id: "178", approval_status: "pending" } });
assert.equal(last(s).url, "/uploadposts/threads/pending-replies");
assert.deepEqual(last(s).params, { post_id: "178", approval_status: "pending", user: "brand" });
for (const [action, url] of [
  ["mentions", "/uploadposts/threads/mentions"],
  ["recent_searches", "/uploadposts/threads/search/recent"],
  ["locations", "/uploadposts/threads/locations"],
  ["geo_gating", "/uploadposts/threads/geo-gating"],
]) {
  await s.call("threads_read", { action, user: "brand" });
  assert.equal(last(s).url, url, `threads_read ${action}`);
  assert.equal(last(s).method.toUpperCase(), "GET");
}
n = s.calls.length;
r = await s.call("threads_read", { action: "profile", user: "brand" });
assert.equal(r.isError, true, "profile needs a username");
assert.equal(s.calls.length, n, "nothing is sent without the username");
assert.ok(!s.tools.has("get_threads_ghost_posts"), "ghost posts are a threads_read action now");

// Threads upload options: offered exactly when the installed SDK sends them.
const sdkKeys = sdkOptionKeys();
const platformOptionKeys = (tool) => Object.keys(props(s, tool).platformOptions?.properties ?? {});
for (const [tool, keys] of [
  ["upload_text", ["threadsIsMadeWithAi", "threadsGifId", "threadsGhostPost", "threadsTextSpoilers", "threadsEnableReplyApprovals", "threadsAllowlistedCountryCodes", "threadsLocationId", "threadsShareToInstagram", "threadsShareToInstagramDarkMode"]],
  ["upload_photos", ["threadsIsMadeWithAi", "threadsSpoilerMedia", "threadsTextSpoilers", "threadsEnableReplyApprovals", "threadsAllowlistedCountryCodes", "threadsLocationId", "threadsShareToInstagram", "threadsShareToInstagramDarkMode"]],
  ["upload_video", ["threadsIsMadeWithAi", "threadsSpoilerMedia", "threadsTextSpoilers", "threadsEnableReplyApprovals", "threadsAllowlistedCountryCodes", "threadsLocationId", "threadsShareToInstagram", "threadsShareToInstagramDarkMode"]],
]) {
  const offered = platformOptionKeys(tool);
  for (const key of keys) {
    assert.equal(offered.includes(key), sdkKeys.has(key), `${tool} offers ${key} only when the SDK sends it`);
  }
}
assert.ok(!platformOptionKeys("upload_photos").includes("threadsGhostPost"), "ghost posts are text only");
assert.ok(!platformOptionKeys("upload_text").includes("threadsSpoilerMedia"), "media spoilers need media");
assert.ok(sdkKeys.has("threadsGhostPost"), "the installed SDK sends the ghost post option");

// Threads deletes: posts by unpublish_post and own replies by delete_comment.
assert.ok(props(s, "unpublish_post").platform.enum.includes("threads"));
assert.doesNotMatch(s.tools.get("unpublish_post").description, /Threads and Reddit posts cannot be deleted/);
assert.match(s.tools.get("unpublish_post").description, /threads_reconnect_required/);
r = await s.call("unpublish_post", { user: "brand", platform: "threads", postId: "178" });
if (isPreview(r)) await s.call("unpublish_post", { user: "brand", platform: "threads", postId: "178", confirmed: true });
assert.equal(last(s).url, "/uploadposts/posts/unpublish");
assert.deepEqual(last(s).data, { platform: "threads", user: "brand", post_id: "178" });
assert.ok(props(s, "delete_comment").platform.enum.includes("threads"));
assert.equal(props(s, "delete_comment").platform.default, "instagram", "delete_comment keeps its default platform");
assert.doesNotMatch(JSON.stringify(props(s, "delete_comment").platform), /Threads cannot delete/);

// --- X ------------------------------------------------------------------------------
await s.call("x_read", { action: "mentions", user: "brand", params: { verified_type: "business", limit: 20 } });
assert.equal(last(s).url, "/uploadposts/x/mentions");
assert.deepEqual(last(s).params, { verified_type: "business", limit: 20, user: "brand" });
await s.call("x_read", { action: "search_recent", user: "brand", params: { query: "upload-post" } });
assert.equal(last(s).url, "/uploadposts/x/read/search_recent");
assert.match(s.tools.get("x_read").description, /daily X allowance/);
assert.match(s.tools.get("x_read").description, /https:\/\/docs\.upload-post\.com\/guides\/x-usage-limits/);
assert.doesNotMatch(s.tools.get("x_read").description, /x_read_plan_required/, "the API has no Free-plan block on X reads any more");
n = s.calls.length;
r = await s.call("manage_x_lists", { action: "delete", user: "brand", list_id: "1", confirm: true });
assert.ok(isPreview(r));
await s.call("manage_x_lists", { action: "create", user: "brand", name: "Partners", private: true });
assert.equal(last(s).url, "/uploadposts/x/lists");
assert.deepEqual(last(s).data, { action: "create", user: "brand", name: "Partners", private: true });
await s.call("post_action", { user: "brand", platform: "x", action: "bookmark", post_id: "186", folder_id: "9" });
assert.equal(last(s).url, "/uploadposts/posts/action");
assert.deepEqual(last(s).data, { user: "brand", platform: "x", action: "bookmark", post_id: "186", folder_id: "9" });
n = s.calls.length;
r = await s.call("post_action", { user: "brand", platform: "x", action: "unrepost", post_id: "186" });
assert.ok(isPreview(r), "unrepost changes what others see: confirmation first");
r = await s.call("post_action", { user: "brand", platform: "x", action: "pin", post_id: "186", confirmed: true });
assert.equal(r.isError, true, "pin is not an X action");
// Instagram collaboration invites are answered through post_action.
n = s.calls.length;
r = await s.call("post_action", { user: "brand", platform: "instagram", action: "accept_collaboration", post_id: "178" });
assert.ok(isPreview(r), "accepting an invite shows the account as co-author: confirmation first");
assert.match(JSON.stringify(r.structuredContent), /co-author/, "the preview says what accepting does");
assert.equal(s.calls.length, n, "the preview sends nothing");
await s.call("post_action", { user: "brand", platform: "instagram", action: "accept_collaboration", post_id: "178", confirmed: true });
assert.equal(last(s).method.toUpperCase(), "POST");
assert.equal(last(s).url, "/uploadposts/instagram/collaboration-invites");
assert.deepEqual(last(s).data, { profile: "brand", media_id: "178", accept: true });
await s.call("post_action", { user: "brand", platform: "instagram", action: "decline_collaboration", post_id: "179", confirmed: true });
assert.deepEqual(last(s).data, { profile: "brand", media_id: "179", accept: false });
n = s.calls.length;
r = await s.call("post_action", { user: "brand", platform: "instagram", action: "bookmark", post_id: "178", confirmed: true });
assert.equal(r.isError, true, "bookmark is not an Instagram action");
r = await s.call("post_action", { user: "brand", platform: "instagram", action: "decline_collaboration", confirmed: true });
assert.equal(r.isError, true, "the invite's media id is required");
r = await s.call("post_action", { user: "brand", platform: "x", action: "accept_collaboration", post_id: "186", confirmed: true });
assert.equal(r.isError, true, "collaboration invites are Instagram only");
assert.equal(s.calls.length, n, "refused actions reach nothing");
assert.match(s.tools.get("post_action").description, /instagram_reconnect_required/);
assert.match(s.tools.get("post_action").description, /50 answers per account and day/);
await s.call("save_post", { user: "brand", platform: "x", post_id: "186" });
assert.equal(last(s).url, "/uploadposts/posts/save");
await s.call("comment_action", { user: "brand", platform: "x", action: "hide", commentId: "187" });
assert.deepEqual(last(s).data, { platform: "x", user: "brand", comment_id: "187", action: "hide" });
assert.match(s.tools.get("comment_action").description, /tweet\.moderate\.write/);

// --- TikTok ---------------------------------------------------------------------------
await s.call("create_comment", { user: "brand", platform: "tiktok", postId: "740", message: "Size chart", imageUrl: "https://example.com/c.png", confirmed: true });
assert.equal(last(s).data.image_url, "https://example.com/c.png");
await s.call("get_suggestions", { user: "brand", platform: "tiktok", type: "trending", personalized: true });
assert.deepEqual(last(s).params, { user: "brand", platform: "tiktok", type: "trending", personalized: true });
assert.match(s.tools.get("get_suggestions").description, /warnings/);
assert.match(s.tools.get("get_post_analytics").description, /engagement_likes/);

// --- WhatsApp ---------------------------------------------------------------------------
await s.call("send_dm", {
  platform: "whatsapp",
  user: "brand",
  recipient_id: "34600111222",
  message: "Book a table",
  flow: { flow_id: "118", cta: "Book" },
  confirmed: true,
});
assert.deepEqual(last(s).data.flow, { flow_id: "118", cta: "Book" });
r = await s.call("send_dm", { platform: "whatsapp", user: "brand", recipient_id: "34600111222", location_request: true, confirmed: true });
assert.equal(r.isError, true, "a location request needs the body text");
await s.call("manage_whatsapp_number", { action: "get_number", user: "brand" });
assert.equal(last(s).url, "/uploadposts/dms/whatsapp/number");
n = s.calls.length;
r = await s.call("manage_whatsapp_number", { action: "block_users", user: "brand", users: ["34600111222"] });
assert.ok(isPreview(r), "blocking waits for confirmation");
await s.call("manage_whatsapp_number", { action: "unblock_users", user: "brand", users: ["34600111222"] });
assert.equal(last(s).method, "DELETE");
assert.deepEqual(last(s).data, { user: "brand", users: ["34600111222"] }, "unblock sends the users in the body");
await s.call("manage_whatsapp_number", { action: "change_pin", user: "brand", pin: "123456", confirm: true, confirmed: true });
assert.deepEqual(last(s).data, { user: "brand", pin: "123456", confirm: true, action: "change_pin" });
await s.call("manage_whatsapp_flows", { action: "get_json", user: "brand", flow_id: "118" });
assert.equal(last(s).url, "/uploadposts/dms/whatsapp/flows/118/json");
r = await s.call("manage_whatsapp_flows", { action: "publish", user: "brand", flow_id: "118" });
assert.ok(isPreview(r), "publishing a Flow waits for confirmation");
await s.call("manage_whatsapp_flows", { action: "delete", user: "brand", flow_id: "118", confirm: true, confirmed: true });
assert.equal(last(s).method, "DELETE");
assert.deepEqual(last(s).params, { user: "brand", confirm: true });
await s.call("manage_whatsapp_templates", { action: "library", user: "brand", search: "order" });
assert.equal(last(s).url, "/uploadposts/dms/whatsapp/templates/library");
r = await s.call("manage_whatsapp_templates", { action: "edit", user: "brand", template_id: "129", message_send_ttl_seconds: 3600, current_category: "UTILITY" });
assert.ok(isPreview(r), "editing a template waits for confirmation");
await s.call("manage_whatsapp_templates", { action: "edit", user: "brand", template_id: "129", message_send_ttl_seconds: 3600, current_category: "UTILITY", confirmed: true });
assert.equal(last(s).method, "PATCH");
assert.equal(last(s).data.platform, "whatsapp");

// --- Instagram messaging profile ------------------------------------------------------
await s.call("manage_instagram_messaging_profile", { action: "get", user: "brand" });
assert.equal(last(s).method, "GET");
assert.equal(last(s).url, "/uploadposts/dms/instagram/profile");
r = await s.call("manage_instagram_messaging_profile", { action: "set", user: "brand", ice_breakers: [{ question: "Hi?", payload: "HI" }] });
assert.ok(isPreview(r), "changing ice breakers waits for confirmation");
await s.call("manage_instagram_messaging_profile", { action: "delete", user: "brand", fields: ["ice_breakers"], confirm: true, confirmed: true });
assert.equal(last(s).method, "DELETE");
assert.deepEqual(last(s).data, { user: "brand", fields: ["ice_breakers"], confirm: true });
assert.match(s.tools.get("get_post_comments").description, /like_count/);
assert.match(s.tools.get("get_analytics").description, /breakdowns_detail/);
assert.match(s.tools.get("create_comment").description, /top-level comment on one of the account's own posts/);
assert.doesNotMatch(s.tools.get("create_comment").description, /replies only/);

await s.close();
console.log(`check-network-extras: ok (${NEW_TOOLS.length} new tools + threads_read)`);
