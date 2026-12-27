// Issue #1387 — controlled test/build/run command executor. A closed catalog of syntactically vetted
// tasks is discovered from the project's package.json scripts; execution additionally requires a
// server-owned workspace trust decision. A run names a catalog task id (never free-form argv) and is
// executed through the SINGLE governed spawn boundary, keiko-tools `runCommand`
// (ADR-0043 D2): no shell, name-allowlisted env, ephemeral HOME, workspace-contained cwd, output
// byte cap with truncation, timeout SIGTERM→SIGKILL, and AbortController cancellation. Nothing new is
// invented here — the executor allowlist (COMMAND_TASK_RULES) and the discovery source are the only
// additions over the proven ADR-0018 terminal machinery this module mirrors.
//
// Reuse (UNCHANGED): runCommand (@oscharko-dev/keiko-tools) under the command wall time, readWorkspaceFile
// + path containment (@oscharko-dev/keiko-workspace), EvidenceStore (@oscharko-dev/keiko-evidence),
// ProjectStore (./store). New (bounded composition): CommandRunnerManager + content-free run evidence.

import { randomUUID } from "node:crypto";
import { outcomeFromError } from "./failed-command-outcome.js";
import {
  CommandCancelledError,
  CommandDeniedError,
  runCommand,
  type CommandResult,
  type RunCommandDeps,
  type SandboxPolicy,
  type SpawnFn,
} from "@oscharko-dev/keiko-tools";
import { nodeSpawnFn } from "@oscharko-dev/keiko-tools/internal/exec";
import { COMMAND_SANDBOX_POLICY } from "./command-wall-time.js";
import { readWorkspaceFile } from "@oscharko-dev/keiko-workspace";
import type { WorkspaceFs, WorkspaceInfo } from "@oscharko-dev/keiko-workspace";
import { nodeWorkspaceFs } from "@oscharko-dev/keiko-workspace/internal/fs";
import type {
  CommandFailureReason,
  CommandRunnerEvent,
  CommandRunnerEventKind,
  CommandTask,
  CommandTaskCatalog,
  CommandTaskKind,
  CommandTaskRunResult,
} from "@oscharko-dev/keiko-contracts";
import {
  COMMAND_RUNNER_SCHEMA_VERSION,
  COMMAND_TASK_RULES,
} from "@oscharko-dev/keiko-contracts/runtime/command-runner";
import { DEFAULT_RETENTION, type EvidenceStore } from "@oscharko-dev/keiko-evidence";
import { CommandRunnerError } from "./command-runner-errors.js";
import {
  appendCommandRunEvidence,
  buildCommandRunEvidenceEntry,
} from "./command-runner-evidence.js";
import type { Project, UiStore } from "./store/index.js";
import {
  emitServerDiagnostic,
  serverDiagnosticFromError,
  type ServerDiagnosticSink,
} from "./diagnostics-log.js";
import {
  inspectWorkspaceRootIdentity,
  type WorkspaceRootIdentity,
} from "./workspace-root-identity.js";
import { evidenceRetentionObserver } from "./evidence-retention-log.js";
import {
  logCommandDescendantsSwept,
  logCommandTermination,
  processServerLogSink,
} from "./process-log-sink.js";
import type { ServerLogSink } from "@oscharko-dev/keiko-activity-log";
import type { WorkspaceRootAccess } from "./task-workspace/workspace-root-access.js";
// ONE definition of "may this worktree run its repository's scripts" (ADR-0147 D3). The verification
// runner owns it; this runner asks it rather than restating the rule, so the two governed
// script-spawn boundaries can never drift apart (PR #3381 review P1).
import { decideScriptTrust } from "./editor/verificationRunner.js";
import {
  withGovernedWindowsStep,
  type GovernedWindowsStep,
  type HostStepBackends,
  type GovernedWindowsStepArgs,
} from "./editor/verificationExecution.js";
import type { DescendantSweep } from "@oscharko-dev/keiko-sandbox";
import { resolveTrustBasisFact, trustBasisFactsMatch } from "./workspace-script-trust.js";
import { correlationIdOrUnknown, UNKNOWN_CORRELATION_ID } from "./correlation.js";
import {
  CodingRunnerAdmission,
  type ReleaseRunnerAdmission,
} from "./coding-runtime/codingRunnerAdmission.js";
import {
  abortRunnerExecution,
  createRunnerEventSubscriptions,
  type CancellableRunnerExecution,
} from "./runtime/runner-lifecycle.js";

const MAX_CONCURRENT_RUNS = 8;
const MIN_TIMEOUT_MS = 1_000;
const PACKAGE_READ_BYTES = 262_144;
const MAX_SCRIPT_NAME_LENGTH = 120;
// First char must not be `-` (flag injection) and only conservative script-name characters are
// allowed, so a discovered name can never smuggle a flag or shell metacharacter into `npm run`.
const SAFE_SCRIPT_NAME = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;
const COMMAND_RUNNER_SANDBOX_POLICY: SandboxPolicy = Object.freeze({
  ...COMMAND_SANDBOX_POLICY,
  network: "none",
  filesystem: "execution-root",
});

