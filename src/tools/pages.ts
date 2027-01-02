import { z } from "zod";
import type { McpServer, RegisteredTool } from "@modelcontextprotocol/server";
import type { UploadPostMcpClient } from "../client.js";
import { apiError, compact } from "../client.js";
import { genericResultOutputSchema, REDDIT_UNAVAILABLE, numeric, safe, withOthersTextNote } from "../schemas.js";
import { accountHint } from "../error_details.js";

/**
 * The page/location listings answer 404 when there is simply nothing to list:
 * the profile has no account of that network, or the account manages no Page.
 * For a model that only asked "which Pages are there?" that is an answer, not
 * a failure, and reporting it as an error sent ~1 in 4 of these calls to the
 * error column. Other 404s (an unknown profile name) are still errors: the
 * model has to correct them.
 */
const NOT_CONNECTED = /does not have an? .+ account linked|no .+ accounts? connected|is not properly configured/i;
const NOTHING_LISTED = /^no .+ (pages|locations) found/i;

/**
 * The profile filter of the page/board/location listings. The tools take it as
 * `user` (the name every other tool uses) or `profile` (the original name);
 * both query params carry it, since older API builds read only `profile`.
 */
function profileFilter(args: unknown): Record<string, unknown> {
  const { user, profile, ...rest } = (args ?? {}) as { user?: string; profile?: string; [k: string]: unknown };
  const name = user ?? profile;
  return { ...rest, user: name, profile: name };
}

async function listForProfile(
  client: UploadPostMcpClient,
  network: string,
  path: string,
  listKey: "pages" | "locations",
  query: Record<string, unknown>
): Promise<unknown> {
  const { status, data } = await client.requestRaw("GET", path, { query: compact(query) });
  if (status >= 200 && status < 300) return data;
  const body = data && typeof data === "object" ? (data as Record<string, unknown>) : {};
  const message = typeof body.message === "string" ? body.message : "";
  if (status === 404 && NOT_CONNECTED.test(message)) {
    const hint = accountHint({ response: body });
    return {
      success: true,
      [listKey]: [],
      connected: false,
      message,
      ...(hint ?? {}),
      next_step:
        `No ${network} account is connected to this profile, so there is nothing to list. ` +
        (hint?.connect_url
          ? `If the user wants to use ${network}, give them connect_url (or call get_connect_link); `
          : `If the user wants to use ${network}, call get_connect_link and give them the link; `) +
        "otherwise carry on without it." +
        (hint?.account_hint ? ` ${hint.account_hint}` : ""),
    };
  }
  if (status === 404 && NOTHING_LISTED.test(message)) {
    return {
      success: true,
      [listKey]: [],
      connected: true,
      message,
      next_step:
        `The ${network} account is connected but Upload-Post sees no ${listKey} it can manage. ` +
        `The connected ${network} user must be an admin of the ${listKey === "pages" ? "Page" : "location"}; ` +
        `after that, reconnecting ${network} (get_connect_link) makes it show up.`,
    };
  }
  throw apiError("GET", path, status, data);
}

