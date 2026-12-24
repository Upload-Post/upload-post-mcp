import { z } from "zod";
import type { McpServer, RegisteredTool } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { UploadPostMcpClient } from "../client.js";
import { genericResultOutputSchema, safe } from "../schemas.js";
import { apiConfirmField, mergeArgs, paramsField, type Route } from "./resource.js";

/**
 * X (Twitter) Ads through the X ad account the user connected to Upload-Post:
 * campaigns, line items (X's ad groups), targeting, promoted posts, boosting a
 * post, website cards, custom audiences, lead forms and metrics. Spend runs on
 * the user's own X ad account; Upload-Post never charges it.
 *
 * Campaigns, line items and boosts are PAUSED unless the request sets a status
 * (the API does it). The ad account goes in the X-Ads-Account-Id header. There
 * is no generic gateway action, so every client gets the same two tools.
 */

const X = "/uploadposts/ads/x";

const READ_ROUTES: Record<string, Route> = {
  accounts: { method: "GET", path: `${X}/accounts` },
  account: { method: "GET", path: `${X}/account` },
  account_access: { method: "GET", path: `${X}/account/access` },
  grant_accounts: { method: "GET", path: `${X}/grants/{grant_id}/accounts` },
  funding_instruments: { method: "GET", path: `${X}/funding-instruments` },
  promotable_users: { method: "GET", path: `${X}/promotable-users` },
  campaigns: { method: "GET", path: `${X}/campaigns` },
  campaign: { method: "GET", path: `${X}/campaigns/{campaign_id}` },
  line_items: { method: "GET", path: `${X}/line-items` },
  line_item: { method: "GET", path: `${X}/line-items/{line_item_id}` },
  targeting: { method: "GET", path: `${X}/targeting` },
  targeting_options: { method: "GET", path: `${X}/targeting/options/{kind}` },
  promoted_posts: { method: "GET", path: `${X}/promoted-posts` },
  posts: { method: "GET", path: `${X}/posts` },
  media: { method: "GET", path: `${X}/media/{media_key}` },
  cards: { method: "GET", path: `${X}/cards` },
  card: { method: "GET", path: `${X}/cards/{card_id}` },
  insights: { method: "GET", path: `${X}/insights` },
  audiences: { method: "GET", path: `${X}/audiences` },
  audience: { method: "GET", path: `${X}/audiences/{audience_id}` },
  lead_forms: { method: "GET", path: `${X}/lead-forms` },
  lead_form: { method: "GET", path: `${X}/lead-forms/{lead_form_id}` },
};

const WRITE_ROUTES: Record<string, Route> = {
  connect: { method: "POST", path: `${X}/connect` },
  connect_account: { method: "POST", path: `${X}/accounts` },
  disconnect: { method: "DELETE", path: `${X}/accounts/{account_id}` },
  boost: { method: "POST", path: `${X}/boost` },
  create_campaign: { method: "POST", path: `${X}/campaigns` },
  update_campaign: { method: "PATCH", path: `${X}/campaigns/{campaign_id}` },
  pause_campaign: { method: "POST", path: `${X}/campaigns/{campaign_id}/pause` },
  resume_campaign: { method: "POST", path: `${X}/campaigns/{campaign_id}/resume` },
  delete_campaign: { method: "DELETE", path: `${X}/campaigns/{campaign_id}` },
  create_line_item: { method: "POST", path: `${X}/line-items` },
  update_line_item: { method: "PATCH", path: `${X}/line-items/{line_item_id}` },
  pause_line_item: { method: "POST", path: `${X}/line-items/{line_item_id}/pause` },
  resume_line_item: { method: "POST", path: `${X}/line-items/{line_item_id}/resume` },
  delete_line_item: { method: "DELETE", path: `${X}/line-items/{line_item_id}` },
  add_targeting: { method: "POST", path: `${X}/targeting` },
  delete_targeting: { method: "DELETE", path: `${X}/targeting/{targeting_id}` },
  promote_posts: { method: "POST", path: `${X}/promoted-posts` },
  delete_promoted_post: { method: "DELETE", path: `${X}/promoted-posts/{promoted_post_id}` },
  create_post: { method: "POST", path: `${X}/posts` },
  upload_media: { method: "POST", path: `${X}/media` },
  create_card: { method: "POST", path: `${X}/cards` },
  delete_card: { method: "DELETE", path: `${X}/cards/{card_id}` },
  create_audience: { method: "POST", path: `${X}/audiences` },
  update_audience_users: { method: "POST", path: `${X}/audiences/{audience_id}/users` },
  delete_audience: { method: "DELETE", path: `${X}/audiences/{audience_id}` },
};

