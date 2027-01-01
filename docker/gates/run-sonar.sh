#!/usr/bin/env bash
# Runs a real SonarJS analysis of the working tree against a local, self-hosted SonarQube and prints
# the findings that land on files this branch changed. See docs/qa/local-sonar.md.
#
#   ./docker/gates/run-sonar.sh              # findings on files changed against origin/dev
#   ./docker/gates/run-sonar.sh --all        # every finding in the project
#   ./docker/gates/run-sonar.sh --base main  # diff against a different base
#   ./docker/gates/run-sonar.sh --new-lines  # only findings on lines added since the base
#   ./docker/gates/run-sonar.sh --stop       # stop this repository/port's server
#   ./docker/gates/run-sonar.sh --check-types  # only verify the scanner can resolve types (exit 0 or 2)
#
# Exit status is 1 when a finding lands on a changed file, so this is usable as a pre-push guard.
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
sonar_port="${KEIKO_LOCAL_SONAR_PORT:-9234}"
if [[ ! "${sonar_port}" =~ ^[0-9]+$ ]] ||
  ((10#${sonar_port} < 1024 || 10#${sonar_port} > 65535)); then
  printf 'KEIKO_LOCAL_SONAR_PORT must be an integer from 1024 through 65535\n' >&2
  exit 2
fi
host="http://127.0.0.1:${sonar_port}"
# The SonarJS bridge heap. The default fits Docker Desktop's common 8 GiB VM; a whole-project scan
# (a changed path no exact inclusion can express) needs more on this repository, so a machine with a
# larger VM may raise it (PR #3678: 4608 MiB ran out of memory on 7,488 indexed files).
node_maxspace="${KEIKO_LOCAL_SONAR_NODE_MAXSPACE:-4608}"
if [[ ! "${node_maxspace}" =~ ^[0-9]+$ ]] ||
  ((10#${node_maxspace} < 1024 || 10#${node_maxspace} > 65536)); then
  printf 'KEIKO_LOCAL_SONAR_NODE_MAXSPACE must be an integer from 1024 through 65536 (MiB)\n' >&2
  exit 2
fi

# Worktrees of one repository share the server and its administrator credential. A checkout-local
# credential file cannot represent that server-global password: the second worktree would generate
# a different password and receive a 401 forever. Different clones and alternate ports receive
# isolated Compose projects and volumes; setting another port is therefore enough to run beside an
# already-active local analyzer without stopping it or deleting its state.
git_common_dir="$(git -C "${repo_root}" rev-parse --path-format=absolute --git-common-dir)"
repository_id="$(printf '%s' "${git_common_dir}" | node -e 'const { createHash } = require("node:crypto");
let s = "";
process.stdin.on("data", (d) => (s += d)).on("end", () => {
  process.stdout.write(createHash("sha256").update(s).digest("hex").slice(0, 12));
});')"
original_compose_project="${COMPOSE_PROJECT_NAME:-}"
compose_project="${COMPOSE_PROJECT_NAME:-keiko-sonar-${repository_id}-${sonar_port}}"
export COMPOSE_PROJECT_NAME="${compose_project}"
compose=(docker compose -f "${repo_root}/docker/gates/sonar-compose.yml")

# Several checkouts may still scan concurrently against their shared server. A shared project key
# would let one checkout's upload overwrite the state another checkout is about to query, and a
# shared token name would let one provisioning revoke a token another scan is still using
# mid-flight (observed as an unexplained 401 at report upload). Namespacing both by the checkout
# path keeps concurrent runs fully independent.
checkout_id="$(printf '%s' "${repo_root}" | node -e 'const { createHash } = require("node:crypto");
let s = "";
process.stdin.on("data", (d) => (s += d)).on("end", () => {
  process.stdout.write(createHash("sha256").update(s).digest("hex").slice(0, 12));
});')"
project="keiko-local-${checkout_id}"
readonly changed_scope="changed"
analysis_scope="${changed_scope}"
report_scope="${changed_scope}"
base="origin/dev"
action="scan"
new_lines=0

while [[ $# -gt 0 ]]; do
  argument="$1"
  case "${argument}" in
    --all)
      analysis_scope="all"
      report_scope="all"
      ;;
    --stop) action="stop" ;;
    --new-lines) new_lines=1 ;;
    --check-types) action="check-types" ;;
    --base)
      base="${2:?--base needs a ref}"
      shift
      ;;
    *)
      printf 'unknown argument: %s\n' "${argument}" >&2
      exit 2
      ;;
  esac
  shift
