import { createServer, IncomingMessage, ServerResponse } from "node:http";
import { JSONRPCMessageSchema } from "@modelcontextprotocol/core";
import type { McpServer } from "@modelcontextprotocol/server";
import { NodeStreamableHTTPServerTransport } from "@modelcontextprotocol/node";
import type { ClientInfoLike } from "../client_profile.js";
import type { ServerTelemetryHooks } from "../server.js";
import { UploadPostMcpClient } from "../client.js";
import {
  UsageTelemetry,
  classifyClient,
  normalizeAuthType,
  type AuthType,
  type ClientFamily,
} from "../telemetry.js";

import { loadOAuthConfig } from "../oauth/config.js";
import {
  authorizationServerMetadata,
  protectedResourceMetadata,
  serveJson,
} from "../oauth/metadata.js";
import { handleRegistration } from "../oauth/registration.js";
import { handleAuthorize } from "../oauth/authorize.js";
import { handleToken, handleRevoke } from "../oauth/tokens.js";
import { UpstreamOAuthClient, UpstreamUnavailableError } from "../oauth/upstream_client.js";
import { sendUpstreamUnavailable } from "../oauth/http_utils.js";
import { IntrospectCache } from "../oauth/introspect_cache.js";
import { hasOAuthBearer, resolveAuth } from "../oauth/auth_resolver.js";
import { ModernEndpoint, clientInfoFromMeta, isModernRequest, modernEnabled } from "./modern.js";
import { ApiKeyChecker, keyFingerprint } from "./api_key_check.js";
import { AuthFailureLimiter, clientAddress } from "./auth_failure_limiter.js";
import {
  SessionTokens,
  hasInitialize,
  replayInitialize,
  seedFromInitialize,
  type SessionSeed,
} from "./session_token.js";
import { createHash } from "node:crypto";
import { DEFAULT_BASE_URL } from "../client.js";
import { enterEmptyWorkDir } from "../hosted_guard.js";

export interface HttpOptions {
  port: number;
  /** Optional override for upstream Upload-Post base URL. */
  baseUrl?: string;
  /**
   * Factory that turns a freshly-built per-session `UploadPostMcpClient` into
   * an `McpServer` with the tools registered. Injected so transport stays
   * unaware of which tools exist.
   */
  buildServer: (
    client: UploadPostMcpClient,
    clientInfo?: ClientInfoLike,
    hooks?: ServerTelemetryHooks
  ) => McpServer;
}

interface Session {
  transport: NodeStreamableHTTPServerTransport;
  server: McpServer;
  lastSeenAt: number;
  /** SHA-256 of the API key the session runs as, for the per-key cap. */
  keyId: string;
  /**
   * SHA-256 of the Authorization header last verified for this session. Only
   * that exact credential may keep using the session while the token backend
   * is unreachable.
   */
  authHash: string;
  /** Normalized client family for /health breakdown and usage telemetry. */
  clientFamily: ClientFamily;
  /** Raw client name (trimmed, no version) for usage telemetry. */
  clientRaw: string;
  /** OAuth vs direct API key. */
  authType: AuthType;
}

function credentialHash(header: string): string {
  return createHash("sha256").update(header).digest("hex");
}

// Sessions do not end: the id a client holds carries what is needed to open
// the session again (session_token.ts), so the map below is only a cache of
// the ones built in this process. Most MCP clients never send the DELETE that
// ends a session, and every cached one pins a full McpServer (tools + zod
// schemas + axios client, about 2 MB), which is the leak that OOM-crashed this
// server in production. Entries idle past the TTL are dropped and the caps
// bound the memory; a dropped session is rebuilt on its next request, and the
// client never notices.
const SESSION_IDLE_TTL_MS = Number(
  process.env.UPLOAD_POST_MCP_SESSION_TTL_MS ?? 30 * 60 * 1000
);
const SESSION_SWEEP_INTERVAL_MS = 60 * 1000;
const ENDED_SESSION_MS = 60 * 60 * 1000;
const ENDED_SESSIONS_KEPT = 20000;
const MAX_SESSIONS = Number(process.env.UPLOAD_POST_MCP_MAX_SESSIONS ?? 50000);
// One credential cannot keep more than this many sessions in memory: past it,
// its own longest-idle one leaves the cache, so no single key can fill it and
// push other users' sessions out.
const MAX_SESSIONS_PER_KEY = Number(process.env.UPLOAD_POST_MCP_MAX_SESSIONS_PER_KEY ?? 1000);
// Largest JSON-RPC request accepted on /mcp. Media belongs in a URL; inline
// bytes over this size are refused with a 413 instead of being buffered.
const MAX_BODY_BYTES = Math.floor(Number(process.env.UPLOAD_POST_MCP_MAX_BODY_MB ?? 10) * 1024 * 1024);
// Most values (list items plus object fields) one request may carry. Tool
// arguments are validated value by value, so this bounds that work. The longest
// list a tool documents there has 1000 items. The arguments below are forwarded
// to the API as they are (audience lists, catalogs, WhatsApp Flows): of those
// only their own fields count, not what the fields hold.
const MAX_BODY_VALUES = 10_000;
// A session keeps the client's `initialize` (name, version, capabilities) in
// memory for as long as it lives. Real ones are well under 10 KB.
const MAX_INITIALIZE_BYTES = 64 * 1024;
// Listing calls one batch may carry. Each answer is hundreds of KB and stays in
// memory until the client reads it.
const MAX_LISTS_PER_BATCH = 4;
const FREE_FORM_ARGUMENTS = new Set(["params", "body", "flow_json"]);
// Raw API keys are checked against the API once before a session is built
// for them (cached). Set to "false" to skip the check (e.g. offline testing).
const VALIDATE_API_KEYS = (process.env.UPLOAD_POST_MCP_VALIDATE_API_KEYS ?? "true").toLowerCase() !== "false";
// Media given as a filesystem path is read from THIS machine. On a shared host
// that is the server's disk, never the caller's, so paths are refused unless a
// self-hoster running the HTTP transport next to their own files opts in.
const ALLOW_LOCAL_FILES = (process.env.UPLOAD_POST_MCP_ALLOW_LOCAL_FILES ?? "false").toLowerCase() === "true";
// Refuse session requests that carry no Authorization: the session id is not a
// credential (it shows up in client and proxy logs) and, accepted alone, it kept
// working after the token behind it was revoked. On by default (production has
// run with it on, with no client relying on the id alone); "false" (or "0",
// "off", "no") only logs.
const REQUIRE_SESSION_AUTH = !["false", "0", "off", "no"].includes(
  (process.env.UPLOAD_POST_MCP_REQUIRE_SESSION_AUTH ?? "true").trim().toLowerCase()
);
const KEY_CHECK_TTL_MS = Number(process.env.UPLOAD_POST_MCP_KEY_CHECK_TTL_MS ?? 10 * 60 * 1000);
// A source (client IP) that collects this many 401s on /mcp within the window
// is answered 429 + Retry-After instead, apart from one probe per interval and
// credentials already verified. 0 turns it off. See auth_failure_limiter.ts.
const AUTH_FAIL_MAX = Number(process.env.UPLOAD_POST_MCP_AUTH_FAIL_MAX ?? 20);
const AUTH_FAIL_WINDOW_MS = Number(process.env.UPLOAD_POST_MCP_AUTH_FAIL_WINDOW_S ?? 300) * 1000;
const AUTH_FAIL_PROBE_MS = Number(process.env.UPLOAD_POST_MCP_AUTH_FAIL_PROBE_S ?? 30) * 1000;
// Whether X-Forwarded-For names the client: "auto" (only when the peer is a
// private address, i.e. a local reverse proxy), "true" or "false".
const TRUST_PROXY = (process.env.UPLOAD_POST_MCP_TRUST_PROXY ?? "auto").toLowerCase();

