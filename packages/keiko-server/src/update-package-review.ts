import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readdir, rm, rmdir, stat, statfs } from "node:fs/promises";
import { dirname, join } from "node:path";
import type {
  ReleaseImpactCatalog,
  UpdatePreflightBlockerCode,
} from "@oscharko-dev/keiko-contracts";
import type { CommandResult } from "@oscharko-dev/keiko-tools";
import {
  emitServerDiagnostic,
  serverDiagnosticFromError,
  type ServerDiagnosticSink,
} from "./diagnostics-log.js";
import { NpmUpdateAuthDeniedError } from "./package-source-resolution.js";
import { correlationIdOrUnknown } from "./correlation.js";
import type { ServerLogSink } from "./observability/index.js";
import { PACKAGE_NAME } from "./update-install-mode.js";
import { recordPackageReview, type PackageReviewReason } from "./update-package-activity.js";
import type { PackageInstallation } from "./update-package-layout.js";
import {
  NpmRunFolderError,
  npmFailureOf,
  type NpmFailure,
  type NpmRunner,
} from "./update-package-npm.js";
import { PackageTarballError, readPackageTarball } from "./update-package-tarball.js";
import { shippedReleaseImpactCatalog } from "./update-preflight-portable-impact.js";
import { isRecord } from "./update-preflight-registry.js";
import { failureFromError } from "./update-session-support.js";

/**
 * The review step of an npm update (ADR-0099, npm updates): what a newer version changes is written in the
 * reviewed catalog that version ships. npm itself fetches the package, from the person's registry
 * with the person's sign-in, proxy and certificate authority, and checks it against the registry's
 * integrity value. Keiko reads two files out of it. Nothing of the package is executed or
 * installed, and the installed Keiko is not touched.
 */

const REVIEW_TIMEOUT_MS = 60 * 60_000;
const MAX_PACKAGE_FILE_BYTES = 16 * 1024 * 1024;
const CATALOG_FILE = "package/release-impact.catalog.json";
const MANIFEST_FILE = "package/package.json";
// Measured for 1.7.2: 578 MB installed on Linux, about 510 MB on macOS and Windows, plus the
// downloaded archives until the new version is staged.
const REQUIRED_FREE_BYTES = 1_500_000_000;

export type PackageReview =
  | { readonly status: "reviewed"; readonly catalog: ReleaseImpactCatalog }
  | { readonly status: "refused"; readonly code: PackageReviewBlockerCode };

export type PackageReviewBlockerCode = Extract<
  UpdatePreflightBlockerCode,
  `package-${string}` | "release-impact-missing" | "one-click-ineligible"
>;

export interface PackageReviewRequest {
  readonly installation: PackageInstallation;
  readonly targetVersion: string;
  /** Read inside the review: a configuration that refuses the update refuses the review. */
  readonly environment: () => Readonly<Record<string, string>>;
  readonly correlationId?: string | undefined;
}

export interface PackageReviewer {
  /** What an earlier review of this version found, without asking anybody. */
  readonly known: (
    request: Pick<PackageReviewRequest, "targetVersion">,
  ) => PackageReview | undefined;
  readonly review: (request: PackageReviewRequest) => Promise<PackageReview>;
  /** The registry served other content than the one reviewed: the next check reads it again. */
  readonly forget: (targetVersion: string) => void;
}

export interface PackageReviewerOptions {
  readonly runNpm: NpmRunner;
  readonly activityLog?: ServerLogSink | undefined;
  readonly diagnostics?: ServerDiagnosticSink | undefined;
  readonly freeBytes?: ((path: string) => Promise<number>) | undefined;
}

class ReviewRefusal extends Error {
  public constructor(
    public readonly reason: Exclude<PackageReviewReason, "none">,
    public readonly packageBytes?: number,
  ) {
    super(`package review refused: ${reason}`);
    this.name = "ReviewRefusal";
  }
}

const BLOCKER_FOR: Readonly<
  Record<Exclude<PackageReviewReason, "none">, PackageReviewBlockerCode>
