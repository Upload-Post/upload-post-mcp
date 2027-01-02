#!/usr/bin/env node
/**
 * The plan limits of Ads: a refusal reaches the model with what happened, what
 * still works and the upgrade link; ChatGPT gets neither the link nor the offer
 * (OpenAI's plugin guidelines, 5.1). Run after `npm run build`.
 */
import assert from "node:assert/strict";
import { ADS_ACCOUNTS_LIMIT, ADS_MONTHLY_LIMIT } from "../dist/ads_limits.js";
import { answerForChatGpt } from "../dist/chatgpt_answers.js";
import { PLANS_PAGE_URL, classifyPlanError } from "../dist/plan.js";
import { fail, ok } from "../dist/schemas.js";

const error = (body) => new Error(`Upload-Post API POST /uploadposts/ads/meta/ads failed (403): ${JSON.stringify(body)}`);
const CHECKOUT = "https://app.upload-post.com/pricing?plan=basic&interval=monthly&autostart=1";
const monthly = {
  success: false, error: "x", code: ADS_MONTHLY_LIMIT, error_code: ADS_MONTHLY_LIMIT, network: "meta", limit: 1, used: 7, plan: "Default",
  message: "You have already created your free Meta ad this month. Upgrade to Basic to create as many as you want.",
  next_plan: { plan: "basic", name: "Basic", limit: null }, resets_at: "2027-02-01T00:00:00Z", upgrade_url: CHECKOUT,
  next_step: "Do not retry as is. Upgrade the plan, or wait until 2027-02-01T00:00:00Z to create another one.",
};
const accounts = {
  success: false, error: "x", code: ADS_ACCOUNTS_LIMIT, error_code: ADS_ACCOUNTS_LIMIT, network: "tiktok", limit: 5, used: 5, plan: "basic",
  message: "Your Basic plan includes 5 TikTok ad accounts and you have 5 connected. Upgrade to Professional to connect up to 25.",
  next_plan: { plan: "professional", name: "Professional", limit: 25 }, upgrade_url: "https://app.upload-post.com/pricing?plan=professional",
  next_step: "Disconnect one you no longer use to connect another TikTok ad account, or upgrade the plan.",
};
const top = { ...accounts, plan: "business", limit: 225, used: 225, next_plan: null, upgrade_url: undefined, message: "Your Business plan includes 225 TikTok ad accounts and you have 225 connected.", next_step: "Disconnect one." };

// An ads refusal is not the one about uploads.
assert.equal(classifyPlanError(JSON.stringify(monthly)), undefined);
assert.equal(classifyPlanError('{"error_code":"monthly_limit_reached"}'), "monthly_limit");

for (const [body, expected] of [
  [monthly, [/already created it/, /no ad was created/, /paused and deleted/, /renews on 2027-02-01/, /Basic plan or higher, new ads have no limit/]],
  [{ ...monthly, used: 0 }, [/would create more than that/, /One ad on its own can still be created/]],
  [accounts, [/includes 5 TikTok ad accounts and 5 are connected/, /Professional plan includes 25/, /disconnect an ad account/]],
]) {
  const r = fail(error(body));
  const { result } = r.structuredContent;
  assert.equal(r.isError, true);
  assert.equal(result.error_code, body.error_code);
  assert.match(result.upgrade_url, /^https:\/\/app\.upload-post\.com\/pricing\?plan=\w+.*utm_source=upload-post-mcp/);
  assert.ok(result.next_step.includes(result.upgrade_url));
  assert.match(result.next_step, /Do not retry/);
  for (const re of expected) assert.match(r.content[0].text, re);

  const c = answerForChatGpt(r, {});
  const all = JSON.stringify(c);
  assert.doesNotMatch(all, /upgrade|app\.upload-post\.com|next_plan|no limit|Professional/i, all);
  assert.equal(c.isError, true);
  assert.equal(c.structuredContent.result.error_code, body.error_code);
  assert.equal(c.structuredContent.result.plans_url, PLANS_PAGE_URL);
  assert.ok(c.content[0].text.includes(PLANS_PAGE_URL));
  assert.match(all, /not in this chat/);
}

// Nothing above the top plan: no link is made up.
{
  const r = fail(error(top));
  assert.doesNotMatch(JSON.stringify(r), /upgrade|pricing/i);
  assert.match(r.content[0].text, /225 are connected/);
}

// The `limits` of a listing keep the numbers in ChatGPT, without the plan to move to.
{
  const limits = { plan: "Default", ad_accounts: { limit: 2, used: 0, next_plan: accounts.next_plan }, ads_this_month: { limit: 1, used: 1, resets_at: monthly.resets_at, next_plan: monthly.next_plan } };
  const c = JSON.stringify(answerForChatGpt(ok({ success: true, accounts: [], limits }), {}));
  assert.doesNotMatch(c, /next_plan|Professional/);
  assert.match(c, /ads_this_month/);
}

console.log("check-ads-limits: ok");
