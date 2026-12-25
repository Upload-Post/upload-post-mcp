import { chmodSync, mkdtempSync, statSync } from "node:fs";
import dns from "node:dns";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import axios from "axios";

/**
 * Guards for the hosted (multi-tenant) server, where the disk and the network
 * the process sees are the server's, never the caller's.
 *
 * 1. `guardSdk`: the `upload-post` SDK opens as a local file any value of a
 *    "file" field that is not an http(s) URL, and which fields those are grows
 *    with every SDK release (`thumbnail`, `telegramCover`, DM files, …). Listing
 *    them tool by tool missed some, and a caller could have the server publish
 *    one of its own files. Every call into the SDK now goes through a proxy that
 *    refuses any argument naming something that exists on this machine.
 *    So that plain text is never taken for one ("README.md" as a title, when
 *    the process runs next to its own README.md), the hosted server works
 *    from an empty directory (`enterEmptyWorkDir`): no relative name exists
 *    there, for the guard or for the SDK.
 * 2. `downloadPublicUrl`: the SDK downloads `firstCommentMedia` URLs from the
 *    process that runs it. Here that would be a request from inside our network
 *    to whatever host the caller names, so the hosted server downloads those
 *    itself, refusing private, loopback, link-local and other reserved
 *    addresses at connect time (redirects included).
 */

/** Paths this process wrote itself (inline uploads) and may hand to the SDK. */
const ownFiles = new Set<string>();

export function registerOwnFile(path: string): void {
  ownFiles.add(path);
}

export function releaseOwnFile(path: string): void {
  ownFiles.delete(path);
}

export function isOwnFile(path: string): boolean {
  return ownFiles.has(path);
}

const MAX_PATH_CHARS = 4096;
const MAX_DEPTH = 8;
// Every text value of a call costs one stat (about 2 µs). A request body may
// hold millions, and the stats run on the event loop every tenant shares.
export const MAX_TEXT_VALUES = 50_000;

/**
 * Hosted server only, once at start: work from a new, empty, read-only
 * directory, so that no relative name ("LICENSE", "package.json", "dist/x.js")
 * names a file. The server reads its own files by module path, never by a path
 * relative to the working directory. Returns the directory, or undefined when
 * it could not be set up (the guard then works as before: safe, but a text
 * equal to a file name of the old working directory is refused).
 */
export function enterEmptyWorkDir(): string | undefined {
  try {
    const dir = mkdtempSync(join(tmpdir(), "uppost-cwd-"));
    chmodSync(dir, 0o500);
    process.chdir(dir);
    return dir;
  } catch (err) {
    process.stderr.write(
      `[upload-post-mcp] could not move to an empty working directory: ${(err as Error)?.message ?? err}\n`
    );
    return undefined;
  }
}

function isHttpUrl(value: string): boolean {
  return /^https?:\/\//i.test(value);
}

/** True when `value` names something on this machine that a read would open. */
export function namesServerFile(value: string): boolean {
  if (!value || value.length > MAX_PATH_CHARS || value.includes("\n") || value.includes("\0")) return false;
  if (isHttpUrl(value) || ownFiles.has(value)) return false;
  try {
    const stat = statSync(value, { throwIfNoEntry: false });
    // Directories cannot be read as a file; anything else (regular files,
    // devices, pipes, /proc entries) can.
    return Boolean(stat && !stat.isDirectory());
  } catch {
    return false;
  }
}

/**
 * Where in `value` (arguments of an SDK call) a server file is named, as a
 * dotted path for the error message; undefined when there is none.
 */
export function findServerPath(
  value: unknown,
  where = "",
  depth = 0,
  budget: { left: number } = { left: MAX_TEXT_VALUES }
): string | undefined {
  if (typeof value === "string") {
    if (budget.left-- <= 0) throw new TooManyValuesError();
    return namesServerFile(value) ? where || "value" : undefined;
  }
  if (!value || typeof value !== "object" || depth > MAX_DEPTH) return undefined;
  if (Buffer.isBuffer(value) || ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return undefined;
  if (typeof (value as { pipe?: unknown }).pipe === "function") return undefined;
  // { buffer, filename }: bytes already in memory (see downloadPublicUrl); the name is only a label.
  if (Buffer.isBuffer((value as { buffer?: unknown }).buffer)) return undefined;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      const hit = findServerPath(value[i], `${where}[${i}]`, depth + 1, budget);
      if (hit) return hit;
    }
    return undefined;
  }
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    const hit = findServerPath(item, where ? `${where}.${key}` : key, depth + 1, budget);
    if (hit) return hit;
  }
  return undefined;
}

