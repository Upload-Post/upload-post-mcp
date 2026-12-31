import axios, { AxiosInstance, AxiosRequestConfig } from "axios";
import UploadPost from "upload-post";

import type FormData from "form-data";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { createRequire } from "module";
import { assertApiPath, redactSecrets } from "./api_guard.js";
import { guardSdk } from "./hosted_guard.js";
import { assertLocalFilesInForm, closeFilesOnFailedAppend, closeFormFiles } from "./local_files.js";

// Read from package.json so the version reported to the MCP host and sent in
// X-Upload-Post-Source cannot drift from what was actually published.
const require_ = createRequire(import.meta.url);
export const PACKAGE_VERSION: string = require_("../package.json").version;
export const DEFAULT_BASE_URL = "https://api.upload-post.com/api";

/**
 * The API adds a `feedback` block to some errors, written for agents calling it
 * over HTTP (POST /api/uploadposts/feedback with their own key). Through MCP the
 * model has no key to call it with: it has the send_feedback tool.
 */
export const MCP_FEEDBACK_HINT =
  "If this error is unclear, contradicts the tool description, or looks like a bug on Upload-Post's side, call the send_feedback tool (if you have it) once with what you tried, what you expected and what happened.";

export interface UploadPostMcpClientOptions {
  apiKey: string;
  baseUrl?: string;
  /**
   * Whether tools may read media from this machine's filesystem (a path
   * instead of a URL). True for stdio, where the server runs as the user on
   * the user's own machine. The multi-tenant HTTP host turns it off: a path
   * there would name a file of the server, not of the caller.
   */
  allowLocalFiles?: boolean;
  /**
   * Team members only: email of the account owner to act on, sent as
   * `X-Act-As-User` on every request (raw HTTP and SDK). Set from
   * UPLOAD_POST_ACT_AS_USER in stdio mode only; the multi-tenant HTTP host never
   * sets it, since one value there would apply to every caller.
   */
  actAsUser?: string;
}

/** Answer of POST /uploadposts/embed/session. */
export interface EmbedSession {
  code: string;
  /** Seconds until the code expires. */
  expires_in: number;
}

/**
 * Single facade used by every MCP tool.
 *
 * - `sdk` — the official `upload-post` npm SDK (typed methods for ~28 endpoints).
 * - `http` — pre-configured axios instance for the ~20 endpoints not yet exposed
 *   by the SDK (DMs, autodms, teams, queue, retry, FFmpeg jobs, status page,
 *   AI rewrite, Reddit metadata, growth snapshots, …).
 *
 * The MCP layer never reaches Upload-Post by any other route.
 */

/** Largest file returned inline (base64) by a call whose answer may be a file. */
const MAX_INLINE_FILE_BYTES = 1024 * 1024;

/**
 * An answer read as bytes that may be JSON or a file: the parsed JSON, the text
 * of a text file, or `{ file: { content_type, size_bytes, content_base64? } }`
 * (the bytes only up to 1 MB).
 */
export function decodeAnswer(data: unknown, contentType: unknown): unknown {
  if (!Buffer.isBuffer(data) && !(data instanceof ArrayBuffer) && !ArrayBuffer.isView(data)) return data;
  const bytes = Buffer.from(data as ArrayBuffer);
  const type = String(contentType ?? "").split(";")[0].trim().toLowerCase();
  if (type === "application/json" || type.endsWith("+json") || !type) {
    const text = bytes.toString("utf8");
    try {
      return text ? JSON.parse(text) : {};
    } catch {
      return text;
    }
  }
  if (type.startsWith("text/")) return bytes.toString("utf8");
  const file: Record<string, unknown> = { content_type: type, size_bytes: bytes.length };
  if (bytes.length <= MAX_INLINE_FILE_BYTES) file.content_base64 = bytes.toString("base64");
  else file.note = "Too large to return here: download it with the Upload-Post API or SDK.";
  return { success: true, file };
}

