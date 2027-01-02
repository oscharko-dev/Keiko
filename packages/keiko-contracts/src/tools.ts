// Tool-layer contract types and frozen default tables (env allowlist, command rules,
// sandbox policy, limits, host config). No runtime logic lives here — the
// `resolveToolHostConfig` helper stays in src/tools/types.ts because it is layer logic, not a
// contract. `readonly` everywhere; optional props are `| undefined` because
// exactOptionalPropertyTypes is on. Imports end `.js`, double quotes, `type` keyword.

import type { CatalogToolPort } from "./governed-tool-bridge.js";
import type { ToolDefinition } from "./gateway.js";
import type { ContextToolObservation } from "./context-observations.js";
import { deepFreeze } from "./deep-freeze.js";
import { GOVERNED_PATCH_MAX_BYTES } from "./patch-limits.js";

// The one shared per-patch byte bound, re-exported next to `PatchLimits` for its consumers (#4110).
export { GOVERNED_PATCH_MAX_BYTES };

// ─── Sandbox policy (the 5 documented, inspectable dimensions) ───────────────────

// `"none"` is now OS/container-enforced: keiko-sandbox wraps a `network: "none"` run in a deny-by-
// default egress boundary at the keiko-tools spawn boundary (ADR-0043), and a host that cannot enforce
// it fails the command closed. `"inherit"` stays the default for the read-only command tools; a caller
// that executes untrusted code opts into `"none"` explicitly, WITHOUT any consumer change.
//
// A long-lived coding sidecar (ADR-0043 D11-D14, Issue #2951) is a third shape: neither fully
// inherited nor fully denied, it must reach exactly one loopback destination — Keiko's own
// authenticated gateway/BFF — for its whole lifetime. `NetworkGatewayPolicy` is deliberately NOT a
// general allowlist: a single loopback host and a single port, nothing else is expressible. A host
// with no backend that can bind a child to exactly that destination fails the run closed rather than
// silently widening to "inherit" or narrowing to the unusable "none".
//
// `NetworkGatewayPolicy` is deliberately NOT folded into `NetworkPolicy` below. `NetworkPolicy` is
// `SandboxPolicy.network` — the general keiko-tools spawn-boundary type that every command-execution
// caller (keiko-verification, the git/registry tool lanes, …) reads with an exhaustive `=== "none"` /
// `!== "none"` check (see keiko-tools/src/exec.ts's resolveSpawnTarget). Widening that union to
// include an object variant would make `!== "none"` true for a gateway policy too and silently spawn
// it on the INHERITED (unconfined) path — a fail-open hole in a trust boundary this type does not
// otherwise reach. Only the keiko-sandbox planning layer (`IsolatedRunPlan.network`, exported there as
// `IsolatedRunNetworkPolicy`) accepts the gateway shape; it is a long-lived coding-sidecar concept,
// never constructed by a `SandboxPolicy`.
export interface NetworkGatewayPolicy {
  readonly mode: "gateway";
  readonly host: "127.0.0.1" | "::1";
  readonly port: number;
}

export type NetworkPolicy = "inherit" | "none";

const NETWORK_GATEWAY_POLICY_KEYS = new Set(["mode", "host", "port"]);

function ownNetworkGatewayPolicyData(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return undefined;
  const descriptors = Object.getOwnPropertyDescriptors(value);
  if (Reflect.ownKeys(descriptors).length !== NETWORK_GATEWAY_POLICY_KEYS.size) return undefined;
  const entries = Object.entries(descriptors);
  if (
    !entries.every(
      ([key, descriptor]) =>
        NETWORK_GATEWAY_POLICY_KEYS.has(key) && Object.hasOwn(descriptor, "value"),
    )
  ) {
    return undefined;
  }
  return Object.fromEntries(entries.map(([key, descriptor]) => [key, descriptor.value as unknown]));
}

function networkGatewayPolicyData(value: unknown): Record<string, unknown> | undefined {
  try {
    return ownNetworkGatewayPolicyData(value);
  } catch {
    return undefined;
  }
}

export function copyNetworkGatewayPolicy(value: unknown): NetworkGatewayPolicy | undefined {
  const record = networkGatewayPolicyData(value);
  if (record?.mode !== "gateway") return undefined;
  const host = record.host;
  const port = record.port;
  if (
    (host !== "127.0.0.1" && host !== "::1") ||
    typeof port !== "number" ||
    !Number.isSafeInteger(port) ||
    port <= 0 ||
    port > 65_535
  ) {
    return undefined;
  }
  return Object.freeze({ mode: "gateway", host, port });
}

// Structural guard, not a coercion: true only for a value shaped exactly like a
// `NetworkGatewayPolicy` — a loopback host, an in-range TCP port, and no other fields. A
// non-loopback host, a missing/fractional/out-of-range port, or an extra field is rejected, never
// widened or truncated into something that would look valid.
export function isValidNetworkGatewayPolicy(value: unknown): value is NetworkGatewayPolicy {
  return copyNetworkGatewayPolicy(value) !== undefined;
}

export type FilesystemPolicy = "inherit" | "execution-root";

// What the spawn boundary does with output past `SandboxPolicy.maxOutputBytes`.
export type OutputOverflowPolicy = "terminate" | "retain-head-tail";

// How the spawn boundary supplies HOME/USERPROFILE to the child.
//   "ephemeral" — the default (ADR-0006 D2 Dimension 1 / C5): an empty per-run directory, so a
//                 home-dir credential lookup (~/.npmrc, ~/.aws, ~/.git-credentials) resolves to
//                 nothing.
//   "inherit"   — the parent's own HOME, and ONLY for the two governed git lanes that cannot
//                 function without it (commit identity + signing configuration; remote
//                 authentication). Both lanes must also list HOME on `envAllowlist`; a lane that
//                 asks to inherit an absent/empty HOME falls back to "ephemeral" so the child is
//                 never left without a home directory.
export type HomeIsolation = "ephemeral" | "inherit";

