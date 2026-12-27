import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { chmod, mkdir, open, readdir, readFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { UpdateInstallMode } from "@oscharko-dev/keiko-contracts";
import { CommandDeniedError } from "@oscharko-dev/keiko-security/errors/tools";
import { correlationIdOrUnknown } from "./correlation.js";
import {
  emitServerDiagnostic,
  serverDiagnosticFromError,
  type ServerDiagnosticSink,
} from "./diagnostics-log.js";
import type { ServerLogSink } from "./observability/index.js";
import { NpmUpdateAuthDeniedError } from "./package-source-resolution.js";
import {
  ACTIVATION_FAILURE_CODES,
  ACTIVATION_LOCK_FILE,
  ACTIVATOR_FILE,
  commandsPointHere,
  installedVersion,
  PENDING_FILE,
  productionActivatorPorts,
  readPendingActivation,
  RESULT_FILE,
  RUNNING_FOLDER,
  runningPorts,
  stagedPackageRoot,
  takeLock,
  writeDurably,
  type PackageActivationOutcome,
  type PackageActivationReason,
  type PackageActivationResult,
  type PendingPackageActivation,
} from "./update-package-activator.js";
import {
  recordPackageActivation,
  recordPackageStage,
  type PackageStageReason,
} from "./update-package-activity.js";
import {
  globalInstallationAt,
  npmInstallationOf,
  type PackageInstallation,
} from "./update-package-layout.js";
import { impactFromCatalog } from "./update-preflight-impact.js";
import { shippedReleaseImpactCatalog } from "./update-preflight-portable-impact.js";
import { isRecord } from "./update-preflight-registry.js";
import { digestUpdateCandidate } from "./update-candidate-authority.js";

/**
 * The install step of an npm update (ADR-0099, npm updates). npm installs the new version into a prefix of
 * its own beside the running one, inside the same global `node_modules` and therefore on the same
 * volume. The installed Keiko is not touched: npm removes an old version before it downloads the
 * new one, so an in-place install that ended half-way left no working Keiko behind. The next start
 * switches the two folders (`update-package-activator.ts`).
 */

export interface PackageStageRequest {
  readonly sessionId: string;
  readonly correlationId: string;
  readonly currentVersion: string;
  readonly targetVersion: string;
  readonly releaseImpactDigest: string;
  /** Whether the person gave up while another Keiko is waited for. */
  readonly cancelled?: (() => boolean) | undefined;
}

export class PackageStageError extends Error {
  public constructor(public readonly reason: Exclude<PackageStageReason, "none">) {
    super(`package stage refused: ${reason}`);
    this.name = "PackageStageError";
  }
}

export interface PackageStage {
  /** What npm needs to install into the prepared prefix. */
  readonly environment: Readonly<Record<string, string>>;
  /**
   * Checks what npm installed and hands it to the next start. Throws `PackageStageError` and leaves
   * nothing behind when it is not usable or the person cancelled until the very last step.
   */
  readonly publish: (cancelled: () => boolean) => Promise<void>;
  /** Nothing any more once the version was published: the next start switches to it. */
  readonly discard: (reason: "npm-failed" | "cancelled") => Promise<void>;
}

export interface PackageUpdateStager {
  /** Undefined for an installation this update path does not cover (yarn, an unknown layout). */
  readonly prepare: (
    mode: UpdateInstallMode,
    request: PackageStageRequest,
  ) => Promise<PackageStage | undefined>;
  readonly covers: (mode: UpdateInstallMode) => boolean;
  /**
   * Records that this process runs from the installation and listens on the port, so that no other
   * start moves the folder away from under it. It never throws.
   */
  readonly announce: (packageRoot: string | undefined, port: number) => Promise<void>;
  /** The ports of the other Keikos that run from the same installation. */
  readonly otherPorts: (mode: UpdateInstallMode) => Promise<readonly number[]>;
  /** Whether the prepared version still waits for a start. */
  readonly isPending: (mode: UpdateInstallMode, sessionId: string) => boolean;
  /**
   * Hands over how the switch of this update ended, once and only to the Keiko that prepared it.
   * It counts as handed over when `settle` returned: a result that could not be saved comes again.
   */
  readonly takeResult: (
    mode: UpdateInstallMode,
    sessionId: string | undefined,
    settle: (result: PackageActivationResult | undefined) => void,
  ) => void;
  /**
   * Frees what an ended update left behind. Never while a prepared version waits, and only after a
   * day: another Keiko of the same installation may be preparing an update right now.
   */
  readonly removeLeftovers: (mode: UpdateInstallMode) => Promise<void>;
}

export interface PackageUpdateStagerOptions {
  readonly environment: (installation: PackageInstallation) => Readonly<Record<string, string>>;
  /** npm installed another content of this version than the one reviewed. */
  readonly onReviewOutdated?: ((targetVersion: string) => void) | undefined;
  readonly activityLog?: ServerLogSink | undefined;
  readonly diagnostics?: ServerDiagnosticSink | undefined;
  readonly platform?: NodeJS.Platform | undefined;
  readonly activatorSource?: string | undefined;
  readonly now?: (() => number) | undefined;
}

const OUTCOMES: ReadonlySet<string> = new Set<PackageActivationOutcome>([
  "activated",
  "not-activated",
  "rolled-back",
  "kept-after-failed-start",
]);
const REASONS: ReadonlySet<string> = new Set<PackageActivationReason>([
  "none",
  "stage-missing",
  "installation-changed",
  "files-in-use",
  "switch-failed",
  "start-failed",
  "stores-migrated",
  "stop-failed",
]);
const RESULT_TEXT = /^[\w.:-]{1,256}$/u;

function isResult(value: unknown): value is PackageActivationResult {
  return (
    isRecord(value) &&
    value.schemaVersion === 1 &&
    [value.sessionId, value.correlationId, value.fromVersion, value.targetVersion].every(
      (field) => typeof field === "string" && RESULT_TEXT.test(field),
    ) &&
    OUTCOMES.has(String(value.outcome)) &&
    REASONS.has(String(value.reason)) &&
    (value.failureCode === undefined ||
      (ACTIVATION_FAILURE_CODES as readonly unknown[]).includes(value.failureCode)) &&
    Number.isSafeInteger(value.durationMs)
  );
}

function jsonFile(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as unknown;
  } catch {
    // Absent or cut off: the caller treats both as "not there".
    return undefined;
  }
}

