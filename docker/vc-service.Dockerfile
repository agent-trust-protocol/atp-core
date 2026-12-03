# VC Service image. Build context: the repository root.
#
#   docker build -f docker/vc-service.Dockerfile -t atp-vc-service .
#
# Requires BuildKit (the default builder): the build context is filtered by
# docker/vc-service.Dockerfile.dockerignore, not the root .dockerignore.
#
# The repository is not an npm workspace: each package installs from its own
# lockfile and links its siblings with `file:` dependencies. The image keeps
# that layout (/app/packages/<name>) in both stages so those links resolve.
# Build order follows the dependency chain: did-atp -> shared -> vc-service.

FROM node:20-alpine AS build
WORKDIR /app

COPY tsconfig.base.json tsconfig.json ./
COPY packages/did-atp ./packages/did-atp
COPY packages/shared ./packages/shared
COPY packages/vc-service ./packages/vc-service

# Never trust build output that came in with the context.
RUN rm -rf packages/did-atp/dist packages/shared/dist packages/vc-service/dist \
           packages/shared/tsconfig.tsbuildinfo packages/vc-service/tsconfig.tsbuildinfo

RUN cd packages/did-atp && npm ci --no-audit --no-fund && npm run build
RUN cd packages/shared && npm ci --no-audit --no-fund
# `tsc -b` builds the referenced shared project first, then vc-service, and fails on any error.
RUN cd packages/vc-service && npm ci --no-audit --no-fund && npm run build

# Drop development dependencies before the runtime stage copies node_modules.
# --ignore-scripts: pruning a package would otherwise re-run the `prepare` build of a
# linked sibling whose compiler has just been removed.
RUN cd packages/vc-service && npm prune --omit=dev --ignore-scripts --no-audit --no-fund \
 && cd ../shared && npm prune --omit=dev --ignore-scripts --no-audit --no-fund \
 && cd ../did-atp && npm prune --omit=dev --ignore-scripts --no-audit --no-fund

FROM node:20-alpine AS production
ENV NODE_ENV=production
WORKDIR /app

# curl is what the compose healthcheck calls.
RUN apk add --no-cache curl

COPY --from=build /app/packages/did-atp/package.json   ./packages/did-atp/package.json
COPY --from=build /app/packages/did-atp/dist           ./packages/did-atp/dist
COPY --from=build /app/packages/did-atp/node_modules   ./packages/did-atp/node_modules
COPY --from=build /app/packages/shared/package.json    ./packages/shared/package.json
COPY --from=build /app/packages/shared/dist            ./packages/shared/dist
COPY --from=build /app/packages/shared/node_modules    ./packages/shared/node_modules
COPY --from=build /app/packages/vc-service/package.json ./packages/vc-service/package.json
COPY --from=build /app/packages/vc-service/dist         ./packages/vc-service/dist
COPY --from=build /app/packages/vc-service/node_modules ./packages/vc-service/node_modules

RUN mkdir -p /data && chown -R node:node /data
USER node
WORKDIR /app/packages/vc-service

EXPOSE 3002
CMD ["node", "dist/index.js"]
