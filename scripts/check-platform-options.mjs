#!/usr/bin/env node
/**
 * Regression check for platformOptions that agents reported as silently
 * dropped (send_feedback, 2026-11-09/10):
 *   - YouTube native scheduling and notify flag, Instagram trial Reels and AI
 *     label, Facebook photo stories reach the API form under the right names;
 *   - the Facebook AI label is declared on upload_video (clients that only send
 *     declared keys, such as ChatGPT, never saw it) and reaches the form;
 *   - unknown keys are listed in `ignored_platform_options`, both in the
 *     confirmation preview and in the upload result.
 * The SDK's HTTP call is replaced by an in-memory fake. Run after `npm run build`.
 */
import assert from "node:assert/strict";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { buildServer } from "../dist/server.js";
import { UploadPostMcpClient } from "../dist/client.js";
import { sdkOptionKeys } from "../dist/sdk-options.js";

function formFields(form) {
  const boundary = form.getBoundary();
  const body = form.getBuffer().toString("utf8");
  const fields = {};
  for (const part of body.split(`--${boundary}`)) {
    const match = part.match(/name="([^"]+)"\r\n\r\n([\s\S]*?)\r\n$/);
    if (match) fields[match[1]] = match[2];
  }
  return fields;
}

const sent = [];
const upClient = new UploadPostMcpClient({ apiKey: "test", baseUrl: "https://example.invalid/api" });
upClient.sdk._request = async (endpoint, method, form) => {
  sent.push({ endpoint, fields: formFields(form) });
  return { success: true, request_id: "r1" };
};
// list_users-style lookups some upload paths make: keep them offline.
upClient.request = async () => ({ success: true, profiles: [] });

const server = buildServer(upClient);
const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
await server.connect(serverTransport);
const client = new Client({ name: "claude-ai", version: "0.0.0-test" });
await client.connect(clientTransport);

const parse = (res) => JSON.parse(res.content[0].text);

// The key list comes from the installed SDK source.
const keys = sdkOptionKeys();
for (const k of ["instagramPoll", "instagramPollExtended", "instagramCommentPrompt", "instagramPaidPartnership", "instagramSponsorIds", "instagramAudioId", "instagramAudioVolume", "instagramVideoVolume", "youtubePublishAt", "youtubeNotifySubscribers", "instagramShareMode", "instagramIsAiGenerated", "facebookMediaType", "facebookIsAiGenerated", "tiktokIsAiGenerated", "linkedinPageId"]) {
  assert.ok(keys.has(k), `SDK key list includes ${k}`);
}
assert.ok(!keys.has("instagramTrialMode"), "made-up keys are not in the list");

const videoArgs = {
  videoPathOrUrl: "https://example.com/v.mp4",
  user: "demo",
  platforms: ["youtube", "instagram"],
  title: "t",
  platformOptions: {
    youtubePrivacyStatus: "private",
    youtubePublishAt: "2026-12-01T10:00:00Z",
    youtubeNotifySubscribers: false,
    instagramMediaType: "REELS",
    instagramShareMode: "TRIAL_REELS_DONT_SHARE_TO_FOLLOWERS",
    instagramIsAiGenerated: true,
    instagramAudioId: "1234567890",
    instagramAudioVolume: 80,
    instagramVideoVolume: 20,
    instagramPoll: ["Yes", "No"],
    instagramPollExtended: true,
    instagramTrialMode: "yes",
  },
};

// Preview: nothing is sent and the bogus key is flagged before approval.
const preview = parse(await client.callTool({ name: "upload_video", arguments: videoArgs }));
assert.equal(preview.status, "confirmation_required");
assert.deepEqual(preview.ignored_platform_options, ["instagramTrialMode"]);
assert.equal(sent.length, 0, "preview sends nothing");

const result = parse(await client.callTool({ name: "upload_video", arguments: { ...videoArgs, confirmed: true } }));
assert.equal(sent.length, 1);
const v = sent[0].fields;
assert.equal(v.youtube_publish_at, "2026-12-01T10:00:00Z");
assert.equal(v.youtube_notify_subscribers, "false");
assert.equal(v.share_mode, "TRIAL_REELS_DONT_SHARE_TO_FOLLOWERS");
assert.equal(v.is_ai_generated, "true");
assert.equal(v.instagram_audio_id, "1234567890", "Reel music reaches the form");
assert.equal(v.instagram_audio_volume, "80");
assert.equal(v.instagram_video_volume, "20");
// Poll on a Reel (upload-post 2.35.0 sends it): the options as a JSON list.
assert.deepEqual(JSON.parse(v.instagram_poll), ["Yes", "No"], "the Instagram poll reaches the form");
assert.equal(v.instagram_poll_extended, "true");
assert.deepEqual(result.ignored_platform_options, ["instagramTrialMode"]);
assert.match(result.platform_options_warning, /NOT sent/);
assert.equal(result.request_id, "r1", "the upload result is kept");

