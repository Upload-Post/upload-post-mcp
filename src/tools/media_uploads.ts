import { z } from "zod";
import type { McpServer, RegisteredTool } from "@modelcontextprotocol/server";
import type { UploadPostMcpClient } from "../client.js";
import { genericResultOutputSchema, numeric, safe } from "../schemas.js";
import { showsMcpAppsViews, type SessionContext } from "../client_profile.js";

const MediaType = z.enum(["video", "image", "document"]);
// Every client gets `subtitle`; the narrower enum is only the registration default.
const MediaTypeWithSubtitle = z.enum(["video", "image", "document", "subtitle"]);

export interface MediaUploadHandles {
  /** Re-shape descriptions/visibility for hosts that do not get the Studio widget. */
  applyClientProfile(ctx: SessionContext): void;
}

const CREATE_DESCRIPTION_CHATGPT =
  "Internal/app staging helper for clients that can directly PUT file bytes to the returned upload_url. Do NOT call this for files the user attached in a hosted chat client: the model and server environment cannot read those attachment bytes. For files of this conversation use `videoFile` in upload_video, `photoFiles` in upload_photos or `documentFile` in upload_document; for files on the user's device call open_upload_studio; the Studio browser component calls this tool after the user selects the file(s). Use this directly only in MCP clients that truly hold the file bytes and can perform the HTTP PUT themselves. Staging media is deleted after 24 hours; scheduled posts are safe because upload_video copies the media into durable scheduler storage.";

const CREATE_DESCRIPTION_OTHER =
  "Step 1 of staging a local file for publishing. Returns `upload_id` and a short-lived `upload_url`; the caller must then PUT the raw file bytes to `upload_url` (same Content-Type and size as declared here) and call `complete_media_upload`. Only useful when this client can perform the HTTP PUT itself (for example a coding agent with a shell); the model cannot read chat attachments or `/mnt/data` paths, so for those ask the user for a public HTTPS URL or send them to https://app.upload-post.com. Staging media is deleted after 24 hours; scheduled posts are safe because upload_video copies the media into durable scheduler storage.";

/** CREATE_DESCRIPTION_OTHER for hosts that render the composer view. */
const CREATE_DESCRIPTION_COMPOSER = CREATE_DESCRIPTION_OTHER.replace(
  "so for those ask the user for a public HTTPS URL or send them to https://app.upload-post.com.",
  "so for those use open_composer, where the user adds the file in the chat."
);

const COMPLETE_DESCRIPTION_CHATGPT =
  "Internal/app staging helper. Validate a media upload only after the browser/client has successfully PUT the actual file bytes to upload_url. Do NOT call this immediately after create_media_upload from the model; without the intervening PUT, completion will fail or produce no publishable media. Returns a temporary media_url that can be passed to upload_video/upload_photos immediately.";

const COMPLETE_DESCRIPTION_OTHER =
  "Step 2 of staging a local file. Call it only after the file bytes were actually PUT to the `upload_url` from create_media_upload; without that PUT it fails or yields no publishable media. Returns a temporary `media_url` to pass straight to upload_video / upload_photos / upload_document (a `subtitle` upload: to `platformOptions.youtubeSubtitles[].url` in upload_video or `file_url` in manage_youtube_videos upload_caption).";

function createShape(mediaType: z.ZodTypeAny) {
  return {
    filename: z.string().describe("Original filename, e.g. clip.mp4."),
    contentType: z.string().describe("MIME type, e.g. video/mp4."),
    contentLength: numeric(z.number().int().positive()).describe("File size in bytes."),
    mediaType,
    source: z.string().optional().describe("Optional source label identifying the calling client, e.g. mcp_studio."),
  };
}

const MEDIA_TYPE_DESCRIPTION_OTHER =
  "Kind of media being uploaded. `subtitle` = a caption file (.srt, .vtt, .sbv, .sub, .ass, .ssa, .ttml, .dfxp, .lrc; max 10 MB; contentType e.g. application/x-subrip, text/vtt or text/plain): pass its media_url as `platformOptions.youtubeSubtitles[].url` in upload_video, or as `file_url` in manage_youtube_videos upload_caption.";

const LIST_DESCRIPTION =
  "List the media this account staged and can still publish (staged in the last 24 hours), newest first, each with a fresh temporary media_url. " +
  "Use it when the user says they selected files in the Upload Studio and pressed Send to ChatGPT (or staged them any other way) but no message with the staged URLs reached you: do not ask them to upload again. " +
  "`latest_batch` is the newest selection in the order the user chose it (a carousel stays in order): pass `latest_batch.media_urls` as photosPathsOrUrls to upload_photos, or its single URL as videoPathOrUrl to upload_video or documentPathOrUrl to upload_document. " +
  "If the list is empty, nothing was staged (or it expired): ask the user to open the Studio again.";

