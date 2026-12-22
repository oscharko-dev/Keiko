import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { chmod, mkdir, open, readdir, readFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { UpdateInstallMode } from "@oscharko-dev/keiko-contracts";
import { correlationIdOrUnknown } from "./correlation.js";
import {
  emitServerDiagnostic,
  serverDiagnosticFromError,
  type ServerDiagnosticSink,
} from "./diagnostics-log.js";
import type { ServerLogSink } from "./observability/index.js";
import {
  ACTIVATION_FAILURE_CODES,
  ACTIVATOR_FILE,
  installedVersion,
  PENDING_FILE,
  readPendingActivation,
  RESULT_FILE,
  stagedPackageRoot,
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
import { npmInstallationOf, type PackageInstallation } from "./update-package-layout.js";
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
  /** Checks what npm installed and hands it to the next start; throws `PackageStageError`. */
  readonly publish: () => Promise<void>;
  readonly discard: (reason: "npm-failed" | "cancelled") => Promise<void>;
}

export interface PackageUpdateStager {
  /** Undefined for an installation this update path does not cover (yarn, an unknown layout). */
  readonly prepare: (
    mode: UpdateInstallMode,
    request: PackageStageRequest,
  ) => Promise<PackageStage | undefined>;
  readonly covers: (mode: UpdateInstallMode) => boolean;
  /** Whether the prepared version still waits for a start. */
  readonly isPending: (mode: UpdateInstallMode, sessionId: string) => boolean;
  /** How the last switch ended, reported once. */
  readonly takeResult: (mode: UpdateInstallMode) => PackageActivationResult | undefined;
  /**
   * Frees what an ended update left behind. Never while a prepared version waits, and only after a
   * day: another Keiko of the same installation may be preparing an update right now.
   */
  readonly removeLeftovers: (mode: UpdateInstallMode) => Promise<void>;
}

export interface PackageUpdateStagerOptions {
  readonly environment: (installation: PackageInstallation) => Readonly<Record<string, string>>;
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
      ACTIVATION_FAILURE_CODES.some((code) => code === value.failureCode)) &&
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
  const handle = await open(path, "r+").catch(() => undefined);
  if (handle === undefined) return;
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
    await Promise.all(
      files
        .slice(index, index + FLUSH_PARALLEL)
        .map((entry) => flushFile(join(entry.parentPath, entry.name))),
    );
  }
}

const ACTIVATOR_SOURCE = fileURLToPath(new URL("./update-package-activator.js", import.meta.url));

const LEFTOVER_AGE_MS = 24 * 60 * 60_000;
const REMOVE = { recursive: true, force: true, maxRetries: 3 } as const;
const STAGE_FOLDER = /^s[0-9a-f]{6}$/u;

/** What an update that was ended (a closed computer, a crash) had installed so far. */
async function removeFormerStages(work: string): Promise<void> {
  for (const name of await readdir(work))
    if (STAGE_FOLDER.test(name)) await rm(join(work, name), REMOVE);
}

async function writeActivator(work: string, source: string): Promise<void> {
  const target = join(work, ACTIVATOR_FILE);
  writeDurably(target, `#!/usr/bin/env node\n${await readFile(source, "utf8")}`);
  // The `keiko` command is linked here for the moment the installation folder is moved.
  await chmod(target, 0o755);
}

async function publishStage(
  installation: PackageInstallation,
  stageId: string,
  request: PackageStageRequest,
  options: Pick<PackageUpdateStagerOptions, "platform" | "activatorSource">,
): Promise<void> {
  const { work, packageRoot } = installation;
  const staged = stagedPackageRoot(work, stageId, options.platform ?? process.platform);
  assertReviewed(staged, request);
  if (missingRuntimes(packageRoot, staged).length > 0)
    throw new PackageStageError("runtime-missing");
  await rm(join(work, "cache"), REMOVE);
  await flushTree(join(work, stageId));
  await writeActivator(work, options.activatorSource ?? ACTIVATOR_SOURCE);
  rmSync(join(work, RESULT_FILE), { force: true });
  const pending: PendingPackageActivation = {
    schemaVersion: 1,
    stageId,
    sessionId: request.sessionId,
    correlationId: correlationIdOrUnknown(request.correlationId),
    fromVersion: request.currentVersion,
    targetVersion: request.targetVersion,
  };
  writeDurably(join(work, PENDING_FILE), `${JSON.stringify(pending)}\n`);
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

  public constructor(
    private readonly installation: PackageInstallation,
    private readonly stageId: string,
    private readonly request: PackageStageRequest,
    private readonly options: PackageUpdateStagerOptions,
  ) {
    this.prefix = join(installation.work, stageId);
    this.environment = { ...options.environment(installation), npm_config_prefix: this.prefix };
  }

  public readonly publish = async (): Promise<void> => {
    try {
      await publishStage(this.installation, this.stageId, this.request, this.options);
      this.record("none");
    } catch (error) {
      const refusal =
        error instanceof PackageStageError ? error : new PackageStageError("write-failed");
      if (refusal !== error)
        reportFailure(this.options.diagnostics, this.request.correlationId, error);
      this.record(refusal.reason);
      await rm(this.prefix, REMOVE);
      throw refusal;
    }
  };

  public readonly discard = async (reason: "npm-failed" | "cancelled"): Promise<void> => {
    this.record(reason);
    await rm(join(this.installation.work, PENDING_FILE), { force: true });
    // The cache stays for the retry; a later start without an open update removes it.
    await rm(this.prefix, REMOVE);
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

async function prepareStage(
  installation: PackageInstallation,
  request: PackageStageRequest,
  options: PackageUpdateStagerOptions,
): Promise<PackageStage> {
  const { work } = installation;
  await mkdir(work, { recursive: true });
  await rm(join(work, PENDING_FILE), { force: true });
  await removeFormerStages(work);
  // Short: Windows paths below it are already long.
  return new NpmPackageStage(installation, `s${randomBytes(3).toString("hex")}`, request, options);
}

function takeActivationResult(
  work: string,
  activityLog: ServerLogSink | undefined,
): PackageActivationResult | undefined {
  const path = join(work, RESULT_FILE);
  const result = jsonFile(path);
  if (!isResult(result)) return undefined;
  rmSync(path, { force: true });
  recordPackageActivation(activityLog, result);
  return result;
}

async function removeWorkFolder(work: string, options: PackageUpdateStagerOptions): Promise<void> {
  if (!existsSync(work) || existsSync(join(work, PENDING_FILE))) return;
  try {
    const age = (options.now ?? Date.now)() - (await stat(work)).mtimeMs;
    if (age >= LEFTOVER_AGE_MS) await rm(work, REMOVE);
  } catch (error) {
    reportFailure(options.diagnostics, "update-package-leftovers", error);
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
    isPending: (mode, sessionId): boolean => {
      const work = workOf(mode);
      return work !== undefined && readPendingActivation(work)?.sessionId === sessionId;
    },
    takeResult: (mode): PackageActivationResult | undefined => {
      const work = workOf(mode);
      return work === undefined ? undefined : takeActivationResult(work, options.activityLog);
    },
    removeLeftovers: async (mode): Promise<void> => {
      const work = workOf(mode);
      if (work !== undefined) await removeWorkFolder(work, options);
    },
  };
}
