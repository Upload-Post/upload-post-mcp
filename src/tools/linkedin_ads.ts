import { z } from "zod";
import type { McpServer, RegisteredTool } from "@modelcontextprotocol/server";
import type { UploadPostMcpClient } from "../client.js";
import { genericResultOutputSchema, safe, withOthersTextNote } from "../schemas.js";
import { apiConfirmField, mergeArgs, paramsField, type Route } from "./resource.js";

/**
 * LinkedIn Ads through the LinkedIn ad account the user connected to
 * Upload-Post: campaign groups, campaigns, creatives (the ads), boosting a Page
 * post, reports, targeting, lead forms and their leads, conversions. Spend runs
 * on the user's own LinkedIn ad account; Upload-Post never charges it.
 *
 * Everything is a DRAFT unless the request sets a status (the API does it). The
 * ad account goes in the X-Ads-Account-Id header. There is no generic gateway
 * action, so every client gets the same two tools.
 */

const LI = "/uploadposts/ads/linkedin";

const READ_ROUTES: Record<string, Route> = {
  accounts: { method: "GET", path: `${LI}/accounts` },
  account: { method: "GET", path: `${LI}/account` },
  account_users: { method: "GET", path: `${LI}/account/users` },
  grant_accounts: { method: "GET", path: `${LI}/grants/{grant_id}/accounts` },
  campaign_groups: { method: "GET", path: `${LI}/campaign-groups` },
  campaign_group: { method: "GET", path: `${LI}/campaign-groups/{campaign_group_id}` },
  campaigns: { method: "GET", path: `${LI}/campaigns` },
  campaign: { method: "GET", path: `${LI}/campaigns/{campaign_id}` },
  creatives: { method: "GET", path: `${LI}/creatives` },
  creative: { method: "GET", path: `${LI}/creatives/{creative_id}` },
  // The report of one object has its own route: see insightsRoute.
  insights: { method: "GET", path: `${LI}/insights` },
  targeting_facets: { method: "GET", path: `${LI}/targeting/facets` },
  targeting_entities: { method: "GET", path: `${LI}/targeting/entities` },
  // These two only calculate: they are POST because a targeting does not fit in a query.
  audience_count: { method: "POST", path: `${LI}/targeting/audience-count` },
  budget_pricing: { method: "POST", path: `${LI}/budget-pricing` },
  pages: { method: "GET", path: `${LI}/pages` },
  page_posts: { method: "GET", path: `${LI}/pages/{organization_id}/posts` },
  lead_forms: { method: "GET", path: `${LI}/lead-forms` },
  lead_form: { method: "GET", path: `${LI}/lead-forms/{form_id}` },
  leads: { method: "GET", path: `${LI}/leads`, othersText: true },
  conversions: { method: "GET", path: `${LI}/conversions` },
};

