# Match the Debian 13 glibc of the distroless runtime.
FROM node:24-trixie-slim AS build

WORKDIR /app
RUN corepack enable

COPY . .
RUN pnpm install --frozen-lockfile
RUN pnpm --filter @jobs/shared build && pnpm --filter @jobs/api build
RUN pnpm --filter @jobs/api deploy --prod /deploy

FROM gcr.io/distroless/nodejs24-debian13:nonroot

WORKDIR /app
COPY --from=build /deploy/package.json ./package.json
COPY --from=build /deploy/node_modules ./node_modules
COPY --from=build /deploy/dist ./dist

ENV NODE_ENV=production
EXPOSE 3000
# nonroot user (UID 65532) baked into the distroless image.
USER 65532:65532
# The distroless entrypoint is /nodejs/bin/node; pass only the compiled entry point.
CMD ["/app/dist/index.js"]
