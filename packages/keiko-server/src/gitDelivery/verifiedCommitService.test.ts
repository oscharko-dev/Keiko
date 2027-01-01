import { bindVerificationFixture } from "../test-support/nativeVerificationRuntime.js";
import type { GitDeliveryBranchProtection } from "@oscharko-dev/keiko-contracts";
import { MAX_RUNTIME_MAX_DURATION_MINUTES } from "../coding-runtime/productionRuntimeWorkspaceAuthority.js";
import { GOVERNED_TOOL_HUMAN_DECISION_WAIT_MS } from "@oscharko-dev/keiko-contracts/runtime/tools";
import { observedFailureQuery } from "../../../../tests/support/observed-failure-query.js";
import {
  admitStageSelection,
  logDeniedPathExclusion,
  logStagedConversion,
  reviewStageSelection,
  RUNTIME_GIT_SIDE_MAX_BYTES,
  runtimeGitDiff,
  runtimeGitReadDeps,
  runtimeGitStatusOfRaw,
} from "./runtimeGitRead.js";
import {
  gitZeroObjectId,
  readGitRawChangesAtHead,
  readGitRawWorktreeSnapshotAtHead,
} from "@oscharko-dev/keiko-tools/internal/git-mutation";
import * as writeGate from "../coding-runtime/nativeWriteGate.js";
import { readVerifiedCommitFacts, verificationCheckout } from "./verifiedCommitFacts.js";
import { LINE_DIFF_MAX_EDIT_DISTANCE } from "./lineDiff.js";
import { redactLogFields } from "@oscharko-dev/keiko-activity-log";
import { UNKNOWN_CORRELATION_ID } from "../correlation.js";
import { GIT_STAGE_FILE_MAX_BYTES } from "@oscharko-dev/keiko-workspace/internal/git-index";
import { RuntimeGitService } from "./runtimeGitService.js";
import { commitFacadeFixture } from "./verifiedCommitFacadeTestSupport.js";
import type { VerificationTicketOutcome } from "./verifiedCommitTypes.js";
import { execFileSync, spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lutimesSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  VerificationReport,
  VerificationResult,
  VerificationStatus,
  GitDeliveryApprovalClaim,
  GitCommitMessageValidation,
  CodingWorkbenchRuntimeEvent,
} from "@oscharko-dev/keiko-contracts";
import {
  isVerifiedCommitResult,
  type VerifiedCommitResult,
} from "@oscharko-dev/keiko-contracts/runtime/verified-commit";
import { CODING_WORKBENCH_APPROVAL_REVIEW_MAX_PATHS } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime-approval-review";
import { CODING_RUNTIME_GIT_MAX_PATHS } from "@oscharko-dev/keiko-contracts/runtime/coding-runtime-git";
import {
  createCodingRuntimeRunStore,
  createCodingRuntimeSnapshotStore,
} from "../coding-runtime/codingRuntimeSnapshotStore.js";
import { createCodingRunAdmission } from "../coding-runtime/codingRunAdmission.js";
import { runMigrations } from "../store/schema.js";
import { OpenFailedChecks, type VerificationCheckScope } from "./openFailedChecks.js";
import { createVerifiedCommitService } from "./verifiedCommitService.js";
import { createInMemoryGitDeliveryApprovalStore } from "./approvalStore.js";
import { executeGovernedMutation } from "./execution.js";
import { reconcileVerifiedCommit } from "./verifiedCommitRecovery.js";
import { runTaskBranch } from "./runtimeGitBranch.js";
import type {
  VerifiedCommitRunContext,
  VerifiedCommitService,
  VerifiedCommitServiceOptions,
} from "./verifiedCommitTypes.js";
import type { ServerLogEvent } from "@oscharko-dev/keiko-activity-log";
import { githubComOrigin, githubOriginDigest } from "../github/repositoryOrigin.js";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../../tests/support/activity-log-proof.js";

// #3386 AC11: the interactive staged-diff review this service owns must never reach for #3397's
// immutable merge-base-to-head PR snapshot service. A throwing fake proves it structurally — if
// `readVerifiedCommitReview`'s call graph ever imported/invoked `createGitChangeSnapshotService`,
// the propose() flow below would throw instead of returning "approval-required".
const gitChangeSnapshotServiceSpy = vi.hoisted(() => vi.fn());
const fixtureGitEnvironment: { value: NodeJS.ProcessEnv } = vi.hoisted(() => ({ value: {} }));
// A staged-object port a test substitutes for the real one, and the calls the port received.
type TestStagedPort = (
  files: readonly { readonly path: string }[],
  stats?: unknown,
) => Promise<ReadonlyMap<string, string | undefined> | string | undefined>;
const stagedPortOverride = vi.hoisted(() => ({ value: undefined as TestStagedPort | undefined }));
const stagedPortCalls = vi.hoisted(() => ({ value: 0 }));
vi.mock("../gitChangeSnapshotService.js", () => ({
  createGitChangeSnapshotService: (...args: unknown[]): never => {
    gitChangeSnapshotServiceSpy(...args);
    throw new Error(
      "gitChangeSnapshotService must never be constructed by the verified-commit review path (#3386 AC11)",
    );
  },
}));

// The governed stage effect is the one dispatch step a test cannot make throw from the outside
// (its Git command runner is real and its inputs are validated first), so the module is wrapped
// once with the real implementation and a single test replaces one call with a rejection.
vi.mock("./execution.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./execution.js")>();
  return { ...actual, executeGovernedMutation: vi.fn(actual.executeGovernedMutation) };
});
// Counted, never replaced: every test reads real Git through the originals, and the single-read pin
// below can assert how many raw reads a refusal took. Both public entry points are counted, because
// the snapshot reader performs its raw read inside keiko-tools where no mock can see it.
const refDispatch = vi.hoisted(() => ({
  enter: undefined as (() => Promise<unknown>) | undefined,
}));
vi.mock("@oscharko-dev/keiko-tools/internal/git-mutation", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@oscharko-dev/keiko-tools/internal/git-mutation")>();
  return {
    ...actual,
    createNodeGitMutationAdapter: (
      deps: Parameters<typeof actual.createNodeGitMutationAdapter>[0],
    ): ReturnType<typeof actual.createNodeGitMutationAdapter> => {
      // The Git version probe is memoized per spawn function: a wrapper made for every adapter
      // would start it again and break the process budgets below.
      if (refDispatch.enter === undefined) return actual.createNodeGitMutationAdapter(deps);
      return actual.createNodeGitMutationAdapter({
        ...deps,
        spawn: (command, args, settings) => {
          const child = (deps.spawn ?? spawn)(command, [...args], settings);
          const enter = refDispatch.enter;
          if (!args.includes("update-ref") || !args.includes("--stdin") || enter === undefined)
            return child;
          // Hold the real child's transaction input until the competing check has settled.
          const stdin = child.stdin;
          if (stdin === null) throw new Error("ref transaction input missing");
          const pending = new PassThrough();
          Object.assign(child, { stdin: pending });
          void enter().then(
            () => pending.pipe(stdin),
            (error: unknown) =>
              pending.destroy(error instanceof Error ? error : new Error(String(error))),
          );
          return child;
        },
      });
    },
    readGitRawChangesAtHead: vi.fn(actual.readGitRawChangesAtHead),
    readGitRawWorktreeSnapshotAtHead: vi.fn(actual.readGitRawWorktreeSnapshotAtHead),
    createGitStagedObjectIdPort: vi.fn(
      (deps: Parameters<typeof actual.createGitStagedObjectIdPort>[0]) => {
        const real = actual.createGitStagedObjectIdPort(deps);
        return (...args: Parameters<typeof real>): ReturnType<typeof real> => {
          stagedPortCalls.value += 1;
          return stagedPortOverride.value === undefined
            ? real(...args)
            : (stagedPortOverride.value(...args) as ReturnType<typeof real>);
        };
      },
    ),
    readGitStageSupport: vi.fn(
      (
        deps: Parameters<typeof actual.readGitStageSupport>[0],
        paths: Parameters<typeof actual.readGitStageSupport>[1],
      ) => actual.readGitStageSupport({ ...deps, processEnv: fixtureGitEnvironment.value }, paths),
    ),
  };
});
// One direct raw read answered as a status, without the facts read the service puts before it.
async function runtimeGitStatus(
  runContext: VerifiedCommitRunContext,
  execution: NonNullable<VerifiedCommitServiceOptions["execution"]>,
): Promise<ReturnType<typeof runtimeGitStatusOfRaw>> {
  const raw = await readGitRawChangesAtHead(runtimeGitReadDeps(runContext, execution));
  logDeniedPathExclusion(execution, runContext.correlationId, raw.deniedPathCount);
  return runtimeGitStatusOfRaw(raw);
}
let root: string;
let signingRoot: string;
let db: DatabaseSync;
let live: boolean;
let now: number;
let service: VerifiedCommitService;
let options: VerifiedCommitServiceOptions;
let events: ServerLogEvent[];
let evidence: Map<string, string>;
const DIGEST = "a".repeat(64);
function commitPermissionEvent(): {
  readonly request: Promise<string>;
  readonly onRuntimeEvent: (event: CodingWorkbenchRuntimeEvent) => void;
} {
  let accept!: (requestId: string) => void;
  const request = new Promise<string>((resolve) => {
    accept = resolve;
  });
  return {
    request,
    onRuntimeEvent: (event): void => {
      if (event.kind === "permission-requested" && event.permissionRequest?.actionKind === "commit")
        accept(event.permissionRequest.requestId);
    },
  };
}

function git(args: readonly string[]): string {
  return execFileSync("git", [...args], {
    cwd: root,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      GIT_CONFIG_GLOBAL: process.platform === "win32" ? "NUL" : "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
    },
  }).trim();
}

function configureSshCommitSigning(repoRoot: string, signingHome: string, email: string): void {
  const keyPath = join(signingHome, "keiko-test-signing-key");
  execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", email, "-f", keyPath], {
    cwd: signingHome,
  });
  const publicKeyPath = `${keyPath}.pub`;
  const publicKey = readFileSync(publicKeyPath, "utf8").trim();
  const allowedSigners = join(signingHome, "keiko-test-allowed-signers");
  writeFileSync(allowedSigners, `${email} ${publicKey}\n`, "utf8");
  execFileSync("git", ["config", "gpg.format", "ssh"], { cwd: repoRoot });
  execFileSync("git", ["config", "gpg.ssh.allowedSignersFile", allowedSigners], {
    cwd: repoRoot,
  });
  execFileSync("git", ["config", "user.signingkey", publicKeyPath], { cwd: repoRoot });
  execFileSync("git", ["config", "commit.gpgsign", "true"], { cwd: repoRoot });
}

function expectLastCommitSigned(): void {
  expect(git(["log", "-1", "--format=%G?"])).toBe("G");
}

function report(passed = true): VerificationReport {
  if (passed) execFileSync(process.execPath, ["--check", "code.js"], { cwd: root });
  return {
    workspaceRoot: root,
    overallStatus: passed ? "passed" : "failed",
    startedAtMs: now,
    durationMs: 1,
    counts: {
      passed: passed ? 1 : 0,
      failed: passed ? 0 : 1,
      skipped: 0,
      denied: 0,
      cancelled: 0,
      "resource-exceeded": 0,
      "timed-out": 0,
    },
    results: [
      {
        kind: "typecheck",
        scriptName: "check",
        command: "node",
        args: ["--check", "code.js"],
        status: passed ? "passed" : "failed",
        exitCode: passed ? 0 : 1,
        signal: null,
        durationMs: 1,
        truncated: false,
        redacted: true,
        outputSummary: "",
        appliedLimits: [],
      },
    ],
  };
}
// A red report whose one check took the given end, with counts that agree with it.
function redReport(
  end: Partial<VerificationResult>,
  overallStatus: VerificationStatus = "failed",
): VerificationReport {
  const red = report(false);
  return {
    ...red,
    overallStatus,
    results: red.results.map((result) => ({ ...result, ...end })),
    // One result, so one count, stated directly rather than recomputed the way the code checks it.
    counts: { ...red.counts, failed: 0, [end.status ?? "failed"]: 1 },
  };
}

async function proposeAfter(verification: VerificationReport): Promise<string | undefined> {
  const ticket = ticketOf(await service.beginVerification());
  if (ticket === undefined) throw new Error("verification ticket unavailable");
  expect(await service.completeVerification(ticket, verification)).toBe(false);
  const proposal = await service.propose("feat: commit the requested change");
  return proposal?.status === "approval-required" ? proposal.proposalId : proposal?.status;
}

function context(): VerifiedCommitRunContext {
  return {
    runId: "run-1",
    envelopeDigest: "b".repeat(64),
    runtimeAuthorityDigest: DIGEST,
    workspaceDigest: DIGEST,
    repositoryDigest: DIGEST,
    workspace: {
      root,
      selectedRoot: root,
      name: "test",
      version: undefined,
      testFramework: "vitest",
      sourceDirs: [],
      testDirs: [],
      languages: [],
      ignoreLines: [],
    },
    baseRef: "dev",
    headRef: "codex/task",
    correlationId: "verified-commit-test",
    buffersClean: () => true,
    stillAuthorized: () => live,
  };
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "keiko-commit-service-")));
  fixtureGitEnvironment.value = { PATH: process.env.PATH, HOME: root };
  signingRoot = realpathSync(mkdtempSync(join(tmpdir(), "keiko-commit-service-signing-")));
  git(["init", "-qb", "dev"]);
  git(["config", "user.name", "Keiko Test"]);
  git(["config", "user.email", "keiko@example.test"]);
  // The governed Git lane reads the host's SYSTEM scope (it carries credential helpers), and Git
  // for Windows sets `core.autocrlf=true` there. Exact staging is refused while a conversion is in
  // effect, so the repository declares its own line-ending policy instead of inheriting the host's.
  git(["config", "core.autocrlf", "false"]);
  configureSshCommitSigning(root, signingRoot, "keiko@example.test");
  writeFileSync(join(root, "code.js"), "export const value = 1;\n");
  git(["add", "code.js"]);
  git(["commit", "-qm", "base"]);
  git(["checkout", "-qb", "codex/task"]);
  writeFileSync(join(root, "code.js"), "export const value = 2;\n");
  git(["add", "code.js"]);
  live = true;
  now = Date.parse("2026-09-04T10:00:00.000Z");
  events = [];
  evidence = new Map();
  db = new DatabaseSync(":memory:");
  runMigrations(db);
  const snapshots = createCodingRuntimeSnapshotStore(db);
  snapshots.create({
    schemaVersion: "1",
    runId: "run-1",
    state: "running",
    revision: 1,
    requestedMode: "governed-assist",
    runtimeSource: "keiko-sidecar",
    modelSource: "keiko-model-gateway",
    createdAt: new Date(now).toISOString(),
    updatedAt: new Date(now).toISOString(),
    taskDigest: DIGEST,
    workspaceDigest: DIGEST,
    operatorDigest: DIGEST,
    authorityDigest: DIGEST,
    bindingDigest: DIGEST,
    provenanceDigest: DIGEST,
    patchByteCount: 0,
    modelRequestCount: 0,
  });
  options = {
    context,
    snapshots,
    mutationDeps: {
      env: {},
      redactor: (value): unknown => value,
      evidenceStore: {
        put: (id, body): string => {
          evidence.set(id, body);
          return id;
        },
        get: (id): string | undefined => evidence.get(id),
        list: (): readonly string[] => [...evidence.keys()],
        delete: (id): void => {
          evidence.delete(id);
        },
      },
    },
    messageAllowed: (message): Promise<boolean> => Promise.resolve(message.startsWith("feat:")),
    execution: {
      processEnv: { PATH: process.env.PATH, HOME: root },
      now: (): number => now,
      approvalStore: createInMemoryGitDeliveryApprovalStore(),
      activityLog: {
        write: (event): void => {
          events.push(event);
        },
      },
      branchProtectionReader: (): Promise<{ readonly outcome: "unprotected" }> =>
        Promise.resolve({ outcome: "unprotected" }),
    },
  };
  service = createVerifiedCommitService(options);
});
afterEach(() => {
  service.invalidate();
  db.close();
  rmSync(root, { recursive: true, force: true });
  rmSync(signingRoot, { recursive: true, force: true });
});

function expectVerificationFailureRetention(retained: boolean): void {
  const activity = events.filter((event) => event.op === "git.verified-commit");
  expectActivityLogProof(
    "git.verified-commit.emitted-line",
    formatActivityLogProofLine(activity.at(-1) ?? {}),
  );
  expect(
    observedFailureQuery(activity).events.some(
      (event) => event.parsed.view.op === "git.verified-commit",
    ),
  ).toBe(retained);
}

function ticketOf(outcome: VerificationTicketOutcome): object | undefined {
  return outcome.kind === "ticket" ? outcome.ticket : undefined;
}

async function verifiedProposal(workspaceRoot = root): Promise<string> {
  const ticket = ticketOf(await service.beginVerification());
  if (ticket === undefined) throw new Error("verification ticket unavailable");
  expect(await service.completeVerification(ticket, { ...report(), workspaceRoot })).toBe(true);
  const proposal = await service.propose("feat: approved exact candidate");
  expect(proposal?.status).toBe("approval-required");
  if (proposal === undefined) throw new Error("proposal unavailable");
  return proposal.proposalId;
}
async function claim(proposalId: string): Promise<GitDeliveryApprovalClaim> {
  const approval = await service.approve(proposalId);
  if (approval === undefined) throw new Error("approval unavailable");
  return approval;
}

function sharedHeadReservation(): {
  readonly addLivePeer: () => void;
  readonly workspaceHeld: () => boolean;
  readonly holdPeerEffect: () => () => void;
  readonly reserveCheckoutMutation: () => (() => void) | undefined;
} {
  const ledger = createCodingRuntimeRunStore(db);
  const admission = createCodingRunAdmission();
  const owner = ledger.get("run-1");
  if (owner === undefined) throw new Error("owner unavailable");
  return {
    addLivePeer: (): void => {
      ledger.forWorkbench(1).create({ ...owner, runId: "run-2" });
    },
    workspaceHeld: (): boolean => admission.branchChangeInProgress(root),
    holdPeerEffect: (): (() => void) => {
      const release = admission.reserveBranchChange({
        runId: "outside-effect",
        workspaceRoot: root,
      });
      if (release === undefined) throw new Error("peer checkout reservation unavailable");
      return release;
    },
    reserveCheckoutMutation: (): (() => void) | undefined =>
      ledger.hasBlockingWorkspaceRun(owner.workspaceDigest, owner.runId)
        ? undefined
        : admission.reserveBranchChange({ runId: owner.runId, workspaceRoot: root }),
  };
}

async function proposedId(service: {
  readonly propose: (message: string) => Promise<{ readonly proposalId?: string } | undefined>;
}): Promise<string> {
  return (await service.propose("feat: x"))?.proposalId ?? "";
}

describe("verified commit ownership of a shared HEAD", () => {
  it("keeps the approved signed commit from moving a live peer's shared HEAD", async () => {
    const shared = sharedHeadReservation();
    const before = git(["rev-parse", "HEAD"]);
    const guarded = { ...options, reserveCheckoutMutation: shared.reserveCheckoutMutation };
    service = createVerifiedCommitService(guarded);
    const proposalId = await verifiedProposal();
    const approval = await claim(proposalId);
    shared.addLivePeer();

    await expect(service.execute(proposalId, approval)).resolves.toMatchObject({
      status: "blocked",
      reason: "checkout-busy",
    });
    expect(git(["rev-parse", "HEAD"])).toBe(before);
    expect(
      events.find(
        (event) => event.op === "git.verified-commit" && event.extra?.state === "blocked",
      ),
    ).toMatchObject({
      correlationId: "verified-commit-test",
      extra: { state: "blocked", reason: "checkout-busy" },
    });
    expect(events.some((event) => event.extra?.phase === "write-ahead")).toBe(false);
  });

  it("retries the same approval once after a peer releases the shared HEAD", async () => {
    const shared = sharedHeadReservation();
    const guarded = { ...options, reserveCheckoutMutation: shared.reserveCheckoutMutation };
    service = createVerifiedCommitService(guarded);
    const proposalId = await verifiedProposal();
    const approval = await claim(proposalId);
    const before = git(["rev-parse", "HEAD"]);
    const release = shared.holdPeerEffect();
    try {
      await expect(service.execute(proposalId, approval)).resolves.toMatchObject({
        status: "blocked",
        reason: "checkout-busy",
      });
      expect(git(["rev-parse", "HEAD"])).toBe(before);
      expect(service.review(proposalId)).toBeDefined();
      expect(service.matchesApproval(proposalId, approval)).toBe(true);
    } finally {
      release();
    }

    const retry = service.execute(proposalId, approval);
    const replay = service.execute(proposalId, approval);
    await expect(retry).resolves.toMatchObject({ status: "succeeded" });
    await expect(replay).resolves.toBeUndefined();
    expectLastCommitSigned();
    expect(git(["rev-list", "--count", "dev..HEAD"])).toBe("1");
  });

  it("retries the same opaque execution lease once after a peer releases the shared HEAD", async () => {
    const shared = sharedHeadReservation();
    const guarded = { ...options, reserveCheckoutMutation: shared.reserveCheckoutMutation };
    service = createVerifiedCommitService(guarded);
    const proposalId = await verifiedProposal();
    const approval = await claim(proposalId);
    const lease = service.consumeApproval(proposalId, approval);
    if (lease === undefined) throw new Error("execution lease unavailable");
    const release = shared.holdPeerEffect();
    try {
      await expect(service.executeApproved(proposalId, lease)).resolves.toMatchObject({
        status: "blocked",
        reason: "checkout-busy",
      });
    } finally {
      release();
    }

    const retry = service.executeApproved(proposalId, lease);
    const replay = service.executeApproved(proposalId, lease);
    await expect(retry).resolves.toMatchObject({ status: "succeeded" });
    await expect(replay).resolves.toBeUndefined();
    expectLastCommitSigned();
    expect(git(["rev-list", "--count", "dev..HEAD"])).toBe("1");
  });

  it("holds the shared HEAD reservation through the real signed effect and successful receipt", async () => {
    const shared = sharedHeadReservation();
    const actual = await vi.importActual<typeof import("./execution.js")>("./execution.js");
    const held: boolean[] = [];
    const guarded = {
      ...options,
      reserveCheckoutMutation: shared.reserveCheckoutMutation,
      snapshots: {
        ...options.snapshots,
        recordVerifiedCommit: (
          ...args: Parameters<typeof options.snapshots.recordVerifiedCommit>
        ): ReturnType<typeof options.snapshots.recordVerifiedCommit> => {
          if (args[0].status === "succeeded") held.push(shared.workspaceHeld());
          return options.snapshots.recordVerifiedCommit(...args);
        },
      },
    };
    service = createVerifiedCommitService(guarded);
    const proposalId = await verifiedProposal();
    const approval = await claim(proposalId);
    vi.mocked(executeGovernedMutation).mockImplementationOnce((...args) => {
      held.push(shared.workspaceHeld());
      return actual.executeGovernedMutation(...args);
    });

    const result = await service.execute(proposalId, approval);
    expect(result?.status, JSON.stringify(events)).toBe("succeeded");
    expectLastCommitSigned();
    expect(options.snapshots.get("run-1")?.verifiedCommitResult).toEqual(result);
    expect(held).toEqual([true, true]);
    expect(shared.workspaceHeld()).toBe(false);
  });

  it("uses the owner-held checkout's canonical root without trying to acquire a second claim", async () => {
    const shared = sharedHeadReservation();
    const alias = join(signingRoot, "checkout-alias");
    symlinkSync(root, alias, process.platform === "win32" ? "junction" : "dir");
    const runtimeContext = context();
    const aliasedContext = {
      ...runtimeContext,
      workspace: { ...runtimeContext.workspace, root: alias },
    };
    const reserveOutsideRun = vi.fn(shared.reserveCheckoutMutation);
    service = createVerifiedCommitService({
      ...options,
      context: () => aliasedContext,
      mutationDeps: { ...options.mutationDeps, reserveCodingCheckoutMutation: reserveOutsideRun },
      reserveCheckoutMutation: () => {
        const release = shared.reserveCheckoutMutation();
        return release === undefined ? undefined : Object.assign(release, { canonicalRoot: root });
      },
    });
    const proposalId = await verifiedProposal(alias);
    const approval = await claim(proposalId);
    const actual = await vi.importActual<typeof import("./execution.js")>("./execution.js");
    const dispatch: unknown[] = [];
    vi.mocked(executeGovernedMutation).mockImplementationOnce((...args) => {
      const [, , workspace, , seams] = args;
      dispatch.push([workspace.root, seams.checkoutClaimHeld, shared.workspaceHeld()]);
      return actual.executeGovernedMutation(...args);
    });

    await expect(service.execute(proposalId, approval)).resolves.toMatchObject({
      status: "succeeded",
    });
    expect(dispatch).toEqual([[root, true, true]]);
    expect(reserveOutsideRun).not.toHaveBeenCalled();
    expectLastCommitSigned();
    expect(shared.workspaceHeld()).toBe(false);
  });
});

describe("#3386 AC11 — readVerifiedCommitReview never consults gitChangeSnapshotService", () => {
  it("builds the interactive staged-diff review without ever constructing the PR-snapshot service", async () => {
    const proposalId = await verifiedProposal();
    expect(gitChangeSnapshotServiceSpy).not.toHaveBeenCalled();
    expect(service.review(proposalId)?.review.paths).toEqual(["code.js"]);
  });
});

describe("verified commit review that cannot be built", () => {
  it("blocks with review-incomplete and logs the closed cause on the result line", async () => {
    // A path longer than the review payload accepts is an identity the review cannot carry.
    const deep = join(root, ...Array.from({ length: 6 }, () => "d".repeat(100)));
    mkdirSync(deep, { recursive: true });
    writeFileSync(join(deep, "f.js"), "export const deep = 1;\n");
    git(["add", "-A"]);
    const ticket = ticketOf(await service.beginVerification());
    if (ticket === undefined) throw new Error("verification ticket unavailable");
    expect(await service.completeVerification(ticket, report())).toBe(true);
    const proposal = await service.propose("feat: commit the requested change");
    expect(proposal).toMatchObject({ status: "blocked", reason: "review-incomplete" });
    const logged = events.find(
      (event) => event.op === "git.verified-commit" && event.extra?.reason === "review-incomplete",
    );
    expect(logged).toMatchObject({
      correlationId: "verified-commit-test",
      extra: { phase: "result", state: "blocked", reviewIncompleteCause: "payload-invalid" },
    });
    const persisted = expectActivityLogProof(
      "git.verified-commit.emitted-line",
      formatActivityLogProofLine(logged ?? {}),
    );
    expect(persisted).toMatchObject({ reviewIncompleteCause: "payload-invalid" });
  });
});

describe("verified commit review of a large legitimate change (G-4)", () => {
  it("proposes 303 renames with reference edits and logs only counts", async () => {
    const count = 303;
    mkdirSync(join(root, "src"), { recursive: true });
    mkdirSync(join(root, "test"), { recursive: true });
    for (let n = 100; n < 100 + count; n += 1) {
      writeFileSync(join(root, "src", `m${String(n)}.js`), `export const n = ${String(n)};\n`);
      writeFileSync(join(root, "test", `t${String(n)}.js`), `import "../src/m${String(n)}.js";\n`);
    }
    git(["add", "-A"]);
    git(["commit", "-qm", "seed modules"]);
    for (let n = 100; n < 100 + count; n += 1) {
      renameSync(
        join(root, "src", `m${String(n)}.js`),
        join(root, "src", `module-${String(n)}.js`),
      );
      writeFileSync(
        join(root, "test", `t${String(n)}.js`),
        `import "../src/module-${String(n)}.js";\n`,
      );
    }
    git(["add", "-A"]);
    const ticket = ticketOf(await service.beginVerification());
    if (ticket === undefined) throw new Error("verification ticket unavailable");
    expect(await service.completeVerification(ticket, report())).toBe(true);
    const proposal = await service.propose("feat: rename the modules");
    expect(proposal).toMatchObject({ status: "approval-required" });
    const review = service.review(proposal?.proposalId ?? "")?.review;
    expect(review).toMatchObject({
      fileCount: count * 2,
      pathsTruncated: true,
      addedLines: count,
      deletedLines: count,
    });
    expect(review?.paths.length).toBeLessThan(count * 2);
    const logged = events.find(
      (event) => event.op === "git.verified-commit" && event.extra?.state === "approval-required",
    );
    expect(logged?.extra).toMatchObject({
      reviewFileCount: count * 2,
      reviewRenameCount: count,
      reviewPathsTruncated: true,
    });
  }, 60_000);
});

