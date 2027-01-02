import { z } from "zod";
import type { McpServer, RegisteredTool } from "@modelcontextprotocol/server";
import type { UploadPostMcpClient } from "../client.js";
import { genericResultOutputSchema, safe } from "../schemas.js";
import { apiConfirmField, mergeArgs, paramsField, type Route } from "./resource.js";

/**
 * Meta Ads (Facebook and Instagram) through the Meta ad account the user
 * connected to Upload-Post: boosting a post, campaigns, ad sets, creatives, ads,
 * targeting interests, Pages with their posts, and metrics. Meta bills the spend
 * to the user's own ad account; Upload-Post never charges it.
 *
 * Everything is created PAUSED unless the request sets status active (the API
 * does it). The ad account goes in the X-Ads-Account-Id header. There is no
 * generic gateway action, so every client gets the same two tools.
 */

const META = "/uploadposts/ads/meta";

const READ_ROUTES: Record<string, Route> = {
  accounts: { method: "GET", path: `${META}/accounts` },
  video: { method: "GET", path: `${META}/videos/{video_id}` },
  account: { method: "GET", path: `${META}/account` },
  grant_accounts: { method: "GET", path: `${META}/grants/{grant_id}/adaccounts` },
  pages: { method: "GET", path: `${META}/pages` },
  page_posts: { method: "GET", path: `${META}/pages/{page_id}/posts` },
  campaigns: { method: "GET", path: `${META}/campaigns` },
  campaign: { method: "GET", path: `${META}/campaigns/{campaign_id}` },
  adsets: { method: "GET", path: `${META}/adsets` },
  adset: { method: "GET", path: `${META}/adsets/{adset_id}` },
  ads: { method: "GET", path: `${META}/ads` },
  ad: { method: "GET", path: `${META}/ads/{ad_id}` },
  insights: { method: "GET", path: `${META}/insights` },
  interests: { method: "GET", path: `${META}/targeting/interests` },
};

const WRITE_ROUTES: Record<string, Route> = {
  connect: { method: "POST", path: `${META}/connect` },
  connect_account: { method: "POST", path: `${META}/accounts` },
  disconnect: { method: "DELETE", path: `${META}/accounts/{account_id}` },
  boost: { method: "POST", path: `${META}/boost` },
  create_campaign: { method: "POST", path: `${META}/campaigns` },
  update_campaign: { method: "PATCH", path: `${META}/campaigns/{campaign_id}` },
  pause_campaign: { method: "POST", path: `${META}/campaigns/{campaign_id}/pause` },
  resume_campaign: { method: "POST", path: `${META}/campaigns/{campaign_id}/resume` },
  archive_campaign: { method: "POST", path: `${META}/campaigns/{campaign_id}/archive` },
  delete_campaign: { method: "DELETE", path: `${META}/campaigns/{campaign_id}` },
  create_adset: { method: "POST", path: `${META}/adsets` },
  update_adset: { method: "PATCH", path: `${META}/adsets/{adset_id}` },
  pause_adset: { method: "POST", path: `${META}/adsets/{adset_id}/pause` },
  resume_adset: { method: "POST", path: `${META}/adsets/{adset_id}/resume` },
  archive_adset: { method: "POST", path: `${META}/adsets/{adset_id}/archive` },
  delete_adset: { method: "DELETE", path: `${META}/adsets/{adset_id}` },
  upload_video: { method: "POST", path: `${META}/videos` },
  create_creative: { method: "POST", path: `${META}/creatives` },
  create_ad: { method: "POST", path: `${META}/ads` },
  update_ad: { method: "PATCH", path: `${META}/ads/{ad_id}` },
  pause_ad: { method: "POST", path: `${META}/ads/{ad_id}/pause` },
  resume_ad: { method: "POST", path: `${META}/ads/{ad_id}/resume` },
  archive_ad: { method: "POST", path: `${META}/ads/{ad_id}/archive` },
  delete_ad: { method: "DELETE", path: `${META}/ads/{ad_id}` },
};

/** Ids with their own argument. */
const OBJECT_IDS = ["grant_id", "page_id", "campaign_id", "adset_id", "ad_id", "creative_id", "video_id"];