/** Uploads staged one right after another belong to the same Studio selection. */
const BATCH_GAP_MS = 3 * 60 * 1000;

interface StagedUpload {
  upload_id?: string;
  media_type?: string;
  source?: string | null;
  filename?: string;
  created_at?: string | null;
  completed_at?: string | null;
  media_url?: string;
  [key: string]: unknown;
}

interface StagedListResponse {
  success?: boolean;
  uploads?: StagedUpload[];
  count?: number;
  [key: string]: unknown;
}

/**
 * Adds `latest_batch`: the newest upload plus the ones staged just before it
 * with the same kind and source, oldest first. The Studio stages a carousel
 * one file at a time in the order the user arranged it, so creation order is
 * the carousel order.
 */
export function withLatestBatch(res: StagedListResponse): StagedListResponse {
  const uploads = Array.isArray(res?.uploads) ? res.uploads : [];
  const time = (u: StagedUpload) => Date.parse(u.created_at ?? "") || 0;
  const newestFirst = [...uploads].sort((a, b) => time(b) - time(a));
  const head = newestFirst[0];
  if (!head) {
    return {
      ...res,
      uploads,
      latest_batch: null,
      message: "Nothing staged in the last 24 hours. Ask the user to open the Upload Studio again and pick the files.",
    };
  }
  const batch: StagedUpload[] = [head];
  for (const u of newestFirst.slice(1)) {
    const prev = batch[batch.length - 1];
    if (u.media_type !== head.media_type || (u.source ?? null) !== (head.source ?? null)) break;
    if (time(prev) - time(u) > BATCH_GAP_MS) break;
    batch.push(u);
  }
  batch.reverse();
  return {
    ...res,
    uploads,
    latest_batch: {
      media_type: head.media_type,
      source: head.source ?? null,
      count: batch.length,
      staged_at: batch[0].created_at ?? null,
      upload_ids: batch.map((u) => u.upload_id),
      filenames: batch.map((u) => u.filename),
      media_urls: batch.map((u) => u.media_url).filter((u): u is string => typeof u === "string"),
    },
  };
}

