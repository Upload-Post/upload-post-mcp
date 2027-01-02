/**
 * Plan limits as next steps the model can relay.
 *
 * The API refuses an upload when the monthly allowance is used up (429,
 * `error_code: monthly_limit_reached`) or when a Free-plan account publishes
 * to TikTok or X (403, `error_code: plan_required`, with `platform`) or passes its
 * YouTube allowance (403, `error_code: youtube_free_plan_limit`). TikTok refuses the
 * whole request; X only when it goes alone, otherwise the other networks go out and
 * X comes back as a failed entry of `results`. The bodies carry an
 * `upgrade_url`, and their message embeds it. The SDK only surfaces the
 * message, so this works from the message text and falls back to the error
 * codes when the raw body comes through.
 */

/**
 * Campaign tags on every upgrade link this server hands out, so the pricing
 * visits and checkouts that start from an MCP client (mostly ChatGPT) can be
 * told apart in analytics. Keys already on the link are kept.
 */
const UTM = { utm_source: "upload-post-mcp", utm_medium: "mcp", utm_campaign: "plan_limit" } as const;

export function tagUpgradeUrl(url: string): string {
  try {
    const u = new URL(url);
    for (const [k, v] of Object.entries(UTM)) if (!u.searchParams.has(k)) u.searchParams.set(k, v);
    return u.toString();
  } catch {
    return url;
  }
}

/** Guide to the daily X allowance each plan includes (docs.upload-post.com). */
export const X_LIMITS_DOCS_URL = "https://docs.upload-post.com/guides/x-usage-limits";

/**
 * One sentence for the X tools (and the server instructions): what happens when
 * an account passes the daily X allowance of its plan.
 */
export const X_ALLOWANCE_NOTE =
  "X usage has a daily allowance per Upload-Post plan: past it, X reads return stored data (`from_snapshot`, `as_of`, `notice`; `quota_exceeded` or 429 `x_daily_read_budget` when nothing is stored) and X posting fails with `x_daily_budget_reached` until 00:00 UTC; tell the user, suggest upgrading the plan and point them to " +
  X_LIMITS_DOCS_URL +
  ".";

/**
 * The same note for ChatGPT, without the upgrade suggestion and the URL: OpenAI's
 * scanner held every tool whose description carried them (2026-12-18).
 */
export const X_ALLOWANCE_NOTE_CHATGPT =
  "X usage has a daily allowance per Upload-Post plan: past it, X reads return stored data (`from_snapshot`, `as_of`, `notice`; `quota_exceeded` or 429 `x_daily_read_budget` when nothing is stored) and X posting fails with `x_daily_budget_reached` until 00:00 UTC; tell the user.";

/**
 * What the tools that write on X say about the plan. Clients other than ChatGPT
 * only: ChatGPT reads it in the answers, as with TikTok.
 */
export const X_PLAN_NOTE =
  " Publishing on X (posts, threads, articles, replies, quotes, reposts and edits) needs the Basic plan or higher when list_users answers `x_requires_upgrade: true`; connecting X and reading it do not. The API decides: it answers `plan_required` when the plan does not include it.";

/** create_comment's allowance on X. ChatGPT keeps the wording it reviewed: its tool texts stay stable. */
export const X_REPLY_LIMIT = "200 a day on paid plans";
export const X_REPLY_LIMIT_CHATGPT = "20 a day on the free plan, 200 on paid plans";

/** Checkout for the Basic plan, the cheapest one that lifts these limits. */
export const UPGRADE_URL = tagUpgradeUrl("https://app.upload-post.com/pricing?plan=basic&interval=monthly&autostart=1");

/**
 * The public page that describes the plans: its buttons lead to the sign-in, none
 * starts a payment. The only page about plans ChatGPT is given: OpenAI's plugin
 * guidelines (5.1) allow "an informational page describing available plans", not
 * a link that starts an upgrade.
 */
export const PLANS_PAGE_URL = tagUpgradeUrl("https://www.upload-post.com/pricing/");

/** What tool descriptions say about `upgrade_url`; ChatGPT's drop it, its answers carry none. */
export const UPGRADE_URL_NOTES = [" with an `upgrade_url` to relay", " (relay `upgrade_url`)", ", relay `upgrade_url`"];

/** `plan` value that `get_account_info` reports for the Free plan. */
export const FREE_PLAN = "Default";