done

if [[ "${action}" == "stop" ]]; then
  "${compose[@]}" stop
  exit 0
fi

# SonarJS resolves types through TypeScript. Several rules (S2871 and S4043 on an array typed by a
# Node API, among others) are silent when the type of an expression cannot be resolved, so a scan
# without installed dependencies and built workspace packages passes on defects the CI analysis (and
# a checkout that has them) reports. A git worktree has an empty node_modules (the gates container's
# dependencies live in a named volume), which is exactly that case. The runner therefore refuses to
# scan until the scanner can see them, and mounts a populated gates volume when one is available.
# Incident: a vault-prune sort passed here from a worktree and was flagged for the same commit from
# a checkout with node_modules (#4351).
gates_project_requested="${KEIKO_GATES_COMPOSE_PROJECT:-${original_compose_project:-keiko-gates}}"
node_modules_volume=""
if [[ ! -f "${repo_root}/node_modules/@types/node/package.json" ]]; then
  candidates=()
  [[ -n "${KEIKO_LOCAL_SONAR_NODE_MODULES_VOLUME:-}" ]] &&
    candidates+=("${KEIKO_LOCAL_SONAR_NODE_MODULES_VOLUME}")
  candidates+=("${gates_project_requested}_gates-node-modules" "keiko-gates_gates-node-modules")
  for candidate in "${candidates[@]}"; do
    if docker volume inspect "${candidate}" >/dev/null 2>&1 &&
      "${compose[@]}" run --rm --no-deps -v "${candidate}:/nm:ro" --entrypoint sh scanner \
        -c 'test -f /nm/@types/node/package.json && test -L /nm/@oscharko-dev/keiko-contracts' \
        >/dev/null 2>&1; then
      node_modules_volume="${candidate}"
      break
    fi
  done
  if [[ -z "${node_modules_volume}" ]]; then
    printf 'local-sonar: FAIL - no installed dependencies are visible to the scanner.\n' >&2
    printf '  SonarJS cannot resolve types without node_modules, so type-dependent rules (S2871, S4043, ...)\n' >&2
    printf '  would stay silent and this run could PASS on code CI reports. Not scanning.\n' >&2
    printf '  Fix one of: (1) npm ci && npm run build:packages in this checkout, or (2) run\n' >&2
    printf '  docker compose -f docker/gates/docker-compose.yml run --rm gates \\\n' >&2
    printf '    bash -c "npm ci --ignore-scripts && npm run build:packages"\n' >&2
    printf '  once and set KEIKO_LOCAL_SONAR_NODE_MODULES_VOLUME to its\n' >&2
    printf '  <compose project>_gates-node-modules volume. See docs/qa/local-sonar.md.\n' >&2
    exit 2
  fi
  printf 'local-sonar: node_modules not in the checkout; mounting volume %s for type resolution\n' \
    "${node_modules_volume}" >&2
fi
# A scan builds what it needs where the dependencies are in the checkout; --check-types only looks. The
# marker stays behind a build that failed or was stopped, so partly built packages are never scanned.
# It lives in the checkout's Git directory: `npm ci` removes node_modules.
build_pending="$(git -C "${repo_root}" rev-parse --path-format=absolute --git-dir)/keiko-sonar-build-pending"
built() {
  # With a gates volume the packages are built in the container, which the marker knows nothing about.
  [[ -f "${repo_root}/packages/keiko-contracts/dist/index.d.ts" ]] &&
    [[ -n "${node_modules_volume}" || ! -f "${build_pending}" ]]
}
if ! built && [[ "${action}" != "check-types" && -z "${node_modules_volume}" ]]; then
  printf 'local-sonar: building the workspace packages first\n'
  : >"${build_pending}"
  if ! (cd "${repo_root}" && npm run build:packages); then
    printf 'local-sonar: FAIL - the workspace packages did not build; not scanning.\n' >&2
    exit 2
  fi
  rm -f "${build_pending}"
fi
if ! built; then
  printf 'local-sonar: FAIL - workspace packages are not built (packages/keiko-contracts/dist is missing\n' >&2
  printf '  or a build did not finish: `npm run gates:sonar` builds again).\n' >&2
  printf '  Cross-package types would not resolve and type-dependent rules would stay silent.\n' >&2
  printf '  Run: npm run build:packages (inside the gates container when node_modules is a volume).\n' >&2
  exit 2
