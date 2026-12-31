# Troubleshooting Guide

This guide documents the most common runtime failures observed in Keiko's
local UI, CLI, and model-gateway surfaces. Each entry follows the same
structure so operators and support engineers can move from symptom to
resolution without reading source.

Keiko is a local-only tool: the UI binds to loopback, credentials stay on
the local machine, and verification is performed against the selected
project path. The diagnostic commands below operate on a single user's
local installation. They do not require server-side instrumentation or
external observability tooling.

## How to use this guide

For an Add repository dialog stuck on “Adding…” after a successful request, see
[Recover a stalled repository-add dialog](repository-add-dialog.md).

1. Find the entry whose **Symptom** matches the observed behavior.
2. Confirm the **Root Cause** by running the listed **Diagnostic Steps**.
3. Apply the **Resolution** for that root cause.
4. If the symptom does not match any entry, capture redacted evidence
   following the rules in the [User-Finding report form](../user-finding-report.md)
   and open a finding.

For contributors adding new entries, use the
[troubleshooting entry template](./_template.md). Do not include API
keys, customer data, internal endpoints, or private logs in examples.

Portable launch/setup issues are covered in the dedicated
[Portable Launch And Setup Troubleshooting](portable-launch-setup.md) entry. Use that page for
Windows SmartScreen, macOS Gatekeeper, managed install root, proxy, firewall, local port, and
organization-managed rollout blockers.

If the workspace opens on **Connect browser**, see
[Connect the browser to the workspace](browser-session-required.md),
and if no window appears at all, see
[Open Keiko when no browser window appears](browser-does-not-open.md).

A command that stops at a `.keiko` folder is covered in
[A command stops at a `.keiko` folder Keiko does not recognise yet](state-folder-not-created-by-keiko.md).

A start that ends because the data folder is in use, full, locked, from a newer version or holds a
damaged update record is covered in
[Keiko does not start and names its data folder](data-folder-blocks-the-start.md).

A window that shows “Part of Keiko could not be loaded” in a tab that stayed open across an update
is covered in [Reload a tab that still runs the previous Keiko version](window-not-loaded-after-update.md).

A `stale launch path detected` warning, or Keiko starting with an older version than the one you
installed, is covered in [Find out which Keiko runs and which installs are stale](stale-keiko-install.md).

A standalone folder package that does not start, starts without the team's configuration or asks
for portable setup is covered in
[Resolve a standalone folder package that does not start or asks for setup](standalone-folder-package.md).

Editor personalization and resilience issues are covered in the dedicated
[Editor Personalization And Resilience Troubleshooting](editor-m7-personalization.md) entry. Use
that page for M7 settings availability, watcher rescan/degraded states, safe snippet/keyboard
rollback, and governed AI-assist activation status.

MemoriaViva mode-aware capture issues are covered in the dedicated
[MemoriaViva Mode-Aware Capture Troubleshooting](memoriaviva-m1-capture.md) entry. Use that page
for "capture did not run in mode X", Journal-visibility questions, and the autonomy control not
persisting across a reload.

macOS coding-sidecar confinement issues — a managed OpenCode sidecar that never becomes ready or
exits immediately once the gateway-only Seatbelt confinement wraps its launch (ADR-0043 D11–D13 /
ADR-0140 D6), or one that starts fine but whose governed `keiko_*` tool calls are denied by that
same confinement (ADR-0043 D15) — are covered in the dedicated
[macOS Coding Sidecar Seatbelt Confinement Troubleshooting](macos-coding-sidecar-seatbelt-confinement-failure.md)
entries.

LiteLLM production-gateway issues are covered in the dedicated
[LiteLLM Production Gateway](litellm-production-gateway.md) entry. Use that page for
`x-litellm-key` authentication, `PROXY_BLOCKED_BY_POLICY` on a local proxy, `max_tokens`
rejections on reasoning aliases, and truncated discovery on large multi-team proxies.

A newly added model that does not call tools, a tool turn that ends with an HTTP 400 after the first
tool, or a tool the provider refuses for its schema are covered in
[A new model does not call tools](model-does-not-call-tools.md), including the closed outcomes of
the tool-calling check and how to read them.

Whisper dictation failures after a successful microphone capture are covered in
[Dictation through LiteLLM](voice-dictation-litellm.md), including browser codec compatibility
and the body-free STT dispatch/completion diagnostics.

Coding Workbench runs that start with less authority than the composer shows — a Supervised
workspace or Full access selection capped by the installation's deployment ceiling — are covered in
the dedicated [Coding Workbench Authority Limit](coding-workbench-authority-limit.md) entry.

Coding Workbench tasks whose next run or fork starts a fresh runtime with the task's history as
context, instead of resuming the retained native session, are covered in
[Coding Workbench task continues with context only](coding-workbench-session-not-resumed.md),
including the closed reasons on the `coding-runtime.session-continuity` line.

Returning to one Coding Workbench, or reverting to a build from before parallel Workbenches whose
local UI database V95 already migrated, is covered in
[Returning to One Coding Workbench](parallel-workbenches-rollback.md), including the
`UI_STORE_SCHEMA_NEWER` refusal of an older build.

Coding Workbench runs whose Maven or npm build cannot resolve dependencies from an internal
repository are covered in
[Coding Workbench run cannot resolve dependencies from an internal repository](coding-workbench-repository-dependencies.md),
including the closed reasons of the repository credential relay.

Coding Workbench turns that are slow on the first prompt, slow again in the middle of a run, slow
after Stop or slow after a very large tool result on a self-hosted local model behind LiteLLM and
Ollama are covered in
[Coding Workbench turns are slow or stall on a self-hosted local model](coding-workbench-local-model-slow-turns.md).

Scheduled continuations that wait or were paused after missed wakes are covered in
[Coding Workbench scheduled continuation does not run](coding-workbench-scheduled-continuation.md).

Chat answers that request a file already inside the connected folder are covered in
[Restore connected-folder file grounding](chat-connected-folder-file-not-read.md). Use that entry
for explicit path admission, narrowed scope, low-confidence selection, and insufficient follow-ups.

For document or code content replaced by `[REDACTED]`, see
[Preserve authorized document content in Chat](chat-content-redaction.md).

## Severity scale

The severity field on each entry uses the following scale. It is a
documentation convention only; Keiko itself does not emit severity
levels.

| Severity | Meaning                                                                     |
| -------- | --------------------------------------------------------------------------- |
| Blocker  | Keiko cannot start, cannot serve the UI, or cannot reach any chat model.    |
| High     | A core workflow (chat, generate tests, investigate, verify) is unusable.    |
| Medium   | A specific surface or command fails while other workflows continue to work. |
| Low      | Usability or visual defect with a clear local workaround.                   |

## Log locations and debug mode

