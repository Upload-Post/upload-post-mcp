import type { UploadPostMcpClient } from "./client.js";
import type { Arm } from "./experiments.js";
import { fail, ok, REDDIT_ENABLED, type ToolResult } from "./schemas.js";
import { networksNeedingPlan, planErrorGuidance, planFields, withXPlanRefusal, type PaidNetwork } from "./plan.js";
import { accountHint } from "./error_details.js";
import { withFileSlot } from "./hosted_guard.js";
import { withApprovalNote } from "./tools/approvals.js";

/**
 * Onboarding guidance for accounts that cannot publish yet.
 *
 * Users who sign up from ChatGPT or Claude start with no profile and no
 * connected social account. Without a pointer the model invents a profile name,
 * the API answers "Username not associated with any profile", and the user is
 * left with an error they cannot act on. Every path that discovers this state
 * (list_users, get_connect_link and failed uploads) answers with the same shape:
 * a link the user can open and the sentence the model should say.
 */

/** Dashboard page where a logged-in owner creates profiles and connects socials. */
export const MANAGE_USERS_URL = "https://app.upload-post.com/manage-users";

/** Profile the MCP creates for an account that has none. */
export const DEFAULT_PROFILE = "default";

export interface ProfileSummary {
  profile: string;
  connected: string[];
  reconnect_required: string[];
}

export interface ConnectLink {
  connect_url: string;
  /** True when `connect_url` is a signed one-click link for `profile` (valid 48 h). */
  signed: boolean;
  profile?: string;
  /** True when this call created `profile`. */
  created_profile?: boolean;
  expires_in?: string;
  /** Present when the link is for TikTok or X and the account is on the Free plan. */
  plan_notice?: string;
  upgrade_url?: string;
}

const PLATFORM_ALIASES: Record<string, string> = { twitter: "x" };

export function normalizePlatform(p: string): string {
  const key = p.trim().toLowerCase();
  return PLATFORM_ALIASES[key] ?? key;
}

/**
 * The platforms a user can connect, and what to say about Reddit when it was
 * asked for while it is off: its page offers no way to connect it.
 */
export function connectablePlatforms(
  platforms: string[] | undefined
): { platforms: string[] | undefined; unavailable?: { unavailable_platforms: string[]; next_step: string } } {
  if (REDDIT_ENABLED || !platforms?.some((p) => normalizePlatform(p) === "reddit")) return { platforms };
  return {
    platforms: platforms.filter((p) => normalizePlatform(p) !== "reddit"),
    unavailable: {
      unavailable_platforms: ["reddit"],
      next_step:
        "Reddit cannot be connected or published to right now, on any plan (reddit_unavailable): tell the user so, and do not give them a link for it.",
    },
  };
}

export function profilesOf(listUsersResult: unknown): Array<Record<string, unknown>> {
  const profiles = (listUsersResult as { profiles?: unknown } | null)?.profiles;
  return Array.isArray(profiles) ? (profiles as Array<Record<string, unknown>>) : [];
}

/** Which platforms each profile can publish to, and which need a reconnect. */
export function summarizeProfiles(listUsersResult: unknown): ProfileSummary[] {
  return profilesOf(listUsersResult).map((p) => {
    const accounts = (p.social_accounts ?? {}) as Record<string, unknown>;
    const connected: string[] = [];
    const reconnect: string[] = [];
    for (const [platform, value] of Object.entries(accounts)) {
      // An unconnected slot is "" or null (new profiles carry `tiktok: ""`).
      if (!value) continue;
      if (typeof value === "object" && Object.keys(value as object).length === 0) continue;
      const name = normalizePlatform(platform);
      if (typeof value === "object" && (value as { reauth_required?: unknown }).reauth_required === true) {
        reconnect.push(name);
      } else {
        connected.push(name);
      }
    }
    return { profile: String(p.username ?? ""), connected, reconnect_required: reconnect };
  });
}