// "/" is the server's URL pasted without /mcp: sign-in works from there (the
// OAuth metadata hangs off the origin), then every call got a 404 (ticket
// 11395). Browsers and crawlers on "/" still get the redirect below.
const MCP_PATHS = new Set(["/mcp", "/mcp.", "/mcp/", "/"]);

const OPENAI_APPS_CHALLENGE_PATH = "/.well-known/openai-apps-challenge";

// Glama directory ownership verification. Glama claims a connector by fetching
// /.well-known/glama.json from the server's domain and matching a maintainer
// email. Override the email via GLAMA_MAINTAINER_EMAIL if needed.
const GLAMA_WELL_KNOWN_PATH = "/.well-known/glama.json";
const GLAMA_MAINTAINER_EMAIL = process.env.GLAMA_MAINTAINER_EMAIL ?? "jc.caverogracia@gmail.com";
const DEFAULT_OPENAI_APPS_CHALLENGE_TOKEN = "9O0B9c5XudnvLv1et2HdZ9WG2_H85jGPciJ7c8QBHjY";

// Muse Connector Platform (Meta) server verification. Override the token via
// MUSE_CHALLENGE_TOKEN when Muse issues a new challenge.
const MUSE_CHALLENGE_PREFIX = "/.well-known/muse-challenge/";
const DEFAULT_MUSE_CHALLENGE_TOKEN = "0b41a80e604042617de19cf54f102df50e5294c2506d2d7ade529e9ce398c5cc";

/** Methods of the 2026-07-28 revision counted by name on /health; the rest go under "other". */
const STATELESS_METHODS = new Set([
  "server/discover",
  "subscriptions/listen",
  "tools/list",
  "tools/call",
  "resources/list",
  "resources/templates/list",
  "resources/read",
]);

// Icon paths clients probe on the bare origin, mapped to the canonical assets
// on the marketing site. Keep in sync with upload-post-landing/public.
const FAVICON_REDIRECTS: Record<string, string> = {
  "/favicon.ico": "https://www.upload-post.com/favicon.ico",
  "/favicon-16.png": "https://www.upload-post.com/favicon-16.png",
  "/favicon-32.png": "https://www.upload-post.com/favicon-32.png",
  "/favicon-48.png": "https://www.upload-post.com/favicon-48.png",
  "/favicon-192.png": "https://www.upload-post.com/favicon-192.png",
  "/favicon-512.png": "https://www.upload-post.com/favicon-512.png",
  "/apple-touch-icon.png": "https://www.upload-post.com/apple-touch-icon.png",
  "/apple-touch-icon-precomposed.png": "https://www.upload-post.com/apple-touch-icon.png",
};

/**
 * Multi-tenant streamable-HTTP host.
 *
 * Each MCP session owns:
 *   - one Upload-Post API key (either pasted directly via `Authorization:
 *     ApiKey/Bearer <key>`, or resolved from an OAuth `Bearer up_oauth_...`
 *     access token via upstream introspection),
 *   - one `UploadPostMcpClient` bound to that key,
 *   - one `McpServer` with tools that close over that client.
 *
 * Subsequent requests on the same session route to the same transport via the
 * `mcp-session-id` header. Closing the transport drops the session from the
 * map so the per-user state can be GC'd; a session that is no longer in the
 * map (restart, deploy, idle sweep, full cache) is rebuilt from its id.
 *
 * The server itself stores nothing permanently — keys live only inside the
 * in-memory client of the session that received them. The OAuth introspection
 * cache is a TTL'd lookup table keyed by SHA-256(token), not raw plaintexts.
 */