| Path                      | Purpose                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `.keiko/logs/`            | Redacted server activity log (JSON Lines), stored as immutable segments: one active segment per running process, read-only sealed segments, and any legacy `server.log` or `server-YYYY-MM-DD.log` files. Keiko bounds the directory by bytes and age (256 MiB and 14 days by default) and records seals, crash recovery, retention, pins and storage pressure as typed body-free events. Never edit, truncate or delete a file in it by hand. See [Observability: the server activity log](../observability/README.md) for details, `KEIKO_LOG_LEVEL`, and `keiko support export`/`keiko support analyze`. |
| `.keiko/ui.log`           | Retired. Earlier releases wrote raw UI process output here. Keiko no longer creates it, never reads it into a report, and `keiko uninstall --state` removes an old copy. UI diagnostics are in the Activity Log (`.keiko/logs/`).                                                                                                                                                                                                                                                                                                                                                                           |
| `.keiko/ui.pid`           | Background UI process id. Removed by `keiko stop` and by `keiko start` when the pid is not alive.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `.keiko/ui.shutdown`      | Pid-bound graceful-stop request written by `keiko stop` / `restart` / `uninstall --force`. The UI drains when it sees its own pid here; Windows cannot deliver cross-process `SIGTERM`. Removed once the process is confirmed gone.                                                                                                                                                                                                                                                                                                                                                                         |
| `.keiko/evidence/`        | Redacted evidence written by surfaces that persist a manifest (for example `keiko verify`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `.keiko/support-reports/` | Private canonical support reports written by `keiko support export` (owner-only, at most 10 MiB each). Keiko never sends them; share one manually only through an approved channel.                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `~/.keiko/keiko-ui.db`    | Local UI state database. User-scoped, not project-scoped.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |

`keiko support export` exclusively creates one private report in `<stateDir>/support-reports/` (or
the directory `--out` names) and never replaces an existing destination; there is no sidecar.
Without `--incident`, `--correlation-id` or `--defect-fingerprint` it records a user-reported
incident covering the last 15 minutes; for older evidence select an incident from
`keiko support incident list` or a correlation id. An interrupted export can leave a private
`.keiko-publish-<24 hex>-<n>.stage` copy beside the report, which the next export names. Rerunning
the export of the same incident into the same directory completes a stage that holds exactly the
same bytes and fails closed on one that differs; delete a stage once its failure evidence is
preserved. A conflicting target, stage, symlink, hard link, or non-regular file fails closed and
is not removed or replaced.

If Keiko aborts startup with an Activity Log safe-artifact failure, use the closed failure kind from
stderr to recover; the diagnostic intentionally does not echo the configured path:

1. Stop processes using the same state directory and inspect the operator-selected `<stateDir>` and
   its `logs/` directory without following links. Preserve suspicious entries for review;
   Keiko never deletes or rewrites them as recovery.
2. For `unsafe-ancestor`, `unsafe-target`, `target-mutated`, or `permission-unsafe`, verify that every
   state-directory component is an expected real directory and that every file in `logs/` is a
   regular single-link file owned by the expected account. Do not replace an unknown symlink,
   reparse point, hard link, or non-regular file in place.
3. For `open-failed`, `permission-failed`, `write-failed`, or `durability-failed`, verify the selected
   filesystem is writable, has free space, and permits private directory/file creation and durable
   writes. On Windows, also verify the operator-selected root ACL because POSIX mode checks are not
   available there.
4. Retry with a clean, operator-controlled state directory. A repeated `target-mutated` or unsafe
   target result indicates continuing mutation or an untrusted path; stop retrying and investigate
   that boundary instead of weakening the check.
5. After startup succeeds, run `keiko status` (its `Diagnostic evidence:` line) and
   `keiko support query --op activity-log.readiness --json`, and confirm the new evidence is current. Treat an incomplete/unavailable writer or an unexplained sequence gap as
   evidence loss, not as a recovered complete log.

To capture verbose output for a single command run, invoke the CLI in the
foreground and redirect both streams to a file you control. For example:

```bash
npx keiko ui --port 1983 > keiko-foreground.log 2>&1
```

Run `npm run keiko:start` only for normal daily use; the foreground
invocation above is intended for short diagnostic sessions. Stop the
foreground process with `Ctrl+C` when finished and remove the log file
once it has been reviewed and redacted.

When a CLI verification or workflow command produces unexpected output,
attach the redacted command output and, if you choose to share it, the report
from `keiko support export`, which holds only body-free registered Activity Log evidence. Do not attach `~/.keiko/keiko-ui.db`, runtime config
files, or files under `.keiko/evidence/` without first reviewing them for
project content.

---

## Entries

### 1. UI process does not become healthy after `keiko start`

| Field             | Value                                    |
| ----------------- | ---------------------------------------- |
| Severity          | Blocker                                  |
| Surface           | CLI lifecycle, local UI                  |
| Stable identifier | `keiko start: UI did not become healthy` |

**Symptom**

A slow launch prints `Keiko is still starting.` once. Run `keiko status`
with the same state folder. A tracked process can be loading before it can
answer its health check. A second ordinary start waits for the current
command and reuses the same launch. A stop waits its turn and rechecks the
launch before acting. A command waiting on one launch cannot stop its replacement.

**Root Cause**

An installation can load thousands of files and then spend time checking
its runtime without loading another module. A fixed window after the last
load can expire while the main thread is still working. On macOS, Windows
and Linux a detached launcher follows startup steps associated with the
current launch. A new counter value restarts the silence window (default
20 seconds via `KEIKO_START_TIMEOUT_SECS`). Each observed change adds 250 ms
to the silence allowance, up to two extra minutes. A blocking step can
also announce a bound of up to two minutes. Before the first record the
launcher allows five minutes. A shorter explicit window below 20 seconds
also shortens this initial wait. The overall ceiling is fifteen minutes
or an explicitly longer window. An installed native supervisor admits
the process within the start window and then holds it for the same
ceiling; at the ceiling it ends a start that was never confirmed.

An upgrade of stored data, or the check of a store above 64 MiB, blocks
the main thread. A second thread then records a step each second in which
the process used the processor or the disk, and each record allows two
minutes of silence. During an upgrade the launcher says that Keiko brings
the saved data up to date, and `cli.lifecycle.health` carries
`dataUpgrade`. An upgrade that is ended is undone completely and begins
again at the next start.

A matching health reply confirms readiness. A process exit is reported
immediately as `process-exited`. When progress stops and health stays
unreachable, the launcher rechecks ownership, health and progress before
stopping its verified detached child. It removes the PID record only after
confirmed exit. Check `cli.lifecycle.health` for `health-timeout` and the stop
events. The `lifeSigns` count records observed progress, including the first
record. `unreadableSigns` counts failed reads.

If readiness or ownership remains uncertain, the launcher names the
tracked process and gives recovery steps (`still-starting`). This includes
a launch still advancing at the overall ceiling. Run `keiko status` to check
readiness, `keiko start` to open an instance once it answers, or `keiko stop`
to stop it. An npm update stays pending while its UI may still be alive.
If the new version never answers, stop it before reinstalling the previous
version. An older version cannot open a store a newer one already converted.

**Diagnostic Steps**

```bash
# Confirm Keiko is not already running on the same port.
keiko status

# Export a report of the last 15 minutes and look for the crash (process.fatal).
keiko support export   # prints the path of the private report it writes
keiko support analyze <report.json> --clusters

# Run the UI in the foreground to surface startup errors interactively.
npx keiko ui --port 1983
```

If the analysis shows a `process.fatal` line, the UI process crashed
during startup; its `errorKind` and Keiko stack frames locate the failure. If the foreground invocation returns
`Keiko UI listening on http://127.0.0.1:1983` and serves
`/api/health`, the previous failure was a startup-timeout race rather
than a process crash.

**Resolution**

- Stop and remove the stale pid file: `npm run keiko:stop`, then delete
  `.keiko/ui.pid` only if it is present and the process is no longer
  alive.
- `keiko stop` reports success and the Activity Log carries
  `cli.lifecycle.stop-exited-unverified` with outcome `exited-during-verification` when the
  recorded process exited while Keiko was still checking that it was its own UI. Nothing was
  killed; the stop finished by itself, so no further action is needed. A process that cannot be
  signalled (permission denied) counts as still alive, and the stop is then reported as
  `unverified-pid` instead.
- If the Activity Log contains `process.fatal`, address the underlying
  error it classifies (typically a port conflict or a Node.js version
  outside the [supported runtime range](../../package.json)).
- If the foreground UI starts cleanly and `lifeSigns` is `0`, the UI process
  could not record its sign of life: its `process.started` line then carries
  `startupSign: record-unavailable` or `write-failed` (the state directory was
  not writable for it), or the launcher's line counts `unreadableSigns` (a link
  or a non-regular file at `ui.starting`). Raise the window for that host by exporting
  `KEIKO_START_TIMEOUT_SECS=360` before invoking `keiko start` or
  `npm run keiko:start`, and check the state directory's permissions.