export type OutputScrubMode =
  "every-non-allowlisted-value" | "credentials-only" | "machine-metadata";

export interface SandboxPolicy {
  // Names (never values) of parent env vars allowed to reach the child. No credential-bearing
  // var is ever listed here; the child env is built by name-copy, never `...process.env`.
  readonly envAllowlist: readonly string[];
  // See NetworkPolicy: documented, not yet OS-enforced in Wave 1.
  readonly network: NetworkPolicy;
  // Optional stronger filesystem boundary for untrusted-code execution. The default/inherited tool
  // path leaves filesystem behaviour unchanged; assured execution sets this to "execution-root" and
  // requires an attested backend before surfacing apply-ready generated tests.
  readonly filesystem?: FilesystemPolicy | undefined;
  // Names (never values) of CREDENTIAL-bearing parent env vars the child may inherit. Deliberately a
  // SECOND list rather than more entries on `envAllowlist`: the spawn boundary derives its output
  // scrub set from "everything not on envAllowlist", so a credential listed here is forwarded to the
  // child AND still scrubbed from the captured stdout/stderr. Absent means "no credential reaches
  // the child" — the default for every lane except governed remote delivery.
  readonly credentialEnvAllowlist?: readonly string[] | undefined;
  // Fixed name→value pairs the boundary sets on the child AFTER the name-copy, so a lane can pin
  // fail-closed, deterministic behaviour (no interactive credential prompt, no pager, C locale)
  // instead of inheriting whatever the parent happened to carry. Never a way to reach HOME: the
  // home-isolation decision below is applied last and always wins.
  readonly pinnedEnv?: Readonly<Record<string, string>> | undefined;
  // Defaults to "ephemeral" when absent.
  readonly homeIsolation?: HomeIsolation | undefined;
  // Which parent env VALUES the spawn boundary scrubs out of captured stdout/stderr.
  //   "every-non-allowlisted-value" (default, absent): the value of every parent var not on
  //     `envAllowlist` (plus every credential) is replaced with the redaction marker. Right for a
  //     command whose output is diagnostic — a stray secret must never survive into evidence.
  //   "credentials-only": only credential values are scrubbed — the governed credential names, any
  //     name that looks credential-bearing, and `credentialEnvAllowlist` — while ordinary context
  //     values survive. For governed reads whose stdout IS transient source data: configured
  //     remote URLs and GitHub issue provenance legitimately contain an owner/repository name, which is
  //     also what a CI runner puts in GITHUB_REPOSITORY, what a user is called in USER, what a
  //     shell exports in a dozen harmless variables. Under the default mode such a read came back
  //     as `https://github.com/[REDACTED].git` and every consumer addressed a repository that does
  //     not exist. Never a way to leak a token: the shape-based redaction always applies too.
  //   "machine-metadata": the same credential scrub as "credentials-only" (credential values and
  //     credential shapes), but WITHOUT the source-language projection the full redactor applies to
  //     prose. For typed readers whose stdout is closed machine data: mostly parsed and never shown
  //     (index stat, index/tree listings, object ids); a few results (staged paths, branch and
  //     remote names) are shown and keep the credential floor. The projection infers code or YAML from the
  //     text itself and fails closed by masking the rest of the output, so a tracked file named
  //     like source (`class A {`) or a YAML parse that overflowed the stack on a 300-file listing
  //     turned a healthy read into "git metadata was redacted" and made a commit impossible (U-25).
  //     One batch blob read also takes it although it carries content: its text result is discarded
  //     and only the raw bytes are compared in memory (ADR-0006 D5).
  readonly outputScrub?: OutputScrubMode | undefined;
  // Hard cap on combined stdout+stderr bytes buffered before the child is killed (flood guard).
  // With `outputOverflow: "retain-head-tail"` it is instead the size of the RETAINED window: the
  // child keeps running past it and only the middle of its output is dropped.
  readonly maxOutputBytes: number;
  // What happens when the child writes more than `maxOutputBytes`. Absent / "terminate" keeps the
  // flood guard above (kill the child, report `truncated`). "retain-head-tail" never ends a healthy
  // command for output volume: it keeps a bounded head and tail of each stream, counts and discards
  // the rest, and lets the command run to its own exit code (verification: a passing but chatty
  // suite must verify). Only `runawayOutputBytes` ends such a command.
  readonly outputOverflow?: OutputOverflowPolicy | undefined;
  // The absolute ceiling, in bytes arrived across stdout+stderr, at which a "retain-head-tail"
  // command is a runaway and is terminated (reason `output-cap`, result `truncated`). Ignored by
  // "terminate"; absent means 1 GiB. Memory stays bounded by `maxOutputBytes` regardless of this value.
  readonly runawayOutputBytes?: number | undefined;
  // Default per-command wall-time before SIGTERM/SIGKILL.
  readonly defaultTimeoutMs: number;
  // Grace period between SIGTERM and SIGKILL on timeout/abort.
  readonly terminationGraceMs: number;
}

// Cross-platform name allowlist. Only names that are PRESENT in the parent are copied, so an
// absent Windows var on POSIX (or vice versa) is simply skipped.
//
// HOME and USERPROFILE are deliberately ABSENT (C5). Forwarding the developer's real home would let
// a subprocess read ~/.npmrc (npm tokens), ~/.git-credentials, and ~/.aws/… by standard home-dir
// lookup. runCommand instead injects an ephemeral, EMPTY per-run dir as HOME/USERPROFILE so those
// lookups resolve to nothing (ADR-0006 D2 Dimension 1).
export const DEFAULT_ENV_ALLOWLIST: readonly string[] = Object.freeze([
  "PATH",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "TZ",
  "TERM",
  "TMPDIR",
  // Windows essentials so spawned tools resolve the shell-less executable correctly.
  "SystemRoot",
  "SystemDrive",
  "PATHEXT",
  "COMSPEC",
  "NUMBER_OF_PROCESSORS",
  "WINDIR",
]);