/** Ids with their own argument: each action sends only the ones it reads. */
const PATH_IDS = ["grant_id", "campaign_id", "line_item_id", "targeting_id", "promoted_post_id", "audience_id", "lead_form_id", "media_key", "card_id"];

/**
 * Ids an action reads as a filter (GET) or in the body (POST) instead of the path.
 * create_post takes media_keys and card_uri: a media_key or a card_id goes through
 * so the API refuses it, instead of being dropped here and the post made without it.
 */
const FIELD_IDS: Record<string, string[]> = {
  line_items: ["campaign_id"],
  targeting: ["line_item_id"],
  promoted_posts: ["line_item_id"],
  connect_account: ["grant_id"],
  create_line_item: ["campaign_id"],
  add_targeting: ["line_item_id"],
  promote_posts: ["line_item_id"],
  create_card: ["media_key"],
  create_post: ["media_key", "card_id"],
};

/** Here account_id names the account to add or remove, and profile_username the profile to link or unlink. */
const CONNECTION_ACTIONS = ["connect", "connect_account", "disconnect"];

/** Fields of a campaign / line item that change what X may spend. */
const MONEY_FIELDS = [
  "daily_budget_amount_local_micro",
  "total_budget_amount_local_micro",
  "bid_amount_local_micro",
  "bid_strategy",
];

const OPTION_KINDS = ["locations", "interests", "languages", "devices", "platforms", "events", "conversations"] as const;

const actionEnum = (routes: Record<string, Route>) => z.enum(Object.keys(routes) as [string, ...string[]]);

const accountFields = (extra = "") => ({
  account_id: z
    .string()
    .optional()
    .describe(
      `Connected X ad account to use (from x_ads_read accounts). Without it and without profile_username: the only account, or the default one.${extra}`
    ),
  profile_username: z
    .string()
    .optional()
    .describe("Use only the X ad account linked to this Upload-Post profile (never the default)."),
});

function queryValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.join(",");
  if (value !== null && typeof value === "object") return JSON.stringify(value);
  return value;
}

/** Drop the ids the action does not read: the API refuses unknown fields. */
export function xAdsFields(action: string, fields: Record<string, unknown>): Record<string, unknown> {
  const out = { ...fields };
  const path = (READ_ROUTES[action] ?? WRITE_ROUTES[action])?.path ?? "";
  for (const id of PATH_IDS) {
    if (!path.includes(`{${id}}`) && !(FIELD_IDS[action] ?? []).includes(id)) delete out[id];
  }
  if (!path.includes("{kind}")) delete out.kind;
  return out;
}

/** One call to the X Ads API of Upload-Post. */
async function callXAds(
  client: UploadPostMcpClient,
  action: string,
  route: Route,
  input: Record<string, unknown>
): Promise<unknown> {
  const fields: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(input)) if (v !== undefined) fields[k] = v;
  const path = route.path.replace(/\{(\w+)\}/g, (_, name: string) => {
    const value = fields[name];
    delete fields[name];
    if (value === undefined || value === null || value === "") throw new Error(`\`${name}\` is required for this action.`);
    return encodeURIComponent(String(value));
  });
  const headers: Record<string, string> = {};
  const query: Record<string, unknown> = {};
  if (!CONNECTION_ACTIONS.includes(action)) {
    if (fields.account_id !== undefined && fields.account_id !== null && fields.account_id !== "") {
      headers["X-Ads-Account-Id"] = String(fields.account_id);
    }
    if (fields.profile_username !== undefined && fields.profile_username !== "") query.profile_username = fields.profile_username;
    delete fields.account_id;
    delete fields.profile_username;
  }
  if (route.method === "GET" || route.method === "DELETE") {
    for (const [k, v] of Object.entries(fields)) {
      if (v === null || v === "") continue;
      query[k] = queryValue(v);
    }
    return client.request(route.method, path, { query, headers });
  }
  return client.request(route.method, path, { query, headers, body: fields });
}

