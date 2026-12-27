import { z } from "zod";
import type { McpServer, RegisteredTool } from "@modelcontextprotocol/server";
import type { UploadPostMcpClient } from "../client.js";
import { isChatGpt, type SessionContext } from "../client_profile.js";
import { genericResultOutputSchema, safe } from "../schemas.js";
import { apiConfirmField, mergeArgs, paramsField, type Route } from "./resource.js";

/**
 * Pinterest Ads (Pinterest API v5) through the ad account the user connected
 * to Upload-Post: campaigns, ad groups, ads, metrics, the Pins an ad can
 * promote, and a gateway to every other ads operation of the API (audiences,
 * keywords, conversion tags, targeting values, reports, bulk...). Spend runs on
 * the user's own Pinterest ad account; Upload-Post never charges it.
 *
 * Everything created through Upload-Post is PAUSED unless the request sets a
 * status (the API does it, so it also covers the gateway's creates). The ad
 * account goes in the X-Ads-Account-Id header, never in the URL. Raw HTTP: the
 * published SDK has no Pinterest Ads methods yet.
 */

const P = "/uploadposts/ads/pinterest";

const READ_ROUTES: Record<string, Route> = {
  accounts: { method: "GET", path: `${P}/accounts` },
  account: { method: "GET", path: `${P}/account` },
  grant_ad_accounts: { method: "GET", path: `${P}/grants/{grant_id}/ad-accounts` },
  campaigns: { method: "GET", path: `${P}/campaigns` },
  ad_groups: { method: "GET", path: `${P}/ad-groups` },
  ads: { method: "GET", path: `${P}/ads` },
  insights: { method: "GET", path: `${P}/insights` },
  pins: { method: "GET", path: `${P}/pins` },
  operations: { method: "GET", path: `${P}/api` },
  api_get: { method: "GET", path: `${P}/api/{endpoint}` },
};

const KINDS: Record<string, { path: string; id: string }> = {
  campaign: { path: "campaigns", id: "campaign_id" },
  ad_group: { path: "ad-groups", id: "ad_group_id" },
  ad: { path: "ads", id: "ad_id" },
};

const WRITE_ROUTES: Record<string, Route> = {
  connect: { method: "POST", path: `${P}/connect` },
  connect_account: { method: "POST", path: `${P}/accounts` },
  disconnect: { method: "DELETE", path: `${P}/accounts/{ad_account_id}` },
  api_post: { method: "POST", path: `${P}/api/{endpoint}` },
  api_patch: { method: "PATCH", path: `${P}/api/{endpoint}` },
  api_delete: { method: "DELETE", path: `${P}/api/{endpoint}` },
};
for (const [kind, { path, id }] of Object.entries(KINDS)) {
  WRITE_ROUTES[`create_${kind}`] = { method: "POST", path: `${P}/${path}` };
  WRITE_ROUTES[`update_${kind}`] = { method: "PATCH", path: `${P}/${path}/{${id}}` };
  for (const verb of ["pause", "resume", "archive"]) {
    WRITE_ROUTES[`${verb}_${kind}`] = { method: "POST", path: `${P}/${path}/{${id}}/${verb}` };
  }
}

/** Fields of a campaign / ad group that change what Pinterest may spend. */
const MONEY_FIELDS = [
  "daily_spend_cap",
  "lifetime_spend_cap",
  "budget_in_micro_currency",
  "bid_in_micro_currency",
  "budget_type",
  "bid_strategy_type",
];

/** Pinterest's member, partner, invite and shared audience operations: they decide who has access. */
const ACCESS_ENDPOINT = /^(businesses|business_access)\/|\/shared\/?$/;

const actionEnum = (routes: Record<string, Route>) => z.enum(Object.keys(routes) as [string, ...string[]]);

const accountFields = {
  ad_account_id: z
    .string()
    .optional()
    .describe(
      "Connected Pinterest ad account to use (from pinterest_ads_read accounts). Without it and without profile_username: the only account, or the default one. For disconnect it is the account to remove."
    ),
  profile_username: z
    .string()
    .optional()
    .describe("Use only the Pinterest ad account linked to this Upload-Post profile (never the default)."),
};

const idFields = {
  campaign_id: z.string().optional().describe("The campaign (update/pause/resume/archive_campaign)."),
  ad_group_id: z.string().optional().describe("The ad group (update/pause/resume/archive_ad_group)."),
  ad_id: z.string().optional().describe("The ad (update/pause/resume/archive_ad)."),
};