export const DEFAULT_SANDBOX_POLICY: SandboxPolicy = {
  envAllowlist: DEFAULT_ENV_ALLOWLIST,
  // `"inherit"` stays the default for the read-only command tools. A caller that executes UNTRUSTED
  // code (e.g. the #1202 assured pre-filter) passes `network: "none"` explicitly; keiko-sandbox then
  // wraps the spawn in an OS/container egress boundary, so `"none"` is now HONOURED, not merely
  // documented (ADR-0043). Leaving the default at `"inherit"` keeps the blast radius minimal.
  network: "inherit",
  maxOutputBytes: 262_144,
  defaultTimeoutMs: 30_000,
  terminationGraceMs: 2_000,
} as const;

// ─── Governed tools that wait for a human decision ─────────────────────────────────
// How long a governed tool call may wait in place for a decision only a local human can make: the
// approval of a stage, commit, push or pull-request proposal, or an ADR-0147 package-script trust
// grant inside the verification tool. One value bounds every layer such a call crosses: the
// server's approval challenge ceiling and the waits themselves, the catalog budget the tool is
// settled at (its own work budget, this wait and the settlement grace), the sidecar tool bridge's
// deadline and the generated plugin client's timeout, each outliving the one before it. A fixed
// 30 s budget cut a waiting approval off long before its own approval ceiling (PR #3452, F44).
export const GOVERNED_TOOL_HUMAN_DECISION_WAIT_MS = 60 * 60 * 1_000; // Owner decision 2026-11-24: 60 minutes.
export const GOVERNED_TOOL_SETTLEMENT_GRACE_MS = 15_000;
export const GOVERNED_APPROVAL_TOOL_MAX_DURATION_MS =
  DEFAULT_SANDBOX_POLICY.defaultTimeoutMs +
  GOVERNED_TOOL_HUMAN_DECISION_WAIT_MS +
  GOVERNED_TOOL_SETTLEMENT_GRACE_MS;

// ─── Governed git delivery work ──────────────────────────────────────────────────────
// The settlement budget of a redeemed delivery proposal (`keiko.git.execute`: stage, unstage, commit,
// push, pull request). Such a call runs many git subprocesses, each already bounded by its own
// command timeout (a staging hash of a large file by one in proportion to its size) and cancelled by
// Stop or authority revocation, so its catalog budget is only a runaway backstop. A fixed 30 s, and
// later ten-minute, budget ended healthy work: a supported 6 GiB file at 10 MiB/s needs 614 s for one
// hash pass alone, inside the 674 s the hash itself is allowed (work-ending limits, owner decision
// 2026-11-24: a fixed bound that ends healthy work is a defect). The backstop is therefore the
// longest run the product can authorize, eight hours (`MAX_RUNTIME_MAX_DURATION_MINUTES`, pinned
// against it in the contract tests): the call can never outlive its Authority Envelope, whose expiry
// (`context.deadlineAt`) still ends it earlier, and a staging deadline that scales with file size is
// never cut by a shorter outer one. It is not the global default.
//
// The governed Git read tools (`keiko_git_status`, `keiko_git_diff`) share this budget. A raw
// status is a sequence of Git processes (one per index, tree, attribute and hash read), and on a
// host whose process creation is slow (Windows with a real-time scanner, W-4: ~14 s for one status
// of a six-file repository) the fixed 30 s sandbox default ended healthy work. The same raw scan
// streams a whole tracked large file whose index stat no longer matches, so a supported 6 GiB file
// at 10 MiB/s needs 614.4 s for that read alone and a ten-minute budget cut it (PR #4573 review).
// Hang protection stays where it belongs: every Git process keeps its own `defaultTimeoutMs`, and
// the scan is bounded in paths and bytes.
export const GOVERNED_GIT_TOOL_MAX_DURATION_MS = 8 * 60 * 60 * 1_000;

// ─── Workspace scans ────────────────────────────────────────────────────────────────
// `keiko_repository_search` and `keiko_workspace_discover` walk the whole project and read it file
// by file through the contained, identity-checked reader, so their time grows with the project:
// 100,000 small files took 32 s on a fast Linux disk and about 70 s on Windows with a real-time
// scanner. The 30 s command default ended such a search before it reached its match (same
// work-ending-limits decision as the Git reads). The walk is finite and keeps no file contents, Stop
// and authority revocation cancel it, and the Authority Envelope's expiry still ends it earlier, so
// this is only a runaway backstop.
export const GOVERNED_WORKSPACE_SCAN_TOOL_MAX_DURATION_MS = GOVERNED_GIT_TOOL_MAX_DURATION_MS;

// ─── Governed git lanes: the two credential-capable env profiles ─────────────────
//
// The fully isolated default above is correct for every tool that runs ON the workspace. It is NOT
// correct for the two governed git lanes that must act AS the local human against their own
// machine and their own remote: with an empty HOME, `git commit` cannot see the user's identity or
// signing configuration, and `git push` / `gh api` have no SSH agent, no ~/.ssh, no credential
// helper and no gh configuration — so governed delivery cannot authenticate at all.
//
// These profiles are the SANCTIONED lane for that, and they deliberately mirror the credential
// grant the product already ships for clone/fetch/pull (keiko-git `networkGitEnv`): the account and
// agent state normal git credentials need, and nothing else. They do NOT spread the parent
// environment, they never widen the command allowlists, and they leave every hard denial (no direct
// push to a protected branch, no force push, no admin bypass, no finding dismissal) untouched —
// those are enforced by policy packs and argv builders, not by the child's environment.

