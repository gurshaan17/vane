# One image for the gateway and the mock worker; Compose picks the command.
FROM node:22.19.0-alpine AS build
WORKDIR /app
RUN corepack enable && corepack prepare pnpm@10.14.0 --activate
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages/shared/package.json packages/shared/
COPY apps/gateway/package.json apps/gateway/
COPY apps/mock-worker/package.json apps/mock-worker/
COPY apps/dashboard/package.json apps/dashboard/
RUN pnpm install --frozen-lockfile
COPY packages packages
COPY apps apps
COPY config config
RUN pnpm build

FROM node:22.19.0-alpine
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build /app /app
USER node
CMD ["node", "apps/gateway/dist/server.js"]
