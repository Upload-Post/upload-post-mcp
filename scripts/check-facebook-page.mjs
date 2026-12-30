/**
 * What Meta approved on 2026-12-29, checked over the MCP protocol:
 *   - facebook_page_read reads live videos, lead forms and leads; manage_facebook_page
 *     creates, changes, ends and deletes lives, creates lead forms and gives the
 *     link that connects Facebook with leads access;
 *   - send_dm takes the HUMAN_AGENT tag and utility templates on Messenger, and
 *     manage_whatsapp_templates manages those templates with platform facebook;
 *   - unpublish_post deletes Instagram posts; post_action and like_comment like on Instagram;
 *   - what others see waits for confirmation, and bad calls never reach the API.
 * The HTTP layer is replaced by an in-memory fake. Run after `npm run build`.
 */
import assert from "node:assert/strict";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { buildServer } from "../dist/server.js";
import { UploadPostMcpClient } from "../dist/client.js";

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

const user = "brand";
const s = await connect("claude-ai");
const last = () => s.calls.at(-1);
const isPreview = (r) => r.structuredContent?.result?.status === "confirmation_required";

/** Runs at once: one request, exactly this one. */
async function sends(tool, args, method, url, payload) {
  const n = s.calls.length;
  const r = await s.call(tool, args);
  assert.ok(!r.isError && !isPreview(r), `${tool} ${args.action ?? ""}: ${JSON.stringify(r.content)}`);
  assert.equal(s.calls.length, n + 1);
  assert.equal(last().method, method);
  assert.equal(last().url, url);
  assert.deepEqual(payload.query ? last().params : last().data, payload.query ?? payload.body);
}
/** Waits for the user: a preview first, then the request. */
async function asksThenSends(tool, args, preview, method, url, payload) {
  const n = s.calls.length;
  const r = await s.call(tool, args);
  assert.ok(isPreview(r), `${tool} ${args.action ?? ""} asks first: ${JSON.stringify(r.content)}`);
  assert.match(JSON.stringify(r.structuredContent), preview);
  assert.equal(s.calls.length, n, "nothing sent before confirmation");
  await sends(tool, { ...args, confirmed: true }, method, url, payload);
}
async function refused(tool, args, message) {
  const n = s.calls.length;
  const r = await s.call(tool, { ...args, confirmed: true });
  assert.ok(r.isError, `${tool} ${JSON.stringify(args)} is refused`);
  assert.match(r.content[0].text, message);
  assert.equal(s.calls.length, n, "a refused call reaches nothing");
}

// --- Reads ------------------------------------------------------------------------
const FB = "/uploadposts/facebook";
const read = s.tools.get("facebook_page_read");
assert.equal(read.annotations.readOnlyHint, true);
await sends("facebook_page_read", { action: "live_videos", user, params: { broadcast_status: "LIVE", limit: 5 } }, "GET", `${FB}/live-videos`, {
  query: { user, broadcast_status: "LIVE", limit: 5 },
});
await sends("facebook_page_read", { action: "live_video", user, video_id: "55", page_id: "9" }, "GET", `${FB}/live-videos/55`, { query: { user, page_id: "9" } });
await sends("facebook_page_read", { action: "lead_forms", user }, "GET", `${FB}/lead-forms`, { query: { user } });
await sends("facebook_page_read", { action: "leads", user, params: { form_id: "77" } }, "GET", `${FB}/leads`, { query: { user, form_id: "77" } });
await refused("facebook_page_read", { action: "live_video", user }, /video_id/);
assert.match(read.description, /leads_reconnect_required/);
assert.match(read.description, /key is a secret/);