const endpointField = z
  .string()
  .optional()
  .describe(
    "For api_get / api_post / api_patch / api_delete: the Pinterest API v5 path without the leading slash and without ad_accounts/{ad_account_id}/ (e.g. audiences, keywords, conversion_tags, resources/targeting/GEO, ad_account). pinterest_ads_read operations lists every accepted one with its method and permissions."
  );

function queryValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.join(",");
  if (value !== null && typeof value === "object") return JSON.stringify(value);
  return value;
}

function fillPath(path: string, fields: Record<string, unknown>): string {
  return path.replace(/\{(\w+)\}/g, (_, name: string) => {
    const value = fields[name];
    delete fields[name];
    if (value === undefined || value === null || value === "") throw new Error(`\`${name}\` is required for this action.`);
    // The gateway's endpoint keeps its slashes (resources/targeting/GEO).
    return name === "endpoint"
      ? String(value).replace(/^\/+/, "").split("/").map(encodeURIComponent).join("/")
      : encodeURIComponent(String(value));
  });
}

/**
 * One call to the Pinterest Ads API of Upload-Post. `body` (when given) is sent
 * as is: the gateway takes Pinterest's own body, which can be a list.
 */
async function callPinterestAds(
  client: UploadPostMcpClient,
  route: Route,
  input: Record<string, unknown>,
  body?: unknown,
  extraQuery: Record<string, unknown> = {}
): Promise<unknown> {
  const fields: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(input)) if (v !== undefined) fields[k] = v;
  // disconnect names the account to remove in its path; elsewhere the account is a choice (header).
  const path = fillPath(route.path, fields);
  const headers: Record<string, string> = {};
  if (typeof fields.ad_account_id === "string" && fields.ad_account_id) headers["X-Ads-Account-Id"] = fields.ad_account_id;
  delete fields.ad_account_id;
  const query: Record<string, unknown> = { ...extraQuery };
  if (fields.profile_username !== undefined && fields.profile_username !== "") query.profile_username = fields.profile_username;
  delete fields.profile_username;
  if (route.method === "GET" || (route.method === "DELETE" && body === undefined)) {
    for (const [k, v] of Object.entries(fields)) {
      if (v === null || v === "") continue;
      query[k] = queryValue(v);
    }
    return client.request(route.method, path, { query, headers });
  }
  return client.request(route.method, path, { query, headers, body: body !== undefined ? body : fields });
}

/** What manage_pinterest_ads sends: only the ids the route uses. */
export function pinterestAdsFields(action: string, fields: Record<string, unknown>): Record<string, unknown> {
  const out = { ...fields };
  const path = WRITE_ROUTES[action]?.path ?? "";
  for (const { id } of Object.values(KINDS)) {
    // create_ad_group reads campaign_id from its body, create_ad reads ad_group_id.
    const bodyId = (action === "create_ad_group" && id === "campaign_id") || (action === "create_ad" && id === "ad_group_id");
    if (!path.includes(`{${id}}`) && !bodyId) delete out[id];
  }
  if (!path.includes("{endpoint}")) delete out.endpoint;
  return out;
}

/**
 * The gateway actions: each runs any Pinterest ads operation named in
 * `endpoint`. ChatGPT reviews every model-callable operation on its own, so its
 * Pinterest Ads tools offer only the named actions.
 */
const PASSTHROUGH_READS = ["operations", "api_get"];
const PASSTHROUGH_WRITES = ["api_post", "api_patch", "api_delete"];

const readDescription = (chatgpt: boolean): string =>
  [
    "Read-only Pinterest Ads data of the Pinterest ad account the user connected to Upload-Post; nothing here changes or spends anything (spend on that account is charged by Pinterest, never by Upload-Post). Money is in micro-currency of the ad account (1 EUR = 1000000). ",
    "accounts (connected ad accounts with their linked profiles; reauth_required true = connect it again with manage_pinterest_ads connect); account (live name, currency, country, owner); grant_ad_accounts (grant_id from the connection's return: every ad account that authorization reaches, with connected); ",
    "campaigns, ad_groups, ads (params entity_statuses ACTIVE,PAUSED,ARCHIVED, campaign_ids, ad_group_ids, ad_ids, page_size 1-250, bookmark of the previous answer, order): Pinterest's own objects, also those made in Pinterest Ads Manager; ",
    "insights (params level account|campaign|ad_group|ad, ids (required except account), start_date / end_date YYYY-MM-DD (default the last 7 days, at most 90), granularity TOTAL|DAY|HOUR|WEEK|MONTH, columns): rows with Pinterest's columns (SPEND_IN_MICRO_DOLLAR, TOTAL_IMPRESSION, TOTAL_CLICKTHROUGH, CTR...); ",
    "pins (params page_size, bookmark): Pins the ad account can promote, use id as pin_id in manage_pinterest_ads create_ad; ",
    ...(chatgpt ? [] : ["operations: every Pinterest API v5 ads operation the gateway accepts (method, route, permissions, beta); api_get (endpoint, params = Pinterest's query parameters): any GET of them, e.g. audiences, customer_lists, keywords, conversion_tags, resources/targeting/GEO, targeting_analytics, reports, ad_account. "]),
    "Operations that are beta or restricted at Pinterest answer 503 pinterest_ads_feature_disabled; a 403 pinterest_ads_permission_denied means Pinterest refused that operation for this account (the connection still works). 404 means no Pinterest ad account is connected, the profile has none linked, or the object does not exist; 401 pinterest_ads_reauth_required means it has to be connected again.",
  ].join("");

