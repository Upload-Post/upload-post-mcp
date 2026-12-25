/**
 * Lightweight, opt-in usage telemetry aggregator for the hosted HTTP MCP server.
 *
 * Counts tool calls, tool errors, and fresh sessions in memory keyed by
 * (UTC date, hashed API key, client_family, client_raw, auth_type, tool_name)
 * and flushes them asynchronously in batches every 60s (and on shutdown) to
 * the configured upstream backend (`${OAUTH_UPSTREAM_BASE_URL}/api/internal/mcp/usage`).
 *
 * Open-source safe: completely disabled unless both upstream URL and internal
 * secret are provided (and not disabled via `UPLOAD_POST_MCP_USAGE_TELEMETRY=false`).
 * Never stores raw API keys, emails, or tool arguments, and never throws or
 * blocks MCP request handling.
 */

export type ClientFamily =
  | "chatgpt"
  | "codex"
  | "claude-code"
  | "claude-ai"
  | "cursor"
  | "antigravity"
  | "other";

export type AuthType = "oauth" | "apikey";

export interface ClassifiedClient {
  family: ClientFamily;
  raw: string;
}

export interface UsageEntry {
  date: string;
  key_id: string;
  client_family: ClientFamily;
  client_raw: string;
  auth_type: AuthType;
  tool_name: string;
  tool_calls: number;
  tool_errors: number;
  sessions: number;
}

export interface UsageTelemetryOptions {
  /** Full URL of the ingestion endpoint (e.g. https://api.upload-post.com/api/internal/mcp/usage). */
  endpointUrl?: string;
  /** Shared secret sent as `x-internal-secret`. */
  internalSecret?: string;
  /** Flush cadence in milliseconds (default 60s). */
  flushIntervalMs?: number;
  /** Hard cap on distinct in-memory buckets to bound RAM during upstream outages. */
  maxBuckets?: number;
  /** Max entries per HTTP POST batch (must be <= backend cap). */
  batchSize?: number;
  /** Injectable fetch for tests. */
  fetchFn?: typeof fetch;
  /** Injectable clock for tests. */
  now?: () => Date;
}

const DEFAULT_FLUSH_MS = 60_000;
const DEFAULT_MAX_BUCKETS = 20_000;
const DEFAULT_BATCH_SIZE = 2_500;
// The client writes its own name, as long as the request body allows, and the
// patterns below run on the server's only thread.
const MAX_CLIENT_CHARS = 300;

function matchClientFamily(value: string): ClientFamily | null {
  if (!value) return null;
  const s = value.slice(0, MAX_CLIENT_CHARS).toLowerCase();
  // Codex must be checked before ChatGPT because Codex sends "openai-mcp (Codex)".
  if (/\bcodex\b|codex-mcp|openai.*codex/.test(s)) return "codex";
  if (/openai-mcp|chatgpt|\bopenai\b/.test(s)) return "chatgpt";
  // Claude Code must be checked before Claude.ai / general Claude.
  if (/claude[-_\s]?code/.test(s)) return "claude-code";
  if (/claude|anthropic/.test(s)) return "claude-ai";
  if (/\bcursor\b|cursor[-_]/.test(s)) return "cursor";
  if (/antigravity/.test(s)) return "antigravity";
  return null;
}

function cleanRawName(clientName: string, userAgent: string): string {
  if (clientName && clientName.toLowerCase() !== "unknown") {
    return clientName.slice(0, 80);
  }
  if (userAgent) {
    const token = userAgent.split(/\s+/)[0]?.split("/")[0]?.trim() ?? "";
    if (token) return token.slice(0, 80);
  }
  return "unknown";
}

/** Classify an MCP client from `clientInfo.name` and optional HTTP `User-Agent`. */
export function classifyClient(clientName?: unknown, userAgent?: unknown): ClassifiedClient {
  const name = typeof clientName === "string" ? clientName.trim() : "";
  const ua = typeof userAgent === "string" ? userAgent.trim() : "";
  const family = matchClientFamily(name) ?? matchClientFamily(ua) ?? "other";
  const raw = cleanRawName(name, ua);
  return { family, raw };
}

export function normalizeAuthType(source: "oauth" | "apikey" | "bearer_raw"): AuthType {
  return source === "oauth" ? "oauth" : "apikey";
}

function utcDateString(d: Date): string {
  return d.toISOString().slice(0, 10);
}

export class UsageTelemetry {
  readonly enabled: boolean;
  private readonly endpointUrl: string;
  private readonly internalSecret: string;
  private readonly flushIntervalMs: number;
  private readonly maxBuckets: number;
  private readonly batchSize: number;
  private readonly fetchFn: typeof fetch;
  private readonly now: () => Date;

  private buckets = new Map<string, UsageEntry>();
  private timer: NodeJS.Timeout | undefined;
  private flushing: Promise<void> | null = null;
  private consecutiveFailures = 0;