// --- Live videos --------------------------------------------------------------------
const page = "manage_facebook_page";
assert.equal(s.tools.get(page).annotations.readOnlyHint, false);
assert.equal(s.tools.get(page).annotations.destructiveHint, true);
const live = { action: "create_live_video", user, title: "Launch" };
await asksThenSends(page, { ...live, status: "LIVE_NOW" }, /PUBLIC/, "POST", `${FB}/live-videos`, { body: { user, title: "Launch", status: "LIVE_NOW" } });
await sends(page, { ...live, status: "UNPUBLISHED" }, "POST", `${FB}/live-videos`, { body: { user, title: "Launch", status: "UNPUBLISHED" } });
await asksThenSends(
  page,
  { ...live, status: "SCHEDULED_UNPUBLISHED", planned_start_time: "2027-01-02T18:00:00Z" },
  /2027-01-02T18:00:00Z/,
  "POST",
  `${FB}/live-videos`,
  { body: { user, title: "Launch", status: "SCHEDULED_UNPUBLISHED", planned_start_time: "2027-01-02T18:00:00Z" } }
);
await refused(page, live, /status/);
await refused(page, { ...live, status: "SCHEDULED_UNPUBLISHED" }, /planned_start_time/);
await refused(page, { ...live, status: "LIVE_NOW", planned_start_time: "2027-01-02T18:00:00Z" }, /planned_start_time/);
await refused(page, { ...live, status: "LIVE_NOW", name: "x" }, /name: not a field of create_live_video/);
await asksThenSends(page, { action: "update_live_video", user, video_id: "55", title: "New" }, /New/, "POST", `${FB}/live-videos/55`, { body: { user, title: "New" } });
await refused(page, { action: "update_live_video", user, video_id: "55" }, /title/);
await asksThenSends(page, { action: "end_live_video", user, video_id: "55" }, /Ends live video/, "POST", `${FB}/live-videos/55`, { body: { user, end_live_video: true } });
await asksThenSends(page, { action: "delete_live_video", user, video_id: "55", page_id: "9" }, /Deletes live video/, "DELETE", `${FB}/live-videos/55`, {
  query: { user, page_id: "9" },
});

// --- Leads ---------------------------------------------------------------------------
const form = { action: "create_lead_form", user, name: "Newsletter", privacy_policy_url: "https://example.com/privacy" };
await asksThenSends(page, { ...form, questions: ["EMAIL", "PHONE"] }, /EMAIL, PHONE/, "POST", `${FB}/lead-forms`, {
  body: { user, name: "Newsletter", privacy_policy_url: "https://example.com/privacy", questions: ["EMAIL", "PHONE"] },
});
await refused(page, { action: "create_lead_form", user, name: "Newsletter" }, /privacy_policy_url/);
await sends(page, { action: "leads_connect_link", user }, "POST", "/uploadposts/oauth/facebook/start", { body: { profile: user, facebook_leads: true } });
await asksThenSends(
  "create_webhook_subscription",
  { url: "https://hook.example/leads", events: ["lead_received"] },
  /lead_received/,
  "POST",
  "/uploadposts/webhooks/subscriptions",
  { body: { url: "https://hook.example/leads", events: ["lead_received"] } }
);

// --- Messenger -------------------------------------------------------------------------
const dm = { user, platform: "facebook", recipient_id: "654" };
await asksThenSends("send_dm", { ...dm, message: "Sorry for the wait", tag: "HUMAN_AGENT" }, /written by a person/, "POST", "/uploadposts/dms/send", {
  body: { ...dm, message: "Sorry for the wait", tag: "HUMAN_AGENT" },
});
const template = { name: "order_shipped", language: "en_US" };
await asksThenSends("send_dm", { ...dm, template }, /utility template .*order_shipped/, "POST", "/uploadposts/dms/send", { body: { ...dm, template } });
await refused("send_dm", { ...dm, template, message: "hi" }, /on its own, without message/);
await refused("send_dm", { ...dm, template: { language: "en_US" } }, /name/);
await refused("send_dm", { ...dm, platform: "instagram", template }, /WhatsApp and Messenger/);
await refused("send_dm", { ...dm, platform: "instagram", message: "hi", tag: "HUMAN_AGENT" }, /tag/);

