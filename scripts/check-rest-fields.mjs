#!/usr/bin/env node
/**
 * platformOptions written with the field names of the REST docs reach the API
 * (send_feedback, December 2026: external_id, disable_inbox_fallback,
 * youtube_subtitle_url, wordpress_title, telegram_rich_message... were dropped
 * and the post went out without them). Checked on the form a local server
 * receives, in the stdio and in the hosted mode. Run after `npm run build`.
 */
import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import http from "node:http";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { buildServer } from "../dist/server.js";
import { UploadPostMcpClient } from "../dist/client.js";
import { sdkOptionKeys, withSdkKeys, ignoredPlatformOptions } from "../dist/sdk-options.js";

const forms = [];
const api = http.createServer((req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    const body = Buffer.concat(chunks).toString("utf8");
    if (req.url.startsWith("/api/upload")) {
      const fields = {};
      for (const m of body.matchAll(/name="([^"]+)"\r\n\r\n([\s\S]*?)\r\n--/g)) (fields[m[1]] ??= []).push(m[2]);
      forms.push(fields);
    }
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ success: true, request_id: "r1", profiles: [] }));
  });
});
await new Promise((resolve) => api.listen(0, "127.0.0.1", resolve));
const baseUrl = `http://127.0.0.1:${api.address().port}/api`;

let serial = 0;
async function connect(allowLocalFiles) {
  const server = buildServer(new UploadPostMcpClient({ apiKey: "test", baseUrl, allowLocalFiles }));
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(b);
  const client = new Client({ name: "claude-ai", version: "0.0.0-test" });
  await client.connect(a);
  return async (name, args) => {
    // One title per call: an identical upload would be answered as a repeat.
    const res = await client.callTool({ name, arguments: { user: "demo", title: `t${serial++}`, confirmed: true, ...args } });
    assert.ok(!res.isError, res.content?.[0]?.text);
    return { answer: JSON.parse(res.content[0].text), form: forms.pop() };
  };
}

const RICH = { html: "<h1>Hi</h1>", media: [{ id: "a", media: { type: "photo", media: "https://example.com/a.jpg" } }] };