describe("verified Code-task commit service", () => {
  it("revokes an already captured execution when verification authority is invalidated before mutation", async () => {
    service = createVerifiedCommitService({
      ...options,
      execution: {
        ...options.execution,
        conflictMarkerReader: (): Promise<number> => {
          service.invalidate();
          return Promise.resolve(0);
        },
      },
    });
    const id = await verifiedProposal();
    const approval = await claim(id);
    const head = git(["rev-parse", "HEAD"]);
    expect((await service.execute(id, approval))?.status).not.toBe("succeeded");
    expect(git(["rev-parse", "HEAD"])).toBe(head);
  });
  it.each(["expired", "aborted", "aborted-read"] as const)(
    "discards verification proof when the trusted guard becomes %s during the final facts read",
    async (reason) => {
      let completing = false;
      let repairLive = true;
      const abort = new AbortController();
      service = createVerifiedCommitService({
        ...options,
        context: () => ({
          ...context(),
          buffersClean: (): boolean => {
            if (completing) {
              if (reason === "expired") repairLive = false;
              else abort.abort();
              if (reason === "aborted-read") throw new Error("Verification fact read cancelled");
            }
            return true;
          },
        }),
      });
      const ticket = ticketOf(await service.beginVerification());
      if (ticket === undefined) throw new Error("verification unavailable");
      completing = true;
      expect(
        await service.completeVerification(ticket, report(), {
          check: () => repairLive,
          signal: abort.signal,
        }),
      ).toBe(false);
      expect(evidence.size).toBe(0);
      completing = false;
      expect(await service.propose("feat: must verify again")).toMatchObject({
        status: "verification-failed",
        reason: "verification-missing",
      });
      const discarded = events.find((event) => event.extra?.phase === "verification-discarded");
      expect(discarded).toMatchObject({
        op: "git.verified-commit",
        correlationId: "verified-commit-test",
        extra: { phase: "verification-discarded", reason: "authority-denied" },
      });
      const persisted = expectActivityLogProof(
        "git.verified-commit.emitted-line",
        formatActivityLogProofLine(discarded ?? {}),
      );
      expect(persisted).toMatchObject({ phase: "verification-discarded" });
    },
  );
  it("links a superseded verification ticket to the newer verification generation", async () => {
    const first = ticketOf(await service.beginVerification());
    const second = ticketOf(await service.beginVerification());
    if (first === undefined || second === undefined)
      throw new Error("Expected verification tickets");
    expect(await service.completeVerification(first, report())).toBe(false);
    expect(await service.completeVerification(second, report())).toBe(true);
    const starts = events.filter((event) => event.extra?.phase === "verification-started");
    expect(starts).toHaveLength(2);
    const discarded = events.find((event) => event.extra?.phase === "verification-discarded");
    const line = expectActivityLogProof(
      "git.verified-commit.emitted-line",
      formatActivityLogProofLine(discarded ?? {}),
    );
    expect(line).toMatchObject({
      reason: "verification-stale",
      verificationGeneration: starts[0]?.extra?.verificationGeneration,
      currentGeneration: starts[1]?.extra?.verificationGeneration,
    });
    expect(evidence.size).toBe(1);
    expectVerificationFailureRetention(false);
  });

  it.each([
    ["passed", false],
    ["failed", true],
    ["denied", false],
    ["skipped", false],
    ["cancelled", false],
    ["timed-out", true],
    ["resource-exceeded", true],
  ] as const)(
    "retains only actual %s verification failures as incident evidence",
    async (status, retained) => {
      const base = report();
      const observed: VerificationReport = {
        ...base,
        overallStatus: status,
        counts: { ...base.counts, passed: 0, [status]: 1 },
        results: base.results.map((result) => ({ ...result, status })),
      };
      const ticket = ticketOf(await service.beginVerification());
      if (ticket === undefined) throw new Error("verification unavailable");
      await service.completeVerification(ticket, observed);
      expectVerificationFailureRetention(retained);
      events.length = 0;
      service.observeVerification(observed);
      expectVerificationFailureRetention(retained);
    },
  );

  it("invalidates a prior approved proposal when fresh verification starts and fails", async () => {
    const id = await verifiedProposal();
    const approval = await service.approve(id);
    if (approval === undefined) throw new Error("approval unavailable");
    const ticket = ticketOf(await service.beginVerification());
    if (ticket === undefined) throw new Error("verification unavailable");
    expect(await service.completeVerification(ticket, report(false))).toBe(false);
    expect(service.review(id)).toBeUndefined();
    expect(service.matchesApproval(id, approval)).toBe(false);
    expect(await service.execute(id, approval)).toBeUndefined();
    expect(git(["rev-list", "--count", "dev..HEAD"])).toBe("0");
  });

  it.each(["failed", "denied", "cancelled", "timed-out", "resource-exceeded", "skipped"] as const)(
    "rejects a contradictory passed report with a %s result",
    async (status) => {
      const ticket = ticketOf(await service.beginVerification());
      if (ticket === undefined) throw new Error("verification unavailable");
      const passed = report();
      const contradictory = {
        ...passed,
        results: passed.results.map((result) => ({ ...result, status })),
      };
      expect(await service.completeVerification(ticket, contradictory)).toBe(false);
      // #3390: a verification that ran and did not pass is named as such -- "verification-missing"
      // is reserved for a workspace that was never verified at all (rehearsal run-16's model read
      // "missing" right after watching a verification and abandoned the delivery).
      expect(await service.propose("feat: rejected report")).toMatchObject({
        status: "verification-failed",
        reason: "verification-failed",
      });
      expect(git(["rev-list", "--count", "dev..HEAD"])).toBe("0");
    },
  );

  it("uses real verification, one-use approval, kernel execution and the existing runtime ledger", async () => {
    const proposalId = await verifiedProposal();
    const approval = await claim(proposalId);
    const result = await service.execute(proposalId, approval);
    expect(result?.status, JSON.stringify(events)).toBe("succeeded");
    expect(isVerifiedCommitResult(result)).toBe(true);
    expect(evidence.get(result?.verificationEvidenceId ?? "")).toBeDefined();
    expect(JSON.stringify([...evidence.values()])).not.toContain("code.js");
    expect(result?.headSha).toBe(git(["rev-parse", "HEAD"]));
    expectLastCommitSigned();
    expect(options.snapshots.get("run-1")?.verifiedCommitResult).toEqual(result);
    expect(await service.execute(proposalId, approval)).toBeUndefined();
    expect(
      JSON.stringify(
        db.prepare("SELECT verified_commit_result FROM coding_runtime_snapshots").get(),
      ),
    ).not.toContain("approved exact candidate");
    expect(JSON.stringify(events)).not.toContain(approval.approvalToken);
    expect(
      events.some(
        (event) =>
          event.op === "git.verified-commit" &&
          event.correlationId === "verified-commit-test" &&
          event.extra?.state === "succeeded",
      ),
    ).toBe(true);
  });
  // F80 (coding runs 26 and 27): the pre-effect write-ahead marker was logged under the "result"
  // phase, so every successful commit first read in the activity log as a recovery-required result.
  // The marker is the durable precondition reconcile() reads after a crash, not an outcome: one
  // execute() writes one write-ahead line and, after the Git effect, exactly one result line.
  it("logs the pre-effect write-ahead under its own phase, ahead of exactly one terminal result line", async () => {
    const proposalId = await verifiedProposal();
    const approval = await claim(proposalId);
    const before = events.length;
    const result = await service.execute(proposalId, approval);
    expect(result?.status, JSON.stringify(events)).toBe("succeeded");
    const lines = events.slice(before).filter((event) => event.op === "git.verified-commit");
    const phases = lines.map((event) => event.extra?.phase);
    const writeAhead = lines.filter((event) => event.extra?.phase === "write-ahead");
    const results = lines.filter((event) => event.extra?.phase === "result");
    expect(writeAhead).toHaveLength(1);
    expect(writeAhead[0]).toMatchObject({
      correlationId: "verified-commit-test",
      extra: {
        runId: "run-1",
        state: "recovery-required",
        reason: "execution-uncertain",
        proposalId,
      },
    });
    expect(writeAhead[0]).not.toHaveProperty("level");
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({
      correlationId: "verified-commit-test",
      extra: { runId: "run-1", state: "succeeded", proposalId },
    });
    expect(phases.indexOf("write-ahead")).toBeLessThan(phases.indexOf("result"));
  });
  // F57 (runs 19–28): the pull request's check list comes from the run's verification history,
  // which the commit proof's evidence record carries. A verification of unstaged work cannot prove a
  // commit but is still a check the run ran, and beginVerification()'s own invalidate() must keep it.
  it("carries the package a check ran in into the proof's evidence (#4931)", async () => {
    service.observeVerification(report(), { packageDir: "packages/web" });
    await verifiedProposal();
    const verification = events.filter((event) => event.extra?.phase === "verification").at(-1);
    const stored: unknown = JSON.parse(
      evidence.get(String(verification?.extra?.verificationEvidenceId)) ?? "null",
    );
    expect(stored).toMatchObject({ checks: { records: [{ packageDir: "packages/web" }, {}] } });
  });

  it("carries every verification of the run, unstaged ones included, in the proof's evidence", async () => {
    service.observeVerification(report());
    const proposalId = await verifiedProposal();
    const verification = events.filter((event) => event.extra?.phase === "verification").at(-1);
    expect(verification).toMatchObject({ extra: { passed: true, checkCount: 2 } });
    expect(verification?.extra).not.toHaveProperty("reason");
    expect(verification?.extra).not.toHaveProperty("untrackedCount");
    const stored: unknown = JSON.parse(
      evidence.get(String(verification?.extra?.verificationEvidenceId)) ?? "null",
    );
    expect(stored).toMatchObject({
      checks: {
        omitted: 0,
        records: [
          { steps: [{ kind: "typecheck", status: "passed", exitCode: 0 }] },
          {
            stagedTreeDigest: service.review(proposalId)?.binding.stagedTreeDigest,
            steps: [{ kind: "typecheck", status: "passed", exitCode: 0 }],
          },
        ],
      },
    });
    expect(stored).not.toHaveProperty(["checks", "records", 0, "stagedTreeDigest"]);
  });
  // PR #4095: on Linux the verification sandbox left untracked files in the worktree, and the line
  // read only `passed: false` beside zero failed checks. It now names the cause and its counts.
  it("names a candidate that changed during its verification on the verification line", async () => {
    const ticket = ticketOf(await service.beginVerification());
    if (ticket === undefined) throw new Error("verification ticket unavailable");
    writeFileSync(join(root, "left-behind.log"), "debug log\n");
    expect(await service.completeVerification(ticket, report())).toBe(false);
    expect(events.filter((event) => event.extra?.phase === "verification").at(-1)).toMatchObject({
      extra: {
        passed: false,
        reason: "candidate-drift",
        unstagedCount: 0,
        untrackedCount: 1,
        failedCheckCount: 0,
      },
    });
  });
  it("names a failed verification report on the verification line", async () => {
    const ticket = ticketOf(await service.beginVerification());
    if (ticket === undefined) throw new Error("verification ticket unavailable");
    expect(await service.completeVerification(ticket, report(false))).toBe(false);
    const line = events.filter((event) => event.extra?.phase === "verification").at(-1);
    expect(line).toMatchObject({
      extra: { passed: false, reason: "verification-failed", failedCheckCount: 1 },
    });
    expect(line?.extra).not.toHaveProperty("untrackedCount");
  });
  it("starts a new run's verification history empty", async () => {
    let runId = "run-1";
    service = createVerifiedCommitService({ ...options, context: () => ({ ...context(), runId }) });
    service.observeVerification(report());
    runId = "run-2";
    const ticket = ticketOf(await service.beginVerification());
    if (ticket === undefined) throw new Error("verification ticket unavailable");
    expect(await service.completeVerification(ticket, report())).toBe(true);
    expect(events.filter((event) => event.extra?.phase === "verification").at(-1)).toMatchObject({
      extra: { runId: "run-2", checkCount: 1 },
    });
  });
  it("keeps nothing for a verification observed without a live run", async () => {
    live = false;
    service.observeVerification(report());
    live = true;
    await verifiedProposal();
    expect(events.some((event) => event.extra?.phase === "verification-observed")).toBe(false);
    expect(events.filter((event) => event.extra?.phase === "verification").at(-1)).toMatchObject({
      extra: { checkCount: 1 },
    });
  });
  // Review on PR #3452: an observed (unstaged) verification joins the history the pull request's
  // check list reads, so it leaves a body-free line like the proof path does.
  it("logs every verification it observes for the check list", () => {
    service.observeVerification(report());
    const observed = events.filter((event) => event.extra?.phase === "verification-observed");
    expect(observed).toHaveLength(1);
    expect(observed[0]).toMatchObject({
      op: "git.verified-commit",
      correlationId: "verified-commit-test",
      extra: { phase: "verification-observed", runId: "run-1", checkCount: 1, omittedCount: 0 },
    });
  });
  it("uses Full access policy authorization without minting a local-operator approval", async () => {
    let policyAllowsWithoutApproval = true;
    service = createVerifiedCommitService({
      ...options,
      policyAllowsWithoutApproval: (): boolean => policyAllowsWithoutApproval,
    });
    const proposalId = await verifiedProposal();
    expect(service.matchesApproval(proposalId)).toBe(false);

    const result = await service.execute(proposalId, undefined, { check: () => true });

    expect(result?.status, JSON.stringify(events)).toBe("succeeded");
    expect(git(["rev-list", "--count", "dev..HEAD"])).toBe("1");
    expect(
      events.some(
        (event) =>
          event.op === "git.verified-commit" &&
          event.extra?.phase === "approval" &&
          event.extra.state === "policy-authorized",
      ),
    ).toBe(true);

    policyAllowsWithoutApproval = false;
  });
  it("fails closed when Full access policy authorization is withdrawn before commit execute", async () => {
    let policyAllowsWithoutApproval = true;
    service = createVerifiedCommitService({
      ...options,
      policyAllowsWithoutApproval: (): boolean => policyAllowsWithoutApproval,
    });
    const proposalId = await verifiedProposal();
    const before = git(["rev-parse", "HEAD"]);
    policyAllowsWithoutApproval = false;

    expect(await service.execute(proposalId, undefined, { check: () => true })).toMatchObject({
      status: "blocked",
      reason: "approval-invalid",
    });
    expect(git(["rev-parse", "HEAD"])).toBe(before);
  });
  // Owner decision 2026-10-30 (#3907 AC3, lab lane T6): Full access commits what the human asked
  // for even when the candidate's checks ran red, as standalone OpenCode does. The failing evidence
  // stays bound to the commit and its approval line; nothing reports it as a pass.
  describe("a red check is not answered by another green one", () => {
    async function verify(
      verification: VerificationReport,
      scope?: VerificationCheckScope,
    ): Promise<boolean> {
      // Every check starts after what was recorded before it: the same instant proves no order.
      const run = { ...verification, startedAtMs: (now += 1) };
      const ticket = ticketOf(await service.beginVerification());
      if (ticket === undefined) throw new Error("verification ticket unavailable");
      return service.completeVerification(ticket, run, undefined, scope);
    }
    const lint = (): VerificationReport => {
      const green = report();
      return {
        ...green,
        results: green.results.map((r): VerificationResult => ({ ...r, kind: "lint" })),
      };
    };
    const passingTests = (): VerificationReport => {
      const green = report();
      return {
        ...green,
        results: green.results.map((r): VerificationResult => ({ ...r, kind: "test" })),
      };
    };

    const fullAccess = (): VerifiedCommitService =>
      createVerifiedCommitService({ ...options, policyAllowsWithoutApproval: (): boolean => true });

    it("keeps failing tests open after lint passes on the same candidate", async () => {
      await verify(redReport({ kind: "test" }));

      expect(await verify(lint())).toBe(false);

      expect(service.heldByEarlierFailure?.()).toBe(true);
      expect((await service.propose("feat: x"))?.status).toBe("verification-failed");
      expect(events.filter((e) => e.extra?.phase === "verification").at(-1)).toMatchObject({
        op: "git.verified-commit",
        correlationId: "verified-commit-test",
        extra: { passed: false, failedCheckCount: 0, openFailedCheckCount: 1 },
      });
    });

    it("commits in Full access and records the candidate as failed, never as passed", async () => {
      service = fullAccess();
      await verify(redReport({ kind: "test" }));
      await verify(lint());

      const proposal = await service.propose("feat: x");

      expect(proposal?.status).toBe("approval-required");
      const id = proposal?.verificationEvidenceId ?? "";
      expect(JSON.parse(evidence.get(id) ?? "{}")).toMatchObject({ status: "failed" });
    });

    it("clears once the same check passes", async () => {
      await verify(redReport({ kind: "test" }), { targetOf: () => "tests" });
      await verify(lint(), { targetOf: () => "lint" });

      expect(await verify(passingTests(), { targetOf: () => "tests" })).toBe(true);
      expect(service.heldByEarlierFailure?.()).toBe(false);
    });

    it("holds a narrower check of the same kind apart from the red one", async () => {
      await verify(redReport({ kind: "test" }), { targetOf: () => "tests-package-a" });

      expect(await verify(passingTests(), { targetOf: () => "tests-package-b" })).toBe(false);
    });

    it("holds a red check of unstaged work at the same edit revision", async () => {
      service.observeVerification(redReport({ kind: "test" }), { editRevision: 3 });

      expect(await verify(lint(), { editRevision: 3 })).toBe(false);
      expect(await verify(lint(), { editRevision: 4 })).toBe(true);
    });

    it("starts over for a changed candidate", async () => {
      await verify(redReport({ kind: "test" }));
      writeFileSync(join(root, "code.js"), "export const fixed = 1;\n");
      git(["add", "code.js"]);

      expect(await verify(lint())).toBe(true);
    });

    const open = async (): Promise<object> => {
      now += 1;
      const ticket = ticketOf(await service.beginVerification());
      if (ticket === undefined) throw new Error("verification ticket unavailable");
      return ticket;
    };

    it("holds a red check that a later, overlapping check had overtaken", async () => {
      const tests = await open();
      const linting = await open();

      await service.completeVerification(tests, redReport({ kind: "test" }));

      expect(await service.completeVerification(linting, lint())).toBe(false);
      expect((await service.propose("feat: x"))?.reason).toBe("earlier-check-failed");
    });

    it("holds the standing proof and its proposal when the red result arrives last", async () => {
      const tests = await open();
      expect(await verify(lint())).toBe(true);
      const proposalId = (await service.propose("feat: x"))?.proposalId ?? "";

      await service.completeVerification(tests, redReport({ kind: "test" }));

      expect(service.heldByEarlierFailure?.()).toBe(true);
      const head = git(["rev-parse", "HEAD"]);
      const approval = await claim(proposalId);
      expect(await service.execute(proposalId, approval, { check: () => true })).toMatchObject({
        reason: "earlier-check-failed",
      });
      expect(git(["rev-parse", "HEAD"])).toBe(head);
      expect((await service.propose("feat: x"))?.reason).toBe("earlier-check-failed");
    });

    function stage(content: string): void {
      writeFileSync(join(root, "code.js"), content);
      git(["add", "code.js"]);
    }

    it("keeps one candidate's red check when another candidate fails the same one", async () => {
      const original = readFileSync(join(root, "code.js"), "utf8");
      await verify(redReport({ kind: "test" }), { editRevision: 2 });
      stage(`${original}// documented\n`);
      await verify(redReport({ kind: "test" }), { editRevision: 2 });

      expect(await verify(passingTests(), { editRevision: 2 })).toBe(true);
      stage(original);

      expect(await verify(lint(), { editRevision: 2 })).toBe(false);
    });

    it("lifts a revision's red check on the candidate the same check passes on", async () => {
      const original = readFileSync(join(root, "code.js"), "utf8");
      await verify(redReport({ kind: "test" }), { editRevision: 2 });
      stage(`${original}// documented\n`);

      expect(await verify(passingTests(), { editRevision: 2 })).toBe(true);
    });

    it("binds a proposal to failing evidence when the red result arrives last", async () => {
      service = fullAccess();
      const tests = await open();
      await verify(lint());
      await service.completeVerification(tests, redReport({ kind: "test" }));

      const id = (await service.propose("feat: x"))?.verificationEvidenceId ?? "";

      expect(JSON.parse(evidence.get(id) ?? "{}")).toMatchObject({ status: "failed" });
    });

    it("does not commit a Full-access proposal whose evidence still says passed", async () => {
      service = fullAccess();
      const tests = await open();
      await verify(lint());
      const proposalId = (await service.propose("feat: x"))?.proposalId ?? "";
      await service.completeVerification(tests, redReport({ kind: "test" }));
      const head = git(["rev-parse", "HEAD"]);

      const executed = await service.execute(proposalId, undefined, { check: () => true });

      expect(executed).toMatchObject({
        status: "verification-failed",
        reason: "earlier-check-failed",
      });
      expect(git(["rev-parse", "HEAD"])).toBe(head);
    });

    it("lifts the hold by a passing rerun that another check overtook", async () => {
      await verify(redReport({ kind: "test" }));
      const tests = await open();
      const linting = await open();

      await service.completeVerification(tests, passingTests());

      expect(await service.completeVerification(linting, lint())).toBe(true);
    });

    it("keeps a red result that an older, overlapping pass had not seen", async () => {
      const older = await open();
      const newer = await open();
      now += 10;
      await service.completeVerification(newer, redReport({ kind: "test" }));

      await service.completeVerification(older, { ...passingTests(), startedAtMs: now - 10 });

      expect(await verify(lint())).toBe(false);
    });

    // The caller stamps the arrival, so its display and the commit proof order results alike.
    it("orders a red result by the arrival its caller stamped", async () => {
      await verify(redReport({ kind: "test" }), { arrivedAtMs: () => now - 20 });

      expect(await verify(passingTests(), { admittedAtMs: now - 10 })).toBe(true);
    });

    it("keeps the candidate of a check overtaken while its facts were still read", async () => {
      const openFailures = new OpenFailedChecks();
      service = createVerifiedCommitService({ ...options, openFailures });
      const first = service.beginVerification();
      const second = service.beginVerification();
      const tests = ticketOf(await first);
      await second;
      if (tests === undefined) throw new Error("verification ticket unavailable");
      await service.completeVerification(tests, redReport({ kind: "test" }));
      service = createVerifiedCommitService({
        ...options,
        openFailures,
        context: () => ({ ...context(), runId: "follow-up-run" }),
      });

      expect(await verify(lint())).toBe(false);
    });

    it("holds a red result of a run that lost its authority meanwhile", async () => {
      const tests = await open();
      live = false;
      service.recordRefusedRun?.(tests, redReport({ kind: "test" }));
      live = true;

      expect(await verify(lint())).toBe(false);
    });

    it("holds an unstaged red result that arrives while the run is paused", async () => {
      live = false;
      service.observeVerification(redReport({ kind: "test" }), { editRevision: 1 });
      live = true;

      expect(await verify(lint(), { editRevision: 1 })).toBe(false);
    });

    it("keeps check evidence separate where the write gate folds two directory names", () => {
      const folded = vi.spyOn(writeGate, "gateKey").mockReturnValue("same-write-key");
      try {
        expect(verificationCheckout(root)).not.toBe(verificationCheckout(signingRoot));
      } finally {
        folded.mockRestore();
      }
    });

    it("holds the writer until the Git transaction settles, including a peer service", async () => {
      const openFailures = new OpenFailedChecks();
      const alias = join(signingRoot, "peer-alias");
      symlinkSync(root, alias, process.platform === "win32" ? "junction" : "dir");
      const run = context();
      service = createVerifiedCommitService({
        ...options,
        openFailures,
        context: () => ({ ...run, workspace: { ...run.workspace, root: alias } }),
      });
      const peer = createVerifiedCommitService({ ...options, openFailures });
      const id = await verifiedProposal(alias);
      const approval = await claim(id);
      let attempted: ReturnType<typeof peer.beginVerification> | undefined;
      refDispatch.enter = (): ReturnType<NonNullable<typeof refDispatch.enter>> => {
        attempted = peer.beginVerification();
        return attempted;
      };
      try {
        expect((await service.execute(id, approval))?.status).toBe("succeeded");
        expect(await attempted).toEqual({ kind: "busy" });
        const next = ticketOf(await peer.beginVerification());
        if (next === undefined) throw new Error("checkout stayed busy");
        await peer.completeVerification(next, report());
      } finally {
        refDispatch.enter = undefined;
      }
    });

    it("isolates checkouts and keeps overlapping readers until their own release", () => {
      const ledger = new OpenFailedChecks();
      const first = ledger.admitCheck("first");
      const other = ledger.admitCheck("first");
      expect(ledger.admitCommit("first")).toBeUndefined();
      const release = ledger.admitCommit("second");
      expect(ledger.admitCommit("second")).toBeUndefined();
      expect(ledger.admitCheck("second")).toBeUndefined();
      release?.();
      first?.();
      first?.();
      expect(ledger.admitCommit("first")).toBeUndefined();
      other?.();
      expect(ledger.busy("first")).toBe(false);
      expect(ledger.busy("second")).toBe(false);
      const next = ledger.admitCommit("second");
      release?.();
      expect(ledger.busy("second")).toBe(true);
      next?.();
    });

    it("refuses a live native check after server restart before redeeming approval", async () => {
      const reader = service;
      const restored = createVerifiedCommitService({
        ...options,
        snapshots: createCodingRuntimeSnapshotStore(db),
        openFailures: new OpenFailedChecks(),
      });
      service = restored;
      const id = await verifiedProposal();
      const approval = await claim(id);
      bindVerificationFixture(options.snapshots.nativeVerification, "run-1");
      const hold = reader.reserveVerification?.(root, "native");
      if (hold === undefined || typeof hold === "string")
        throw new Error("Missing check reservation");
      try {
        expect(restored.consumeApproval(id, approval)).toBeUndefined();
        expect(await restored.execute(id, approval)).toMatchObject({ reason: "checkout-busy" });
        expect(restored.matchesApproval(id, approval)).toBe(true);
      } finally {
        hold.release();
      }
      expect((await restored.execute(id, approval))?.status).toBe("succeeded");
    });

    it("blocks early redemption during proof reads and brackets proofless runs", async () => {
      const openFailures = new OpenFailedChecks();
      service = createVerifiedCommitService({ ...options, openFailures });
      const id = await verifiedProposal();
      const approval = await claim(id);
      const peer = createVerifiedCommitService({ ...options, openFailures });
      const pending = peer.beginVerification();
      expect(service.consumeApproval(id, approval)).toBeUndefined();
      const ticket = ticketOf(await pending);
      if (ticket === undefined) throw new Error("missing peer check");
      peer.recordRefusedRun?.(ticket, report());
      const check = peer.reserveVerification?.(root);
      if (check === undefined || typeof check === "string")
        throw new Error("reservation unavailable");
      try {
        expect(await service.execute(id, approval)).toMatchObject({ reason: "checkout-busy" });
      } finally {
        check.release();
      }
      expect((await service.execute(id, approval))?.status).toBe("succeeded");
    });

    it("readmits a peer check when the Git effect throws", async () => {
      const openFailures = new OpenFailedChecks();
      service = createVerifiedCommitService({ ...options, openFailures });
      const peer = createVerifiedCommitService({ ...options, openFailures });
      const id = await verifiedProposal();
      const approval = await claim(id);
      vi.mocked(executeGovernedMutation).mockRejectedValueOnce(new Error("effect failed"));
      expect((await service.execute(id, approval))?.status).toBe("recovery-required");
      const ticket = ticketOf(await peer.beginVerification());
      if (ticket === undefined) throw new Error("writer leaked after exception");
      await peer.completeVerification(ticket, report());
    });

    it("retains an execution lease while peer verification is unfinished", async () => {
      const openFailures = new OpenFailedChecks();
      service = createVerifiedCommitService({ ...options, openFailures });
      const peer = createVerifiedCommitService({ ...options, openFailures });
      const id = await verifiedProposal();
      const lease = service.consumeApproval(id, await claim(id));
      if (lease === undefined) throw new Error("lease missing");
      const ticket = ticketOf(await peer.beginVerification());
      if (ticket === undefined) throw new Error("peer ticket missing");
      expect(await service.executeApproved(id, lease)).toMatchObject({ reason: "checkout-busy" });
      peer.invalidate();
      expect(await service.executeApproved(id, lease)).toMatchObject({ reason: "checkout-busy" });
      await peer.completeVerification(ticket, report());
      expect((await service.executeApproved(id, lease))?.status).toBe("succeeded");
    });

    it.each(["Ask", "Full access"])(
      "keeps a peer check out of the ref transaction after final authorization (%s)",
      async (mode) => {
        const openFailures = new OpenFailedChecks();
        options = { ...options, openFailures };
        service = mode === "Ask" ? createVerifiedCommitService(options) : fullAccess();
        const peer = createVerifiedCommitService({
          ...options,
          context: () => ({ ...context(), runId: "run-2" }),
        });
        const tests = ticketOf(await peer.beginVerification());
        if (tests === undefined) throw new Error("peer ticket missing");
        await verify(lint());
        const id = await proposedId(service);
        const approval = mode === "Ask" ? await claim(id) : undefined;
        const head = git(["rev-parse", "HEAD"]);
        // Publish at the actual update-ref spawn seam. The ref still has its expected old value.
        let failed: Promise<boolean> | undefined;
        refDispatch.enter = (): ReturnType<NonNullable<typeof refDispatch.enter>> => {
          failed = peer.completeVerification(tests, redReport({ kind: "test" }));
          return failed;
        };
        try {
          const result = await service.execute(id, approval);
          await failed;
          expect(git(["rev-parse", "HEAD"])).toBe(head);
          expect(result).toMatchObject({ status: "blocked", reason: "checkout-busy" });
          expect(failed).toBeUndefined();
          if (approval !== undefined) expect(service.matchesApproval(id, approval)).toBe(true);
          await peer.completeVerification(tests, redReport({ kind: "test" }));
          expect(await service.execute(id, approval)).toMatchObject({
            reason: "earlier-check-failed",
          });
        } finally {
          refDispatch.enter = undefined;
        }
        expect(await verify(passingTests())).toBe(true);
        const retry = (await service.propose("feat: retested"))?.proposalId ?? "";
        const grant = mode === "Ask" ? await claim(retry) : undefined;
        expect((await service.execute(retry, grant))?.status).toBe("succeeded");
      },
    );

    it.each(["Ask", "Full access"])(
      "preserves approval before write-ahead and refuses the subsequent red result (%s)",
      async (mode) => {
        if (mode === "Full access") service = fullAccess();
        const tests = await open();
        await verify(lint());
        const proposalId = (await service.propose("feat: x"))?.proposalId ?? "";
        const approval = mode === "Ask" ? await claim(proposalId) : undefined;
        const head = git(["rev-parse", "HEAD"]);
        expect(await service.execute(proposalId, approval)).toMatchObject({
          reason: "checkout-busy",
        });
        expect(events.some((e) => e.extra?.phase === "write-ahead")).toBe(false);
        if (approval !== undefined)
          expect(service.matchesApproval(proposalId, approval)).toBe(true);
        await service.completeVerification(tests, redReport({ kind: "test" }));
        const executed = await service.execute(proposalId, approval, { check: () => true });

        expect(executed).toMatchObject({
          reason: "earlier-check-failed",
          failedChecks: ["test"],
        });
        expect(git(["rev-parse", "HEAD"])).toBe(head);
      },
    );

    const besideUntracked = async (): Promise<object> => {
      service = fullAccess();
      writeFileSync(join(root, "extra.txt"), "untracked\n");
      const tests = await open();
      await verify(lint());
      return tests;
    };

    it("never binds passed evidence beside untracked files (red before the proposal)", async () => {
      const tests = await besideUntracked();
      await service.completeVerification(tests, redReport({ kind: "test" }));

      const id = (await service.propose("feat: x"))?.verificationEvidenceId ?? "";

      expect(JSON.parse(evidence.get(id) ?? "{}")).toMatchObject({ status: "failed" });
    });

    it("never commits passed evidence beside untracked files (red after the proposal)", async () => {
      const tests = await besideUntracked();
      const early = (await service.propose("feat: x"))?.proposalId ?? "";
      await service.completeVerification(tests, redReport({ kind: "test" }));

      expect(await service.execute(early, undefined, { check: () => true })).toMatchObject({
        status: "verification-failed",
        reason: "earlier-check-failed",
      });
      // Not stuck: a new proposal binds the failing evidence and Full access commits it.
      const renewed = (await service.propose("feat: x"))?.proposalId ?? "";
      expect(await service.execute(renewed, undefined, { check: () => true })).toMatchObject({
        status: "succeeded",
      });
    });

    it("names the passing rerun in the evidence of a commit proof that was held before it", async () => {
      await verify(redReport({ kind: "test" }));
      const tests = await open();
      const linting = await open();
      await service.completeVerification(linting, lint());
      await service.completeVerification(tests, passingTests());

      const id = (await service.propose("feat: x"))?.verificationEvidenceId ?? "";

      const stored = JSON.parse(evidence.get(id) ?? "{}") as {
        readonly checks: { readonly records: readonly unknown[] };
      };
      expect(stored.checks.records).toHaveLength(3);
    });

    it("does not lift a hold by an overtaken pass whose output was cut", async () => {
      await verify(redReport({ kind: "test" }));
      const tests = await open();
      const linting = await open();
      const green = passingTests();
      await service.completeVerification(tests, {
        ...green,
        results: green.results.map((r): VerificationResult => ({ ...r, truncated: true })),
      });

      expect(await service.completeVerification(linting, lint())).toBe(false);
    });

    it("keeps the newer check when the overtaken one cannot read the candidate", async () => {
      await verify(redReport({ kind: "test" }));
      const tests = await open();
      const linting = await open();
      const reader = service as unknown as { facts: () => Promise<unknown> };
      vi.spyOn(reader, "facts").mockRejectedValueOnce(new Error("unreadable"));

      await expect(service.completeVerification(tests, passingTests())).resolves.toBe(false);

      expect(await service.completeVerification(linting, lint())).toBe(false);
      expect(events.filter((e) => e.extra?.phase === "verification-discarded")).toHaveLength(1);
    });

    it("lifts no hold by an overtaken pass whose caller lost its authority during the read", async () => {
      await verify(redReport({ kind: "test" }));
      const tests = await open();
      const linting = await open();
      const reader = service as unknown as { facts: (context: unknown) => Promise<unknown> };
      const read = reader.facts.bind(service);
      let authorized = true;
      vi.spyOn(reader, "facts").mockImplementationOnce(async (context) => {
        const facts = await read(context);
        authorized = false;
        return facts;
      });

      await service.completeVerification(tests, passingTests(), { check: () => authorized });

      expect(await service.completeVerification(linting, lint())).toBe(false);
    });

    it("refuses a Full access commit once a second check of a named kind is red", async () => {
      service = fullAccess();
      await verify(redReport({ kind: "test" }), { targetOf: () => "tests-package-a" });
      const other = await open();
      await verify(lint());
      const proposalId = (await service.propose("feat: x"))?.proposalId ?? "";
      await service.completeVerification(other, redReport({ kind: "test" }), undefined, {
        targetOf: () => "tests-package-b",
      });

      expect(await service.execute(proposalId, undefined, { check: () => true })).toMatchObject({
        reason: "earlier-check-failed",
        failedChecks: ["test"],
      });
    });

    // FU-1221-37.1: the same kind of check of two packages: the refusal says which one is red.
    it("names the package whose red check holds the commit", async () => {
      await verify(redReport({ kind: "test" }), {
        targetOf: () => "tests-package-web",
        packageDir: "packages/web",
      });
      await verify(lint(), { packageDir: "packages/api" });

      expect(await service.propose("feat: x")).toMatchObject({
        reason: "earlier-check-failed",
        failedChecks: ["test"],
        failedCheckPackages: [{ kind: "test", packageDir: "packages/web" }],
      });
    });

    it("names the package of a red check that arrives after the proposal", async () => {
      const tests = await open();
      await verify(lint());
      const proposalId = (await service.propose("feat: x"))?.proposalId ?? "";
      await service.completeVerification(tests, redReport({ kind: "test" }), undefined, {
        packageDir: "packages/web",
      });

      expect(
        await service.execute(proposalId, await claim(proposalId), { check: () => true }),
      ).toMatchObject({
        reason: "earlier-check-failed",
        failedCheckPackages: [{ kind: "test", packageDir: "packages/web" }],
      });
    });

    it("names every package that was red when the ref update stopped", async () => {
      const openFailures = new OpenFailedChecks();
      service = createVerifiedCommitService({ ...options, openFailures });
      await verify(lint());
      const proposalId = (await service.propose("feat: x"))?.proposalId ?? "";
      const approval = await claim(proposalId);
      const scopes = ["packages/web", "packages/api"].map((packageDir) => ({
        packageDir,
        targetOf: (): string => packageDir,
      }));
      const read = openFailures.open.bind(openFailures);
      const seen = vi.spyOn(openFailures, "open").mockImplementation((state) => {
        // The first look is the gate before Git runs, the second the one at the ref update.
        if (seen.mock.calls.length !== 2) return read(state);
        for (const scope of scopes)
          openFailures.recordRed(redReport({ kind: "test" }), scope, state, now);
        queueMicrotask(() => {
          const later = { ...passingTests(), startedAtMs: now + 1 };
          for (const scope of scopes) openFailures.recordPassed(later, scope, state);
        });
        return read(state);
      });

      const refused = await service.execute(proposalId, approval, { check: () => true });

      expect(refused).toMatchObject({
        reason: "earlier-check-failed",
        failedChecks: ["test"],
        failedCheckPackages: [
          { kind: "test", packageDir: "packages/web" },
          { kind: "test", packageDir: "packages/api" },
        ],
      });
      expect(git(["rev-list", "--count", "dev..HEAD"])).toBe("0");
    });

    it("says in the proposal which checks of which packages it covers", async () => {
      await verify(lint(), { packageDir: "packages/api" });
      await verify(lint(), { packageDir: "packages/web" });
      await verify(lint(), { packageDir: "packages/web" });

      expect(await service.propose("feat: x")).toMatchObject({
        reason: "approval-required",
        coveredChecks: [
          { kind: "lint", packageDir: "packages/api" },
          { kind: "lint", packageDir: "packages/web" },
        ],
      });
    });

    it("keeps the covered checks on the receipt of the commit that was made", async () => {
      await verify(lint(), { packageDir: "packages/web" });
      const proposalId = (await service.propose("feat: x"))?.proposalId ?? "";
      const approval = await claim(proposalId);

      await expect(service.execute(proposalId, approval)).resolves.toMatchObject({
        status: "succeeded",
        coveredChecks: [{ kind: "lint", packageDir: "packages/web" }],
      });
    });

    it("keeps the covered checks when an interrupted commit is reconciled", async () => {
      await verify(lint(), { packageDir: "packages/web" });
      const proposalId = (await service.propose("feat: x"))?.proposalId ?? "";
      const written = vi.spyOn(options.snapshots, "recordVerifiedCommit");
      await service.execute(proposalId, await claim(proposalId));
      const [writeAhead] = written.mock.calls[0] ?? [];
      if (writeAhead === undefined) throw new Error("write-ahead unavailable");
      expect(writeAhead.status).toBe("recovery-required");

      options.snapshots.recordVerifiedCommit(writeAhead);
      service = createVerifiedCommitService(options);

      await expect(service.reconcile()).resolves.toMatchObject({
        status: "succeeded",
        coveredChecks: [{ kind: "lint", packageDir: "packages/web" }],
      });
    });

    it("keeps the covered checks when recording the made commit broke off", async () => {
      await verify(lint(), { packageDir: "packages/web" });
      const proposalId = (await service.propose("feat: x"))?.proposalId ?? "";
      const approval = await claim(proposalId);
      const internals = service as unknown as { recordKernelResult: () => never };
      const broken = vi.spyOn(internals, "recordKernelResult").mockImplementation(() => {
        throw new Error("record broke off");
      });

      await expect(service.execute(proposalId, approval)).resolves.toMatchObject({
        status: "recovery-required",
      });
      broken.mockRestore();

      await expect(service.reconcile()).resolves.toMatchObject({
        status: "succeeded",
        coveredChecks: [{ kind: "lint", packageDir: "packages/web" }],
      });
    });

    it("still records the commit when the list of checks is too long to store", async () => {
      const green = report();
      const kinds = ["test", "targeted-test", "typecheck", "lint", "build"] as const;
      const everyKind: VerificationReport = {
        ...green,
        results: green.results.flatMap((r) => kinds.map((kind) => ({ ...r, kind }))),
        counts: { ...green.counts, passed: kinds.length },
      };
      for (let index = 0; index < 7; index += 1)
        await verify(everyKind, { packageDir: `packages/${"p".repeat(108)}${String(index)}` });
      const proposal = await service.propose("feat: x");
      expect(proposal).toMatchObject({ reason: "approval-required" });
      expect(proposal).not.toHaveProperty("coveredChecks");
      const proposalId = proposal?.proposalId ?? "";

      const made = await service.execute(proposalId, await claim(proposalId));

      expect(made).toMatchObject({ status: "succeeded" });
      expect(made).not.toHaveProperty("coveredChecks");
      expect(
        events
          .filter((event) => event.extra?.coveredChecksOmittedCount !== undefined)
          .map((event) => event.extra?.coveredChecksOmittedCount),
      ).toEqual([35, 35]);
    });

    // A shell line names no folder and may run only a part of a check.
    it("lists no check without a folder, and takes a kind off that failed since", async () => {
      await verify(lint());
      await verify(lint(), { packageDir: "packages/web" });
      await verify(redReport({ kind: "lint" }), { targetOf: () => "lint-api" });
      await verify(lint(), { targetOf: () => "lint-api" });

      expect(await service.propose("feat: x")).not.toHaveProperty("coveredChecks");
    });

    // A list of some folders would read as if no other check of that kind were red.
    it("names no folder for a kind of which one red check ran in an unknown one", async () => {
      await verify(redReport({ kind: "test" }), {
        targetOf: () => "tests-package-web",
        packageDir: "packages/web",
      });
      await verify(redReport({ kind: "test" }), { targetOf: () => "tests-unknown" });
      await verify(lint());

      const refused = await service.propose("feat: x");

      expect(refused).toMatchObject({ reason: "earlier-check-failed", failedChecks: ["test"] });
      expect(refused).not.toHaveProperty("failedCheckPackages");
    });

    // The ledger is bounded. Once a check of a kind is dropped, its folder is gone, so naming the
    // folder of the check that stayed would read as if it were the only red one.
    it("names no folder for a kind of which one red check was discarded", async () => {
      service = createVerifiedCommitService({
        ...options,
        openFailures: new OpenFailedChecks(1),
      });
      for (const packageDir of ["packages/web", "packages/api"])
        await verify(redReport({ kind: "test" }), { targetOf: () => packageDir, packageDir });
      await verify(lint());

      const refused = await service.propose("feat: x");

      expect(refused).toMatchObject({ reason: "earlier-check-failed", failedChecks: ["test"] });
      expect(refused).not.toHaveProperty("failedCheckPackages");
    });

    // A folder name the receipt cannot carry must not cost the person the refusal itself.
    it.each([`packages/${"n".repeat(130)}`, "packages/a\tb"])(
      "refuses for the red check also when its folder cannot be named (%#)",
      async (packageDir) => {
        await verify(redReport({ kind: "test" }), { targetOf: () => "tests-odd", packageDir });
        await verify(lint());

        const refused = await service.propose("feat: x");

        expect(refused).toMatchObject({
          reason: "earlier-check-failed",
          failedChecks: ["test"],
        });
        expect(refused).not.toHaveProperty("failedCheckPackages");
      },
    );

    it("writes a line for a red result it holds for a caller that lost its authority", async () => {
      const tests = await open();

      service.recordRefusedRun?.(tests, redReport({ kind: "test" }));

      expect(events.at(-1)).toMatchObject({
        op: "git.verified-commit",
        correlationId: "verified-commit-test",
        extra: { phase: "verification-observed", openFailedCheckCount: 1 },
      });
    });

    it("does not release a staged red by a pass on other files at the same revision", async () => {
      await verify(redReport({ kind: "test" }), { editRevision: 3 });
      writeFileSync(join(root, "code.js"), "export const other = 1;\n");
      now += 1;
      service.observeVerification(passingTests(), { editRevision: 3 });
      git(["checkout", "--", "code.js"]);

      expect(await verify(lint(), { editRevision: 3 })).toBe(false);
    });

    it("keeps a red check open when the passing run saw other files", async () => {
      await verify(redReport({ kind: "test" }));
      const ticket = await open();
      writeFileSync(join(root, "code.js"), "export const drifted = 1;\n");
      await service.completeVerification(ticket, passingTests());
      git(["checkout", "--", "code.js"]);

      expect(await verify(lint())).toBe(false);
    });

    it("keeps a red check across a staged change at the same edit revision", async () => {
      await verify(redReport({ kind: "test" }), { editRevision: 2 });
      writeFileSync(join(root, "notes.md"), "note\n");
      git(["add", "notes.md"]);

      expect(await verify(lint(), { editRevision: 2 })).toBe(false);
    });

    it("owes the red check to a follow-up run on the same files", async () => {
      const openFailures = new OpenFailedChecks();
      service = createVerifiedCommitService({ ...options, openFailures });
      await verify(redReport({ kind: "test" }));
      service = createVerifiedCommitService({
        ...options,
        openFailures,
        context: () => ({ ...context(), runId: "follow-up-run" }),
      });

      expect(await verify(lint())).toBe(false);
    });

    it("never holds a commit for a check that did not run", async () => {
      await verify(redReport({ kind: "test", status: "denied", exitCode: null }, "failed"));

      expect(await verify(lint())).toBe(true);
    });
  });
  it("commits a candidate whose verification ran red in Full access and keeps the failing evidence", async () => {
    service = createVerifiedCommitService({
      ...options,
      policyAllowsWithoutApproval: (): boolean => true,
    });
    const proposalId = await proposeAfter(report(false));
    if (proposalId === undefined) throw new Error("proposal unavailable");

    const result = await service.execute(proposalId, undefined, { check: () => true });

    expect(result?.status, JSON.stringify(events)).toBe("succeeded");
    expect(git(["rev-list", "--count", "dev..HEAD"])).toBe("1");
    const verificationEvidenceId = result?.verificationEvidenceId ?? "";
    expect(JSON.parse(evidence.get(verificationEvidenceId) ?? "{}")).toMatchObject({
      status: "failed",
    });
    expect(events.filter((event) => event.extra?.phase === "approval").at(-1)).toMatchObject({
      op: "git.verified-commit",
      correlationId: "verified-commit-test",
      extra: { state: "policy-authorized", passed: false, verificationEvidenceId },
    });
  });
  // A skipped step beside a red one is the shape a passing proof already admits beside a green one
  // (successfulStep); the failing evidence mirrors it, while a run with no red step stays refused.
  it("admits red checks beside a skipped one in Full access, as a pass admits green beside skipped", async () => {
    service = createVerifiedCommitService({
      ...options,
      policyAllowsWithoutApproval: (): boolean => true,
    });
    const red = report(false);
    const skipped = red.results.map((result): VerificationResult => ({
      ...result,
      kind: "lint",
      status: "skipped",
      exitCode: null,
    }));
    const mixed = {
      ...red,
      results: [...red.results, ...skipped],
      counts: { ...red.counts, skipped: 1 },
    };
    expect(await proposeAfter(mixed)).toMatch(/^commit-/u);
  });
  it("keeps a red verification as the commit gate outside Full access", async () => {
    expect(await proposeAfter(report(false))).toBe("verification-failed");
    expect(git(["rev-list", "--count", "dev..HEAD"])).toBe("0");
  });
  it.each([
    ["cancelled", { status: "cancelled", exitCode: null }, "cancelled"],
    ["timed out", { status: "timed-out", exitCode: null, signal: "SIGTERM" }, "timed-out"],
    ["denied", { status: "denied", exitCode: null }, "denied"],
    ["killed by a signal", { status: "failed", exitCode: null, signal: "SIGKILL" }, "failed"],
    [
      "cut by a breached limit",
      {
        status: "failed",
        appliedLimits: [{ dimension: "wall-time", limit: 1, enforced: true, breached: true }],
      },
      "failed",
    ],
    ["skipped entirely", { status: "skipped", exitCode: null }, "failed"],
  ] as const)(
    "refuses a verification that never reached its own red end in Full access: %s",
    async (_label, end, overallStatus) => {
      service = createVerifiedCommitService({
        ...options,
        policyAllowsWithoutApproval: (): boolean => true,
      });
      expect(await proposeAfter(redReport(end, overallStatus))).toBe("verification-failed");
      expect(git(["rev-list", "--count", "dev..HEAD"])).toBe("0");
    },
  );
  it("refuses red checks of a candidate that changed during its verification in Full access", async () => {
    service = createVerifiedCommitService({
      ...options,
      policyAllowsWithoutApproval: (): boolean => true,
    });
    const ticket = ticketOf(await service.beginVerification());
    if (ticket === undefined) throw new Error("verification ticket unavailable");
    writeFileSync(join(root, "code.js"), "export const value = 3;\n");
    git(["add", "code.js"]);
    expect(await service.completeVerification(ticket, report(false))).toBe(false);
    expect(await service.propose("feat: changed candidate")).toMatchObject({
      status: "verification-failed",
      reason: "verification-failed",
    });
    expect(git(["rev-list", "--count", "dev..HEAD"])).toBe("0");
  });
  it("turns red checks back into the gate when Full access ends after the proposal", async () => {
    let fullAccess = true;
    service = createVerifiedCommitService({
      ...options,
      policyAllowsWithoutApproval: (): boolean => fullAccess,
    });
    const proposalId = await proposeAfter(report(false));
    if (proposalId === undefined) throw new Error("proposal unavailable");
    fullAccess = false;
    const approval = await claim(proposalId);

    expect(await service.execute(proposalId, approval)).toMatchObject({
      status: "verification-failed",
      reason: "verification-failed",
    });
    expect(git(["rev-list", "--count", "dev..HEAD"])).toBe("0");
  });
  // Owner decision 2026-10-30 (#3907 AC3, lab lane T17): the model's own `npm install` left an
  // untracked package-lock.json, the model rightly kept it out of the commit, and the verified commit
  // answered candidate-not-staged until the run's deadline while standalone committed. Full access
  // commits the staged candidate beside it; the verification is recorded as not proving the commit.
  it("commits the staged candidate beside an untracked file in Full access, recorded as unproven", async () => {
    service = createVerifiedCommitService({
      ...options,
      policyAllowsWithoutApproval: (): boolean => true,
    });
    writeFileSync(join(root, "package-lock.json"), "{}\n");
    const proposalId = await proposeAfter(report());
    if (proposalId?.startsWith("commit-") !== true)
      throw new Error(`proposal unavailable: ${String(proposalId)}`);
    expect(service.unprovenAdmission?.()).toMatchObject({
      unstagedCount: 0,
      untrackedCount: 1,
      untracked: ["package-lock.json"],
    });

    const result = await service.execute(proposalId, undefined, { check: () => true });

    expect(result?.status, JSON.stringify(events)).toBe("succeeded");
    expect(git(["rev-list", "--count", "dev..HEAD"])).toBe("1");
    expect(git(["ls-files", "package-lock.json"])).toBe("");
    expect(git(["status", "--porcelain"])).toBe("?? package-lock.json");
    const verificationLine = events.find((event) => event.extra?.phase === "verification");
    expect(verificationLine).toMatchObject({
      extra: { passed: false, reason: "candidate-not-staged", untrackedCount: 1 },
    });
    expect(events.filter((event) => event.extra?.phase === "approval").at(-1)).toMatchObject({
      extra: { state: "policy-authorized", passed: false },
    });
  });
  // #3907 AC3, lab lane T19: the verification passed on a clean tree, the model's next pytest run
  // left an untracked cache, and every commit after it was refused although the staged candidate
  // was the verified one. Full access commits it; the passing proof still describes that tree.
  it("commits a passed candidate after a test run left an untracked file in Full access", async () => {
    service = createVerifiedCommitService({
      ...options,
      policyAllowsWithoutApproval: (): boolean => true,
    });
    const ticket = ticketOf(await service.beginVerification());
    if (ticket === undefined) throw new Error("verification ticket unavailable");
    expect(await service.completeVerification(ticket, report())).toBe(true);
    writeFileSync(join(root, "cache.pyc"), "cache\n");

    const proposal = await service.propose("feat: commit after the test run");
    if (proposal?.status !== "approval-required")
      throw new Error(`proposal unavailable: ${String(proposal?.status)}`);
    expect(service.unprovenAdmission?.()).toBeUndefined();
    const result = await service.execute(proposal.proposalId, undefined, { check: () => true });

    expect(result?.status, JSON.stringify(events)).toBe("succeeded");
    expect(git(["ls-files", "cache.pyc"])).toBe("");
    expect(git(["status", "--porcelain"])).toBe("?? cache.pyc");
    const approvalLine = events.filter((event) => event.extra?.phase === "approval").at(-1);
    expect(approvalLine).toMatchObject({ extra: { state: "policy-authorized" } });
    expect(approvalLine?.extra).not.toHaveProperty("passed");
  });
  it("keeps a later untracked file as drift for a passed candidate outside Full access", async () => {
    const ticket = ticketOf(await service.beginVerification());
    if (ticket === undefined) throw new Error("verification ticket unavailable");
    expect(await service.completeVerification(ticket, report())).toBe(true);
    writeFileSync(join(root, "cache.pyc"), "cache\n");

    expect(await service.propose("feat: commit after the test run")).toMatchObject({
      status: "drift",
    });
    expect(git(["rev-list", "--count", "dev..HEAD"])).toBe("0");
  });
  it("keeps an untracked file as the commit gate outside Full access", async () => {
    writeFileSync(join(root, "package-lock.json"), "{}\n");
    expect(await service.beginVerification()).toMatchObject({
      kind: "refused",
      reason: "candidate-not-staged",
    });
    expect(service.unprovenAdmission?.()).toBeUndefined();
    expect(await service.propose("feat: untracked beside")).toMatchObject({
      status: "verification-failed",
      reason: "candidate-not-staged",
    });
    expect(git(["rev-list", "--count", "dev..HEAD"])).toBe("0");
  });
  it("refuses an unstaged change beside the untracked file in Full access", async () => {
    service = createVerifiedCommitService({
      ...options,
      policyAllowsWithoutApproval: (): boolean => true,
    });
    writeFileSync(join(root, "package-lock.json"), "{}\n");
    writeFileSync(join(root, "code.js"), "export const value = 3;\n");
    expect(await service.beginVerification()).toMatchObject({
      kind: "refused",
      reason: "candidate-not-staged",
    });
    expect(git(["rev-list", "--count", "dev..HEAD"])).toBe("0");
  });
  it("refuses the unproven commit when Full access ends after the proposal", async () => {
    let fullAccess = true;
    service = createVerifiedCommitService({
      ...options,
      policyAllowsWithoutApproval: (): boolean => fullAccess,
    });
    writeFileSync(join(root, "package-lock.json"), "{}\n");
    const proposalId = await proposeAfter(report());
    if (proposalId?.startsWith("commit-") !== true)
      throw new Error(`proposal unavailable: ${String(proposalId)}`);
    fullAccess = false;

    expect(await service.approve(proposalId)).toBeUndefined();
    expect(await service.execute(proposalId, undefined)).toMatchObject({
      status: "drift",
      reason: "candidate-drift",
    });
    expect(git(["rev-list", "--count", "dev..HEAD"])).toBe("0");
  });
  // #3907 AC3, lab lane T17 (round H): the model staged its last edit beside its own untracked
  // package-lock.json and proposed the commit before verifying it again. Full access admits the
  // untracked file, so only the verification was missing, yet the refusal said "part of the change is
  // not staged yet" and the model staged the same candidate over and over until the deadline.
  it("names a staged, unverified candidate beside an untracked file verification-missing in Full access", async () => {
    service = createVerifiedCommitService({
      ...options,
      policyAllowsWithoutApproval: (): boolean => true,
    });
    writeFileSync(join(root, "package-lock.json"), "{}\n");
    expect(await service.propose("feat: staged beside the lockfile")).toMatchObject({
      status: "verification-failed",
      reason: "verification-missing",
    });
    expect(git(["rev-list", "--count", "dev..HEAD"])).toBe("0");
  });
  it("names the drift of an untracked ticket's candidate in Full access", async () => {
    service = createVerifiedCommitService({
      ...options,
      policyAllowsWithoutApproval: (): boolean => true,
    });
    writeFileSync(join(root, "package-lock.json"), "{}\n");
    const ticket = ticketOf(await service.beginVerification());
    if (ticket === undefined) throw new Error("verification ticket unavailable");
    writeFileSync(join(root, "code.js"), "export const value = 4;\n");
    git(["add", "code.js"]);

    expect(await service.completeVerification(ticket, report())).toBe(false);

    expect(service.unprovenAdmission?.()).toBeUndefined();
    expect(events.find((event) => event.extra?.phase === "verification")).toMatchObject({
      extra: { passed: false, reason: "candidate-drift", untrackedCount: 1 },
    });
  });
  // #3610: a commit proposed while part of the change is still unstaged used to be refused as
  // "verification-missing"; the model re-ran the verification, which reported candidate-not-staged,
  // and the two answers sent it round in a loop. The refusal names the cause the verification names.
  it("refuses an unstaged candidate as candidate-not-staged and an unverified staged one as verification-missing", async () => {
    writeFileSync(join(root, "code.js"), "export const value = 3;\n");
    expect(await service.propose("feat: part of the change is unstaged")).toMatchObject({
      status: "verification-failed",
      reason: "candidate-not-staged",
    });
    const refusal = events.find(
      (event) => event.extra?.phase === "result" && event.extra.reason === "candidate-not-staged",
    );
    expect(refusal).toMatchObject({
      op: "git.verified-commit",
      correlationId: "verified-commit-test",
      extra: { state: "verification-failed", reason: "candidate-not-staged" },
    });
    git(["add", "code.js"]);
    expect(await service.propose("feat: staged but not verified")).toMatchObject({
      status: "verification-failed",
      reason: "verification-missing",
    });
  });

  // #3611 review: the clean flag also covers unsaved editor buffers, which staging cannot resolve.
  // With nothing unstaged, dirty buffers must never read as candidate-not-staged.
  it("refuses unsaved editor buffers as buffers-dirty, not as an unstaged candidate", async () => {
    service = createVerifiedCommitService({
      ...options,
      context: () => ({ ...context(), buffersClean: (): boolean => false }),
    });
    expect(await service.propose("feat: buffers are not saved")).toMatchObject({
      status: "blocked",
      reason: "buffers-dirty",
    });
    expect(
      events.find(
        (event) => event.extra?.phase === "result" && event.extra.reason === "buffers-dirty",
      ),
    ).toMatchObject({ extra: { state: "blocked", reason: "buffers-dirty" } });
  });

  // #3612: the verification answered the same dirty buffers as candidate-not-staged with
  // stage-then-verify, which the model could never satisfy, since nothing was unstaged.
  it("refuses a verification over unsaved editor buffers as buffers-dirty, and logs that cause", async () => {
    service = createVerifiedCommitService({
      ...options,
      context: () => ({ ...context(), buffersClean: (): boolean => false }),
    });
    expect(await service.beginVerification()).toEqual({
      kind: "refused",
      reason: "buffers-dirty",
      blocking: { unstagedCount: 0, untrackedCount: 0, unstaged: [], untracked: [] },
    });
    expect(events.find((event) => event.extra?.phase === "verification-unavailable")).toMatchObject(
      {
        op: "git.verified-commit",
        extra: { reason: "buffers-dirty", unstagedCount: 0, untrackedCount: 0 },
      },
    );
  });

  // Unstaged work stays the cause while it exists, even with dirty buffers beside it.
  it("names an unstaged candidate before dirty buffers", async () => {
    writeFileSync(join(root, "code.js"), "export const value = 3;\n");
    service = createVerifiedCommitService({
      ...options,
      context: () => ({ ...context(), buffersClean: (): boolean => false }),
    });
    expect(await service.beginVerification()).toMatchObject({
      kind: "refused",
      reason: "candidate-not-staged",
      blocking: { unstagedCount: 1, unstaged: ["code.js"] },
    });
  });

  it("requires verification and refuses forged or cross-proposal approvals without a Git effect", async () => {
    const before = git(["rev-parse", "HEAD"]);
    expect(await service.propose("feat: no verification")).toMatchObject({
      status: "verification-failed",
      reason: "verification-missing",
    });
    const id = await verifiedProposal();
    const approval = await claim(id);
    expect((await service.execute(id, { ...approval, approvalToken: "invalid" }))?.reason).toBe(
      "approval-invalid",
    );
    expect(git(["rev-parse", "HEAD"])).toBe(before);
  });
  // Coding Workbench run 16 (2026-09-10): the refusal named no path, and the model — which had
  // staged every file it wrote — could not find the lockfile the dependency install had created. The
  // outcome names the blocking paths for the model; the activity line keeps counts only.
  // Review finding on #3452: the blocking paths came from a SECOND raw read taken after the facts
  // read that produced the refusal, with no cross-check, so a tree touched in between could hand the
  // model paths that contradict the refusal they ride on. Facts and paths now come from one read.
  it("names the blocking paths from the same raw read that refused the candidate", async () => {
    writeFileSync(join(root, "code.js"), "export const value = 3;\n");
    writeFileSync(join(root, "package-lock.json"), "{}\n");
    const rawReads = vi.mocked(readGitRawChangesAtHead);
    const snapshotReads = vi.mocked(readGitRawWorktreeSnapshotAtHead);
    rawReads.mockClear();
    snapshotReads.mockClear();

    expect(await service.beginVerification()).toEqual({
      kind: "refused",
      reason: "candidate-not-staged",
      blocking: {
        unstagedCount: 1,
        untrackedCount: 1,
        unstaged: ["code.js"],
        untracked: ["package-lock.json"],
      },
    });
    expect(rawReads.mock.calls.length + snapshotReads.mock.calls.length).toBe(1);
  });
  describe("a runtime status action", () => {
    const statusRequest = {
      action: "git",
      actionId: "status",
      idempotencyKey: "status",
      operation: "status",
    } as const;
    function statusService(): RuntimeGitService {
      return new RuntimeGitService({
        ...options,
        mode: (): "supervised-coding" => "supervised-coding",
        invalidateVerification: (): void => {
          service.invalidate();
        },
      });
    }

    // #4491 W-4 (Windows 1.5.10 lab): the action read the facts, then read the same repository again
    // for its own answer. On a host with slow process creation that doubled a 14 s status.
    it("answers from the one raw read its facts came from", async () => {
      const rawReads = vi.mocked(readGitRawChangesAtHead);
      rawReads.mockClear();

      const status = await statusService().execute(statusRequest, { check: () => true });

      expect(status).toMatchObject({ kind: "status", branch: "codex/task" });
      expect(rawReads).toHaveBeenCalledTimes(1);
    });

    // The model-facing answer stays `authority-revoked`; the log names what ended the read (W-4: a
    // tool deadline was logged as a revoked authority).
    async function endedRead(
      executionBudget: { nowMs: () => number; deadlineAtMs: number } | undefined,
      lapse: boolean,
      abort = true,
    ): Promise<{ outcome: unknown; reason: unknown }> {
      const controller = new AbortController();
      // Like the catalog's own settlement: the guard answers false once the invocation has ended.
      let ended = false;
      vi.mocked(readGitRawChangesAtHead).mockImplementationOnce(() => {
        ended = true;
        if (lapse) live = false;
        if (abort) controller.abort();
        return Promise.reject(new Error("read cancelled"));
      });
      events.length = 0;
      const outcome = await statusService().execute(
        statusRequest,
        { check: () => !ended, ...(executionBudget === undefined ? {} : { executionBudget }) },
        controller.signal,
      );
      const line = events.find(
        (event) => event.op === "git.runtime-action" && event.extra?.phase === "status",
      );
      return { outcome, reason: line?.extra?.reason };
    }

    it.each([
      [
        "the tool's own deadline",
        { nowMs: (): number => 2_000, deadlineAtMs: 2_000 },
        false,
        "deadline-exceeded",
      ],
      ["a cancellation while the run's authority holds", undefined, false, "signal-aborted"],
      ["a lapsed authority", undefined, true, "authority-revoked"],
    ] as const)("logs %s as %s", async (_name, budget, lapse, reason): Promise<void> => {
      const ended = await endedRead(budget, lapse);
      expect(ended.outcome).toEqual({ kind: "refused", reason: "authority-revoked" });
      expect(ended.reason).toBe(reason);
    });

    // A passed deadline is tested before the signal: the guard turns false at settlement even when
    // no signal was aborted under the read.
    it("logs a passed deadline as deadline-exceeded although no signal was aborted", async () => {
      const ended = await endedRead(
        { nowMs: (): number => 2_000, deadlineAtMs: 2_000 },
        false,
        false,
      );
      expect(ended.outcome).toEqual({ kind: "refused", reason: "authority-revoked" });
      expect(ended.reason).toBe("deadline-exceeded");
    });
  });
  it("names the paths that keep an unclean candidate from commit proof and logs only their counts", async () => {
    writeFileSync(join(root, "code.js"), "export const value = 3;\n");
    writeFileSync(join(root, "package-lock.json"), "{}\n");
    expect(await service.beginVerification()).toEqual({
      kind: "refused",
      reason: "candidate-not-staged",
      blocking: {
        unstagedCount: 1,
        untrackedCount: 1,
        unstaged: ["code.js"],
        untracked: ["package-lock.json"],
      },
    });
    const event = events.find((candidate) => candidate.extra?.phase === "verification-unavailable");
    expect(event).toMatchObject({
      op: "git.verified-commit",
      correlationId: "verified-commit-test",
      extra: {
        phase: "verification-unavailable",
        reason: "candidate-not-staged",
        unstagedCount: 1,
        untrackedCount: 1,
      },
    });
    expect(JSON.stringify(events)).not.toContain("code.js");
    expect(JSON.stringify(events)).not.toContain("package-lock.json");
  });
  it("invalidates verification when staged content changes after a green command", async () => {
    const id = await verifiedProposal();
    const approval = await claim(id);
    writeFileSync(join(root, "code.js"), "export const value = 3;\n");
    git(["add", "code.js"]);
    expect((await service.execute(id, approval))?.status).toBe("drift");
    expect(git(["rev-list", "--count", "dev..HEAD"])).toBe("0");
  });
  it("keeps a commit proposal approvable for the whole human decision wait (W-6)", async () => {
    const id = await verifiedProposal();
    now += GOVERNED_TOOL_HUMAN_DECISION_WAIT_MS - 1;
    const approval = await claim(id);
    expect((await service.execute(id, approval))?.status).toBe("succeeded");
  });
  it.each([6, 59])(
    "admits a commit on a proof recorded %i minutes earlier for unchanged facts (V-2)",
    async (minutes) => {
      const ticket = ticketOf(await service.beginVerification());
      if (ticket === undefined) throw new Error("verification ticket unavailable");
      expect(await service.completeVerification(ticket, report())).toBe(true);
      now += minutes * 60_000;
      expect(await service.propose("feat: slow model turn")).toMatchObject({
        status: "approval-required",
      });
    },
  );
  it("still refuses a changed staged tree after a proof, as candidate-drift with the proof age", async () => {
    const ticket = ticketOf(await service.beginVerification());
    if (ticket === undefined) throw new Error("verification ticket unavailable");
    expect(await service.completeVerification(ticket, report())).toBe(true);
    now += 6 * 60_000;
    writeFileSync(join(root, "code.js"), "export const value = 3;\n");
    git(["add", "code.js"]);
    expect(await service.propose("feat: changed after proof")).toMatchObject({
      status: "drift",
      reason: "candidate-drift",
    });
    const line = events.filter((event) => event.extra?.phase === "result").at(-1);
    expect(line?.extra).toMatchObject({ reason: "candidate-drift", proofAgeMs: 6 * 60_000 });
  });
  it("retires a proof only at the longest run the product allows, naming its age", async () => {
    const ticket = ticketOf(await service.beginVerification());
    if (ticket === undefined) throw new Error("verification ticket unavailable");
    expect(await service.completeVerification(ticket, report())).toBe(true);
    now += MAX_RUNTIME_MAX_DURATION_MINUTES * 60_000;
    expect(await service.propose("feat: after the run limit")).toMatchObject({
      status: "drift",
      reason: "verification-stale",
    });
    const line = events.filter((event) => event.extra?.phase === "result").at(-1);
    expect(line?.extra).toMatchObject({
      reason: "verification-stale",
      proofAgeMs: MAX_RUNTIME_MAX_DURATION_MINUTES * 60_000,
    });
  });
  it("rejects expiry, revocation, and restart replay without resurrecting a claim", async () => {
    const id = await verifiedProposal();
    const approval = await claim(id);
    now += GOVERNED_TOOL_HUMAN_DECISION_WAIT_MS;
    expect(await service.execute(id, approval)).toBeUndefined();
    service = createVerifiedCommitService(options);
    expect(await service.execute(id, approval)).toBeUndefined();
    live = false;
    expect(await service.propose("feat: revoked")).toBeUndefined();
    expect(git(["rev-list", "--count", "dev..HEAD"])).toBe("0");
  });
  // Lab T17 on OpenCode 2.4.1 (#4546): a signing failure reached the model as execution-uncertain,
  // so it retried the same commit until the run's deadline. Git refuses the commit before it moves
  // HEAD, so the result is a plain failure that names the cause the person has to fix.
  it("names a signing failure instead of an uncertain commit", async () => {
    const id = await verifiedProposal();
    const approval = await claim(id);
    const head = git(["rev-parse", "HEAD"]);
    git(["config", "user.signingkey", join(signingRoot, "missing-signing-key.pub")]);
    await expect(service.execute(id, approval)).resolves.toMatchObject({
      status: "failed",
      reason: "signing-failed",
    });
    expect(git(["rev-parse", "HEAD"])).toBe(head);
    expect(
      events.some(
        (event) =>
          event.extra?.phase === "result" &&
          event.extra.state === "failed" &&
          event.extra.reason === "signing-failed" &&
          event.extra.signing === "configured",
      ),
    ).toBe(true);
  });
  // #4491: a person who never set up commit signing gets the commit Git would make, and the log line
  // says which signing branch was taken without any configuration text.
  it("commits unsigned and records `not-configured` when commit.gpgsign is not set", async () => {
    const id = await verifiedProposal();
    const approval = await claim(id);
    git(["config", "--unset", "commit.gpgsign"]);
    await expect(service.execute(id, approval)).resolves.toMatchObject({
      status: "succeeded",
      reason: "completed",
    });
    expect(git(["log", "-1", "--format=%G?"])).toBe("N");
    expect(
      events.some(
        (event) =>
          event.extra?.phase === "result" &&
          event.extra.state === "succeeded" &&
          event.extra.signing === "not-configured",
      ),
    ).toBe(true);
  });
  // The trusted branch-protection verdict is read on the server at execution time. A branch that
  // requires signatures makes the commit sign even when commit.gpgsign is unset, so a signer that
  // cannot sign fails visibly instead of producing a commit GitHub would reject.
  function withProtection(
    reader: NonNullable<typeof options.execution>["branchProtectionReader"],
  ): void {
    service.invalidate();
    // A GitHub origin lets the trusted branch-protection verdict resolve a repository to ask about;
    // the repository identity the run was bound to follows it.
    git(["remote", "add", "origin", "https://github.com/example/keiko-signing.git"]);
    const bound = options.context;
    options = {
      ...options,
      context: (): ReturnType<typeof bound> => {
        const base = bound();
        if (base === undefined) return undefined;
        return {
          ...base,
          repositoryDigest: githubOriginDigest(githubComOrigin("example/keiko-signing")),
        };
      },
    };
    options = { ...options, execution: { ...options.execution, branchProtectionReader: reader } };
    service = createVerifiedCommitService(options);
  }
  const requiresSignatures = (): Promise<{
    readonly outcome: "protected";
    readonly protection: GitDeliveryBranchProtection;
  }> =>
    Promise.resolve({
      outcome: "protected",
      protection: {
        deletionAllowed: false,
        forcePushAllowed: false,
        linearHistoryRequired: false,
        signaturesRequired: true,
        requiredReviewCount: 0,
        requiredStatusCheckCount: 0,
      },
    });
  it("logs the closed class of an unreadable commit.gpgsign and still signs", async () => {
    git(["config", "commit.gpgsign", "maybe"]);
    const id = await verifiedProposal();
    await expect(service.execute(id, await claim(id))).resolves.toMatchObject({
      status: "succeeded",
    });
    expect(git(["log", "-1", "--format=%G?"])).toBe("G");
    const failed = events.filter((event) => event.op === "git.delivery.mutation.failed");
    expect(failed.at(-1)?.extra).toMatchObject({
      actionKind: "commit",
      phaseReached: "signing-read",
      signingReadFailure: "malformed",
    });
    expect(failed.at(-1)?.correlationId).toBeDefined();
    expect(
      events.some(
        (event) =>
          event.extra?.phase === "result" &&
          event.extra.signing === "unknown-fail-closed" &&
          event.extra.signingReadFailure === "malformed",
      ),
    ).toBe(true);
  });
  it("fails visibly when branch protection requires a signature the signer cannot make", async () => {
    git(["config", "--unset", "commit.gpgsign"]);
    git(["config", "user.signingkey", join(signingRoot, "missing-signing-key.pub")]);
    withProtection(requiresSignatures);
    const id = await verifiedProposal();
    const approval = await claim(id);
    const head = git(["rev-parse", "HEAD"]);
    await expect(service.execute(id, approval)).resolves.toMatchObject({
      status: "failed",
      reason: "signing-failed",
    });
    expect(git(["rev-parse", "HEAD"])).toBe(head);
    expect(
      events.some(
        (event) =>
          event.extra?.phase === "result" &&
          event.extra.reason === "signing-failed" &&
          event.extra.signing === "required-by-branch-protection",
      ),
    ).toBe(true);
  });
  it("commits unsigned and records that the branch-protection read was unavailable", async () => {
    git(["config", "--unset", "commit.gpgsign"]);
    withProtection(() => Promise.resolve({ outcome: "unavailable" }));
    const id = await verifiedProposal();
    await expect(service.execute(id, await claim(id))).resolves.toMatchObject({
      status: "succeeded",
    });
    expect(git(["log", "-1", "--format=%G?"])).toBe("N");
    expect(
      events.some(
        (event) =>
          event.extra?.phase === "result" &&
          event.extra.signing === "not-configured-protection-unavailable",
      ),
    ).toBe(true);
  });
  it("signs an unset commit.gpgsign when branch protection requires signatures", async () => {
    git(["config", "--unset", "commit.gpgsign"]);
    withProtection(requiresSignatures);
    const id = await verifiedProposal();
    await expect(service.execute(id, await claim(id))).resolves.toMatchObject({
      status: "succeeded",
    });
    expect(git(["log", "-1", "--format=%G?"])).toBe("G");
  });
  it("commits unsigned when branch protection does not require signatures", async () => {
    git(["config", "--unset", "commit.gpgsign"]);
    withProtection(() => Promise.resolve({ outcome: "unprotected" }));
    const id = await verifiedProposal();
    await expect(service.execute(id, await claim(id))).resolves.toMatchObject({
      status: "succeeded",
    });
    expect(git(["log", "-1", "--format=%G?"])).toBe("N");
  });
  // Windows lab (1.5.10): every Git process costs 70 to 130 ms there, so a tool step is as slow as
  // the processes it starts. The shim is a real `git` on PATH that records each start, so these pins
  // count the processes of the production entry points (RuntimeGitService, the commit service)
  // instead of restating how many reads the code is supposed to make.
  describe.skipIf(process.platform === "win32")("Git processes of one governed action", () => {
    // The most processes each action may start, measured on the code that makes one read of the
    // repository per proposal, one scope (and one promisor probe) per operation, one `git remote`
    // for the signing decision and one `rev-parse` for the branch lookup. The memoized `git version`
    // the lazy-fetch guard needs (git-worktree-snapshot-node) is paid once per process, so it is
    // probed before counting and belongs to no action's budget. Before that code the same actions
    // started 12, 43, 58, 42, 26, 70, 83 and 34.
    const spawnBudget = {
      status: 12,
      stagePropose: 17,
      // 41 plus the two reads that record which index entries the staging wrote (one before, one
      // after), which the undo of the turn needs to leave a person's own staging alone (U-34b).
      stageExecute: 43,
      unstagePropose: 17,
      commitPrepare: 25,
      commitExecute: 52,
      commitExecuteSigningUnset: 55,
      branch: 25,
      branchExists: 13,
      // What thirty paths may start beyond what two paths start (batches, never one per path).
      perPathGrowth: 2,
    };
    let shimDir: string;
    let spawnLog: string;
    let previousPath: string | undefined;

    beforeEach(async () => {
      const realGit = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
      shimDir = realpathSync(mkdtempSync(join(tmpdir(), "keiko-git-shim-")));
      spawnLog = join(shimDir, "spawns.log");
      writeFileSync(spawnLog, "");
      writeFileSync(
        join(shimDir, "git"),
        `#!/bin/sh\n{ printf '%s' "$*" | tr '\\n' ' ' | cut -c1-110; echo; } >> '${spawnLog}'\nexec '${realGit}' "$@"\n`,
        { mode: 0o755 },
      );
      previousPath = process.env.PATH;
      process.env.PATH = `${shimDir}:${previousPath ?? ""}`;
      const execution = {
        ...options.execution,
        processEnv: { PATH: process.env.PATH, HOME: root },
      };
      fixtureGitEnvironment.value = execution.processEnv;
      options = { ...options, execution };
      service = createVerifiedCommitService(options);
      await warmGitVersionMemo();
    });
    afterEach(() => {
      process.env.PATH = previousPath;
      rmSync(shimDir, { recursive: true, force: true });
    });

    // A tracked file whose mtime is not older than the index is "racy": Git cannot trust its stat,
    // so the read checks its content and pays the lazy `core.fileMode` read. A fast runner writes
    // the fixture and the index in the same tick, so settle that first: every host then counts the
    // processes of the same, clean state.
    // Each settle takes its own whole second in the past: Git may compare stat times in whole
    // seconds, so two settles within one second would leave the index holding the earlier one.
    let settledSecond = 0;
    function settleIndexStat(): void {
      settledSecond += 1;
      const past = new Date(Date.UTC(2020, 0, 1) + settledSecond * 1000);
      for (const path of git(["ls-files", "-z"]).split("\0").filter(Boolean)) {
        const file = join(root, path);
        if (existsSync(file)) lutimesSync(file, past, past);
      }
      git(["update-index", "-q", "--really-refresh"]);
    }

    // The installed Git's version is probed once per process and memoized (the lazy-fetch guard), so
    // the action that happens to run first would pay it. Each test probes it first, on the fixture's
    // own checkout: each pin then counts its own action's processes, whichever test runs first or
    // alone.
    async function warmGitVersionMemo(): Promise<void> {
      // A refused or failed warm-up is named here, not as a budget miss of the counted action.
      await expect(
        runtimeService("supervised-coding").execute(
          { action: "git", actionId: "warm", idempotencyKey: "warm", operation: "status" },
          guard,
        ),
      ).resolves.toMatchObject({ kind: "status" });
    }

    // The arguments of every process the action started, so a failing budget names what ran.
    async function counted<T>(
      run: () => Promise<T>,
    ): Promise<{ value: T; spawned: number; started: string }> {
      settleIndexStat();
      writeFileSync(spawnLog, "");
      const value = await run();
      const lines = readFileSync(spawnLog, "utf8").split("\n").filter(Boolean);
      return { value, spawned: lines.length, started: lines.join("\n") };
    }
    function runtimeService(mode: "supervised-coding" | "autonomous-delivery"): RuntimeGitService {
      return new RuntimeGitService({
        ...options,
        mode: () => mode,
        invalidateVerification: (): void => {
          service.invalidate();
        },
      });
    }
    const guard = { check: (): boolean => true };
    function request(
      operation: "stage" | "unstage",
      phase: "propose" | "execute",
      rest: { readonly paths: readonly string[] } | { readonly proposalId: string },
    ): Parameters<RuntimeGitService["execute"]>[0] {
      return {
        action: "git",
        actionId: `${operation}-${phase}`,
        idempotencyKey: `${operation}-${phase}`,
        operation,
        phase,
        ...rest,
      } as Parameters<RuntimeGitService["execute"]>[0];
    }

    it("starts as few processes for a status as its one raw read needs", async () => {
      const { value, spawned, started } = await counted(() =>
        runtimeService("supervised-coding").execute(
          { action: "git", actionId: "s", idempotencyKey: "s", operation: "status" },
          guard,
        ),
      );
      expect(value).toMatchObject({ kind: "status", branch: "codex/task" });
      expect(spawned, started).toBeLessThanOrEqual(spawnBudget.status);
    });

    it("reads the repository once for a stage proposal and re-reads it for the redemption", async () => {
      writeFileSync(join(root, "other.js"), "export const other = 3;\n");
      const runtime = runtimeService("supervised-coding");
      const proposed = await counted(() =>
        runtime.execute(request("stage", "propose", { paths: ["other.js"] }), guard),
      );
      expect(proposed.value).toMatchObject({ kind: "stage", status: "ready" });
      expect(proposed.spawned, proposed.started).toBeLessThanOrEqual(spawnBudget.stagePropose);
      if (proposed.value.kind !== "stage") throw new Error("stage proposal unavailable");
      const { proposalId } = proposed.value;
      const redeemed = await counted(() =>
        runtime.execute(request("stage", "execute", { proposalId }), guard),
      );
      expect(redeemed.value).toMatchObject({ kind: "stage", status: "succeeded" });
      expect(git(["show", ":other.js"])).toBe("export const other = 3;");
      expect(redeemed.spawned, redeemed.started).toBeLessThanOrEqual(spawnBudget.stageExecute);
    });

    it("reads the repository once for an unstage proposal", async () => {
      const { value, spawned, started } = await counted(() =>
        runtimeService("supervised-coding").execute(
          request("unstage", "propose", { paths: ["code.js"] }),
          guard,
        ),
      );
      expect(value).toMatchObject({ kind: "unstage", status: "ready" });
      expect(spawned, started).toBeLessThanOrEqual(spawnBudget.unstagePropose);
    });

    // PERF-GIT-1 (macOS lab): a stage proposal of 302 files took fifteen seconds because the review
    // and the admission started processes for every path. The count must not grow with the paths.
    it("starts no more processes for thirty modified files than for two", async () => {
      const names = Array.from({ length: 32 }, (_, at) => `bulk/f${String(at)}.js`);
      mkdirSync(join(root, "bulk"));
      for (const name of names) writeFileSync(join(root, name), `export const a = 1;\n`);
      git(["add", "--", "bulk"]);
      git(["commit", "-qm", "bulk", "--no-gpg-sign"]);
      for (const [at, name] of names.entries())
        writeFileSync(join(root, name), `export const a = 1;\nexport const b = ${String(at)};\n`);
      const runtime = runtimeService("supervised-coding");
      const stage = async (
        paths: readonly string[],
      ): Promise<{ readonly propose: number; readonly execute: number }> => {
        const proposed = await counted(() =>
          runtime.execute(request("stage", "propose", { paths }), guard),
        );
        if (proposed.value.kind !== "stage") throw new Error("stage proposal unavailable");
        expect(proposed.value).toMatchObject({ status: "ready", pathCount: paths.length });
        const { proposalId } = proposed.value;
        const redeemed = await counted(() =>
          runtime.execute(request("stage", "execute", { proposalId }), guard),
        );
        expect(redeemed.value).toMatchObject({ status: "succeeded" });
        return { propose: proposed.spawned, execute: redeemed.spawned };
      };
      const two = await stage(names.slice(0, 2));
      const thirty = await stage(names.slice(2));
      expect(git(["diff", "--name-only"])).toBe("");
      expect(thirty.propose - two.propose).toBeLessThanOrEqual(spawnBudget.perPathGrowth);
      expect(thirty.execute - two.execute).toBeLessThanOrEqual(spawnBudget.perPathGrowth);
    });

    it.each(["repositoryDigest", "headRef", "baseRef"] as const)(
      "retires a stage review when %s changes with identical bytes",
      async (field) => {
        let active = context();
        const runtime = new RuntimeGitService({
          ...options,
          context: (): VerifiedCommitRunContext => active,
          mode: (): "governed-assist" => "governed-assist",
          invalidateVerification: (): void => {
            service.invalidate();
          },
        });
        writeFileSync(join(root, "drift.js"), "before\n");
        const proposed = await runtime.execute(
          request("stage", "propose", { paths: ["drift.js"] }),
          guard,
        );
        if (proposed.kind !== "stage") throw new Error("stage proposal unavailable");
        const { proposalId } = proposed;
        expect(runtime.review(proposalId)).toBeDefined();
        active = {
          ...active,
          [field]: field === "repositoryDigest" ? "f".repeat(64) : "other-branch",
        };
        expect(runtime.issueApproval(proposalId)).toBeUndefined();
        expect(git(["ls-files", "--", "drift.js"])).toBe("");
      },
    );

    it("still refuses a redemption whose staged tree moved after the proposal", async () => {
      writeFileSync(join(root, "other.js"), "export const other = 3;\n");
      const runtime = runtimeService("supervised-coding");
      const proposed = await runtime.execute(
        request("stage", "propose", { paths: ["other.js"] }),
        guard,
      );
      if (proposed.kind !== "stage") throw new Error("stage proposal unavailable");
      writeFileSync(join(root, "code.js"), "export const value = 3;\n");
      git(["add", "code.js"]);
      await expect(
        runtime.execute(request("stage", "execute", { proposalId: proposed.proposalId }), guard),
      ).resolves.toMatchObject({ kind: "stage", status: "drift", reason: "candidate-drift" });
      expect(git(["ls-files", "--", "other.js"])).toBe("");
    });

    it("still refuses a redemption whose candidate bytes changed after the proposal", async () => {
      writeFileSync(join(root, "other.js"), "export const other = 3;\n");
      const runtime = runtimeService("supervised-coding");
      const proposed = await runtime.execute(
        request("stage", "propose", { paths: ["other.js"] }),
        guard,
      );
      if (proposed.kind !== "stage") throw new Error("stage proposal unavailable");
      writeFileSync(join(root, "other.js"), "export const other = 4;\n");
      await expect(
        runtime.execute(request("stage", "execute", { proposalId: proposed.proposalId }), guard),
      ).resolves.toMatchObject({ kind: "stage", status: "drift", reason: "candidate-drift" });
    });

    it("prepares a commit from the facts of its two bracketing reads", async () => {
      const ticket = ticketOf(await service.beginVerification());
      if (ticket === undefined) throw new Error("verification ticket unavailable");
      expect(await service.completeVerification(ticket, report())).toBe(true);
      const { value, spawned, started } = await counted(() =>
        service.propose("feat: counted commit"),
      );
      expect(value).toMatchObject({ status: "approval-required" });
      expect(spawned, started).toBeLessThanOrEqual(spawnBudget.commitPrepare);
    });

    it("executes a commit in the processes its governed steps need", async () => {
      const id = await verifiedProposal();
      const approval = await claim(id);
      const { value, spawned, started } = await counted(() => service.execute(id, approval));
      expect(value).toMatchObject({ status: "succeeded" });
      expect(spawned, started).toBeLessThanOrEqual(spawnBudget.commitExecute);
    });

    it("decides the signature requirement from the branch and the remote list alone", async () => {
      git(["config", "--unset", "commit.gpgsign"]);
      withProtection(requiresSignatures);
      const id = await verifiedProposal();
      const approval = await claim(id);
      const { value, spawned, started } = await counted(() => service.execute(id, approval));
      expect(value).toMatchObject({ status: "succeeded" });
      expect(git(["log", "-1", "--format=%G?"])).toBe("G");
      expect(spawned, started).toBeLessThanOrEqual(spawnBudget.commitExecuteSigningUnset);
    });

    function branchingService(): { readonly service: RuntimeGitService; adopted: () => boolean } {
      git(["checkout", "-qf", "dev"]);
      const base = { ...context(), baseRef: "dev", headRef: "dev" };
      let adopted = false;
      const branching = new RuntimeGitService({
        ...options,
        context: (): VerifiedCommitRunContext => base,
        mode: (): "autonomous-delivery" => "autonomous-delivery",
        invalidateVerification: (): void => undefined,
        taskBranch: {
          admit: (): "admitted" => "admitted",
          adopt: (): boolean => {
            adopted = true;
            return true;
          },
        },
      });
      return { service: branching, adopted: () => adopted };
    }
    const branchRequest = {
      action: "git",
      actionId: "b",
      idempotencyKey: "b",
      operation: "branch",
      branchName: "keiko/counted",
    } as const;

    it("creates a task branch from the base branch in the processes the step needs", async () => {
      const { service: branching, adopted } = branchingService();
      const { value, spawned, started } = await counted(() =>
        branching.execute(branchRequest, guard),
      );
      expect(value).toMatchObject({ kind: "branch", status: "succeeded" });
      expect(adopted()).toBe(true);
      expect(git(["rev-parse", "--abbrev-ref", "HEAD"])).toBe("keiko/counted");
      expect(spawned, started).toBeLessThanOrEqual(spawnBudget.branch);
    });

    it("answers whether a task branch exists with one reference lookup, not a worktree snapshot", async () => {
      const elsewhere = git(["commit-tree", "--no-gpg-sign", "-p", "dev", "-m", "x", "dev^{tree}"]);
      git(["branch", "keiko/counted", elsewhere]);
      const { service: branching, adopted } = branchingService();
      const { value, spawned, started } = await counted(() =>
        branching.execute(branchRequest, guard),
      );
      expect(value).toMatchObject({ kind: "branch", status: "blocked", reason: "branch-exists" });
      expect(adopted()).toBe(false);
      expect(started).toContain(
        "rev-parse --verify --quiet --end-of-options refs/heads/keiko/counted",
      );
      expect(spawned, started).toBeLessThanOrEqual(spawnBudget.branchExists);
    });

    it("still switches to a branch that already stands on the run's commit", async () => {
      const { service: branching, adopted } = branchingService();
      git(["branch", "keiko/counted", "dev"]);
      await expect(branching.execute(branchRequest, guard)).resolves.toMatchObject({
        kind: "branch",
        status: "succeeded",
      });
      expect(adopted()).toBe(true);
      expect(git(["rev-parse", "--abbrev-ref", "HEAD"])).toBe("keiko/counted");
    });

    it("refuses an unstage redemption whose staged tree moved after the proposal", async () => {
      const runtime = runtimeService("supervised-coding");
      const proposed = await runtime.execute(
        request("unstage", "propose", { paths: ["code.js"] }),
        guard,
      );
      if (proposed.kind !== "unstage") throw new Error("unstage proposal unavailable");
      writeFileSync(join(root, "extra.js"), "export const extra = 1;\n");
      git(["add", "extra.js"]);
      await expect(
        runtime.execute(request("unstage", "execute", { proposalId: proposed.proposalId }), guard),
      ).resolves.toMatchObject({ kind: "unstage", status: "drift", reason: "candidate-drift" });
      expect(git(["diff", "--cached", "--name-only"])).toContain("code.js");
    });

    it("refuses a stage redemption whose head moved after the proposal", async () => {
      writeFileSync(join(root, "other.js"), "export const other = 3;\n");
      const runtime = runtimeService("supervised-coding");
      const proposed = await runtime.execute(
        request("stage", "propose", { paths: ["other.js"] }),
        guard,
      );
      if (proposed.kind !== "stage") throw new Error("stage proposal unavailable");
      git(["commit", "-qm", "moved", "--no-gpg-sign"]);
      await expect(
        runtime.execute(request("stage", "execute", { proposalId: proposed.proposalId }), guard),
      ).resolves.toMatchObject({ kind: "stage", status: "drift", reason: "candidate-drift" });
      expect(git(["ls-files", "--", "other.js"])).toBe("");
    });
  });

  it("reconciles an interrupted receipt from live commit objects without replaying its approval", async () => {
    const id = await verifiedProposal();
    const approval = await claim(id);
    const completed = await service.execute(id, approval);
    if (completed === undefined) throw new Error("receipt unavailable");
    const { headSha, committedTreeDigest, ...binding } = completed;
    expect(headSha).toBe(git(["rev-parse", "HEAD"]));
    expect(committedTreeDigest).toBe(completed.stagedTreeDigest);
    options.snapshots.recordVerifiedCommit({
      ...binding,
      status: "recovery-required",
      reason: "execution-uncertain",
    });
    service = createVerifiedCommitService(options);
    expect(await service.execute(id, approval)).toBeUndefined();
    expect((await service.reconcile())?.headSha).toBe(git(["rev-parse", "HEAD"]));
    expect(git(["rev-list", "--count", "dev..HEAD"])).toBe("1");
    expect(
      events.some(
        (event) => event.extra?.phase === "reconcile" && event.extra.state === "succeeded",
      ),
    ).toBe(true);
  });
  it("keeps recovery uncertain when the live commit message does not match the approved object", async () => {
    const id = await verifiedProposal();
    const proposed = options.snapshots.get("run-1")?.verifiedCommitResult;
    if (proposed === undefined) throw new Error("receipt unavailable");
    options.snapshots.recordVerifiedCommit({
      ...proposed,
      status: "recovery-required",
      reason: "execution-uncertain",
    });
    git(["commit", "-qm", "feat: another commit"]);
    service = createVerifiedCommitService(options);
    expect((await service.reconcile())?.status).toBe("recovery-required");
    expect(service.issueApproval(id)).toBeUndefined();
  });
  it.each(["governed-assist", "supervised-coding", "autonomous-delivery"] as const)(
    "routes actual verification, review, approval and commit through the runtime facade in %s",
    async (mode) => {
      service = createVerifiedCommitService({
        ...options,
        policyAllowsWithoutApproval: (): boolean => mode === "autonomous-delivery",
      });
      const permission = commitPermissionEvent();
      const {
        facade,
        bridge,
        events: runtimeEvents,
        verification,
      } = commitFacadeFixture({
        service,
        root,
        mode,
        live: () => live,
        report,
        onRuntimeEvent: permission.onRuntimeEvent,
      });
      const invoke = (body: unknown): ReturnType<typeof facade.execute> =>
        facade.execute({ capability: "server-capability", body: JSON.stringify(body) });
      expect((await invoke(verification)).status).toBe("completed");
      const pendingProposal = invoke({
        action: "delivery",
        intent: "commit",
        phase: "propose",
        actionId: "propose-1",
        idempotencyKey: "propose-1",
        message: "feat: reviewed runtime commit",
      });
      if (mode !== "autonomous-delivery") {
        const pendingId = await Promise.race([
          permission.request,
          pendingProposal.then(() => {
            throw new Error("commit permission missing");
          }),
        ]);
        expect(bridge.issueCommit?.("run-1", pendingId)).toBeDefined();
        expect(bridge.issueCommit?.("run-1", pendingId)).toBeUndefined();
      }
      const proposed = await pendingProposal;
      expect(proposed.status).toBe("completed");
      if (!("verifiedCommit" in proposed))
        throw new Error("receipt missing from runtime observation");
      const id = proposed.verifiedCommit.proposalId;
      expect(proposed.verifiedCommit.status).toBe("approval-required");
      expect(service.review(id)?.review.verifiedCommit?.message).toBe(
        "feat: reviewed runtime commit",
      );
      expect(
        runtimeEvents.some(
          (event) =>
            event.kind === "permission-requested" && event.permissionRequest?.requestId === id,
        ),
      ).toBe(mode !== "autonomous-delivery");
      const execute = {
        action: "delivery",
        intent: "commit",
        phase: "execute",
        proposalId: id,
        actionId: "commit-1",
        idempotencyKey: "commit-1",
      };
      if (mode !== "autonomous-delivery") {
        // The operator decision above released the pending proposal response but has not executed
        // the effect. Its exact one-use approval is consumed only by this execute call.
        expect(bridge.issueCommit?.("other-run", id)).toBeUndefined();
      } else {
        expect(service.matchesApproval(id)).toBe(false);
      }
      const result = await invoke(execute);
      expect(result).toMatchObject({
        status: "completed",
        verifiedCommit: { status: "succeeded", headSha: git(["rev-parse", "HEAD"]) },
      });
      expect(
        (await invoke({ ...execute, actionId: "commit-3", idempotencyKey: "commit-3" })).status,
      ).toBe(mode === "autonomous-delivery" ? "failed" : "denied");
      expect(git(["rev-list", "--count", "dev..HEAD"])).toBe("1");
    },
  );
  it.each(["commit", "stage"] as const)(
    "cannot execute a withdrawn %s proposal through its separate Git call",
    async (intent) => {
      const gitService = new RuntimeGitService({
        ...options,
        mode: (): "governed-assist" => "governed-assist",
        invalidateVerification: (): void => {
          service.invalidate();
        },
      });
      const controller = new AbortController();
      const before = git(["rev-parse", "HEAD"]);
      if (intent === "stage") writeFileSync(join(root, "further.txt"), "more\n");
      const initialIndex = git(["write-tree"]);
      let offer = (_id: string): void => {
        throw new Error("Missing Git review listener");
      };
      const offered = new Promise<string>((resolve) => {
        offer = resolve;
      });
      const { bridge, facade, verification } = commitFacadeFixture({
        service,
        gitService,
        root,
        mode: "governed-assist",
        live: () => live,
        report,
        onRuntimeEvent: (event) => {
          if (event.permissionRequest) offer(event.permissionRequest.requestId);
        },
      });
      if (intent === "commit")
        expect(
          (
            await facade.execute({
              capability: "server-capability",
              body: JSON.stringify(verification),
            })
          ).status,
        ).toBe("completed");
      const action =
        intent === "commit" ? { action: "delivery", intent } : { action: "git", operation: intent };
      const request =
        intent === "commit" ? { message: "feat: cancelled review" } : { paths: ["further.txt"] };
      const pending = facade.execute({
        capability: "server-capability",
        signal: controller.signal,
        body: JSON.stringify({
          ...action,
          ...request,
          phase: "propose",
          actionId: "cancel-ask",
          idempotencyKey: "cancel-ask",
        }),
      });
      const proposalId = await Promise.race([
        offered,
        pending.then((): never => {
          throw new Error("Missing Git review");
        }),
      ]);
      controller.abort();
      expect((await pending).status).toBe("cancelled");
      const issued =
        intent === "commit"
          ? bridge.issueCommit?.("run-1", proposalId)
          : bridge.issueStage?.("run-1", proposalId);
      const late = await facade.execute({
        capability: "server-capability",
        body: JSON.stringify({
          ...action,
          phase: "execute",
          proposalId,
          actionId: "late-execute",
          idempotencyKey: "late-execute",
        }),
      });
      expect(git(["rev-parse", "HEAD"])).toBe(before);
      expect(git(["write-tree"])).toBe(initialIndex);
      expect(late.status).toBe("denied");
      expect(issued).toBeUndefined();
    },
  );

  it("does not turn a forged client proof into the server-held approved binding", async () => {
    const id = await verifiedProposal();
    service.issueApproval(id);
    expect(service.matchesApproval(id)).toBe(true);
    expect(
      service.matchesApproval(id, {
        schemaVersion: "1",
        approvalId: "forged",
        approvalToken: "0".repeat(64),
      }),
    ).toBe(false);
    const lease = service.consumeApproval(id);
    if (lease === undefined) throw new Error("execution lease unavailable");
    expect(await service.executeApproved(id, { ...lease })).toBeUndefined();
    expect((await service.executeApproved(id, lease))?.status).toBe("succeeded");
    expect(await service.executeApproved(id, lease)).toBeUndefined();
  });
  it("retains the kernel's closed policy block reason without committing", async () => {
    service = createVerifiedCommitService({
      ...options,
      execution: {
        ...options.execution,
        policyPacks: {
          repoPack: {
            schemaVersion: "1",
            repoId: "policy-1",
            rules: [],
            defaultRule: { decision: "blocked" },
          },
        },
      },
    });
    const id = await verifiedProposal();
    const result = await service.execute(id, await claim(id));
    expect(result).toMatchObject({
      status: "blocked",
      reason: "policy-block",
      blockReason: "policy-pack-blocked",
    });
    expect(isVerifiedCommitResult(result)).toBe(true);
    expect(git(["rev-list", "--count", "dev..HEAD"])).toBe("0");
  });
  it("cancels a consumed action lease before the mutation effect without restoring the approval", async () => {
    const id = await verifiedProposal();
    service.issueApproval(id);
    const lease = service.consumeApproval(id);
    if (lease === undefined) throw new Error("lease unavailable");
    await expect(service.executeApproved(id, lease, { check: () => false })).resolves.toMatchObject(
      { status: "blocked", reason: "authority-denied" },
    );
    expect(service.matchesApproval(id)).toBe(false);
    expect(git(["rev-list", "--count", "dev..HEAD"])).toBe("0");
  });
  it("rejects issue-closing message injection even after verification", async () => {
    await verifiedProposal();
    expect((await service.propose("feat: change\n\nCloses #123"))?.reason).toBe("issue-directive");
  });
  it("carries closed violation codes on a message-policy block instead of only a boolean (#3390)", async () => {
    service = createVerifiedCommitService({
      ...options,
      messageAllowed: (message): Promise<GitCommitMessageValidation> =>
        Promise.resolve(
          message.startsWith("feat:")
            ? { ok: true }
            : { ok: false, violations: ["missing-conventional-prefix", "subject-too-long"] },
        ),
    });
    await verifiedProposal();
    const result = await service.propose("rejected commit message without a prefix");
    expect(result).toMatchObject({
      status: "blocked",
      reason: "message-policy",
      violations: ["missing-conventional-prefix", "subject-too-long"],
    });
    expect(isVerifiedCommitResult(result)).toBe(true);
    const logged = events.find((event) => event.extra?.reason === "message-policy");
    expect(logged).toMatchObject({
      op: "git.verified-commit",
      extra: {
        phase: "result",
        reason: "message-policy",
        violations: ["missing-conventional-prefix", "subject-too-long"],
        violationCount: 2,
      },
    });
  });
  it("still blocks on a message-policy violation when messageAllowed returns only a boolean", async () => {
    await verifiedProposal();
    const result = await service.propose("rejected");
    expect(result).toMatchObject({ status: "blocked", reason: "message-policy" });
    expect(result?.violations).toBeUndefined();
    expect(isVerifiedCommitResult(result)).toBe(true);
  });
});

