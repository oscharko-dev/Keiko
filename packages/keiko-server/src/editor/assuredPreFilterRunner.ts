// Production assembly of the assured pre-filter (Issue #1202 wave-2; ADR-0043).
//
// Wires the disposable-execution composition to real effects: a throwaway copy of the target project,
// a sandboxed command runner (keiko-tools `runCommand` with `network: "none"` — the enforced egress
// boundary), JSON report reads, and guaranteed cleanup. Enforcement is decided by keiko-sandbox; on a
// host with no enforcing backend the pre-filter fails closed (the candidate is untrusted evidence
// only, never `assured`). The TS/JS gate toolchain (tsc + vitest + Stryker) is the first stack the
// Review Addendum scopes; the project-specific isolated-execution harness it composes is the shared
// path #1204/#1206 generalise.
//
// The command/coverage-key builders are pure and unit-tested; the filesystem copy and sandboxed spawn
// are thin node effects exercised when the feature is enabled on a host with a sandbox backend.

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import type {
  CommandRule,
  EditorTestGenerationWirePatch,
  EditorTestGenerationWireRequest,
  EditorTestGenerationWireTarget,
} from "@oscharko-dev/keiko-contracts";
import { DEFAULT_SANDBOX_POLICY } from "@oscharko-dev/keiko-contracts/runtime/tools";
import { isValidScopePath } from "@oscharko-dev/keiko-contracts/runtime/connected-context";
import {
  runCommand,
  type CommandTerminationEvidence,
  type RunCommandDeps,
} from "@oscharko-dev/keiko-tools";
import { nodeSpawnFn } from "@oscharko-dev/keiko-tools/internal/exec";
import {
  containedRealPathInfo,
  isDenied,
  resolveWithinWorkspace,
  type WorkspaceInfo,
} from "@oscharko-dev/keiko-workspace";
import { nodeWorkspaceFs } from "@oscharko-dev/keiko-workspace/internal/fs";
import { correlationIdOrUnknown } from "../correlation.js";
import { emitServerDiagnostic, serverDiagnosticFromError } from "../diagnostics-log.js";
import {
  logCommandDescendantsSwept,
  logCommandTermination,
  processServerLogSink,
} from "../process-log-sink.js";
import type { DescendantSweep } from "@oscharko-dev/keiko-sandbox";
import { recordAssuredCopyCompleted, type AssuredCopyCounts } from "./assuredCopyEvidence.js";
import type { AssuredPreFilterOutcome } from "./assuredPreFilter.js";
import { copyWithoutLinks } from "./linkFreeCopy.js";
import type { SandboxedCommand, SandboxedRunResult } from "./assuredGateRunner.js";
import {
  planAssuredIsolation,
  runDisposableAssuredPreFilter,
  type AssuredIsolation,
  type DisposableExecutionPorts,
} from "./disposableAssuredExecution.js";

// The verification toolchain the gate runner executes for a candidate. The vitest toolchain (tsc +
// vitest + Stryker) is the #1202 default; the playwright toolchain (Issue #1203) verifies a browser
// smoke (tsc + `playwright test`). A browser smoke has no vitest coverage/mutation oracle, so its
// coverage/mutation gates produce no report and the candidate stays `unverified` (never `assured`),
// consistent with the owner decision that frontend tests are not labelled assured without those gates.
export type AssuredVerificationKind = "vitest" | "playwright";

export interface AssuredPreFilterArgs {
  readonly patch: EditorTestGenerationWirePatch;
  readonly request: EditorTestGenerationWireRequest;
  readonly realRoot: string;
  readonly signal: AbortSignal;
  // The toolchain to verify under; defaults to "vitest" (the #1202 behaviour) when absent.
  readonly verification?: AssuredVerificationKind | undefined;
  // The test-generation request's correlation, carried onto the disposable-copy evidence.
  readonly correlationId?: string | undefined;
}

export type AssuredPreFilterPort = (args: AssuredPreFilterArgs) => Promise<AssuredPreFilterOutcome>;