export function registerPagesTools(
  server: McpServer,
  client: UploadPostMcpClient
): { resolveLinkedinOrganization: RegisteredTool } {
  server.registerTool(
    "get_facebook_pages",
    {
      title: "List Facebook pages",
      description: "Facebook pages connected to a profile.",
      inputSchema: z.object({
        profile: z.string().optional(),
      }),
      outputSchema: genericResultOutputSchema,
      annotations: {
        title: "List Facebook pages",
        readOnlyHint: true,
        openWorldHint: false,
        destructiveHint: false,
      },
    },
    safe(async (args) =>
      listForProfile(client, "Facebook", "/uploadposts/facebook/pages", "pages", profileFilter(args))
    )
  );

  server.registerTool(
    "get_linkedin_pages",
    {
      title: "List LinkedIn pages",
      description: "LinkedIn company pages connected to a profile.",
      inputSchema: z.object({
        profile: z.string().optional(),
      }),
      outputSchema: genericResultOutputSchema,
      annotations: {
        title: "List LinkedIn pages",
        readOnlyHint: true,
        openWorldHint: false,
        destructiveHint: false,
      },
    },
    safe(async (args) =>
      listForProfile(client, "LinkedIn", "/uploadposts/linkedin/pages", "pages", profileFilter(args))
    )
  );

  const resolveLinkedinOrganization = server.registerTool(
    "resolve_linkedin_organization",
    {
      title: "Resolve a LinkedIn company Page",
      description:
        "Turn any LinkedIn company, showcase or school Page (its URL, vanity name, numeric id or urn:li:organization:ID) into `{ urn, id, name, vanity_name, mention }`, so it can be @mentioned in a LinkedIn post. " +
        "LinkedIn only links a company mention when the name matches the Page's name exactly, capitals included; otherwise it is published as plain text. Put the returned `mention` (`@[Exact Name](urn:li:organization:ID)`) in the LinkedIn text of upload_text, upload_photos, upload_video or upload_document. " +
        "Works for any public Page, not only the ones the user administers. People cannot be resolved (400 `linkedin_person_not_resolvable`): a person can only be mentioned with an urn:li:person id Upload-Post already returned, such as a comment author. " +
        "Uses the profile's LinkedIn connection; results are cached (`cached`). Errors: 404 `organization_not_found`, 403 `linkedin_permission_missing` (reconnect LinkedIn), 401 `linkedin_reauth_required`, 429 `rate_limited` / `linkedin_rate_limited`.",
      inputSchema: z.object({
        user: z.string().describe("Upload-Post profile name with a connected LinkedIn account."),
        url: z
          .string()
          .min(1)
          .describe("The Page to resolve: linkedin.com/company/<vanity> (or /showcase/, /school/) URL, the vanity name (with or without @), the numeric organization id, or urn:li:organization:ID."),
      }),
      outputSchema: genericResultOutputSchema,
      annotations: {
        title: "Resolve a LinkedIn company Page",
        readOnlyHint: true,
        openWorldHint: true,
        destructiveHint: false,
      },
    },
    safe(async (args) =>
      client.request("GET", "/uploadposts/linkedin/resolve-organization", {
        query: compact(args as Record<string, unknown>),
      })
    )
  );

  server.registerTool(
    "get_pinterest_boards",
    {
      title: "List Pinterest boards",
      description: "Pinterest boards available to a profile.",
      inputSchema: z.object({
        profile: z.string().optional(),
      }),
      outputSchema: genericResultOutputSchema,
      annotations: {
        title: "List Pinterest boards",
        readOnlyHint: true,
        openWorldHint: false,
        destructiveHint: false,
      },
    },
    safe(async (args) =>
      client.request("GET", "/uploadposts/pinterest/boards", { query: compact(profileFilter(args)) })
    )
  );

  // Shared by the two music tools: same filters, same cached chart slice.
  const tiktokProfile = z
    .string()
    .describe("Upload-Post profile name with a TikTok account connected.");
  const musicGenre = z
    .string()
    .optional()
    .describe("Genre filter, e.g. 'ALL' or 'POP'. Defaults to ALL.");
  const musicDateRange = z
    .enum(["1DAY", "7DAY", "30DAY", "90DAY"])
    .optional()
    .describe("Chart window. Defaults to 7DAY.");
  const readOnlyTikTokAnnotations = (title: string) => ({
    title,
    readOnlyHint: true,
    openWorldHint: true,
    destructiveHint: false,
  });

  server.registerTool(
    "tiktok_music_trending",
    {
      title: "List trending TikTok music",
      description:
        "Trending tracks from the TikTok Commercial Music Library, to soundtrack a TikTok video. Pass the returned track `id` as `tiktokMusicId` in upload_video's platformOptions (not `commercial_music_id`, which TikTok rejects on public posts). Available on TikTok connections that declare the `music` capability (see `capabilities` on the TikTok account in list_users).",
      inputSchema: z.object({
        profile: tiktokProfile,
        genre: musicGenre,
        countryCode: z.string().optional().describe("ISO country code, e.g. 'US' or 'ES'. Defaults to US."),
        dateRange: musicDateRange,
      }),
      outputSchema: genericResultOutputSchema,
      annotations: readOnlyTikTokAnnotations("List trending TikTok music"),
    },
    safe(async (args) => {
      const { profile, genre, countryCode, dateRange } = args as {
        profile: string;
        genre?: string;
        countryCode?: string;
        dateRange?: "1DAY" | "7DAY" | "30DAY" | "90DAY";
      };
      return client.sdk.getTiktokTrendingMusic(profile, { genre, countryCode, dateRange });
    })
  );

  server.registerTool(
    "tiktok_music_search",
    {
      title: "Search TikTok music",
      description:
        "Find a TikTok Commercial Music Library track by song title or artist, to soundtrack a TikTok video. Pass the returned track `id` as `tiktokMusicId` in upload_video's platformOptions (not `commercial_music_id`, which TikTok rejects on public posts). IMPORTANT: TikTok has no music search endpoint, so this searches the trending charts Upload-Post caches per genre/country/period, NOT TikTok's whole catalogue — a song that is not trending in the chart you query will not be found; widening the search means trying another genre, country or period. Matching is case- and accent-insensitive and every word must match. Available on TikTok connections that declare the `music` capability (see `capabilities` on the TikTok account in list_users).",
      inputSchema: z.object({
        profile: tiktokProfile,
        q: z
          .string()
          .max(80)
          .optional()
          .describe("Song title or artist to look for, e.g. 'bad bunny'. Omit to get the chart in trending order."),
        genre: musicGenre,
        countryCode: z
          .string()
          .optional()
          .describe("ISO country code choosing WHICH country's chart is searched, e.g. 'US' or 'ES'. Defaults to US."),
        dateRange: musicDateRange,
        limit: numeric(z.number().int().min(1).max(100))
          .optional()
          .describe("Maximum tracks to return. Defaults to 50."),
      }),
      outputSchema: genericResultOutputSchema,
      annotations: readOnlyTikTokAnnotations("Search TikTok music"),
    },
    safe(async (args) => {
      const { profile, q, genre, countryCode, dateRange, limit } = args as {
        profile: string;
        q?: string;
        genre?: string;
        countryCode?: string;
        dateRange?: "1DAY" | "7DAY" | "30DAY" | "90DAY";
        limit?: number;
      };
      return client.sdk.searchTiktokMusic(profile, { q, genre, countryCode, dateRange, limit });
    })
  );

  server.registerTool(
    "tiktok_location_search",
    {
      title: "Search TikTok locations",
      description:
        "Search TikTok places to tag on a post. TikTok needs both parts, so pass the returned `location_id` as `tiktokLocationId` and `location_name` as `tiktokLocationName` in upload_video's platformOptions. Available on TikTok connections that declare the `location` capability (see `capabilities` on the TikTok account in list_users).",
      inputSchema: z.object({
        profile: tiktokProfile,
        query: z.string().min(1).max(100).describe("Place to search for, e.g. 'Madrid'. Max 100 characters."),
      }),
      outputSchema: genericResultOutputSchema,
      annotations: readOnlyTikTokAnnotations("Search TikTok locations"),
    },
    safe(async (args) => {
      const { profile, query } = args as { profile: string; query: string };
      return client.sdk.getTiktokLocations(profile, query);
    })
  );

  server.registerTool(
    "tiktok_publishing_settings",
    {
      title: "Get TikTok publishing settings",
      description:
        "What the connected TikTok account is allowed to publish. Call this before setting `tiktokPrivacyLevel`: TikTok narrows the four privacy values per account (a private account has no PUBLIC_TO_EVERYONE), and sending one the account does not have fails the upload with error_code tiktok_privacy_unavailable. Returns `privacy_level_options` plus the account's max video duration and its comment/duet/stitch switches.",
      inputSchema: z.object({
        profile: tiktokProfile,
      }),
      outputSchema: genericResultOutputSchema,
      annotations: readOnlyTikTokAnnotations("Get TikTok publishing settings"),
    },
    safe(async (args) => {
      const { profile } = args as { profile: string };
      return client.sdk.getTiktokPublishingSettings(profile);
    })
  );

  server.registerTool(
    "get_google_business_locations",
    {
      title: "List Google Business locations",
      description: "Google Business Profile locations the profile can post to.",
      inputSchema: z.object({
        profile: z.string().optional(),
      }),
      outputSchema: genericResultOutputSchema,
      annotations: {
        title: "List Google Business locations",
        readOnlyHint: true,
        openWorldHint: false,
        destructiveHint: false,
      },
    },
    safe(async (args) =>
      listForProfile(
        client,
        "Google Business",
        "/uploadposts/google-business/locations",
        "locations",
        profileFilter(args)
      )
    )
  );

  server.registerTool(
    "get_google_business_reviews",
    {
      title: "List Google Business reviews",
      description:
        "List reviews for a Google Business Profile location. Pass the profile that owns the connected Google Business account; location_id defaults to the location pinned to the profile, or to the account's only one.",
      inputSchema: z.object({
        user: z.string().describe("Upload-Post profile name that owns the connected Google Business account."),
        location_id: z
          .string()
          .optional()
          .describe("Location, e.g. 'locations/123' or a full 'accounts/.../locations/...'. Defaults to the account's location."),
        pageSize: numeric(z.number().int().positive().max(50)).optional(),
        pageToken: z.string().optional(),
        orderBy: z.string().optional().describe("e.g. 'updateTime desc' or 'rating desc'."),
      }),
      outputSchema: genericResultOutputSchema,
      annotations: {
        title: "List Google Business reviews",
        readOnlyHint: true,
        openWorldHint: true,
        destructiveHint: false,
      },
    },
    safe(async (args) =>
      withOthersTextNote(
        await client.request("GET", "/uploadposts/google-business/reviews", {
          query: compact(args as Record<string, unknown>),
        })
      )
    )
  );

  server.registerTool(
    "reply_to_google_business_review",
    {
      title: "Reply to a Google Business review",
      description:
        "Create or update the owner reply to a Google Business review. Provide review_name (the full resource path from get_google_business_reviews) or review_id + location_id.",
      inputSchema: z.object({
        user: z.string().describe("Upload-Post profile name that owns the connected Google Business account."),
        comment: z.string().min(1).describe("The reply text posted publicly under the review."),
        review_name: z
          .string()
          .optional()
          .describe("Full review resource path 'accounts/.../locations/.../reviews/{id}' (from get_google_business_reviews)."),
        review_id: z.string().optional().describe("Review ID; requires location_id to build the resource path."),
        location_id: z.string().optional().describe("Location for the review when using review_id."),
      }),
      outputSchema: genericResultOutputSchema,
      annotations: {
        title: "Reply to a Google Business review",
        readOnlyHint: false,
        openWorldHint: true,
        destructiveHint: true,
      },
    },
    safe(async (args) =>
      client.request("PUT", "/uploadposts/google-business/reviews/reply", {
        body: compact(args as Record<string, unknown>),
      })
    )
  );

  server.registerTool(
    "get_reddit_detailed_posts",
    {
      title: "Get detailed Reddit posts",
      description:
        `Recent Reddit posts published from a profile, with the platform-side metadata (subreddit, flair, score, …). ${REDDIT_UNAVAILABLE}`,
      inputSchema: z.object({
        profile: z
          .string()
          .describe("Upload-Post profile name. Required by the API."),
        limit: numeric(z.number().int().positive().max(200)).optional(),
      }),
      outputSchema: genericResultOutputSchema,
      annotations: {
        title: "Get detailed Reddit posts",
        readOnlyHint: true,
        openWorldHint: false,
        destructiveHint: false,
      },
    },
    safe(async (args) => {
      const { profile, ...rest } = args as { profile?: string; [k: string]: unknown };
      // The API requires the param to be named `profile_username`, not `profile`.
      return client.request("GET", "/uploadposts/reddit/detailed-posts/", {
        query: compact({ ...rest, profile_username: profile }),
      });
    })
  );

  return { resolveLinkedinOrganization };
}