const manageDescription = (chatgpt: boolean): string =>
  [
    "Create and change Pinterest ads in the Pinterest ad account the user connected to Upload-Post. This can spend the user's money: Pinterest charges the ad spend to their own ad account (Upload-Post never does), and an ad runs once its campaign, ad group and ad are all ACTIVE and Pinterest approved it. ",
    chatgpt
      ? "Everything is created PAUSED unless params.status is ACTIVE (Upload-Post sets PAUSED on every created item without a status). Fields go in `params` with Pinterest's own names; money is in micro-currency of the ad account (1 EUR = 1000000). "
      : "Everything is created PAUSED unless params.status is ACTIVE (Upload-Post sets PAUSED on every created item without a status, also through api_post). Fields go in `params` with Pinterest's own names; money is in micro-currency of the ad account (1 EUR = 1000000). ",
    "create_campaign (name, objective_type AWARENESS|CONSIDERATION|VIDEO_COMPLETION|SALES|LEADS..., its budget in daily_spend_cap or lifetime_spend_cap, start_time / end_time in Unix seconds: lifetime_spend_cap needs end_time, and daily_spend_cap without it spends every day until the campaign is paused; SALES and LEADS need a Pinterest tag that has already received signups, leads, checkouts or adds to cart); create_ad_group (campaign_id, name, billable_event CLICKTHROUGH for CONSIDERATION and IMPRESSION for the others, bid_strategy_type AUTOMATIC_BID (ignores any bid sent) or MAX_BID with bid_in_micro_currency (not for VIDEO_COMPLETION), targeting_spec {always a place: countries in LOCATION: [ES], only regions and postal codes in GEO (a country there reaches nobody); AGE_BUCKET, GENDER, INTEREST, LOCALE...}, auto_targeting_enabled (true unless sent false: also shows the ads beyond the chosen INTEREST), optimization_goal_metadata {conversion_tag_v3_goal_metadata: {conversion_tag_id, conversion_event}} for SALES and LEADS; budget and dates are the campaign's unless it was created with is_campaign_budget_optimization false); create_ad (ad_group_id, creative_type REGULAR|VIDEO|CAROUSEL... (only VIDEO under VIDEO_COMPLETION), pin_id from pinterest_ads_read pins, name, destination_url). Pinterest refuses some items with a reason: the answer still says success, and lists them in errors. ",
    "update_campaign / update_ad_group / update_ad (only the fields to change; a new bid goes with bid_strategy_type MAX_BID; with a daily budget a later end_time, or -1 to remove it, means more spend, so ask the user first; the status is never changed unless params.status). pause_* stops spending, resume_* sets ACTIVE and can start spending, archive_* is Pinterest's way of removing (cannot be undone). ",
    "connect: returns authorize_url, a Pinterest page the user opens to connect an ad account (params profile_username to link it, redirect_url); their Pinterest publishing connection is not changed. connect_account (params grant_id, ad_account_id of the account to add, profile_username, default) adds another account of the same authorization; disconnect (ad_account_id; params profile_username to only unlink that profile; campaigns keep running in Pinterest). ",
    ...(chatgpt ? [] : ["api_post / api_patch / api_delete (endpoint; params = Pinterest's JSON body, or params.body for a body that is a list): any other ads write of Pinterest API v5 (audiences, customer_lists, keywords, conversion_tags, bulk/upsert, product_group_promotions...). api_delete needs confirm: true. "]),
    "Read results with pinterest_ads_read.",
  ].join("");

const without = (routes: Record<string, Route>, names: string[]): Record<string, Route> =>
  Object.fromEntries(Object.entries(routes).filter(([name]) => !names.includes(name)));

