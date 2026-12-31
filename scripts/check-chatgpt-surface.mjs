#!/usr/bin/env node
/**
 * ChatGPT gets the same tools, parameters and help as every other client:
 * OpenAI scans the server daily and reviews each tool on its own, so nothing
 * is held back for it. The only differences are technical:
 *   - ChatGPT gets the Studio widget (open_upload_studio, delete_media_upload)
 *     instead of the MCP Apps composer (open_composer, create_composer_session);
 *   - upload/staging tool texts point ChatGPT at the Studio;
 *   - the upload tools and send_dm take files of the conversation from ChatGPT
 *     (`openai/fileParams`), so there the URL fields are optional;
 *   - ChatGPT gets no confirmation gates (it confirms every write itself);
 *   - OpenAI's scanner refuses a tool with an operation that is not exposed on
 *     its own, so ChatGPT's bluesky_read, TikTok Ads and Pinterest Ads tools
 *     drop their generic passthrough actions (any path or method) and the
 *     parameters only those use, keeping every named action; its
 *     pinterest_api_read takes `endpoint` from the list of offered reads, with
 *     the path ids as fields; its TikTok Ads tools keep only the hand-written
 *     actions, each documented in the description (no generated area actions,
 *     no describe_actions);
 *   - identity documents, ID numbers and PINs never go through ChatGPT's chat:
 *     its phone number tools drop kyc_fields and the `values` / `documents` /
 *     `attachments` fields (a purchase that needs the identity check goes
 *     through a hosted KYC link), and manage_whatsapp_number drops change_pin.
 * Run after `npm run build`, without UPLOAD_POST_* variables set.
 */
import assert from "node:assert/strict";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { buildServer } from "../dist/server.js";
import { UploadPostMcpClient } from "../dist/client.js";
import { X_PLAN_NOTE, X_REPLY_LIMIT, X_REPLY_LIMIT_CHATGPT } from "../dist/plan.js";

