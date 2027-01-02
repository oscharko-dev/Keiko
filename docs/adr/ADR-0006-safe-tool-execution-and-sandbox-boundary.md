# ADR-0006: Safe Tool Execution and Wave-1 Sandbox Boundary

## Status

Accepted

Accepted; module location superseded by ADR-0019 (monorepo split — code now under `packages/keiko-tools/src/**`). Dimension 4 (network isolation) is further superseded by ADR-0043, which enforces `network:"none"` via `keiko-sandbox` at the OS level rather than relying on convention alone.

> **Amended by the 0.3.0 release audit — governed git env lanes (2026-07-30; owner-approved in
> Issue #2864 on 2026-07-31).** D2 Dimension 1 below describes `DEFAULT_SANDBOX_POLICY`, which is
> unchanged and remains the profile for every tool that runs ON the workspace. Two additional,
> explicitly declared profiles now exist for governed git surfaces, which do not run on the
> workspace but act AS the local human against their
> own machine and their own remote (`GOVERNED_GIT_IDENTITY_SANDBOX_POLICY`,
> `GOVERNED_GIT_REMOTE_SANDBOX_POLICY`, `packages/keiko-contracts/src/tools.ts`). Under the default
> profile a governed `git commit` cannot read the user's identity or `commit.gpgsign`/
> `user.signingkey` — it would have to run without the local human's signing authority — and
> `git push` / `gh api` have no SSH agent, no `~/.ssh`, no credential helper and no gh
> configuration, so governed push, pull request and merge cannot authenticate at all. The two lanes
> forward the account and agent state normal git credentials need, mirroring the grant
> `networkGitEnv` (keiko-git) has always made for clone/fetch/pull, and the remote lane additionally
> forwards the `GH_TOKEN`/`GITHUB_TOKEN` NAMES. Three properties bound the exception, all pinned by
> tests: (1) the credential names are declared on a separate `credentialEnvAllowlist`, never on
> `envAllowlist`, so their VALUES stay in the boundary's output scrub set and a token echoed by
> `gh` is redacted before it can reach a classifier, an error, an evidence record or a diagnostic;
> (2) a value too short to scrub safely is not forwarded at all; (3) the lanes pin every interactive
> credential path closed, so a missing credential fails rather than hangs. Nothing else changes: the
> same single spawn path, the same deny-by-default command allowlists, no-shell, cwd containment,
> byte cap, timeout, cancellation and redaction apply, and the four hard denials (no direct push to
> a protected branch, no force push, no admin bypass, no finding dismissal) are enforced by policy
> packs and argv builders, not by the child's environment. The "no credential-bearing variable is
> ever forwarded" and "no credential is available for exfiltration" statements below are therefore
> to be read as scoped to the default profile and every lane except governed remote delivery.
>
> **Amended by the signed local-delivery repair (2026-09-15).** Governed local commit execution must
> use the identity lane, invoke Git's configured signing flow, and fail visibly with
> `signature-failed` when the user's signing key, SSH agent, verifier, or local Git signing
> configuration cannot produce a verifiable commit. The product must not suppress signing, silently
> fall back to unsigned commits, or report success for a commit GitHub branch protection will reject.
> Git refuses such a commit before HEAD moves, so the verified commit reports it as
> `failed / signing-failed`, never as an uncertain outcome the model would retry (#4546).
>
> **Clarified by the signing-follows-configuration repair (2026-11-27, #4491).** "Git's configured
> signing flow" means Git's effective configuration for the repository. Keiko signs, for both the
> ordinary `git commit` and the verified `git commit-tree`, when `commit.gpgsign` is true, read as a
> Git boolean through the same identity lane the commit runs in (system, global, repository and
> included scopes), or when the trusted branch-protection read for the target branch says
> signatures are required (the verdict is read on the server at execution time, never taken from
> model input; unknown, unavailable or no remote is "not required"). When neither applies, Keiko
> commits unsigned exactly as Git would for that person, so a machine that never set up signing can
> still deliver. It never passes `--no-gpg-sign`, so no hook or later configuration is overridden,
> and it never falls back to an unsigned commit after a configured or required signer fails: that
> stays `failed / signing-failed`. A configuration value that cannot be read or is malformed fails
> closed toward signing, and the closed class of the read failure is logged with its frames and
> cause chain. The decision is logged as the closed `signing` field (`configured`,
> `required-by-branch-protection`, `not-configured`, `not-configured-protection-unavailable`,
> `unknown-fail-closed`) on `git.verified-commit` and `git.delivery.mutation.completed`; the
> fourth value records that the branch-protection read could not answer, so an unsigned commit that
> a protected branch later rejects at push is explained from the log. The 2026-09-15 amendment's
> "must not suppress signing" is read through this clarification: Keiko follows the repository's own
> Git configuration like plain Git and never adds `--no-gpg-sign`.

## Context

Issue #6 delivers the layer that lets a language model touch a developer's repository through a
controlled, auditable surface. In a regulated banking and insurance environment this layer is the
trust boundary between model output and the repository filesystem and process environment.
Three interlocking requirements make the design non-trivial.

**Fail-closed is mandatory.** Any failure mode that allows an unreviewed write or an unallowlisted
subprocess is a security failure, not a graceful degradation. Every gate in this layer defaults to
deny: commands are denied unless explicitly allowlisted, patches are not applied unless
`applyEnabled` is explicitly `true`, and the child process environment contains only a small named
allowlist of variables — never a spread of `process.env`.

**Zero new runtime dependencies (ADR-0001, load-bearing).** The zero-dependency constraint is not
merely a style preference; it is the supply-chain security posture required by ADR-0002. This rules
out shell-escaping libraries, diff libraries (e.g. `diff`, `patch-package`), process-tree killers
(`tree-kill`), and any abstraction that pulls in transitive npm packages. Every security mechanism
must be implemented with Node 22 built-ins.

**Deferred container isolation.** OS-level network and filesystem isolation (Docker, Firecracker,
gVisor) is the right long-term answer, but it requires operator infrastructure outside the Node
process and a multi-week integration effort. Shipping a typed seam now (`SandboxPolicy.network`,
`SandboxConfig`) means the stronger isolation layer can be added later without changing any tool
consumer.

**Continuity with ADR-0004 and ADR-0005.** ADR-0004 defined the `ToolPort` interface and deferred
real tool execution to this issue. ADR-0005 established a read-only `WorkspaceFs` port with a
two-tier path boundary (lexical containment + realpath at the IO edge). This issue completes those
seams: it implements `ToolPort`, adds the first write surface (`WorkspaceWriter`), and wires the
`commandExecutions` counter that ADR-0004's `loop.ts` already guards against.

**Module location.** All new code lives under `src/tools/**`, mirroring the existing
`src/gateway/**`, `src/harness/**`, and `src/workspace/**` conventions (typed errors with redacted
messages, a `types.ts` of interfaces plus frozen tables, a barrel `index.ts`). The four surgical
changes to the harness and gateway (`src/harness/ports.ts`, `src/harness/executor.ts`,
`src/gateway/redaction.ts`, `src/harness/emitter.ts`) are additive and non-breaking.

## Decision

### D1 — Deny-by-default command allowlist; bare-name PATH-resolved executables; no shell

We will enforce a frozen `DEFAULT_COMMAND_RULES` table that is the sole authority on which
executables and subcommands may be spawned. Every command dispatch checks
`isCommandAllowed(rules, executable, args)` — a PURE function in `sandbox.ts` — before any spawn
is attempted (`src/tools/sandbox.ts:90`). A denied command raises `CommandDeniedError` and the
`SpawnFn` is never called (`src/tools/exec.ts:242–248`).

The allowlist is minimal and justified:

| Executable | Policy | Rationale |
|---|---|---|
| `npm` | allowlist: audit/ls/list/outdated/view/info/help/ping; `-c`/`--call` denied | Read-only npm inspection only; install/script/account/registry mutation is excluded by omission |
| `git` | allowlist: status/diff/log/show/rev-parse/ls-files/describe/blame/cat-file | Read-only git only; push/reset/checkout/commit/merge/rebase/clean/config/remote are all denied |

**What the allowlist does and does NOT buy us (honest framing — corrected after the Issue #6
audit).** The model-facing default does not allow raw interpreters (`node`) or package runners
(`npx`) because either one is arbitrary code execution and can bypass the patch workflow by writing
directly to the workspace. Verification workflows that Keiko constructs deterministically use an
explicit verification-only rule set for `npm test`/`npm run` and targeted `npx` invocations, but
those rules are not exposed as the model-facing `run_command` defaults. The default allowlist blocks
casual/accidental misuse (`curl`, `bash`, `rm`, `ssh`, `python`), package installation/script
execution (`npm install`, `npm run`, `npm ci`), account/registry mutation (`npm publish`,
`git push`), and transitive-shell escapes (`npm exec`/`x`, `-c`/`--call`). OS-level
filesystem/network isolation is deferred to the container wave (D7).

**Flag-aware subcommand resolution (S-H2).** Subcommand detection is value-flag aware: the resolver
skips a leading value-taking flag AND its value (`git -C DIR push` → `push`, denied), so a flag
value can no longer masquerade as the subcommand. In allowlist mode, the resolved first non-flag
token must be explicitly allowed; an unrecognized stray token is denied by default
(`src/tools/sandbox.ts`).

Executables must be bare names (no `/` or `\` path separators, no NUL bytes). The check matches
`basename(executable)` against the table, so a caller cannot bypass the allowlist by passing an
absolute path to an allowed executable. After the rule match, `runCommand` resolves the bare name to
an absolute executable path from `PATH`, rejects workspace-controlled resolutions (including symlink
realpaths inside the workspace), and passes the resolved absolute path to `spawn`. Unknown or
unresolvable executables are denied by default.

All spawns use `{ shell: false }` unconditionally. Args are passed as an array to
`child_process.spawn`; no argument string is ever interpolated into a shell command. (Note that
`shell:false` only governs OUR spawn — an allowed binary that itself invokes a shell, e.g. via
`npm exec`/`-c`, would re-introduce one, which is why those are explicitly denied above.)

The allowlist is configurable via `ToolHostConfig.commandRules` so operators can narrow it further
without code changes. The defaults are the most permissive safe baseline.

### D2 — Five documented, test-enforced sandbox dimensions

The sandbox boundary is expressed as a frozen, inspectable `DEFAULT_SANDBOX_POLICY` object
(`src/tools/types.ts:48–54`). Five dimensions are documented, implemented, and tested:

**Dimension 1 — Environment allowlist (name-copy isolation) + ephemeral HOME (C5).**
`buildSandboxEnv(processEnv, allowlist)` builds the child environment by iterating a frozen name
allowlist and copying only names that are present in the parent (`src/tools/sandbox.ts:11–23`). It
never spreads `...process.env`. `DEFAULT_ENV_ALLOWLIST` contains `PATH`, `LANG`, `LC_ALL`,
`LC_CTYPE`, `TZ`, `TERM`, `TMPDIR`, and Windows essentials (`SystemRoot`, `SystemDrive`, `PATHEXT`,
`COMSPEC`, `NUMBER_OF_PROCESSORS`, `WINDIR`). No credential-bearing variable —
`AWS_SECRET_ACCESS_KEY`, `GITHUB_TOKEN`, `ANTHROPIC_API_KEY`, `DATABASE_URL`, etc. — is ever
forwarded to a child process.

On Windows, the shared command environment lookup matches names without regard to case, including
plain copies of `process.env` (#4408). Duplicate casing variants use Node's lexicographically first
key, so executable lookup and the child environment select the same value; no ambient PATH fallback
is added. POSIX names remain case-sensitive. Pinned values replace inherited aliases. The allowlist
is unchanged, and credential scrubbing includes every casing variant, including shadowed values.
The contracts-owned lookup (re-exported by security) supplies executable discovery, child projection,
and the termination reservation's captured root. The trusted Windows system-directory owner also
runs during dependency-free bootstrap, so it retains its small local implementation of the same
selection rule. Generated casing and undefined-first tests bind that bootstrap copy to the contracts
owner. An explicitly malformed alias still fails the existing shape and OS-identity checks instead
of falling back to another Windows directory. Host capability and sandbox probes, Editor language
tool discovery, Git resolution, and the native MCP probe use the same contracts lookup; native
Ripgrep launch filters the selected inherited PATH and removes its shadow aliases before pinning it.
The managed-worktree adapter reuses this boundary and preserves command failures as causes for the
existing body-free Activity Log evidence; environment values and command error messages are not
added to that evidence.

`HOME` and `USERPROFILE` are deliberately NOT in the allowlist (C5). Forwarding the developer's real
home would let an allowed subprocess (`npm`/`git`) read `~/.npmrc` (npm tokens),
`~/.git-credentials`, and `~/.aws/…` via standard home-directory lookup — bypassing the env
allowlist entirely, because the credential is read off disk, not off the environment. Instead,
`runCommand` redirects `HOME` and `USERPROFILE` to a per-run **ephemeral, empty directory** created
under the OS temp dir (`mkdtempSync(join(tmpdir(), "keiko-home-"))`) and removed after the command
in every settle path — success, denial-before-spawn (no dir is created), timeout, cancellation, and
spawn error (`src/tools/exec.ts`, `HomeProvider`/`nodeHomeProvider`). A filesystem-confined run
(macOS Seatbelt, or a strict bubblewrap execution-root run) may write only inside its execution
root, so its per-run home is a `.keiko-home-*` directory created directly inside that root instead;
bubblewrap mounts it as the child's `/tmp`, `HOME` and `TMPDIR`, and it is removed in the same settle
paths (ADR-0043). Removal is the point: anything the child writes there (npm logs, Node's compile
cache) would otherwise stay behind as untracked files in the workspace the run verified
(PR #4095). The child still receives a
valid, writable `HOME` (so `npm` works), but it is empty: a home-directory credential lookup
resolves to nothing. The provider is injected as a `RunCommandDeps.home` dependency with a Node
default, so tests use a recording/fake provider and assert the child `HOME` is a real, existing,
empty dir that is never the parent's real home, and that the dir is cleaned up.

`collectSensitiveEnvValues(processEnv, allowlist)` collects all non-allowlisted parent env values
≥ 6 characters (`src/tools/sandbox.ts:29–44`) so that `runCommand` can pass them as
`additionalSecrets` to `redact()` when scrubbing captured stdout/stderr. This is defence in depth:
even if a tool reads a credential from its own config file and echoes it, the output is still
redacted before it leaves the layer.

**Dimension 2 — Workspace-rooted cwd.** Every command's working directory is resolved via
`resolveWithinWorkspace(workspace.root, cwd ?? ".")` before spawn (`src/tools/exec.ts:107–109`). A
cwd that escapes the workspace root raises `PathEscapeError` (from `src/workspace/errors.ts`), which
the host surfaces as a tool error. The default cwd is the workspace root.

**Dimension 3 — No shell by default.** `spawn(executable, args, { shell: false, ... })` is
unconditional (`src/tools/exec.ts:256`). Args are passed as a `readonly string[]` array. No
metacharacter interpolation is possible.

**Dimension 4 — Network policy (honest, not overclaimed).** Wave 1 does NOT enforce OS-level network
isolation. The `SandboxPolicy.network` field carries `"inherit"` as its current value
(`src/tools/types.ts:48`), meaning the child process inherits the parent's network namespace.
The mitigation is the combination of the env allowlist (no proxy credentials or auth tokens reach
the child) and the command allowlist (only read-only `npm` and read-only `git` may execute by
default; arbitrary `curl`/`wget`/`ssh` commands are denied). This is documented explicitly, not
papered over.

The `NetworkPolicy = "inherit" | "none"` type and the `SandboxPolicy.network` field are the seam a
later wave flips to `"none"` when the container layer lands. Tool consumers depend on
`SandboxPolicy`; they will not need to change when the network is enforced at the OS level.

**Dimension 5 — Signal-termination behaviour (no zombies, no partial patch state).** On timeout or
`signal.abort`, `terminate()` sends `SIGTERM` to the process group, then arms a
`terminationGraceMs` (default 2 000 ms) timer that sends `SIGKILL` (`src/tools/exec.ts:148–154`).
On POSIX, the process is spawned `{ detached: true }` so `process.kill(-pid, sig)` kills the entire
process group including grandchildren (`src/tools/exec.ts:56–69`). On Windows, `child.kill()` still
terminates the immediate child, and `killGroup` additionally bounds the whole descendant tree via
the conventional `<identity-approved SystemRoot>\System32\taskkill.exe /PID <pid> /T /F` on every
SIGTERM/SIGKILL escalation step — an OS binary reached only after the environment-selected root's OS
identity is verified against `\\?\GLOBALROOT\SystemRoot`, never through PATH. This closes what issue
#3350's `cmd.exe` wrapping turned into the
guaranteed topology for every Windows `.cmd`/`.bat` invocation: the wrapper's immediate child is
always `cmd.exe`, and the real work (e.g. `node.exe` running npm) is a grandchild that
`child.kill()` alone cannot reach.

**The tree kill runs BEFORE the immediate child is signalled, to COMPLETION, and both properties
are load-bearing.** `child.kill()` is `TerminateProcess` and takes effect at once, whereas
`taskkill /PID <pid> /T` resolves the descendant set from the live process table when it runs.
Signalling `cmd.exe` first would leave taskkill with no such pid, terminating no descendant — and
Windows does not reparent orphans, so the grandchild would survive exactly the path this exists to
bound. `nodeWindowsTreeKill` is therefore SYNCHRONOUS (`spawnSync` with a bounded wait): an
asynchronous spawn would only SCHEDULE taskkill, and `child.kill()` would race it. `nodeGroupKill`
in keiko-server's `lspNodeAdapter.ts` holds the same ordering, and `exec.test.ts` pins the order
directly rather than asserting only that the tree kill was called.

**Lifecycle stop reuses this helper (issue #3351).** Cross-process `process.kill(pid, "SIGTERM")` is
`TerminateProcess` on Windows and never delivers the in-process `waitForShutdown` handler, so
`keiko stop` / `restart` / unhealthy-start and `keiko uninstall --force` request drain through
the pid-bound `<stateDir>/ui.shutdown` sentinel first. Windows escalation then calls
`nodeWindowsTreeKill` to completion before `SIGKILL`, instead of growing a second taskkill
wrapper. POSIX still sends `SIGTERM` in addition to the sentinel.

**The bounded wait is per invocation; one shared rolling budget bounds the process-wide aggregate.**
`spawnSync` blocks the ENTIRE Node event loop, not just the run being terminated, and `terminate()`
executes on that loop. One Windows run can pay the 5 000 ms bound twice (SIGTERM and SIGKILL), so
`WindowsTerminationCapacity` deliberately admits at most THREE live Windows commands process-wide.
Each admitted command reserves two units from the same 30-second/60-second rolling budget used by
direct LSP tree kills. A command that is already validated and finds no free slot, or a free slot
whose two units the window cannot fund, waits first come first served — unspawned, with no
ephemeral HOME, bounded by its abort signal and `windowsSlotWaitMs` (30 s by default) — until a
slot is released or the window refills, and `reserve` never overtakes a waiter (#4068). Only when
that wait expires is it refused with `CommandCapacityError` (a `CommandDeniedError`) before
ephemeral HOME creation or spawn. The Git readers pass it on unwrapped, so a refused read is
answered as busy rather than as a repository failure; the execute paths still report a refused
command as an internal failure. An injected capacity without `acquire` keeps the immediate
refusal. Held units
remain charged across a window rollover; completed calls refund only their unused wait, and release
returns only units the command never consumed. Releasing a concurrency slot therefore cannot reset
the stall budget, and `runCommand` plus LSP termination together cannot stack past the process-wide
ceiling. The concurrency slot and unused budget reservation are released only after confirmed
`close` or a pre-spawn failure. Because an admission denial owns no child, it emits no fabricated
termination line; the owning surface records its ordinary body-free `denied` outcome and
correlation.

Reservation also binds the trusted executable decision: admission copies only `SystemRoot` and
`WINDIR`, verifies the OS identity and regular `taskkill.exe`, and caches the validated conventional
command. Later mutation of the caller's environment cannot redirect or refuse the kill for an
already-admitted child. Direct consumers of exported `nodeWindowsTreeKill` debit the same monotonic
budget; exhaustion reports `budget-exhausted` without launching taskkill. It is distinct from
`unknown`, which means taskkill did launch but its bounded wait expired.

**Termination is single-flight.** Abort, timeout, the output cap, a failing `onSpawn` callback and a
post-spawn child-process error can all reach `terminate()`; the FIRST one becomes the terminal cause,
the others are disarmed, and
exactly one grace timer is armed. Before this, each trigger re-signalled the tree and overwrote the
tracked timer handle, so `cleanup()` cleared only the last one and the orphaned earlier timer fired
`taskkill /T /F` against a raw pid AFTER the run had settled — with the handle that kept that pid
reserved already released. The escalation is additionally guarded on the child still being alive.

**The reported outcome is measured, not assumed.** `WindowsTreeKillDisposition` carries taskkill's
own completed exit status (`succeeded`/`failed`), `unknown` only when the bounded wait expired,
`budget-exhausted` only when the shared monotonic aggregate budget refused to launch taskkill,
`blocked-untrusted-system-root` when the trusted-System32 resolver refuses a malformed or hostile
`SystemRoot`/`WINDIR` (kept distinct from `failed` because it is a security-relevant fact about the
environment, not an operational hiccup), `refused-self-pid` when the pid handed to `killGroup` is
this process or its own parent (see the residual below), `root-not-found` when taskkill's own exit
code is 128 — "the specified process was not found". That result proves only that the requested
root was absent; it does not prove that every descendant is gone. It remains a different fact from
`failed` and must not share its word — and `not-attempted` applies on POSIX, when there is no pid to
signal, or when the child is already verifiably exited before a signal would have been sent. The
previous boolean was a production tautology — the default implementation could not throw, so a
genuine failure on an image without `taskkill.exe` was logged as success, which is worse than not
logging it.

Two residuals, both narrower than the general `taskkill` caveat:

- **A `taskkill.exe` failure** no longer reports as success. A missing binary or untrusted root
  denies a `runCommand` Windows spawn before it owns a child. If the already-validated binary is
  removed or taskkill later refuses, termination surfaces `windowsTreeKill: "failed"`; descendants
  it could not reach can survive, so orphaning is not architecturally impossible.
- **PID reuse WAS reachable on this path, and a customer hit it.** `taskkill` validates no process
  identity, so a stale pid can hit an unrelated process, and `/T` takes the whole tree — which, on a
  recycled pid, can include this server or its own launcher. The original argument for why that
  could not happen here — Node holds an open Win32 handle to the child for the lifetime of the
  `ChildProcess` object, and Windows does not recycle a PID until every handle to the process object
  is closed — assumed the handle was still open at the moment `killGroup` signals. It is not,
  reliably: `state.settled` is set on `'close'`, Node releases the child's handle on `'exit'`, and
  `'data'` events (an output-cap trigger, for one) keep arriving in the window between the two, so a
  termination reaching `killGroup` in that window could signal a pid Node no longer held reserved. A
  customer's Windows machine reproduced exactly the failure this predicts — the UI process died with
  no error in the log and a fresh pid repeated the cycle, consistent with a reused pid landing on the
  server or its launcher. Two guards close it now: `childExited()` runs immediately before every
  `killGroup` call — the initial SIGTERM step and the SIGKILL escalation alike — and reports
  `not-attempted` instead of signalling once the child is verifiably gone (`state.settled`, or an
  observed `exitCode`/`signalCode`); and `killGroup` itself refuses to signal a pid equal to
  `process.pid` or `process.ppid`, reporting `refused-self-pid`, regardless of what the caller
  believes it holds. Together they narrow the window sharply and make the worst outcome — this
  process or its launcher taking a `/T` tree-kill meant for a child — impossible rather than merely
  unlikely. What is not proven impossible: that same narrow window landing a recycled pid on some
  OTHER, unrelated process that is neither this one nor its parent. A Job Object would bind
  termination to process identity outright and close that too, but Node exposes no Job Object API:
  it needs native code, which is a runtime dependency ADR-0001 forbids. The existing Job Object
  implementation in keiko-server's `nativeRuntimeProcessBackend.ts` drives a separate compiled
  helper over a control pipe and cannot be reached from `keiko-tools` without inverting the
  ADR-0019 dependency direction.

The `runCommand` promise rejects with `CommandCancelledError` on abort and `CommandTimeoutError` on
timeout — both caught from the `close` event after cleanup (`src/tools/exec.ts:194–202`). The
`applyPatch` function checks `signal.aborted` before planning and during the write phase; a
mid-apply cancellation rolls back completed writes before surfacing `CommandCancelledError`.

### D3 — Separate `WorkspaceWriter` port as the single controlled write surface

We will introduce a `WorkspaceWriter` port (`src/tools/writer.ts:9–14`) as the ONLY path through
which the tools layer writes to the filesystem. `WorkspaceFs` (ADR-0005 D1) remains strictly
read-only. The separation enforces the invariant that reads and writes are independently testable,
auditable, and mockable: a test that injects a recording `WorkspaceWriter` can assert exactly which
files were written and in what order, without real filesystem side-effects.

`WorkspaceWriter` exposes four operations: `writeFileUtf8`, `mkdirp`, `remove`, `rename`. Every
call site in `patch.ts` receives an absolute path that was already validated by
`resolveWithinWorkspace + isDenied` before it reaches the writer (`src/tools/patch.ts:42–57`,
`src/tools/patch.ts:223–231`). The contained writer rechecks the parent and target identities at the write boundary.
A patch deletion requests retention through `remove`. Scoped writers forward that request after
their own validation.

### D4 — Patch validation rules, dry-run-never-writes, and fail-closed atomic apply

**Supported subset.** `parseUnifiedDiff` handles standard unified
diffs: `--- a/<path>` / `+++ b/<path>` headers, including Git's C-quoted form for a path with special
characters, `@@ -l,s +l,s @@` hunks, ` `/`+`/`-` body lines,
file creation (`--- /dev/null`), and deletion (`+++ /dev/null`). A shape that would silently lose a
change is refused with `PatchParseError` instead of parsing to a smaller patch: hunks under a
`--- ` line that has no `+++ ` line, a change line between the `+++ ` header and the file's first
hunk header, and a hunk header number outside the safe integer range (#4271, found by seeded
property tests). A lone `--- ` line without hunks stays ignored, and so does prose after a
finished hunk once a line that is not a change line (a blank line or a fence) ended it; a change
line directly after a hunk whose counts are spent is refused as before. Redaction of model text
that holds a refused diff projects it as text, not as a diff (ADR-0022).
This is not git-apply: no rename detection, no fuzzy matching, no binary patches. The parser is linear — a single pass over split
lines with bounded per-line regexes — so it cannot backtrack catastrophically (CodeQL ReDoS guard).

The pure parser lives in `keiko-contracts/runtime/unified-diff`; the existing tools module re-exports
the same function and error constructor. Its default return shape and accepted grammar are unchanged.
An optional observer publishes exact UTF-16 header/body ranges only after the entire parse succeeds.
Incomplete/header-only files and ignored preamble, gaps or tails gain no ownership. Security uses
these observations for source privacy; there is no second diff grammar or new patch authority.

The `\ No newline at end of file` marker is kept on the body line it annotates and applied as Git
reads it (#3873): a marked line is the file's last line without a line break, an unmarked line has
one, and lines after the last hunk keep the current file's ending. A marker that contradicts the
current content (the file ends with a line break, or the marked line is not its last) or that is
not on the new file's last line is a conflict; a marker anywhere but directly after a hunk body
line is a parse error. Before this, the parser dropped the marker and every applied patch gave a
file without a final line break one.

**Validation rules (structured, non-throwing).** `validatePatch` returns a `PatchValidation` report
for every outcome, including a parse failure: the parser's `PatchParseError` is caught internally
and surfaced as a `malformed` entry in `reasons` (it is NOT re-thrown). The only error
`validatePatch` propagates is a genuine security violation from the symlink path gate
(`PathEscapeError`), where failing closed is correct. Checks in order:

1. **Size limit** — `Buffer.byteLength(diff, "utf8") <= maxPatchBytes` (default `GOVERNED_PATCH_MAX_BYTES`, 8 MiB since the owner decision of 2026-10-29 (#4110, ADR-0125 D3), matching the harness `maxPatchBytes` limit from ADR-0004 D3).
2. **Binary rejection** — any diff containing `GIT binary patch`, `Binary files … differ`, or NUL bytes is rejected.
3. **Path safety** — every target path is checked via `resolveWithinWorkspace` (rejects `..`, abs, NUL), `isDenied` (always-on deny list from ADR-0005 D3: `.env*`, `*.pem`, `*.key`, `.git/**`, `node_modules/**`, etc.), AND `containedRealPathInfo` — the same symlink/realpath gate the read path applies (ADR-0005 D2). The realpath gate resolves the target (or, for a create, the nearest existing parent) and rejects a path whose real location escapes the root or resolves to an always-denied in-workspace target, closing both symlink-write/outside and symlink-alias-to-denied-file escalations. The write path re-asserts it at `planWrites` as defence in depth.
4. **Line-count limits** — `maxChangedLines` (default 2 000) and `maxFilesChanged` (default 50).
5. **Conflict detection** — pre-image context and removed lines must match the current file at the stated line numbers; a mismatch yields a structured `PatchConflict`. Creation of an existing file or modify/delete of a missing file is also a conflict. Conflict detection only runs after all structural and path checks pass, so a denied or oversized patch never reads target files.

Each rejection carries a stable `PatchRejectionCode` discriminant so callers switch on codes, not
messages.

**Dry-run.** `renderDryRun(validation)` returns a human-readable preview of what apply would do
(`src/tools/patch.ts:180–192`). It never touches the filesystem. This is what `propose_patch`
returns; the `patch:proposed` harness event carries the diff, which `emitter.ts` redacts before
forwarding to non-replay sinks.

**Fail-closed apply.** `applyPatch` is the only function that writes. It will not write unless
`deps.applyEnabled === true` — raising `PatchApplyDisabledError` otherwise
(`src/tools/patch.ts:267–270`). The default `ToolHostConfig.applyEnabled` is `false`
(`src/tools/types.ts:213`). When apply is enabled, the order is: (a) validate — any rejection
raises `PatchValidationError` and writes nothing; (b) check `signal.aborted` before and during write
planning — raises `CommandCancelledError` and writes nothing; (c) compute all new file contents in
memory (pure); (d) write phase with rollback: if any write fails or cancellation is requested after
a write, the writer attempts to undo completed changes in reverse order. Once file rollback and
staging cleanup settle, the writer removes empty parent directories it created, innermost first.
It proves the directory identities again and leaves directories populated by another writer in
place. A failed removal with unproven ownership or an I/O failure is an incomplete rollback.
For modification or
deletion, the Node writer retains the original in the same directory until the patch commits.
On Windows a handle without delete sharing can block removal of every hard link to the
original. The writer checks the original's identity and bytes and attempts a same-name
rename before adding a link. A sharing refusal here leaves the original alone and creates
no alias. A handle acquired later can still prevent replacement or cleanup. After a failed
replacement the writer tries to remove its verified staging link and checks the original
again. A Windows sharing refusal during removal permits one immediate retry after another
ownership check. If both names still identify exactly the original file and bytes, the
edit is refused with cleanup pending. Earlier changes still roll back in reverse order,
each only after its own proof. Missing proof or a failed restoration requires review.
Restoring a deleted file recreates its name only if still vacant. A new lock can prevent
removal of the staging link at this point too. Once all restorations have run, the
Workbench checks each remaining pair independently, including earlier deletions.
Before the first Windows Workbench link, the writer prepares and flushes the temporary
files. V112 records the whole batch in the private SQLite store. Each locator binds the
canonical root, target, reserved name, root and parent identities and file identity.
The writer commits with full synchronization, then takes an immediate transaction and
checks the records again. It holds that claim through synchronous publication, rollback
and cleanup. A competing startup that claimed an unused reservation first prevents
publication. A process exit releases the SQLite lock. No retry timer runs under it.

Startup and later authorized access to the exact target claim each record before
inspecting the names. An absent reserved name clears only the record. When both names
still identify the same recorded regular file and there are exactly two links, Keiko
removes only the reserved name. An editor may have changed the bytes while holding
that file. They remain at the working name and go through the ordinary read, approval
and patch checks. When replacement already succeeded, discarding a lone original
requires its recorded bytes and identity and the complete replacement's file ID and
bytes. A missing working name after deletion requires a committed deletion receipt.
A verified exclusive creation with only the temporary name still locked counts as
applied. Failed withdrawal of an earlier creation still counts as incomplete rollback.

A held name or an unproven record stays pending. Only the authorized target receives
the validated reserved basename. A lost or unreadable locator may make even that name
unavailable. The Activity Log receives counts and failure categories. This maintenance
never scans directories. Checks and unlink remain separate filesystem operations.

A scanner may hold the private Windows write file after publication failed. Its removal
gets one immediate retry with a fresh identity check. A retained single-link temporary
counts as pending cleanup. Reporting that no edit was applied additionally requires proof
of the original destination and bytes, or confirmed absence for a creation. A published
or unproven change still follows the rollback and review rules.

For Windows replacement the writer keeps the original under a hard link and replaces the
target in one rename. The old file stays at its name until publication. A read handle pins
the flushed replacement across the rename. The writer compares its bytes with the intended
text before publication. It verifies that the final name is a regular single-link file with
the device and file ID of the pinned file and the exact
intended bytes, read through one guarded descriptor. Publication does not depend on
timestamps surviving the rename. A fresh full snapshot binds rollback. If proof fails,
the writer keeps the retained original for review. A crash before publication can leave
an extra link to the intact original.

Before undoing a creation or modification the writer verifies the published file's identity
and bytes. To undo a Windows replacement it also pins and verifies the retained original,
then restores it with a single replacing rename and repeats the identity and byte checks
at the target. A refused rename keeps the published file in place and the retained original
available. The identity checks and the rename remain separate operations. A changed file
observed before restoration prevents that rename. Restoring a deletion requires a vacant name. The
writer refuses to replace or remove a source that it cannot retain. Another effect on a deletion source in the same patch is
refused. An incomplete restore requires workspace review. Rollback covers files. Empty parent
directories created during the attempt may remain.

When the link operation explicitly reports unavailable support (`ENOTSUP`, `EOPNOTSUPP` or
`ENOSYS`), Windows refuses replacement of an existing file to avoid vacating its name.
Other operations use a checked same-directory rename for staging, publication and restoration.
It reserves each vacant destination exclusively, verifies the reservation, directory and source
again before the rename, and verifies the moved file's identity and bytes. A moved original joins
rollback before its replacement is published. Permissions, conflicts, other I/O errors or an
unverifiable file do not trigger this fallback. Readers can briefly observe a missing name or an
empty reservation. Node offers no portable atomic no-replace rename, so checking ownership and
renaming remain distinct operations. A process kill in between may leave a reservation for review.

The final live guard commits the patch. Cleanup then discards each retained original independently.
A locked original cannot reverse a committed edit. The Workbench records committed originals
in the digest-only V111 cleanup table before discard. V112 also uses the pre-link records
above for Windows publication. Legacy receipts without a locator can be recovered only
under an authorized access in their scope. The writer checks identity and bytes again.
Missing proof leaves the file for human recovery. A process kill during a multi-file
write can still leave a partial edit.

A process can also end after publication and before the receipt commits. The next start,
run-end sweep or access to that file then removes the original only for a change that replaced
exactly one existing file, and only when its pre-link record proves the publication: the name
holds the very file the writer prepared, with the prepared bytes, and the original is the
recorded file with its recorded bytes. Both files are read again immediately before the
removal, and the original once more after the new file. A change of several files is never decided this way, because a record cannot say
whether the others were reached. Any doubt keeps the copy, and a startup or run-end sweep names
it in the Activity Log by its cleanup id. A publication that failed and returned has its records revoked, so a later
start never removes an original that the person was told Keiko kept. Three cases are removed like a finished edit: a finished edit whose receipt could not be stored;
a process that ends after publication and before the commit of a revocation, which includes a
rollback that had started or failed; and a failed rollback whose revocation could not be
stored.

### D5 — Redaction at the tool-output edge; tool stdout never enters a HarnessEvent

Tool `output` strings are redacted at two points:

1. **Command stdout/stderr** — if output fits under `maxOutputBytes`, `redact(text,
   sensitiveValues)` is called with both the built-in patterns and the values of all non-allowlisted
   parent env vars collected by `collectSensitiveEnvValues`. If the cap is hit, `runCommand`
   returns a constant truncated-output marker instead of a partial raw prefix, so a secret split
   across the cap boundary cannot leak.

   A policy with `outputOverflow: "retain-head-tail"` (governed verification, amended 2026-11-27)
   does not end the command for output volume: `maxOutputBytes` is the size of the retained window,
   each stream keeps a bounded head and tail, and the middle is counted and dropped
   (`retainedByteCount`, `discardedByteCount`). The cut is made on line boundaries and a cut side
   without a newline is dropped whole, so a credential, which never spans a newline, lies wholly in
   the kept text (and is redacted) or wholly in the dropped text. Only bytes past
   `runawayOutputBytes` end the command, with the constant marker above and reason `output-cap`.

   Internal typed Git readers use the existing `credentials-only` output scrub when ordinary
   environment values overlap their protocol or configured identity: remote URL reads and
   machine-parsed refs, revisions, index/tree entries, commit identities and GitHub branch, pull
   request (including the identity projection a pull-request create returns), check and
   issue-closure facts retain context such as
   `GITHUB_REF_TYPE=branch` or an accepted task's commit SHA. Credential names,
   declared credential values and built-in secret patterns remain scrubbed, and child environment
   isolation is unchanged. Machine metadata containing a redaction marker is rejected before
   parsing or hashing; corrupted identities must never become verification facts or permit a push.
   Those machine-parsed readers run with `outputScrub: "machine-metadata"` (U-25, 2026-11-28): the
   same credential scrub, but without the full redactor's source-language projection. That
   projection infers code or YAML from the text itself and fails closed by masking the rest of the
   output; on a ~300-file index listing it hit a stack overflow in the YAML pass, and a tracked
   file named like source (`class A {`) triggers it deterministically, so the metadata read was
   rejected and a healthy commit could never be proved. Most reads on this lane are parsed and
   never shown; the staged paths of the commit draft (seen by the model) and the branch and remote
   names of the worktree snapshot (shown in the action sheet) are shown, and keep the credential
   floor that content a person reads and the model receives keeps. Nothing on this lane is
   evidence or Activity Log content. Content-bearing reads keep the full redactor.
   Comparing content is not showing it (FU-1231-01.4, 2026-12-31): a redacted committed blob differs
   from the working file on every masked line, so the staging approval showed +468/-468 for a change
   Git records as 1/1. `readGitBlobBytesWithin` therefore receives the exact stdout bytes of its
   `cat-file --batch` run through `onStdoutBytes`, verifies each blob against its object id, and its
   caller compares and counts them in memory. The `CommandResult` of that run is never used as text, so
   it takes the credential floor (`machine-metadata`) rather than the full redactor: the one
   content-bearing read that may, on that condition. Blob
   text that is shown passes the default all-environment-value scrub first (`scrubGitBlobText`).
   One other read takes the exact stdout bytes: a push without a GitHub connection lists the
   account's `credential.helper` lines and hands them back to Git unchanged, because a scrubbed line
   would give Git a placeholder as the password. Those bytes only become arguments of that push.
   Nothing the adapter returns or reports carries them; the push's own `CommandResult.args` holds
   them and must not leave the adapter.
   The verification runtime-target probe (`resolveVerificationRuntimeTarget`) uses the `credentials-only` scrub for
   one reason: it runs only a fixed, repository-independent Node metadata script whose output is
   bounded to 1 KiB and parsed against a closed key set, and a host that exports `NODE_VERSION` (the
   official Node container image does) would otherwise have its Node version redacted and the target
   refused; a credential-named value in that output still scrubs and still fails the probe closed.
   Content-bearing blob, patch and CI failure-log readers retain the default all-environment-value
   scrub; the pull-request body reader applies that same scrub to the body text it returns (text the
   scrub would alter is an altered read, never a fact) while the identity envelope around it is a
   typed fact. The one exception is an environment value whose every occurrence, overlapping ones
   included, lies inside Keiko's own compiled-in PR-description attribution: that text is public
   source, so the occurrence discloses nothing, and a GitHub-hosted runner's repository slug and
   server URL otherwise made every body Keiko had written an altered read (PR #4095). An occurrence
   outside the attribution, or one that straddles its boundary, keeps the read altered. An explicitly stricter caller policy remains authoritative; typed
   GitHub reads share their original invocation, byte, deadline and authority budgets.

2. **ToolCallResult.output** — the `WorkspaceToolHost.execute` method returns `output` that is
   already the redacted string from step 1 (or the structured JSON from read/list/patch tools,
   which does not contain raw command output).

Tool stdout does NOT appear in any `HarnessEvent`. The `tool:call:completed` event carries only
`{toolName, toolCallId, durationMs}` — safe metadata (`src/harness/executor.ts:110–115`). The full
`output` string flows into a `{ role: "tool", content: result.output, toolCallId }` ChatMessage that
is added to the context window for the next model call (`src/harness/executor.ts:116`). This means
tool output feeds the model but is not persisted in the audit ledger (issue #10) via the event
stream. The audit ledger receives `RunManifest.events`, which contains only the metadata events; it
does not receive the message array unless explicitly included.

**Broadened `redact()` patterns (additive).** Four common credential shapes and PEM markers were
added to `src/gateway/redaction.ts` (lines 15–19): GitHub tokens (`gh[pousr]_[A-Za-z0-9]{20,}`),
AWS access key IDs (`AKIA[0-9A-Z]{16}`), Slack tokens (`xox[baprs]-[A-Za-z0-9-]{10,}`), Google API
keys (`AIza[0-9A-Za-z_-]{20,}`), and PEM private key blocks
(`-----BEGIN [A-Z ]*PRIVATE KEY-----` through the matching `END` marker). The PEM header-only
fallback still covers truncated output.

The stale comment in `src/harness/emitter.ts` that described broadened redaction as out of scope
for Wave 1 has been updated to reflect that these patterns are now active (line 35).

### D6 — `commandExecutions` counter wired via additive `ToolCallResult.commandExecuted`

`ToolCallResult` gains an optional `commandExecuted?: boolean | undefined` field
(`src/harness/ports.ts:26–27`). This is additive: the field is absent from existing mock
implementations and from all tools except `run_command`, so no existing code path breaks.

In `executor.ts:runOneTool`, after a successful `execute()` call, `if (result.commandExecuted ===
true) ctx.counters.commandExecutions += 1` (`src/harness/executor.ts:107–109`). This makes the
`maxCommandExecutions` limit enforced by `loop.ts:checkToolLimits` live for the first time. Before
this change, the counter was always zero and the check was dead. `run_command` is the only tool
that sets `commandExecuted: true` (`src/tools/registry.ts:206`); all other tools return `false`.

### D7 — Container/process-isolation integration seam deferred to a later wave

OS-level isolation — Docker namespaces, Firecracker micro-VMs, or gVisor — is explicitly deferred.
The `SandboxPolicy` and `ToolHostConfig` types are the integration seam. A later wave that adds
container isolation will:

1. Set `SandboxPolicy.network` to `"none"`.
2. Replace the `SpawnFn` adapter with one that launches the subprocess inside a container or
   restricted namespace.
3. Optionally add `filesystem` and `pid` fields to `SandboxPolicy`.

Tool consumers (`WorkspaceToolHost` callers) depend only on the `ToolPort` interface and
`ToolHostConfig`. They will not need to change when the container layer lands.

## Consequences

### Positive

- The deny-by-default command allowlist guarantees that a model-requested `curl`, `bash`, `rm`,
  or `ssh` command is rejected before any subprocess is created. A new engineer can read
  `DEFAULT_COMMAND_RULES` and know exactly what the model can execute.
- The env allowlist ensures that even if a command makes a network call (Wave 1 limitation), no
  credential is available for exfiltration: no `AWS_SECRET_ACCESS_KEY`, `GITHUB_TOKEN`,
  `DATABASE_URL`, or similar variable is in the child's environment.
- Redaction at the tool-output edge means secrets in command output are scrubbed before they reach
  the model context window, before they reach the harness event stream, and before they reach any
  log or audit ledger.
- `applyEnabled: false` by default means the tools layer cannot write to the repository without an
  explicit operator decision. This is not a configuration mistake waiting to happen — it is the
  only path to write, and it is gated.
- `WorkspaceWriter` as a separate port keeps `WorkspaceFs` read-only (ADR-0005 invariant preserved)
  and makes write-path testing exact: inject a recording writer, assert the exact file writes.
- The patch validation layer rejects unsafe, oversized, binary, out-of-workspace, and conflicting
  diffs before touching the filesystem. Each rejection code is stable and machine-readable; the
  security-auditor and the harness can switch on codes without parsing messages.
- The `SandboxPolicy.network` seam and `SpawnFn` injection mean the container isolation layer can
  be added in a later wave without changing `ToolPort` consumers.
- The `commandExecutions` counter is now live: a model that loops on `run_command` calls will hit
  `maxCommandExecutions` and the harness transitions to `limit-exceeded`, not an infinite loop.

### Negative

- **Network is not isolated in Wave 1.** An allowlisted command can make outbound TCP connections
  if the underlying tool does so. The mitigation — no credentials in the child env and no raw
  interpreter/package-runner defaults — reduces the impact of exfiltration but does not eliminate
  it (hardcoded URLs, timing side-channels). This is the most significant residual risk in this
  wave. It is documented, not hidden.
- **Rollback atomicity is best-effort.** The production patch writer retains each original file
  during replacement or deletion. D4 describes the Windows sharing check, single replacing
  rename and restricted fallback for filesystems without links. Rollback checks the published file's identity
  and contents before removing it. If another writer has changed the file, Keiko preserves
  the competing work and reports incomplete restoration for review. A process kill (OOM, `SIGKILL` from the OS) during rollback can
  leave the working tree in a partially reverted state. The Windows staging records above recover private names.
  They cannot reconstruct a whole multi-file rollback. For
  the regulated environment, the mitigating control is that the developer reviews and commits:
  `git status` exposes any partial write, and the repository's VCS history is the recovery path.
- **Windows termination safety deliberately caps concurrency.** At most three Windows
  `runCommand` children may be live process-wide because each reserves both bounded tree-kill
  escalations from the shared rolling stall budget. A fourth concurrent command waits, bounded and
  unspawned, for a released slot and a funded reservation and is refused before spawn with
  `CommandCapacityError` only when that wait expires; it is never started with weaker descendant containment. The bounded wait
  replaced the immediate denial because ordinary fan-out (a four-read Git snapshot, concurrent
  server requests) otherwise failed every time on Windows (#4068). Callers must still surface the
  ordinary correlated denied outcome rather than retrying in an unbounded loop.
- **Windows grandchild orphaning is bounded, not architecturally eliminated.** `child.kill()`
  terminates the immediate child only; `killGroup` additionally runs
  `taskkill.exe /PID <pid> /T /F` to bound the whole descendant tree (e.g. a test runner that
  forks workers, or — the guaranteed case since issue #3350's `cmd.exe` wrapping — `node.exe`
  running npm under a wrapped `.cmd` target's `cmd.exe`). `taskkill.exe` is an OS binary shipped
  with every supported Windows image, so the earlier justification (`tree-kill` needs a runtime
  npm dependency forbidden by ADR-0001) no longer applies. taskkill now runs SYNCHRONOUSLY to
  completion before the immediate child is signalled (Dimension 5 above), so the window this
  bullet used to describe — a grandchild spawning between signalling and taskkill's snapshot —
  cannot occur; a `taskkill.exe` failure is measured and surfaces as `windowsTreeKill: "failed"`
  rather than being swallowed. `runCommand` validates taskkill and reserves termination capacity
  before spawning, so a stripped image is denied before a tree exists. What remains, narrower than
  that: an admitted taskkill can be removed/refuse later, and a grandchild that spawns AFTER
  taskkill's snapshot but before it exits can still orphan — taskkill enumerates the tree once, it
  does not repeat the scan. See Dimension 5 for the full, current residual list.
- **Bounded unified-diff subset only.** The parser handles the common cases (create, modify,
  delete, standard hunks) but not rename detection, extended git-diff headers, or fuzzy matching.
  A diff produced by a non-standard tool may fail to parse or produce conflicts where a full
  git-apply would succeed.

### Neutral

- The six tools (`read_file`, `list_files`, `inspect_package_scripts`, `run_command`,
  `propose_patch`, `apply_patch`) are the Wave-1 surface. The `ToolPort` interface allows a later
  wave to add tools without changing the harness.
- `ToolHostConfig` merges all knobs (sandbox policy, command rules, patch limits, `applyEnabled`,
  `maxReadBytes`) into a single injectable object so tests can override precisely what they need
  without a full constructor rewrite.
- Synchronous IO in `WorkspaceWriter` mirrors the existing `nodeWorkspaceFs` style. An async port
  is a future option; the synchronous path is adequate for Wave 1's file sizes.

## Alternatives Considered

### Alternative 1: Shell execution with input sanitisation vs. no-shell allowlist

Allow `shell: true` in `spawn` and apply an escaping/sanitisation library to model-supplied
command strings before execution.

- **Pros**: simpler model-facing API (the model produces a shell command string, which is familiar);
  supports shell pipes and redirections natively; many reference implementations use this approach.
- **Cons**: shell injection is a well-documented class of vulnerability (OWASP A03:2021 Injection).
  No sanitiser reliably handles every shell metacharacter across bash, zsh, sh, cmd.exe, and
  PowerShell, especially when the input is from a language model that may produce novel inputs.
  Adding a sanitiser library would also violate ADR-0001's zero-runtime-dependency constraint.
  The surface area of "what can the shell do" is far larger than "what is on the allowlist".
- **Why rejected**: shell execution is incompatible with fail-closed security in a regulated
  environment. The no-shell, deny-by-default allowlist provides a smaller and more legible attack
  surface: a model cannot reach for `curl`/`bash`/`rm`, cannot chain pipes/redirections, and cannot
  trigger metacharacter expansion. We do NOT claim it is OS-level isolation; verification-specific
  `npm`/`npx` paths can still run repository code by design. The model-facing default allowlist
  removes the shell-injection class, the casual-misuse class, and raw interpreter/package-runner
  bypasses of the patch workflow; credential isolation (D2) and redaction (D5) remain defence in
  depth.

### Alternative 2: Full `process.env` passthrough with output redaction vs. name-copied env allowlist

Pass `process.env` to the child process unchanged, and rely solely on `redact()` to scrub secrets
from stdout/stderr.

- **Pros**: simpler implementation (no allowlist to maintain); child tools can access all the env
  vars they might need (e.g. `npm` reading `NPM_TOKEN`, `git` reading `GIT_ASKPASS`); no risk of
  a legitimate tool failing because a needed var is missing.
- **Cons**: the child process has access to every credential in the parent's environment, including
  `ANTHROPIC_API_KEY`, `AWS_SECRET_ACCESS_KEY`, `DATABASE_URL`, and any other secret the Keiko
  process holds. Redaction only catches secrets that match known patterns in captured output; a
  command that uses a credential to authenticate without printing it (e.g. `aws s3 cp`) would never
  be caught. A tool that crashes and writes a credential to a temp file leaves no stdout to redact.
- **Why rejected**: the env allowlist is the primary control; output redaction is defence in depth,
  not the other way around. Passing `process.env` wholesale to an adversarially-influenced
  subprocess violates the principle of least privilege and is incompatible with the regulated
  environment's credential handling requirements.

### Alternative 3: `git apply` / diff library dependency vs. hand-written bounded unified-diff parser

Use a well-tested npm package (`diff`, `patch`, `what-the-diff`) or invoke `git apply` as a
subprocess for patch application.

- **Pros**: complete unified-diff semantics including rename detection, fuzzy context matching, and
  binary patches; less bespoke code to maintain; lower risk of parser bugs.
- **Cons**: any npm dependency violates ADR-0001's zero-runtime-dependency constraint. Invoking
  `git apply` as a subprocess introduces different problems even though `git apply` itself does
  NOT run the `applypatch-msg`/`pre-applypatch`/`post-applypatch` hooks — those are a `git am`
  concern, not `git apply`. The real costs are: (a) it adds another spawned subprocess and an
  uncontrolled write surface outside our `WorkspaceWriter` boundary, so writes bypass the
  path/deny/realpath gates and the audit seam; (b) `git apply` writes directly to the working tree
  with no in-process rollback or per-file buffering, weakening the atomicity and audit guarantees
  of D4; and (c) `git` would need its allowlist widened from read-only to include `apply`, enlarging
  the command attack surface. (Note: a repository CAN still carry malicious hooks that fire on a
  later developer `git commit`/`git am`; our patch path never runs them, but that is an
  argument for keeping write surface inside our controlled boundary, not for shelling out to git.)
- **Why rejected**: the zero-dependency constraint is non-negotiable. The bounded subset of unified
  diff that the Wave-1 use cases require (create, modify, delete; standard hunks) is well-defined
  and implementable in a linear, ReDoS-free parser. Rename detection and fuzzy matching are deferred;
  the parser is transparent and auditable.

### Alternative 4: Extending `WorkspaceFs` with write operations vs. a separate `WorkspaceWriter` port

Add `writeFileUtf8`, `mkdirp`, `remove`, `rename` to the existing `WorkspaceFs` interface
(ADR-0005 D1) rather than defining a new port.

- **Pros**: one port instead of two; simpler dependency graph; callers already hold a `WorkspaceFs`
  reference.
- **Cons**: `WorkspaceFs` was explicitly defined as a read-only port in ADR-0005. Making it
  mutable collapses the distinction between the "read, never write" context-pack layer and the
  "controlled write" patch layer. Any component that receives a `WorkspaceFs` would then implicitly
  have write access; the type system would not enforce "this component is read-only". The
  security auditor would need to inspect every `WorkspaceFs` call site to determine whether writes
  are possible. A separate `WorkspaceWriter` port makes write access explicit in the type system:
  a component that does not receive a `WorkspaceWriter` cannot write, by construction.
- **Why rejected**: write access is a security-sensitive capability. Making it opt-in via a separate
  port (rather than opt-out via a read-only subtype) is the correct direction for least-privilege
  design. ADR-0005's read-only invariant is preserved.

### Alternative 5: Enforcing container isolation now vs. documenting the boundary and seam

Require container isolation (e.g. Docker `--network=none --read-only --tmpfs /tmp`) as a
precondition for Wave 1, and block the issue until the operator infrastructure is in place.

- **Pros**: eliminates the network non-isolation limitation from day one; provides OS-enforced
  filesystem isolation in addition to the lexical path checks; satisfies the "fail-closed" mandate
  more completely.
- **Cons**: requires operator infrastructure (Docker, a CI/CD setup that grants the Keiko process
  permission to create containers, port mapping for any network-accessible service the tools need)
  that is outside the scope of a TypeScript library. Blocking Wave-1 delivery on infrastructure
  readiness delays the `commandExecutions` counter, the `WorkspaceWriter` port, and the patch
  workflow — all of which are needed regardless of isolation level. The `ToolPort` interface
  (ADR-0004) can be served by a container-wrapped implementation without changing any consumer.
- **Why rejected**: the container layer is a deployment concern, not a library-layer concern. The
  `SandboxPolicy.network` seam and injectable `SpawnFn` are specifically designed so the container
  layer arrives without a redesign. Blocking on infrastructure would make this ADR obsolete before
  it was accepted. The honest documentation of the Wave-1 limitation (D2, Dimension 4) is preferable
  to an overclaimed guarantee.

### Alternative 6: OS-owned SystemRoot identity vs. trusting a shaped environment path (PR #3355 review, finding T19)

The first trusted-System32 resolver accepted a drive-absolute `SystemRoot`/`WINDIR` once its shape
was canonical and the requested binary existed. That is insufficient: an accepted task may control
the process environment and create `C:\workspace\fake-windows\System32\cmd.exe`, or select a junction,
without writing to the real Windows directory. Treating that capability as equivalent to already
owning the host contradicted the workspace trust boundary and failed open.

**Rejected — spawn PowerShell to call `GetSystemDirectoryW`.** The verifier binary must itself be
located before the candidate is trusted, making the bootstrap circular. It also adds another process
surface and a cold synchronous spawn to process-tree termination.

**Rejected — hard-code `C:\Windows`.** This fails every genuine Windows installation whose OS root
is on another drive.

**Decision — compare filesystem object identity with the OS object-manager root.** Windows maintains
the live OS-root symbolic link as `\SystemRoot` in the object-manager namespace. The Win32
`\\?\GLOBALROOT` escape reaches that namespace independently of `SystemRoot`, `WINDIR`, PATH, drive
mappings, and the workspace. On win32 the resolver therefore:

1. validates the candidate's canonical drive-absolute shape;
2. resolves it and requires case-insensitive realpath-text equality, rejecting a symlink or junction
   at the final component or any ancestor;
3. compares its BigInt filesystem device/file identity with `\\?\GLOBALROOT\SystemRoot`; and
4. uses `lstat` plus native-realpath equality to require a regular System32 binary that is neither a
   final symlink nor a redirect to another name, then returns the validated conventional drive path
   for execution. `\\?\GLOBALROOT\SystemRoot` remains the identity oracle only: Node's
   `CreateProcessW` bridge rejects that object-manager spelling as an image path with `EINVAL`.

An unreadable identity, zero/unsupported identity fields, a missing root, a fabricated directory,
or a symlink/junction redirect all fail closed as `WindowsSystemDirectoryError`. Comparing
identity, not path text, supports a genuine non-`C:` Windows installation without trusting an
arbitrary environment path. The returned candidate has already passed the canonical-shape,
symlink/redirect, and OS-identity checks at verification time. The decision remains point-in-time:
Node's spawn API takes an executable path and cannot bind `CreateProcessW` to the filesystem handle
that was inspected.
Repeating `realpath` after the identity match would still return a mutable string and must not be
presented as closing that race. Immediate-spawn callers resolve at their execution boundary to
minimize the window. Installed launchers that persist the identity-approved path cannot do that and
retain the Windows ACL/replacement residual between installation and execution; the stored string
is not a durable filesystem capability. Exploiting either residual requires the ability to replace
the genuine identity-approved OS root or its System32 binary after verification. A workspace-only
fake root or ancestor junction fails at the identity decision, and a final binary symlink or other
redirect to another name fails at the binary check. Node does not expose the raw Windows reparse
attribute through `Stats`, so this contract does not claim to classify a non-redirecting custom
reparse tag. The production check performs no verifier spawn and emits no path or environment value
in its error; callers retain their existing body-free security/termination evidence.

This is a whole-class executable contract, not only the command sandbox's rule. CLI launcher
generation, lifecycle browser opening, portable legacy-launcher cleanup and native failure alerts,
server Authenticode probes, shortcut helpers, and Git/LSP runtime probes resolve known Windows
system executables through the same authoritative helper. A fail-soft surface may keep its primary
operation available, but it must emit a correlated, body-free event that distinguishes an untrusted
root from an unavailable or unprovable system binary; it may not collapse either into a generic
stderr-only notice.

## Related

- ADR-0001: Project Foundation and Toolchain — zero-runtime-dependency constraint (load-bearing
  for this ADR); `src/tools/` module location; strict TypeScript/ESM/LOC limits.
- ADR-0002: CI and Supply-Chain Security Baseline — no new runtime deps; CodeQL
  `javascript-typescript` taint analysis (the `resolveWithinWorkspace` return value is the only
  path handed to `WorkspaceWriter`; the `redact()` output is the only string in `ToolCallResult.output`).
- ADR-0003: Model Gateway Boundary — `redact()` helper reused and extended; typed-error pattern
  mirrored in `src/tools/errors.ts`.
- ADR-0004: Agent Harness Boundary and State Machine — `ToolPort` interface implemented here;
  `commandExecutions` counter wired (the dead `checkToolLimits` guard is now live);
  `applyEnabled: false` default satisfies the "patch never auto-applied" guarantee of D8.
- ADR-0005: Repository Context and Workspace Access Layer — `WorkspaceFs` stays read-only;
  `resolveWithinWorkspace` and `isDenied` reused as the path-safety gate for all patch targets;
  `readWorkspaceFile` and `discoverWithStats` are the read path for `read_file` and `list_files`.
- Issue #6: Safe tool execution, sandboxed command boundary, and patch workflow.
- Issue #10: Audit ledger — consumes `RunManifest.events`; tool stdout flows into ChatMessage, not
  HarnessEvents; the audit ledger will not persist raw tool output unless issue #10 explicitly adds
  a message-array snapshot to the manifest.
- OWASP Command Injection: https://owasp.org/www-community/attacks/Command_Injection
- OWASP Path Traversal: https://owasp.org/www-community/attacks/Path_Traversal
- Node.js child_process security: https://nodejs.org/api/child_process.html#security-considerations

## Date

2026-05-29
