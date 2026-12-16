#!/usr/bin/env node
/**
 * Generates src/tools/tiktok_ads_routes.ts: the TikTok Ads routes of every area
 * (reporting, measurement, smart_plus, ...) as actions of tiktok_ads_read and
 * manage_tiktok_ads.
 *
 *   node scripts/gen-tiktok-ads-routes.mjs <dir with one <area>.json OpenAPI fragment per area>
 *
 * Action names are `<area>_<verb>_<object>`, from each operationId
 * (`listTiktokAdsCatalogFeeds` in area catalogs -> `catalogs_list_feeds`). GET
 * routes and POST routes that only read (verbs get, list, search, estimate,
 * suggest, recommend, preview, check) go to the read tool; the rest to manage.
 * Routes that only take a multipart file, or answer only a binary file, are left
 * out: an MCP tool sends and reads JSON (their JSON variants by URL / file_id stay).
 */
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, basename, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const dir = process.argv[2];
if (!dir) {
  console.error("usage: node scripts/gen-tiktok-ads-routes.mjs <fragments dir>");
  process.exit(2);
}
const AREAS = ["reporting", "measurement", "smart_plus", "ads_extras", "audiences", "catalogs", "commerce", "creative", "account", "business_center", "engagement"];
const PREFIX = "/uploadposts/ads/tiktok";
const READ_VERBS = new Set(["get", "list", "search", "estimate", "suggest", "recommend", "preview", "check", "download"]);
/** Leading object words dropped because the area already says them. */
const AREA_WORDS = {
  account: [["account"]],
  audiences: [["audiences"], ["audience"]],
  catalogs: [["catalogs"], ["catalog"]],
  business_center: [["business", "center"]],
  smart_plus: [["smart", "plus"]],
};
/** Keys Upload-Post reads itself (account choice, confirmation, retries). */
const UP_KEYS = new Set(["advertiser_id", "profile_username", "confirm", "idempotency_key"]);
const BINARY = /^(application\/(pdf|zip|octet-stream|vnd\.)|image\/)/;
const TEXT_DOWNLOAD = /^text\//;

function words(id) {
  return id.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2").toLowerCase().split(" ");
}

function actionName(area, operationId) {
  const w = words(operationId);
  const verb = w[0];
  let obj = w.slice(1);
  if (obj[0] === "tiktok" && obj[1] === "ads") obj = obj.slice(2);
  for (const lead of AREA_WORDS[area] ?? []) {
    if (lead.every((x, i) => obj[i] === x)) {
      obj = obj.slice(lead.length);
      break;
    }
  }
  return [area, verb, ...obj].join("_");
}