// Account/agent state shared by both governed git lanes. `EMAIL` and the GIT_AUTHOR_/GIT_COMMITTER_
// name+email pairs are how a user configures identity through the environment instead of a config
// file. The matching *_DATE names are deliberately ABSENT: a commit timestamp is evidence, and an
// ambient env var must not be able to backdate it.
const GOVERNED_GIT_ACCOUNT_ENV: readonly string[] = Object.freeze([
  "HOME",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_STATE_HOME",
  "XDG_RUNTIME_DIR",
  "GNUPGHOME",
  "SSH_AUTH_SOCK",
  "SSH_AGENT_PID",
  "USER",
  "USERNAME",
  "LOGNAME",
  "EMAIL",
  "GIT_AUTHOR_NAME",
  "GIT_AUTHOR_EMAIL",
  "GIT_COMMITTER_NAME",
  "GIT_COMMITTER_EMAIL",
]);

// Lane 1 — governed LOCAL mutations (branch/stage/unstage/commit/recovery). Needs the user's git
// identity and signing configuration (~/.gitconfig, ~/.gnupg, an SSH signing agent) so that a
// repository configured for signed commits actually produces one, and a commit that cannot be
// signed FAILS instead of silently landing unsigned. No credential token: this lane never egresses.
const GOVERNED_GIT_IDENTITY_ENV_ALLOWLIST: readonly string[] = Object.freeze([
  ...DEFAULT_ENV_ALLOWLIST,
  "HOME",
  "USERPROFILE",
  ...GOVERNED_GIT_ACCOUNT_ENV,
]);

// Lane 2 — governed REMOTE delivery (`git push` to a remote that is not hosted GitHub, with the
// person's own credential helpers; pull requests and merges go through the GitHub connection and
// spawn no `gh`). Adds gh's non-secret host/config selectors on top of the account state, because a
// person's helper may be `gh auth git-credential`.
export const GOVERNED_GIT_REMOTE_ENV_ALLOWLIST: readonly string[] = Object.freeze([
  ...GOVERNED_GIT_IDENTITY_ENV_ALLOWLIST,
  "GH_HOST",
  "GH_CONFIG_DIR",
]);

// Credential-bearing names for lane 2 ONLY. Kept off `envAllowlist` on purpose so the spawn
// boundary keeps their values in its output scrub set: a credential helper may print a token back in
// an error, and that string must never reach a classifier, an error, an evidence record or a
// diagnostic. Keiko forwards the NAME and never reads, stores, or logs the value.
export const GOVERNED_GIT_REMOTE_CREDENTIAL_ENV_ALLOWLIST: readonly string[] = Object.freeze([
  "GH_TOKEN",
  "GITHUB_TOKEN",
  "GH_ENTERPRISE_TOKEN",
  "GITHUB_ENTERPRISE_TOKEN",
]);

// Pins shared by both governed git lanes: never page (a pager blocks the bounded spawn), never open
// an interactive terminal prompt (a missing credential must FAIL CLOSED, not hang), and pin the C
// locale so the outcome classifiers keep matching git's/gh's English status phrases on a localized
// host.
const GOVERNED_GIT_PINNED_ENV: Readonly<Record<string, string>> = Object.freeze({
  GIT_TERMINAL_PROMPT: "0",
  GIT_PAGER: "cat",
  PAGER: "cat",
  LC_ALL: "C",
});

// Additional lane-2 pins, mirroring keiko-git `networkGitEnv`: every askpass/GUI credential prompt
// is disabled (the platform null device is a non-executable path, so the helper fails; GIT_ASKPASS
// also outranks a `core.askPass` from any config scope, and git then falls back to the
// already-disabled terminal prompt), and SSH runs in batch mode with no first-use host-key trust,
// so an unknown or changed host key fails closed.
//
// `networkGitEnv` additionally sets GIT_CONFIG_NOSYSTEM; this lane deliberately does NOT. On several
// platforms the SYSTEM git config is where the platform credential helper is declared (macOS ships
// `credential.helper = osxkeychain` there), so suppressing that scope would disable exactly the
// credentials this lane exists to use. Nothing fail-closed depends on it: the prompt pins above
// outrank every config scope.

// Mirrors keiko-git's `devNullPath` (packages/keiko-git/src/env.ts): the null device is
// `/dev/null` on POSIX and the reserved device name `NUL` on Windows — the literal string
// "/dev/null" is not a valid Windows path, so pinning it unconditionally there relied on an
// incidental "file not found" failure instead of the platform's own null device (KEIKO-0717).
// keiko-contracts is the ADR-0019 leaf package and must not import keiko-git (direction-1), so the
// primitive is duplicated here rather than shared. keiko-tools sits above both packages and pins
// this table against keiko-git's `networkGitEnv()` for every key they both declare in
// packages/keiko-tools/src/git-env-parity.test.ts, so the two copies cannot silently drift.
function devNullPath(platform: NodeJS.Platform = process.platform): string {
  return platform === "win32" ? "NUL" : "/dev/null";
}

export const GOVERNED_GIT_REMOTE_PINNED_ENV: Readonly<Record<string, string>> = Object.freeze({
  ...GOVERNED_GIT_PINNED_ENV,
  GIT_ASKPASS: devNullPath(),
  SSH_ASKPASS: devNullPath(),
  SSH_ASKPASS_REQUIRE: "never",
  GCM_INTERACTIVE: "never",
  GIT_SSH_COMMAND:
    "ssh -oBatchMode=yes -oStrictHostKeyChecking=yes -oNumberOfPasswordPrompts=0 -oKbdInteractiveAuthentication=no -oPasswordAuthentication=no",
});

export const GOVERNED_GIT_IDENTITY_SANDBOX_POLICY: SandboxPolicy = {
  ...DEFAULT_SANDBOX_POLICY,
  envAllowlist: GOVERNED_GIT_IDENTITY_ENV_ALLOWLIST,
  pinnedEnv: GOVERNED_GIT_PINNED_ENV,
  homeIsolation: "inherit",
} as const;

