import type { McpServer } from "@modelcontextprotocol/server";
import type { ToolResult } from "./schemas.js";
import { errorBody } from "./error_details.js";

/**
 * 429 answers from the Upload-Post API, told to the model as "wait N seconds"
 * instead of a bare error, plus a short in-memory backoff per API key and
 * tool: a model that calls the same tool again at once is answered here,
 * without reaching the API, until the wait is over.
 *
 * Plan refusals that are also 429 (monthly upload allowance) carry an
 * `upgrade_url` and keep their own answer: they are not a reason to wait.
 * Nor is `x_daily_budget_reached` in X Ads (a post with X's AI label, over the
 * plan's daily X allowance): it ends at 00:00 UTC, and the same tool has to be
 * able to pause an ad in the meantime. Nor is `linkedin_ads_rate_limited`: it
 * is a daily limit, or LinkedIn's own, and its message says which. Nor are the
 * two of Meta Ads that do not end in seconds: the daily requests, and the budget
 * changes of one campaign or ad set per hour, which must not stop a pause.
 *
 * A 429 `daily_engagement_cap` (comments, replies or likes of one connected
 * account on one network, per UTC day) is told as "daily limit reached, do
 * not retry today", and the same tool for the same profile, network and
 * action is answered locally until the reset (other profiles, networks and
 * actions still go through).
 */

export const RATE_LIMITED_CODE = "rate_limited";
/** Wait suggested when the API gives no Retry-After. */
const DEFAULT_WAIT_SECONDS = 10;
/** Longest a repeated call is answered locally; the model is still told the full wait. */
const MAX_LOCAL_BACKOFF_SECONDS = 60;
const MAX_ENTRIES = 10_000;
export const ENGAGEMENT_CAP_CODE = "daily_engagement_cap";
/**
 * `details.code` of the ads routes that keep the API's own answer: the plan's daily X
 * allowance has no room for the post, or LinkedIn Ads or Meta Ads have a limit that seconds do not end.
 */
const ADS_LIMIT_CODES = ["x_daily_budget_reached", "linkedin_ads_rate_limited", "daily_limit_reached", "budget_change_limit"];
/** Longest a daily engagement cap is held locally (the API resets it at 00:00 UTC). */
const MAX_CAP_BACKOFF_SECONDS = 24 * 3600;

type CallHandler = (request: unknown, extra: unknown) => Promise<unknown>;

export const rateLimitClock = { now: () => Date.now() };

/** Key -> when the hold ends, plus the daily cap it repeats when there is one. */
const backoff = new Map<string, { until: number; cap?: EngagementCap }>();

export interface EngagementCap {
  platform?: string;
  action?: string;
  limit?: number;
  used?: number;
  resets_at: string;
  retry_after_seconds: number;
}

const NETWORK_NAMES: Record<string, string> = {
  youtube: "YouTube", linkedin: "LinkedIn", x: "X", tiktok: "TikTok", instagram: "Instagram",
  facebook: "Facebook", threads: "Threads", reddit: "Reddit", bluesky: "Bluesky", pinterest: "Pinterest",
  google_business: "Google Business", mastodon: "Mastodon",
};
const ACTION_WORDS: Record<string, string> = {
  comment: "comments and public replies",
  private_reply: "private replies",
  like: "likes",
};

function networkName(platform: string | undefined): string {
  if (!platform) return "this network";
  return NETWORK_NAMES[platform] ?? platform;
}

function finite(value: unknown): number | undefined {
  const n = typeof value === "string" && value.trim() ? Number(value) : value;
  return typeof n === "number" && Number.isFinite(n) ? n : undefined;
}

/** The daily engagement cap a 429 reports, else undefined. */
export function engagementCap(err: unknown): EngagementCap | undefined {
  const e = (err ?? {}) as { status?: unknown; retryAfter?: unknown; message?: unknown; errorCode?: unknown; code?: unknown };
  const message = typeof e.message === "string" ? e.message : typeof err === "string" ? err : "";
  const status = typeof e.status === "number" ? e.status : Number(/failed \((\d{3})\)/.exec(message)?.[1]);
  if (status !== 429) return undefined;
  const body = errorBody(err) ?? {};
  const isCap =
    body.error_code === ENGAGEMENT_CAP_CODE || e.errorCode === ENGAGEMENT_CAP_CODE || e.code === ENGAGEMENT_CAP_CODE || message.includes(ENGAGEMENT_CAP_CODE);
  if (!isCap) return undefined;
  const now = rateLimitClock.now();
  const resetsAt = typeof body.resets_at === "string" ? Date.parse(body.resets_at) : NaN;
  const nextMidnight = (() => {
    const d = new Date(now);
    return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1);
  })();
  const header = finite(e.retryAfter);
  const seconds =
    header ?? finite(body.retry_after_seconds) ?? (Number.isFinite(resetsAt) ? (resetsAt - now) / 1000 : (nextMidnight - now) / 1000);
  const wait = Math.max(1, Math.ceil(seconds));
  const at = Number.isFinite(resetsAt) ? resetsAt : now + wait * 1000;
  const str = (v: unknown) => (typeof v === "string" && v ? v.slice(0, 40) : undefined);
  return {
    platform: str(body.platform),
    action: str(body.action),
    limit: finite(body.limit),
    used: finite(body.used),
    resets_at: new Date(at).toISOString().replace(/\.\d{3}Z$/, "Z"),
    retry_after_seconds: wait,
  };
}

