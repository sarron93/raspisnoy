FROM node:22.24.0-bookworm-slim AS base
RUN apt-get update \
    && apt-get install -y --no-install-recommends openssl ca-certificates \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app

FROM base AS build
COPY package.json package-lock.json ./
# Generate the client once, after the schema has been copied.
RUN --mount=type=cache,target=/root/.npm \
    --mount=type=cache,target=/root/.cache/prisma \
    PRISMA_SKIP_POSTINSTALL_GENERATE=true npm ci --prefer-offline --no-fund --no-audit --fetch-timeout=60000
COPY tsconfig.json ./
COPY prisma/ ./prisma/
COPY src/ ./src/
COPY games/ ./games/
RUN --mount=type=cache,target=/root/.cache/prisma \
    npm run build && npm prune --omit=dev --no-audit --no-fund

FROM base AS runtime
ENV NODE_ENV=production
COPY --from=build /app/package*.json ./
COPY --from=build /app/node_modules/ ./node_modules/
COPY --from=build /app/dist/ ./dist/
COPY --from=build /app/prisma/ ./prisma/
COPY public/ ./public/
USER node
EXPOSE 3000
CMD ["sh", "-c", "npm run db:migrate && exec node dist/src/server.js"]