export function registerMediaUploadTools(server: McpServer, client: UploadPostMcpClient): MediaUploadHandles {
  const createTool = server.registerTool(
    "create_media_upload",
    {
      title: "Create media upload",
      description: CREATE_DESCRIPTION_CHATGPT,
      inputSchema: createShape(MediaType.default("video").describe("Kind of media being uploaded.")),
      outputSchema: genericResultOutputSchema,
      annotations: {
        title: "Create media upload",
        readOnlyHint: false,
        openWorldHint: false,
        destructiveHint: false,
      },
      _meta: {
        ui: {
          visibility: ["app"],
        },
        "openai/widgetAccessible": true,
        "openai/toolInvocation/invoking": "Creating upload URL…",
        "openai/toolInvocation/invoked": "Upload URL created",
      },
    },
    safe(async (args) => {
      const input = args as {
        filename: string;
        contentType: string;
        contentLength: number;
        mediaType?: z.infer<typeof MediaTypeWithSubtitle>;
        source?: string;
      };
      return client.request("POST", "/uploadposts/media-uploads", {
        body: {
          filename: input.filename,
          content_type: input.contentType,
          content_length: input.contentLength,
          media_type: input.mediaType ?? "video",
          source: input.source ?? "mcp",
        },
      });
    })
  );

  const completeTool = server.registerTool(
    "complete_media_upload",
    {
      title: "Complete media upload",
      description: COMPLETE_DESCRIPTION_CHATGPT,
      inputSchema: z.object({
        uploadId: z.string().describe("upload_id returned by create_media_upload."),
      }),
      outputSchema: genericResultOutputSchema,
      annotations: {
        title: "Complete media upload",
        readOnlyHint: false,
        openWorldHint: false,
        destructiveHint: false,
      },
      _meta: {
        ui: {
          visibility: ["app"],
        },
        "openai/widgetAccessible": true,
        "openai/toolInvocation/invoking": "Completing media upload…",
        "openai/toolInvocation/invoked": "Media upload completed",
      },
    },
    safe(async ({ uploadId }) =>
      client.request("POST", `/uploadposts/media-uploads/${uploadId}/complete`)
    )
  );

  const getTool = server.registerTool(
    "get_media_upload",
    {
      title: "Get media upload",
      description:
        "Internal/app staging helper. Get status for a short-lived MCP media upload. Optionally returns a fresh temporary media_url for an already-uploaded staging object.",
      inputSchema: z.object({
        uploadId: z.string(),
        includeUrl: z.boolean().optional(),
      }),
      outputSchema: genericResultOutputSchema,
      annotations: {
        title: "Get media upload",
        readOnlyHint: true,
        openWorldHint: false,
        destructiveHint: false,
      },
      _meta: {
        ui: {
          visibility: ["app"],
        },
        "openai/widgetAccessible": true,
      },
    },
    safe(async ({ uploadId, includeUrl }) =>
      client.request("GET", `/uploadposts/media-uploads/${uploadId}`, {
        query: includeUrl ? { include_url: "true" } : undefined,
      })
    )
  );

  server.registerTool(
    "list_media_uploads",
    {
      title: "List staged media",
      description: LIST_DESCRIPTION,
      inputSchema: z.object({
        mediaType: MediaTypeWithSubtitle.optional().describe("Only this kind of media. Omit for every kind."),
        limit: numeric(z.number().int().min(1).max(50)).optional().describe("How many to return, newest first (default 20, at most 50)."),
      }),
      outputSchema: genericResultOutputSchema,
      annotations: {
        title: "List staged media",
        readOnlyHint: true,
        openWorldHint: false,
        destructiveHint: false,
      },
      _meta: {
        ui: {
          visibility: ["model", "app"],
        },
        "openai/widgetAccessible": true,
        "openai/toolInvocation/invoking": "Looking for your staged media…",
        "openai/toolInvocation/invoked": "Staged media found",
      },
    },
    safe(async ({ mediaType, limit }) => {
      const query: Record<string, unknown> = { include_url: "true" };
      if (mediaType) query.media_type = mediaType;
      if (limit) query.limit = limit;
      const res = await client.request<StagedListResponse>("GET", "/uploadposts/media-uploads", { query });
      return withLatestBatch(res);
    })
  );

  const deleteTool = server.registerTool(
    "delete_media_upload",
    {
      title: "Delete media upload",
      description:
        "Internal/app staging helper. Delete a short-lived MCP staging media upload from R2. This does not delete scheduler durable copies created later by upload_video.",
      inputSchema: z.object({
        uploadId: z.string(),
      }),
      outputSchema: genericResultOutputSchema,
      annotations: {
        title: "Delete media upload",
        readOnlyHint: false,
        openWorldHint: false,
        destructiveHint: true,
      },
      _meta: {
        ui: {
          visibility: ["app"],
        },
        "openai/widgetAccessible": true,
        "openai/toolInvocation/invoking": "Deleting media upload…",
        "openai/toolInvocation/invoked": "Media upload deleted",
      },
    },
    safe(async ({ uploadId }) =>
      client.request("DELETE", `/uploadposts/media-uploads/${uploadId}`)
    )
  );

  const modelVisible = (meta: Record<string, unknown> | undefined): Record<string, unknown> => ({
    ...(meta ?? {}),
    ui: { ...((meta?.ui as Record<string, unknown> | undefined) ?? {}), visibility: ["model", "app"] },
  });

  return {
    applyClientProfile(ctx) {
      if (ctx.profile?.kind === "chatgpt") {
        // ChatGPT keeps the Studio-oriented texts; the subtitle media type is offered to every client.
        createTool.update({
          paramsSchema: z.object(createShape(MediaTypeWithSubtitle.default("video").describe(MEDIA_TYPE_DESCRIPTION_OTHER))),
        });
        return;
      }
      createTool.update({
        description: showsMcpAppsViews(ctx) ? CREATE_DESCRIPTION_COMPOSER : CREATE_DESCRIPTION_OTHER,
        paramsSchema: z.object(createShape(MediaTypeWithSubtitle.default("video").describe(MEDIA_TYPE_DESCRIPTION_OTHER))),
        _meta: modelVisible(createTool._meta),
      });
      completeTool.update({ description: COMPLETE_DESCRIPTION_OTHER, _meta: modelVisible(completeTool._meta) });
      getTool.update({ _meta: modelVisible(getTool._meta) });
      // Only the Studio widget deletes its own staging uploads; staged media expires after 24 h anyway.
      deleteTool.disable();
    },
  };
}