> = {
  "sign-in": "package-sign-in-required",
  "not-found": "package-download-failed",
  checksum: "package-checksum-mismatch",
  network: "package-download-failed",
  "disk-full": "package-disk-space-low",
  permission: "package-folder-not-writable",
  unavailable: "package-manager-unavailable",
  "timed-out": "package-download-failed",
  cancelled: "package-download-failed",
  other: "package-download-failed",
  "folder-not-writable": "package-folder-not-writable",
  "disk-space-low": "package-disk-space-low",
  "package-malformed": "package-unreadable",
  "package-mismatch": "one-click-ineligible",
  "impact-missing": "release-impact-missing",
};

async function availableBytes(path: string): Promise<number> {
  const volume = await statfs(path);
  return volume.bavail * volume.bsize;
}

/** A folder of the installation that could not be written, in the person's terms. */
function writeRefusal(error: unknown): ReviewRefusal {
  const full = error instanceof Error && (error as NodeJS.ErrnoException).code === "ENOSPC";
  return new ReviewRefusal(full ? "disk-space-low" : "folder-not-writable");
}

/** Writing is tried, not asked for: on Windows no permission bit answers it. */
async function assertWritable(folder: string): Promise<void> {
  const probe = join(folder, `.keiko-probe-${randomUUID().slice(0, 8)}`);
  try {
    await mkdir(probe);
    await rmdir(probe);
  } catch (error) {
    throw writeRefusal(error);
  }
}

/** One folder per review: another Keiko of this installation may be reading a package right now. */
async function reviewFolder(work: string): Promise<string> {
  try {
    await mkdir(work, { recursive: true });
    return await mkdtemp(join(work, "review-"));
  } catch (error) {
    throw writeRefusal(error);
  }
}

async function assertInstallable(
  installation: PackageInstallation,
  freeBytes: (path: string) => Promise<number>,
): Promise<void> {
  await assertWritable(installation.nodeModules);
  await assertWritable(dirname(installation.packageRoot));
  await assertWritable(installation.binDir);
  if ((await freeBytes(installation.nodeModules)) < REQUIRED_FREE_BYTES)
    throw new ReviewRefusal("disk-space-low");
}

const THROWN_FAILURES: Readonly<Record<string, NpmFailure>> = {
  "timed-out": "timed-out",
  cancelled: "cancelled",
};

async function packPackage(
  request: PackageReviewRequest,
  runNpm: NpmRunner,
  folder: string,
): Promise<string> {
  const environment = request.environment();
  let result: CommandResult;
  try {
    result = await runNpm({
      args: [
        "pack",
        `${PACKAGE_NAME}@${request.targetVersion}`,
        "--ignore-scripts",
        "--pack-destination",
        folder,
      ],
      environment,
      timeoutMs: REVIEW_TIMEOUT_MS,
      signal: new AbortController().signal,
    });
  } catch (error) {
    // Not npm's doing: a full disk is named, anything else is recorded with its cause.
    if (error instanceof NpmRunFolderError)
      throw error.full ? new ReviewRefusal("disk-space-low") : error;
    // npm is not installed, not on the path, or a company policy refused to start it.
    throw new ReviewRefusal(THROWN_FAILURES[failureFromError(error)] ?? "unavailable");
  }
  if (result.exitCode !== 0) throw new ReviewRefusal(npmFailureOf(result));
  const [archive, ...others] = (await readdir(folder)).filter((name) => name.endsWith(".tgz"));
  if (archive === undefined || others.length > 0) throw new ReviewRefusal("other");
  return join(folder, archive);
}