describe("productive runtime status/diff/stage lane", () => {
  // G-5 fault injection: a read that fails names its closed reason on the stage-propose line.
  it("names the closed read failure on a stage-propose line when a blob cannot be read", async () => {
    const blob = git(["rev-parse", ":code.js"]);
    const objectFile = join(root, ".git", "objects", blob.slice(0, 2), blob.slice(2));
    chmodSync(objectFile, 0o644);
    rmSync(objectFile);
    writeFileSync(join(root, "code.js"), "export const value = 9;\n");
    const gitService = new RuntimeGitService({
      ...options,
      mode: (): "supervised-coding" => "supervised-coding",
      invalidateVerification: (): void => {
        service.invalidate();
      },
    });
    await gitService.execute(
      {
        action: "git",
        actionId: "unreadable",
        idempotencyKey: "unreadable",
        operation: "stage",
        phase: "propose",
        paths: ["code.js"],
      },
      { check: () => true },
    );
    const failed = events.find(
      (event) => event.op === "git.runtime-action" && event.extra?.state === "failed",
    );
    expect(failed).toMatchObject({
      correlationId: "verified-commit-test",
      extra: { phase: "stage-propose", state: "failed", readFailure: "exit-nonzero" },
    });
    expectActivityLogProof(
      "git.runtime-action.emitted-line",
      formatActivityLogProofLine(failed ?? {}),
    );
  });
  it("stages remaining edits when the selected set also contains already-staged files", async () => {
    const stagedBlob = git(["rev-parse", ":code.js"]);
    writeFileSync(join(root, "other.js"), "export const other = 3;\n");
    const gitService = new RuntimeGitService({
      ...options,
      mode: (): "supervised-coding" => "supervised-coding",
      invalidateVerification: (): void => {
        service.invalidate();
      },
    });
    const proposed = await gitService.execute(
      {
        action: "git",
        actionId: "mixed",
        idempotencyKey: "mixed",
        operation: "stage",
        phase: "propose",
        paths: ["code.js", "other.js"],
      },
      { check: () => true },
    );
    expect(proposed).toMatchObject({ kind: "stage", status: "ready", pathCount: 2 });
    if (proposed.kind !== "stage") throw new Error("stage proposal unavailable");
    expect(gitService.review(proposed.proposalId)?.review.paths).toEqual(["code.js", "other.js"]);
    expect(
      await gitService.execute(
        {
          action: "git",
          actionId: "mixed-execute",
          idempotencyKey: "mixed-execute",
          operation: "stage",
          phase: "execute",
          proposalId: proposed.proposalId,
        },
        { check: () => true },
      ),
    ).toMatchObject({ status: "succeeded" });
    expect(git(["rev-parse", ":code.js"])).toBe(stagedBlob);
    expect(git(["show", ":other.js"])).toBe("export const other = 3;");
    expect(events).toContainEqual(
      expect.objectContaining({
        op: "git.runtime-action",
        correlationId: "verified-commit-test",
        extra: expect.objectContaining({
          phase: "stage-propose",
          state: "ready",
          pathCount: 2,
        }) as unknown,
      }),
    );
    const runtimeAction = events.find(
      (event) => event.op === "git.runtime-action" && event.extra?.phase === "stage-propose",
    );
    const persisted = expectActivityLogProof(
      "git.runtime-action.emitted-line",
      formatActivityLogProofLine(runtimeAction ?? {}),
    );
    expect(persisted).toMatchObject({ phase: "stage-propose", state: "ready", pathCount: 2 });
  });

  // #3902 AC2 (PR #4064 review 4372101954): an unstage proposal carries the head, base and staged tree
  // it reviewed to the index effect. A change that lands after the service's own check, while the
  // effect runs, is never accepted as the effect's new snapshot: in every mode, after an approval.
  it.each(["governed-assist", "supervised-coding", "autonomous-delivery"] as const)(
    "binds the unstage effect to the reviewed head, base and staged tree in %s",
    async (mode) => {
      // The clock is read again inside the governed mutation, after the service's own drift check
      // and before the index effect; the head moves exactly there, as in the review's scheduling hook.
      let index: string | undefined;
      const gitService = new RuntimeGitService({
        ...options,
        execution: {
          ...options.execution,
          now: (): number => {
            if (index === undefined && new Error().stack?.includes("runGitMutation") === true) {
              const moved = git([
                "commit-tree",
                "--no-gpg-sign",
                "-p",
                "HEAD",
                "-m",
                "x",
                "HEAD^{tree}",
              ]);
              git(["update-ref", "refs/heads/codex/task", moved]);
              index = git(["ls-files", "--stage"]);
            }
            return now;
          },
        },
        mode: (): typeof mode => mode,
        invalidateVerification: (): void => {
          service.invalidate();
        },
      });
      const request = {
        action: "git",
        idempotencyKey: `unstage-${mode}`,
        operation: "unstage",
        paths: ["code.js"],
      } as const;
      const proposed = await gitService.execute(
        { ...request, actionId: "unstage-propose", phase: "propose" },
        { check: () => true },
      );
      if (proposed.kind !== "unstage") throw new Error("unstage proposal unavailable");
      const proposal = gitService.review(proposed.proposalId);
      expect(proposal?.command).toMatchObject({
        kind: "unstage",
        pathspecs: ["code.js"],
        verified: {
          head: { kind: "born", sha: proposal?.binding.headSha },
          base: { kind: "born", sha: proposal?.binding.baseSha },
          stagedTreeDigest: proposal?.binding.stagedTreeDigest,
          branchName: "codex/task",
          baseRef: "dev",
        },
      });
      if (mode === "governed-assist")
        expect(gitService.issueApproval(proposed.proposalId)).toBeDefined();
      const lease =
        mode === "governed-assist" ? gitService.consumeApproval(proposed.proposalId) : undefined;
      const result = await gitService.execute(
        {
          ...request,
          actionId: "unstage-execute",
          phase: "execute",
          proposalId: proposed.proposalId,
        },
        {
          check: (): boolean => true,
          ...(lease === undefined ? {} : { stageApproval: lease }),
        },
      );
      expect(index).toBeDefined();
      // Never a success: the effect refused, and the governed mutation reports the moved head.
      expect(result).toMatchObject({ kind: "unstage" });
      expect(["failed", "recovery-required"]).toContain(
        result.kind === "unstage" ? result.status : undefined,
      );
      expect(git(["ls-files", "--stage"])).toBe(index);
    },
  );

  it("does not admit missing paths as already-staged no-ops", async () => {
    const index = git(["write-tree"]);
    const gitService = new RuntimeGitService({
      ...options,
      mode: (): "supervised-coding" => "supervised-coding",
      invalidateVerification: (): void => {
        service.invalidate();
      },
    });
    expect(
      await gitService.execute(
        {
          action: "git",
          actionId: "missing",
          idempotencyKey: "missing",
          operation: "stage",
          phase: "propose",
          paths: ["code.js", "missing.js"],
        },
        { check: () => true },
      ),
    ).toMatchObject({
      kind: "stage",
      status: "blocked",
      reason: "selection-unreviewed",
      pathCount: 2,
    });
    expect(git(["write-tree"])).toBe(index);
    expect(events).toContainEqual(
      expect.objectContaining({
        op: "git.runtime-action",
        correlationId: "verified-commit-test",
        extra: expect.objectContaining({
          phase: "stage-propose",
          state: "blocked",
          reason: "selection-unreviewed",
          // Strengthened (U-28): the line names the entries requested; no expanded set formed, so it
          // carries no pathCount (the model-facing result above keeps the request's length).
          requestedCount: 2,
        }) as unknown,
      }),
    );
    const refusal = events.find(
      (event) =>
        event.op === "git.runtime-action" && event.extra?.reason === "selection-unreviewed",
    );
    expect(refusal?.extra).not.toHaveProperty("pathCount");
  });

  // Relocated pin (was "does not admit an already-staged path through a truncated mixed-stage
  // status"). Admission used to read the 50-entry status projection, so 51 untracked files hid the
  // staged no-op. It now reads Git's own change list, which only the raw scan's content budget can
  // cut — and a scan that could not complete proposes nothing: the facts read fails closed with its
  // own code, no path is admitted, and the failure line says why.
  it("does not admit anything through a change list the raw scan could not complete", async () => {
    writeFileSync(join(root, "other.js"), "export const other = 3;\n");
    // Eight tracked mebibyte files, each changed, sort ahead of both requested paths: their bytes are
    // compared, so they exhaust the raw scan's 8 MiB content budget exactly and the scan stops before
    // it reaches the requested paths. (An untracked file is judged by its existence and spends no
    // budget, so only changed tracked files can cut the change list.)
    for (let index = 0; index < 8; index += 1) {
      writeFileSync(join(root, `aaa-${String(index)}.bin`), Buffer.alloc(1_048_576, 0x61));
    }
    git(["add", "aaa-0.bin", "aaa-1.bin", "aaa-2.bin", "aaa-3.bin"]);
    git(["add", "aaa-4.bin", "aaa-5.bin", "aaa-6.bin", "aaa-7.bin"]);
    git(["-c", "commit.gpgsign=false", "commit", "-qm", "blobs"]);
    for (let index = 0; index < 8; index += 1) {
      writeFileSync(join(root, `aaa-${String(index)}.bin`), Buffer.alloc(1_048_576, 0x62));
    }
    const index = git(["write-tree"]);
    const gitService = new RuntimeGitService({
      ...options,
      mode: (): "supervised-coding" => "supervised-coding",
      invalidateVerification: (): void => {
        service.invalidate();
      },
    });
    expect((await runtimeGitStatus(context(), options.execution ?? {})).truncated).toBe(true);

    expect(
      await gitService.execute(
        {
          action: "git",
          actionId: "truncated-scan",
          idempotencyKey: "truncated-scan",
          operation: "stage",
          phase: "propose",
          paths: ["code.js", "other.js"],
        },
        { check: () => true },
      ),
    ).toEqual({ kind: "refused", reason: "execution-failed" });
    expect(git(["write-tree"])).toBe(index);
    expect(events).toContainEqual(
      expect.objectContaining({
        op: "git.runtime-action",
        level: "warn",
        errorKind: "internal",
        correlationId: "verified-commit-test",
        extra: expect.objectContaining({
          phase: "stage-propose",
          state: "failed",
          code: "git-raw-snapshot-incomplete",
        }) as unknown,
      }),
    );
  });

  // Relocated pin (was "does not admit a mixed-stage selection whose reviewed diff is truncated").
  // Admission used to reuse the model-facing diff reader and refused whenever that reader had
  // truncated — here a 62 KB line it cannot render. A truncated RENDERING was never a fact about the
  // selection: the file is a real pending change with exact bytes and line counts, and refusing it
  // reached the model as a revoked authority. A change list the scan could not complete is pinned
  // above; a path absent from a complete list is pinned by the missing-path case.
  it("admits a pending change the diff reader could only render truncated", async () => {
    writeFileSync(join(root, "other.js"), "x".repeat(62_000));
    const gitService = new RuntimeGitService({
      ...options,
      mode: (): "supervised-coding" => "supervised-coding",
      invalidateVerification: (): void => {
        service.invalidate();
      },
    });
    const diff = await runtimeGitDiff(context(), options.execution ?? {}, "unstaged", ["other.js"]);
    expect(diff.truncated).toBe(true);

    const proposed = await gitService.execute(
      {
        action: "git",
        actionId: "rendered-truncated",
        idempotencyKey: "rendered-truncated",
        operation: "stage",
        phase: "propose",
        paths: ["code.js", "other.js"],
      },
      { check: () => true },
    );
    expect(proposed).toMatchObject({ kind: "stage", status: "ready", pathCount: 2 });
    if (proposed.kind !== "stage") throw new Error("stage proposal unavailable");
    expect(gitService.review(proposed.proposalId)?.review).toMatchObject({
      fileCount: 2,
      addedLines: 1,
      deletedLines: 0,
    });
  });

  it("fails closed on a conflicted index without changing it, naming the reader's code", async () => {
    git(["commit", "-qm", "codex change"]);
    git(["checkout", "-q", "dev"]);
    writeFileSync(join(root, "code.js"), "export const value = 3;\n");
    git(["commit", "-qam", "dev change"]);
    git(["checkout", "-q", "codex/task"]);
    expect(() => git(["merge", "--no-edit", "dev"])).toThrow();
    const index = git(["ls-files", "--stage"]);
    const gitService = new RuntimeGitService({
      ...options,
      mode: (): "supervised-coding" => "supervised-coding",
      invalidateVerification: (): void => {
        service.invalidate();
      },
    });

    expect(
      await gitService.execute(
        {
          action: "git",
          actionId: "conflicted-stage",
          idempotencyKey: "conflicted-stage",
          operation: "stage",
          phase: "propose",
          paths: ["code.js"],
        },
        { check: () => true },
      ),
    ).toEqual({ kind: "refused", reason: "execution-failed" });
    expect(git(["ls-files", "--stage"])).toBe(index);
    // An unmerged index has no single identity the raw reader can snapshot, so the facts read
    // throws before any admission: the refusal is a failure, and its line names the reader's own
    // closed literal — the message of a thrown `TypeError`, which `describeError` alone would drop.
    const failed = events.find(
      (event) => event.op === "git.runtime-action" && event.extra?.state === "failed",
    );
    expect(failed).toMatchObject({ level: "warn", errorKind: "internal" });
    expect(redactLogFields(failed?.extra)).toMatchObject({
      phase: "stage-propose",
      runId: "run-1",
      state: "failed",
      errorClass: "TypeError",
      code: "git-index-identity-invalid",
    });
  });

  // Coding Workbench run 13 (2026-09-10): after a green verification the model asked to stage eight
  // ordinary files — four edited, four new — whose rendered hunks weighed 68 KB of review JSON.
  // `propose()` reused the model-facing diff reader for its admission check; that reader had cut its
  // response at the 60 KB budget, the selection was refused as unreviewable, the tool reported a
  // revoked Git authority, and the run stopped one step short of delivering. Admission now reads
  // Git's own change list and each pending path's two sides: a response budget never refuses a path.
  // The same eight files are also 125 KB of raw content together — twice the 64 KiB the stage
  // candidate digest used to refuse whole (owner review of PR #3452, 2026-09-10).
  it("admits a selection whose rendered review exceeds the diff reader's response budget", async () => {
    const body = Array.from(
      { length: 300 },
      (_value, index) => `export const value${String(index)} = "${"v".repeat(24)}";\n`,
    ).join("");
    const tracked = ["one.js", "two.js", "three.js"];
    for (const name of tracked) writeFileSync(join(root, name), "export const seed = 1;\n");
    git(["add", ...tracked]);
    git(["commit", "-qm", "seed"]);
    const paths = ["code.js", ...tracked, "four.js", "five.js", "six.js", "seven.js"];
    for (const name of paths) writeFileSync(join(root, name), body);
    const execution = options.execution ?? {};
    expect((await runtimeGitDiff(context(), execution, "unstaged", paths)).truncated).toBe(true);
    const gitService = new RuntimeGitService({
      ...options,
      mode: (): "supervised-coding" => "supervised-coding",
      invalidateVerification: (): void => {
        service.invalidate();
      },
    });

    const proposed = await gitService.execute(
      {
        action: "git",
        actionId: "wide",
        idempotencyKey: "wide",
        operation: "stage",
        phase: "propose",
        paths,
      },
      { check: () => true },
    );
    expect(proposed).toMatchObject({ kind: "stage", status: "ready", pathCount: 8 });
    if (proposed.kind !== "stage") throw new Error("stage proposal unavailable");
    expect(gitService.review(proposed.proposalId)?.review).toMatchObject({
      fileCount: 8,
      addedLines: 8 * 300,
      deletedLines: 4,
    });
    expect(
      await gitService.execute(
        {
          action: "git",
          actionId: "wide-execute",
          idempotencyKey: "wide-execute",
          operation: "stage",
          phase: "execute",
          proposalId: proposed.proposalId,
        },
        { check: () => true },
      ),
    ).toMatchObject({ status: "succeeded", pathCount: 8 });
    expect(git(["diff", "--name-only"])).toBe("");
    expect(git(["ls-files", "--others", "--exclude-standard"])).toBe("");
  });

  // Relocated pin (U-28): a directory used to be refused whole as a stage path. A directory now
  // selects the pending changes below it; the invariant this pin guards — a path that names no
  // pending change is a reasoned block, never a Git failure — holds for a directory with none.
  it("refuses a directory without a pending change with a reasoned block instead of a Git failure", async () => {
    mkdirSync(join(root, "src"));
    writeFileSync(join(root, "src", "value.js"), "export const nested = true;\n");
    git(["add", "src/value.js"]);
    git(["commit", "-qm", "test: add src", "--", "src/value.js"]);
    const gitService = new RuntimeGitService({
      ...options,
      mode: (): "supervised-coding" => "supervised-coding",
      invalidateVerification: (): void => {
        service.invalidate();
      },
    });

    expect(
      await gitService.execute(
        {
          action: "git",
          actionId: "directory",
          idempotencyKey: "directory",
          operation: "stage",
          phase: "propose",
          paths: ["src"],
        },
        { check: () => true },
      ),
    ).toMatchObject({
      kind: "stage",
      status: "blocked",
      reason: "selection-unreviewed",
      pathCount: 1,
    });
  });

  describe("directory pathspecs (U-28)", () => {
    function indexService(): RuntimeGitService {
      return new RuntimeGitService({
        ...options,
        mode: (): "supervised-coding" => "supervised-coding",
        invalidateVerification: (): void => {
          service.invalidate();
        },
      });
    }
    function index(
      gitService: RuntimeGitService,
      operation: "stage" | "unstage",
      paths: readonly string[],
    ): ReturnType<RuntimeGitService["execute"]> {
      return gitService.execute(
        {
          action: "git",
          actionId: `${operation}-${paths.join(",")}`,
          idempotencyKey: `${operation}-${paths.join(",")}`,
          operation,
          phase: "propose",
          paths,
        },
        { check: () => true },
      );
    }
    function execute(
      gitService: RuntimeGitService,
      operation: "stage" | "unstage",
      proposalId: string,
    ): ReturnType<RuntimeGitService["execute"]> {
      return gitService.execute(
        {
          action: "git",
          actionId: `execute-${proposalId}`,
          idempotencyKey: `execute-${proposalId}`,
          operation,
          phase: "execute",
          proposalId,
        },
        { check: () => true },
      );
    }
    function writeRename(): void {
      mkdirSync(join(root, "src"));
      mkdirSync(join(root, "test"));
      for (let at = 1; at <= 300; at += 1)
        writeFileSync(
          join(root, "src", `m${String(at).padStart(3, "0")}.js`),
          `export const m = ${String(at)};\n`,
        );
      writeFileSync(join(root, "src", "config.js"), "export const config = 1;\n");
      writeFileSync(join(root, "test", "rename.test.js"), "export const test = 1;\n");
    }

    it(
      "stages the 302 changed files of two directories in one proposal beyond the request bound",
      { timeout: 90_000 },
      async () => {
        writeRename();
        const gitService = indexService();
        const proposed = await index(gitService, "stage", ["src", "test"]);
        expect(proposed).toMatchObject({ kind: "stage", status: "ready", pathCount: 302 });
        if (proposed.kind !== "stage") throw new Error("stage proposal unavailable");
        const review = gitService.review(proposed.proposalId)?.review;
        expect(review).toMatchObject({
          fileCount: 302,
          pathsTruncated: true,
          requested: ["src", "test"],
        });
        expect(review?.paths).toHaveLength(CODING_WORKBENCH_APPROVAL_REVIEW_MAX_PATHS);
        expect(await execute(gitService, "stage", proposed.proposalId)).toMatchObject({
          status: "succeeded",
          pathCount: 302,
        });
        expect(git(["ls-files", "src", "test"]).split("\n")).toHaveLength(302);
        expect(git(["ls-files", "--others", "--exclude-standard", "src", "test"])).toBe("");
        expect(events).toContainEqual(
          expect.objectContaining({
            op: "git.runtime-action",
            extra: expect.objectContaining({ phase: "stage-propose", pathCount: 302 }) as unknown,
          }),
        );
      },
    );

    it("leaves a denied path below the directory out of the proposal", async () => {
      mkdirSync(join(root, "src"));
      writeFileSync(join(root, "src", "value.js"), "export const value = 1;\n");
      writeFileSync(join(root, "src", ".env"), "TOKEN=secret\n");
      const gitService = indexService();
      const proposed = await index(gitService, "stage", ["src"]);
      expect(proposed).toMatchObject({ kind: "stage", status: "ready", pathCount: 1 });
      if (proposed.kind !== "stage") throw new Error("stage proposal unavailable");
      expect(gitService.review(proposed.proposalId)?.review.paths).toEqual(["src/value.js"]);
      await execute(gitService, "stage", proposed.proposalId);
      expect(git(["ls-files", "src"])).toBe("src/value.js");
    });

    it('stages every pending change for "." and nothing else', async () => {
      mkdirSync(join(root, "deep"));
      writeFileSync(join(root, "deep", "a.js"), "export const a = 1;\n");
      writeFileSync(join(root, "top.js"), "export const top = 1;\n");
      const gitService = indexService();
      const proposed = await index(gitService, "stage", ["."]);
      if (proposed.kind !== "stage") throw new Error("stage proposal unavailable");
      expect(proposed).toMatchObject({ status: "ready" });
      expect(gitService.review(proposed.proposalId)?.review.requested).toEqual(["."]);
      await execute(gitService, "stage", proposed.proposalId);
      expect(git(["status", "--porcelain"])).not.toMatch(/^.[MD?]/mu);
      expect(git(["ls-files", "deep", "top.js"]).split("\n")).toEqual(["deep/a.js", "top.js"]);
    });

    it("keeps locked writer copies out of a whole-project stage", async () => {
      mkdirSync(join(root, "deep"));
      const id = "e374b1f1-37fc-43bc-9eba-fb9dc33b7aea";
      const names = [`.keiko-remove.${id}.tmp`, `deep/.value.js.keiko-write.42.${id}.tmp`];
      for (const name of names) writeFileSync(join(root, name), "before\n");
      writeFileSync(join(root, "deep", "value.js"), "after\n");
      writeFileSync(join(root, "ordinary.tmp"), "project data\n");
      const gitService = indexService();
      const proposed = await index(gitService, "stage", ["."]);
      if (proposed.kind !== "stage") throw new Error("stage proposal unavailable");
      const paths = gitService.review(proposed.proposalId)?.review.paths ?? [];
      expect(paths).toEqual(expect.arrayContaining(["deep/value.js", "ordinary.tmp"]));
      for (const name of names) expect(paths).not.toContain(name);
      await execute(gitService, "stage", proposed.proposalId);
      expect(git(["ls-files", "--", ...names])).toBe("");
      expect(git(["ls-files", "deep", "ordinary.tmp"]).split("\n")).toEqual([
        "deep/value.js",
        "ordinary.tmp",
      ]);
    });

    it('leaves denied files out of a "." selection at every depth', async () => {
      mkdirSync(join(root, "deep"));
      writeFileSync(join(root, "deep", "a.js"), "export const a = 1;\n");
      writeFileSync(join(root, ".env"), "TOKEN=secret\n");
      writeFileSync(join(root, "deep", ".env"), "TOKEN=secret\n");
      const gitService = indexService();
      const proposed = await index(gitService, "stage", ["."]);
      if (proposed.kind !== "stage") throw new Error("stage proposal unavailable");
      const paths = gitService.review(proposed.proposalId)?.review.paths ?? [];
      expect(paths).toContain("deep/a.js");
      expect(paths.filter((path) => path.endsWith(".env"))).toEqual([]);
      await execute(gitService, "stage", proposed.proposalId);
      expect(
        git(["ls-files"])
          .split("\n")
          .filter((path) => path.endsWith(".env")),
      ).toEqual([]);
    });

    it("refuses a directory that matches no change, also beside one that does", async () => {
      mkdirSync(join(root, "src"));
      writeFileSync(join(root, "src", "value.js"), "export const value = 1;\n");
      const gitService = indexService();
      for (const paths of [["nowhere"], ["src", "nowhere"]])
        expect(await index(gitService, "stage", paths)).toMatchObject({
          kind: "stage",
          status: "blocked",
          reason: "selection-unreviewed",
          pathCount: paths.length,
        });
      expect(git(["ls-files", "src"])).toBe("");
    });

    // U-28 audit: pathCount is the expanded count wherever an expansion happened; requestedCount is
    // what the request named. A refusal before any expansion carries only the latter.
    it(
      "logs the requested entries beside the expanded file count",
      { timeout: 90_000 },
      async () => {
        writeRename();
        const gitService = indexService();
        const proposed = await index(gitService, "stage", ["src", "test"]);
        if (proposed.kind !== "stage") throw new Error("stage proposal unavailable");
        await execute(gitService, "stage", proposed.proposalId);
        const line = (phase: string): Record<string, unknown> | undefined =>
          events.find((event) => event.op === "git.runtime-action" && event.extra?.phase === phase)
            ?.extra;
        expect(line("stage-propose")).toMatchObject({ requestedCount: 2, pathCount: 302 });
        expect(line("stage-execute")).toMatchObject({ pathCount: 302 });
        expect(line("stage-execute")).not.toHaveProperty("requestedCount");
        const persisted = expectActivityLogProof(
          "git.runtime-action.emitted-line",
          formatActivityLogProofLine(
            events.find((event) => event.extra?.phase === "stage-propose") ?? {},
          ),
        );
        expect(persisted).toMatchObject({ requestedCount: 2, pathCount: 302 });
      },
    );

    it("logs an unstage refusal before expansion with its requested count only", async () => {
      const gitService = indexService();
      expect(await index(gitService, "unstage", ["nowhere", "elsewhere"])).toMatchObject({
        kind: "unstage",
        status: "blocked",
        reason: "selection-unreviewed",
        pathCount: 2,
      });
      const line = events.find(
        (event) => event.op === "git.runtime-action" && event.extra?.phase === "unstage-propose",
      )?.extra;
      expect(line).toMatchObject({ requestedCount: 2, reason: "selection-unreviewed" });
      expect(line).not.toHaveProperty("pathCount");
    });

    it("answers a gitlink under a directory with a result the model can act on", async () => {
      mkdirSync(join(root, "src"));
      writeFileSync(join(root, "src", "value.js"), "export const value = 1;\n");
      // An uninitialized submodule is an empty directory; a missing one is a deletion Git reports.
      mkdirSync(join(root, "src", "sub"));
      git(["update-index", "--add", "--cacheinfo", `160000,${git(["rev-parse", "HEAD"])},src/sub`]);
      const gitService = indexService();
      const staged = await index(gitService, "stage", ["src"]);
      expect(staged).toMatchObject({ kind: "stage", status: "ready" });
      if (staged.kind !== "stage") throw new Error("stage proposal unavailable");
      expect(gitService.review(staged.proposalId)?.review.paths).toEqual(["src/value.js"]);
      // The staged gitlink cannot be read as a file: a reasoned block that names the expanded
      // selection, with the structured failure on the log, not an opaque failure of the whole call.
      const unstaged = await index(gitService, "unstage", ["src"]);
      expect(unstaged).toMatchObject({
        kind: "unstage",
        status: "blocked",
        reason: "unsupported-transformation",
        pathCount: 1,
      });
      expect(events).toContainEqual(
        expect.objectContaining({
          op: "git.runtime-action",
          extra: expect.objectContaining({
            phase: "unstage-propose",
            state: "blocked",
            reason: "unsupported-transformation",
            failureKind: expect.any(String) as unknown,
          }) as unknown,
        }),
      );
    });

    it(
      "unstages the staged files below a directory and keeps their bytes",
      { timeout: 90_000 },
      async () => {
        writeRename();
        const gitService = indexService();
        const staged = await index(gitService, "stage", ["src"]);
        if (staged.kind !== "stage") throw new Error("stage proposal unavailable");
        expect(await execute(gitService, "stage", staged.proposalId)).toMatchObject({
          status: "succeeded",
        });
        expect(git(["ls-files", "src"]).split("\n")).toHaveLength(301);
        const proposed = await index(gitService, "unstage", ["src"]);
        expect(proposed).toMatchObject({ kind: "unstage", status: "ready", pathCount: 301 });
        if (proposed.kind !== "unstage") throw new Error("unstage proposal unavailable");
        expect(await execute(gitService, "unstage", proposed.proposalId)).toMatchObject({
          kind: "unstage",
          status: "succeeded",
        });
        expect(git(["ls-files", "src"])).toBe("");
        expect(readFileSync(join(root, "src", "m001.js"), "utf8")).toBe("export const m = 1;\n");
      },
    );
  });

  // Run 13 (2026-09-10): the service answered `undefined` without a line whenever its guard, its
  // signal or its live context said no, so the log could not say why a Git call went unanswered.
  // Every refusal now names its condition on the run's own correlation id — or on the unknown id
  // when there is no live run to borrow one from.
  it("logs why a Git request is refused before it is dispatched", async () => {
    const gitService = new RuntimeGitService({
      ...options,
      mode: (): "supervised-coding" => "supervised-coding",
      invalidateVerification: (): void => {
        service.invalidate();
      },
    });
    expect(
      await gitService.execute(
        {
          action: "git",
          actionId: "guarded",
          idempotencyKey: "guarded",
          operation: "stage",
          phase: "propose",
          paths: ["code.js"],
        },
        { check: () => false },
      ),
    ).toEqual({ kind: "refused", reason: "authority-revoked" });
    expect(events).toContainEqual(
      expect.objectContaining({
        op: "git.runtime-action",
        correlationId: "verified-commit-test",
        extra: {
          completeness: "complete",
          loss: "none",
          phase: "stage-propose",
          runId: "run-1",
          state: "refused",
          reason: "guard-rejected",
        },
      }),
    );

    const detached = new RuntimeGitService({
      ...options,
      context: (): undefined => undefined,
      mode: (): "supervised-coding" => "supervised-coding",
      invalidateVerification: (): void => {
        service.invalidate();
      },
    });
    expect(
      await detached.execute(
        { action: "git", actionId: "detached", idempotencyKey: "detached", operation: "status" },
        { check: () => true },
      ),
    ).toEqual({ kind: "refused", reason: "authority-revoked" });
    expect(events).toContainEqual(
      expect.objectContaining({
        op: "git.runtime-action",
        correlationId: UNKNOWN_CORRELATION_ID,
        extra: {
          completeness: "complete",
          loss: "none",
          phase: "status",
          state: "refused",
          reason: "run-not-live",
        },
      }),
    );
  });

  it("names an unknown or expired proposal at redemption instead of a revoked authority", async () => {
    const gitService = new RuntimeGitService({
      ...options,
      mode: (): "supervised-coding" => "supervised-coding",
      invalidateVerification: (): void => {
        service.invalidate();
      },
    });

    expect(
      await gitService.execute(
        {
          action: "git",
          actionId: "unknown",
          idempotencyKey: "unknown",
          operation: "stage",
          phase: "execute",
          proposalId: "stage-404",
        },
        { check: () => true },
      ),
    ).toEqual({ kind: "refused", reason: "proposal-unknown" });
    expect(events).toContainEqual(
      expect.objectContaining({
        op: "git.runtime-action",
        correlationId: "verified-commit-test",
        extra: {
          completeness: "complete",
          loss: "none",
          phase: "stage-execute",
          runId: "run-1",
          state: "refused",
          reason: "proposal-unknown",
        },
      }),
    );
  });

  it("reports a thrown Git failure as execution-failed on a body-free failure line", async () => {
    symlinkSync("/etc/hosts", join(root, "escaping-link"));
    const gitService = new RuntimeGitService({
      ...options,
      mode: (): "supervised-coding" => "supervised-coding",
      invalidateVerification: (): void => {
        service.invalidate();
      },
    });

    expect(
      await gitService.execute(
        {
          action: "git",
          actionId: "escaping-link",
          idempotencyKey: "escaping-link",
          operation: "stage",
          phase: "propose",
          paths: ["escaping-link"],
        },
        { check: () => true },
      ),
    ).toEqual({ kind: "refused", reason: "execution-failed" });
    const failed = events.find(
      (event) => event.op === "git.runtime-action" && event.extra?.state === "failed",
    );
    expect(failed).toMatchObject({
      level: "warn",
      errorKind: "internal",
      correlationId: "verified-commit-test",
      extra: expect.objectContaining({ phase: "stage-propose", runId: "run-1" }) as unknown,
    });
    expect(failed?.extra).toMatchObject({ code: "git-stage-link-denied" });
    expect(JSON.stringify(events)).not.toContain("/etc/hosts");
  });

  // Owner decision 2026-11-24: a file's size never ends healthy work. A generated file above the
  // old 8 MiB read bound proposes for review like any other, with its size and kind shown.
  it("proposes staging a file above the old read bound instead of failing", async () => {
    writeFileSync(join(root, "large.bin"), Buffer.alloc(GIT_STAGE_FILE_MAX_BYTES + 1, 0x78));
    const gitService = new RuntimeGitService({
      ...options,
      mode: (): "supervised-coding" => "supervised-coding",
      invalidateVerification: (): void => {
        service.invalidate();
      },
    });
    const result = await gitService.execute(
      {
        action: "git",
        actionId: "large",
        idempotencyKey: "large",
        operation: "stage",
        phase: "propose",
        paths: ["large.bin"],
      },
      { check: () => true },
    );
    expect(result).toMatchObject({ kind: "stage", status: "ready", pathCount: 1 });
    expect(
      events.some((event) => event.op === "git.runtime-action" && event.extra?.state === "failed"),
    ).toBe(false);
    // The streamed file is counted on the log (counts only: no path, no content), for the status
    // read that listed it and for the stage proposal that digested it.
    const streamed = events.filter((event) => event.op === "git.large-files-streamed");
    expect([...new Set(streamed.map((event) => event.extra?.phase))].sort()).toEqual([
      "stage-propose",
      "status",
    ]);
    for (const line of streamed)
      expect(line).toMatchObject({
        correlationId: "verified-commit-test",
        extra: { largeFileCount: 1 },
      });
    // Only the stage proposal streams the file's bytes; the status lists an untracked one unread.
    expect(streamed.find((event) => event.extra?.phase === "status")?.extra?.streamedBytes).toBe(0);
    expect(
      streamed.find((event) => event.extra?.phase === "stage-propose")?.extra?.streamedBytes,
    ).toBe(GIT_STAGE_FILE_MAX_BYTES + 1);
    const persisted = expectActivityLogProof(
      "git.large-files-streamed.emitted-line",
      formatActivityLogProofLine(streamed[0] ?? {}),
    );
    expect(persisted).toMatchObject({ largeFileCount: 1 });
  });

  // Authority that closes UNDER a dispatch makes the facts or review read throw
  // (`verified-commit-authority-unavailable`, `git-runtime-authority-denied`); that is the authority
  // refusal, not a failed Git effect, and the model may read only `authority-revoked` as such
  // (CodeRabbit review, 2026-09-10).
  it("answers authority-revoked, not execution-failed, when authority closes during dispatch", async () => {
    const gitService = new RuntimeGitService({
      ...options,
      mode: (): "supervised-coding" => "supervised-coding",
      invalidateVerification: (): void => {
        service.invalidate();
      },
    });
    live = false;

    expect(
      await gitService.execute(
        {
          action: "git",
          actionId: "closing",
          idempotencyKey: "closing",
          operation: "stage",
          phase: "propose",
          paths: ["code.js"],
        },
        { check: () => true },
      ),
    ).toEqual({ kind: "refused", reason: "authority-revoked" });
    expect(events).toContainEqual(
      expect.objectContaining({
        op: "git.runtime-action",
        correlationId: "verified-commit-test",
        extra: {
          completeness: "complete",
          loss: "none",
          phase: "stage-propose",
          runId: "run-1",
          state: "refused",
          reason: "authority-revoked",
        },
      }),
    );
    expect(
      events.some((event) => event.op === "git.runtime-action" && event.extra?.state === "failed"),
    ).toBe(false);
  });

  // A redeemed proposal leaves the redeemable map before its effect runs; a throwing effect must
  // still answer with THAT proposal's failed result, never with the generic refusal the map lookup
  // used to produce once the proposal was gone (CodeRabbit review, 2026-09-10).
  it("binds a throwing stage effect to the proposal it was redeeming", async () => {
    const gitService = new RuntimeGitService({
      ...options,
      mode: (): "supervised-coding" => "supervised-coding",
      invalidateVerification: (): void => {
        service.invalidate();
      },
    });
    writeFileSync(join(root, "other.js"), "export const other = 4;\n");
    const proposed = await gitService.execute(
      {
        action: "git",
        actionId: "effect",
        idempotencyKey: "effect",
        operation: "stage",
        phase: "propose",
        paths: ["other.js"],
      },
      { check: () => true },
    );
    if (proposed.kind !== "stage") throw new Error("stage proposal unavailable");
    vi.mocked(executeGovernedMutation).mockRejectedValueOnce(
      new Error("git-stage-effect-exploded"),
    );

    expect(
      await gitService.execute(
        {
          action: "git",
          actionId: "effect-execute",
          idempotencyKey: "effect-execute",
          operation: "stage",
          phase: "execute",
          proposalId: proposed.proposalId,
        },
        { check: () => true },
      ),
    ).toEqual({
      kind: "stage",
      proposalId: proposed.proposalId,
      status: "failed",
      reason: "execution-failed",
      pathCount: 1,
    });
    expect(events).toContainEqual(
      expect.objectContaining({
        op: "git.runtime-action",
        level: "warn",
        errorKind: "internal",
        extra: expect.objectContaining({
          phase: "stage-execute",
          state: "failed",
          code: "git-stage-effect-exploded",
        }) as unknown,
      }),
    );
    // A redeemed proposal never becomes redeemable again, whatever its effect did.
    expect(gitService.review(proposed.proposalId)).toBeUndefined();
  });

  it("captures stage operands before the first asynchronous admission read", async () => {
    git(["reset", "-q", "HEAD", "--", "code.js"]);
    writeFileSync(join(root, "other.js"), "unrelated bytes\n");
    const gitService = new RuntimeGitService({
      ...options,
      mode: (): "supervised-coding" => "supervised-coding",
      invalidateVerification: (): void => {
        service.invalidate();
      },
    });
    const paths = ["code.js"];
    const pending = gitService.execute(
      {
        action: "git",
        actionId: "immutable",
        idempotencyKey: "immutable",
        operation: "stage",
        phase: "propose",
        paths,
      },
      { check: () => true },
    );
    paths[0] = "other.js";
    const proposal = await pending;
    if (proposal.kind !== "stage") throw new Error("proposal unavailable");
    expect(gitService.review(proposal.proposalId)?.review.paths).toEqual(["code.js"]);
  });
  it("preserves final-newline metadata in a newline-only diff", async () => {
    writeFileSync(join(root, "code.js"), "export const value = 2;");
    const diff = await runtimeGitDiff(context(), options.execution ?? {}, "unstaged", ["code.js"]);
    expect(diff.files[0]?.hunks[0]?.lines.at(-1)).toMatchObject({
      kind: "meta",
      text: "\\ No newline at end of file",
    });
  });
  // CodeRabbit review, PR #3452: a one-line edit inside unchanged context used to count and render as
  // a whole-file replacement, both in the operator's stage review and in the model-facing diff. Both
  // now come from one line diff of the two raw sides (lineDiff.ts), never from a filtered read.
  it("counts and renders only the changed line of a file inside unchanged context", async () => {
    const lines = Array.from(
      { length: 40 },
      (_, index) => `export const line${String(index)} = ${String(index)};`,
    );
    writeFileSync(join(root, "context.js"), `${lines.join("\n")}\n`);
    git(["add", "context.js"]);
    git(["commit", "-qm", "context"]);
    lines[20] = "export const line20 = -20;";
    writeFileSync(join(root, "context.js"), `${lines.join("\n")}\n`);
    const execution = options.execution ?? {};

    const worktree = await runtimeGitDiff(context(), execution, "unstaged", ["context.js"]);
    expect(worktree.files).toEqual([
      expect.objectContaining({ path: "context.js", addedLines: 1, removedLines: 1 }),
    ]);
    expect(worktree.files[0]?.hunks).toHaveLength(1);
    const selection = await admitStageSelection(context(), execution, ["context.js"]);
    await expect(reviewStageSelection(context(), execution, selection ?? [])).resolves.toEqual({
      fileCount: 1,
      addedLines: 1,
      deletedLines: 1,
    });

    git(["add", "context.js"]);
    const staged = await runtimeGitDiff(context(), execution, "staged", ["context.js"]);
    expect(staged.files).toEqual([
      expect.objectContaining({ path: "context.js", addedLines: 1, removedLines: 1 }),
    ]);
    expect(staged.files[0]?.hunks).toHaveLength(1);
  });
  // G-5: a tracked text file above the 64 KiB blob cap used to fail the whole stage proposal.
  it("counts a one-line edit of a tracked file larger than 64 KiB", async () => {
    const lines = Array.from(
      { length: 4000 },
      (_, index) => `export const big${String(index)} = 1;`,
    );
    writeFileSync(join(root, "big.js"), `${lines.join("\n")}\n`);
    git(["add", "big.js"]);
    git(["commit", "-qm", "big"]);
    lines[2000] = "export const big2000 = 2;";
    writeFileSync(join(root, "big.js"), `${lines.join("\n")}\n`);
    expect(statSync(join(root, "big.js")).size).toBeGreaterThan(65_536);
    const execution = options.execution ?? {};
    const selection = await admitStageSelection(context(), execution, ["big.js"]);
    await expect(reviewStageSelection(context(), execution, selection ?? [])).resolves.toEqual({
      fileCount: 1,
      addedLines: 1,
      deletedLines: 1,
    });
  });
  // #4491 (found live on Windows 11 with `core.autocrlf=true`): the stage review compared the raw
  // CRLF worktree bytes with the LF index blob and counted every line as changed. The counts must be
  // what Git's own `diff --numstat` (worktree against index, under the repository's configuration and
  // attributes) reports; each expectation below is read from Git, never restated.
  describe("the stage review of a file whose line breaks Git converts on add", () => {
    function numstat(path: string): { readonly added: number; readonly deleted: number } {
      const [added, deleted] = git(["diff", "--numstat", "--", path]).split("\t");
      return { added: Number(added), deleted: Number(deleted) };
    }
    async function reviewed(path: string): Promise<unknown> {
      const execution = options.execution ?? {};
      const selection = await admitStageSelection(context(), execution, [path]);
      const review = await reviewStageSelection(context(), execution, selection ?? []);
      const diff = await runtimeGitDiff(context(), execution, "unstaged", [path]);
      expect(diff.files).toEqual([
        expect.objectContaining({
          addedLines: review.addedLines,
          removedLines: review.deletedLines,
        }),
      ]);
      return { added: review.addedLines, deleted: review.deletedLines, review };
    }
    const lines = Array.from({ length: 10 }, (_, index) => `line ${String(index)};`);
    const edited = lines.map((line, index) => (index === 4 ? "line four;" : line));
    function commitLf(path: string): void {
      writeFileSync(join(root, path), `${lines.join("\n")}\n`);
      git(["add", path]);
      git(["commit", "-qm", `add ${path}`]);
    }
    function writeCrlf(path: string, content: readonly string[]): void {
      writeFileSync(join(root, path), `${content.join("\r\n")}\r\n`);
    }

    afterEach(() => {
      stagedPortOverride.value = undefined;
    });

    it("counts one changed line of a CRLF worktree file under core.autocrlf=true", async () => {
      git(["config", "core.autocrlf", "true"]);
      commitLf("Zins.java");
      writeCrlf("Zins.java", edited);
      const expected = numstat("Zins.java");
      expect(expected).toEqual({ added: 1, deleted: 1 });
      await expect(reviewed("Zins.java")).resolves.toMatchObject({ ...expected });
    });

    it("counts every line of a genuine CRLF change when no conversion applies", async () => {
      git(["config", "core.autocrlf", "false"]);
      commitLf("plain.txt");
      writeCrlf("plain.txt", lines);
      const expected = numstat("plain.txt");
      expect(expected).toEqual({ added: 10, deleted: 10 });
      await expect(reviewed("plain.txt")).resolves.toMatchObject({ ...expected });
    });

    it("counts one changed line under a `* text=auto eol=crlf` attribute", async () => {
      writeFileSync(join(root, ".gitattributes"), "* text=auto eol=crlf\n");
      git(["add", ".gitattributes"]);
      commitLf("attr.txt");
      writeCrlf("attr.txt", edited);
      const expected = numstat("attr.txt");
      expect(expected).toEqual({ added: 1, deleted: 1 });
      await expect(reviewed("attr.txt")).resolves.toMatchObject({ ...expected });
    });

    // Pins: Git's own numstat is the authority for each of these shapes (#4491 audit).
    async function expectNumstat(path: string): Promise<void> {
      const expected = numstat(path);
      expect(Number.isNaN(expected.added)).toBe(false);
      await expect(reviewed(path)).resolves.toMatchObject({ ...expected });
    }

    // A path the index does not hold (a new file) is hashed with the repository's own object format:
    // a SHA-1 default made Git's 64-character answer match neither content and withheld the counts.
    it("counts a new CRLF file of a SHA-256 repository, never withholding its counts", async () => {
      rmSync(join(root, ".git"), { recursive: true, force: true });
      try {
        git(["init", "-qb", "dev", "--object-format=sha256"]);
      } catch {
        return; // This Git cannot create SHA-256 repositories.
      }
      git(["config", "user.name", "Keiko Test"]);
      git(["config", "user.email", "keiko@example.test"]);
      git(["config", "core.autocrlf", "true"]);
      git(["config", "commit.gpgsign", "false"]);
      writeFileSync(join(root, "base.txt"), "base\n");
      git(["add", "base.txt"]);
      git(["commit", "-qm", "base"]);
      git(["checkout", "-qb", "codex/task"]);
      writeCrlf("fresh.txt", lines);
      expect(git(["rev-parse", "--show-object-format"]).trim()).toBe("sha256");
      const execution = options.execution ?? {};
      const selection = await admitStageSelection(context(), execution, ["fresh.txt"]);
      const review = await reviewStageSelection(context(), execution, selection ?? []);
      expect(review).toEqual({ fileCount: 1, addedLines: 10, deletedLines: 0 });
    });

    // The same with an empty index: no entry names the format, so Git is asked, never HEAD.
    it("counts a new CRLF file of a SHA-256 repository with an empty index", async () => {
      rmSync(join(root, ".git"), { recursive: true, force: true });
      try {
        git(["init", "-qb", "dev", "--object-format=sha256"]);
      } catch {
        return; // This Git cannot create SHA-256 repositories.
      }
      git(["config", "user.name", "Keiko Test"]);
      git(["config", "user.email", "keiko@example.test"]);
      git(["config", "core.autocrlf", "true"]);
      git(["config", "commit.gpgsign", "false"]);
      git(["checkout", "-qb", "codex/task"]);
      writeCrlf("fresh.txt", lines);
      expect(git(["ls-files"])).toBe("");
      const execution = options.execution ?? {};
      const selection = await admitStageSelection(context(), execution, ["fresh.txt"]);
      const review = await reviewStageSelection(context(), execution, selection ?? []);
      expect(review).toEqual({ fileCount: 1, addedLines: 10, deletedLines: 0 });
    });

    it("counts a file that mixes CRLF and LF lines as Git does", async () => {
      git(["config", "core.autocrlf", "true"]);
      commitLf("mixed.txt");
      writeFileSync(
        join(root, "mixed.txt"),
        edited.map((line, index) => (index % 2 === 0 ? `${line}\r\n` : `${line}\n`)).join(""),
      );
      await expectNumstat("mixed.txt");
    });

    it("counts a file with a lone CR as Git does", async () => {
      git(["config", "core.autocrlf", "true"]);
      commitLf("lone.txt");
      writeFileSync(join(root, "lone.txt"), `${edited.join("\r\n")}\rtail\r\n`);
      await expectNumstat("lone.txt");
    });

    it("counts one changed CRLF line under core.autocrlf=input", async () => {
      git(["config", "core.autocrlf", "input"]);
      commitLf("input.txt");
      writeCrlf("input.txt", edited);
      await expectNumstat("input.txt");
    });

    it("counts a file whose index blob already holds CRLF as Git does", async () => {
      git(["config", "core.autocrlf", "false"]);
      writeCrlf("kept.txt", lines);
      git(["add", "kept.txt"]);
      git(["commit", "-qm", "crlf blob"]);
      git(["config", "core.autocrlf", "true"]);
      writeCrlf("kept.txt", edited);
      await expectNumstat("kept.txt");
    });

    function conversionLines(): ServerLogEvent[] {
      return events.filter(
        (event) =>
          event.op === "git.raw-status.conversion-settled" ||
          event.op === "git.raw-status.conversion-failed",
      );
    }
    async function reviewUnavailable(path: string): Promise<void> {
      const execution = options.execution ?? {};
      const selection = await admitStageSelection(context(), execution, [path]);
      events.length = 0;
      await expect(reviewStageSelection(context(), execution, selection ?? [])).resolves.toEqual({
        fileCount: 1,
        addedLines: 0,
        deletedLines: 0,
        countsUnavailable: true,
      });
      const diff = await runtimeGitDiff(context(), execution, "unstaged", [path]);
      expect(diff.files).toEqual([expect.objectContaining({ path, truncated: true })]);
    }

    it("says counts are unavailable for a file Git would filter, never a wrong number", async () => {
      git(["config", "core.autocrlf", "true"]);
      writeFileSync(join(root, ".gitattributes"), "*.java filter=zz\n");
      git(["add", ".gitattributes"]);
      commitLf("Zins.java");
      writeCrlf("Zins.java", edited);
      expect(numstat("Zins.java")).toEqual({ added: 1, deleted: 1 });

      await reviewUnavailable("Zins.java");

      // The diff's own raw status scan may add its own line; the review and the diff settle once each.
      const logged = conversionLines().filter((line) => line.extra?.outcome === "unavailable");
      // One aggregate line per call (the review, then the diff), never one per file.
      expect(logged).toHaveLength(2);
      for (const line of logged)
        expect(line).toMatchObject({
          op: "git.raw-status.conversion-settled",
          correlationId: "verified-commit-test",
          extra: { convertible: 1, batches: 1, outcome: "unavailable", unavailableCount: 1 },
        });
      expectActivityLogProof(
        "git.raw-status.conversion-settled.emitted-line",
        formatActivityLogProofLine(logged[0] ?? {}),
      );
    });

    it("says counts are unavailable when Git's answer matches neither content", async () => {
      git(["config", "core.autocrlf", "true"]);
      commitLf("odd.txt");
      writeCrlf("odd.txt", edited);
      stagedPortOverride.value = (files): ReturnType<TestStagedPort> =>
        Promise.resolve(new Map(files.map((file) => [file.path, "f".repeat(40)])));
      await reviewUnavailable("odd.txt");
      expect(conversionLines()[0]).toMatchObject({
        extra: { outcome: "unavailable", unavailableCount: 1 },
      });
    });

    it("says counts are unavailable when the port cannot decide", async () => {
      git(["config", "core.autocrlf", "true"]);
      commitLf("undecided.txt");
      writeCrlf("undecided.txt", edited);
      stagedPortOverride.value = (): ReturnType<TestStagedPort> => Promise.resolve("hash-failed");
      await reviewUnavailable("undecided.txt");
      expect(conversionLines()[0]).toMatchObject({
        extra: { outcome: "undecidable", reason: "hash-failed" },
      });
    });

    it("says counts are unavailable and logs a failure when the port throws", async () => {
      git(["config", "core.autocrlf", "true"]);
      commitLf("thrown.txt");
      writeCrlf("thrown.txt", edited);
      stagedPortOverride.value = (): ReturnType<TestStagedPort> =>
        Promise.reject(new Error("port failed"));
      await reviewUnavailable("thrown.txt");
      const failed = conversionLines()[0];
      expect(failed).toMatchObject({
        op: "git.raw-status.conversion-failed",
        level: "warn",
        correlationId: "verified-commit-test",
        extra: { convertible: 1, errorClass: "Error" },
      });
      expect(failed?.errorKind).toEqual(expect.any(String));
    });

    it("settles every CR-bearing file of one review in a single Git conversion read", async () => {
      git(["config", "core.autocrlf", "true"]);
      const names = ["a.txt", "b.txt", "c.txt"];
      for (const name of names) commitLf(name);
      for (const name of names) writeCrlf(name, edited);
      const execution = options.execution ?? {};
      const selection = await admitStageSelection(context(), execution, names);
      events.length = 0;
      stagedPortCalls.value = 0;

      const review = await reviewStageSelection(context(), execution, selection ?? []);

      expect(review).toEqual({ fileCount: 3, addedLines: 3, deletedLines: 3 });
      expect(stagedPortCalls.value).toBe(1);
      expect(conversionLines()).toHaveLength(1);
      expect(conversionLines()[0]).toMatchObject({
        extra: { convertible: 3, batches: 1, outcome: "answered" },
      });
    });

    it("leaves a binary file as the unconverted, uncounted representation", async () => {
      git(["config", "core.autocrlf", "true"]);
      writeFileSync(join(root, "blob.bin"), Buffer.from([0, 13, 10, 1, 2, 3]));
      git(["add", "blob.bin"]);
      git(["commit", "-qm", "binary"]);
      writeFileSync(join(root, "blob.bin"), Buffer.from([0, 13, 10, 9, 9, 9]));
      expect(git(["diff", "--numstat", "--", "blob.bin"])).toBe("-\t-\tblob.bin");
      const execution = options.execution ?? {};
      const selection = await admitStageSelection(context(), execution, ["blob.bin"]);
      await expect(reviewStageSelection(context(), execution, selection ?? [])).resolves.toEqual({
        fileCount: 1,
        addedLines: 0,
        deletedLines: 0,
      });
    });
  });
  it("says counts are unavailable, never zero, for a side too large to count", async () => {
    const line = `${"x".repeat(1023)}\n`;
    const text = line.repeat(RUNTIME_GIT_SIDE_MAX_BYTES / 1024 + 8);
    writeFileSync(join(root, "huge.txt"), text);
    git(["add", "huge.txt"]);
    git(["commit", "-qm", "huge"]);
    writeFileSync(join(root, "huge.txt"), "shrunk\n");
    const execution = options.execution ?? {};
    const selection = await admitStageSelection(context(), execution, ["huge.txt"]);
    await expect(reviewStageSelection(context(), execution, selection ?? [])).resolves.toEqual({
      fileCount: 1,
      addedLines: 0,
      deletedLines: 0,
      countsUnavailable: true,
    });
    const diff = await runtimeGitDiff(context(), execution, "unstaged", ["huge.txt"]);
    expect(diff.files).toEqual([expect.objectContaining({ path: "huge.txt", truncated: true })]);
  });
  // A diff search that stops at a bound shows its region as one replaced block: correct, not minimal.
  // The log names the bound and the sides' sizes, so a whole-file hunk is reconstructable from the log
  // alone (AGENTS.md §8). The stage review counts the same rewrite exactly, without reaching a bound.
  it("logs a diff search that stopped at its bound, and still counts the rewrite exactly", async () => {
    const count = LINE_DIFF_MAX_EDIT_DISTANCE + 100;
    const lines = Array.from(
      { length: count },
      (_, index) => `export const v${String(index)} = 1;`,
    );
    writeFileSync(join(root, "bounded.js"), `${lines.join("\n")}\n`);
    git(["add", "bounded.js"]);
    git(["commit", "-qm", "bounded"]);
    writeFileSync(
      join(root, "bounded.js"),
      `${lines.map((line) => line.replace("1;", "2;")).join("\n")}\n`,
    );
    const execution = options.execution ?? {};
    events.length = 0;

    await runtimeGitDiff(context(), execution, "unstaged", ["bounded.js"]);
    const selection = await admitStageSelection(context(), execution, ["bounded.js"]);
    await expect(reviewStageSelection(context(), execution, selection ?? [])).resolves.toEqual({
      fileCount: 1,
      addedLines: count,
      deletedLines: count,
    });

    const line = {
      category: "process",
      op: "git.runtime-diff.search-bounded",
      correlationId: "verified-commit-test",
      extra: {
        completeness: "complete",
        loss: "none",
        bound: "distance",
        oldLines: count,
        newLines: count,
      },
    };
    const boundedEvents = events.filter((event) => event.op === line.op);
    expect(boundedEvents).toEqual([expect.objectContaining(line)]);
    const persisted = expectActivityLogProof(
      "git.runtime-diff.search-bounded.emitted-line",
      formatActivityLogProofLine(boundedEvents[0] ?? {}),
    );
    expect(persisted).toMatchObject({ bound: "distance", oldLines: count, newLines: count });
  });
  it("expands a directory diff through bounded Git-owned changed paths", async () => {
    mkdirSync(join(root, "nested"));
    writeFileSync(join(root, "nested", "value.js"), "export const value = 1;\n");
    git(["add", "nested/value.js"]);
    git(["commit", "-qm", "test: add nested fixture", "--", "nested/value.js"]);
    writeFileSync(join(root, "nested", "value.js"), "export const value = 2;\n");

    await expect(
      runtimeGitDiff(context(), options.execution ?? {}, "unstaged", ["nested"]),
    ).resolves.toMatchObject({
      files: [{ path: "nested/value.js", layer: "worktree", status: "modified" }],
      truncated: false,
    });
  });
  it("expands staged and untracked directories in their exact requested layer", async () => {
    mkdirSync(join(root, "staged"));
    mkdirSync(join(root, "untracked"));
    writeFileSync(join(root, "staged", "value.js"), "export const staged = true;\n");
    writeFileSync(join(root, "untracked", "value.js"), "export const untracked = true;\n");
    git(["add", "staged/value.js"]);

    await expect(
      runtimeGitDiff(context(), options.execution ?? {}, "staged", ["staged"]),
    ).resolves.toMatchObject({
      files: [{ path: "staged/value.js", layer: "staged", status: "added" }],
      totalFiles: 1,
      truncated: false,
    });
    await expect(
      runtimeGitDiff(context(), options.execution ?? {}, "unstaged", ["untracked"]),
    ).resolves.toMatchObject({
      files: [{ path: "untracked/value.js", layer: "worktree", status: "added" }],
      totalFiles: 1,
      truncated: false,
    });
  });
  it("keeps directory boundaries exact and de-duplicates exact-plus-directory requests", async () => {
    mkdirSync(join(root, "nested"));
    mkdirSync(join(root, "nested-sibling"));
    writeFileSync(join(root, "nested", "value.js"), "export const nested = true;\n");
    writeFileSync(join(root, "nested-sibling", "value.js"), "export const sibling = true;\n");

    await expect(
      runtimeGitDiff(context(), options.execution ?? {}, "unstaged", ["nested/value.js", "nested"]),
    ).resolves.toMatchObject({
      files: [{ path: "nested/value.js" }],
      totalFiles: 1,
      truncated: false,
    });
  });
  it("returns no unrelated file for an unchanged directory", async () => {
    mkdirSync(join(root, "unchanged"));
    writeFileSync(join(root, "unchanged", "value.js"), "export const unchanged = true;\n");
    git(["add", "unchanged/value.js"]);
    git(["commit", "-qm", "test: add unchanged directory", "--", "unchanged/value.js"]);

    await expect(
      runtimeGitDiff(context(), options.execution ?? {}, "unstaged", ["unchanged"]),
    ).resolves.toMatchObject({ files: [], totalFiles: 0, truncated: false });
  });
  it("propagates per-file truncation from an expanded directory result", async () => {
    mkdirSync(join(root, "large"));
    writeFileSync(
      join(root, "large", "value.js"),
      `export const value = "${"x".repeat(61_000)}";\n`,
    );

    const diff = await runtimeGitDiff(context(), options.execution ?? {}, "unstaged", ["large"]);
    expect(diff).toMatchObject({
      files: [{ path: "large/value.js", truncated: true }],
      totalFiles: 1,
      truncated: true,
    });
  });
  it("rejects more than the governed path cap before reading a directory diff", async () => {
    const paths = Array.from(
      { length: CODING_RUNTIME_GIT_MAX_PATHS + 1 },
      (_value, index) => `path-${String(index)}.js`,
    );
    await expect(
      runtimeGitDiff(context(), options.execution ?? {}, "unstaged", paths),
    ).rejects.toThrow("git-runtime-paths-invalid");
  });
  it("reviews and stages an executable-mode-only change through the real runtime service", async () => {
    chmodSync(join(root, "code.js"), 0o755);
    const gitService = new RuntimeGitService({
      ...options,
      mode: (): "supervised-coding" => "supervised-coding",
      invalidateVerification: (): void => {
        service.invalidate();
      },
    });
    const proposed = await gitService.execute(
      {
        action: "git",
        actionId: "mode",
        idempotencyKey: "mode",
        operation: "stage",
        phase: "propose",
        paths: ["code.js"],
      },
      { check: () => true },
    );
    expect(proposed).toMatchObject({ kind: "stage", status: "ready" });
    if (proposed.kind !== "stage") throw new Error("proposal unavailable");
    expect(
      await gitService.execute(
        {
          action: "git",
          actionId: "mode-execute",
          idempotencyKey: "mode-execute",
          operation: "stage",
          phase: "execute",
          proposalId: proposed.proposalId,
        },
        { check: () => true },
      ),
    ).toMatchObject({ status: "succeeded" });
    expect(git(["ls-files", "--stage", "--", "code.js"])).toMatch(/^100755 /u);
  });
  it("reads raw working changes and refuses active filter semantics without executing their command", async () => {
    git(["reset", "--mixed", "HEAD"]);
    writeFileSync(
      join(root, "filter.cjs"),
      'require("node:fs").writeFileSync("filter-ran", "ran");process.stdout.write("rewritten");',
    );
    writeFileSync(join(root, ".gitattributes"), "*.js filter=unsafe\n");
    git(["config", "filter.unsafe.clean", `"${process.execPath}" "${join(root, "filter.cjs")}"`]);
    const gitService = new RuntimeGitService({
      ...options,
      mode: (): "autonomous-delivery" => "autonomous-delivery",
      invalidateVerification: (): void => {
        service.invalidate();
      },
    });
    const guard = { check: (): boolean => true };
    expect(
      await gitService.execute(
        { action: "git", actionId: "status", idempotencyKey: "status", operation: "status" },
        guard,
      ),
    ).toMatchObject({ kind: "status" });
    expect(
      await gitService.execute(
        {
          action: "git",
          actionId: "diff",
          idempotencyKey: "diff",
          operation: "diff",
          scope: "working-tree",
          paths: ["code.js"],
        },
        guard,
      ),
    ).toMatchObject({ kind: "diff" });
    expect(
      await gitService.execute(
        {
          action: "git",
          actionId: "stage",
          idempotencyKey: "stage",
          operation: "stage",
          phase: "propose",
          paths: ["code.js"],
        },
        guard,
      ),
    ).toMatchObject({
      kind: "stage",
      status: "blocked",
      reason: "unsupported-transformation",
      cause: "attribute-filter",
    });
    // #4491: the closed cause rides on the existing activity-log line, with no path or value.
    const refused = events.find(
      (event) => event.op === "git.runtime-action" && event.extra?.phase === "stage-propose",
    )?.extra;
    expect(refused).toMatchObject({
      state: "blocked",
      reason: "unsupported-transformation",
      stageCause: "attribute-filter",
    });
    expect(JSON.stringify(refused)).not.toContain("code.js");
    expect(existsSync(join(root, "filter-ran"))).toBe(false);
  });
  it("refuses stale stage bytes, expired approvals and cancelled stage effects", async () => {
    git(["reset", "--mixed", "HEAD"]);
    const gitService = new RuntimeGitService({
      ...options,
      mode: (): "autonomous-delivery" => "autonomous-delivery",
      invalidateVerification: (): void => {
        service.invalidate();
      },
    });
    const guard = { check: (): boolean => true };
    const proposal = await gitService.execute(
      {
        action: "git",
        actionId: "stage",
        idempotencyKey: "stage",
        operation: "stage",
        phase: "propose",
        paths: ["code.js"],
      },
      guard,
    );
    if (proposal.kind !== "stage") throw new Error("missing stage proposal");
    const index = git(["write-tree"]);
    writeFileSync(join(root, "code.js"), "export const value = 3;\n");
    expect(
      await gitService.execute(
        {
          action: "git",
          actionId: "execute",
          idempotencyKey: "execute",
          operation: "stage",
          phase: "execute",
          proposalId: proposal.proposalId,
        },
        guard,
      ),
    ).toMatchObject({ status: "drift" });
    expect(git(["write-tree"])).toBe(index);
    now += GOVERNED_TOOL_HUMAN_DECISION_WAIT_MS + 1;
    expect(gitService.issueApproval(proposal.proposalId)).toBeUndefined();
    expect(
      await gitService.execute(
        {
          action: "git",
          actionId: "cancelled",
          idempotencyKey: "cancelled",
          operation: "stage",
          phase: "execute",
          proposalId: proposal.proposalId,
        },
        guard,
        AbortSignal.abort(),
      ),
    ).toEqual({ kind: "refused", reason: "authority-revoked" });
    expect(git(["write-tree"])).toBe(index);
    expect(events).toContainEqual(
      expect.objectContaining({
        op: "git.runtime-action",
        correlationId: "verified-commit-test",
        extra: {
          completeness: "complete",
          loss: "none",
          phase: "stage-execute",
          runId: "run-1",
          state: "refused",
          reason: "signal-aborted",
        },
      }),
    );
  });

  it.each(["governed-assist", "supervised-coding", "autonomous-delivery"] as const)(
    "stages the exact selected candidate through the facade in %s",
    // eslint-disable-next-line complexity -- this is the exhaustive three-mode behavior matrix
    async (mode) => {
      git(["reset", "--mixed", "HEAD"]);
      const gitService = new RuntimeGitService({
        ...options,
        mode: (): typeof mode => mode,
        invalidateVerification: (): void => {
          service.invalidate();
        },
      });
      const fixture = commitFacadeFixture({
        service,
        gitService,
        root,
        mode,
        live: () => live,
        report,
      });
      const invoke = (body: Record<string, unknown>): ReturnType<typeof fixture.facade.execute> =>
        fixture.facade.execute({
          capability: "test-capability",
          body: JSON.stringify({
            action: "git",
            actionId: `action-${Object.keys(body).join("-")}-${String(body.phase)}`,
            idempotencyKey: JSON.stringify(body),
            ...body,
          }),
        });
      const status = await invoke({ operation: "status" });
      expect(status).toMatchObject({
        status: "completed",
        git: { kind: "status", changes: [{ path: "code.js", unstaged: true }] },
      });
      const diff = await invoke({ operation: "diff", scope: "working-tree", paths: ["code.js"] });
      expect(diff).toMatchObject({
        status: "completed",
        git: { kind: "diff", diff: { files: [{ path: "code.js" }], truncated: false } },
      });
      const pendingStage = invoke({ operation: "stage", phase: "propose", paths: ["code.js"] });
      if (mode === "governed-assist") {
        await vi.waitFor(
          () => {
            expect(fixture.events.at(-1)?.permissionRequest?.actionKind).toBe("git-stage");
          },
          { timeout: 5_000 },
        );
        const pendingId = fixture.events.at(-1)?.permissionRequest?.requestId;
        if (pendingId === undefined) throw new Error("stage permission missing");
        expect(fixture.bridge.issueStage?.("foreign-run", pendingId)).toBeUndefined();
        expect(fixture.bridge.issueStage?.("run-1", pendingId)).toBeDefined();
        expect(fixture.bridge.issueStage?.("run-1", pendingId)).toBeUndefined();
      }
      const proposed = await pendingStage;
      if (!("git" in proposed) || proposed.git.kind !== "stage")
        throw new Error("stage proposal missing");
      const id = proposed.git.proposalId;
      expect(proposed.git.status).toBe("ready");
      if (mode === "governed-assist") {
        expect(fixture.events.at(-1)).toMatchObject({
          kind: "permission-requested",
          permissionRequest: { actionKind: "git-stage", requestId: id },
        });
      }
      const staged = await invoke({ operation: "stage", phase: "execute", proposalId: id });
      expect(staged).toMatchObject({
        status: "completed",
        git: { kind: "stage", status: "succeeded", reason: "none" },
      });
      expect(git(["show", ":code.js"])).toBe("export const value = 2;");
      const completed = events.find(
        (event) => event.op === "git.runtime-action" && event.extra?.phase === "stage-execute",
      );
      expect(completed).toMatchObject({ correlationId: "verified-commit-test" });
      expect(redactLogFields(completed?.extra)).toMatchObject({
        phase: "stage-execute",
        runId: "run-1",
        state: "succeeded",
        reason: "none",
        pathCount: 1,
      });
      expect(JSON.stringify(events)).not.toContain("export const");
      expect(gitService.review(id)).toBeUndefined();
    },
  );

  // Owner audit batch 5, item 4 / today's security review (head 02785dbd): `executeOne` used to
  // consume the one-use commit approval BEFORE the unresolved-conflict-marker check that can
  // legitimately block the commit, so a legitimate block burned the approval and the operator had
  // to re-propose and re-approve. Mirrors commitRoutes.ts's own ordering (message policy, THEN
  // conflict markers, THEN `resolveGitDeliveryApprovalRequirement` consumes) — every pre-commit
  // validation that can block runs before the approval is spent.
  it("keeps the one-use commit approval intact when unresolved conflict markers legitimately block execute()", async () => {
    let blocking = true;
    service = createVerifiedCommitService({
      ...options,
      execution: {
        ...options.execution,
        conflictMarkerReader: (): Promise<number> => Promise.resolve(blocking ? 1 : 0),
      },
    });
    const id = await verifiedProposal();
    const approval = await claim(id);
    const blocked = await service.execute(id, approval);
    expect(blocked).toMatchObject({ status: "blocked", reason: "conflict-markers" });
    expect(git(["rev-list", "--count", "dev..HEAD"])).toBe("0");
    // The approval was never spent by the legitimate block: the SAME one-use claim still redeems
    // the SAME proposal once the conflict is resolved, with no re-propose/re-approve round trip.
    expect(service.matchesApproval(id, approval)).toBe(true);
    blocking = false;
    const result = await service.execute(id, approval);
    expect(result?.status).toBe("succeeded");
    expect(git(["rev-list", "--count", "dev..HEAD"])).toBe("1");
  });

  // #3384 F4 residual (wave-3 audit): the test above pins `execute()`'s own already-correct order,
  // but the admission-gated path actually wired through the tool facade --
  // codingToolAuthorityPort.ts's `finishAdmission` -> productionManagedWorktreeTools.ts's
  // `runCommitRequest` -- used to call `consumeCommit` (spending the one-use approval) at
  // admission time, strictly BEFORE this preflight block could run. A legitimate block on that
  // path burned the approval anyway, forcing a re-propose/re-approve round trip the direct-`execute`
  // pin above could not catch. This proves the SAME bridge-issued approval survives a
  // conflict-marker block reached through the real tool-authority admission path.
  it("keeps a bridge-issued commit approval redeemable across a conflict-marker block reached through the tool-authority admission path", async () => {
    let blocking = true;
    service = createVerifiedCommitService({
      ...options,
      execution: {
        ...options.execution,
        conflictMarkerReader: (): Promise<number> => Promise.resolve(blocking ? 1 : 0),
      },
    });
    const { facade, bridge, verification } = commitFacadeFixture({
      service,
      root,
      mode: "autonomous-delivery",
      live: () => live,
      report,
    });
    const invoke = (body: unknown): ReturnType<typeof facade.execute> =>
      facade.execute({ capability: "server-capability", body: JSON.stringify(body) });
    expect((await invoke(verification)).status).toBe("completed");
    const proposed = await invoke({
      action: "delivery",
      intent: "commit",
      phase: "propose",
      actionId: "propose-block-1",
      idempotencyKey: "propose-block-1",
      message: "feat: conflict-blocked runtime commit",
    });
    if (!("verifiedCommit" in proposed))
      throw new Error("receipt missing from runtime observation");
    const id = proposed.verifiedCommit.proposalId;
    expect(bridge.issueCommit?.("run-1", id)).toBeDefined();
    const execute = {
      action: "delivery",
      intent: "commit",
      phase: "execute",
      proposalId: id,
      actionId: "commit-block-1",
      idempotencyKey: "commit-block-1",
    };
    const blocked = await invoke(execute);
    expect(blocked).toMatchObject({
      status: "completed",
      verifiedCommit: { status: "blocked", reason: "conflict-markers" },
    });
    expect(git(["rev-list", "--count", "dev..HEAD"])).toBe("0");
    // The admission-consumed lease bug (#3384 F4) would have burned the approval on this
    // legitimate block; the SAME bridge-issued approval still matches the SAME proposal.
    expect(service.matchesApproval(id)).toBe(true);
    blocking = false;
    const result = await invoke({
      ...execute,
      actionId: "commit-block-2",
      idempotencyKey: "commit-block-2",
    });
    expect(result).toMatchObject({
      status: "completed",
      verifiedCommit: { status: "succeeded", headSha: git(["rev-parse", "HEAD"]) },
    });
    expect(git(["rev-list", "--count", "dev..HEAD"])).toBe("1");
  });

  // Owner audit batch 5, item 5 / today's security review: a frozen runtime-authority/workspace
  // binding captured at propose time can make a later persistence attempt throw for a stale
  // proposal; `record()`'s own recovery-path call was unguarded, so a persistence rejection could
  // cascade into an uncaught rejection out of execute()/executeApproved() instead of a closed
  // result. Latent today (nothing mutates the frozen binding columns post-insert), fixed proactively.
  //
  // Review finding (comment 3941793530, #3384 audit): this used to also cover a real bug, not just
  // the latent one above. `executeConsumed()` called `record()` for the pre-effect write-ahead
  // marker and discarded its return value, so a persistence failure here still fell through to
  // `mutate()` and committed anyway — a crash right after left `reconcile()` with no durable
  // recovery-required receipt to inspect. Every persist call throws for the whole test, so this is
  // the pre-effect case: the write-ahead marker itself never reaches durable storage, and the fix
  // must stop before the Git mutation ever runs. HEAD staying put is the assertion that would have
  // failed against the pre-fix code.
  it("fails closed with a recovery-required result and a body-free log line when persisting the outcome throws", async () => {
    let rejectPersist = false;
    const realSnapshots = options.snapshots;
    service = createVerifiedCommitService({
      ...options,
      snapshots: {
        ...realSnapshots,
        recordVerifiedCommit: (result): ReturnType<typeof realSnapshots.recordVerifiedCommit> => {
          if (rejectPersist) throw new Error("snapshot store unavailable");
          return realSnapshots.recordVerifiedCommit(result);
        },
      },
    });
    const id = await verifiedProposal();
    const approval = await claim(id);
    const head = git(["rev-parse", "HEAD"]);
    rejectPersist = true;
    await expect(service.execute(id, approval)).resolves.toMatchObject({
      status: "recovery-required",
      reason: "execution-uncertain",
    });
    // Pre-effect: the write-ahead marker could not be persisted, so the Git mutation must never
    // have run. Before the fix this failed: HEAD advanced even though no recovery-required receipt
    // was ever durably stored.
    expect(git(["rev-parse", "HEAD"])).toBe(head);
    const failure = events.find((event) => event.extra?.phase === "persist-failed");
    expect(failure).toMatchObject({
      op: "git.verified-commit",
      level: "warn",
      errorKind: "internal",
      correlationId: "verified-commit-test",
      extra: { effectPhase: "pre-effect" },
    });
    expect(JSON.stringify(events)).not.toContain("snapshot store unavailable");
  });

  // Same review finding, the post-effect half: the write-ahead marker persists fine (1st call), the
  // Git mutation runs, and only the terminal-result persist (2nd call) fails. Unlike the pre-effect
  // case above, the effect already happened — this must still resolve recovery-required (so a
  // caller never mistakes it for success) but HEAD has legitimately moved, and the log line must
  // say `post-effect`, not `pre-effect`, so an operator reading the activity log per AGENTS.md §8
  // knows a mutation may need reconciliation rather than assuming none was ever attempted.
  it("stays fail-closed as recovery-required, with the mutation already applied, when persistence fails AFTER the Git effect", async () => {
    let persistCalls = 0;
    const realSnapshots = options.snapshots;
    service = createVerifiedCommitService({
      ...options,
      snapshots: {
        ...realSnapshots,
        recordVerifiedCommit: (result): ReturnType<typeof realSnapshots.recordVerifiedCommit> => {
          persistCalls += 1;
          if (persistCalls === 2) throw new Error("snapshot store unavailable");
          return realSnapshots.recordVerifiedCommit(result);
        },
      },
    });
    const id = await verifiedProposal();
    const approval = await claim(id);
    const head = git(["rev-parse", "HEAD"]);
    // `propose()` already persisted the "approval-required" result once; only count persist calls
    // made from inside `execute()` itself (call 1 = pre-effect write-ahead, call 2 = post-effect
    // terminal result).
    persistCalls = 0;
    await expect(service.execute(id, approval)).resolves.toMatchObject({
      status: "recovery-required",
      reason: "execution-uncertain",
    });
    // Post-effect: the write-ahead marker persisted (call 1), so the mutation was allowed to run,
    // and it did — HEAD moved even though the terminal persist (call 2) then failed.
    expect(git(["rev-parse", "HEAD"])).not.toBe(head);
    const failures = events.filter((event) => event.extra?.phase === "persist-failed");
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatchObject({
      op: "git.verified-commit",
      level: "warn",
      errorKind: "internal",
      correlationId: "verified-commit-test",
      extra: { effectPhase: "post-effect" },
    });
    expect(JSON.stringify(events)).not.toContain("snapshot store unavailable");
  });

  // Same bug class as the recovery-path fix above, at reconcile()'s own direct
  // `snapshots.recordVerifiedCommit` call (never routed through `record()`).
  it("fails closed instead of throwing when reconcile cannot persist the recovered outcome", async () => {
    const id = await verifiedProposal();
    const approval = await claim(id);
    const completed = await service.execute(id, approval);
    if (completed === undefined) throw new Error("receipt unavailable");
    const { headSha, committedTreeDigest, ...binding } = completed;
    expect(headSha).toBe(git(["rev-parse", "HEAD"]));
    expect(committedTreeDigest).toBe(completed.stagedTreeDigest);
    options.snapshots.recordVerifiedCommit({
      ...binding,
      status: "recovery-required",
      reason: "execution-uncertain",
    });
    service = createVerifiedCommitService({
      ...options,
      snapshots: {
        ...options.snapshots,
        recordVerifiedCommit: (): never => {
          throw new Error("snapshot store unavailable");
        },
      },
    });
    await expect(service.reconcile()).resolves.toMatchObject({
      status: "recovery-required",
      reason: "execution-uncertain",
    });
    const failure = events.find((event) => event.extra?.phase === "persist-failed");
    expect(failure).toMatchObject({
      op: "git.verified-commit",
      level: "warn",
      errorKind: "internal",
      correlationId: "verified-commit-test",
    });
    expect(JSON.stringify(events)).not.toContain("snapshot store unavailable");
  });
});

