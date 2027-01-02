import { readFileSync } from "node:fs";
import { createRequire } from "node:module";

/**
 * platformOptions keys the upload-post SDK actually reads.
 *
 * The SDK builds the form from a whitelist and drops every other key without a
 * word, so an agent that guesses a key (or copies a REST field name the SDK
 * does not map) publishes a post without the option it asked for. Agents
 * reported exactly that through send_feedback (trial Reels, Facebook photo
 * stories, the Instagram AI label). Reading the key list from the installed
 * SDK source keeps it in step with every SDK upgrade, with no list to maintain
 * here.
 */

/** Keys this server consumes itself before calling the SDK (resolvePlatformRouting). */
const ROUTING_KEYS = ["linkedinPageId", "googleBusinessLocationId", "post_mode", "tiktok_upload_to_draft"];

/**
 * Fields the REST docs list on the publish endpoints and the SDK has no option
 * for. They are added to its form as they are (UploadPostMcpClient.withFormFields).
 * Text only: a field that takes a file has a URL option of its own.
 */
const REST_ONLY_FIELDS = new Set([
  "external_id",
  "disable_inbox_fallback",
  "youtube_subtitle_url",
  "youtube_subtitle_language",
  "youtube_subtitle_name",
  "discord_title",
  "wordpress_format",
  "wordpress_comment_status",
  "wordpress_post_type",
  "lemmy_custom_thumbnail",
  "linkedin_poll_question",
  "linkedin_poll_options",
  "linkedin_poll_duration",
  "whop_experience_id",
  "x_thumbnail_url",
  "facebook_thumbnail_url",
]);

/** REST names of the lists the SDK appends one by one, which restNames() cannot read. */
const LIST_NAMES = { tags: "youtubeTags", poll_options: "xPollOptions", tagged_user_ids: "xTaggedUserIds" };

/** Names of the X place. The API reads only geo_place_id, and the SDK sends xPlaceId as place_id. */
const X_PLACE_KEYS = new Set(["xPlaceId", "place_id", "geo_place_id"]);

let cached: Set<string> | null = null;
let aliases = new Map<string, string>();

