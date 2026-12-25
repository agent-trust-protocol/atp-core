# Each package installs from its own lockfile; the repository has no npm workspaces.
# Node 22, as before: this package pins better-sqlite3 9, which does not compile against Node 24.
FROM node:22-alpine AS build
WORKDIR /app

RUN apk add --no-cache python3 python3-dev py3-setuptools make g++

COPY tsconfig.base.json tsconfig.json ./
COPY packages/did-atp ./packages/did-atp
COPY packages/shared ./packages/shared
COPY packages/audit-logger ./packages/audit-logger

RUN rm -rf packages/did-atp/dist packages/did-atp/node_modules packages/shared/dist packages/shared/node_modules packages/audit-logger/dist packages/audit-logger/node_modules && find packages -name "*.tsbuildinfo" -not -path "*/node_modules/*" -delete
RUN cd packages/did-atp && npm ci --no-audit --no-fund && npm run build
RUN cd packages/shared && npm ci --no-audit --no-fund && npm run build
RUN cd packages/audit-logger && npm ci --no-audit --no-fund && npm run build
RUN test -f packages/audit-logger/dist/index.js
RUN (cd packages/audit-logger && npm prune --omit=dev --no-audit --no-fund) \
 && (cd packages/shared && npm prune --omit=dev --no-audit --no-fund) \
 && (cd packages/did-atp && npm prune --omit=dev --no-audit --no-fund)

FROM node:22-alpine AS production
WORKDIR /app
RUN apk add --no-cache curl

COPY --from=build /app/packages/did-atp/package.json ./packages/did-atp/package.json
COPY --from=build /app/packages/did-atp/dist ./packages/did-atp/dist
COPY --from=build /app/packages/did-atp/node_modules ./packages/did-atp/node_modules
COPY --from=build /app/packages/shared/package.json ./packages/shared/package.json
COPY --from=build /app/packages/shared/dist ./packages/shared/dist
COPY --from=build /app/packages/shared/node_modules ./packages/shared/node_modules
COPY --from=build /app/packages/audit-logger/package.json ./packages/audit-logger/package.json
COPY --from=build /app/packages/audit-logger/dist ./packages/audit-logger/dist
COPY --from=build /app/packages/audit-logger/node_modules ./packages/audit-logger/node_modules

RUN mkdir -p /data && chown -R node:node /data
USER node
WORKDIR /app/packages/audit-logger
EXPOSE 3005
CMD ["node", "dist/index.js"]
