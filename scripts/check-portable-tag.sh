#!/usr/bin/env bash
set -euo pipefail

test "$(git rev-parse HEAD)" = "$GITHUB_SHA"
test "$(git rev-list -n 1 "$RELEASE_TAG")" = "$GITHUB_SHA"
node <<'NODE'
const { version } = require("./package.json");
if (version.includes("-") || process.env.RELEASE_TAG !== `v${version}`) {
  throw new Error("Portable release staging requires the exact stable package tag.");
}
NODE