export const GOVERNED_GIT_REMOTE_SANDBOX_POLICY: SandboxPolicy = {
  ...DEFAULT_SANDBOX_POLICY,
  envAllowlist: GOVERNED_GIT_REMOTE_ENV_ALLOWLIST,
  credentialEnvAllowlist: GOVERNED_GIT_REMOTE_CREDENTIAL_ENV_ALLOWLIST,
  pinnedEnv: GOVERNED_GIT_REMOTE_PINNED_ENV,
  homeIsolation: "inherit",
} as const;

// ─── Sandbox enforcement attestation (ADR-0043, keiko-sandbox) ───────────────────
// Which OS/container primitive actually wrapped a `network: "none"` command and whether egress was
// enforced for that run. keiko-sandbox produces this; keiko-tools records it on the CommandResult and
// the redacted audit metadata so keiko-verification's HONEST `enforced` network flag derives from a
// real run rather than a hardcoded constant. Content-free: an enum, a boolean, and the platform name.
export type SandboxBackend =
  | "bubblewrap"
  | "unshare"
  | "seatbelt"
  | "container-docker"
  | "container-podman"
  // #4496 (ADR-0043 D21): the verified Windows runtime supervisor runs the step in a per-run
  // AppContainer without any network capability, inside a kill-on-close Job Object.
  | "windows-appcontainer"
  | "none";

export const SANDBOX_BACKENDS: readonly SandboxBackend[] = Object.freeze([
  "bubblewrap",
  "unshare",
  "seatbelt",
  "container-docker",
  "container-podman",
  "windows-appcontainer",
  "none",
]);

/**
 * A drive letter naming one granted directory for one step (#4496). No capability Windows grants
 * an AppContainer lists `C:\` or `C:\Users`, and Node.js and Java resolve a path by walking every
 * parent of it; through `X:` the walk starts at the granted directory itself.
 */
export interface WindowsStepDrive {
  /** The granted directory, as granted. */
  readonly root: string;
  /** Its letter, such as `"K:"`. */
  readonly drive: string;
}

/** A private copy of the pinned Windows runtime supervisor for one step (#4496). */
export interface WindowsStepSupervisorCopy {
  readonly path: string;
  /** The step's granted directories by drive letter; a step names them only so. */
  readonly drives: readonly WindowsStepDrive[];
  /** Removes the copy and the drive letters; called once, after the step settled or failed. */
  readonly release: () => void;
  /** Only true after release confirmed removal of every mapping this copy created. */
  readonly drivesReleased?: () => boolean;
  /**
   * Records the supervisor's refusal by its closed code, and whether the step had already started;
   * called at most once, before the step settles (#4492).
   */
  readonly refused: (code: number, launched: boolean) => void;
}

/** A verified private supervisor copy awaiting the step's final workspace grants. */
export interface PreparedWindowsStepSupervisorCopy {
  readonly acquire: (grantedRoots: readonly string[]) => WindowsStepSupervisorCopy;
  /** Removes the unused copy if the step was cancelled or its final admission failed. */
  readonly discard: () => Promise<void>;
}

/**
 * What keiko-tools decided for one step about the patched Node.js (#4492), as closed values only:
 * the log carries them, never a path.
 */
export interface WindowsStepNodeDecision {
  /** Whether the step's image is the step Node.js (`node`, or an npm or npx launched through it). */
  readonly image: "step-node" | "resolved";
  /**
   * How `npm` or `npx` started: the install's npm or Keiko's copy of it, each through the step
   * Node.js, or the install's own `.cmd`.
   */
  readonly npmLaunch: "step-node" | "npm-copy" | "install-cmd" | "not-npm";
  /** Why an npm or npx stayed on the install's `.cmd`. */
  readonly npmFallback: "none" | "cli-missing" | "cli-outside-grant";
  /** Whether the step Node.js folder leads the step's `PATH`. */
  readonly pathPrefixed: boolean;
  /** Whether the folder was used; a folder inside the execution root is never trusted. */
  readonly placement: "applied" | "inside-execution-root";
}

/**
 * The patched Node.js the confined steps run (#4492, ADR-0043 D21), verified against its pin by
 * keiko-server before it is offered. Official Node.js 26.13.1 hangs inside an AppContainer on any
 * child with piped stdio (libuv#5181); the patched build does not.
 */
export interface WindowsStepNode {
  /** The folder holding exactly the verified `node.exe`; granted read and execute to the step. */
  readonly directory: string;
  /** The verified `node.exe` inside that folder. */
  readonly executable: string;
  /** Records the launch decision of one step; closed values, never a path. */
  readonly record: (decision: WindowsStepNodeDecision) => void;
}

/**
 * Keiko's own copies of an installed npm, for an install folder a standard user cannot open to an
 * AppContainer: the Node.js installer sets the access list of `C:\Program Files\nodejs` itself, and
 * only an administrator may add to it. `home` is the install folder that holds
 * `node_modules\npm`, by its real path.
 */
export interface WindowsStepNpmCopies {
  /** Whether steps start from the copy at once, because it cured this folder's refusal repeatedly. */
  readonly required: (home: string) => boolean;
  /**
   * The folder of a copy whose content was compared with the install before this step, or `undefined`
   * when none could be made; the step then keeps the install and its refusal.
   */
  readonly copy: (home: string, signal: AbortSignal) => Promise<string | undefined>;
  /** Records that Windows granted the copy where it had refused the install folder that long ago. */
  readonly confirmed: (home: string, refusedMsAgo: number) => void;
}

/**
 * The Windows execution-root backend (#4496, ADR-0043 D21). keiko-server supplies it from the
 * supervisor whose SHA-256 matches its pin, never from `PATH`; its presence is the backend's
 * availability. keiko-tools frames each step to it and ends the step through it.
 */