// Run 6 (2026-09-10): the target repository tracked `.idea/.gitignore`; the raw status reader marked
// the deny-listed path as truncation, the commit facts refused the snapshot as incomplete, and every
// verification of the run failed. Deny-listed paths are excluded, counted and recorded body-free.
describe("deny-listed paths in the run's repository", () => {
  it("keeps status and commit facts readable and records the exclusion count", async () => {
    // The fixture's staged code.js lands in this commit together with the tracked IDE metadata;
    // a fresh unstaged edit and an untracked (not git-ignored) `.idea/misc.xml` follow.
    mkdirSync(join(root, ".idea"));
    writeFileSync(join(root, ".idea", ".gitignore"), "shelf/\n");
    git(["add", ".idea/.gitignore"]);
    git(["commit", "-qm", "ide metadata"]);
    writeFileSync(join(root, ".idea", "misc.xml"), "<project/>\n");
    writeFileSync(join(root, "code.js"), "export const value = 3;\n");
    const execution = options.execution ?? {};

    const status = await runtimeGitStatus(context(), execution);
    expect(status.truncated).toBe(false);
    expect(status.changes.map((change) => change.path)).toEqual(["code.js"]);
    expect(JSON.stringify(status)).not.toContain(".idea");

    const facts = await readVerifiedCommitFacts(context(), execution);
    expect(facts.head.kind).toBe("born");
    expect(facts.head.kind === "born" ? facts.head.sha : "").toMatch(/^[a-f0-9]{40}$/u);

    const exclusions = events.filter(
      (event) => event.op === "git.raw-status.denied-paths-excluded",
    );
    expect(exclusions).toHaveLength(2);
    expect(exclusions[0]).toMatchObject({
      category: "security",
      correlationId: "verified-commit-test",
      extra: { deniedPathCount: 2 },
    });
    const persisted = expectActivityLogProof(
      "git.raw-status.denied-paths-excluded.emitted-line",
      formatActivityLogProofLine(exclusions[0] ?? {}),
    );
    expect(persisted).toMatchObject({ deniedPathCount: 2 });
  });

  // A nested repository is one untracked directory to Git (`?? vendor/`). It never expands into the
  // raw changes, yet it lies outside the reviewed candidate exactly as an untracked file does, so it
  // keeps the candidate from being clean and is named, unexpanded, among the blocking paths.
  it("does not call a candidate clean beside an untracked nested repository", async () => {
    const execution = options.execution ?? {};
    expect((await readVerifiedCommitFacts(context(), execution)).clean).toBe(true);
    const nested = join(root, "vendor");
    mkdirSync(nested);
    execFileSync("git", ["init", "-q"], { cwd: nested });
    writeFileSync(join(nested, "inner.txt"), "inner\n");

    const facts = await readVerifiedCommitFacts(context(), execution);
    expect(facts.clean).toBe(false);
    expect(facts.blocking).toMatchObject({
      unstagedCount: 0,
      untrackedCount: 1,
      untracked: ["vendor/"],
    });
  });
});