export const SERVER_PATH_MESSAGE =
  "This hosted server cannot read file paths: pass a public http(s) URL. To publish a file from the user's device, " +
  "stage it first (create_media_upload, or open_upload_studio in ChatGPT) and pass the returned media_url.";

/** What a refused call is told: `where` is the argument that holds the path. */
export function serverPathError(where: string): Error {
  return new Error(
    `\`${where}\` is a file path on this server, not a public URL. ${SERVER_PATH_MESSAGE} ` +
      "If that value is meant as plain text, word it differently."
  );
}

export class TooManyValuesError extends Error {
  constructor() {
    super(`This call carries more than ${MAX_TEXT_VALUES} text values: send them in several smaller calls.`);
    this.name = "TooManyValuesError";
  }
}

/**
 * The SDK, with every public method refusing arguments that name a file of
 * this machine. Private (`_x`) methods are reached through `this` on the real
 * object and are not wrapped.
 */
export function guardSdk<T extends object>(sdk: T): T {
  return new Proxy(sdk, {
    get(target, prop) {
      const member = Reflect.get(target, prop, target);
      if (typeof member !== "function" || typeof prop !== "string" || prop.startsWith("_") || prop === "constructor") {
        return member;
      }
      return (...args: unknown[]) => {
        const hit = findServerPath(args.length === 1 ? args[0] : args, "");
        if (hit) throw serverPathError(hit);
        return (member as (...a: unknown[]) => unknown).apply(target, args);
      };
    },
  });
}

// ---------------------------------------------------------------------------
// Downloads on behalf of a caller
// ---------------------------------------------------------------------------

const blocked = new net.BlockList();
for (const [prefix, bits] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16],
  ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15],
  ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
] as Array<[string, number]>) {
  blocked.addSubnet(prefix, bits, "ipv4");
}
for (const [prefix, bits] of [
  ["::", 127], ["64:ff9b::", 96], ["64:ff9b:1::", 48], ["100::", 64], ["2001:db8::", 32],
  ["fc00::", 7], ["fe80::", 10], ["ff00::", 8],
  // Ranges that carry an IPv4 inside (6to4, Teredo, SIIT) or are site-local:
  // nothing a caller's media lives on, and the IPv4 inside could be private.
  ["2002::", 16], ["2001::", 32], ["::ffff:0:0:0", 96], ["fec0::", 10],
] as Array<[string, number]>) {
  blocked.addSubnet(prefix, bits, "ipv6");
}