/** Ids an action reads as a filter (GET) or in the body (POST) instead of the path. */
const FIELD_IDS: Record<string, string[]> = {
  adsets: ["campaign_id"],
  ads: ["campaign_id", "adset_id"],
  connect_account: ["grant_id"],
  boost: ["page_id"],
  create_adset: ["campaign_id"],
  create_creative: ["page_id"],
  create_ad: ["adset_id", "creative_id"],
};

const PAGE = ["limit", "after"];
const LIST = ["effective_status", ...PAGE];
const DSA = ["dsa_beneficiary", "dsa_payor"];
const KEY = "idempotency_key";

/**
 * The fields of each action; one that is not here takes none. Any other name is
 * refused with the right ones: the API ignores most of them in silence, and an ad
 * would run without the limit that was asked for.
 */
const KNOWN_PARAMS: Record<string, string[]> = {
  page_posts: ["platform", "eligible_only", ...PAGE],
  pages: PAGE,
  campaigns: LIST,
  adsets: LIST,
  ads: LIST,
  insights: ["object_id", "level", "date_preset", "since", "until", "time_increment", "breakdown", ...PAGE],
  interests: ["q"],
  connect: ["redirect_url"],
  connect_account: ["default"],
  boost: [
    "platform",
    "post_id",
    "budget",
    "targeting",
    "schedule",
    "goal",
    "name",
    "status",
    "dry_run",
    "instagram_user_id",
    "link_url",
    "call_to_action",
    "special_ad_categories",
    "special_ad_category_country",
    ...DSA,
    KEY,
  ],
  create_campaign: [
    "name",
    "objective",
    "status",
    "budget",
    "bid_strategy",
    "adset_budget_sharing",
    "spend_cap",
    "special_ad_categories",
    "special_ad_category_country",
    KEY,
  ],
  update_campaign: ["name", "budget", "spend_cap", KEY],
  create_adset: [
    "name",
    "optimization_goal",
    "targeting",
    "budget",
    "schedule",
    "status",
    "billing_event",
    "bid_strategy",
    "bid_amount",
    "destination_type",
    "promoted_object",
    ...DSA,
    KEY,
  ],
  update_adset: ["name", "budget", "end_date", "end_time", ...DSA, KEY],
  upload_video: ["video_url", "title", KEY],
  create_creative: ["name", "facebook_post_id", "instagram_media_id", "instagram_user_id", "link_url", "call_to_action", "link_ad", "video_ad", KEY],
  create_ad: ["name", "status", KEY],
  update_ad: ["name", KEY],
};
for (const kind of ["campaign", "adset", "ad"]) {
  for (const verb of ["pause", "resume", "archive"]) KNOWN_PARAMS[`${verb}_${kind}`] = [KEY];
}

/** The same inside an object: a schedule with `end` instead of `end_date` would never stop. */
const KNOWN_INSIDE: Record<string, string[]> = {
  budget: ["amount", "type", "currency"],
  schedule: ["start_date", "start_time", "end_date", "end_time"],
  targeting: ["countries", "age_min", "age_max", "gender", "interests", "advantage_audience", "publisher_platforms"],
  video_ad: ["video_id", "page_id", "link", "message", "name", "description", "image_url", "image_hash", "call_to_action", "instagram_user_id"],
  link_ad: ["page_id", "link", "message", "name", "description", "image_url", "image_hash", "call_to_action", "instagram_user_id"],
};

/** Here account_id names the account to add or remove, and profile_username the profile to link or unlink. */
const CONNECTION_ACTIONS = ["connect", "connect_account", "disconnect"];

/** Fields of an existing campaign / ad set that change what Meta may spend, or for how long. */
const SPEND_FIELDS = ["budget", "spend_cap", "end_date", "end_time"];

const actionEnum = (routes: Record<string, Route>) => z.enum(Object.keys(routes) as [string, ...string[]]);

const accountFields = (extra = "") => ({
  account_id: z
    .string()
    .optional()
    .describe(
      `Connected Meta ad account to use, act_123 or 123 (from meta_ads_read accounts). Without it and without profile_username: the only account, or the default one.${extra}`
    ),
  profile_username: z
    .string()
    .optional()
    .describe("Use only the Meta ad account linked to this Upload-Post profile (never the default). An account_id wins over it."),
});

