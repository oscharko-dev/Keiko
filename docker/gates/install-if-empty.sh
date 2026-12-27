#!/usr/bin/env bash
# Makes a gates container ready for a repository command: refuses a stale image and installs the
# dependencies while the container's own volume is still empty.
set -euo pipefail

# The named image can predate a toolchain update; never qualify that stale runtime.
node scripts/check-runtime-toolchain.mjs --exact
if [[ ! -x node_modules/.bin/vitest ]]; then
  printf '▶ installing workspaces (first run in this container volume)\n'
  npm ci --ignore-scripts
fi