/**
 * True when a list_users or get_account_info answer says the account is on the
 * Free plan. list_users sends the plan in lower case, get_account_info does not.
 */
export function isFreePlan(answer: unknown): boolean {
  const plan = (answer as { plan?: unknown } | null | undefined)?.plan;
  return typeof plan === "string" && plan.toLowerCase() === FREE_PLAN.toLowerCase();
}

/**
 * What the model must say about TikTok on the Free plan before the user
 * connects it or prepares a post. It travels in the answers of the tools that
 * run first, so it does not depend on the client reading the instructions.
 */
export const TIKTOK_FREE_PLAN_NOTICE =
  "This account is on the Free plan, which cannot publish to TikTok: that needs the Basic plan or higher. " +
  `If the user wants TikTok, tell them so now, in their language, before they connect it or prepare the post, and give them this link to upgrade: ${UPGRADE_URL} ` +
  "Do not say the video can be published to TikTok until they have upgraded. TikTok can be connected before or after upgrading.";

const PLAN_WHERE =
  `What each plan includes is described here, give the user this link: ${PLANS_PAGE_URL} ` +
  "The plan is managed in their Upload-Post account, not in this chat.";

/**
 * The same notice for ChatGPT: it says what the plan does not include and where
 * the plans are described, and does not promote the upgrade (PLANS_PAGE_URL).
 */
export const TIKTOK_FREE_PLAN_NOTICE_CHATGPT =
  "This account is on the Free plan, which does not include publishing to TikTok: that is part of the Basic plan and higher ones. " +
  "If the user wants TikTok, tell them so now, in their language, before they connect it or prepare the post. " +
  "Do not say the video can be published to TikTok while the account is on the Free plan. TikTok can be connected in the meantime. " +
  PLAN_WHERE;

const X_STAYS_OPEN =
  "X can be connected, and its posts and analytics read, on any plan. " +
  "If the user asks to publish to X all the same, send the post: the API decides, and the answer says whether it was published.";

/** The same for X. It never tells the model to hold a post back: the API is the one that refuses. */
export const X_FREE_PLAN_NOTICE =
  "This account is on the Free plan, and publishing to X needs the Basic plan or higher. " +
  `If the user wants to publish to X, tell them so now, in their language, before they connect it or prepare the post, and give them this link to upgrade: ${UPGRADE_URL} ` +
  X_STAYS_OPEN;

export const X_FREE_PLAN_NOTICE_CHATGPT =
  "This account is on the Free plan, and publishing to X is part of the Basic plan and higher ones. " +
  "If the user wants to publish to X, tell them so now, in their language, before they connect it or prepare the post. " +
  `${X_STAYS_OPEN} ${PLAN_WHERE}`;

/** Both networks at once, for when the user wants both or has not said which. */
export const TIKTOK_AND_X_FREE_PLAN_NOTICE =
  "This account is on the Free plan, which cannot publish to TikTok, and publishing to X needs the Basic plan or higher too. " +
  `If the user wants to publish to TikTok or X, tell them so now, in their language, before they connect it or prepare the post, and give them this link to upgrade: ${UPGRADE_URL} ` +
  `Do not say the video can be published to TikTok until they have upgraded. TikTok can be connected before or after upgrading. ${X_STAYS_OPEN}`;

export const TIKTOK_AND_X_FREE_PLAN_NOTICE_CHATGPT =
  "This account is on the Free plan, which does not include publishing to TikTok; publishing to TikTok and to X is part of the Basic plan and higher ones. " +
  "If the user wants to publish to TikTok or X, tell them so now, in their language, before they connect it or prepare the post. " +
  `Do not say the video can be published to TikTok while the account is on the Free plan. TikTok can be connected in the meantime. ${X_STAYS_OPEN} ${PLAN_WHERE}`;

/** For an answer where X was refused by the plan and the other networks went ahead. */
export const X_NOT_PUBLISHED_NOTICE =
  "Nothing was published to X: that needs the Basic plan or higher and this account is on the Free plan. The other platforms are not affected. " +
  `Do not send it to X again as is. Tell the user this, in their language, and give them this link to upgrade: ${UPGRADE_URL}`;

