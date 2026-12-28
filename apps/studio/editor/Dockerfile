# syntax=docker/dockerfile:1
# Build from the vela-apps repository root.
FROM node:24-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8 AS source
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
    fi

FROM source AS build
RUN npm ci && npm run build && npm prune --omit=dev

FROM node:24-bookworm-slim@sha256:115c0283a4266dd3efe6c0cd3841738842d8fd66fb8b4fd2eebbaee2ff7d27b8
WORKDIR /opt/open-artifacts
COPY --from=build /opt/open-artifacts/package.json ./
COPY --from=build /opt/open-artifacts/node_modules ./node_modules
COPY --from=build /opt/open-artifacts/packages ./packages
COPY --from=build /opt/open-artifacts/dist ./dist
COPY --from=source /opt/open-artifacts/artifact-types ./artifact-types
COPY --from=build /opt/open-artifacts/plugins/dsh ./plugins/dsh
COPY apps/studio/poc/open-artifacts/host-plugin.mjs /opt/vela/host-plugin.mjs
RUN install -d -o node -g node /var/lib/open-artifacts
ENV NODE_ENV=production \
    OA_BIND=0.0.0.0 \
    OA_PORT=4900 \
    OA_DATA_DIR=/var/lib/open-artifacts \
    TMPDIR=/var/lib/open-artifacts \
    OA_AUTH='[]' \
    OA_SIGNUP=open \
    OA_ACCOUNT_LINKING=off \
    OA_GUESTS=false \
    OA_PUBLIC_ACCESS=false \
    OA_SHARE_PEOPLE=none \
    OA_SAMPLE=off \
    OA_MEDIA=off \
    OA_PAGE_NETWORK=self \
    OA_TYPES_PUBLISH=off
USER node
EXPOSE 4900
CMD ["node", "packages/host/src/node/main.ts", "serve"]
