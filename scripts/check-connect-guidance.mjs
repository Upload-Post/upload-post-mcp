#!/usr/bin/env node
/**
 * Regression check for new-account onboarding.
 *
 * Accounts created from ChatGPT/Claude start with no profile and no connected
 * social account. list_users, get_connect_link and the upload_* errors must
 * hand the model a link to connect and tell it to wait, instead of a bare
 * "Username not associated with any profile". Run after `npm run build`.
 *
 * The Upload-Post SDK is replaced by an in-memory fake, so nothing leaves the
 * process.
 */
import assert from "node:assert/strict";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { buildServer } from "../dist/server.js";
import { UploadPostMcpClient } from "../dist/client.js";
import { CONNECT_LINK_TEST, armOf, forgetLiveTests } from "../dist/experiments.js";

const MANAGE = "https://app.upload-post.com/manage-users";
const SIGNED = "https://app.upload-post.com/connect?token=FAKE.JWT.TOKEN";
const NOT_ASSOCIATED = "Upload-Post API error: Username not associated with any profile";

/** In-memory stand-in for the Upload-Post account behind the API key. */
function fakeAccount({ profiles = [], createError, uploadError, uploadResult } = {}) {
  const calls = [];
  const state = { profiles: structuredClone(profiles) };
  const sdk = {
    async listUsers() {
      calls.push(["listUsers"]);
      return { success: true, plan: "default", limit: 2, profiles: state.profiles };
    },
    async createUser(username) {
      calls.push(["createUser", username]);
      if (createError) throw new Error(createError);
      if (state.profiles.some((p) => p.username === username)) {
        throw new Error("Upload-Post API error: Username already in use");
      }
      state.profiles.push({ username, social_accounts: { tiktok: "" } });
      return { success: true, profile: { username } };
    },
    async generateJwt(username, options) {
      calls.push(["generateJwt", username, options]);
      if (!state.profiles.some((p) => p.username === username)) {
        throw new Error(`Upload-Post API error: Profile '${username}' not found for this user.`);
      }
      return { success: true, access_url: SIGNED, duration: "48h" };
    },
  };
  for (const m of ["upload", "uploadPhotos", "uploadText", "uploadDocument"]) {
    sdk[m] = async (...args) => {
      calls.push([m, ...args]);
      if (uploadError) throw new Error(uploadError);
      return uploadResult ?? { success: true, request_id: "req_1" };
    };
  }
  return { sdk, calls, state };
}

async function connect(account, clientName = "claude-ai", request) {
  const upClient = new UploadPostMcpClient({ apiKey: "test", baseUrl: "https://example.invalid" });
  Object.assign(upClient.sdk, account.sdk);
  // Nothing here goes to the network: the preserve_settings call fails, and the
  // answer falls back to the dashboard link these checks expect.
  upClient.request =
    request ??
    (async () => {
      throw new Error("Upload-Post API error: no network in checks");
    });
  const server = buildServer(upClient);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: clientName, version: "0.0.0-test" });
  await client.connect(clientTransport);
  return {
    client,
    async call(name, args = {}) {
      const res = await client.callTool({ name, arguments: args });
      return {
        isError: res.isError === true,
        text: res.content.map((c) => c.text).join("\n"),
        result: res.structuredContent?.result,
      };
    },
    async close() {
      await client.close();
      await server.close();
    },
  };
}

const called = (account, method) => account.calls.filter((c) => c[0] === method);

// --- server instructions ----------------------------------------------------
{
  const s = await connect(fakeAccount());
  const instructions = s.client.getInstructions();
  assert.match(instructions, /list_users/);
  assert.match(instructions, /get_connect_link/);
  assert.match(instructions, /never invent a profile name/i);
  const tools = new Map((await s.client.listTools()).tools.map((t) => [t.name, t]));
  assert.ok(tools.has("get_connect_link"), "get_connect_link must be exposed");
  assert.match(tools.get("list_users").description, /connect_url/);
  assert.equal(tools.get("list_users").annotations.readOnlyHint, true, "list_users stays read-only");
  await s.close();
}

// --- list_users: brand-new account ------------------------------------------
{
  const account = fakeAccount();
  const s = await connect(account);
  const r = await s.call("list_users", { platforms: ["tiktok"] });
  assert.equal(r.isError, false);
  assert.deepEqual(r.result.profiles, []);
  assert.equal(r.result.connect_url, MANAGE);
  assert.match(r.result.next_step, /no profile and no connected social account/);
  assert.match(r.result.next_step, /get_connect_link/);
  assert.match(r.result.next_step, /Open this link to connect tiktok to Upload-Post/);
  assert.match(r.result.next_step, /wait for the user to confirm/);
  assert.equal(called(account, "createUser").length, 0, "list_users must never create anything");
  console.log("list_users (empty) →", JSON.stringify(r.result, null, 2));
  await s.close();
}

// --- list_users: profile exists but the platform is not connected ------------
{
  const account = fakeAccount({
    profiles: [
      {
        username: "marca",
        social_accounts: {
          tiktok: "",
          instagram: { handle: "marca", display_name: "Marca", reauth_required: true },
          youtube: { handle: "marcatv", display_name: "Marca TV" },
        },
      },
    ],
  });
  const s = await connect(account);
  const r = await s.call("list_users", { platforms: ["tiktok", "instagram", "youtube"] });
  assert.equal(r.result.connect_url, MANAGE);
  assert.match(r.result.next_step, /tiktok is not connected to any profile/);
  assert.match(r.result.next_step, /instagram \(profile "marca"\) connection expired/);
  assert.doesNotMatch(r.result.next_step, /youtube/);
  console.log("list_users (tiktok missing, instagram expired) →", r.result.next_step);

  const ok = await s.call("list_users", { platforms: ["youtube"] });
  assert.equal(ok.result.next_step, undefined, "no guidance when the platform is connected");
  assert.equal(ok.result.connect_url, undefined);
  const plain = await s.call("list_users");
  assert.equal(plain.result.next_step, undefined, "no guidance when something is connected and nothing was asked");
  await s.close();
}

