import { z } from "zod";
import { INSTAGRAM_LIKES_HELP, likeInstagram } from "./instagram_likes.js";
import type { McpServer, RegisteredTool } from "@modelcontextprotocol/server";
import type { UploadPostMcpClient } from "../client.js";
import { compact } from "../client.js";
import { genericResultOutputSchema, numeric, requiresTiktokCapability, safe, withOthersTextNote } from "../schemas.js";

/** reply_to_comment sends a DM; models reach for it to answer in public. */
export const PRIVATE_REPLY_NOTE =
  "Note: reply_to_comment sends a private DM to the commenter (Instagram allows a limited number of these). To reply publicly under the comment, use public_reply_to_comment instead; do not retry this call as is.";

/**
 * An empty comment list is a final answer, not a reason to re-read the post
 * in a loop: say so, and point to the webhook for watching new comments.
 */
export function withNoCommentsNextStep(result: unknown): unknown {
  if (!result || typeof result !== "object" || Array.isArray(result)) return result;
  const r = result as Record<string, unknown>;
  if (!Array.isArray(r.comments) || r.comments.length > 0 || r.next_step) return result;
  return {
    ...r,
    next_step:
      "This post has no comments right now. Tell the user; do not read the same post again soon (reads are cached for up to a minute and comments rarely arrive that fast). To be told about new comments, subscribe to the `comment_received` webhook event (create_webhook_subscription) instead of polling.",
  };
}