export async function runHttp(opts: HttpOptions): Promise<void> {
  // On a shared host no relative name may name a file: see enterEmptyWorkDir.
  if (!ALLOW_LOCAL_FILES) enterEmptyWorkDir();
  const sessions = new Map<string, Session>();
  // Secondary O(1) index of session IDs per keyId (in LRU order via Set).
  const sessionsByKey = new Map<string, Set<string>>();
  const trackSession = (id: string, s: Session): void => {
    sessions.delete(id);
    sessions.set(id, s);
    let bucket = sessionsByKey.get(s.keyId);
    if (!bucket) {
      bucket = new Set();
      sessionsByKey.set(s.keyId, bucket);
    }
    bucket.delete(id);
    bucket.add(id);
  };
  const untrackSession = (id: string, s: Session): void => {
    if (sessions.get(id) === s) sessions.delete(id);
    const bucket = sessionsByKey.get(s.keyId);
    if (bucket) {
      bucket.delete(id);
      if (bucket.size === 0) sessionsByKey.delete(s.keyId);
    }
  };
  const touchSession = (id: string, s: Session): void => {
    s.lastSeenAt = Date.now();
    trackSession(id, s);
  };
  const dropSession = (id: string): void => {
    const s = sessions.get(id);
    if (!s) return;
    untrackSession(id, s);
    void s.transport.close().catch(() => {
      /* already closed or client gone — nothing to do */
    });
  };
  // Sessions being rebuilt, so two requests of one session do not build two.
  const rebuilding = new Map<string, Promise<Session | undefined>>();
  const sessionTokens = new SessionTokens(process.env.UPLOAD_POST_MCP_SESSION_SECRET);
  let rebuilt = 0;
  if (!sessionTokens.durable) {
    process.stderr.write(
      "[upload-post-mcp] UPLOAD_POST_MCP_SESSION_SECRET is not set: session ids are signed with a " +
        "key made up at start, so after a restart clients get a 404 and re-initialize\n"
    );
  }
  // Sessions a client ended with DELETE: their id answers 404 from then on
  // (in this process, for a while), as the spec asks of a terminated session.
  const ended = new Map<string, number>();
  const markEnded = (id: string): void => {
    if (ended.size >= ENDED_SESSIONS_KEPT) {
      const oldest = ended.keys().next().value;
      if (oldest !== undefined) ended.delete(oldest);
    }
    ended.set(id, Date.now() + ENDED_SESSION_MS);
  };

  const oauthCfg = loadOAuthConfig();
  const upstream = new UpstreamOAuthClient(oauthCfg);
  const introspectCache = new IntrospectCache(oauthCfg.introspectCacheTtlMs);
  const modern = new ModernEndpoint();
  /** Requests of the 2026-07-28 revision served since the start, by method (/health). */
  const statelessRequests = new Map<string, number>();
  const authDeps = { cfg: oauthCfg, upstream, cache: introspectCache };
  const telemetry = new UsageTelemetry({
    endpointUrl: oauthCfg.upstreamBaseUrl
      ? `${oauthCfg.upstreamBaseUrl}/api/internal/mcp/usage`
      : undefined,
    internalSecret: oauthCfg.internalSecret || undefined,
    flushIntervalMs: process.env.UPLOAD_POST_MCP_USAGE_FLUSH_MS
      ? Number(process.env.UPLOAD_POST_MCP_USAGE_FLUSH_MS)
      : undefined,
  });
  telemetry.start();
  const keyChecker = new ApiKeyChecker({
    baseUrl: opts.baseUrl || DEFAULT_BASE_URL,
    validTtlMs: KEY_CHECK_TTL_MS,
  });
  const authFailures = new AuthFailureLimiter({
    maxFailures: AUTH_FAIL_MAX,
    windowMs: AUTH_FAIL_WINDOW_MS,
    probeIntervalMs: AUTH_FAIL_PROBE_MS,
  });

  // True for a credential this server has already accepted, recognised from
  // its caches without calling the API. These are never held back.
  const alreadyAccepted = (header: string | undefined): boolean => {
    const match = header?.match(/^(ApiKey|Bearer)\s+(.+)$/i);
    if (!match) return false;
    const token = match[2].trim();
    if (match[1].toLowerCase() === "bearer" && token.startsWith("up_oauth_") && oauthCfg.enabled) {
      return introspectCache.get(token) !== null;
    }
    return !VALIDATE_API_KEYS || keyChecker.peek(token) === "valid";
  };

  // ----- Last-resort process guards -----------------------------------------
  // A single request-scoped throw/rejection (transient upstream error, a client
  // that aborts mid-body, an SDK edge case) must never take the whole
  // multi-tenant server down. Node's default on an unhandled rejection /
  // uncaught exception is to terminate the process; we log and keep serving.
  process.on("unhandledRejection", (reason) => {
    process.stderr.write(
      `[upload-post-mcp] unhandledRejection: ${(reason as Error)?.stack ?? reason}\n`
    );
  });
  process.on("uncaughtException", (err) => {
    process.stderr.write(
      `[upload-post-mcp] uncaughtException: ${err?.stack ?? err}\n`
    );
  });

  const httpServer = createServer(async (req: IncomingMessage, res: ServerResponse) => {
   try {
    const url = req.url ?? "";
    const method = req.method ?? "GET";
    logAccess(req, res);

    // ----- ChatGPT Apps domain verification -----------------------------
    // This must be reachable publicly before Origin validation because the
    // OpenAI verifier may include its own browser/developer-console Origin.
    if (isOpenAiAppsChallengePath(url)) {
      if (method === "OPTIONS") {
        return sendOpenAiAppsChallengeOptions(res);
      }
      if (method === "GET" || method === "HEAD") {
        return sendOpenAiAppsChallenge(res, method);
      }
      res.statusCode = 405;
      res.setHeader("allow", "GET, HEAD, OPTIONS");
      res.end("Method Not Allowed");
      return;
    }

    // ----- Muse Connector Platform server verification ------------------
    // Muse fetches /.well-known/muse-challenge/<token> over HTTPS (no auth,
    // no redirects) and expects the plain-text body `muse-challenge=<token>`.
    if ((method === "GET" || method === "HEAD") && isMuseChallengePath(url)) {
      return sendMuseChallenge(res, method);
    }

    // ----- Glama directory ownership verification -----------------------
    // Served publicly (before Origin validation) so Glama's verifier can fetch
    // it. Static file matching the connector.json schema with our maintainer.
    if (method === "GET" && url === GLAMA_WELL_KNOWN_PATH) {
      return serveJson(res, {
        $schema: "https://glama.ai/mcp/schemas/connector.json",
        maintainers: [{ email: GLAMA_MAINTAINER_EMAIL }],
      });
    }

    // ----- Defense-in-depth: Origin validation --------------------------
    // The MCP spec recommends rejecting requests whose `Origin` header (when
    // present) is not on a known allow-list, to prevent DNS-rebinding attacks
    // against agents that connect from a browser. Server-to-server callers
    // (claude.ai backend, curl, etc.) typically omit the header — those pass
    // through unchanged. Bearer/ApiKey auth on /mcp remains the primary gate.
    if (!isOriginAllowed(req.headers["origin"])) {
      res.statusCode = 403;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ error: "origin_not_allowed" }));
      return;
    }

    // ----- Liveness ------------------------------------------------------
    // Anyone may ask whether the server is up. How much it is used is only
    // shown on /health to a request made on the machine itself.
    if (method === "GET" && (url === "/healthz" || url === "/health")) {
      res.statusCode = 200;
      res.setHeader("content-type", "application/json");
      if (url === "/healthz" || !isLocalRequest(req)) {
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      const clients: Record<string, number> = {};
      for (const s of sessions.values()) {
        clients[s.clientFamily] = (clients[s.clientFamily] ?? 0) + 1;
      }
      res.end(
        JSON.stringify({
          ok: true,
          oauth: oauthCfg.enabled,
          sessions: sessions.size,
          uniqueKeys: sessionsByKey.size,
          clients,
          rebuilt,
          durableSessions: sessionTokens.durable,
          stateless: Object.fromEntries(statelessRequests),
        })
      );
      return;
    }

    // ----- OAuth surface (only if configured) ----------------------------
    if (oauthCfg.enabled) {
      // RFC 9728 §3.1 / RFC 8414 §3.1: clients that never saw our 401 build
      // the metadata URL by inserting the well-known prefix before the
      // resource path, i.e. `/.well-known/<name>/mcp`. Serve both shapes.
      // Some append it to the resource URL instead (`/mcp/.well-known/...`),
      // so the protected resource metadata is served there as well.
      const wellKnown = requestPath(url).replace(/\/mcp$/, "");
      if (
        method === "GET" &&
        (wellKnown === "/.well-known/oauth-protected-resource" ||
          wellKnown === "/mcp/.well-known/oauth-protected-resource")
      ) {
        return serveJson(res, protectedResourceMetadata(oauthCfg));
      }
      if (method === "GET" && wellKnown === "/.well-known/oauth-authorization-server") {
        return serveJson(res, authorizationServerMetadata(oauthCfg));
      }
      if (method === "POST" && url === "/register") {
        return await handleRegistration(req, res);
      }
      if (method === "GET" && url.startsWith("/authorize")) {
        return await handleAuthorize(req, res, oauthCfg);
      }
      if (method === "POST" && url === "/token") {
        return await handleToken(req, res, upstream);
      }
      if (method === "POST" && url === "/revoke") {
        return await handleRevoke(req, res, upstream, introspectCache);
      }
    }

    // ----- Root: send browsers/crawlers to the marketing page -------------
    // The MCP endpoint lives at /mcp (below); the bare domain used to 404.
    // A 301 hands the exact-match domain's SEO weight to the landing page.
    // A GET with a session id is a client opening its stream, not a visitor.
    if (
      (method === "GET" || method === "HEAD") &&
      (url === "/" || url.startsWith("/?")) &&
      req.headers["mcp-session-id"] === undefined
    ) {
      res.statusCode = 301;
      res.setHeader("location", "https://www.upload-post.com/mcp");
      res.setHeader("cache-control", "public, max-age=86400");
      res.end();
      return;
    }

    // ----- Favicons -------------------------------------------------------
    // Clients that add this server as a custom connector (claude.ai among
    // them) brand it by probing the origin for a favicon before they ever
    // speak MCP. Nothing was served here, so they fell back to whatever they
    // had cached for the host — which is why the connector showed a stray
    // logo. Point them at the landing's icons; 302 so a rebrand propagates.
    if ((method === "GET" || method === "HEAD") && FAVICON_REDIRECTS[url]) {
      res.statusCode = 302;
      res.setHeader("location", FAVICON_REDIRECTS[url]);
      res.setHeader("cache-control", "public, max-age=86400");
      res.end();
      return;
    }

    // ----- MCP -----------------------------------------------------------
    // The endpoint URL is often copied from prose, so a trailing dot or slash
    // (and any query string) still names it.
    if (!MCP_PATHS.has(requestPath(url))) {
      res.statusCode = 404;
      res.end("Not Found");
      return;
    }

    const sessionId = req.headers["mcp-session-id"] as string | undefined;
    if (sessionId && ended.has(sessionId)) return sendSessionNotFound(res);
    // A session that is being rebuilt is used once its handshake is replayed.
    while (sessionId && rebuilding.has(sessionId)) await rebuilding.get(sessionId);
    let session = sessionId ? sessions.get(sessionId) : undefined;

    // A session id that is not in memory was swept (idle TTL, full cache) or
    // belongs to a previous process (restart, deploy). It is rebuilt from what
    // the id carries: ids signed here hold the client's `initialize`. Anything
    // else gets the 404 that makes a client re-initialize (building a fresh
    // transport instead made the SDK answer 400 "Server not initialized",
    // which clients surface as a fatal "session expired"). That includes the
    // ids issued before ids were signed (plain UUIDs): they say nothing about
    // the client, and a session rebuilt without its capabilities is a lesser
    // one (no MCP Apps views) that the client would never replace. One
    // re-initialize gives it a signed id for good.
    let seed: SessionSeed | undefined;
    if (!session && sessionId) {
      seed = sessionTokens.verify(sessionId);
      if (!seed) return sendSessionNotFound(res);
      // Nothing to end: the session holds no state outside this process.
      if (method === "DELETE") {
        res.statusCode = 200;
        res.end();
        return;
      }
      // A rebuild needs the credential (the id is not one). Without it the
      // client is told to start over, as before.
      if (req.headers["authorization"] === undefined) return sendSessionNotFound(res);
    }

    // Sources that keep failing auth are slowed down (429) before anything is
    // looked up for them; a session or credential already verified passes.
    const header = req.headers["authorization"];
    const source = clientAddress(req, TRUST_PROXY);
    if (authFailures.enabled) {
      const trusted = session
        ? header === undefined
          ? !REQUIRE_SESSION_AUTH
          : credentialHash(header) === session.authHash || alreadyAccepted(header)
        : alreadyAccepted(header);
      if (!trusted) {
        const wait = authFailures.admit(source);
        if (wait > 0) return sendTooManyAuthFailures(res, wait);
      }
    }
    const refuse = (invalidToken = false, invalidApiKey = false): void => {
      if (authFailures.fail(source)) {
        const agent = String(req.headers["user-agent"] ?? "-").slice(0, 120);
        process.stderr.write(
          `[upload-post-mcp] auth-failures holding ${source} after ${AUTH_FAIL_MAX} 401s ua="${agent}"\n`
        );
      }
      sendUnauthorized(res, oauthCfg.enabled, oauthCfg.issuer, invalidToken, invalidApiKey);
    };

    // The body has to be read before the session is built, so that an
    // `initialize` request can seed the server with the caller's `clientInfo`:
    // waiting for the `initialized` notification leaves a window in which the
    // client could list tools and see the ChatGPT-only Upload Studio. It is
    // still read only after auth, so an unauthenticated request is refused
    // without buffering whatever it sent.
    let body: unknown = undefined;
    let bodyRead = false;
    const readBody = async (): Promise<boolean> => {
      if (bodyRead || method !== "POST") return true;
      bodyRead = true;
      const declared = Number(req.headers["content-length"] ?? 0);
      if (declared > MAX_BODY_BYTES) {
        sendBodyTooLarge(req, res);
        return false;
      }
      // No (or a lying) Content-Length: stop keeping chunks once over the
      // cap and drain the rest, so the 413 still reaches the client.
      const chunks: Buffer[] = [];
      let total = 0;
      for await (const chunk of req) {
        total += (chunk as Buffer).length;
        if (total <= MAX_BODY_BYTES) chunks.push(chunk as Buffer);
      }
      if (total > MAX_BODY_BYTES) {
        sendBodyTooLarge(req, res);
        return false;
      }
      const raw = Buffer.concat(chunks).toString("utf8");
      if (!raw.length) return true;
      try {
        body = JSON.parse(raw);
      } catch {
        res.statusCode = 400;
        res.end("Invalid JSON");
        return false;
      }
      if (hasTooManyValues(body)) {
        sendTooManyValues(res);
        return false;
      }
      if (total > MAX_INITIALIZE_BYTES && hasInitialize(body)) {
        sendRefused(res, 413, `\`initialize\` is larger than ${MAX_INITIALIZE_BYTES / 1024} KB.`);
        return false;
      }
      if (listCalls(body) > MAX_LISTS_PER_BATCH) {
        sendRefused(res, 400, `One batch may list tools, prompts or resources at most ${MAX_LISTS_PER_BATCH} times.`);
        return false;
      }
      return true;
    };

    // A session runs as the credential that opened it, and every request has
    // to present it again: the session id is not a credential (it shows up in
    // client and proxy logs), so a request without Authorization is refused
    // like any unauthenticated call (logged only, until REQUIRE_SESSION_AUTH
    // is on). The credential must still resolve to the
    // session's key: an OAuth token that was revoked (connector disconnected)
    // stops working mid-session, and a session id cannot be used with someone
    // else's credential. An outage of the token backend does not end a session
    // that was already authenticated, but only the exact credential last
    // verified for it rides through the outage.
    if (session && header === undefined) {
      if (REQUIRE_SESSION_AUTH) {
        return refuse();
      }
      const agent = String(req.headers["user-agent"] ?? "-").slice(0, 120);
      process.stderr.write(
        `[upload-post-mcp] session-without-credential ${req.method ?? "?"} ua="${agent}"\n`
      );
      if (sessionId) touchSession(sessionId, session);
    } else if (session && header !== undefined) {
      let current: Awaited<ReturnType<typeof resolveAuth>> | undefined;
      try {
        current = await resolveAuth(header, authDeps);
      } catch (err) {
        if (!(err instanceof UpstreamUnavailableError)) throw err;
        if (credentialHash(header) !== session.authHash) {
          return sendUpstreamUnavailable(res);
        }
        current = undefined;
      }
      if (current === null) {
        return refuse(oauthCfg.enabled && hasOAuthBearer(header));
      }
      if (current && keyFingerprint(current.apiKey) !== session.keyId) {
        return sendSessionNotFound(res);
      }
      if (current) session.authHash = credentialHash(header);
      if (sessionId) touchSession(sessionId, session);
    }

    if (!session) {
      let resolution;
      try {
        resolution = await resolveAuth(req.headers["authorization"], authDeps);
      } catch (err) {
        // The token could not be checked (backend unreachable), which is not
        // the same as a bad token. A 401 here tells the client to throw its
        // credentials away and re-authorize; a 503 tells it to retry.
        if (err instanceof UpstreamUnavailableError) {
          return sendUpstreamUnavailable(res);
        }
        throw err;
      }
      if (!resolution) {
        return refuse(oauthCfg.enabled && hasOAuthBearer(header));
      }

      // OAuth tokens were just resolved upstream; a pasted key has not been
      // looked at by anyone yet. Check it once (cached) before it gets a session.
      if (VALIDATE_API_KEYS && resolution.source !== "oauth") {
        let verdict;
        try {
          verdict = await keyChecker.check(resolution.apiKey);
        } catch (err) {
          if (err instanceof UpstreamUnavailableError) {
            return sendUpstreamUnavailable(res);
          }
          throw err;
        }
        if (verdict === "invalid") {
          return refuse(false, true);
        }
        if (verdict === "rate_limited") {
          return sendRateLimited(res);
        }
      }

      const keyId = keyFingerprint(resolution.apiKey);
      const authHash = credentialHash(String(req.headers["authorization"] ?? ""));

      if (!(await readBody())) return;

      // MCP 2026-07-28: the request stands on its own. No session is opened.
      if (method === "POST" && !sessionId && modernEnabled() && (await isModernRequest(req, body))) {
        const clientInfo = clientInfoFromMeta(body, req.headers["user-agent"]);
        const classified = classifyClient(clientInfo.name, clientInfo.userAgent);
        const usage = {
          keyId: keyId.slice(0, 32),
          clientFamily: classified.family,
          clientRaw: classified.raw,
          authType: normalizeAuthType(resolution.source),
        };
        const rpcMethod = jsonRpcMethods(body);
        const counted = STATELESS_METHODS.has(rpcMethod) ? rpcMethod : "other";
        statelessRequests.set(counted, (statelessRequests.get(counted) ?? 0) + 1);
        if (rpcMethod === "server/discover") telemetry.recordSession(usage);
        const { apiKey } = resolution;
        singleJsonContentType(req);
        return await modern.handle(req, res, body, () =>
          opts.buildServer(
            new UploadPostMcpClient({ apiKey, baseUrl: opts.baseUrl, allowLocalFiles: ALLOW_LOCAL_FILES }),
            clientInfo,
            {
              onToolCall: ({ toolName, isError }) => telemetry.recordToolCall({ ...usage, toolName, isError }),
            }
          )
        );
      }

      // Without a session id only `initialize` can open a session (MCP
      // lifecycle). Anything else gets the answer the SDK transport gives an
      // uninitialized server, here, without building one for it.
      if (!sessionId && answersNotInitialized(req, body)) {
        // Which calls arrive without a session (method names only, never params).
        // `server/discover` only gets here with the stateless revision switched off:
        // this 400 tells the client to fall back to `initialize`, and is not logged
        // (hundreds a minute).
        const methods = jsonRpcMethods(body);
        if (methods !== "server/discover") process.stderr.write(
          `[upload-post-mcp] not-initialized ${req.method ?? "?"} methods=${methods} ` +
            `ua="${String(req.headers["user-agent"] ?? "-").slice(0, 120)}"\n`
        );
        return sendNotInitialized(res);
      }

      // A client that sends `initialize` is starting over: it gets a new
      // session, whatever id it still carries.
      if (seed && hasInitialize(body)) seed = undefined;

      // A signed id only opens again for the key it was issued to.
      if (seed && !sessionTokens.sameKey(seed, keyId)) {
        return sendSessionNotFound(res);
      }

      // While the credential was being checked another request of the same
      // session may have rebuilt it, or be doing so: use that one. From the
      // end of this loop to `rebuilding.set` below nothing awaits.
      if (seed && sessionId) {
        while (rebuilding.has(sessionId)) await rebuilding.get(sessionId);
        const ready = sessions.get(sessionId);
        if (ready) {
          if (ready.keyId !== keyId) return sendSessionNotFound(res);
          touchSession(sessionId, ready);
          session = ready;
        }
      }

      if (!session) {
        // Per-key cap: recycle this key's own longest-idle session in O(1).
        const keyBucket = sessionsByKey.get(keyId);
        if (keyBucket) {
          while (keyBucket.size >= MAX_SESSIONS_PER_KEY) {
            const oldestForKey = keyBucket.values().next().value;
            if (oldestForKey === undefined) break;
            dropSession(oldestForKey);
          }
        }

        // Global cap: evict the longest-idle session in O(1) using Map LRU order.
        while (sessions.size >= MAX_SESSIONS) {
          const oldestId = sessions.keys().next().value;
          if (oldestId === undefined) break;
          dropSession(oldestId);
        }

        const client = new UploadPostMcpClient({
          apiKey: resolution.apiKey,
          baseUrl: opts.baseUrl,
          allowLocalFiles: ALLOW_LOCAL_FILES,
        });
        const initialClientInfo: ClientInfoLike = {
          ...(seed
            ? { ...seed.clientInfo, capabilities: seed.capabilities }
            : clientInfoFromInitialize(body)),
          // The surface a session had depends on the User-Agent it was opened
          // with, not on the one of the request that happens to rebuild it.
          userAgent: seed ? seed.userAgent : req.headers["user-agent"],
        };
        const initialClassified = classifyClient(initialClientInfo.name, initialClientInfo.userAgent);
        const authType = normalizeAuthType(resolution.source);
        const telemetryKeyId = keyId.slice(0, 32);
        let sessionRef: Session | undefined;
        const server = opts.buildServer(client, initialClientInfo, {
          onProfileChange: (profile) => {
            const updated = classifyClient(profile.name, initialClientInfo.userAgent);
            if (sessionRef) {
              sessionRef.clientFamily = updated.family;
              sessionRef.clientRaw = updated.raw;
            }
          },
          onToolCall: ({ toolName, isError, profile, userAgent }) => {
            const live =
              profile?.name && profile.name !== "unknown"
                ? classifyClient(profile.name, userAgent)
                : {
                    family: sessionRef?.clientFamily ?? initialClassified.family,
                    raw: sessionRef?.clientRaw ?? initialClassified.raw,
                  };
            telemetry.recordToolCall({
              keyId: telemetryKeyId,
              clientFamily: live.family,
              clientRaw: live.raw,
              authType,
              toolName,
              isError,
            });
          },
        });
        const transport = new NodeStreamableHTTPServerTransport({
          // No SSE comment lines: streams carry JSON-RPC messages only.
          keepAliveMs: 0,
          sessionIdGenerator: () =>
            seed && sessionId
              ? sessionId
              : sessionTokens.issue(seedFromInitialize(body, req.headers["user-agent"]), keyId),
          onsessioninitialized: (id) => {
            const previous = sessions.get(id);
            if (previous && previous !== built) {
              untrackSession(id, previous);
              void previous.transport.close().catch(() => undefined);
            }
            trackSession(id, built);
            if (!seed) {
              telemetry.recordSession({
                keyId: telemetryKeyId,
                clientFamily: built.clientFamily,
                clientRaw: built.clientRaw,
                authType,
              });
            }
          },
        });
        const built: Session = {
          transport,
          server,
          lastSeenAt: Date.now(),
          keyId,
          authHash,
          clientFamily: initialClassified.family,
          clientRaw: initialClassified.raw,
          authType,
        };
        sessionRef = built;
        transport.onclose = () => {
          const id = transport.sessionId;
          if (id) untrackSession(id, built);
        };
        if (seed && sessionId) {
          // Replay the client's own `initialize`, then serve this request.
          const rebuilding_ = (async (): Promise<Session | undefined> => {
            try {
              await server.connect(transport);
              await replayInitialize(transport, seed, sessionId);
              rebuilt++;
              return built;
            } catch (err) {
              process.stderr.write(
                `[upload-post-mcp] session rebuild failed: ${(err as Error)?.message ?? err}\n`
              );
              untrackSession(sessionId, built);
              void transport.close().catch(() => undefined);
              return undefined;
            }
          })();
          rebuilding.set(sessionId, rebuilding_);
          try {
            session = await rebuilding_;
          } finally {
            if (rebuilding.get(sessionId) === rebuilding_) rebuilding.delete(sessionId);
          }
          if (!session) return sendSessionNotFound(res);
        } else {
          session = built;
          await server.connect(transport);
        }
      }
    }

    if (!(await readBody())) return;

    if (method === "DELETE" && sessionId) markEnded(sessionId);
    // A session has one GET stream for server messages. A client opening a
    // new one has lost the old one (the spec lets it reconnect at any time),
    // often without the server noticing yet: the new stream replaces it
    // instead of being refused with 409.
    if (method === "GET" && sessionId && String(req.headers["accept"] ?? "").includes("text/event-stream")) {
      session.transport.closeStandaloneSSEStream();
    }
    if (body !== undefined) singleJsonContentType(req);
    await session.transport.handleRequest(req, res, body);
   } catch (err) {
    // Any throw/rejection from the request path lands here instead of becoming
    // an unhandledRejection that crashes the process. Turn it into a 500 (or
    // just close the socket if the response is already partially written).
    process.stderr.write(
      `[upload-post-mcp] request handler error (${req.method ?? "?"} ${req.url ?? "?"}): ` +
        `${(err as Error)?.stack ?? err}\n`
    );
    if (!res.headersSent) {
      res.statusCode = 500;
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ error: "internal_server_error" }));
    } else {
      try {
        res.end();
      } catch {
        /* socket already gone — nothing to do */
      }
    }
   }
  });

  const sweeper = setInterval(() => {
    introspectCache.purgeExpired();
    keyChecker.purgeExpired();
    authFailures.purgeExpired();
    for (const [id, until] of ended) {
      if (until < Date.now()) ended.delete(id);
    }
    const cutoff = Date.now() - SESSION_IDLE_TTL_MS;
    let swept = 0;
    for (const [id, s] of sessions) {
      if (s.lastSeenAt < cutoff) {
        dropSession(id);
        swept++;
      } else {
        // Map is maintained in LRU order, so remaining entries are newer.
        break;
      }
    }
    if (swept > 0) {
      process.stderr.write(
        `[upload-post-mcp] swept ${swept} idle session(s), ${sessions.size} active\n`
      );
    }
  }, SESSION_SWEEP_INTERVAL_MS);
  sweeper.unref();

  // Node runs as PID 1 in the container, where the kernel does not apply
  // default signal dispositions — without an explicit handler `docker stop`
  // hangs for its full grace period and ends in SIGKILL.
  let shuttingDown = false;
  const shutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    process.stderr.write(`[upload-post-mcp] ${signal} received, shutting down\n`);
    clearInterval(sweeper);
    for (const id of [...sessions.keys()]) dropSession(id);
    // Stateless requests under way get the seconds below to finish: they hold no session.
    const flushDone = telemetry.stop(3000);
    const closeDone = new Promise<void>((resolve) => httpServer.close(() => resolve()));
    void Promise.allSettled([flushDone, closeDone]).then(() => process.exit(0));
    setTimeout(() => process.exit(0), 5000).unref();
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));

  await new Promise<void>((resolve) => {
    httpServer.listen(opts.port, () => {
      process.stderr.write(
        `[upload-post-mcp] streamable HTTP listening on http://0.0.0.0:${opts.port}/mcp ` +
          `(auth: ApiKey/Bearer header${oauthCfg.enabled ? " + OAuth 2.1 (PKCE+DCR)" : ""})\n`
      );
      resolve();
    });
  });
}