// --- list_users: profiles exist, nothing connected ---------------------------
{
  const s = await connect(fakeAccount({ profiles: [{ username: "default", social_accounts: { tiktok: "" } }] }));
  const r = await s.call("list_users");
  assert.match(r.result.next_step, /None of this account's profiles has a connected social account yet/);
  await s.close();
}

// --- get_connect_link: creates "default" and returns a signed link ----------
{
  const account = fakeAccount();
  const s = await connect(account);
  const r = await s.call("get_connect_link", { platforms: ["tiktok", "instagram"] });
  assert.equal(r.isError, false);
  assert.equal(r.result.connect_url, SIGNED);
  assert.equal(r.result.signed, true);
  assert.equal(r.result.profile, "default");
  assert.equal(r.result.created_profile, true);
  assert.deepEqual(called(account, "createUser"), [["createUser", "default"]]);
  assert.deepEqual(called(account, "generateJwt")[0][2], { platforms: ["tiktok", "instagram"] });
  assert.match(r.result.next_step, /Open this link to connect tiktok and instagram to Upload-Post: https:\/\/app\.upload-post\.com\/connect\?token=/);
  console.log("get_connect_link (empty account) →", JSON.stringify(r.result, null, 2));

  // Second call reuses the profile it created instead of creating another.
  const again = await s.call("get_connect_link", {});
  assert.equal(again.result.connect_url, SIGNED);
  assert.equal(again.result.created_profile, false);
  assert.equal(called(account, "createUser").length, 1);
  await s.close();
}

// --- get_connect_link: never mints a JWT for someone else's profile ----------
{
  const account = fakeAccount({
    profiles: [
      { username: "cliente-a", social_accounts: { tiktok: "" } },
      { username: "cliente-b", social_accounts: {} },
    ],
  });
  const s = await connect(account);
  const r = await s.call("get_connect_link", { profile: "cliente-a", platforms: ["tiktok"] });
  assert.equal(r.result.connect_url, MANAGE);
  assert.equal(r.result.signed, false);
  assert.equal(called(account, "generateJwt").length, 0, "generate_jwt resets white-label settings");
  assert.equal(called(account, "createUser").length, 0);
  await s.close();
}

// --- get_connect_link: plan limit → dashboard link, no error ----------------
{
  const account = fakeAccount({ createError: "Upload-Post API error: You have reached the limit of 2 profiles" });
  const s = await connect(account);
  const r = await s.call("get_connect_link", {});
  assert.equal(r.isError, false);
  assert.equal(r.result.connect_url, MANAGE);
  assert.equal(called(account, "generateJwt").length, 0);
  await s.close();
}

// --- upload_*: unknown profile on a brand-new account -----------------------
{
  const account = fakeAccount({ uploadError: NOT_ASSOCIATED });
  const s = await connect(account);
  const r = await s.call("upload_text", { confirmed: true, user: "my_profile", platforms: ["x"], title: "hola" });
  assert.equal(r.isError, true);
  assert.match(r.text, /Username not associated with any profile/, "keeps the original API error");
  assert.match(r.text, /the profile "default" was just created/);
  assert.match(r.text, /Open this link to connect x to Upload-Post: https:\/\/app\.upload-post\.com\/connect\?token=FAKE\.JWT\.TOKEN/);
  assert.match(r.text, /publish with user "default"/);
  assert.equal(r.result.connect_url, SIGNED);
  console.log("upload_text (no profiles) →\n" + r.text);
  await s.close();
}

// --- upload_*: unknown profile when other profiles exist --------------------
{
  const account = fakeAccount({
    uploadError: NOT_ASSOCIATED,
    profiles: [{ username: "marca", social_accounts: { tiktok: { handle: "marca" } } }],
  });
  const s = await connect(account);
  const r = await s.call("upload_photos", { confirmed: true,
    user: "Marca Oficial",
    platforms: ["tiktok"],
    photosPathsOrUrls: ["https://example.com/a.jpg"],
  });
  assert.equal(r.isError, true);
  assert.match(r.text, /Profile "Marca Oficial" does not exist/);
  assert.match(r.text, /"marca" \(tiktok\)/);
  assert.equal(called(account, "createUser").length, 0, "must not create a profile when the user already has one");
  console.log("upload_photos (wrong profile name) →\n" + r.text);
  await s.close();
}

// --- upload_*: wrong name, and the only profile is the empty "default" -----
{
  const account = fakeAccount({
    uploadError: NOT_ASSOCIATED,
    profiles: [{ username: "default", social_accounts: { tiktok: "" } }],
  });
  const s = await connect(account);
  const r = await s.call("upload_text", { confirmed: true, user: "juan", platforms: ["linkedin"], title: "x" });
  assert.match(r.text, /None of them has a connected social account yet/);
  assert.equal(r.result.connect_url, SIGNED, "the MCP-owned default profile gets a one-click link");
  assert.equal(called(account, "createUser").length, 0);
  await s.close();
}

// --- upload_*: platform not connected ---------------------------------------
{
  const account = fakeAccount({
    uploadError:
      'Upload-Post API error: None of the requested platforms are valid for profile "marca". Profile marca has no TikTok account configured',
    profiles: [{ username: "marca", social_accounts: { tiktok: "", youtube: { handle: "m" } } }],
  });
  const s = await connect(account);
  const r = await s.call("upload_video", { confirmed: true,
    user: "marca",
    platforms: ["tiktok"],
    videoPathOrUrl: "https://example.com/v.mp4",
  });
  assert.equal(r.isError, true);
  assert.match(r.text, /tiktok is not connected to profile "marca"/);
  assert.match(r.text, new RegExp(`Open this link to connect tiktok to Upload-Post: ${MANAGE}`));
  console.log("upload_video (tiktok not connected) →\n" + r.text);
  await s.close();
}

// --- upload_*: expired connection -------------------------------------------
{
  const account = fakeAccount({
    uploadError:
      "Upload-Post API error: Authentication issue. Please reconnect your instagram account at https://app.upload-post.com/manage-users.",
    profiles: [{ username: "marca", social_accounts: { instagram: { handle: "m", reauth_required: true } } }],
  });
  const s = await connect(account);
  const r = await s.call("upload_text", { confirmed: true, user: "marca", platforms: ["threads"], title: "x" });
  assert.match(r.text, /connection has expired and must be reconnected/);
  assert.match(r.text, /manage-users/);
  await s.close();
}

// --- upload_*: partial success with a skipped platform ----------------------
{
  const account = fakeAccount({
    profiles: [{ username: "marca", social_accounts: { youtube: { handle: "m" } } }],
    uploadResult: {
      success: true,
      results: {
        youtube: { success: true, url: "https://youtu.be/x" },
        tiktok: {
          success: false,
          skipped: true,
          skip_reason: "profile_platform_not_configured",
          error: "Profile marca has no TikTok account configured",
        },
      },
    },
  });
  const s = await connect(account);
  const r = await s.call("upload_video", { confirmed: true,
    user: "marca",
    platforms: ["youtube", "tiktok"],
    videoPathOrUrl: "https://example.com/v.mp4",
  });
  assert.equal(r.isError, false);
  assert.equal(r.result.results.youtube.success, true, "original payload is preserved");
  assert.match(r.result.next_step, /tiktok was skipped because it is not connected/);
  assert.equal(r.result.connect_url, MANAGE);
  await s.close();
}

// --- unrelated errors pass through untouched --------------------------------
{
  const account = fakeAccount({ uploadError: "Upload-Post API error: Daily limit reached" });
  const s = await connect(account);
  const r = await s.call("upload_text", { confirmed: true, user: "marca", platforms: ["x"], title: "x" });
  assert.equal(r.text, "Upload-Post API error: Daily limit reached");
  assert.equal(called(account, "listUsers").length, 0);
  await s.close();
}

// --- Upload Studio: script parses and wires the connect button --------------
{
  const s = await connect(fakeAccount(), "openai-mcp");
  const res = await s.client.readResource({ uri: "ui://upload-post/video-upload-studio.html" });
  const html = res.contents[0].text;
  assert.match(html, /id="connectButton"/);
  const script = html.slice(html.indexOf("<script>") + 8, html.lastIndexOf("</script>"));
  assert.doesNotThrow(() => new Function(script), "Studio script must be valid JavaScript");
  // Run the page's own link detector against a real upload_* error.
  const start = script.indexOf("function findConnectUrl");
  const end = script.indexOf("function showConnect");
  const findConnectUrl = new Function(
    "resultText",
    `${script.slice(start, end)}; return findConnectUrl;`
  )((r) => r.content.map((c) => c.text).join("\n"));
  const asText = (text) => ({ isError: true, content: [{ type: "text", text }] });
  assert.equal(findConnectUrl(asText(`Open this link: ${SIGNED}. Then`)), SIGNED);
  assert.equal(findConnectUrl(asText(`reconnect at ${MANAGE}.`)), MANAGE);
  assert.equal(findConnectUrl(asText("Daily limit reached")), "");
  assert.equal(
    findConnectUrl({ isError: true, content: [], structuredContent: { result: { connect_url: SIGNED } } }),
    SIGNED
  );
  await s.close();
}

// --- upload_photos: attachment paths are refused with Studio guidance -------
{
  const account = fakeAccount();
  const s = await connect(account, "openai-mcp");
  const r = await s.call("upload_photos", { confirmed: true,
    user: "marca",
    platforms: ["instagram", "facebook"],
    photosPathsOrUrls: ["https://example.com/a.jpg", "/mnt/data/IMG_0001.jpeg"],
  });
  assert.equal(r.isError, true);
  assert.match(r.text, /\/mnt\/data\/IMG_0001\.jpeg" looks like a hosted attachment path/);
  assert.match(r.text, /open_upload_studio with mediaType "photos"/);
  assert.match(r.text, /carousel/);
  assert.equal(called(account, "uploadPhotos").length, 0, "nothing is sent upstream");
  const many = await s.call("upload_photos", { confirmed: true,
    user: "marca",
    platforms: ["instagram"],
    photosPathsOrUrls: ["sandbox:/mnt/data/a.png", "/mnt/data/b.png"],
  });
  assert.match(many.text, /2 items look like a hosted attachment path/);
  const fine = await s.call("upload_photos", { confirmed: true,
    user: "marca",
    platforms: ["instagram"],
    photosPathsOrUrls: ["https://example.com/a.jpg", "https://example.com/b.jpg"],
    platformOptions: { facebookTitle: "fb", instagramTitle: "ig" },
  });
  assert.equal(fine.isError, false);
  const [, urls, options] = called(account, "uploadPhotos")[0];
  assert.deepEqual(urls, ["https://example.com/a.jpg", "https://example.com/b.jpg"]);
  assert.equal(options.facebookTitle, "fb", "per-platform captions reach the SDK");
  assert.equal(options.instagramTitle, "ig");
  await s.close();

  const other = await connect(fakeAccount(), "claude-ai");
  const o = await other.call("upload_photos", { confirmed: true,
    user: "marca",
    platforms: ["instagram"],
    photosPathsOrUrls: ["/mnt/data/x.jpg"],
  });
  assert.equal(o.isError, true);
  assert.doesNotMatch(o.text, /open_upload_studio/, "hosts without the Studio get staging guidance");
  assert.match(o.text, /create_media_upload/);
  await other.close();
}

// --- connection link test (ChatGPT): dashboard (a) or one-click page (b) -------
{
  const emails = { a: "", b: "" };
  for (let i = 0; !emails.a || !emails.b; i++) emails[armOf(CONNECT_LINK_TEST, `user${i}@example.com`)] ||= `user${i}@example.com`;
  const arms = Array.from({ length: 2000 }, (_, i) => armOf(CONNECT_LINK_TEST, `user${i}@example.com`));
  const share = arms.filter((arm) => arm === "b").length / arms.length;
  assert.ok(share > 0.45 && share < 0.55, `half and half, got ${share}`);
  assert.equal(armOf(CONNECT_LINK_TEST, " User1@Example.com "), armOf(CONNECT_LINK_TEST, "user1@example.com"));

  const api = (email, { live = [CONNECT_LINK_TEST], jwt = true } = {}) => async (method, path, { body } = {}) => {
    if (path === "/uploadposts/experiments/active") return { success: true, live };
    if (path === "/uploadposts/me") return { success: true, email };
    if (path === "/uploadposts/users/generate-jwt" && jwt) {
      assert.equal(body.preserve_settings, true, "list_users never touches the profile's settings");
      return { access_url: SIGNED, duration: "48h", settings_preserved: true };
    }
    throw new Error("Upload-Post API error: no network in checks");
  };
  const one = () => fakeAccount({ profiles: [{ username: "marca", social_accounts: { youtube: { handle: "m" } } }] });
  const ask = async (account, request, tool = "list_users", args = { platforms: ["instagram"] }, clientName = "openai-mcp") => {
    forgetLiveTests();
    const s = await connect(account, clientName, request);
    const { result } = await s.call(tool, args);
    await s.close();
    return result;
  };

  let r = await ask(one(), api(emails.a));
  assert.equal(r.connect_url, `${MANAGE}?ab_link=a`);
  assert.ok(r.next_step.includes(`${MANAGE}?ab_link=a`));
  r = await ask(one(), api(emails.b));
  assert.equal(r.connect_url, `${SIGNED}&ab_link=b`);
  assert.match(r.next_step, /one-click link for profile "marca"/);
  assert.doesNotMatch(r.next_step, /manage-users/, "the model gets a single link");
  r = await ask(one(), api(emails.b, { jwt: false }));
  assert.equal(r.connect_url, `${MANAGE}?ab_link=b`, "no signed link: the dashboard, still in its arm");

  const empty = fakeAccount();
  r = await ask(empty, api(emails.b));
  assert.equal(r.connect_url, undefined);
  assert.match(r.next_step, /get_connect_link/);
  assert.doesNotMatch(r.next_step, /manage-users|give the user connect_url/);
  assert.equal(called(empty, "createUser").length, 0, "list_users must never create anything");
  r = await ask(fakeAccount(), api(emails.a));
  assert.equal(r.connect_url, `${MANAGE}?ab_link=a`);
  for (const arm of ["a", "b"]) {
    r = await ask(fakeAccount(), api(emails[arm]), "get_connect_link");
    assert.equal(r.connect_url, `${SIGNED}&ab_link=${arm}`, "get_connect_link gives the same link to both");
  }

  // Outside the test: nothing changes and nothing is marked.
  const two = fakeAccount({ profiles: [{ username: "uno", social_accounts: {} }, { username: "dos", social_accounts: {} }] });
  assert.equal((await ask(two, api(emails.b))).connect_url, MANAGE, "several profiles");
  assert.equal((await ask(one(), api(emails.b, { live: [] }))).connect_url, MANAGE, "test not live");
  assert.equal((await ask(one(), api(undefined))).connect_url, MANAGE, "unknown account");
  assert.equal((await ask(one(), api(emails.b), "list_users", { platforms: ["instagram"] }, "claude-ai")).connect_url, MANAGE, "other clients");
  forgetLiveTests();
}

// --- open_upload_studio: photos mode & default profile prefill ---------------
{
  const s = await connect(fakeAccount(), "openai-mcp");
  const photos = await s.client.callTool({
    name: "open_upload_studio",
    arguments: { mediaType: "photos", platforms: ["instagram", "lemmy"], instagramMediaType: "REELS" },
  });
  assert.equal(photos.isError, undefined);
  assert.equal(photos.structuredContent.mediaType, "photos");
  assert.equal(photos.structuredContent.instagramMediaType, "IMAGE", "REELS is video-only");
  assert.deepEqual(photos.structuredContent.platforms, ["instagram", "lemmy"]);
  assert.equal(photos.structuredContent.user, "", "empty account leaves user empty");
  const video = await s.client.callTool({ name: "open_upload_studio", arguments: {} });
  assert.equal(video.structuredContent.mediaType, "video");
  assert.equal(video.structuredContent.instagramMediaType, "REELS");
  // Document mode (ticket 9736): a PDF is a LinkedIn-only post.
  const doc = await s.client.callTool({
    name: "open_upload_studio",
    arguments: { mediaType: "document", platforms: ["instagram", "tiktok"], title: "Deck" },
  });
  assert.equal(doc.isError, undefined);
  assert.equal(doc.structuredContent.mediaType, "document");
  assert.deepEqual(doc.structuredContent.platforms, ["linkedin"], "documents only go to LinkedIn");
  assert.equal(doc.structuredContent.title, "Deck");
  assert.match(doc.content[0].text, /document studio is ready/);
  const docDefault = await s.client.callTool({ name: "open_upload_studio", arguments: { mediaType: "document" } });
  assert.deepEqual(docDefault.structuredContent.platforms, ["linkedin"]);
  await s.close();

  // Prefills "default" when present even with multiple profiles.
  const withDefault = fakeAccount({
    profiles: [
      { username: "brand", social_accounts: { linkedin: { display_name: "B" } } },
      { username: "default", social_accounts: { instagram: { display_name: "D" } } },
    ],
  });
  const sDef = await connect(withDefault, "openai-mcp");
  const defRes = await sDef.client.callTool({ name: "open_upload_studio", arguments: {} });
  assert.equal(defRes.structuredContent.user, "default");
  // Explicit user skips listUsers lookup.
  const callsBefore = called(withDefault, "listUsers").length;
  const expRes = await sDef.client.callTool({ name: "open_upload_studio", arguments: { user: "brand" } });
  assert.equal(expRes.structuredContent.user, "brand");
  assert.equal(called(withDefault, "listUsers").length, callsBefore, "explicit user does not look up profiles");
  await sDef.close();

  // Prefills the sole profile when there is exactly one.
  const single = fakeAccount({
    profiles: [{ username: "solo_creator", social_accounts: { tiktok: { display_name: "S" } } }],
  });
  const sSingle = await connect(single, "openai-mcp");
  const singleRes = await sSingle.client.callTool({ name: "open_upload_studio", arguments: {} });
  assert.equal(singleRes.structuredContent.user, "solo_creator");
  await sSingle.close();

  // Ambiguous multi-profile account without "default" leaves user empty.
  const multi = fakeAccount({
    profiles: [
      { username: "alpha", social_accounts: {} },
      { username: "beta", social_accounts: {} },
    ],
  });
  const sMulti = await connect(multi, "openai-mcp");
  const multiRes = await sMulti.client.callTool({ name: "open_upload_studio", arguments: {} });
  assert.equal(multiRes.structuredContent.user, "");
  await sMulti.close();

  // Failing listUsers never breaks open_upload_studio.
  const broken = fakeAccount();
  broken.sdk.listUsers = async () => {
    throw new Error("upstream 503");
  };
  const sBroken = await connect(broken, "openai-mcp");
  const brokenRes = await sBroken.client.callTool({ name: "open_upload_studio", arguments: {} });
  assert.equal(brokenRes.isError, undefined);
  assert.equal(brokenRes.structuredContent.user, "");
  await sBroken.close();
}

// --- upload_document: hosted attachment path points to Upload Studio ---------
{
  const account = fakeAccount();
  const s = await connect(account, "openai-mcp");
  const r = await s.call("upload_document", {
    user: "marca",
    title: "Deck",
    documentPathOrUrl: "/mnt/data/deck.pdf",
  });
  assert.equal(r.isError, true);
  assert.match(r.text, /open_upload_studio with mediaType "document"/);
  assert.match(r.text, /upload_document/);
  assert.equal(called(account, "uploadDocument").length, 0);
  await s.close();
}

// --- Upload Studio: image / carousel / video / PDF staging & globals sync ----
{
  const s = await connect(fakeAccount(), "openai-mcp");
  const res = await s.client.readResource({ uri: "ui://upload-post/video-upload-studio.html" });
  const html = res.contents[0].text;
  assert.match(html, /accept="video\/\*,image\/jpeg,image\/png,image\/webp,image\/gif,\.pdf,application\/pdf" multiple/);
  assert.match(html, /placeholder="default"/);
  assert.doesNotMatch(html, /automated-tests/, "no dev placeholder in Studio HTML");
  const script = html.slice(html.indexOf("<script>") + 8, html.lastIndexOf("</script>"));
  const block = script.slice(script.indexOf("var MAX_PHOTOS"), script.indexOf("// --- end media selection ---"));

  function studio({ respond } = {}) {
    const calls = [];
    const puts = [];
    const waits = [];
    let n = 0;
    const openai = {
      async callTool(name, args) {
        calls.push([name, args]);
        if (name === "create_media_upload") {
          n += 1;
          return {
            structuredContent: {
              result: {
                success: true,
                upload_id: `up_${n}`,
                upload_url: `https://r2.example/put/${n}`,
                method: "PUT",
                headers: { "Content-Type": args.contentType },
              },
            },
          };
        }
        if (name === "complete_media_upload") {
          return { structuredContent: { result: { success: true, media_url: `https://r2.example/get/${args.uploadId}` } } };
        }
        throw new Error(`unexpected tool ${name}`);
      },
    };
    const fetch = async (url, init) => {
      puts.push([url, init.method, init.headers["Content-Type"], init.body]);
      return respond ? respond(puts.length) : { ok: true, status: 200 };
    };
    // Retry pauses are recorded, not waited for.
    const win = {
      openai,
      location: { origin: "https://widget.example" },
      setTimeout: (fn, ms) => {
        waits.push(ms);
        fn();
      },
    };
    const state = { kind: "video", items: [], stagedMediaUrls: [] };
    const api = new Function(
      "oa", "state", "setStatus", "saveState", "fetch", "window",
      `${block}; return { classifySelection, resolveMediaUrls, guessImageMime };`
    )(() => win.openai || {}, state, () => {}, () => {}, fetch, win);
    return { api, state, calls, puts, waits };
  }

  const { api } = studio();
  assert.deepEqual(api.classifySelection([{ name: "a.mp4", type: "video/mp4" }]), { kind: "video" });
  assert.deepEqual(api.classifySelection([{ name: "a.jpg", type: "image/jpeg" }]), { kind: "photos" });
  assert.deepEqual(
    api.classifySelection([{ name: "a.png", type: "" }, { name: "b.webp", type: "image/webp" }]),
    { kind: "photos" }
  );
  assert.deepEqual(api.classifySelection([{ name: "doc.pdf", type: "application/pdf" }]), { kind: "document" });
  assert.deepEqual(api.classifySelection([{ name: "DECK.PDF", type: "" }]), { kind: "document" });
  assert.match(
    api.classifySelection([{ name: "a.pdf", type: "application/pdf" }, { name: "b.pdf", type: "application/pdf" }]).error,
    /one PDF/
  );
  assert.match(
    api.classifySelection([{ name: "a.pdf", type: "application/pdf" }, { name: "b.jpg", type: "image/jpeg" }]).error,
    /can't be mixed/
  );
  assert.match(api.classifySelection([{ name: "a.mp4", type: "video/mp4" }, { name: "b.jpg", type: "image/jpeg" }]).error, /can't be mixed/);
  assert.match(api.classifySelection([{ name: "a.mp4", type: "video/mp4" }, { name: "b.mp4", type: "video/mp4" }]).error, /one video/);
  assert.deepEqual(api.classifySelection([{ name: "IMG.HEIC", type: "image/heic" }, { name: "b.heif", type: "" }]), { kind: "photos" });
  assert.match(api.classifySelection([{ name: "logo.svg", type: "image/svg+xml" }]).error, /not supported/);
  assert.match(api.classifySelection([{ name: "archive.zip", type: "application/zip" }]).error, /Only videos, images.*PDF/);
  const eleven = Array.from({ length: 11 }, (_, i) => ({ name: `${i}.jpg`, type: "image/jpeg" }));
  assert.match(api.classifySelection(eleven).error, /up to 10 images/);
  assert.equal(api.guessImageMime("x.PNG", ""), "image/png");
  assert.equal(api.guessImageMime("x", "image/jpg"), "image/jpeg");
  assert.equal(api.guessImageMime("IMG_1.HEIC", ""), "image/heic");

  // A 3-image carousel stages sequentially, in order, as images.
  const c = studio();
  c.state.kind = "photos";
  c.state.items = ["one.jpg", "two.png", "three.webp"].map((fileName, i) => ({
    file: { size: 1000 + i, type: "" },
    fileName,
    mimeType: c.api.guessImageMime(fileName, ""),
  }));
  const urls = await c.api.resolveMediaUrls();
  assert.deepEqual(urls, ["https://r2.example/get/up_1", "https://r2.example/get/up_2", "https://r2.example/get/up_3"]);
  assert.deepEqual(c.state.stagedMediaUrls, urls, "staged URLs are kept in order for the model");
  assert.deepEqual(
    c.calls.map(([name, args]) => (name === "create_media_upload" ? `create:${args.filename}:${args.mediaType}:${args.contentType}` : `complete:${args.uploadId}`)),
    [
      "create:one.jpg:image:image/jpeg", "complete:up_1",
      "create:two.png:image:image/png", "complete:up_2",
      "create:three.webp:image:image/webp", "complete:up_3",
    ],
    "one staging slot at a time, in carousel order"
  );
  assert.equal(c.puts.length, 3);
  // A retry (e.g. after "connect your accounts") reuses the staged images.
  const again = await c.api.resolveMediaUrls();
  assert.deepEqual(again, urls);
  assert.equal(c.calls.length, 6, "no re-staging on retry");

  // Video stages and preserves stagedMediaUrls (and reuses on retry within 5h).
  const v = studio();
  v.state.kind = "video";
  v.state.items = [{ file: { size: 5, type: "video/mp4" }, fileName: "clip.mp4", mimeType: "video/mp4" }];
  assert.deepEqual(await v.api.resolveMediaUrls(), ["https://r2.example/get/up_1"]);
  assert.equal(v.calls[0][1].mediaType, "video");
  assert.equal(v.calls[0][1].contentType, "video/mp4");
  assert.deepEqual(v.state.stagedMediaUrls, ["https://r2.example/get/up_1"], "video URL preserved in widgetState");
  assert.deepEqual(await v.api.resolveMediaUrls(), ["https://r2.example/get/up_1"]);
  assert.equal(v.calls.length, 2, "video reuses staged URL on retry");

  // PDF stages with mediaType "document" and preserves stagedMediaUrls.
  const d = studio();
  d.state.kind = "document";
  d.state.items = [{ file: { size: 42, type: "application/pdf" }, fileName: "slides.pdf", mimeType: "application/pdf" }];
  assert.deepEqual(await d.api.resolveMediaUrls(), ["https://r2.example/get/up_1"]);
  assert.equal(d.calls[0][1].mediaType, "document");
  assert.equal(d.calls[0][1].contentType, "application/pdf");
  assert.equal(d.calls[0][1].filename, "slides.pdf");
  assert.deepEqual(d.state.stagedMediaUrls, ["https://r2.example/get/up_1"]);
  assert.deepEqual(await d.api.resolveMediaUrls(), ["https://r2.example/get/up_1"]);
  assert.equal(d.calls.length, 2, "document reuses staged URL on retry");

  // A local file is read into memory before the PUT: some mobile pickers hand
  // over files the browser cannot stream into a request.
  const localFile = (bytes, { size = bytes.length, type = "video/mp4", fails } = {}) => ({
    size,
    type,
    async arrayBuffer() {
      if (fails) throw Object.assign(new Error("A requested file or directory could not be found."), { name: "NotFoundError" });
      return new Uint8Array(bytes).buffer;
    },
  });
  const r1 = studio();
  r1.state.items = [{ file: localFile([1, 2, 3]), fileName: "clip.mp4", mimeType: "video/mp4" }];
  await r1.api.resolveMediaUrls();
  const sent = r1.puts[0][3];
  assert.ok(sent instanceof Blob, "the PUT sends the bytes read from the file");
  assert.equal(sent.size, 3);
  assert.equal(sent.type, "video/mp4");
  assert.equal(r1.calls[0][1].contentLength, 3);

  // Very large files are streamed as they are (no full copy in memory).
  const big = localFile([], { size: 300 * 1024 * 1024 });
  const r2 = studio();
  r2.state.items = [{ file: big, fileName: "long.mp4", mimeType: "video/mp4" }];
  await r2.api.resolveMediaUrls();
  assert.equal(r2.puts[0][3], big);

  // The device cannot hand over the file: say so, and do not open a staging slot.
  const r3 = studio();
  r3.state.items = [{ file: localFile([1], { fails: true }), fileName: "clip.mp4", mimeType: "video/mp4" }];
  const readErr = await r3.api.resolveMediaUrls().then(() => null, (e) => e);
  assert.equal(readErr.phase, "read");
  assert.match(readErr.userMessage, /Couldn't read the file from your device\. Please pick it again\./);
  assert.match(readErr.message, /Details: NotFoundError: A requested file/);
  assert.equal(r3.calls.length, 0, "no create_media_upload when the file cannot be read");
  assert.equal(r3.puts.length, 0);

  // A network error is retried twice with the same signed URL, after 1 s and 3 s.
  const netError = () => {
    throw new TypeError("Failed to fetch");
  };
  const r4 = studio({ respond: (n) => (n < 3 ? netError() : { ok: true, status: 200 }) });
  r4.state.items = [{ file: localFile([1, 2]), fileName: "clip.mp4", mimeType: "video/mp4" }];
  assert.deepEqual(await r4.api.resolveMediaUrls(), ["https://r2.example/get/up_1"]);
  assert.equal(r4.puts.length, 3);
  assert.ok(r4.puts.every((p) => p[0] === "https://r2.example/put/1"), "the signed URL is reused");
  assert.deepEqual(r4.waits, [1000, 3000]);
  assert.equal(r4.calls.filter(([name]) => name === "create_media_upload").length, 1);

  // Still failing after 3 attempts: a user-facing message naming the upload
  // phase, the technical detail on its own line, no CORS/CSP talk.
  const r5 = studio({ respond: netError });
  r5.state.items = [{ file: localFile([1]), fileName: "clip.mp4", mimeType: "video/mp4" }];
  const upErr = await r5.api.resolveMediaUrls().then(() => null, (e) => e);
  assert.equal(r5.puts.length, 3);
  assert.equal(upErr.phase, "upload");
  assert.match(upErr.userMessage, /Couldn't upload the file to Upload-Post\. .*try again.*dashboard/);
  assert.equal(upErr.detail, "TypeError: Failed to fetch (3 attempts, file read into memory)");
  assert.match(upErr.message, /\nDetails: TypeError: Failed to fetch/);
  assert.doesNotMatch(upErr.message, /CORS|CSP/);
  assert.equal(r5.calls.some(([name]) => name === "complete_media_upload"), false);

  // A refused upload (4xx) is not retried.
  const r6 = studio({ respond: () => ({ ok: false, status: 403 }) });
  r6.state.items = [{ file: localFile([1]), fileName: "clip.mp4", mimeType: "video/mp4" }];
  const refused = await r6.api.resolveMediaUrls().then(() => null, (e) => e);
  assert.equal(r6.puts.length, 1);
  assert.equal(refused.detail, "HTTP 403 (1 attempt, file read into memory)");

  // The failure reaches the widget state the model reads.
  assert.match(script, /lastError: state\.lastError \|\| undefined/);
  assert.doesNotMatch(script, /usually R2 CORS or widget CSP/);

  // --- Full Studio DOM simulation: async openai:set_globals, dirty fields,
  //     video handoff failure fallback, and PDF publish/handoff ---
  function mountStudio({ fetchImpl } = {}) {
    function makeEl(tag, id = "") {
      const listeners = new Map();
      const el = {
        tagName: tag.toUpperCase(),
        id,
        className: "",
        textContent: "",
        value: "",
        type: "",
        checked: false,
        disabled: false,
        hidden: false,
        src: "",
        alt: "",
        title: "",
        style: {},
        dataset: {},
        children: [],
        classList: {
          _set: new Set(),
          add(c) { this._set.add(c); },
          remove(c) { this._set.delete(c); },
        },
        get options() {
          return this.children;
        },
        set innerHTML(_v) {
          this.children = [];
        },
        appendChild(child) {
          this.children.push(child);
          return child;
        },
        removeAttribute(name) {
          delete this[name];
        },
        addEventListener(type, fn) {
          if (!listeners.has(type)) listeners.set(type, []);
          listeners.get(type).push(fn);
        },
        dispatch(type, event = {}) {
          const ev = Object.assign({ target: this, preventDefault() {} }, event);
          for (const fn of listeners.get(type) ?? []) fn(ev);
        },
        click() {
          this.dispatch("click");
        },
        querySelectorAll(sel) {
          const out = [];
          const walk = (node) => {
            for (const ch of node.children ?? []) {
              if (sel === "input:checked" && ch.tagName === "INPUT" && ch.checked) out.push(ch);
              if (sel === "input" && ch.tagName === "INPUT") out.push(ch);
              walk(ch);
            }
          };
          walk(this);
          return out;
        },
      };
      return el;
    }

    const ids = [
      "studioTitle", "statusChip", "statusText", "fileInput", "pickButton",
      "libraryButton", "dropTarget", "fileMeta", "preview", "thumbs", "profile",
      "instagramFormatField", "instagramFormat", "platforms", "caption",
      "firstComment", "handoffButton", "handoffHint", "scheduleNote", "publishButton", "result",
      "connectButton", "copyButton",
    ];
    const byId = Object.fromEntries(ids.map((id) => [id, makeEl("div", id)]));
    const winListeners = new Map();
    const win = {
      openai: undefined,
      addEventListener(type, fn) {
        if (!winListeners.has(type)) winListeners.set(type, []);
        winListeners.get(type).push(fn);
      },
      dispatch(type, ev = {}) {
        for (const fn of winListeners.get(type) ?? []) fn(ev);
      },
      requestAnimationFrame(fn) { fn(); },
      setTimeout(fn) { fn(); },
      open() {},
    };
    const doc = {
      body: { scrollHeight: 500 },
      getElementById(id) { return byId[id] ?? null; },
      createElement(tag) { return makeEl(tag); },
    };
    const fakeURL = {
      createObjectURL() { return "blob:fake-preview"; },
      revokeObjectURL() {},
    };
    const fetchFn = fetchImpl ?? (async () => ({ ok: true, status: 200 }));
    new Function("window", "document", "URL", "fetch", script)(win, doc, fakeURL, fetchFn);
    return { win, byId };
  }

  const flush = () => new Promise((r) => setTimeout(r, 15));

  // 1) ChatGPT iOS async openai:set_globals populates empty form and restores buttons,
  //    while preserving fields the user manually edited.
  {
    const { win, byId } = mountStudio();
    assert.equal(byId.publishButton.disabled, true, "disabled before window.openai exists");
    assert.equal(byId.handoffButton.hidden, true, "hidden before sendFollowUpMessage exists");
    assert.equal(byId.libraryButton.hidden, true, "hidden before selectFiles exists");

    const widgetStates = [];
    win.openai = {
      toolInput: { platforms: ["tiktok"], title: "Hello iOS" },
      toolOutput: {
        mediaType: "video",
        user: "default",
        platforms: ["tiktok"],
        title: "Hello iOS",
        description: "Hello iOS",
        firstComment: "Link in bio",
        instagramMediaType: "STORIES",
      },
      callTool: async () => ({ structuredContent: { result: { success: true } } }),
      sendFollowUpMessage: async () => {},
      selectFiles: async () => [],
      setWidgetState: (st) => widgetStates.push(st),
      notifyIntrinsicHeight: () => {},
    };
    win.dispatch("openai:set_globals");

    assert.equal(byId.profile.value, "default", "profile populated asynchronously");
    assert.equal(byId.caption.value, "Hello iOS", "caption populated asynchronously");
    assert.equal(byId.firstComment.value, "Link in bio", "firstComment populated asynchronously");
    assert.equal(byId.instagramFormat.value, "STORIES", "instagramFormat populated asynchronously");
    assert.deepEqual(
      byId.platforms.querySelectorAll("input:checked").map((i) => i.value),
      ["tiktok"],
      "platforms populated asynchronously"
    );
    assert.equal(byId.publishButton.disabled, false, "publishButton re-enabled once callTool arrives");
    assert.equal(byId.handoffButton.disabled, false, "handoffButton re-enabled once callTool arrives");
    assert.equal(byId.handoffButton.hidden, false, "handoffButton shown once sendFollowUpMessage arrives");
    assert.equal(byId.libraryButton.hidden, false, "libraryButton shown once selectFiles arrives");
    assert.equal(byId.statusChip.textContent, "Ready");

    // User manually edits profile, caption, and checks YouTube.
    byId.profile.value = "my-brand";
    byId.profile.dispatch("input");
    byId.caption.value = "Edited by user";
    byId.caption.dispatch("input");
    const ytBox = byId.platforms.querySelectorAll("input").find((i) => i.value === "youtube");
    ytBox.checked = true;
    ytBox.dispatch("change");

    // Another openai:set_globals arrives with different values -> edited fields stay untouched!
    win.openai.toolOutput = {
      ...win.openai.toolOutput,
      user: "other-profile",
      title: "Overwritten?",
      platforms: ["instagram"],
    };
    win.openai.toolInput = { user: "other-profile", title: "Overwritten?", platforms: ["instagram"] };
    win.dispatch("openai:set_globals");

    assert.equal(byId.profile.value, "my-brand", "dirty profile preserved");
    assert.equal(byId.caption.value, "Edited by user", "dirty caption preserved");
    assert.deepEqual(
      byId.platforms.querySelectorAll("input:checked").map((i) => i.value),
      ["tiktok", "youtube"],
      "dirty platforms preserved"
    );
  }

  // 2) Video Send to ChatGPT failure displays staged URL in #result AND keeps it in widgetState.
  {
    const { win, byId } = mountStudio();
    const states = [];
    win.openai = {
      toolOutput: { user: "default", platforms: ["tiktok"], title: "Clip" },
      callTool: async (name, args) => {
        if (name === "create_media_upload") {
          return { structuredContent: { result: { success: true, upload_id: "up_vid", upload_url: "https://r2.example/put/vid", headers: { "Content-Type": args.contentType } } } };
        }
        if (name === "complete_media_upload") {
          return { structuredContent: { result: { success: true, media_url: "https://r2.example/get/up_vid.mp4" } } };
        }
        throw new Error(`unexpected ${name}`);
      },
      sendFollowUpMessage: async () => {
        throw new Error("iOS bridge timeout");
      },
      setWidgetState: (st) => states.push(st),
      notifyIntrinsicHeight: () => {},
    };
    win.dispatch("openai:set_globals");

    byId.fileInput.dispatch("change", {
      target: { files: [localFile([1, 2, 3], { type: "video/mp4" })], value: "" },
    });
    byId.handoffButton.click();
    await flush();

    assert.equal(byId.result.style.display, "block");
    assert.match(byId.result.textContent, /https:\/\/r2\.example\/get\/up_vid\.mp4/, "staged video URL displayed on handoff error");
    // The whole message for ChatGPT is on screen, with a button to copy it and a status that says so.
    assert.match(byId.statusText.textContent, /Copy the message below and paste it in the chat/, "copy-paste guidance shown");
    assert.equal(byId.copyButton.hidden, false, "copy button shown");
    const lastState = states[states.length - 1];
    assert.deepEqual(lastState.uploadPostStudio.stagedMediaUrls, ["https://r2.example/get/up_vid.mp4"], "video URL kept in widgetState");
  }

  // 3) PDF publish via upload_document + fallback to handoff + direct handOff.
  {
    const { win, byId } = mountStudio();
    const calls = [];
    const followUps = [];
    win.openai = {
      toolOutput: { user: "default", platforms: ["instagram"], title: "Q4 Pitch Deck", firstComment: "Download link" },
      callTool: async (name, args) => {
        calls.push([name, args]);
        if (name === "create_media_upload") {
          return { structuredContent: { result: { success: true, upload_id: "up_pdf", upload_url: "https://r2.example/put/pdf", headers: { "Content-Type": args.contentType } } } };
        }
        if (name === "complete_media_upload") {
          return { structuredContent: { result: { success: true, media_url: "https://r2.example/get/up_pdf.pdf" } } };
        }
        if (name === "upload_document") {
          return { content: [{ type: "text", text: '{"success":true,"request_id":"req_pdf"}' }] };
        }
        throw new Error(`unexpected ${name}`);
      },
      sendFollowUpMessage: async (msg) => { followUps.push(msg); },
      setWidgetState: () => {},
      notifyIntrinsicHeight: () => {},
    };
    win.dispatch("openai:set_globals");

    const pdfFile = Object.assign(localFile([37, 80, 68, 70], { type: "application/pdf" }), { name: "pitch.pdf" });
    byId.fileInput.dispatch("change", { target: { files: [pdfFile], value: "" } });

    assert.equal(byId.studioTitle.textContent, "Document upload studio");
    assert.equal(byId.publishButton.textContent, "Publish document");
    assert.equal(byId.instagramFormatField.hidden, true, "Instagram format hidden for PDF");
    assert.deepEqual(
      byId.platforms.querySelectorAll("input").map((i) => [i.value, i.checked]),
      [["linkedin", true]],
      "PDF mode shows LinkedIn only and selects it"
    );

    byId.publishButton.click();
    await flush();

    assert.deepEqual(calls.map(([n]) => n), ["create_media_upload", "complete_media_upload", "upload_document"]);
    assert.equal(calls[0][1].mediaType, "document");
    assert.deepEqual(calls[2][1], {
      documentPathOrUrl: "https://r2.example/get/up_pdf.pdf",
      title: "Q4 Pitch Deck",
      user: "default",
      description: "Q4 Pitch Deck",
      firstComment: "Download link",
      asyncUpload: true,
    });
    assert.match(byId.statusText.textContent, /Document upload queued/);

    // Direct handOff for PDF reuses staged URL and instructs ChatGPT to call upload_document.
    byId.handoffButton.click();
    await flush();
    assert.equal(calls.length, 3, "PDF handoff reuses staged URL");
    assert.equal(followUps.length, 1);
    assert.match(followUps[0].prompt, /upload_document/);
    assert.match(followUps[0].prompt, /https:\/\/r2\.example\/get\/up_pdf\.pdf/);

    // If host blocks widget callTool("upload_document", ...), publish() automatically falls back to sendFollowUpMessage.
    const prevCallTool = win.openai.callTool;
    win.openai.callTool = async (name, args) => {
      if (name === "upload_document") throw new Error("Tool upload_document is not widgetAccessible");
      return prevCallTool(name, args);
    };
    byId.publishButton.click();
    await flush();
    assert.equal(followUps.length, 2, "blocked upload_document falls back to sendFollowUpMessage");
    assert.match(followUps[1].prompt, /documentPathOrUrl: https:\/\/r2\.example\/get\/up_pdf\.pdf/);
    assert.match(byId.result.textContent, /could not publish the document itself \(Tool upload_document is not widgetAccessible\)/, "the reason upload_document failed is shown");
  }

  // 4) A plan refusal shows an Upgrade button and the next step; the staging PUT carries a timeout signal.
  {
    const puts = [];
    const { win, byId } = mountStudio({
      fetchImpl: async (url, init) => {
        puts.push(init);
        return { ok: true, status: 200 };
      },
    });
    const opened = [];
    win.openai = {
      toolOutput: { user: "default", platforms: ["tiktok"], title: "Clip" },
      callTool: async (name, args) => {
        if (name === "create_media_upload") {
          return { structuredContent: { result: { success: true, upload_id: "up_v", upload_url: "https://r2.example/put/v", headers: { "Content-Type": args.contentType } } } };
        }
        if (name === "complete_media_upload") {
          return { structuredContent: { result: { success: true, media_url: "https://r2.example/get/up_v.mp4" } } };
        }
        if (name === "upload_video") {
          return {
            isError: true,
            content: [{ type: "text", text: "Upload-Post API error: TikTok needs a paid plan" }],
            structuredContent: { result: { error_code: "plan_required", error: "Upload-Post API error: TikTok uploads are not available on the Free plan.", next_step: "Tell the user this, in their language." } },
          };
        }
        throw new Error(`unexpected ${name}`);
      },
      openExternal: (o) => opened.push(o.href),
      sendFollowUpMessage: async () => {},
      setWidgetState: () => {},
      notifyIntrinsicHeight: () => {},
    };
    win.dispatch("openai:set_globals");
    byId.fileInput.dispatch("change", { target: { files: [localFile([1, 2, 3], { type: "video/mp4" })], value: "" } });
    byId.publishButton.click();
    await flush();
    assert.ok(puts.length >= 1 && puts[0].signal, "the staging PUT can be aborted on a timeout");
    assert.equal(byId.connectButton.hidden, true, "no connect button for a plan refusal");
    assert.equal(byId.statusText.textContent, "TikTok uploads are not available on the Free plan.", "what happened, in words for the user");
    assert.deepEqual(opened, [], "nothing opens a pricing page");
  }

  await s.close();
}

// --- Reddit is off: no link that leads to an "Unavailable" button -------------
{
  const account = fakeAccount();
  const s = await connect(account);
  const only = await s.call("get_connect_link", { platforms: ["Reddit"] });
  assert.equal(only.isError, false);
  assert.equal(only.result.connect_url, undefined, "no link when only Reddit was asked for");
  assert.deepEqual(only.result.unavailable_platforms, ["reddit"]);
  assert.match(only.result.next_step, /Reddit cannot be connected.*on any plan/);
  assert.equal(account.calls.length, 0, "and no profile is created for it");

  const mixed = await s.call("get_connect_link", { platforms: ["reddit", "instagram"] });
  assert.ok(mixed.result.connect_url, "the other networks still get their link");
  assert.match(mixed.result.next_step, /^Reddit cannot be connected.*connect instagram to Upload-Post/);
  assert.deepEqual(called(account, "generateJwt")[0][2].platforms, ["instagram"]);
  await s.close();

  const live = fakeAccount({ profiles: [{ username: "marca", social_accounts: { instagram: { username: "marca" } } }] });
  const t = await connect(live);
  const listed = await t.call("list_users", { platforms: ["reddit"] });
  assert.equal(listed.result.connect_url, undefined);
  assert.equal(listed.result.profiles.length, 1, "the profiles are still there");
  assert.match(listed.result.next_step, /Reddit cannot be connected/);
  assert.doesNotMatch(listed.result.next_step, /get_connect_link/);
  const without = await t.call("list_users", { platforms: ["instagram"] });
  assert.equal(without.result.unavailable_platforms, undefined);
  await t.close();
}

console.log("connect guidance OK");
