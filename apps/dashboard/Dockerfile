# The dashboard: a static Vite build served by Caddy, which also forwards
# /account, /v1 and /admin to the gateway (see Caddyfile). Build from the
# repository root: docker build -f apps/dashboard/Dockerfile .
FROM node:22.19.0-alpine AS build
WORKDIR /app
RUN corepack enable && corepack prepare pnpm@10.14.0 --activate
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages/shared/package.json packages/shared/
COPY apps/gateway/package.json apps/gateway/
COPY apps/mock-worker/package.json apps/mock-worker/
COPY apps/dashboard/package.json apps/dashboard/
RUN pnpm install --frozen-lockfile --filter @gateway/dashboard...
COPY packages packages
COPY apps/dashboard apps/dashboard
RUN pnpm --filter @gateway/shared build && pnpm --filter @gateway/dashboard build

FROM caddy:2.11.9-alpine
COPY apps/dashboard/Caddyfile /etc/caddy/Caddyfile
COPY --from=build /app/apps/dashboard/dist /srv
