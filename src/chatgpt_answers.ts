/**
 * What ChatGPT gets instead of an upgrade or payment link.
 *
 * OpenAI's plugin guidelines (5.1, "Commerce and monetization") let a plugin
 * explain that something is not in the user's plan and link to a page that
 * describes the plans (PLANS_PAGE_URL). They forbid promoting an upgrade and
 * linking to a checkout or to a page that starts one, and a plugin that does can
 * be removed. API answers carry those links in many places
 * (plan refusals, the DM allowance, unpaid invoices, stored post errors), so
 * they are taken out here, at the one exit every tool answer goes through,
 * rather than in each tool. Other clients keep them.
 */
import { PLANS_PAGE_URL, TIKTOK_FREE_PLAN_NOTICE, TIKTOK_FREE_PLAN_NOTICE_CHATGPT, planErrorForChatGpt, withoutOffers } from "./plan.js";

type Json = Record<string, unknown>;

/** Cheap test on the serialized answer: most of them have nothing to take out. */
const SUSPECT = /upgrade|payment_url|next_plan|upload-post\.com\/(?:pricing|billing)/i;

const LINK_KEYS = new Set(["payment_url", "next_plan"]);

/**
 * Fields the API writes itself. `message` is left out of a successful answer
 * unless it is about billing: in DMs and comments it is somebody's text.
 */
const API_TEXT = /^(?:error|error_message|notice|plan_notice|next_step|warning|hint|detail|reason)$/;

const isObject = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);

function cleanText(text: string): string {
  // The notice brings its own link, so it goes in after the cleaning.
  const parts = text.split(TIKTOK_FREE_PLAN_NOTICE);
  return parts
    .map((part, i) => (i < parts.length - 1 && /\s$/.test(part) ? `${withoutOffers(part)} ` : withoutOffers(part)))
    .join(TIKTOK_FREE_PLAN_NOTICE_CHATGPT);
}

function clean(node: unknown, isError: boolean): unknown {
  if (Array.isArray(node)) return node.map((v) => clean(v, isError));
  if (!isObject(node)) return node;
  // An unpaid invoice: the API adds this block, with a link and a discount, to every answer.
  const unpaid = "payment_url" in node;
  const out: Json = {};
  for (const [key, value] of Object.entries(node)) {
    if (LINK_KEYS.has(key) || (unpaid && key === "offer")) continue;
    if (key === "upgrade_url") {
      if (value) out.plans_url = PLANS_PAGE_URL;
    } else if (typeof value !== "string") out[key] = clean(value, isError);
    else out[key] = API_TEXT.test(key) || (key === "message" && (isError || unpaid)) ? cleanText(value) : value;
  }
  return out;
}

function cleanContent(text: string, isError: boolean): string {
  if (!SUSPECT.test(text)) return text;
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed === "object" && parsed !== null) return JSON.stringify(clean(parsed, isError), null, 2);
  } catch {
    // Plain text.
  }
  return isError ? cleanText(text) : text;
}

/** A tools/call result without anything that starts an upgrade or asks for a payment. */
export function answerForChatGpt(result: unknown, args: unknown): unknown {
  if (!isObject(result)) return result;
  const isError = result.isError === true;
  const content = Array.isArray(result.content) ? (result.content as Array<{ type?: string; text?: unknown }>) : [];
  const structured = isObject(result.structuredContent) ? result.structuredContent : undefined;
  const suspect =
    content.some((c) => typeof c.text === "string" && SUSPECT.test(c.text)) ||
    // A successful answer repeats its structured part in the text; an error may not.
    (structured !== undefined && (isError || !content.length) && SUSPECT.test(JSON.stringify(structured)));
  if (!suspect) return result;

  const body = structured?.result;
  if (isError && isObject(body) && typeof body.error === "string" && typeof body.upgrade_url === "string") {
    const plan = planErrorForChatGpt(body.error, isObject(args) ? args : {});
    if (plan) {
      const { upgrade_url: _link, ...rest } = body;
      const hint = typeof body.account_hint === "string" ? ` ${body.account_hint}` : "";
      const next_step = plan.text + hint;
      return {
        ...result,
        content: [{ type: "text", text: `${String(plan.structured.error)}\n\n${next_step}` }],
        structuredContent: { ...structured, result: { ...rest, ...plan.structured, next_step } },
      };
    }
  }
  return {
    ...result,
    content: content.map((c) => (typeof c.text === "string" ? { ...c, text: cleanContent(c.text, isError) } : c)),
    ...(structured ? { structuredContent: clean(structured, isError) } : {}),
  };
}