export interface WindowsStepSupervisor {
  /**
   * A fresh verified copy with a drive letter for each of the step's granted directories; throws
   * when the supervisor no longer matches its pin or no drive letter is free.
   */
  readonly acquire: (grantedRoots: readonly string[]) => WindowsStepSupervisorCopy;
  /** Live Windows runs await custody before resolving the workspace grants they will use. */
  readonly prepare?: (signal: AbortSignal) => Promise<PreparedWindowsStepSupervisorCopy>;
  /** Admitted toolchain directories from which the launcher selects its grants. */
  readonly readRoots: readonly string[];
  /** Each admitted name points to its real directory in readRoots. Names can share a directory. */
  readonly toolchainHomes?:
    Readonly<Partial<Record<"JAVA_HOME" | "MAVEN_HOME" | "M2_HOME", string>>> | undefined;
  /** Records only the number of admitted toolchain directories left out of the step. */
  readonly omittedToolchainRoots?: (count: number) => void;
  /**
   * The person's profile folder by its real path (long names, links resolved); absent when it is
   * unknown, and every step is then refused, since no grant can be shown to stay out of it.
   */
  readonly profile: string | undefined;
  /**
   * The real path of a toolchain folder (the step executable's own and each selected root
   * checked again before the step), or `undefined` when that folder is a drive root, holds or sits in the
   * profile's `.m2` or a credential store, holds a credential-named entry, cannot be listed or is no
   * drive path (#4496). The step is then refused.
   */
  readonly admitReadRoot: (directory: string) => string | undefined;
  /**
   * The person's Maven repository, granted read-only to a step whose executable is Maven's
   * launcher and to no other step (#4492); absent when there is none.
   */
  readonly mavenRepository?: string | undefined;
  /**
   * The verified patched Node.js; absent when the runtime carries none or its bytes miss the pin,
   * and the step then runs exactly as it did without one.
   */
  readonly stepNode?: WindowsStepNode | undefined;
  /** Copies of an installed npm; used only together with the step Node.js. */
  readonly npmCopies?: WindowsStepNpmCopies | undefined;
}

export interface SandboxAttestation {
  // The backend that wrapped the run; `"none"` means no isolation was applied (network: "inherit").
  readonly backend: SandboxBackend;
  // True only when network egress was OS/container-enforced for this run (an outbound connection
  // from the child fails). False for an inherited-network run.
  readonly networkEnforced: boolean;
  // True only when the run was contained to its disposable execution root for writes and host
  // user/runtime sockets were not mounted into the sandbox. False for inherited-network and
  // network-only compatibility runs.
  readonly filesystemEnforced: boolean;
  // node:os platform the decision was made on (e.g. "linux", "darwin", "win32").
  readonly platform: string;
}

// ─── Command allowlist (deny-by-default) ─────────────────────────────────────────

export interface CommandRule {
  readonly executable: string;
  // When set, ONLY these subcommands are allowed (allowlist mode).
  readonly allowedSubcommands?: readonly string[] | undefined;
  // When set (and allowedSubcommands is not), these subcommands are denied (denylist mode).
  readonly deniedSubcommands?: readonly string[] | undefined;
  // Leading flags that consume the NEXT token as their value (e.g. npm `--prefix DIR`, git `-C DIR`).
  // The subcommand resolver skips both the flag and its value so a value cannot masquerade as the
  // subcommand (S-H2): `npm --prefix /x publish` resolves to `publish`, not `/x`.
  readonly valueFlags?: readonly string[] | undefined;
  // Flags that must appear at the start of the argument vector, before the resolved subcommand. This
  // lets callers require invariants such as `npx --no-install <tool>` as policy, not convention.
  readonly requiredLeadingFlags?: readonly string[] | undefined;
  // When true, the argument vector must begin with the resolved subcommand. Useful for CLIs such as
  // npm where arbitrary config flags may consume the following token and make a value masquerade as
  // an allowed subcommand.
  readonly forbidLeadingFlags?: boolean | undefined;
  // Flags that are themselves denied because they execute a transitive shell or arbitrary command
  // (e.g. npm/npx `-c`/`--call`). Presence of any of these anywhere in args denies the invocation.
  readonly denyFlags?: readonly string[] | undefined;
  // Positional arguments that turn an otherwise allowed subcommand into a mutation. Entries are
  // scoped by subcommand so, for example, npm `audit fix` is denied without forbidding a package
  // named "fix" from the read-only `view` command.
  readonly deniedArgumentsBySubcommand?: Readonly<Record<string, readonly string[]>> | undefined;
  // In denylist mode, the resolved first non-flag token MUST be one of these known subcommands;
  // an unrecognized token (e.g. a stray path left by a value-flag bypass) is denied by default.
  readonly knownSubcommands?: readonly string[] | undefined;
}

