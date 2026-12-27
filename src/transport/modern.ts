import { AsyncLocalStorage } from "node:async_hooks";
import type { IncomingMessage, ServerResponse } from "node:http";
import { toNodeHandler, toWebRequest } from "@modelcontextprotocol/node";
import { createMcpHandler, isLegacyRequest, type McpServer } from "@modelcontextprotocol/server";
import { detectClientProfile, type ClientInfoLike } from "../client_profile.js";

/**
 * MCP 2026-07-28 over HTTP: no `initialize` and no session. Every request says
 * who the client is (`params._meta`) and is answered on its own, so a tool call
 * takes one round trip instead of four. Clients of the earlier revisions keep
 * their sessions (http.ts).
 */
const FIRST_MODERN_REVISION = "2026-07-28";
const META = "io.modelcontextprotocol/";

function metaOf(body: unknown): Record<string, unknown> {
  const meta = (body as { params?: { _meta?: unknown } } | null | undefined)?.params?._meta;
  return meta && typeof meta === "object" && !Array.isArray(meta) ? (meta as Record<string, unknown>) : {};
}

/**
 * Whether this client is served the stateless revision. `UPLOAD_POST_MCP_STATELESS`:
 * `off` for nobody, `all` for everybody, anything else for everybody but ChatGPT.
 * ChatGPT downloads the whole tool list before each stateless call, whatever its
 * cache hints say, and that takes longer than opening a session. It asks with
 * `server/discover` first, so only that is refused: it then goes on with
 * `initialize`, and a stateless request it does send is still served.
 */
export function modernEnabled(client: ClientInfoLike, rpcMethod: string): boolean {
  const mode = process.env.UPLOAD_POST_MCP_STATELESS?.trim().toLowerCase() ?? "";
  if (/^(0|false|no|off)$/.test(mode)) return false;
  return mode === "all" || rpcMethod !== "server/discover" || detectClientProfile(client).kind !== "chatgpt";
}

/**
 * Whether a parsed POST body belongs to the 2026-07-28 revision. The SDK decides;
 * it is only asked about requests that name a revision that recent, so what any
 * other request is answered does not depend on it.
 */
export async function isModernRequest(req: IncomingMessage, body: unknown): Promise<boolean> {
  if (body === undefined || Array.isArray(body)) return false;
  const header = String(req.headers["mcp-protocol-version"] ?? "");
  if (header < FIRST_MODERN_REVISION && metaOf(body)[`${META}protocolVersion`] === undefined) return false;
  return !(await isLegacyRequest(await toWebRequest(req, body), body));
}

/** What the client says about itself on this request, as `initialize` did once per session. */
export function clientInfoFromMeta(body: unknown, userAgent: unknown): ClientInfoLike {
  const meta = metaOf(body);
  const info = (meta[`${META}clientInfo`] ?? {}) as { name?: unknown; version?: unknown };
  return {
    name: info.name,
    version: info.version,
    capabilities: meta[`${META}clientCapabilities`],
    userAgent,
  };
}

export class ModernEndpoint {
  private readonly building = new AsyncLocalStorage<() => McpServer>();

  private readonly mcp = createMcpHandler(
    () => {
      const build = this.building.getStore();
      if (!build) throw new Error("no server for this request");
      const server = build();
      // A server that lives for one request never has a change to announce, so
      // clients are not invited to hold a `subscriptions/listen` stream open.
      const { tools, resources } = server.server.getCapabilities();
      server.server.registerCapabilities({
        ...(tools ? { tools: { listChanged: false } } : {}),
        ...(resources ? { resources: { listChanged: false } } : {}),
      });
      return server;
    },
    {
      legacy: "reject",
      onerror: (err) => process.stderr.write(`[upload-post-mcp] stateless request: ${String(err?.message ?? err).slice(0, 200)}\n`),
    }
  );

  private readonly node = toNodeHandler(this.mcp);

  /** Serve one request with the server `build` returns (called at most once). */
  async handle(req: IncomingMessage, res: ServerResponse, body: unknown, build: () => McpServer): Promise<void> {
    await this.building.run(build, () => this.node(req, res, body));
  }
}
