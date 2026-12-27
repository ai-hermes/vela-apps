#!/bin/sh
set -eu

: "${OPEN_ARTIFACTS_CHECKOUT:?set to a built v0.38.0 checkout}"
: "${OA_DATA_DIR:?set to a dedicated temporary editor data directory}"
: "${STUDIO_DOCS_SECRET:?generate with openssl rand -hex 32}"
: "${STUDIO_PUBLIC_URL:?set to the loopback Studio origin}"

pin=09681343eb3d8c4e5b17ce5836486336690f7bd6
if [ "$(git -C "$OPEN_ARTIFACTS_CHECKOUT" rev-parse HEAD)" != "$pin" ] ||
   [ -n "$(git -C "$OPEN_ARTIFACTS_CHECKOUT" status --porcelain --untracked-files=no)" ]; then
  echo 'Build a clean Open Artifacts v0.38.0 checkout first.' >&2
  exit 1
fi
plugin_dir=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
editor_port=${STUDIO_DOCS_EDITOR_PORT:-4900}
plugins=$(node -e 'process.stdout.write(JSON.stringify([{use:process.argv[1],config:{studioOrigin:process.env.STUDIO_PUBLIC_URL,secret:{env:"STUDIO_DOCS_SECRET"}}}]))' "$plugin_dir/host-plugin.mjs")
cd "$OPEN_ARTIFACTS_CHECKOUT"
# Isolate inherited credentials and options. The shared key is only for the two servers.
exec env -i PATH="$PATH" STUDIO_DOCS_SECRET="$STUDIO_DOCS_SECRET" \
  OA_BIND=127.0.0.1 OA_PORT="$editor_port" OA_DATA_DIR="$OA_DATA_DIR" \
  OA_APP_ORIGIN="http://localhost:$editor_port" OA_CONTENT_ORIGIN="http://{id}.content.localhost:$editor_port" \
  OA_FRAME_ANCESTORS="http://localhost:$editor_port" \
  OA_AUTH='[]' OA_SIGNUP=open OA_ACCOUNT_LINKING=off OA_GUESTS=false OA_PUBLIC_ACCESS=false OA_SHARE_PEOPLE=none \
  OA_SAMPLE=off OA_MEDIA=off OA_PAGE_NETWORK=self OA_TYPES_PUBLISH=off OA_PLUGINS="$plugins" \
  node packages/host/src/node/main.ts serve