const READ_DESCRIPTION = [
  "Read-only X (Twitter) Ads data of the X ad account the user connected to Upload-Post; nothing here changes or spends anything (spend on that account is charged by X, never by Upload-Post). Money is in micros of the ad account's currency (5500000 = 5.50). ",
  "accounts (connected ad accounts with their linked profiles; reauth_required true = connect it again with manage_x_ads connect); account (live name, currency, time zone, approval status); account_access (what the connected X user may do: permissions and scopes); grant_accounts (grant_id from the connection's return: every ad account that sign-in reaches, with connected); funding_instruments (payment methods: ads need one with able_to_fund true, added in X Ads Manager); promotable_users (X users whose posts the account may promote); ",
  "campaigns, campaign (campaign_id), line_items (X's ad groups; campaign_id filters), line_item (line_item_id): X's own objects, also those made in X Ads Manager; targeting (line_item_id required): the criteria of a line item; promoted_posts (line_item_id filters); ",
  "posts (params type all|organic|promoted_only, ids, x_user_id, name, include_mentions_and_replies): posts that can be promoted, use their id as post_id in manage_x_ads boost or promote_posts; ",
  "media (media_key): whether X is done with a file of manage_x_ads upload_media: status processing (ask again after check_after_seconds), ready or failed (error carries X's reason when it gives one; X drops a file no card uses after 24 hours: send it again); cards (params name, ids), card (card_id): website cards, their card_uri goes in manage_x_ads create_post; ",
  "targeting_options (kind locations|interests|languages|devices|platforms|events|conversations): the targeting_type and targeting_value to send in manage_x_ads. Search with params q in English. Locations also take country_code and location_type COUNTRIES|REGIONS|METROS|CITIES|POSTAL_CODES: for a country always send location_type COUNTRIES, or X may answer only with cities and regions. Events need event_types (CONFERENCE, HOLIDAY, MUSIC_AND_ENTERTAINMENT, OTHER, POLITICS, RECURRING, SPORTS) and take country_codes, start_time, end_time; conversations take conversation_type; ",
  "insights (params entity CAMPAIGN (default)|LINE_ITEM|PROMOTED_POST|PROMOTED_ACCOUNT|FUNDING_INSTRUMENT|ACCOUNT, entity_ids (up to 20, required except for ACCOUNT; for PROMOTED_POST the promoted post ids, not the post ids), start / end YYYY-MM-DD in the account's time zone (default the last 7 days, at most 90), granularity TOTAL|DAY|HOUR, metric_groups ENGAGEMENT and BILLING by default, VIDEO, WEB_CONVERSION, MOBILE_CONVERSION, LIFE_TIME_VALUE_MOBILE_CONVERSION, placement ALL_ON_TWITTER|SPOTLIGHT|TREND): each metric is a list with one value per item of periods, or null without data; totals adds up every row; spend is billed_charge_local_micro; ",
  "audiences (params permission_scope OWNER|SHARED), audience (audience_id): custom audiences, usable once targetable is true; lead_forms, lead_form (lead_form_id): the forms, not the answers people send. ",
  "Lists take params page_size (1-1000, cards and lead_forms up to 200) and page_token (next_page_token of the previous answer); most also take ids, sort_by (created_at-desc), with_deleted, and campaigns, line_items, audiences and cards take name. ",
  "404 means no X ad account is connected, the profile has none linked, or the object does not exist; 401 x_ads_reauth_required means it has to be connected again with the same X user; 403 x_ads_permission_denied means that X user lacks the role this needs (see account_access); 429 x_ads_rate_limited: wait details.retry_after seconds.",
].join("");

