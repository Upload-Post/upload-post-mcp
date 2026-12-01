#!/usr/bin/env node
/**
 * Regression check for the tools Claude's directory panel showed with the
 * highest error rates (get_linkedin_pages 35 %, get_facebook_pages 26 %,
 * get_google_business_locations 26 %, download_ffmpeg_result 22 %):
 *   - a profile with no account of that network, or an account with no Page,
 *     is an empty list with `connected` and `next_step`, not an error;
 *   - an unknown profile name and other failures are still errors;
 *   - an FFmpeg job still running is `ready: false`, a failed one an error;
 *   - on the hosted server every error result writes one `tool-error` line
 *     with the tool, the HTTP status and no e-mail address.
 * The HTTP layer is replaced by an in-memory fake. Run after `npm run build`.
 */
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { buildServer } from "../dist/server.js";
import { UploadPostMcpClient } from "../dist/client.js";
import { summarizeToolError } from "../dist/tool_error_log.js";

let answer = { status: 200, data: {} };
const calls = [];
function fakeClient(allowLocalFiles) {
  const c = new UploadPostMcpClient({ apiKey: "test", baseUrl: "https://example.invalid/api", allowLocalFiles });
  c.http.request = async (cfg) => {
    calls.push(cfg);
    return answer;
  };
  return c;
}

async function connect(apiClient) {
  const server = buildServer(apiClient);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "claude-ai", version: "0.0.0-test" });
  await client.connect(clientTransport);
  return { client, server };
}

const parse = (res) => res.structuredContent?.result;

// Capture stderr to see the tool-error lines.
const lines = [];
const realWrite = process.stderr.write.bind(process.stderr);
process.stderr.write = (chunk, ...rest) => {
  const s = String(chunk);
  if (s.includes("tool-error")) {
    lines.push(s);
    return true;
  }
  return realWrite(chunk, ...rest);
};

const { client, server } = await connect(fakeClient(false));

const cases = [
  ["get_facebook_pages", "/uploadposts/facebook/pages", "pages", "Facebook"],
  ["get_linkedin_pages", "/uploadposts/linkedin/pages", "pages", "LinkedIn"],
  ["get_google_business_locations", "/uploadposts/google-business/locations", "locations", "Google Business"],
];

for (const [tool, path, key, network] of cases) {
  // A real list comes back as the API sent it.
  answer = { status: 200, data: { success: true, [key]: [{ id: "1" }] } };
  calls.length = 0;
  let res = await client.callTool({ name: tool, arguments: { profile: "brand" } });
  assert.equal(res.isError, undefined, `${tool}: a list is not an error`);
  assert.deepEqual(parse(res)[key], [{ id: "1" }]);
  assert.equal(calls[0].url, path, `${tool}: same endpoint`);
  assert.deepEqual(calls[0].params, { profile: "brand" }, `${tool}: profile is sent`);

  // Profile with no account of that network.
  answer = {
    status: 404,
    data: { success: false, message: `Profile 'brand' does not have a ${network} account linked.` },
  };
  res = await client.callTool({ name: tool, arguments: { profile: "brand" } });
  assert.equal(res.isError, undefined, `${tool}: no account linked is not an error`);
  assert.deepEqual(parse(res)[key], [], `${tool}: empty ${key}`);
  assert.equal(parse(res).connected, false);
  assert.match(parse(res).next_step, /get_connect_link/);

  // No profile filter and no account at all.
  answer = { status: 404, data: { success: false, message: `No ${network} accounts connected.` } };
  res = await client.callTool({ name: tool, arguments: {} });
  assert.equal(res.isError, undefined, `${tool}: no accounts connected is not an error`);
  assert.equal(parse(res).connected, false);
  assert.deepEqual(calls.at(-1).params, {}, `${tool}: no profile, nothing sent`);

  // Unknown profile: the model has to fix the name, so it stays an error.
  answer = { status: 404, data: { success: false, message: "Profile 'nope' not found." } };
  res = await client.callTool({ name: tool, arguments: { profile: "nope" } });
  assert.equal(res.isError, true, `${tool}: unknown profile is still an error`);
  assert.match(res.content[0].text, /failed \(404\)/);

  // Server failure stays an error.
  answer = { status: 500, data: { success: false, message: "boom" } };
  res = await client.callTool({ name: tool, arguments: { profile: "brand" } });
  assert.equal(res.isError, true, `${tool}: 500 is an error`);
}

// Account connected but no Page.
for (const [tool, network] of [["get_facebook_pages", "Facebook"], ["get_linkedin_pages", "LinkedIn"]]) {
  answer = { status: 404, data: { success: false, message: `No ${network} pages found` } };
  const res = await client.callTool({ name: tool, arguments: { profile: "brand" } });
  assert.equal(res.isError, undefined, `${tool}: no pages is not an error`);
  assert.equal(parse(res).connected, true);
  assert.deepEqual(parse(res).pages, []);
}

// FFmpeg: running, failed, finished.
answer = { status: 200, data: { status: "queued" } };
let res = await client.callTool({ name: "download_ffmpeg_result", arguments: { jobId: "j1" } });
assert.equal(res.isError, undefined, "a queued job is not an error");
assert.equal(parse(res).ready, false);
assert.match(parse(res).next_step, /get_ffmpeg_job/);

answer = { status: 200, data: { status: "failed", error: "bad filter" } };
res = await client.callTool({ name: "download_ffmpeg_result", arguments: { jobId: "j1" } });
assert.equal(res.isError, true, "a failed job is an error");
assert.match(res.content[0].text, /bad filter/);

answer = { status: 200, data: { status: "finished", result: { media_url: "https://media.example/x.mp4" } } };
res = await client.callTool({ name: "download_ffmpeg_result", arguments: { jobId: "j1" } });
assert.equal(res.isError, undefined);
assert.equal(parse(res).media_url, "https://media.example/x.mp4");

// Tool-error lines: one per error result, with status, without e-mails.
lines.length = 0;
answer = { status: 403, data: { success: false, error_code: "plan_required", message: "owner a.b@example.com" } };
await client.callTool({ name: "get_facebook_pages", arguments: { profile: "brand" } });
await client.callTool({ name: "get_job_status", arguments: { wrong: 1 } });
assert.equal(lines.length, 2, "one line per error result, validation errors included");
assert.match(lines[0], /tool-error get_facebook_pages http_403 code=plan_required client=claude-ai/);
assert.doesNotMatch(lines[0], /example\.com/, "no e-mail address in the log");
assert.match(lines[1], /tool-error get_job_status invalid_arguments/);
await client.close();
await server.close();

// stdio (local files allowed): nothing is logged.
lines.length = 0;
const local = await connect(fakeClient(true));
answer = { status: 500, data: { message: "boom" } };
await local.client.callTool({ name: "get_facebook_pages", arguments: {} });
assert.equal(lines.length, 0, "stdio does not log tool errors");
await local.client.close();
await local.server.close();

assert.equal(summarizeToolError("Upload-Post API GET /x failed (429): {}").kind, "http_429");
assert.equal(summarizeToolError("weird").kind, "other");

process.stderr.write = realWrite;
console.log("check-empty-listings: ok");
