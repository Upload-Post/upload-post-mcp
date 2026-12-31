import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/server";
import type { UploadPostMcpClient } from "../client.js";
import { compact } from "../client.js";
import { genericResultOutputSchema, numeric, safe } from "../schemas.js";
import { withXPlanRefusal } from "../plan.js";
import { withApprovalNote } from "./approvals.js";
import { resolveProfileArg } from "../connect.js";
import { isChatGpt, type SessionContext } from "../client_profile.js";

// /api/uploadposts/history answers 400 to any page size outside this set.
const HISTORY_PAGE_SIZES = [10, 20, 50, 100] as const;

export function historyPageSize(limit: number): number {
  return HISTORY_PAGE_SIZES.find((size) => size >= limit) ?? 100;
}

// Platforms GET /uploadposts/media lists media for (Twitch: past broadcasts).
const MEDIA_PLATFORMS = ["instagram", "tiktok", "youtube", "linkedin", "facebook", "x", "threads", "pinterest", "bluesky", "reddit", "twitch"];
// Accepted as a platform name by the API, but it cannot list their media.
const NO_MEDIA_LISTING = new Set(["discord", "telegram"]);

// The statuses GET /uploadposts/status answers with.
const GET_STATUS_DESCRIPTION =
  "Check the status of an async upload by `request_id`. While it runs, `status` is `pending`, `queued`, `processing` or `in_progress`. " +
  "It ends as `completed` (every platform finished; check each entry of `results`, one of them can still have failed), `failed`, or `retryable` (retry_post resends only the platforms that failed). " +
  "`pending_approval` and `draft` wait for a team member's approval, so stop polling; `rejected`, `withdrawn` and `expired` will not publish. `not_found` (404) means no upload has that request_id. " +
  "Poll about every 10 seconds and stop after about 15 minutes; a long video can take longer, so tell the user it is still processing and check again later instead of polling on.";

const FINAL_STATES = new Set(["completed", "failed", "retryable", "cancelled", "canceled", "rejected", "withdrawn", "expired", "not_found"]);
const RUNNING_STATES = new Set(["pending", "queued", "processing", "in_progress", "approving"]);

/**
 * Tell the model when to stop polling: a status read with no stop signal gets
 * re-read in a loop. Keeps a `next_step` the answer already carries (approval
 * states explain themselves).
 */
export function withPollingNextStep(result: unknown, idName: "request_id" | "job_id"): unknown {
  if (!result || typeof result !== "object" || Array.isArray(result)) return result;
  const r = result as Record<string, unknown>;
  if (typeof r.next_step === "string" && r.next_step) return result;
  const status = String(r.status ?? "").toLowerCase();
  const message = typeof r.message === "string" ? r.message : "";
  let next_step: string | undefined;
  if (FINAL_STATES.has(status)) {
    next_step =
      `This is the final state of this ${idName}: do not call this tool again for it. Report the result to the user` +
      (status === "retryable" || status === "failed"
        ? " (each entry of `results` says which platform failed and why; retry_post resends only the failed platforms if the user wants)."
        : status === "completed"
          ? " (check each entry of `results`: one platform can still have failed)."
          : ".");
  } else if (status === "scheduled" || /has not executed yet|not run yet/i.test(message)) {
    next_step =
      "Scheduled and not run yet: there is nothing to poll until its date. Tell the user when it will publish and check again only after that time.";
  } else if (status === "pending_approval" || status === "draft") {
    next_step = "Waiting for a team member's approval: there is nothing to poll until a reviewer decides.";
  } else if (RUNNING_STATES.has(status)) {
    next_step =
      "Still running: check again in about 10 s. After about 15 min of polling, tell the user it is still processing and stop polling.";
  }
  return next_step ? { ...r, next_step } : result;
}