/**
 * Extra form fields of the upload under way (withFormFields). One for the whole
 * process, never one per client: over HTTP there is a client per request, and
 * Node 22 keeps every AsyncLocalStorage that has run and goes through all of
 * them on each async operation, so the server gets slower with every upload.
 */
const extraFormFields = new AsyncLocalStorage<Record<string, unknown>>();

export class UploadPostMcpClient {
  readonly sdk: UploadPost;
  readonly http: AxiosInstance;
  readonly baseUrl: string;
  readonly allowLocalFiles: boolean;
  /** Short hash of the API key: names this caller in in-memory state, never the key itself. */
  readonly keyId: string;

  constructor(opts: UploadPostMcpClientOptions) {
    if (!opts.apiKey) {
      throw new Error(
        "UPLOAD_POST_API_KEY is required. Get one at https://app.upload-post.com"
      );
    }
    this.baseUrl = (opts.baseUrl ?? DEFAULT_BASE_URL).replace(/\/$/, "");
    this.keyId = createHash("sha256").update(opts.apiKey).digest("hex").slice(0, 16);
    this.allowLocalFiles = opts.allowLocalFiles ?? true;
    const actAsUser = opts.actAsUser?.trim() || undefined;
    const sdk = new UploadPost(opts.apiKey, actAsUser ? { actAsUser } : {});
    // The SDK announces itself as "npm": say which client is really behind the call.
    const source = { "X-Upload-Post-Source": `mcp/${PACKAGE_VERSION}` };
    closeFilesOnFailedAppend();
    const raw = sdk as unknown as { _request: (...args: unknown[]) => Promise<unknown> };
    const send = raw._request.bind(sdk);
    raw._request = async (endpoint, method, data, isForm, headers, config) => {
      assertApiPath(String(endpoint));
      try {
        if (isForm) {
          this.appendExtraFields(data as FormData);
          assertLocalFilesInForm(data);
        }
        return redactSecrets(
          await send(endpoint, method, data, isForm, { ...source, ...((headers as object | undefined) ?? {}) }, config)
        );
      } finally {
        // An API that answers before it has read the body leaves them open.
        if (isForm) closeFormFiles(data);
      }
    };
    // Hosted server: the SDK opens as a local file any "file" argument that is
    // not a URL, and that file would be the server's. guardSdk refuses those
    // before the SDK sees them, whatever the field is called.
    this.sdk = this.allowLocalFiles ? sdk : guardSdk(sdk);
    // The SDK defaults to the public API; without this, a custom baseUrl
    // applied only to the raw-HTTP endpoints and silently not to uploads.
    // `baseUrl` exists at runtime but upload-post does not declare it.
    (this.sdk as unknown as { baseUrl: string }).baseUrl = this.baseUrl;
    this.http = axios.create({
      baseURL: this.baseUrl,
      headers: {
        Authorization: `Apikey ${opts.apiKey}`,
        ...source,
        ...(actAsUser ? { "X-Act-As-User": actAsUser } : {}),
      },
      timeout: 120_000,
      validateStatus: () => true,
    });
  }

  /**
   * Run an SDK upload with extra text fields in its form: the ones the REST API
   * takes and the SDK has no option for. Scoped to this call, so two uploads at
   * the same time do not mix.
   */
  withFormFields<T>(fields: Record<string, unknown>, run: () => Promise<T>): Promise<T> {
    return extraFormFields.run(fields, run);
  }

  private appendExtraFields(form: FormData): void {
    for (const [field, value] of Object.entries(extraFormFields.getStore() ?? {})) {
      if (field === "linkedin_poll_options" && Array.isArray(value)) {
        for (const option of value) form.append("linkedin_poll_options[]", String(option));
      } else {
        form.append(field, typeof value === "object" ? JSON.stringify(value) : String(value));
      }
    }
  }

