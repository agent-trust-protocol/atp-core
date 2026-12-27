# Each package installs from its own lockfile; the repository has no npm workspaces.
FROM node:24-alpine AS build
WORKDIR /app

RUN apk add --no-cache python3 python3-dev py3-setuptools make g++

COPY tsconfig.base.json tsconfig.json ./
COPY packages/monitoring-service ./packages/monitoring-service

RUN rm -rf packages/monitoring-service/dist packages/monitoring-service/node_modules && find packages -name "*.tsbuildinfo" -not -path "*/node_modules/*" -delete
RUN cd packages/monitoring-service && npm ci --no-audit --no-fund && npm run build
RUN test -f packages/monitoring-service/dist/index.js
RUN (cd packages/monitoring-service && npm prune --omit=dev --no-audit --no-fund)

FROM node:24-alpine AS production
WORKDIR /app
RUN apk add --no-cache curl sqlite

COPY --from=build /app/packages/monitoring-service/package.json ./packages/monitoring-service/package.json
COPY --from=build /app/packages/monitoring-service/dist ./packages/monitoring-service/dist
COPY --from=build /app/packages/monitoring-service/node_modules ./packages/monitoring-service/node_modules

RUN mkdir -p /data && chown -R node:node /data
USER node
# The service writes monitoring.db to its working directory, so that must be writable by node.
WORKDIR /data
ENV ATP_MONITORING_PORT=3005
EXPOSE 3005
CMD ["node", "/app/packages/monitoring-service/dist/index.js"]
