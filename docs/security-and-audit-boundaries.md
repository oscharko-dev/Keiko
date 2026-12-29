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
additional controls depend on the execution path. Native Windows Workbench commands use the
signed-in Windows account. Separate project checks prefer a container or verified supervisor.
If neither is available, Keiko asks before running these checks on a private copy.
That copy protects the original project from ordinary test output. The account's file and
network permissions still apply. Keiko checks live authority and package-script trust.

| Platform               | Boundary                                                                                                                                                                                                                                                                                                                 | Network from the run                                                                                                                                                  | Evidence                                                                                                                                                                                  |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| macOS                  | Seatbelt limits ordinary file writes to the opened folder and the run's private area. `.env` files (except `.env.example`), the account's SSH and cloud credential folders, Git's stored credentials, Keychain and clipboard services are restricted. The Endpoint Security extension is not active in current releases. | Below Full access, Seatbelt restricts direct internet, local network and name resolution. Loopback services remain reachable. Full access allows direct internet use. | [macOS coding boundary](coding-runtime/macos-native-boundary.md), each statement with its test                                                                                            |
| Windows                | Native Workbench commands run with the Windows account’s permissions. Keiko tracks observed processes for cleanup.                                                                                                                                                                                                       | The host network policy applies.                                                                                                                                      | [ADR-0043 D21](adr/ADR-0043-enforced-execution-isolation.md#d21--the-runtime-supervisor-relays-the-confined-trees-loopback-traffic-through-named-pipes)                                   |
| Linux (community tier) | Linux namespaces through bubblewrap or `unshare`. Without namespace support the runtime does not start.                                                                                                                                                                                                                  | A private network namespace whose only route leads to Keiko's model gateway.                                                                                          | [ADR-0043 D12](adr/ADR-0043-enforced-execution-isolation.md#d12--macos-and-linux-are-product-wired-windows-remains-fail-closed), [ADR-0183](adr/ADR-0183-linux-desktop-community-tier.md) |

When Keiko cannot track every process of a macOS run, the Coding Workbench says so once: “The macOS
sandbox confines this run”. The Seatbelt limits in the table above still apply. Keiko asks the
processes it knows to end with the run, but cannot confirm that every one has ended. Nothing is
required.

On Windows, a project check that uses the verified Windows sandbox needs its working folder on
the system volume, the drive where Windows is installed (usually `C:`). If you run the check in
your own folder, that folder must be on the system volume. If Keiko creates a worktree, the
worktree must be there. The original repository can stay on another drive. A network share cannot
serve as the sandbox's working folder.

Keiko creates worktrees under its state folder. For sandboxed checks, set `KEIKO_STATE_DIR` to a
folder inside your home folder on the system volume, for example `C:\Users\<you>\.keiko-c`, and
restart Keiko. Keiko does not move your existing data there. If your home folder is on another
drive, run `keiko start` from a folder on the system volume with the variable unset. Keiko uses
`.keiko` there. This option requires the command-line installation.

Native Windows Workbench commands use your signed-in account's permissions. When you select an
ordinary folder, Keiko works in it directly. The sandbox's volume rule applies only to checks
that use the sandbox.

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

The model runs commands without a sandbox and with the permissions of your signed-in Windows
account. Keiko explains this once per installation and keeps it in the Workbench details.
Your chosen mode decides when Keiko asks for approval. Changing projects or opening a chat from an
earlier version keeps these rules. An old sandbox preference has no effect.

The Windows Workbench starts OpenCode directly. It needs no supervisor to start a task.
Keiko supplies search, tracks processes it observes for cleanup, and records the run.
For native commands, Keiko sets RemoteSigned for PowerShell in its child process. MachinePolicy and
UserPolicy take precedence. Closing the run leaves the computer's settings alone.

### Without the Windows sandbox

Separate project checks still follow their own protection rules. If a check needs permission
to run without its supervisor, Keiko asks before the check. Only a paired browser can answer.
See [Windows troubleshooting](troubleshooting/windows-npm-coding-workbench.md).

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