describe("a converted file staged without stat data", () => {
  it("names why an undecidable port could not answer", () => {
    const execution = options.execution ?? {};
    events.length = 0;

    logStagedConversion(execution, "verified-commit-test", {
      convertible: 1000,
      batches: 1,
      settledClean: 0,
      attributeSplitCount: 0,
      hashBudgetExhaustedCount: 0,
      outcome: "undecidable",
      reason: "attributes-truncated",
    });

    const settled = events.filter((event) => event.op === "git.raw-status.conversion-settled");
    expect(settled).toHaveLength(1);
    expect(settled[0]).toMatchObject({
      extra: { convertible: 1000, outcome: "undecidable", reason: "attributes-truncated" },
    });
    expectActivityLogProof(
      "git.raw-status.conversion-settled.emitted-line",
      formatActivityLogProofLine(settled[0] ?? {}),
    );
  });

  it("records a failing staged-object port as a classified failure line", () => {
    const execution = options.execution ?? {};
    events.length = 0;

    logStagedConversion(execution, "verified-commit-test", {
      convertible: 3,
      batches: 1,
      settledClean: 0,
      attributeSplitCount: 2,
      hashBudgetExhaustedCount: 5,
      outcome: "error",
      error: Object.assign(new Error("hash failed"), { code: "ENOENT" }),
    });

    const failed = events.filter((event) => event.op === "git.raw-status.conversion-failed");
    expect(failed).toHaveLength(1);
    expect(failed[0]).toMatchObject({
      category: "diagnostic",
      level: "warn",
      correlationId: "verified-commit-test",
      extra: {
        convertible: 3,
        batches: 1,
        settledClean: 0,
        attributeSplitCount: 2,
        hashBudgetExhaustedCount: 5,
      },
    });
    expect(failed[0]?.errorKind).toEqual(expect.any(String));
    expect(failed[0]?.extra).toMatchObject({ errorClass: "Error" });
    expect(failed[0]?.extra?.frames).toEqual(expect.any(Array));
    const persisted = expectActivityLogProof(
      "git.raw-status.conversion-failed.emitted-line",
      formatActivityLogProofLine(failed[0] ?? {}),
    );
    expect(persisted).toMatchObject({
      convertible: 3,
      batches: 1,
      settledClean: 0,
      attributeSplitCount: 2,
      hashBudgetExhaustedCount: 5,
    });
  });

  it("reads as clean in the working tree and records the settlement under the run's correlation", async () => {
    git(["config", "core.autocrlf", "true"]);
    writeFileSync(join(root, "crlf.txt"), "one\r\ntwo\r\n");
    git(["add", "crlf.txt"]);
    // A later mtime defeats the stat shortcut, as Windows' stat data does.
    const later = new Date(Date.now() + 5000);
    utimesSync(join(root, "crlf.txt"), later, later);
    const execution = options.execution ?? {};
    events.length = 0;

    const status = await runtimeGitStatus(context(), execution);
    expect(status.changes.filter((change) => change.path === "crlf.txt")).toEqual([
      expect.objectContaining({ staged: true, unstaged: false }),
    ]);

    const settled = events.filter((event) => event.op === "git.raw-status.conversion-settled");
    expect(settled).toHaveLength(1);
    expect(settled[0]).toMatchObject({
      category: "process",
      correlationId: "verified-commit-test",
      extra: { convertible: 1, batches: 1, settledClean: 1, outcome: "answered" },
    });
    const persisted = expectActivityLogProof(
      "git.raw-status.conversion-settled.emitted-line",
      formatActivityLogProofLine(settled[0] ?? {}),
    );
    expect(persisted).toMatchObject({ convertible: 1, settledClean: 1, outcome: "answered" });
    // W-4: where the time went, and how many Git processes the operation had started by then.
    expect(persisted.gitSpawnCount).toBeGreaterThan(0);
    for (const field of ["listingMs", "scanMs", "settleMs"])
      expect(persisted[field]).toEqual(expect.any(Number));
  });
});