const WRITE_ROUTES: Record<string, Route> = {
  connect: { method: "POST", path: `${LI}/connect` },
  connect_account: { method: "POST", path: `${LI}/accounts` },
  disconnect: { method: "DELETE", path: `${LI}/accounts/{account_id}` },
  update_account: { method: "PATCH", path: `${LI}/account` },
  set_account_user: { method: "POST", path: `${LI}/account/users` },
  remove_account_user: { method: "DELETE", path: `${LI}/account/users/{member_id}` },
  boost: { method: "POST", path: `${LI}/boost` },
  create_campaign_group: { method: "POST", path: `${LI}/campaign-groups` },
  update_campaign_group: { method: "PATCH", path: `${LI}/campaign-groups/{campaign_group_id}` },
  pause_campaign_group: { method: "POST", path: `${LI}/campaign-groups/{campaign_group_id}/pause` },
  resume_campaign_group: { method: "POST", path: `${LI}/campaign-groups/{campaign_group_id}/resume` },
  archive_campaign_group: { method: "POST", path: `${LI}/campaign-groups/{campaign_group_id}/archive` },
  delete_campaign_group: { method: "DELETE", path: `${LI}/campaign-groups/{campaign_group_id}` },
  create_campaign: { method: "POST", path: `${LI}/campaigns` },
  update_campaign: { method: "PATCH", path: `${LI}/campaigns/{campaign_id}` },
  pause_campaign: { method: "POST", path: `${LI}/campaigns/{campaign_id}/pause` },
  resume_campaign: { method: "POST", path: `${LI}/campaigns/{campaign_id}/resume` },
  archive_campaign: { method: "POST", path: `${LI}/campaigns/{campaign_id}/archive` },
  delete_campaign: { method: "DELETE", path: `${LI}/campaigns/{campaign_id}` },
  create_creative: { method: "POST", path: `${LI}/creatives` },
  update_creative: { method: "PATCH", path: `${LI}/creatives/{creative_id}` },
  pause_creative: { method: "POST", path: `${LI}/creatives/{creative_id}/pause` },
  resume_creative: { method: "POST", path: `${LI}/creatives/{creative_id}/resume` },
  archive_creative: { method: "POST", path: `${LI}/creatives/{creative_id}/archive` },
  delete_creative: { method: "DELETE", path: `${LI}/creatives/{creative_id}` },
  create_post: { method: "POST", path: `${LI}/posts` },
  upload_image: { method: "POST", path: `${LI}/images` },
  create_lead_form: { method: "POST", path: `${LI}/lead-forms` },
  update_lead_form: { method: "PATCH", path: `${LI}/lead-forms/{form_id}` },
  create_conversion: { method: "POST", path: `${LI}/conversions` },
  update_conversion: { method: "PATCH", path: `${LI}/conversions/{conversion_id}` },
  associate_conversion: { method: "POST", path: `${LI}/conversions/{conversion_id}/campaigns` },
  send_conversion_events: { method: "POST", path: `${LI}/conversions/events` },
};

/** Ids with their own argument. */
const OBJECT_IDS = [
  "grant_id",
  "campaign_group_id",
  "campaign_id",
  "creative_id",
  "member_id",
  "organization_id",
  "form_id",
  "conversion_id",
];

/** Ids an action reads as a filter (GET) or in the body (POST) instead of the path. */
const FIELD_IDS: Record<string, string[]> = {
  campaigns: ["campaign_group_id"],
  creatives: ["campaign_id"],
  insights: ["campaign_group_id", "campaign_id", "creative_id"],
  leads: ["form_id", "organization_id"],
  connect_account: ["grant_id"],
  set_account_user: ["member_id"],
  boost: ["campaign_group_id"],
  create_campaign: ["campaign_group_id"],
  create_creative: ["campaign_id"],
  create_post: ["organization_id"],
  upload_image: ["organization_id"],
  send_conversion_events: ["conversion_id"],
};

const PAGE = ["start", "count"];
const LIST = ["status", "ids", "page_size", "page_token", "sort_order", "test"];

/**
 * Fields of the actions that do not take LinkedIn's own names. Any other name is
 * refused here with the right ones: the API ignores it in most of them, and a
 * report without its filter would count more than what was asked for.
 */
const KNOWN_PARAMS: Record<string, string[]> = {
  account_users: PAGE,
  campaign_groups: [...LIST, "name"],
  campaigns: [...LIST, "name", "type"],
  creatives: LIST,
  insights: ["level", "ids", "start_date", "end_date", "granularity", "breakdown", "metrics"],
  targeting_entities: ["facet", "query", "language", "country", ...PAGE],
  audience_count: ["targeting_criteria"],
  budget_pricing: [
    "targeting_criteria",
    "bid_type",
    "campaign_type",
    "match_type",
    "daily_budget",
    "objective_type",
    "optimization_target_type",
  ],
  page_posts: PAGE,
  lead_forms: PAGE,
  leads: ["form_version", "lead_type", "since", "until", "test_leads", ...PAGE],
  conversions: PAGE,
  connect: ["redirect_url"],
  connect_account: ["default"],
  set_account_user: ["role"],
  boost: [
    "post_urn",
    "name",
    "daily_budget",
    "total_budget",
    "unit_cost",
    "targeting_criteria",
    "political_intent",
    "objective_type",
    "cost_type",
    "optimization_target_type",
    "run_schedule",
    "locale",
    "offsite_delivery_enabled",
    "leadgen_call_to_action",
    "status",
    "idempotency_key",
  ],
  create_post: ["commentary", "content", "disable_reshare", "idempotency_key"],
  upload_image: ["image_url", "name"],
  associate_conversion: ["campaign_ids"],
  send_conversion_events: ["events", "idempotency_key"],
};

