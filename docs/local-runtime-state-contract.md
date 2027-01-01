# Local Runtime State Contract

This document enumerates the local paths, environment variables, and durable stores that Keiko
intentionally reads or writes. It is a current-state contract, not a historical rollout or
compatibility playbook. The updater section includes #3405's versioned durable session and
native-handoff boundary; it does not assert that release qualification has completed.

## Principles

- Explicit CLI flags override environment variables; environment variables override defaults.
- Secrets enter through local config, local environment, or explicit local setup flows only.
- Local credentials (model-gateway API keys and the Figma PAT) persist only as AES-256-GCM sealed
  material in per-feature vaults; `keiko.config.json` stores non-secret provider metadata and stable
  secret references (`apiKeySecretRef`), never secret values. Environment-variable credentials stay
  transient and are never written back. See [ADR-0046](adr/ADR-0046-local-credential-vault.md).
- On macOS each vault key sits in the login keychain unless its own variable supplies one.
  `KEIKO_OS_KEYCHAIN=off` withholds the keychain from a process and its vaults, which is what
  end-to-end servers and labs set: keys then come from `0600` keyfiles beside the stores, which is
  weaker custody, and data sealed under a keychain key does not open. A process under vitest never
  reaches the keychain. `security.keychain.withheld` records the choice with its closed reason.
- UI database and memory-vault configured paths use fail-closed validation; path escapes and
  symlink-based bypasses are rejected.
- A default `.keiko` that is a link is refused when a command would use it as its state directory. The `.keiko` of the home
  folder and of the desktop shortcut's folder is excepted: it may be a link to a folder inside the
  start folder, which `keiko launcher`, `start`, `stop`, `status` and `restart` judge before they
  resolve it. To these commands, a state directory that the person names may itself be a link inside
  the home folder. Neither link lets Keiko itself start: the UI database refuses a path that leads through a link,
  unless `KEIKO_UI_DATA_DIR` and `KEIKO_MEMORY_DIR` name real folders. A linked `logs` folder is
  refused in every state directory: `keiko start`, `restart` and `ui` then name the folder and do not
  start Keiko, because it does not run without its Activity Log.
