FROM node:24-trixie-slim AS build

WORKDIR /app
RUN corepack enable

COPY . .
RUN pnpm install --frozen-lockfile
RUN pnpm --filter @jobs/shared build && pnpm --filter @jobs/worker build
RUN pnpm --filter @jobs/worker deploy --prod /deploy

FROM gcr.io/distroless/nodejs24-debian13:nonroot

WORKDIR /app
COPY --from=build /deploy/package.json ./package.json
COPY --from=build /deploy/node_modules ./node_modules
COPY --from=build /deploy/dist ./dist

ENV NODE_ENV=production
USER 65532:65532
CMD ["/app/dist/index.js"]
