import { lstatSync, realpathSync } from "node:fs";
import { lstat, realpath } from "node:fs/promises";
import { isAbsolute, win32 } from "node:path";
import {
  environmentVariableNames,
  environmentVariableValue,
} from "@oscharko-dev/keiko-contracts/runtime/process-environment";
import { reportServerLogFailure, type ServerLogSink } from "@oscharko-dev/keiko-activity-log";
import { readAppContainerDirectories } from "@oscharko-dev/keiko-security";
import { AbortDeadlineRaceError, raceAbortDeadline } from "../abort-race.js";
import { mapWithConcurrency } from "../bounded-concurrency.js";
import {
  recordLaunchPhase,
  RUNTIME_LAUNCH_PHASE_OPERATION,
  type WindowsSearchPathLaunchPhase,
} from "./codingRuntimeActivityOperations.js";
import { pathIsContained } from "./nativeRuntimeProcessPaths.js";
import type { WindowsFilesystemGrant } from "./nativeRuntimeProcessProtocol.js";

const LOCAL_WINDOWS_DIRECTORY = /^[a-z]:[\\/][^<>:"|?*;]*$/iu;
const SEARCH_PATH_PROBE_MS = 45_000;
const SEARCH_PATH_STAT_CONCURRENCY = 4;

export type WindowsDirectoryAccessProbe = typeof readAppContainerDirectories;

function includesControlCharacter(path: string): boolean {
  for (const char of path) {
    if ((char.codePointAt(0) ?? 0x20) < 0x20) return true;
  }
  return false;
}

/** Local, absolute entries as seen by Windows program search, including paired quotes. */
function searchDirectory(entry: string, platform = process.platform): string | undefined {
  const trimmed = entry.trim();
  const path = trimmed.startsWith('"') && trimmed.endsWith('"') ? trimmed.slice(1, -1) : trimmed;
  if (platform !== "win32") return isAbsolute(path) ? path : undefined;
  if (!LOCAL_WINDOWS_DIRECTORY.test(path) || includesControlCharacter(path)) return undefined;
  const normalized = win32.normalize(path);
  // Windows shell and PowerShell APIs can resolve trailing dots or whitespace differently.
  return normalized.split("\\").some((part) => /[.\s]$/u.test(part)) ? undefined : normalized;
}

export function originalWindowsSearchPath(path: string | undefined): string | undefined {
  // Keep the existing system PATH default if the inherited value contains no absolute directory.
  return path?.split(";").some((entry) => searchDirectory(entry, "win32") !== undefined)
    ? path
    : undefined;
}

interface DirectoryProof {
  readonly path: string;
  readonly identity: string;
}

interface SearchPathInspection {
  readonly directories: ReadonlyMap<number, DirectoryProof>;
  readonly ambient: ReadonlySet<string>;
  readonly refusals: SearchPathRefusals;
  readonly deadlineExceeded: boolean;
  readonly startedAtMs: number;
}

interface SearchPathRefusals {
  missing: number;
  filesystem: number;
  acl: number;
}

function emptyRefusals(): SearchPathRefusals {
  return { missing: 0, filesystem: 0, acl: 0 };
}

function recordSearchPathRefusal(
  refusals: SearchPathRefusals,
  reason: keyof SearchPathRefusals,
  count = 1,
): void {
  refusals[reason] += count;
}

function filesystemRefusal(error: unknown): "missing" | "filesystem" {
  const code = error instanceof Error && "code" in error ? error.code : undefined;
  return code === "ENOENT" || code === "ENOTDIR" ? "missing" : "filesystem";
}

async function directoryIdentity(path: string): Promise<string | undefined> {
  const stat = await lstat(path, { bigint: true });
  return stat.isDirectory() ? [stat.dev, stat.ino, stat.ctimeNs].join(":") : undefined;
}

async function checkDirectory<T>(
  read: () => Promise<T>,
  refusals: SearchPathRefusals,
  signal: AbortSignal,
): Promise<T | undefined> {
  try {
    return await read();
  } catch (error) {
    signal.throwIfAborted();
    recordSearchPathRefusal(refusals, filesystemRefusal(error));
    return undefined;
  }
}

async function resolveSearchDirectory(
  entry: string,
  signal: AbortSignal,
  refusals: SearchPathRefusals,
): Promise<DirectoryProof | undefined> {
  const directory = searchDirectory(entry);
  if (directory === undefined) return undefined;
  return checkDirectory(
    async () => {
      const path = searchDirectory(await realpath(directory));
      if (path === undefined || signal.aborted) return undefined;
      const identity = await directoryIdentity(path);
      return identity === undefined ? undefined : { path, identity };
    },
    refusals,
    signal,
  );
}

async function readAmbientDirectories(
  paths: readonly string[],
  signal: AbortSignal,
  probe: WindowsDirectoryAccessProbe,
  refusals: SearchPathRefusals,
): Promise<ReadonlySet<string>> {
  try {
    const { readable, unavailableCount } = await probe(paths, signal);
    signal.throwIfAborted();
    recordSearchPathRefusal(refusals, "acl", unavailableCount);
    return readable;
  } catch {
    signal.throwIfAborted();
    recordSearchPathRefusal(refusals, "acl", paths.length);
    return new Set();
  }
}

async function existingDirectoryGrants(
  candidates: readonly DirectoryProof[],
  signal: AbortSignal,
  probe: WindowsDirectoryAccessProbe,
  refusals: SearchPathRefusals,
): Promise<ReadonlySet<string>> {
  if (candidates.length === 0) return new Set();
  const paths = [...new Set(candidates.map(({ path }) => path))];
  const readable = await readAmbientDirectories(paths, signal, probe, refusals);
  const proofs = await mapWithConcurrency(
    candidates,
    SEARCH_PATH_STAT_CONCURRENCY,
    async (entry) => {
      if (!readable.has(entry.path)) return undefined;
      const identity = await checkDirectory(() => directoryIdentity(entry.path), refusals, signal);
      return entry.identity === identity ? entry.path : undefined;
    },
    signal,
  );
  return new Set(proofs.filter((path) => path !== undefined));
}

/** Read the ACLs of candidate directories not already covered by an admitted launch grant. */
export async function inspectWindowsSearchPath(
  path: string | undefined,
  grants: readonly WindowsFilesystemGrant[],
  signal: AbortSignal,
  probe: WindowsDirectoryAccessProbe = readAppContainerDirectories,
): Promise<SearchPathInspection> {
  const startedAtMs = Date.now();
  const directories = new Map<number, DirectoryProof>();
  const refusals = emptyRefusals();
  const entries = path?.split(";") ?? [];
  const nowMs = (): number => performance.now();
  const result = await raceAbortDeadline(
    async ({ signal: budget }) => {
      await mapWithConcurrency(
        entries,
        SEARCH_PATH_STAT_CONCURRENCY,
        async (entry, index, active) => {
          const directory = await resolveSearchDirectory(entry, active, refusals);
          if (!active.aborted && directory !== undefined) directories.set(index, directory);
        },
        budget,
      );
      budget.throwIfAborted();
      const candidates = entries.flatMap((_, index) => {
        const directory = directories.get(index);
        return directory !== undefined && !inGrant(grants, directory.path) ? [directory] : [];
      });
      const ambient = await existingDirectoryGrants(candidates, budget, probe, refusals);
      return { ambient, deadlineExceeded: false };
    },
    { deadlineAtMs: nowMs() + SEARCH_PATH_PROBE_MS, nowMs, signal },
  ).catch((error: unknown) => {
    if (error instanceof AbortDeadlineRaceError && error.reason === "timeout")
      return { ambient: new Set<string>(), deadlineExceeded: true };
    throw error;
  });
  return { directories, refusals, startedAtMs, ...result };
}

function inGrant(grants: readonly WindowsFilesystemGrant[], path: string): boolean {
  return grants.some((grant) => pathIsContained(grant.path, path));
}

/** Only the synchronous supervisor entry point uses this path, beneath already resolved grants. */
function resolveGrantedDirectory(
  entry: string,
  grants: readonly WindowsFilesystemGrant[],
  refusals: SearchPathRefusals,
): string | undefined {
  const path = searchDirectory(entry);
  if (path === undefined || !inGrant(grants, path)) return undefined;
  try {
    const resolved = searchDirectory(realpathSync.native(path));
    return resolved !== undefined && lstatSync(resolved).isDirectory() ? resolved : undefined;
  } catch (error) {
    recordSearchPathRefusal(refusals, filesystemRefusal(error));
    return undefined;
  }
}

interface SearchPathLog {
  readonly sink: ServerLogSink;
  readonly runId: string;
}

function recordSearchPathInspection(
  { sink, runId }: SearchPathLog,
  summary: WindowsSearchPathLaunchPhase,
  startedAtMs: number,
): void {
  try {
    recordLaunchPhase(sink, runId, summary, startedAtMs);
  } catch (error) {
    reportServerLogFailure(error, {
      op: RUNTIME_LAUNCH_PHASE_OPERATION.op,
      correlationId: runId,
      loss: "event-dropped",
    });
  }
}

export function confinedWindowsSearchEnvironment(
  env: Readonly<Record<string, string>>,
  path: string | undefined,
  grants: readonly WindowsFilesystemGrant[],
  log: SearchPathLog,
  inspection?: SearchPathInspection,
): { readonly env: Readonly<Record<string, string>>; readonly omittedCount: number } {
  if (path === undefined) return { env, omittedCount: 0 };
  const startedAtMs = inspection?.startedAtMs ?? Date.now();
  const refusals = inspection?.refusals ?? emptyRefusals();
  const entries = path.split(";");
  const kept = entries.flatMap((entry, index) => {
    const directory =
      inspection === undefined
        ? resolveGrantedDirectory(entry, grants, refusals)
        : inspection.directories.get(index)?.path;
    if (directory === undefined) return [];
    return inGrant(grants, directory) || inspection?.ambient.has(directory) === true
      ? [directory]
      : [];
  });
  const projected = { ...env };
  for (const alias of environmentVariableNames(env, "PATH", "win32"))
    Reflect.deleteProperty(projected, alias);
  const omittedCount = entries.length - kept.length;
  recordSearchPathInspection(
    log,
    {
      phase: "windows-search-path",
      windowsPathOmittedCount: omittedCount,
      windowsPathMissingCount: refusals.missing,
      windowsPathFilesystemFailureCount: refusals.filesystem,
      windowsPathAclFailureCount: refusals.acl,
      windowsPathDeadlineExceeded: inspection?.deadlineExceeded ?? false,
    },
    startedAtMs,
  );
  return { env: { ...projected, PATH: kept.join(";") }, omittedCount };
}

export function windowsSearchPath(env: Readonly<Record<string, string>>): string | undefined {
  return environmentVariableValue(env, "PATH", "win32");
}