export function registerStatusTools(
  server: McpServer,
  client: UploadPostMcpClient
): { applyClientProfile(ctx: SessionContext): void } {
  const getStatusTool = server.registerTool(
    "get_status",
    {
      title: "Get async upload status",
      description:
        "Check the status of an async upload by `request_id`. Poll this until `status` is 'success' or 'failed'.",
      inputSchema: z.object({
        requestId: z.string(),
      }),
      outputSchema: genericResultOutputSchema,
      annotations: {
        title: "Get async upload status",
        readOnlyHint: true,
        openWorldHint: false,
        destructiveHint: false,
      },
    },
    safe(async ({ requestId }) =>
      withXPlanRefusal(withPollingNextStep(withApprovalNote(await client.sdk.getStatus(requestId as string)), "request_id"))
    )
  );

  server.registerTool(
    "get_job_status",
    {
      title: "Get scheduled job status",
      description:
        "Check the status of a scheduled or queued upload by `job_id`. Use this for posts created with `addToQueue` or `scheduledDate`.",
      inputSchema: z.object({
        jobId: z.string(),
      }),
      outputSchema: genericResultOutputSchema,
      annotations: {
        title: "Get scheduled job status",
        readOnlyHint: true,
        openWorldHint: false,
        destructiveHint: false,
      },
    },
    safe(async ({ jobId }) =>
      withXPlanRefusal(withPollingNextStep(withApprovalNote(await client.sdk.getJobStatus(jobId as string)), "job_id"))
    )
  );

  server.registerTool(
    "get_history",
    {
      title: "Get upload history",
      description: "Paginated history of uploads across all profiles.",
      inputSchema: z.object({
        page: numeric(z.number().int().positive()).optional(),
        limit: numeric(z.number().int().positive().max(100))
          .optional()
          .describe("Items per page. The API pages in 10, 20, 50 or 100, so other values are rounded up to the next of those. Defaults to 10."),
      }),
      outputSchema: genericResultOutputSchema,
      annotations: {
        title: "Get upload history",
        readOnlyHint: true,
        openWorldHint: false,
        destructiveHint: false,
      },
    },
    safe(async (args) => {
      const { page, limit } = args as { page?: number; limit?: number };
      return client.sdk.getHistory(
        compact({ page, limit: limit === undefined ? undefined : historyPageSize(limit) }) as { page?: number; limit?: number }
      );
    })
  );

  server.registerTool(
    "get_media",
    {
      title: "Get recent media from connected accounts",
      description:
        "Retrieve recent media (videos, photos, text posts) pulled directly from a profile's connected social accounts. Supports instagram, tiktok, youtube, linkedin, facebook, x, threads, pinterest, bluesky, reddit and twitch (past broadcasts); not discord or telegram. Useful for browsing what already exists on a platform before posting more. Paginated: the response carries `pagination` = { limit, next_cursor, has_more }; pass `next_cursor` back as `cursor` for the next page (the last page returns next_cursor null and has_more false).",
      inputSchema: z.object({
        user: z.string().optional().describe("Profile username to scope the query to."),
        platform: z.string().optional().describe("Restrict to a single platform key."),
        page_urn: z
          .string()
          .optional()
          .describe(
            "LinkedIn only. Numeric organization ID (e.g. '12345'), full URN ('urn:li:organization:12345'), or 'me' to force the personal profile. When omitted, accounts linked as an organization admin auto-resolve to the first administered organization; otherwise the personal profile is used.",
          ),
        limit: numeric(z.number().int().positive().max(100))
          .optional()
          .describe(
            "Items per page. Defaults to 25 and is clamped to 1-100. Per-platform caps: TikTok 20, YouTube 50, everything else 100.",
          ),
        cursor: z
          .string()
          .optional()
          .describe(
            "Opaque cursor from a previous response's `pagination.next_cursor`. LinkedIn does not support cursors — passing one there fails with HTTP 400; use `limit` alone on LinkedIn.",
          ),
      }),
      outputSchema: genericResultOutputSchema,
      annotations: {
        title: "Get recent media from connected accounts",
        readOnlyHint: true,
        openWorldHint: true,
        destructiveHint: false,
      },
    },
    safe(async (args) => {
      const a = args as Record<string, unknown>;
      if (typeof a.platform !== "string" || !a.platform.trim()) {
        throw new Error(
          `\`platform\` is required: get_media reads one platform per call. Pass one of ${MEDIA_PLATFORMS.join(", ")} (one the profile has connected, see list_users).`
        );
      }
      const platform = a.platform.trim().toLowerCase();
      if (NO_MEDIA_LISTING.has(platform)) {
        throw new Error(
          `get_media cannot list ${platform} posts: Upload-Post does not support media listing for ${platform}. It works for ${MEDIA_PLATFORMS.join(", ")}.`
        );
      }
      const user = await resolveProfileArg(client, a.user, "user");
      return client.request("GET", "/uploadposts/media", {
        query: compact({ ...a, user }),
      });
    })
  );

  return {
    applyClientProfile(ctx) {
      getStatusTool.update({ description: GET_STATUS_DESCRIPTION });
    },
  };
}
