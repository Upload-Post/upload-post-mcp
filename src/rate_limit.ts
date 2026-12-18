import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ToolResult } from "./schemas.js";

/**
 * 429 answers from the Upload-Post API, told to the model as "wait N seconds"
 * instead of a bare error, plus a short in-memory backoff per API key and
 * tool: a model that calls the same tool again at once is answered here,
 * without reaching the API, until the wait is over.
 *
 * Plan refusals that are also 429 (monthly upload allowance) carry an
 * `upgrade_url` and keep their own answer: they are not a reason to wait.
 */

export const RATE_LIMITED_CODE = "rate_limited";
/** Wait suggested when the API gives no Retry-After. */
const DEFAULT_WAIT_SECONDS = 10;
/** Longest a repeated call is answered locally; the model is still told the full wait. */
const MAX_LOCAL_BACKOFF_SECONDS = 60;
const MAX_ENTRIES = 10_000;

type CallHandler = (request: unknown, extra: unknown) => Promise<unknown>;

export const rateLimitClock = { now: () => Date.now() };

const backoff = new Map<string, number>();

/** Seconds to wait when `err` is an API 429 (not a plan refusal), else undefined. */
export function rateLimitWait(err: unknown): number | undefined {
  const e = (err ?? {}) as { status?: unknown; retryAfter?: unknown; message?: unknown };
  const message = typeof e.message === "string" ? e.message : typeof err === "string" ? err : "";
  const status = typeof e.status === "number" ? e.status : Number(/failed \((\d{3})\)/.exec(message)?.[1]);
  if (status !== 429) return undefined;
  if (/upgrade_url|monthly_limit_reached|plan_required/.test(message)) return undefined;
  const header = typeof e.retryAfter === "number" && Number.isFinite(e.retryAfter) ? e.retryAfter : undefined;
  const fromBody = Number(/"retry_after(?:_seconds)?"\s*:\s*"?(\d+)/.exec(message)?.[1]);
  const seconds = header ?? (Number.isFinite(fromBody) ? fromBody : undefined) ?? DEFAULT_WAIT_SECONDS;
  return Math.max(1, Math.ceil(seconds));
}

function waitStep(seconds: number): string {
  return `Rate limited by Upload-Post: wait ${seconds} s before calling this tool again. Do not retry before then; if the user is waiting, tell them it will be possible in ${seconds} s.`;
}

/** The error result for an API 429: the API's message plus how long to wait. */
export function rateLimitedResult(message: string, seconds: number): ToolResult {
  const next_step = waitStep(seconds);
  return {
    isError: true,
    content: [{ type: "text", text: `${message}\n\n${next_step}` }],
    structuredContent: {
      result: { error: message, error_code: RATE_LIMITED_CODE, retry_after_seconds: seconds, next_step },
    },
  };
}

function prune(now: number): void {
  if (backoff.size < MAX_ENTRIES) return;
  for (const [key, until] of backoff) if (until <= now) backoff.delete(key);
  // Still full: drop the oldest entries (Map keeps insertion order).
  for (const key of backoff.keys()) {
    if (backoff.size < MAX_ENTRIES) break;
    backoff.delete(key);
  }
}

/** Forget every backoff (tests). */
export function resetRateLimitBackoff(): void {
  backoff.clear();
}

/**
 * Wrap `tools/call`: answer locally while a backoff runs, and start one when a
 * tool comes back rate limited.
 */
export function installRateLimitBackoff(server: McpServer, keyId: () => string): void {
  const handlers = (server.server as unknown as { _requestHandlers?: Map<string, CallHandler> })._requestHandlers;
  const original = handlers?.get("tools/call");
  if (!handlers || !original) return;
  handlers.set("tools/call", async (request, extra) => {
    const name = String((request as { params?: { name?: unknown } })?.params?.name ?? "?").slice(0, 80);
    const key = `${keyId()}:${name}`;
    const now = rateLimitClock.now();
    const until = backoff.get(key);
    if (until !== undefined) {
      if (until > now) {
        const seconds = Math.max(1, Math.ceil((until - now) / 1000));
        return rateLimitedResult(
          `Not sent: ${name} was rate limited by Upload-Post moments ago (answered by the MCP server without calling the API).`,
          seconds
        );
      }
      backoff.delete(key);
    }
    const result = await original(request, extra);
    try {
      const r = result as { isError?: boolean; structuredContent?: { result?: Record<string, unknown> } };
      const s = r?.structuredContent?.result;
      if (r?.isError && s?.error_code === RATE_LIMITED_CODE && typeof s.retry_after_seconds === "number") {
        prune(now);
        backoff.set(key, now + Math.min(s.retry_after_seconds, MAX_LOCAL_BACKOFF_SECONDS) * 1000);
      }
    } catch {
      // The backoff must never change the answer.
    }
    return result;
  });
}
