# syntax=docker/dockerfile:1

# ---------------------------------------------------------------------------
# build：从仓库根目录构建（pnpm workspace）；全量依赖，构建 Vite SPA（dist/）并做一次 tsc --noEmit 类型检查
# ---------------------------------------------------------------------------
FROM node:24-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8 AS build
WORKDIR /repo
# 与仓库根 package.json 的 packageManager 保持一致
RUN npm install -g pnpm@11.20.0
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/studio/package.json apps/studio/tsconfig.json ./apps/studio/
RUN pnpm install --frozen-lockfile --filter vela-studio --ignore-scripts
COPY apps/studio/index.html apps/studio/vite.config.ts apps/studio/postcss.config.js ./apps/studio/
COPY apps/studio/src ./apps/studio/src
COPY apps/studio/server ./apps/studio/server
COPY apps/studio/shared ./apps/studio/shared
RUN pnpm --filter vela-studio run build \
 && pnpm --filter vela-studio deploy --prod --ignore-scripts /prod

# ---------------------------------------------------------------------------
# runtime：单镜像同时跑 BFF + 静态 SPA（Node 24 原生跑 server/index.ts）
# ---------------------------------------------------------------------------
FROM node:24-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8
ENV NODE_ENV=production \
    STUDIO_STATIC_DIR=/app/dist \
    PORT=8787 \
    HOST=0.0.0.0 \
    STUDIO_DB_SCHEMA=studio
WORKDIR /app
COPY --from=build --chown=node:node /prod/node_modules ./node_modules
COPY --from=build --chown=node:node /repo/apps/studio/server ./server
COPY --from=build --chown=node:node /repo/apps/studio/shared ./shared
COPY --from=build --chown=node:node /repo/apps/studio/dist ./dist
COPY --from=build --chown=node:node /repo/apps/studio/package.json ./package.json
USER node
EXPOSE 8787
CMD ["node", "server/index.ts"]