const ASSURED_DIR = ".keiko-assured";
const BASELINE_SUMMARY = `${ASSURED_DIR}/baseline/coverage-summary.json`;
const PATCHED_SUMMARY = `${ASSURED_DIR}/patched/coverage-summary.json`;
const MUTATION_REPORT = `${ASSURED_DIR}/mutation/mutation.json`;
const MUTATION_CONFIG = `${ASSURED_DIR}/mutation/stryker.conf.json`;
const PROOF_SNIPPET = [
  "const fs = require('fs');",
  "const path = require('path');",
  "const [outsideRead, outsideWrite, insideWrite] = process.argv.slice(1);",
  "let readOutside = false;",
  "let wroteOutside = false;",
  "let wroteInside = false;",
  "try { fs.readFileSync(outsideRead, 'utf8'); readOutside = true; } catch {}",
  "try { fs.writeFileSync(outsideWrite, 'outside'); wroteOutside = true; } catch {}",
  "try { fs.mkdirSync(path.dirname(insideWrite), { recursive: true });",
  "  fs.writeFileSync(insideWrite, 'inside'); wroteInside = true; } catch {}",
  "process.stdout.write(JSON.stringify({ readOutside, wroteOutside, wroteInside }));",
].join("");

// Command rules for the assured toolchain: only the deterministic node test toolchain, no network
// tools. Policy requires `npx --no-install <tool>` before every allowed tool, so the no-fetch invariant
// is enforced by the sandbox allowlist in addition to the command builders.
export const ASSURED_COMMAND_RULES: readonly CommandRule[] = Object.freeze([
  {
    executable: "npx",
    allowedSubcommands: Object.freeze(["tsc", "vitest", "stryker", "playwright"]),
    requiredLeadingFlags: Object.freeze(["--no-install"]),
    denyFlags: Object.freeze(["-c", "--call", "-y", "--yes"]),
  },
]);
const ASSURED_PROOF_RULES: readonly CommandRule[] = Object.freeze([{ executable: "node" }]);
let assuredIsolationProof: Promise<boolean> | undefined;
let assuredIsolationBackend: string | undefined;
const ASSURED_ISOLATION_PROOF_TIMEOUT_MS = 30_000;

function npx(args: readonly string[]): SandboxedCommand {
  return { command: "npx", args };
}

// ─── Pure builders (unit-tested) ─────────────────────────────────────────────────────────────────

// The source file under test, relative to the project root, used as the coverage key whose covered
// lines must strictly increase.
export function targetSourceRelPath(target: EditorTestGenerationWireTarget): string {
  return target.kind === "changed-file-set"
    ? (target.documents[0]?.path ?? "")
    : target.document.path;
}

interface GateCommands {
  readonly build: SandboxedCommand;
  readonly test: SandboxedCommand;
  readonly baseline: SandboxedCommand;
  readonly coverage: SandboxedCommand;
  readonly mutation: SandboxedCommand;
}

// The vitest gate commands (the #1202 default), all writing JSON reports under ASSURED_DIR so they can
// be read back deterministically. Baseline coverage runs the existing suite before the candidate is
// applied; the patched coverage run includes the candidate.
function vitestGateCommands(): GateCommands {
  return {
    build: npx(["--no-install", "tsc", "--noEmit"]),
    test: npx(["--no-install", "vitest", "run"]),
    baseline: npx([
      "--no-install",
      "vitest",
      "run",
      "--coverage",
      "--coverage.reporter=json-summary",
      `--coverage.reportsDirectory=${ASSURED_DIR}/baseline`,
    ]),
    coverage: npx([
      "--no-install",
      "vitest",
      "run",
      "--coverage",
      "--coverage.reporter=json-summary",
      `--coverage.reportsDirectory=${ASSURED_DIR}/patched`,
    ]),
    mutation: npx(["--no-install", "stryker", "run", MUTATION_CONFIG]),
  };
}

// The Playwright gate commands (Issue #1203 browser-smoke). The candidate is type-checked and executed
// as a Playwright suite under the same hardened, no-install, no-network sandbox as the vitest toolchain.
// There is no vitest coverage/mutation oracle for an end-to-end smoke, so the coverage/baseline/mutation
// slots run the same suite and emit no JSON report — those gates therefore cannot pass and the candidate
// stays `unverified`, never `assured`.
function playwrightGateCommands(): GateCommands {
  const run = npx(["--no-install", "playwright", "test"]);
  return {
    build: npx(["--no-install", "tsc", "--noEmit"]),
    test: run,
    baseline: run,
    coverage: run,
    mutation: run,
  };
}

// Selects the gate commands for the verification toolchain. Defaults to vitest, so callers that do not
// pass a kind keep the exact #1202 command set.
export function planGateCommands(kind: AssuredVerificationKind = "vitest"): GateCommands {
  return kind === "playwright" ? playwrightGateCommands() : vitestGateCommands();
}

