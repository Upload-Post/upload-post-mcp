import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

/**
 * One stderr line per tool call that ends in an error result, so the hosted
 * server can tell which tools fail and why. Claude's directory panel only
 * shows error rates per tool; until this existed nothing on our side recorded
 * the reason.
 *
 * It wraps the `tools/call` handler, so it also sees argument validation
 * errors (the SDK turns those into error results before any tool code runs).
 * The line carries the tool, the client, the HTTP status and error code of the
 * API answer, and a short excerpt with e-mail addresses removed: never the
 * arguments, which may hold the user's content.
 */

type CallHandler = (request: unknown, extra: unknown) => Promise<unknown>;

// Bounded on both sides of the @: this runs on the server's only thread, over
// text that echoes what the caller sent, and an open-ended `+` costs time
// quadratic to its length.
const EMAIL = /[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,255}\.[A-Za-z]{2,24}/g;
// How much of an error is looked at. A validation error repeats the caller's own
// value, which may be as long as the request body allows.
const MAX_ERROR_CHARS = 4000;

export interface ToolErrorSummary {
  kind: string;
  code?: string;
  excerpt: string;
}

export function summarizeToolError(fullText: string): ToolErrorSummary {
  const text = fullText.slice(0, MAX_ERROR_CHARS);
  const status = /failed \((\d{3})\)/.exec(text)?.[1];
  // The API's own error code; validation errors carry zod's, which says less
  // than the kind.
  const code = status
    ? /"(?:error_code|code)"\s*:\s*"([A-Za-z0-9_.:-]{1,60})"/.exec(text)?.[1]
    : undefined;
  const kind = status
    ? `http_${status}`
    : text.includes("Input validation error")
      ? "invalid_arguments"
      : text.includes("Output validation error")
        ? "invalid_output"
        : "other";
  const excerpt = text.replace(EMAIL, "<email>").replace(/\s+/g, " ").replace(/"/g, "'").slice(0, 160);
  return { kind, code, excerpt };
}

export function logToolErrors(server: McpServer, clientName: () => string): void {
  const handlers = (server.server as unknown as { _requestHandlers?: Map<string, CallHandler> })
    ._requestHandlers;
  const original = handlers?.get("tools/call");
  // Private SDK internals: if they move, logging is skipped, never the call.
  if (!handlers || !original) return;
  handlers.set("tools/call", async (request, extra) => {
    const result = await original(request, extra);
    try {
      const r = result as { isError?: boolean; content?: Array<{ type?: string; text?: string }> };
      if (r?.isError) {
        const name = String((request as { params?: { name?: unknown } })?.params?.name ?? "?").slice(0, 80);
        const text = r.content?.find((c) => c.type === "text")?.text ?? "";
        const { kind, code, excerpt } = summarizeToolError(text);
        process.stderr.write(
          `[upload-post-mcp] tool-error ${name} ${kind}${code ? ` code=${code}` : ""} client=${clientName()} msg="${excerpt}"\n`
        );
      }
    } catch {
      // Logging must never change the answer.
    }
    return result;
  });
}