const MANAGE_DESCRIPTION = [
  "Create and change X (Twitter) ads in the X ad account the user connected to Upload-Post. This can spend the user's money: X charges the ad spend to their own ad account (Upload-Post never does), and an ad runs while its campaign and its line item (X's ad group) are both ACTIVE. ",
  "Campaigns, line items and boosts are created PAUSED unless params.status is ACTIVE; promoted posts have no paused state and follow their line item. Fields go in `params` with X's own names; money is in whole micros of the ad account's currency (5500000 = 5.50); times are ISO 8601 with offset (2027-01-01T00:00:00Z). ",
  "boost: advertise posts already on X in one call (campaign + line item + targeting + promoted post): params post_id or post_ids (from x_ads_read posts), daily_budget_amount_local_micro and end_time, all required; optional targeting (list of {targeting_type, targeting_value}), objective ENGAGEMENTS (default)|REACH|VIDEO_VIEWS (post with a video)|WEBSITE_CLICKS (post with a website card or a link in its text)|FOLLOWERS, start_time (default now), total_budget_amount_local_micro (cap), bid_amount_local_micro (automatic bid without it), name. To start it, resume the line item and the campaign. If it fails half way, details.created lists what already exists. ",
  "Without targeting X serves the ad WORLDWIDE: set it (values from x_ads_read targeting_options) before turning anything on. ",
  "promote_posts (line_item_id, params post_id or post_ids up to 50): X creates them active, so they show at once if the line item and its campaign are active. create_post (text or media_keys; optional as_user_id from x_ads_read promotable_users, name, card_uri, made_with_ai for X's AI label, only with media_keys: written by the X user who connected the ad account, and only details.label_refused true means the same post may go without it; X refuses the label with card_uri, so there say in the text that it was made with AI): a post only for ads that never shows on the profile; promoted_only false publishes a normal PUBLIC post. ",
  "To send people to a website the post needs a website card or a link in its text, not both: X does not take a video's button as a link. The card, in order: upload_media (params media_url: mp4 or mov up to 200 MB, jpg, png or webp up to 5 MB; optional name; it may take a minute and a half, and the same idempotency_key and media_url again give its media_key), x_ads_read media until ready, create_card (params media_key, title up to 70 characters, https url; optional name), create_post with its card_uri, promote_posts. upload_media and create_card neither publish nor spend. ",
  "delete_campaign / delete_line_item / delete_promoted_post (promoted_post_id, not the post id; the post stays on X) / delete_targeting (targeting_id; a line item left without criteria is served worldwide) / delete_audience / delete_card (card_id) cannot be undone and need confirm: true. ",
  "connect: returns authorize_url, an X page the user opens to connect an ad account (params redirect_url; profile_username links it). It also renews that X user's publishing connection: if another Upload-Post account publishes as them, X must be reconnected there. connect_account (account_id of the account to add, params grant_id from the connection's return, profile_username, default) adds another account of the same sign-in; disconnect (account_id; with profile_username only that profile is unlinked; campaigns keep running on X). ",
  "Changes in the ad account, uploads and cards too, take an optional params.idempotency_key: a repeat within 10 minutes answers 409 instead of doing it twice (upload_media: the media_key it already has). 502 write_outcome_unknown means X may have applied the change: NEVER send it again, look first with x_ads_read (a post by its text or card_uri, not its name) or in X Ads Manager. Read results with x_ads_read. ",
  "create_campaign (name; optional total_budget_amount_local_micro, a cap for the whole campaign; funding_instrument_id only when the account has several payment methods): it takes no daily budget, that goes on each line item. ",
  "create_line_item (campaign_id, objective, product_type PROMOTED_TWEETS|PROMOTED_ACCOUNT|MEDIA, placements like [ALL_ON_TWITTER], daily_budget_amount_local_micro, start_time and end_time, all required; optional name, total_budget_amount_local_micro, bid_strategy AUTO (default)|MAX|TARGET, bid_amount_local_micro (needed by MAX and TARGET), goal, pay_by, audience_expansion, frequency_cap, duration_in_days). Objectives: those of boost, APP_INSTALLS, APP_ENGAGEMENTS, PREROLL_VIEWS. Every line item of a campaign has the same objective; FOLLOWERS needs product_type PROMOTED_ACCOUNT and takes no MAX bid. ",
  "add_targeting (line_item_id; targeting_type and targeting_value, or criteria, a list of up to 500: all are added or none; operator_type NE excludes: it works for LOCATION, PHRASE_KEYWORD and UNORDERED_KEYWORD, not for BROAD_KEYWORD, LANGUAGE, INTEREST or PLATFORM): types LOCATION, LANGUAGE, AGE, GENDER, INTEREST, BROAD_KEYWORD, PHRASE_KEYWORD, SIMILAR_TO_FOLLOWERS_OF_USER, CUSTOM_AUDIENCE, PLATFORM, DEVICE, CONVERSATION, EVENT and more. ",
  "update_campaign (name, total_budget_amount_local_micro, status) / update_line_item (budgets, dates, bid, name, status...; not objective, placements or product_type): only the fields to change, null empties an optional one. pause_* stops spending; resume_* sets ACTIVE and can start spending. ",
  "create_audience (name, description), then update_audience_users (audience_id, operation add|remove, users: up to 2500 objects with email, phone_number, handle, x_user_id, device_id or partner_user_id; hashed with SHA-256 before they reach X, except partner_user_id).",
].join("");

