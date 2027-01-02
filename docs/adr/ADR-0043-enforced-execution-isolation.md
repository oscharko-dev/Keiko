# ADR-0043: Enforced execution isolation (`@oscharko-dev/keiko-sandbox`)

## Status

Proposed (2026-06-20). Authored for Issue
[#1202](https://github.com/oscharko-dev/Keiko/issues/1202) (Parent Epic
[#1189](https://github.com/oscharko-dev/Keiko/issues/1189)) under an explicit owner decision to build
the enforced egress-isolation primitive that unblocks editor-driven test generation. This ADR is the
citable decision record referenced by the new `keiko-sandbox` package, the `network: "none"`
enforcement at the keiko-tools spawn boundary, and the honest network-enforcement flag in
keiko-verification. It supersedes the dangling "ADR-0006 / ADR-0007" isolation references that earlier
code comments anticipated (no such files existed); those comments are updated to cite ADR-0043.

## Date

2026-06-20

## Version

1.3 — Issue #3422 moves the internal Linux gateway launcher into the `keiko-sandbox` enforcement
boundary while `keiko-tools` remains the disposable-command spawn boundary, replaces its
same-uid-discoverable filesystem relay with an anonymous descriptor-transfer channel, and records
the kernel-proven private diagnostics-descriptor lifecycle. Issue #3451 binds that primitive to the
release-qualified `linux-x64` runtime and its exact production evidence (2026-09-10).

1.4 — PR #3452 adds D17: the verification orchestrator installs a workspace's declared dependencies
before its script steps, the one verification command that keeps host network. A managed task
worktree is a clean checkout, so without it no project created from nothing could be verified
(Coding Workbench run 15, 2026-09-10). D17 also records the sources such an install may use and its
refusals (2026-09-11).

1.5 — PR #3452 review: D17's install no longer has open egress. npm reaches the network only
through a loopback proxy that tunnels to the approved registry, with Git dependencies refused, and
the install's tunnels and refusals are counted on its summary and activity line (2026-09-11).

1.6 — PR #3452 review: the pre-install check also reads the manifest of every workspace member npm
would install, and npm itself refuses what the proxy cannot see: `allow-remote=none`,
`allow-file=none` and `allow-directory=root` join `allow-git=none` (2026-09-11).

1.7 — #3873 (F14): D17's completion line makes the wall time of a verification run attributable from
one persisted line — the report's total and per-step durations and statuses, the isolation probe's
duration, the isolation backend and egress policy that applied, and the bootstrap's outcome —
without recording a command, argument, path or output (2026-10-06).

1.8 — #4068 adds D19: an administrator installs the Windows broker once and ordinary launches never
elevate (2026-11-02); and D20: governed repository verification on Windows stays container-backed
(2026-11-03).

1.9 — #4068 amends D18 with the confined Windows tree's filesystem grants and the host's inbound
control connection into it, and D19 with the broker lookups a standard user can make (2026-11-06).
D18 also gains the sweep of stale tree entries a crashed supervisor left (2026-11-07) and the
per-user lock that serializes concurrent runs' grant edits (2026-11-09). D19 also pins the
Windows npm runtime package's own supervisor (proposed 2026-11-09, pending repository-owner approval).

1.10 — One-step Windows setup amends D19 (2026-11-17): a healthy `keiko start` installs or repairs
the broker itself, at most one UAC prompt per helper pin, so installing and updating Keiko brings
the service along; the Workbench offers Repair instead of a terminal command. A full
`keiko uninstall` leaves the machine-wide service in place and says so; its owner removes it with
`keiko gateway-service uninstall`. An installation managed outside the app (ADR-0121 D9) sets up no
service and offers no Repair.

1.11 — #4068 adds D21 (2026-11-19): the runtime supervisor confines every Windows run itself, as
the signed-in standard user, in an AppContainer without network capabilities whose only way out is
a named-pipe relay to the attested loopback ports. No launch uses the D18/D19 broker any more;
`keiko start` no longer sets it up, and the Workbench offers no Repair. The work location of D18 is
widened to the operator's own folders, with the protections D21 names.

1.12 — #4522 amends D17 (2026-11-23): where no step can run on this host but the native runtime's
own shell runs the checks there, the bootstrap installs for that shell (`host-shell`) with
`--no-save`, leaves a tree it did not install alone, and refuses with three closed reasons of its
own what such an install cannot give.

1.13 — #4496 records the owner's Gate G1 approval of 2026-11-25 in D20 and D21: a Windows host
without a container runtime runs governed verification steps in the pinned supervisor's per-run
AppContainer (`windows-appcontainer`, step mode), in a private copy of the workspace without
credential-named entries; a host with a container runtime keeps its container path. The VM
measurement of the same day replaced the planned isolatedWin32 capabilities, which `CreateProcessW`
refuses an AppContainer, and the profile list entries with per-step `subst` drive letters, through
which Node.js and Java steps run.

1.14 — #4495 amends D21 (2026-11-25): a run's profile names the supervisor that created it, and a
later launch removes the profiles of runs whose supervisor is gone; a launch without an interactive
desktop and a supervisor path that is too long are refused with closed reasons; the reap proof's
root exit code reaches the Activity Log, and the relay root's own failures take exit codes of their
own.

1.15 — #4492 amends D20 (2026-11-25): the step supervisor starts with an empty environment and the
step's environment travels in its launch frame only; a refusal reaches the Activity Log with its
closed code; a search-path entry that reaches a granted folder through a junction is named by that
folder's drive letter.

1.16 — #4492 amends D20 (2026-11-25): a Maven project (a root `pom.xml` and no root
`package.json`) runs its tests on the step backend as `mvn -B -o test`, offline, into a repository
of its own inside the execution root, with the person's `%USERPROFILE%\.m2\repository` chained
read-only behind it; every other backend keeps the project's closed "no script" skip.

1.17 — #4492 amends D21 (2026-11-26): the Standalone/portable Windows payload carries the same
patched step Node.js as the npm runtime package, at `runtime/step-node/node.exe`, staged from the
digest-pinned `win32-x64` runtime package and verified against the same server pin; no signing lane
signs it.

1.18 — #4496 amends D21 (2026-11-26): a toolchain root inside or containing the profile's `.m2` is
never granted, nor a toolchain folder (the step executable's own and the `JAVA_HOME`, `MAVEN_HOME`
and `M2_HOME` folders) that directly holds a credential-named entry or cannot be listed;
`MAVEN_HOME\conf` stays readable. Every containment test compares real drive paths (long names,
links and junctions resolved), and `.m2` is compared both where the profile names it and where it
really lies, so a relocated `.m2` cannot hide an overlap either; a folder whose real path cannot be
resolved is no folder, and without a known profile folder every step is refused. As on macOS, no
toolchain root may be a drive root or hold or sit inside one of the profile's credential stores:
the macOS home denials (`.ssh`, `.aws`, `.cargo\credentials.toml`, `.config\gh`, …) plus the
Windows credential and DPAPI folders under `AppData`, compared named and resolved (a credential file
such as `.netrc` through a file link as well as a folder through a junction); and the step's
execution root is refused when its real path cannot be resolved, never granted by its spelling.

1.19 — #4496 records the owner's approval of 2026-11-27 in D21: the five rules in which a Windows
step differs from the macOS and Linux container step (the person's host toolchain, toolchain folders
one level below a drive, the shipped patched step Node.js, `mvn -B -o test` offline in the tree, and
`subst` drive letters in place of the capabilities Windows refuses) are accepted for Milestone 1 of
#4491, as are the ARM64 guest results; the x64 repeat and the live container path stay in #4561.

1.20 — #4491 amends D20/D21 (2026-11-27): the step supervisor resolves the runtime through the same
ordered discovery as the Coding activation (packaged release, dev checkout, then the npm runtime
package), so an npm installation's steps are governed by the runtime package it starts its Coding
runs from. Like the activation, it stops at a refused packaged or dev-checkout lane instead of falling
through to the next one, and each verification execution resolves the supervisor once, sharing it between its isolation
probe and its run and remembering nothing afterwards (a Coding run reuses one correlation id for every
attempt), with the discovery failure line carrying the run's correlation id. A verification attests only what its
steps execute: on the npm lane the discovery locates the supervisor and reads its size and digest once, asynchronously
and streamed, and hashes the step Node.js on every use (never a cache keyed on metadata); the OpenCode payload tree is
the sidecar's own launch attestation and is not hashed for a verification. The private step copy is removed
asynchronously, awaited inside the exclusive workspace scope before the next execution. The packaged and dev-checkout
lanes still go through their full payload attestation, because their discovery yields the activated runtime that the
Coding activation shares and has no narrower form; only the npm lane, the one measured, was narrowed. On the npm lane a
tampered OpenCode payload therefore no longer disables governed verification steps: the supervisor and the step Node.js
are attested on their own against the digests compiled into this server, and the payload is attested on the sidecar's
launch path, where a tampered one refuses the Coding run. A supervisor that cannot be read to attest it is the closed
`unreadable` outcome with a diagnostic, never an exception out of the probe. A Maven project (1.16) is also planned when no backend can enforce at all, so the run
denies it as isolation unavailable instead of reporting a missing script.

1.21 — #4878 adds D22 (2026-12-18): a macOS host without Docker or Podman runs governed
execution-root steps (type check, tests, lint, build, the assured pre-filter and the command runner)
under Seatbelt with the step's sandbox member, the attested descendant owner of the native coding
runtime, and a step settles only once the member proves that no process of its sandbox instance
remains. D9's macOS paragraph is amended accordingly. D20 is amended in the same change: on Windows
the Coding run's check commands and the workflow verify stages take the verifier's own step scope.

1.22 — #4877 amends D17 (2026-12-19): the dependency install reads from the default registry that
the person's or administrator's own npm configuration names, resolved by the server outside the
workspace, with that registry's credential, instead of npm's public registry alone. The egress proxy
reaches it through Keiko's forward proxy unless `NO_PROXY` names its host, and forwards plain reads
of a registry that serves only `http`. A configured registry the install cannot use refuses the
bootstrap as `registry-unusable`.

1.23 — #4931 amends D21 (2026-12-21, owner decision): corporate application control (AppLocker,
WDAC, allowlisting) can block the unsigned per-run supervisor copy. Before Windows launch Keiko
runs the verified copy in `--probe-stdio-owner` mode without a launch frame or run environment.
Keiko remembers the response for that installed file and version until Keiko exits. A new copy
of the same source does not open a second probe process. An exit without an answer, a wrong answer
and silence until the startup deadline are recorded separately. Keiko closes its end of the
probe pipes and leaves an unidentified process untouched. A process creation refusal at the
probe or actual launch, or an unsuccessful probe response, selects a plain child after admission
checks. Cancellation, host resource errors and trust failures do not authorize a fallback. That tree
has no AppContainer, no network confinement and no Job Object: it is guarded by Keiko's own
controls (the runtime's egress environment, the workspace write guard, approvals before commands)
and ends under the identity and cleanup checks in D21. Its sandbox attestation carries `isolation:
"process-guard-unavailable"`, and `runtime.process-guard.unavailable` and
`runtime.process-guard.unguarded-reap` record the reason and the reap.

The probe proves availability of the file only. The real Windows supervisor must return its
first valid response on its private control pipe within the same startup bound before Keiko
uses the runtime's output. A supervisor's explicit protocol refusal keeps its own reason. On
unconfirmed startup Keiko closes its input pipes. It may fall back within the same request only
after clean native reaping is proven, or if Windows denied process creation. Unproven cleanup
leaves the run in recovery. A process ID alone grants no permission to signal the process.

1.24 — #4931 amends D21 (2026-12-23): an npm step whose Node.js folder Windows does not open to the
step starts again, in the same sandbox, from Keiko's checked copy of that npm. The official Node.js
installer sets the access list of its folder without an entry for application packages, so a
standard user's npm checks were refused with code 8 on every such machine. A step whose script
file Windows does not run is named as such, no longer as a failing check.

1.24 — #4885 amends D17 and D20 (2026-12-22): the install trusts the person's certificate
authorities, reads scopes from their own registries, reaches Keiko's forward proxy by the
registry's scheme, and ends npm early with a named reason when the registry cannot be reached. An
installed container engine that does not answer, or does not run Linux containers, counts as not
installed for every caller.

1.25 — D21 is amended (2026-12-24, owner decision): the unguarded fallback of 1.23 no longer
selects itself. Before a run is created Keiko settles the supervisor's start check, and where the run
would have to work without it, the start is refused as `unprotected-choice-required` with the closed
reason `blocked` or `unanswered`, and the Workbench asks the person. The refusal creates no run, and
the previous run's undo window stays open. Each check prepares a private copy, which takes seconds on
Windows, so a start, the first one and every follow-up, uses the answer of the last check, normally
the one from the Workbench open. That answer counts only while the supervisor started, no launch
since was refused or stayed without its proof, and no question is open. Without it the start waits
for the check from the Workbench open while that one runs and no launch has outdated it, and
otherwise makes its own; both share the start's one limit of 120 seconds. A check that another start
makes is not waited for: two starts at the same time each make their own. Once the person has
allowed runs, a start neither checks nor waits. The kept answer never replaces the launch's own
proof: the launch starts a copy of its own. A check that reaches no verdict lets the start go on. If
Windows then refuses the launch's copy or its start, the run it created ends as cancelled, not
failed, and the person is asked. If the supervisor starts but does not prove itself, because it
exits, answers wrongly or stays silent for 120 seconds, the run fails as `start-timeout` and nobody
is asked in that start. Either way, and also when the launch is stopped while it waits for that
proof, the kept answer is void: the next start checks first and asks unless the supervisor starts.
A supervisor that exited or answered wrongly is remembered as refused, so the next start asks
without that check until the Workbench is opened anew.
The previous run's undo window has ended by then, so a block that Windows sets between the last
check and a follow-up costs the
person the Undo of that earlier run, also when they answer no; the files stay as they are. A
scheduled wake asks nobody: it stays due, counts as no miss and starts once
the supervisor starts or the person has allowed runs; one that had already created its run counts as
a missed start. The answer is taken only from a paired app session, only for a question this process
has asked and still asks, and is held in memory until Keiko exits. The launch path keeps its own
gate, so a supervisor refused after the check also starts nothing unguarded. A verification step of
a confined run that would fall back to the host asks for the checks alone and waits, within the
run's decision wait. If steps of that check already ran, their report is kept as a failed attempt,
what ran red is held against the commit before the person is asked,
and a yes runs the whole check again. A yes to runs covers their checks; a yes to checks covers no
run; a no to checks holds for that run, also when another run allows them. It is taken as long as
Keiko knows that run was asked, so a no that follows another window's yes still ends every check of
the run that has not started, and the page says so when one had already started; a no to a start
ends that start alone. The question names how far a yes reaches. It
counts as waiting on the person, so the left rail shows it for a Workbench that is out of sight. The
first answer is recorded once in the timeline of every start that waits, also a no another window
gave, or `withdrawn` when Windows started the supervisor first. Keiko keeps the 32 newest starts; an
older one that still waits ends as `superseded`. A later answer that no start waits for
is recorded under its own request. A run whose own launch met the question never worked: its cancellation records
that, never the answer, so its task stands where the run before it left it, also after a restart.
macOS is unchanged: its Seatbelt confinement stays in place without the process
guard.

1.25 — #4931 amends D21 (2026-12-23, owner decision): on Windows a person can decide per project
whether its runs work inside the supervisor's sandbox, the default, or like OpenCode alone, without
it and with the shell. The choice belongs to the repository, so every branch and every worktree
Keiko manages for it follows. For an available folder, the panel and a run read the choice under the
id the operating system gives that folder's current name. A workspace made under another name
keeps the sandbox setting. Each choice carries the folder identity. A run uses the standalone
setting only while it can prove that identity at the current location. When the folder is
unavailable, the panel can display the saved preference under its exact project registration so
the person can withdraw it. A Workbench holding the last verified checkout name can use that name
for withdrawal when both paths are unavailable and the saved choice still belongs to that
registration and checkout. Applying standalone still requires live folder identity and a current
revision. The choice names the registered project it was made for and ends with that project's
removal. A worktree does not name a project opened below its repository's folder, so while such a
project is in the sandbox every managed worktree of the repository is. The choice is stored with a
revision, read when a run starts and never changes a run that is working. A run started by choice
records the reason `chosen-standalone` beside the same unavailable-guard marker, so no surface shows
it as confined. The choice is offered only once the shell of such a run is released
(`WINDOWS_RUN_CHOICE_RELEASED`); until then a stored one has no effect.

1.26 — #3897 amends D21 (2026-12-24): when Keiko ends a live run without the supervisor, the end
counts as proven only while the final process list shows no process that may be the run's and that no
list linked to it. Otherwise the result is the existing root-only one, which releases the run in the
same way. The check of an interrupted run at startup covers the processes observed for that run.

1.27 — #3897 amends D21 (2026-12-25): on Windows a local MCP server configured in Settings stays
available to a sandboxed native run through Keiko's relay, although its process runs outside the
run's sandbox ("Local MCP servers" in D21).

1.28 — D21 amendment (2026-12-28, owner decision, #4931). For native Windows Workbench
tasks this replaces both 1.25 decisions. Admission and launch always select standalone execution.
The model's commands have the signed-in user's Windows rights. The same modes, tools and approval
rules as on macOS apply. The run does not consult the project choice or probe the supervisor.
Old preferences and chat history are readable by older stores and have no effect on new runs.
One information message per installation explains the rights and approvals. Run details retain
the explanation. The installation's user preferences hold the display marker. Keiko's own check
step of such a task follows the same decision, applied on 2027-01-01: where Windows does not start the
supervisor or the step Node.js, it goes on without the sandbox and asks nobody. Trust in the
project's scripts is still asked for. Windows project checks outside the Workbench keep their own
protection rules.

When the Workbench restores a finished Windows run from before standalone execution, the
installation notice uses the current runtime's command policy. The run details keep the recorded
protection of that run. A live run still reports a supervisor failure of its own.

## Context

The Keiko Editor epic's wave-2 surface (Issue #1202) generates unit tests and, before surfacing a
candidate as apply-ready, runs an **assured pre-filter** that **executes untrusted, model-generated
code** (build → pass → stability N≥5 → coverage increase → mutation/oracle strength). Executing
model-generated code is the highest-risk operation in the editor flow (OWASP LLM05: improper output
handling — data exfiltration, supply-chain callbacks, reverse shells). The Review Addenda and the
owner therefore required that this execution happen in an **isolated context with an enforced,
deny-by-default network-egress boundary, proven by an automated test in which an outbound connection
from the runner fails**.

Before this ADR, the platform could not provide that boundary: `keiko-contracts/src/tools.ts` shipped
`DEFAULT_SANDBOX_POLICY.network = "inherit"`, `keiko-verification/src/limits.ts` reported the network
dimension `enforced: false`, and no code path honoured `NetworkPolicy "none"`. The capability was
described as "deferred to the container wave" with no implementation. Issue #1202 was correctly held
open as blocked on this missing capability.

The product must run on macOS, Linux, and Windows. Enforced network isolation is an OS/kernel concern
with no single cross-platform API: Linux has unprivileged network namespaces (bubblewrap / `unshare
--net`); macOS has the Seatbelt sandbox (`sandbox-exec`); Windows has no native unprivileged
equivalent and relies on a container runtime. A container runtime (`docker`/`podman run
--network=none`) is the one primitive that enforces egress identically on all three.

_Amended 2026-11-12 ([ADR-0183](ADR-0183-linux-desktop-community-tier.md)): the existing Linux
backends stay and keep their CI proof, but new isolation capabilities are qualified on macOS and
Windows only; on Linux they reuse an existing backend or report themselves unavailable._

## Decision

### D1 — A dedicated, reusable isolation package

Introduce `@oscharko-dev/keiko-sandbox`, a near-leaf package (depends only on `keiko-contracts` for
the `SandboxPolicy`/`NetworkPolicy`/attestation types). It owns the **isolation strategy only**:
backend availability probing, deterministic per-platform backend selection, pure construction of the
wrapper argv/profile that denies egress, a content-free `SandboxAttestation` (`{ backend,
networkEnforced, platform }`), and the fail-closed verdict. The disposable `network: "none"` builders
and selection remain pure functions and the probe remains a thin filesystem read. The gateway-only
Linux extension in D12 additionally owns the internal namespace and relay subprocesses because their
lifecycle is the enforcement boundary itself; consumers still receive one wrapped command. The
package is the platform's reusable isolation owner, consumable anywhere an enforced run is needed.

### D2 — One spawn boundary applies the wrapper

The single disposable-command subprocess boundary remains `keiko-tools/src/exec.ts` `runCommand`.
When a caller passes
`policy.network === "none"` or `policy.filesystem === "execution-root"`, `runCommand` asks keiko-sandbox for an enforcing wrapper and spawns the
wrapped command, recording the attestation on `CommandResult`. No second spawning path is introduced
(preserving the ADR-0019 invariant that verification and tools share one command boundary). Callers
that request neither boundary are unaffected — egress enforcement is opt-in per call, so the
read-only command tools keep `network: "inherit"` and their existing behaviour.

The retained Darwin execution-root environment mapping uses the server-owned
`npm_config_script_shell=/bin/sh` for `npm`/`npx`. It is not currently selected by assured macOS
admission, which requires the container lifetime owner (D9); direct native containment fixtures
qualify the shell/path seam independently. npm extends `PATH` with caller and ancestor bin
directories; an inaccessible foreign bin directory can make its bare `sh` lookup fail even
though the system shell is already admitted. Binding that existing executable preserves the
original `PATH`, workspace bin resolution, the outer `shell: false` spawn and all filesystem and
network rules. Ambient shell overrides are not accepted. Other commands and backends retain
their existing environment policy.

D12's gateway-only Linux wrapper does not create another product command boundary: the planned child
is still one command to the consumer, while the package-private launcher owns only the inseparable
namespace peer, anonymous descriptor relay, and target-child lifecycle needed to enforce that plan.

### D3 — Hybrid backends, fail-closed

keiko-sandbox selects, per platform: bubblewrap (`bwrap --unshare-net`) then `unshare --map-root-user
--net` on Linux; `sandbox-exec` with a `deny network-outbound` Seatbelt profile (loopback/unix
sockets allowed) on macOS; and a container runtime (`docker`/`podman run --network=none`) as the
universal fallback, primarily for Windows. If no enforcing backend is available, the decision is
**fail-closed**: `runCommand` rejects before spawning and the assured pre-filter reports the candidate
as **untrusted evidence only** (`unverified`), never `assured`. Untrusted code is never executed
without an enforced boundary.

### D4 — Honest enforcement reporting

`keiko-verification`'s `buildAppliedLimits` derives the network dimension's `enforced` flag from the
run's attestation rather than a hardcoded `false`, and the keiko-tools command audit metadata records
`networkEnforced`/`backend`. The platform's self-reported isolation posture now matches reality.

### D5 — CI-proven egress denial

A live egress proof (`packages/keiko-sandbox/src/egress.test.ts`) spawns the host's selected backend
and asserts that an outbound TCP connection from inside `network: "none"` **fails** while the same
connection succeeds without isolation (a negative control proves the test is meaningful). It is wired
into the required `ci` job (which installs bubblewrap and relaxes the Ubuntu 24.04 unprivileged-userns
restriction) as a non-skippable step, so the boundary is proven on every run. Locally it runs under
Seatbelt on macOS.

### D6 — Shared isolated-execution path for #1204/#1206

The enforced `network: "none"` boundary is the single isolated-execution path the editor verification
issues (#1204 post-apply verification, #1206 model/secret boundary) reuse. #1202 is its first
consumer via the assured pre-filter's disposable execution root; the project-specific toolchain
harness composed on top (copy → baseline → apply → gates → dispose) is expressed over injectable
ports so #1204 can generalise it without a parallel spawn path.

### D7 — Merge governance (this delivery)

By explicit owner decision for this delivery, the implementing PR may be merged autonomously once the
required `ci` check is green and review has settled — a documented departure from ADR-0042 D8's
owner-gated merge for the editor integration line, scoped to this change.

## Consequences

- `NetworkPolicy "none"` is now a real, enforced control; `DEFAULT_SANDBOX_POLICY.network` stays
  `"inherit"` so the blast radius is limited to callers that explicitly opt in.
- The security posture is strictly stronger: untrusted-code execution is gated behind an enforced,
  CI-proven egress boundary, or it does not run at all.
- Windows enforced egress depends on a container runtime being installed at run time; without one (or
  any other backend) the pre-filter fails closed. The CI proof runs on the Linux `ci` host.
- No new npm runtime dependency is added — backends are system binaries spawned through the existing
  boundary, so the supply-chain and SBOM surface is unchanged.
- Architecture boundaries are extended, not relaxed: keiko-tools and keiko-server may depend on
  keiko-sandbox (dependency-cruiser rules + package-graph allowlist updated); keiko-sandbox may depend
  only on keiko-contracts.

## Amendment — Issue #1204 realises D6 (2026-06-20)

Authored for Issue [#1204](https://github.com/oscharko-dev/Keiko/issues/1204) under an explicit owner
decision to build the editor patch-apply + post-apply verification surface on the enforced boundary this
ADR introduced. It records the consuming decisions; it relaxes nothing in D1–D7.

### D8 — Backend-aware enforced verification (the realisation of D6)

D2 left `keiko-verification`'s `policyForStep` hardcoded to `network:"inherit"` with a comment that
"enforced verification isolation is owned by #1204". #1204 makes the orchestrator **backend-aware**:
`VerificationDeps` gains a `networkEnforcement` mode (`"inherit"` | `"enforce-or-degrade"` |
`"enforce-or-fail-closed"`, default `"enforce-or-fail-closed"`) and an injected
`enforcedNetworkAvailable` flag, and `policyForStep` honours the resolved per-step network. A
`network:"none"` verification step now fails closed by default unless the caller attests an enforcing
backend; callers that intentionally need inherited network must pass `"inherit"` explicitly. The
honest `enforced` flag in `appliedLimits` is now derived from the run's `SandboxAttestation` (D4)
rather than left `false`.

keiko-verification stays free of a keiko-sandbox dependency: the caller (keiko-server, which already
depends on keiko-sandbox) probes once via `probeNetworkIsolation` and injects the boolean. The editor
post-apply path runs `"enforce-or-fail-closed"` — it executes the applied test under an enforced
`network:"none"` boundary or not at all.

### D9 — Filesystem confinement for repository verification

Both assured pre-filter execution and in-place repository verification request
`filesystem:"execution-root"`. In-place runs still operate against the selected real workspace,
including ordinary package scripts and targeted tests, but repository code may write only inside
that root and sandbox temporary storage. The governed command runner uses the same existing policy.
Strict bubblewrap on Linux or Docker/Podman must enforce the requested execution-root boundary.
Linux execution-root bubblewrap always uses `--unshare-pid`, including explicit inherited-network
runs. Its private `/proc` excludes host processes, confined code cannot signal them, and the PID
namespace reaps detached descendants when the main command exits. The compatibility network-only
wrapper retains its existing contract. Actual compiled `runCommand` controls qualify both an owned
foreign-process signal/visibility refusal and zero acting descendants after successful settlement,
with a held-main detached-write positive control.
The child's `/tmp`, `HOME` and `TMPDIR` are the caller's per-run ephemeral home: a direct child of
the mounted root, created before spawn and removed in every settle path, because whatever the child
writes there (npm logs, Node's compile cache) would otherwise stay in the real workspace and make a
later verified commit's clean-candidate fact false (PR #4095). Without one, the shared
`.keiko-sandbox-tmp` directory of the root is used; a per-run directory anywhere else fails closed
before spawn.
On macOS, assured execution-root runs normally select Docker/Podman with its existing private PID
namespace and container lifetime when one is installed. Native Workbench verification sharing the
Mac's dependency tree prefers qualified Seatbelt at automatic admission (D17, D22). A Mac without
a container runtime needs Seatbelt with the step's sandbox member (D22, #4878). Without its
interpreter the Seatbelt path fails closed before spawn.
Filesystem-scoped Seatbelt alone cannot own a detached `setsid` descendant after the command exits,
so Seatbelt qualifies for this selection only together with the member. Network-only native Seatbelt and gateway routes retain their existing qualified
contracts. The direct macOS containment profile denies reads and writes outside the canonical
accepted root, except
readonly OS/runtime paths, narrowly selected toolchain libraries, and ancestor directory metadata.
It grants neither the entire `/opt` or `/usr` trees nor Homebrew `var` and `etc`. Homebrew-linked Node
uses library-file reads and toolchain metadata; it does not receive a general Homebrew data grant.
Only the dyld boot directories themselves and the selected OS runtime subtree are readable; unrelated
Preboot children stay denied. Writes and the ephemeral HOME/TMPDIR stay within the accepted root,
including writes from descendants. Symlink escapes and service-mediated filesystem escapes stay denied.
The direct native profile restricts its scoped signal and process-info APIs to the sandbox and
process itself. Those controls do not provide a PID namespace or exclude every process metadata
API: sysctl process-table and argument queries are outside that qualified proof. They prove
individual file, network, signal and process-info restrictions only, not full process isolation
or command lifetime. The actual isolated regression returned
`exitCode:0` while a detached owned child could still write after settlement. Signaling the original
process group cannot contain a child that has left it. Native macOS assured execution qualifies
again only with the existing attested descendant owner wired through the command lifecycle, with
actual zero-live settlement proof; D22 wires it (#4878).

`network:"none"` denies host and external network access. The direct Seatbelt profile also denies
its own loopback, whereas the container has a private loopback namespace. An explicitly selected
`network:"inherit"` preserves the selected execution-root boundary and truthfully reports
`networkEnforced:false`; it never upgrades a `none` or gateway policy. Coding Workbench command and
verification producers still select `none` behind the accepted Authority Envelope. A test requiring
its own isolated loopback namespace needs a qualifying container/backend; Seatbelt does not silently
grant host loopback or detect that requirement from the test body. On macOS, backend selection
happens at admission. A native test failure never triggers a container retry. Container
`network:none` separates host loopback from container-local loopback; actual platform evidence must
qualify that distinction, and no host network/PID namespace is granted. The command
attestation reports filesystem and network enforcement separately. No compatible backend means
execution is refused before spawn.

Pure planners require the caller's already canonical workspace-contained cwd, and the spawner must
actually enter that directory. `runCommand` owns both operations; the platform proof supplies both
instead of passing a `/var` alias and inheriting the test runner's cwd. The retained direct Darwin
profile fixture binds `OPENSSL_CONF=/dev/null` so Node does not
import ambient Homebrew OpenSSL configuration outside its root; since #4878 the product and every
execution-root profile test take that rule from one place, keiko-sandbox
`executionRootSeatbeltEnvironment`. Explicit policy-admitted OpenSSL
environment configuration, Node crypto flags, and admitted `NODE_OPTIONS` remain intact. Workspace
configurations work in that profile proof; configurations outside the admitted root remain refused
by its filesystem boundary. These fixture facts do not certify Seatbelt command lifetime, a native
assured execution route, FIPS certification or support for external provider modules.

On macOS, approved npm scripts can invoke the npm distributed with the running Node.js.
For Homebrew Node installed in a versioned keg, Keiko derives the prefix from the runtime's
own Cellar path. The environment and the project cannot select another prefix. With a custom
prefix each component must contain only ASCII letters, digits, spaces, dots, underscores or
hyphens and must be a canonical path component. Library reads cover direct dylibs, the OpenSSL
3 legacy provider and versioned ICU little-endian data under the corresponding formulae.
`executionRootSystemReadRoots` includes the relocated `lib/node_modules/npm` package under
that same prefix. Other global packages remain outside this grant. The step retains its
execution-root write restriction and network policy.

A network-disabled Seatbelt step in a checkout with a local `.git` directory may need
`git ls-files` to validate tracked files. When the policy admits an unpinned `PATH`,
Keiko checks the Apple Git executable in Command Line Tools or Xcode and grants the
selected file a literal read rule. The step prepends its directory to the inherited search
path and sets Git defaults that disable global and system configuration, prompts and optional
locks. npm scripts still search package-local binaries first and can change their environment.
The profile keeps Git metadata write-protected. A linked checkout, absent executable or failed
attestation adds no grant.

The Docker fallback resolves only the selected local engine endpoint before spawning: a canonical
Unix socket outside the execution root, or a Windows named pipe under the local `npipe:////./pipe/` namespace (including Docker Desktop's Linux engine). Remote or
unavailable contexts fail closed with a body-free reason. Like a missing socket, a well-formed
local pipe that no engine serves (Docker Desktop installed but stopped) is unavailable; it is never
reported as an enforcing backend whose `docker run` then fails as the verified step (#4068,
2026-11-09). A Unix socket file a crashed or stopped engine left behind still stats as a socket,
so a verification run also asks it for `/_ping` once (two seconds) before it counts the engine:
only an engine that answers `200` is available. A refused connection, no answer or another status
is unavailable, the server never runs the Docker client for it, and the verification's completion
line records the closed answer as `isolationEngine` (`answered`, `refused`, `unanswered`,
`rejected`, `foreign-platform`; #4519, 2026-11-22). A Windows named pipe is asked too, only for its
container platform: an engine that answers `Ostype: windows` is `foreign-platform` (#4947). The CLI receives the local endpoint
explicitly while HOME stays empty; Docker configuration and credentials are never forwarded.
Container commands use the allowlisted executable name from the image's PATH, not a host symlink
target such as `npm-cli.js`. Native wrappers continue to use the validated absolute host executable.

### D10 — Merge governance for this delivery

By explicit owner decision for this delivery (mirroring D7), the #1204 PR may be merged autonomously into
the epic integration branch `feat/keiko-editor` once the required `ci` check is green and review has
settled. This is the same scoped departure from ADR-0042 D8's owner-gated merge for the editor
integration line; it does not authorise autonomous merge into the protected release line.

## Amendment — Issue #2951 adds long-lived gateway-only egress confinement (2026-09-05)

Authored for Issue [#2951](https://github.com/oscharko-dev/Keiko/issues/2951) (Audit KEIKO-0061,
Parent Epic #2886) under the accepted decision to sandbox every long-lived coding sidecar with an
attested OS-level egress policy. D1–D10 confine a **disposable, short-lived** command run
(`network: "none"`, egress denied outright). The coding-runtime sidecar (managed OpenCode) is a
different shape: it is a **long-lived process** that must reach exactly one loopback destination —
Keiko's own authenticated gateway/BFF endpoint — for the run's whole lifetime, never the public
network and never any other local port. Denying all egress (D3's `network:"none"`) is too strong for
this shape; the existing per-platform backends in `backends.ts` had no "deny everything except this
one loopback port" tier. This amendment records the mechanism built to close that gap and its actual,
current platform coverage.

### D11 — `RuntimeGatewayConfinement`: an attested, gateway-allowlist policy

`packages/keiko-sandbox/src/runtime-gateway.ts` adds a policy shape distinct from
`IsolatedRunPlan`/`SandboxBackend` (D1): `createRuntimeGatewayConfinement` binds the exact loopback
gateway address/port together with the run's identity (`runId`, `treeBindingId`) and attestation
digests (`envelopeDigest`, `runtimeArtifactDigest`, `modelProfileDigest`) into one frozen,
tamper-evident `RuntimeGatewayConfinement` record, closed over a `policyDigest` that a hostile
accessor cannot influence (`copyRuntimeGatewayConfinement` reads own data descriptors only, never a
caller-supplied getter). The gateway URL must be `http://127.0.0.1` or `http://[::1]` with no
credentials, query, or fragment — any other shape is rejected before a policy is even constructed
(fail-closed, D3's principle applied to this narrower boundary). `buildRuntimeGatewaySeatbeltCommand`
compiles that policy into a macOS Seatbelt profile: `(deny network*)` by default, with exactly one
`(allow network-outbound (remote tcp4|tcp6 "localhost:<port>"))` carved out for the attested gateway
port, plus `(deny mach-lookup)`, `(deny appleevent-send)`, and `(deny lsopen)` to close the
service-escape surface a long-lived interactive sidecar would otherwise have. `process-fork` is
allowed because a live run against the pinned OpenCode sidecar (#3390) showed it forks `git` for
its own session/history endpoints (`POST /sync/history`, `GET /session`), and a fork denial made
both fail with HTTP 500. Fork does not grant an arbitrary child executable: `process-exec` is
deny-by-default and allows only the already verified runtime executable plus exactly one Git
executable, attested per-launch rather than trusted by conventional path (see D16 below — an
earlier revision of this record allowlisted the conventional Apple/CommandLineTools/Xcode paths
unconditionally, which a local user can replace). A shell, curl, compiler, second Node binary, or
any other executable is refused by Seatbelt. Descendants inherit that executable policy and the
same `(deny network*)` with its one gateway-port carve-out. The real Darwin suite proves both the
attested Git spawn and an unapproved executable denial, and separately proves network denial
remains inherited by an allowed same-runtime descendant.
`packages/keiko-server/src/coding-runtime/devLaneRuntimeProcessBackend.ts` is the sole Seatbelt
caller: it refuses to spawn the sidecar at all when no
confinement policy is attached, or when the policy's `runId`/`treeBindingId` drift from the launch
request, before any process exists.

The runtime supervisor also records a launch-bound, content-free prepared-wrapper attestation for
the exact runtime/model-source pair. That attestation binds the enforcing backend and platform, the
closed runtime and model sources, the Authority Envelope digest, the reviewed-egress receipt, and
the canonical policy digest. Proxy and CA identities, when present, are represented only as digests;
endpoints, paths, headers, tokens, and credentials are excluded. Any binding drift invalidates the
attestation and fails the launch before a runtime tree is owned.

### D12 — macOS and Linux are product-wired; Windows remains fail-closed

`buildRuntimeGatewaySeatbeltCommand` remains the enforcing macOS product path (ADR-0140). Issue
#3422 adds the corresponding Linux primitive to the generic isolated-run planner: when bubblewrap
or unshare is available, `selectGatewayBackend` chooses that native namespace backend and
`buildWrappedCommand` starts the packaged internal launcher in `runtime.ts`. The host and namespace
launchers communicate over one anonymous Node IPC socketpair inherited on descriptor 10. The
namespace peer exposes the validated port on its isolated loopback interface and requests a stream
with a bounded, monotonically increasing connection id. The host alone connects to the validated
gateway address and port and passes that already-connected TCP descriptor over the anonymous
socketpair. There is no filesystem socket name, temporary relay directory, or reconnectable bridge
capability for a same-uid sidecar to enumerate across concurrent runs. The sidecar starts only after
the namespace listener is ready and its readiness message has crossed the IPC channel; descendants
inherit the network namespace. No host network namespace, veth, NAT rule, root, or ambient
`CAP_NET_ADMIN` is granted. Parent-death, signals, relay failure, and cleanup stay inside the
wrapper's fail-closed lifecycle. Neither launcher relies on
the parent-death signal alone, because an AppArmor profile change on some distributions clears it.
When the run is cancelled, fails or ends, the host launcher tells the namespace launcher to stop and
closes the IPC channel; either one, like the death of the host launcher, makes the namespace launcher
kill its target. Every gateway command runs in a PID namespace (`bwrap --unshare-pid` with
Bubblewrap's reaper as process 1, or `unshare --pid --fork`), without requiring a `/proc` remount.
Commands therefore see the host's `/proc`, whose process numbers are not their own. Before it exits,
the namespace launcher ends what the target left behind, so the run ends as a whole and nothing
keeps the reaper waiting. During launch the host puts Bubblewrap in a separate process group.
A forwarded interrupt, hangup or termination, or a host relay failure before readiness, ends that
group together. The waiting setup helper can already exist before the parent-death signal is armed.
The group belongs to the host only until the first ready message. At that point the namespace
launcher owns target shutdown through the existing private channel. The host signals the group at
most once while the original child is live. It never signals a reaped leader's number.

A direct kill of the outer process that bypasses the host during setup can still leave the helper
behind. Where parent-death signals have no effect, a target that kills or suspends its own namespace
launcher can leave processes in the isolated network namespace. The `--as-pid-1` alternative requires
an orphan reaper. Node.js does not reap orphans, so a command waiting for stopped background work
could then wait forever.

The original V2 service launch additionally opts in to a bounded reverse route using
`KEIKO_LINUX_GATEWAY_SERVICE=1`. Ordinary gateway commands do not opt in. The same anonymous IPC
owner accepts one closed loopback service announcement, binds a fresh host-loopback listener, and
publishes that listener's endpoint to the existing authenticated protocol client. Accepted TCP
sockets cross the private IPC channel to the namespace launcher, which connects only to that
first, immutable namespace-local service port. It rejects the gateway port itself, additional
announcements, changed destinations, replayed connection ids and malformed handles. Each direction
is bounded to 64 connections; pending producer output across both streams is bounded to 64 KiB. The runtime's random
per-run Basic credential remains required by its original HTTP server. The target receives neither
the opt-in marker nor an IPC descriptor, and reap, disconnect or failed transfer closes the
listener and its sockets. This supplies the service's control route without giving it another
host destination or weakening its network namespace. The existing `runtime.confinement.spawned`,
`runtime.confinement.failed` and runtime handshake evidence describe the launch and its outcome;
the forwarding code does not log an endpoint, header, credential or request body.
The matched Linux process backend retains the declared `stdin-eof` lifetime and ends that pipe
for a graceful stop. A forced signal, pipe failure or unclean wrapper exit cannot prove complete
reaping: both the wait and reconciliation paths retain recovery-required state and issue no reap
receipt. Session persistence consequently cannot copy a database while its producer may still run.

Launcher failures cross a dedicated descriptor-3 diagnostics channel that the server provisions
only for the Linux wrapper. The host launcher relocates that pipe to descriptor 9 when entering the
network namespace and reserves descriptors 3 through 8, keeping Bubblewrap's low-numbered lifecycle
eventfds away from it. The pipe is not claimed through `--sync-fd`, whose eventfd semantics make it
unwritable for text diagnostics. The namespace launcher removes both descriptor 9 and its marker
environment variable before spawning the sidecar. It also closes descriptor 10 and removes Node's
IPC marker variables, so the sidecar can neither forge launcher evidence nor request or receive a
gateway handle.
The server accepts only the closed launcher error vocabulary and records the first failure as
`runtime.confinement.failed`, with the run correlation id and body-free backend/source fields. A
missing diagnostics pipe refuses the launch and terminates the just-spawned unowned process tree.

The Linux reference-runner test proves the mechanism rather than an argv string: the unconfined
child completes a PING/PONG exchange with a hostile ephemeral loopback listener, the same child
under the planned gateway
wrapper cannot reach that listener or a concurrent run's port, and two isolated runs can each
complete the same data round trip only through their own real gateway listener. The hostile second
sidecar also enumerates the shared temporary directory and tries every legacy `relay.sock` it finds:
the regression proof fails against the former filesystem bridge because both concurrent gateway
destinations are reachable, and passes only when no reconnectable bridge exists. Missing namespace
tools on Linux fail that reference proof. Containers remain ineligible because no equivalent bridge
is compiled for them.

Issue #3451 establishes Linux product coverage by adding `linux-x64` to the closed long-lived and
portable target vocabularies, staging the exact launcher, Node.js, OpenCode, USearch, supervisor,
and secure-read payload, and routing production composition through this namespace gateway. The
exact staged runtime must pass the non-vacuous reference proof above; its content-bound
qualification receipt is signed through the protected release environment with GitHub OIDC and is
verified offline against the embedded Sigstore trust root and exact repository/workflow identity on
a fresh read-only runner and again at point of use. Missing namespace support, receipt drift,
component drift, a stale source commit, or a backend other than `linux-namespace-gateway` keeps the
runtime unavailable before spawn. Windows production composition already attaches the exact gateway
policy to its native backend, but the native protocol/helper cannot enforce it, so it refuses before
spawn with `GATEWAY_UNSUPPORTED_ON_HOST_REASON`. Issue #3423 owns the exact-port WFP implementation;
the cross-platform acceptance criterion remains open only on that Windows-native proof.

### D13 — Does not relax D1–D10

This confinement mechanism is additive: it does not change `network: "none"`, the disposable-run
backends, their `keiko-tools` spawn boundary, or the CI-proven egress denial in D5. D12's
package-private launcher is the enforcement implementation for the new gateway-only plan, not a
second general-purpose command execution API. It is a second, narrower policy shape for a shape of
execution (long-lived, one-endpoint-allowed) that D1–D10 did not address. macOS enforces it through
Seatbelt; release-qualified Linux enforces it through D12's anonymous descriptor bridge and private
network namespace. Neither changes any disposable-run argv.

## Addendum — a contract-level `NetworkGatewayPolicy` and an honest cross-platform posture (2026-09-05)

### D14 — The gateway-allowlist shape moves into `keiko-contracts`, and macOS reuses one Seatbelt formula

`packages/keiko-contracts/src/tools.ts` now carries `NetworkGatewayPolicy` (`{ mode: "gateway",
host: "127.0.0.1" | "::1", port }`), guarded through `copyNetworkGatewayPolicy` — deliberately not
a general allowlist: one loopback host, one in-range port, nothing else. The copier accepts only a
plain/null-prototype object with exactly three own data descriptors, never invokes accessors,
rejects hidden/symbol/extra fields, and returns a frozen data-only record. It is just as deliberately
**not** folded into `NetworkPolicy` (`"inherit" | "none"`, the general keiko-tools spawn-boundary
type every disposable command run's `runCommand` reads): a first attempt at that fold-in was
reverted during review, because widening `NetworkPolicy` to include the gateway object would make
the boundary's existing `!== "none"` check true for a gateway policy too and route it onto the
INHERITED, unconfined path — exactly the fail-open hole `runCommand` must never contain (see that
file's `resolveSpawnTarget`, now an exhaustive `switch` with a fail-closed default for this reason).
The gateway shape instead composes into its own, separate union — `IsolatedRunNetworkPolicy =
NetworkPolicy | NetworkGatewayPolicy` in `keiko-sandbox`'s planning layer only — so
`IsolatedRunPlan.network` accepts it there without widening the general-purpose type every other
`runCommand` caller reads. `planIsolatedRun`/`selectGatewayBackend` (new in `keiko-sandbox`) plan a
gateway-confined run through the SAME `buildWrappedCommand` dispatch every other backend goes
through. The macOS Seatbelt profile string itself now lives in exactly one place, `backends.ts`'s
`buildGatewaySeatbeltCommand`; D11's `buildRuntimeGatewaySeatbeltCommand` is now a thin
thirteen-line wrapper over that same function (its exported name and observable behaviour are
unchanged, so existing callers and D11's own description above still hold). There is no longer a
second, independently-maintained copy of the "(deny network*) plus one port-specific allow" formula.

Linux now selects bubblewrap, then unshare, only because D12's packaged anonymous descriptor bridge
supplies the missing fixed route back to the host gateway without exposing the host network
namespace or a reusable filesystem capability.
Absence of both primitives fails closed; a container runtime is never substituted because no
container bridge implements the same contract. Invalid/accessor-backed gateway values fail as
`invalid-network-policy` before a child is compiled, rather than being mistaken for the narrower
`network:"none"` shape.

Windows remains a reasoned refusal rather than silent non-enforcement:
`nativeRuntimeProcessBackend.ts` accepts an optional `gatewayConfinement` and, on Windows when one
is attached, refuses the launch outright with the identical `GATEWAY_UNSUPPORTED_ON_HOST_REASON` string
`planIsolatedRun` would produce, rather than a silent unconfined spawn — its native launch-packet
protocol has no field for a network policy and cannot enforce one; the refusal is also recorded as a
body-free `runtime.confinement.failed` activity-log line, matching the macOS dev-lane path, so a
Windows refusal leaves the same evidence a support report can reconstruct. Production composition
(`productionOpenCodeBackend.ts`) always supplies the exact gateway policy, including Windows dev
and release-qualified native lanes. Process-tree qualification alone cannot authorize an unconfined
network launch. Until a native backend can enforce the policy, starting that run refuses before
spawning a Windows helper and records `runtime.confinement.failed`; omitting the policy to keep a
launch working is a fail-open defect. Under D19 a release-qualified package, an independently
approved Windows evaluation artifact, a Windows dev checkout or the Windows npm runtime package
yields a pin for the broker that enforces it. Other Windows evaluation artifacts yield none, so they
refuse every start, and readiness reports `gateway-service-unqualified` instead of offering one.
The macOS app-sandbox, npm-runtime and explicit dev lanes
enforce the same policy through Seatbelt. A generic supervisor-prepared loopback wrapper never bypasses the exact gateway policy:
both prepared and direct backend launches derive the final wrapper from the same server-owned
policy. The sealed helper receives that exact wrapper in its existing launch packet.

For the staged native-service filesystem foundation, this same Seatbelt owner denies filesystem
access by default and admits a root union: read-only accepted workspace, read/write private per-run
native state, immutable runtime and narrowly required OS/Git support. Canonical roots are revalidated
immediately before launch, private state must belong to the current user with no group/other access,
and its writable root must never contain the accepted workspace or overlap the immutable runtime.
The normal `<workspace>/.keiko` per-run private metadata subtree remains writable; workspace code
files outside that exact subtree remain read-only. The closed logged workspace access fact is
`read-only-outside-private-state`, rather than an unconditional read-only claim. Root identity is transient and
bound into the existing policy digest; existing `runtime.confinement.spawned` evidence adds only
closed filesystem/access facts, never paths. Actual OS probes prove workspace writes and foreign
file/symlink reads are denied while private-state writes remain possible. The kernel cannot
separate runtime-internal reads from model reads of the same admitted inode: canonical native
permission enforcement for sensitive workspace paths and private-state access remains mandatory
before production native tools are admitted. Workspace reads in this foundation do not widen any
mode's mutation authority; production native workspace effect tools remain denied.

#2951 remains open for #3423's Windows-native WFP enforcement. The Linux target is
represented only after #3451's exact staged payload, offline-attested qualification, fresh-runner
verification, and reference-runner proof all pass; no source-only or declared Boolean can qualify
it.

## Addendum — the governed tool facade rides the ONE attested loopback destination, never a second (2026-09-05)

### D15 — A second ephemeral loopback listener was a defect, not a second attested destination

A live real-model run under the macOS `keiko-gateway` Seatbelt profile (#3390) showed EVERY
`keiko_*` tool call failing with Bun's `ConnectionRefused` ("Was there a typo in the url or
port?") while OpenCode-native tools (`todowrite`, `question`) kept working. Root cause: D11's
profile allows network-outbound to exactly ONE loopback destination — the attested gateway/BFF
port, per the `NetworkGatewayPolicy` contract this ADR and `packages/keiko-contracts/src/tools.ts`
both describe as "one loopback host, one in-range port, nothing else" — but the OpenCode tool
facade bridge (`packages/keiko-server/src/coding-runtime/opencodeRuntimeComposition.ts`) opened
its OWN ephemeral `createServer().listen(0, "127.0.0.1")` listener and handed the sidecar a
SECOND `KEIKO_TOOL_FACADE_URL` on a different port. That second port was never part of any
attested policy, so the Seatbelt profile correctly denied it — the profile was not the defect; the
second listener was. Because the functional and scripted harnesses never ran under
`sandbox-exec`, this was invisible until the live run.

The fix removes the second listener rather than widening the policy to admit it (D13: this
confinement is additive and stays narrow). The tool facade now rides the SAME single attested
loopback BFF port `/api/coding-sidecar/gateway/*` already uses, at a sibling route,
`POST /api/coding-sidecar/tool` (`packages/keiko-server/src/coding-sidecar-tool-facade.ts`),
dispatching directly to the active run's bridge (`OpenCodeRuntimeComposition.toolBridge.handle`)
— the SAME bearer-capability authentication and admission gate
(`maxInFlight`/`requestDeadlineMs`/abort-on-close) the retired listener enforced, reached through
the BFF's existing request/response instead of a raw socket. Production composition derives both
`gatewayUrl` and `toolFacadeUrl` from the ONE loopback origin
(`productionOpenCodeActivation.ts`), never from a second, independently-bound port; nothing in the
composition module calls `.listen()` for this bridge any more (the public bridge port exposes
exactly `{ url, requestDeadlineMs, handle }` — a fixed origin, the admission gate's own deadline
number, and the dispatch function; structurally excluding a listener/socket surface). The scripted
functional harness's fake sidecar, which needs a real HTTP endpoint to exercise, owns its own
tiny listener wrapping this SAME `handle` (`opencodeFunctionalHarness/_support.ts`,
`opencodeRuntime.real.test.ts`'s `createToolFacadeHarness`) — never a second production path.

This does not change D11's policy shape or D14's `NetworkGatewayPolicy` contract: the invariant
"exactly one attested loopback destination" is unchanged. What changed is that the tool facade now
actually honours it, instead of silently assuming a second port would be reachable.

**Body-ingestion deadline (2026-09-05 follow-up).** The retired listener read the request body
itself under the admission gate's `requestDeadlineMs` timer, so a slow or stalled POST was bounded
by that SAME deadline from the moment the connection was admitted. Routing through the BFF's
`readJsonObject` initially lost that bound: the gate's timer only starts once `bridge.handle` is
called, i.e. after the whole body has already arrived, leaving body-ingestion time bounded only by
Node's generic `http.Server` defaults. The route now bounds ingestion itself
(`readToolFacadeBody` in `coding-sidecar-tool-facade.ts`), racing `readJsonObject` against the
SAME `bridge.requestDeadlineMs` the admission gate exposes for exactly this purpose, and responds
`408 CODING_TOOL_FACADE_DEADLINE_EXCEEDED` (logged as `coding-sidecar.tool-facade.rejected`,
reason `deadline`) if the body has not finished arriving in time — without destroying `ctx.req`,
since request and response share one connection and destroying it would prevent that very 408 from
being sent.

## Addendum — the Git executable admitted into the process-exec allowlist is attested, not path-trusted (2026-09-05)

### D16 — Do not allowlist conventional Xcode/CommandLineTools paths unconditionally

Review on PR #3394 (T47) identified that D11's original `process-exec` allowlist admitted every
conventional Apple Git path unconditionally — `/usr/bin/git`,
`/Library/Developer/CommandLineTools/usr/bin/git`, and
`/Applications/Xcode.app/Contents/Developer/usr/bin/git` — by a fixed, hardcoded list
(`APPLE_GIT_EXECUTABLES` in `backends.ts`). None of those paths is an immutable system binary: a
local user (the same actor D11's whole boundary exists to contain once inside the sandbox) can
replace the file at any of them, and the sidecar would then execute that substitute with its
inherited process context and the D11 gateway egress carve-out still attached. Hardcoding the
paths meant the allowlist trusted _location_ instead of _identity_.

The fix, `packages/keiko-sandbox/src/darwin-git.ts`, resolves and attests the ONE Git executable
the profile admits, at every launch, instead of trusting any fixed path:

- `resolveDarwinGitExecutable` shells out to `/usr/bin/xcrun --find git` — Apple's own protected
  resolution launcher, itself attested before it is invoked — rather than guessing among
  conventional install locations. It first attests the Git selected by `xcode-select`. If that
  candidate is unavailable or untrusted, it asks the same protected launcher for Git under the
  fixed `/Library/Developer/CommandLineTools` developer directory and subjects that candidate to
  the identical attestation. Neither attempt inherits a caller-selected `PATH` or `DEVELOPER_DIR`.
- `attestDarwinGitExecutable` then independently qualifies the resolved path before it is allowed
  anywhere near a Seatbelt profile: the candidate must be an absolute, `\0`-free path whose
  `realpathSync` resolution is itself (no symlink indirection), a regular file with exactly one
  hard link, owned by `uid 0`, not group- or other-writable: and every directory from its parent up
  to the filesystem root must be a non-symlink directory, owned by `uid 0`, and not group- or
  other-writable either. Any failure — including any thrown `fs` error, e.g. the path not existing
  — is caught and converted into the single closed outcome, `throw new Error(
"runtime-gateway-git-untrusted")`. If the selected candidate fails, the fixed Command Line Tools
  candidate must pass every same check; otherwise launch still fails closed. A qualifying executable's
  SHA-256 digest is computed and returned alongside its path (`AttestedDarwinGitExecutable`).
- `buildGatewaySeatbeltCommand` (`backends.ts`) and `buildRuntimeGatewaySeatbeltCommand`
  (`runtime-gateway.ts`) no longer carry any hardcoded Git path at all: both now take the attested
  `childExecutable` as a required parameter and admit exactly `{command, childExecutable}` into the
  `process-exec` allowlist — nothing else, ever. `devLaneRuntimeProcessBackend.ts` calls
  `resolveDarwinGitExecutable()` once per launch (test seam:
  `DevLaneRuntimeProcessBackendOptions.resolveGitExecutable`), passes its `path` into
  `planIsolatedRun`'s new `gatewayChildExecutable` field, pins the resolved executable's directory
  as the child's `PATH` (so the sidecar cannot shadow-resolve a different `git` off an inherited
  `PATH`), and records the attested digest and closed selection source — never the literal path or
  file content — in the existing `runtime.confinement.spawned` activity line's
  `extra.childExecutableDigest` and `extra.childExecutableSource`
  (`childExecutablePolicy: "runtime-and-attested-git-only"`). Attestation failure surfaces through
  the same existing `spawnOwnedTree` try/catch as every other confined-launch failure: a body-free
  `runtime.confinement.failed` line (`errorKind`, Keiko stack frames, cause chain, the run's
  correlation id) records the refusal, and the launch fails closed with no process ever spawned.

This narrows D11's process-exec allowlist without widening it: the allowed set is still exactly
`{runtime executable, one Git executable}`, but the Git member is now qualified by ownership and
content identity rather than assumed from its location. D13 still holds — this is not a relaxation
of any D1–D10 denial, only a tightening of what D11 already restricted. The regression pin in
`backends.test.ts` (`buildGatewaySeatbeltCommand child process policy`) now asserts the profile
never contains the literal Apple paths or `Xcode.app`/`CommandLineTools` substrings, alongside
`darwin-git.test.ts`'s coverage of the user-writable-directory rejection and (on a real Darwin
host) `resolveDarwinGitExecutable`'s successful resolution through `xcrun`.

**Scope (amended 2026-11-01, customer 1.3.4).** Attestation qualifies the Git member of a
`process-exec` allowlist, so it applies where such an allowlist exists: the `keiko-gateway` profile.
The `keiko-native` profile (#3897) has no `process-exec` allowlist; its shell already runs the
host's toolchains from the launcher's allowlisted `PATH`
(`childExecutablePolicy: "toolchain-inherited"`). Attesting a Git there protected nothing the native
profile did not already permit, and it refused every native run on a managed Mac whose only Git is
Xcode's under the admin-writable `/Applications` (root:admin 0775) and that has no Command Line
Tools. One rule, `runtimeProfileAttestsGit` in `runtimeGatewayProcessSandbox.ts`, decides this for
every confined launch: `devLaneRuntimeProcessBackend.ts` and the macOS native-helper fallthrough of
`nativeRuntimeProcessBackend.ts` resolve and attest Git only for the gateway profile; a native run
keeps the launcher's `PATH` unchanged and records no child-executable digest.
The gateway profile still fails closed without an attested Git. The macOS native helper cannot carry
the `keiko-native` profile today: its rendered launch packet exceeds the helper's 4 KiB argument
bound, and the helper requires the Apple-signed monitor. The shared rule keeps that fallthrough
consistent so a future helper launch inherits the same Git decision instead of a second copy.

## Addendum — dependency installation is host-executed network I/O with lifecycle scripts disabled (2026-09-10)

### D17 — The verification orchestrator installs a workspace's declared dependencies before its script steps

D1–D10 confine every verification step to `network: "none"`, and D13 keeps that. A managed task
worktree, however, is a clean checkout: it has the manifest a governed run wrote and none of the
dependencies the manifest declares. Every `build` or `typecheck` step therefore failed within
200 ms on a missing binary, and the run had no governed way to install anything — the tool catalog
offers no command tool, and the one egress tool (`keiko.research.fetch`) is unavailable to a
coding run (Coding Workbench run 15, 2026-09-10, PR #3452). Verification of a project created from
nothing was impossible by construction.

The dependency bootstrap (`packages/keiko-verification/src/dependencies.ts`) closes that gap at the
layer that owns the plan. It prepares only a plan with a step that would run on this host: where
no enforcing backend is available every `network: "none"` step is refused, so nothing is installed
for it and the steps are reported as isolation unavailable, never as missing dependencies (#4519,
2026-11-22). Before the first script step of a plan that has one, the orchestrator
reads the workspace's `package.json`; when it declares dependencies and npm's own hidden lockfile
(`node_modules/.package-lock.json`) is absent or older than the manifest or a lockfile, or Keiko
has not recorded a completed install for that tree, it runs
the fixed base command
`npm install --ignore-scripts --no-save --no-audit --no-fund --no-progress --loglevel=error` (`--no-save`
for every consumer since D22)
with the server-owned target flags described below, through the same keiko-tools command boundary
as every step (`DEPENDENCY_INSTALL_COMMAND_RULES`: `npm install` and nothing else, no leading flags, `-c`/`--call` denied), under
`DEPENDENCY_INSTALL_LIMITS` (20 minutes wall time since the 2026-11-24 owner decision, 1 MiB output) and with **host network**. This is the
one verification command that keeps egress, and the reason it may is the same reason D1–D10 deny
it elsewhere: those steps EXECUTE untrusted, model-written code. `--ignore-scripts` disables npm's
lifecycle hooks only. The install runs no project lifecycle script and no dependency's
`postinstall`, but it is itself a host-network process, and the code it unpacks is executed later
by the plan's own steps (`npm run …`, `npx`, `node --test`). Those steps run with
`network: "none"`. The orchestrator's default `networkEnforcement: "enforce-or-fail-closed"`,
which every server verification path uses, requires an enforcing backend and refuses a step it
cannot confine; only a caller that explicitly selects the `inherit` compatibility mode lets steps
inherit host network. The child receives the ephemeral empty HOME every
governed command receives (C5). Its registry is the one the server resolves from the person's or
administrator's npm configuration outside the workspace (#4877, below), and a
project-level `.npmrc` permits the guard settings `strict-allow-scripts=true`,
`ignore-scripts=true` and `engine-strict=true`, plus blank and comment lines. Keiko accepts the
literal `package-lock=false` only when both `package-lock.json` and `npm-shrinkwrap.json` are absent
at planning and immediately before spawn. The governed install already forbids creating a root
lockfile with `--no-save`. The check for conflicting root pins follows the dependency
tree inspection. Reuse still checks installation identity, including npm's hidden lockfile when
present. A conflicting root lockfile, any other setting,
unreadable or oversized config, interpolation or unsafe descriptor refuses the bootstrap
(`refused`, `project npm config present`). Config admission is checked again immediately before
the npm spawn and config identity participates in the process-owned installation receipt. The
fixed `--ignore-scripts` invocation and registry-only egress remain in force; a manifest cannot
redirect the install to a registry nobody configured. An unreadable manifest
refuses too; a manifest without declarations, or a workspace without one, is `none` and nothing
runs.

Dependency installation and script execution can run on different platforms. For a canonical
bootstrap decision of `current` or `install`, the server resolves the selected verification target
before reusing or recording an installation receipt. The fixed constant Node metadata probe runs
through the existing `runCommand` boundary with `network: "none"` and
`filesystem: "execution-root"`, under the same selected isolation policy as verification. Decisions
that require no bootstrap do not probe. The closed result contains the effective OS, CPU, libc,
Node version, module ABI and N-API version. Its runtime identity also binds the selected attested
backend and, for a container, the existing default image identifier. That identifier is not an
immutable OCI content digest. Invalid or unavailable target metadata fails closed through the
existing bootstrap failure/refusal path and prevents script execution.

The fixed Windows AppContainer metadata probe gives asynchronous supervisor preparation its own
320-second ceiling. Queue wait and any renewed custody share that ceiling. The 15-second execution
limit starts when the supervisor launches, and cancellation is available during both phases.

npm still runs on the host through the existing registry proxy, with lifecycle scripts disabled.
The fixed invocation adds only server-produced `--os`, `--cpu` and, where applicable, `--libc`
values for the measured execution target. This selects optional prebuilt native dependencies for
that target rather than assuming the host's platform. It does not cross-compile required native
addons or enable their lifecycle builds; required-package platform and engine checks can still
apply to the host. A package that needs a disabled install script remains unsupported. The real
npm 11.16.0 control qualifies one Linux native binding and one exact-file Vitest test, not generic
native-build or complete OpenCode parity.

Both dependency consumers refuse a stale lockfile before running npm. The effective npm
lockfile must cover the declared workspace packages at their npm locations, respect workspace
exclusions and match their `dependencies`, `devDependencies`, `optionalDependencies` and
`peerDependencies`. The check honours shrinkwrap precedence and rechecks the manifest, sources
and pins at spawn. If the
check fails, the verification report gives the closed `lockfile-mismatch` reason and asks
the person to restore the matching declarations or update and review the lockfile. A project
without a lockfile can still use the existing governed bootstrap.

The installed tree is shared with whatever else runs in the workspace. The native coding runtime's
shell runs on the host. A Linux container selected for verification on macOS needs Linux bindings,
so an install for the measured Linux target replaced the host's native bindings and broke every
later native npm or Vitest command (PR #4064 review). A native run's verification therefore names
the host platform (`sharedHostPlatform`), and the bootstrap refuses an install whose measured
target has another operating system or CPU (`install-target-foreign`) before npm writes the tree.
On macOS a native run sharing the actual host's platform and CPU uses the D22 Seatbelt path at
automatic admission when qualified, even if a container engine is running. The host-tree install
then uses the host identity and the same registry, source and script controls as other Seatbelt
steps. A supplied isolation verdict stays binding. If a container is selected, the measured target
check still applies.
The refusal tells the model to run the project's own checks in the native shell, which the native
policy reads as verification evidence (#3901). A run without a host-native consumer installs for
its measured target as before. Every refused bootstrap carries its closed `refusalReason` on the
dependency summary and on `editor.verification.dependencies`. The coding facade names a step behind
an `install-target-foreign` refusal `native-shell-required` instead of `dependencies-unavailable`,
with guidance to run the repository's own command for that check in the shell: in the Keiko 1.3.0
test on macOS the generic reason left the model without a check it could run, and the run settled
`verification-not-evidenced` (#3897). The refused bootstrap still fails the report (D17), so the
port presents such a report, in which every step was skipped, to the model as not run: the reason
and its guidance reach the model instead of a generic verification failure. Every other refused
bootstrap remains a failed verification. Isolation, the refusal and its evidence rules are
unchanged. The shell check the guidance asks for proves the staged commit candidate through the
same verified-commit ticket (ADR-0137, #3907 AC3), so a native run on macOS can commit verified
work.

**The run's own shell as the consumer (#4522, 2026-11-23).** On a Mac without a container runtime
no step can run, so the plan above installs nothing, and below Full access the native runtime's
shell reaches no public registry: a fresh managed worktree, or a fresh clone, could not load its
dependencies at all. Where a native run's verification names macOS as the host platform
(`sharedHostPlatform`), no step of its plan can run on this host, and one of them is a check the host
would run but cannot isolate, or one skipped for the native shell's missing Yarn or pnpm tree, the
orchestrator installs for that shell instead (`consumer: "host-shell"` on the summary and on
`editor.verification.dependencies`). A plan whose every step is skipped for another reason gets no
install. Windows enables this consumer with its own proof (#4496); until then a Windows native run
keeps the plan above. The steps are still refused for isolation and the report keeps
that refusal; the shell then runs the project's own check, which the native policy reads as the
run's evidence (ADR-0137). Since D22 (#4878) a Mac without a container runtime runs its steps under
Seatbelt, so this paragraph's "no step can run" holds only where Seatbelt's descendant owner is
missing; Seatbelt steps share the host's tree with the shell and install it under the same
`host-shell` rules below. This install:

- installs for the host as it is: no target probe, no target flags and no foreign-target check, since
  the tree is for the host itself, and its receipt is bound to the host identity;
- adds `--no-save`, so npm writes neither `package.json` nor a lockfile; the hidden lockfile is still
  written and still held to the approved-registry rule after npm exits;
- keeps every other rule of this decision: the source checks, the project `.npmrc` admission, the
  empty HOME, the egress proxy to the approved registry, the limits and the receipt;
- leaves a tree npm finished alone, and refuses one built for another operating system without
  touching it (below). npm writes its hidden lockfile
  (`node_modules/.package-lock.json`) last in a completed install, so a hidden lockfile newer than
  `package.json` and the lockfiles marks a tree npm finished for them: the person's own install, one
  the shell made through the repository credential relay (ADR-0184), which names a registry this
  install would refuse as a source and a firewalled network would refuse to reach, or one this
  process installed. The shell writes caches into `node_modules` itself, so the shell's tree is
  judged by that hidden lockfile rather than by the full-tree receipt of the steps above: a tree
  this process installed stays `current` while the hidden lockfile is the one its install left
  (bound to the host identity), and one npm rewrote since is left alone like any other. A left-alone
  tree is `none` on its line, with `completionReceipt: "missing"` (or `"changed"` when this process
  still holds a receipt npm has since rewritten) and `completionRecorded`. A folder without the
  hidden lockfile, a tree older than its manifest or lockfiles, a tree this process installed for
  another target, and a folder where an install of this process has not completed (npm may write the
  hidden lockfile before it fails) are installed into;
- refuses before npm runs, with its own closed reason, what such an install cannot give the shell:
  `install-scripts-required` (the root or a workspace member names `preinstall`, `install` or
  `postinstall`, or holds a `binding.gyp` without `gypfile: false`, for which npm runs `node-gyp
  rebuild`, and no tree exists, so a fresh tree would lack that script's output),
  and `package-manager-unsupported` (a Yarn or pnpm project without its installed tree).

The install scripts of the project's dependencies are not refused: many packages declare one they
work without (esbuild checks its binary there), and refusing them would refuse most projects. A
dependency that needs its script, such as a native addon built from source, is left incomplete; the
project's check then fails in the shell and nothing is reported as verified.

A tree built for another operating system (2026-12-25, FU-1219-52.3). An install inside a Linux
container over a folder of this computer leaves a finished tree without this host's native packages.
Left alone, the check ran on it and failed as if the project had. npm's hidden lockfile records each
platform package it installed with its `os` and leaves out the variants it did not install, so the
tree itself shows it (`installedPlatform.ts`): a package names optional packages of which none
installed runs on this system, at least one is bound to another, and one it names is missing. Such a
tree is refused as `installed-platform-foreign` before any step runs, and it stays untouched, because
the container may be using it; the person installs again on this computer. The same check follows
every install, for the measured target where there is one, because npm may exit 0 and leave the other
system's packages in place. It proves an operating system only. Another CPU is not refused, since
Rosetta and Windows on Arm run x64 packages, and neither is another libc, a tree without platform
packages, or a Yarn or pnpm tree, which has no such record.

Keeping npm's record of the sources (2026-12-24, #4967). npm trusts its hidden lockfile only while
no `node_modules`, package or workspace member folder is newer. A check that writes a tool cache
beside the packages made the next install read the tree from disk, where an unchanged package has
neither source nor integrity, so the source check refused a tree that had not changed. Before an
install over an existing tree Keiko therefore compares it with the record (`installedRecord.ts`):
every recorded package present, no other one, and nothing inside them changed since npm wrote the
record. Only then it renews the record's time, and gives the time back when the install does not
complete. The source check itself is unchanged, and a tree that differs from the record is left to
npm as before. The dependencies line carries `recordKept`. A server process that is killed during
such an install cannot give the time back: if a manifest or lockfile had changed since the last
install, the tree then counts as finished until one of them changes again.

Further limits of this install. Its record of what it installed, and of an install it started that
did not complete, lives in the server process: after a restart such a tree counts as finished by npm
when its hidden lockfile is newer than its inputs, and is left alone until its manifest or a lockfile
changes. A finished tree that no longer matches its inputs without a newer manifest or lockfile
(packages removed by hand) is left alone too; the shell's check then fails and nothing is reported
as verified. Only the approved registry is reachable, within the install's wall-time limit
(`DEPENDENCY_INSTALL_LIMITS.wallTimeMs`). A tree whose manifest or lockfile changed after npm wrote
it is installed into from that registry, so a dependency that only a repository other than the
configured default registry serves makes that install fail; the run installs such dependencies in
its shell through the credential relay (ADR-0184).

When this install succeeds, the refusal the model reads (`VERIFICATION_NOT_RUN`) adds one fixed
sentence: the dependencies are now installed for its shell without install scripts, the project's
check is to run there again, and no dependency is to be replaced, removed or reimplemented. The
port forwards only the closed word `installed`; a current tree, a failed install and an install for
the verifier's own steps add nothing. A real-model run that was not told this replaced a dependency
with its own code instead of running the check again (#4530).

A refused, failed or timed-out host-shell install does not replace the step results. The coding
facade presents it as a verification failure that names the dependency failure, with one fixed
sentence for the model per refusal reason and one for every other failure of this install, and the
Workbench card shows `dependencies-unavailable` ("Dependencies missing"), never a failing check;
nothing is reported as verified. For `unapproved-source` that sentence tells the model to install
in its shell with the project's own command and to run the check there, because a registry the
person configured for npm reaches the shell through the credential relay (ADR-0184); only when that
install fails too does it report the blocker (#4491: the general sentence made it stop at once). An
install for the verifier's own steps keeps its card and its answer. On Linux the native runtime needs bubblewrap, which also isolates the steps,
so a Linux run keeps the plan above, and every container-backed path, including
`install-target-foreign` for a container whose target differs from the host, is unchanged. A Mac
whose container runtime is running keeps that plan too: its container steps can run, so the
foreign target is refused as before and the shell gets no install from this path.

Security review (#4522 AC9). The install is a Keiko process over the project's declarations, not
model code, and has the same host-network shape as the rest of this decision: npm itself has no
kernel egress confinement on the host, and the loopback proxy, the pinned registry and npm's
`allow-*` gates confine it. Lifecycle scripts stay off, and the npm canary proves on real npm that
neither a root nor a member script runs and that no lockfile is written. The code the install
unpacks runs later only in the model's shell, inside the Seatbelt boundary and under the mode's
network rule, exactly as a tree the person installed would. The shell's own network rule is
unchanged: below Full access it reaches loopback and the credential relay only, and nothing in this
amendment opens a route for it.

Host network makes every source npm would contact part of that boundary (PR #3452 review: CWE-918,
CWE-494). Before npm runs, the bootstrap checks every source it would be handed. Each specifier in
`dependencies`, `devDependencies`, `optionalDependencies` and `peerDependencies`, in the root
manifest and in the manifest of every workspace member, and each root `overrides` value (npm reads
no member's), must resolve through the registry: a version, a range, a dist-tag, or an `npm:`
alias of one. A URL, a Git remote or hosted shorthand, a path or a tarball refuses the bootstrap
(`refused`, `unapproved-source`), and so does a `workspaces` pattern that leaves the workspace.
The members are the folders the `workspaces` patterns name, found as npm finds them
(`node_modules` is never searched and a wildcard never matches a dot-folder) and over-approximated
where that is safe: a negated pattern is ignored, since it only removes members. Members that
cannot be enumerated cannot be checked, so a pattern that uses glob syntax other than `*` and `**`,
that reaches a folder a symbolic link places outside the workspace, or whose search passes its
bounds refuses the bootstrap (`refused`, `workspaces-unresolved`).
A check of one member installs at the root whose `workspaces` name it, where npm keeps the one tree
of all members. A root that declares nothing itself still installs what its members declare. A list
that cannot be resolved does neither: the install stays in the member's folder, and such a root has
nothing to install.
Each entry of `package-lock.json`, `npm-shrinkwrap.json` and npm's hidden lockfile of the installed
tree must be the workspace itself, a folder or link inside it, a package bundled in its parent's
tarball, or a package fetched from the approved registry's origin, or over HTTPS from npm's public
registry (`DEPENDENCY_APPROVED_REGISTRY`, which npm moves onto the approved registry), without
credentials, against a Subresource Integrity hash; anything else refuses the bootstrap, and a
lockfile that is unreadable or older than version 2 refuses it as `lockfile-unreadable`.

**The approved registry (#4877).** Without a configured registry the approved registry is npm's
public one, and holding the host to it excludes private, loopback and link-local destinations by
construction. A network that reaches packages only through an artifact gateway (Nexus, Artifactory)
names that gateway in the person's or administrator's npm configuration, and the install was then
unusable there. The server now resolves the default `registry` of that configuration, the global
config next to npm, the user config and Keiko's `npm_config_registry`, outside the workspace, with
the credential written for the registry's path, and hands it to the bootstrap
(`DependencyRegistry`). That registry may be private or loopback, because the person or the
administrator named it, never the project. The credential reaches npm only in the private user
config of that one install, and it travels as npm sends it. A configured registry that cannot be
used (an unresolved placeholder, a refused credential) refuses the bootstrap as
`registry-unusable`, never falling back to the public registry. Its egress: when Keiko's egress
names a forward proxy for the registry's host and `NO_PROXY` does not exempt it, the loopback proxy
opens its tunnels through that proxy (an `http://` or `https://` proxy without a credential,
Keiko's egress rule). The proxy is chosen by the registry's scheme with the gateway's own rule
(`proxyForTarget`), so no proxy Keiko was given is ever skipped in silence (#4885);
an `https` registry still gets only a `CONNECT` tunnel carrying npm's own TLS session. For a registry
that serves only `http` (an internal gateway without TLS) the loopback proxy
forwards npm's `GET` and `HEAD` requests for that registry's origin, without its own proxy
credential or hop-by-hop headers, and refuses everything else as before.

For a registry login, the Maven and npm relay, the npm update check and the verifier
(default and scoped registries) apply the same
transport decision. HTTPS works directly and through a proxy. HTTP requires both a direct
route and a nonempty set of exclusively private or loopback addresses under the existing
egress classification. Proxy exemptions select a route only. Each connection uses the
addresses it checked, so a change of DNS answer takes effect before another sign-in.
An anonymous read needs no such exception.

The workspace explains an internal HTTP login once per installation and registry and names the
next step, switching the registry URL to HTTPS. A refusal also names HTTPS. The installation
remembers a digest of the registry base only. The Activity Log records the decision as a
closed kind without the digest, address or credential.

**Trust and early failure (#4885).** The npm of a governed install and of the in-app update gets its
certificate authorities from one place (`npmTrustEnvironment`): Node's own, the operating system's (`NODE_USE_SYSTEM_CA`) and
one PEM file (`NODE_EXTRA_CA_CERTS`) that names Keiko's own extra authorities, the CA bundle of its
egress settings and the `cafile` or inline `ca` of the person's npm configuration, joined when
they differ. Verification is never switched off: the install's own user config pins `strict-ssl`,
and an empty `noproxy`, `cafile` and `ca`, because npm still reads its global configuration. npm answers a registry it cannot reach with
minutes of silent retries, so with npm's first request the loopback proxy opens one connection of
its own over the same route and with the same trust, without any credential. A certificate that is
not trusted or not valid (expired, issued for another host), an `https` address that speaks no TLS,
a forward proxy that refuses (`407`, and `403` to the tunnel of an `https` registry) or cannot be
reached, and a registry that cannot be
reached end npm at once; the bootstrap is refused as `registry-certificate-untrusted`,
`registry-certificate-invalid`, `registry-tls-mismatch`, `registry-proxy-refused`,
`registry-proxy-unreachable` or `registry-unreachable`, and the editor's Problems panel shows the
reason. Everything that may pass stays npm's to retry: a connection that merely broke, a proxy's
`5xx`, a slow but connected proxy, and any failure after npm's own tunnel was answered, unless it is a
certificate's or a missing TLS.

**Registries of single scopes (#4885).** A scope the person's npm configuration gives its own
registry (`@corp:registry=`) installs from that registry, with its own login and its own route
through Keiko's proxy. The loopback proxy admits exactly the resolved registries and refuses every
other host. A scope whose registry cannot be used (unreadable address, or a plain-http login that
would cross a forward proxy) is pointed at an address that cannot exist: npm never asks the default
registry for a private name, because whoever registered it there could answer. A read the proxy
refuses for such a scope ends npm at once instead of after its retries, and the bootstrap is refused
as `registry-scope-unusable`. A lockfile entry is held to the registry of its own scope; one that
names another registry is refused as `lockfile-registry-mismatch`. Where the
install needs a scope that reads from npm's public registry beside another default one, npm keeps
public addresses (`replace-registry-host`
`never`), so an unscoped entry that names the public registry is refused the same way. npm keeps one proxy
connection per process, so with several registries it also asks for a tunnel to a plain-http one;
the proxy then serves only `GET` and `HEAD` for that registry inside the tunnel.

A registry package may itself declare a URL, Git, tarball-file or folder dependency, which no
pre-install check can see, so the install is confined as well (`registryEgress.ts`; PR #3452
review, CWE-918). npm runs with `proxy` and `https-proxy` set to a loopback proxy the bootstrap
starts for that one install, an empty `noproxy`, the registry pinned, `allow-git=none`,
`allow-remote=none`, `allow-file=none` and `allow-directory=root`. The proxy tunnels a
`CONNECT` to an approved registry's own host and port (the default one or a scope's) and answers
every other destination with `403`: another host or port, an IP literal, a plain-HTTP request other than a read of an approved
`http` registry. For an `https` registry it never sees plaintext: what flows through a tunnel is
npm's TLS session, verified against the registry's certificate. A Git
dependency therefore fails before git runs, a URL before it is fetched, and a tarball file or a
folder, which needs no network and so never reaches the proxy, before npm reads it (`EALLOWGIT`,
`EALLOWREMOTE`, `EALLOWFILE`, `EALLOWDIRECTORY`). `allow-directory` is `root`, not `none`: npm
holds the links it makes for the workspace's own members to the same gate, so `none` refuses
every workspace install, and the folders the root and member manifests may name are refused
before npm runs. npm 11.14.0 added the file, folder and URL gates and 11.15.0 stopped
`allow-remote=none` blocking registry tarballs (npm/cli#9347); Keiko requires npm 11.16.0 or
later, and an npm that fetched a URL anyway would still fail at the proxy. Any refused
destination settles the bootstrap `refused`, including one npm tolerates because it names an
optional dependency and installs around it: a package in the tree still reached for an unapproved
source. A proxy that cannot start never runs npm, and a proxy that faults during the install fails
the bootstrap, because its egress was cut rather than confined. The install reaches the registry
directly, or through Keiko's forward proxy when Keiko's egress names one for the registry's host
(#4877). After npm exits, the tree it installed is still held to the
same rule through its hidden lockfile: an install that left none, or one naming another source, is
`refused` and its steps are skipped.

The hidden lockfile alone is not completion evidence: npm can write it before returning a failure
and leave a partly unpacked package behind. A successful bootstrap records a process-owned receipt
only after npm exits successfully, the installed tree passes the source check, and registry egress
has no refusal or fault. The receipt is bound to the manifest, lockfiles and installed entries by
filesystem identity, size and change time, together with the measured dependency target and runtime
identity; restored modification times or a receipt from another execution target cannot preserve
it. Keiko writes no completion file in the workspace. Repository-written marker files confer no
authority.
The cache holds at most 32 workspaces, enumerates at most 100,000 installed entries, follows no
directory symlinks and fails closed to reinstall when identity metadata is unavailable. Changed
entries, eviction and process restart require another successful bootstrap. This receipt records
installation provenance, not trust in dependency code; source checks and execution isolation remain
mandatory. The shared verification execution entry point holds the existing workspace mutex across
dependency planning, installation and all verification steps, preventing another managed verification
from modifying dependencies during execution. Admission, acquisition and release emit a correlated
`editor.verification.workspace` event with a workspace digest.

Where the wall time of a run went is attributable from one persisted line (F14, #3873). A Workbench
run's targeted-test verification took 28.5 s while the same path measured 236 ms called directly,
and the log held nothing between `editor.verification.workspace` `acquired` and `released`. The
completion line — `editor.verification.execute` with `state: "completed"`, written for every run that
produced a report whose audit evidence was written, whatever its status, while a run whose execution
threw or whose evidence could not be written leaves its `refused` line with frames and cause chain
instead — now carries the report's own `durationMs` and `outsideStepsMs` (what the dependency
bootstrap's decision and installation and the orchestration took outside any step); each planned
step kind's `<kind>Status` and `<kind>DurationMs` for `test`, `targetedTest`, `typecheck`, `lint` and
`build`, with the slowest step's `maxStepDurationMs`; the isolation probe's `probeDurationMs`, which
runs before the report's own clock starts; the isolation that applied (`isolationBackend`, a closed
sandbox backend or `unknown`, and `isolationAvailable`); the egress policy the orchestrator ran under
(`networkEnforcement`, `enforce-or-fail-closed` for every run of this primitive); and
`dependencyBootstrap`, the bootstrap's outcome, present only when a bootstrap decision ran. Every
value is a closed vocabulary, a boolean or a whole number of milliseconds; no command, argument,
script name, path or output reaches the line. The time a run waited for the workspace is the gap
between its `waiting` and `acquired` workspace lines, and the install's own duration stays on
`editor.verification.dependencies`.

The outcome is part of the report (`VerificationReport.dependencies`: state, lockfile
`present`/`created`/`absent`, npm's exit code, duration, a short redacted detail, the tunnels
and refusals of its egress) and of the activity log (`editor.verification.dependencies`, the same
fields, the counts as `egressAllowed` and `egressRefused`), never the install's output.
`completionReceipt` distinguishes a missing, changed or current receipt; `completionRecorded`
reports whether the completed operation left a reusable receipt.
When the bootstrap does not leave the workspace fit for its steps (`refused`, `failed`,
`timed-out`), the steps are recorded as skipped with that reason and the report is `failed` —
`matchesOverallStatus` applies the same rule on the wire — so a report whose steps all read
"skipped" can be read back to the install that left them without their dependencies. The
bootstrap's redacted output tail reaches the coding model through the orchestrator's
`onStepOutput` seam exactly like a failed step's does (ADR-0126 D3); it is never persisted.

Two bounds follow from this decision rather than being chosen next to it. The governed
verification tool is settled by the tool catalog at
`VERIFICATION_TOOL_MAX_DURATION_MS` (keiko-contracts), derived as the contract's one human-decision
wait for a package-script trust grant plus the install ceiling plus the one step a governed call
runs (it names exactly one verifier) at its own wall-time ceiling plus one settlement grace — the
sandbox default of 30 s never fit a real install-then-build sequence — and the governed-invocation
registry, the sidecar tool bridge and the generated plugin client each outlive that settlement by
the contract's grace, so the facade's answer (the report, or the catalog's own timeout) always
reaches the sidecar. The registry used to hold every invocation for a fixed 30 s whatever its
budget, which cancelled a longer verification before it could report (PR #3452); it now holds a
catalog invocation for its descriptor's budget plus that grace, and keeps 30 s only for staged edits
and cursors, which declare no budget.

D13 still holds: no D1–D10 denial is relaxed for any step that executes code. The bootstrap is a new,
narrower kind of command — network I/O by a trusted host tool over declarations, with execution of
the fetched code deferred to the confined steps — and it is admitted only under that shape.

## Addendum — Windows gateway confinement lifts AppContainer loopback isolation per run (2026-11-01)

### D18 — The SCM broker exempts the confined tree from loopback isolation, inside Keiko's filters

Issue #4068 qualifies the Windows enforcement of D11/D12. The confined root runs in a per-tree
AppContainer; the LocalSystem SCM broker (`native/runtime-supervisor/windows/gateway_service.c`)
installs Keiko's WFP filters for that SID at `ALE_AUTH_CONNECT`: block every destination, permit
only the attested gateway port on loopback, with a durable deny guard that outlives the broker.
The installed transport proof showed that this alone cannot reach the gateway: Windows'
application-isolation sublayer drops loopback traffic from an AppContainer at the listener
(`ALE_AUTH_RECV_ACCEPT`) unless the AppContainer is loopback-exempt, and filters at the connect
layer cannot lift that. Only a test fixture that installed a temporary exemption passed.

Proposed decision (2026-11-01, pending repository-owner approval): the broker adds the per-tree SID to the machine's loopback exemption
list through the documented `NetworkIsolationSetAppContainerConfig` API
(`gateway_loopback.c`), with these constraints:

- **Order.** The exemption is added only after the guarded filters are installed and read back,
  while the child is still suspended (the broker's acknowledgement is what lets it resume), and it
  is revoked before the filters are closed. Exemption failure refuses the run.
- **Scope.** The exemption lifts only the OS isolation. Keiko's connect-layer filters remain the
  confinement, so every destination other than the attested gateway port stays denied for the
  tree; the hostile-port denial of the transport proof is unchanged.
- **Shared list.** The list is machine-wide and replaced as a whole. The broker reads, modifies and
  writes it under one process-wide lock, adds its SID at most once, removes only its SID, and
  carries every other entry over unchanged. Another tool editing the list concurrently can still
  race with that write; the broker never removes entries it did not add.
- **Crash.** A broker crash can leave an entry for a per-tree SID. That SID is derived from a
  per-run nonce no later process can obtain, and the durable deny guard keeps blocking it, so a
  stale entry grants nothing. At broker start, before serving,
  the broker revokes the exemption of every SID that still carries a persistent durable deny
  guard; the guards themselves stay, and their recovery remains open work.

Filesystem grants (amended 2026-11-06, #4068; proposed 2026-11-07 by the #4068 assignee under the
scope transfer of 2026-10-24, pending repository-owner approval). A fresh per-tree SID can open nothing it was not granted. On
2026-11-06 the first confined run on a standard user's machine could not load its own runtime. The
host now sends the tree's grants to the supervisor as one closed `KGG1` frame, after the launch
packet and before the broker open (`native/runtime-supervisor/windows/gateway_grants.c`):

- **What.** The per-tree SID gets modify on the run's private state directory. The runtime root is
  read through a capability, and so is the verified ripgrep directory when that directory lies
  outside the runtime root, as a checkout's `.ripgrep` does: that directory is the only entry on the
  runtime's `PATH`. A managed task worktree is read the same way. Each capability is
  `keiko.workspace.<32 hex>`, derived from the directory's canonical path. The mapped tool profile
  changes files through Keiko's facade, so the confined runtime never writes the worktree itself.
  The native profile's tools write files themselves (2026-12-23, #3897): its tree gets modify on the
  workspace in place of that capability, revoked with the tree's other grants, and a linked
  worktree's common Git directory becomes readable through a capability of its own. The relay still
  reaches the gateway only, so a native run is admitted there with loopback-only egress in every
  mode. These grants only add access, so they do not carry the write protection inside the workspace
  that macOS and Linux have. The Windows native candidate requires installed-product qualification
  under a standard desktop account before release.
  No other path is granted. The state directory is owner-private with inheritable entries, and a
  resumed run's database copy is handed back to that inherited DACL (ADR-0182), so the tree's grant
  reaches every file there.
- **When.** The supervisor applies the grants once the broker has named the SID and the user
  environment key is closed, before it creates the runtime. If any grant fails, it revokes those
  already applied and refuses the run.
- **Lifetime.** Tree grants are revoked when the tree is reaped. A crash can leave such an entry, but
  its SID comes from a per-run nonce, so it grants nothing to a later process.
- **Stale entries (2026-11-07).** A supervisor becomes a recorded holder of the environment guard
  below before it grants its tree anything, and it revokes those grants before the guard forgets
  it. A launch that finds no live holder under the guard's lock therefore knows that no confined
  tree of this user holds a tree grant. It then sweeps the directories its own frame grants to the
  tree, before it grants them: explicit allow entries for an AppContainer package SID with exactly
  a tree grant's mask and inheritance are removed. The well-known package groups, capability SIDs,
  inherited entries and any other mask stay. A sweep that fails is counted and never refuses the
  launch. The launch response carries the two counts, and the host records
  `runtime.confinement.stale-grants-swept` when either is not zero. A launch that finds a live
  holder sweeps nothing. The guard's lock is per session, so concurrent runs of the same user in
  two sessions are not serialized against each other.
- **Concurrent edits (2026-11-09).** Concurrent runs share granted directories such as the runtime
  root, and a DACL edit is a read, a merge and a write. Every grant, revoke and sweep edit therefore
  runs under one per-user lock (an exclusive byte-range lock on `%LOCALAPPDATA%\Keiko\RuntimeSupervisor\Keiko.RuntimeGrants.lock`, 30 s, shared by every logon session of the user, #4242); without it, one run's write
  can drop another run's fresh entry. A grant that cannot take the lock refuses the launch as a
  grants ACL failure. A revoke that cannot take it leaves the tree's own entry for a later sweep
  rather than racing another run's write.
- **Kept capabilities.** A capability entry is set once, inheritable, and kept, so no per-run
  change touches the ACL of a worktree or of the runtime. Until 2026-12-24 the runtime root and the
  ripgrep directory were granted to each tree and revoked again; every such edit moves the change
  time of each file below, and a start that attested the runtime at that moment refused it as
  changed. The first launch of a Keiko process also
  grants the runtime and the ripgrep directory to its tree, so that a first capability edit that was cut short is carried to
  every file again. One launch at a time does this: starts beside it go without, because several such
  edits could outlast the two repeated reads described next. A launch that ended before its grants were
  applied hands it to the next launch, and no run after the proven one does it. On Windows a start's
  attestation whose finished look then sees nothing but moved change times reads the tree again, at
  most twice, each time only after the access lists show that no other account may write, delete or
  change permissions of any entry. It accepts the tree only if it matches in everything else and
  hashes the same. A refusal by the access lists names every reason in `writerRefusals`. The
  synchronous discovery and other platforms never read again. Only the first grant after an
  installation or update still writes the capability; starts that happen together at that point can
  each write it. The stale sweep covers tree grants only, so it touches these two only in a run
  that also grants them to its tree; entries older versions left there grant nothing. It
  admits only AppContainer tokens that carry the capability, and the ordinary access check still
  applies, so it grants nothing the user does not already hold.
- **Refusals.** The frame is limited to eight grants, all on absolute paths. Write access through a
  capability, an unknown capability name, a missing directory and a reparse point are refused. The
  supervisor's refusal names the closed step that failed (`supervisor-grants-frame`,
  `supervisor-grants-directory`, `supervisor-grants-acl`, `supervisor-grants-capability`,
  `supervisor-gateway-connect`, `supervisor-gateway-admit`, `supervisor-environment-guard`), and
  the runtime's exit diagnostic
  records it. The refusal also reaches the run (2026-11-19): a launch the supervisor refused
  settles with a closed failure code in place of the internal `runtime-failed`
  (`runtime-supervisor-grants-acl`, `-grants-directory`, `-grants-capability`, `-gateway-connect`,
  `-gateway-admit`, and `runtime-supervisor-refused` for every other step), shown on the
  `coding-runtime.run.settled` line and worded in the Workbench with the one way out. A refusal
  that precedes the job object (`job-create`, the grants frame, directory, ACL and capability
  steps, `gateway-connect`, `environment-guard`) and arrives before any launch response proves
  that no tree existed, so the start reports the refusal and not `runtime-reap-unproven`; every
  refusal after the job exists, including `gateway-admit`, keeps its tree under the normal reap
  proof.
  A direct Windows launch also settles with `runtime-supervisor-refused` when the operating
  system refuses creation of the runtime itself. The typed creation error identifies the step.
  The Workbench asks the person to have IT check whether OpenCode may start. The
  `runtime.confinement.failed` line carries the closed `windowsRuntimeSpawn` outcome. A refused
  helper alone cannot establish that the runtime was refused.
- **Evidence.** `runtime.confinement.spawned` records `backend: windows-wfp`,
  `childExecutablePolicy: appcontainer-inherited`, the number of tree grants and whether a worktree
  capability applied. It never records a path or a capability name.
- **Volumes.** On 2026-11-06 a granted worktree on a non-system volume (`D:`) could be opened from
  the tree, but `GetFinalPathNameByHandleW` with `VOLUME_NAME_DOS` was denied, so OpenCode's
  `realpath` of its workspace failed. The same probe on the system volume succeeded. A release keeps
  its task worktrees and runtime state under the user profile, on the system volume. A checkout on
  another volume sets `KEIKO_STATE_DIR` to a directory on the system volume. A user's own checkout
  on the system volume is granted as D21 describes.
- **Mount manager access.** [Measured on 2026-12-16](https://github.com/oscharko-dev/Keiko/actions/runs/49886828694): the lookup above also needs the execute entry for
  `ALL APPLICATION PACKAGES` that stock Windows 11 puts on the mount manager device. Hosted Windows
  Server 2022 and 2025 images lack it, and [others report](https://github.com/microsoft/mxc/issues/1464) Windows 11 machines without it. There the lookup is
  denied on the system volume too, and OpenCode stops before readiness with `EPERM` on `realpath`.
  Such a run settles as `runtime-path-lookup-denied`; the code names the refused lookup, not its cause.
  `scripts/restore-hosted-windows-container-access.ps1` restores that one entry on disposable hosted
  runners before each OpenCode qualification. Keiko changes no device entry on a person's machine;
  affected machines are tracked in
  [#4774](https://github.com/oscharko-dev/Keiko/issues/4774).
- **Work location.** Amended by D21 (2026-11-19): the operator's own checkout or folder is granted
  through the same worktree capability, except a drive root, the user profile itself and Keiko's
  own state, which are refused as `workspace-location-unsupported` (reason `protected-folder`). A
  protected location remains refused even when the supervisor is unavailable. The AppContainer
  volume restriction applies only after the verified supervisor starts and answers its probe.
  A different volume then returns `workspace-volume-unsupported` (reason `non-system-volume`)
  before the relay receives a launch packet. Both refusals return HTTP 409. If the supervisor
  is unavailable, the plain child may run in an admitted workspace on another drive. The volume
  alone never selects a plain launch. Readiness does not restrict `executionLocations` on Windows.

Inbound control (amended 2026-11-06, #4068; proposed 2026-11-07 by the #4068 assignee under the
scope transfer of 2026-10-24, pending repository-owner approval). The host drives OpenCode through the server the runtime opens
on `127.0.0.1` inside the tree. Windows drops that inbound loopback connection twice, silently: its
application isolation blocks loopback into any AppContainer, and Windows Firewall blocks inbound to
a package without a rule. The D18 exemption lifts only the outbound direction. The broker now admits
exactly this connection after the exemption and before its acknowledgement:

- **Capability.** The tree's profile and token carry `privateNetworkClientServer`, which Windows
  requires before an AppContainer may accept a connection. Keiko's per-tree connect filters still
  deny every destination but the attested gateway, so the capability widens no egress.
- **Isolation.** A soft permit at the explicit maximum weight inside the application-isolation
  sublayer, at `ALE_AUTH_RECV_ACCEPT_V4`, matches only this package, TCP, the loopback flag and the
  local address `127.0.0.1` (`gateway_inbound.c`). It stays soft, so a block in any other sublayer
  still wins. It lives in the broker's dynamic session and goes when that session closes.
- **Firewall.** A Windows Firewall rule admits inbound TCP from `127.0.0.1` to `127.0.0.1` for this
  package, its owner and the tree root's own program (`gateway_firewall.c`). NetSecurity is the
  documented interface that accepts a package principal, so the broker runs the system PowerShell
  with a fixed script, values passed only through the environment, output discarded and a 60 s
  bound. The rule is removed at teardown, and the broker removes every leftover Keiko tree rule at
  start.
- **Order and refusal.** The acknowledgement waits for both, up to 90 s. A failure refuses the run
  as `supervisor-gateway-admit`.

These are the same three admissions that passed the disposable-runner composition on 2026-10-29.
The port is not pinned: OpenCode chooses it inside the tree, and the per-run server password stays
its authentication.

User environment key (amended 2026-11-07, #4068; proposed 2026-11-07 by the #4068 assignee under the
scope transfer of 2026-10-24, pending repository-owner approval). An AppContainer root reads `HKCU\Environment` through the
key's own read entries for `ALL APPLICATION PACKAGES` and the `registryRead` capability, so a value
stored with `setx` was readable beside the launch environment allowlist. On Windows 11 a deny entry
for the tree's SID, a Less Privileged AppContainer and a medium no-read-up label each failed to
stop it. The supervisor therefore removes those read entries, and any for
`ALL RESTRICTED APPLICATION PACKAGES`, before the suspended root exists, and the last confined run
of the user to end puts them back (`native/runtime-supervisor/windows/gateway_environment.c`):

- **Holders.** A record under `HKCU\Software\Keiko\RuntimeSupervisor\EnvironmentGuard` names each
  live supervisor by process id and creation time, and the removed entries by access mask and
  flags. It never holds a value of the key. A per-user lock file under `%LOCALAPPDATA%\Keiko\RuntimeSupervisor`, held by byte-range lock and so shared by every logon session of the user and released when its holder dies, serializes every change (a `Local\` mutex would not span an RDP and a console session; a `Global\` mutex needs a privilege a standard user lacks). A holder
  whose process is gone is pruned by the next close or reopen, so a crashed run's closure ends with
  the next run.
- **Fail closed.** The record is durable before the key changes. A close that cannot record, edit
  or verify the key refuses the launch as `supervisor-environment-guard`. Only explicit read entries
  are edited: an inherited entry, a wider mask or an unreadable record refuses the close and leaves
  the key as it is. A restore puts back only read entries of those three principals; a record that
  names anything wider is refused, and the key stays closed.
- **Scope.** While any confined run lives, every AppContainer app of this user is denied the key,
  not only Keiko's tree. A process environment is built by its creator, not read from this key, so
  this affects only an app that reads the key directly. A restore that fails keeps the key closed;
  the supervisor writes a body-free line to its standard error, and the next run's close or reopen
  retries it. The reap protocol carries no refusal after the tree's proof, so that failure is not on
  the Activity Log.

D13 still holds: no D1–D10 denial is relaxed, and no endpoint beyond D11's attested gateway becomes
reachable. The installed Windows transport proof (`test-windows-gateway-scm.ps1 -VerifyTransport`)
is the qualification evidence for this decision. It passed on 2026-11-01 (head `9b851924a`, Windows Server 2025): the confined root connected to
the permitted gateway port and the hostile port stayed refused (10013), where the same probe had
timed out (10060) before the exemption.

### D19 — An administrator installs the Windows broker once; ordinary launches never elevate

Amended by D21 (2026-11-19): no launch uses this broker any more. `keiko start` no longer installs
or repairs it, readiness no longer reads its state, and the Workbench offers no Repair; the bullets
on automatic setup, visibility and Repair below describe the retired path. The explicit
`keiko gateway-service` command remains for an operator who administers the machine-wide service.

Issue #4068 needs the D18 broker on a customer machine. `keiko gateway-service
<status|install|repair|uninstall>` owns that lifecycle (proposed 2026-11-02, pending repository-owner approval):

- **Elevation.** Windows asks through UAC. Only the native supervisor runs elevated
  (`native/runtime-supervisor/windows/gateway_install.c`); Node and package scripts do not. The
  helper refuses unless its own bytes match the pin, so install accepts exactly what a launch would
  accept. Until releases carry a verified Authenticode signature, UAC names an unknown publisher.
- **Pins.** A release-qualified Windows package yields its attested helper's digest. A Windows dev
  checkout yields the digest of the runtime supervisor it built, as its dev-lane manifest records
  and discovery re-verifies against the source tree (amended 2026-11-06, #4068; proposed 2026-11-07
  by the #4068 assignee under the scope transfer of 2026-10-24, pending repository-owner approval). The checkout path needs the
  explicit `--dev-lane` flag, so an administrator installs a locally built broker only by choosing
  it. Its runs take the same broker, filters and loopback exemption as a release's. Their evidence
  stays `functional-not-platform-qualified`, so no checkout run counts as platform qualification. A
  release launch reads a broker with a checkout pin as stale, and `repair` replaces it. The Windows
  npm runtime package (`@oscharko-dev/keiko-coding-runtime-win32-x64`) carries its own supervisor
  and yields that supervisor's digest, which the server compiles in beside the package's other
  approved digests, so a package cannot vouch for itself (proposed 2026-11-09, pending repository-owner approval). Without
  `--dev-lane`, the command uses a release-qualified helper and, only where none exists, that
  package's supervisor; the outcome line names the `npm-runtime-package` lane. Its evidence stays
  `functional-not-platform-qualified`.
  The owner-authorized Windows repair of 2026-11-16 (#4404) additionally admits the independently
  pinned public Windows artifact set through this same broker. Discovery must match both
  native-helper digests and sizes, the current OpenCode executable tree, adapter, protocol schema,
  license and SBOM against `WINDOWS_PORTABLE_RUNTIME_APPROVAL` in the existing approvals owner.
  The published manifest was authenticated with Keiko's compiled portable-release key; its helper
  bytes were independently measured in the installed public package. A coherent manifest alone
  cannot confer this approval. Since 2026-11-17 the npm package carries the same Windows helper and
  supervisor bytes as the desktop package. A runner image update changed the release build's
  secure-read bytes for 1.5.4 without a source change, and that release refused every Windows
  Coding run; the release build (`scripts/stage-portable-runtime.mjs`) now stops when a built
  Windows helper differs from this approval, so the pin and the shipped bytes cannot drift apart
  unnoticed (#4068, 2026-11-20). The CLI outcome records
  `portable-evaluation`; `platformAssurance` remains `evaluation-unqualified` and readiness remains
  `functional-not-platform-qualified`. Unapproved artifacts, signed-install downgrade attempts,
  changed bytes and unsupported install volumes retain their refusals. No platform qualification,
  unattended elevation, unsigned service update or second broker path is introduced.
- **Placement.** The image goes to `%ProgramFiles%\KeikoRuntimeGateway`, which is owned by
  Administrators and closed to inherited or user write access. The copy is verified again there,
  before the running service is stopped, so a failed copy leaves the old broker serving.
- **Start.** The service is `SERVICE_AUTO_START` with delayed start, depends on BFE and runs as
  LocalSystem with its default service permissions. It restarts after every failed stop (three
  restart actions, the last repeating, reset after an hour), because a standard user cannot start it,
  a launch must not prompt, and a squatted pipe or a repeated crash must never leave it permanently
  stopped (#4242). The client opens the broker pipe at identification level only and waits a bounded
  time while the single instance serves another tree; the SCM check of the server PID follows, so a
  squatted pipe learns the caller's identity and can never act as the caller.
- **Updates.** A helper that changes between releases leaves the installed digest stale, and the
  launch refuses until the service is repaired, at one UAC prompt per change. The repair is part of
  installing and updating Keiko (one-step Windows setup, 2026-11-17): every healthy `keiko start`
  on Windows — the first launch of a desktop install, the relaunch that completes an in-app update,
  a manual-ZIP upgrade, and `keiko start`/`keiko restart` of an npm install — reads the broker state
  and, when it is not ready, runs the same idempotent `--gateway-service-install <pin>` with the
  release or npm helper (`gateway-service-setup.ts`). It runs only after the UI answered healthy,
  so a pending approval never delays the start or an update's restart proof, and it never changes
  the start's exit code. Keiko asks at most once per helper pin: the pin of the last automatic
  attempt is recorded in `<stateDir>/gateway-service-setup.json`, so a declined approval is not
  repeated at every launch, and a new Keiko version asks once again. The dev lane keeps its
  explicit `--dev-lane` command; an operator who installs the service through MDM sets
  `KEIKO_GATEWAY_SERVICE_SETUP=manual`. An installation managed outside the app (a launcher that
  declares `KEIKO_PORTABLE_MANAGEMENT` other than `user-local`, which the standalone folder package
  of ADR-0121 D9 does) never sets up the service: the step records `managed-outside` and asks
  nothing, and its `keiko uninstall` leaves an installed broker in place, because that broker
  belongs to the administrator who installed it. An administrator's explicit
  `keiko gateway-service install` still installs it there. This is not unattended elevation: Windows asks the human
  through UAC, and only the digest-checked native helper runs elevated. There is still no silent
  self-update of the service: that would need a verified signature chain the Windows releases do
  not have yet.
- **Removal.** Uninstall refuses while a durable deny guard remains, because such a guard may still
  protect a live tree and removing it could widen that tree's access. Clearing a guard whose tree
  is known to be gone remains the open recovery work D18 names, so uninstall stays refused until
  that exists.

- **Visibility.** A Windows runtime with a pin reports the broker state on each readiness read,
  because the broker starts delayed after boot and can be installed while Keiko runs. A broker that
  is not ready makes the runtime unavailable with a closed `gateway-service-*` reason, and the
  Workbench offers one Repair action for an absent, stopped, stale or unreadable broker instead of a
  terminal command. Repair (`POST /api/coding-workbench/runtime/gateway-service/repair`, behind
  the paired app session) runs the same native install through a verified private copy of the
  helper, answers a closed outcome (`ready`, `declined`, `failed`, `unavailable`, `busy`; one prompt
  at a time) and re-reads the state. An installation managed outside the app offers no Repair and
  answers `gateway-service-managed-outside` for any broker state that is not ready, because Keiko
  installs no system service there; a broker an administrator installed is still used. The launch
  stays fail-closed regardless of the last reading.
  The service registration and installed binary identify a machine-wide service. Without a binding
  to one Keiko installation, `keiko uninstall` reports that any installed service stays in place.
  An operator who owns the service can use
  `keiko gateway-service uninstall` before removing the app. That command describes the bounded
  wait and how to decline Windows approval.
- **Standard users.** Status and launch read the running broker's image path from the service
  configuration. The default service DACL lets an interactive user read it, while the LocalSystem
  process itself denies that user `PROCESS_QUERY_LIMITED_INFORMATION`. On 2026-11-06 (#4068) a
  standard user's status read of a running, correctly pinned broker reported `state-unknown` with
  `ERROR_ACCESS_DENIED`, and the launch path used the same lookup. The hosted runner had run every
  proof elevated, so it could not see this. Only the
  exact command line install writes is accepted. A configuration that names another image than the
  one running still fails closed at the pipe's image-identity authentication. The launch's own pipe
  authentication had the same defect: it opened the broker process, which a standard user cannot do,
  so every confined launch was refused as a protocol error. The supervisor now accepts the pipe only
  when its server process id is the one the service manager reports for the running service, and
  checks that again before it confirms the tree.

Every action records body-free lifecycle evidence as `cli.gateway-service.*`, with its closed `lane`
(`release-qualified`, `portable-evaluation`, `dev-checkout` or `npm-runtime-package`), and a change
of broker state records `coding-runtime.windows-gateway-service`, including the helper digest,
runtime origin and honest evidence class when composed by the runtime owner. The automatic setup
after a start records `cli.gateway-service.setup` with its closed `outcome` (`ready`, `installed`,
`declined`, `failed`, `deferred`, `no-helper`, `disabled`, `record-unavailable`), the prior state and
the lane; the Workbench's Repair records `coding-runtime.windows-gateway-service.repair` under the
request correlation with its outcome, exit class and helper digest. The lifecycle is
qualified on the disposable runner by `test-windows-gateway-scm.ps1`, which installs through the
product path instead of `New-Service`.

## Addendum — Windows governed verification without a container runtime (2026-11-03, amended 2026-11-25)

### D20 — A Windows execution-root boundary for repository verification

Proposed on 2026-11-03 by the #4068 assignee as "no Windows-native boundary". The repository owner
approved the native boundary instead at Gate G1 of #4493 on 2026-11-25 ("Go, Kind 5 starten"), and
the Workbench exception below was added for #4931. On Windows the verifier selects the
execution-root boundary (D9) in this order:

1. a container runtime, Docker before Podman. If Podman is selected for a Windows Workbench
   check, the existing engine detector first checks the machine. Only a confirmed stopped
   daemon permits reselection. A policy denial or inconclusive probe does not.
2. without one, the pinned runtime supervisor's step backend (`windows-appcontainer`, D21);
3. without a usable supervisor, only a live Windows Coding Workbench may use an approved
   host step, without a question (D21, 1.28). The editor, workflow checks and other callers retain the strict refusal.

The Workbench probes a verified private copy before executing the plan. A missing or
policy-refused optional image requires a verified runtime discovery. A bad pin never permits
a host step. The live authority, mode, approval, script trust and script digest still apply,
including after waiting for a command slot. Project commands run on a private copy with a
temporary home. The person's file permissions and network policy apply. The report records
inherited network access without OS enforcement. Keiko records the decision in
`editor.verification.workspace` and the reason in `runtime.process-guard.unavailable`.

A native Windows run (#3897) can also start without the supervisor when the composition reports, for
that project, that the person chose the conditions of OpenCode alone. The run reads that answer at
its start and records it as `chosen-standalone`. Until a composition supplies the choice, and
whenever it reports none, the run uses the supervisor.

A targeted test under enforced isolation keeps its synthesized invocation. On the Windows
Workbench host, every mode including Full access requires a current human grant for package
scripts. The grant can cover the root, an unchanged managed worktree through its repository,
or a managed worktree directly. The run's own manifest admission and autonomous envelope
cannot supply that grant. The initial host choice and a switch after a proven supervisor
non-start use the same check. Waiting for approval uses that same rule. A revocation while
the command waits for a slot prevents launch.

A governed dependency installation uses the dedicated host npm path with install scripts
disabled and registry access through the relay. The installer remains independent of the step
supervisor. Host checks use dependencies for the host, and package managers run offline.
A successful probe does not guarantee that the next verified copy will still be available.
If the supervisor cannot start the dependency target probe and reports a proven non-start,
the Workbench can select the host before installation. It rechecks host admission and the
project's install rules, then uses the same host target and receipt as an initial host
selection. Invalid metadata and other probe failures still stop the installation.
Host selection requires proof that the supervisor itself could not start. An ambiguous
probe, missing reply or any refusal from a running supervisor keeps the check isolated.
The Activity Log records the refusal code and launch phase as a warning.

One Workbench step can request fewer grants inside the same isolation boundary. The pinned
helper reports code 8 before preparing a command if it cannot apply directory access.
It revokes partial grants before replying and reports a revocation error on standard error.
Only a complete first and only refusal with code 8, clean end of all streams, no output or
diagnostics, exit code 1 and confirmed drive removal permit another preparation. The step
must have requested optional toolchain access. It can omit only separate grants associated
with `JAVA_HOME`, `MAVEN_HOME` and `M2_HOME`. Keiko compares all mandatory grant paths again
before mapping them. It keeps the same project, runtime, Maven repository and protections.
A second refusal ends the step. The tool result names the omitted variables and preserves
the second outcome. The log records how many folders were omitted without paths.

After 1.8.0, extend the helper receipt to identify the refused folder by grant index.
The current protocol does not identify it. No diagnostic attributes the refusal to
a particular folder. A new helper will require its own qualification.

The Workbench keeps the original private workspace, the remaining time on the step's
deadline and all prior results. It checks live authority and approved scripts again. Neither
the dependency installation nor an earlier step runs again.
Once START is authorized a missing launch acknowledgement leaves an uncertain result. Keiko
never repeats that command or converts it to a successful verification. An available enforcing
container takes precedence as above. The next execution resolves available backends again.

- **Evidence stays separate.** A container run qualifies the container-backed path, and a step-mode
  run qualifies the native one. Neither certifies the other. The native proof in
  `windows-verification-loop.real.test.ts` covers the lower-level shell and the explicit
  Workbench host path separately. Neither qualifies a packed Workbench run.
- **Refusal stays truthful.** A run without an eligible execution path reports no pass. The orchestrator's aggregate `failed` remains a failed
  gate, while the model and tool card use the existing not-run/denied outcome when no check reached
  an executed failure. Real step failures, timeouts, resource ceilings and failed dependency
  bootstrap remain distinct failures. The Workbench summary may carry an optional `deniedCount`
  subset of its canonical non-passing `failedCount`, so blocked checks do not appear as checks that
  ran unsuccessfully. Historical summaries without that subset retain their original facts. The
  existing `coding-runtime.verification` not-run Activity Log evidence records the closed denial
  reason; neither presentation nor counts grant verification authority.
- **The step's environment (#4492).** The server starts the step supervisor with an empty
  environment, as every native helper starts. The step's own environment, with its ephemeral home,
  travels in the launch frame only: Windows expands the per-user LocalAppData folder, where the
  supervisor's environment-guard lock lives, through the process's `USERPROFILE`, and the step's
  home there refused every step. A refusal is recorded as `editor.verification.windows-step-refused`
  (`phase`, `refusalCode`) on the step's correlation. A drive-absolute `PATH` entry that no granted
  folder names lexically, such as Scoop's `current` junction, is named through its real folder's
  drive letter; the grants do not change, and relative entries and shares are never resolved.
- **Scope.** This decides repository verification and, since #4878, the governed check commands
  below. It does not decide the Windows tool profile or the runtime confinement of D11 and D18, and
  D13 still holds.
- **Governed commands and workflow checks (#4878, 2026-12-18).** On Windows without a container runtime the verifier already ran its
  steps in the D21 step backend, but the governed command runner (a Coding run's package-script
  command) and the workflow verify stages never received the step supervisor and were refused.
  keiko-server `withGovernedWindowsStep` (verificationExecution.ts) is now the one Windows step
  scope: the verifier's probe, supervisor, private step Node.js, private step copy and
  per-workspace exclusivity. The command runner runs its task in that copy and, at every spawn,
  requires the copy's manifest to be the bytes the real root's script trust stands on; the workflow
  verify stages receive the scope as the `verificationStepScope` port of keiko-workflows. A host
  whose probe selects a served container runtime, or no backend at all, is unchanged. `keiko verify`
  (the CLI on the person's own folder) runs its plan in the workflow stage's scope on Windows
  (#4842), so where a backend serves, its checks now run without network access. With neither a container runtime nor a usable supervisor its steps are denied with the D9/D20 reason: it reads
  "not verified", names the supervisor and the Coding Workbench as the ways that work, records
  `cli.verify.not-verified` and exits 3, so a refusal is never read as a pass or a failed check. It
  never gets the Workbench's host step. Where no container runtime serves, the editor's assured
  pre-filter still has no supervisor:
  its steps are denied and the run reads "not verified", never passed, skipped or failed (#4885). The `windows-governed-checks` lane proves the verifier and the command on a hosted
  Windows runner whose Docker is stopped and taken off PATH, and fails on any skipped test.
  A check task's file changes stay in the private copy and are not kept, as for every governed
  check; the task's result says so (`ranInPrivateCopy`). The Commands window that showed it beside
  the exit code is retired and no surface starts such a task today; one that does must show it, so
  that a green build never suggests an output that is not there (#4885). A `run` task (a server, a
  watcher, a generator) keeps its closed refusal, because it would lose its effects and hold the
  workspace's check scope for its whole life. Every other command on
  Windows is asked for its backend once the workspace's other checks are done; it holds the
  workspace while it runs only on the step backend.
- **Open.** The container-backed loop from a Windows checkout, with dependencies installed for the
  container's target, is not yet qualified (#4068 W8).

## Addendum — Windows runs are confined without a service or elevation (2026-11-19)

### D21 — The runtime supervisor relays the confined tree's loopback traffic through named pipes

Owner order of 2026-11-19 (#4068): the Coding Workbench runs on Windows as it does on macOS, for a
standard user without administrator rights, in the npm, npm-folder and standalone forms, and the
confinement stays. The D18/D19 broker could not meet that order: its installation, its repair after
every helper change and its loopback exemption each need an administrator.

**Local MCP servers (decision of 2026-12-25, #3897).** On Windows Keiko starts a local MCP server
from Settings itself, with the person's rights and in the lifetime scope ADR-0181 describes, not in
a run's AppContainer. A native run in the sandbox reaches such a server only through Keiko's
run-bound MCP relay, as the mapped profile already does, with the same approvals and grants:
the person chooses the servers for each task, a Plan turn only reads, and server resources stay closed.
Reason: the person chose the program in Settings, a run cannot configure another one, and each tool
call passes the run's policy; leaving these servers out would take tools away that Windows runs have
today. The sandbox therefore does not bound what such a program does. Settings
says so in one line above the server list, and `coding-runtime.native-mcp-local.outside-sandbox`
records the count at the start of the run. A local server without a bound relay stays out of every
Windows run, and a sandboxed run on any other platform leaves every local server out. macOS runs have
no such isolation mode, so nothing changes there.

For the configured local server, keep the Windows Job Object whenever the verified helper
works. The Workbench's decision to skip its own probe (1.28) concerns task commands. A local
MCP connection has its own lifetime, often across tasks. When Windows refuses creation of the
verified helper or its capability check gets no usable reply, the host owns the stdio worker
directly and applies the process identity and cleanup checks of 1.26 (ADR-0181). This choice
changes neither the relay nor which servers and tools a task may use.

**Runtime selection (#4931).** The following relay guarantees apply to the guarded path.
The Workbench verifies the sidecar, approval and declared native pins before deciding whether
Windows can use its optional supervisor. On Windows x64, a missing or policy-refused supervisor
leaves no executable binding for that image. If the private copy cannot be created or started
for the same reasons, the Workbench selects the same governed plain-child path without a question
(1.28; from 1.25 to 1.27 only the person's yes did). This includes
a prerequisite volume or owner inspection whose PowerShell host never identified itself with
Keiko's start marker (ADR-0182 D7). The runtime and Workbench checks share this rule. Neither may
execute the unverified copy. A refusal, a malformed answer or a timeout after that marker still
stops preparation. Missing metadata,
a linked or changed executable and unrelated I/O errors remain refusals. A complete copy at
the same approved version takes precedence. Publication and gateway-service discovery keep
their independent requirements.
An operating-system refusal can arrive at the probe or the actual process creation, by throw
or asynchronous error. Before a fallback launch the server rechecks admission and the same
gateway and workspace binding. The plain child uses the host network policy and governed tools.
The runtime records the actual process protection in the run ledger as soon as it owns the
tree. A failed handshake or an interrupted start retains the notice on the recovered run.
A Start refused before launch adds no notice.
Proof of tree cleanup requires the spawned root's exit, a readable final table, absence of the root
identity and absence of known descendants, including descendants first observed in that table.
The stop of a live run also checks for processes created no earlier than the root whose parent is
gone or whose parent's PID belongs to a younger process. Two complete process tables can rule out
such a process while its PID and creation time still match. Both tables must show the exact identities
in a chain to a process that predates the root or was already established as foreign. Every parent must
predate its child, and no known or possible run descendant can become a foreign anchor. This evidence
lasts only while the same process identity remains visible. An unlinked process of unknown ancestry is
never signalled. Keiko issues the `root-exited` receipt and records `unlinked-process` in the Activity
Log, so the person can continue working or pairing a browser without a complete cleanup receipt.
A tree-wide stop requires a fresh matching root identity. Otherwise Keiko can stop only the
root through the original child handle and sweep independently identified descendants.
Force shares a pending root observation or samples once more before the handle stop while
tree termination is pending. A stalled poll cannot delay the handle stop. The extra observation
has one second inside the existing stop window. Later signals still require fresh identities.
A branch first seen in or after the table where its parent disappears is ambiguous. Keiko withholds signals
to that branch and cannot confirm cleanup while it remains visible. A snapshot cannot make
identity verification and signalling atomic.

For Windows, macOS and Linux launch helpers the normal receipt requires one launch followed
by one final reap with no live processes, a clean end of the control stream and a successful
supervisor exit. A successful supervisor exit confirms receipt delivery. The first word
of the receipt gives the actual runtime exit code, including on macOS and Linux where it
must fit in eight bits. The Windows-specific observer remains separate. The reconciliation
command has its own protocol. Malformed or repeated
records cannot prove cleanup. A pre-launch refusal must stand alone, with a clean end of
the control stream and the supervisor's refusal exit code 1. This also applies to the macOS
monitor refusal before a Seatbelt launch.

Keiko samples the Windows supervisor's family at creation and at the existing descendant
polling interval while it lives. These samples share a reader. On supervisor exit Keiko waits
for the in-flight sample and closes its reader. An independent process list must wait for this
close. Its existing shutdown budget starts when observation begins, after the verifier check. Only supervisor exit and clean control EOF without a receipt
allow an independent check. Only a complete LAUNCHED binds the job name for the verifier,
whose command can terminate that job. A fresh process table is permitted if the verifier
cannot start, exits with an empty drained control stream, or reaches its deadline before or
after dispatch without reply bytes or control damage. Before LAUNCHED the same
table check is the only permitted operation. A partial or malformed receipt, a refusal
packet or a live supervisor cannot authorize this path. A timeout before verifier dispatch leaves the original
check available on explicit recovery. A timeout after dispatch does not permit another dispatch.

A table check never sends signals. It excludes the supervisor identity (or its PID
when the creation time is unknown), every remaining candidate child, the known identities
and links to possible parents even after PID reuse. A child older than the earliest
possible parent cannot belong to it. Equal times remain ambiguous. A launch with the live server-owned
supervisor and at least one observed child permits an observed-family receipt. Otherwise the
weaker `root-exited` receipt records only the supervisor's exit. Neither observation supplies a
runtime exit code. An unreadable final list or a surviving candidate requires recovery.
Explicit recovery can request a fresh list within the existing shutdown budget.

The fallback uses a separate Windows PowerShell process for each runtime tree. Starting it for
every snapshot can consume the shutdown budget before the final query runs. Each request sends
the same server-owned token to a fixed Windows PowerShell 5.1 program through the private
`$input` pipeline. No workspace,
model or user data enters the command. The host increments its sequence, obtains a fresh table
with `Microsoft.PowerShell.Management\Get-WmiObject` and emits one plain text frame.
The program disables module auto-loading before it imports the management module by its
fixed path below `$PSHOME`. It uses ordinary pipeline output without .NET method calls.
Keiko validates the WMI calendar and UTC offset and converts each creation
time to decimal FILETIME ticks, preserving microsecond precision. It checks sequence, count
and process identities and requires a complete final response and a clean reader exit.
A failed reader belongs to the server, outside the runtime's descendant tree. No replacement
or positive cleanup receipt is possible until the reader closes. A refused launch without a
process ID creates no such obligation.

When Windows cannot provide any process list, the server can observe only the plain child's exit.
The reader must be absent, fail at creation without receiving a process ID, report an
explicit `AccessDenied` from the WMI query, or never identify itself: it ended without one of the
fixed program's own replies, as where application control starts a message program in its place, or
Keiko started none because Windows PowerShell has not answered it yet (ADR-0182 D7). Silence until
the deadline alone decides nothing. Host resource exhaustion at reader creation is
inconclusive. The next scheduled poll or Stop can request a fresh list. A later policy refusal
alone cannot turn that earlier failure into proof of a root-only exit. An error code alone cannot
establish that a process was created or identify a policy decision. A WMI denial requires a matching sequence,
drained pipes and the reader's
designated exit code within the original deadline. When the first reader is conclusively refused,
the same plain run keeps that decision through Stop. It never respawns a refused reader on a
poll or spends the shutdown budget asking the same question. A new run checks again, except where
ADR-0182 D7 starts no further PowerShell.

A plain child may also exit before the first list identifies it. Its confirmed exit can settle
the run when every snapshot, including the final one confirmed by a clean reader exit, excludes both
the root PID and any process naming it as parent. A late PID, a possible child or an unreadable
snapshot rules out this early-exit path even after a later clean list.

The `root-exited` receipt binds each root-only observation to the exact revoked run and tree.
Stream drain, disposal and authority revocation must still complete before release. This result
never proves descendant absence. Unobserved children may survive. A missing root exit or a known
descendant excludes these paths. The graceful and forced shutdown deadlines are unchanged.
Process snapshots cannot establish membership through an intermediate parent that was never
observed. Without the supervisor, a stop therefore does not reach a process whose parent ended
between two lists, while the runtime's own background jobs end with it. The cleanup receipt describes the observed process tree. D20 governs checks separately.

**After an interrupted plain run (#4931).** The private run ledger records the child PID at
spawn and binds its creation time on the first direct-child observation, with boot time when
available. Neither identifier is public. At startup Keiko closes the run and checks its
process beside later work (#4966). An absent root or a changed boot time completes this check. Only an exact PID and creation
time match on an unambiguous tree permits an immediate `taskkill /T /F`. A fresh list checks
the observed family afterwards. A missing identity, refused query, mismatch or uncertain
stop leaves a note at that run that files may still change. The note offers a new worktree and
holds nothing. New browser pairings alone wait for this check, for at most 60 seconds (ADR-0141 D2).
Every later start checks again until the end is proven.

Keiko saves a pending check before querying Windows. If saving the result fails, the
bootstrap actor retries the same result once and retains it for later status reads in
any Workbench window. These retries never repeat the query or tree stop. A check without a
saved result keeps the note.

**Follow-up after 1.8.0.** Windows can reuse the PID between the last observation and
`taskkill`. The two operations are not atomic. A later change must bind the stop itself to
the verified process object, for example by checking creation time on a retained process
handle and establishing tree membership for descendants. Verify that design as a standard
user under application control before relying on it.

Decision (`native/runtime-supervisor/windows/gateway_relay.c`, `--relay-supervised`):

- **No network capability.** The pinned supervisor creates a per-run AppContainer profile
  (`Keiko.Relay.<owner>-<16 hex>`, below) that holds no network capability at all, so Windows itself refuses every
  connection out of the tree, loopback included. A standard user can create such a profile; no
  service, filter, firewall rule or loopback exemption is installed, and nothing elevates.
- **The only way out.** For every attested loopback port of the launch (the gateway, the governed
  tool facade, the MCP relay), the unconfined supervisor creates one named pipe per route. Its DACL
  names only the tree's SID beside the owner and SYSTEM, and a connected instance is accepted only
  from a process of this run's container. Each accepted instance is bridged to `127.0.0.1:<port>`
  on the host. Inside the container the supervisor's own image runs as the tree root
  (`--container-relay`), listens on container-local loopback ports, rewrites the runtime
  environment's `127.0.0.1:<port>` values to them and bridges each connection to its pipe. No other
  destination is reachable, which is what D11 requires of the gateway confinement.
- **Inbound control.** The host's connection to the runtime's own server takes one inbound route:
  the supervisor listens on a host loopback port, rewrites the runtime's listening line to it and
  opens an instance to the runtime's port inside the container.
- **Host admission.** A relayed request reaches the server with the container-side port in its
  `Host` header. The server's DNS-rebinding guard admits that only for the runtime routes (the
  gateway completions, tool, repository relay and MCP relay routes) with a loopback host name and
  no `Origin`. The MCP relay accepts its dedicated capability header on the canonical relay path;
  the model gateway and tool facade authenticate a bearer capability, and the repository relay
  also accepts Basic credentials from Maven. Other routes and browser requests keep the
  exact-port rule.
- **Filesystem grants.** D18's KGG1 grants, sweep and per-user lock are unchanged. The worktree
  capability now also admits the operator's own checkout or folder on the system volume, except a
  drive root, the user profile itself, Keiko's state directory and any folder inside that state,
  or a folder that contains it (`workspace-location-unsupported`, reason `protected-folder`). A
  read grant on a directory that `ALL APPLICATION PACKAGES` can already read, with an entry for the
  directory, an inheritable one for its content and no deny entry for that group, writes nothing:
  a runtime an administrator installed under `Program Files` cannot take a user's entry and does
  not need one. Write grants always take the tree's own entry.
- **Program search path.** Before encoding a relayed launch, Keiko keeps absolute, resolved
  `PATH` entries covered by the launch's filesystem grants or an existing `ALL APPLICATION
  PACKAGES` read-and-execute ACL for the directory and its contents. The inbox PowerShell probe
  reads this ACL in either language mode. Windows still decides file access and executable
  admission when a child opens or starts a program. This prevents a per-user installation outside
  those grants from raising an access error during OpenCode's executable search. The launch
  records the omitted entry count through `runtime.confinement.spawned`.
- **Evidence.** The supervisor pin, its size and its source-tree digest are built by the
  `relay-confinement` job of `windows-gateway-confinement.yml` (MSVC, `/Brepro`) and shared by the
  npm runtime package and the portable payload. That job also runs the relay rules
  (`gateway_relay.test.c`), the grant rules (`gateway_grants.test.c`) and an end-to-end proof
  (`scripts/testing/test-windows-relay-confinement.mjs`): the tree reaches the attested port
  through its pipe and is refused the host gateway port directly and the internet.
- **Step mode (#4496, Gate G1 of #4493, owner approval of 2026-11-25).** The same supervisor runs
  one governed verification step with `--step-supervised-v2`. keiko-tools frames it a KRP1 launch and
  KGG1 grants on descriptor 3 and reads KRS1 answers on descriptor 4. The supervisor creates a
  per-run profile (`Keiko.Step.<owner>-<16 hex>`) without a network capability, so the step reaches neither
  the internet nor the host's loopback nor another process's pipe, and runs it as the root of a
  kill-on-close Job Object; a cancelled step is ended by KRC1, never by a separate tree kill.
  The supervisor reports the prepared, suspended root on descriptor 4. The host can admit it with a
  KRC1 start while the step's authority and deadline are live. The supervisor allows 15 seconds for
  this response and checks for pending terminal control immediately before resuming the root. A
  terminal control, a missing start, or an unusable channel refuses admission. The supervisor reaps
  the suspended root and proceeds through its ordinary grant and profile cleanup. The step mode
  argument identifies this admission protocol. A mismatched host and supervisor reject the mode
  before creating a process.
  - **Approved differences (owner, 2026-11-27).** A Windows step differs from the container step
    of macOS and Linux in five rules, each described below: the toolchain is the person's own on
    the host, a toolchain folder one level below a drive is grantable, the step runs the shipped
    patched Node.js, a Maven project runs `mvn -B -o test` offline in the tree, and grant roots are
    named through `subst` drive letters. The owner approved all five for Milestone 1 of #4491 and
    accepted the ARM64 guest results; the x64 repeat and the live container path on Windows stay
    mandatory in #4561. The rule-by-rule comparison is in
    `docs/qa/opencode-windows-qualification.md` ("Rules that differ from macOS and Linux").
  - **The step ends with its root.** Once the root process has exited, the supervisor terminates
    whatever is left in the job (a detached child, a watcher) and reports the root's own exit code
    once the job holds no process, as macOS stops the whole scope when its root is reaped. Before
    #4496 the supervisor waited for the job to empty, so a test command that left a daemon behind
    held the step until its timeout (measured 2026-11-26, Windows 11 ARM64 guest, standard user:
    the canary in `scripts/testing/test-windows-step-confinement.mjs` received no REAPED answer).
    That canary is a guest proof, run as the standard user on the interactive desktop: a hosted
    Windows Server 2025 x64 runner refuses every process a step starts with `EPERM`, so it is no
    lane for it (#4561).
    The supervisor ships inside the coding-runtime package, so the rule reaches an installation
    with runtime 1.1.9; the published 1.1.8 still waits for the job to empty.
  - **Grants.** The execution root is the run's private copy of the workspace (below), granted for
    modification. The toolchain folder of the step's executable (a `bin` folder's parent) and the
    installed Maven launcher's extra Java and Maven homes are granted for reading. Other steps
    such as npm checks never request those extra homes. At most eight grants apply and no grant
    may hold the whole user profile. A toolchain root that is, holds or sits inside the
    profile's `.m2` (bar its `repository` folder, which a Maven launcher is given explicitly) is
    never granted, and neither is a toolchain folder that directly holds a credential-named entry
    or cannot be listed. A drive root (`D:\`) is never granted, and no toolchain root may hold or sit
    inside one of the profile's credential stores: the locations the macOS profile denies under the
    home (`NATIVE_HOME_DENIED_LOCATIONS`) plus `AppData\Roaming\Microsoft\Credentials`,
    `AppData\Local\Microsoft\Credentials`, `AppData\Roaming\Microsoft\Protect`,
    `AppData\Roaming\Microsoft\Crypto` and `AppData\Roaming\GitHub CLI`; a `bin` folder beside a
    store (`.cargo\bin`) stays grantable, as on macOS. Windows keeps a folder one level below a
    drive (`C:\apache-maven-3.9.9`) grantable, unlike macOS's two-level rule, because that is where
    Windows installs extract a JDK or Maven and no shared prefix sits there. The server admits every toolchain folder by its real drive path (long
    names for 8.3 ones, links and junctions resolved), against the profile's real path, so a short
    name, a junction or a relocated `.m2` (compared where it is named and where it really lies)
    cannot hide an overlap; a folder whose real path cannot be resolved is no folder. The named
    homes are judged once per resolution and once per real folder (refusals are counted on the
    supervisor line by reason, `readRootRefusedDriveRootCount`, `readRootRefusedM2Count`,
    `readRootRefusedCredentialCount`, `readRootRefusedUnlistableCount`); before each step the selected
    homes are admitted again, so a credential-named entry added to one later refuses the step, and so
    is the executable's own folder, unless it lies in the execution root. A folder that is no drive path
    (UNC, `\\?\`) is left out when a named home names it and refused when it is a step's own
    toolchain folder, and every step is refused on a host whose profile folder is unknown
    (`profileKnown`). A folder inside the execution root or inside another grant adds no grant.
    Maven's own global settings in `MAVEN_HOME\conf` stay readable because Maven needs them. The
    step's `TEMP`, `TMP` and npm cache stay inside the execution root. An execution root whose real
    path cannot be resolved refuses the step.
  - **Drive letters (step mode only; a Coding run's tree is unchanged).** No capability Windows
    grants an ordinary AppContainer lists `C:\` or `C:\Users` (measured 2026-11-25, ARM64 VM,
    standard user: `CreateProcessW` refuses a token that carries `isolatedWin32-volumeRootMinimal`
    or `isolatedWin32-profilesRootMinimal` with `ERROR_INVALID_PARAMETER`, also with the
    all-application-packages opt-out), and Node.js's `realpath` and Java's `toRealPath` (Maven's
    start, `javac --release`) walk every parent of a path. Before the supervisor starts, the server
    therefore gives each granted directory a `subst` drive letter in the user's logon session
    (`subst.exe` from System32, letters from `Z:` down, a refused letter skipped), and
    keiko-tools names the image, the working directory, the arguments and every variable through
    those letters. The grants keep the real paths, where the access entries live. For a `.cmd`
    or `.bat` launcher, Keiko checks the original path and arguments and identifies npm shims
    before mapping. It substitutes the granted roots in the launcher path and each raw argument
    before assembling the escaped command line. The verified System32 `cmd.exe` keeps its
    original path even when a grant overlaps it. Spaces and apostrophes inside a raw argument
    can continue a folder name. Commas and semicolons separate paths only before a drive-absolute
    entry or, for commas, inside Maven's `-Dmaven.repo.local.tail` list.
    Each `PATH` entry is mapped only if the entire directory belongs to a grant.
    A shim still receives the escaping its second parse requires. Spaces, brackets, ampersands and
    carets in the real folder cannot hide the grant from the mapping. A directory at the end of an argument
    such as Maven's `-Dmaven.repo.local.tail` is named through its letter too (#4492). The walk
    starts at the granted directory itself. The letters are removed when the step ends. A step
    without free letters is refused as isolation unavailable, and
    `editor.verification.windows-step-drives` records the counts. Measured the same day: Node.js
    `require` and `realpath`, `npm -v`, `java -version`, `javac --release 21` and an offline
    `mvn verify` run in the tree; the same build through the real paths fails. A letter of a
    server that ended without its cleanup stays until the user signs out and names only a folder
    the user may read anyway.
  - **Credential-named files.** An access entry cannot keep a credential-named file away from a
    tree that may modify the workspace (#4493 finding 5). The steps of one run therefore share a
    private copy of the workspace, made after the dependency bootstrap, that leaves out every entry
    whose name the shared credential list (`CREDENTIAL_PATH_DENY_PATTERNS`) matches and every link;
    the run removes it when it ends. The copy is shared with the assured pre-filter
    (`linkFreeCopy.ts`), and `editor.verification.windows-step-copy` records its counts and its
    duration. It is made on Node's thread pool, a bounded number of entries at a time, so the server
    keeps answering, and cancelling the run ends it and removes what was made (#4842). Each command
    still gets a copy of its own: one kept for the next command would carry what this one wrote into
    `node_modules` or the build tools. An entry that vanishes while the copy is made is left out and
    counted.
  - **Closed refusals.** A grant the user may not write (a toolchain an administrator installed
    outside `Program Files`, or one whose installer replaced the access list it would inherit
    there; for npm see "npm the step cannot read" below), a protected environment and a step without free drive letters refuse
    the step with a closed reason. Windows PowerShell 5.1 and
    PowerShell 7 fail inside the tree on registry access, and a stock Node.js child that opens pipes
    hangs until a Node.js release ships libuv 1.53 (#4493); the first is a recorded limitation, not
    a silent failure, and the second is answered by the confined step Node.js below.
  - **Supervisor.** The server verifies the runtime's supervisor against the same pin that admits a
    Windows Coding run and hands each step a private copy written from those bytes;
    `editor.verification.windows-step-supervisor` records whether it is available and whether a
    Maven step may read the person's repository (never its path).
    A verification step's wall-time limit covers asynchronous custody, any wait for a slot, and
    execution. The supervisor's valid in-budget proof of an empty job settles the step's exit code.
    The host retains its reservation and copy until the supervisor closes. After the proof the
    supervisor has 30 seconds for cleanup before termination and its existing grace period.
    `command.terminated` records an observable cleanup failure as `supervisor-cleanup`.
  Keiko starts the Windows start checks of the supervisor and the workspace reader when it starts
  to listen, and again on a Workbench open. A check also runs on first use; the supervisor's also
  before a start that has no good answer from the last one, unless the person has already allowed
  runs (1.25 of 2026-12-24). It sends no project
  input. A slow start is no refusal: no caller receives a verdict, and no run goes
  on without its guard, until the program has answered or has stayed silent for 60 seconds. A
  program silent that long is treated like the message program application control puts in its
  place: a Workbench check goes on without the sandbox (1.28), and later callers are told at once. Asked again after a refusal, it gets 5 seconds
  before that refusal answers. Keiko keeps watching that one program and accepts a
  late reply for later runs after rechecking the installed file. The time each verdict took is
  recorded (`runtime.windows-start-check.completed`). A project check waits for the same verdict:
  no execution path starts before it, and a supervisor silent for 60 seconds takes the check to the
  governed host route without a question (1.28). A late reply brings the next check back
  into its boundary. A check outside the Workbench's host route
  (`keiko verify`, the editor, workflow stages, governed commands) asks the same start check before
  it frames a step: a supervisor that could not be started, did not identify itself or stayed silent
  for those 60 seconds refuses the step as isolation unavailable instead of letting it wait its
  whole wall time for a program that is not the supervisor. The check's verdict is remembered as
  for every start check, so a program replaced after a good check, in a Keiko that keeps running,
  is not seen until the next Coding run launch that fails its proof or a restart. Creation and transport errors apply to the
  current attempt. The shared probe takes its verdict from stdout and process exit. It drains
  stderr within the inspection budget and discards the rest without retaining its contents.
  A definite refusal can be checked again when a Workbench opens. The probe holds its private
  copy until the child closes. A one-shot command
  such as `keiko verify` can end before a program that never answered has closed. Windows then ends
  that program with the command, and its private copy stays behind. The actual
  supervisor start has 120 seconds
  for the profile, recovery sweeps, folder grants and launch reply. Stop can interrupt it, and
  an elapsed deadline is never remembered as a refusal.
  - **Confined step Node.js (#4492).** Inside the AppContainer every official Node.js 26.13.1 hangs
    as soon as it spawns a child with piped stdio, forks or runs `node --test`: libuv 1.52.1 names
    its child pipes uniquely in the global pipe namespace, `CreateNamedPipeW` answers access denied
    there, and libuv reads that as a name collision and retries forever (libuv#5181, fixed in libuv
    1.53; no official Node.js carries it yet, nodejs/node#66282). Until one does, the Windows
    runtime package and the Standalone/portable Windows payload carry `runtime/step-node/node.exe`
    (the payload takes it from that package; its manifest names it as the second `nativeTools` entry
    and no signing lane signs it, because a signature would change the pinned bytes), the official
    26.13.1 source plus exactly that fix, built by `.github/workflows/windows-step-node.yml` from
    `patches/node-26.13.1-libuv-5181.patch` and `patches/node-26.13.1-win-crates-synchronization.patch`
    (the provenance of the pin), pinned by digest, size, source digest and patch digests in
    `NpmLaneRuntimeApprovals` (`stepNode`) and verified by the release build, by the package
    inspection (the folder may hold exactly that one file) and by the server on every resolution
    of a verification run's step backend, not per step: the folder's owner can restore every
    timestamp after a rewrite, so no metadata match proves the bytes, and the steps execute the
    file in place, so an owner-controlled swap after that check stays possible, as for every file
    the owner can write. The server offers it only when the folder is a real folder that holds exactly the
    pinned file (`editor.verification.windows-step-supervisor` field `stepNode`: `patched`, `absent`
    or `mismatch`, with the missed check in `stepNodeMismatch`); the step then reads and executes that folder, finds it first on its `PATH`
    through its drive letter (so every `node` resolved through the search path, including the bare
    `node` a `node_modules\.bin\*.cmd` shim falls back to, runs it), runs a
    command named `node` as it, and starts an install's `npm` and `npx` as
    `<step node.exe> <install>\node_modules\npm\bin\npm-cli.js|npx-cli.js`, because the install's
    `.cmd` prefers the stock `node.exe` beside it; a CLI script that is missing or resolves outside
    the install's folder keeps the `.cmd` and is recorded. cmd.exe still prefers a `node` in the
    step's current directory for a shim's bare `node`; such a file runs in the same AppContainer
    with the same grants, so it widens nothing, and the step does not set
    `NoDefaultCurrentDirectoryInExePath`, which would break a project's `mvnw` or `gradlew` called
    from its folder. Each decision is one
    `editor.verification.windows-step-node` line with closed values (`image`, `npmLaunch`,
    `npmFallback`, `pathPrefixed`, `placement`). Without a verified step Node.js, absent or
    mismatching, the step runs exactly as before, so a Maven-only project is unaffected and the log
    names the absence. The verification reads the installed folder, which the person's account
    owns, so a swap between the check and the step is outside the pin's reach; the folder is never
    the execution root's. The pin is replaced, not extended, when a later build supersedes it, and
    the package drops the build when an official Node.js carries libuv 1.53.
    Before it grants a private copy to a step, Keiko checks its pinned bytes and expects the
    fixed version line from a probe that receives no project input or credentials. An exit without
    a valid reply is remembered for the installed file identity and pin. If Windows refuses to
    create the private Node.js probe, or the probe exits without identifying itself or gives no
    answer within the startup bound, a Workbench project check with a confirmed supervisor can
    select the existing host route for that check. The host route still requires the person's script
    trust in every mode; since 1.28 nobody is asked about the missing sandbox. A creation
    refusal is evaluated again for the next check. A probe without
    an answer is not ended: later checks share it, so no second program starts, and a slow but
    genuine Node.js that identifies itself late brings the next check back into its boundary.
    A probe that fails for another reason, such as a lack of resources, never selects the host
    route. In that case, for other callers and without a confirmed supervisor, Keiko explains why
    the check did not start.
    This is a check on the copied image; the supervisor's process receipt reports ownership of the subsequent
    step, and does not identify a Node.js process launched in that step.
  - **npm the step cannot read (#4931).** The official Node.js installer sets the access list of
    `C:\Program Files\nodejs` itself, without the entry for application packages the folder would
    inherit. A standard user cannot add one, so the supervisor answers code 8 before the step
    starts. When the first start proves that it left nothing behind (nothing written, every pipe
    closed, every drive letter gone, supervisor exit 1), Keiko starts the step once more within the
    command's own time and authority, with a copy of that npm in place of the install folder. The
    sandbox and the other grants stay the same. A start without the sandbox was rejected.
    - *An openable folder is unchanged.* The copy holds npm only. A version manager's folder also
      holds globally installed tools a script may call, so an install folder Windows opens is still
      granted itself. After the copy cured two refusals of one at least a minute apart, later steps start from the copy
      at once until Keiko exits; one cure can be a passing refusal of another folder.
    - *The copy* is npm's package and its own launchers, laid out as an install folder is, in a new
      folder beside the private step Node.js. Its launchers follow the step Node.js on `PATH`, so a
      script that calls `npm` finds it. Only the person's temporary folder is written, never the
      installation. Every file is compared with what was read; the expected digests stay in memory.
      Before each step that uses it, after its wait for the supervisor, install and copy are read again in full, so an updated npm or a changed or incomplete
      copy is replaced before use. A copy of another Keiko process is never used, and the next
      copy removes those whose process number no running process has. A link anywhere in the package refuses the copy.
    - *What the copy trusts.* It lies in the person's own temporary folder, as the project and the
      private step Node.js do. Another program of the same person could change it between the
      comparison and the start, but gains nothing: the changed file runs inside the sandbox, with
      less than that program already has. That holds for the temporary folder Windows sets up for
      a person; nobody else may write to it. A temporary folder on a network share cannot be granted;
      the copy is then refused (`folder-unsupported`). One emptied during a step fails that step,
      and the next step gets a new copy.
    - *Settings.* The person's, project's and global npm settings are read as before. npm's built-in
      `npmrc` is carried over line by line, only where a line plainly names a setting without a
      login; comments, settings for a single registry, a value with `@` that is neither a
      Windows path nor a scope, and an `npmrc.*` kept beside the file stay behind. A token
      inside the path of a registry address cannot be told from the address and is carried over
      unless the redaction rules know its form.
    - *Cost.* npm 11.20 is 1,931 files and 12.5 MB. On Linux the first copy took 0.4 s and the
      comparison before a step 0.2 s. On Windows x64 (hosted runner) they took 6.2 s and 1.3 to
      1.5 s with Microsoft Defender on, 1.2 s and 0.3 to 0.5 s without it. An updated npm leaves the earlier copy
      in place, because another check may still read it. Copies
      stay after Keiko ends, because a check may still run then, until the next Keiko makes one.
    - *Limits.* Only npm and npx started through the step Node.js are covered. Without a step
      Node.js, for a Corepack, Yarn or pnpm launcher in such a folder, and for a Java, Maven or
      Gradle folder with such an access list, the refusal stands and names the next step (JDK and Maven homes named by the
      environment are left out as described above). `editor.verification.windows-step-npm` records
      the copy and, once a step ran from it, that the copy cured the refusal.
  - **A script file Windows does not run (#4931).** Under script rules a package script that starts
    npm again, or a tool from `node_modules/.bin`, ends with exit code 1 before the check began.
    Inside the sandbox Windows gives no text, outside it gives one in the language of the computer,
    so neither code nor text names the refusal. When a step ended with exit code 1 and printed
    nothing after npm's own header, and the command it announced is such a script file, Keiko asks
    Windows: it starts the same script file once more the same way, for at most 30 s of the step's
    own time. npm only reports its version. A tool never runs: its launcher starts Node.js with an
    option Node.js refuses before it reads a program. A launcher that starts no Node.js or sets
    `NODE_OPTIONS` itself is not asked, and neither is a command after which cmd.exe goes on (`||`,
    `&`, `|`), because the check behind it can be the one that failed. Nothing is written. Only when the shell of that probe ran, its script file did not, and both ended with exit code 1 and the same error text or none, is the step named `scripts-refused` (ADR-0137). The
    rule is respected: Keiko starts nothing another way, and the step stays failed for every
    decision. For the run the check stays owed: another check that passes does not stand in for it, and
    the run ends as one whose check could not be carried out, unless another check failed. The refusal
    does not stop the one repair of such a failed check (ADR-0137). A script that prints something itself before the refused file stays an ordinary
    failure. `editor.verification.windows-script-probe` records the answer.
    This preflight is sufficient for 1.8.0. Confirmation from the Node.js instance inside the step
    is planned for the next runtime version.
  - **Maven projects (#4492).** Without a container runtime a Maven project had no verification
    step, so its tests never ran. On the step backend the verifier now plans one step for the
    `test` kind: `mvn -B -o -Dmaven.repo.local=.keiko-maven-repository
    -Dmaven.repo.local.tail=<repository> -Dmaven.repo.local.tail.ignoreAvailability=true test`.
    The run resolves into a repository of its own in the execution root and reads the person's
    `%USERPROFILE%\.m2\repository` read-only behind it, as a Coding run below Full access does
    (ADR-0184); Maven before 3.9 ignores the tail, and its offline build then fails on the missing
    artifacts. The supervisor grants that folder only to a step whose executable is an installed
    Maven launcher outside the execution root, and only when it is a real folder reached through
    no link: a profile behind a junction, a mapped drive or a `subst` letter gets no grant, and the
    step runs without the tail. `.m2` itself is never granted, so the person's `settings.xml` and
    its credentials stay out of the tree, and the step's home lies inside the execution root, so
    Maven reads no user settings. The step's environment adds `JAVA_HOME`, `MAVEN_HOME` and
    `M2_HOME` when available. A narrower preparation also removes the omitted variables
    from the environment. The orchestrator admits a Maven step only in exactly the planned shape (the planned
    arguments, or a planned skip without arguments); the command rule, which admits `mvn` with
    `-B -o` first and the `test` phase only and refuses `-s`, `-gs`, `-t`, `-f` and `--define`, is
    defense in depth behind it. The step runs the project's own build, including its `.mvn`
    configuration and extensions, so it asks for the same script trust as an npm script and is
    contained by the same grants. The other kinds are skipped with a closed reason: Maven has no
    `typecheck`, `lint` or `build` the verifier could tell apart from the test phase. A person
    whose settings move the local repository elsewhere gets an offline build that misses those
    artifacts. Measured 2026-11-25 on the ARM64 VM as a standard user: the tail run ends
    `BUILD SUCCESS` with Surefire's test run; without the tail the same build fails on the missing
    resources plugin.
- **Session, profiles and exit (#4495).**
  - **Interactive desktop.** An AppContainer process needs the interactive window station: started
    from an SSH or service session, its root ends with `STATUS_DLL_INIT_FAILED` before it runs a
    line. A confined launch outside `WinSta0` is therefore refused before anything is created
    (refusal 18, `runtime-supervisor-no-desktop`). A root that still ends with that status is not
    read as this cause: the status also follows other DLL initialization failures. Refusal 19 (`runtime-supervisor-image-path`) names a supervisor whose own
    path is longer than a relayed root may be started from.
  - **Profile owner.** A profile's name states the supervisor that created it:
    `<prefix><pid as 8 hex>-<creation time as 16 hex>-<16 random hex>`. Every confined launch
    removes the Keiko profiles whose supervisor no longer runs, judged as the environment guard
    judges a holder (an unopenable process counts as alive); the supervisor's kill-on-close Job
    Object took that run's tree with it. A live run's profile, also another Keiko installation's,
    and every name outside the grammar (an older Keiko's random name, any other program's profile)
    are never touched. The launch response carries the counts beside the grant sweep's, and
    `runtime.confinement.stale-grants-swept` records them.
  - **Root exit.** The reap proof's first word is the tree root's exit code; the host records it as
    `runtime.confinement.tree-reaped` for every reaped tree, a number only. The relay root's own
    failures use the NTSTATUS customer range, which no runtime returns: `0xE04B0001` when its plan,
    sockets, routes or pipes could not be set up and `0xE04B0002` when the runtime could not be
    created. The number on `runtime.confinement.tree-reaped` is the closed value that names them;
    the run settles with the supervisor's generic refusal.
  - **Proofs.** The whole path of a start without a desktop is pinned through the real native tree:
    refusal 18 settles the run with `runtime-supervisor-no-desktop` and names
    `supervisor-no-desktop` on the `coding-runtime.exit` line (`codingRuntimeManager.test.ts`),
    and the Workbench words that code as a signed-in desktop session
    (`codingWorkbenchLabels.test.ts`). The same test pins the host's real ordering, where the closed
    stdout fails the handshake while the exit's own teardown is still reaping: the start folds onto
    that teardown (one reap, proven because nothing was created) and the refusal, not
    `runtime-reap-unproven`, settles the run. `nativeRuntimeProcessTree.refusal-codes.test.ts` reads every
    `error_code` of `keiko_runtime_supervisor.c` and fails when one lacks its own word, shares a
    word, or does not reach a run failure code the Workbench can word. The profile sweep's counts are
    pinned from the launch response (`nativeRuntimeProcessBackend.windows-grants.test.ts`) and the
    sweep itself by `gateway_profiles.test.c` on the Windows job.
- **Scope.** D13 still holds.

## Addendum — macOS governed checks without a container runtime (2026-12-18)

### D22 — A Seatbelt execution-root step settles only once its sandbox member proves its end

- **Problem.** On a Mac without Docker or Podman every governed execution-root step (the verifier's
  type check, tests, lint and build, the assured pre-filter, the governed command runner) was
  refused as isolation unavailable, because D9 had withdrawn Seatbelt from that selection until the
  attested descendant owner of #3899/#3901 was wired through the command lifecycle. That owner has
  been proven for the native coding runtime since #4521 (ADR-0163 D9); it was never connected to the
  command boundary, so a typical customer Mac skipped every check (#4878).
- **Selection.** `selectEnforcingBackend` keeps Linux bubblewrap, then Docker, then Podman. On
  `darwin` it then selects `seatbelt` for an execution-root run only when the probe reports
  `seatbeltDescendantOwner` (`/usr/bin/perl`, the OS's own interpreter, is executable). For automatic
  verification of a native Workbench run sharing this Mac's dependency tree, the verifier excludes
  both Docker and Podman from the candidate set before script trust when the host identity matches
  and both the system Seatbelt executable and its descendant owner are available. The approved
  Seatbelt step keeps those exclusions through execution. All other runs retain their backend
  selection. No other platform selects Seatbelt for an execution-root run.
- **Launch.** The execution-root Seatbelt profile is unchanged. The wrapped command starts the step
  through `/bin/sh` with its sandbox member beside it on descriptor 3, in the same sandbox instance
  and in a process group of its own (keiko-sandbox `darwin-sandbox-membership.ts`); the step's
  command keeps its own PID, streams and process group, and descriptor 3 is closed before it runs.
  Only the member uses the built-in C locale for its ASCII protocol. The command keeps its locale.
- **Settlement.** keiko-tools `runCommand` (the one spawn boundary, D2) holds descriptor 3. Once the
  step's command has exited, the sweep of keiko-sandbox `darwin-descendant-sweep.ts` (moved there
  from keiko-server so both owners share one proof) ends every process of the instance through the
  member and proves from kernel facts that none remains. Only then does the step settle with its own
  result. A sweep that proves nothing (`survivors`, `unproven`, `listing-failed`,
  `membership-unavailable`) fails the step closed with `CommandDescendantsUnprovenError` and lets go
  of the streams a survivor may still hold; it never counts as a finished or passed check.
  Timeouts and cancellation signal the command's process group as before; the sweep then ends what
  left it.
- **Evidence.** Each sweep is recorded as `coding-runtime.descendants.swept` under the step's
  correlation id, by the verifier, the runtime-target probe, the assured pre-filter and the command
  runner (`onDescendantsSwept` on `RunCommandDeps`).
- **Proofs.** `exec.darwin-custody.test.ts` pins selection, launch, settlement and the fail-closed
  outcomes with a scripted member, and on the real macOS kernel ends a detached descendant before
  the step settles against an unconfined positive control. `verificationExecution.test.ts` verifies
  the shared host selection and a clean sweep with a UTF-8 command on macOS.
  The macOS native-boundary lane runs the
  functional Coding Workbench journeys whose verification must pass on a runner without a container
  runtime; before D22 they were excluded there because that runner refused every check.
- **Docker installed, not running.** A Docker whose engine does not answer is no backend (#4519).
  The run then goes to the backend the host has without it, Seatbelt with its descendant owner on
  macOS as on Windows its supervisor's step backend, instead of being refused; a host with no
  other enforcing backend stays refused for that Docker. The steps run with exactly the backends
  the probe planned with, so the unserved Docker never takes them back.
- **One rule for every engine and caller (#4885, #4947).** Podman is asked as Docker is: `podman
  info`, through the command boundary and with the emptied home a step gets, fails while its machine
  is stopped (five seconds at most). An engine that does not answer counts as not installed
  (`servedBackends` in keiko-tools), and the next one the selection would pick is asked. The server's
  probe uses it, and `runVerification` uses it for a caller that pinned no backends, such as `keiko
  verify` and a workflow, which looked only at `PATH` before. The assured pre-filter plans with the
  same answer and proves each backend on its own. A governed command outside the verifier is refused
  when no other backend encloses it, instead of failing inside the engine's client.
- **Docker running Windows containers.** The steps run a Linux image, so an engine that answers its
  ping with the Windows platform is no backend either (`foreign-platform`). Docker on Windows
  answered, was picked, and every check ended as failed within a fraction of a second.
- **The person's tree.** Seatbelt steps run on this host, against the person's own `node_modules`,
  which the run's shell uses too. Their D17 install is that tree's install, under the host-shell
  rules of #4522 (consumer `host-shell`): for this host as it is, without a target probe, leaving a
  finished tree Keiko did not install alone, and refusing what such an install cannot give. A
  refused or failed install skips the steps as dependencies unavailable. These rules are stricter
  than a container's: a project that needs install scripts, or a Yarn or pnpm root without its
  tree, is refused here where a container step would install it, and a finished tree Keiko did not
  install (even one built for another platform) is used as it is. Every governed install, for
  any consumer, passes `--no-save`: npm writes neither `package.json` nor a lockfile, and only the
  tree under `node_modules` changes. A step that runs package scripts still needs the person's
  script trust (ADR-0147) outside Full access; the run waits for that grant as for any governed
  check.
  `--no-save` does not keep the installed tree: npm still removes every package under
  `node_modules` that the manifest and lockfile do not require, directly or indirectly, such as
  one installed by hand without saving it or one added with `npm link` (the link goes, the linked
  folder stays).
- **Scope.** D9's file, network, signal and process-info restrictions are unchanged. On Windows
  the same class is closed by D20's governed-command amendment (#4878).

### D23 — The macOS Workbench can launch through Seatbelt without the native process guard

A macOS Workbench run may use the existing Seatbelt gateway backend when the native
supervisor cannot start, reports that the monitor was unavailable before creating the run's root
process, or cannot carry the validated Seatbelt profile within the native launch wire's size bound.
The fallback launches through `/usr/bin/sandbox-exec` and retains the same run
policy, authority and workspace checks. Seatbelt owns the fallback tree's shutdown and reap proof.
Only the `keiko-native` profile admits the sandbox member that samples resident memory and
process counts once per second. It ends the member's processes above a quarter of host memory or
1,024 processes. The run records the missing process guard and the UI shows a calm hint during
and after the run. The packaged runtime's signature, seal and qualification receipt still verify
before any run is offered. A missing Seatbelt backend or an ambiguous supervisor outcome leaves
the launch fail-closed.

The `keiko-gateway` profile requires the native guard. If the guard cannot start or cannot carry
the profile, Keiko records a confinement failure and refuses the fallback before spawning the
runtime. Allowing the member's shell and Perl interpreter would widen the executable policy.

The same restriction applies to direct macOS development and evaluation starts. The gateway
profile cannot run the member that proves an empty sandbox after the root exits. These lanes
refuse that profile before creating a tree. A native run that loses its member still requires
recovery until the entire tree is proven gone.