function sendBodyTooLarge(req: IncomingMessage, res: ServerResponse): void {
  res.statusCode = 413;
  res.setHeader("content-type", "application/json");
  res.setHeader("connection", "close");
  res.end(
    JSON.stringify({
      jsonrpc: "2.0",
      error: {
        code: -32600,
        message:
          `Request body is larger than ${Math.round(MAX_BODY_BYTES / 1024 / 1024)} MB. ` +
          "Pass media as a public URL (videoPathOrUrl / photo URLs) instead of inline bytes.",
      },
      id: null,
    })
  );
  // Discard whatever of the body is still unread; the connection closes.
  req.resume();
}

/**
 * Some clients send Content-Type twice ("application/json, application/json"),
 * which the SDK transport refuses. The body is already parsed as JSON here, so
 * the transport (it reads `rawHeaders`) is handed the plain header.
 */
function singleJsonContentType(req: IncomingMessage): void {
  if (!String(req.headers["content-type"] ?? "").includes("application/json")) return;
  const headers = ["content-type", "application/json"];
  for (let i = 0; i < req.rawHeaders.length; i += 2) {
    if (req.rawHeaders[i].toLowerCase() !== "content-type") headers.push(req.rawHeaders[i], req.rawHeaders[i + 1]);
  }
  req.rawHeaders = headers;
}

