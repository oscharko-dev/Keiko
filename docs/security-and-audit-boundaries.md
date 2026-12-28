# Security Boundaries

Keiko is a local coding assistant. It is designed for bounded, auditable work in regulated
engineering environments, not for standing or unbounded authority or hosted multi-user operation.

## Enforced controls

| Area                  | Boundary                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| --------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| UI network surface    | The product binds to loopback only. No remote listener is part of the supported runtime model.                                                                                                                                                                                                                                                                                                                                                                  |
| Model access          | Productive model calls route through `@oscharko-dev/keiko-model-gateway` only. UI and workspace surfaces do not bypass the gateway or import provider SDKs directly.                                                                                                                                                                                                                                                                                            |
| Workspace containment | Repository reads and writes stay inside the selected project path and pass through containment and `realpath` checks.                                                                                                                                                                                                                                                                                                                                           |
| Command execution     | Verification and tool execution route through `@oscharko-dev/keiko-tools` terminal-policy allowlists. The macOS Workbench can run shell commands within the selected mode and the operating-system controls described below. External-source shell input is bounded by the deterministic-`dev` delivery envelope (ADR-0135) and the mode policy (ADR-0124, ADR-0129).                                                                                           |
| Patch application     | Generated patches enter governed preflight. Review occurs when the shared mode/resource/risk policy returns `approval-required`; policy-allowed patches may apply inside a validated Authority Envelope without another prompt. Structural, containment, sensitive-path, secret, budget, transaction, and reconciliation gates remain mandatory.                                                                                                                |
| Evidence              | Evidence is redacted before persistence and written only through approved evidence surfaces. Some evidence sub-manifests, including Quality Intelligence and Prompt Enhancement records, are integrity-hashed and fail reads when the hash no longer matches; this is tamper-evident, not tamper-proof, and does not encrypt the underlying local files.                                                                                                        |
| Durable UI state      | Raw secrets, customer data, private logs, and evidence payloads must not be stored in durable UI state. UI persistence may store only approved metadata such as evidence references.                                                                                                                                                                                                                                                                            |
| Undo scope            | Undo/redo must not rewrite evidence, applied patches, verification records, or model-call records.                                                                                                                                                                                                                                                                                                                                                              |
| Credentials           | API tokens and related secrets are accepted only from local configuration, local environment, or explicit local setup flows. Persisted local credentials (model-gateway API keys, Figma PAT, Atlassian connector credentials — ADR-0128) are sealed with AES-256-GCM in local vaults; `keiko.config.json` holds only references, never plaintext secrets (ADR-0046). They are never returned to the browser, logged intentionally, or serialized into evidence. |
| Memory                | The memory vault is local-only and uses approved Keiko state locations. Workspace-local memory paths are rejected. Audit events are redacted before persistence.                                                                                                                                                                                                                                                                                                |

## Coding run confinement

Keiko checks governed tools against the active mode and authority. The operating system's
additional controls depend on the execution path. On Windows, the Workbench prefers a container
or a verified supervisor for project checks. If neither is available, Keiko asks the person first. After a yes, approved checks can run on
a private project copy with the signed-in account's file permissions and network access. The copy
protects the original project from ordinary test output. It does not isolate the process from
other files the account can access. Keiko checks live authority and package-script trust before
running those checks. On Windows, Build supports edits and project checks. Plan is read-only.

