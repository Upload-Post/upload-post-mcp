#!/usr/bin/env node
/**
 * Number arguments also take their text form, because some clients send every
 * value as a string:
 *   - "1024" reaches the API as the number 1024, also inside arrays and objects;
 *   - text that is not a number, "", null and true are still refused;
 *   - the limits of the field still apply to the converted number;
 *   - tools/list keeps publishing a plain integer.
 * The HTTP layer is replaced by an in-memory fake. Run after `npm run build`.
 */
import assert from "node:assert/strict";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { buildServer } from "../dist/server.js";
import { UploadPostMcpClient } from "../dist/client.js";
import { numeric } from "../dist/schemas.js";
import { z } from "zod";

const decimal = numeric(z.number());
for (const [text, value] of [["0", 0], ["12", 12], ["-3", -3], ["2.5", 2.5]]) assert.equal(decimal.parse(text), value);
for (const bad of ["", " ", "12px", "1e3", "0x10", "1,5", ".5", "Infinity", "NaN", null, true, [], ["1"]]) {
  assert.equal(decimal.safeParse(bad).success, false, `${JSON.stringify(bad)} is refused`);
}
assert.equal(numeric(z.number().int()).safeParse("2.5").success, false, "an integer field refuses decimals");
assert.equal(numeric(z.number().int()).safeParse("99999999999999999999").success, false, "an unsafe integer is refused, not rounded");

const calls = [];
const upClient = new UploadPostMcpClient({ apiKey: "test", baseUrl: "https://example.invalid/api" });
upClient.http.request = async (cfg) => {
  calls.push(cfg);
  return { status: 200, data: { success: true, upload_id: "u1", upload_url: "https://example.invalid/put" } };
};
const server = buildServer(upClient);
const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
await server.connect(serverTransport);
const client = new Client({ name: "check", version: "0.0.0-test" });
await client.connect(clientTransport);

const { tools } = await client.listTools();
const create = tools.find((t) => t.name === "create_media_upload");
assert.equal(create.inputSchema.properties.contentLength.type, "integer");
assert.ok(create.inputSchema.required.includes("contentLength"), "contentLength is still required");

const upload = (contentLength) =>
  client.callTool({ name: "create_media_upload", arguments: { filename: "a.mp4", contentType: "video/mp4", contentLength, mediaType: "video" } });
await upload("2048");
assert.equal(calls.length, 1, "the call reaches the API");
const sent = JSON.stringify(calls[0].data ?? calls[0]);
assert.ok(/:2048[,}]/.test(sent), `the API gets the number, not the text: ${sent}`);
for (const bad of ["", "0", "-5", "big", null, true]) {
  const refused = await upload(bad).then((r) => r.isError === true, () => true);
  assert.ok(refused, `${JSON.stringify(bad)} is refused`);
}
assert.equal(calls.length, 1, "nothing refused reached the API");

await client.close();
await server.close();
console.log("check-numeric-text: ok");