const isEmpty = (value: unknown): boolean => value === undefined || value === null || value === "";

const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

function queryValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.join(",");
  if (value !== null && typeof value === "object") return JSON.stringify(value);
  return value;
}

const quoted = (names: string[]) => names.map((name) => `\`${name}\``).join(", ");

/** Names the fields the action does not take, instead of dropping them in silence. */
function refuseUnknownFields(action: string, path: string, fields: Record<string, unknown>): void {
  const ids = OBJECT_IDS.filter((id) => path.includes(`{${id}}`) || (FIELD_IDS[action] ?? []).includes(id));
  const known = KNOWN_PARAMS[action] ?? [];
  const unknown = Object.keys(fields).filter((name) => {
    if (fields[name] === undefined || name === "profile_username" || name === "confirm") return false;
    if (name === "account_id") return action === "connect" && !isEmpty(fields[name]);
    if (OBJECT_IDS.includes(name)) return !ids.includes(name) && !isEmpty(fields[name]);
    return !known.includes(name);
  });
  if (unknown.length) {
    const takes = [...(action === "connect" ? [] : ["account_id"]), "profile_username", ...ids, ...known];
    throw new Error(`${action} does not take ${quoted(unknown)}: nothing was sent. It takes ${takes.join(", ")}.`);
  }
  for (const [name, inside] of Object.entries(KNOWN_INSIDE)) {
    const value = fields[name];
    if (!isObject(value)) continue;
    const wrong = Object.keys(value).filter((key) => !inside.includes(key));
    if (wrong.length) throw new Error(`\`${name}\` does not take ${quoted(wrong)}: nothing was sent. It takes ${inside.join(", ")}.`);
  }
  // The API only tries when it is exactly true: with "true" it would create the boost.
  if (fields.dry_run !== undefined && typeof fields.dry_run !== "boolean") throw new Error("`dry_run` must be true or false.");
}

/** One call to the Meta Ads API of Upload-Post. */
async function callMetaAds(
  client: UploadPostMcpClient,
  action: string,
  route: Route,
  input: Record<string, unknown>
): Promise<unknown> {
  const fields: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(input)) {
    if (v !== undefined && !(OBJECT_IDS.includes(k) && isEmpty(v))) fields[k] = v;
  }
  const path = route.path.replace(/\{(\w+)\}/g, (_, name: string) => {
    const value = fields[name];
    delete fields[name];
    if (isEmpty(value)) throw new Error(`\`${name}\` is required for this action.`);
    return encodeURIComponent(String(value));
  });
  const headers: Record<string, string> = {};
  const query: Record<string, unknown> = {};
  if (action === "connect_account") {
    if (isEmpty(fields.account_id)) throw new Error("`account_id` is required for this action.");
    fields.ad_account_id = fields.account_id;
    delete fields.account_id;
  } else if (!CONNECTION_ACTIONS.includes(action)) {
    if (!isEmpty(fields.account_id)) headers["X-Ads-Account-Id"] = String(fields.account_id);
    if (!isEmpty(fields.profile_username)) query.profile_username = fields.profile_username;
    delete fields.account_id;
    delete fields.profile_username;
  }
  if (route.method === "GET" || route.method === "DELETE") {
    for (const [k, v] of Object.entries(fields)) {
      if (!isEmpty(v)) query[k] = queryValue(v);
    }
    return client.request(route.method, path, { query, headers });
  }
  return client.request(route.method, path, { query, headers, body: fields });
}