/** Here account_id names the account to add or remove, and profile_username the profile to link or unlink. */
const CONNECTION_ACTIONS = ["connect", "connect_account", "disconnect"];

/** Fields of a campaign group / campaign that change what LinkedIn may spend, or for how long. */
const SPEND_FIELDS = [
  "dailyBudget",
  "totalBudget",
  "unitCost",
  "costType",
  "optimizationTargetType",
  "budgetOptimization",
  "pacingStrategy",
  "runSchedule",
  "campaignGroup",
];

const actionEnum = (routes: Record<string, Route>) => z.enum(Object.keys(routes) as [string, ...string[]]);

const accountFields = (extra = "") => ({
  account_id: z
    .string()
    .optional()
    .describe(
      `Connected LinkedIn ad account to use (from linkedin_ads_read accounts). Without it and without profile_username: the only account, or the default one; several and no default is an error.${extra}`
    ),
  profile_username: z
    .string()
    .optional()
    .describe("Use only the LinkedIn ad account linked to this Upload-Post profile (never the default). With an account_id of another account the call is refused."),
});

const isEmpty = (value: unknown): boolean => value === undefined || value === null || value === "";

function queryValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.join(",");
  if (value !== null && typeof value === "object") return JSON.stringify(value);
  return value;
}

/** Names the fields the action does not take, instead of dropping them in silence. */
function refuseUnknownFields(action: string, path: string, fields: Record<string, unknown>): void {
  const ids = OBJECT_IDS.filter((id) => path.includes(`{${id}}`) || (FIELD_IDS[action] ?? []).includes(id));
  const known = KNOWN_PARAMS[action];
  const unknown = Object.keys(fields).filter((name) => {
    if (fields[name] === undefined || name === "account_id" || name === "profile_username" || name === "confirm") return false;
    if (OBJECT_IDS.includes(name)) return !ids.includes(name) && !isEmpty(fields[name]);
    return known !== undefined && !known.includes(name);
  });
  if (!unknown.length) return;
  const takes = [...ids, ...(known ?? [])];
  throw new Error(
    `${action} does not take ${unknown.map((name) => `\`${name}\``).join(", ")}: nothing was sent.` +
      (takes.length ? ` It takes ${takes.join(", ")}.` : "")
  );
}

/**
 * The report of one object, or of a level. `campaign_id` filters any level, and
 * takes several; next to the other two ids, or against `level`, the API would
 * leave one of them out, so that is refused.
 */
function insightsRoute(fields: Record<string, unknown>): string {
  const level = String(fields.level ?? "").trim().toLowerCase();
  const one = ["campaign_group", "campaign", "creative"].filter((kind) => !isEmpty(fields[`${kind}_id`]));
  if (!one.length) return `${LI}/insights`;
  if (one.length > 1) throw new Error("insights takes one of `campaign_group_id`, `campaign_id` or `creative_id`.");
  const other = !isEmpty(fields.ids) || (level !== "" && level !== one[0]);
  if (one[0] === "campaign" && (other || String(fields.campaign_id).includes(","))) return `${LI}/insights`;
  if (other) {
    throw new Error(
      `With \`${one[0]}_id\` insights is the report of that ${one[0].replace("_", " ")} alone: leave out \`level\` and \`ids\`, or use only those two.`
    );
  }
  return `${LI}/${one[0].replace("_", "-")}s/{${one[0]}_id}/insights`;
}