/** True for an address on the public internet (not private, loopback, link-local or reserved). */
export function isPublicAddress(address: string): boolean {
  const raw = address.replace(/^\[|\]$/g, "").split("%")[0];
  const kind = net.isIP(raw);
  if (kind === 4) return !blocked.check(raw, "ipv4");
  if (kind !== 6) return false;
  // IPv4 carried inside IPv6 (::ffff:a.b.c.d, ::a.b.c.d): judge the IPv4.
  const mapped = /^(?:0*:)*(?:ffff:)?(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(raw);
  if (mapped) return isPublicAddress(mapped[1]);
  const hexMapped = /^(?:0*:)*(?:ffff:)?([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(raw);
  if (hexMapped) {
    const hi = parseInt(hexMapped[1], 16);
    const lo = parseInt(hexMapped[2], 16);
    return isPublicAddress(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
  }
  return !blocked.check(raw, "ipv6");
}

class BlockedAddressError extends Error {
  constructor(host: string) {
    super(`${host} is not a public address`);
    this.name = "BlockedAddressError";
  }
}

type LookupCallback = (err: NodeJS.ErrnoException | null, address?: unknown, family?: number) => void;

/** `dns.lookup` that only ever hands back public addresses (checked at connect time). */
export function publicOnlyLookup(hostname: string, options: unknown, callback?: LookupCallback): void {
  const cb = (typeof options === "function" ? options : callback) as LookupCallback;
  const opts = typeof options === "object" && options !== null ? (options as dns.LookupOptions) : {};
  dns.lookup(hostname, { ...opts, all: true }, (err, addresses) => {
    if (err) return cb(err);
    const list = addresses as dns.LookupAddress[];
    if (!list.length || list.some((entry) => !isPublicAddress(entry.address))) {
      return cb(new BlockedAddressError(hostname));
    }
    if (opts.all) return cb(null, list);
    cb(null, list[0].address, list[0].family);
  });
}

function assertPublicTarget(url: URL): void {
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new BlockedAddressError(url.protocol);
  const host = url.hostname.replace(/^\[|\]$/g, "");
  // An IP literal never goes through the lookup, so it is judged here.
  if (net.isIP(host) && !isPublicAddress(host)) throw new BlockedAddressError(host);
  if (host.toLowerCase() === "localhost" || host.toLowerCase().endsWith(".localhost")) {
    throw new BlockedAddressError(host);
  }
}

const httpAgent = new http.Agent({ lookup: publicOnlyLookup as never });
const httpsAgent = new https.Agent({ lookup: publicOnlyLookup as never });

export interface DownloadedFile {
  buffer: Buffer;
  filename: string;
  contentType?: string;
}

export const DOWNLOAD_MAX_BYTES = 50 * 1024 * 1024;
/** Longest one download may take, from start to end. */
export const DOWNLOAD_DEADLINE_MS = 60_000;
export const FIRST_COMMENT_MEDIA_MAX = 10;
/** Most bytes the first comment files of one call may add up to. */
export const FIRST_COMMENT_MEDIA_MAX_BYTES = 2 * DOWNLOAD_MAX_BYTES;

/**
 * Download `rawUrl` for a caller of the hosted server. Refuses anything that is
 * not http(s) to a public address, on the first request and on every redirect.
 * The error never carries the remote answer or the address it resolved to.
 * The download stops as soon as it goes over `maxBytes`, lower than usual when
 * the call has already downloaded other files.
 */
export async function downloadPublicUrl(
  rawUrl: string,
  field: string,
  maxBytes = DOWNLOAD_MAX_BYTES
): Promise<DownloadedFile> {
  let url: URL;
  try {
    url = new URL(rawUrl);
    assertPublicTarget(url);
  } catch {
    throw new Error(`\`${field}\` must be a public http(s) URL.`);
  }
  try {
    const response = await axios.get<ArrayBuffer>(url.toString(), {
      responseType: "arraybuffer",
      timeout: DOWNLOAD_DEADLINE_MS,
      // `timeout` only counts silence: a server that drips a byte now and then
      // would hold the call, and its place, for as long as it likes.
      signal: AbortSignal.timeout(DOWNLOAD_DEADLINE_MS),
      maxContentLength: maxBytes,
      maxBodyLength: 0,
      maxRedirects: 3,
      proxy: false,
      headers: {},
      httpAgent,
      httpsAgent,
      beforeRedirect: (options: Record<string, unknown>) => {
        const next = new URL(String(options.href ?? `${options.protocol}//${options.hostname}${options.path ?? ""}`));
        assertPublicTarget(next);
      },
      validateStatus: (status) => status >= 200 && status < 300,
    });
    const name = decodeURIComponent(url.pathname.split("/").pop() || "") || "image.jpg";
    const contentType = String(response.headers?.["content-type"] || "").split(";")[0] || undefined;
    return { buffer: Buffer.from(response.data), filename: name, contentType };
  } catch {
    throw new Error(
      `\`${field}\`: could not download that URL. It must be a public http(s) address that answers 200 ` +
        `with a file of at most ${DOWNLOAD_MAX_BYTES / (1024 * 1024)} MB` +
        (maxBytes < DOWNLOAD_MAX_BYTES
          ? `, and the files of one call may add up to at most ${FIRST_COMMENT_MEDIA_MAX_BYTES / (1024 * 1024)} MB.`
          : ".")
    );
  }
}

/**
 * Replace the URLs of `options.firstCommentMedia` with the downloaded files, so
 * the SDK has nothing left to fetch from this network: the hosted server's, or
 * the user's own when the server runs on their machine (their router, a service
 * on localhost). Local paths are left for the SDK, which only a local server allows.
 */
export async function resolveFirstCommentMedia(
  options: Record<string, unknown>
): Promise<void> {
  const value = options.firstCommentMedia;
  if (value === undefined || value === null || value === "") return;
  const items = Array.isArray(value) ? value : [value];
  // Each one is downloaded into memory (up to DOWNLOAD_MAX_BYTES) in the
  // process every tenant shares.
  if (items.length > FIRST_COMMENT_MEDIA_MAX) {
    throw new Error(`\`firstCommentMedia\` takes at most ${FIRST_COMMENT_MEDIA_MAX} files.`);
  }
  const resolved: unknown[] = [];
  let left = FIRST_COMMENT_MEDIA_MAX_BYTES;
  for (const item of items) {
    if (typeof item !== "string" || !isHttpUrl(item)) {
      resolved.push(item);
      continue;
    }
    // Each download may take only what is left, so the files held never pass the total.
    const file = await downloadPublicUrl(item, "firstCommentMedia", Math.min(DOWNLOAD_MAX_BYTES, left));
    left -= file.buffer.length;
    resolved.push(file);
  }
  options.firstCommentMedia = resolved;
}

/** Most calls of one API key holding files at the same time: well above normal use. */
export const FILE_CALLS_PER_KEY = 40;
/** The same, of every caller together: what the memory of the process can take with room to spare. */
export const FILE_CALLS = 100;
/** Of those, most calls with first comment files, the ones that hold the most. */
export const FIRST_COMMENT_CALLS = 40;
/** And of one API key, so that no single one takes every place. */
export const FIRST_COMMENT_CALLS_PER_KEY = 10;
const EVERY_CALLER = "every caller";
const FIRST_COMMENT = "first comment";
const fileCalls = new Map<string, number>();

type FileArg = { download_url?: unknown } | null | undefined;

/** Arguments with files that only travel as a link: this server does not download them. */
const LINK_ONLY = new Set(["videoFile", "photoFiles"]);

function holdsFiles(args: Record<string, unknown>): boolean {
  return Object.entries(args).some(
    ([key, value]) =>
      !LINK_ONLY.has(key) &&
      (Array.isArray(value) ? value : [value]).some((item) => typeof (item as FileArg)?.download_url === "string")
  );
}

/**
 * Hosted server only: run a tool call that keeps downloaded files in memory
 * until it ends, unless too many of them are running already. Any other call
 * runs straight away and is not counted.
 */
export async function withFileSlot<T>(
  client: { allowLocalFiles: boolean; keyId: string },
  args: unknown,
  run: () => Promise<T>
): Promise<T> {
  const a = (args ?? {}) as Record<string, unknown>;
  const options = (a.platformOptions ?? {}) as Record<string, unknown>;
  // Only links are downloaded: an empty list, which models often send, holds nothing.
  const comment = [a.firstCommentMedia, options.firstCommentMedia]
    .flat()
    .some((item) => typeof item === "string" && isHttpUrl(item));
  if (client.allowLocalFiles || !(comment || holdsFiles(a))) return run();
  const slots: Array<[string, number]> = [[client.keyId, FILE_CALLS_PER_KEY], [EVERY_CALLER, FILE_CALLS]];
  if (comment) slots.push([FIRST_COMMENT, FIRST_COMMENT_CALLS], [`${FIRST_COMMENT} ${client.keyId}`, FIRST_COMMENT_CALLS_PER_KEY]);
  if (slots.some(([key, max]) => (fileCalls.get(key) ?? 0) >= max)) {
    throw new Error("Too many calls with files are running at the same time. Nothing was sent by this one: call it again in a few seconds.");
  }
  for (const [key] of slots) fileCalls.set(key, (fileCalls.get(key) ?? 0) + 1);
  try {
    return await run();
  } finally {
    for (const [key] of slots) {
      const left = (fileCalls.get(key) ?? 1) - 1;
      if (left > 0) fileCalls.set(key, left);
      else fileCalls.delete(key);
    }
  }
}