function parsed(text: string | undefined): unknown {
  if (text === undefined) return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

/** The update replaces the package behind the existing `keiko` command, so that must stay as is. */
function isReplaceable(manifest: unknown, targetVersion: string): boolean {
  if (!isRecord(manifest) || !isRecord(manifest.bin)) return false;
  return (
    manifest.name === PACKAGE_NAME &&
    manifest.version === targetVersion &&
    Object.keys(manifest.bin).length === 1 &&
    manifest.bin.keiko === "dist/cli/index.js"
  );
}

async function readCatalog(archive: string, targetVersion: string): Promise<ReleaseImpactCatalog> {
  const { size } = await stat(archive);
  let files: ReadonlyMap<string, string>;
  try {
    files = await readPackageTarball(
      archive,
      [MANIFEST_FILE, CATALOG_FILE],
      MAX_PACKAGE_FILE_BYTES,
    );
  } catch (error) {
    if (error instanceof PackageTarballError) throw new ReviewRefusal("package-malformed", size);
    throw error;
  }
  if (!isReplaceable(parsed(files.get(MANIFEST_FILE)), targetVersion))
    throw new ReviewRefusal("package-mismatch", size);
  const catalog = shippedReleaseImpactCatalog(parsed(files.get(CATALOG_FILE)), targetVersion);
  if (catalog === undefined) throw new ReviewRefusal("impact-missing", size);
  return catalog;
}

function refusalOf(
  error: unknown,
  correlationId: string | undefined,
  diagnostics: ServerDiagnosticSink | undefined,
): ReviewRefusal {
  if (error instanceof ReviewRefusal) return error;
  // A sign-in that only a variable names is refused before npm runs, and never handed to npm.
  if (error instanceof NpmUpdateAuthDeniedError) return new ReviewRefusal("sign-in");
  emitServerDiagnostic(
    diagnostics,
    serverDiagnosticFromError({
      correlationId: correlationIdOrUnknown(correlationId),
      operation: "update.package.review",
      source: "update-package-review",
      error,
      redact: (): string => "The update package could not be reviewed.",
    }),
  );
  return new ReviewRefusal("other");
}

async function fetchCatalog(
  request: PackageReviewRequest,
  options: PackageReviewerOptions,
): Promise<ReleaseImpactCatalog> {
  await assertInstallable(request.installation, options.freeBytes ?? availableBytes);
  const folder = await reviewFolder(request.installation.work);
  try {
    const archive = await packPackage(request, options.runNpm, folder);
    return await readCatalog(archive, request.targetVersion);
  } finally {
    await removeReviewFolder(folder, request.correlationId, options.diagnostics);
  }
}

/** What was read stands even when the archive is still held open; a later start removes it. */
async function removeReviewFolder(
  folder: string,
  correlationId: string | undefined,
  diagnostics: ServerDiagnosticSink | undefined,
): Promise<void> {
  try {
    await rm(folder, { recursive: true, force: true, maxRetries: 3 });
  } catch (error) {
    refusalOf(error, correlationId, diagnostics);
  }
}

/** Runs one review and records how it ended, whatever that was. */
async function measured(
  request: PackageReviewRequest,
  options: PackageReviewerOptions,
  read: () => Promise<PackageReview>,
): Promise<PackageReview> {
  const startedAt = performance.now();
  const settle = (reason: PackageReviewReason, packageBytes?: number): void => {
    recordPackageReview(options.activityLog, {
      correlationId: request.correlationId,
      targetVersion: request.targetVersion,
      reason,
      packageBytes,
      durationMs: Math.round(performance.now() - startedAt),
    });
  };
  try {
    const review = await read();
    settle("none");
    return review;
  } catch (error) {
    const refusal = refusalOf(error, request.correlationId, options.diagnostics);
    settle(refusal.reason, refusal.packageBytes);
    return { status: "refused", code: BLOCKER_FOR[refusal.reason] };
  }
}

export function createPackageReviewer(options: PackageReviewerOptions): PackageReviewer {
  const reviewed = new Map<string, PackageReview>();
  const running = new Map<string, Promise<PackageReview>>();

  const runReview = (request: PackageReviewRequest): Promise<PackageReview> =>
    measured(request, options, async () => {
      const known = reviewed.get(request.targetVersion);
      if (known !== undefined) {
        // What the version changes is known; whether it still can be installed here may have changed.
        await assertInstallable(request.installation, options.freeBytes ?? availableBytes);
        return known;
      }
      const review: PackageReview = {
        status: "reviewed",
        catalog: await fetchCatalog(request, options),
      };
      reviewed.set(request.targetVersion, review);
      return review;
    });

  return {
    known: (request) => reviewed.get(request.targetVersion),
    forget: (targetVersion): void => {
      reviewed.delete(targetVersion);
    },
    review: (request): Promise<PackageReview> => {
      const current = running.get(request.targetVersion);
      if (current !== undefined) return current;
      const started = runReview(request).finally(() => running.delete(request.targetVersion));
      running.set(request.targetVersion, started);
      return started;
    },
  };
}
