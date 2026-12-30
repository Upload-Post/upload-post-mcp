import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/server";
import type { UploadPostMcpClient } from "../client.js";
import { compact } from "../client.js";
import { genericResultOutputSchema, safe } from "../schemas.js";

export function registerPostTools(server: McpServer, client: UploadPostMcpClient): void {
  server.registerTool(
    "retry_post",
    {
      title: "Retry a failed upload",
      description:
        "Retry a failed upload. Identify it by either `requestId` (async upload) or `jobId` (scheduled/queued upload). Only the platforms that failed are sent again; the ones that already published are left alone and come back in `skipped_platforms`. A job that published everywhere answers 409 `nothing_to_retry`, and one that has not run yet 409 `job_not_finished` (use edit_scheduled or cancel_scheduled for those). The retry is a new upload with its own `request_id` / `job_id`: poll that one.",
      inputSchema: z.object({
        requestId: z
          .string()
          .optional()
          .describe("Async upload request_id to retry."),
        jobId: z
          .string()
          .optional()
          .describe("Scheduled/queued job_id to retry."),
      }),
      outputSchema: genericResultOutputSchema,
      annotations: {
        title: "Retry a failed upload",
        readOnlyHint: false,
        openWorldHint: true,
        destructiveHint: false,
      },
    },
    safe(async (args) => {
      const a = args as { requestId?: string; jobId?: string };
      return client.request("POST", "/uploadposts/posts/retry", {
        body: compact({
          request_id: a.requestId,
          job_id: a.jobId,
        }),
      });
    })
  );

  server.registerTool(
    "unpublish_post",
    {
      title: "Delete a published post",
      description:
        "Delete a post already published to a platform. Supported: facebook, instagram, youtube, x, linkedin, pinterest, bluesky, google_business. TikTok, Threads and Reddit posts cannot be deleted through Upload-Post; they have to be removed in the platform's own app. " +
        "Instagram: posts, Reels, Stories and whole carousels, by their numeric media id (one item of a carousel or a post running as an ad answers 400 instagram_media_not_deletable). It needs the newer Instagram connection: an account connected before it answers 400 instagram_reconnect_required with a `connect_url` (ask the user to reconnect Instagram once); 502 instagram_write_outcome_unknown means Instagram did not answer: check the post before sending it again.",
      inputSchema: z.object({
        user: z.string().describe("Upload-Post profile name."),
        platform: z
          .enum(["facebook", "instagram", "youtube", "x", "linkedin", "pinterest", "bluesky", "google_business"])
          .describe("Social platform the post lives on."),
        postId: z.string().describe("Platform post ID to delete (Bluesky: the post AT-URI; Google Business: the full accounts/.../locations/.../localPosts/... name returned on upload)."),
      }),
      outputSchema: genericResultOutputSchema,
      annotations: {
        title: "Delete a published post",
        readOnlyHint: false,
        openWorldHint: true,
        destructiveHint: true,
      },
    },
    safe(async (args) => {
      const a = args as { user: string; platform: string; postId: string; delete_all_messages?: boolean };
      return client.request("POST", "/uploadposts/posts/unpublish", {
        body: compact({
          platform: a.platform,
          user: a.user,
          post_id: a.postId,
          // Only in the widened schema (src/extensions.ts); ChatGPT's strips it.
          delete_all_messages: a.delete_all_messages,
        }),
      });
    })
  );
}