  constructor(opts: UsageTelemetryOptions) {
    const disabledByEnv = /^(0|false|no|off)$/i.test(
      process.env.UPLOAD_POST_MCP_USAGE_TELEMETRY?.trim() ?? ""
    );
    this.endpointUrl = (opts.endpointUrl ?? "").trim();
    this.internalSecret = (opts.internalSecret ?? "").trim();
    this.enabled = !disabledByEnv && this.endpointUrl.length > 0 && this.internalSecret.length > 0;
    this.flushIntervalMs = opts.flushIntervalMs ?? DEFAULT_FLUSH_MS;
    this.maxBuckets = opts.maxBuckets ?? DEFAULT_MAX_BUCKETS;
    this.batchSize = opts.batchSize ?? DEFAULT_BATCH_SIZE;
    this.fetchFn = opts.fetchFn ?? fetch;
    this.now = opts.now ?? (() => new Date());
  }

  /** Number of pending distinct buckets waiting to be flushed. */
  get pendingBuckets(): number {
    return this.buckets.size;
  }

  start(): void {
    if (!this.enabled || this.timer) return;
    this.timer = setInterval(() => {
      void this.flush();
    }, this.flushIntervalMs);
    this.timer.unref();
  }

  recordSession(params: {
    keyId: string;
    clientFamily: ClientFamily;
    clientRaw: string;
    authType: AuthType;
  }): void {
    if (!this.enabled) return;
    this.add({
      date: utcDateString(this.now()),
      key_id: params.keyId.slice(0, 64),
      client_family: params.clientFamily,
      client_raw: params.clientRaw.slice(0, 80) || "unknown",
      auth_type: params.authType,
      tool_name: "",
      tool_calls: 0,
      tool_errors: 0,
      sessions: 1,
    });
  }

  recordToolCall(params: {
    keyId: string;
    clientFamily: ClientFamily;
    clientRaw: string;
    authType: AuthType;
    toolName: string;
    isError: boolean;
  }): void {
    if (!this.enabled) return;
    this.add({
      date: utcDateString(this.now()),
      key_id: params.keyId.slice(0, 64),
      client_family: params.clientFamily,
      client_raw: params.clientRaw.slice(0, 80) || "unknown",
      auth_type: params.authType,
      tool_name: (params.toolName || "unknown").slice(0, 80),
      tool_calls: 1,
      tool_errors: params.isError ? 1 : 0,
      sessions: 0,
    });
  }

  private add(entry: UsageEntry): void {
    const key = `${entry.date}\0${entry.key_id}\0${entry.client_family}\0${entry.client_raw}\0${entry.auth_type}\0${entry.tool_name}`;
    const existing = this.buckets.get(key);
    if (existing) {
      existing.tool_calls += entry.tool_calls;
      existing.tool_errors += entry.tool_errors;
      existing.sessions += entry.sessions;
      return;
    }
    if (this.buckets.size >= this.maxBuckets) {
      // Trigger an async flush to free space; drop new keys until space is freed.
      void this.flush();
      return;
    }
    this.buckets.set(key, entry);
  }

  /** Atomically drain pending counters and POST them in non-blocking batches. Never throws. */
  async flush(timeoutMs = 8_000): Promise<void> {
    if (!this.enabled) return;
    if (this.flushing) return this.flushing;
    if (this.buckets.size === 0) return;

    const drained = this.buckets;
    this.buckets = new Map();

    const entries = Array.from(drained.values());
    const run = (async () => {
      try {
        for (let i = 0; i < entries.length; i += this.batchSize) {
          const chunk = entries.slice(i, i + this.batchSize);
          const res = await this.fetchFn(this.endpointUrl, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "x-internal-secret": this.internalSecret,
            },
            body: JSON.stringify({ entries: chunk }),
            signal: AbortSignal.timeout(timeoutMs),
          });
          await res.body?.cancel().catch(() => undefined);
          if (!res.ok) {
            throw new Error(`HTTP ${res.status}`);
          }
        }
        this.consecutiveFailures = 0;
      } catch (err) {
        this.consecutiveFailures++;
        if (this.consecutiveFailures <= 3 || this.consecutiveFailures % 10 === 0) {
          process.stderr.write(
            `[upload-post-mcp] usage telemetry flush failed (#${this.consecutiveFailures}): ` +
              `${(err as Error)?.message ?? err}\n`
          );
        }
        // Re-merge at most once on transient failure so sustained outages never leak memory.
        if (this.consecutiveFailures === 1) {
          for (const entry of entries) {
            if (this.buckets.size >= this.maxBuckets) break;
            this.add(entry);
          }
        }
      }
    })();

    this.flushing = run.finally(() => {
      this.flushing = null;
    });
    return this.flushing;
  }

  async stop(timeoutMs = 3_000): Promise<void> {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    if (!this.enabled) return;
    if (this.flushing) {
      await Promise.race([
        this.flushing,
        new Promise<void>((resolve) => setTimeout(resolve, timeoutMs).unref()),
      ]);
    }
    await this.flush(timeoutMs);
  }
}