/** One call to the LinkedIn Ads API of Upload-Post. */
async function callLinkedinAds(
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
  if (!CONNECTION_ACTIONS.includes(action)) {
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
  "Read-only LinkedIn Ads data of the LinkedIn ad account the user connected to Upload-Post; nothing here changes or spends anything. Money is in the ad account's currency, in whole units (20 = 20.00), not micros. ",
  "accounts (connected ad accounts with their currency, linked profiles and the member's role; reauth_required true = connect it again with manage_linkedin_ads connect); account (as LinkedIn has it now); account_users (who has a role on it); grant_accounts (grant_id from the connection's return: every ad account that sign-in reaches); ",
  "campaign_groups, campaign_group (campaign_group_id), campaigns (campaign_group_id filters), campaign (campaign_id), creatives (the ads; campaign_id filters), creative (creative_id): also those made in LinkedIn Campaign Manager; ",
  "insights: the report of one campaign_group_id, campaign_id or creative_id, or params level account|campaign_group|campaign (default)|creative with ids (up to 100 of that level; without ids, all); campaign_id also filters any level, such as the creatives of a campaign. Params start_date / end_date YYYY-MM-DD (default the last 30 days; from more than 6 months ago, whole months), granularity all (default)|daily (at most 183 days)|monthly|yearly, metrics (LinkedIn's names, up to 18; by default impressions, clicks, costInLocalCurrency, landingPageClicks, totalEngagements, externalWebsiteConversions, oneClickLeads, videoViews, approximateMemberReach), breakdown company_size|industry|seniority|job_title|job_function|country|region|company|dma (each row is one value over everything asked for; approximate, up to 48 hours late, small groups left out) or placement|device|serving_location|conversion|share|card_index|objective_type|event_stage. totals has spend, impressions, clicks, ctr, cpc and cpm; ",
  "targeting_facets (what can be targeted: locations, titles, seniorities, industries, skills...); targeting_entities (params facet, its name or URN, and query, the text to search; without query, the whole list of a small facet such as seniorities; language and country, 2 letters each; start, count): the URNs to put in a targeting; audience_count (params targeting_criteria, as in manage_linkedin_ads boost): how many members it reaches, LinkedIn serves nothing under 300; budget_pricing (params targeting_criteria; optional bid_type CPC (default)|CPM|CPV, campaign_type SPONSORED_UPDATES (default)|TEXT_AD|SPONSORED_INMAILS, match_type, daily_budget, objective_type, optimization_target_type): the suggested bid and the limits of the bid and the daily budget, in the ad account's currency; ",
  "pages (LinkedIn Pages where the member who connected the ad account has a role); page_posts (organization_id): the posts of a Page, last modified first, also the ones made only for ads (is_ads_only), use their id as post_urn in manage_linkedin_ads boost; ",
  "lead_forms, lead_form (form_id): Lead Gen Forms; leads (params since / until ISO 8601, UTC; lead_type SPONSORED (default)|EVENT|COMPANY|ORGANIZATION_PRODUCT, the last three of a Page: organization_id; test_leads true = only test leads; form_id for one form, in its current version or form_version): what people sent in the forms, their personal data as LinkedIn returns it; conversions: the conversion rules. ",
  "campaign_groups, campaigns and creatives take params status (comma-separated), ids, page_size (default 50; up to 1000, creatives 100), page_token (next_page_token of the previous answer), sort_order DESCENDING (default)|ASCENDING and test; groups and campaigns also name (exact), campaigns also type. The other lists take start and count (up to 100). ",
  "404 means no LinkedIn ad account is connected, the profile has none linked, or the object does not exist; 401 linkedin_ads_reauth_required means it has to be connected again; 403 linkedin_ads_permission_denied means the member lacks the role on the ad account or the Page; 403 linkedin_ads_scope_missing (leads) means the connection lacks that LinkedIn permission: connecting it again asks for it; 429 linkedin_ads_rate_limited: a request limit is used up, the message says which; do not repeat it at once.",
].join("");

const MANAGE_DESCRIPTION = [
  "Create and change LinkedIn ads in the LinkedIn ad account the user connected to Upload-Post. This can spend the user's money: LinkedIn charges the ad spend to their own ad account (Upload-Post never does), and an ad runs while its campaign group, its campaign and its creative (the ad) are all ACTIVE and LinkedIn has approved it. ",
  "Everything is created as a DRAFT unless params ask for ACTIVE. Fields go in `params`: boost, create_post, upload_image and send_conversion_events take the names given here, the rest LinkedIn's own names. Money is in the ad account's currency, in whole units (20 = 20.00, not micros); times are epoch milliseconds. ",
  "boost: sponsor a post already on a LinkedIn Page in one call (campaign group + campaign + creative): params post_urn (id from linkedin_ads_read page_posts), daily_budget or total_budget, unit_cost (the bid, see linkedin_ads_read budget_pricing; only optional with optimization_target_type MAX_CLICK, MAX_IMPRESSION..., an automatic bid), targeting_criteria and political_intent, all required; optional run_schedule {start, end} (without it: from now, with no end), objective_type ENGAGEMENT (default)|BRAND_AWARENESS|WEBSITE_VISIT|WEBSITE_CONVERSION|VIDEO_VIEW|LEAD_GENERATION (needs leadgen_call_to_action {destination: \"urn:li:adForm:<form_id>\", label: \"SIGN_UP\"}), cost_type CPM (default)|CPC|CPV, locale {country, language} (default: the interface language in the targeting, else US, en), offsite_delivery_enabled true (also on the LinkedIn Audience Network), name, status active. To start it, resume the campaign group, the campaign and the creative. campaign_group_id puts it in an existing group, whose own status never changes. ",
  "political_intent / politicalIntent, POLITICAL or NOT_POLITICAL, is the user's own declaration to LinkedIn. Ask them, never assume it. NOT_POLITICAL confirms that none of these ads is political advertising under the law of the countries targeted; LinkedIn takes no political ads aimed at the EU. ",
  'A targeting is {"include": {"and": [{"or": {"urn:li:adTargetingFacet:locations": ["urn:li:geo:105646813"]}}]}, "exclude": {"or": {...}}}, with URNs from linkedin_ads_read targeting_facets and targeting_entities; check it with audience_count before turning anything on. ',
  "pause_* stops spending, resume_* sets ACTIVE and can start spending, archive_* stops it and hides it (each for campaign_group, campaign and creative, with its id). ",
  "delete_campaign_group / delete_campaign / delete_creative (a draft is deleted, anything else is marked for deletion) and remove_account_user cannot be undone and need confirm: true. ",
  "connect: returns authorize_url, a LinkedIn page the user opens to connect an ad account (params redirect_url; profile_username links it). This sign-in never touches the LinkedIn connection used to publish. If the member reaches one ad account it is connected at once; if several, connect_account (account_id to add, grant_id from the connection's return; optional profile_username, params default). disconnect (account_id; with profile_username only that profile is unlinked; campaigns keep running on LinkedIn; if it was the default of several, no default is left). ",
  "boost, create_* and the update_* of groups, campaigns and creatives, and send_conversion_events take an optional params.idempotency_key: a repeat within 10 minutes answers 409 instead of doing it twice. 502 write_outcome_unknown means LinkedIn may have applied the change: NEVER send it again, look first with linkedin_ads_read. ",
  "create_campaign_group (name and runSchedule {start, end}, required; end too with totalBudget; the name up to 200 bytes; optional totalBudget, dailyBudget, objectiveType, budgetOptimization). ",
  "create_campaign (campaign_group_id, name, type SPONSORED_UPDATES|TEXT_AD|SPONSORED_INMAILS|DYNAMIC, costType CPM|CPC|CPV, unitCost unless optimizationTargetType is MAX_*, dailyBudget or totalBudget, runSchedule, locale {country, language}, targetingCriteria, offsiteDeliveryEnabled true|false and politicalIntent, all required; optional objectiveType, optimizationTargetType, audienceExpansionEnabled, creativeSelection and more of LinkedIn's fields). A budget or bid is a number or {amount, currencyCode}. ",
  "create_creative (campaign_id, name, content {reference: URN of the post, share or ugcPost}, all required; leadgenCallToAction {destination: \"urn:li:adForm:<form_id>\", label} for a lead form). An ad in review cannot be paused: pause its campaign. A boost LinkedIn refuses half way deletes its drafts; details.created lists any left. ",
  "update_* (only the fields to change; null removes a field, such as totalBudget; status DRAFT|ACTIVE|PAUSED|ARCHIVED, in a creative intendedStatus; runSchedule goes whole, and its start cannot change). ",
  "create_post (organization_id of the Page, params commentary, up to 3000 characters, shown exactly as written (no backslashes; hashtags work), and / or content, LinkedIn's object, such as {media: {id: image_urn}}; optional disable_reshare): a post only for ads that never shows on the Page; use its post_urn in boost or create_creative. upload_image (organization_id, params image_url: png, jpg or gif up to 5 MB; optional name): returns image_urn. Neither spends. ",
  "update_account (name and LinkedIn's notifiedOn... settings); set_account_user (member_id, params role VIEWER|CREATIVE_MANAGER|CAMPAIGN_MANAGER|ACCOUNT_MANAGER): gives that LinkedIn member access to the ad account, or changes their role; remove_account_user (member_id). ",
  "create_lead_form (name, creationLocale, content {headline, questions, legalInfo}, all required; optional hiddenFields; state PUBLISHED, or it is a DRAFT); update_lead_form (form_id; state PUBLISHED or ARCHIVED too; LinkedIn lets few fields of a published form change). ",
  "create_conversion (name, type such as LEAD, PURCHASE or SIGN_UP, required; optional attributionType, postClickAttributionWindowSize, viewThroughAttributionWindowSize, value, valueType DYNAMIC|FIXED, urlRules, auto_association ALL_CAMPAIGNS|OBJECTIVE_BASED); update_conversion (conversion_id; enabled false turns it off, a rule cannot be deleted); associate_conversion (conversion_id, params campaign_ids, up to 50): counts it in those campaigns. ",
  "send_conversion_events (conversion_id, params events: up to 5000 objects with happened_at, at most 90 days ago, and at least one of email, sha256_email, user_ids [{idType, idValue}], external_ids [your own ids] or first_name with last_name; optional value with currency (the ad account's without it), event_id (so it is not counted twice), and company, title and country, which are only sent with both names): the email is hashed with SHA-256 before it reaches LinkedIn, the other fields go as they are. 403 linkedin_ads_scope_missing: the connection lacks that permission, connecting again asks for it.",
].join("");

export function registerLinkedinAdsTools(server: McpServer, client: UploadPostMcpClient): RegisteredTool[] {
  const read = server.registerTool(
    "linkedin_ads_read",
    {
      title: "Read LinkedIn Ads",
      description: READ_DESCRIPTION,
      inputSchema: z.object({
        action: actionEnum(READ_ROUTES),
        ...accountFields(),
        campaign_group_id: z.string().optional().describe("The campaign group (campaign_group, insights), or only the campaigns of it (campaigns; several comma-separated)."),
        campaign_id: z.string().optional().describe("The campaign (campaign; insights, also several comma-separated and with any level), or only the creatives of it (creatives; several comma-separated)."),
        creative_id: z.string().optional().describe("The creative, LinkedIn's name for the ad (creative, insights)."),
        organization_id: z.string().optional().describe("The LinkedIn Page, from pages (page_posts; leads of a lead_type other than SPONSORED)."),
        form_id: z.string().optional().describe("The lead form (lead_form), or only the leads of it (leads)."),
        grant_id: z.string().optional().describe("The sign-in (grant_accounts), from the return of the connection."),
        params: paramsField("Paging, filters and report fields, as listed for each action."),
      }),
      outputSchema: genericResultOutputSchema,
      annotations: { title: "Read LinkedIn Ads", readOnlyHint: true, openWorldHint: true, destructiveHint: false },
    },
    safe(async (args) => {
      const action = (args as { action: string }).action;
      const fields = mergeArgs(args as Record<string, unknown>);
      const route = READ_ROUTES[action];
      refuseUnknownFields(action, route.path, fields);
      const path = action === "insights" ? insightsRoute(fields) : route.path;
      const answer = await callLinkedinAds(client, action, { ...route, path }, fields);
      const { leads } = (answer ?? {}) as { leads?: unknown };
      return route.othersText && !(Array.isArray(leads) && !leads.length) ? withOthersTextNote(answer) : answer;
    })
  );

  const manage = server.registerTool(
    "manage_linkedin_ads",
    {
      title: "Manage LinkedIn Ads",
      description: MANAGE_DESCRIPTION,
      inputSchema: z.object({
        action: actionEnum(WRITE_ROUTES),
        ...accountFields(" For connect_account the account to add, for disconnect the one to remove."),
        campaign_group_id: z.string().optional().describe("The campaign group (update/pause/resume/archive/delete_campaign_group; create_campaign and boost put the campaign in it)."),
        campaign_id: z.string().optional().describe("The campaign (update/pause/resume/archive/delete_campaign; create_creative puts the ad in it)."),
        creative_id: z.string().optional().describe("The creative, LinkedIn's name for the ad (update/pause/resume/archive/delete_creative)."),
        organization_id: z.string().optional().describe("The LinkedIn Page (create_post, upload_image), from linkedin_ads_read pages."),
        member_id: z.string().optional().describe("The LinkedIn member, urn:li:person:... or its id (set_account_user, remove_account_user), from linkedin_ads_read account_users."),
        form_id: z.string().optional().describe("The lead form (update_lead_form)."),
        conversion_id: z.string().optional().describe("The conversion rule (update_conversion, associate_conversion, send_conversion_events)."),
        grant_id: z.string().optional().describe("The sign-in the account comes from (connect_account), from the return of the connection."),
        confirm: apiConfirmField,
        // Clients that cut a long description still get what a boost needs here.
        params: paramsField(
          "See the description for each action's fields. To sponsor a Page post: boost {post_urn, daily_budget or total_budget, unit_cost, targeting_criteria, political_intent POLITICAL or NOT_POLITICAL (ask the user), run_schedule {start, end}}, then resume its campaign group, campaign and creative."
        ),
      }),
      outputSchema: genericResultOutputSchema,
      annotations: {
        title: "Manage LinkedIn Ads",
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
      if (route.method === "DELETE") {
        const { account_id, profile_username } = fields;
        if (action === "disconnect") return callLinkedinAds(client, action, route, { account_id, profile_username });
        if (confirm !== true) throw new Error("This cannot be undone: ask the user, then call again with confirm: true.");
        const id = route.path.match(/\{(\w+)\}/)![1];
        return callLinkedinAds(client, action, route, { account_id, profile_username, [id]: fields[id], confirm });
      }
      return callLinkedinAds(client, action, route, fields);
    })
  );

  return [read, manage];
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/** Epoch milliseconds as a date the user can read; anything else as it came. */
function when(value: unknown): string {
  const ms = Number(value);
  return Number.isFinite(ms) && ms > 1e11 && ms < 8e15 ? new Date(ms).toISOString() : JSON.stringify(value);
}

/** What a manage_linkedin_ads call would do, when it can spend money, gives access or cannot be undone. */
export function describeLinkedinAdsAction(a: Record<string, unknown>): string | undefined {
  const action = String(a.action ?? "");
  const p = isObject(a.params) ? a.params : {};
  const value = (name: string) => a[name] ?? p[name];
  const accountId = value("account_id");
  const profile = value("profile_username");
  // With both, the API refuses an account that is not the one of the profile.
  const account = accountId
    ? ` in LinkedIn ad account ${String(accountId)}`
    : profile
      ? ` in the LinkedIn ad account of profile "${String(profile)}"`
      : " in the default LinkedIn ad account";
  const money = "LinkedIn charges the spend to the user's own ad account.";
  const isActive = (status: unknown) => String(status ?? "").trim().toUpperCase() === "ACTIVE";
  // An update may bring its fields inside `set`: the API reads those alone.
  const fields = action.startsWith("update_") && isObject(p.set) ? p.set : p;
  const active = isActive(/_creative$/.test(action) ? fields.intendedStatus : fields.status);
  // The API removes a field sent as null: without its total budget or its dates it may spend more.
  const list = (names: string[]) => names.map((name) => (fields[name] === null ? `${name} REMOVED` : `${name} ${JSON.stringify(fields[name])}`)).join(", ");
  const spend = SPEND_FIELDS.filter((name) => fields[name] !== undefined);
  const amounts = spend.length ? ` with ${list(spend)} (amounts in the ad account's currency, times in epoch milliseconds)` : "";
  if (action === "disconnect") {
    return profile
      ? `Unlinks LinkedIn ad account ${String(accountId ?? "")} from profile "${String(profile)}".`
      : `Disconnects LinkedIn ad account ${String(accountId ?? "")} from Upload-Post and unlinks every profile. Its campaigns keep running on LinkedIn; the LinkedIn connection used to publish stays as it is.`;
  }
  if (action === "set_account_user") {
    return `Gives LinkedIn member ${String(value("member_id") ?? "")} the role ${String(p.role ?? "?")}${account}: that person gets access to the ad account.`;
  }
  if (action === "remove_account_user") {
    return `Removes LinkedIn member ${String(value("member_id") ?? "")}${account}: that person loses their access to the ad account.`;
  }
  if (action === "boost") {
    if (!active) return undefined;
    const costs = ["daily_budget", "total_budget", "unit_cost", "optimization_target_type"].filter((name) => !isEmpty(p[name]));
    const schedule = isObject(p.run_schedule) ? p.run_schedule : {};
    const group = value("campaign_group_id");
    return (
      `Sponsors LinkedIn post ${String(p.post_urn ?? "")}${account}${group ? `, in campaign group ${String(group)}` : ""}, with ${list(costs)} in the ad account's currency, ` +
      `${schedule.start ? `from ${when(schedule.start)}` : "from now"}${schedule.end ? ` until ${when(schedule.end)}` : ", with NO end date"}, ` +
      `for the targeting ${JSON.stringify(p.targeting_criteria ?? null)}, declared to LinkedIn as ${String(p.political_intent ?? "?")}, and turns ${group ? "the campaign and its ad on (the group keeps its status)" : "it on"}: it can start spending right away. ${money}`
    );
  }
  if (action === "create_campaign_group" || action === "create_campaign" || action === "create_creative") {
    return active
      ? `Creates an ACTIVE LinkedIn ${action.slice(7).replace("_", " ")}${account}${amounts}; it can start spending right away. ${money}`
      : undefined;
  }
  const kind = action.replace(/^(update|resume|delete)_/, "");
  const what = `LinkedIn ${kind.replace("_", " ")} ${String(value(`${kind}_id`) ?? "")}${account}`;
  if (action.startsWith("delete_")) return `Deletes ${what}. It cannot be undone.`;
  if (action.startsWith("resume_")) return `Resumes ${what} (ACTIVE): it can start spending right away. ${money}`;
  if (action === "update_campaign_group" || action === "update_campaign" || action === "update_creative") {
    if (active) return `Sets ${what} to ACTIVE${amounts}: it can start spending right away. ${money}`;
    return spend.length ? `Changes ${what}${amounts}. ${money}` : undefined;
  }
  return undefined;
}
