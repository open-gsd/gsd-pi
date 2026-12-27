#!/usr/bin/env bash
# Restore dist/, pkg/dist and packages/*/dist from CI artifact tarball.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
ARCHIVE="${1:-ci-build-artifacts.tar.gz}"

if [ ! -f "$ARCHIVE" ]; then
  echo "::error::${ARCHIVE} not found"
  exit 1
fi

# Use extraction times so the later checkout does not make this build look stale.
tar xzmf "$ARCHIVE"
echo "ci-unpack-build-artifacts: restored from ${ARCHIVE}"

if [ ! -f dist/loader.js ]; then
  echo "::error::dist/loader.js missing after unpack"
  exit 1
fi

if [ "${RESTORE_WEB:-false}" = true ]; then
  for theme in pkg/dist/theme/{dark,light}.json; do
    if [ ! -f "$theme" ]; then
      echo "::error::$theme missing after unpack"
      exit 1
    fi
  done
  tar xzf ci-web.tar.gz
  if [ ! -f dist/web/standalone/server.js ]; then
    echo "::error::dist/web/standalone/server.js missing after unpack"
    exit 1
  fi
  if ! compgen -G 'native/addon/*.node' >/dev/null; then
    echo "::error::native addon missing after unpack"
    exit 1
  fi
fi