// Minimal, justified default rules. Everything not listed is denied (deny-by-default).
//
// deepFreeze, not Object.freeze: several fields below already individually wrap their own nested
// array in Object.freeze, but that only protects THOSE specific fields — the rule object itself
// (and any field on it not individually wrapped, e.g. `executable`) was still writable, the same
// bug class command-runner.ts's COMMAND_TASK_RULES already documents and was fixed for
// (KEIKO-0139). The inner Object.freeze calls below are now redundant but harmless.
export const DEFAULT_COMMAND_RULES: readonly CommandRule[] = deepFreeze([
  {
    executable: "npm",
    // Read-only npm only. Mutating/package-installing subcommands are excluded by omission.
    allowedSubcommands: Object.freeze([
      "audit",
      "ls",
      "list",
      "outdated",
      "view",
      "info",
      "help",
      "ping",
    ]),
    forbidLeadingFlags: true,
    // Shell-spawning and scope-shifting flags are denied outright. In particular, leaving
    // `--prefix` parseable lets its value masquerade as an allowed subcommand.
    denyFlags: Object.freeze([
      "-c",
      "--call",
      "--prefix",
      "-g",
      "--global",
      "--location",
      "-w",
      "--workspace",
      "--workspaces",
    ]),
    deniedArgumentsBySubcommand: Object.freeze({ audit: Object.freeze(["fix", "--fix"]) }),
  },
  {
    executable: "git",
    // READ-ONLY git only; push/reset/checkout/commit/merge/rebase/clean/config/remote denied.
    allowedSubcommands: Object.freeze([
      "status",
      "diff",
      "log",
      "show",
      "rev-parse",
      "ls-files",
      "describe",
      "blame",
      "cat-file",
    ]),
    // Global value flags that precede the subcommand (`git -C DIR <sub>`). Skipping them prevents
    // the value (DIR) from being read as the subcommand (S-H2).
    valueFlags: Object.freeze([
      "-C",
      "-c",
      "--git-dir",
      "--work-tree",
      "--namespace",
      "--exec-path",
    ]),
    // Deny git's code-execution / external-driver flags. `git -c diff.external=<cmd> diff` (and
    // --config-env/--ext-diff/--textconv) make git spawn an arbitrary command via its OWN shell,
    // defeating the Node spawn's shell:false; --exec-path redirects git to attacker-supplied sub-binaries.
    // hasDeniedFlag runs BEFORE subcommand resolution and matches both `--flag value` and
    // `--flag=value`.
    // `-C`/--git-dir/--work-tree/--namespace are denied here too. They are not inert location data
    // the way npm's `--prefix` is: they make git operate AS IF launched from that directory,
    // overriding the resolved-in-workspace cwd that exec.ts's spawn boundary relies on, so
    // `git -C /etc log` reads a repository outside the workspace. Workspace escape is a hard,
    // mode-independent denial (AGENTS.md §1). They stay listed as value flags as well, so that
    // subcommand resolution keeps its S-H2 behaviour if this rule is ever copied without the
    // denial. The sibling git rule sets — GIT_WORKTREE_COMMAND_RULES, GIT_MUTATION_COMMAND_RULES,
    // GIT_PUBLISH_COMMAND_RULES and terminal-policy.ts's TERMINAL_COMMAND_RULES/Layer 2 — already
    // denied the same flags; sandbox.test.ts pins that every git rule set keeps denying them.
    // Cross-reference (audit finding #3348): packages/keiko-git/src/runner.ts — the lower-level
    // spawn boundary this tool ultimately shares with gitRoutes.ts and
    // grounded-git-history-evidence.ts — cannot deny `-c`/`--config-env` outright the way this
    // narrow, read-only tool surface does, because a real production caller legitimately needs
    // `-c core.quotepath=false`. That runner instead permits `-c`/`--config-env` in general and
    // denies by the specific config KEY carried in the value (diff.external, core.pager, etc.), a
    // deliberately separate check operating on a different shape of data than this flat flag-name
    // list. If the enabling flag NAMES below (--ext-diff/--textconv/--config-env) ever change,
    // update both lists together.
    denyFlags: Object.freeze([
      "-c",
      "-C",
      "--config-env",
      "--exec-path",
      "--git-dir",
      "--work-tree",
      "--namespace",
      "--ext-diff",
      "--textconv",
      "--no-index",
      "--output",
      "--contents",
    ]),
  },
]);

// ─── Command execution result ────────────────────────────────────────────────────

export interface CommandRunInput {
  readonly command: string;
  readonly args?: readonly string[] | undefined;
  readonly cwd?: string | undefined;
  readonly timeoutMs?: number | undefined;
  readonly signal: AbortSignal;
}

export interface CommandResult {
  /** Owning runner changed captured output during redaction; exact-content readers must refuse. */
  readonly outputRedacted?: true;
  readonly command: string;
  readonly args: readonly string[];
  readonly exitCode: number | null;
  readonly signal: string | null;
  // Already redacted + capped at maxOutputBytes; never raw secret content.
  readonly stdout: string;
  readonly stderr: string;
  readonly durationMs: number;
  readonly timedOut: boolean;
  readonly truncated: boolean;
  // Present when the command requested `network: "none"`: how (and whether) egress was enforced for
  // this run (ADR-0043). Absent for inherited-network runs, so existing callers are unaffected.
  readonly attestation?: SandboxAttestation | undefined;
  // Bytes the child attempted to write above policy.maxOutputBytes; absent when not truncated
  // (ADR-0054 PR3-W1, additive). Captured in exec.ts buildResult() from
  // buffers.attempted - policy.maxOutputBytes. Advisory: undercounts if the child was killed before
  // all over-cap bytes arrived. summarizeCommand does NOT serialize this, so the model-facing JSON
  // is byte-identical; existing callers that do not read it are unaffected.
  readonly omittedByteCount?: number | undefined;
  // "retain-head-tail" runs only: the middle of the output was dropped while the command ran to its
  // own end. `retainedByteCount` is what stdout+stderr kept, `discardedByteCount` what was dropped.
  // Absent when nothing was dropped, and always absent for a `truncated` (runaway) result.
  readonly retainedByteCount?: number | undefined;
  readonly discardedByteCount?: number | undefined;
}

// ─── Patch workflow ──────────────────────────────────────────────────────────────

export type PatchChangeKind = "create" | "modify" | "delete";

export interface PatchHunk {
  readonly oldStart: number;
  readonly oldLines: number;
  readonly newStart: number;
  readonly newLines: number;
  // Body lines including the leading marker (" ", "+", "-"), plus the verbatim
  // `\ No newline at end of file` marker right after the body line it annotates.
  readonly lines: readonly string[];
}

export interface PatchFileChange {
  readonly path: string;
  readonly kind: PatchChangeKind;
  readonly hunks: readonly PatchHunk[];
  readonly addedLines: number;
  readonly removedLines: number;
}

export type PatchRejectionCode =
  | "size-limit"
  | "binary"
  | "path-unsafe"
  | "path-denied"
  | "line-limit"
  | "file-limit"
  | "malformed";

export interface PatchRejection {
  readonly code: PatchRejectionCode;
  readonly message: string;
  readonly path?: string | undefined;
}

export interface PatchConflict {
  readonly path: string;
  readonly hunkIndex: number;
  readonly reason: string;
}