fi

if [[ "${action}" == "check-types" ]]; then
  printf 'local-sonar: types resolve (node_modules %s, packages built).\n' \
    "${node_modules_volume:-in the checkout}"
  exit 0
fi

say() {
  local heading="$1"
  printf '\n\033[1m▶ %s\033[0m\n' "${heading}"
}

# No request to the local server may block forever: an unbounded call turns the readiness loop into
# a hang that never reaches its own failure path, and a pre-push gate that hangs is a gate nobody
# runs. Generous enough for a cold server, finite in every case.
curl_opts=(--connect-timeout 5 --max-time 120)
ask() { curl -fsS "${curl_opts[@]}" "$@"; }

say "Starting the local SonarQube (first run pulls the image and takes a few minutes)"
"${compose[@]}" up -d sonarqube

# Waiting from the host rather than with a container healthcheck: the SonarQube image carries no
# wget, curl, bash or python, so nothing inside it can probe its own port.
# A newer pinned image finds the previous version's schema in the persisted data volume and halts at
# DB_MIGRATION_NEEDED. The embedded H2 database cannot be migrated ("Upgrade is not supported on
# embedded database"), and that volume holds only this disposable local analysis cache, so the runner
# recreates it once for the pinned version instead of failing as "not ready". The admin credential
# file survives and is re-provisioned below against the fresh server.
printf '  waiting for the server'
data_recreated=false
for _ in $(seq 1 120); do
  # A server that is still starting refuses or drops the connection, so curl fails; under
  # `set -e -o pipefail` that failure must read as "not up yet", never end the run (cold start).
  server_status="$(ask "${host}/api/system/status" 2>/dev/null | sed -n 's/.*"status":"\([A-Z_]*\)".*/\1/p')" ||
    server_status=""
  if [[ "${server_status}" == "UP" ]]; then
    printf ' up\n'
    break
  fi
  if [[ "${server_status}" == "DB_MIGRATION_NEEDED" && "${data_recreated}" == false ]]; then
    printf '\n  the analysis cache belongs to an older SonarQube; recreating it for the pinned version\n'
    "${compose[@]}" rm --stop --force sonarqube
    docker volume rm "${compose_project}_sonar-data"
    "${compose[@]}" up -d sonarqube
    data_recreated=true
    printf '  waiting for the server'
  fi
  printf '.'
  sleep 5
done
if [[ "$(ask "${host}/api/system/status" 2>/dev/null | sed -n 's/.*"status":"\([A-Z]*\)".*/\1/p')" != "UP" ]]; then
  printf '\n\033[31m✘ SonarQube did not become ready at %s\033[0m\n' "${host}" >&2
  exit 1
fi

# SonarQube ships with admin/admin and refuses API use until that password is changed. The
# replacement is GENERATED, never written into this file: a credential in a tracked script is a
# credential regardless of how local the server is, and it would be copied into the next repository
# that borrows this lane. It lives in the git directory, which is untracked by construction.
say "Provisioning a local analysis token"
instance_id="$(printf '%s' "${compose_project}:${sonar_port}" | node -e 'const { createHash } = require("node:crypto");
let s = "";
process.stdin.on("data", (d) => (s += d)).on("end", () => {
  process.stdout.write(createHash("sha256").update(s).digest("hex").slice(0, 12));
});')"
credentials="${git_common_dir}/keiko-local-sonar-${instance_id}"
if [[ ! -f "${credentials}" ]]; then
  # Satisfies SonarQube's policy (upper, lower, digit, special) without ever being predictable.
  # The restrictive mask stays in the subshell: left set, the `.keiko` directories written further
  # down are closed to the scanner's own user, and the analysis fails on Linux.
  (umask 077 && printf 'K%s-a1!\n' "$(LC_ALL=C tr -dc 'A-Za-z0-9' </dev/urandom | head -c 24)" > "${credentials}")
fi
password="$(cat "${credentials}")"

if [[ "$(ask -u "admin:${password}" "${host}/api/authentication/validate" 2>/dev/null)" == '{"valid":true}' ]]; then
  printf '  credentials already provisioned\n'