// ─── Public types ─────────────────────────────────────────────────────────────────

export interface CommandRunInput {
  readonly projectId: string;
  readonly taskId: string;
  readonly timeoutMs?: number | undefined;
  readonly requestId?: string | undefined;
  readonly signal?: AbortSignal | undefined;
  /** Server-owned run identity and log correlation. The public request parser supplies neither. */
  readonly codingRunId?: string | undefined;
  readonly correlationId?: string | undefined;
  /** Server-composed live authority check; deliberately absent from the wire request parser. */
  readonly beforeSpawn?: (() => boolean) | undefined;
}

export type CommandRunnerEventEmitter = (event: CommandRunnerEvent) => void;
export type CommandRunnerWorkspaceTrustDecider = (
  projectId: string,
  workspace: WorkspaceInfo,
) => boolean;

export interface CommandRunnerManager {
  readonly discover: (projectId: string) => CommandTaskCatalog;
  readonly execute: (input: CommandRunInput) => Promise<CommandTaskRunResult>;
  readonly abort: (runId: string) => boolean;
  readonly subscribe: (listener: CommandRunnerEventEmitter) => () => void;
  readonly inFlightCount: () => number;
}

export interface CommandRunnerManagerOptions {
  readonly store: UiStore;
  readonly evidenceStore?: EvidenceStore | undefined;
  readonly policy?: SandboxPolicy | undefined;
  readonly processEnv?: NodeJS.ProcessEnv | undefined;
  readonly redactor?: ((input: string) => string) | undefined;
  readonly diagnostics?: ServerDiagnosticSink | undefined;
  // Activity-log port for the runCommand termination-evidence seam (AGENTS.md §8 Rule 1).
  // Defaults to processServerLogSink() — the same process-wide sink every other server
  // composition site uses — so production logging works with no wiring required; tests inject a
  // buffered sink to assert on the emitted line.
  readonly activityLog?: ServerLogSink | undefined;
  readonly runDeps?: Partial<RunCommandDeps> | undefined;
  // #4878: the Windows step scope of one task run; tests inject a fake scope.
  readonly windowsStep?: typeof withGovernedWindowsStep | undefined;
  readonly isWorkspaceTrustedForPackageScripts?: CommandRunnerWorkspaceTrustDecider | undefined;
  // ADR-0147 D3 — the managed worktree root's own explicit human grant; see the verification
  // runner's option of the same name. Defaults fail closed.
  readonly isWorktreeTrustedByHumanGrant?: ((canonicalRoot: string) => boolean) | undefined;
  /** ADR-0147 D3, autonomous-delivery amendment: see `VerificationRunnerManagerOptions`. */
  readonly isWorktreeManifestRunAdmitted?: ((canonicalRoot: string) => boolean) | undefined;
  readonly now?: (() => number) | undefined;
  readonly resolveWorkspaceRootAccess?:
    ((requestedRoot: string) => WorkspaceRootAccess | undefined) | undefined;
}

// ─── Discovery (package.json scripts → name-vetted task catalog) ─────────────────

function projectFor(store: UiStore, projectId: string): Project | undefined {
  for (const project of store.listProjects()) {
    if (project.path === projectId) {
      return project;
    }
  }
  return undefined;
}

function projectRootOrThrow(project: Project, fs: WorkspaceFs): string {
  try {
    return fs.realPath(project.path);
  } catch {
    throw new CommandRunnerError("PROJECT_NOT_FOUND", "Project root path could not be resolved.");
  }
}

function buildWorkspaceInfo(projectRoot: string): WorkspaceInfo {
  return {
    root: projectRoot,
    selectedRoot: projectRoot,
    name: undefined,
    version: undefined,
    testFramework: "unknown",
    sourceDirs: [],
    testDirs: [],
    languages: [],
    ignoreLines: [],
  };
}

