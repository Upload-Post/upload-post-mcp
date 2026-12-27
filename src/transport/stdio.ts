import type { McpServer } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";

/**
 * Serves both the 2026-07-28 revision and the earlier ones: the client's first
 * message decides, and `build` runs once for the connection (twice when the
 * client probes with `server/discover` and then goes on with `initialize`).
 */
export function runStdio(build: () => McpServer): void {
  serveStdio(build, {
    onerror: (err) => process.stderr.write(`[upload-post-mcp] stdio: ${err?.message ?? err}\n`),
  });
  // The parent process pipe keeps the server alive; nothing else to do.
}