else
  # Not swallowed: a bootstrap that fails here resurfaces three steps later as an unexplained 401,
  # and the reader then debugs the wrong thing.
  if ! change="$(ask -u admin:admin -X POST \
    "${host}/api/users/change_password?login=admin&previousPassword=admin&password=${password}" 2>&1)"; then
    printf '\033[31m✘ could not reach %s to provision credentials: %s\033[0m\n' "${host}" "${change}" >&2
    printf '   If this server was provisioned with different credentials, remove %s and the\n' "${credentials}" >&2
    printf '   sonar-data volume, then re-run.\n' >&2
    exit 1
  fi
  case "${change}" in
    "") : ;;
    *)
      printf '\033[31m✘ SonarQube rejected the local password: %s\033[0m\n' "${change}" >&2
      exit 1
      ;;
  esac
fi

# SonarCloud analyses this repository with the built-in "Sonar way comprehensive" profile for every
# language, while a fresh SonarQube defaults to the smaller "Sonar way core". Left at core, the
# local gate silently skips rules SonarCloud enforces (S9381 and S9382 among them, PR #4288), so the
# runner selects the same built-in profile and fails closed when the pinned image lacks it.
readonly cloud_profile="Sonar way comprehensive"
for language in js ts css json yaml docker py web xml text secrets; do
  if ! ask -o /dev/null -u "admin:${password}" -X POST --data-urlencode "language=${language}" \
    --data-urlencode "qualityProfile=${cloud_profile}" "${host}/api/qualityprofiles/set_default"; then
    printf '\033[31m✘ could not select the %s profile "%s" on %s\033[0m\n' \
      "${language}" "${cloud_profile}" "${host}" >&2
    exit 1
  fi
done

# One named token, revoked before it is re-issued. A fresh timestamped token per run would pile up
# credentials in the persisted volume forever.
token_name="keiko-local-gate-${checkout_id}"
ask -o /dev/null -u "admin:${password}" -X POST \
  "${host}/api/user_tokens/revoke?name=${token_name}" 2>/dev/null || true
token="$(ask -u "admin:${password}" -X POST \
  "${host}/api/user_tokens/generate?name=${token_name}" |
  node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{process.stdout.write(JSON.parse(s).token??"")}catch{process.stdout.write("")}})')"

if [[ -z "${token}" ]]; then
  printf '\033[31m✘ could not obtain a local analysis token from %s\033[0m\n' "${host}" >&2
  exit 1
fi

# Analysing the whole monorepo takes half an hour, and a gate nobody runs is not a gate. The default
# analyses ONLY the files this branch changed, which is the pre-push question and takes seconds; the
# rules this exists to catch (S7755, S7778, S7786, S7776) are single-file rules, so nothing is lost.
# `--all` analyses and reports everything when a whole-project picture is what you want.
source_inclusions=""
test_inclusions=""
changed_json="[]"
changed_count="0"
if [[ "${report_scope}" == "${changed_scope}" ]]; then
  # The scan sees the working tree, so its scope must include all three sources of change: commits
  # against the selected base, staged/unstaged tracked changes against HEAD, and untracked files.
  # Keep Git's NUL framing until Node has decoded and deduplicated the union; a newline in a path
  # must never turn into two apparently safe inclusions.
  if ! git -C "${repo_root}" rev-parse --verify "${base}^{commit}" >/dev/null 2>&1; then
    printf '\033[33m! base %s cannot be resolved — the diff cannot be determined\033[0m\n' "${base}"
    printf '  analysis and verdict cover the whole project\n'
    analysis_scope="all"
    report_scope="all"
  else
    changed_json="$(
      {
        git -C "${repo_root}" diff -z --name-only --diff-filter=ACMR "${base}...HEAD"
        git -C "${repo_root}" diff -z --name-only --diff-filter=ACMR HEAD
        git -C "${repo_root}" ls-files -z --others --exclude-standard
      } | node -e 'const chunks = [];
process.stdin.on("data", (chunk) => chunks.push(chunk)).on("end", () => {
  const bytes = Buffer.concat(chunks);
  const input = bytes.toString("utf8");
  const paths = [...new Set(input.split("\0").filter(Boolean))].sort();
  if (!Buffer.from(input, "utf8").equals(bytes)) paths.push("\n");
  process.stdout.write(JSON.stringify(paths));
});'
    )"
    changed_count="$(printf '%s' "${changed_json}" | node -e 'let s = "";
