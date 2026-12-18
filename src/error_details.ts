/**
 * Read the JSON body of an Upload-Post API error, whichever way it was thrown:
 * `apiError()` puts it in the message ("... failed (404): {...}"), the SDK
 * keeps it on `err.response`.
 */
export function errorBody(err: unknown): Record<string, unknown> | undefined {
  const e = (err ?? {}) as { response?: unknown; message?: unknown };
  if (e.response && typeof e.response === "object" && !Array.isArray(e.response)) {
    return e.response as Record<string, unknown>;
  }
  const message = typeof e.message === "string" ? e.message : typeof err === "string" ? err : "";
  const m = /failed \(\d{3}\): (\{[\s\S]*\})\s*$/.exec(message);
  if (!m) return undefined;
  try {
    const body = JSON.parse(m[1]) as unknown;
    return body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

function str(value: unknown, max = 500): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim().slice(0, max) : undefined;
}

export interface AccountHint {
  /** The Upload-Post account the request ran as, masked by the API. */
  account_email?: string;
  /** What to tell a user who sees the platform connected in the dashboard. */
  account_hint?: string;
  /** Link that connects the missing platform on this account. */
  connect_url?: string;
}

/**
 * The "which Upload-Post account answered" fields the API adds to its
 * "account not linked / profile not found" errors, or undefined when the
 * error carries none of them.
 */
export function accountHint(err: unknown): AccountHint | undefined {
  const body = errorBody(err);
  if (!body) return undefined;
  const out: AccountHint = {};
  const email = str(body.account_email, 200);
  const hint = str(body.account_hint);
  const url = str(body.connect_url, 2000) ?? str(body.reconnect_url, 2000);
  if (email) out.account_email = email;
  if (hint) out.account_hint = hint;
  if (url && /^https:\/\//i.test(url)) out.connect_url = url;
  return out.account_hint || out.account_email ? out : undefined;
}

/** The step to relay for a not-linked error that came with an account hint. */
export function accountHintStep(hint: AccountHint): string {
  const parts: string[] = [];
  if (hint.connect_url) {
    parts.push(
      `Give the user connect_url (${hint.connect_url}) to connect the account on this Upload-Post account, ask them to tell you when they are done, then try again. Do not retry before that.`
    );
  } else {
    parts.push("Ask the user to connect the account (get_connect_link gives a link), and to tell you when they are done. Do not retry before that.");
  }
  if (hint.account_hint) parts.push(hint.account_hint);
  else if (hint.account_email) parts.push(`This client is signed in to the Upload-Post account ${hint.account_email}.`);
  return parts.join(" ");
}
