import type { UploadPostMcpClient } from "./client.js";

/**
 * Split tests of the texts and links this server answers with. The API says
 * which ones are live, and the arm comes from the account, so one person always
 * gets the same version. No answer, no live test or no account: undefined, and
 * the caller keeps its normal behaviour.
 */
export type Arm = "a" | "b";

/** Which page the connection link of list_users opens: the dashboard (a) or the one-click page (b). */
export const CONNECT_LINK_TEST = "up-chatgpt-connect-link";

const LIVE_TTL_MS = 60_000;
const TIMEOUT_MS = 2_000;
const live = new Map<string, { until: number; ids: Promise<string[]> }>();

function withTimeout<T>(work: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("timeout")), TIMEOUT_MS);
  });
  return Promise.race([work, limit]).finally(() => clearTimeout(timer));
}

function liveTests(client: UploadPostMcpClient): Promise<string[]> {
  const known = live.get(client.baseUrl);
  if (known && known.until > Date.now()) return known.ids;
  const ids = withTimeout(client.request<{ live?: unknown }>("GET", "/uploadposts/experiments/active"))
    .then((answer) => (Array.isArray(answer?.live) ? answer.live.map(String) : []))
    .catch(() => []);
  live.set(client.baseUrl, { until: Date.now() + LIVE_TTL_MS, ids });
  return ids;
}

/** Forget what is live (checks only). */
export function forgetLiveTests(): void {
  live.clear();
}

/** 32-bit FNV-1a plus the murmur3 finalizer: the split the dashboard uses. */
function hash(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193) >>> 0;
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b) >>> 0;
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35) >>> 0;
  h ^= h >>> 16;
  return h >>> 0;
}

export function armOf(testId: string, account: string): Arm {
  return hash(`${testId}:${account.trim().toLowerCase()}`) % 2 === 0 ? "a" : "b";
}

/** The arm of the account behind this client, or undefined when the test is not live. */
export async function accountArm(client: UploadPostMcpClient, testId: string): Promise<Arm | undefined> {
  if (!(await liveTests(client)).includes(testId)) return undefined;
  const me = await withTimeout(client.request<{ email?: unknown }>("GET", "/uploadposts/me")).catch(() => undefined);
  return typeof me?.email === "string" && me.email ? armOf(testId, me.email) : undefined;
}