process.stdin.on("data", (d) => (s += d)).on("end", () => {
  process.stdout.write(String(JSON.parse(s).length));
});')"
    unsafe_path="$(printf '%s' "${changed_json}" |
      node "${repo_root}/scripts/sonar-analysis-scope.mjs" --needs-full-scan)"
  fi

  if [[ "${report_scope}" == "all" ]]; then
    :
  elif [[ "${changed_count}" == "0" ]]; then
    printf '\033[33m! no diff against %s — exact Sonar inclusions would be empty\033[0m\n' "${base}"
    printf '  analysis covers the whole project; verdict remains filtered to 0 changed files\n'
    analysis_scope="all"
  elif [[ "${unsafe_path}" == "yes" ]]; then
    printf '\033[33m! a changed path cannot be represented as an exact Sonar inclusion\033[0m\n'
    printf '  analysis covers the whole project; verdict remains filtered to %s changed file(s)\n' \
      "${changed_count}"
    analysis_scope="all"
  else
    partition_json="$(printf '%s' "${changed_json}" |
      node "${repo_root}/scripts/sonar-analysis-scope.mjs" --partition-inclusions)"
    source_inclusions="$(printf '%s' "${partition_json}" | node -e 'let s = "";
process.stdin.on("data", (d) => (s += d)).on("end", () => {
  process.stdout.write(JSON.parse(s).sources.join(","));
});')"
    test_inclusions="$(printf '%s' "${partition_json}" | node -e 'let s = "";
process.stdin.on("data", (d) => (s += d)).on("end", () => {
  process.stdout.write(JSON.parse(s).tests.join(","));
});')"
    excluded_count="$(printf '%s' "${partition_json}" | node -e 'let s = "";
process.stdin.on("data", (d) => (s += d)).on("end", () => {
  process.stdout.write(String(JSON.parse(s).excluded.length));
});')"
    printf '  scoped analysis and verdict to %s changed file(s)\n' "${changed_count}"
    # The scanner command line replaces sonar.exclusions below; the partition already applied the
    # project's own exclusions, so a file SonarCloud never analyses is named here and not scanned.
    if [[ "${excluded_count}" != "0" ]]; then
      printf '  %s changed file(s) not analysed: excluded in sonar-project.properties, as in SonarCloud\n' \
        "${excluded_count}"
    fi
    # The configured root tsconfig owns about 6,400 files, and SonarJS builds the whole program of
    # every tsconfig that owns an analysed file: one changed file under src/, tests/ or
    # packages/*/src ran the bridge out of its heap. Programs rooted at the changed files keep the
    # owner's compiler options and ambient declarations, so those files resolve the same types.
    trap 'node "${repo_root}/scripts/local-sonar-typescript-programs.mjs" --remove "${checkout_id}" >/dev/null 2>&1 || true' EXIT
    if changed_tsconfigs="$(printf '%s' "${changed_json}" |
      node "${repo_root}/scripts/local-sonar-typescript-programs.mjs" --write "${checkout_id}")"; then
      if [[ -n "${changed_tsconfigs}" ]]; then
        printf '  type information from changed-file programs: %s\n' "${changed_tsconfigs}"
      fi
    else
      changed_tsconfigs=""
      printf '\033[33m! changed-file TypeScript programs could not be prepared\033[0m\n'
      printf '  type information comes from the configured tsconfigs (a large program may need more heap)\n'
    fi
  fi
fi

# Bind the post-scan wait to THIS submission. Preferred binding: the ceTaskId the scanner writes
# into .scannerwork/report-task.txt. Observed fallback (this file does not always survive the
# container): the CE task id visible BEFORE the scan — a new submission must show a DIFFERENT id.
# A stale report-task.txt from an earlier run must not bind us to an old task, so clear it first.
# On a never-analysed project (fresh server volume) this endpoint 404s; under `set -eo pipefail`
# that must yield an empty baseline — any new task id then counts as this submission — instead of
# silently killing the whole run before "Analysing".
rm -rf "${repo_root}/.scannerwork"
baseline_task="$(ask -u "${token}:" "${host}/api/ce/component?component=${project}" 2>/dev/null |
  node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{process.stdout.write(JSON.parse(s).current?.id??"")}catch{process.stdout.write("")}})' || true)"

