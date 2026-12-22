#!/bin/bash
# Runs one release-lab script as a standard account, with that account's own Node.js, checkout and
# temporary folder and nothing else of the runner's environment.
#
#   run-as-macos-account.sh [--signed-in] SCRIPT [ARGUMENT...]
#
# The account is the one of .github/actions/macos-standard-account. macOS lets only the person at the
# desktop open a page in a browser, and nobody can sign in to a hosted machine. --signed-in therefore
# runs the script as the account at the desktop, which holds no administrator rights meanwhile.
set -euo pipefail
account=keikoqa
home=/Users/keikoqa
checkout=/Users/keikoqa/keiko
node_bin=/Users/keikoqa/.local/node/bin
signed_in=false
if [ "$1" = --signed-in ]; then
  shift
  signed_in=true
  account="$(stat -f %Su /dev/console)"
  if [ "$account" != "$(id -un)" ] || [ "${RUNNER_ENVIRONMENT:-}" != github-hosted ]; then
    echo "expected a disposable machine with its own account at the desktop" >&2
    exit 1
  fi
  home="$HOME"
  checkout="$GITHUB_WORKSPACE"
  node_bin="$(dirname "$(command -v node)")"
fi
temp="$(sudo -u "$account" getconf DARWIN_USER_TEMP_DIR)"
cd "$checkout"
run=(sudo -u "$account" -H /usr/bin/env -i
  HOME="$home" USER="$account" LOGNAME="$account" SHELL=/bin/zsh LANG=en_US.UTF-8 CI=true
  TMPDIR="$temp" PATH="$node_bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin"
  GITHUB_SHA="$GITHUB_SHA" GITHUB_RUN_ID="$GITHUB_RUN_ID" GITHUB_RUN_ATTEMPT="$GITHUB_RUN_ATTEMPT"
  KEIKO_CUSTOMER_BUILD_COMMIT="${KEIKO_CUSTOMER_BUILD_COMMIT:-}"
  node "$@")
if [ "$signed_in" = false ]; then exec "${run[@]}"; fi
# The administrator of this shell takes the rights away and gives them back. The script itself
# refuses to run for an account that still holds them.
# shellcheck disable=SC2016 # Expanded by the inner shell.
exec sudo /bin/bash -c '
  set -euo pipefail
  account="$1"
  shift
  trap "dseditgroup -o edit -a \"$account\" -t user admin" EXIT
  dseditgroup -o edit -d "$account" -t user admin
  dsmemberutil flushcache
  "$@"
' signed-in "$account" "${run[@]}"