function capStep(cap: EngagementCap): string {
  const what = cap.action ? ACTION_WORDS[cap.action] ?? cap.action : "comments, replies or likes";
  const count = cap.limit !== undefined ? ` (${cap.used ?? cap.limit} of ${cap.limit} ${what} today)` : "";
  return (
    `Daily limit for this account on ${networkName(cap.platform)} reached${count}; it resets at ${cap.resets_at} (00:00 UTC). ` +
    `Do not retry today, not even with another wording or another of these tools: tell the user it will work again after the reset. ` +
    `Only ${what} from this connected account on ${networkName(cap.platform)} are paused; other accounts and networks are not affected.`
  );
}

/** The error result for a 429 daily_engagement_cap. */
export function engagementCapResult(message: string, cap: EngagementCap): ToolResult {
  const next_step = capStep(cap);
  return {
    isError: true,
    content: [{ type: "text", text: `${message}\n\n${next_step}` }],
    structuredContent: {
      result: { error: message, error_code: ENGAGEMENT_CAP_CODE, ...cap, next_step },
    },
  };
}

/** Seconds to wait when `err` is an API 429 (not a plan refusal), else undefined. */
export function rateLimitWait(err: unknown): number | undefined {
  const e = (err ?? {}) as { status?: unknown; retryAfter?: unknown; message?: unknown };
  const message = typeof e.message === "string" ? e.message : typeof err === "string" ? err : "";
  const status = typeof e.status === "number" ? e.status : Number(/failed \((\d{3})\)/.exec(message)?.[1]);
  if (status !== 429) return undefined;
  if (/upgrade_url|monthly_limit_reached|plan_required/.test(message)) return undefined;
  if (engagementCap(err)) return undefined;
  if (ADS_LIMIT_CODES.includes(String((errorBody(err)?.details as { code?: unknown } | undefined)?.code))) return undefined;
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
  for (const [key, entry] of backoff) if (entry.until <= now) backoff.delete(key);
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
    const params = (request as { params?: { name?: unknown; arguments?: unknown } })?.params;
    const name = String(params?.name ?? "?").slice(0, 80);
    const key = `${keyId()}:${name}`;
    const capKey = `${key}:cap:${capScope(params?.arguments)}`;
    const now = rateLimitClock.now();
    for (const k of [key, capKey]) {
      const entry = backoff.get(k);
      if (entry === undefined) continue;
      if (entry.until <= now) {
        backoff.delete(k);
        continue;
      }
      const seconds = Math.max(1, Math.ceil((entry.until - now) / 1000));
      if (entry.cap) {
        return engagementCapResult(
          `Not sent: the daily limit of this account was reached earlier today (answered by the MCP server without calling the API).`,
          { ...entry.cap, retry_after_seconds: seconds }
        );
      }
      return rateLimitedResult(
        `Not sent: ${name} was rate limited by Upload-Post moments ago (answered by the MCP server without calling the API).`,
        seconds
      );
    }
    const result = await original(request, extra);
    try {
      const r = result as { isError?: boolean; structuredContent?: { result?: Record<string, unknown> } };
      const s = r?.structuredContent?.result;
      if (r?.isError && s?.error_code === RATE_LIMITED_CODE && typeof s.retry_after_seconds === "number") {
        prune(now);
        backoff.set(key, { until: now + Math.min(s.retry_after_seconds, MAX_LOCAL_BACKOFF_SECONDS) * 1000 });
      } else if (r?.isError && s?.error_code === ENGAGEMENT_CAP_CODE && typeof s.retry_after_seconds === "number") {
        prune(now);
        const cap: EngagementCap = {
          platform: typeof s.platform === "string" ? s.platform : undefined,
          action: typeof s.action === "string" ? s.action : undefined,
          limit: typeof s.limit === "number" ? s.limit : undefined,
          used: typeof s.used === "number" ? s.used : undefined,
          resets_at: String(s.resets_at ?? "").slice(0, 40),
          retry_after_seconds: s.retry_after_seconds,
        };
        backoff.set(capKey, { until: now + Math.min(s.retry_after_seconds, MAX_CAP_BACKOFF_SECONDS) * 1000, cap });
      }
    } catch {
      // The backoff must never change the answer.
    }
    return result;
  });
}

/**
 * What a daily cap is counted on, from the call's arguments: profile, network
 * and action (comment_action / post_action carry several actions, only the
 * capped one is held).
 */
function capScope(args: unknown): string {
  const a = (args && typeof args === "object" ? args : {}) as Record<string, unknown>;
  const pick = (...keys: string[]) => {
    for (const k of keys) if (typeof a[k] === "string" && a[k]) return (a[k] as string).slice(0, 100);
    return "";
  };
  return [pick("user", "profile", "profile_username"), pick("platform"), pick("action")].join("|");
}