- `keiko start: cannot create the Keiko state directory in the current working
directory` means Keiko was started from a folder the account cannot write to,
  for example `C:\Windows\System32` from a scheduled task or a shortcut
  without a "Start in" folder. Start it from a folder you own, or pass
  `--state-dir` with a folder inside your home folder.

---

### 2. Port is already in use

| Field             | Value                   |
| ----------------- | ----------------------- |
| Severity          | High                    |
| Surface           | CLI lifecycle, local UI |
| Stable identifier | `EADDRINUSE :1983`      |

**Symptom**

The UI fails to start. The foreground command output (`keiko ui`)
contains `Error: listen EADDRINUSE: address already in use 127.0.0.1:1983`
or an equivalent message naming a different port. `keiko status` reports
that Keiko UI is not running, even though the bind error has been
emitted.

**Root Cause**

Another process — frequently an orphaned Keiko UI from a previous
session or an unrelated developer tool — is bound to the configured
port. Keiko uses `1983` by default and accepts an override via
`KEIKO_UI_PORT` or `--port`. The Node HTTP server emits `EADDRINUSE` as
soon as `listen()` is called against an occupied port.

**Diagnostic Steps**

```bash
# Identify the process holding the port on Linux or macOS.
lsof -nP -iTCP:1983 -sTCP:LISTEN

# On Windows PowerShell.
Get-NetTCPConnection -LocalPort 1983 -State Listen

# Confirm Keiko's own pid file, if any, no longer points at a live process.
cat .keiko/ui.pid 2>/dev/null && ps -p "$(head -n 1 .keiko/ui.pid 2>/dev/null | tr -d ' \t\r')" || echo "no live keiko pid"
```

**Resolution**

- If the conflicting process is a previous Keiko UI, run `npm run keiko:stop`.
  Remove `.keiko/ui.pid` only if the file remains after `keiko stop`
  reports that nothing was running.
- If the conflicting process is unrelated and must keep its port, start
  Keiko on a different port: `KEIKO_UI_PORT=1984 npm run keiko:start` or
  `npx keiko start --port 1984`.
- Restart only after `keiko status` reports that Keiko UI is not
  running and the chosen port is free.

---

### 3. Gateway TLS trust failure (self-signed or corporate CA)

| Field             | Value                                                                                                 |
| ----------------- | ----------------------------------------------------------------------------------------------------- |
| Severity          | Blocker                                                                                               |
| Surface           | Model gateway, first-run setup                                                                        |
| Stable identifier | `UNABLE_TO_GET_ISSUER_CERT_LOCALLY` / `SELF_SIGNED_CERT_IN_CHAIN` / `UNABLE_TO_VERIFY_LEAF_SIGNATURE` |

**Symptom**

First-run setup or any gateway request fails with one of the following
Node.js TLS error codes:

- `UNABLE_TO_GET_ISSUER_CERT_LOCALLY`
- `SELF_SIGNED_CERT_IN_CHAIN`
- `DEPTH_ZERO_SELF_SIGNED_CERT`
- `UNABLE_TO_VERIFY_LEAF_SIGNATURE`

The browser UI shows a Gateway Setup error and the loopback BFF returns
`GATEWAY_CERTIFICATE_UNTRUSTED`. The base URL is correct and the API token has
not been rejected.

**Root Cause**

The gateway is served from a host whose certificate chain Node.js cannot
build using the default trust store. This is common for corporate
gateways protected by an internal certificate authority and for
on-premise installations using a self-signed leaf certificate. Keiko
performs a recoverable retry that combines Node.js's bundled roots, the
system trust store, and any certificates supplied via
`NODE_EXTRA_CA_CERTS`. When none of those sources contain the chain, the
TLS error is surfaced to the caller.

**Diagnostic Steps**

```bash
# Reproduce the failure outside Keiko to confirm the chain is the cause.
curl --verbose https://llm-gateway.example.com/v1/models

# Confirm whether NODE_EXTRA_CA_CERTS is set and points at a readable PEM bundle.
echo "$NODE_EXTRA_CA_CERTS"
test -r "$NODE_EXTRA_CA_CERTS" && head -n 1 "$NODE_EXTRA_CA_CERTS"
```

If `curl` reports `unable to get local issuer certificate` against the
same base URL, the host trust store is missing the chain.

**Resolution**

- Obtain the gateway's certificate authority from the team that operates the
  gateway: one `.pem`, `.crt` or `.cer` file with the certificate, never a key.
- In model setup choose **Add certificate**. Keiko shows who issued it, how
  long it is valid and for which address it will be trusted. It applies to
  model calls to exactly that host and port, and it can be removed again under
  Edit connection.
- To trust an authority for every outbound tool instead, export its path before
  starting Keiko, then restart:

  ```bash
  export NODE_EXTRA_CA_CERTS=/absolute/path/to/corporate-ca.pem
  npm run keiko:stop
  npm run keiko:start
  ```

- Confirm the gateway base URL ends with `/v1` for OpenAI-compatible
  gateways. For Azure endpoints the host suffixes
  `.services.ai.azure.com` and `.openai.azure.com` are detected
  automatically and the `/openai/v1` path is appended where required.
- Do not disable TLS verification globally with `NODE_TLS_REJECT_UNAUTHORIZED=0`.
  Keiko refuses to weaken TLS verification because it would defeat the
  audited transport posture documented in
  [Security boundaries](../security-and-audit-boundaries.md).

---

### 4. First-run gateway setup returns no usable models

| Field             | Value                                                   |
| ----------------- | ------------------------------------------------------- |
| Severity          | Blocker                                                 |
| Surface           | First-run gateway setup                                 |
| Stable identifier | `GATEWAY_DEPLOYMENTS_REQUIRED` / `GATEWAY_SETUP_FAILED` |

**Symptom**

The Settings dialog accepts the base URL and API token but reports that
no callable chat models were discovered. The loopback BFF returns one of:

- `GATEWAY_DEPLOYMENTS_REQUIRED` when the gateway cannot expose a model
  list, or when an Azure resource lists models but none of them answers.
- `GATEWAY_SETUP_FAILED` when every smoke call returned a non-success
  response.

**Root Cause**

After credentials are accepted, Keiko fetches the gateway model list,
filters non-chat models using LiteLLM-style metadata when available, and
runs a small chat-completions smoke call against each candidate. Only
models that successfully respond are persisted. The setup returns no
models when (a) the gateway requires deployment names rather than
exposing a list (most common with Azure AI Foundry), or (b) the gateway
list is reachable but every chat-completions call fails (often due to a
restricted token, regional rollout, or quota).

**Diagnostic Steps**