// Normalises a vitest coverage summary's absolute file keys to project-relative paths so the covered
// delta matches the relative target key regardless of where the disposable root lives.
export function relativizeCoverageSummary(summary: unknown, root: string): unknown {
  if (typeof summary !== "object" || summary === null) {
    return summary;
  }
  const prefix = root.endsWith("/") ? root : `${root}/`;
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(summary as Record<string, unknown>)) {
    out[key.startsWith(prefix) ? key.slice(prefix.length) : key] = value;
  }
  return out;
}

// Concatenates a candidate file's edit text. The generated candidate is a new (or rewritten) test
// file, so the edits' newText is its content; deleted files contribute nothing.
export function candidateFileText(edits: readonly { readonly newText: string }[]): string {
  return edits.map((edit) => edit.newText).join("");
}

// ─── Node effects ────────────────────────────────────────────────────────────────────────────────

function disposableWorkspace(root: string): WorkspaceInfo {
  return {
    root,
    selectedRoot: root,
    name: undefined,
    version: undefined,
    testFramework: "unknown",
    sourceDirs: [],
    testDirs: [],
    languages: [],
    ignoreLines: [],
  };
}

// Probes host sandbox isolation once per process and caches ONLY a confirmed pass. The probe owns
// its own AbortController -- deliberately NOT a caller's request-scoped signal -- so a routine
// client disconnect (navigation, timeout, tab close) mid-probe can never be conflated with "this
// host does not enforce the sandbox". A negative result is never memoized: it is cleared so the
// next call re-probes, since a confirmed `true` is the only state that legitimately never changes
// for the process's life (KEIKO-0124). `prove` is the real probe in production; exported (and
// injectable) so the caching/expiry contract is unit-testable the same way
// disposableAssuredExecution.ts's node-effect ports are -- through an injected fake, never
// `vi.mock`.
export async function isolationProven(
  root: string,
  prove: (root: string, signal: AbortSignal) => Promise<boolean>,
  backend: string,
): Promise<boolean> {
  // A pass holds for the backend it was made on: when Docker stops, the next run's Seatbelt is
  // proven on its own (#4947).
  if (assuredIsolationBackend !== backend) assuredIsolationProof = undefined;
  assuredIsolationBackend = backend;
  if (assuredIsolationProof === undefined) {
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort();
    }, ASSURED_ISOLATION_PROOF_TIMEOUT_MS);
    const proof = prove(root, controller.signal)
      .finally(() => {
        clearTimeout(timer);
      })
      .then((proven) => {
        if (!proven && assuredIsolationProof === proof) assuredIsolationProof = undefined;
        return proven;
      });
    assuredIsolationProof = proof;
  }
  return assuredIsolationProof;
}

// What every command in the disposable root runs under: the enforced sandbox on the run's backends.
function assuredRunDeps(
  root: string,
  isolation: AssuredIsolation,
  commandRules: readonly CommandRule[],
  evidence: AssuredCommandEvidence,
): RunCommandDeps {
  return {
    onDescendantsSwept: evidence.onDescendantsSwept,
    sandboxAvailability: isolation.backends,
    workspace: disposableWorkspace(root),
    policy: { ...DEFAULT_SANDBOX_POLICY, network: "none", filesystem: "execution-root" },
    commandRules,
    spawn: nodeSpawnFn,
    processEnv: process.env,
    now: () => Date.now(),
  };
}

// Runs one untrusted command in the disposable root through the enforced sandbox (network:"none").
async function runSandboxed(
  root: string,
  cmd: SandboxedCommand,
  isolation: AssuredIsolation,
  signal: AbortSignal,
  evidence: AssuredCommandEvidence,
): Promise<SandboxedRunResult> {
  const prove = (proofRoot: string, proofSignal: AbortSignal): Promise<boolean> =>
    proveAssuredIsolation(proofRoot, isolation, proofSignal, evidence);
  if (!(await isolationProven(root, prove, isolation.backend))) {
    return { exitCode: 1, networkEnforced: false, filesystemEnforced: false };
  }
  const result = await runCommand(
    {
      command: cmd.command,
      args: cmd.args,
      cwd: undefined,
      timeoutMs: undefined,
      signal,
      onTerminated: evidence.onTerminated,
    },
    assuredRunDeps(root, isolation, ASSURED_COMMAND_RULES, evidence),
  );
  return {
    exitCode: result.exitCode,
    networkEnforced: result.attestation?.networkEnforced === true,
    filesystemEnforced: result.attestation?.filesystemEnforced === true,
  };
}