export function registerCommentTools(server: McpServer, client: UploadPostMcpClient): { commentAction: RegisteredTool } {
  server.registerTool(
    "get_post_comments",
    {
      title: "Get post comments",
      description:
        "List comments on a post. One endpoint for every network, chosen with `platform`. Identify the post by either `postId` or `postUrl` (YouTube: postId=videoId; LinkedIn: postId=the post urn; TikTok: postId=the video id, `postUrl` is not accepted). Add `commentId` to get the REPLIES hanging off that one comment instead of the post's top-level comments — replies are the same question with one more parameter, not another tool. Replies can be listed on TikTok, Threads, YouTube, Instagram, Facebook and LinkedIn (company Page posts only: a personal-profile post returns 403 `linkedin_personal_not_supported`), so you can check whether a comment already has an answer before replying; on X and Bluesky `commentId` returns 400 `platform_not_supported`. `postId` or `postUrl` is still required with `commentId` (on Facebook it picks the Page). A comment with no replies returns an empty list; a malformed id returns 400 `invalid_comment_id`, an unknown one 404 `comment_not_found` (LinkedIn: 404 `linkedin_comment_not_found`, pass the full `comment_urn` instead). Reads are cached for up to 60 seconds (up to 2 minutes on X); a comment created or deleted through Upload-Post by the same account shows up on the next read. TikTok: " +
        requiresTiktokCapability("comments", true),
      inputSchema: z.object({
        user: z.string().describe("Upload-Post profile name."),
        platform: z
          .enum(["instagram", "facebook", "youtube", "linkedin", "tiktok", "x", "threads", "bluesky"])
          .default("instagram")
          .describe("Social platform. One of instagram, facebook, youtube, linkedin, tiktok, x, threads, bluesky."),
        postId: z
          .string()
          .optional()
          .describe("Platform media/post ID. YouTube: the videoId. LinkedIn: the post urn. TikTok: the video id (required — TikTok has no URL lookup)."),
        postUrl: z.string().optional().describe("Public URL of the post."),
        commentId: z
          .string()
          .optional()
          .describe("Return the replies under this comment instead of the post's top-level comments. TikTok, Threads, YouTube, Instagram, Facebook and LinkedIn (Page posts). LinkedIn: preferably the comment's full `comment_urn` (urn:li:comment:(...)); a bare numeric id is looked up among the post's first 250 comments. Sent as `comment_id`."),
        after: z
          .string()
          .optional()
          .describe("Pagination cursor returned by a previous call (`next_cursor`). For LinkedIn replies it is a numeric offset."),
        limit: numeric(z.number().int().min(1).max(50))
          .optional()
          .describe("Comments to return (1-50; that ceiling is both Meta's and TikTok's)."),
      }),
      outputSchema: genericResultOutputSchema,
      annotations: {
        title: "Get post comments",
        readOnlyHint: true,
        openWorldHint: true,
        destructiveHint: false,
      },
    },
    safe(async (args) => {
      const a = args as {
        user: string;
        platform?: string;
        postId?: string;
        postUrl?: string;
        commentId?: string;
        after?: string;
        limit?: number;
      };
      // The API reads snake_case query params and requires `platform`; the
      // tool surface stays camelCase, so map explicitly here.
      const answer = await client.request("GET", "/uploadposts/comments", {
        query: compact({
          platform: a.platform ?? "instagram",
          user: a.user,
          post_id: a.postId,
          post_url: a.postUrl,
          comment_id: a.commentId,
          after: a.after,
          limit: a.limit,
        }),
      });
      return withNoCommentsNextStep(withOthersTextNote(answer));
    })
  );

  server.registerTool(
    "reply_to_comment",
    {
      title: "Private reply (DM) to commenter",
      description:
        "Send a private DM to the author of an Instagram comment (within Instagram's 7-day reply window).",
      inputSchema: z.object({
        user: z.string(),
        commentId: z.string(),
        message: z.string(),
        platform: z
          .string()
          .default("instagram")
          .describe("Social platform. Only 'instagram' is currently supported."),
        buttons: z
          .array(z.object({ title: z.string(), url: z.string().url() }))
          .max(3)
          .optional()
          .describe(
            "Up to 3 web_url buttons rendered in the DM. Each item is { title, url }."
          ),
      }),
      outputSchema: genericResultOutputSchema,
      annotations: {
        title: "Private reply (DM) to commenter",
        readOnlyHint: false,
        openWorldHint: true,
        destructiveHint: true,
      },
    },
    safe(async (args) => {
      const a = args as {
        user: string;
        commentId: string;
        message: string;
        platform?: string;
        buttons?: Array<{ title: string; url: string }>;
      };
      try {
        return await client.request("POST", "/uploadposts/comments/reply", {
          body: compact({
            platform: a.platform ?? "instagram",
            user: a.user,
            comment_id: a.commentId,
            message: a.message,
            buttons: a.buttons,
          }),
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        throw new Error(`${message}\n\n${PRIVATE_REPLY_NOTE}`);
      }
    })
  );

  server.registerTool(
    "public_reply_to_comment",
    {
      title: "Public reply to comment",
      description: "Post a public reply visible under the original Instagram comment. Error code 10 means the account was connected without the comments permission: ask the user to reconnect Instagram, do not retry.",
      inputSchema: z.object({
        user: z.string(),
        commentId: z.string(),
        message: z.string(),
        platform: z
          .string()
          .default("instagram")
          .describe("Social platform. Only 'instagram' is currently supported."),
      }),
      outputSchema: genericResultOutputSchema,
      annotations: {
        title: "Public reply to comment",
        readOnlyHint: false,
        openWorldHint: true,
        destructiveHint: true,
      },
    },
    safe(async (args) => {
      const a = args as {
        user: string;
        commentId: string;
        message: string;
        platform?: string;
      };
      return client.request("POST", "/uploadposts/comments/public-reply", {
        body: compact({
          platform: a.platform ?? "instagram",
          user: a.user,
          comment_id: a.commentId,
          message: a.message,
        }),
      });
    })
  );

  server.registerTool(
    "create_comment",
    {
      title: "Create a comment or reply",
      description:
        "Post a top-level comment or a reply on a post. Provide exactly ONE of `commentId` (reply to a comment), `postId`, or `postUrl` (top-level). LinkedIn: postId=the post urn; the comment is made as whoever published the post (the member on a personal post, the Page on a Page post) unless `linkedinPageId` says otherwise. Instagram requires `commentId` (replies only). TikTok always needs `postId` (the video id); add `commentId` on top of it to reply inside that thread. X: links are removed from the message unless the account is allowed links on X (the response then lists it in `warnings`), and a message that was only links is refused with 400 `x_links_not_allowed`. Replies on X share a daily limit per X account with post edits and reposts made through Upload-Post (20 a day on the free plan, 200 on paid plans, reset at 00:00 UTC); past it the call returns 429 `x_daily_write_limit` with `retry_after` in seconds. TikTok: " +
        requiresTiktokCapability("comments", true),
      inputSchema: z.object({
        user: z.string().describe("Upload-Post profile name."),
        message: z.string().min(1).describe("Comment text to post."),
        platform: z
          .enum(["instagram", "facebook", "youtube", "linkedin", "tiktok", "x", "threads", "bluesky"])
          .default("instagram")
          .describe("Social platform. One of instagram, facebook, youtube, linkedin, tiktok, x, threads, bluesky."),
        commentId: z
          .string()
          .optional()
          .describe("Reply to this comment. Required by Instagram. TikTok: pass it together with postId to reply inside a thread."),
        postId: z
          .string()
          .optional()
          .describe("Top-level comment on this post ID. LinkedIn: the post urn. TikTok: the video id, always required."),
        postUrl: z.string().optional().describe("Top-level comment on this post URL."),
        linkedinPageId: z
          .string()
          .optional()
          .describe("LinkedIn only: who the comment is made as. `personal` = the member's own profile; a numeric organization id (from get_linkedin_pages) = that company Page. Leave it out to comment as the author of the post. A Page pinned to the profile wins over a page id sent here, but not over `personal`. Sent as `target_linkedin_page_id`."),
      }),
      outputSchema: genericResultOutputSchema,
      annotations: {
        title: "Create a comment or reply",
        readOnlyHint: false,
        openWorldHint: true,
        destructiveHint: true,
      },
    },
    safe(async (args) => {
      const a = args as {
        user: string;
        message: string;
        platform?: string;
        commentId?: string;
        postId?: string;
        postUrl?: string;
        linkedinPageId?: string;
        imageUrl?: string;
      };
      return client.request("POST", "/uploadposts/comments/create", {
        body: compact({
          platform: a.platform ?? "instagram",
          user: a.user,
          message: a.message,
          comment_id: a.commentId,
          post_id: a.postId,
          post_url: a.postUrl,
          target_linkedin_page_id: a.linkedinPageId,
          // TikTok image comments: offered outside ChatGPT only (extensions.ts).
          image_url: a.imageUrl,
        }),
      });
    })
  );

  server.registerTool(
    "delete_comment",
    {
      title: "Delete a comment",
      description:
        "Delete a comment by `commentId`. LinkedIn also requires `postId` (the post urn); TikTok needs only the `commentId`. TikTok: " +
        requiresTiktokCapability("comments", true),
      inputSchema: z.object({
        user: z.string().describe("Upload-Post profile name."),
        commentId: z.string().describe("ID of the comment to delete."),
        platform: z
          .enum(["instagram", "facebook", "youtube", "linkedin", "tiktok", "x", "bluesky"])
          .default("instagram")
          .describe("Social platform. One of instagram, facebook, youtube, linkedin, tiktok, x, bluesky (Threads cannot delete comments)."),
        postId: z
          .string()
          .optional()
          .describe("LinkedIn only: the post urn the comment belongs to."),
      }),
      outputSchema: genericResultOutputSchema,
      annotations: {
        title: "Delete a comment",
        readOnlyHint: false,
        openWorldHint: true,
        destructiveHint: true,
      },
    },
    safe(async (args) => {
      const a = args as {
        user: string;
        commentId: string;
        platform?: string;
        postId?: string;
      };
      return client.request("DELETE", "/uploadposts/comments/delete", {
        body: compact({
          platform: a.platform ?? "instagram",
          user: a.user,
          comment_id: a.commentId,
          post_id: a.postId,
        }),
      });
    })
  );

  const commentAction = server.registerTool(
    "comment_action",
    {
      title: "Hide, like or pin a comment",
      description:
        "Moderate or react to a comment on one of the profile's own posts. One endpoint for every network, chosen with `platform`; each network supports its own verbs and answers 400 `platform_not_supported` / invalid action otherwise. TikTok: hide/unhide (postId), like/unlike (no postId), pin/unpin (postId). Facebook: hide/unhide, like/unlike, edit (needs `message`). Instagram: hide/unhide a comment, or enable_comments/disable_comments on a post (postId, no commentId). YouTube: hide/unhide/hold (postId; `banAuthor` only with hide). Threads: hide/unhide, approve/ignore. X: like/unlike (an account connected before likes were available has to reconnect X once to grant the like permission). Bluesky: hide/unhide, like/unlike. Most actions have an inverse; `edit` does not keep the previous text and `banAuthor` bans the commenter from the YouTube channel, so both need the user's approval of the exact change. Deleting a comment is a different tool: delete_comment. TikTok: " +
        requiresTiktokCapability("comments", true),
      inputSchema: z.object({
        user: z.string().describe("Upload-Post profile name."),
        platform: z
          .enum(["tiktok", "facebook", "instagram", "youtube", "threads", "x", "bluesky"])
          .describe("Social platform the comment lives on."),
        commentId: z
          .string()
          .optional()
          .describe("Comment to act on (from get_post_comments). Sent as `comment_id`. Required except Instagram enable_comments/disable_comments."),
        action: z
          .enum(["hide", "unhide", "like", "unlike", "pin", "unpin", "edit", "hold", "approve", "ignore", "enable_comments", "disable_comments"])
          .describe("What to do. Lowercase; each value already carries its direction, so there is no separate 'undo' flag. Which values a platform accepts is listed in the tool description."),
        postId: z
          .string()
          .optional()
          .describe("Post the comment belongs to (TikTok: the video id). Required for TikTok hide/unhide and pin/unpin, YouTube moderation and Instagram enable_comments/disable_comments; not used by like/unlike."),
        message: z
          .string()
          .optional()
          .describe("Facebook `edit` only: the new comment text."),
        banAuthor: z
          .boolean()
          .optional()
          .describe("YouTube `hide` only: also ban the comment's author from the channel."),
      }),
      outputSchema: genericResultOutputSchema,
      annotations: {
        title: "Hide, like or pin a comment",
        readOnlyHint: false,
        openWorldHint: true,
        // Toggles have inverses, but a hidden or unpinned comment changes what the public sees and the review treats it as hard to reverse.
        destructiveHint: true,
      },
    },
    safe(async (args) => runCommentAction(client, args as CommentActionArgs))
  );

  registerCommentOperationTools(server, client);
  return { commentAction };
}

type CommentActionArgs = {
  user: string;
  platform: string;
  commentId?: string;
  action: string;
  postId?: string;
  message?: string;
  banAuthor?: boolean;
};

/**
 * POST /uploadposts/comments/action. Shared by comment_action and the
 * one-operation tools below, so every entry point validates and sends the same.
 */
async function runCommentAction(client: UploadPostMcpClient, a: CommentActionArgs): Promise<unknown> {
  const postToggle = a.action === "enable_comments" || a.action === "disable_comments";
  if (!postToggle && !a.commentId) {
    throw new Error(`commentId is required to ${a.action} a comment.`);
  }
  const needsPost =
    postToggle ||
    a.platform === "youtube" ||
    (a.platform === "tiktok" && a.action !== "like" && a.action !== "unlike");
  if (needsPost && !a.postId) {
    throw new Error(`postId (the post the comment belongs to) is required to ${a.action} on ${a.platform}.`);
  }
  if (a.action === "edit" && !a.message) {
    throw new Error("message (the new text) is required to edit a comment.");
  }
  return client.request("POST", "/uploadposts/comments/action", {
    body: compact({
      platform: a.platform,
      user: a.user,
      comment_id: a.commentId,
      action: a.action,
      // like/unlike take the comment alone, so don't send the post.
      post_id: a.action === "like" || a.action === "unlike" ? undefined : a.postId,
      message: a.message,
      ban_author: a.banAuthor,
    }),
  });
}


const userField = z.string().describe("Upload-Post profile name.");
const commentIdField = z.string().describe("Comment to act on (from get_post_comments).");

/**
 * One tool per comment operation, each with its own schema and annotations.
 * comment_action stays registered alongside them for clients that already call it,
 * except ChatGPT, whose review rejects multi-action tools (see server.ts).
 */
function registerCommentOperationTools(server: McpServer, client: UploadPostMcpClient): void {
  server.registerTool(
    "hide_comment",
    {
      title: "Hide or unhide a comment",
      description:
        "Hide a comment on one of the profile's own posts so the public no longer sees it, or show it again with `hidden: false`. Works on TikTok, Facebook, Instagram, YouTube and Threads. TikTok and YouTube need the `postId` the comment belongs to. To delete a comment use delete_comment. TikTok: " +
        requiresTiktokCapability("comments", true),
      inputSchema: z.object({
        user: userField,
        platform: z
          .enum(["tiktok", "facebook", "instagram", "youtube", "threads"])
          .describe("Social platform the comment lives on."),
        commentId: commentIdField,
        postId: z
          .string()
          .optional()
          .describe("Post the comment belongs to (TikTok: the video id; YouTube: the videoId). Required on TikTok and YouTube."),
        hidden: z
          .boolean()
          .default(true)
          .describe("true hides the comment (default); false makes a hidden comment visible again."),
        banAuthor: z
          .boolean()
          .optional()
          .describe("YouTube only, when hiding: also ban the comment's author from the channel."),
      }),
      outputSchema: genericResultOutputSchema,
      annotations: {
        title: "Hide or unhide a comment",
        readOnlyHint: false,
        openWorldHint: true,
        destructiveHint: true,
      },
    },
    safe(async (args) => {
      const a = args as { user: string; platform: string; commentId: string; postId?: string; hidden?: boolean; banAuthor?: boolean };
      return runCommentAction(client, {
        user: a.user,
        platform: a.platform,
        commentId: a.commentId,
        postId: a.postId,
        action: a.hidden === false ? "unhide" : "hide",
        banAuthor: a.hidden === false ? undefined : a.banAuthor,
      });
    })
  );

  server.registerTool(
    "like_comment",
    {
      title: "Like or unlike a comment",
      description:
        "Like a comment as the profile's account, or remove that like with `liked: false`. Works on TikTok, Facebook and Instagram. " +
        INSTAGRAM_LIKES_HELP +
        " To like the post itself use post_action. TikTok: " +
        requiresTiktokCapability("comments", true),
      inputSchema: z.object({
        user: userField,
        platform: z.enum(["tiktok", "facebook", "instagram"]).describe("Social platform the comment lives on."),
        commentId: commentIdField,
        liked: z
          .boolean()
          .default(true)
          .describe("true likes the comment (default); false removes the like."),
      }),
      outputSchema: genericResultOutputSchema,
      annotations: {
        title: "Like or unlike a comment",
        readOnlyHint: false,
        openWorldHint: true,
        destructiveHint: false,
      },
    },
    safe(async (args) => {
      const a = args as { user: string; platform: string; commentId: string; liked?: boolean };
      if (a.platform === "instagram") return likeInstagram(client, a.user, { comment_id: a.commentId }, a.liked !== false);
      return runCommentAction(client, {
        user: a.user,
        platform: a.platform,
        commentId: a.commentId,
        action: a.liked === false ? "unlike" : "like",
      });
    })
  );

  server.registerTool(
    "pin_comment",
    {
      title: "Pin or unpin a TikTok comment",
      description:
        "Pin a comment to the top of one of the profile's own TikTok videos, or unpin it with `pinned: false`. TikTok only. TikTok: " +
        requiresTiktokCapability("comments", true),
      inputSchema: z.object({
        user: userField,
        commentId: commentIdField,
        postId: z.string().describe("TikTok video id the comment belongs to."),
        pinned: z
          .boolean()
          .default(true)
          .describe("true pins the comment (default); false unpins it."),
      }),
      outputSchema: genericResultOutputSchema,
      annotations: {
        title: "Pin or unpin a TikTok comment",
        readOnlyHint: false,
        openWorldHint: true,
        destructiveHint: true,
      },
    },
    safe(async (args) => {
      const a = args as { user: string; commentId: string; postId: string; pinned?: boolean };
      return runCommentAction(client, {
        user: a.user,
        platform: "tiktok",
        commentId: a.commentId,
        postId: a.postId,
        action: a.pinned === false ? "unpin" : "pin",
      });
    })
  );

  server.registerTool(
    "edit_comment",
    {
      title: "Edit a Facebook comment",
      description:
        "Replace the text of a comment the Page itself wrote on Facebook. Facebook only. The previous text is not kept.",
      inputSchema: z.object({
        user: userField,
        commentId: commentIdField,
        message: z.string().min(1).describe("The new comment text."),
      }),
      outputSchema: genericResultOutputSchema,
      annotations: {
        title: "Edit a Facebook comment",
        readOnlyHint: false,
        openWorldHint: true,
        destructiveHint: true,
      },
    },
    safe(async (args) => {
      const a = args as { user: string; commentId: string; message: string };
      return runCommentAction(client, {
        user: a.user,
        platform: "facebook",
        commentId: a.commentId,
        action: "edit",
        message: a.message,
      });
    })
  );

  server.registerTool(
    "hold_comment",
    {
      title: "Hold a YouTube comment for review",
      description:
        "Move a comment on one of the channel's YouTube videos to \"Held for review\", taking it off the public video until it is approved. YouTube only. To publish it again use hide_comment with `hidden: false`.",
      inputSchema: z.object({
        user: userField,
        commentId: commentIdField,
        postId: z.string().describe("YouTube videoId the comment belongs to."),
      }),
      outputSchema: genericResultOutputSchema,
      annotations: {
        title: "Hold a YouTube comment for review",
        readOnlyHint: false,
        openWorldHint: true,
        destructiveHint: true,
      },
    },
    safe(async (args) => {
      const a = args as { user: string; commentId: string; postId: string };
      return runCommentAction(client, {
        user: a.user,
        platform: "youtube",
        commentId: a.commentId,
        postId: a.postId,
        action: "hold",
      });
    })
  );

  server.registerTool(
    "approve_comment",
    {
      title: "Approve a pending Threads reply",
      description:
        "Approve a reply waiting for approval on one of the profile's Threads posts, so it shows publicly. Threads only; to leave it unpublished use ignore_comment.",
      inputSchema: z.object({
        user: userField,
        commentId: z.string().describe("Pending reply to approve (from get_post_comments)."),
      }),
      outputSchema: genericResultOutputSchema,
      annotations: {
        title: "Approve a pending Threads reply",
        readOnlyHint: false,
        openWorldHint: true,
        destructiveHint: false,
      },
    },
    safe(async (args) => {
      const a = args as { user: string; commentId: string };
      return runCommentAction(client, {
        user: a.user,
        platform: "threads",
        commentId: a.commentId,
        action: "approve",
      });
    })
  );

  server.registerTool(
    "ignore_comment",
    {
      title: "Ignore a pending Threads reply",
      description:
        "Ignore a reply waiting for approval on one of the profile's Threads posts, so it stays unpublished. Threads only; to publish it use approve_comment.",
      inputSchema: z.object({
        user: userField,
        commentId: z.string().describe("Pending reply to ignore (from get_post_comments)."),
      }),
      outputSchema: genericResultOutputSchema,
      annotations: {
        title: "Ignore a pending Threads reply",
        readOnlyHint: false,
        openWorldHint: true,
        destructiveHint: true,
      },
    },
    safe(async (args) => {
      const a = args as { user: string; commentId: string };
      return runCommentAction(client, {
        user: a.user,
        platform: "threads",
        commentId: a.commentId,
        action: "ignore",
      });
    })
  );

  server.registerTool(
    "set_post_comments",
    {
      title: "Turn comments on or off for an Instagram post",
      description:
        "Turn commenting off on one of the profile's own Instagram posts, or back on with `enabled: true`. Existing comments are kept either way. Instagram only.",
      inputSchema: z.object({
        user: userField,
        postId: z.string().describe("Instagram media id of the post."),
        enabled: z.boolean().describe("false turns comments off; true turns them back on."),
      }),
      outputSchema: genericResultOutputSchema,
      annotations: {
        title: "Turn comments on or off for an Instagram post",
        readOnlyHint: false,
        openWorldHint: true,
        destructiveHint: true,
      },
    },
    safe(async (args) => {
      const a = args as { user: string; postId: string; enabled: boolean };
      return runCommentAction(client, {
        user: a.user,
        platform: "instagram",
        postId: a.postId,
        action: a.enabled ? "enable_comments" : "disable_comments",
      });
    })
  );
}