function parseJsonObject(text: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(text);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function readPackageScripts(workspace: WorkspaceInfo, fs: WorkspaceFs): readonly string[] {
  let record: Record<string, unknown> | undefined;
  try {
    record = parseJsonObject(
      readWorkspaceFile(workspace, "package.json", { maxBytes: PACKAGE_READ_BYTES }, fs).text,
    );
  } catch {
    return [];
  }
  const scripts = record?.scripts;
  if (typeof scripts !== "object" || scripts === null || Array.isArray(scripts)) {
    return [];
  }
  return Object.entries(scripts)
    .filter(([, value]) => typeof value === "string")
    .map(([name]) => name)
    .filter((name) => name.length > 0 && name.length <= MAX_SCRIPT_NAME_LENGTH)
    .sort((a, b) => a.localeCompare(b));
}

function classifyScriptKind(name: string): CommandTaskKind {
  const lower = name.toLowerCase();
  if (lower === "test" || lower.startsWith("test:") || lower.startsWith("test-")) {
    return "test";
  }
  if (lower === "build" || lower.startsWith("build:") || lower.startsWith("build-")) {
    return "build";
  }
  return "run";
}

function discoverTasks(
  workspace: WorkspaceInfo,
  fs: WorkspaceFs,
  trusted: boolean,
): readonly CommandTask[] {
  const tasks: CommandTask[] = [];
  for (const name of readPackageScripts(workspace, fs)) {
    if (!SAFE_SCRIPT_NAME.test(name)) {
      continue;
    }
    tasks.push({
      id: `npm-script:${name}`,
      kind: classifyScriptKind(name),
      label: `npm run ${name}`,
      executable: "npm",
      args: ["run", name],
      source: "package-json-script",
      trustState: trusted ? "trusted" : "approval-required",
      trustReason: "repository-authored-script",
    });
  }
  return tasks;
}

// ─── Run outcome normalization (one settle path for success and failure) ─────────

export interface SettledOutcome {
  readonly exitCode: number | null;
  readonly durationMs: number;
  readonly truncated: boolean;
  readonly timedOut: boolean;
  readonly failureReason: CommandFailureReason;
  readonly eventKind: CommandRunnerEventKind;
  readonly stdout: string;
  readonly stderr: string;
  readonly ranInPrivateCopy?: true;
}

function outcomeFromResult(result: CommandResult): SettledOutcome {
  // runCommand resolves only on a real process exit (timeout/cancel reject); a clean exit can still
  // be truncated. exitCode null here means an output-flood kill — not a clean exit, so non-zero-exit.
  const failureReason: CommandFailureReason = result.exitCode === 0 ? "none" : "non-zero-exit";
  return {
    exitCode: result.exitCode,
    durationMs: result.durationMs,
    truncated: result.truncated,
    timedOut: false,
    failureReason,
    eventKind: "run-completed",
    stdout: result.stdout,
    stderr: result.stderr,
  };
}

/** What the step scope of one run found out, also when the run then failed, stopped or timed out. */
export interface StepScopeNotes {
  startedInPrivateCopy?: boolean;
  containerEngineStopped?: boolean;
}

// A command that started in the private copy lost its file changes with it, however it ended.
function notingSpawn(spawn: SpawnFn, notes: StepScopeNotes): SpawnFn {
  return (command, args, options) => {
    const child = spawn(command, args, options);
    notes.startedInPrivateCopy = true;
    return child;
  };
}

const CONTAINER_ENGINE_STOPPED_TEXT =
  "The command was not started: this computer isolates commands with Docker or Podman, and the installed one does not answer on this computer or does not run Linux containers. Start it here with Linux containers (an engine on another computer is not used) and run the command again.\n";

/** The outcome with what its step scope found out; exported for its own test. */
export function withStepScopeNotes(outcome: SettledOutcome, notes: StepScopeNotes): SettledOutcome {
  const refusedWithoutEngine =
    notes.containerEngineStopped === true && outcome.failureReason === "denied";
  return {
    ...outcome,
    ...(refusedWithoutEngine ? { stderr: CONTAINER_ENGINE_STOPPED_TEXT } : {}),
    // A refused launch started its supervisor and never the command.
    ...(notes.startedInPrivateCopy === true && outcome.failureReason !== "denied"
      ? { ranInPrivateCopy: true }
      : {}),
  };
}

function clampTimeout(requested: number | undefined, ceiling: number): number {
  if (requested === undefined || !Number.isFinite(requested)) {
    return ceiling;
  }
  const rounded = Math.round(requested);
  if (rounded <= MIN_TIMEOUT_MS) return MIN_TIMEOUT_MS;
  if (rounded >= ceiling) return ceiling;
  return rounded;
}

function requestIdPayload(input: CommandRunInput): Record<string, string> {
  return input.requestId === undefined ? {} : { requestId: input.requestId };
}

// ─── Manager ─────────────────────────────────────────────────────────────────────

interface InFlightRun extends CancellableRunnerExecution {
  readonly correlationId: string;
}

interface ResolvedCommandWorkspace {
  readonly access: WorkspaceRootAccess;
  readonly workspace: WorkspaceInfo;
  // The project whose standing script trust governs this workspace, and that project's own
  // workspace facts. For an ordinary root that is the root itself; for a managed task worktree it is
  // the REPOSITORY it was bound from. A worktree is not a registered trust decision of its own — a
  // governed run can create and rewrite files inside it, its own row included — so taking the
  // decision from its own root is what let workspace-contained work grant itself script trust
  // (PR #3381 review P1, closed for the verification runner and now for this runner too).
  readonly trustProjectId: string;
  readonly trustWorkspace: WorkspaceInfo;
  // The repository a managed worktree's own `package.json` must STILL match is read from `access`
  // on every ask (`decideScriptTrust`), never as a boolean taken once: the at-effect answer is read
  // in the same synchronous step that admits the run, so a manifest replaced between discovery and
  // execution cannot be spawned (ADR-0147 D3).
}

interface ResolvedCommand {
  readonly task: CommandTask;
  readonly resolved: ResolvedCommandWorkspace;
}

function commandRunLimitExceeded(): CommandRunnerError {
  return new CommandRunnerError("RUN_LIMIT_EXCEEDED", "Too many in-flight command runs.");
}

type CommandSpawnRefusal = "authority-revoked" | "root-changed" | "script-trust-revoked";

class CommandSpawnAdmissionError extends CommandDeniedError {
  public override readonly cause: unknown;

  public constructor(
    public readonly refusal: CommandSpawnRefusal,
    cause?: unknown,
  ) {
    super("Command authority refused execution before spawn.", "npm");
    this.cause = cause;
  }
}

interface CommandSpawnContext {
  readonly resolved: ResolvedCommandWorkspace;
  readonly input: CommandRunInput;
  readonly rootIdentity: WorkspaceRootIdentity;
  readonly signal: AbortSignal;
  // #4878: on the Windows step backend the task runs in a private copy of the workspace; the copy's
  // manifest must be the bytes the real root's script trust stands on at every spawn.
  readonly stepCopy?: WorkspaceInfo | undefined;
}

interface CommandScriptTrustFacts {
  readonly workspace: ReturnType<typeof resolveTrustBasisFact>;
  readonly repository: ReturnType<typeof resolveTrustBasisFact> | undefined;
}

function scriptTrustFacts(
  access: WorkspaceRootAccess,
  repositoryFs: WorkspaceFs,
): CommandScriptTrustFacts {
  return {
    workspace: resolveTrustBasisFact(access.fs, access.canonicalRoot),
    repository:
      access.kind === "managed-task"
        ? resolveTrustBasisFact(repositoryFs, access.repositoryRoot)
        : undefined,
  };
}

function withPinnedBackends<T>(
  _args: GovernedWindowsStepArgs,
  run: (step: GovernedWindowsStep | undefined, host?: HostStepBackends) => Promise<T>,
): Promise<T> {
  return run(undefined);
}

// #4878: the Windows step scope a task run passes through; tests inject a fake one.
function windowsStepScopeOf(opts: CommandRunnerManagerOptions): typeof withGovernedWindowsStep {
  if (opts.windowsStep !== undefined) return opts.windowsStep;
  // A composition that pinned the backends (tests, an embedding host) plans with them off Windows;
  // probing the host's served runtime again would only be overridden by the pin.
  const pinned =
    opts.runDeps?.sandboxAvailability !== undefined &&
    (opts.runDeps.platform ?? process.platform) !== "win32";
  return pinned ? withPinnedBackends : withGovernedWindowsStep;
}

// The step copy carries the manifest bytes the real root's script trust stands on; an unreadable
// manifest on either side never matches.
function stepCopyMatchesBasis(
  stepCopy: WorkspaceInfo | undefined,
  basis: CommandScriptTrustFacts,
): boolean {
  if (stepCopy === undefined) return true;
  return trustBasisFactsMatch(
    resolveTrustBasisFact(nodeWorkspaceFs, stepCopy.root),
    basis.workspace,
  );
}

function sameScriptTrustFacts(
  left: CommandScriptTrustFacts,
  right: CommandScriptTrustFacts,
): boolean {
  if (!trustBasisFactsMatch(left.workspace, right.workspace)) return false;
  return left.repository === undefined
    ? right.repository === undefined
    : right.repository !== undefined && trustBasisFactsMatch(left.repository, right.repository);
}

function sameWorkspaceRootIdentity(
  left: WorkspaceRootIdentity,
  right: WorkspaceRootIdentity,
): boolean {
  return (
    left.canonicalRoot === right.canonicalRoot &&
    left.identityDigest === right.identityDigest &&
    left.objectIdentityDigest === right.objectIdentityDigest
  );
}

function sameWorkspaceAccess(left: WorkspaceRootAccess, right: WorkspaceRootAccess): boolean {
  if (left.kind !== right.kind || left.canonicalRoot !== right.canonicalRoot) return false;
  return (
    left.kind !== "managed-task" ||
    (right.kind === "managed-task" && left.repositoryRoot === right.repositoryRoot)
  );
}

class CommandRunnerManagerImpl implements CommandRunnerManager {
  private readonly store: UiStore;
  private readonly evidenceStore: EvidenceStore | undefined;
  private readonly policy: SandboxPolicy;
  private readonly processEnv: NodeJS.ProcessEnv;
  private readonly redactor: (input: string) => string;
  private readonly diagnostics: ServerDiagnosticSink | undefined;
  private readonly activityLog: ServerLogSink;
  private readonly admission: CodingRunnerAdmission;
  private readonly runDeps: Partial<RunCommandDeps>;
  private readonly windowsStep: typeof withGovernedWindowsStep;
  private readonly isWorkspaceTrustedForPackageScripts: CommandRunnerWorkspaceTrustDecider;
  private readonly worktreeHumanGrant: (canonicalRoot: string) => boolean;
  private readonly runAdmittedManifest: (canonicalRoot: string) => boolean;
  private readonly now: () => number;
  private readonly rootAccessResolver:
    ((requestedRoot: string) => WorkspaceRootAccess | undefined) | undefined;
  private readonly runs = new Map<string, InFlightRun>();
  private readonly subscriptions = createRunnerEventSubscriptions<CommandRunnerEvent>();

  public constructor(opts: CommandRunnerManagerOptions) {
    this.store = opts.store;
    this.evidenceStore = opts.evidenceStore;
    this.policy = opts.policy ?? COMMAND_RUNNER_SANDBOX_POLICY;
    this.processEnv = opts.processEnv ?? process.env;
    this.redactor = opts.redactor ?? ((input: string): string => input);
    this.diagnostics = opts.diagnostics;
    this.activityLog = opts.activityLog ?? processServerLogSink();
    this.admission = new CodingRunnerAdmission({
      runner: "command",
      maxConcurrent: MAX_CONCURRENT_RUNS,
      maxConcurrentPerRun: MAX_CONCURRENT_RUNS - 1,
      activityLog: this.activityLog,
    });
    this.runDeps = opts.runDeps ?? {};
    this.windowsStep = windowsStepScopeOf(opts);
    this.isWorkspaceTrustedForPackageScripts =
      opts.isWorkspaceTrustedForPackageScripts ?? ((): boolean => false);
    this.worktreeHumanGrant = opts.isWorktreeTrustedByHumanGrant ?? ((): boolean => false);
    this.runAdmittedManifest = opts.isWorktreeManifestRunAdmitted ?? ((): boolean => false);
    this.now = opts.now ?? Date.now;
    this.rootAccessResolver = opts.resolveWorkspaceRootAccess;
  }

  public readonly inFlightCount = (): number => this.runs.size;

  public readonly subscribe = this.subscriptions.subscribe;

  public readonly abort = (runId: string): boolean => abortRunnerExecution(this.runs.get(runId));

  public readonly discover = (projectId: string): CommandTaskCatalog => {
    const resolved = this.resolveWorkspace(projectId);
    return {
      schemaVersion: COMMAND_RUNNER_SCHEMA_VERSION,
      projectId,
      tasks: discoverTasks(
        resolved.workspace,
        resolved.access.fs,
        this.trustedForScripts(resolved),
      ),
    };
  };

  public readonly execute = async (input: CommandRunInput): Promise<CommandTaskRunResult> => {
    if (input.codingRunId !== undefined) return this.executeCodingRun(input.codingRunId, input);
    const command = this.resolveCommand(input);
    const release = this.admission.tryAcquire();
    if (release === undefined) throw commandRunLimitExceeded();
    return this.executeAdmitted(input, release, command);
  };

  private async executeCodingRun(
    runId: string,
    input: CommandRunInput,
  ): Promise<CommandTaskRunResult> {
    const admission = await this.admission.acquire(
      { runId, correlationId: input.correlationId },
      input.signal,
    );
    if (admission.kind === "cancelled")
      throw new CommandCancelledError("Command cancelled before admission.");
    if (admission.kind !== "admitted") throw commandRunLimitExceeded();
    return this.executeAdmitted(input, admission.release);
  }

  private async executeAdmitted(
    input: CommandRunInput,
    release: ReleaseRunnerAdmission,
    knownCommand?: ResolvedCommand,
  ): Promise<CommandTaskRunResult> {
    try {
      const { task, resolved } = knownCommand ?? this.resolveCommand(input);
      this.assertWorkspaceTrustAtEffect(resolved);
      return await this.runExecution(task, resolved, input);
    } finally {
      release();
    }
  }

  private resolveCommand(input: CommandRunInput): ResolvedCommand {
    const resolved = this.resolveWorkspace(input.projectId);
    const { workspace } = resolved;
    // Re-discover the catalog at execute time on purpose: the requested taskId is untrusted, so the
    // server re-derives the name-vetted task from the CURRENT package.json rather than trusting a
    // catalog the client fetched earlier (which may be stale or forged). The extra manifest read is a
    // deliberate security re-validation on a low-frequency, user-triggered path, not a hot loop.
    const task = discoverTasks(
      workspace,
      resolved.access.fs,
      this.trustedForScripts(resolved),
    ).find((entry) => entry.id === input.taskId);
    if (task === undefined) {
      throw new CommandRunnerError("TASK_NOT_FOUND", "Task is not in the discovered catalog.");
    }
    if (task.trustState !== "trusted") {
      throw new CommandRunnerError(
        "TASK_REQUIRES_TRUST",
        "Repository package scripts require server-side workspace trust before execution.",
      );
    }
    return { task, resolved };
  }

  private fs(): WorkspaceFs {
    return this.runDeps.fs ?? nodeWorkspaceFs;
  }

  // The ONE script-trust rule (`decideScriptTrust`, shared with the verification runner): the
  // standing grant of the root that OWNS the decision, AND — for a managed task worktree — the
  // ADR-0147 D3 basis equality that keeps the repository's grant bound to the worktree's actual
  // `package.json` bytes, or failing that the worktree's own explicit human grant. Re-derived on
  // every ask, so discovery and the at-effect gate can never disagree with the filesystem.
  private trustedForScripts(resolved: ResolvedCommandWorkspace): boolean {
    return decideScriptTrust({
      access: resolved.access,
      repositoryFs: this.fs(),
      standingTrust: (): boolean =>
        this.isWorkspaceTrustedForPackageScripts(resolved.trustProjectId, resolved.trustWorkspace),
      worktreeHumanGrant: (): boolean => this.worktreeHumanGrant(resolved.access.canonicalRoot),
      runAdmittedManifest: (): boolean => this.runAdmittedManifest(resolved.access.canonicalRoot),
    }).trusted;
  }

  private assertWorkspaceTrustAtEffect(resolved: ResolvedCommandWorkspace): void {
    if (this.trustedForScripts(resolved)) return;
    throw new CommandRunnerError(
      "TASK_REQUIRES_TRUST",
      "Repository package scripts require server-side workspace trust before execution.",
    );
  }

  private resolveWorkspace(projectId: string): ResolvedCommandWorkspace {
    const project = projectFor(this.store, projectId);
    const access = this.accessFor(projectId, project);
    if (access === undefined) {
      throw new CommandRunnerError("PROJECT_NOT_FOUND", "Project root path could not be resolved.");
    }
    const workspace = buildWorkspaceInfo(access.canonicalRoot);
    if (access.kind !== "managed-task") {
      return {
        access,
        workspace,
        trustProjectId: projectId,
        trustWorkspace: workspace,
      };
    }
    return {
      access,
      workspace,
      trustProjectId: access.repositoryRoot,
      trustWorkspace: buildWorkspaceInfo(access.repositoryRoot),
    };
  }

  private accessFor(
    projectId: string,
    project: Project | undefined,
  ): WorkspaceRootAccess | undefined {
    if (project === undefined) return this.managedAccessFor(projectId);
    if (this.rootAccessResolver !== undefined) return this.rootAccessResolver(project.path);
    const fs = this.fs();
    return { kind: "ordinary", canonicalRoot: projectRootOrThrow(project, fs), fs };
  }

  private managedAccessFor(projectId: string): WorkspaceRootAccess | undefined {
    try {
      const access = this.rootAccessResolver?.(projectId);
      return access?.kind === "managed-task" ? access : undefined;
    } catch (error) {
      emitServerDiagnostic(this.diagnostics, {
        ...serverDiagnosticFromError({
          correlationId: UNKNOWN_CORRELATION_ID,
          operation: "command.workspace-root",
          source: "command-runner",
          error,
          redact: (): string => "command-workspace-root-resolution-failed",
          now: this.now,
        }),
        code: "command-workspace-root-resolution-failed",
        diagnosticOutcome: "request-failed",
      });
      return undefined;
    }
  }

  private buildRunDeps(context: CommandSpawnContext, host?: HostStepBackends): RunCommandDeps {
    const sandboxAvailability = this.runDeps.sandboxAvailability ?? host?.sandboxAvailability;
    const { resolved } = context;
    const spawn = this.runDeps.spawn ?? nodeSpawnFn;
    return {
      workspace: resolved.workspace,
      policy: this.policy,
      commandRules: COMMAND_TASK_RULES,
      spawn: (command, args, options): ReturnType<SpawnFn> => {
        this.assertSpawnAdmission(context);
        return spawn(command, args, options);
      },
      processEnv: this.processEnv,
      now: this.runDeps.now ?? this.now,
      fs: resolved.access.fs,
      ...(this.runDeps.resolveExecutable === undefined
        ? {}
        : { resolveExecutable: this.runDeps.resolveExecutable }),
      ...(this.runDeps.home === undefined ? {} : { home: this.runDeps.home }),
      ...(sandboxAvailability === undefined ? {} : { sandboxAvailability }),
      ...(this.runDeps.platform === undefined ? {} : { platform: this.runDeps.platform }),
    };
  }

  // Runs the task in the step scope of this host. #4878: on Windows without a container runtime only
  // check tasks (tests, builds) run in the step backend. Their file changes stay in the private copy,
  // and the result says so (#4885); a `run` task (a server, a watcher, a generator) would lose its
  // effects and hold the workspace's check scope for its whole life, so it keeps its closed refusal.
  private async runInStepScope(
    task: CommandTask,
    context: CommandSpawnContext,
    timeoutMs: number,
    correlationId: string,
    notes: StepScopeNotes,
  ): Promise<SettledOutcome> {
    const { signal } = context;
    return this.windowsStep(
      {
        workspace: context.resolved.workspace,
        correlationId,
        activityLog: this.activityLog,
        diagnostics: this.diagnostics,
        platform: this.runDeps.platform,
        keepsFileChanges: task.kind === "run",
        signal,
      },
      async (step, host) => {
        notes.containerEngineStopped = host?.containerEngineStopped === true;
        await step?.prepare(signal);
        const deps = this.stepRunDeps(context, step, correlationId, host);
        const result = await runCommand(
          {
            command: task.executable,
            args: task.args,
            cwd: undefined,
            timeoutMs,
            signal,
            onTerminated: (evidence): void => {
              logCommandTermination(this.activityLog, correlationId, evidence);
            },
          },
          step === undefined ? deps : { ...deps, spawn: notingSpawn(deps.spawn, notes) },
        );
        return outcomeFromResult(result);
      },
    );
  }

  // The task's spawn deps: on the Windows step backend (#4878) the private copy is the workspace the
  // task runs in, its fs is the copy's own, and the step supervisor plans the spawn.
  private stepRunDeps(
    context: CommandSpawnContext,
    step: GovernedWindowsStep | undefined,
    correlationId: string,
    host?: HostStepBackends,
  ): RunCommandDeps {
    const swept = {
      onDescendantsSwept: (sweep: DescendantSweep, durationMs: number): void => {
        logCommandDescendantsSwept(this.activityLog, correlationId, sweep, durationMs);
      },
    };
    if (step === undefined) return { ...this.buildRunDeps(context, host), ...swept };
    const stepCopy = step.workspace();
    const { fs: _realRootFs, ...deps } = this.buildRunDeps({ ...context, stepCopy });
    return { ...deps, ...step.runDeps, workspace: stepCopy, ...swept };
  }

  private assertSpawnAdmission(context: CommandSpawnContext): void {
    const current = this.assertBoundRoot(context);
    const basis = scriptTrustFacts(current.access, this.fs());
    this.assertCallerAuthority(context);
    if (!this.trustedForScripts(current)) {
      throw new CommandSpawnAdmissionError("script-trust-revoked");
    }
    // Trust and authority ports are synchronous callbacks. A callback may revoke the run or
    // replace its root, so neither an earlier verdict nor a run-start event authorizes this spawn.
    this.assertCallerAuthority(context);
    const last = this.assertBoundRoot(context);
    if (!this.trustedForScripts(last)) {
      throw new CommandSpawnAdmissionError("script-trust-revoked");
    }
    this.assertCallerAuthority(context);
    this.assertStableSpawnFacts(context, last, basis);
  }

  private assertStableSpawnFacts(
    context: CommandSpawnContext,
    current: ResolvedCommandWorkspace,
    basis: CommandScriptTrustFacts,
  ): void {
    // No further caller or root-resolution callback follows this materialization. Producer-owned
    // manifest facts catch rewrites inside even an allowed callback without a recheck loop.
    if (!sameScriptTrustFacts(basis, scriptTrustFacts(current.access, this.fs()))) {
      throw new CommandSpawnAdmissionError("script-trust-revoked");
    }
    if (!stepCopyMatchesBasis(context.stepCopy, basis)) {
      throw new CommandSpawnAdmissionError("script-trust-revoked");
    }
    this.assertRootIdentity(context.rootIdentity, current.access.canonicalRoot);
    if (context.signal.aborted) throw new CommandCancelledError("Command cancelled before spawn.");
  }

  private assertRootIdentity(identity: WorkspaceRootIdentity, root: string): void {
    try {
      if (!sameWorkspaceRootIdentity(identity, inspectWorkspaceRootIdentity(root))) {
        throw new CommandSpawnAdmissionError("root-changed");
      }
    } catch (error) {
      if (error instanceof CommandSpawnAdmissionError) throw error;
      throw new CommandSpawnAdmissionError("root-changed", error);
    }
  }

  private assertBoundRoot(context: CommandSpawnContext): ResolvedCommandWorkspace {
    const { resolved: bound, input, rootIdentity } = context;
    let current: ResolvedCommandWorkspace;
    try {
      current = this.resolveWorkspace(input.projectId);
      const currentIdentity = inspectWorkspaceRootIdentity(current.access.canonicalRoot);
      if (
        !sameWorkspaceAccess(bound.access, current.access) ||
        !sameWorkspaceRootIdentity(rootIdentity, currentIdentity)
      ) {
        throw new CommandSpawnAdmissionError("root-changed");
      }
    } catch (error) {
      if (error instanceof CommandSpawnAdmissionError) throw error;
      throw new CommandSpawnAdmissionError("root-changed", error);
    }
    return current;
  }

  private assertCallerAuthority({ input, signal }: CommandSpawnContext): void {
    if (signal.aborted) throw new CommandCancelledError("Command cancelled before spawn.");
    try {
      const approved: unknown = input.beforeSpawn?.();
      if (input.beforeSpawn !== undefined && approved !== true) {
        throw new CommandSpawnAdmissionError("authority-revoked");
      }
    } catch (error) {
      if (error instanceof CommandSpawnAdmissionError) throw error;
      throw new CommandSpawnAdmissionError("authority-revoked", error);
    }
  }

  private async runExecution(
    task: CommandTask,
    resolved: ResolvedCommandWorkspace,
    input: CommandRunInput,
  ): Promise<CommandTaskRunResult> {
    const rootIdentity = inspectWorkspaceRootIdentity(resolved.access.canonicalRoot);
    const runId = randomUUID();
    const controller = new AbortController();
    const entry: InFlightRun = {
      controller,
      cancelledByUser: false,
      correlationId: correlationIdOrUnknown(input.correlationId ?? input.codingRunId ?? runId),
    };
    const relayAbort = (): void => {
      controller.abort();
    };
    if (input.signal?.aborted === true) controller.abort();
    else input.signal?.addEventListener("abort", relayAbort, { once: true });
    this.runs.set(runId, entry);
    const startedAt = this.now();
    this.emit({
      kind: "run-started",
      runId,
      payload: { taskId: task.id, kind: task.kind, startedAt, ...requestIdPayload(input) },
    });
    try {
      return await this.invoke(runId, task, resolved, input, entry, startedAt, rootIdentity);
    } finally {
      input.signal?.removeEventListener("abort", relayAbort);
      this.runs.delete(runId);
    }
  }

  private async invoke(
    runId: string,
    task: CommandTask,
    resolved: ResolvedCommandWorkspace,
    input: CommandRunInput,
    entry: InFlightRun,
    startedAt: number,
    rootIdentity: WorkspaceRootIdentity,
  ): Promise<CommandTaskRunResult> {
    const context = { resolved, input, rootIdentity, signal: entry.controller.signal };
    const timeoutMs = clampTimeout(input.timeoutMs, this.policy.defaultTimeoutMs);
    const { correlationId } = entry;
    const notes: StepScopeNotes = {};
    let outcome: SettledOutcome;
    try {
      outcome = await this.runInStepScope(task, context, timeoutMs, correlationId, notes);
    } catch (error) {
      this.recordSpawnRefusal(correlationId, error);
      // A caller that left, also while the command still waited for the workspace, is a cancel.
      const cancelled = entry.cancelledByUser || context.signal.aborted;
      outcome = outcomeFromError(error, cancelled, this.now() - startedAt);
    }
    return this.finalize(runId, task, input, withStepScopeNotes(outcome, notes), startedAt);
  }

  private recordSpawnRefusal(correlationId: string, error: unknown): void {
    if (!(error instanceof CommandSpawnAdmissionError)) return;
    emitServerDiagnostic(this.diagnostics, {
      ...serverDiagnosticFromError({
        correlationId,
        operation: "command.before-spawn",
        source: "command-runner",
        error,
        redact: (): string => "command-spawn-admission-refused",
        now: this.now,
      }),
      code: `command-spawn-${error.refusal}`,
      diagnosticOutcome: "request-refused",
    });
  }

  private finalize(
    runId: string,
    task: CommandTask,
    input: CommandRunInput,
    outcome: SettledOutcome,
    startedAt: number,
  ): CommandTaskRunResult {
    this.persist(runId, task, input, outcome, startedAt);
    this.emit({
      kind: outcome.eventKind,
      runId,
      payload: {
        exitCode: outcome.exitCode,
        durationMs: outcome.durationMs,
        truncated: outcome.truncated,
        timedOut: outcome.timedOut,
        failureReason: outcome.failureReason,
        ...requestIdPayload(input),
      },
    });
    return {
      schemaVersion: COMMAND_RUNNER_SCHEMA_VERSION,
      runId,
      taskId: task.id,
      kind: task.kind,
      exitCode: outcome.exitCode,
      durationMs: outcome.durationMs,
      truncated: outcome.truncated,
      timedOut: outcome.timedOut,
      failureReason: outcome.failureReason,
      stdout: outcome.stdout,
      stderr: outcome.stderr,
      ...(outcome.ranInPrivateCopy === undefined ? {} : { ranInPrivateCopy: true as const }),
    };
  }

  private persist(
    runId: string,
    task: CommandTask,
    input: CommandRunInput,
    outcome: SettledOutcome,
    startedAt: number,
  ): void {
    if (this.evidenceStore === undefined) {
      throw new CommandRunnerError(
        "EVIDENCE_WRITE_FAILED",
        "Command run evidence could not be persisted.",
      );
    }
    try {
      const evidence = buildCommandRunEvidenceEntry({
        runId,
        projectId: input.projectId,
        taskId: task.id,
        kind: task.kind,
        executable: task.executable,
        argCount: task.args.length,
        exitCode: outcome.exitCode,
        durationMs: outcome.durationMs,
        timedOut: outcome.timedOut,
        truncated: outcome.truncated,
        failureReason: outcome.failureReason,
        stdoutBytes: Buffer.byteLength(outcome.stdout, "utf8"),
        stderrBytes: Buffer.byteLength(outcome.stderr, "utf8"),
        startedAt,
      });
      appendCommandRunEvidence(
        this.evidenceStore,
        evidence,
        this.redactor,
        DEFAULT_RETENTION,
        evidenceRetentionObserver("command-runner"),
      );
    } catch {
      throw new CommandRunnerError(
        "EVIDENCE_WRITE_FAILED",
        "Command run evidence could not be persisted.",
      );
    }
  }

  private emit(event: CommandRunnerEvent): void {
    this.subscriptions.emit(event, {
      activityLog: this.activityLog,
      runner: "command",
      correlationId: this.runs.get(event.runId)?.correlationId ?? event.runId,
    });
  }
}

export function createCommandRunnerManager(
  opts: CommandRunnerManagerOptions,
): CommandRunnerManager {
  return new CommandRunnerManagerImpl(opts);
}
