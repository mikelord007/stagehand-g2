# Production image: builds the dashboard + server, runs a single instance with SQLite on a volume.
FROM node:22-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/shared/package.json packages/shared/
COPY packages/fixtures/package.json packages/fixtures/
COPY apps/server/package.json apps/server/
COPY apps/hub/package.json apps/hub/
COPY apps/extension/package.json apps/extension/
RUN npm ci --no-audit --no-fund
COPY . .
RUN npm run build -w apps/hub && npm run build -w apps/server

FROM node:22-slim
ENV NODE_ENV=production \
    STAGEHAND_HOST=0.0.0.0 \
    STAGEHAND_PORT=8787 \
    STAGEHAND_DB_FILE=/data/stagehand.sqlite \
    STAGEHAND_HUB_DIST=/app/hub
WORKDIR /app/server
COPY --from=build /app/apps/server/package.json ./package.json
RUN npm install --omit=dev --no-audit --no-fund --ignore-scripts \
      @anthropic-ai/sdk@^1.14.0 @fastify/cors@^11.4.3 @fastify/static@^11.0.0 @fastify/websocket@^11.3.7 fastify@^5.12.8 zod@^4.6.7 \
    && rm package.json
COPY --from=build /app/apps/server/dist ./dist
COPY --from=build /app/apps/hub/dist /app/hub
VOLUME ["/data"]
EXPOSE 8787
USER node
CMD ["node", "--disable-warning=ExperimentalWarning", "dist/main.js"]