const READ_DESCRIPTION = [
  "Read-only Meta Ads data (ads on Facebook and Instagram) of the Meta ad account the user connected to Upload-Post; nothing here changes or spends anything (the ad spend is billed by Meta, never by Upload-Post). ",
  "Money is in the ad account's currency, in whole units (25.5 = 25.50). In campaigns and ad sets read the fields that end in _amount (daily_budget_amount, lifetime_budget_amount, budget_remaining_amount, spend_cap_amount, bid_amount_amount): the same names without it are Meta's raw value, in cents for most currencies. ",
  "accounts (connected ad accounts with their currency, time zone and linked profiles; reauth_required true = connect it again with manage_meta_ads connect); account (as Meta has it now: status, amount_spent, spend_cap, balance, and dsa_defaults, who its ads in the EU promote and who pays when a request does not say it); grant_accounts (grant_id from the connection's return: every ad account that sign-in reaches, with selectable and connected); ",
  "pages (Facebook Pages the sign-in reaches: page_id, can_advertise, and the linked Instagram account as instagram_user_id); page_posts (page_id; params platform facebook (default)|instagram, eligible_only true = only posts Meta lets you promote): the published posts of the Page or, with instagram, the feed posts and reels of the Instagram account linked to it. To promote one, use its boost_post_id as post_id in manage_meta_ads boost with the same platform and page_id; ",
  "campaigns, campaign (campaign_id), adsets (campaign_id filters), adset (adset_id), ads (campaign_id or adset_id filters), ad (ad_id): also those made in Meta Ads Manager; effective_status is what really happens to each (params effective_status filters the lists, comma-separated: ACTIVE, PAUSED, CAMPAIGN_PAUSED, ADSET_PAUSED, PENDING_REVIEW, DISAPPROVED, WITH_ISSUES, ARCHIVED...); ",
  "insights: spend, impressions, reach, frequency, clicks, inline_link_clicks, ctr, cpc, cpm and actions of the whole ad account, or of one campaign, ad set or ad with params object_id. Params level account|campaign|adset|ad (one row each), date_preset (default last_30d; today, yesterday, last_7d, last_14d, last_90d, this_month, last_month, maximum...) or since and until, both YYYY-MM-DD, at most 37 months, never with date_preset; time_increment 1-90 (days per row), monthly or all_days; breakdown age|gender|age_gender|country|region|device|impression_device|platform|placement; ",
  "interests (params q, 2-100 characters): the ids for targeting.interests in manage_meta_ads. ",
  "Lists and insights take params limit (1-100; default 50, page_posts and insights 25) and after (next_cursor of the previous answer; null means there is no more). Lists are up to a minute old, insights up to 5. ",
  "video (video_id from upload_video): poll video_status until ready. Stop on error. ",
  "404 means no Meta ad account is connected, the profile has none linked, or the object is not in this ad account; 400 about several ad accounts: say which with account_id; 401 reauth_required means it has to be connected again; 403 meta_page_permission_missing means that sign-in may not read the Page: connect again and select the Page in Meta's dialog; for page_posts with platform instagram, 400 instagram_not_linked means the Page has no Instagram professional account linked, and 403 meta_permission_denied that the connection has no Instagram permission: connect again and keep it; 429 meta_rate_limited: wait details.retry_after seconds.",
].join("");

