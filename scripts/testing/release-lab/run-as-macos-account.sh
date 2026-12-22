#!/bin/bash
# Runs one release-lab script as the standard account of .github/actions/macos-standard-account, with
# that account's own checkout, Node.js and temporary folder and nothing else of the runner's
# environment.
#
#   run-as-macos-account.sh SCRIPT [ARGUMENT...]
set -euo pipefail
temp="$(sudo -u keikoqa getconf DARWIN_USER_TEMP_DIR)"
cd /Users/keikoqa/keiko
exec sudo -u keikoqa -H /usr/bin/env -i \
  HOME=/Users/keikoqa USER=keikoqa LOGNAME=keikoqa SHELL=/bin/zsh LANG=en_US.UTF-8 CI=true \
  TMPDIR="$temp" PATH=/Users/keikoqa/.local/node/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin \
  GITHUB_SHA="$GITHUB_SHA" GITHUB_RUN_ID="$GITHUB_RUN_ID" GITHUB_RUN_ATTEMPT="$GITHUB_RUN_ATTEMPT" \
  KEIKO_CUSTOMER_BUILD_COMMIT="${KEIKO_CUSTOMER_BUILD_COMMIT:-}" \
  node "$@"