say "Analysing"
# sonar.projectKey is deliberately NOT the real project key: nothing here may be mistaken for, or
# uploaded over, the organisation's analysis. Coverage is not supplied on purpose — coverage has its
# own gate (`check:coverage:new-code`) and importing it here would double the runtime for no signal.
# Override the shared CI LCOV setting: concurrent coverage runs may replace those report files.
# An array, not an unquoted expansion: a changed path containing a space would otherwise split into
# two arguments and silently scan the wrong scope.
scanner_args=()
if [[ "${analysis_scope}" == "${changed_scope}" ]]; then
  # A path present in sonar.test.inclusions is classified as test code. Giving both properties the
  # same union therefore suppresses main-code rules on production files. Keep the inventories
  # disjoint and use an excluded sentinel when either side is empty so the scan stays bounded.
  empty_source_inclusion=".keiko/local-sonar-empty-source-${checkout_id}"
  empty_test_inclusion=".keiko/local-sonar-empty-test-${checkout_id}"
  scanner_args+=(
    "-Dsonar.inclusions=${source_inclusions:-${empty_source_inclusion}}"
    "-Dsonar.test.inclusions=${test_inclusions:-${empty_test_inclusion}}"
  )
  [[ -n "${changed_tsconfigs:-}" ]] &&
    scanner_args+=("-Dsonar.typescript.tsconfigPaths=${changed_tsconfigs}")
fi
# SonarQube is already started and host-verified above. Do not let `compose run` reconcile the
# dependency again: a recreation between the readiness check and scanner startup disconnects the
# scanner from the exact server instance whose token it carries. A whole-project scan leaves
# scanner_args empty, and macOS's bash 3.2 treats an empty array as unbound under `set -u`, so the
# expansion is guarded (PR #3678: the full-scan path aborted with "scanner_args[@]: unbound").
scanner_volume_args=()
# The command line below replaces the project's sonar.exclusions, so the project's own list is
# carried along. Without it a whole-project scan would analyse tests/** and
# docs/design-system/evidence/**, which SonarCloud never analyses (#4525).
local_exclusions="**/node_modules/**,**/dist/**,**/coverage/**,**/.next/**,**/out/**,**/.keiko/**,**/.codex/**,**/.claude/**,**/.portable-runtime/**,**/*.min.*"
project_exclusions="$(sed -n 's/^sonar\.exclusions=//p' "${repo_root}/sonar-project.properties" | head -n 1)"
[[ -n "${node_modules_volume}" ]] &&
  scanner_volume_args+=(-v "${node_modules_volume}:/usr/src/node_modules:ro")
KEIKO_LOCAL_SONAR_TOKEN="${token}" "${compose[@]}" run --rm --no-deps \
  ${scanner_volume_args[@]+"${scanner_volume_args[@]}"} scanner \
  ${scanner_args[@]+"${scanner_args[@]}"} \
  -Dsonar.javascript.node.maxspace="${node_maxspace}" \
  -Dsonar.javascript.lcov.reportPaths="" \
  -Dsonar.projectKey="${project}" \
  -Dsonar.projectName="Keiko (local pre-push scan)" \
  -Dsonar.scm.disabled=true \
  -Dsonar.exclusions="${local_exclusions}${project_exclusions:+,${project_exclusions}}" || {
  status=$?
  printf '\033[31m✘ the analysis failed\033[0m\n' >&2
  printf '  If its log says the JavaScript heap ran out of memory, raise the heap (now %s MiB):\n' \
    "${node_maxspace}" >&2
  printf '  KEIKO_LOCAL_SONAR_NODE_MAXSPACE=9000 npm run gates:sonar\n' >&2
  exit "${status}"
}