export const X_NOT_PUBLISHED_NOTICE_CHATGPT =
  "Nothing was published to X: that is part of the Basic plan and higher ones and this account is on the Free plan. The other platforms are not affected. " +
  `Do not send it to X again as is. Tell the user this, in their language. ${PLAN_WHERE}`;

/** Each notice above with the text ChatGPT gets instead. */
export const NOTICES_FOR_CHATGPT: ReadonlyArray<readonly [string, string]> = [
  [TIKTOK_FREE_PLAN_NOTICE, TIKTOK_FREE_PLAN_NOTICE_CHATGPT],
  [X_FREE_PLAN_NOTICE, X_FREE_PLAN_NOTICE_CHATGPT],
  [TIKTOK_AND_X_FREE_PLAN_NOTICE, TIKTOK_AND_X_FREE_PLAN_NOTICE_CHATGPT],
  [X_NOT_PUBLISHED_NOTICE, X_NOT_PUBLISHED_NOTICE_CHATGPT],
];

/** Networks a Free-plan account cannot publish to. */
export type PaidNetwork = "tiktok" | "x";

/**
 * The ones among `networks` that this account needs a paid plan for. Both
 * list_users and get_account_info say it for X (`x_requires_upgrade`); an API
 * that does not send the field is read as the Free plan's rule.
 */
export function networksNeedingPlan(answer: unknown, networks: PaidNetwork[]): PaidNetwork[] {
  if (!isFreePlan(answer)) return [];
  const xOpen = (answer as { x_requires_upgrade?: unknown }).x_requires_upgrade === false;
  return networks.filter((network) => network !== "x" || !xOpen);
}

/** Fields that carry the notice about `networks`, for an answer about an account on the Free plan. */
export function planFields(networks: PaidNetwork[]): { plan_notice: string; upgrade_url: string } {
  const plan_notice = !networks.includes("x")
    ? TIKTOK_FREE_PLAN_NOTICE
    : networks.includes("tiktok")
      ? TIKTOK_AND_X_FREE_PLAN_NOTICE
      : X_FREE_PLAN_NOTICE;
  return { plan_notice, upgrade_url: UPGRADE_URL };
}

export type PlanErrorKind = "monthly_limit" | "tiktok_plan" | "x_plan" | "youtube_plan";

/** The refusal of X, from the API message or from a raw body. A `plan_required` without `platform` is TikTok's. */
export function isXPlanError(message: string): boolean {
  return (
    /\bX uploads are not available on the Free plan/i.test(message) ||
    (/"error_code"\s*:\s*"plan_required"/.test(message) && /"platform"\s*:\s*"x"/.test(message))
  );
}

export function classifyPlanError(message: string): PlanErrorKind | undefined {
  if (/(?<!ads_)monthly_limit_reached|would exceed your monthly limit/i.test(message)) return "monthly_limit";
  if (/youtube_free_plan_limit|YouTube uploads (on the Free plan are limited|are paused on the Free plan)/i.test(message)) return "youtube_plan";
  if (isXPlanError(message)) return "x_plan";
  if (/plan_required|TikTok uploads are not available on the Free plan/i.test(message)) return "tiktok_plan";
  return undefined;
}

