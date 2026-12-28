#!/usr/bin/env bash
# Classify changed files for CI path gating. Writes booleans to GITHUB_OUTPUT when set.
set -euo pipefail

EVENT_NAME="${EVENT_NAME:-${GITHUB_EVENT_NAME:-pull_request}}"
PR_BASE_SHA="${PR_BASE_SHA:-${GITHUB_EVENT_PULL_REQUEST_BASE_SHA:-}}"
PUSH_BEFORE_SHA="${PUSH_BEFORE_SHA:-${GITHUB_EVENT_BEFORE:-}}"
HEAD_SHA="${HEAD_SHA:-${GITHUB_SHA:-HEAD}}"

case "$EVENT_NAME" in
  pull_request) BASE="$PR_BASE_SHA" ;;
  push) BASE="$PUSH_BEFORE_SHA" ;;
  *) BASE="${CI_DIFF_REF:-origin/main}" ;;
esac

# Only known documentation can skip the heavy jobs. New build inputs and
# source directories should get coverage without a classifier update.
is_core_file() {
  case "$1" in
    # Unit tests read these files, and the package also ships README.md.
    README.md|docs/dev/state-db-cutover-projection-contract.md|docs/dev/what-is-pi/15-pi-packages-the-ecosystem.md) return 0 ;;
    docs/*|gitbook/*|mintlify-docs/*|plans/*|.plans/*|.project/*)
      case "$1" in
        *.md|*.mdx|*.txt|*.png|*.jpg|*.svg) return 1 ;;
      esac ;;
    */*) return 0 ;;
    *.md|*.mdx|screenshot-context-breakdown.jpg) return 1 ;;
  esac
  return 0
}

is_web_file() {
  case "$1" in
    web/*) return 0 ;;
    *) return 1 ;;
  esac
}

is_portability_file() {
  case "$1" in
    # The weekly model catalog refresh changes only generated data.
    packages/pi-ai/src/models.generated.ts|packages/pi-ai/src/providers/*.models.ts|packages/pi-ai/src/providers/data/*) return 1 ;;
    scripts/pi-overlay/packages/pi-ai/src/models.generated.ts|scripts/pi-overlay/packages/pi-ai/src/providers/*.models.ts|scripts/pi-overlay/packages/pi-ai/src/providers/data/*) return 1 ;;
    # The Pi engine has its own shell, path and terminal code for Windows.
    packages/pi-*/src/*|scripts/pi-overlay/*) return 0 ;;
    native/*|packages/native/*|packages/pi-tui/native/*|src/loader*|src/native*|src/rtk*|scripts/install/rtk-archive*|scripts/install/rtk-release*|scripts/install/deps.js|src/tests/rtk-archive.test.ts|src/tests/windows-*|src/tests/integration/web-mode-windows-hide.test.ts|src/resources/extensions/gsd/validate-directory*|src/resources/extensions/gsd/tests/validate-directory.test.ts|src/resources/extensions/gsd/flat-phase-migration.ts|src/resources/extensions/gsd/managed-projection-history.ts|src/resources/extensions/gsd/tests/dispatch-during-migration.test.ts|src/resources/extensions/gsd/tests/flat-phase-migration.test.ts|src/resources/extensions/gsd/auto-worktree*|src/resources/extensions/gsd/workflow-mcp*|tsconfig*.json) return 0 ;;
    packages/*/tsconfig.json) return 0 ;;
    *) return 1 ;;
  esac
}

is_windows_e2e_file() {
  case "$1" in
    tests/e2e/*|src/loader*|src/rtk*|src/native*|src/resources/extensions/gsd/gsd-db*|src/resources/extensions/gsd/extension-host*|src/resources/extensions/gsd/auto-worktree*|src/resources/extensions/gsd/workflow-mcp*|packages/native/*|native/*|tsconfig*.json) return 0 ;;
    packages/*/tsconfig.json) return 0 ;;
    *) return 1 ;;
  esac
}

is_native_attended_file() {
  case "$1" in
    src/resources/extensions/gsd/coordination-maintenance*.ts|src/resources/extensions/gsd/coordination-same-machine-facts.ts|src/resources/extensions/gsd/coordination-maintenance-*.ts|src/coordination-maintenance*.ts|src/resources/extensions/gsd/db/engine.ts|src/resources/extensions/gsd/db-adapter.ts|src/tests/coordination-maintenance-attended*.test.ts|scripts/build-native-fixture-package.mjs|scripts/__tests__/build-native-fixture-package.test.mjs|packages/native/*|native/*|.github/workflows/native-attended.yml) return 0 ;;
    *) return 1 ;;
  esac
}

is_docker_file() {
  case "$1" in
    .dockerignore|.npmignore|Dockerfile|docker/*|tests/e2e/docker/*|scripts/install.js|scripts/link-workspace-packages.cjs|scripts/prepack-resolve-workspace.cjs|scripts/postpack-restore-workspace.cjs|scripts/validate-pack.js|native/npm/*/package.json) return 0 ;;
    *) return 1 ;;
  esac
}

write_output() {
  echo "$1=$2"
  if [ -n "${GITHUB_OUTPUT:-}" ]; then
    echo "$1=$2" >> "$GITHUB_OUTPUT"
  fi
}

# Keep NUL delimiters out of shell variables and check Git's exit status
# before reading any paths. A rename needs both the deletion and addition.
paths=$(mktemp)
trap 'rm -f "$paths"' EXIT
if [ -z "$BASE" ] || [ "$BASE" = "0000000000000000000000000000000000000000" ] ||
   ! git diff --no-renames --name-only -z --no-relative --ignore-submodules=none --end-of-options "$BASE" "$HEAD_SHA" -- > "$paths" ||
   [ ! -s "$paths" ]; then
  echo "::warning::Missing base, failed diff or empty comparison. Running all checks."
  HEAVY_CODE=true
  WEB=true
  PORTABILITY=true
  WINDOWS_E2E=true
  DOCKER=true
  NATIVE_ATTENDED=true
else
  HEAVY_CODE=false
  WEB=false
  PORTABILITY=false
  WINDOWS_E2E=false
  DOCKER=false
  NATIVE_ATTENDED=false
  while IFS= read -r -d '' file; do
    printf 'Changed: %q\n' "$file"
    if is_core_file "$file"; then HEAVY_CODE=true; fi
    if is_web_file "$file"; then WEB=true; fi
    if is_portability_file "$file"; then PORTABILITY=true; fi
    if is_windows_e2e_file "$file"; then WINDOWS_E2E=true; fi
    if is_docker_file "$file"; then DOCKER=true; fi
    if is_native_attended_file "$file"; then NATIVE_ATTENDED=true; fi
    case "$file" in
      pnpm-lock.yaml|pnpm-workspace.yaml|.npmrc)
        WEB=true
        PORTABILITY=true
        WINDOWS_E2E=true
        DOCKER=true ;;
    esac
  done < "$paths"
fi

write_output heavy-code-changed "$HEAVY_CODE"
write_output web-changed "$WEB"
write_output portability-changed "$PORTABILITY"
write_output windows-e2e-changed "$WINDOWS_E2E"
write_output docker-changed "$DOCKER"
write_output native-attended-changed "$NATIVE_ATTENDED"