// Photos: Facebook story and no warning when every key is known.
const photo = parse(
  await client.callTool({
    name: "upload_photos",
    arguments: {
      photosPathsOrUrls: ["https://example.com/a.jpg"],
      user: "demo",
      platforms: ["facebook", "instagram"],
      title: "t",
      platformOptions: {
        facebookPageId: "123",
        facebookMediaType: "STORIES",
        instagramIsAiGenerated: true,
        instagramCommentPrompt: true,
        instagramPaidPartnership: true,
        instagramSponsorIds: ["111", "222"],
      },
      confirmed: true,
    },
  })
);
const p = sent[1].fields;
assert.equal(p.facebook_media_type, "STORIES");
assert.equal(p.is_ai_generated, "true");
assert.equal(p.instagram_comment_prompt, "true", "the comment prompt reaches the form");
assert.equal(p.instagram_paid_partnership, "true", "the Paid partnership label reaches the form");
assert.deepEqual(JSON.parse(p.instagram_sponsor_ids), ["111", "222"]);
assert.equal(photo.ignored_platform_options, undefined, "no warning when all keys are known");

// Google Business button, events and offers (send_feedback, 2026-12): agents send the field
// names of the REST docs, which the SDK does not read; they reach the form anyway.
const gbpPost = async (title, platformOptions) => {
  const answer = parse(
    await client.callTool({ name: "upload_text", arguments: { user: "demo", platforms: ["google_business"], title, platformOptions, confirmed: true } })
  );
  return { answer, fields: sent.pop().fields };
};
const cta = await gbpPost("button", { gbpCtaType: "BOOK", gbpCtaUrl: "https://example.com", gbpLanguageCode: "es" });
assert.equal(cta.fields.gbp_cta_type, "BOOK");
assert.equal(cta.fields.gbp_cta_url, "https://example.com");
assert.equal(cta.fields.gbp_language_code, "es");
// The names of the REST docs work too, and the SDK's own name wins when both come.
const event = await gbpPost("event", { gbp_topic_type: "EVENT", gbp_event_title: "Open day", gbp_event_start_date: "2027-01-10", gbpEventEndDate: "2027-01-11", gbp_event_end_date: "2030-01-01" });
assert.equal(event.fields.gbp_topic_type, "EVENT");
assert.equal(event.fields.gbp_event_title, "Open day");
assert.equal(event.fields.gbp_event_start_date, "2027-01-10");
assert.equal(event.fields.gbp_event_end_date, "2027-01-11");
assert.equal(event.answer.ignored_platform_options, undefined, "a REST name the SDK can send is not reported as dropped");
const madeUp = await gbpPost("made up", { gbp_button_colour: "red" });
assert.deepEqual(madeUp.answer.ignored_platform_options, ["gbp_button_colour"]);

// Facebook AI label: declared on upload_video only (the API reads it on Reels and
// video Stories, not on photos or text), and sent under its own field name.
const { tools } = await client.listTools();
const optionsOf = (name) => tools.find((t) => t.name === name).inputSchema.properties.platformOptions.properties;
assert.equal(optionsOf("upload_video").facebookIsAiGenerated?.type, "boolean", "upload_video declares facebookIsAiGenerated");
assert.match(optionsOf("upload_video").facebookIsAiGenerated.description, /Reel or video Story.*ignored with facebookMediaType VIDEO/);
for (const name of ["upload_photos", "upload_text"]) {
  assert.ok(!("facebookIsAiGenerated" in optionsOf(name)), `${name} does not offer facebookIsAiGenerated`);
}
for (const value of [true, false, undefined]) {
  const res = parse(
    await client.callTool({
      name: "upload_video",
      arguments: {
        videoPathOrUrl: "https://example.com/v.mp4",
        user: "demo",
        platforms: ["facebook"],
        // One title per call: an identical upload would be answered as a repeat.
        title: `ai label ${value}`,
        platformOptions: { facebookPageId: "123", facebookMediaType: "REELS", facebookIsAiGenerated: value },
        confirmed: true,
      },
    })
  );
  const f = sent.at(-1).fields;
  assert.equal(f.title, `ai label ${value}`);
  assert.equal(f.facebook_is_ai_generated, value === undefined ? undefined : String(value), `facebookIsAiGenerated ${value}`);
  assert.equal(f.is_ai_generated, undefined, "the generic label is not set for the other networks");
  assert.equal(res.ignored_platform_options, undefined);
}

console.log("check-platform-options: ok");