export function registerXAdsTools(server: McpServer, client: UploadPostMcpClient): RegisteredTool[] {
  const read = server.registerTool(
    "x_ads_read",
    {
      title: "Read X Ads",
      description: READ_DESCRIPTION,
      inputSchema: {
        action: actionEnum(READ_ROUTES),
        ...accountFields(),
        campaign_id: z.string().optional().describe("The campaign (campaign), or only the line items of it (line_items; several comma-separated)."),
        line_item_id: z.string().optional().describe("The line item (line_item; targeting, required; promoted_posts, as a filter; several comma-separated in the last two)."),
        audience_id: z.string().optional().describe("The custom audience (audience)."),
        lead_form_id: z.string().optional().describe("The lead form (lead_form)."),
        media_key: z.string().optional().describe("The file sent to X (media), from manage_x_ads upload_media."),
        card_id: z.string().optional().describe("The website card (card): its id in cards, which can be another number than the one in its card_uri."),
        grant_id: z.string().optional().describe("The sign-in (grant_accounts), from the return of the connection."),
        kind: z.enum(OPTION_KINDS).optional().describe("The catalog to search (targeting_options)."),
        params: paramsField("Paging, filters and report fields, as listed for each action."),
      },
      outputSchema: genericResultOutputSchema,
      annotations: { title: "Read X Ads", readOnlyHint: true, openWorldHint: true, destructiveHint: false },
    },
    safe(async (args) => {
      const action = (args as { action: string }).action;
      const fields = xAdsFields(action, mergeArgs(args as Record<string, unknown>));
      if (action === "targeting" && !fields.line_item_id) throw new Error("`line_item_id` is required for this action.");
      return callXAds(client, action, READ_ROUTES[action], fields);
    })
  );

  const manage = server.registerTool(
    "manage_x_ads",
    {
      title: "Manage X Ads",
      description: MANAGE_DESCRIPTION,
      inputSchema: {
        action: actionEnum(WRITE_ROUTES),
        ...accountFields(" For connect_account the account to add, for disconnect the one to remove."),
        campaign_id: z.string().optional().describe("The campaign (update/pause/resume/delete_campaign; create_line_item puts the line item in it)."),
        line_item_id: z.string().optional().describe("The line item (update/pause/resume/delete_line_item, add_targeting, promote_posts)."),
        targeting_id: z.string().optional().describe("The targeting criterion (delete_targeting), from x_ads_read targeting."),
        promoted_post_id: z.string().optional().describe("The promoted post (delete_promoted_post), from x_ads_read promoted_posts; not the post id."),
        audience_id: z.string().optional().describe("The custom audience (update_audience_users, delete_audience)."),
        media_key: z.string().optional().describe("The file of the card (create_card), from upload_media."),
        card_id: z.string().optional().describe("The website card (delete_card), from x_ads_read cards; create_post takes its card_uri instead."),
        confirm: apiConfirmField,
        // Clients that cut a long description still get the order of a website card here.
        params: paramsField(
          "See the description for each action's fields. An ad with a website card: upload_media {media_url}, x_ads_read media until ready, create_card {media_key, title, url}, create_post {text, card_uri}, promote_posts {post_id}."
        ),
      },
      outputSchema: genericResultOutputSchema,
      annotations: {
        title: "Manage X Ads",
        readOnlyHint: false,
        openWorldHint: true,
        destructiveHint: true,
        idempotentHint: false,
      },
    },
    safe(async (args) => {
      const action = (args as { action: string }).action;
      const { confirm, ...fields } = xAdsFields(action, mergeArgs(args as Record<string, unknown>));
      const route = WRITE_ROUTES[action];
      if (action.startsWith("delete_")) {
        if (confirm !== true) throw new Error("Deleting cannot be undone: ask the user, then call again with confirm: true.");
        const { account_id, profile_username } = fields;
        const id = route.path.match(/\{(\w+)\}/)![1];
        return callXAds(client, action, route, { account_id, profile_username, [id]: fields[id], confirm });
      }
      if (action === "disconnect") {
        const { account_id, profile_username } = fields;
        return callXAds(client, action, route, { account_id, profile_username });
      }
      return callXAds(client, action, route, fields);
    })
  );

  return [read, manage];
}

