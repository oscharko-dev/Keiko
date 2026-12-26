#!/usr/bin/env bash
#
# keiko.sh — manage the local Keiko UI/BFF server (the only long-running local
# Keiko process). It binds 127.0.0.1 only, serves the packaged UI assets, and is
# the loopback control plane for the Wave 1 workflows and evidence browser.

set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

PORT="${KEIKO_UI_PORT:-1983}"
HOST="${KEIKO_UI_HOST:-127.0.0.1}"
ENTRY="$ROOT/dist/cli/index.js"
STATIC_DIR="$ROOT/dist/ui/static"
# The server resolves CSP hashes from this file at request time (src/cli/ui.ts ->
# createLiveCspHeaderProvider), so a rebuilt UI can recover without a lucky restart order.
CSP_HASHES="$ROOT/dist/ui/csp-hashes.json"
# Runtime state (pid + log). Defaults to the gitignored .keiko/ under the repo;
# overridable (mainly for tests) so a run never clobbers another instance's state.
STATE_DIR="${KEIKO_STATE_DIR:-$ROOT/.keiko}"
# Clear-text HTTP is intentionally confined to the validated loopback control plane. HTTPS would
# add no transport boundary on localhost and would require distributing a local trust root.
# Health-poll and graceful-stop budgets in whole seconds, overridable for slow environments.
# The health poll (cmd_start) checks wall-clock elapsed time against this budget directly; the
# graceful-stop wait (cmd_stop) ticks twice a second, so its iterations = seconds x 2.
START_TIMEOUT_SECS="${KEIKO_START_TIMEOUT_SECS:-20}"
STOP_TIMEOUT_SECS="${KEIKO_STOP_TIMEOUT_SECS:-10}"

refresh_runtime_paths() {
  PID_FILE="$STATE_DIR/ui.pid"
  LOG_FILE="$STATE_DIR/ui.log"
  LOOPBACK_ORIGIN="http://${HOST}:${PORT}"
  LOOPBACK_DISPLAY="${HOST}:${PORT} (loopback HTTP)"
  HEALTH_URL="${LOOPBACK_ORIGIN}/api/health"
}

refresh_runtime_paths

usage() {
  cat <<'EOF'
keiko.sh — manage the local Keiko UI/BFF server (loopback only).

Usage:
  scripts/keiko.sh start [OPTIONS]    Start the UI and wait until it is healthy.
  scripts/keiko.sh stop [OPTIONS]     Gracefully stop the UI (SIGTERM, then SIGKILL).
  scripts/keiko.sh restart [OPTIONS]  Stop (if running) and start again.
  scripts/keiko.sh status [OPTIONS]   Report whether the UI is running.
  scripts/keiko.sh help       Show this help.

Options (all optional; env vars remain supported):
  --port PORT               Loopback port to bind        (env: KEIKO_UI_PORT, default: 1983)
  --host HOST               127.0.0.1 | localhost        (env: KEIKO_UI_HOST, default: 127.0.0.1)
  --state-dir PATH          Runtime pid/log directory    (env: KEIKO_STATE_DIR, default: <repo>/.keiko)
  --start-timeout SECONDS   Seconds to wait for health   (env: KEIKO_START_TIMEOUT_SECS, default: 20)
  --stop-timeout SECONDS    Seconds to wait for shutdown (env: KEIKO_STOP_TIMEOUT_SECS, default: 10)

Exit codes: 0 success, 1 runtime error (build/startup/stop failure), 2 usage error.
EOF
}

# Whole positive integer (>= 1), else a usage error. Validates the timeout knobs so a
# typo fails fast with a clear message rather than producing a zero-iteration loop.
require_positive_int() {
  name="$1"
  value="$2"
  if ! printf '%s' "$value" | grep -qE '^[1-9][0-9]*$'; then
    echo "keiko.sh: ${name} must be a positive integer (got: '${value}')." >&2
    return 2
  fi
}

require_loopback_host() {
  if [[ "$HOST" != "127.0.0.1" ]] && [[ "$HOST" != "localhost" ]]; then
    echo "keiko.sh: KEIKO_UI_HOST must be 127.0.0.1 or localhost (got: '${HOST}')." >&2
    return 2
  fi
}

require_tcp_port() {
  if ! printf '%s' "$PORT" | grep -qE '^[0-9]{1,5}$'; then
    echo "keiko.sh: --port/KEIKO_UI_PORT must be a TCP port from 1 to 65535 (got: '${PORT}')." >&2
    return 2
  fi
  if [[ "$PORT" -lt 1 ]] || [[ "$PORT" -gt 65535 ]]; then
    echo "keiko.sh: --port/KEIKO_UI_PORT must be a TCP port from 1 to 65535 (got: '${PORT}')." >&2
    return 2
  fi
}