/** Whether a parsed request carries more than MAX_BODY_VALUES values. */
function hasTooManyValues(body: unknown): boolean {
  let left = MAX_BODY_VALUES;
  const pending: Array<{ value: unknown; isArguments: boolean }> = [{ value: body, isArguments: false }];
  for (let next = pending.pop(); next; next = pending.pop()) {
    const { value, isArguments } = next;
    if (!value || typeof value !== "object") continue;
    const isList = Array.isArray(value);
    const keys = isList ? [] : Object.keys(value);
    left -= isList ? value.length : keys.length;
    if (left < 0) return true;
    if (isList) {
      for (const item of value) pending.push({ value: item, isArguments: false });
      continue;
    }
    for (const key of keys) {
      const child = (value as Record<string, unknown>)[key];
      if (isArguments && FREE_FORM_ARGUMENTS.has(key)) {
        if (child && typeof child === "object") left -= Object.keys(child).length;
        if (left < 0) return true;
        continue;
      }
      pending.push({ value: child, isArguments: key === "arguments" });
    }
  }
  return false;
}

function sendTooManyValues(res: ServerResponse): void {
  sendRefused(res, 413, `Request has more than ${MAX_BODY_VALUES} list items and fields. Split it into several calls.`);
}

function sendRefused(res: ServerResponse, status: number, message: string): void {
  res.statusCode = status;
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32600, message }, id: null }));
}