export interface PatchValidation {
  readonly ok: boolean;
  readonly files: readonly PatchFileChange[];
  readonly totalChangedLines: number;
  readonly totalBytes: number;
  // Present when validation had to repair common LLM unified-diff shorthand before parsing.
  readonly normalizedDiff?: string | undefined;
  readonly reasons: readonly PatchRejection[];
  readonly conflicts: readonly PatchConflict[];
}

export interface PatchLimits {
  readonly maxPatchBytes: number;
  readonly maxChangedLines: number;
  readonly maxFilesChanged: number;
}

export const DEFAULT_PATCH_LIMITS: PatchLimits = {
  maxPatchBytes: GOVERNED_PATCH_MAX_BYTES,
  maxChangedLines: 2_000,
  maxFilesChanged: 50,
} as const;

export interface PatchApplyResult {
  /** Optional, body-free housekeeping after a successful commit. Never an edit failure. */
  readonly cleanup?: {
    readonly pendingCount: number;
    readonly recoveredCount: number;
    readonly storeFailureCount: number;
    readonly renameFallbackCount?: number;
    readonly reportFailed?: true;
  };
  readonly changedFiles: readonly string[];
  readonly created: readonly string[];
  readonly deleted: readonly string[];
}

// ─── Tool host configuration ─────────────────────────────────────────────────────

export interface ToolHostConfig {
  readonly sandbox: SandboxPolicy;
  readonly commandRules: readonly CommandRule[];
  readonly patchLimits: PatchLimits;
  // Fail-closed: apply_patch only writes when this is explicitly true.
  readonly applyEnabled: boolean;
  // Default read cap for read_file / inspect_package_scripts.
  readonly maxReadBytes: number;
}

export const DEFAULT_TOOL_HOST_CONFIG: ToolHostConfig = {
  sandbox: DEFAULT_SANDBOX_POLICY,
  commandRules: DEFAULT_COMMAND_RULES,
  patchLimits: DEFAULT_PATCH_LIMITS,
  applyEnabled: false,
  maxReadBytes: 262_144,
} as const;

// Caller-facing override shape. The nested `sandbox` and `patchLimits` objects are accepted as
// PARTIALS so an integrator can override one field (e.g. maxOutputBytes) without re-stating the
// whole object — the host deep-merges them over DEFAULT_TOOL_HOST_CONFIG (S-M2). A plain
// `Partial<ToolHostConfig>` would force a shallow spread that drops the unspecified sub-fields
// (notably envAllowlist), so this distinct input type is the contract.
export interface ToolHostConfigInput {
  readonly sandbox?: Partial<SandboxPolicy> | undefined;
  readonly commandRules?: readonly CommandRule[] | undefined;
  readonly patchLimits?: Partial<PatchLimits> | undefined;
  readonly applyEnabled?: boolean | undefined;
  readonly maxReadBytes?: number | undefined;
}

// ─── Hexagonal tool ports (shared between harness consumer and tools implementer) ──────

/** Legacy migration transport only; new producers use GovernedToolCallRequest. */
export interface ToolCallRequest {
  readonly toolCallId: string;
  readonly toolName: string;
  readonly arguments: Record<string, unknown>;
  // MUST be honoured: abort terminates any spawned subprocess (no zombie processes).
  readonly signal: AbortSignal;
}

// S-M1: a small, REDACTED audit struct a command/patch tool fills so the executor can emit a
// command:executed / patch:applied event for the issue #10 ledger. Counts/flags ONLY — never
// stdout, argument values, or file paths/contents.
export type ToolCallMetadata =
  | {
      readonly kind: "command";
      readonly executable: string;
      readonly argCount: number;
      readonly exitCode: number | null;
      readonly timedOut: boolean;
      // Content-free truncation diagnostic for internal shaped observations. This is never
      // serialized into the model-facing run_command output.
      readonly omittedByteCount?: number | undefined;
      readonly sandbox: {
        readonly envAllowlist: readonly string[];
        readonly network: "inherit" | "none";
        readonly maxOutputBytes: number;
        readonly timeoutMs: number;
        readonly terminationGraceMs: number;
        readonly cwdRequested: boolean;
        readonly filesystem?: FilesystemPolicy | undefined;
        // Present for a `network: "none"` run (ADR-0043): the enforcing backend and whether egress
        // was actually blocked. Optional so inherited-network audit records are unchanged.
        readonly networkEnforced?: boolean | undefined;
        readonly filesystemEnforced?: boolean | undefined;
        readonly backend?: SandboxBackend | undefined;
      };
    }
  | {
      readonly kind: "patch-apply";
      readonly changedFiles: number;
      readonly created: number;
      readonly deleted: number;
    };

export interface ToolCallResult {
  readonly toolCallId: string;
  readonly output: string;
  readonly durationMs: number;
  // True only for tools that spawn a subprocess (run_command). The executor counts these
  // against maxCommandExecutions; absence/false leaves the command budget untouched (issue #6).
  readonly commandExecuted?: boolean | undefined;
  // S-M1: when present, the executor emits the matching redacted audit event in addition to
  // tool:call:completed. Absent for read-only tools.
  readonly metadata?: ToolCallMetadata | undefined;
  // Shaped observation produced by keiko-workflows shapers (ADR-0054 PR3-W1, additive). Absent on
  // legacy callers and on non-shapeable tool types (read_file, list_files,
  // inspect_package_scripts, propose_patch). An additive parallel projection alongside `output`;
  // the model-facing `output` string is unchanged in PR3.
  readonly shapedObservation?: ContextToolObservation | undefined;
}

export interface ToolPort {
  /** Absence is unavailable for governed callers, never permission to use the legacy methods. */
  readonly catalog?: CatalogToolPort | undefined;
  readonly execute: (request: ToolCallRequest) => Promise<ToolCallResult>;
  readonly listTools: () => readonly ToolDefinition[];
}