// #4491: the Workbench could never make the first commit of a fresh repository: the facts read threw
// `git-raw-unborn-head`, which the proof classifier treats as permanent. An unborn branch is now an
// explicit state end to end. `checkout --orphan` keeps the fixture's staged file and unborns HEAD.
describe("the first commit of an unborn branch through the verified flow", () => {
  function unbornContext(): VerifiedCommitRunContext {
    return { ...context(), baseRef: "fresh", headRef: "fresh" };
  }
  beforeEach(() => {
    git(["checkout", "-q", "--orphan", "fresh"]);
    service = createVerifiedCommitService({ ...options, context: unbornContext });
  });

  it("reads status, facts and the staged diff of the unborn branch", async () => {
    const execution = options.execution ?? {};
    const status = await runtimeGitStatus(unbornContext(), execution);
    expect(status).toMatchObject({ kind: "status", head: "unborn", branch: "fresh" });
    expect(status).not.toHaveProperty("headSha");
    expect(status.changes.map((change) => `${change.indexStatus} ${change.path}`)).toEqual([
      "A code.js",
    ]);
    const facts = await readVerifiedCommitFacts(unbornContext(), execution);
    expect(facts.head).toEqual({ kind: "unborn", branch: "fresh", objectIdLength: 40 });
    expect(facts.base).toEqual(facts.head);
    const diff = await runtimeGitDiff(unbornContext(), execution, "staged", ["code.js"]);
    expect(diff.files.map((file) => [file.path, file.status])).toEqual([["code.js", "added"]]);
  });
  it("proposes, approves and commits a root commit that records the zero parent", async () => {
    const proposalId = await verifiedProposal();
    const approval = await claim(proposalId);
    const result = await service.execute(proposalId, approval);
    expect(result?.status, JSON.stringify(events)).toBe("succeeded");
    expect(isVerifiedCommitResult(result)).toBe(true);
    expect(result?.parentSha).toBe(gitZeroObjectId(40));
    expect(result?.headSha).toBe(git(["rev-parse", "HEAD"]));
    expect(git(["rev-list", "--parents", "-n", "1", "HEAD"])).toBe(git(["rev-parse", "HEAD"]));
    expectLastCommitSigned();
  });
  it("refuses the approved root commit when the branch was born after the review", async () => {
    const proposalId = await verifiedProposal();
    const approval = await claim(proposalId);
    git(["update-ref", "refs/heads/fresh", git(["rev-parse", "dev"])]);
    const result = await service.execute(proposalId, approval);
    expect(result?.status).not.toBe("succeeded");
    expect(git(["rev-parse", "HEAD"])).toBe(git(["rev-parse", "dev"]));
  });
});