function humanList(items: string[]): string {
  if (items.length <= 1) return items.join("");
  return `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

function platformLabel(platforms: string[] | undefined): string {
  return platforms && platforms.length ? humanList(platforms) : "their social accounts";
}

/** The sentence the model should relay. Kept identical across tools on purpose. */
export function connectInstruction(link: ConnectLink, platforms?: string[]): string {
  const what = platformLabel(platforms);
  const where = link.signed
    ? `${link.connect_url} (a one-click link for profile "${link.profile}", valid for 48 hours)`
    : link.connect_url;
  return (
    (link.plan_notice ? `First: ${link.plan_notice} Then: ` : "") +
    `Tell the user, in their language: "Open this link to connect ${what} to Upload-Post: ${where} — let me know when it's done." ` +
    "Then stop and wait for the user to confirm. Do not invent a profile name and do not retry the upload until they confirm; " +
    "after they do, call list_users again to check the connection and use the profile name it returns."
  );
}

/**
 * Guidance block appended to list_users. Read-only: it never creates anything,
 * it only tells the model what to do next. Returns undefined when the account
 * can already publish (to the requested platforms, if any).
 */
export function listUsersGuidance(
  listUsersResult: unknown,
  requested?: string[],
  opts: { connectView?: string; link?: ConnectLink | null } = {}
): Record<string, unknown> | undefined {
  const base = baseListUsersGuidance(listUsersResult, requested, opts.link);
  // Nothing asked: only worth saying while nothing is connected (the user is
  // about to choose) or about a network that already is (they will try to publish to it).
  const connected = summarizeProfiles(listUsersResult).flatMap((s) => s.connected);
  const networks = networksNeedingPlan(listUsersResult, paidNetworks(requested)).filter((n) => requested?.length || base || connected.includes(n));
  const guidance = networks.length ? withPlanNotice(base, networks) : base;
  if (!guidance?.next_step || !base || !opts.connectView) return guidance;
  // Hosts that render MCP Apps views get the one-click cards first; the link
  // stays as the fallback for when the view cannot be shown.
  return {
    ...guidance,
    next_step:
      `This client can show interactive cards: call ${opts.connectView} (pass the platforms the user wants) so the user connects each network with one click without leaving the chat. ` +
      guidance.next_step,
  };
}

/** Which of TikTok and X are among the platforms asked for, or could be because none was named. */
function paidNetworks(platforms?: string[]): PaidNetwork[] {
  const asked = platforms?.length ? platforms.map(normalizePlatform) : undefined;
  return (["tiktok", "x"] as const).filter((n) => !asked || asked.includes(n));
}

function withPlanNotice(guidance: Record<string, unknown> | undefined, networks: PaidNetwork[]): Record<string, unknown> {
  const fields = planFields(networks);
  return {
    ...guidance,
    ...fields,
    next_step: guidance ? `${fields.plan_notice} ${guidance.next_step}` : fields.plan_notice,
  };
}

const DASHBOARD_LINK: ConnectLink = { connect_url: MANAGE_USERS_URL, signed: false };

/** `link`: the one to offer. null when there is none to give yet and get_connect_link has to be called. */
function baseListUsersGuidance(
  listUsersResult: unknown,
  requested?: string[],
  link: ConnectLink | null = DASHBOARD_LINK
): Record<string, unknown> | undefined {
  const summary = summarizeProfiles(listUsersResult);
  const wanted = (requested ?? []).map(normalizePlatform).filter(Boolean);

  if (summary.length === 0) {
    return {
      next_step:
        "This account has no profile and no connected social account yet, so nothing can be published. " +
        `Do not invent a profile name. Call get_connect_link to get a one-click connection link (it creates the profile "${DEFAULT_PROFILE}" for the user); ` +
        `if that tool is not available, call create_user with username "${DEFAULT_PROFILE}" and then generate_jwt with username "${DEFAULT_PROFILE}" and give the user its access_url.` +
        (link ? ` If neither is possible, give the user connect_url. ${connectInstruction(link, wanted)}` : ""),
      ...(link ? { connect_url: link.connect_url } : {}),
    };
  }

  const anyConnected = summary.some((s) => s.connected.length > 0);
  // A requested platform no profile can publish to. Expired connections only
  // count here, for what the user asked for: an agency with hundreds of
  // profiles always has a few, and listing them on every call would bury the
  // answer.
  const missing = wanted.filter((w) => !summary.some((s) => s.connected.includes(w)));
  const expired = missing.filter((m) => summary.some((s) => s.reconnect_required.includes(m)));
  const notConnected = missing.filter((m) => !expired.includes(m));

  if (anyConnected && missing.length === 0) return undefined;

  const parts: string[] = [];
  if (!anyConnected) {
    parts.push(
      summary.some((s) => s.reconnect_required.length)
        ? "None of this account's profiles has a working social connection right now (they need reconnecting), so nothing can be published."
        : "None of this account's profiles has a connected social account yet, so nothing can be published."
    );
  }
  if (notConnected.length) {
    parts.push(`${humanList(notConnected)} ${notConnected.length === 1 ? "is" : "are"} not connected to any profile.`);
  }
  if (expired.length) {
    const where = expired.map((p) => {
      const owners = summary.filter((s) => s.reconnect_required.includes(p)).map((s) => `"${s.profile}"`);
      return `${p} (profile ${humanList(owners)})`;
    });
    parts.push(`The ${humanList(where)} connection expired and must be reconnected before publishing.`);
  }
  const offered = link ?? DASHBOARD_LINK;
  // A signed link is already what get_connect_link would answer.
  if (!offered.signed) {
    parts.push("Call get_connect_link for a connection link (pass the profile and platforms), or give the user connect_url.");
  }
  parts.push(connectInstruction(offered, missing.length ? missing : undefined));
  return { next_step: parts.join(" "), connect_url: offered.connect_url };
}

/**
 * Profile a signed link may be minted for, or undefined when only the
 * dashboard is safe (see resolveConnectLink). `profiles` are the account's
 * profile names.
 */
export function signedLinkTarget(profiles: string[], requested?: string): string | undefined {
  if (profiles.length === 0) return DEFAULT_PROFILE;
  if (profiles.length === 1 && profiles[0] === DEFAULT_PROFILE && (!requested || requested === DEFAULT_PROFILE)) {
    return DEFAULT_PROFILE;
  }
  return undefined;
}

function isConflict(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /already in use|already exists|409/i.test(msg);
}

/**
 * Profile of the account's own (not created by the MCP) that a link can be
 * minted for without touching its settings: the one asked for, or the only one.
 */
export function ownProfileTarget(profiles: string[], requested?: string): string | undefined {
  if (requested) return profiles.includes(requested) ? requested : undefined;
  return profiles.length === 1 ? profiles[0] : undefined;
}

/** Profile whose cards open a signed link (no Upload-Post login), if any. */
export function oneClickTarget(profiles: string[], requested?: string): string | undefined {
  return signedLinkTarget(profiles, requested) ?? ownProfileTarget(profiles, requested);
}

/**
 * Signed link for a profile whose connect-page settings must stay as they
 * are. generate-jwt with `preserve_settings` writes nothing to the profile and
 * keeps `platforms` in the link. Sent through `request`, not the SDK, so the
 * flag cannot be dropped on the way: without it the API clears the settings.
 * Only a link the API says it minted that way is used.
 */
async function preservedLink(
  client: UploadPostMcpClient,
  profile: string,
  platforms: string[]
): Promise<ConnectLink | undefined> {
  const jwt = await client.request<{ access_url?: unknown; duration?: unknown; settings_preserved?: unknown }>(
    "POST",
    "/uploadposts/users/generate-jwt",
    { body: { username: profile, preserve_settings: true, ...(platforms.length ? { platforms } : {}) } }
  );
  if (jwt?.settings_preserved !== true || typeof jwt.access_url !== "string" || !jwt.access_url) return undefined;
  return {
    connect_url: jwt.access_url,
    signed: true,
    profile,
    expires_in: typeof jwt.duration === "string" ? jwt.duration : "48h",
  };
}

/**
 * Best connection link for this account.
 *
 * Signed one-click links come from generate_jwt, which by default RESETS the
 * profile's white-label settings (redirect URL, logo, titles, platform list,
 * language). That plain call is only made for a profile the MCP owns: the
 * account has no profile at all (we create "default"), or its only profile is
 * the "default" one we created earlier. Any other profile gets a link minted
 * with `preserve_settings`, which changes nothing on it. The dashboard is left
 * for when no profile can be told (several, none named) or the API fails.
 *
 * Never throws: on any API error it falls back to the dashboard link.
 */
export async function resolveConnectLink(
  client: UploadPostMcpClient,
  opts: { profile?: string; platforms?: string[]; arm?: () => Promise<Arm | undefined> } = {}
): Promise<ConnectLink> {
  let notice: Partial<ConnectLink> = {};
  let inTest = false;
  const link = await mintConnectLink(client, opts, (account) => {
    const networks = networksNeedingPlan(account, paidNetworks(opts.platforms));
    if (networks.length) notice = planFields(networks);
    inTest = profilesOf(account).length <= 1;
  });
  const arm = inTest ? await opts.arm?.() : undefined;
  return { ...link, ...notice, ...(arm ? { connect_url: markLink(link.connect_url, arm) } : {}) };
}

/** Tells the page which version of the link was opened. */
function markLink(url: string, arm: Arm): string {
  const marked = new URL(url);
  marked.searchParams.set("ab_link", arm);
  return marked.toString();
}

/**
 * Link list_users offers to an account in the connection link test. Version b
 * is the one-click page of the only profile; with no profile there is nothing
 * to link to and the model is sent to get_connect_link (list_users never
 * creates anything). Accounts with several profiles are left out: both versions
 * would give them the dashboard. undefined = not in the test.
 */
export async function connectLinkInTest(
  client: UploadPostMcpClient,
  listUsersResult: unknown,
  platforms: string[] | undefined,
  getArm: () => Promise<Arm | undefined>
): Promise<ConnectLink | null | undefined> {
  const profiles = profilesOf(listUsersResult).map((p) => String(p.username ?? ""));
  if (profiles.length > 1) return undefined;
  const arm = await getArm();
  if (!arm) return undefined;
  const dashboard = { ...DASHBOARD_LINK, connect_url: markLink(MANAGE_USERS_URL, arm) };
  if (arm === "a") return dashboard;
  if (profiles.length === 0) return null;
  const wanted = (platforms ?? []).map(normalizePlatform).filter(Boolean);
  const link = await preservedLink(client, profiles[0], wanted).catch(() => undefined);
  return link ? { ...link, connect_url: markLink(link.connect_url, arm) } : dashboard;
}

async function mintConnectLink(
  client: UploadPostMcpClient,
  opts: { profile?: string; platforms?: string[] },
  onAccount: (listUsersResult: unknown) => void
): Promise<ConnectLink> {
  const fallback: ConnectLink = { connect_url: MANAGE_USERS_URL, signed: false };
  try {
    const listed = await client.sdk.listUsers();
    onAccount(listed);
    const profiles = profilesOf(listed).map((p) => String(p.username ?? ""));
    let created = false;
    const target = signedLinkTarget(profiles, opts.profile);

    if (target && profiles.length === 0) {
      try {
        await client.sdk.createUser(DEFAULT_PROFILE);
        created = true;
      } catch (err) {
        // Created by a concurrent call: reuse it. Anything else (plan limit,
        // bad key) leaves the dashboard as the only safe answer.
        if (!isConflict(err)) return fallback;
      }
    }

    const platforms = (opts.platforms ?? []).map(normalizePlatform).filter(Boolean);
    if (!target) {
      const own = ownProfileTarget(profiles, opts.profile);
      const link = own ? await preservedLink(client, own, platforms).catch(() => undefined) : undefined;
      return link ?? { ...fallback, profile: own ?? opts.profile };
    }

    const jwt = (await client.sdk.generateJwt(
      target,
      platforms.length ? ({ platforms } as never) : ({} as never)
    )) as { access_url?: unknown; duration?: unknown };
    if (typeof jwt?.access_url !== "string" || !jwt.access_url) {
      return { ...fallback, profile: target, created_profile: created };
    }
    return {
      connect_url: jwt.access_url,
      signed: true,
      profile: target,
      created_profile: created,
      expires_in: typeof jwt.duration === "string" ? jwt.duration : "48h",
    };
  } catch {
    return fallback;
  }
}

// --- upload errors ----------------------------------------------------------

type ConnectErrorKind = "unknown_profile" | "platform_not_connected" | "reconnect";

/**
 * Classify an Upload-Post error message that the user can fix by connecting.
 * The platform names are bounded: the message may repeat a long caption, and an
 * open-ended `+` costs time quadratic to its length.
 */
export function classifyConnectError(message: string): ConnectErrorKind | undefined {
  if (/not associated with any profile|PROFILE_NOT_FOUND/i.test(message)) return "unknown_profile";
  if (
    /None of the requested platforms are valid|has no [\w ]{1,60} account configured|not found in user accounts|profile_platform_not_configured|No [\w ]{1,60} accounts? connected/i.test(
      message
    )
  ) {
    return "platform_not_connected";
  }
  if (/account_reauth_required|reconnect (your|the|it)|please reconnect|reauth/i.test(message)) {
    return "reconnect";
  }
  return undefined;
}

const PLATFORM_IN_MESSAGE =
  /\b(tiktok|instagram|youtube|linkedin|facebook|pinterest|threads|reddit|bluesky|x|twitter|google business|google_business|discord|telegram|mastodon)\b/gi;

function platformsFromMessage(message: string): string[] {
  const found = new Set<string>();
  for (const m of message.matchAll(PLATFORM_IN_MESSAGE)) {
    found.add(normalizePlatform(m[1].replace(" ", "_")));
  }
  return [...found];
}

export interface UploadErrorGuidance {
  text: string;
  structured: Record<string, unknown>;
}

/**
 * Turn an upload failure into something the model can act on, or undefined
 * when the error is not about connections (it is then returned unchanged).
 */
export async function uploadErrorGuidance(
  client: UploadPostMcpClient,
  message: string,
  args: { user?: unknown; platforms?: unknown }
): Promise<UploadErrorGuidance | undefined> {
  const kind = classifyConnectError(message);
  if (!kind) return undefined;
  const requestedProfile = typeof args.user === "string" ? args.user : undefined;
  const requested = Array.isArray(args.platforms) ? (args.platforms as unknown[]).map(String) : [];

  if (kind === "unknown_profile") {
    let summary: ProfileSummary[] | undefined;
    try {
      summary = summarizeProfiles(await client.sdk.listUsers());
    } catch {
      summary = undefined;
    }
    if (summary && summary.length > 0) {
      const names = summary.map((s) =>
        s.connected.length ? `"${s.profile}" (${s.connected.join(", ")})` : `"${s.profile}" (no connected accounts)`
      );
      const lead =
        `Profile "${requestedProfile ?? ""}" does not exist in this Upload-Post account. ` +
        `Existing profiles: ${names.join("; ")}.`;
      if (!summary.some((s) => s.connected.length)) {
        // Right name or not, nothing can publish until something is connected.
        const link = await resolveConnectLink(client, { platforms: requested });
        const text = `${lead} None of them has a connected social account yet, so nothing was published. ${connectInstruction(link, requested)}`;
        return { text, structured: { error: message, next_step: text, profiles: summary, ...link } };
      }
      const text = `${lead} Retry with one of these exact names (ask the user which one if it is not obvious). Do not invent profile names.`;
      return {
        text,
        structured: { error: message, next_step: text, profiles: summary },
      };
    }
    // No profile at all: this is a brand-new account. Give it a profile and a link.
    const link = await resolveConnectLink(client, { platforms: requested });
    const lead = link.created_profile
      ? `This Upload-Post account had no profile and no connected social account, so the profile "${link.profile}" was just created for it. Nothing was published.`
      : "This Upload-Post account has no profile and no connected social account yet, so nothing was published.";
    const text = `${lead} ${connectInstruction(link, requested)}${link.signed ? ` After that, publish with user "${link.profile}".` : ""}`;
    return { text, structured: { error: message, next_step: text, ...link } };
  }

  const platforms = platformsFromMessage(message).filter((p) => !requested.length || requested.includes(p));
  // Reconnecting goes through the same signed one-click link as connecting:
  // the dashboard asks for a login, which is what a chat user does not have
  // at hand. resolveConnectLink still falls back to it for profiles the MCP
  // does not own.
  const link = await resolveConnectLink(client, { profile: requestedProfile, platforms });
  const lead =
    kind === "reconnect"
      ? `The ${humanList(platforms.length ? platforms : ["social"])} connection has expired and must be reconnected; nothing was published to it.`
      : `${humanList(platforms.length ? platforms : ["The requested platform"])} ${platforms.length > 1 ? "are" : "is"} not connected to profile "${requestedProfile ?? ""}", so nothing was published there.`;
  const text = `${lead} ${connectInstruction(link, platforms.length ? platforms : undefined)}`;
  return { text, structured: { error: message, next_step: text, ...link } };
}

/**
 * Uploads that partly succeed report the unconnected platforms as skipped
 * (`skip_reason: profile_platform_not_configured`) inside a success response.
 */
export function skippedUnconnectedPlatforms(result: unknown): string[] {
  const out = new Set<string>();
  const visit = (node: unknown, key: string | undefined, depth: number): void => {
    if (!node || typeof node !== "object" || depth > 4) return;
    const rec = node as Record<string, unknown>;
    if (rec.skip_reason === "profile_platform_not_configured") {
      const platform = typeof rec.platform === "string" ? rec.platform : key;
      if (platform) out.add(normalizePlatform(platform));
      return;
    }
    for (const [k, v] of Object.entries(rec)) visit(v, k, depth + 1);
  };
  visit(result, undefined, 0);
  return [...out];
}

/**
 * `safe()` for publishing tools: same envelope, but connection problems and
 * plan limits come back with a link and the sentence to relay instead of a
 * bare API error.
 */
export function safeUpload<TArgs>(
  client: UploadPostMcpClient,
  handler: (args: TArgs) => Promise<unknown>
): (args: TArgs) => Promise<ToolResult> {
  return async (args) => {
    let result: unknown;
    try {
      result = await withFileSlot(client, args, () => handler(args));
    } catch (err) {
      const message = err instanceof Error ? err.message : typeof err === "string" ? err : JSON.stringify(err);
      const uploadArgs = (args ?? {}) as { user?: unknown; platforms?: unknown };
      const guidance = planErrorGuidance(message, uploadArgs) ?? (await uploadErrorGuidance(client, message, uploadArgs));
      if (!guidance) return fail(err);
      // Keep the API's "which Upload-Post account answered" fields: they are
      // what explains "but I see it connected in the dashboard".
      const hint = accountHint(err);
      const text = hint?.account_hint && !guidance.text.includes(hint.account_hint) ? `${guidance.text} ${hint.account_hint}` : guidance.text;
      const structured = hint
        ? {
            ...guidance.structured,
            ...(hint.account_email ? { account_email: hint.account_email } : {}),
            ...(hint.account_hint ? { account_hint: hint.account_hint } : {}),
            ...(typeof guidance.structured.connect_url === "string" || !hint.connect_url ? {} : { connect_url: hint.connect_url }),
            next_step: text,
          }
        : guidance.structured;
      return {
        isError: true,
        content: [{ type: "text", text: `${message}\n\n${text}` }],
        structuredContent: { result: structured },
      };
    }

    const skipped = skippedUnconnectedPlatforms(result);
    if (skipped.length && result && typeof result === "object" && !Array.isArray(result)) {
      const user = (args as { user?: unknown } | undefined)?.user;
      const link = await resolveConnectLink(client, {
        profile: typeof user === "string" ? user : undefined,
        platforms: skipped,
      });
      const next_step =
        `${humanList(skipped)} ${skipped.length > 1 ? "were" : "was"} skipped because ${skipped.length > 1 ? "they are" : "it is"} not connected to this profile; the other platforms went ahead. ` +
        connectInstruction(link, skipped);
      return ok(withXPlanRefusal({ ...(result as Record<string, unknown>), next_step, ...link }));
    }
    // A team member's post that went to the approval queue is a 2xx with
    // nothing published yet: say so, so it does not read as a failure.
    return ok(withXPlanRefusal(withBackgroundUploadNote(withApprovalNote(result))));
  };
}

/**
 * An upload accepted in the background answers with a `request_id` and no
 * per-platform `results` yet: say how to follow it, and when to stop. Its `job_id`
 * is the worker's job: only a scheduled or queued post carries `scheduled_date`.
 */
export function withBackgroundUploadNote(result: unknown): unknown {
  if (!result || typeof result !== "object" || Array.isArray(result)) return result;
  const r = result as Record<string, unknown>;
  if (typeof r.next_step === "string" && r.next_step) return result;
  if (typeof r.request_id !== "string" || !r.request_id) return result;
  if (r.results !== undefined || r.scheduled_date || r.scheduledDate) return result;
  return {
    ...r,
    next_step:
      "The upload was accepted and runs in the background. Call get_status with this request_id about every 10 s until `status` is completed, failed or retryable; after about 15 min, tell the user it is still processing and stop polling.",
  };
}

/**
 * The profile a read tool needs when the model left it out. The API answers
 * 400 without it, and the model tends to retry the same call: an account with
 * a single profile uses that one; with several, the error names them so the
 * next call can pick one.
 */
export async function resolveProfileArg(
  client: UploadPostMcpClient,
  given: unknown,
  field: string
): Promise<string> {
  if (typeof given === "string" && given.trim()) return given.trim();
  let listed: unknown;
  try {
    listed = await client.sdk.listUsers();
  } catch {
    throw new Error(`\`${field}\` is required: pass the Upload-Post profile name (list_users shows them).`);
  }
  const names = profilesOf(listed)
    .map((p) => String(p.username ?? "").trim())
    .filter(Boolean);
  if (names.length === 1) return names[0];
  if (!names.length) {
    throw new Error(
      `\`${field}\` is required, and this account has no Upload-Post profile yet. Create one and connect a social account first (get_connect_link gives the link).`
    );
  }
  const shown = names.slice(0, 50);
  const more = names.length > shown.length ? ` (and ${names.length - shown.length} more)` : "";
  throw new Error(
    `\`${field}\` is required: this account has ${names.length} profiles, so pass the one to use. Profiles: ${shown.join(", ")}${more}.`
  );
}
