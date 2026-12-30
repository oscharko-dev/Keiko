import { prepareTempDirectory } from "@oscharko-dev/keiko-security";
// The host fetch before a Python test step (#4931): the step's sandbox has no network, so the
// packages are fetched first, the way npm's bootstrap installs before a check. Only wheels and only
// registry requirements (python.ts), so no code of the project or of a package runs on the host.
// The person's package source arrives resolved by the server: the index with its login, the proxy
// and the extra certificate file, all in the child's environment and never as arguments. pip reads
// no configuration of its own, so it gets the trust npm gets (npmTrust.ts) as one certificate file. pip runs in a new empty
// folder outside the project and writes there, so nothing the project holds can be a file it reads,
// and the result is then copied into the project's run folder, which is replaced, never followed.

import { realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { redact } from "@oscharko-dev/keiko-security";
import {
  CommandCancelledError,
  CommandTimeoutError,
  DEFAULT_SANDBOX_POLICY,
  runCommand,
  type CommandResult,
  type CommandRule,
  type RunCommandDeps,
} from "@oscharko-dev/keiko-tools";
import { defaultResolveExecutable } from "@oscharko-dev/keiko-tools/internal/exec";
import { resolveWithinWorkspace, type WorkspaceInfo } from "@oscharko-dev/keiko-workspace";
import { nodeWorkspaceFs } from "@oscharko-dev/keiko-workspace/internal/fs";
import {
  reportDependencyBootstrapFailure,
  type DependencyBootstrapDeps,
  type DependencyBootstrapOutcome,
} from "./dependencies.js";
import { outputExcerpt } from "./excerpt.js";
import { npmTrustedCertificates } from "./npmTrust.js";
import {
  admitPythonRequirements,
  PYTHON_EXECUTABLE,
  PYTHON_FETCH_PROGRAM,
  PYTHON_REQUIREMENT_FILES,
  PYTHON_RUN_PACKAGES,
  pythonFetchArguments,
} from "./python.js";
import { fetchOutcome, publishRunFolder } from "./run-folder.js";

export const PYTHON_FETCH_COMMAND_RULES: readonly CommandRule[] = Object.freeze([
  {
    executable: PYTHON_EXECUTABLE,
    allowedSubcommands: Object.freeze([PYTHON_FETCH_PROGRAM]),
    requiredLeadingFlags: Object.freeze(["-I", "-P", "-c"]),
  },
]);

const FETCH_TIMEOUT_MS = 15 * 60_000;
const MAX_OUTPUT_BYTES = 256 * 1024;

export interface PythonFetchDeps extends Pick<
  DependencyBootstrapDeps,
  | "workspace"
  | "fs"
  | "spawn"
  | "processEnv"
  | "now"
  | "signal"
  | "resolveExecutable"
  | "platform"
  | "onTerminated"
  | "onFailure"
> {
  readonly source?: PythonPackageSource | undefined;
}

/** How this host reaches Python packages, as the server resolved it. */
export interface PythonPackageSource {
  /**
   * The index with its login; `unusable` when the configured one cannot be used; absent means
   * pip's default index.
   */
  readonly indexUrl?: string | undefined;
  /** The further indexes the person configured, each with its login. */
  readonly extraIndexUrls?: readonly string[] | undefined;
  /** A PEM file the person or administrator names, trusted in addition to the usual roots. */
  readonly extraCaFile?: string | undefined;
  /** `HTTPS_PROXY`, `HTTP_PROXY` and `NO_PROXY` of Keiko's egress. */
  readonly proxyEnv?: Readonly<Record<string, string>> | undefined;
}

type Requirements =
  | { readonly kind: "admitted"; readonly requirements: readonly string[] }
  | { readonly kind: "refused"; readonly detail: string };

function readRequirements(deps: PythonFetchDeps): Requirements {
  const requirements: string[] = [];
  for (const name of PYTHON_REQUIREMENT_FILES) {
    const path = resolveWithinWorkspace(deps.workspace.root, name);
    if (!deps.fs.exists(path)) continue;
    // A link could name any file of the person's, whose text would be sent to the index.
    if (deps.fs.realPath(path) !== join(deps.fs.realPath(deps.workspace.root), name)) {
      return { kind: "refused", detail: `${name} is a link, not a file of the project` };
    }
    const admitted = admitPythonRequirements(deps.fs.readFileUtf8(path));
    if (admitted.kind === "refused") {
      return {
        kind: "refused",
        detail: `${name} line ${String(admitted.line)} is not a package from the registry`,
      };
    }
    requirements.push(...admitted.requirements);
  }
  return { kind: "admitted", requirements };
}

// pip skips its configuration files only when the variable is Python's own `os.devnull`.
function noPipConfiguration(platform: NodeJS.Platform): string {
  return platform === "win32" ? "nul" : "/dev/null";
}

// The interpreter is resolved against the project, so one the project carries is never started.
function fetchRunDeps(
  deps: PythonFetchDeps,
  neutral: WorkspaceInfo,
  caFile: string,
): RunCommandDeps {
  const executable = (deps.resolveExecutable ?? defaultResolveExecutable)(PYTHON_EXECUTABLE, {
    workspace: deps.workspace,
    processEnv: deps.processEnv,
    fs: deps.fs,
  });
  return {
    workspace: neutral,
    policy: {
      ...DEFAULT_SANDBOX_POLICY,
      maxOutputBytes: MAX_OUTPUT_BYTES,
      outputOverflow: "retain-head-tail",
      defaultTimeoutMs: FETCH_TIMEOUT_MS,
      network: "inherit",
      pinnedEnv: {
        ...DEFAULT_SANDBOX_POLICY.pinnedEnv,
        PIP_CONFIG_FILE: noPipConfiguration(deps.platform ?? process.platform),
        PIP_CERT: caFile,
        ...deps.source?.proxyEnv,
        ...(deps.source?.indexUrl === undefined ? {} : { PIP_INDEX_URL: deps.source.indexUrl }),
        ...(deps.source?.extraIndexUrls === undefined
          ? {}
          : { PIP_EXTRA_INDEX_URL: deps.source.extraIndexUrls.join(" ") }),
      },
    },
    commandRules: PYTHON_FETCH_COMMAND_RULES,
    spawn: deps.spawn,
    processEnv: deps.processEnv,
    now: deps.now,
    fs: nodeWorkspaceFs,
    resolveExecutable: () => executable,
    ...(deps.platform === undefined ? {} : { platform: deps.platform }),
  };
}

function failedFetch(
  state: "failed" | "timed-out" | "cancelled",
  exitCode: number | null,
  durationMs: number,
): DependencyBootstrapOutcome {
  return fetchOutcome(
    state,
    exitCode,
    durationMs,
    `pip install ${state} (exit ${String(exitCode ?? "none")})`,
  );
}

async function install(
  requirements: readonly string[],
  deps: PythonFetchDeps,
  scratch: string,
): Promise<DependencyBootstrapOutcome> {
  const neutral = { ...deps.workspace, root: scratch, selectedRoot: scratch };
  const fetched = join(scratch, "packages");
  const caFile = join(scratch, "ca.pem");
  writeFileSync(caFile, npmTrustedCertificates(deps.source?.extraCaFile).join("\n"), {
    mode: 0o600,
  });
  const result = await runCommand(
    {
      command: PYTHON_EXECUTABLE,
      args: pythonFetchArguments(requirements, fetched),
      cwd: undefined,
      timeoutMs: FETCH_TIMEOUT_MS,
      signal: deps.signal ?? new AbortController().signal,
      onTerminated: deps.onTerminated,
    },
    fetchRunDeps(deps, neutral, caFile),
  );
  if (result.exitCode !== 0) {
    return {
      ...failedPip(result),
      excerpt: outputExcerpt(result),
    };
  }
  return publishRunFolder(fetched, deps.workspace.root, PYTHON_RUN_PACKAGES)
    ? fetchOutcome("installed", 0, result.durationMs)
    : fetchOutcome(
        "refused",
        0,
        result.durationMs,
        `${PYTHON_RUN_PACKAGES} is not the run's own folder`,
      );
}

function pipRefusal(output: string): string | undefined {
  if (output.includes("CERTIFICATE_VERIFY_FAILED"))
    return "the certificate of the Python package index is not trusted";
  return /\b401\b/u.test(output) ? "the Python package index rejected the sign-in" : undefined;
}

// pip says which of the two a person can act on; anything else stays its exit code.
function failedPip(result: CommandResult): DependencyBootstrapOutcome {
  const reason = pipRefusal(`${result.stdout}\n${result.stderr}`);
  return reason === undefined
    ? failedFetch("failed", result.exitCode, result.durationMs)
    : fetchOutcome("failed", result.exitCode, result.durationMs, reason);
}

function thrownFetch(error: unknown, durationMs: number): DependencyBootstrapOutcome {
  if (error instanceof CommandCancelledError) return failedFetch("cancelled", null, durationMs);
  if (error instanceof CommandTimeoutError) return failedFetch("timed-out", null, durationMs);
  // The index URL carries the login: only the redacted text leaves.
  const detail = error instanceof Error ? redact(error.message) : "pip could not be started";
  return fetchOutcome("failed", null, durationMs, detail);
}

export async function fetchPythonPackages(
  deps: PythonFetchDeps,
): Promise<DependencyBootstrapOutcome> {
  const startedAt = deps.now();
  // Never pip's public default around the index the person chose.
  if (deps.source?.indexUrl === "unusable") {
    return fetchOutcome("refused", null, 0, "the configured Python package index cannot be used");
  }
  const admitted = readRequirements(deps);
  if (admitted.kind === "refused") return fetchOutcome("refused", null, 0, admitted.detail);
  if (admitted.requirements.length === 0) return fetchOutcome("none", null, 0);
  const scratch = prepareTempDirectory("keiko-python-fetch-", (path) => realpathSync.native(path));
  try {
    return await install(admitted.requirements, deps, scratch);
  } catch (error) {
    reportDependencyBootstrapFailure(deps, "command", error);
    return thrownFetch(error, deps.now() - startedAt);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