// #4491: `main` is protected, so the first commit of a fresh `git init` on its unborn `main` is refused
// and the model is told to make a task branch. From an unborn HEAD that is `git switch -c`: HEAD is
// re-pointed at the new unborn branch, the root commit lands there and `main` stays unborn.
describe("the first commit of a repository whose unborn branch is protected", () => {
  const unbornMain = (): VerifiedCommitRunContext => ({
    ...context(),
    baseRef: "main",
    headRef: "main",
  });
  // The run's governed task-branch record says the base had no commit when the branch was cut.
  const onTaskBranch = (): VerifiedCommitRunContext => ({
    ...context(),
    baseRef: "main",
    headRef: "feature/first",
    baseNeverBorn: true,
  });

  beforeEach(() => {
    git(["checkout", "-q", "--orphan", "main"]);
    service = createVerifiedCommitService({ ...options, context: unbornMain });
  });

  async function proposeOn(): Promise<{
    readonly status?: string | undefined;
    readonly id?: string | undefined;
  }> {
    const ticket = ticketOf(await service.beginVerification());
    if (ticket === undefined) throw new Error("verification ticket unavailable");
    expect(await service.completeVerification(ticket, report())).toBe(true);
    const proposal = await service.propose("feat: the first commit");
    return { status: proposal?.status, id: proposal?.proposalId };
  }

  it("refuses the commit on the protected branch, then commits on a task branch cut from it", async () => {
    const proposed = await proposeOn();
    expect(proposed.status).toBe("approval-required");
    const refused = await service.execute(proposed.id ?? "", await claim(proposed.id ?? ""));
    expect(refused?.status).not.toBe("succeeded");
    expect(JSON.stringify(events)).toContain("protected-branch");
    expect(git(["branch", "--list"])).toBe("codex/task\n  dev");

    const port = { admit: (): "admitted" => "admitted", adopt: (): boolean => true } as const;
    const created = await runTaskBranch({
      context: unbornMain(),
      mutationDeps: options.mutationDeps,
      execution: options.execution ?? {},
      port,
      headSha: gitZeroObjectId(40),
      branchName: "feature/first",
    });
    expect(created).toMatchObject({ status: "succeeded", branch: "feature/first" });
    expect(git(["symbolic-ref", "HEAD"])).toBe("refs/heads/feature/first");
    expect(git(["branch", "--list", "main", "feature/first"])).toBe("");

    service = createVerifiedCommitService({ ...options, context: onTaskBranch });
    const proposalId = await verifiedProposal();
    const result = await service.execute(proposalId, await claim(proposalId));
    expect(result?.status, JSON.stringify(events)).toBe("succeeded");
    expect(git(["rev-parse", "feature/first"])).toBe(git(["rev-parse", "HEAD"]));
    expect(git(["rev-list", "--parents", "-n", "1", "HEAD"])).toBe(git(["rev-parse", "HEAD"]));
    expect(git(["branch", "--list", "main"])).toBe("");
  });

  it("refuses a second commit whose base is gone and was never recorded as unborn", async () => {
    await runTaskBranch({
      context: unbornMain(),
      mutationDeps: options.mutationDeps,
      execution: options.execution ?? {},
      port: { admit: () => "admitted", adopt: () => true },
      headSha: gitZeroObjectId(40),
      branchName: "feature/first",
    });
    service = createVerifiedCommitService({ ...options, context: onTaskBranch });
    const proposalId = await verifiedProposal();
    expect((await service.execute(proposalId, await claim(proposalId)))?.status).toBe("succeeded");
    // The task branch now has a commit; the same base with no record is a deleted branch.
    writeFileSync(join(root, "code.js"), "export const value = 3;\n");
    git(["add", "code.js"]);
    const unrecorded = (): VerifiedCommitRunContext => ({
      ...context(),
      baseRef: "main",
      headRef: "feature/first",
    });
    service = createVerifiedCommitService({ ...options, context: unrecorded });
    await expect(verifiedProposal()).rejects.toThrow();
    expect(git(["rev-list", "--count", "HEAD"])).toBe("1");
  });

  it("refuses to create the branch when the unborn branch moved since the review", async () => {
    git(["update-ref", "refs/heads/main", git(["rev-parse", "dev"])]);
    const created = await runTaskBranch({
      context: unbornMain(),
      mutationDeps: options.mutationDeps,
      execution: options.execution ?? {},
      port: { admit: () => "admitted", adopt: () => true },
      headSha: gitZeroObjectId(40),
      branchName: "feature/first",
    });
    expect(created.status).not.toBe("succeeded");
    expect(git(["symbolic-ref", "HEAD"])).toBe("refs/heads/main");
  });

  it("puts HEAD back on the unborn branch when the run cannot adopt the new one", async () => {
    const created = await runTaskBranch({
      context: unbornMain(),
      mutationDeps: options.mutationDeps,
      execution: options.execution ?? {},
      port: { admit: () => "admitted", adopt: () => false },
      headSha: gitZeroObjectId(40),
      branchName: "feature/first",
    });
    expect(created).toMatchObject({ status: "failed", reason: "rebind-failed" });
    expect(git(["symbolic-ref", "HEAD"])).toBe("refs/heads/main");
  });
});

