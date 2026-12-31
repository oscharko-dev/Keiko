#!/usr/bin/env bash
set -euo pipefail

# The explicit exit matters: the bash 3.2 of a Mac runner does not stop on a failed [[ ]] by itself.
[[ "$(git rev-parse HEAD)" = "$GITHUB_SHA" ]] || exit 1
[[ "$(git rev-list -n 1 "$RELEASE_TAG")" = "$GITHUB_SHA" ]] || exit 1
node <<'NODE'
const { version } = require("./package.json");
if (version.includes("-") || process.env.RELEASE_TAG !== `v${version}`) {
  throw new Error("Portable release staging requires the exact stable package tag.");
}
NODE
