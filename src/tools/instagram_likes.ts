import type { UploadPostMcpClient } from "../client.js";

/** Likes given as the profile's Instagram account: post_action (posts) and like_comment (comments). */

export const INSTAGRAM_LIKES_HELP =
  "Instagram likes need the newer Instagram connection: an account connected before it answers 400 instagram_reconnect_required with a `connect_url` (ask the user to reconnect Instagram once). " +
  "Likes per account and minute are capped (429 instagram_rate_limited: wait, do not retry in a loop); 502 instagram_write_outcome_unknown means Instagram did not answer: check before retrying.";

export async function likeInstagram(
  client: UploadPostMcpClient,
  user: string,
  target: { media_id: string } | { comment_id: string },
  liked: boolean
): Promise<unknown> {
  const [[field, id]] = Object.entries(target);
  if (!/^\d+$/.test(id)) throw new Error(`Instagram takes the numeric id of the ${field === "media_id" ? "post" : "comment"}.`);
  return client.request(liked ? "POST" : "DELETE", "/uploadposts/instagram/likes", { body: { profile: user, [field]: id } });
}
