#!/usr/bin/env node
/**
 * Regression check: text a caller chooses (a tool name, an argument echoed by a
 * validation error, the client's own name) must not cost time quadratic to its
 * length. The server has one thread, so a slow pattern stops every user.
 */
import assert from "node:assert/strict";
import { classifyConnectError } from "../dist/connect.js";
import { classifyClient } from "../dist/telemetry.js";
import { summarizeToolError } from "../dist/tool_error_log.js";

// Before the limits, each of these took from several seconds to many minutes.
const LIMIT_MS = 500;

function timed(label, run) {
  const start = performance.now();
  const result = run();
  const ms = performance.now() - start;
  assert.ok(ms < LIMIT_MS, `${label} took ${Math.round(ms)} ms`);
  return result;
}

const long = 400_000;
timed("a long tool name", () => summarizeToolError(`MCP error -32602: Tool ${"a".repeat(long)} not found`));
timed("many @ signs", () => summarizeToolError("a@".repeat(long / 2)));
timed("a long domain", () => summarizeToolError(`a@${"b.".repeat(long / 2)}`));
timed("a long client name", () => classifyClient("openai".repeat(long / 6), undefined));
timed("a long user agent", () => classifyClient("unknown", "openai".repeat(long / 6)));
timed("a long API error (has no)", () => classifyConnectError("has no ".repeat(long / 7)));
timed("a long API error (no)", () => classifyConnectError("No ".repeat(long / 3)));
assert.equal(classifyConnectError("User has no google business account configured"), "platform_not_connected");
assert.equal(classifyConnectError("No TikTok accounts connected"), "platform_not_connected");

// What the log line says does not change.
assert.deepEqual(summarizeToolError('Upload failed (429): {"error_code":"rate_limited","email":"jane.doe+x@mail.example.com"}'), {
  kind: "http_429",
  code: "rate_limited",
  excerpt: "Upload failed (429): {'error_code':'rate_limited','email':'<email>'}",
});
assert.equal(summarizeToolError("MCP error -32602: Input validation error: x").kind, "invalid_arguments");
// An address longer than the bound still never reaches the log whole.
assert.ok(!summarizeToolError(`user ${"z".repeat(80)}@mail.example.com`).excerpt.includes("@mail.example.com"));

console.log("ok: long caller text is cheap to log and classify");