const MANAGE_DESCRIPTION = [
  "Create and change Meta ads (Facebook and Instagram) in the Meta ad account the user connected to Upload-Post. This can spend the user's money: once something is active Meta delivers it and bills the spend to their own ad account (Upload-Post never charges it). An ad runs while its campaign, its ad set and the ad are all ACTIVE. Ask the user before you resume anything or create it active, with its budget and its dates. ",
  "Everything is created PAUSED unless params.status is active. Fields go in `params`. Money is in the ad account's currency, in whole units (25.5 = 25.50, not cents; no decimals in currencies like JPY). ",
  "boost: promote a published Facebook or Instagram post in one call (campaign + ad set + creative + ad): params platform facebook|instagram, post_id (Facebook: the boost_post_id of meta_ads_read page_posts; Instagram: the same with params platform instagram, and page_id, the Facebook Page linked to that account), budget {amount, type daily (default)|lifetime} and targeting {countries: [\"ES\"]}, all required; optional schedule {start_date, end_date} (without it: from now, with NO end), goal engagement (default)|traffic|awareness|video_views, name, status, dry_run true (checks everything and creates nothing). To start it, resume the campaign, the ad set and the ad. ",
  "traffic needs, on Facebook, a post that links to a website and, on Instagram, link_url (optional call_to_action, LEARN_MORE by default; both are only for Instagram). If a step fails the campaign is deleted again; details.rolled_back false means it was not: details.created lists what exists. ",
  "Ads that reach the EU must say who they promote (dsa_beneficiary) and who pays (dsa_payor), in boost and create_adset: ask the user, unless the ad account has dsa_defaults (meta_ads_read account). Meta also wants special_ad_categories when the ads are about EMPLOYMENT, HOUSING, CREDIT, FINANCIAL_PRODUCTS_SERVICES, ISSUES_ELECTIONS_POLITICS or ONLINE_GAMBLING_AND_GAMING: say it in boost or create_campaign. ",
  "pause_* stops spending; resume_* sets ACTIVE and can start spending; archive_* stops it for good, Meta does not let it run again (each for campaign, adset and ad, with its id). ",
  "delete_campaign (with the ad sets and ads in it) / delete_adset / delete_ad cannot be undone and need confirm: true. ",
  "connect: returns authorize_url, a Facebook page the user opens to connect an ad account (params redirect_url; profile_username links it). It is apart from the Facebook and Instagram connection used to publish, which stays as it is. If the sign-in reaches one usable ad account it is connected at once; if several, the user picks it on the page they land on, or connect_account (account_id to add, grant_id, which comes added to the redirect_url; optional profile_username, params default). disconnect (account_id; with profile_username only that profile is unlinked; campaigns keep running on Meta). ",
  "502 write_outcome_unknown means Meta may have applied the change: NEVER send it again, look first with meta_ads_read. Creating, updating, pausing, resuming and archiving take an optional params.idempotency_key: a repeat within 10 minutes answers 409 duplicate_request instead of doing it twice. ",
  "targeting: countries (two-letter codes, up to 25, required), age_min and age_max (13-65), gender all|male|female, interests [{id, name}] (up to 50, from meta_ads_read interests), publisher_platforms [facebook, instagram, audience_network, messenger] (default: Meta chooses), advantage_audience true (Meta may go beyond this audience; then age_min 18-25 and age_max 65). EMPLOYMENT, HOUSING, CREDIT and FINANCIAL_PRODUCTS_SERVICES allow no gender and only ages 18-65. ",
  "schedule: start_date and end_date YYYY-MM-DD in the ad account's time zone (until the end of that day), or start_time and end_time in ISO 8601. A lifetime budget needs an end; a daily one runs at least 24 hours. ",
  "create_campaign (name and objective OUTCOME_AWARENESS|OUTCOME_TRAFFIC|OUTCOME_ENGAGEMENT|OUTCOME_LEADS|OUTCOME_SALES|OUTCOME_APP_PROMOTION, required; optional budget for the whole campaign, and then its ad sets take none; bid_strategy LOWEST_COST_WITHOUT_CAP (default)|LOWEST_COST_WITH_BID_CAP|COST_CAP|LOWEST_COST_WITH_MIN_ROAS, only with that budget or with adset_budget_sharing true, which lets ad sets share up to 20 % of theirs; spend_cap, special_ad_categories, special_ad_category_country). ",
  "create_adset (campaign_id, name, optimization_goal and targeting, required, and budget unless the campaign has one; optional schedule, billing_event IMPRESSIONS (default)|LINK_CLICKS|THRUPLAY|POST_ENGAGEMENT|PAGE_LIKES, bid_strategy, not with a campaign budget, bid_amount, needed by LOWEST_COST_WITH_BID_CAP and COST_CAP, destination_type such as WEBSITE, ON_POST, ON_VIDEO or MESSENGER, promoted_object {page_id, pixel_id, custom_event_type, application_id, object_store_url}). Goals: awareness REACH, IMPRESSIONS, AD_RECALL_LIFT, THRUPLAY (and always promoted_object {page_id}); traffic LINK_CLICKS, LANDING_PAGE_VIEWS, REACH, IMPRESSIONS; engagement POST_ENGAGEMENT, THRUPLAY, REACH, PAGE_LIKES, CONVERSATIONS, LINK_CLICKS; for the other objectives OFFSITE_CONVERSIONS, VALUE, LEAD_GENERATION, QUALITY_LEAD or APP_INSTALLS. ",
  "upload_video (params video_url, an HTTPS link to the MP4, optional title and idempotency_key) returns video_id. Wait for meta_ads_read video to report ready. It does not publish to the Page. ",
  "create_creative: exactly one of facebook_post_id (from page_posts), instagram_media_id (from page_posts with platform instagram; with page_id and instagram_user_id, both in meta_ads_read pages; optional link_url and call_to_action), link_ad, a new ad that is not on the Page {page_id, link, required; message, name (the headline), description, image_url or image_hash, call_to_action, instagram_user_id}, or video_ad (same fields as link_ad plus video_id, with one thumbnail image_url or image_hash required). Optional name. It spends nothing. call_to_action: LEARN_MORE, SHOP_NOW, SIGN_UP, BOOK_TRAVEL, CONTACT_US, DOWNLOAD, GET_OFFER, GET_QUOTE, SUBSCRIBE, WATCH_MORE, APPLY_NOW, ORDER_NOW, BUY_NOW or SEE_MORE. ",
  "create_ad (adset_id, creative_id, params name, all required). ",
  "update_campaign (name, budget, spend_cap) / update_adset (name, budget, end_date or end_time at least 1 hour from now, dsa_beneficiary, dsa_payor) / update_ad (name): only the fields to change; the status changes with pause, resume and archive. A budget has to be of the type it already has, daily or lifetime, and changes at most 4 times an hour (429 budget_change_limit).",
].join("");