- Evidence and memory remain local machine state, not a hosted compliance archive; neither is
  a hosted service. See [Evidence artifact confidentiality](#evidence-artifact-confidentiality)
  and [ADR-0048](adr/ADR-0048-evidence-artifact-confidentiality.md).

## Inventory

| Surface                   | Resolution                                                                                                                                                                                    | Owner                                                          | Notes                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Gateway config file       | `--config` → `KEIKO_CONFIG_FILE` → sibling `keiko.config.json` next to the resolved UI DB path                                                                                                | `@oscharko-dev/keiko-cli`, `@oscharko-dev/keiko-server`        | JSON config; stores only non-secret provider metadata and stable secret references (`apiKeySecretRef`), never secret values.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| Gateway credentials       | `KEIKO_DEFAULT_*` and `KEIKO_MODEL_<ID>_*` environment variables                                                                                                                              | `@oscharko-dev/keiko-security`, `@oscharko-dev/keiko-server`   | Read from local environment; not written back by Keiko.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| Provider credential vault | `<gateway-config dir>/credentials/provider-credentials.vault`; key via `KEIKO_PROVIDER_CREDENTIALS_KEY` → keychain `keiko-provider-credentials-vault` → `0600` keyfile                        | `@oscharko-dev/keiko-security`, `@oscharko-dev/keiko-server`   | AES-256-GCM sealed model-gateway API keys, referenced from config by `apiKeySecretRef`. See [ADR-0046](adr/ADR-0046-local-credential-vault.md).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| Figma PAT vault           | `<evidence dir>/figma/figma-token.vault`; key via `KEIKO_FIGMA_KEY` → keychain `keiko-figma-vault` → `0600` keyfile                                                                           | `@oscharko-dev/keiko-server`                                   | AES-256-GCM sealed Figma personal access token, resolved before the config/env fallback (ADR-0037).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| UI database               | `--ui-db` or `KEIKO_UI_DATA_DIR/keiko-ui.db` or `~/.keiko/keiko-ui.db`                                                                                                                        | `@oscharko-dev/keiko-server`                                   | Local SQLite store for projects, chats, canonical messages, and other UI state.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| Evidence directory        | `--evidence-dir` or `KEIKO_EVIDENCE_DIR` or `./.keiko/evidence/`                                                                                                                              | `@oscharko-dev/keiko-evidence`                                 | Redacted JSON manifests and related local evidence files.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Consumer package scripts  | `keiko:start`, `keiko:stop` in the consumer `package.json`                                                                                                                                    | `@oscharko-dev/keiko-cli`                                      | Written by `keiko init`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Lifecycle files           | `KEIKO_STATE_DIR/ui.pid` or default `.keiko/` (a legacy `ui.log` is no longer written)                                                                                                        | `@oscharko-dev/keiko-cli`                                      | Runtime-only process state.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Folder trust marks        | `.keiko/state-id`, `.keiko/.gitignore`, `<home>/.keiko/trusted-folders`                                                                                                                       | `@oscharko-dev/keiko-cli`                                      | A random id, and the profile list of ids and folder paths; no content (ADR-0024, 2026-12-25).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| CLI control state         | Linux `~/.local/state/keiko/control/`; macOS `~/Library/Application Support/Keiko/control/`; Windows `%USERPROFILE%\AppData\Local\Keiko\control\`                                             | `@oscharko-dev/keiko-cli`, `@oscharko-dev/keiko-server`        | Fixed, non-overridable location for the existing activity-log sink when a CLI command must audit or remove its selected runtime-state tree, or safely record a refused support export. Contains only body-free Activity Log segments in `logs/`; never customer content or a second log format.                                                                                                                                                                                                                                                                                                                                               |
| Update recovery state     | `KEIKO_STATE_DIR/updates/` or default `.keiko/updates/`                                                                                                                                       | `@oscharko-dev/keiko-server`                                   | Content-free update runtime state, remediation action status, audit events, and previous-version recovery manifests for failed or partial governed updates.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| npm update work folder    | `<global node_modules>/.keiko-update/`, beside the installed package                                                                                                                          | `@oscharko-dev/keiko-server`                                   | For npm installations (ADR-0099, npm updates). `running/` exists as soon as a Keiko has run: one small file with process number and port per running Keiko. The rest exists while an update is read, prepared or switched: the staged version, its npm cache, the activator, locks, the pending record, the schema versions of the stores before the first start (`stores.json`, with their local paths) and the result. No customer content. The old version is removed after the first successful start, everything else but `running/` and the locks by a later start once it is a day old. `npm uninstall -g` does not remove the folder. |
| Portable install state    | `KEIKO_STATE_DIR/portable-install-state.json` or default `.keiko/portable-install-state.json`                                                                                                 | `@oscharko-dev/keiko-cli`                                      | Content-free portable managed-install and registration attestation, bounded local managed-root locator metadata for reversible repair/uninstall, and failed-setup status with hashed install/launcher identities and bounded failure codes only. It never stores portable payloads, archives, customer content, secrets, logs, prompts, model output, or customer repository files.                                                                                                                                                                                                                                                           |
| Local `.env` discovery    | Current working directory `.env` for the closed allowlist `FIGMA_ACCESS_TOKEN` only                                                                                                           | `@oscharko-dev/keiko-cli`                                      | Read-only connector convenience surface; `KEIKO_*` runtime configuration must come from explicit flags or the process environment.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Memory vault              | `memoryDir` → `KEIKO_MEMORY_DIR` → `KEIKO_STATE_DIR/memory/keiko-memory.db` → `~/.keiko/memory/keiko-memory.db`                                                                               | `@oscharko-dev/keiko-memory-vault` and related memory packages | Local SQLite STRICT/WAL store; workspace-local paths are rejected.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Workspace search index    | `KEIKO_WORKSPACE_INDEX_DIR` → `KEIKO_STATE_DIR/workspace-index/` → `~/.keiko/workspace-index/`; key via `KEIKO_WORKSPACE_INDEX_KEY` → keychain `keiko-workspace-index-vault` → `0600` keyfile | `@oscharko-dev/keiko-workspace`, `@oscharko-dev/keiko-server`  | AES-256-GCM sealed bounded repository-discovery, lexical-cache and query-match snapshots, plus content snapshots holding each file's already redacted evidence-lane text so a new question need not read it again (#4457, ADR-0022). The automatic key ladder requires no model-provider setup; legacy plaintext, tampered, or wrong-key snapshots are ignored and rebuilt from the governed workspace.                                                                                                                                                                                                                                       |
| Git lock records          | `git-locks/` next to the resolved UI DB path; one empty file per Git lock Keiko holds, removed with the lock, so that only a lock of this Keiko is ever released after a crash                | `@oscharko-dev/keiko-workspace`                                | Empty private files named by a random id; no path, branch or content.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |

The inventory is exhaustive for durable state. Notably **not** in it: the structural
code-intelligence index that backs repository grounding. It is an in-process LRU cache in
`@oscharko-dev/keiko-workspace` with no on-disk tier — a cold start rebuilds it from the governed
workspace. Releases before issue #2670 persisted it as plaintext JSON under
`<workspace-root>/.keiko/code-intelligence/`; that tier is removed, because the index is a
reconstructive projection of the workspace (absolute root, scanned paths, symbol and DTO field
names, call/reference edges, endpoint routes) and an unsealed artifact carrying it satisfied none of
the [confidentiality controls](#confidentiality-classes-and-controls) below. Keiko never deletes an
existing artifact left by an older release; the
[local-state auditor](#local-state-verification-audit) reports one as residue for the operator to
remove.

## Precedence ladders

| Surface         | Precedence                                                                                     |
| --------------- | ---------------------------------------------------------------------------------------------- |
| Gateway config  | `--config` → `KEIKO_CONFIG_FILE` → sibling `keiko.config.json`                                 |
| UI DB           | explicit option → `KEIKO_UI_DATA_DIR/keiko-ui.db` → `~/.keiko/keiko-ui.db`                     |
| Evidence dir    | `--evidence-dir` → `KEIKO_EVIDENCE_DIR` → `./.keiko/evidence/`                                 |
| Lifecycle state | `--state-dir` → `KEIKO_STATE_DIR` → `.keiko/`                                                  |
| Memory vault    | `memoryDir` → `KEIKO_MEMORY_DIR` → `KEIKO_STATE_DIR/memory/` → `~/.keiko/memory/`              |
| Workspace index | `KEIKO_WORKSPACE_INDEX_DIR` → `KEIKO_STATE_DIR/workspace-index/` → `~/.keiko/workspace-index/` |

`keiko ui` and the development runner behind `npm run dev:start` fill an absent or empty
`KEIKO_EVIDENCE_DIR` with `<state dir>/evidence/`, so the UI server's evidence, including the memory
audit the Journal reads, stays with its state. The `./.keiko/evidence/` fallback applies to the
other CLI commands and to direct library use.

## Portable install state record

`portable-install-state.json` persists a content-free discriminated union with shared fields
`schemaVersion: 1`, `platformTarget`, `status`, `updateEligible`, `packageVersion`, `stable`, and
`updatedAt`.

| Persisted record         | Required shape                                       | Status-specific fields                                                                                                                                                                                                                                                                                                                                                        |
| ------------------------ | ---------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Managed portable install | `status: "managed"` and `updateEligible: true`       | Optional `managedRootLocator` with `kind: "default"`, `kind: "home-relative"` plus a bounded relative `path`, or `kind: "absolute-local"` plus a bounded absolute local `path`; managed-only attestation hashes `setupManifestSha256`, `installRootIdentitySha256`, and `launcherIdentitySha256`.                                                                             |
| Failed setup             | `status: "setup-failed"` and `updateEligible: false` | Optional bounded `failureReason`; when a previously attested managed install exists, its package-version floor, platform target, and opaque setup-manifest, install-root-identity, and launcher SHA-256 attestations are retained solely to authorize fresh-payload recovery. The root-identity hash is not a root locator; failed records never retain `managedRootLocator`. |

The persisted union does not store portable payload bytes, ZIP archives, customer repositories,
customer document content, prompts, model output, logs, secrets, or credential material. Reader-side
attestation refuses a symlinked state file, ignores policy-invalid managed-root candidates, and
re-attests managed installs plus registration artifacts before repair or uninstall acts on them.

## Confidentiality classes and controls

Local at-rest confidentiality is enforced by **five distinct controls**. They are independent: one
does not substitute for another, and the contract does not claim a control where it is not applied.

- **File permissions** — owner-only POSIX modes (`0o600` files, `0o700` directories) set at write
  time and re-normalized by `keiko repair`. On Windows (NTFS) and filesystems without POSIX modes
  the `chmod` is a no-op and access is governed by platform ACLs.
- **Redaction** — secret-shaped substrings are scrubbed before a record is persisted. Redaction
  reduces secret leakage at persistence time; it is not encryption and does not protect the
  non-secret remainder of an artifact.
- **Encryption at rest** — AES-256-GCM sealing of reconstructive content columns/files with a key
  resolved outside the data (env → OS keychain → co-located keyfile). Encryption protects content
  on a copied or synced store; it does not protect metadata kept cleartext for indexing, and it does
  not defeat a live process or a host where the key is already unlocked (see
  [Limitations](#limitations-honest-threat-model)).
- **Retention** — deterministic, fail-safe purge of bounded artifacts (QI manifests by stamped
  policy; Figma snapshots by count cap). Retention reduces how long content persists; it is not a
  confidentiality control for content that is still within its retention window.
- **Tamper evidence** — SHA-256 integrity hashes (QI manifests) and AES-256-GCM authentication
  (sealed columns, vaults, key-verification probes) make undetected modification fail closed.
  Tamper evidence detects modification; it does not prevent it and is not encryption.

The following matrix records, per durable surface, which controls apply (`yes`), do not apply
(`n/a`), or are an explicitly documented deferral (`deferred`). It is the consolidated, audited view
of the local-at-rest posture; the deterministic auditor in
[Local-state verification audit](#local-state-verification-audit) checks these expectations against a
real `.keiko` tree.

| Surface (file)                                                                                           | File permissions | Redaction                                 | Encryption at rest                            | Retention                                                                                                               | Tamper evidence                                                                   | Governing decision                                                                                      |
| -------------------------------------------------------------------------------------------------------- | ---------------- | ----------------------------------------- | --------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| Gateway config (`keiko.config.json`)                                                                     | yes              | n/a                                       | n/a (secret refs only)                        | n/a                                                                                                                     | n/a                                                                               | [ADR-0046](adr/ADR-0046-local-credential-vault.md)                                                      |
| Provider credential vault (`*.vault` + `*.key`)                                                          | yes              | n/a                                       | yes (AES-256-GCM)                             | n/a                                                                                                                     | yes (GCM auth)                                                                    | [ADR-0046](adr/ADR-0046-local-credential-vault.md)                                                      |
| Figma PAT vault (`figma-token.vault` + key)                                                              | yes              | n/a                                       | yes (AES-256-GCM)                             | n/a                                                                                                                     | yes (GCM auth)                                                                    | [ADR-0037](adr/ADR-0037-figma-snapshot-boundary.md), [ADR-0046](adr/ADR-0046-local-credential-vault.md) |
| Memory vault (`keiko-memory.db`)                                                                         | yes              | yes (audit events)                        | yes (content columns)                         | n/a                                                                                                                     | yes (GCM auth)                                                                    | [ADR-0035](adr/ADR-0035-memory-vault-encryption-at-rest.md)                                             |
| Local Knowledge (`capsules.db`)                                                                          | yes              | n/a                                       | yes (content columns)                         | n/a                                                                                                                     | yes (GCM auth + sealed probe)                                                     | [ADR-0047](adr/ADR-0047-local-knowledge-content-encryption.md)                                          |
| Workspace search index (`workspace-index-*.json`)                                                        | yes              | n/a                                       | yes (complete snapshot)                       | yes (cap 128)                                                                                                           | yes (GCM auth)                                                                    | [ADR-0022](adr/ADR-0022-connected-context-privacy.md)                                                   |
| UI database (`keiko-ui.db`)                                                                              | yes              | n/a                                       | deferred (project/chat/message content)       | n/a                                                                                                                     | n/a                                                                               | [ADR-0013](adr/ADR-0013-ui-local-persistence-for-projects-and-chats.md)                                 |
| Evidence run manifests (`<runId>.json`)                                                                  | yes              | yes                                       | deferred                                      | n/a                                                                                                                     | n/a                                                                               | [ADR-0048](adr/ADR-0048-evidence-artifact-confidentiality.md)                                           |
| QI manifests (`<runId>.qi.json`)                                                                         | yes              | yes                                       | deferred                                      | yes                                                                                                                     | yes (SHA-256)                                                                     | [ADR-0048](adr/ADR-0048-evidence-artifact-confidentiality.md)                                           |
| QI candidates (`<runId>.candidates.json`)                                                                | yes              | yes                                       | deferred                                      | yes                                                                                                                     | n/a                                                                               | [ADR-0048](adr/ADR-0048-evidence-artifact-confidentiality.md)                                           |
| Figma snapshots (JSON / PNG side-files)                                                                  | yes              | yes                                       | deferred                                      | yes (cap 500)                                                                                                           | PNG side-file SHA-256                                                             | [ADR-0048](adr/ADR-0048-evidence-artifact-confidentiality.md)                                           |
| Activity logs (`logs/` segments, the CLI control root, and the store's one governing policy record)      | yes              | yes                                       | deferred                                      | yes (256 MiB and 14 days by default, plus a 64 MiB pin quota, one governing budget shared across cooperating processes) | n/a                                                                               | [ADR-0173](adr/ADR-0173-server-activity-log-v2-machine-reconstruction-contract.md)                      |
| Support incidents (`support-incidents/`)                                                                 | yes              | yes (body-free descriptors)               | n/a                                           | yes (24 hours; byte-policy reservations and eligible-candidate rollover)                                                | n/a                                                                               | [ADR-0173](adr/ADR-0173-server-activity-log-v2-machine-reconstruction-contract.md)                      |
| Support reports (`support-reports/`, the default `keiko support export` directory)                       | yes              | yes (registered body-free causal closure) | n/a (made for manual, user-initiated sharing) | n/a (kept until the user deletes it; at most 10 MiB each)                                                               | yes (SHA-256 section and report digests; authenticity stays unknown)              | [ADR-0173](adr/ADR-0173-server-activity-log-v2-machine-reconstruction-contract.md)                      |
| Activity Log manifests (`activity-log-manifests/`, derived and rebuildable)                              | yes              | yes (body-free metadata)                  | n/a                                           | yes (one per retained sealed segment, 256 KiB each)                                                                     | yes (SHA-256 digest; rebuilt on mismatch)                                         | [ADR-0173](adr/ADR-0173-server-activity-log-v2-machine-reconstruction-contract.md)                      |
| Lifecycle / launcher / portable install (`ui.pid`, `launcher-state.json`, `portable-install-state.json`) | yes              | n/a                                       | n/a (content-free local runtime metadata)     | n/a                                                                                                                     | yes (launcher and install identity hashes; symlink-refusing portable attestation) | this contract                                                                                           |
| Update recovery manifests (`updates/*`)                                                                  | yes              | n/a                                       | n/a (content-free)                            | yes (one prev)                                                                                                          | manifest validation                                                               | [ADR-0099](adr/ADR-0099-governed-in-app-updates-and-release-impact-contract.md)                         |

`deferred` is a documented, bounded decision — not an oversight. Customer-reconstructive evidence
artifacts are not encrypted at rest in `0.3.0`; the compensating controls are owner-only permissions,
redaction-before-persist, and deterministic bounded retention. See
[ADR-0048](adr/ADR-0048-evidence-artifact-confidentiality.md) and
[Evidence artifact confidentiality](#evidence-artifact-confidentiality).

## Confidentiality enforcement (`keiko repair` / `keiko uninstall`)

`keiko repair` and `keiko uninstall --state` operate on an allowlisted manifest of the
Keiko-owned artifacts above, resolved relative to the configured state directory
(`packages/keiko-cli/src/state-paths.ts`). The manifest covers lifecycle and launcher files,
the UI / Memory / Local-Knowledge databases and their `-wal`/`-shm` sidecars, the Memory Vault's
keyfile, the launch-order record, empty managed task-workspace and secure-reader directories, Evidence and
Quality-Intelligence records, update recovery manifests/audit logs, the gateway config, and the sealed credential vaults
(`credentials/*.vault` + keyfile, `evidence/figma/*.vault` + keyfile). The Memory Vault keyfile and the
launch order are recognized by their writer's exact format and corroborating Keiko state. A managed worktree
root that contains files or worktrees is left intact. A candidate that vanishes during
inspection is skipped. Repair reports unreadable candidates individually and leaves their files
untouched. It records these failures in CLI control state when that destination is disjoint from the
selected tree. An ownership-read error stops the uninstall manifest file-removal phase and uses its
structured failure path.

- **Repair** normalizes POSIX permissions to `0o700` for Keiko-owned directories and `0o600`
  for Keiko-owned files, reports lingering plaintext credentials, and is content-free
  (paths and categories only). For managed portable installs it also attests the portable
  install record plus any user-local registration artifact before mutation, and refuses
  symlinked state/registration files or unknown/tampered managed-install entries. It never
  deletes a store and never chmods an unrecognized customer file. On Windows it reports that
  NTFS ACLs govern access instead of applying modes.
- **Uninstall `--state`** removes the manifest artifacts and then the state directory, but
  only once no unrecognized customer file or symlink remains beneath it. It never follows a
  symlink out of `.keiko` and never recursively deletes an arbitrary directory. Filesystem
  unlinking does not guarantee secure erasure of SSD-backed data. Portable managed uninstall
  likewise proves the managed-install tree and user-local registration artifacts are safe
  first, refusing symlinks and unknown managed-install entries before any removal. Start,
  forced-stop, completion, and failure events use the fixed per-user CLI control-state log, not
  the tree being deleted, so the command cannot erase or asynchronously recreate its own evidence.
  Dry runs and scripts-only operations follow the same lifecycle contract. One correlation joins
  install-layout normalization to the operation, selected targets are represented only by SHA-256,
  and completion records removal/retention disposition plus body-free counts. The command never
  opens a second durable log: a control-root overlap or pre-validation failure is reported at the
  terminal and exits non-zero before any sink is opened, while a failure after successful isolation
  is retried only through the established control-state log.

## Evidence artifact confidentiality

Local evidence is **local machine state, not a hosted compliance archive**. Keiko does not sync,
replicate, back up, or export evidence to any remote service; there is no disaster-recovery
guarantee and no remote audit ledger. Redaction reduces secret leakage at persistence time;
permissions, retention, and (where applied) encryption reduce local at-rest exposure. The two are
distinct controls and one does not substitute for the other. The governing decision is
[ADR-0048](adr/ADR-0048-evidence-artifact-confidentiality.md).

Evidence artifacts are classified into four confidentiality tiers:

| Class                   | Example artifacts                                                                                                     | Controls                                                                                                                                         |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| Customer-reconstructive | `<runId>.candidates.json` (generated test-case bodies), Figma snapshot JSON (`irJson`/`tokens`), Figma PNG side-files | `0o600` file / `0o700` dir, redaction, deterministic bounded retention. Encryption-at-rest deferred (see below).                                 |
| Customer-metadata       | QI run manifests (`<runId>.qi.json`), Prompt Enhancement manifests (`<runId>.pe.json`)                                | Redacted-by-construction, integrity-hashed (tamper-evident reads), `0o600`/`0o700`.                                                              |
| Process evidence        | Run manifests (`<runId>.json` under `evidence/`)                                                                      | Redacted workflow summaries, `0o600`/`0o700`.                                                                                                    |
| Operational             | Atomic `*.tmp` write files, lock/sidecar files                                                                        | Transient; `0o600`/`0o700`; temp write files may briefly contain the target payload and are ignored by read/list paths after interrupted writes. |

**Write-time permissions.** All evidence, Quality Intelligence, Prompt Enhancement, companion,
figma-snapshot, and binary side-file writers create directories with mode `0o700` and files with
mode `0o600` at write time on POSIX filesystems. The mode is best-effort: on Windows (NTFS) and
filesystems without POSIX modes the `chmod` is a no-op and access is governed by platform ACLs.
`keiko repair` detects and remediates permission drift on supported filesystems without reading
file content (see [Confidentiality enforcement](#confidentiality-enforcement-keiko-repair--keiko-uninstall)).

**Retention enforcement.** Retention policy identifiers are operational, not passive metadata.
Quality Intelligence run manifests are purged deterministically per their stamped retention
profile (`qi:short-30d` / `qi:standard-90d` / `qi:long-365d`) once per server instance at startup;
the purge is **fail-safe** — a run is retained on any uncertainty (unknown policy id, a newest-N
slot, an unreadable or tamper-failing manifest, or a missing/unparseable timestamp) and every
deletion routes through the realpath-contained, symlink-refusing deletion primitive. Figma
snapshots are bounded by a configurable count cap (default `500`, oldest-by-`fetchedAt` evicted)
enforced once per snapshot-store instance. Startup-purge receipts are not yet written to a
persistent audit ledger (keiko-server has none today); the purge is deterministic but, like the
user-initiated delete route, not yet attested in an audit trail.

**Encryption scope.** In `0.3.0`, customer-reconstructive evidence artifacts are **not** encrypted
at rest. The compensating controls are owner-only `0o600` permissions, deterministic bounded
retention, and redaction-before-persist. This deferral is explicit and documented in
[ADR-0048](adr/ADR-0048-evidence-artifact-confidentiality.md); the atomic write boundary in every
evidence writer is preserved as the seam to introduce a cipher later. By contrast, local
credentials ([ADR-0046](adr/ADR-0046-local-credential-vault.md)) and Local Knowledge configured
content columns ([ADR-0047](adr/ADR-0047-local-knowledge-content-encryption.md)) are sealed with
AES-256-GCM, because those stores hold reconstructive content with no redaction or short-retention
mitigation available. Local Knowledge's `chunk_lexical_index.text` and `exact_text` columns are the
documented exception: they remain a plaintext lexical retrieval projection, are treated as
reconstructive residual data, and are scanned by the local-state auditor for secret-shaped material.

## Local-state verification audit

A deterministic, read-only auditor (`scripts/check-local-state.mjs`) verifies that a real `.keiko`
tree matches the [confidentiality classes and controls](#confidentiality-classes-and-controls) above.
It imports only `node:fs` and `node:sqlite`, never decrypts content (every encryption check reads the
on-disk sealed markers the product itself writes, so no vault key is required), and never mutates the
tree.

- `keiko audit local-state [--state-dir <path>]` — **the operator-facing command.** Without
  `--state-dir` the target is `$KEIKO_STATE_DIR` when set, otherwise `<cwd>/.keiko`, matching where
  the runtime actually keeps its state. Audits an existing
  `.keiko` tree (default `<cwd>/.keiko`); exit `0` when the posture is healthy, `1` on any finding,
  `2` on a usage error. It ships in the packaged product, so the person who actually has a `.keiko`
  directory can verify it without a repository checkout — which is the whole point of a compensating
  control (KEIKO-0230). It runs the same `scripts/lib/local-state-audit.mjs` module described above,
  not a second implementation. Install-layout normalization plus audit start/completion/failure
  events go to the fixed per-user CLI control-state log through the existing activity-log sink.
  One correlation joins those events and a SHA-256 identity distinguishes the selected target
  without persisting its path. The command refuses containment in either direction before opening
  the activity sink, preserving the target's physical read-only contract. This overlap refusal is
  terminal-only because no durable location can both remain outside the protected target and avoid
  creating a second activity log.
- `npm run audit:local-state -- --state-dir <path>` — the same audit from a repository checkout.
  Maintainer-facing; identical output and exit codes.
- `npm run check:local-state` — maintainer self-test. It generates a genuinely-encrypted healthy
  fixture and a deliberately drifted one, then asserts the auditor passes the former and detects the
  drift in the latter. The required GitHub `ci` check runs the regression coverage through
  `test:coverage:quality`; that path includes `scripts/__tests__/check-local-state.test.mjs`, which
  covers the same proof plus crafted negative cases and a `keiko repair --dry-run`
  healthy/drifted comparison.

The audit covers eight classes: no plaintext credentials in the gateway config; sealed editor
hot-exit recovery snapshots (`kv1.` envelopes with owner-only key material and symlink refusal on the
recovery store); owner-only file and directory modes for Keiko-owned artifacts; sealed Memory Vault
content (`kv1.` text envelopes, binary embedding envelopes); sealed Local Knowledge content (the
`content_encryption=aes-256-gcm/v1` marker plus a sealed key-verification probe, and any populated
content columns); protected Evidence/QI artifacts (owner-only modes, redaction checks on text-bearing
artifacts, recomputed QI/Prompt Enhancement manifest hashes, Figma snapshot side-file hash checks, and
symlink refusal before artifact reads); runtime store integrity (no unresolved memory-vault or
Evidence/QI quarantine residue left behind by a failed operation, and no retired plaintext
`code-intelligence/` index artifact left behind by a pre-#2670 release); and the closed file-name
grammar and stated byte bound of the three body-free Activity Log stores, `support-incidents/` (an
`incident-<32 hex>.json` record at most `MAX_SUPPORT_INCIDENT_RECORD_BYTES`, plus its
`fingerprint-<64 hex>.claim` and `slot-<nonnegative safe integer>.claim` cross-process dedup/quota claims),
`support-reports/` (a `keiko-support-v<schema>-<12 hex>-<UTC date>.json` report at most 10 MiB,
plus the private `.keiko-publish-<24 hex>-<n>.stage` copy an interrupted publication can leave) and
`activity-log-manifests/` (a `manifest-<segmentId>.json` at most 256 KiB) — content-free checks,
since every one of them is already body-free and the audit never needs to decrypt it.

Update recovery snapshots are not package archives or general downgrade backups. They retain one
previous-version, local-only, content-free manifest with version pointers, affected store health,
remediation status, and aggregate artifact counts. They do not copy customer repository files,
credential vaults, raw logs, prompts, model outputs, package-manager output, or private paths.

`updates/runtime-state.json` is the updater's single versioned semantic aggregate. Schema 2 adds a
monotonic revision, active/last session, candidate snapshot without an execution token, bounded
lifecycle/progress, recovery ownership, and the activation WAL to the existing stage/activation and
remediation summaries. Updates use revision-checked durable replacement; stale writers cannot reset
the aggregate or overwrite later activation checkpoints. Valid schema-1 summaries migrate through
the owning reader; malformed or unsupported state does not become an empty successful update.
Missing state is distinguishable from an initialized store, and missing state required by an active
handoff must block recovery rather than authorize a fresh mutation.

Remediation still records only target version, affected store, remediation kind, status, bounded
warning code, and timestamps.
Scope reporting uses counts (stores, artifacts, Local Knowledge capsules/documents/chunks/vectors),
never raw document text, vector bytes, model output, package-manager output, credential material, or
customer repository paths. Local Knowledge reindex remains a domain-specific action; generic repair
does not hide or mutate Local Knowledge content.

The activation-specific `updates/handoff/<activation-id>/` capsule is private local control data,
not a customer evidence store. It may contain bounded verified copies of the current native launcher
and supervisor, the fixed authenticated handoff plan, registration recovery data, and ordered
mechanical receipts. Fixed local paths in that plan are a narrowly scoped execution requirement;
they must not appear in API projections, support exports, activity logs, or release artifacts. The
capsule is outside the active, staged, and previous install trees and is not a copy of the product
payload. Reads and writes must enforce the reviewed file, link, size, identity, and retention limits.
The server owns semantic state; native receipts cannot independently declare application success.
A fixed post-listen acknowledgement may transport a successfully persisted semantic decision to the
native coordinator, but is not another lifecycle journal. Missing acknowledgement is not proof that
verification did not commit. Restoration uses the same ordered, plan-bound receipt authority and a
distinct restored-process identity; only verified post-listen recovery may settle the failed attempt
and clear its active authority. Every intermediate crash must remain recoverable from retained
semantic and mechanical evidence, including a terminal result whose cleanup has not finished.

New updater activity uses the existing canonical Activity Log ports (`logs/`), with structured diagnostic
failures and explicit attempt/parent-correlation links. A legacy audit journal is not an authority
for new attempts. Never retain raw execution tokens, URLs, certificate material, command output,
or private paths in canonical evidence. Uncertain post-handoff state retains recovery ownership;
cleanup must never restore the previous installation after the new target has been verified.

## Limitations (honest threat model)

These controls protect data **at rest** on a single-user machine. They are deliberately scoped, and
the product does not overstate them:

- Local encryption does **not** protect against malware running as the same user, a live compromised
  Keiko process, or a stolen machine on which the OS keychain is already unlocked. While a store is
  open, its content is decrypted in process memory by necessity (retrieval and the UI consume
  plaintext records).
- The **keyfile** key tier stores the key next to the ciphertext; an attacker who can read the state
  directory has both halves. For regulated deployments prefer the environment-variable tier (injected
  from a secrets manager) or the OS keychain tier. On macOS prefer the keychain tier: a Coding run's
  shell can read the start environment of every process of the same account, so an
  environment-variable key can be read from a run
  ([macOS coding boundary limits](coding-runtime/macos-native-boundary.md#limits)). See the
  per-store key-resolution sections in
  [ADR-0035](adr/ADR-0035-memory-vault-encryption-at-rest.md),
  [ADR-0046](adr/ADR-0046-local-credential-vault.md), and
  [ADR-0047](adr/ADR-0047-local-knowledge-content-encryption.md).
- **Cleartext metadata** (scopes, types, timestamps, identifiers, offsets, hashes, embedding identity)
  is retained by design so deterministic retrieval works; it leaks the _shape_ of stored data (how
  much, which scopes, when), not its content.
- Local evidence and memory are **local machine state, not a hosted compliance archive**: there is no
  remote replication, backup, disaster-recovery guarantee, or remote audit ledger. Startup retention
  purges are deterministic but not yet attested in a persistent audit trail.
- Filesystem unlinking (`keiko uninstall --state`) does not guarantee secure erasure of SSD-backed
  data; full-disk encryption remains the host's responsibility.
- The UI database contains canonical typed and spoken chat content. ADR-0013 D10 explicitly defers
  application-level DB encryption, so regulated deployments that require chat-at-rest
  confidentiality must enforce host full-disk encryption until that decision is superseded.

## Boundary notes

- Environment-variable values remain customer-owned configuration. Keiko reads them; it does not
  silently re-home or re-export them.
- Evidence is redacted before persistence and stored separately from UI durable state.
- Memory audit events are persisted without raw memory bodies or payloads.
- This page keeps migration-sensitive path and precedence details only where they remain part of
  the live product contract; it does not document retired compatibility or upgrade-only steps.
