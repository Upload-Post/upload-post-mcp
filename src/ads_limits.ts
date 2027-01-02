/**
 * The plan limits of Ads, as next steps the model can relay.
 *
 * The API refuses with a 403 a new ad past the Free plan's monthly allowance
 * (`ads_monthly_limit_reached`) and an ad account the plan has no room for
 * (`ads_accounts_limit_reached`). Nothing else in Ads is limited: reading,
 * editing, pausing and deleting always work, and the answer says so, because
 * the user may be trying to stop spending.
 */
import { errorBody } from "./error_details.js";
import { PLANS_PAGE_URL, UPGRADE_URL, tagUpgradeUrl } from "./plan.js";

export const ADS_MONTHLY_LIMIT = "ads_monthly_limit_reached";
export const ADS_ACCOUNTS_LIMIT = "ads_accounts_limit_reached";

type Json = Record<string, unknown>;

const NETWORKS: Record<string, string> = {
  meta: "Meta", tiktok: "TikTok", linkedin: "LinkedIn", pinterest: "Pinterest", x: "X", google: "Google", chatgpt: "ChatGPT",
};
const STILL_WORKS = "The current ads are not affected: they can still be read, edited, paused and deleted.";

export function isAdsLimit(body: unknown): body is Json {
  const code = (body as Json | null | undefined)?.error_code;
  return code === ADS_MONTHLY_LIMIT || code === ADS_ACCOUNTS_LIMIT;
}

const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);

/** What happened, in neutral words: no plan is offered here. */
function whatHappened(body: Json): string {
  const network = NETWORKS[String(body.network)] ?? "";
  const ad = network ? `${network} ad` : "ad";
  const limit = num(body.limit);
  const used = num(body.used);
  if (body.error_code === ADS_ACCOUNTS_LIMIT) {
    return `This Upload-Post plan includes ${limit ?? "a limited number of"} ${ad} accounts` +
      `${used !== undefined ? ` and ${used} are connected` : ""}, so this one was not connected.`;
  }
  const allowance = `The Free plan includes ${limit ?? 1} new ${ad} a month`;
  return limit !== undefined && used !== undefined && used < limit
    ? `${allowance} and this call would create more than that, so no ad was created.`
    : `${allowance} and this account has already created it, so no ad was created.`;
}

/** What the user can do without changing plan. */
function withoutUpgrading(body: Json): string {
  if (body.error_code === ADS_ACCOUNTS_LIMIT) return "They can disconnect an ad account they no longer use to make room; the connected ones keep working.";
  const when = typeof body.resets_at === "string" ? ` The allowance renews on ${body.resets_at.slice(0, 10)}.` : "";
  const fewer = (num(body.used) ?? 1) < (num(body.limit) ?? 1) ? " One ad on its own can still be created this month." : "";
  return `${STILL_WORKS}${fewer}${when}`;
}

/** The refusal as structured fields and text, or undefined when the error is about something else. */
export function adsLimitGuidance(err: unknown): { text: string; structured: Json } | undefined {
  const body = errorBody(err);
  if (!isAdsLimit(body)) return undefined;
  const error = typeof body.message === "string" && body.message ? body.message : whatHappened(body);
  const next = body.next_plan as { name?: unknown; limit?: unknown } | null | undefined;
  // The top plan has nothing above it: the API sends no link, and none is made up.
  const upgrade_url = typeof body.upgrade_url === "string" ? tagUpgradeUrl(body.upgrade_url) : next ? UPGRADE_URL : undefined;
  const gain = !next || typeof next.name !== "string"
    ? ""
    : body.error_code === ADS_ACCOUNTS_LIMIT
      ? ` The ${next.name} plan includes ${num(next.limit) ?? "more"} per network.`
      : ` With the ${next.name} plan or higher, new ads have no limit.`;
  const next_step =
    (upgrade_url ? `Upgrade link for the user (give it to them in full): ${upgrade_url} ` : "") +
    `${whatHappened(body)} Do not retry it as is. Tell the user this, in their language.${gain} ${withoutUpgrading(body)}`;
  const { success: _s, code: _c, message: _m, upgrade_url: _u, next_step: _n, ...facts } = body;
  return { text: next_step, structured: { ...facts, error, next_step, ...(upgrade_url ? { upgrade_url } : {}) } };
}

/** The same for ChatGPT: no upgrade link and no pitch, only the page that describes the plans (see chatgpt_answers.ts). */
export function adsLimitForChatGpt(body: Json): { text: string; structured: Json } {
  const { upgrade_url: _u, next_plan: _p, ...facts } = body;
  const error = whatHappened(body);
  const next_step =
    `Do not retry it as is. Tell the user this, in their language. ${withoutUpgrading(body)} ` +
    `What each plan includes is described here, give the user this link: ${PLANS_PAGE_URL} ` +
    "The plan is managed in their Upload-Post account, not in this chat.";
  return { text: `${error}\n\n${next_step}`, structured: { ...facts, error, next_step, plans_url: PLANS_PAGE_URL } };
}