  /** Thin wrapper that surfaces non-2xx as Errors carrying the API payload. */
  async request<T = unknown>(
    method: "GET" | "POST" | "DELETE" | "PATCH" | "PUT",
    path: string,
    options: { body?: unknown; query?: Record<string, unknown>; headers?: Record<string, string>; mayBeFile?: boolean } = {}
  ): Promise<T> {
    assertApiPath(path);
    const config: AxiosRequestConfig = {
      method,
      url: path,
      params: options.query,
      data: options.body,
      ...(options.headers ? { headers: options.headers } : {}),
      ...(options.mayBeFile ? { responseType: "arraybuffer" } : {}),
    };
    const res = await this.http.request<T>(config);
    const data = options.mayBeFile ? (decodeAnswer(res.data, res.headers?.["content-type"]) as T) : res.data;
    if (res.status < 200 || res.status >= 300) {
      throw apiError(method, path, res.status, data, res.headers?.["retry-after"]);
    }
    return redactSecrets(data) as T;
  }

  /**
   * One-time code that signs the embedded web composer in as this API key's
   * account (and as the act-as owner when set). Single use, short-lived; scoped
   * to `profile` when given. Errors: 401 bad key, 404 `profile_not_found`,
   * 429 `rate_limited`.
   */
  async createEmbedSession(profile?: string): Promise<EmbedSession> {
    const data = await this.request<Partial<EmbedSession> & { success?: boolean }>(
      "POST",
      "/uploadposts/embed/session",
      { body: profile ? { profile } : {} }
    );
    if (!data || typeof data.code !== "string" || !data.code) {
      throw new Error("Upload-Post API POST /uploadposts/embed/session returned no code.");
    }
    const expiresIn = typeof data.expires_in === "number" && data.expires_in > 0 ? data.expires_in : 300;
    return { code: data.code, expires_in: expiresIn };
  }

  /**
   * Like `request`, but a non-2xx answer is returned instead of thrown, so a
   * tool can tell an expected "nothing here" (404 with a known message) from a
   * real failure. Throw `apiError(...)` for the cases it does not handle.
   */
  async requestRaw(
    method: "GET" | "POST" | "DELETE" | "PATCH" | "PUT",
    path: string,
    options: { body?: unknown; query?: Record<string, unknown> } = {}
  ): Promise<{ status: number; data: unknown }> {
    assertApiPath(path);
    const res = await this.http.request({
      method,
      url: path,
      params: options.query,
      data: options.body,
    });
    return { status: res.status, data: redactSecrets(res.data) };
  }
}

/** The Error every tool surfaces for a non-2xx API answer. */
export function apiError(method: string, path: string, status: number, data: unknown, retryAfter?: unknown): Error {
  if (data && typeof data === "object" && !Array.isArray(data) && "feedback" in data) {
    (data as Record<string, unknown>).feedback = MCP_FEEDBACK_HINT;
  }
  const body = typeof data === "string" ? data : JSON.stringify(data);
  const err = new Error(`Upload-Post API ${method} ${path} failed (${status}): ${body}`) as Error & {
    status?: number;
    retryAfter?: number;
  };
  // Same fields the SDK puts on its errors, so a 429 reads the same either way.
  err.status = status;
  const seconds = retryAfterSeconds(retryAfter);
  if (seconds !== undefined) err.retryAfter = seconds;
  return err;
}

/** Seconds from a Retry-After header (delta-seconds or an HTTP date). */
export function retryAfterSeconds(value: unknown): number | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  const raw = Array.isArray(value) ? value[0] : value;
  const n = Number(raw);
  if (Number.isFinite(n) && n >= 0) return Math.ceil(n);
  const at = Date.parse(String(raw));
  if (Number.isFinite(at)) return Math.max(0, Math.ceil((at - Date.now()) / 1000));
  return undefined;
}

/** Strip undefined keys so we don't send `?foo=undefined` upstream. */
export function compact<T extends Record<string, unknown>>(obj: T): Partial<T> {
  const out: Partial<T> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined && v !== null && v !== "") {
      (out as Record<string, unknown>)[k] = v;
    }
  }
  return out;
}
