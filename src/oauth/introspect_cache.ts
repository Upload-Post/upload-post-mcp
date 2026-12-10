import { createHash } from "node:crypto";
import type { IntrospectResult } from "./upstream_client.js";

/**
 * Tiny in-process TTL cache for introspection results. Avoids round-tripping
 * upstream on every /mcp request. Keyed by SHA-256(token) so plaintext tokens
 * are never held in memory beyond the request that issued the lookup.
 *
 * No LRU bound by count: entries expire on TTL and are evicted lazily on read.
 * If you anticipate >10k concurrent active tokens, swap this for `lru-cache`.
 */
export class IntrospectCache {
  private store = new Map<string, { value: IntrospectResult; expiresAt: number }>();

  constructor(
    private readonly ttlMs: number,
    private readonly maxEntries = 10000
  ) {}

  get(token: string): IntrospectResult | null {
    const key = this.keyFor(token);
    const entry = this.store.get(key);
    if (!entry) return null;
    if (entry.expiresAt < Date.now()) {
      this.store.delete(key);
      return null;
    }
    return entry.value;
  }

  set(token: string, value: IntrospectResult): void {
    const key = this.keyFor(token);
    if (this.store.has(key)) {
      this.store.delete(key);
    } else if (this.store.size >= this.maxEntries) {
      const oldest = this.store.keys().next().value;
      if (oldest !== undefined) this.store.delete(oldest);
    }
    this.store.set(key, {
      value,
      expiresAt: Date.now() + this.ttlMs,
    });
  }

  invalidate(token: string): void {
    this.store.delete(this.keyFor(token));
  }

  /** Drop expired entries that were never read again after expiry. */
  purgeExpired(): void {
    const now = Date.now();
    for (const [key, entry] of this.store) {
      if (entry.expiresAt < now) this.store.delete(key);
    }
  }

  private keyFor(token: string): string {
    return createHash("sha256").update(token).digest("hex");
  }
}