/**
 * An argument these tools do not have is refused by its name. Dropped in silence, a
 * made_with_ai outside params made a real post without the label that was asked for.
 */
export function refuseUnknownXAdsArguments(...tools: RegisteredTool[]): void {
  for (const tool of tools) tool.inputSchema = (tool.inputSchema as z.AnyZodObject).strict();
}

/** What a manage_x_ads call would do, when it can spend money, publish or cannot be undone. */
export function describeXAdsAction(a: Record<string, unknown>): string | undefined {
  const action = String(a.action ?? "");
  const p = { ...((a.params ?? {}) as Record<string, unknown>) };
  const value = (name: string) => a[name] ?? p[name];
  const accountId = value("account_id");
  const profile = value("profile_username");
  // As the API picks it: an explicit account wins over the profile.
  const account = accountId
    ? ` in X ad account ${String(accountId)}`
    : profile
      ? ` in the X ad account of profile "${String(profile)}"`
      : " in the default X ad account";
  const money = "X charges the spend to the user's own ad account.";
  // The API reads X's own name too.
  const active = [p.status, p.entity_status].some((s) => String(s ?? "").trim().toUpperCase() === "ACTIVE");
  const moneyFields = MONEY_FIELDS.filter((f) => p[f] !== undefined);
  const budget = moneyFields.length
    ? ` with ${moneyFields.map((f) => `${f} ${JSON.stringify(p[f])}`).join(", ")} (amounts in micros: 1000000 = 1.00)`
    : "";
  if (action === "disconnect") {
    return profile
      ? `Unlinks X ad account ${String(accountId ?? "")} from profile "${String(profile)}".`
      : `Disconnects X ad account ${String(accountId ?? "")} from Upload-Post and unlinks every profile. Its campaigns keep running on X.`;
  }
  if (action === "boost") {
    if (!active) return undefined;
    const posts = [p.post_ids ?? p.post_id ?? ""].flat().join(", ");
    const where = Array.isArray(p.targeting) && p.targeting.length ? `targeting ${JSON.stringify(p.targeting)}` : "NO targeting, so X serves it worldwide";
    return `Boosts X post ${posts}${account}${budget} until ${String(p.end_time ?? "?")}, with ${where}, and turns it on: it starts spending right away. ${money}`;
  }
  if (action === "create_campaign" || action === "create_line_item") {
    return active ? `Creates an ACTIVE X ${action.slice(7).replace("_", " ")}${account}${budget}; it can start spending right away. ${money}` : undefined;
  }
  if (action === "promote_posts") {
    return `Promotes X post ${[p.post_ids ?? p.post_id ?? ""].flat().join(", ")} in line item ${String(value("line_item_id") ?? "")}${account}. X creates it active: it starts spending right away if the line item and its campaign are active. ${money}`;
  }
  if (action === "create_post") {
    return p.promoted_only !== undefined && p.promoted_only !== true
      ? `Publishes a PUBLIC post on X${p.as_user_id ? ` as X user ${String(p.as_user_id)}` : ""}${account}: ${String(p.text ?? "")}`
      : undefined;
  }
  if (action.startsWith("delete_")) {
    const kind = action.slice(7);
    const id = String(value(`${kind}_id`) ?? "");
    const effect: Record<string, string> = {
      targeting: " If it was the last criterion of its line item, X serves that line item worldwide.",
      promoted_post: " The post itself stays on X.",
    };
    return `Deletes X Ads ${kind.replace("_", " ")} ${id}${account}. It cannot be undone.${effect[kind] ?? ""}`;
  }
  const kind = action.replace(/^(update|resume)_/, "");
  const what = `${kind.replace("_", " ")} ${String(value(`${kind}_id`) ?? "")}${account}`;
  if (action.startsWith("resume_")) return `Resumes X ${what} (ACTIVE): it can start spending right away. ${money}`;
  if (action === "update_campaign" || action === "update_line_item") {
    if (active) return `Sets X ${what} to ACTIVE${budget}: it can start spending right away. ${money}`;
    return moneyFields.length ? `Changes ${moneyFields.join(", ")} of X ${what}${budget}. ${money}` : undefined;
  }
  return undefined;
}
