// Hosted (multi-tenant) server: nothing a caller sends may make the process
// read one of its own files or fetch from inside its own network.
//
// 1. Any SDK argument naming a file of this machine is refused, whatever the
//    field is called (the list of "file" fields grows with every SDK release:
//    a hand-written list missed youtubeThumbnail, thumbnail and the Telegram
//    cover fields, and the server would have published its own files).
// 2. firstCommentMedia URLs are downloaded by the server itself, never from a
//    private, loopback or link-local address.
//
// Usage: npm run build && node scripts/check-hosted-guard.mjs
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const {
  findServerPath,
  guardSdk,
  namesServerFile,
  registerOwnFile,
  releaseOwnFile,
  isPublicAddress,
  publicOnlyLookup,
  downloadPublicUrl,
  resolveFirstCommentMedia,
} = await import("../dist/hosted_guard.js");
const { UploadPostMcpClient } = await import("../dist/client.js");

const dir = mkdtempSync(join(tmpdir(), "uppost-guard-"));
const secret = join(dir, "secret.env");
writeFileSync(secret, "TOKEN=do-not-publish\n");

function lookup(host) {
  return new Promise((resolve) => publicOnlyLookup(host, { all: true }, (err, list) => resolve({ err, list })));
}

async function main() {
  // --- 1. What counts as a server file -------------------------------------
  assert.equal(namesServerFile(secret), true);
  assert.equal(namesServerFile("/proc/self/environ") || process.platform !== "linux", true);
  assert.equal(namesServerFile("https://cdn.example.com/a.jpg"), false);
  assert.equal(namesServerFile("HTTP://cdn.example.com/a.jpg"), false);
  assert.equal(namesServerFile(dir), false, "a directory cannot be read as a file");
  assert.equal(namesServerFile(join(dir, "missing.txt")), false);
  assert.equal(namesServerFile("A caption that says /etc/hosts is a file"), false);
  assert.equal(namesServerFile("line one\n" + secret), false);
  assert.equal(namesServerFile(""), false);

  // Any depth, any key name (the ones the hand-written list missed included).
  for (const options of [
    { youtubeThumbnail: secret },
    { thumbnail: secret },
    { telegramCover: secret },
    { telegram_thumbnail: secret },
    { telegramLivePhotoPhoto: secret },
    { anythingNewTheSdkMayAdd: secret },
    { youtubeSubtitles: [{ language: "en", file: secret }] },
    { nested: { deeper: [{ file: secret }] } },
  ]) {
    assert.ok(findServerPath(["https://cdn.example.com/v.mp4", options]), JSON.stringify(Object.keys(options)));
  }
  assert.equal(findServerPath([secret, {}]), "[0]");
  assert.equal(findServerPath({ title: "hello", user: "brand", platforms: ["x"], media: Buffer.from("x") }), undefined);
  assert.equal(
    findServerPath({ firstCommentMedia: [{ buffer: Buffer.from("x"), filename: "package.json" }] }),
    undefined,
    "the label of bytes already in memory is not a path"
  );
  assert.equal(findServerPath({ telegramCover: "AgACAgQAAxkBAAIB-file-id" }), undefined, "a Telegram file_id passes");

  // The one file the server writes itself (inline upload) passes while registered.
  registerOwnFile(secret);
  assert.equal(findServerPath([secret, {}]), undefined);
  releaseOwnFile(secret);
  assert.equal(findServerPath([secret, {}]), "[0]");

  // --- 2. The proxy in front of the SDK ------------------------------------
  const calls = [];
  const fake = {
    baseUrl: "x",
    upload(media, options) {
      calls.push(["upload", media, options]);
      return this._send(media);
    },
    _send(media) {
      return `sent:${media}`;
    },
  };
  const guarded = guardSdk(fake);
  assert.equal(guarded.upload("https://cdn.example.com/v.mp4", { title: "t" }), "sent:https://cdn.example.com/v.mp4");
  assert.throws(() => guarded.upload("https://cdn.example.com/v.mp4", { thumbnail: secret }), /cannot read file paths/);
  assert.throws(() => guarded.upload(secret, {}), /cannot read file paths/);
  assert.equal(calls.length, 1, "a refused call never reaches the SDK");
  guarded.baseUrl = "https://api.example.com";
  assert.equal(fake.baseUrl, "https://api.example.com", "plain properties still go through");
  assert.equal(guarded._send("x"), "sent:x", "private methods are not wrapped");

  // The real client: hosted refuses before any request, stdio is untouched.
  const hosted = new UploadPostMcpClient({ apiKey: "k", allowLocalFiles: false, baseUrl: "http://127.0.0.1:9" });
  assert.throws(
    () => hosted.sdk.upload("https://cdn.example.com/v.mp4", { user: "u", platforms: ["youtube"], title: "t", youtubeThumbnail: secret }),
    (err) => /youtubeThumbnail/.test(err.message) && !err.message.includes(secret),
    "names the field, not the path"
  );
  assert.throws(() => hosted.sdk.uploadText({ user: "u", platforms: ["telegram"], title: "t", telegramCover: secret }));
  assert.equal(hosted.sdk.baseUrl, "http://127.0.0.1:9", "baseUrl still reaches the SDK");
  const local = new UploadPostMcpClient({ apiKey: "k", allowLocalFiles: true });
  assert.equal(Object.getPrototypeOf(local.sdk).constructor.name, "UploadPost");
  assert.notEqual(local.sdk.upload, hosted.sdk.upload, "stdio keeps the SDK as it is");

  // --- 3. Public addresses only --------------------------------------------
  for (const address of [
    "127.0.0.1", "10.1.2.3", "172.16.0.1", "172.31.255.254", "192.168.1.1", "169.254.169.254", "100.64.0.1",
    "100.117.9.37", "0.0.0.0", "224.0.0.1", "255.255.255.255", "::1", "::", "fe80::1", "fc00::1", "fd12::1",
    "::ffff:127.0.0.1", "::ffff:7f00:1", "::ffff:a9fe:a9fe", "64:ff9b::7f00:1", "[::1]", "not-an-ip", "",
  ]) {
    assert.equal(isPublicAddress(address), false, address);
  }
  for (const address of ["1.1.1.1", "8.8.8.8", "93.184.216.34", "172.32.0.1", "2606:4700:4700::1111", "::ffff:8.8.8.8"]) {
    assert.equal(isPublicAddress(address), true, address);
  }
  const loopback = await lookup("localhost");
  assert.ok(loopback.err && !loopback.list, "a name that resolves to loopback is refused at connect time");

  // --- 4. Downloads on behalf of a caller ----------------------------------
  let hits = 0;
  const inner = createServer((req, res) => {
    hits += 1;
    res.end("internal-secret-body");
  });
  await new Promise((resolve) => inner.listen(0, "127.0.0.1", resolve));
  const port = inner.address().port;
  try {
    for (const url of [
      `http://127.0.0.1:${port}/x.jpg`,
      `http://localhost:${port}/x.jpg`,
      `http://[::1]:${port}/x.jpg`,
      `http://[::ffff:127.0.0.1]:${port}/x.jpg`,
      `http://2130706433:${port}/x.jpg`,
      "http://169.254.169.254/latest/meta-data/",
      "http://100.117.9.37:8000/",
      "file:///etc/hosts",
      "gopher://127.0.0.1/",
      "not a url",
    ]) {
      await assert.rejects(
        () => downloadPublicUrl(url, "firstCommentMedia"),
        (err) => /firstCommentMedia/.test(err.message) && !/internal-secret-body|ECONNREFUSED|127\.0\.0\.1/.test(err.message),
        url
      );
    }
    assert.equal(hits, 0, "nothing inside the network was requested");

    // Hosted: URLs are swapped for files (or refused); stdio: left for the SDK.
    const stdioOptions = { firstCommentMedia: [`http://127.0.0.1:${port}/x.jpg`] };
    await resolveFirstCommentMedia({ allowLocalFiles: true }, stdioOptions);
    assert.deepEqual(stdioOptions.firstCommentMedia, [`http://127.0.0.1:${port}/x.jpg`]);
    await assert.rejects(() =>
      resolveFirstCommentMedia({ allowLocalFiles: false }, { firstCommentMedia: `http://127.0.0.1:${port}/x.jpg` })
    );
    const none = { title: "t" };
    await resolveFirstCommentMedia({ allowLocalFiles: false }, none);
    assert.deepEqual(none, { title: "t" });
    assert.equal(hits, 0);
  } finally {
    inner.close();
  }

  console.log("check-hosted-guard: OK");
}

main()
  .then(() => {
    rmSync(dir, { recursive: true, force: true });
    process.exit(0);
  })
  .catch((err) => {
    rmSync(dir, { recursive: true, force: true });
    console.error(err);
    process.exit(1);
  });
