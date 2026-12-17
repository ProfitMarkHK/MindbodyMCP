# Bun runs the TypeScript source directly, so there is no build stage.
FROM oven/bun:1-alpine

WORKDIR /app

# Production dependencies only; --ignore-scripts skips `prepare` (tsc, git hooks).
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production --ignore-scripts

COPY src ./src
COPY scripts/token-store-admin.ts ./scripts/token-store-admin.ts
COPY tsconfig.json ./

# Railway injects PORT. If you attach a volume (MINDBODY_PRICING_MAP_DIR) and
# keep this non-root user, set RAILWAY_RUN_UID=0 so the volume is writable.
USER bun
EXPOSE 3000

# Serve Streamable HTTP by default, through MCP_TRANSPORT rather than a CMD
# argument, so both `docker run -e MCP_TRANSPORT=sse ...` and `docker run ... --transport sse`
# still select SSE. Auth for http comes from CF_ACCESS_TEAM_DOMAIN + CF_ACCESS_AUD; without
# them the server refuses to start (MCP_ALLOW_UNAUTHENTICATED=true works on loopback only).
ENV MCP_TRANSPORT=http
# The image is the remote deployment: http behind Cloudflare Access, each caller
# signed in with their own Mindbody staff login (docs/RAILWAY.md).
ENV MINDBODY_DEPLOYMENT=remote MINDBODY_CREDENTIAL=oauth
ENTRYPOINT ["bun", "src/index.ts"]