/**
 * npm skips an optional package it could not install without failing. The coding runtime is one, so
 * a runtime the running version has must be there again in the new one.
 */
function missingRuntimes(installed: string, staged: string): readonly string[] {
  const manifest = jsonFile(join(staged, "package.json"));
  const optional = isRecord(manifest) ? manifest.optionalDependencies : undefined;
  if (!isRecord(optional)) return [];
  return Object.keys(optional).filter(
    (name) =>
      existsSync(join(installed, "node_modules", name, "package.json")) &&
      !existsSync(join(staged, "node_modules", name, "package.json")),
  );
}

function assertReviewed(staged: string, request: PackageStageRequest): void {
  if (installedVersion(staged) !== request.targetVersion)
    throw new PackageStageError("version-mismatch");
  const catalog = shippedReleaseImpactCatalog(
    jsonFile(join(staged, "release-impact.catalog.json")),
    request.targetVersion,
  );
  const { impact } = impactFromCatalog(catalog, request.currentVersion, request.targetVersion);
  if (impact === undefined || digestUpdateCandidate(impact) !== request.releaseImpactDigest)
    throw new PackageStageError("impact-mismatch");
}

async function flushFile(path: string): Promise<void> {
  // Windows flushes only through a writable handle; elsewhere a read-only file is opened for reading.
  const handle = await open(path, "r+").catch(() => open(path, "r"));
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

const FLUSH_PARALLEL = 32;

/**
 * Puts the staged files on the disk before the switch may use them: a rename survives a power loss
 * sooner than the content of a file that was just written, and a start with empty files would look
 * installed.
 */
async function flushTree(root: string): Promise<void> {
  const entries = await readdir(root, { recursive: true, withFileTypes: true });
  const files = entries.filter((entry) => entry.isFile());
  for (let index = 0; index < files.length; index += FLUSH_PARALLEL) {
    await /* NOSONAR typescript:S9382 -- bounded batches */ Promise.all(
      files
        .slice(index, index + FLUSH_PARALLEL)
        .map((entry) => flushFile(join(entry.parentPath, entry.name))),
    );
  }
}

// Resolved when it is needed: a host that loads this module from no file (the UI tests) has no path.
function activatorSource(): string {
  return fileURLToPath(new URL("./update-package-activator.js", import.meta.url));
}

const LEFTOVER_AGE_MS = 24 * 60 * 60_000;
const REMOVE = { recursive: true, force: true, maxRetries: 3 } as const;
const STAGE_FOLDER = /^s[0-9a-f]{6}$/u;

/** What an update that was ended (a closed computer, a crash) had installed so far. */
async function removeFormerStages(work: string): Promise<void> {
  for (const name of await readdir(work))
    if (STAGE_FOLDER.test(name))
      await /* NOSONAR typescript:S9382 -- one folder after the other */ rm(
        join(work, name),
        REMOVE,
      );
}

async function writeActivator(work: string, source: string): Promise<void> {
  const target = join(work, ACTIVATOR_FILE);
  const code = `#!/usr/bin/env node\n${await readFile(source, "utf8")}`;
  await writeDurably(target, code, productionActivatorPorts());
  // The `keiko` command is linked here for the moment the installation folder is moved.
  await chmod(target, 0o755);
}

/** Held from the first change in the work folder until the update is published or discarded. */
const STAGE_LOCK_FILE = "stage.lock";
/** About 22 s: longer than an abandoned lock takes to be recognised. */
const STAGE_LOCK_POLLS = 90;

async function publishStage(
  installation: PackageInstallation,
  stageId: string,
  request: PackageStageRequest,
  options: Pick<PackageUpdateStagerOptions, "platform" | "activatorSource" | "diagnostics">,
  cancelled: () => boolean,
): Promise<void> {
  const { work, packageRoot } = installation;
  const staged = stagedPackageRoot(work, stageId, options.platform ?? process.platform);
  assertReviewed(staged, request);
  if (missingRuntimes(packageRoot, staged).length > 0)
    throw new PackageStageError("runtime-missing");
  // Only disk space: a file still held open is removed with the other leftovers later.
  await rm(join(work, "cache"), REMOVE).catch((error: unknown) => {
    reportFailure(options.diagnostics, request.correlationId, error);
  });
  await flushTree(join(work, stageId));
  await writeActivator(work, options.activatorSource ?? activatorSource());
  rmSync(join(work, RESULT_FILE), { force: true });
  const pending: PendingPackageActivation = {
    schemaVersion: 1,
    stageId,
    sessionId: request.sessionId,
    correlationId: correlationIdOrUnknown(request.correlationId),
    fromVersion: request.currentVersion,
    targetVersion: request.targetVersion,
  };
  // The last moment to cancel; nothing is awaited between this and the record the next start reads.
  await writeDurably(join(work, PENDING_FILE), `${JSON.stringify(pending)}\n`, {
    ...productionActivatorPorts(),
    rename: (from, to): void => {
      if (cancelled()) throw new PackageStageError("cancelled");
      renameSync(from, to);
    },
  });
}

function reportFailure(
  diagnostics: ServerDiagnosticSink | undefined,
  correlationId: string,
  error: unknown,
): void {
  emitServerDiagnostic(
    diagnostics,
    serverDiagnosticFromError({
      correlationId: correlationIdOrUnknown(correlationId),
      operation: "update.package.stage",
      source: "update-package-stage",
      error,
      redact: (): string => "The new version could not be prepared beside the installed one.",
    }),
  );
}

class NpmPackageStage implements PackageStage {
  public readonly environment: Readonly<Record<string, string>>;
  private readonly prefix: string;
  private readonly startedAt = performance.now();
  private ended = false;

  public constructor(
    private readonly installation: PackageInstallation,
    private readonly stageId: string,
    private readonly request: PackageStageRequest,
    private readonly options: PackageUpdateStagerOptions,
    private readonly release: () => void,
  ) {
    this.prefix = join(installation.work, stageId);
    this.environment = { ...options.environment(installation), npm_config_prefix: this.prefix };
  }

  public readonly publish = async (cancelled: () => boolean): Promise<void> => {
    try {
      await publishStage(this.installation, this.stageId, this.request, this.options, cancelled);
      this.ended = true;
      this.release();
      this.record("none");
    } catch (error) {
      const refusal =
        error instanceof PackageStageError ? error : new PackageStageError("write-failed");
      if (refusal !== error)
        reportFailure(this.options.diagnostics, this.request.correlationId, error);
      if (refusal.reason === "impact-mismatch")
        this.options.onReviewOutdated?.(this.request.targetVersion);
      await this.discard(refusal.reason);
      throw refusal;
    }
  };

  public readonly discard = async (reason: Exclude<PackageStageReason, "none">): Promise<void> => {
    if (this.ended) return;
    this.ended = true;
    try {
      this.record(reason);
      // The cache stays for the retry; a later start without an open update removes it.
      await rm(this.prefix, REMOVE);
    } catch (error) {
      // A program still holds a file. The next update or a later start removes the folder.
      reportFailure(this.options.diagnostics, this.request.correlationId, error);
    } finally {
      this.release();
    }
  };

  private record(reason: PackageStageReason): void {
    recordPackageStage(this.options.activityLog, {
      correlationId: this.request.correlationId,
      sessionId: this.request.sessionId,
      targetVersion: this.request.targetVersion,
      reason,
      durationMs: Math.round(performance.now() - this.startedAt),
    });
  }
}

async function takeStepLock(
  path: string,
  { cancelled }: PackageStageRequest,
  waitPolls?: number,
): Promise<() => void> {
  const release = await takeLock(path, { ...productionActivatorPorts(), cancelled }, waitPolls);
  if (release !== undefined) return release;
  throw new PackageStageError(cancelled?.() === true ? "cancelled" : "in-progress-elsewhere");
}

/** Drops an earlier update. Never while a start is switching to it. */
async function clearFormerUpdate(work: string, request: PackageStageRequest): Promise<void> {
  const release = await takeStepLock(join(work, ACTIVATION_LOCK_FILE), request);
  try {
    await rm(join(work, PENDING_FILE), { force: true });
    await removeFormerStages(work);
  } finally {
    release();
  }
}

async function prepareStage(
  installation: PackageInstallation,
  request: PackageStageRequest,
  options: PackageUpdateStagerOptions,
): Promise<PackageStage> {
  const { work } = installation;
  const startedAt = performance.now();
  let release: (() => void) | undefined;
  try {
    await mkdir(work, { recursive: true });
    release = await takeStepLock(join(work, STAGE_LOCK_FILE), request, STAGE_LOCK_POLLS);
    await clearFormerUpdate(work, request);
  } catch (error) {
    release?.();
    throw refusedPreparation(error, request, options, startedAt);
  }
  // Short: Windows paths below it are already long.
  const stageId = `s${randomBytes(3).toString("hex")}`;
  try {
    return new NpmPackageStage(installation, stageId, request, options, release);
  } catch (error) {
    // The next try must find no held lock.
    release();
    // The person's npm configuration can refuse the update; anything else is a fault of its own.
    if (!(error instanceof CommandDeniedError))
      throw refusedPreparation(error, request, options, startedAt);
    const signIn = error instanceof NpmUpdateAuthDeniedError;
    recordRefusal(signIn ? "sign-in" : "npm-configuration", request, options, startedAt);
    throw error;
  }
}

function refusedPreparation(
  error: unknown,
  request: PackageStageRequest,
  options: PackageUpdateStagerOptions,
  startedAt: number,
): PackageStageError {
  const refusal =
    error instanceof PackageStageError ? error : new PackageStageError("write-failed");
  if (refusal !== error) reportFailure(options.diagnostics, request.correlationId, error);
  recordRefusal(refusal.reason, request, options, startedAt);
  return refusal;
}

function recordRefusal(
  reason: PackageStageReason,
  request: PackageStageRequest,
  options: PackageUpdateStagerOptions,
  startedAt: number,
): void {
  recordPackageStage(options.activityLog, {
    correlationId: request.correlationId,
    sessionId: request.sessionId,
    targetVersion: request.targetVersion,
    reason,
    durationMs: Math.round(performance.now() - startedAt),
  });
}

const PERMISSION_CODES: ReadonlySet<unknown> = new Set(["EACCES", "EPERM", "EROFS"]);

/** An entry nobody stands behind: its process ended, or this Keiko now has the port it names. */
function isFormerEntry(folder: string, name: string, port: number): boolean {
  if (!productionActivatorPorts().isProcessAlive(Number.parseInt(name, 10))) return true;
  const entry = jsonFile(join(folder, name));
  return isRecord(entry) && entry.port === port;
}

async function announceRunning(
  work: string,
  port: number,
  options: PackageUpdateStagerOptions,
): Promise<void> {
  const folder = join(work, RUNNING_FOLDER);
  try {
    mkdirSync(folder, { recursive: true });
    for (const name of readdirSync(folder))
      if (isFormerEntry(folder, name, port)) rmSync(join(folder, name), { force: true });
    const entry = JSON.stringify({ pid: process.pid, port });
    const own = join(folder, `${String(process.pid)}.json`);
    await writeDurably(own, `${entry}\n`, productionActivatorPorts());
  } catch (error) {
    // This account may not write there, on every start: an update by another account does not see
    // this Keiko (ADR-0099). There is nothing a person could do about it here.
    if (PERMISSION_CODES.has((error as NodeJS.ErrnoException).code)) return;
    reportFailure(options.diagnostics, "", error);
  }
}

function takeActivationResult(
  work: string,
  sessionId: string | undefined,
  activityLog: ServerLogSink | undefined,
  settle: (result: PackageActivationResult | undefined) => void,
): void {
  const path = join(work, RESULT_FILE);
  const result = jsonFile(path);
  if (!isResult(result) || result.sessionId !== sessionId) {
    settle(undefined);
    return;
  }
  settle(result);
  rmSync(path, { force: true });
  recordPackageActivation(activityLog, result);
}

const NEVER_LEFTOVER: ReadonlySet<string> = new Set([
  RUNNING_FOLDER,
  ACTIVATION_LOCK_FILE,
  STAGE_LOCK_FILE,
]);

async function removeEndedUpdate(work: string, options: PackageUpdateStagerOptions): Promise<void> {
  if (!existsSync(work) || existsSync(join(work, PENDING_FILE))) return;
  try {
    const age = (options.now ?? Date.now)() - (await stat(work)).mtimeMs;
    // A `keiko` command that could not be restored still starts through this folder.
    if (age < LEFTOVER_AGE_MS || commandsPointHere(work, options.platform ?? process.platform))
      return;
    for (const name of await readdir(work))
      if (!NEVER_LEFTOVER.has(name))
        await /* NOSONAR typescript:S9382 -- one folder after the other */ rm(
          join(work, name),
          REMOVE,
        );
  } catch (error) {
    reportFailure(options.diagnostics, "", error);
  }
}

export function createPackageUpdateStager(
  options: PackageUpdateStagerOptions,
): PackageUpdateStager {
  const workOf = (mode: UpdateInstallMode): string | undefined =>
    npmInstallationOf(mode, options.platform)?.work;
  return {
    covers: (mode) => workOf(mode) !== undefined,
    prepare: async (mode, request): Promise<PackageStage | undefined> => {
      const installation = npmInstallationOf(mode, options.platform);
      return installation === undefined ? undefined : prepareStage(installation, request, options);
    },
    announce: async (packageRoot, port): Promise<void> => {
      const installation = globalInstallationAt(packageRoot, options.platform);
      if (installation !== undefined) await announceRunning(installation.work, port, options);
    },
    otherPorts: async (mode): Promise<readonly number[]> => {
      const work = workOf(mode);
      return work === undefined ? [] : runningPorts(work, productionActivatorPorts(), process.pid);
    },
    isPending: (mode, sessionId): boolean => {
      const work = workOf(mode);
      return work !== undefined && readPendingActivation(work)?.sessionId === sessionId;
    },
    takeResult: (mode, sessionId, settle): void => {
      const work = workOf(mode);
      if (work === undefined) settle(undefined);
      else takeActivationResult(work, sessionId, options.activityLog, settle);
    },
    removeLeftovers: async (mode): Promise<void> => {
      const work = workOf(mode);
      if (work !== undefined) await removeEndedUpdate(work, options);
    },
  };
}