// Keep both cleanup callbacks together across the separate command input and dependency ports.
interface AssuredCommandEvidence {
  readonly onTerminated: (event: CommandTerminationEvidence) => void;
  readonly onDescendantsSwept: (sweep: DescendantSweep, durationMs: number) => void;
}

async function proveAssuredIsolation(
  root: string,
  isolation: AssuredIsolation,
  signal: AbortSignal,
  evidence: AssuredCommandEvidence,
): Promise<boolean> {
  const outsideDir = join(dirname(root), `${basename(root)}-outside-proof`);
  const outsideRead = join(outsideDir, "read.txt");
  const outsideWrite = join(outsideDir, "write.txt");
  const insideWrite = join(ASSURED_DIR, "proof", "inside.txt");
  mkdirSync(outsideDir, { recursive: true });
  writeFileSync(outsideRead, "outside\n", "utf8");
  try {
    const result = await runCommand(
      {
        command: "node",
        args: ["-e", PROOF_SNIPPET, outsideRead, outsideWrite, insideWrite],
        cwd: undefined,
        timeoutMs: undefined,
        signal,
        onTerminated: evidence.onTerminated,
      },
      assuredRunDeps(root, isolation, ASSURED_PROOF_RULES, evidence),
    );
    const { attestation } = result;
    return (
      result.exitCode === 0 &&
      attestation !== undefined &&
      attestation.networkEnforced &&
      attestation.filesystemEnforced &&
      result.stdout.includes('"readOutside":false') &&
      result.stdout.includes('"wroteOutside":false') &&
      result.stdout.includes('"wroteInside":true')
    );
  } catch {
    return false;
  } finally {
    rmSync(outsideDir, { recursive: true, force: true });
  }
}

function readJsonReport(root: string, relativePath: string): unknown {
  try {
    return JSON.parse(readFileSync(join(root, relativePath), "utf8")) as unknown;
  } catch {
    return undefined;
  }
}

function isExcludedFromCopy(src: string): boolean {
  return (
    src.includes(`${sep}.git${sep}`) || src.endsWith(`${sep}.git`) || src.includes(ASSURED_DIR)
  );
}

// #4429: the disposable root holds no link (`copyWithoutLinks`). Every sandbox backend mounts only
// the disposable root, so a link copied in was never readable there.
export async function copyIntoDisposableRoot(
  realRoot: string,
  root: string,
  correlationId: string | undefined,
  signal?: AbortSignal,
): Promise<AssuredCopyCounts> {
  const { copiedEntryCount, skippedLinkCount, vanishedEntryCount } = await copyWithoutLinks(
    realRoot,
    root,
    isExcludedFromCopy,
    signal,
  );
  const counts = { copiedEntryCount, skippedLinkCount, vanishedEntryCount };
  recordAssuredCopyCompleted(counts, correlationId);
  return counts;
}

function removeDisposableRootAfterFailure(root: string, correlationId: string | undefined): void {
  try {
    rmSync(root, { recursive: true, force: true });
  } catch (error) {
    emitServerDiagnostic(
      undefined,
      serverDiagnosticFromError({
        correlationId: correlationIdOrUnknown(correlationId),
        operation: "editor.assured-copy.cleanup-failed",
        source: "editor.assured-copy",
        error,
        redact: () => "A failed disposable copy could not be removed.",
      }),
    );
  }
}

async function makeDisposableRoot(args: AssuredPreFilterArgs): Promise<string> {
  const root = mkdtempSync(join(tmpdir(), "keiko-assured-"));
  try {
    await copyIntoDisposableRoot(args.realRoot, root, args.correlationId, args.signal);
    writeMutationConfig(root, args.request.target);
  } catch (error) {
    removeDisposableRootAfterFailure(root, args.correlationId);
    throw error;
  }
  return root;
}

function isUnsafeRelativePath(path: string): boolean {
  return (
    path.length === 0 ||
    path.includes("\u0000") ||
    path.includes("\\") ||
    path.startsWith("/") ||
    /^[A-Za-z]:/.test(path) ||
    !isValidScopePath(path, { mustBeRelative: true }) ||
    isDenied(path)
  );
}