// What a host that renders MCP Apps declares in `initialize` (ChatGPT does too).
const MCP_APPS_CAPS = { extensions: { "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] } } };

async function surfaceFor(name, capabilities) {
  const upClient = new UploadPostMcpClient({ apiKey: "test", baseUrl: "https://example.invalid/api" });
  const server = buildServer(upClient, { name, version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name, version: "1.0.0" }, capabilities ? { capabilities } : undefined);
  await client.connect(clientTransport);
  const { tools } = await client.listTools();
  const { resources } = await client.listResources();
  await client.close();
  await server.close();
  // As it goes over the wire: undefined keys are not sent.
  return { tools: JSON.parse(JSON.stringify(tools)), resources: resources.map((r) => r.uri) };
}

async function toolsFor(name, capabilities) {
  return (await surfaceFor(name, capabilities)).tools;
}

const STUDIO_ONLY = ["open_upload_studio", "delete_media_upload"];
const COMPOSER_ONLY = ["open_composer", "create_composer_session"];
// Texts that point ChatGPT at the Studio, and the confirmation gates ChatGPT does not need.
const TEXT_MAY_DIFFER = new Set(["upload_video", "upload_photos", "upload_document", "create_media_upload", "complete_media_upload", "get_media_upload"]);

// ChatGPT's tools without passthrough: the actions and parameters they drop.
// Words of a passthrough in a description: free paths, methods, any operation.
const PASSTHROUGH_TEXT = /\bapi_(operations|get|call|post|patch|delete)\b|\bxrpc\b|\bnsid\b|\boperations:|any GET|any other|own paths|`endpoint`|\bendpoint\b|\bmethod\b/;
// Words that ask for identity documents, ID numbers or a PIN in the chat.
const ID_TEXT = /kyc_fields|`values`|`documents`|attachments|passport|collect (it|them) from the user|fills in their own identity and documents|send identity documents/;
const PIN_TEXT = /\bPIN\b|\bpin\b|change_pin/;
// TikTok Ads on ChatGPT: the hand-written actions only, each documented in the description.
const TIKTOK_CORE_READS = ["accounts", "account", "identities", "spark_posts", "campaigns", "adgroups", "ads", "insights", "campaign_insights", "adgroup_insights", "ad_insights", "locations", "interests", "audiences", "pixels", "capabilities"];
const TIKTOK_CORE_WRITES = [
  "connect", "disconnect", "boost",
  ...["campaign", "adgroup", "ad"].flatMap((k) => ["create", "update", "pause", "resume", "delete"].map((v) => `${v}_${k}`)),
  "upload_video", "upload_image", "create_customer_file_audience", "create_lookalike_audience", "delete_audience", "create_pixel",
];
const TIKTOK_AREA_TEXT = new RegExp(`${PASSTHROUGH_TEXT.source}|describe_actions|[Aa]rea action|<area>|[a-z]_\\*|reporting|smart_plus|business_center|Business Center|GMV Max`);
const PASSTHROUGH = {
  bluesky_read: { actions: ["xrpc"], params: [], text: PASSTHROUGH_TEXT },
  tiktok_ads_read: {
    actions: ["api_operations", "api_get", "describe_actions", "reporting_get_report_task"],
    keep: TIKTOK_CORE_READS,
    params: ["endpoint"],
    text: TIKTOK_AREA_TEXT,
  },
  manage_tiktok_ads: {
    actions: ["api_call"],
    keep: TIKTOK_CORE_WRITES,
    params: ["endpoint", "method"],
    text: TIKTOK_AREA_TEXT,
  },
  pinterest_ads_read: { actions: ["operations", "api_get"], params: ["endpoint"], text: PASSTHROUGH_TEXT },
  manage_pinterest_ads: { actions: ["api_post", "api_patch", "api_delete"], params: ["endpoint", "confirm"], text: PASSTHROUGH_TEXT },
  phone_numbers_read: { actions: ["kyc_fields"], params: [], text: ID_TEXT },
  purchase_phone_number: { actions: [], params: ["values", "documents"], text: ID_TEXT },
  fix_phone_number_kyc: { actions: [], params: ["values", "documents", "attachments"], text: ID_TEXT },
  manage_phone_kyc_links: { actions: [], params: [], text: ID_TEXT },
  manage_whatsapp_number: { actions: ["change_pin"], params: ["pin"], text: PIN_TEXT, title: true },
};
const PINTEREST_PATH_IDS = ["board_id", "section_id", "pin_id", "media_id", "username", "region", "trend_type"];

// ChatGPT hands over files of the conversation in these (_meta["openai/fileParams"]).
const FILE_PARAMS = {
  upload_video: ["videoFile", "coverFile", "subtitleFile", "youtubeThumbnailFile", "youtubeSubtitleFiles"],
  upload_photos: ["photoFiles"],
  upload_document: ["documentFile"],
  send_dm: ["image_files"],
};

const names = (list) => list.map((t) => t.name).sort();
const strip = (t) => {
  const { description, _meta, ...rest } = t;
  const props = { ...(rest.inputSchema?.properties ?? {}) };
  delete props.confirmed;
  delete props.confirm_username;
  for (const [k, v] of Object.entries(props)) {
    if (v && typeof v === "object") props[k] = { ...v, description: undefined };
  }
  const required = (rest.inputSchema?.required ?? []).filter((k) => k !== "confirmed" && k !== "confirm_username");
  return JSON.parse(JSON.stringify({ ...rest, inputSchema: { ...rest.inputSchema, properties: props, required } }));
};

for (const caps of [undefined, MCP_APPS_CAPS]) {
  const chatgpt = await toolsFor("openai-mcp", caps);
  const claude = await toolsFor("claude-ai", caps);
  const label = caps ? "with MCP Apps" : "without MCP Apps";
  // ChatGPT always has the social accounts view: it calls what OpenAI published, whatever this session declared.
  const NETWORKS_VIEW = ["open_social_accounts", "create_social_connect_link"];
  const expected = names(claude).filter((n) => !COMPOSER_ONLY.includes(n)).concat(STUDIO_ONLY, NETWORKS_VIEW).sort();
  assert.deepEqual(names(chatgpt), [...new Set(expected)].sort(), `ChatGPT has every tool other clients have (${label})`);
  for (const tool of claude) {
    if (COMPOSER_ONLY.includes(tool.name)) continue;
    const mine = chatgpt.find((t) => t.name === tool.name);
    const cut = PASSTHROUGH[tool.name];
    if (cut) {
      const theirs = strip(tool);
      const ours = strip(mine);
      const enumOf = (t) => t.inputSchema.properties.action?.enum;
      for (const action of cut.actions) assert.ok(enumOf(theirs).includes(action), `other clients' ${tool.name} has ${action} (${label})`);
      if (cut.keep) {
        assert.deepEqual([...enumOf(ours)].sort(), [...cut.keep].sort(), `ChatGPT's ${tool.name} keeps exactly its documented actions (${label})`);
        for (const action of cut.keep) {
          assert.ok(enumOf(theirs).includes(action), `other clients' ${tool.name} has ${action} (${label})`);
          assert.match(mine.description, new RegExp(`\\b${action}\\b|${action.replace(/_(campaign|adgroup|ad)$/, "_\\*")}`), `ChatGPT's ${tool.name} documents ${action} (${label})`);
        }
        theirs.inputSchema.properties.action = ours.inputSchema.properties.action;
      } else if (enumOf(theirs)) {
        assert.deepEqual(enumOf(ours), enumOf(theirs).filter((a) => !cut.actions.includes(a)), `ChatGPT's ${tool.name} keeps every other action (${label})`);
        theirs.inputSchema.properties.action = ours.inputSchema.properties.action;
      }
      for (const p of cut.params) assert.ok(p in theirs.inputSchema.properties, `other clients' ${tool.name} has ${p} (${label})`);
      for (const p of cut.params) assert.ok(!(p in ours.inputSchema.properties), `ChatGPT's ${tool.name} has no ${p} (${label})`);
      for (const p of cut.params) delete theirs.inputSchema.properties[p];
      theirs.inputSchema.required = theirs.inputSchema.required.filter((k) => !cut.params.includes(k));
      if (cut.title) {
        assert.doesNotMatch(ours.title, cut.text, `ChatGPT's ${tool.name}: title (${label})`);
        theirs.title = ours.title;
        theirs.annotations = { ...theirs.annotations, title: ours.annotations.title };
      }
      assert.deepEqual(ours, theirs, `ChatGPT's ${tool.name} is the same otherwise (${label})`);
      assert.doesNotMatch(mine.description, cut.text, `ChatGPT's ${tool.name}: nothing it leaves out in the description (${label})`);
      for (const action of cut.actions) assert.ok(tool.description.includes(action), `other clients' ${tool.name} still describes ${action} (${label})`);
      continue;
    }
    if (tool.name === "pinterest_api_read") {
      const ours = mine.inputSchema;
      const offered = tool.description.match(/Reads: ([^.]+)\./)[1].split(", ");
      assert.deepEqual(ours.properties.endpoint.enum, offered, `ChatGPT's pinterest_api_read: endpoint is one of the offered reads (${label})`);
      assert.equal(tool.inputSchema.properties.endpoint.enum, undefined, `other clients' pinterest_api_read keeps the free path (${label})`);
      const ids = [...new Set(offered.flatMap((e) => [...e.matchAll(/\{(\w+)\}/g)].map((m) => m[1])))].sort();
      assert.deepEqual(ids, [...PINTEREST_PATH_IDS].sort(), `every path id has its field (${label})`);
      assert.deepEqual(Object.keys(ours.properties).sort(), ["endpoint", "query", "refresh", "user", ...PINTEREST_PATH_IDS].sort(), `ChatGPT's pinterest_api_read parameters (${label})`);
      assert.deepEqual(ours.required, ["user", "endpoint"]);
      for (const e of offered) assert.ok(mine.description.includes(e), `ChatGPT's pinterest_api_read describes ${e} (${label})`);
      assert.doesNotMatch(mine.description, /Writes|POST|PATCH|DELETE|upload tools|save_post|unpublish_post/, `ChatGPT's pinterest_api_read only describes its reads (${label})`);
      assert.deepEqual(mine.annotations, tool.annotations);
      continue;
    }
    if (TEXT_MAY_DIFFER.has(tool.name)) {
      const files = FILE_PARAMS[tool.name] ?? [];
      const chatgptOnly = tool.name === "upload_video" ? [...files, "subtitleLanguage", "youtubeSubtitleLanguages"] : files;
      assert.deepEqual(mine._meta?.["openai/fileParams"] ?? [], files, `ChatGPT's ${tool.name} declares its file parameters (${label})`);
      assert.equal(tool._meta?.["openai/fileParams"], undefined, `other clients' ${tool.name} declares none (${label})`);
      for (const f of chatgptOnly) assert.ok(!(f in tool.inputSchema.properties), `other clients' ${tool.name} has no ${f} (${label})`);
      assert.deepEqual(Object.keys(strip(mine).inputSchema.properties ?? {}).filter((k) => !chatgptOnly.includes(k)).sort(), Object.keys(strip(tool).inputSchema.properties ?? {}).sort(), `ChatGPT's ${tool.name} takes the same parameters (${label})`);
      continue;
    }
    const ours = strip(mine);
    const files = FILE_PARAMS[tool.name] ?? [];
    assert.deepEqual(mine._meta?.["openai/fileParams"] ?? [], files, `ChatGPT's ${tool.name} declares its file parameters (${label})`);
    assert.equal(tool._meta?.["openai/fileParams"], undefined, `other clients' ${tool.name} declares none (${label})`);
    for (const f of files) {
      assert.ok(f in ours.inputSchema.properties, `ChatGPT's ${tool.name} has ${f} (${label})`);
      delete ours.inputSchema.properties[f];
    }
    assert.deepEqual(ours, strip(tool), `ChatGPT's ${tool.name} has the same schema otherwise (${label})`);
    if (!tool.description?.includes("confirm")) {
      // ChatGPT's X note drops the upgrade suggestion and the docs URL (held by OpenAI's scanner).
      const X_NOTE_TAIL = /, suggest upgrading the plan and point them to https:\/\/docs\.upload-post\.com\/guides\/x-usage-limits\./g;
      // Nor does it hear about upgrade links or the plan X needs: its answers say what they must.
      assert.equal(mine.description, tool.description?.replace(X_NOTE_TAIL, ".").replace(X_PLAN_NOTE, "").replace(X_REPLY_LIMIT, X_REPLY_LIMIT_CHATGPT).replace(" with an `upgrade_url` to relay", ""), `ChatGPT's ${tool.name} has the same description (${label})`);
      assert.ok(!mine.description?.includes("suggest upgrading"), `ChatGPT's ${tool.name}: no upsell in the description`);
    }
  }
}

for (const t of await toolsFor("openai-mcp")) {
  assert.doesNotMatch(JSON.stringify(t), /upgrade_url|upload-post\.com\/pricing/, `ChatGPT's ${t.name}: no upgrade link announced`);
}
const send = (await toolsFor("openai-mcp")).find((t) => t.name === "send_dm");
assert.ok(send.inputSchema.properties.platform.enum.includes("whatsapp"), "ChatGPT can send WhatsApp DMs");
// Server instructions: ChatGPT keeps the version OpenAI approved.
async function instructionsFor(name) {
  const upClient = new UploadPostMcpClient({ apiKey: "test", baseUrl: "https://example.invalid/api" });
  const server = buildServer(upClient, { name, version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name, version: "1.0.0" });
  await client.connect(clientTransport);
  const text = client.getInstructions();
  await client.close();
  await server.close();
  return text;
}
const chatgptInstructions = await instructionsFor("openai-mcp");
const otherInstructions = await instructionsFor("claude-ai");
assert.ok(otherInstructions.includes("app.upload-post.com/pricing"), "other clients get the upgrade link");
assert.ok(!chatgptInstructions.includes("app.upload-post.com/pricing"), "ChatGPT's instructions carry no pricing URL");
// The text OpenAI approved, byte for byte (newer versions are held by its scanner).
assert.equal(
  chatgptInstructions,
  "Tools for publishing, scheduling, analyzing and managing social media posts via Upload-Post (TikTok, Instagram, YouTube, LinkedIn, Facebook, Pinterest, Threads, Reddit, Bluesky, X, Google Business, Discord, Telegram). Async uploads return a request_id — poll get_status until success. Before publishing, call list_users to get the exact profile name (`user`) and see which platforms are connected; never invent a profile name. New accounts start with no profile and no connected social account. If list_users returns no profiles, or the platform the user wants is not connected or needs reconnecting, do not guess and do not try to publish: call get_connect_link (or use the `connect_url` in the response), give the user the link, ask them to tell you when they have connected their accounts, and wait. Then call list_users again and publish.",
  "ChatGPT gets the approved server instructions"
);

const apps = await surfaceFor("openai-mcp", MCP_APPS_CAPS);
assert.ok(apps.resources.includes("ui://upload-post/video-upload-studio.html"), "ChatGPT keeps the Studio resource");

console.log(`check-chatgpt-surface: ok (ChatGPT has the same tools as every other client, ${(await toolsFor("openai-mcp")).length} tools; ${Object.keys(PASSTHROUGH).length + 1} with ChatGPT-only cuts)`);