/** How many calls of a batch ask for a whole listing (tools/list, resources/list…). */
function listCalls(body: unknown): number {
  if (!Array.isArray(body)) return 0;
  return body.filter((m) => /\/list$/.test(String((m as { method?: unknown } | null)?.method ?? "").slice(-40))).length;
}

/** The path without its trailing slashes. A loop: `/\/+$/` takes time quadratic to a run of slashes. */
function withoutTrailingSlashes(path: string): string {
  let end = path.length;
  while (end > 0 && path[end - 1] === "/") end -= 1;
  return path.slice(0, end);
}

/**
 * Whether the SDK transport of a server that was never initialized would
 * answer this request (which has no session id) with its 400 "Server not
 * initialized": the request is well formed and is not an `initialize`.
 * Malformed requests (wrong Accept or Content-Type, not JSON-RPC) and other
 * methods still reach the SDK, so its answer to them does not change.
 */
function answersNotInitialized(req: IncomingMessage, body: unknown): boolean {
  const accept = String(req.headers["accept"] ?? "");
  switch (req.method) {
    case "DELETE":
      return true;
    case "GET":
      return accept.includes("text/event-stream");
    case "POST": {
      if (!accept.includes("application/json") || !accept.includes("text/event-stream")) return false;
      if (!String(req.headers["content-type"] ?? "").includes("application/json")) return false;
      const messages = Array.isArray(body) ? body : [body];
      if (body === undefined || !messages.every((m) => JSONRPCMessageSchema.safeParse(m).success)) return false;
      return !hasInitialize(body);
    }
    default:
      return false;
  }
}

