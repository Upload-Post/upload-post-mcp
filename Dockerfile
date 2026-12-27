# syntax=docker/dockerfile:1.7
# Base images are pinned by digest (@sha256): the tag is only a label.
# To update one: docker buildx imagetools inspect <tag> and paste the new digest.

# ---- Stage 1: build ----
FROM node:22-alpine@sha256:0e1754758c2df4cfa3e68d59e2e1b7374bb7fd9ea6328eaaacf15cc934af8202 AS builder

WORKDIR /app

# Bun installs and type checks; the server runs on node.
COPY --from=oven/bun:1.5.0-alpine@sha256:7e147893b5d516a55e86dddb9e2613c9ff255533f43d88ae870f5fc86e897645 /usr/local/bin/bun /usr/local/bin/bun
RUN ln -s bun /usr/local/bin/bunx

# Install all deps (including dev) exactly as pinned in the lockfile.
# No fallback to `npm install`: without a lockfile the build must fail.
COPY package.json package-lock.json ./
# bun reads package-lock.json as is, so npm stays the only lockfile to maintain.
RUN --mount=type=cache,target=/root/.bun/install/cache,sharing=locked \
    bun install --frozen-lockfile

COPY tsconfig.json ./
COPY src ./src
RUN bun check --no-script && node_modules/.bin/tsc --noCheck

# Drop dev deps so we can copy a slim node_modules into the runtime image.
RUN --mount=type=cache,target=/root/.bun/install/cache,sharing=locked \
    rm -rf node_modules && bun install --frozen-lockfile --production


# ---- Stage 2: runtime ----
FROM node:22-alpine@sha256:0e1754758c2df4cfa3e68d59e2e1b7374bb7fd9ea6328eaaacf15cc934af8202 AS runtime

ENV NODE_ENV=production \
    UPLOAD_POST_MCP_PORT=8080

WORKDIR /app

# Copy only what's needed at runtime.
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/dist ./dist
COPY package.json README.md LICENSE ./
COPY examples ./examples

# Run as non-root.
RUN addgroup -S app && adduser -S app -G app && chown -R app:app /app
USER app

EXPOSE 8080

# wget is in busybox on alpine, used as the healthcheck client.
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- "http://127.0.0.1:${UPLOAD_POST_MCP_PORT}/healthz" >/dev/null || exit 1

# Streamable HTTP mode is the only sensible deployment in a container.
CMD ["node", "dist/index.js", "--http"]
