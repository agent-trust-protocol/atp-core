# Each package installs from its own lockfile; the repository has no npm workspaces.
FROM node:24-alpine AS build
WORKDIR /app

RUN apk add --no-cache python3 python3-dev py3-setuptools make g++

COPY tsconfig.base.json tsconfig.json ./
COPY packages/did-atp ./packages/did-atp
COPY packages/shared ./packages/shared
COPY packages/permission-service ./packages/permission-service

RUN rm -rf packages/did-atp/dist packages/did-atp/node_modules packages/shared/dist packages/shared/node_modules packages/permission-service/dist packages/permission-service/node_modules && find packages -name "*.tsbuildinfo" -not -path "*/node_modules/*" -delete
RUN cd packages/did-atp && npm ci --no-audit --no-fund && npm run build
RUN cd packages/shared && npm ci --no-audit --no-fund && npm run build
RUN cd packages/permission-service && npm ci --no-audit --no-fund && npm run build
RUN test -f packages/permission-service/dist/index.js
RUN (cd packages/permission-service && npm prune --omit=dev --no-audit --no-fund) \
 && (cd packages/shared && npm prune --omit=dev --no-audit --no-fund) \
 && (cd packages/did-atp && npm prune --omit=dev --no-audit --no-fund)

FROM node:24-alpine AS production
WORKDIR /app
RUN apk add --no-cache curl

COPY --from=build /app/packages/did-atp/package.json ./packages/did-atp/package.json
COPY --from=build /app/packages/did-atp/dist ./packages/did-atp/dist
COPY --from=build /app/packages/did-atp/node_modules ./packages/did-atp/node_modules
COPY --from=build /app/packages/shared/package.json ./packages/shared/package.json
COPY --from=build /app/packages/shared/dist ./packages/shared/dist
COPY --from=build /app/packages/shared/node_modules ./packages/shared/node_modules
COPY --from=build /app/packages/permission-service/package.json ./packages/permission-service/package.json
COPY --from=build /app/packages/permission-service/dist ./packages/permission-service/dist
COPY --from=build /app/packages/permission-service/node_modules ./packages/permission-service/node_modules

RUN mkdir -p /data && chown -R node:node /data
USER node
WORKDIR /app/packages/permission-service
EXPOSE 3003
CMD ["node", "dist/index.js"]
