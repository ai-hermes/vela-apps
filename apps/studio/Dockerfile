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
# converter：固定上游 Open Artifacts v0.38.0（commit 09681343…），构建时校验
# commit，避免运行时拉取未固定代码。BFF 的 Markdown → Docs 转换 worker
# （server/convert-markdown.mjs）从这个 checkout 导入固定的
# readImport/docFromImport；依赖安装方式与 CI 测试 job 一致（npm ci，无需 UI 构建）。
# ---------------------------------------------------------------------------
FROM node:24-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8 AS converter
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates git \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /opt/open-artifacts
# The ref can be changed to exercise the guard. The expected commit is fixed.
ARG OPEN_ARTIFACTS_REF=v0.38.0
RUN git clone --depth 1 --branch "$OPEN_ARTIFACTS_REF" https://github.com/openartifactsai/open-artifacts.git . \
 && actual="$(git rev-parse HEAD)" \
 && expected=09681343eb3d8c4e5b17ce5836486336690f7bd6 \
 && if [ "$actual" != "$expected" ]; then \
      echo "Open Artifacts commit mismatch: expected $expected, got $actual" >&2; exit 1; \
    fi \
 && npm ci \
 && test -z "$(git status --porcelain --untracked-files=no)"

# ---------------------------------------------------------------------------
# runtime：单镜像同时跑 BFF + 静态 SPA（Node 24 原生跑 server/index.ts）。
# Markdown 转换要求 BFF 主机有 git 和固定版本、依赖已安装的 Open Artifacts
# checkout；这里直接内置（OPEN_ARTIFACTS_CHECKOUT=/opt/open-artifacts），
# 运行时不再拉取代码。
# ---------------------------------------------------------------------------
FROM node:24-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates git \
 && rm -rf /var/lib/apt/lists/*
ENV NODE_ENV=production \
    STUDIO_STATIC_DIR=/app/dist \
    PORT=8787 \
    HOST=0.0.0.0 \
    STUDIO_DB_SCHEMA=studio \
    OPEN_ARTIFACTS_CHECKOUT=/opt/open-artifacts
WORKDIR /app
COPY --from=build --chown=node:node /prod/node_modules ./node_modules
COPY --from=build --chown=node:node /repo/apps/studio/server ./server
COPY --from=build --chown=node:node /repo/apps/studio/shared ./shared
COPY --from=build --chown=node:node /repo/apps/studio/dist ./dist
COPY --from=build --chown=node:node /repo/apps/studio/package.json ./package.json
COPY --from=converter --chown=node:node /opt/open-artifacts /opt/open-artifacts
USER node
EXPOSE 8787
CMD ["node", "server/index.ts"]