```bash
# Confirm the gateway exposes an OpenAI-compatible model list at the configured base URL.
curl --silent --show-error --header "Authorization: Bearer <REDACTED>" \
  https://llm-gateway.example.com/v1/models | head

# Probe one chat-completions endpoint directly with a minimal payload.
curl --silent --show-error --header "Authorization: Bearer <REDACTED>" \
  --header "content-type: application/json" \
  --data '{"model":"<deployment>","messages":[{"role":"user","content":"ping"}]}' \
  https://llm-gateway.example.com/v1/chat/completions
```

Replace `<REDACTED>` with the gateway API token only inside the local
shell. Do not paste the token into chat tools or commit it.

**Resolution**

- For Azure AI Foundry or any gateway that returns
  `GATEWAY_DEPLOYMENTS_REQUIRED`, reopen Settings, paste the deployment
  names provided by the gateway administrator, and re-run the credential
  test.
- For OpenAI-compatible gateways such as LiteLLM, leave deployment names
  empty and re-run the credential test after confirming the model list
  endpoint is reachable from the host.
- If the smoke call succeeds in `curl` but the UI still reports
  `GATEWAY_SETUP_FAILED`, confirm the credential header value. Supported
  header names are `authorization`, `x-litellm-key`, `x-api-key`, and
  `api-key`. Choose the value supplied by the gateway operator.
- Review the gateway-side authorisation policy for the token if a single
  model is consistently rejected; Keiko persists only models that pass
  the smoke call.

---

### 5. API responses return `NO_MODEL`

| Field             | Value                                                                   |
| ----------------- | ----------------------------------------------------------------------- |
| Severity          | High                                                                    |
| Surface           | Run engine, chat handlers                                               |
| Stable identifier | `{ "code": "NO_MODEL", "message": "No model provider is configured." }` |

**Symptom**

The UI shows a banner that no model is available, or CLI commands that
require model access fail with the JSON body
`{ "code": "NO_MODEL", "message": "No model provider is configured." }`.
Settings does not list any selectable chat model.

**Root Cause**

The runtime model registry is empty. This happens when first-run setup
has not been completed, when the runtime configuration file has been
removed or relocated, or when every configured model was filtered out by
the smoke check during the previous setup attempt. The runtime
configuration is the single source of truth at request time; environment
variables alone do not seed the in-memory registry for the UI surface.

**Diagnostic Steps**

```bash
# Confirm Keiko can see the configuration file.
ls -l "${KEIKO_CONFIG_FILE:-$HOME/.keiko/config.json}" 2>/dev/null

# For scripted environments, verify the fallback variables are populated.
env | grep -E '^KEIKO_(DEFAULT|MODEL_)' | sed 's/=.*/=<set>/'

# Re-run the credential validation from the CLI.
npx keiko models validate
```

**Resolution**

- Open the UI, reopen Settings, and complete first-run setup with a
  valid base URL and API token. The loopback BFF will rewrite the
  runtime configuration after a successful smoke call.
