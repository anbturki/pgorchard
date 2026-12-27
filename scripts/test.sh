#!/bin/sh
# Runs the end-to-end tests against the quickstart's own containers, on their own ports, and removes them.
set -eu
cd "$(dirname "$0")/.."

work="$(mktemp -d)"
env_file="$work/env"
export SERVER_PORT=3926 POSTGRES_PORT=3927 SHOP_SERVER_PORT=3928
export COMPOSE_PROJECT_NAME=pgorchard-test

compose() {
  docker compose --env-file "$env_file" \
    -f compose.yaml -f server/test/compose.yaml "$@"
}

finish() {
  status=$?
  [ "$status" -eq 0 ] || compose logs --tail 50 server shop-server || true
  compose down --volumes --remove-orphans >/dev/null 2>&1 || true
  rm -rf "$work"
  exit "$status"
}

sh scripts/setup.sh "$env_file"
trap finish EXIT
trap 'exit 130' INT TERM
if ! compose up --detach --build --wait; then
  compose logs --tail 30
  exit 1
fi
set -a
. "$env_file"
set +a
# An install runs the published image of its version. CI has the one built here stand in for it.
if [ -n "${CI:-}" ]; then
  version="$(node -p 'require("./client/package.json").version')"
  docker tag pgorchard:local "ghcr.io/anbturki/pgorchard:$version"
fi
bun test server/test
