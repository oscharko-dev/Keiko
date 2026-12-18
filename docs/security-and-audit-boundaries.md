# Security Boundaries

Keiko is a local coding assistant. It is designed for bounded, auditable work in regulated
engineering environments, not for standing or unbounded authority or hosted multi-user operation.

## Enforced controls

| Area                  | Boundary                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| --------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| UI network surface    | The product binds to loopback only. No remote listener is part of the supported runtime model.                                                                                                                                                                                                                                                                                                                                                                  |
| Model access          | Productive model calls route through `@oscharko-dev/keiko-model-gateway` only. UI and workspace surfaces do not bypass the gateway or import provider SDKs directly.                                                                                                                                                                                                                                                                                            |
| Workspace containment | Repository reads and writes stay inside the selected project path and pass through containment and `realpath` checks.                                                                                                                                                                                                                                                                                                                                           |
| Command execution     | Verification and tool execution route through `@oscharko-dev/keiko-tools` terminal-policy allowlists. A Coding run can run shell commands as the selected mode allows, inside the operating-system confinement described below. External-source shell input is bounded by the deterministic-`dev` delivery envelope (ADR-0135) and the mode policy (ADR-0124, ADR-0129).                                                                                        |
| Patch application     | Generated patches enter governed preflight. Review occurs when the shared mode/resource/risk policy returns `approval-required`; policy-allowed patches may apply inside a validated Authority Envelope without another prompt. Structural, containment, sensitive-path, secret, budget, transaction, and reconciliation gates remain mandatory.                                                                                                                |
| Evidence              | Evidence is redacted before persistence and written only through approved evidence surfaces. Some evidence sub-manifests, including Quality Intelligence and Prompt Enhancement records, are integrity-hashed and fail reads when the hash no longer matches; this is tamper-evident, not tamper-proof, and does not encrypt the underlying local files.                                                                                                        |
| Durable UI state      | Raw secrets, customer data, private logs, and evidence payloads must not be stored in durable UI state. UI persistence may store only approved metadata such as evidence references.                                                                                                                                                                                                                                                                            |
| Undo scope            | Undo/redo must not rewrite evidence, applied patches, verification records, or model-call records.                                                                                                                                                                                                                                                                                                                                                              |
| Credentials           | API tokens and related secrets are accepted only from local configuration, local environment, or explicit local setup flows. Persisted local credentials (model-gateway API keys, Figma PAT, Atlassian connector credentials — ADR-0128) are sealed with AES-256-GCM in local vaults; `keiko.config.json` holds only references, never plaintext secrets (ADR-0046). They are never returned to the browser, logged intentionally, or serialized into evidence. |
| Memory                | The memory vault is local-only and uses approved Keiko state locations. Workspace-local memory paths are rejected. Audit events are redacted before persistence.                                                                                                                                                                                                                                                                                                |

## Coding run confinement

A Coding run starts its coding runtime (OpenCode) and every shell command of that run inside an
operating-system boundary. Keiko refuses to start the runtime when the boundary cannot be set up.

Standalone OpenCode documents no such boundary: with its default permissions its shell runs with the
account's full file, process and network rights, and edits, commands and internet use proceed
without asking ([OpenCode permissions](https://opencode.ai/docs/permissions/)). In Keiko the selected
mode decides each action through Keiko's policy. The boundary below applies in every mode; the
table shows what each mode opens.

| Platform               | Boundary                                                                                                                                                                                                                                                                                         | Network from the run                                                                                                                           | Evidence                                                                                                                                                                                                                                |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| macOS                  | A Seatbelt profile. Writes stay inside the opened folder and the run's private area. `.env` files, the account's SSH and cloud credential folders, Git's stored credentials, the Keychain and the clipboard are out of reach. The Endpoint Security extension is not active in current releases. | Ask for approval and Supervised workspace: no internet, no local network, no name resolution; loopback stays open. Full access: internet open. | [macOS coding boundary](coding-runtime/macos-native-boundary.md), each statement with its test                                                                                                                                          |
| Windows                | A per-run AppContainer without network capability, as the signed-in standard user, ended through a Job Object. File access is granted to the opened folder and the runtime.                                                                                                                      | Only Keiko's own local routes (model gateway, governed tools, MCP relay), through named pipes. Windows refuses every other connection.         | [ADR-0043 D21](adr/ADR-0043-enforced-execution-isolation.md#d21--the-runtime-supervisor-relays-the-confined-trees-loopback-traffic-through-named-pipes), [ADR-0163 D3](adr/ADR-0163-self-contained-release-qualified-coding-runtime.md) |
| Linux (community tier) | Linux namespaces through bubblewrap or `unshare`. Without namespace support the runtime does not start.                                                                                                                                                                                          | A private network namespace whose only route leads to Keiko's model gateway.                                                                   | [ADR-0043 D12](adr/ADR-0043-enforced-execution-isolation.md#d12--macos-and-linux-are-product-wired-windows-remains-fail-closed), [ADR-0183](adr/ADR-0183-linux-desktop-community-tier.md)                                               |

Chat and Knowledge Pods give the model no shell. An MCP server that a person adds runs as its own
program, outside this confinement, under that person's configuration.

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
- A Windows coding run needs a signed-in desktop session and a Git repository on a Windows drive;
  each run works in its own new worktree. Windows must let application containers query the mount
  manager, as stock Windows 11 does
  ([troubleshooting](troubleshooting/coding-workbench-task-workspace-run-blocked.md#every-run-on-one-windows-machine-fails-runtime-path-lookup-denied-before-it-is-ready-with-eperm-on-realpath)).
- Keiko's shell policy holds back `git commit`, `git push` and `gh pr create` typed into a shell; a
  script can still write local Git history, after approval below Full access.
- Verification can execute repository-authored scripts.
- Evidence and workflow artifacts are ordinary local files. Most are not encrypted; Quality Intelligence and Prompt Enhancement sub-manifests are hash-checked on read for tamper evidence, but a local attacker can still delete, replace, or roll back files outside Keiko's control.
- Voice capture uses Realtime WebRTC for a media-only, no-memory-tool-access transport
  scoped by ADR-0154 (Canonical Twin Voice pipeline); no other WebRTC surface is approved.
- Keiko is not a hosted web service and does not provide multi-user authentication.

## Practical rule

Use Keiko as a bounded coding agent under one of the three confirmed autonomy modes. Do not treat
**Full access** as autonomous release, merge, authority-widening, or secret-handling permission.