- For scripted use, provide a JSON config file via `KEIKO_CONFIG_FILE`
  or `--config` as documented in the
  [runtime-state precedence](../local-runtime-state-contract.md#precedence-ladders) contract.
- After updating the configuration, restart the UI so the runtime
  registry reloads:

  ```bash
  npm run keiko:stop
  npm run keiko:start
  ```

---

### 6. Local project path rejected during workspace selection

| Field             | Value                                                                    |
| ----------------- | ------------------------------------------------------------------------ |
| Severity          | Medium                                                                   |
| Surface           | Project sidebar, workspace API                                           |
| Stable identifier | `invalid_path` / `path_not_directory` / `path_not_found` / `PATH_ESCAPE` |

**Symptom**

Adding a project path in the UI fails with one of the following
messages:

- "Path is not a valid absolute local directory." (`invalid_path`)
- "That path exists but is not a directory." (`path_not_directory`)
- "No directory exists at that path." (`path_not_found`)

CLI calls that operate on a workspace return `PATH_ESCAPE` or
`WORKSPACE_NOT_REGISTERED` for paths that fail the same checks.

**Root Cause**

Keiko enforces structural path rules independent of the host filesystem
to keep the workspace boundary deterministic. The validator rejects
Windows UNC and network-share forms (`\\server\share`, `//server/share`),
Windows device paths (`\\?\C:\…`, `\\.\PhysicalDrive0`), any segment
containing `..`, remote URL forms (`http://`, `ssh://`, `file://`),
strings containing a null byte, and strings longer than 4096 characters.
After structural validation succeeds, the directory existence check is
performed against the real filesystem. The supported forms are listed in
the [Local UI guide](../ui-runbook.md#supported-project-paths).

**Diagnostic Steps**

```bash
# Confirm the path exists, is a directory, and is readable by the current user.
ls -ld "/absolute/path/to/project"

# Confirm there are no UNC, device, or remote prefixes.
printf '%s\n' "/absolute/path/to/project"
```

On Windows, prefer a native drive path such as `C:\Users\Example\Project`
over a mapped network drive or share. For Windows Subsystem for Linux,
use either the WSL POSIX form (`/home/example/project`) or the host's
drive path consistently for the duration of the session.

**Resolution**

- Provide an absolute local path that points to an existing directory
  on the host filesystem.
- For network shares, mount the share at a local drive letter or
  mount point and use the mounted path instead of the UNC form.
- Remove path traversal segments (`..`) by canonicalising the path
  before pasting it into the UI.

---

### 7. Verification command is denied or times out

| Field             | Value                                                                             |
| ----------------- | --------------------------------------------------------------------------------- |
| Severity          | Medium                                                                            |
| Surface           | Coding Workbench checks, `keiko verify`, run engine                               |
| Stable identifier | `COMMAND_DENIED` / `CWD_OUTSIDE_PROJECT` / `TIMEOUT` / `EXECUTION_LIMIT_EXCEEDED` |

`keiko verify` exits 3 when a check was refused before it could run (the report reads "not
verified") or, on Windows, the run was interrupted; 1 means a check ran and did not pass, also when
another one was refused, or the project folder or its plan could not be used.

On Windows, `Windows could not start the step supervisor: it gave no answer within a minute` (or
`it did not identify itself`) means that `keiko-runtime-supervisor.exe` did not answer as itself:
some application control tools put another program in its place, and the helper may also have ended
early. Ask your IT to allow the helper, then restart Keiko, which remembers the answer of its last
check. Or run the check in the Coding Workbench, which asks for your approval.

**Symptom**

A command that Keiko runs for a check or a workflow returns
one of:

- `COMMAND_DENIED` — the requested binary or argument shape is not in
  the allowlist for the current surface.
- `CWD_OUTSIDE_PROJECT` — the working directory is not inside the
  selected project path.
- `TIMEOUT` — the command exceeded the configured wall-clock limit.
- `EXECUTION_LIMIT_EXCEEDED` — the per-session execution budget has
  been reached.

**Root Cause**

Keiko runs verification commands through an allowlist
without invoking a shell. The allowlist exists so the workspace boundary
and audited transport posture cannot be subverted by piping or by
launching arbitrary binaries. `CWD_OUTSIDE_PROJECT` enforces that all
spawned processes resolve a working directory under the registered
project root. `TIMEOUT` and `EXECUTION_LIMIT_EXCEEDED` enforce the
deterministic verification contract: a single run cannot exceed the
documented time and call budgets.

**Diagnostic Steps**

```bash
# Confirm the command would resolve to the project path.
realpath .

# Re-run the command from the project root rather than from a subshell
# whose cwd has changed.
cd "/absolute/path/to/project" && <command>
```

For `COMMAND_DENIED`, capture the exact command and arguments the UI or
workflow attempted to run; the error names the command segment that was
rejected.

**Resolution**

- For `COMMAND_DENIED`, use one of the supported workflow commands
  (`gen-tests`, `investigate`, `verify`) or invoke the package script
  directly from outside Keiko. Do not attempt to bypass the allowlist;
  the boundary is required by the
  [security and audit boundaries](../security-and-audit-boundaries.md)
  contract.
- For `CWD_OUTSIDE_PROJECT`, return to the registered project root or
  re-register the workspace at the desired path.
- For `TIMEOUT` and `EXECUTION_LIMIT_EXCEEDED`, narrow the scope of the
  run (a single package or a single test file) and rerun. Keiko's
  determinism contract does not allow silently extending these limits at
  run time.

---

### 8. Windows PowerShell blocks `npm run dev:start`

| Field             | Value                                        |
| ----------------- | -------------------------------------------- |
| Severity          | Blocker                                      |
| Surface           | Development startup, npm command wrapper     |
| Stable identifier | `PSSecurityException` / `UnauthorizedAccess` |

**Symptom**

From Windows PowerShell, `npm run dev:start` exits before the Keiko
development launcher starts. PowerShell reports that `npm.ps1` cannot be
loaded because script execution is disabled on the system, and the
exception includes `PSSecurityException` or `UnauthorizedAccess`.

**Root Cause**

PowerShell resolves `npm` to the script shim `npm.ps1` before the native
`npm.cmd` shim. On hosts with a restrictive execution policy, PowerShell
blocks that `.ps1` file before npm can execute Keiko's `dev:start`
script. This failure happens in the shell command wrapper, not in the
Keiko development server, package graph, or local UI runtime.

**Diagnostic Steps**

```powershell
# Confirm PowerShell is resolving npm to the script shim.
Get-Command npm

# Confirm the native command shim is available.
Get-Command npm.cmd

# Re-run the development start through the native shim.
npm.cmd run dev:start
```

If `Get-Command npm` points at `npm.ps1` and the original failure names
`PSSecurityException`, this entry applies. If `npm.cmd run dev:start`
starts npm but fails later during dependency install, build, port bind,
or UI health checks, continue with the entry that matches that later
error. Keiko 0.2.8 on Windows could also fail inside the launcher with
`npm.cmd ci --no-audit --no-fund failed (null)`; that was a launcher
spawn-wrapper defect, not the PowerShell execution-policy defect
described here.

**Resolution**

- Use the native npm command shim from PowerShell:

  ```powershell
  npm.cmd run dev:start
  ```

- Stop the development UI the same way when working from PowerShell:

  ```powershell
  npm.cmd run dev:stop
  ```

- Do not weaken the machine-wide PowerShell execution policy just to
  start Keiko. The `.cmd` shim preserves the existing host policy and
  still runs the same npm lifecycle script.

---

### 9. Windows dev launcher reports `npm.cmd ci ... failed (null)`

| Field             | Value                                           |
| ----------------- | ----------------------------------------------- |
| Severity          | Blocker                                         |
| Surface           | Development startup, dependency install wrapper |
| Stable identifier | `npm.cmd ci --no-audit --no-fund failed (null)` |

**Symptom**

From Windows, `npm run dev:start` or `npm.cmd run dev:start` enters the
Keiko launcher, prints the dependency install command, and exits with a
message like:

```text
[dev:start] npm.cmd ci --no-audit --no-fund
npm.cmd ci --no-audit --no-fund failed (null)
```

**Root Cause**

The development launcher invoked the Windows `npm.cmd` shim through
Node's default direct spawn path. Modern Node releases harden `.cmd`
execution, so command shims need to be launched through the platform
shell. The launcher also failed to surface `spawnSync.error`, which
collapsed the actionable spawn failure into `failed (null)`.

**Resolution**

Upgrade to a Keiko build that routes Windows npm shims through the shell
inside `scripts/dev-start.mjs`. After the fix, the same command runs the
dependency install path normally:

```powershell
npm.cmd run dev:start
```

If the dependency install itself fails after npm starts, use npm's
reported package or network error as the stable identifier; the
`failed (null)` wrapper failure no longer applies.

---

### 10. A local SQLite store was quarantined (memory vault, UI DB, or Local Knowledge)

| Field             | Value                                                            |
| ----------------- | ---------------------------------------------------------------- |
| Severity          | High                                                             |
| Surface           | Memory vault, UI/relationship DB, Local Knowledge store          |
| Stable identifier | a `*.corrupt.<timestamp>` file with a `.diagnostic.json` sidecar |

**Symptom**

Previously remembered facts, chats/relationships, or an indexed Local
Knowledge corpus appear empty after a restart, and a sibling file named
`<db>.corrupt.<timestamp>` plus `<db>.corrupt.<timestamp>.diagnostic.json`
has appeared next to the database file (for example under `~/.keiko/`).

For each of these stores Keiko also says so in the app, for example “Your chats and projects could not
be read”, with
the place of the original file and a button for the error report. The notice stays until a person
closes it; closing it leaves a `<db>.corrupt.<timestamp>.acknowledged` file beside the original and
deletes nothing. The Activity Log records `store.quarantined` for the UI database, and `store.damaged-notice-closed`
once the notice was closed.

**Root Cause**

Each store opens its SQLite database behind a shared corruption classifier
and quarantines the file **only** on confirmed corruption
(`SQLITE_CORRUPT`/`SQLITE_NOTADB`, errcode 11/26, or a failed
integrity/quick check), then boots a fresh empty store so the app still
starts. A routine app **downgrade**, a schema-version guard, `SQLITE_BUSY`
lock contention, or a migration logic error is rethrown **without**
quarantine, so a healthy store is never wiped by a transient fault. Every
real quarantine now writes an observable diagnostic sidecar
(`{ incidentId, store, timestamp, dbPath, quarantinedPath, sidecarQuarantinePaths, cause }`)
— the previous behaviour was a silent, unattributable wipe.

**Diagnostic Steps**

```bash
# Find the quarantine sidecar and read the recorded cause (errcode + message).
ls -1 ~/.keiko/*.corrupt.* 2>/dev/null
cat ~/.keiko/<db>.corrupt.<timestamp>.diagnostic.json
```

The `store` field names which store was quarantined (`memory-vault`,
`ui-db`, or `local-knowledge`); `cause.errcode` `11` or `26` confirms
genuine on-disk corruption. If no `.diagnostic.json` sidecar exists, the
store was **not** quarantined and the empty state has a different cause
(for example first-run, or a relocated data directory).

**Resolution**

- A backup of the data folder exists: stop Keiko, put the backup in place and start again.
- Corruption confirmed (`errcode` 11/26): the quarantined
  `*.corrupt.<timestamp>` file is preserved for forensics; you may attempt
  recovery with `sqlite3 <quarantined> ".recover"` into a new file, then
  restore it in place. The freshly booted empty store is safe to keep
  using in the meantime.
- No sidecar / empty store without a quarantine file: confirm the data
  directory (`~/.keiko/`) has not moved and that the process has read/write
  access; do not delete the live database.
- Recurring quarantine of the same store: capture the `.diagnostic.json`
  (it is already redaction-safe) and open a finding — a repeated
  quarantine indicates a hardware or filesystem fault, not a Keiko defect.

---

### 11. A request failed with an opaque 500 and a correlation id

| Field             | Value                                                                     |
| ----------------- | ------------------------------------------------------------------------- |
| Severity          | Medium                                                                    |
| Surface           | Loopback BFF (any API route), chat streaming                              |
| Stable identifier | `{ "code": "INTERNAL", "correlationId": "…" }` + `X-Keiko-Correlation-Id` |

**Symptom**

An API call or a streamed chat turn fails. The UI surfaces a generic error
carrying a copyable support id; the JSON body is
`{ "error": { "code": "INTERNAL", "message": "An unexpected error occurred.", "correlationId": "<id>" } }`
and the response carries an `X-Keiko-Correlation-Id: <id>` header. A
mid-stream chat failure arrives as an SSE `error` frame whose data includes
the same `correlationId`.

**Root Cause**

An unexpected handler error reached the BFF's top-level catch. The response
body is intentionally opaque (no stack, class name, or raw provider message
is ever surfaced to the browser), but the underlying cause is **not**
discarded: it is written — redacted — to the server's diagnostic channel,
keyed by the correlation id. The same id is honoured when the UI supplies
it, so a single id ties the browser failure to exactly one server-side
record and, for a failed model call, to the gateway request id.

**Diagnostic Steps**

```bash
# Foreground the UI to capture the structured diagnostic line, then reproduce.
npx keiko ui --port 1983 2>&1 | tee keiko-foreground.log

# Locate the operator record for the failure by its correlation id.
grep '"correlationId":"<id>"' keiko-foreground.log
grep 'keiko-server:diagnostic' keiko-foreground.log | tail -n 20
```

The diagnostic record includes `correlationId`, `source`
(`server.top-level-catch` or `chat.stream`), `operation` (method + path),
`errorClass`, the redacted `message`, and — for a gateway failure — the
`gatewayRequestId`.

**Resolution**

- Use the `errorClass` and redacted `message` in the diagnostic record to
  identify the underlying fault (for example a store error, a gateway TLS
  failure — see entry 3 — or a filesystem error). Resolve that root cause.
- When filing a finding, include the correlation id and the redacted
  diagnostic line only; the diagnostic channel is already scrubbed of known
  secrets, but review paths before sharing. Do not attach raw request or
  response bodies.
- A single `INTERNAL` 500 does not take the server down: the process
  isolates the failure and keeps serving. A **repeated** `INTERNAL` on the
  same `operation` indicates a reproducible defect worth a finding.

---

### 12. Activity Log storage reports pressure or a failed retention

| Field             | Value                                                            |
| ----------------- | ---------------------------------------------------------------- |
| Severity          | High                                                             |
| Surface           | Activity Log persistence                                         |
| Stable identifier | `activity-log.pressure`, `activity-log.retention.pruned: failed` |

**Symptom**

The Activity Log contains one of these lines:

- `activity-log.pressure` with `pressureState` `disk-full`, `budget-exceeded`, `backpressure`,
  `low-disk-space` or `retention-blocked`;
- `activity-log.retention.pruned` with `retentionStatus: "partial"` or `"failed"`;
- `activity-log.segment.recovered` with `recoveryStatus: "failed"`;
- `activity-log.policy.conflict` (informational, not a failure — see below).

The records carry closed states, counts and byte sizes only; they deliberately contain no filesystem
path. `droppedEventCount` states how many events were lost.

**Root Cause**

One of three conditions:

- The filesystem is full or below the low-space threshold.
- The unprotected files exceed `KEIKO_LOG_RETENTION_BYTES` and retention could not free enough,
  for example because deletions failed or many processes hold active segments.
- Keiko refused a seal, a recovery or a deletion. The log directory changed identity, was
  redirected or was not owner-private, or a target failed the regular, owner-matched, single-link
  checks.

The triggering product operation continues. The line is evidence that the storage bound needs
operator attention, not permission to weaken the filesystem checks.

A separate, lower-severity line, `activity-log.policy.conflict` (#3554), is operator-visible but
never itself a storage failure: it means a cooperating process's own
`KEIKO_LOG_RETENTION_BYTES`/`_DAYS`/`KEIKO_LOG_PIN_QUOTA_BYTES` differed from the directory's one
stored governing policy. `policyResolution: "adopted"` means the store kept its existing bounds
(this process's own env was overridden); `"replaced"` means this process was the directory's sole
live writer and its own bounds now govern (a clean restart with a changed value taking effect). The
`stored*`/`requested*` fields name exactly which setting disagreed. Total disk use stayed within the
one governing budget plus the pin quota either way; the line exists so configuration drift across
cooperating deployments (a systemd unit, a container env, a shell profile) is visible, never silent.

**Diagnostic Steps**

1. Run `keiko support query --op activity-log.pressure --json` against the local Activity Log
   (likewise for the two ops below), or `keiko support analyze` on a `keiko support export`
   report. Read the latest `activity-log.pressure`,
   `activity-log.retention.pruned` and `activity-log.segment.recovered` lines: the state,
   `droppedEventCount`, and the used, budget, pin-quota and free bytes. Do not infer a path from the
   body-free record.
2. Check the free space on the filesystem that holds `<stateDir>`.
3. Stop every Keiko process using the state directory. Inspect `<stateDir>` and `<stateDir>/logs`
   without following links. On POSIX, confirm that both are owned by the expected account and have
   mode `0700`. On Windows, confirm the selected owner's ACL and that neither path is a junction or
   reparse redirect.
4. Confirm that every `activity-*.jsonl`, `server.log` and `server-YYYY-MM-DD.log` file is a
   regular, owner-matched file with one link. Preserve any unexpected link, symlink, device, FIFO or
   unknown name for investigation.

**Resolution**

Free disk space. Raise `KEIKO_LOG_RETENTION_BYTES` only within the space the filesystem can hold.
Restore an owner-controlled, non-redirected `logs` directory, and move suspicious entries aside
only while all writers are stopped. Restart Keiko and confirm that the next
`activity-log.pressure` line reports `cleared`, or that no new pressure line appears, and that the
next `activity-log.retention.pruned` reports `pruned`. Never delete, truncate or edit a segment by
hand to force the usage down. Retention removes the oldest unpinned files itself once the directory
is safe again.

A `policy.conflict` line needs no storage recovery — the store already kept the total bounded. To
make an intentionally changed `KEIKO_LOG_RETENTION_BYTES` take effect for the whole directory, align
every cooperating process's env and restart them one at a time so the last one to start is briefly
the sole live writer: it republishes the record, and later `adopted` lines stop.

---

### 13. Windows refuses an operator file as not owner-private

| Field             | Value                                                                            |
| ----------------- | -------------------------------------------------------------------------------- |
| Severity          | Medium                                                                           |
| Surface           | Local UI / Run engine                                                            |
| Stable identifier | `owner-private-file-not-owner-private`, `security.windows-owner-private.refused` |

**Symptom**

On Windows, Central Settings shows no MCP servers, or a Coding Workbench run reports a native
plugin, plugin package, remote skill, global OpenCode configuration document or external
instruction source as unreadable or invalid, although the file exists and is valid. The Activity
Log may contain `security.windows-owner-private.refused` with a `phase` of `resolve`, `inspect` or
`folder`.

**Root Cause**

These inputs are trusted only when they are owned by the user Keiko runs as and no other principal
may modify them ([ADR-0182](../adr/ADR-0182-windows-owner-private-files-via-handle-bound-dacl-inspection.md)).
On Windows this is decided from the file's ACL. Only the user, SYSTEM and Administrators may hold
write, delete or permission rights. A directory with a broad inherited ACL — a non-system drive,
where Authenticated Users have Modify by default, or a profile directory to which other local
accounts were added — makes every file inside it fail this check.

The phase `resolve`, and the phase `inspect` with the level `error`, mean that the check itself gave no
answer, and then every such file is refused (only the activated models and the model chosen last are still read). Mostly Windows PowerShell or `whoami.exe` is missing or
blocked by application control; the check may also have needed too long. The phase `inspect` with the
level `warn` concerns single files that Keiko or Windows could not read or judge. In both cases
`failureKind` names the cause, for example `EPERM` or `work-timeout`; for `account-unknown`, where `whoami.exe`
gave no usable answer, `causeKind` adds the code if it did not start or did not finish in time.

Where application control enforces PowerShell script rules (Constrained Language Mode), versions up to
1.7.2 refused every such file. Later versions check the file and every folder above it. There a file is
also refused, with the phase `folder`, when other accounts may do more in one of those folders than read
and create subfolders, or when one of the folders belongs to another account, has permissions that Keiko
cannot read, or is marked by Windows as a link (a mounted volume, a folder of a cloud drive). Files on a
mapped network drive are refused as well (`path-unsupported`). A Keiko that runs elevated there also
refuses a file that belongs to Administrators, and the built-in Administrator account cannot use such
files at all (`account-ambiguous`).

**Diagnostic Steps**

`keiko support query --op security.windows-owner-private.refused --json` prints the lines with their
phase, level and `failureKind`.

In Windows PowerShell, list the file's owner and the principals with write rights, by SID:

```powershell
$acl = Get-Acl -LiteralPath '<path-to-file>'
$acl.GetOwner([Security.Principal.SecurityIdentifier]).Value
$acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]) |
  Where-Object { $_.AccessControlType -eq 'Allow' } |
  ForEach-Object { '{0} {1}' -f $_.IdentityReference.Value, $_.FileSystemRights }
[Security.Principal.WindowsIdentity]::GetCurrent().User.Value
```

Any write-capable entry for a SID other than your own (last line), `S-1-5-18` or `S-1-5-32-544`
explains the refusal.

Under PowerShell script rules these commands are refused. Use these instead:

```powershell
whoami /user                            # your own SID
icacls '<path-to-file>'                 # the entries of the file
(Get-Acl -LiteralPath '<path-to-file>').Owner
```

For the phase `folder`, run the last two commands on every folder above the file, from the drive down.
The cause is a folder that belongs to an account other than you, SYSTEM, Administrators or
`NT SERVICE\TrustedInstaller`, or in which such an account may do more than read, execute and create
subfolders (`R`, `RX`, `AD`). An entry marked `(IO)` applies only to what is below the folder and is no
cause. `(Get-Item -LiteralPath '<folder>' -Force).Attributes` shows `ReparsePoint` for a folder that Windows
marks as a link.

**Resolution**

Restrict the file to its owner, SYSTEM and Administrators, removing all other entries:

```powershell
$me = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
icacls '<path-to-file>' /reset
icacls '<path-to-file>' /inheritance:r /grant:r "*${me}:(F)" '*S-1-5-18:(F)' '*S-1-5-32-544:(F)'
```

Under PowerShell script rules, put your SID from `whoami /user` in place of `${me}`. For a plugin
package directory, use the directory in both commands, add `/T` to both and grant `(OI)(CI)(F)` instead
of `(F)`. Keiko itself writes its private state files with this ACL.

A file that belongs to another account stays refused. Make it yours, which may need an administrator:
`icacls '<path-to-file>' /setowner '*<your-SID>'`. The same helps for a file of Administrators.

If the phase is `folder`, move the file to a folder below your own profile that is not part of a cloud drive
or a mounted volume. Where the folder that other accounts
can change is yours alone, you can restrict it instead, and take it over with `/setowner` as above if it
belongs to another account:

```powershell
icacls '<folder>' /reset
icacls '<folder>' /inheritance:r /grant:r '*<your-SID>:(OI)(CI)(F)' '*S-1-5-18:(OI)(CI)(F)' '*S-1-5-32-544:(OI)(CI)(F)'
```

Never do this to the top folder of a drive, to a Windows folder or to a folder that other people use:
it takes their access away.

If the phase is `resolve`, or `inspect` with the level `error`, ask your administrator to allow inbox
Windows PowerShell 5.1 and `whoami.exe` for Keiko; Keiko does not fall back to a weaker check. With the
level `warn`, make sure that your account can read the file and the folders above it, keep it on a local
drive, and try again: `replaced` means that the file was saved anew during the check.

---

### 14. Windows credential custody is `unattested`, `exposed`, or the vault is refused

| Field             | Value                                         |
| ----------------- | --------------------------------------------- |
| Severity          | High                                          |
| Surface           | CLI / Local UI / credential vault             |
| Stable identifier | `credentialCustody`, `security.vault.custody` |

**Symptom**

`keiko status` prints a `Credential custody:` line that is not `attested`, `/api/health` carries
`credentialCustody` with `unattested`, `exposed` or `protected`, or a stored credential (for example
a Jira token) cannot be used and the Activity Log holds `security.vault.custody` with
`outcome: refused`.

**Root Cause**

On Windows, Keiko keeps the key that seals stored credentials in a key file. Before it reads that
key it asks Windows who may access the key file and its folder
([ADR-0182 D5](../adr/ADR-0182-windows-owner-private-files-via-handle-bound-dacl-inspection.md)).

| State        | Meaning                                                                                                                                                                                                                                                          |
| ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `attested`   | Only this account, SYSTEM and Administrators can reach the key file and its folder.                                                                                                                                                                              |
| `protected`  | The folder was open to other accounts. Keiko made it private. The key file itself was private, so the key was not readable.                                                                                                                                      |
| `exposed`    | The key file was readable by another account before Keiko protected it. The key may have been read.                                                                                                                                                              |
| `unattested` | Keiko could not confirm it: PowerShell or `whoami.exe` is blocked or gave no usable answer, one of the two could not be judged, or a folder above them may be changed by another account or is a link for Windows. Nothing is claimed; credentials keep working. |
| refused      | The key file or folder is reachable by another account and Keiko could not make it private, it is a link or not a regular file or folder, or it was replaced during the check. Keiko does not read the key (fails closed).                                       |

**Diagnostic Steps**

```bash
keiko status            # the standing place for the custody state
```

`keiko status` and `/api/health` always show the current state. A support report carries the
`security.vault.custody` line only when it belongs to the reported incident's evidence: around a
vault key-resolution failure (the refused case), or in a report filed at that moment. An
`unattested` or `exposed` state on an otherwise healthy start is not in a support report; read it
from `keiko status`. `keiko support analyze <report.json> --json` shows the line with its level and error kind (an
`error` line with `unsafe-target` is the refused outcome); the line's `target` and `reason` are not
projected. `keiko support query --op security.vault.custody --json` prints them on the computer itself.

The workspace shows a notice for `exposed` and `unattested`. The state is kept for the lifetime of
the server process only: `exposed` is reported by the start that found and protected the key file.
After a restart the key file is private and the state is `attested`, so a person who did not see
the notice or `keiko status` during that run does not learn of the exposure from them. The lasting
record is the Activity Log line `security.vault.custody` with `outcome: exposed`.

**Resolution**

- `exposed`: replace the stored tokens (disconnect and reconnect the Jira Pod with a new token),
  because the old key may have been read. The files are private from now on.
- `unattested`: allow the inbox Windows PowerShell and `whoami.exe` to run for this account, or accept the state: it
  is the custody Keiko had before this check existed. It is never reported as `attested`. If
  `keiko support query` (above) shows the reason `untrusted-folder`, move the folder that holds
  `keiko.config.json` and the credentials, as a whole, to a folder below your own profile that is not part of a cloud
  drive or a mounted volume, or restrict the open folder as described in entry 13, phase `folder`.
- refused: restrict the credential folder and key file next to `keiko.config.json` to this account,
  SYSTEM and Administrators, and remove entries for other accounts. An owner other than this
  account, SYSTEM or Administrators (`foreign-owner`) must be corrected by an administrator. If the line's `reason` is `not-directory` or
  `not-regular-file`, put a real folder or file in the place of the link. With `replaced`, start Keiko again.
- `protected` needs no action.

---

## HTML Manual Knowledge Pod refresh

Common failures and operational guidance for explicit refresh of an indexed HTML manual
Knowledge Pod are documented separately. Refer to the
[HTML Manual Knowledge Pod refresh runbook](./html-manual-pod-refresh.md) for scenarios
including crawl limit exhaustion, embedding-model incompatibility, fail-closed refresh
behaviour, and empty-crawl handling. The runbook documents validated domain behaviour; the
live, user-triggerable entry point is a tracked follow-up (see the runbook's own status note).

---

## Atlassian connector

Failures when verifying a connector, syncing Confluence or Jira into a connector pod, running a
live Jira read, or performing a governed write action are documented separately. Refer to the
[Atlassian connector troubleshooting runbook](./atlassian-connector.md) for every verify status
(`auth-failed`, `forbidden`, `unreachable`, `timeout`) and degradation reason (`permission-denied`,
`rate-limited`, `unavailable`, `scope-exceeded`, `bounds-exceeded`, `cancelled`, `malformed-payload`,
`conflict`, `invalid-transition`, and the scope/authority denials), including the
`NODE_EXTRA_CA_CERTS` guidance for enterprise proxy and CA failures. Jira Pods that disappear from
the list after the configuration file moved are covered in
[Jira Pods are gone after the configuration file moved](./jira-pods-gone-after-configuration-moved.md).

---

A fetch, pull or push to GitHub that asks for a GitHub connection in Knowledge Pods, or a refused
push credential, is covered in
[GitHub fetch, pull or push needs a GitHub connection](./github-connection-required.md).

---

An MCP server's tool that the server's card in Settings names as not usable in Keiko, including a
tool whose name stopped working after an update, is covered in
[An MCP server's tool is not usable in Keiko](./mcp-server-tool-not-usable.md).

---

A push requested in Chat that is refused before its card because of its address
(`destination-not-allowed`, `destination-ambiguous`, `destination-too-long`) is covered in
[A Chat push is refused because of its address](./chat-git-push-destination-refused.md).

---

A repository that cannot be opened because it holds a large untracked tree (an un-ignored `node_modules`) — "The selected checkout could not be opened." or "Could not load the repository status." — is covered in [Open a repository with many untracked files](git-status-many-untracked-files.md), including the `.gitignore` advice.

---

A verification run whose packages could not be installed or used (`registry-*`,
`lockfile-registry-mismatch` or `installed-platform-foreign`) is covered in
[A governed check cannot install the project's packages](./governed-check-package-registry.md).

---

## Related documentation

- [README](../../README.md) — installation, daily use, and configuration.
- [Local UI guide](../ui-runbook.md) — UI start and stop semantics, supported project paths.
- [Security boundaries](../security-and-audit-boundaries.md) — trust boundaries that constrain resolutions in this guide.
- [Local runtime state contract](../local-runtime-state-contract.md) — files written under `.keiko/` and `~/.keiko/`.
- [Keiko Editor troubleshooting](../keiko-editor/troubleshooting.md) — Monaco workers, CSP, unsupported files, completion, and verification failures.
- [HTML Manual Knowledge Pod refresh runbook](./html-manual-pod-refresh.md) — refresh-specific troubleshooting and operational guidance.
- [Atlassian connector troubleshooting runbook](./atlassian-connector.md) — verify statuses, sync and write degradation reasons, and enterprise proxy/CA failures for the Atlassian connector.
- [Jira Pods are gone after the configuration file moved](./jira-pods-gone-after-configuration-moved.md) — an empty Jira Pod list because the credential custody lives beside the configuration file in use.
- [Native OS file/folder dialog runbook](./native-file-dialog.md) — unsupported platforms, macOS privacy (TCC) read limits, and Windows interactive-session requirements for Browse.
- [macOS portable first-launch runbook](./macos-portable-first-launch.md) — the "damaged" Gatekeeper verdict, silent double-click exits, and same-path adoption for hand-moved bundles.
- [Windows portable first-launch runbook](./windows-portable-first-launch.md) — the console flash-and-exit, the three native bootstrap dialogs, and the detached UI server that outlives the setup companion.
- [Task workspace identity rule retired](./task-workspace-identity-rule-retired.md) — the Coding Workbench refuses to bind a previously bound repository because its managed workspace was registered under a retired identity rule; re-register it through the operator-approved repair.
- [Start a coding run on an npm installation](./coding-workbench-npm-installation-runtime.md) — "Starting a coding run stays unavailable until this installation's coding runtime is confirmed active" on an npm-installed Keiko: install `@oscharko-dev/keiko-coding-runtime-darwin-arm64` or `-darwin-x64` next to Keiko (1.1.2).
- [Coding Workbench run blocked inside a task workspace](./coding-workbench-task-workspace-run-blocked.md) — every edit refused as out of scope, or every verification failing as `WORKSPACE_TRUST_REQUIRED`/`PROJECT_NOT_FOUND`, inside a managed task worktree; the 2026-09-03 repair and the gateway readiness step. Also: binding a trusted repository failing `PROVISIONING_FAILED` after the worktree was created (script-trust derivation refused the managed root, 2026-09-10), and a run failing `runtime-failed` on its first large edit because the durable history gate refused the sidecar's record of a legitimate changeset (2026-09-10); every `keiko_verification` failing with `PathDeniedError` because the raw status reader's filesystem helpers asked the plain port for a managed worktree below `.keiko` (2026-09-10); every verification failing with a bare `Error` because the repository tracks `.idea/` and the raw status reader treated a deny-listed path as an incomplete snapshot (2026-09-10); a run failing on its first turn after three `invalid-shape` rejections of one tool call because the gateway's correction never named the missing required properties (2026-09-10); and a run ending as `cancelled` that nobody stopped, because the server process shut down under it and the activity log recorded only the shapes that left behind (2026-09-10); and a run ending as failed with `edits-blocked` or `edit-retries-exhausted` after its governed edits were refused with the same reason several times in a row (#3873).
- [Coding Workbench cannot undo because the data folder path is too long](./coding-workbench-undo-path-too-long.md) — a finished Windows task shows "You can’t undo these changes"; move the data folder to a shorter path without losing it.

For new entries, follow the [troubleshooting entry template](./_template.md).

### Knowledge Pods take longer to open after an update

**Symptom**

The first start after an update takes longer on a computer with many indexed passages.

**Root Cause**

Upgrading a store older than schema 36 builds a lookup index over the stored vectors. The time
depends on the number of passages and disk speed. Keiko 1.7.2 and earlier refuse the upgraded
store. Each later schema upgrade also requires a binary that understands that version.

**Diagnostic Steps**

Look for `knowledge.store.migrated` in the Activity Log. `vectorIndexBuilt` identifies an upgrade
that included this index and `durationMs` measures the entire upgrade through commit.
A second normal open skips that work.

**Resolution**

Allow the first open to finish. Before updating, stop Keiko and back up the complete data
directory. To roll back, stop Keiko and restore that pre-update copy and its matching key
material before starting the matching older version. Keep the upgraded copy separate.