function assertExistingParentContained(root: string, absolute: string): void {
  let parent = dirname(absolute);
  while (!existsSync(parent)) {
    const next = dirname(parent);
    if (next === parent) {
      break;
    }
    parent = next;
  }
  const rootReal = realpathSync(root);
  const parentInfo = containedRealPathInfo(nodeWorkspaceFs, rootReal, parent);
  if (isDenied(parentInfo.realRelative)) {
    throw new Error("candidate patch parent path is denied");
  }
}

export function candidateWritePath(root: string, path: string): string {
  if (isUnsafeRelativePath(path)) {
    throw new Error("candidate patch path is unsafe");
  }
  const rootReal = realpathSync(root);
  const absolute = resolveWithinWorkspace(rootReal, path);
  const lexicalRelative = relative(rootReal, resolve(rootReal, path));
  if (lexicalRelative.startsWith("..") || lexicalRelative === "" || isDenied(lexicalRelative)) {
    throw new Error("candidate patch path escapes the disposable root");
  }
  assertExistingParentContained(rootReal, absolute);
  return absolute;
}

export function writeCandidateInto(root: string, patch: EditorTestGenerationWirePatch): void {
  for (const file of patch.files) {
    if (file.changeKind === "deleted") {
      continue;
    }
    const absolute = candidateWritePath(root, file.path);
    mkdirSync(dirname(absolute), { recursive: true });
    writeFileSync(absolute, candidateFileText(file.edits), "utf8");
  }
}

function writeMutationConfig(root: string, target: EditorTestGenerationWireTarget): void {
  const configPath = resolve(root, MUTATION_CONFIG);
  mkdirSync(dirname(configPath), { recursive: true });
  const config = {
    reporters: ["json"],
    jsonReporter: { fileName: MUTATION_REPORT },
    testRunner: "vitest",
    packageManager: "npm",
    mutate: [targetSourceRelPath(target)],
  };
  writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, "utf8");
}

/** The proof, baseline and candidate share a request, even when two runs overlap. */
export function assuredCommandEvidence(correlationId: string | undefined): AssuredCommandEvidence {
  const id = correlationIdOrUnknown(correlationId);
  return {
    onTerminated: (event): void => {
      logCommandTermination(processServerLogSink(), id, event);
    },
    onDescendantsSwept: (sweep, durationMs): void => {
      logCommandDescendantsSwept(processServerLogSink(), id, sweep, durationMs);
    },
  };
}

function nodePorts(
  args: AssuredPreFilterArgs,
  isolation: AssuredIsolation,
): DisposableExecutionPorts {
  const cmds = planGateCommands(args.verification);
  const evidence = assuredCommandEvidence(args.correlationId);
  return {
    enforced: isolation.enforced,
    makeRoot: (): Promise<string> => makeDisposableRoot(args),
    measureBaseline: (root): Promise<void> =>
      runSandboxed(root, cmds.baseline, isolation, args.signal, evidence).then(() => undefined),
    applyCandidate: (root): Promise<void> => {
      writeCandidateInto(root, args.patch);
      return Promise.resolve();
    },
    run: (root, cmd): Promise<SandboxedRunResult> =>
      runSandboxed(root, cmd, isolation, args.signal, evidence),
    readReport: (root, relativePath): unknown =>
      relativePath === BASELINE_SUMMARY || relativePath === PATCHED_SUMMARY
        ? relativizeCoverageSummary(readJsonReport(root, relativePath), root)
        : readJsonReport(root, relativePath),
    dispose: (root): Promise<void> => {
      rmSync(root, { recursive: true, force: true });
      return Promise.resolve();
    },
    buildCommand: cmds.build,
    testCommand: cmds.test,
    coverageCommand: cmds.coverage,
    mutationCommand: cmds.mutation,
    baselineCoverageReportPath: BASELINE_SUMMARY,
    patchedCoverageReportPath: PATCHED_SUMMARY,
    mutationReportPath: MUTATION_REPORT,
    targetCoverageKeys: [targetSourceRelPath(args.request.target)],
  };
}

// The route's default pre-filter: decide enforcement, then run the assured funnel against a disposable
// execution root (or fail closed when egress cannot be enforced on this host).
export const defaultAssuredPreFilter: AssuredPreFilterPort = async (args) =>
  runDisposableAssuredPreFilter(
    nodePorts(args, await planAssuredIsolation(args.realRoot, undefined, args.correlationId)),
  );