function strip(text) {
  return String(text ?? "")
    .replace(/\*\*Not generally available yet\.\*\*[^\n]*\n*/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

const routes = [];
const names = new Set();
for (const file of readdirSync(dir).filter((f) => f.endsWith(".json")).sort()) {
  const area = basename(file, ".json");
  if (!AREAS.includes(area)) continue;
  const spec = JSON.parse(readFileSync(join(dir, file), "utf8"));
  for (const [rawPath, ops] of Object.entries(spec.paths ?? {})) {
    for (const [m, op] of Object.entries(ops)) {
      if (!op || typeof op !== "object" || !op.operationId) continue;
      const method = m.toUpperCase();
      const path = rawPath.replace(/^\/api/, "");
      if (!path.startsWith(PREFIX)) throw new Error(`unexpected path ${rawPath}`);
      const reqTypes = Object.keys(op.requestBody?.content ?? {});
      if (reqTypes.length && !reqTypes.includes("application/json")) continue; // multipart only
      const respTypes = new Set();
      for (const r of Object.values(op.responses ?? {})) for (const t of Object.keys(r.content ?? {})) respTypes.add(t);
      const okTypes = [...respTypes].filter((t) => t !== "application/json");
      if (method === "GET" && okTypes.length && okTypes.every((t) => BINARY.test(t)) && !/download_url/.test(op.description ?? "")) continue;
      const desc = strip(op.description);
      const name = actionName(area, op.operationId);
      if (names.has(name)) throw new Error(`duplicate action ${name}`);
      names.add(name);
      const verb = words(op.operationId)[0];
      const params = [];
      const required = [];
      for (const p of op.parameters ?? []) {
        if (!p.name || p.in === "header" || UP_KEYS.has(p.name)) continue;
        params.push(p.name);
        if (p.required) required.push(p.name);
      }
      const body = op.requestBody?.content?.["application/json"]?.schema;
      const props = body?.properties ?? {};
      for (const [k, v] of Object.entries(props)) {
        // The body's advertiser_id is TikTok's own field (a target) unless it only picks the account.
        if (UP_KEYS.has(k) && !(k === "advertiser_id" && !/^Connected TikTok ad account/.test(v?.description ?? ""))) continue;
        if (!params.includes(k)) params.push(k);
      }
      for (const k of body?.required ?? []) if (!UP_KEYS.has(k) && !required.includes(k)) required.push(k);
      const endpoint = (desc.match(/`((?:GET|POST) )?(\/[a-z0-9_]+(?:\/[a-z0-9_]+)*\/)`/) ?? [])[2];
      const doc = (desc.match(/https:\/\/business-api\.tiktok\.com\/portal\/docs\?id=\d+/) ?? [])[0];
      const flags = {};
      if (/confirm: true/.test(desc)) flags.confirm = true;
      if (/spend_ops_disabled/.test(desc)) flags.money = true;
      if (["create", "copy"].includes(verb) && /DISABLE|paused/.test(desc)) flags.paused = true;
      if ([...respTypes].some((t) => BINARY.test(t))) flags.binary = true;
      else if (TEXT_DOWNLOAD.test([...respTypes].find((t) => t !== "application/json") ?? "")) flags.file = true;
      const kind = method === "GET" || (method === "POST" && READ_VERBS.has(verb) && !flags.confirm && !flags.money) ? "read" : "write";
      routes.push({ name, kind, area, method, path: path.slice(PREFIX.length), summary: op.summary ?? "", endpoint, required, params, flags, doc });
    }
  }
}

routes.sort((a, b) => a.name.localeCompare(b.name));
const q = (s) => JSON.stringify(s);
const lines = routes.map((r) => {
  const parts = [`k: ${q(r.kind === "read" ? "r" : "w")}`, `a: ${q(r.area)}`, `m: ${q(r.method)}`, `p: ${q(r.path)}`, `s: ${q(r.summary)}`];
  if (r.endpoint) parts.push(`e: ${q(r.endpoint)}`);
  if (r.required.length) parts.push(`req: ${q(r.required)}`);
  const optional = r.params.filter((p) => !r.required.includes(p));
  if (optional.length) parts.push(`opt: ${q(optional)}`);
  const f = Object.keys(r.flags);
  if (f.length) parts.push(`f: ${q(f.join(","))}`);
  if (r.doc) parts.push(`d: ${q(r.doc.replace(/^.*id=/, ""))}`);
  return `  ${r.name}: { ${parts.join(", ")} },`;
});
const out = `// Generated by scripts/gen-tiktok-ads-routes.mjs from the API's TikTok Ads OpenAPI
// fragments. Do not edit by hand: regenerate.
//
// One entry per action: k r (tiktok_ads_read) | w (manage_tiktok_ads); a area;
// m, p method and path under /uploadposts/ads/tiktok; s summary; e TikTok's
// Marketing API endpoint; req / opt the API's parameter names (path, query or
// JSON body); f flags: confirm (needs confirm: true), money (moves or commits
// money), paused (created paused unless a status is sent), file (answers a CSV file),
// binary (answers JSON or the file itself);
// d id of TikTok's documentation page (business-api.tiktok.com/portal/docs?id=).

export interface AreaRoute {
  k: "r" | "w";
  a: string;
  m: "GET" | "POST" | "PATCH" | "PUT" | "DELETE";
  p: string;
  s: string;
  e?: string;
  req?: string[];
  opt?: string[];
  f?: string;
  d?: string;
}

export const AREA_ROUTES: Record<string, AreaRoute> = {
${lines.join("\n")}
};
`;
const target = join(dirname(fileURLToPath(import.meta.url)), "..", "src", "tools", "tiktok_ads_routes.ts");
writeFileSync(target, out);
const count = (k) => routes.filter((r) => r.kind === k).length;
console.log(`${routes.length} actions (${count("read")} read, ${count("write")} write) -> ${target}`);