/** JSON-RPC method names of a request body, for logs: at most 5, nothing else. */
export function jsonRpcMethods(body: unknown): string {
  const messages = Array.isArray(body) ? body : body === undefined ? [] : [body];
  const names = messages
    .slice(0, 5)
    .map((m) => (m && typeof m === "object" ? (m as { method?: unknown }).method : undefined))
    .map((m) => (typeof m === "string" ? m.replace(/[^A-Za-z0-9/_.-]/g, "").slice(0, 60) || "?" : "-"));
  if (messages.length > 5) names.push(`+${messages.length - 5}`);
  return names.length ? names.join(",") : "-";
}

function sendNotInitialized(res: ServerResponse): void {
  res.statusCode = 400;
  res.setHeader("content-type", "application/json");
  res.end(
    JSON.stringify({
      jsonrpc: "2.0",
      error: { code: -32000, message: "Bad Request: Server not initialized" },
      id: null,
    })
  );
}

function sendSessionNotFound(res: ServerResponse): void {
  res.statusCode = 404;
  res.setHeader("content-type", "application/json");
  res.end(
    JSON.stringify({
      jsonrpc: "2.0",
      error: { code: -32001, message: "Session not found" },
      id: null,
    })
  );
}

function sendRateLimited(res: ServerResponse): void {
  res.statusCode = 429;
  res.setHeader("retry-after", "60");
  res.setHeader("content-type", "application/json");
  res.end(
    JSON.stringify({
      error: "rate_limited",
      error_description: "Too many requests for this API key. Retry in a minute.",
    })
  );
}

/**
 * 429 for a source held by the auth-failure limiter. Retry-After is when its
 * next request will be looked at again.
 */
function sendTooManyAuthFailures(res: ServerResponse, retryAfterSeconds: number): void {
  res.statusCode = 429;
  res.setHeader("retry-after", String(retryAfterSeconds));
  res.setHeader("content-type", "application/json");
  res.end(
    JSON.stringify({
      error: "too_many_failed_auth",
      error_description:
        "Too many requests with a missing or rejected credential. Send 'Authorization: ApiKey <your_upload_post_api_key>' " +
        "(or connect via OAuth) and retry after the Retry-After delay.",
    })
  );
}

/**
 * 401 with both a legacy `ApiKey` challenge and (when OAuth is enabled) the
 * `Bearer resource_metadata=...` challenge that claude.ai needs to discover
 * the authorization server. Sending BOTH keeps the existing API-key flow
 * working and unlocks the OAuth Custom-Connector flow on the same endpoint.
 * `invalidToken` marks an OAuth token that was sent but no longer works.
 */
function sendUnauthorized(
  res: ServerResponse,
  oauthEnabled: boolean,
  issuer: string,
  invalidToken = false,
  invalidApiKey = false
): void {
  const challenges: string[] = [];
  if (oauthEnabled) {
    const error = invalidToken
      ? `, error="invalid_token", error_description="The access token expired or was revoked"`
      : "";
    challenges.push(
      `Bearer realm="upload-post", resource_metadata="${issuer}/.well-known/oauth-protected-resource"${error}`
    );
  }
  challenges.push('ApiKey realm="upload-post"');
  res.statusCode = 401;
  res.setHeader("www-authenticate", challenges.join(", "));
  res.setHeader("content-type", "application/json");
  if (invalidToken) {
    res.end(
      JSON.stringify({
        error: "invalid_token",
        error_description: "The access token expired or was revoked. Refresh it or reconnect.",
      })
    );
    return;
  }
  if (invalidApiKey) {
    res.end(
      JSON.stringify({
        error: "invalid_api_key",
        error_description:
          "Upload-Post rejected this API key. Copy a current key from the API Keys page of your Upload-Post dashboard.",
      })
    );
    return;
  }
  res.end(
    JSON.stringify({
      error:
        "Missing or malformed Authorization header. Send 'Authorization: ApiKey <your_upload_post_api_key>' (or 'Bearer <key>'). Get your key at https://app.upload-post.com" +
        (oauthEnabled
          ? " — or connect via OAuth from a Custom Connector–capable client (e.g. claude.ai)."
          : ""),
    })
  );
}

function requestPath(url: string): string {
  const queryStart = url.indexOf("?");
  return queryStart >= 0 ? url.slice(0, queryStart) : url;
}

// One stderr line per request once the response is sent. `errors` (default)
// covers non-2xx/3xx answers plus the OAuth surface, which is where connector
// failures show up; `all` adds every MCP call; `off` disables it. Only the
// path, status, auth scheme and user agent are written — never query strings
// or credentials.
const ACCESS_LOG = (process.env.UPLOAD_POST_MCP_ACCESS_LOG ?? "errors").toLowerCase();
const OAUTH_PATHS = new Set(["/register", "/authorize", "/token", "/revoke"]);

