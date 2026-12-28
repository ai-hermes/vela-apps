#!/bin/sh
set -eu

if [ -n "${PERSONAL_TEST_DATABASE_URL:-}" ]; then
  exec node --test test/p0.test.js
fi

container=$(docker run --rm -d \
  -e POSTGRES_PASSWORD=personal-p0-test -p 127.0.0.1::5432 postgres:17-bookworm)
trap 'docker stop "$container" >/dev/null' EXIT
attempt=0
until docker exec "$container" pg_isready -h 127.0.0.1 -U postgres >/dev/null 2>&1; do
  attempt=$((attempt + 1))
  if [ "$attempt" -ge 30 ]; then
    docker logs "$container"
    exit 1
  fi
  sleep 1
done
docker exec "$container" psql -U postgres -v ON_ERROR_STOP=1 \
  -c "CREATE ROLE personal LOGIN PASSWORD 'local-personal-test'" \
  -c 'CREATE DATABASE personal OWNER personal' >/dev/null
address=$(docker port "$container" 5432/tcp)
export PERSONAL_TEST_DATABASE_URL="postgresql://personal:local-personal-test@$address/personal"
node --test test/p0.test.js