/** The checkout link from the API message, or the Basic plan one. */
export function upgradeUrlFrom(message: string): string {
  const m = message.match(/https:\/\/app\.upload-post\.com\/pricing[^\s"'\\,)]*/);
  return m ? tagUpgradeUrl(m[0].replace(/[.]+$/, "")) : UPGRADE_URL;
}

/** First sentence of every refusal, so the link is not lost at the end of a long answer. */
function showUpgradeLink(url: string): string {
  return `Upgrade link for the user (give it to them in full): ${url}`;
}

const PRICING_LINK = String.raw`https:\/\/(?:app\.|www\.)?upload-post\.com\/(?:pricing|billing)[^\s"'\\)]*`;

/**
 * An API message without its offer to upgrade or its payment link: what is left
 * says what happened. "TikTok uploads are not available on the Free plan.
 * Please upgrade to a paid plan: <link>" keeps the first sentence.
 */
export function withoutOffers(text: string): string {
  return text
    .replace(/"(?:upgrade_url|payment_url)"\s*:\s*(?:"[^"]*"|null)\s*,?\s*/g, "")
    .replace(/,\s*}/g, "}")
    .replace(/ here: https?:\/\/[^\s"']+/g, " from their Upload-Post account")
    .replace(new RegExp(String.raw`[^.!?\n"]*${PRICING_LINK}`, "g"), "")
    // "Upgrade your plan for more, ask for fewer results, or try again tomorrow" keeps what the user can do now.
    .replace(/(^|[.!?)"]\s*)(?:please )?upgrade your plan\b[^.!?,\n"]*?(?:,\s*(?:or\s+)?|\s+or\s+)(\w)/gi, (_m, before: string, next: string) => before + next.toUpperCase())
    .replace(/(^|[.!?)"]\s*)(?:please )?upgrade (?:your plan|to|from)\b[^.!?\n"]*[.!]?/gi, "$1")
    .replace(/([.!?])\s+-\s+/g, "$1 ")
    .replace(/[ \t]+(?=\n|$)/g, "");
}

const X_STILL_WORKS = "Connecting X and reading its posts and analytics still work.";

/** A post refused because of TikTok that also goes to X can be refused there next. */
const xToo = (others: string[]): string =>
  others.includes("x") || others.includes("twitter") ? " X needs the Basic plan or higher too, so check in the answer whether it was published there." : "";

/**
 * An answer where the plan refused X and the rest went ahead, with the sentence
 * to relay before whatever `next_step` it had. The refusal is the entry of X in
 * `results`, or only a line of `warnings` while the upload runs.
 */
export function withXPlanRefusal(result: unknown): unknown {
  if (!result || typeof result !== "object" || Array.isArray(result) || !refusesX(result, undefined, 0)) return result;
  const r = result as Record<string, unknown>;
  return {
    ...r,
    next_step: typeof r.next_step === "string" && r.next_step ? `${X_NOT_PUBLISHED_NOTICE} ${r.next_step}` : X_NOT_PUBLISHED_NOTICE,
    upgrade_url: UPGRADE_URL,
  };
}

function refusesX(node: unknown, key: string | undefined, depth: number): boolean {
  if (!node || typeof node !== "object" || depth > 4) return false;
  const rec = node as Record<string, unknown>;
  if (rec.error_code === "plan_required") return String(rec.platform ?? key).toLowerCase() === "x";
  if (Array.isArray(rec.warnings) && rec.warnings.some((w) => typeof w === "string" && isXPlanError(w))) return true;
  return Object.entries(rec).some(([k, v]) => refusesX(v, k, depth + 1));
}

export interface PlanGuidance {
  text: string;
  structured: Record<string, unknown>;
}

/**
 * The refusal as ChatGPT gets it: what happened and what can still be done,
 * with the page that describes the plans and no upgrade link or pitch.
 */
export function planErrorForChatGpt(message: string, args: { platforms?: unknown }): PlanGuidance | undefined {
  const base = planErrorGuidance(message, args);
  if (!base) return undefined;
  const { upgrade_url: _link, ...fields } = base.structured;
  const requested = Array.isArray(args.platforms) ? (args.platforms as unknown[]).map((p) => String(p).toLowerCase()) : [];
  let text: string;
  if (fields.error_code === "monthly_limit_reached") {
    const remaining = fields.remaining as number | undefined;
    text =
      "This Upload-Post account has used the uploads its plan includes this month, so nothing was published. Do not retry." +
      (remaining !== undefined ? ` ${remaining} upload(s) are left this period, and each platform in a post counts as one.` : "") +
      ` Tell the user this, in their language. ${PLAN_WHERE} Publish again when the allowance renews or the plan changes` +
      (remaining ? ", or now to fewer platforms if they prefer to stay within what is left." : ".");
  } else if (fields.plan_required_for === "youtube") {
    const others = requested.filter((p) => p !== "youtube");
    text =
      "The Free plan includes a small number of YouTube videos every 30 days and this account has used them, so the video was not published to YouTube. " +
      `Do not retry it as is. Tell the user this, in their language: the limit is only on the Free plan. ${PLAN_WHERE}` +
      (others.length ? ` Check in the answer whether ${others.join(", ")} went ahead before publishing there again.` : "");
  } else if (fields.plan_required_for === "x") {
    text =
      "Publishing to X is part of the Basic plan and higher ones, and this account is on the Free plan, so nothing was published. " +
      `Do not retry it as is. Tell the user this, in their language. ${PLAN_WHERE} ${X_STILL_WORKS}`;
  } else {
    const others = requested.filter((p) => p !== "tiktok");
    text =
      "Publishing to TikTok is part of the Basic plan and higher ones, and this account is on the Free plan, so the whole request was refused and nothing was published" +
      (others.length ? `, not even to ${others.join(", ")}` : "") +
      `. Do not retry it as is. Tell the user this, in their language. ${PLAN_WHERE}` +
      (others.length ? ` Offer to publish now to ${others.join(", ")} without TikTok, and do so only if they agree.${xToo(others)}` : "");
  }
  return { text, structured: { ...fields, error: withoutOffers(message), next_step: text, plans_url: PLANS_PAGE_URL } };
}

/**
 * Turn a plan refusal into a next step with `upgrade_url`, or undefined when
 * the error is about something else.
 */
export function planErrorGuidance(message: string, args: { platforms?: unknown }): PlanGuidance | undefined {
  const kind = classifyPlanError(message);
  if (!kind) return undefined;
  const upgrade_url = upgradeUrlFrom(message);

  if (kind === "monthly_limit") {
    const limit = message.match(/monthly limit of (\d+)/i);
    const remaining = message.match(/You have (-?\d+) upload\(s\) remaining/i);
    const usage: Record<string, number> = {};
    if (limit) usage.monthly_limit = Number(limit[1]);
    if (remaining) usage.remaining = Math.max(0, Number(remaining[1]));
    const left =
      usage.remaining !== undefined
        ? ` ${usage.remaining} upload(s) are left this period, and each platform in a post counts as one.`
        : "";
    const text =
      `${showUpgradeLink(upgrade_url)} ` +
      `This Upload-Post account has used up its monthly uploads, so nothing was published. Do not retry.${left} ` +
      "Tell the user, in their language, that the allowance is used up and that paid plans have unlimited uploads. " +
      "Publish again once they confirm they have upgraded" +
      (usage.remaining ? ", or now to fewer platforms if they prefer to stay within what is left." : ".");
    return {
      text,
      structured: { error: message, error_code: "monthly_limit_reached", next_step: text, upgrade_url, ...usage },
    };
  }

  const requested = Array.isArray(args.platforms) ? (args.platforms as unknown[]).map((p) => String(p).toLowerCase()) : [];
  if (kind === "youtube_plan") {
    const others = requested.filter((p) => p !== "youtube");
    const text =
      `${showUpgradeLink(upgrade_url)} ` +
      "The Free plan includes a small number of YouTube videos every 30 days and this account has used them, so the video was not published to YouTube. " +
      "Do not retry it as is. Tell the user this, in their language: paid plans do not have this restriction. " +
      (others.length ? `Check in the answer whether ${others.join(", ")} went ahead before publishing there again. ` : "") +
      "Publish to YouTube once they confirm they have upgraded.";
    return {
      text,
      structured: { error: message, error_code: "youtube_free_plan_limit", next_step: text, upgrade_url, plan_required_for: "youtube" },
    };
  }

  if (kind === "x_plan") {
    const text =
      `${showUpgradeLink(upgrade_url)} ` +
      "Publishing to X needs a paid Upload-Post plan (Basic or higher) and this account is on the Free plan, so nothing was published. " +
      `Do not retry it as is. Tell the user this, in their language. ${X_STILL_WORKS} Publish to X once they confirm they have upgraded.`;
    return {
      text,
      structured: { error: message, error_code: "plan_required", next_step: text, upgrade_url, plan_required_for: "x" },
    };
  }

  const others = requested.filter((p) => p !== "tiktok");
  const text =
    `${showUpgradeLink(upgrade_url)} ` +
    "TikTok needs a paid Upload-Post plan (Basic or higher) and this account is on the Free plan, so the whole request was refused and nothing was published" +
    (others.length ? `, not even to ${others.join(", ")}` : "") +
    ". Do not retry it as is. Tell the user this, in their language. " +
    (others.length
      ? `Offer to publish now to ${others.join(", ")} without TikTok, and do so only if they agree; TikTok can follow once they have upgraded.${xToo(others)}`
      : "Publish to TikTok once they confirm they have upgraded.");
  return {
    text,
    structured: { error: message, error_code: "plan_required", next_step: text, upgrade_url, plan_required_for: "tiktok" },
  };
}