const LOG_PATH_MAX = 120;
const JWT_SEGMENT = /^eyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]*(\.[A-Za-z0-9_-]*)?$/;
const TOKENISH_SEGMENT = /^[A-Za-z0-9_\-.~%+=]{24,}$/;

/**
 * A request path as written to the access log: segments that look like a
 * credential (JWT, API key, long random token) are masked, and the whole is
 * cut to a fixed length, so probes that put secrets or junk in the URL do not
 * end up in the logs.
 */
export function maskLogPath(path: string): string {
  const masked = path
    .split("/")
    .map((segment) => {
      if (!segment) return segment;
      if (JWT_SEGMENT.test(segment)) return "<jwt>";
      if (TOKENISH_SEGMENT.test(segment) && /\d/.test(segment) && /[A-Za-z]/.test(segment)) return "<token>";
      return segment.replace(/[^\x21-\x7e]/g, "?");
    })
    .join("/");
  return masked.length > LOG_PATH_MAX ? `${masked.slice(0, LOG_PATH_MAX)}…` : masked;
}

function logAccess(req: IncomingMessage, res: ServerResponse): void {
  if (ACCESS_LOG === "off") return;
  const startedAt = Date.now();
  res.on("finish", () => {
    const path = requestPath(req.url ?? "");
    const oauthSurface = path.startsWith("/.well-known/") || OAUTH_PATHS.has(path);
    const logged = maskLogPath(path);
    if (ACCESS_LOG !== "all" && res.statusCode < 400 && !oauthSurface) return;
    // Some clients send a bare credential with no scheme, so only a known
    // scheme name is ever echoed back.
    const authHeader = req.headers["authorization"];
    const scheme = typeof authHeader === "string" ? authHeader.split(/\s+/, 1)[0].toLowerCase() : "";
    const auth = !scheme ? "none" : ["bearer", "apikey", "basic"].includes(scheme) ? scheme : "other";
    const agent = String(req.headers["user-agent"] ?? "-").slice(0, 120);
    process.stderr.write(
      `[upload-post-mcp] access ${req.method ?? "?"} ${logged} ${res.statusCode} ` +
        `${Date.now() - startedAt}ms auth=${auth} ua="${agent}"\n`
    );
  });
}

/**
 * True for a request made on this machine (or inside this container) that did
 * not come through a reverse proxy.
 */
export function isLocalRequest(req: Pick<IncomingMessage, "headers" | "socket">): boolean {
  if (req.headers["x-forwarded-for"] !== undefined || req.headers["forwarded"] !== undefined) return false;
  return /^(127\.|::1$|::ffff:127\.)/i.test(req.socket.remoteAddress ?? "");
}

function isOpenAiAppsChallengePath(url: string): boolean {
  const path = withoutTrailingSlashes(requestPath(url));
  return path === OPENAI_APPS_CHALLENGE_PATH;
}

function museChallengeToken(): string {
  return process.env.MUSE_CHALLENGE_TOKEN?.trim() || DEFAULT_MUSE_CHALLENGE_TOKEN;
}

function isMuseChallengePath(url: string): boolean {
  const token = museChallengeToken();
  return !!token && withoutTrailingSlashes(requestPath(url)) === `${MUSE_CHALLENGE_PREFIX}${token}`;
}

function sendMuseChallenge(res: ServerResponse, method: string): void {
  const body = `muse-challenge=${museChallengeToken()}`;
  res.statusCode = 200;
  res.setHeader("content-type", "text/plain; charset=utf-8");
  res.setHeader("cache-control", "no-store");
  res.setHeader("content-length", Buffer.byteLength(body));
  res.end(method === "HEAD" ? undefined : body);
}

function openAiAppsChallengeToken(): string {
  return (
    process.env.OPENAI_APPS_CHALLENGE_TOKEN?.trim() ||
    DEFAULT_OPENAI_APPS_CHALLENGE_TOKEN
  );
}

function setOpenAiAppsChallengeHeaders(res: ServerResponse): void {
  res.setHeader("access-control-allow-origin", "*");
  res.setHeader("access-control-allow-methods", "GET, HEAD, OPTIONS");
  res.setHeader("access-control-allow-headers", "*");
  res.setHeader("cache-control", "no-store");
  res.setHeader("vary", "Origin");
}

function sendOpenAiAppsChallengeOptions(res: ServerResponse): void {
  res.statusCode = 204;
  setOpenAiAppsChallengeHeaders(res);
  res.end();
}

function sendOpenAiAppsChallenge(res: ServerResponse, method: string): void {
  const token = openAiAppsChallengeToken();
  res.statusCode = 200;
  setOpenAiAppsChallengeHeaders(res);
  res.setHeader("content-type", "text/plain; charset=utf-8");
  res.setHeader("content-length", Buffer.byteLength(token));
  res.end(method === "HEAD" ? undefined : token);
}

/**
 * Allow-list of Origins permitted to call this server from a browser context.
 * Augmented via the OAUTH_EXTRA_ALLOWED_ORIGINS env var (comma-separated)
 * for self-hosters that front the server with their own dashboard origin.
 *
 * Requests WITHOUT an Origin header (server-to-server: claude.ai backend,
 * curl, MCP stdio bridges, etc.) are allowed through — Origin only ships
 * from browsers, where the DNS-rebinding risk lives.
 */
function isOriginAllowed(origin: string | string[] | undefined): boolean {
  if (!origin || Array.isArray(origin)) return true;
  const value = origin.trim();
  if (!value) return true;
  const defaults = new Set([
    "https://claude.ai",
    "https://claude.com",
    "https://www.claude.ai",
    "https://chatgpt.com",
    "https://chat.openai.com",
    "https://app.upload-post.com",
    "http://localhost",
    "http://127.0.0.1",
  ]);
  for (const extra of (process.env.OAUTH_EXTRA_ALLOWED_ORIGINS ?? "").split(",")) {
    const trimmed = extra.trim();
    if (trimmed) defaults.add(trimmed);
  }
  if (defaults.has(value)) return true;
  // Allow any localhost / 127.0.0.1 port combination for local dev.
  try {
    const url = new URL(value);
    if (url.hostname === "localhost" || url.hostname === "127.0.0.1") return true;
  } catch {
    return false;
  }
  return false;
}

/**
 * Pull `params.clientInfo` out of an `initialize` request body (single or
 * batched) so the server surface can be shaped before the client ever calls
 * `tools/list`. Returns undefined for anything else.
 */
function clientInfoFromInitialize(body: unknown): ClientInfoLike | undefined {
  const messages = Array.isArray(body) ? body : [body];
  for (const message of messages) {
    if (!message || typeof message !== "object") continue;
    const rpc = message as { method?: unknown; params?: { clientInfo?: unknown; capabilities?: unknown } };
    if (rpc.method !== "initialize") continue;
    const info = rpc.params?.clientInfo;
    // Capabilities too: they say whether the client renders MCP Apps views.
    if (info && typeof info === "object") return { ...(info as ClientInfoLike), capabilities: rpc.params?.capabilities };
  }
  return undefined;
}