export function registerMetaAdsTools(server: McpServer, client: UploadPostMcpClient): RegisteredTool[] {
  const read = server.registerTool(
    "meta_ads_read",
    {
      title: "Read Meta Ads",
      description: READ_DESCRIPTION,
      inputSchema: z.object({
        action: actionEnum(READ_ROUTES),
        ...accountFields(),
        campaign_id: z.string().optional().describe("The campaign (campaign), or only the ad sets or ads of it (adsets, ads)."),
        adset_id: z.string().optional().describe("The ad set (adset), or only the ads of it (ads)."),
        ad_id: z.string().optional().describe("The ad (ad)."),
        video_id: z.string().optional().describe("The uploaded video (video), from upload_video."),
        page_id: z.string().optional().describe("The Facebook Page (page_posts), from pages."),
        grant_id: z.string().optional().describe("The sign-in (grant_accounts), from the return of the connection."),
        params: paramsField("Paging, filters and report fields, as listed for each action. The report of one campaign, ad set or ad: insights {object_id}."),
      }),
      outputSchema: genericResultOutputSchema,
      annotations: { title: "Read Meta Ads", readOnlyHint: true, openWorldHint: true, destructiveHint: false },
    },
    safe(async (args) => {
      const action = (args as { action: string }).action;
      const fields = mergeArgs(args as Record<string, unknown>);
      const route = READ_ROUTES[action];
      refuseUnknownFields(action, route.path, fields);
      return callMetaAds(client, action, route, fields);
    })
  );

  const manage = server.registerTool(
    "manage_meta_ads",
    {
      title: "Manage Meta Ads",
      description: MANAGE_DESCRIPTION,
      inputSchema: z.object({
        action: actionEnum(WRITE_ROUTES),
        ...accountFields(" For connect_account the account to add, for disconnect the one to remove."),
        campaign_id: z.string().optional().describe("The campaign (update/pause/resume/archive/delete_campaign; create_adset puts the ad set in it)."),
        adset_id: z.string().optional().describe("The ad set (update/pause/resume/archive/delete_adset; create_ad puts the ad in it)."),
        ad_id: z.string().optional().describe("The ad (update/pause/resume/archive/delete_ad)."),
        creative_id: z.string().optional().describe("The creative of the ad (create_ad), from create_creative."),
        page_id: z.string().optional().describe("The Facebook Page, from meta_ads_read pages (boost and create_creative: required for an Instagram post, and for a Facebook post whose id does not start with it)."),
        grant_id: z.string().optional().describe("The sign-in the account comes from (connect_account), from the return of the connection."),
        confirm: apiConfirmField,
        // Clients that cut a long description still get what a boost needs here.
        params: paramsField(
          "See the description for each action's fields. To promote a post: boost {platform, post_id, budget {amount, type}, schedule {start_date, end_date}, targeting {countries}, dsa_beneficiary and dsa_payor in the EU (ask the user)}, then resume its campaign, ad set and ad once the user agrees to the spend."
        ),
      }),
      outputSchema: genericResultOutputSchema,
      annotations: {
        title: "Manage Meta Ads",
        readOnlyHint: false,
        openWorldHint: true,
        destructiveHint: true,
        idempotentHint: false,
      },
    },
    safe(async (args) => {
      const action = (args as { action: string }).action;
      const { confirm, ...fields } = mergeArgs(args as Record<string, unknown>);
      const route = WRITE_ROUTES[action];
      refuseUnknownFields(action, route.path, fields);
      if (action.startsWith("delete_")) {
        if (confirm !== true) throw new Error("Deleting cannot be undone: ask the user, then call again with confirm: true.");
        return callMetaAds(client, action, route, { ...fields, confirm });
      }
      return callMetaAds(client, action, route, fields);
    })
  );

  return [read, manage];
}