read_option_value() {
  flag="$1"
  value="${2:-}"
  if [[ -z "$value" ]] || [[ "$value" == --* ]]; then
    echo "keiko.sh: ${flag} requires a value." >&2
    return 2
  fi
  printf '%s' "$value"
}

parse_lifecycle_options() {
  local option
  local value
  while [[ "$#" -gt 0 ]]; do
    option="$1"
    case "$option" in
      --port)
        value="$(read_option_value "$option" "${2:-}")" || return 2
        PORT="$value"
        shift 2
        ;;
      --host)
        value="$(read_option_value "$option" "${2:-}")" || return 2
        HOST="$value"
        shift 2
        ;;
      --state-dir)
        value="$(read_option_value "$option" "${2:-}")" || return 2
        STATE_DIR="$value"
        shift 2
        ;;
      --start-timeout)
        value="$(read_option_value "$option" "${2:-}")" || return 2
        START_TIMEOUT_SECS="$value"
        shift 2
        ;;
      --stop-timeout)
        value="$(read_option_value "$option" "${2:-}")" || return 2
        STOP_TIMEOUT_SECS="$value"
        shift 2
        ;;
      --help | -h)
        usage
        return 3
        ;;
      *)
        echo "keiko.sh: unknown option: ${option}" >&2
        usage >&2
        return 2
        ;;
    esac
  done
  refresh_runtime_paths
}

# True if PID is alive AND is actually a Keiko UI process. Guards against a stale
# pid file whose number has been recycled by an unrelated process.
is_keiko_ui() {
  pid="$1"
  [[ -n "$pid" ]] || return 1
  kill -0 "$pid" 2>/dev/null || return 1
  ps -p "$pid" -o command= 2>/dev/null | grep -q "dist/cli/index.js"
}

# Echoes the live Keiko UI pid (and returns 0), or returns 1 if not running.
# Clears a stale/invalid pid file as a side effect.
running_pid() {
  [[ -f "$PID_FILE" ]] || return 1
  local pid
  if ! IFS= read -r pid < "$PID_FILE"; then
    return 1
  fi
  pid="${pid%$'\r'}"
  [[ "$pid" =~ ^[1-9][0-9]*$ ]] || return 1
  if is_keiko_ui "$pid"; then
    echo "$pid"
    return 0
  fi
  rm -f "$PID_FILE"
  return 1
}

wait_until_not_keiko_ui() {
  pid="$1"
  iterations="$2"
  i=0
  while [[ "$i" -lt "$iterations" ]]; do
    if ! is_keiko_ui "$pid"; then
      return 0
    fi
    i=$((i + 1))
    sleep 0.5
  done
  ! is_keiko_ui "$pid"
}