const T = "/uploadposts/dms/templates";
await sends("manage_whatsapp_templates", { action: "list", user, platform: "facebook", page_id: "9" }, "GET", T, { query: { user, platform: "facebook", page_id: "9" } });
await sends("manage_whatsapp_templates", { action: "list", user }, "GET", T, { query: { user, platform: "whatsapp" } });
const created = { user, platform: "facebook", name: "order_shipped", body: "Order {{1}} is on its way", examples: ["1234"] };
await sends("manage_whatsapp_templates", { action: "create", ...created }, "POST", T, { body: created });
await asksThenSends("manage_whatsapp_templates", { action: "delete", user, platform: "facebook", name: "order_shipped" }, /Messenger template/, "DELETE", T, {
  query: { user, platform: "facebook", name: "order_shipped" },
});
await refused("manage_whatsapp_templates", { action: "edit", user, platform: "facebook", template_id: "1" }, /WhatsApp only/);
await refused("manage_whatsapp_templates", { action: "create", ...created, category: "MARKETING" }, /always UTILITY/);
await refused("manage_whatsapp_templates", { action: "create", ...created, footer: "Bye" }, /footer: WhatsApp only/);
await refused("manage_whatsapp_templates", { action: "list", user, page_id: "9" }, /Messenger/);
await sends("manage_whatsapp_templates", { action: "library", user, search: "order" }, "GET", "/uploadposts/dms/whatsapp/templates/library", { query: { user, search: "order" } });

// --- Instagram ---------------------------------------------------------------------------
await asksThenSends("unpublish_post", { user, platform: "instagram", postId: "179" }, /Permanently deletes post 179/, "POST", "/uploadposts/posts/unpublish", {
  body: { platform: "instagram", user, post_id: "179" },
});
const unpublish = s.tools.get("unpublish_post");
assert.match(unpublish.description, /instagram_reconnect_required/);
assert.doesNotMatch(unpublish.description, /Instagram, TikTok[^.]*cannot be deleted/);
assert.match(unpublish.description, /TikTok and Reddit posts cannot be deleted/);
const L = "/uploadposts/instagram/likes";
const like = { user, platform: "instagram", post_id: "179" };
await asksThenSends("post_action", { ...like, action: "like" }, /Likes Instagram post 179/, "POST", L, { body: { profile: user, media_id: "179" } });
await asksThenSends("post_action", { ...like, action: "unlike" }, /Removes the like/, "DELETE", L, { body: { profile: user, media_id: "179" } });
await refused("post_action", { user, platform: "instagram", action: "like" }, /post_id/);
await refused("post_action", { user, platform: "instagram", action: "like", post_id: "abc" }, /numeric/);
await refused("post_action", { user, platform: "x", action: "like", post_id: "1" }, /not available on x/);
await sends("like_comment", { user, platform: "instagram", commentId: "180" }, "POST", L, { body: { profile: user, comment_id: "180" } });
await sends("like_comment", { user, platform: "instagram", commentId: "180", liked: false }, "DELETE", L, { body: { profile: user, comment_id: "180" } });
await sends("like_comment", { user, platform: "facebook", commentId: "1_2" }, "POST", "/uploadposts/comments/action", {
  body: { platform: "facebook", user, comment_id: "1_2", action: "like" },
});
assert.match(s.tools.get("like_comment").description, /TikTok, Facebook, Instagram, X and Bluesky/);

// Ads on Meta are not offered.
assert.doesNotMatch(JSON.stringify([...s.tools.values()]), /ads\/meta/);
await s.close();

// ChatGPT gets the same operations and asks the user itself.
const g = await connect("openai-mcp");
const r = await g.call(page, { action: "end_live_video", user, video_id: "55" });
assert.ok(!r.isError && !isPreview(r));
assert.equal(g.calls.length, 1);
await g.close();
console.log("check-facebook-page: ok");