/** REST field -> SDK option, for the fields the SDK names otherwise (privacy_level -> tiktokPrivacyLevel). */
function restNames(source: string): Map<string, string> {
  const found = new Map<string, Set<string>>();
  const add = (field: string, option: string) => found.set(field, (found.get(field) ?? new Set<string>()).add(option));
  for (const m of source.matchAll(/form\.append\('([A-Za-z_]+)',\s*(?:String\()?options\.([A-Za-z]+)\)/g)) add(m[1], m[2]);
  for (const m of source.matchAll(/\[\s*'([a-z_]+)'\s*,\s*'([A-Za-z]+)'\s*,\s*'(?:flag|text)'\s*\]/g)) add(m[1], m[2]);
  // A field that two options write is left out: it does not say which one is meant.
  const single = [...found].filter(([, options]) => options.size === 1).map(([field, [option]]) => [field, option] as const);
  return new Map([...single, ...Object.entries(LIST_NAMES)]);
}

export function sdkOptionKeys(): Set<string> {
  if (cached) return cached;
  const keys = new Set<string>(ROUTING_KEYS);
  let source = "";
  try {
    const require = createRequire(import.meta.url);
    source = readFileSync(require.resolve("upload-post"), "utf8");
  } catch {
    // Without the source we cannot tell; report nothing rather than guess.
    cached = null;
    return new Set<string>();
  }
  // options.fooBar
  for (const m of source.matchAll(/\boptions\.([A-Za-z_$][\w$]*)/g)) keys.add(m[1]);
  // this._pick(options, 'a', 'b', ...)
  for (const m of source.matchAll(/_pick\(\s*options\s*,([^)]*)\)/g)) {
    for (const k of m[1].matchAll(/'([^']+)'|"([^"]+)"/g)) keys.add(k[1] ?? k[2]);
  }
  // Table rows such as ['form_field', 'optionKey', 'flag'] read through options[key].
  for (const m of source.matchAll(/\[\s*'[^']+'\s*,\s*'([A-Za-z_$][\w$]*)'\s*,\s*'(?:flag|text)'\s*\]/g)) {
    keys.add(m[1]);
  }
  // Table rows such as ['telegram_pin', 'telegramPin'] read through
  // this._pick(options, key, field): both spellings reach the form.
  for (const m of source.matchAll(/\[\s*'([a-z][a-z0-9_]*)'\s*,\s*'([a-z][A-Za-z0-9]*)'\s*\]/g)) {
    keys.add(m[1]);
    keys.add(m[2]);
  }
  cached = keys;
  aliases = restNames(source);
  return keys;
}

/** 'gbp_cta_type' -> 'gbpCtaType' when the SDK only reads the second; any other key comes back as it is. */
function sdkKey(key: string, known: Set<string>): string {
  if (X_PLACE_KEYS.has(key) && known.has("xGeoPlaceId")) return "xGeoPlaceId";
  if (known.has(key)) return key;
  const camel = key.replace(/_([a-z0-9])/g, (_, c: string) => c.toUpperCase());
  if (known.has(camel)) return camel;
  const alias = aliases.get(key);
  return alias && known.has(alias) ? alias : key;
}

/** 'externalId' or 'external_id' -> 'external_id' when it is one of REST_ONLY_FIELDS. */
function restOnlyField(key: string, options: Record<string, unknown>): string | undefined {
  const field = key.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
  if (!REST_ONLY_FIELDS.has(field)) return undefined;
  // The SDK writes these same fields from its own list of tracks.
  if (field.startsWith("youtube_subtitle_") && options.youtubeSubtitles !== undefined) return undefined;
  return field;
}

/** Form fields for the platformOptions the SDK has no option for. */
export function restOnlyFields(platformOptions: Record<string, unknown> | undefined): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!platformOptions) return out;
  const known = sdkOptionKeys();
  for (const [key, value] of Object.entries(platformOptions)) {
    if (value === undefined || value === null || known.has(sdkKey(key, known))) continue;
    const field = restOnlyField(key, platformOptions);
    if (field) out[field] = value;
  }
  return out;
}

/**
 * platformOptions with the REST field names of the public docs turned into the
 * SDK's keys. An option given under both names keeps the SDK's one.
 */
export function withSdkKeys(platformOptions: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (!platformOptions) return platformOptions;
  const known = sdkOptionKeys();
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(platformOptions)) {
    const name = sdkKey(key, known);
    if (name === key || platformOptions[name] === undefined) out[name] = value;
  }
  return out;
}

/** platformOptions keys that will not be sent. Empty when the SDK source could not be read. */
export function ignoredPlatformOptions(platformOptions: Record<string, unknown> | undefined): string[] {
  if (!platformOptions) return [];
  const known = sdkOptionKeys();
  if (known.size === 0) return [];
  return Object.keys(platformOptions).filter(
    (k) => platformOptions[k] !== undefined && !known.has(sdkKey(k, known)) && !restOnlyField(k, platformOptions)
  );
}

/**
 * Attach a warning to an upload result when some platformOptions were dropped,
 * so the agent can tell the user instead of assuming the option was applied.
 */
export function withIgnoredOptionsWarning(result: unknown, ignored: string[]): unknown {
  if (ignored.length === 0) return result;
  const warning =
    `These platformOptions keys are not supported and were NOT sent, so the post was published without them: ${ignored.join(", ")}. ` +
    "Check the platformOptions schema of this tool for the right key, tell the user the option was not applied, and if the option is documented in the REST API but missing here, report it with send_feedback.";
  if (result && typeof result === "object" && !Array.isArray(result)) {
    return { ...(result as Record<string, unknown>), ignored_platform_options: ignored, platform_options_warning: warning };
  }
  return { result, ignored_platform_options: ignored, platform_options_warning: warning };
}