const readShape = (chatgpt: boolean) => ({
  action: actionEnum(chatgpt ? without(READ_ROUTES, PASSTHROUGH_READS) : READ_ROUTES),
  ...accountFields,
  grant_id: z.string().optional().describe("The authorization (grant_ad_accounts), from the return of the connection."),
  ...(chatgpt ? {} : { endpoint: endpointField }),
  params: paramsField("Paging, filters and report fields, as listed for each action."),
});

/** ChatGPT's manage_pinterest_ads has no `confirm`: only api_delete reads it. */
const manageShape = (chatgpt: boolean) => ({
  action: actionEnum(chatgpt ? without(WRITE_ROUTES, PASSTHROUGH_WRITES) : WRITE_ROUTES),
  ...accountFields,
  ...idFields,
  ...(chatgpt ? {} : { endpoint: endpointField, confirm: apiConfirmField }),
  params: paramsField("See the description for each action's fields."),
});

export interface PinterestAdsTools {
  tools: RegisteredTool[];
  /** ChatGPT: both tools without the gateway actions and their `endpoint`. */
  applyClientProfile(ctx: SessionContext): void;
}

export function registerPinterestAdsTools(server: McpServer, client: UploadPostMcpClient): PinterestAdsTools {
  /** Actions refused here: the gateway ones on ChatGPT. */
  let refused: string[] = [];
  const read = server.registerTool(
    "pinterest_ads_read",
    {
      title: "Read Pinterest Ads",
      description: readDescription(false),
      inputSchema: readShape(false),
      outputSchema: genericResultOutputSchema,
      annotations: { title: "Read Pinterest Ads", readOnlyHint: true, openWorldHint: true, destructiveHint: false },
    },
    safe(async (args) => {
      const action = (args as { action: string }).action;
      if (refused.includes(action)) throw new Error(`Unknown action ${action}.`);
      const fields = mergeArgs(args as Record<string, unknown>);
      const route = READ_ROUTES[action];
      if (!route.path.includes("{grant_id}")) delete fields.grant_id;
      if (!route.path.includes("{endpoint}")) delete fields.endpoint;
      return callPinterestAds(client, route, fields);
    })
  );

  const manage = server.registerTool(
    "manage_pinterest_ads",
    {
      title: "Manage Pinterest Ads",
      description: manageDescription(false),
      inputSchema: manageShape(false),
      outputSchema: genericResultOutputSchema,
      annotations: {
        title: "Manage Pinterest Ads",
        readOnlyHint: false,
        openWorldHint: true,
        destructiveHint: true,
        idempotentHint: false,
      },
    },
    safe(async (args) => {
      const action = (args as { action: string }).action;
      if (refused.includes(action)) throw new Error(`Unknown action ${action}.`);
      const fields = pinterestAdsFields(action, mergeArgs(args as Record<string, unknown>));
      const route = WRITE_ROUTES[action];
      if (action === "api_delete" && fields.confirm !== true) {
        throw new Error("Deleting cannot be undone: ask the user, then call again with confirm: true.");
      }
      if (action === "connect_account" || action === "disconnect") {
        // Here ad_account_id names the account to add or remove, not the one to act in.
        const { ad_account_id, ...rest } = fields;
        if (action === "disconnect") return callPinterestAds(client, route, { ...rest, ad_account_id }, undefined);
        return callPinterestAds(client, route, {}, { ...rest, ad_account_id });
      }
      if (action.startsWith("api_")) {
        const { body, endpoint, ad_account_id, profile_username, confirm, ...rest } = fields;
        const target: Record<string, unknown> = { endpoint, ad_account_id, profile_username };
        const extra = action === "api_delete" ? { confirm } : {};
        const payload = body !== undefined ? body : Object.keys(rest).length ? rest : undefined;
        if (action === "api_delete" && payload === undefined) return callPinterestAds(client, route, target, undefined, extra);
        return callPinterestAds(client, route, target, payload ?? {}, extra);
      }
      delete fields.confirm;
      if (/^(pause|resume|archive)_/.test(action)) {
        const { ad_account_id, profile_username } = fields;
        const kind = action.replace(/^(pause|resume|archive)_/, "");
        const id = KINDS[kind].id;
        return callPinterestAds(client, route, { ad_account_id, profile_username, [id]: fields[id] }, {});
      }
      return callPinterestAds(client, route, fields);
    })
  );

  return {
    tools: [read, manage],
    applyClientProfile(ctx) {
      if (!isChatGpt(ctx)) return;
      refused = [...PASSTHROUGH_READS, ...PASSTHROUGH_WRITES];
      read.update({ description: readDescription(true), paramsSchema: z.object(readShape(true)) });
      manage.update({ description: manageDescription(true), paramsSchema: z.object(manageShape(true)) });
    },
  };
}

