#!/usr/bin/env bash
# Pack dist/, pkg/dist and packages/*/dist for CI artifact upload.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
OUT="${1:-ci-build-artifacts.tar.gz}"

if [ ! -d dist ]; then
  echo "::error::dist/ missing — run pnpm run build:core first"
  exit 1
fi

paths=(dist pkg/dist)
for pkg_dist in packages/*/dist; do
  [ -d "$pkg_dist" ] && paths+=("$pkg_dist")
done
# Include the from-source native addon so downstream jobs (node22-smoke) can
# load it via GSD_NATIVE_PREFER_LOCAL=1 instead of the stale published binary.
[ -d native/addon ] && paths+=(native/addon)
# Keep Next.js links out of the portable archive. Linux needs the standalone
# server for integration tests and package validation.
test -f dist/web/standalone/server.js
tar czf ci-web.tar.gz dist/web
tar chzf "$OUT" --exclude=dist/web "${paths[@]}"
echo "ci-pack-build-artifacts: packed ${#paths[@]} path(s) into ${OUT} ($(du -h "$OUT" | cut -f1))"