// An interrupted commit is reconciled from the live objects. When the branch is its own base the new
// commit has replaced the base the receipt recorded, which for a root commit is the zero id.
describe("reconciling an interrupted commit on a branch that is its own base", () => {
  async function interrupted(headRef: string, baseRef: string): Promise<VerifiedCommitResult> {
    const own = (): VerifiedCommitRunContext => ({ ...context(), baseRef, headRef });
    service = createVerifiedCommitService({ ...options, context: own });
    const proposalId = await verifiedProposal();
    const result = await service.execute(proposalId, await claim(proposalId));
    if (result?.status !== "succeeded") throw new Error("the commit did not land");
    const { headSha: _headSha, committedTreeDigest: _tree, ...receipt } = result;
    return { ...receipt, status: "recovery-required", reason: "execution-uncertain" };
  }
  it("reconciles the root commit of an unborn branch", async () => {
    git(["checkout", "-q", "--orphan", "fresh"]);
    const receipt = await interrupted("fresh", "fresh");
    expect(receipt.baseSha).toBe(gitZeroObjectId(40));
    const own = { ...context(), baseRef: "fresh", headRef: "fresh" };
    await expect(
      reconcileVerifiedCommit(receipt, own, options.execution ?? {}),
    ).resolves.toMatchObject({
      status: "succeeded",
      reason: "completed",
      headSha: git(["rev-parse", "HEAD"]),
    });
  });
  it("reconciles a born commit on its own base branch", async () => {
    const receipt = await interrupted("codex/task", "codex/task");
    const own = { ...context(), baseRef: "codex/task", headRef: "codex/task" };
    await expect(
      reconcileVerifiedCommit(receipt, own, options.execution ?? {}),
    ).resolves.toMatchObject({ status: "succeeded", headSha: git(["rev-parse", "HEAD"]) });
  });
  it("leaves a receipt whose commit is not the branch's one unreconciled", async () => {
    git(["checkout", "-q", "--orphan", "fresh"]);
    const receipt = await interrupted("fresh", "fresh");
    const own = { ...context(), baseRef: "fresh", headRef: "fresh" };
    const wrong = { ...receipt, messageDigest: "c".repeat(64) };
    await expect(
      reconcileVerifiedCommit(wrong, own, options.execution ?? {}),
    ).resolves.toMatchObject({ status: "recovery-required" });
  });
});
