// Hosted (multi-tenant) server: nothing a caller sends may make the process
// read one of its own files or fetch from inside its own network.
//
// 1. Any SDK argument naming a file of this machine is refused, whatever the
//    field is called (the list of "file" fields grows with every SDK release:
//    a hand-written list missed youtubeThumbnail, thumbnail and the Telegram
//    cover fields, and the server would have published its own files).
// 2. firstCommentMedia URLs are downloaded by the server itself, never from a
//    private, loopback or link-local address.
// 3. Calls that keep downloaded files in memory: only so many at the same time.
//
// Usage: npm run build && node scripts/check-hosted-guard.mjs
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import axios from "axios";

const {
  findServerPath,
  guardSdk,
  namesServerFile,
  registerOwnFile,
  releaseOwnFile,
  enterEmptyWorkDir,
  MAX_TEXT_VALUES,
  DOWNLOAD_MAX_BYTES,
  FIRST_COMMENT_MEDIA_MAX,
  FIRST_COMMENT_MEDIA_MAX_BYTES,
  isPublicAddress,
  publicOnlyLookup,
  downloadPublicUrl,
  resolveFirstCommentMedia,
  withFileSlot,
  FILE_CALLS_PER_KEY,
  FILE_CALLS,
  FIRST_COMMENT_CALLS,
  FIRST_COMMENT_CALLS_PER_KEY,
} = await import("../dist/hosted_guard.js");
const { safeUpload } = await import("../dist/connect.js");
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
  assert.throws(
    () => guarded.upload("https://cdn.example.com/v.mp4", { title: secret }),
    (err) => /`\[1\]\.title` is a file path on this server/.test(err.message) && /plain text/.test(err.message),
    "says what the value was taken for and what to do when it is text"
  );
  // A call cannot make the shared process stat an unbounded number of values.
  const many = Array.from({ length: MAX_TEXT_VALUES }, (_, i) => `tag${i}`);
  assert.equal(findServerPath({ tags: many }), undefined, "the largest accepted call passes");
  assert.throws(() => guarded.upload("https://cdn.example.com/v.mp4", { tags: [...many, "one more"] }), /smaller calls/);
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
    "100.64.0.2", "0.0.0.0", "224.0.0.1", "255.255.255.255", "::1", "::", "fe80::1", "fc00::1", "fd12::1",
    "::ffff:127.0.0.1", "::ffff:7f00:1", "::ffff:a9fe:a9fe", "64:ff9b::7f00:1", "[::1]", "not-an-ip", "",
    // An IPv4 carried by 6to4, Teredo or SIIT, and site-local addresses.
    "2002:7f00:1::", "2002:a00:1::1", "2001:0:4136:e378:8000:63bf:3fff:fdd2", "::ffff:0:127.0.0.1", "::ffff:0:7f00:1",
    "fec0::1",
  ]) {
    assert.equal(isPublicAddress(address), false, address);
  }
  for (const address of [
    "1.1.1.1", "8.8.8.8", "93.184.216.34", "172.32.0.1", "2606:4700:4700::1111", "::ffff:8.8.8.8",
    "2001:4860:4860::8888", "2a00:1450:4003:80f::200e", "2003::1",
  ]) {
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
      "http://100.64.0.2:8000/",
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

    // URLs are swapped for files or refused, on the hosted server and on the
    // user's machine (their localhost and network); a local path is left alone.
    const localPath = { firstCommentMedia: ["/home/me/photo.jpg"] };
    await resolveFirstCommentMedia(localPath);
    assert.deepEqual(localPath.firstCommentMedia, ["/home/me/photo.jpg"]);
    await assert.rejects(() =>
      resolveFirstCommentMedia({ firstCommentMedia: `http://127.0.0.1:${port}/x.jpg` })
    );
    const none = { title: "t" };
    await resolveFirstCommentMedia(none);
    assert.deepEqual(none, { title: "t" });
    assert.equal(hits, 0);
    // Each file is held in memory in the shared process: a call takes a few.
    const tooMany = Array.from({ length: FIRST_COMMENT_MEDIA_MAX + 1 }, (_, i) => `https://cdn.example.com/${i}.jpg`);
    await assert.rejects(
      () => resolveFirstCommentMedia({ firstCommentMedia: tooMany }),
      /at most/
    );
  } finally {
    inner.close();
  }

  // And what they add up to is bounded too: each download is stopped at what
  // is left of the total. The download itself is faked, with axios' own limit.
  const realGet = axios.get;
  // A server that never finishes is cut by a deadline of the whole download.
  axios.get = async (_url, { signal }) => {
    assert.ok(signal instanceof AbortSignal, "the download has a deadline");
    throw new Error("stop here");
  };
  await assert.rejects(() => resolveFirstCommentMedia({ firstCommentMedia: "https://cdn.example.com/slow.jpg" }), /could not download/);
  let served = 0;
  const serve = (bytes) => {
    served = 0;
    axios.get = async (_url, { maxContentLength }) => {
      if (bytes > maxContentLength) throw new Error(`maxContentLength size of ${maxContentLength} exceeded`);
      served += 1;
      return { data: Buffer.alloc(bytes), headers: { "content-type": "image/jpeg" } };
    };
  };
  const urls = (n) => Array.from({ length: n }, (_, i) => `https://cdn.example.com/${i}.jpg`);
  try {
    serve(10 * 1024 * 1024);
    const ten = { firstCommentMedia: urls(FIRST_COMMENT_MEDIA_MAX) };
    await resolveFirstCommentMedia(ten);
    assert.equal(ten.firstCommentMedia.length, FIRST_COMMENT_MEDIA_MAX, "ten images of 10 MB pass");
    assert.equal(ten.firstCommentMedia[0].filename, "0.jpg");
    serve(DOWNLOAD_MAX_BYTES);
    await resolveFirstCommentMedia({ firstCommentMedia: urls(2) });
    serve(DOWNLOAD_MAX_BYTES);
    await assert.rejects(
      () => resolveFirstCommentMedia({ firstCommentMedia: urls(FIRST_COMMENT_MEDIA_MAX) }),
      new RegExp(`add up to at most ${FIRST_COMMENT_MEDIA_MAX_BYTES / (1024 * 1024)} MB`)
    );
    assert.equal(served, 2, "the file that goes over is not taken into memory");
    serve(DOWNLOAD_MAX_BYTES + 1);
    await assert.rejects(
      () => resolveFirstCommentMedia({ firstCommentMedia: urls(1) }),
      (err) => /of at most 50 MB\.$/.test(err.message),
      "one file too large is told its own limit only"
    );
  } finally {
    axios.get = realGet;
  }

  // --- 4b. Calls that hold files at the same time ----------------------------
  {
    const caller = (keyId, allowLocalFiles = false) => ({ keyId, allowLocalFiles });
    const waiting = [];
    let running = 0;
    const work = () => new Promise((resolve) => {
      running += 1;
      waiting.push(() => { running -= 1; resolve("sent"); });
    });
    const start = (client, args, times) => Array.from({ length: times }, () => withFileSlot(client, args, work));
    const release = () => waiting.splice(0).forEach((done) => done());
    const comment = { platformOptions: { firstCommentMedia: ["https://cdn.example.com/1.jpg"] } };
    const cover = { coverFile: { download_url: "https://files.example.com/1", file_id: "f1" } };

    // One key: up to its limit at once, more once those end. Others do not notice.
    let open = start(caller("a"), cover, FILE_CALLS_PER_KEY);
    await assert.rejects(() => withFileSlot(caller("a"), cover, work), /Too many calls with files/);
    open.push(...start(caller("b"), cover, 1));
    // What downloads nothing here is never counted, and stdio has no limit.
    open.push(...start(caller("a"), { title: "t", platformOptions: {} }, 5));
    open.push(...start(caller("a"), { videoFile: cover.coverFile, photoFiles: [cover.coverFile] }, 5));
    open.push(...start(caller("a", true), comment, 5));
    assert.equal(running, FILE_CALLS_PER_KEY + 16);
    release();
    assert.ok((await Promise.all(open)).every((r) => r === "sent"));
    await assert.rejects(() => withFileSlot(caller("a"), cover, async () => { throw new Error("API down"); }), /API down/);
    open = start(caller("a"), cover, FILE_CALLS_PER_KEY);
    assert.equal(running, FILE_CALLS_PER_KEY, "a call that ended, well or not, leaves its place");
    release();
    await Promise.all(open);

    // Many keys together have a limit too, and posts without files do not notice it.
    open = Array.from({ length: FILE_CALLS }, (_, i) => withFileSlot(caller(`k${i}`), cover, work));
    await assert.rejects(() => withFileSlot(caller("new"), cover, work), /Too many calls with files/);
    open.push(...start(caller("new"), { title: "t" }, 1));
    assert.equal(running, FILE_CALLS + 1);
    release();
    await Promise.all(open);

    // One key cannot take every place of the first comment files.
    open = start(caller("a"), comment, FIRST_COMMENT_CALLS_PER_KEY);
    await assert.rejects(() => withFileSlot(caller("a"), comment, work), /Too many calls with files/);
    open.push(...start(caller("b"), comment, 1));
    assert.equal(running, FIRST_COMMENT_CALLS_PER_KEY + 1);
    release();
    await Promise.all(open);

    // First comment files, the heavy ones, have a lower one.
    open = Array.from({ length: FIRST_COMMENT_CALLS }, (_, i) => withFileSlot(caller(`k${i}`), comment, work));
    await assert.rejects(() => withFileSlot(caller("new"), comment, work), /Too many calls with files/);
    open.push(...start(caller("new"), cover, 1));
    // An empty first comment downloads nothing: it goes out and takes no place.
    for (const firstCommentMedia of [[], "", null, [""]]) {
      open.push(...start(caller("new"), { firstCommentMedia, platformOptions: { firstCommentMedia } }, 1));
    }
    assert.equal(running, FIRST_COMMENT_CALLS + 5, "the other calls are not affected");

    // The publishing tools go through it.
    let handled = 0;
    const tool = safeUpload(hosted, async () => { handled += 1; return { success: true }; });
    const busy = await tool({ user: "u", platforms: ["x"], ...comment });
    assert.ok(busy.isError && /call it again in a few seconds/.test(busy.content[0].text), JSON.stringify(busy));
    assert.equal(handled, 0);
    assert.ok(!(await tool({ user: "u", platforms: ["x"], title: "t" })).isError, "a post without files goes out");
    release();
    await Promise.all(open);
    assert.ok(!(await tool({ user: "u", platforms: ["x"], ...comment })).isError);
    assert.equal(handled, 2);
  }

  // --- 5. Plain text is never taken for a file ------------------------------
  // The process starts next to its own files (package.json, README.md, LICENSE,
  // dist/): a post titled "README.md" used to be refused. The hosted server
  // works from an empty directory, where no relative name exists.
  const startDir = process.cwd();
  const ownNames = ["package.json", "README.md", "LICENSE", "dist/hosted_guard.js"].filter((n) => existsSync(n));
  assert.ok(ownNames.includes("package.json"), "run from the repository root");
  for (const name of ownNames) assert.equal(findServerPath({ title: name }), "title", `${name} before`);
  const workDir = enterEmptyWorkDir();
  try {
    assert.ok(workDir && process.cwd() !== startDir, "moved to a new directory");
    assert.deepEqual(readdirSync(workDir), [], "which is empty");
    for (const name of [...ownNames, "./package.json", "node_modules/upload-post/index.js", "LICENSE "]) {
      assert.equal(findServerPath({ title: name, description: name, caption: name }), undefined, `${name} after`);
    }
    const textHosted = new UploadPostMcpClient({ apiKey: "k", allowLocalFiles: false, baseUrl: "http://127.0.0.1:9" });
    for (const name of ownNames) {
      // Not refused by the guard: the call goes on to the (unreachable) API.
      await assert.rejects(
        async () => textHosted.sdk.uploadText({ user: "u", platforms: ["x"], title: name }),
        (err) => !/file path|cannot read/.test(err.message),
        `${name} as a title reaches the API`
      );
    }
    // Real files are still refused: absolute, and relative ones that climb out.
    assert.equal(findServerPath({ thumbnail: secret }), "thumbnail");
    assert.equal(findServerPath({ thumbnail: join(startDir, "package.json") }), "thumbnail");
    assert.equal(findServerPath({ thumbnail: `../${basename(dir)}/secret.env` }), "thumbnail");
    if (process.getuid?.() !== 0) {
      assert.throws(() => writeFileSync(join(workDir, "x"), "x"), "nothing can be written there");
    }
  } finally {
    process.chdir(startDir);
    if (workDir) rmSync(workDir, { recursive: true, force: true });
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
