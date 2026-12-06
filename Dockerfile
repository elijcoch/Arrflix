# Self-hosted Arrflix (no Cloudflare account needed). See README → "Self-host with Docker".
FROM node:22-bookworm-slim

WORKDIR /app
ENV NODE_ENV=production \
    WRANGLER_SEND_METRICS=false \
    CI=1

RUN apt-get update && apt-get install -y --no-install-recommends wget ca-certificates && rm -rf /var/lib/apt/lists/*

COPY package.json package-lock.json .npmrc ./
COPY packages/shared/package.json packages/shared/
COPY apps/api/package.json apps/api/
COPY apps/web/package.json apps/web/
COPY apps/mobile/package.json apps/mobile/
RUN npm ci --include=dev --workspace=@arrflix/shared --workspace=@arrflix/api --workspace=@arrflix/web --include-workspace-root

COPY tsconfig.base.json ./
COPY packages/shared packages/shared
COPY apps/api apps/api
COPY apps/web apps/web
RUN npm run build

COPY docker/proxy.mjs docker/proxy.mjs
COPY docker/entrypoint.sh /usr/local/bin/arrflix-entrypoint
RUN chmod +x /usr/local/bin/arrflix-entrypoint

VOLUME /data
EXPOSE 8787
ENTRYPOINT ["arrflix-entrypoint"]
