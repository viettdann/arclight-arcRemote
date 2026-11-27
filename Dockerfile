FROM oven/bun:1.4.5 AS build
WORKDIR /app
COPY . .
RUN bun install --frozen-lockfile
RUN bun run build
RUN bun run release:arcremote

FROM oven/bun:1.4.5-slim
WORKDIR /app
ENV NODE_ENV=production
COPY package.json bun.lock ./
COPY shared/package.json shared/package.json
COPY arcremote/package.json arcremote/package.json
COPY server/package.json server/package.json
COPY client/package.json client/package.json
RUN bun install --frozen-lockfile --production --filter '@arcremote/server' --filter '@arcremote/shared'
COPY shared shared
COPY server server
COPY --from=build /app/client/dist client/dist
COPY --from=build /app/dist /app/releases
ENV ARCREMOTE_RELEASES_DIR=/app/releases \
    SERVER_HOST=0.0.0.0 \
    SERVER_PORT=3000 \
    SERVER_DATA_DIR=/app/data
EXPOSE 3000
CMD ["bun", "server/src/main.ts"]