/** What a manage_meta_ads call would do, when it can spend money or cannot be undone. */
export function describeMetaAdsAction(a: Record<string, unknown>): string | undefined {
  const action = String(a.action ?? "");
  const p = isObject(a.params) ? a.params : {};
  const value = (name: string) => a[name] ?? p[name];
  const accountId = value("account_id");
  const profile = value("profile_username");
  // As the API picks it: an explicit account wins over the profile.
  const account = accountId
    ? ` in Meta ad account ${String(accountId)}`
    : profile
      ? ` in the Meta ad account of profile "${String(profile)}"`
      : " in the default Meta ad account";
  const money = "Meta bills the spend to the user's own ad account.";
  const active = String(p.status ?? "").trim().toUpperCase() === "ACTIVE";
  const budget = (() => {
    if (!isObject(p.budget)) return "";
    const type = String(p.budget.type || "daily").trim().toLowerCase();
    return ` with a ${type} budget of ${String(p.budget.amount ?? "?")} ${p.budget.currency ? String(p.budget.currency) : "(in the ad account's currency)"}`;
  })();
  const schedule = isObject(p.schedule) ? p.schedule : {};
  const start = schedule.start_time || schedule.start_date;
  const end = schedule.end_time || schedule.end_date;
  const dates = ` ${start ? `from ${String(start)}` : "from now"}${end ? ` until ${String(end)}` : ", with NO end date"}`;
  const audience = `for the targeting ${JSON.stringify(p.targeting ?? null)}`;
  if (action === "disconnect") {
    return profile
      ? `Unlinks Meta ad account ${String(accountId ?? "")} from profile "${String(profile)}".`
      : `Disconnects Meta ad account ${String(accountId ?? "")} from Upload-Post and unlinks every profile. Its campaigns keep running on Meta; the Facebook and Instagram connection used to publish stays as it is.`;
  }
  if (action === "boost") {
    if (!active || p.dry_run === true) return undefined;
    return `Promotes ${String(p.platform ?? "")} post ${String(p.post_id ?? "")}${account}${budget},${dates}, ${audience}, and turns it on: it can start spending right away. ${money}`;
  }
  if (action === "create_campaign" || action === "create_adset" || action === "create_ad") {
    if (!active) return undefined;
    const details = action === "create_adset" ? `,${dates}, ${audience}` : "";
    return `Creates an ACTIVE Meta ${action.slice(7).replace("adset", "ad set")}${account}${budget}${details}; it can start spending right away. ${money}`;
  }
  const [verb, kind = ""] = action.split("_");
  const what = `Meta ${kind.replace("adset", "ad set")} ${String(value(`${kind}_id`) ?? "")}${account}`;
  if (verb === "delete") {
    const inside: Record<string, string> = { campaign: " with the ad sets and ads in it", adset: " with the ads in it" };
    return `Deletes ${what}${inside[kind] ?? ""}. It cannot be undone.`;
  }
  if (verb === "archive") return `Archives ${what}: it stops for good, Meta does not let it run again (pausing can be undone).`;
  if (verb === "resume") return `Resumes ${what} (ACTIVE): it can start spending right away. ${money}`;
  if (verb === "update") {
    const spend = SPEND_FIELDS.filter((name) => p[name] !== undefined);
    return spend.length ? `Changes ${what}: ${spend.map((name) => `${name} ${JSON.stringify(p[name])}`).join(", ")} (money in the ad account's currency). ${money}` : undefined;
  }
  return undefined;
}