cmd_start() {
  require_loopback_host || return 2
  require_tcp_port || return 2
  require_positive_int KEIKO_START_TIMEOUT_SECS "$START_TIMEOUT_SECS" || return 2
  mkdir -p "$STATE_DIR"

  if pid="$(running_pid)"; then
    echo "Keiko UI already running on ${LOOPBACK_DISPLAY} (pid ${pid})."
    return 0
  fi

  # The built assets must all be present: `npm run build` compiles the CLI/BFF and
  # `npm run build:ui` produces the static export AND the CSP hashes the server resolves
  # at request time. Missing any one of them is a build problem, not a runtime one.
  if [[ ! -f "$ENTRY" ]] || [[ ! -d "$STATIC_DIR" ]] || [[ ! -f "$CSP_HASHES" ]]; then
    echo "Keiko UI: build assets missing." >&2
    echo "Run: npm run build && npm run build:ui" >&2
    return 1
  fi

  echo "Starting Keiko UI on ${LOOPBACK_DISPLAY} ..."
  # Started in the repository this script belongs to, the server is told that folder's `.keiko` by
  # name: the script has just written into it, and the code running here is that repository's own.
  local -a named=()
  if [[ -z "${KEIKO_STATE_DIR:-}" && "$PWD" -ef "$ROOT" ]]; then
    named=("KEIKO_STATE_DIR=$ROOT/.keiko")
  fi
  nohup env ${named[@]+"${named[@]}"} node "$ENTRY" ui --port "$PORT" --host "$HOST" >>"$LOG_FILE" 2>&1 &
  pid=$!
  echo "$pid" >"$PID_FILE"

  # Poll the health endpoint until the server answers, it dies, or we time out. This is a
  # wall-clock deadline, computed once, not an iteration count: bounding each curl attempt
  # (--max-time below) bounds that one attempt, but it does NOT bound the total when attempts
  # are chained in a loop — an iteration count of START_TIMEOUT_SECS*2 at a 0.5s sleep assumes
  # every attempt returns instantly, and a curl that legitimately takes up to its own 2s budget
  # on every iteration inflates the real wait to as much as 5x START_TIMEOUT_SECS. Checking
  # elapsed wall-clock time instead holds the budget regardless of how long individual attempts
  # take.
  start_deadline=$((SECONDS + START_TIMEOUT_SECS))
  while [[ "$SECONDS" -lt "$start_deadline" ]]; do
    if ! kill -0 "$pid" 2>/dev/null; then
      echo "Keiko UI failed to start. Last log lines:" >&2
      tail -n 20 "$LOG_FILE" >&2 2>/dev/null || true
      rm -f "$PID_FILE"
      return 1
    fi
    # --max-time still bounds each individual attempt: if the port is held by something that
    # accepts the connection but never answers (e.g. another process won the ephemeral-port race
    # against this pid), one hung attempt must not consume the whole remaining budget on its own.
    # It can still run up to 2s past start_deadline in the worst case (an attempt that starts an
    # instant before the deadline), but that overshoot is now a fixed ~2.5s regardless of
    # START_TIMEOUT_SECS, not a multiple of it.
    # S5332: HEALTH_URL derives only from the strict loopback allowlist validated before startup.
    if curl -fsS "$HEALTH_URL" --max-time 2 2>/dev/null | grep -q '"status":"ok"'; then # NOSONAR
      echo "Keiko UI running on ${LOOPBACK_DISPLAY} (pid ${pid})."
      echo "Logs: ${LOG_FILE}"
      return 0
    fi
    sleep 0.5
  done

  echo "Keiko UI did not become healthy within the timeout. Last log lines:" >&2
  tail -n 20 "$LOG_FILE" >&2 2>/dev/null || true
  kill "$pid" 2>/dev/null || true
  rm -f "$PID_FILE"
  return 1
}

cmd_stop() {
  require_positive_int KEIKO_STOP_TIMEOUT_SECS "$STOP_TIMEOUT_SECS" || return 2
  if ! pid="$(running_pid)"; then
    echo "Keiko UI is not running."
    return 0
  fi

  echo "Stopping Keiko UI (pid ${pid}) ..."
  kill -TERM "$pid" 2>/dev/null || true

  # Wait for a graceful exit (the server closes its socket on SIGTERM) before SIGKILL.
  stop_iters=$((STOP_TIMEOUT_SECS * 2))
  if wait_until_not_keiko_ui "$pid" "$stop_iters"; then
    rm -f "$PID_FILE"
    echo "Keiko UI stopped."
    return 0
  fi

  echo "Keiko UI did not exit gracefully; sending SIGKILL." >&2
  kill -KILL "$pid" 2>/dev/null || true
  if ! wait_until_not_keiko_ui "$pid" 1; then
    echo "Keiko UI: failed to stop pid ${pid}." >&2
    return 1
  fi
  rm -f "$PID_FILE"
  echo "Keiko UI stopped (forced)."
  return 0
}

cmd_status() {
  require_loopback_host || return 2
  require_tcp_port || return 2
  if pid="$(running_pid)"; then
    echo "Keiko UI is running on ${LOOPBACK_DISPLAY} (pid ${pid})."
    return 0
  fi
  echo "Keiko UI is not running."
  return 0
}

cmd_restart() {
  cmd_stop
  cmd_start
}

main() {
  command="${1:-}"
  if [[ "$#" -gt 0 ]]; then
    shift
  fi
  case "$command" in
    start | stop | restart | status)
      parse_status=0
      parse_lifecycle_options "$@" || parse_status=$?
      if [[ "$parse_status" -eq 3 ]]; then
        return 0
      fi
      if [[ "$parse_status" -ne 0 ]]; then
        return "$parse_status"
      fi
      ;;
    *)
      ;;
  esac
  case "$command" in
    start) cmd_start ;;
    stop) cmd_stop ;;
    restart) cmd_restart ;;
    status) cmd_status ;;
    help | -h | --help) usage ;;
    "")
      usage >&2
      return 2
      ;;
    *)
      echo "keiko.sh: unknown command: ${command}" >&2
      usage >&2
      return 2
      ;;
  esac
}

main "$@"