# SonarQube Community carries no shell analyzer — `api/languages/list` has no shell entry, and
# `shelldre:*` rules do not exist there — while SonarCloud runs them. A clean scan here therefore
# says nothing about a changed shell script, which is exactly the kind of silent gap this lane exists
# to remove. shellcheck is the closest locally available substitute and covers most of that class.
if [[ "${report_scope}" == "${changed_scope}" && "${changed_count}" != "0" ]]; then
  shell_files=()
  while IFS= read -r -d "" file; do
    [[ "${file}" == *.sh && -f "${repo_root}/${file}" ]] && shell_files+=("${repo_root}/${file}")
  done < <(printf '%s' "${changed_json}" | node -e 'let s = "";
process.stdin.on("data", (d) => (s += d)).on("end", () => {
  for (const path of JSON.parse(s)) process.stdout.write(`${path}\0`);
});')
  # Not with --new-lines: shellcheck judges whole files by its own rules, not SonarCloud's new code,
  # and its exit would end the run before the analyzer's verdict.
  if ((!new_lines)) && [[ ${#shell_files[@]} -gt 0 ]]; then
    say "Checking changed shell scripts (SonarQube Community has no shell analyzer)"
    if ! command -v shellcheck >/dev/null 2>&1; then
      printf '\033[33m! shellcheck is not installed — %s changed shell script(s) unchecked\033[0m\n' "${#shell_files[@]}"
      printf '  brew install shellcheck. SonarCloud WILL analyse them on the pull request.\n'
    elif ! shellcheck -S warning "${shell_files[@]}"; then
      printf '\033[31m✘ shellcheck findings on changed shell scripts\033[0m\n' >&2
      exit 1
    else
      printf '  %s changed shell script(s) clean\n' "${#shell_files[@]}"
    fi
  fi
fi

# The server ingests the analysis asynchronously: EXECUTION SUCCESS means the report was SUBMITTED,
# not processed. Querying issues before the Compute Engine finishes returns the PREVIOUS analysis —
# so a scan that just fixed findings would still report them once. The wait is bound to THIS
# submission: by the scanner's own ceTaskId when report-task.txt survived, otherwise by requiring a
# task id DIFFERENT from the pre-scan baseline — the component's current task showing the previous
# SUCCESS can therefore never satisfy it.
say "Waiting for the server to process this analysis"
# The scanner container does not always leave report-task.txt behind (see above): a missing file
# must select the baseline fallback, not kill the lane via `set -eo pipefail`.
ce_task_id="$(sed -n 's/^ceTaskId=//p' "${repo_root}/.scannerwork/report-task.txt" 2>/dev/null | head -1 || true)"
if [[ -n "${ce_task_id}" ]]; then
  printf '  bound to task %s (report-task.txt)\n' "${ce_task_id}"
else
  printf '  report-task.txt not found — waiting for a task newer than %s\n' "${baseline_task:-<none>}"
fi
ce_ok=""
for _ in $(seq 1 90); do
  # A single failed poll (server busy compacting, transient 5xx) must count as UNKNOWN and retry,
  # not kill the whole lane under `set -eo pipefail` after a successful upload.
  if [[ -n "${ce_task_id}" ]]; then
    ce_state="$(ask -u "${token}:" "${host}/api/ce/task?id=${ce_task_id}" 2>/dev/null |
      node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{process.stdout.write(JSON.parse(s).task?.status??"UNKNOWN")}catch{process.stdout.write("UNKNOWN")}})' || printf 'UNKNOWN')"
  else
    ce_state="$(ask -u "${token}:" "${host}/api/ce/component?component=${project}" 2>/dev/null |
      KEIKO_BASELINE_TASK="${baseline_task}" node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const d=JSON.parse(s);const q=(d.queue??[]).length;const c=d.current;if(q>0){process.stdout.write("BUSY");return}if(!c){process.stdout.write("PENDING");return}process.stdout.write(c.id===process.env.KEIKO_BASELINE_TASK?"PENDING":(c.status??"UNKNOWN"))}catch{process.stdout.write("UNKNOWN")}})' || printf 'UNKNOWN')"
  fi
  case "${ce_state}" in
    SUCCESS)
      ce_ok="yes"
      break
      ;;
    FAILED | CANCELED)
      printf '\033[31m✘ the server failed to process the analysis (%s)\033[0m\n' "${ce_state}" >&2
      exit 1
      ;;
    *) sleep 2 ;;
  esac
done
if [[ -z "${ce_ok}" ]]; then
  printf '\033[31m✘ the server did not finish processing this analysis in time\033[0m\n' >&2
  exit 1
fi

say "Collecting findings"
new_since=""
if ((new_lines)); then
  new_since="$(git -C "${repo_root}" merge-base "${base}" HEAD)"
fi
issues="$(ask -u "${token}": \
  "${host}/api/issues/search?componentKeys=${project}&resolved=false&ps=500")"

printf '%s' "${issues}" |
  KEIKO_SONAR_NEW_SINCE="${new_since}" \
  KEIKO_SONAR_SCOPE="${report_scope}" KEIKO_SONAR_CHANGED_JSON="${changed_json}" \
    node "${repo_root}/scripts/report-local-sonar-findings.mjs"