for (const allowLocalFiles of [true, false]) {
  const call = await connect(allowLocalFiles);

  // Fields the SDK has no option for, under either spelling.
  const video = await call("upload_video", {
    videoPathOrUrl: "https://example.com/v.mp4",
    platforms: ["tiktok", "youtube"],
    platformOptions: {
      external_id: "row-1",
      disableInboxFallback: true,
      youtube_subtitle_url: "https://example.com/s.srt",
      youtube_subtitle_language: "en",
      youtube_subtitle_name: "",
      youtube_description: "for YouTube",
      privacy_level: "SELF_ONLY",
      tags: ["one", "two"],
      made_up: "x",
    },
  });
  assert.deepEqual(video.form.external_id, ["row-1"]);
  assert.deepEqual(video.form.disable_inbox_fallback, ["true"]);
  assert.deepEqual(video.form.youtube_subtitle_url, ["https://example.com/s.srt"]);
  assert.deepEqual(video.form.youtube_subtitle_language, ["en"]);
  assert.deepEqual(video.form.youtube_subtitle_name, [""], "an empty name means the unnamed track");
  assert.deepEqual(video.form.youtube_description, ["for YouTube"]);
  assert.deepEqual(video.form.privacy_level, ["SELF_ONLY"], "a REST name the SDK calls otherwise");
  assert.deepEqual(video.form["tags[]"], ["one", "two"]);
  assert.deepEqual(video.answer.ignored_platform_options, ["made_up"], "only the made-up key is reported");

  const photo = await call("upload_photos", {
    photosPathsOrUrls: ["https://example.com/a.jpg"],
    platforms: ["wordpress"],
    platformOptions: { externalId: "row-2", wordpress_title: "The title", wordpressFormat: "gallery" },
  });
  assert.deepEqual(photo.form.external_id, ["row-2"]);
  assert.deepEqual(photo.form.wordpress_title, ["The title"]);
  assert.deepEqual(photo.form.wordpress_format, ["gallery"]);
  assert.equal(photo.answer.ignored_platform_options, undefined);
  // Not asked for: nothing is labelled, on this post or by the one before.
  assert.equal(photo.form.is_ai_generated, undefined);

  // The place of an X post, under every name it has had.
  for (const key of ["xPlaceId", "place_id", "geo_place_id", "xGeoPlaceId"]) {
    const placed = await call("upload_photos", {
      photosPathsOrUrls: ["https://example.com/a.jpg"],
      platforms: ["x"],
      platformOptions: { [key]: "abc" },
    });
    assert.deepEqual(placed.form.geo_place_id, ["abc"], key);
    assert.equal(placed.form.place_id, undefined, key);
    assert.equal(placed.answer.ignored_platform_options, undefined, key);
  }

  // A cover only for one network.
  const covers = await call("upload_video", {
    videoPathOrUrl: "https://example.com/v.mp4",
    platforms: ["x", "facebook"],
    platformOptions: { xThumbnailUrl: "https://example.com/x.jpg", facebook_thumbnail_url: "" },
  });
  assert.deepEqual(covers.form.x_thumbnail_url, ["https://example.com/x.jpg"]);
  assert.deepEqual(covers.form.facebook_thumbnail_url, [""], "empty means no cover there");

  // A Telegram rich message arrives whole, as an object or as JSON text.
  for (const [key, value] of [["telegramRichMessage", RICH], ["telegram_rich_message", RICH], ["telegramRichMessage", JSON.stringify(RICH)]]) {
    const text = await call("upload_text", { platforms: ["telegram"], platformOptions: { [key]: value } });
    assert.deepEqual(JSON.parse(text.form.telegram_rich_message[0]), RICH, key);
    assert.equal(text.answer.ignored_platform_options, undefined);
  }

  const poll = await call("upload_text", {
    platforms: ["linkedin"],
    platformOptions: { linkedin_poll_question: "Which?", linkedin_poll_options: ["A", "B"], linkedin_poll_duration: "ONE_DAY" },
  });
  assert.deepEqual(poll.form["linkedin_poll_options[]"], ["A", "B"]);
  assert.deepEqual(poll.form.linkedin_poll_question, ["Which?"]);

  // The AI label of one post does not stay for the next one.
  const label = async (value) =>
    (await call("upload_photos", {
      photosPathsOrUrls: ["https://example.com/a.jpg"],
      platforms: ["instagram"],
      platformOptions: { instagramMediaType: "IMAGE", ...(value === undefined ? {} : { instagramIsAiGenerated: value }) },
    })).form.is_ai_generated;
  assert.deepEqual(await label(true), ["true"]);
  assert.equal(await label(undefined), undefined, "left out: nothing is sent");
  assert.deepEqual(await label(false), ["false"]);

  // Two uploads at the same time keep their own fields.
  const same = ["a", "b", "c"].map((id) => ({ platforms: ["linkedin"], title: `same ${id}`, platformOptions: id === "c" ? {} : { external_id: id } }));
  const got = (await Promise.all(same.map((args) => call("upload_text", args)))).map(({ form }) => `${form.title[0]}:${form.external_id?.[0]}`);
  assert.deepEqual(got.sort(), ["same a:a", "same b:b", "same c:undefined"]);
}

// A client of its own per HTTP request: one AsyncLocalStorage each made the hosted server slower with every upload.
const own = Object.values(new UploadPostMcpClient({ apiKey: "test", baseUrl }));
assert.ok(!own.some((value) => value instanceof AsyncLocalStorage), "one AsyncLocalStorage per process, not per client");

// The SDK's own name wins, and its list of tracks over the single-track fields.
sdkOptionKeys();
assert.deepEqual(withSdkKeys({ privacy_level: "A", tiktokPrivacyLevel: "B" }), { tiktokPrivacyLevel: "B" });
assert.deepEqual(ignoredPlatformOptions({ youtubeSubtitles: [], youtube_subtitle_url: "u" }), ["youtube_subtitle_url"]);
assert.deepEqual(ignoredPlatformOptions({ thumbnail_url: "u", external_id: "e" }), []);

api.close();
console.log("check-rest-fields: ok");
