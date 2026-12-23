/**
 * Two rules for every call to the API, applied in one place (client.ts) so no
 * tool has to remember them:
 *
 * - a path stays where the tool put it: an id or endpoint given as an argument
 *   cannot climb to another route ("..", "\", "#");
 * - the account's signing secret never reaches the model.
 */

/** A path segment the URL parser, or a proxy that decodes first, reads as "." or "..". */
const DOT_SEGMENT = /(?:^|[/\\])(?:\.|%2e){1,2}(?:[/\\]|$)/i;

export function assertApiPath(path: string): void {
  const route = path.split("?")[0];
  let decoded = route;
  try {
    decoded = decodeURIComponent(route);
  } catch {
    // Not valid percent-encoding: the checks on the raw text still apply.
  }
  // eslint-disable-next-line no-control-regex
  if (/[\\#\u0000-\u001f]/.test(route) || DOT_SEGMENT.test(route) || DOT_SEGMENT.test(decoded)) {
    throw new Error("Invalid identifier or endpoint: it cannot contain \"..\", \"\\\" or \"#\" path parts.");
  }
}

/**
 * The account's webhook signing secret (and a Slack webhook URL, which embeds
 * its own token) are credentials: say whether they are set, never what they are.
 */
export function redactSecrets(node: unknown, depth = 0): unknown {
  if (depth > 6 || node === null || typeof node !== "object") return node;
  if (ArrayBuffer.isView(node) || node instanceof ArrayBuffer) return node;
  if (Array.isArray(node)) return node.map((v) => redactSecrets(v, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
    if (k === "webhook_secret" || k === "slack_webhook_url") {
      out[`${k}_set`] = typeof v === "string" ? v.length > 0 : Boolean(v);
      continue;
    }
    out[k] = redactSecrets(v, depth + 1);
  }
  return out;
}