/** What a manage_pinterest_ads call would do, when it can spend money or cannot be undone. */
export function describePinterestAdsAction(a: Record<string, unknown>): string | undefined {
  const action = String(a.action ?? "");
  const p = { ...((a.params ?? {}) as Record<string, unknown>) };
  const account = a.profile_username && action !== "disconnect"
    ? ` in the Pinterest ad account of profile "${String(a.profile_username)}"`
    : a.ad_account_id && action !== "disconnect" && action !== "connect_account"
      ? ` in Pinterest ad account ${String(a.ad_account_id)}`
      : " in the default Pinterest ad account";
  const money = "Pinterest charges the spend to the user's own ad account.";
  // The API also takes a list (`items`), each with its own status and budget.
  const objects = [p, ...(Array.isArray(p.items) ? p.items : [p.items])].filter(
    (o): o is Record<string, unknown> => typeof o === "object" && o !== null
  );
  const hasStatus = (status: string): boolean => objects.some((o) => String(o.status ?? "").trim().toUpperCase() === status);
  const active = hasStatus("ACTIVE");
  const moneyFields = MONEY_FIELDS.filter((f) => objects.some((o) => o[f] !== undefined));
  const amounts = objects.flatMap((o) => MONEY_FIELDS.filter((f) => o[f] !== undefined).map((f) => `${f} ${JSON.stringify(o[f])}`));
  const budget = amounts.length ? ` with ${amounts.join(", ")} (micro-currency)` : "";
  if (action.startsWith("pause_") || action === "connect" || action === "connect_account") return undefined;
  if (action === "disconnect") {
    return a.profile_username
      ? `Unlinks Pinterest ad account ${String(a.ad_account_id ?? "")} from profile "${String(a.profile_username)}".`
      : `Disconnects Pinterest ad account ${String(a.ad_account_id ?? "")} from Upload-Post and unlinks every profile. Its campaigns keep running in Pinterest Ads Manager.`;
  }
  if (action.startsWith("api_")) {
    // Read as the call reads it: the endpoint may come in params.
    const endpoint = String(mergeArgs(a).endpoint ?? "").replace(/^\/+/, "");
    if (action === "api_delete") return `Deletes through Pinterest's ${endpoint}${account}. It cannot be undone.`;
    const text = JSON.stringify(p);
    if (ACCESS_ENDPOINT.test(endpoint)) return `Calls Pinterest's ${endpoint}: it changes who has access to the user's Pinterest business, ad accounts or audiences: ${text}.`;
    const activates = /"status"\s*:\s*"ACTIVE"/i.test(text);
    const archives = /"status"\s*:\s*"ARCHIVED"/i.test(text);
    const spends = MONEY_FIELDS.some((f) => text.includes(`"${f}"`));
    if (activates) return `Calls Pinterest's ${endpoint}${account} with status ACTIVE: it can start spending right away. ${money}`;
    if (archives) return `Archives through Pinterest's ${endpoint}${account}. It cannot be undone.`;
    // bulk/upsert changes what already exists, with a POST.
    if (spends && (action === "api_patch" || /^bulk\b/i.test(endpoint))) return `Changes budgets or bids through Pinterest's ${endpoint}${account}. ${money}`;
    return undefined;
  }
  if (action.startsWith("create_")) {
    return active ? `Creates an ACTIVE Pinterest ${action.slice(7).replace("_", " ")}${account}${budget}; it can start spending once Pinterest approves it. ${money}` : undefined;
  }
  const kind = action.replace(/^(update|resume|archive)_/, "");
  const id = String(a[KINDS[kind]?.id ?? ""] ?? "");
  const what = `${kind.replace("_", " ")} ${id}${account}`;
  if (action.startsWith("resume_")) return `Resumes Pinterest ${what} (ACTIVE): it can start spending right away. ${money}`;
  if (action.startsWith("archive_")) return `Archives Pinterest ${what}. It stops running and cannot be undone.`;
  if (action.startsWith("update_")) {
    if (active) return `Sets Pinterest ${what} to ACTIVE: it can start spending right away. ${money}`;
    if (hasStatus("ARCHIVED")) return `Archives Pinterest ${what}. It cannot be undone.`;
    return moneyFields.length ? `Changes ${moneyFields.join(", ")} of Pinterest ${what}${budget}. ${money}` : undefined;
  }
  return undefined;
}
