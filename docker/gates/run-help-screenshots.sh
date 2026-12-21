#!/usr/bin/env bash
# Produces the window pictures for the handbook in the gates image (Issue #4652). Started by
# `npm run generate:help-screenshots`, which passes the checkout's file list on standard input.
#
# The images are captured from a copy of the checkout inside the container: a build on the bind mount
# is many times slower on macOS and Windows, and it would replace the host's dist/ output.
set -euo pipefail

node scripts/check-runtime-toolchain.mjs --exact

work="$(mktemp -d /home/node/help-screenshots.XXXXXX)"
output="$(mktemp -d /tmp/help-screenshots.XXXXXX)"
tar --create --file - --null --verbatim-files-from --files-from - | tar --extract --file - --directory "$work"
cd "$work"

step() {
  printf '\n\033[1m▶ %s\033[0m\n' "$1"
  shift
  "$@"
}

step "install workspaces" npm ci --ignore-scripts --no-audit --no-fund
step "install Chromium" npx --ignore-scripts playwright install chromium
step "build Keiko" npm run build
step "prepare the command line" npm run prepare:bin
step "build the UI" npm run build:ui
export KEIKO_HELP_SCREENSHOT_DIR="$output"
step "capture the help screenshots" \
  npx --ignore-scripts playwright test --config tests/e2e/help-screenshots/playwright.config.ts

# The handbook names the Keiko version its pictures show (#4711).
node --print 'require("./package.json").version' > "$output/keiko-version.txt"

# Only a complete run replaces the images, and it replaces all of them: no older image survives.
target=/repo/tests/e2e/help-screenshots/output
rm -rf "$target"
cp -R "$output" "$target"