| Platform               | Boundary                                                                                                                                                                                                                                                                                                                 | Network from the run                                                                                                                                                  | Evidence                                                                                                                                                                                  |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| macOS                  | Seatbelt limits ordinary file writes to the opened folder and the run's private area. `.env` files (except `.env.example`), the account's SSH and cloud credential folders, Git's stored credentials, Keychain and clipboard services are restricted. The Endpoint Security extension is not active in current releases. | Below Full access, Seatbelt restricts direct internet, local network and name resolution. Loopback services remain reachable. Full access allows direct internet use. | [macOS coding boundary](coding-runtime/macos-native-boundary.md), each statement with its test                                                                                            |
| Windows                | The supervisor creates a per-run AppContainer and Job Object. If it is missing or blocked at startup, Keiko asks first and after a yes runs a standard child under the user's account and tracks observed processes for cleanup.                                                                                         | The AppContainer uses Keiko's named-pipe routes. For a standard child the host network policy applies.                                                                | [ADR-0043 D21](adr/ADR-0043-enforced-execution-isolation.md#d21--the-runtime-supervisor-relays-the-confined-trees-loopback-traffic-through-named-pipes)                                   |
| Linux (community tier) | Linux namespaces through bubblewrap or `unshare`. Without namespace support the runtime does not start.                                                                                                                                                                                                                  | A private network namespace whose only route leads to Keiko's model gateway.                                                                                          | [ADR-0043 D12](adr/ADR-0043-enforced-execution-isolation.md#d12--macos-and-linux-are-product-wired-windows-remains-fail-closed), [ADR-0183](adr/ADR-0183-linux-desktop-community-tier.md) |

When Keiko cannot track every process of a macOS run, the Coding Workbench says so once: “The macOS
sandbox confines this run”. The Seatbelt limits in the table above still apply. Keiko asks the
processes it knows to end with the run, but cannot confirm that every one has ended. Nothing is
required.

With the Windows sandbox, the folder a run works in must be on the drive Windows runs from, usually
`C:`. A run in a folder on another drive or on a network share is refused. This also applies to the
worktrees Keiko creates: if Keiko's state folder is on another drive, set `KEIKO_STATE_DIR` to a
folder inside your home folder on the Windows drive, for example
`C:\Users\<you>\.keiko-c`, and restart Keiko. Keiko does not move your existing data there. If your
home folder is on another drive, `KEIKO_STATE_DIR` cannot point to the Windows drive: start
`keiko start` from a folder on that drive without the variable, so the state folder is `.keiko` in it.
The folder packages and the portable app cannot run a task with the sandbox then. The repository
itself may stay on another drive when the run works in a new worktree.

A project check or governed command ends together with the processes it started, so a dev server
that a script leaves running is stopped when that step ends. On Windows without the sandbox this is
not so: a process that a check leaves running can keep running, and you end it yourself.

A program that a shell command of the run leaves running can go on after that command. Keiko ends
the programs it can find when the run's runtime ends, at the latest when the time for Undo is over. One
it cannot find can keep running, and you end it yourself: on Windows without the sandbox, on macOS when
Keiko cannot track every process of the run, and after Keiko itself ended abruptly.

Chat and Knowledge Pods give the model no shell. An MCP server that a person adds runs as its own
program, outside this confinement, under that person's configuration.

### Modes, approvals and shell

With a managed model, the Coding Workbench offers Build and Plan on macOS and Windows. On Windows,
Plan can inspect the project. Switch to Build to edit files or request project checks. Linux keeps
the governed Build tools without a general shell.

**Ask for approval** is the initial mode. Workspace edits, shell commands and new task worktrees
require approval. On macOS, the native agent can maintain its private plan without one. Beyond the
project path, a grant can name additional locations for reading. Where a run has a native shell, its policy reserves direct
`git commit`, `git push` and `gh pr create` calls for governed delivery.

For Windows project checks, Keiko records how each check ran, and a failed integrity check blocks
that execution path. Read each result to see which tests ran and passed.

Keep secrets out of project files and prompts. Filters for known credentials cannot identify every
sensitive value. On macOS, treat startup environment variables as accessible to other processes
under the same account.

### Protection on Windows

Keiko starts Windows runs through the runtime supervisor, which limits the files and network the
run can reach. OpenCode reads and edits files directly within that boundary. The Workbench uses
Keiko's search and project verification tools, and offers no general shell in the Windows sandbox.
When Windows cannot start the supervisor, Keiko asks before running under the
signed-in account. See [Without the Windows sandbox](#without-the-windows-sandbox) for the action
and the notice shown on the run.

### Without the Windows sandbox

When Windows does not start the supervisor, the Coding Workbench asks before the first run: “Run
without the Windows sandbox?”. Nothing starts without the sandbox until a person has answered. A yes
holds for every window and task until Keiko is started again. After a no the prompt stays in the
composer, and the next start asks again. If a run has its sandbox and only its project checks would
have none, the run waits while the Coding Workbench asks about the checks. A no there stops the
checks of that run; the run itself goes on. Only a paired browser window can answer; no run, model
or tool can.

A run that then works without the supervisor says so once: “This run works without the Windows sandbox”. Closing the notice closes it in every window, task and browser
tab until Keiko is started again. The details of the run keep the full explanation.

- **What is missing.** The run has no AppContainer and no Job Object. OpenCode runs with the file
  permissions of the signed-in account, and the network policy of the computer applies.
- **What still holds.** Keiko checks every governed tool request against the mode and the
  authority, asks for approval where the mode requires it, and keeps the audit trail. It tracks the
  processes it can observe for cleanup after the run.
- **What you can do.** Nothing is required. If application control blocks the supervisor, the IT
  team can allow `keiko-runtime-supervisor.exe` in the `runtime\native` folder of the Keiko
  installation. Keiko starts a verified private copy of it from a temporary folder for each run, so
  a rule for the original path alone is not enough. Allow the file by its hash
  (`Get-FileHash keiko-runtime-supervisor.exe`); the hash can change with an update. The file is not
  signed, so there is no publisher to allow. The
  [troubleshooting page](troubleshooting/windows-npm-coding-workbench.md) shows how to find out why
  it did not start.

## Workspace trust-boundary rules

ADR-0030 adds five non-negotiable workspace rules:

1. No UI bypass of the Model Gateway.
2. No escape of workspace path containment.
3. No arbitrary shell commands.
4. No undo rewrite of evidence, patches, verification, or model-call records.
5. No raw secrets or token-bearing artifacts in durable UI state.

These rules are enforced by the existing package boundaries, descriptor validation, terminal policy,
redaction primitives, and architecture/test gates.

## Operator responsibilities

- Run Keiko only on repositories you are allowed to inspect.
- Keep tokens, gateway config files, `.env`, `.keiko/`, and exported evidence out of version control unless your process explicitly requires them.
- Review every diff that policy marks `approval-required`; inspect allowed changes through the
  Changes and bounded audit surfaces as part of the delivery process.
- Treat evidence and memory diagnostics as review material and handle them under your delivery process.
- Stop immediately if a credential appears in output or evidence.

## Known limits

- The confinement above covers Coding runs. Keiko's own server runs with the rights of the signed-in
  account.
- On macOS, loopback stays open below Full access, so a run can reach services that other programs
  offer on this computer. At Full access the internet is open, so project content can leave the
  computer. The [macOS coding boundary](coding-runtime/macos-native-boundary.md#limits) lists every
  limit.
- On Windows, Keiko can work in a supported local folder or Git checkout. A managed worktree
  requires Git. The guarded path requires a signed-in desktop session and lets application
  containers query the mount manager, as stock Windows 11 does
  ([troubleshooting](troubleshooting/coding-workbench-task-workspace-run-blocked.md#every-run-on-one-windows-machine-fails-runtime-path-lookup-denied-before-it-is-ready-with-eperm-on-realpath)).
- On macOS, Keiko's shell policy holds back `git commit`, `git push` and `gh pr create` typed into a shell; a
  script can still write local Git history, after approval below Full access.
- Verification can execute repository-authored scripts.
- Evidence and workflow artifacts are ordinary local files. Most are not encrypted; Quality Intelligence and Prompt Enhancement sub-manifests are hash-checked on read for tamper evidence, but a local attacker can still delete, replace, or roll back files outside Keiko's control.
- Voice capture uses Realtime WebRTC for a media-only, no-memory-tool-access transport
  scoped by ADR-0154 (Canonical Twin Voice pipeline); no other WebRTC surface is approved.
- Keiko is not a hosted web service and does not provide multi-user authentication.

## Practical rule

Use Keiko as a bounded coding agent under one of the three confirmed autonomy modes. Do not treat
**Full access** as autonomous release, merge, authority-widening, or secret-handling permission.
