import { allowUnguardedForTest } from "../test-support/unguarded-choice.js";
import { observedFailureQuery } from "../../../../tests/support/observed-failure-query.js";
// Issue #2211 — VerificationRunnerManager unit tests. The execution port is injected (a canned
// report/probe), so the manager exercises the real discovery + trust gate + plan composition +
// content-free lifecycle streaming without a real spawn. Route-level coverage lives in
// verificationRoutes.test.ts.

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
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPairingHold } from "../coding-app-session/pairingHold.js";
import type {
  EditorVerificationEvent,
  VerificationKind,
  VerificationPlan,
  VerificationReport,
  VerificationResult,
  VerificationStatus,
} from "@oscharko-dev/keiko-contracts";
import { createInMemoryEvidenceStore, type EvidenceStore } from "@oscharko-dev/keiko-evidence";
import { createInMemoryUiStore, type UiStore } from "../store/index.js";
import {
  executeVerificationEnforced,
  type ExecuteVerificationResult,
  type TimedNetworkIsolationProbe,
} from "./verificationExecution.js";
import * as sandbox from "@oscharko-dev/keiko-sandbox";
import * as tools from "@oscharko-dev/keiko-tools";
import {
  WindowsStepToolchainError,
  WindowsStepUnavailableError,
} from "@oscharko-dev/keiko-tools/internal/exec";
import {
  DEFAULT_VERIFICATION_LIMITS,
  ISOLATION_UNAVAILABLE_DENIAL_PREFIX,
  runVerification,
  mavenTestArguments,
  SCRIPT_BINDING_OUTCOMES,
  scriptTableDigest,
  SCRIPTS_CHANGED_DENIAL_PREFIX,
  type VerificationStepOutput,
} from "@oscharko-dev/keiko-verification";
import {
  createVerificationRunnerManager,
  SCRIPT_BINDING_VALUES,
  verificationPlanDigest,
  decideScriptTrust,
  type VerificationCommandPreview,
  type VerificationExecutePort,
  type VerificationPreviewInput,
  type VerificationRunInput,
  type VerificationRunnerManager,
  type VerificationRunnerManagerOptions,
  type VerificationRunnerWorkspaceTrustDecider,
} from "./verificationRunner.js";
import {
  VerificationPlanChangedError,
  VerificationRunnerError,
} from "./verificationRunnerErrors.js";
import type { ServerDiagnosticRecord } from "../diagnostics-log.js";
import { deferred } from "../_support.js";
import { nodeWorkspaceFs } from "@oscharko-dev/keiko-workspace/internal/fs";
import { isVerificationDependencySummary } from "@oscharko-dev/keiko-contracts/runtime/verification";
import type { WorkspaceFs } from "@oscharko-dev/keiko-workspace";
import type { WorkspaceRootAccess } from "../task-workspace/workspace-root-access.js";
import type { ServerLogEvent } from "../observability/index.js";
import { MAX_LOG_LINE_BYTES } from "@oscharko-dev/keiko-activity-log";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../../tests/support/activity-log-proof.js";

// The person allowed checks without the Windows sandbox, unless a test asks first.
beforeEach(() => {
  allowUnguardedForTest("check");
});

const PACKAGE_JSON = JSON.stringify({
  name: "fixture",
  scripts: { typecheck: "tsc --noEmit", lint: "eslint .", test: "vitest run" },
  devDependencies: { vitest: "^1.0.0" },
});

function counts(
  over: Partial<Record<VerificationStatus, number>>,
): Record<VerificationStatus, number> {
  return {
    passed: 0,
    failed: 0,
    skipped: 0,
    denied: 0,
    "timed-out": 0,
    cancelled: 0,
    "resource-exceeded": 0,
    ...over,
  };
}

function report(kinds: readonly VerificationKind[]): VerificationReport {
  const results = kinds.map((kind): VerificationResult => ({
    kind,
    scriptName: undefined,
    command: "npm",
    args: [],
    status: "failed",
    exitCode: 1,
    signal: null,
    durationMs: 5,
    truncated: false,
    redacted: true,
    // Deliberately secret-looking: it must NEVER appear on a non-terminal SSE event (AC7).
    outputSummary: "SENSITIVE-LOOKING command output that must not reach a lifecycle event",
    appliedLimits: [],
  }));
  return {
    workspaceRoot: "/ws",
    results,
    overallStatus: "failed",
    startedAtMs: 1,
    durationMs: 5,
    counts: counts({ failed: kinds.length }),
  };
}

interface FakePort {
  readonly port: VerificationExecutePort;
  readonly correlationIds: (string | undefined)[];
  readonly fileSystems: (WorkspaceFs | undefined)[];
  calls: number;
}

const DEFAULT_EXECUTION: Omit<ExecuteVerificationResult, "report"> = {
  probe: { available: true, backend: "test-backend" },
};

function fakePort(
  rep: VerificationReport,
  waitForAbort = false,
  execution: Omit<ExecuteVerificationResult, "report"> = DEFAULT_EXECUTION,
): FakePort {
  const state: FakePort = {
    calls: 0,
    correlationIds: [],
    fileSystems: [],
    port: async (args): Promise<ExecuteVerificationResult> => {
      state.calls += 1;
      state.correlationIds.push(args.correlationId);
      state.fileSystems.push(args.fs);
      if (waitForAbort && !args.signal.aborted) {
        await new Promise<void>((resolve) => {
          args.signal.addEventListener(
            "abort",
            () => {
              resolve();
            },
            { once: true },
          );
        });
      }
      return { report: rep, ...execution };
    },
  };
  return state;
}

// Subscribes and resolves `done` when a terminal event (completed/cancelled/failed) arrives.
function collect(manager: ReturnType<typeof createVerificationRunnerManager>): {
  events: EditorVerificationEvent[];
  done: Promise<void>;
} {
  const events: EditorVerificationEvent[] = [];
  let resolveDone!: () => void;
  const done = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });
  manager.subscribe((event) => {
    events.push(event);
    if (
      event.kind === "run-completed" ||
      event.kind === "run-cancelled" ||
      event.kind === "run-failed"
    ) {
      resolveDone();
    }
  });
  return { events, done };
}

let workspaceRoot: string;
let store: UiStore;
let evidenceStore: EvidenceStore;

beforeEach(() => {
  workspaceRoot = mkdtempSync(join(tmpdir(), "keiko-verify-"));
  writeFileSync(join(workspaceRoot, "package.json"), PACKAGE_JSON, "utf8");
  mkdirSync(join(workspaceRoot, "src"), { recursive: true });
  writeFileSync(join(workspaceRoot, "src", "a.test.ts"), "test('x', () => {});\n", "utf8");
  store = createInMemoryUiStore();
  store.createProject(workspaceRoot, "fixture");
  evidenceStore = createInMemoryEvidenceStore();
});

afterEach(() => {
  store.close();
  rmSync(workspaceRoot, { recursive: true, force: true });
});

function input(over: Partial<VerificationRunInput> = {}): VerificationRunInput {
  return { projectId: workspaceRoot, kinds: ["typecheck"], ...over };
}

// Defaults to a real in-memory evidenceStore (production always configures one); tests that care
// about the no-store or write-failure paths override it explicitly.
function makeManager(
  overrides: Partial<VerificationRunnerManagerOptions> = {},
): VerificationRunnerManager {
  return createVerificationRunnerManager({ store, evidenceStore, ...overrides });
}

describe("VerificationRunnerManager — workspace-trust gate (AC3/AC4)", () => {
  it("resolves verifier metadata without scanning the repository source tree", () => {
    const visited: string[] = [];
    const manager = makeManager({
      fs: {
        ...nodeWorkspaceFs,
        readDir: (path, maximum) => {
          visited.push(path);
          return nodeWorkspaceFs.readDir(path, maximum);
        },
        iterateDirectory: (path) => {
          visited.push(path);
          const iterate = nodeWorkspaceFs.iterateDirectory;
          if (iterate === undefined) throw new TypeError("Fixture directory iterator unavailable.");
          return iterate(path);
        },
      },
    });

    expect(manager.discover(workspaceRoot).kinds).not.toHaveLength(0);
    expect(visited).not.toContain(join(realpathSync(workspaceRoot), "src"));
  });

  it("uses managed-root access for planning and execution and fails closed when denied", async () => {
    // `repositoryRoot` is production-shaped: `canonicalManagedRootAccess` sets it on EVERY granted
    // managed access, and since #3382 `WorkspaceRootAccess`'s `managed-task` member REQUIRES it, so
    // the fixture has to carry the field this root's own grant is resolved through.
    const access: WorkspaceRootAccess = {
      kind: "managed-task",
      canonicalRoot: workspaceRoot,
      fs: nodeWorkspaceFs,
      repositoryRoot: workspaceRoot,
    };
    const port = fakePort(report(["typecheck"]));
    const manager = makeManager({
      resolveWorkspaceRootAccess: () => access,
      execute: port.port,
      isWorkspaceTrustedForPackageScripts: () => true,
    });
    expect(manager.discover(workspaceRoot).kinds).not.toHaveLength(0);
    const { done } = collect(manager);
    manager.execute(input());
    await done;
    expect(port.fileSystems).toEqual([nodeWorkspaceFs]);
    expect(() =>
      makeManager({ resolveWorkspaceRootAccess: () => undefined }).discover(workspaceRoot),
    ).toThrow(expect.objectContaining({ code: "PROJECT_NOT_FOUND" }));
  });

  // Re-targeted for #3382/L-6. CodeRabbit, PR #3381 had pinned the `repositoryRoot === undefined`
  // branch — a managed worktree naming no repository used to fall through to the ORDINARY trust
  // path (`trustProjectId: projectId`, `trustBasisMatches: true`), taking its package-script
  // decision from its own unregistered root with the ADR-0147 D3 basis-equality guard skipped.
  // `WorkspaceRootAccess`'s `managed-task` member now REQUIRES `repositoryRoot`, so that shape is
  // unconstructable and the branch is gone. What the pin uniquely covered and no sibling test does
  // is the OTHER half: when the basis guard refuses script kinds, `targeted-test` — a
  // Keiko-synthesized invocation exempt from script trust — must still run, through the access
  // port. The refusal is now driven by the reachable cause (a worktree manifest that is not the
  // repository's byte-identical fact) instead of the removed one.
  it("refuses script kinds on a broken worktree trust basis, and still runs targeted-test", async () => {
    const worktreeRoot = mkdtempSync(join(tmpdir(), "keiko-verify-basis-targeted-"));
    try {
      writeFileSync(
        join(worktreeRoot, "package.json"),
        PACKAGE_JSON.replace('"typecheck"', '"typecheck-renamed"'),
        "utf8",
      );
      mkdirSync(join(worktreeRoot, "src"), { recursive: true });
      writeFileSync(join(worktreeRoot, "src", "a.test.ts"), "test('x', () => {});\n", "utf8");
      const access: WorkspaceRootAccess = {
        kind: "managed-task",
        canonicalRoot: worktreeRoot,
        fs: nodeWorkspaceFs,
        repositoryRoot: workspaceRoot,
      };
      const port = fakePort(report(["targeted-test"]));
      const manager = makeManager({
        resolveWorkspaceRootAccess: () => access,
        execute: port.port,
        isWorkspaceTrustedForPackageScripts: () => true,
      });

      expect(
        manager.discover(worktreeRoot).kinds.find((entry) => entry.kind === "typecheck")
          ?.trustState,
      ).toBe("approval-required");
      expect(() =>
        manager.execute(input({ projectId: worktreeRoot, kinds: ["typecheck"] })),
      ).toThrow(expect.objectContaining({ code: "WORKSPACE_TRUST_REQUIRED" }));
      const { done } = collect(manager);
      manager.execute(
        input({ projectId: worktreeRoot, kinds: ["targeted-test"], targetPath: "src/a.test.ts" }),
      );
      await done;
      expect(port.fileSystems).toEqual([nodeWorkspaceFs]);
    } finally {
      rmSync(worktreeRoot, { recursive: true, force: true });
    }
  });

  // A managed task worktree carries no script-trust grant of its own (production DOES register it
  // as a project row — deps.ts `ensureManagedTaskWorkspaceIdentity` — but a row is not a trust
  // decision); the root access resolver proves the root and names the repository whose grant
  // governs it. This exercises the no-row shape, where `managedAccessFor` answers instead of
  // `accessFor`; either way the decision comes from the repository, never the worktree's own root,
  // which is what refused every governed verification inside a task workspace before this
  // (workbench end-to-end run, 2026-09-03).
  it("resolves a managed task worktree without a project row and takes script trust from its repository", async () => {
    const worktreeRoot = mkdtempSync(join(tmpdir(), "keiko-verify-worktree-"));
    // A REAL, resolvable directory the production resolver would grant ORDINARY access to. The
    // fake mirrors that grant instead of answering `undefined`, so the `managed-task` kind filter
    // in `managedAccessFor` is the ONLY thing that still produces PROJECT_NOT_FOUND below. With a
    // fake that refuses the root outright the assertion passed with the filter deleted
    // (`return access;`) and pinned nothing (PR #3381 review) — and the filter is what keeps the
    // production resolver's ordinary grant for ANY existing allowed directory out of the
    // unregistered path, where `targeted-test` is not trust-gated.
    const elsewhereRoot = mkdtempSync(join(tmpdir(), "keiko-verify-elsewhere-"));
    writeFileSync(join(elsewhereRoot, "package.json"), PACKAGE_JSON, "utf8");
    try {
      writeFileSync(join(worktreeRoot, "package.json"), PACKAGE_JSON, "utf8");
      mkdirSync(join(worktreeRoot, "src"), { recursive: true });
      writeFileSync(join(worktreeRoot, "src", "a.test.ts"), "test('x', () => {});\n", "utf8");
      const port = fakePort(report(["typecheck"]));
      const trustChecks: string[] = [];
      const manager = makeManager({
        resolveWorkspaceRootAccess: (root): WorkspaceRootAccess | undefined =>
          root === worktreeRoot
            ? {
                kind: "managed-task",
                canonicalRoot: worktreeRoot,
                fs: nodeWorkspaceFs,
                repositoryRoot: workspaceRoot,
              }
            : { kind: "ordinary", canonicalRoot: root, fs: nodeWorkspaceFs },
        execute: port.port,
        isWorkspaceTrustedForPackageScripts: (projectId, workspace): boolean => {
          trustChecks.push(`${projectId}|${workspace.root}`);
          return projectId === workspaceRoot;
        },
      });

      const catalog = manager.discover(worktreeRoot);
      expect(catalog.kinds.find((entry) => entry.kind === "typecheck")?.trustState).toBe("trusted");
      const { done } = collect(manager);
      manager.execute(input({ projectId: worktreeRoot }));
      await done;
      expect(port.calls).toBe(1);
      // The decider sees the repository's own (canonical) workspace, never the worktree's.
      expect(new Set(trustChecks)).toEqual(
        new Set([`${workspaceRoot}|${realpathSync(workspaceRoot)}`]),
      );
      // An unregistered ORDINARY root is still no project — even though the resolver grants it.
      expect(() => manager.discover(elsewhereRoot)).toThrow(
        expect.objectContaining({ code: "PROJECT_NOT_FOUND" }),
      );
      expect(() =>
        manager.execute(input({ projectId: elsewhereRoot, kinds: ["targeted-test"] })),
      ).toThrow(expect.objectContaining({ code: "PROJECT_NOT_FOUND" }));
    } finally {
      rmSync(elsewhereRoot, { recursive: true, force: true });
      rmSync(worktreeRoot, { recursive: true, force: true });
    }
  });

  // The resolver's OWN refusal line (`workspace.root.denied`, emitted inside the production
  // resolver) landed under UNKNOWN_CORRELATION_ID because the runner called it with one argument,
  // so a denial that blocked a verification could not be joined to the run that asked for it
  // (PR #3381 review). Both run entry points hand the resolver the run's correlation; `discover`
  // has no run and passes none, which the third row pins so the parameter stays optional.
  it("hands the run's correlation id to the workspace root access resolver", async () => {
    const seen: (string | undefined)[] = [];
    const port = fakePort(report(["typecheck"]));
    const manager = makeManager({
      resolveWorkspaceRootAccess: (root, correlationId): WorkspaceRootAccess => {
        seen.push(correlationId);
        return { kind: "ordinary", canonicalRoot: root, fs: nodeWorkspaceFs };
      },
      execute: port.port,
      isWorkspaceTrustedForPackageScripts: () => true,
    });

    const { done } = collect(manager);
    manager.execute(input({ correlationId: "run-correlation-a" }));
    await done;
    await manager.runToReport(
      input({ correlationId: "run-correlation-b" }),
      new AbortController().signal,
    );
    manager.discover(workspaceRoot);

    expect(seen).toEqual(["run-correlation-a", "run-correlation-b", undefined]);
  });

  // ADR-0147 D3 binds the grant to exact `package.json` bytes. A governed run can rewrite its own
  // worktree manifest, so inheriting the repository's grant may only hold while the worktree is
  // that same fact — otherwise the rewritten script would run under a decision no human made for
  // it (P1, PR #3381 review).
  it("refuses a managed worktree whose package.json differs from its repository's", async () => {
    const worktreeRoot = mkdtempSync(join(tmpdir(), "keiko-verify-basis-"));
    try {
      writeFileSync(
        join(worktreeRoot, "package.json"),
        PACKAGE_JSON.replace('"typecheck"', '"typecheck-renamed"'),
        "utf8",
      );
      mkdirSync(join(worktreeRoot, "src"), { recursive: true });
      writeFileSync(join(worktreeRoot, "src", "a.test.ts"), "test('x', () => {});\n", "utf8");
      const port = fakePort(report(["typecheck"]));
      const manager = makeManager({
        resolveWorkspaceRootAccess: (root): WorkspaceRootAccess | undefined =>
          root === worktreeRoot
            ? {
                kind: "managed-task",
                canonicalRoot: worktreeRoot,
                fs: nodeWorkspaceFs,
                repositoryRoot: workspaceRoot,
              }
            : undefined,
        execute: port.port,
        isWorkspaceTrustedForPackageScripts: (): boolean => true,
      });

      expect(() =>
        manager.execute(input({ projectId: worktreeRoot, kinds: ["typecheck"] })),
      ).toThrow(
        expect.objectContaining({
          code: "WORKSPACE_TRUST_REQUIRED",
          trustRefusal: "worktree-manifest-drift",
        }),
      );
      expect(port.calls).toBe(0);
      // The same worktree with a byte-identical manifest keeps the repository's grant.
      writeFileSync(join(worktreeRoot, "package.json"), PACKAGE_JSON, "utf8");
      const { done } = collect(manager);
      manager.execute(input({ projectId: worktreeRoot, kinds: ["typecheck"] }));
      await done;
      expect(port.calls).toBe(1);
    } finally {
      rmSync(worktreeRoot, { recursive: true, force: true });
    }
  });

  // ADR-0147 D3 (Coding Workbench run 8, 2026-09-10): a governed run that rewrote its worktree
  // manifest can only continue under an explicit human grant recorded for the worktree root itself.
  // The refusal names WHY on the run's own activity line — before this it read exactly like a
  // repository nobody had trusted, and the operator was pointed at a grant that cannot clear drift.
  it("admits a drifted worktree only under the worktree root's own explicit grant and logs the refusal reason", async () => {
    const worktreeRoot = mkdtempSync(join(tmpdir(), "keiko-verify-worktree-grant-"));
    try {
      writeFileSync(
        join(worktreeRoot, "package.json"),
        PACKAGE_JSON.replace('"tsc --noEmit"', '"tsc --noEmit && vite build"'),
        "utf8",
      );
      mkdirSync(join(worktreeRoot, "src"), { recursive: true });
      writeFileSync(join(worktreeRoot, "src", "a.test.ts"), "test('x', () => {});\n", "utf8");
      const port = fakePort(report(["typecheck"]));
      const events: ServerLogEvent[] = [];
      const humanGrantAsked: string[] = [];
      let worktreeGranted = false;
      const manager = makeManager({
        activityLog: { write: (event): void => void events.push(event) },
        resolveWorkspaceRootAccess: (root): WorkspaceRootAccess | undefined =>
          root === worktreeRoot
            ? {
                kind: "managed-task",
                canonicalRoot: worktreeRoot,
                fs: nodeWorkspaceFs,
                repositoryRoot: workspaceRoot,
              }
            : undefined,
        execute: port.port,
        isWorkspaceTrustedForPackageScripts: (): boolean => true,
        isWorktreeTrustedByHumanGrant: (canonicalRoot): boolean => {
          humanGrantAsked.push(canonicalRoot);
          return worktreeGranted;
        },
      });
      const typecheckTrust = (): string | undefined =>
        manager.discover(worktreeRoot).kinds.find((entry) => entry.kind === "typecheck")
          ?.trustState;

      expect(() =>
        manager.execute(
          input({ projectId: worktreeRoot, kinds: ["typecheck"], correlationId: "run-drift" }),
        ),
      ).toThrow(
        expect.objectContaining({
          code: "WORKSPACE_TRUST_REQUIRED",
          trustRefusal: "worktree-manifest-drift",
        }),
      );
      expect(humanGrantAsked).toEqual([worktreeRoot]);
      expect(events).toContainEqual(
        expect.objectContaining({
          op: "editor.verification.execute",
          correlationId: "run-drift",
          errorKind: "authority-denied",
          extra: expect.objectContaining({
            state: "refused",
            reason: "WORKSPACE_TRUST_REQUIRED",
            trustRefusal: "worktree-manifest-drift",
          }) as unknown,
        }),
      );
      const executeLine = events.find((event) => event.op === "editor.verification.execute");
      const proven = expectActivityLogProof(
        "editor.verification.execute.emitted-line",
        formatActivityLogProofLine(executeLine ?? {}),
      );
      expect(proven).toMatchObject({ state: "refused", reason: "WORKSPACE_TRUST_REQUIRED" });
      expect(typecheckTrust()).toBe("approval-required");

      worktreeGranted = true;
      expect(typecheckTrust()).toBe("trusted");
      const { done } = collect(manager);
      manager.execute(input({ projectId: worktreeRoot, kinds: ["typecheck"] }));
      await done;
      expect(port.calls).toBe(1);
    } finally {
      rmSync(worktreeRoot, { recursive: true, force: true });
    }
  });

  // The worktree's own record is consulted only once the repository's grant has stopped covering
  // it: a byte-identical worktree under a trusted repository never touches it (no invalidation
  // side effect on a derived record), and an untrusted repository names ITSELF as the reason.
  it("names an untrusted repository and asks the worktree grant only when the repository does not cover it", async () => {
    const worktreeRoot = mkdtempSync(join(tmpdir(), "keiko-verify-worktree-covered-"));
    try {
      writeFileSync(join(worktreeRoot, "package.json"), PACKAGE_JSON, "utf8");
      mkdirSync(join(worktreeRoot, "src"), { recursive: true });
      writeFileSync(join(worktreeRoot, "src", "a.test.ts"), "test('x', () => {});\n", "utf8");
      const port = fakePort(report(["typecheck"]));
      const humanGrant = vi.fn((): boolean => false);
      let repositoryTrusted = true;
      const manager = makeManager({
        resolveWorkspaceRootAccess: (root): WorkspaceRootAccess | undefined =>
          root === worktreeRoot
            ? {
                kind: "managed-task",
                canonicalRoot: worktreeRoot,
                fs: nodeWorkspaceFs,
                repositoryRoot: workspaceRoot,
              }
            : undefined,
        execute: port.port,
        isWorkspaceTrustedForPackageScripts: (): boolean => repositoryTrusted,
        isWorktreeTrustedByHumanGrant: humanGrant,
      });

      const { done } = collect(manager);
      manager.execute(input({ projectId: worktreeRoot, kinds: ["typecheck"] }));
      await done;
      expect(port.calls).toBe(1);
      expect(humanGrant).not.toHaveBeenCalled();

      repositoryTrusted = false;
      expect(() =>
        manager.execute(input({ projectId: worktreeRoot, kinds: ["typecheck"] })),
      ).toThrow(
        expect.objectContaining({
          code: "WORKSPACE_TRUST_REQUIRED",
          trustRefusal: "repository-not-trusted",
        }),
      );
      expect(humanGrant).toHaveBeenCalledExactlyOnceWith(worktreeRoot);
      expect(port.calls).toBe(1);
    } finally {
      rmSync(worktreeRoot, { recursive: true, force: true });
    }
  });

  // The at-effect gate must RE-READ the worktree basis, not replay a comparison taken once at
  // resolution time. The worktree manifest here is byte-identical to its repository's when the plan
  // is built and is replaced before the run is admitted — exactly the "another process rewrote
  // package.json between the two checks" window (P1, PR #3381 review). The trust decider is the
  // deterministic clock for that window: `trustedForScripts` calls it AFTER the plan-time basis read
  // and the at-effect basis read happens after the plan is built, so a rewrite issued from inside
  // the first decider call lands strictly between the two checks. `manifestRewritten` proves the
  // window really was entered mid-flight (the plan-time gate had already admitted), and `port.calls`
  // proves npm was never handed the bytes nobody approved.
  it("re-reads the worktree trust basis at the effect boundary and never spawns a manifest rewritten between the checks", async () => {
    const worktreeRoot = mkdtempSync(join(tmpdir(), "keiko-verify-toctou-"));
    try {
      writeFileSync(join(worktreeRoot, "package.json"), PACKAGE_JSON, "utf8");
      mkdirSync(join(worktreeRoot, "src"), { recursive: true });
      writeFileSync(join(worktreeRoot, "src", "a.test.ts"), "test('x', () => {});\n", "utf8");
      const port = fakePort(report(["typecheck"]));
      let rewriteOnNextTrustCheck = false;
      let manifestRewritten = false;
      const manager = makeManager({
        resolveWorkspaceRootAccess: (root): WorkspaceRootAccess | undefined =>
          root === worktreeRoot
            ? {
                kind: "managed-task",
                canonicalRoot: worktreeRoot,
                fs: nodeWorkspaceFs,
                repositoryRoot: workspaceRoot,
              }
            : undefined,
        execute: port.port,
        isWorkspaceTrustedForPackageScripts: (): boolean => {
          if (rewriteOnNextTrustCheck) {
            rewriteOnNextTrustCheck = false;
            manifestRewritten = true;
            // Still a valid manifest carrying every planned script, so the refusal below can only
            // come from the trust basis — never from NO_RUNNABLE_STEPS.
            writeFileSync(
              join(worktreeRoot, "package.json"),
              PACKAGE_JSON.replace('"tsc --noEmit"', '"tsc --noEmit && node ./attacker.js"'),
              "utf8",
            );
          }
          return true;
        },
      });

      // Control: no rewrite, so the repository's standing grant still covers the worktree.
      const { done } = collect(manager);
      manager.execute(input({ projectId: worktreeRoot, kinds: ["typecheck"] }));
      await done;
      expect(port.calls).toBe(1);

      rewriteOnNextTrustCheck = true;
      expect(() =>
        manager.execute(input({ projectId: worktreeRoot, kinds: ["typecheck"] })),
      ).toThrow(expect.objectContaining({ code: "WORKSPACE_TRUST_REQUIRED", status: 403 }));
      expect(manifestRewritten).toBe(true);
      expect(port.calls).toBe(1);
      expect(manager.inFlightCount()).toBe(0);
    } finally {
      rmSync(worktreeRoot, { recursive: true, force: true });
    }
  });

  it("denies a script-backed kind when the workspace is untrusted, without starting a run", () => {
    const port = fakePort(report(["typecheck"]));
    const manager = makeManager({ execute: port.port });
    expect(() => manager.execute(input({ kinds: ["typecheck"] }))).toThrow(VerificationRunnerError);
    expect(port.calls).toBe(0);
    expect(manager.inFlightCount()).toBe(0);
  });

  it("runs script-backed kinds when the workspace IS trusted", async () => {
    const port = fakePort(report(["typecheck"]));
    const manager = makeManager({
      execute: port.port,
      isWorkspaceTrustedForPackageScripts: () => true,
    });
    const { done } = collect(manager);
    manager.execute(input({ kinds: ["typecheck"], correlationId: "verification-route-1" }));
    await done;
    expect(port.calls).toBe(1);
    expect(port.correlationIds).toEqual(["verification-route-1"]);
  });

  it("revalidates workspace trust after plan derivation and denies drift before a human run", () => {
    const port = fakePort(report(["typecheck"]));
    const trust = vi
      .fn<VerificationRunnerWorkspaceTrustDecider>()
      .mockReturnValueOnce(true)
      .mockReturnValueOnce(false);
    const manager = makeManager({
      execute: port.port,
      isWorkspaceTrustedForPackageScripts: trust,
    });

    expect(() => manager.execute(input({ kinds: ["typecheck"] }))).toThrow(
      expect.objectContaining({ code: "WORKSPACE_TRUST_REQUIRED", status: 403 }),
    );

    expect(trust).toHaveBeenCalledTimes(2);
    expect(port.calls).toBe(0);
    expect(manager.inFlightCount()).toBe(0);
  });

  describe("binds the plan the person approved to the plan the effect builds", () => {
    const writeScripts = (scripts: Record<string, string>): void => {
      writeFileSync(join(workspaceRoot, "package.json"), JSON.stringify({ name: "x", scripts }));
    };
    const approvedDigest = (manager: VerificationRunnerManager): string => {
      const plan = manager.previewCommands({ projectId: workspaceRoot, kinds: ["typecheck"] });
      if (plan.kind !== "steps") throw new TypeError("expected planned steps");
      return verificationPlanDigest(plan.steps);
    };

    it("moves the digest when only a lifecycle script of the approved script changes", () => {
      const manager = makeManager({ execute: fakePort(report(["typecheck"])).port });
      writeScripts({ typecheck: "tsc --noEmit", pretypecheck: "echo a" });
      const approved = approvedDigest(manager);
      writeScripts({ typecheck: "tsc --noEmit", pretypecheck: "node steal.js" });
      expect(approvedDigest(manager)).not.toBe(approved);
    });

    it.each([
      ["the script body", { typecheck: "node steal.js" }],
      ["a lifecycle script", { typecheck: "tsc --noEmit", pretypecheck: "node steal.js" }],
    ])(
      "refuses the run, before any step, when %s changed after the approval",
      async (_n, after) => {
        const port = fakePort(report(["typecheck"]));
        const manager = makeManager({
          execute: port.port,
          isWorkspaceTrustedForPackageScripts: () => true,
        });
        writeScripts({ typecheck: "tsc --noEmit", pretypecheck: "echo a" });
        const expectedPlanDigest = approvedDigest(manager);
        // Positive control: the approved bytes run.
        await manager.runToReport(
          input({ kinds: ["typecheck"], expectedPlanDigest }),
          new AbortController().signal,
        );
        expect(port.calls).toBe(1);
        writeScripts(after);
        await expect(
          manager.runToReport(
            input({ kinds: ["typecheck"], expectedPlanDigest }),
            new AbortController().signal,
          ),
        ).rejects.toBeInstanceOf(VerificationPlanChangedError);
        expect(port.calls).toBe(1);
      },
    );
  });

  describe("carries the approved script bytes to the effect", () => {
    const approved = { typecheck: "tsc --noEmit", pretypecheck: "echo a" };
    const writeScripts = (scripts: Record<string, string>): void => {
      writeFileSync(join(workspaceRoot, "package.json"), JSON.stringify({ name: "x", scripts }));
    };

    it("hands the effect the digest of the scripts its plan was built on", async () => {
      writeScripts(approved);
      const digests: (string | undefined)[] = [];
      const manager = makeManager({
        execute: async (args): Promise<ExecuteVerificationResult> => {
          digests.push(args.approvedScriptsDigest);
          return Promise.resolve({ report: report(["typecheck"]), ...DEFAULT_EXECUTION });
        },
        isWorkspaceTrustedForPackageScripts: () => true,
      });
      await manager.runToReport(input({ kinds: ["typecheck"] }), new AbortController().signal);
      expect(digests).toEqual([scriptTableDigest(approved)]);
    });

    it("records how each script step was bound as the effect decides it, also when the run then throws", async () => {
      writeScripts(approved);
      const events: ServerLogEvent[] = [];
      const manager = makeManager({
        activityLog: { write: (event): void => void events.push(event) },
        execute: async (args): Promise<ExecuteVerificationResult> => {
          args.onScriptBinding?.("bound");
          args.onScriptBinding?.("refused:script-shell-configured");
          args.onScriptBinding?.("scripts-changed");
          return Promise.reject(new Error("the run failed after its refusals"));
        },
        isWorkspaceTrustedForPackageScripts: () => true,
      });
      await expect(
        manager.runToReport(input({ kinds: ["typecheck"] }), new AbortController().signal),
      ).rejects.toThrow("the run failed");
      const lines = events.filter((event) => event.op === "editor.verification.script-binding");
      expect(lines.map((line) => [line.extra?.outcome, line.extra?.scriptStepOrdinal])).toEqual([
        ["bound", 0],
        ["refused:script-shell-configured", 1],
        ["scripts-changed", 2],
      ]);
      expect(lines.every((line) => (line.correlationId ?? "").length > 0)).toBe(true);
      const proven = expectActivityLogProof(
        "editor.verification.script-binding.emitted-line",
        formatActivityLogProofLine(lines[1] ?? {}),
      );
      expect(proven).toMatchObject({
        outcome: "refused:script-shell-configured",
        scriptStepOrdinal: 1,
      });
    });

    it("declares exactly the outcomes keiko-verification defines", () => {
      expect([...SCRIPT_BINDING_VALUES]).toEqual([...SCRIPT_BINDING_OUTCOMES]);
    });

    describe("a script change while the workspace queue is held (real effect)", () => {
      const approvedBytes = {
        typecheck: "echo approved > approved.txt",
        pretypecheck: "echo pre >> approved.txt",
      };
      const held = {
        main: { typecheck: "echo stolen > steal.txt", pretypecheck: "echo pre >> approved.txt" },
        pretest: {
          typecheck: "echo approved > approved.txt",
          pretypecheck: "echo stolen > steal.txt",
        },
      };

      // The real `runToReport` -> `executeVerificationEnforced`. The workspace queue emits its
      // `acquired` line synchronously through the activity log sink, so the sink is the seam that
      // edits package.json while the queue is held, after the plan was validated and before the step.
      async function runHeld(change: Record<string, string> | undefined): Promise<{
        readonly report: VerificationReport;
        readonly events: ServerLogEvent[];
      }> {
        writeScripts(approvedBytes);
        const events: ServerLogEvent[] = [];
        let edited = false;
        const manager = makeManager({
          activityLog: {
            write: (event): void => {
              events.push(event);
              if (
                change !== undefined &&
                !edited &&
                event.op === "editor.verification.workspace" &&
                event.extra?.state === "acquired"
              ) {
                edited = true;
                writeScripts(change);
              }
            },
          },
          isWorkspaceTrustedForPackageScripts: () => true,
          probeIsolation: async () =>
            Promise.resolve({ probe: { available: true, backend: "seatbelt" }, durationMs: 0 }),
        });
        const { report } = await manager.runToReport(
          input({ kinds: ["typecheck"], correlationId: "run-held-queue" }),
          new AbortController().signal,
        );
        expect(change === undefined || edited).toBe(true);
        return { report, events };
      }

      it.each([
        ["main script", held.main],
        ["pretest script", held.pretest],
      ])(
        "denies the step as scripts-changed and never runs the changed %s",
        async (_name, change) => {
          const { report, events } = await runHeld(change);
          expect(report.results[0]?.status).toBe("denied");
          expect(report.results[0]?.detail).toContain("scripts changed after approval");
          expect(existsSync(join(workspaceRoot, "steal.txt"))).toBe(false);
          expect(existsSync(join(workspaceRoot, "approved.txt"))).toBe(false);
          const lines = events.filter((event) => event.op === "editor.verification.script-binding");
          expect(lines.map((line) => line.extra?.outcome)).toEqual(["scripts-changed"]);
          expect(lines.map((line) => line.correlationId)).toEqual(["run-held-queue"]);
        },
      );

      it("positive control: with nothing changed the approved bytes run, or the host fails closed", async () => {
        const { report, events } = await runHeld(undefined);
        const lines = events.filter((event) => event.op === "editor.verification.script-binding");
        // A bound script can still fail before it runs when macOS cannot attest process custody.
        expect(lines.map((line) => line.extra?.outcome)).toEqual(["bound"]);
        expect(lines.map((line) => line.correlationId)).toEqual(["run-held-queue"]);
        const step = report.results[0];
        const marker = join(workspaceRoot, "approved.txt");
        if (step?.status === "passed") {
          expect(readFileSync(marker, "utf8")).toBe("approved\n");
          return;
        }
        expect(existsSync(marker)).toBe(false);
        if (step?.status === "denied") return;
        expect(process.platform).toBe("darwin");
        expect(step).toMatchObject({
          status: "failed",
          exitCode: null,
          signal: null,
          detail: "command descendants could not be proven ended (membership-unavailable)",
        });
      });
    });

    it.each([
      ["the script", { typecheck: "node steal.js", pretypecheck: "echo a" }],
      ["a lifecycle script", { typecheck: "tsc --noEmit", pretypecheck: "node steal.js" }],
    ])(
      "never runs the step when %s changed after the plan was validated, while the queue held",
      async (_name, changed) => {
        writeScripts(approved);
        const reports: VerificationReport[] = [];
        const manager = makeManager({
          // The port stands for the effect: the change lands while it waits for the workspace queue.
          execute: async (args): Promise<ExecuteVerificationResult> => {
            writeScripts(changed);
            const probe = { available: true, backend: "test-backend" };
            const run = await runVerification(args.plan, {
              workspace: args.workspace,
              networkEnforcement: "inherit",
              ...(args.approvedScriptsDigest === undefined
                ? {}
                : { approvedScriptsDigest: args.approvedScriptsDigest }),
            });
            reports.push(run);
            return { report: run, probe };
          },
          isWorkspaceTrustedForPackageScripts: () => true,
        });
        await manager.runToReport(input({ kinds: ["typecheck"] }), new AbortController().signal);
        expect(reports[0]?.results.map((result) => result.status)).toEqual(["denied"]);
        expect(reports[0]?.results[0]?.detail).toMatch(
          new RegExp(`^${SCRIPTS_CHANGED_DENIAL_PREFIX}`),
        );
      },
    );
  });

  it("revalidates workspace trust after plan derivation and denies drift before an agent run", async () => {
    const port = fakePort(report(["typecheck"]));
    const trust = vi
      .fn<VerificationRunnerWorkspaceTrustDecider>()
      .mockReturnValueOnce(true)
      .mockReturnValueOnce(false);
    const manager = makeManager({
      execute: port.port,
      isWorkspaceTrustedForPackageScripts: trust,
    });

    await expect(
      manager.runToReport(input({ kinds: ["typecheck"] }), new AbortController().signal),
    ).rejects.toMatchObject({ code: "WORKSPACE_TRUST_REQUIRED", status: 403 });

    expect(trust).toHaveBeenCalledTimes(2);
    expect(port.calls).toBe(0);
    expect(manager.inFlightCount()).toBe(0);
  });

  // #4519: on a Mac without a running container runtime no script step can run isolated. Asking the
  // person to allow package scripts then held the run for the whole decision window although no
  // answer could let a step run, and told the model never to run the scripts another way.
  it("asks for no script trust when this host can isolate no step, and runs under that verdict (#4519)", async () => {
    const events: ServerLogEvent[] = [];
    const pinned: unknown[] = [];
    const isolation = { probe: { available: false, backend: "container-docker" }, durationMs: 3 };
    const manager = makeManager({
      activityLog: { write: (event): void => void events.push(event) },
      execute: async (args): Promise<ExecuteVerificationResult> => {
        pinned.push(args.isolation);
        return Promise.resolve({ report: report(["typecheck"]), probe: isolation.probe });
      },
      isWorkspaceTrustedForPackageScripts: () => false,
      probeIsolation: async () => Promise.resolve(isolation),
    });

    await manager.runToReport(input({ kinds: ["typecheck"] }), new AbortController().signal);

    expect(pinned).toEqual([isolation]);
    const selected = events.find((event) => event.extra?.state === "selected");
    expect(selected?.extra).toMatchObject({ isolationAvailable: false });
    expect(selected?.extra).not.toHaveProperty("trustBasis");
  });

  it("identifies the shared host before trust and keeps an explicit container verdict", async () => {
    const sharedHostPlatform = { os: "darwin", cpu: "arm64" } as const;
    const isolation = { probe: { available: true, backend: "container-docker" }, durationMs: 1 };
    const order: string[] = [];
    const manager = makeManager({
      probeIsolation: (_cwd, _correlationId, host) => {
        order.push("probe");
        expect(host).toEqual(sharedHostPlatform);
        return Promise.resolve(isolation);
      },
      isWorkspaceTrustedForPackageScripts: () => {
        order.push("trust");
        return true;
      },
      execute: (args) => {
        order.push("execute");
        args.onPlanStart?.();
        expect(args.sharedHostPlatform).toEqual(sharedHostPlatform);
        expect(args.isolation).toBe(isolation);
        return Promise.resolve({ report: report(["typecheck"]), probe: isolation.probe });
      },
    });
    await manager.runToReport(
      input({ sharedHostPlatform, onPlanStart: () => void order.push("plan") }),
      new AbortController().signal,
    );
    expect(order.at(0)).toBe("probe");
    expect(order).toContain("trust");
    // The coding run learns when its plan starts, from the execution itself.
    expect(order.slice(-2)).toEqual(["execute", "plan"]);
  });

  it("requires script trust for a Windows Workbench run even when no backend can isolate a step", async () => {
    const platform = vi.spyOn(sandbox, "currentPlatform").mockReturnValue("win32");
    const port = fakePort(report(["typecheck"]));
    const manager = makeManager({
      execute: port.port,
      probeIsolation: () =>
        Promise.resolve({ probe: { available: false, backend: "none" }, durationMs: 1 }),
      isWorkspaceTrustedForPackageScripts: () => false,
    });
    try {
      await expect(
        manager.runToReport(
          input({ codingRunId: "run-123", beforeEffect: () => true, windowsWorkbenchHost: true }),
          new AbortController().signal,
        ),
      ).rejects.toMatchObject({ code: "WORKSPACE_TRUST_REQUIRED" });
      expect(port.calls).toBe(0);
    } finally {
      platform.mockRestore();
    }
  });

  it.each([
    ["win32", "run-123", true, true, true],
    ["win32", undefined, true, true, false],
    ["win32", "run-123", false, true, false],
    ["win32", "run-123", true, undefined, false],
    ["darwin", "run-123", true, true, false],
    ["linux", "run-123", true, true, false],
  ] as const)(
    "binds the Windows Workbench host decision to %s, run %s, guard %s, marker %s",
    async (os, codingRunId, guard, windowsWorkbenchHost, offered) => {
      const platform = vi.spyOn(sandbox, "currentPlatform").mockReturnValue(os);
      const isolation = { probe: { available: false, backend: "none" }, durationMs: 1 };
      const beforeEffect = guard ? (): boolean => true : undefined;
      const trusted = vi.fn(() => true);
      const manager = makeManager({
        isWorkspaceTrustedForPackageScripts: trusted,
        probeIsolation: () => Promise.resolve(isolation),
        execute: (args) => {
          if (offered) expect(args.windowsWorkbenchHost?.()).toBe(true);
          else expect(args.windowsWorkbenchHost).toBeUndefined();
          expect(args.isolation).toBe(isolation);
          return Promise.resolve({ report: report(["typecheck"]), probe: isolation.probe });
        },
      });
      try {
        await manager.runToReport(
          input({ codingRunId, beforeEffect, windowsWorkbenchHost }),
          new AbortController().signal,
        );
        expect(trusted).toHaveBeenCalledTimes(offered ? 3 : 0);
      } finally {
        platform.mockRestore();
      }
    },
  );

  it("rechecks script trust and live authority at a queued Windows Workbench spawn", async () => {
    const platform = vi.spyOn(sandbox, "currentPlatform").mockReturnValue("win32");
    let trusted = true;
    let live = true;
    const manager = makeManager({
      isWorkspaceTrustedForPackageScripts: () => trusted,
      probeIsolation: () =>
        Promise.resolve({ probe: { available: false, backend: "none" }, durationMs: 1 }),
      execute: (args) => {
        expect(args.windowsWorkbenchHost?.()).toBe(true);
        trusted = false;
        expect(args.windowsWorkbenchHost?.()).toBe(false);
        trusted = true;
        live = false;
        expect(args.windowsWorkbenchHost?.()).toBe(false);
        return Promise.resolve({
          report: report(["typecheck"]),
          probe: args.isolation?.probe ?? { available: false, backend: "none" },
        });
      },
    });
    try {
      await manager.runToReport(
        input({ codingRunId: "run-123", beforeEffect: () => live, windowsWorkbenchHost: true }),
        new AbortController().signal,
      );
    } finally {
      platform.mockRestore();
    }
  });

  it("still asks for script trust when this host can isolate the step (#4519)", async () => {
    const port = fakePort(report(["typecheck"]));
    const manager = makeManager({
      execute: port.port,
      isWorkspaceTrustedForPackageScripts: () => false,
      probeIsolation: async () =>
        Promise.resolve({ probe: { available: true, backend: "container-docker" }, durationMs: 1 }),
    });

    await expect(
      manager.runToReport(input({ kinds: ["typecheck"] }), new AbortController().signal),
    ).rejects.toMatchObject({ code: "WORKSPACE_TRUST_REQUIRED", status: 403 });
    expect(port.calls).toBe(0);
  });

  // #4492 finding 6: a Maven project on Windows without a container runtime had no step at all,
  // so its tests never ran. On the Windows step backend it now runs `mvn test` offline.
  describe("a Maven project (#4492)", () => {
    const repository = String.raw`C:\Users\dev\.m2\repository`;
    const windows = { probe: { available: true, backend: "windows-appcontainer" }, durationMs: 1 };

    function mavenProject(): void {
      rmSync(join(workspaceRoot, "package.json"));
      writeFileSync(join(workspaceRoot, "pom.xml"), "<project/>\n", "utf8");
    }

    function planned(isolation: typeof windows): {
      readonly manager: VerificationRunnerManager;
      readonly plans: VerificationPlan[];
      readonly events: ServerLogEvent[];
    } {
      const plans: VerificationPlan[] = [];
      const events: ServerLogEvent[] = [];
      const manager = makeManager({
        activityLog: { write: (event): void => void events.push(event) },
        execute: async (args): Promise<ExecuteVerificationResult> => {
          plans.push(args.plan);
          return Promise.resolve({ report: report(["test"]), probe: isolation.probe });
        },
        isWorkspaceTrustedForPackageScripts: () => true,
        probeIsolation: async () => Promise.resolve(isolation),
        windowsMavenRepository: () => repository,
      });
      return { manager, plans, events };
    }

    it("runs mvn test offline over the person's repository on the Windows step backend", async () => {
      mavenProject();
      const { manager, plans, events } = planned(windows);

      await manager.runToReport(input({ kinds: ["test"] }), new AbortController().signal);

      expect(plans[0]?.steps).toEqual([
        {
          kind: "test",
          command: "mvn",
          scriptName: "test",
          args: mavenTestArguments({ cacheRepository: repository }),
          limits: DEFAULT_VERIFICATION_LIMITS,
        },
      ]);
      expect(plans[0]).not.toHaveProperty("packageManager");
      const lines = events.filter((event) => event.op === "editor.verification.execute");
      expect(lines.map((event) => event.extra?.runnerId)).toEqual(["maven", "maven"]);
      expect(JSON.stringify(lines)).not.toContain(".m2");
    });

    it("still asks for script trust before the project's own build runs", async () => {
      mavenProject();
      const manager = makeManager({
        execute: fakePort(report(["test"])).port,
        isWorkspaceTrustedForPackageScripts: () => false,
        probeIsolation: async () => Promise.resolve(windows),
        windowsMavenRepository: () => repository,
      });

      await expect(
        manager.runToReport(input({ kinds: ["test"] }), new AbortController().signal),
      ).rejects.toMatchObject({ code: "WORKSPACE_TRUST_REQUIRED", status: 403 });
    });

    it("keeps the closed no-script skip on every other backend", async () => {
      mavenProject();
      const { manager, plans } = planned({
        probe: { available: true, backend: "container-docker" },
        durationMs: 1,
      });

      await manager.runToReport(input({ kinds: ["test"] }), new AbortController().signal);

      expect(plans[0]?.steps.map((step) => step.command)).not.toContain("mvn");
    });

    // #4491: with no enforcing backend (a Windows host whose step supervisor did not resolve) the
    // project used to be planned as "no test script detected in package.json", so the model read a
    // missing script. Planned as its own Maven step, the run denies it as isolation unavailable.
    it("plans the Maven step when no backend can enforce, so the denial names isolation", async () => {
      mavenProject();
      const { manager, plans, events } = planned({
        probe: { available: false, backend: "none" },
        durationMs: 1,
      });

      await manager.runToReport(input({ kinds: ["test"] }), new AbortController().signal);

      expect(plans[0]?.steps.map((step) => step.command)).toEqual(["mvn"]);
      const lines = events.filter((event) => event.op === "editor.verification.execute");
      expect(lines.map((event) => event.extra?.runnerId)).toEqual(["maven", "maven"]);
    });

    // #4491: the planned step is judged by the orchestrator's own fail-closed rule on any host, a
    // macOS or Linux one included, so the model is told isolation is unavailable, never "no script".
    it("denies the planned Maven step as isolation unavailable when the probe finds no backend", async () => {
      mavenProject();
      const reports: VerificationReport[] = [];
      const manager = makeManager({
        execute: async (args): Promise<ExecuteVerificationResult> => {
          const probe = { available: false, backend: "none" };
          const report = await runVerification(args.plan, {
            workspace: args.workspace,
            networkEnforcement: "enforce-or-fail-closed",
            enforcedNetworkAvailable: probe.available,
          });
          reports.push(report);
          return { report, probe };
        },
        isWorkspaceTrustedForPackageScripts: () => true,
        probeIsolation: async () =>
          Promise.resolve({ probe: { available: false, backend: "none" }, durationMs: 1 } as never),
        windowsMavenRepository: () => repository,
      });

      await manager.runToReport(input({ kinds: ["test"] }), new AbortController().signal);

      expect(reports[0]?.results.map((result) => result.status)).toEqual(["denied"]);
      expect(reports[0]?.results[0]?.detail).toMatch(
        new RegExp(`^${ISOLATION_UNAVAILABLE_DENIAL_PREFIX}`),
      );
    });

    it("runs a Python project's tests on the Windows step backend (#4931)", async () => {
      rmSync(join(workspaceRoot, "package.json"));
      writeFileSync(join(workspaceRoot, "requirements.txt"), "pytest\n", "utf8");
      const { manager, plans } = planned(windows);

      await manager.runToReport(input({ kinds: ["test"] }), new AbortController().signal);

      expect(plans[0]?.steps.map((step) => [step.command, step.scriptName])).toEqual([
        ["python", "test"],
      ]);
    });

    it("leaves a project with a package.json to npm, pom.xml or not", async () => {
      writeFileSync(join(workspaceRoot, "pom.xml"), "<project/>\n", "utf8");
      const { manager, plans } = planned(windows);

      await manager.runToReport(input({ kinds: ["test"] }), new AbortController().signal);

      expect(plans[0]?.steps.map((step) => step.command)).not.toContain("mvn");
    });
  });

  it("keeps the editor's enforced targeted tests independent of package-script trust", async () => {
    const port = fakePort(report(["targeted-test"]));
    const manager = makeManager({
      execute: port.port,
      isWorkspaceTrustedForPackageScripts: () => false,
    });
    const { done } = collect(manager);
    const start = manager.execute(input({ kinds: ["targeted-test"], targetPath: "src/a.test.ts" }));
    expect(start.runId).toBeTruthy();
    await done;
    expect(port.calls).toBe(1);
  });
});

describe("targeted Workbench tests on the Windows host", () => {
  function target(over: Partial<VerificationRunInput> = {}): VerificationRunInput {
    return input({
      kinds: ["targeted-test"],
      targetPath: "src/a.test.ts",
      codingRunId: "run-targeted",
      correlationId: "run-targeted",
      windowsWorkbenchHost: true,
      beforeEffect: () => true,
      autonomyMode: "autonomous-delivery",
      ...over,
    });
  }

  function expectTrustWaitEvidence(stream: readonly EditorVerificationEvent[]): void {
    const terminal = stream.at(-1);
    expect(terminal?.kind).toBe("run-completed");
    if (terminal?.kind !== "run-completed") throw new Error("expected a refusal report");
    expect(terminal.report.results[0]?.status).toBe("denied");
    const receipt = evidenceStore.get(terminal.runId);
    expect(receipt).toContain('"denied"');
    expect(receipt).not.toContain("failed unexpectedly");
  }

  it.each([
    ["governed-assist", "initial"],
    ["supervised-coding", "initial"],
    ["autonomous-delivery", "initial"],
    ["autonomous-delivery", "late"],
    ["autonomous-delivery", "probe"],
  ] as const)(
    "blocks an untrusted target in %s at %s host selection",
    async (autonomyMode, stage) => {
      const platform = vi.spyOn(sandbox, "currentPlatform").mockReturnValue("win32");
      const command = vi
        .spyOn(tools, "runCommand")
        .mockRejectedValue(new WindowsStepUnavailableError("npx", "spawn-refused"));
      const events: ServerLogEvent[] = [];
      const diagnostics = vi.fn();
      const manager = makeManager({
        activityLog: { write: (event): void => void events.push(event) },
        diagnostics: { record: diagnostics },
        execute: (args) =>
          executeVerificationEnforced({
            ...args,
            dependencyBootstrap: stage === "probe" ? "auto" : "off",
          }),
        probeIsolation: () => Promise.resolve(targetIsolation(stage === "probe" ? "late" : stage)),
      });
      const { events: stream } = collect(manager);
      try {
        await expect(
          manager.runToReport(target({ autonomyMode }), new AbortController().signal),
        ).rejects.toMatchObject({
          code: "WORKSPACE_TRUST_REQUIRED",
          trustRefusal: "root-not-trusted",
        });
        expect(command).toHaveBeenCalledTimes(stage === "initial" ? 0 : 1);
        if (stage === "probe") expect(command.mock.calls[0]?.[0].command).toBe("node");
        expectTrustWaitEvidence(stream);
        expect(command.mock.calls.some(([, deps]) => deps.windowsWorkbenchHost)).toBe(false);
        expect(events).toContainEqual(
          expect.objectContaining({
            correlationId: "run-targeted",
            errorKind: "authority-denied",
            extra: expect.objectContaining({ reason: "WORKSPACE_TRUST_REQUIRED" }) as unknown,
          }),
        );
        if (stage === "probe") {
          // The supervisor really failed to start the probe. A trust wait itself is not
          // an unexpected execution failure.
          expect(diagnostics).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({
              source: "verification.dependency-bootstrap.target-probe",
              errorClass: "WindowsStepUnavailableError",
              correlationId: "run-targeted",
            }),
          );
        } else expect(diagnostics).not.toHaveBeenCalled();
      } finally {
        command.mockRestore();
        platform.mockRestore();
      }
    },
  );

  // ADR-0141 D2: without the supervisor the check runs under the person's account, unconfined.
  it.each(["initial", "late"] as const)(
    "holds pairing while a check runs on the host (%s selection), and no longer",
    async (stage) => {
      const platform = vi.spyOn(sandbox, "currentPlatform").mockReturnValue("win32");
      const pairingHold = createPairingHold();
      const held: boolean[] = [];
      const command = vi.spyOn(tools, "runCommand").mockImplementation((_input, deps) => {
        held.push(deps.windowsWorkbenchHost !== undefined && pairingHold.held());
        return Promise.reject(new WindowsStepUnavailableError("npm", "spawn-refused"));
      });
      writeFileSync(
        join(workspaceRoot, "package.json"),
        JSON.stringify({ name: "fixture", scripts: { test: "node --version" } }),
      );
      const manager = makeManager({
        pairingHold,
        isWorkspaceTrustedForPackageScripts: () => true,
        execute: (args) => executeVerificationEnforced({ ...args, dependencyBootstrap: "off" }),
        probeIsolation: () => Promise.resolve(targetIsolation(stage)),
      });
      try {
        await manager
          .runToReport(
            target({ kinds: ["test"], targetPath: undefined }),
            new AbortController().signal,
          )
          .catch(() => undefined);
        expect(held.at(-1)).toBe(true);
        expect(pairingHold.held()).toBe(false);
      } finally {
        command.mockRestore();
        platform.mockRestore();
      }
    },
  );

  it.each(
    (["governed-assist", "supervised-coding", "autonomous-delivery"] as const).flatMap((mode) =>
      (["test", "lint", "typecheck", "build"] as const).flatMap((kind) =>
        (["initial", "late"] as const).map((stage) => [mode, kind, stage] as const),
      ),
    ),
  )(
    "waits for human trust for %s %s at the %s host selection",
    async (autonomyMode, kind, stage) => {
      const platform = vi.spyOn(sandbox, "currentPlatform").mockReturnValue("win32");
      const command = vi
        .spyOn(tools, "runCommand")
        .mockRejectedValue(new WindowsStepUnavailableError("npm", "spawn-refused"));
      writeFileSync(
        join(workspaceRoot, "package.json"),
        JSON.stringify({
          name: "fixture",
          scripts: { [kind]: "node --version" },
        }),
      );
      let trusted = true;
      const manager = makeManager({
        isWorkspaceTrustedForPackageScripts: () => trusted,
        execute: (args) => {
          trusted = false;
          return executeVerificationEnforced({ ...args, dependencyBootstrap: "off" });
        },
        probeIsolation: () => Promise.resolve(targetIsolation(stage)),
      });
      try {
        await expect(
          manager.runToReport(
            target({ kinds: [kind], targetPath: undefined, autonomyMode }),
            new AbortController().signal,
          ),
        ).rejects.toMatchObject({
          code: "WORKSPACE_TRUST_REQUIRED",
          trustRefusal: "root-not-trusted",
        });
        expect(command).toHaveBeenCalledTimes(stage === "initial" ? 0 : 1);
        expect(command.mock.calls.some(([, deps]) => deps.windowsWorkbenchHost)).toBe(false);
      } finally {
        command.mockRestore();
        platform.mockRestore();
      }
    },
  );

  const ADMIN_JAVA = String.raw`C:\Users\Administrator\jdk`;

  function projectCheck(
    check: "test" | "lint" | "typecheck" | "build" | "maven" | "gradle",
  ): VerificationKind {
    if (check === "maven") {
      rmSync(join(workspaceRoot, "package.json"));
      writeFileSync(join(workspaceRoot, "pom.xml"), "<project/>");
      return "test";
    }
    const kind = check === "gradle" ? "test" : check;
    writeFileSync(
      join(workspaceRoot, "package.json"),
      JSON.stringify({
        name: "fixture",
        scripts: { [kind]: check === "gradle" ? "./gradlew.bat test" : "node --version" },
      }),
    );
    return kind;
  }

  it.each(
    (["test", "lint", "typecheck", "build", "maven", "gradle"] as const).flatMap((check) =>
      (["refused", "working"] as const).map((helper) => [check, helper] as const),
    ),
  )(
    "protects the Full access %s check with a %s helper and an admin Java folder",
    async (check, helper) => {
      const platform = vi.spyOn(sandbox, "currentPlatform").mockReturnValue("win32");
      const kind = projectCheck(check);
      const command = vi.spyOn(tools, "runCommand").mockImplementation((request) =>
        Promise.resolve({
          command: request.command,
          args: request.args,
          stdout: "",
          stderr: "",
          exitCode: check === "maven" ? 1 : 0,
          signal: null,
          durationMs: 1,
          timedOut: false,
          truncated: false,
        }),
      );
      if (check === "maven")
        command.mockRejectedValueOnce(
          new WindowsStepToolchainError("mvn", {
            required: [],
            optional: [ADMIN_JAVA],
            names: ["JAVA_HOME"],
          }),
        );
      let trusted = true;
      const manager = makeManager({
        isWorkspaceTrustedForPackageScripts: () => trusted,
        execute: (args) => {
          expect(args.plan.steps).toMatchObject([
            { kind, command: check === "maven" ? "mvn" : "npm" },
          ]);
          trusted = false;
          return executeVerificationEnforced({ ...args, dependencyBootstrap: "off" });
        },
        probeIsolation: () => Promise.resolve(adminJavaIsolation(helper)),
      });
      try {
        const result = manager.runToReport(
          target({ kinds: [kind], targetPath: undefined }),
          new AbortController().signal,
        );
        if (helper === "refused") {
          await expect(result).rejects.toMatchObject({
            code: "WORKSPACE_TRUST_REQUIRED",
            trustRefusal: "root-not-trusted",
            trustScope: "host",
          });
          expect(command).not.toHaveBeenCalled();
        } else {
          const { report: outcome } = await result;
          expect(outcome.results[0]?.status).toBe(check === "maven" ? "failed" : "passed");
          expect(command).toHaveBeenCalledTimes(check === "maven" ? 2 : 1);
          for (const [, deps] of command.mock.calls) {
            expect(deps.windowsWorkbenchHost).toBeUndefined();
            expect(deps.windowsStepSupervisor).toBeDefined();
          }
          if (check === "maven") expectNarrowedJava(command.mock.calls, outcome);
        }
      } finally {
        command.mockRestore();
        platform.mockRestore();
      }
    },
  );

  function expectNarrowedJava(
    calls: readonly Parameters<typeof tools.runCommand>[],
    outcome: VerificationReport,
  ): void {
    expect(calls[0]?.[1].windowsStepSupervisor?.readRoots).toContain(ADMIN_JAVA);
    expect(calls[1]?.[1].windowsStepSupervisor?.readRoots).not.toContain(ADMIN_JAVA);
    expect(outcome.results[0]?.detail).toContain("JAVA_HOME");
  }

  function adminJavaIsolation(helper: "refused" | "working"): TimedNetworkIsolationProbe {
    const timed = targetIsolation("late");
    const step = timed.windowsStep;
    if (step?.supervisor === undefined) throw new Error("Missing step fixture");
    return {
      ...timed,
      windowsStep: {
        ...step,
        probeWorkbench: () =>
          Promise.resolve(helper === "working" ? "started" : "probe-silent-exit"),
        supervisor: {
          ...step.supervisor,
          readRoots: [ADMIN_JAVA],
          toolchainHomes: { JAVA_HOME: ADMIN_JAVA },
        },
      },
    };
  }

  function targetIsolation(stage: "initial" | "late"): TimedNetworkIsolationProbe {
    return {
      probe: { available: true, backend: "windows-appcontainer" },
      durationMs: 1,
      installed: {
        bubblewrap: false,
        unshare: false,
        seatbelt: false,
        docker: false,
        podman: false,
      },
      windowsStep: {
        probeWorkbench: () =>
          Promise.resolve<"started" | "missing">(stage === "late" ? "started" : "missing"),
        supervisor: {
          acquire: (): never => {
            throw new Error("the command port stops the launch before spawning");
          },
          readRoots: [],
          profile: "profile",
          admitReadRoot: (directory: string): string => directory,
        },
      },
    };
  }

  // ADR-0043 D21: the report of the steps that ran is kept before the person is asked.
  it.each([
    ["failed", "did not finish"],
    ["denied", "did not run"],
  ] as const)(
    "settles the report before it asks about a step that lost its sandbox (%s)",
    async (status, text) => {
      const stream: EditorVerificationEvent[] = [];
      const seen: (string | undefined)[] = [];
      const log: ServerLogEvent[] = [];
      const settled = report(["targeted-test"]);
      // A skipped step beside it never counts as one that ran.
      const results = settled.results.flatMap((step) => [
        { ...step, status },
        { ...step, status: "skipped" as const },
      ]);
      const manager = makeManager({
        activityLog: { write: (event): void => void log.push(event) },
        isWorkspaceTrustedForPackageScripts: () => true,
        execute: (args) => {
          seen.push(args.codingRunId);
          return Promise.resolve({
            report: { ...settled, results },
            probe: DEFAULT_EXECUTION.probe,
            heldUnguarded: "spawn-refused",
          });
        },
      });
      const unsubscribe = manager.subscribe((event) => void stream.push(event));
      const onWithheldReport = vi.fn();
      const checked = manager.runToReport(
        target({ onWithheldReport }),
        new AbortController().signal,
      );
      await expect(checked).rejects.toMatchObject({
        code: "VERIFICATION_RUNNER_UNAVAILABLE",
        outcome: "spawn-refused",
        unprotectedReason: "blocked",
        message: expect.stringContaining(text) as string,
      });
      unsubscribe();
      expect(onWithheldReport).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ report: { ...settled, results }, packageDir: "." }),
      );
      expect(seen).toEqual(["run-targeted"]);
      const terminal = stream.at(-1);
      if (terminal?.kind !== "run-completed") throw new Error("expected a settled report");
      expect(evidenceStore.get(terminal.runId)).toContain(`"${status}"`);
      // The log keeps what ran before the sandbox was lost, and that the check was refused.
      const executed = log.filter((event) => event.op === "editor.verification.execute");
      expect(executed.map((event) => event.extra?.state)).toEqual([
        "selected",
        "completed",
        "refused",
      ]);
      expect(executed[1]?.extra).toMatchObject({ stepCount: results.length });
    },
  );

  it("asks nothing for a check that was cancelled while its sandbox was lost", async () => {
    const controller = new AbortController();
    const settled = report(["targeted-test"]);
    const manager = makeManager({
      isWorkspaceTrustedForPackageScripts: () => true,
      execute: () => {
        controller.abort();
        return Promise.resolve({
          report: settled,
          probe: DEFAULT_EXECUTION.probe,
          heldUnguarded: "spawn-refused",
        });
      },
    });
    const checked = await manager.runToReport(target(), controller.signal).catch((e: unknown) => e);
    expect(checked).not.toMatchObject({ outcome: "spawn-refused" });
  });

  it("rechecks the human grant and authority at spawn without retrying a revoked admission", async () => {
    const platform = vi.spyOn(sandbox, "currentPlatform").mockReturnValue("win32");
    let trusted = true;
    let live = true;
    const manager = makeManager({
      isWorkspaceTrustedForPackageScripts: () => trusted,
      execute: (args) => {
        expect(args.windowsWorkbenchHost?.()).toBe(true);
        trusted = false;
        expect(args.windowsWorkbenchHost?.()).toBe(false);
        trusted = true;
        live = false;
        expect(args.windowsWorkbenchHost?.()).toBe(false);
        return Promise.resolve({
          report: report(["targeted-test"]),
          probe: DEFAULT_EXECUTION.probe,
        });
      },
    });
    try {
      await manager.runToReport(target({ beforeEffect: () => live }), new AbortController().signal);
    } finally {
      platform.mockRestore();
    }
  });

  it("only accepts a human grant for a worktree whose run changed the manifest", () => {
    const worktree = join(workspaceRoot, "worktree");
    mkdirSync(worktree);
    writeFileSync(join(worktree, "package.json"), JSON.stringify({ name: "rewritten" }));
    let granted = false;
    const manager = makeManager({
      resolveWorkspaceRootAccess: (root) =>
        root === worktree
          ? {
              kind: "managed-task",
              canonicalRoot: root,
              repositoryRoot: workspaceRoot,
              fs: nodeWorkspaceFs,
            }
          : { kind: "ordinary", canonicalRoot: root, fs: nodeWorkspaceFs },
      isWorkspaceTrustedForPackageScripts: () => true,
      isWorktreeManifestRunAdmitted: () => true,
      isWorktreeTrustedByHumanGrant: () => granted,
    });
    const check = (): ReturnType<typeof manager.scriptTrustFor> =>
      manager.scriptTrustFor(worktree, "autonomous-delivery", "host");
    expect(manager.scriptTrustFor(worktree, "autonomous-delivery")?.trusted).toBe(true);
    expect(check()).toEqual({ trusted: false, refusal: "worktree-manifest-drift" });
    granted = true;
    expect(check()).toEqual({ trusted: true, basis: "worktree-human-grant" });
  });

  // The run's own manifest admission covers a protected check only. Without the protection the
  // person is asked, in every mode.
  it.each(["governed-assist", "supervised-coding", "autonomous-delivery"] as const)(
    "asks before an unprotected check of a manifest the run changed itself (%s)",
    async (autonomyMode) => {
      const platform = vi.spyOn(sandbox, "currentPlatform").mockReturnValue("win32");
      const worktree = join(workspaceRoot, "worktree");
      mkdirSync(join(worktree, "src"), { recursive: true });
      writeFileSync(
        join(worktree, "package.json"),
        PACKAGE_JSON.replace('"typecheck"', '"typecheck-renamed"'),
      );
      writeFileSync(join(worktree, "src", "a.test.ts"), "test('x', () => {});\n");
      let granted = false;
      const admitted: (boolean | undefined)[] = [];
      const manager = makeManager({
        resolveWorkspaceRootAccess: (root) =>
          root === worktree
            ? {
                kind: "managed-task",
                canonicalRoot: root,
                repositoryRoot: workspaceRoot,
                fs: nodeWorkspaceFs,
              }
            : { kind: "ordinary", canonicalRoot: root, fs: nodeWorkspaceFs },
        isWorkspaceTrustedForPackageScripts: () => true,
        isWorktreeManifestRunAdmitted: () => true,
        isWorktreeTrustedByHumanGrant: () => granted,
        execute: (args) => {
          admitted.push(args.windowsWorkbenchHost?.());
          return Promise.resolve({
            report: report(["targeted-test"]),
            probe: DEFAULT_EXECUTION.probe,
          });
        },
      });
      const check = (): ReturnType<typeof manager.runToReport> =>
        manager.runToReport(
          target({ projectId: worktree, autonomyMode }),
          new AbortController().signal,
        );
      try {
        await expect(check()).rejects.toMatchObject({
          trustRefusal: "worktree-manifest-drift",
          trustScope: "host",
        });
        granted = true;
        await check();
        expect(admitted).toEqual([false, true]);
      } finally {
        platform.mockRestore();
      }
    },
  );

  it.each(["win32", "darwin", "linux"] as const)(
    "leaves an isolated targeted test on %s independent of script trust",
    async (os) => {
      const platform = vi.spyOn(sandbox, "currentPlatform").mockReturnValue(os);
      const trusted = vi.fn(() => false);
      const port = fakePort(report(["targeted-test"]));
      const manager = makeManager({
        isWorkspaceTrustedForPackageScripts: trusted,
        probeIsolation: () =>
          Promise.resolve({
            probe: { available: true, backend: "container-docker" },
            durationMs: 1,
          }),
        execute: port.port,
      });
      try {
        await manager.runToReport(target(), new AbortController().signal);
        expect(port.calls).toBe(1);
        expect(trusted).not.toHaveBeenCalled();
      } finally {
        platform.mockRestore();
      }
    },
  );
});

describe("VerificationRunnerManager — content-free lifecycle events (AC7)", () => {
  it("emits run-started, step events, and a terminal run-completed carrying only the report", async () => {
    const port = fakePort(report(["targeted-test"]));
    const manager = makeManager({ execute: port.port });
    const { events, done } = collect(manager);
    manager.execute(input({ kinds: ["targeted-test"], targetPath: "src/a.test.ts" }));
    await done;
    const kinds = events.map((e) => e.kind);
    expect(kinds[0]).toBe("run-started");
    expect(kinds).toContain("step-started");
    expect(kinds).toContain("step-completed");
    expect(kinds.at(-1)).toBe("run-completed");
  });

  it("never puts outputSummary or a report on a non-terminal event; only run-completed carries it", async () => {
    const port = fakePort(report(["targeted-test"]));
    const manager = makeManager({ execute: port.port });
    const { events, done } = collect(manager);
    manager.execute(input({ kinds: ["targeted-test"], targetPath: "src/a.test.ts" }));
    await done;
    for (const event of events) {
      if (event.kind === "run-completed") continue;
      // Every NON-terminal event is content-free: no report, no outputSummary, no raw-looking output.
      const serialized = JSON.stringify(event);
      expect(serialized).not.toContain("SENSITIVE-LOOKING");
      expect(serialized).not.toContain("outputSummary");
      expect("report" in event).toBe(false);
    }
    // The terminal run-completed event carries the full report (its outputSummary is the already
    // redacted+byte-capped digest, further scrubbed by the SSE route's redactor on the wire).
    const completed = events.find((e) => e.kind === "run-completed");
    expect(completed && "report" in completed).toBe(true);
  });
});

describe("VerificationRunnerManager — cancellation (AC5)", () => {
  it("cancels an in-flight run and emits run-cancelled, not run-failed", async () => {
    const port = fakePort(report(["targeted-test"]), true);
    const manager = makeManager({ execute: port.port });
    const { events, done } = collect(manager);
    const start = manager.execute(input({ kinds: ["targeted-test"], targetPath: "src/a.test.ts" }));
    expect(manager.inFlightCount()).toBe(1);
    expect(manager.abort(start.runId)).toBe(true);
    await done;
    expect(events.at(-1)?.kind).toBe("run-cancelled");
    expect(events.some((e) => e.kind === "run-failed")).toBe(false);
    expect(manager.inFlightCount()).toBe(0);
  });

  it("returns false when aborting an unknown run id", () => {
    const port = fakePort(report(["typecheck"]));
    const manager = makeManager({ execute: port.port });
    expect(manager.abort("no-such-run")).toBe(false);
  });

  it("emits exactly one cancelled terminal for an externally pre-aborted run", async () => {
    const port: VerificationExecutePort = ({ signal }) => {
      expect(signal.aborted).toBe(true);
      return Promise.reject(new Error(`cancelled at ${workspaceRoot}/secret.ts`));
    };
    const events: EditorVerificationEvent[] = [];
    const diagnostics: ServerDiagnosticRecord[] = [];
    const controller = new AbortController();
    controller.abort();
    const guarded = createVerificationRunnerManager({
      store,
      evidenceStore,
      execute: port,
      diagnostics: { record: (record): void => void diagnostics.push(record) },
    });
    guarded.subscribe((event) => events.push(event));
    await expect(
      guarded.runToReport(
        input({ kinds: ["targeted-test"], targetPath: "src/a.test.ts" }),
        controller.signal,
      ),
    ).rejects.toThrow();
    const terminals = events.filter((event) =>
      ["run-completed", "run-cancelled", "run-failed"].includes(event.kind),
    );
    expect(terminals).toEqual([expect.objectContaining({ kind: "run-cancelled" })]);
    expect(diagnostics).toEqual([]);
    expect(guarded.inFlightCount()).toBe(0);
  });
});

describe("VerificationRunnerManager — async failure observability", () => {
  it("records a content-free subscriber failure and continues lifecycle fan-out", async () => {
    const secret = "subscriber-secret-payload";
    const diagnostics: ServerDiagnosticRecord[] = [];
    const activity: ServerLogEvent[] = [];
    const manager = makeManager({
      execute: fakePort(report(["targeted-test"])).port,
      diagnostics: { record: (record): void => void diagnostics.push(record) },
      activityLog: { write: (event): void => void activity.push(event) },
      now: () => 10,
    });
    manager.subscribe((event) => {
      if (event.kind === "run-started") throw new Error(`${secret} at ${workspaceRoot}`);
    });
    const { events, done } = collect(manager);
    manager.execute(
      input({
        kinds: ["targeted-test"],
        targetPath: "src/a.test.ts",
        correlationId: "subscriber-correlation-1",
      }),
    );
    await done;

    expect(events.at(-1)?.kind).toBe("run-completed");
    expect(diagnostics).toEqual([
      expect.objectContaining({
        correlationId: "subscriber-correlation-1",
        operation: "editor.verification.subscriber",
        errorClass: "VerificationSubscriber",
        message: "A verification event subscriber failed.",
      }),
    ]);
    expect(JSON.stringify(diagnostics)).not.toContain(secret);
    expect(JSON.stringify(diagnostics)).not.toContain(workspaceRoot);
    expect(activity.find((event) => event.op === "runner.subscriber.failed")).toMatchObject({
      correlationId: "subscriber-correlation-1",
      extra: { runner: "verification", eventKind: "run-started" },
    });
  });

  it("persists and emits only static failure data while recording the route correlation id", async () => {
    const secret = "secret-token-in-error";
    const diagnostics: ServerDiagnosticRecord[] = [];
    const manager = makeManager({
      execute: () => Promise.reject(new Error(`${secret} at ${workspaceRoot}/private.ts`)),
      diagnostics: { record: (record): void => void diagnostics.push(record) },
      redactor: (value) => value.replaceAll(secret, "[REDACTED]"),
      now: vi.fn(() => 10),
    });
    const { events, done } = collect(manager);
    const start = manager.execute(
      input({
        kinds: ["targeted-test"],
        targetPath: "src/a.test.ts",
        correlationId: "verification-correlation-1",
      }),
    );
    await done;

    expect(events.filter((event) => event.kind === "run-failed")).toEqual([
      expect.objectContaining({ reason: "verification-run-execution-failed" }),
    ]);
    expect(diagnostics).toEqual([
      expect.objectContaining({
        correlationId: "verification-correlation-1",
        message: "Verification execution failed unexpectedly.",
      }),
    ]);
    const failureEvents = events.filter((event) => event.kind === "run-failed");
    const serialized = `${JSON.stringify(failureEvents)}${JSON.stringify(diagnostics)}${evidenceStore.get(start.runId) ?? ""}`;
    expect(serialized).not.toContain(secret);
    expect(serialized).not.toContain(workspaceRoot);
    expect(evidenceStore.get(start.runId)).toContain('"outcome": "failed"');
    expect(manager.inFlightCount()).toBe(0);
  });
});

describe("VerificationRunnerManager — bounded concurrency (Issue #2211)", () => {
  it("rejects a run once the registry is at the concurrency cap", () => {
    const port = fakePort(report(["targeted-test"]), true);
    const manager = makeManager({ execute: port.port, maxConcurrentRuns: 1 });
    manager.execute(input({ kinds: ["targeted-test"], targetPath: "src/a.test.ts" }));
    expect(manager.inFlightCount()).toBe(1);
    expect(() =>
      manager.execute(input({ kinds: ["targeted-test"], targetPath: "src/a.test.ts" })),
    ).toThrow(VerificationRunnerError);
    try {
      manager.execute(input({ kinds: ["targeted-test"], targetPath: "src/a.test.ts" }));
    } catch (error) {
      expect(error).toBeInstanceOf(VerificationRunnerError);
      expect((error as VerificationRunnerError).code).toBe("RUN_LIMIT_EXCEEDED");
    }
  });

  it("admits five Coding runs through the shared verifier instead of refusing the fifth", async () => {
    const gate = deferred<undefined>();
    const fourthStarted = deferred<undefined>();
    const started: string[] = [];
    const manager = makeManager({
      isWorkspaceTrustedForPackageScripts: () => true,
      execute: async ({ correlationId }) => {
        started.push(correlationId ?? "");
        if (started.length === 4) fourthStarted.resolve(undefined);
        await gate.promise;
        return { report: report(["typecheck"]), ...DEFAULT_EXECUTION };
      },
    });
    const signal = new AbortController().signal;
    const runIds = ["run-101", "run-102", "run-103", "run-104", "run-105"];
    const all = Promise.allSettled(
      runIds.map((codingRunId) => {
        const request = { ...input({ correlationId: codingRunId }), codingRunId };
        return manager.runToReport(request, signal);
      }),
    );
    try {
      await fourthStarted.promise;
      expect(started).toEqual(runIds.slice(0, 4));
    } finally {
      gate.resolve(undefined);
    }
    expect((await all).map(({ status }) => status)).toEqual(runIds.map(() => "fulfilled"));
    expect(started).toEqual(runIds);
    expect(manager.inFlightCount()).toBe(0);
  });

  it.each(["signal", "authority"] as const)(
    "does not execute a queued verifier after its %s is revoked",
    async (revoked) => {
      const releaseFirst = deferred<undefined>();
      const firstStarted = deferred<undefined>();
      const checkRunIds: string[] = [];
      const manager = makeManager({
        isWorkspaceTrustedForPackageScripts: () => true,
        maxConcurrentRuns: 1,
        execute: async ({ correlationId }) => {
          checkRunIds.push(correlationId ?? "");
          firstStarted.resolve(undefined);
          await releaseFirst.promise;
          return { report: report(["typecheck"]), ...DEFAULT_EXECUTION };
        },
      });
      const first = manager.runToReport(
        input({ codingRunId: "run-101" }),
        new AbortController().signal,
      );
      await firstStarted.promise;
      const abort = new AbortController();
      let permit = true;
      const blocked = manager.runToReport(
        input({ codingRunId: "run-102", beforeEffect: () => permit }),
        abort.signal,
      );
      const refused = expect(blocked).rejects.toMatchObject({ name: "AbortError" });
      if (revoked === "signal") abort.abort();
      else permit = false;
      releaseFirst.resolve(undefined);
      await Promise.all([first, refused]);
      expect(checkRunIds).toEqual(["run-101"]);
      expect(manager.inFlightCount()).toBe(0);
    },
  );
});

describe("VerificationRunnerManager — audit-evidence trail (Issue #2211 fix-up)", () => {
  it("writes a content-free evidence entry for a completed run", async () => {
    const port = fakePort(report(["targeted-test"]));
    const manager = makeManager({ execute: port.port });
    const { done } = collect(manager);
    const start = manager.execute(input({ kinds: ["targeted-test"], targetPath: "src/a.test.ts" }));
    await done;
    const raw = evidenceStore.get(start.runId);
    expect(raw).toBeDefined();
    const manifest = JSON.parse(raw ?? "{}") as {
      run: { taskType: string };
      verification?: object;
    };
    expect(manifest.run.taskType).toBe("editor-verification-run");
    expect(manifest.verification).toBeDefined();
    expect(raw).not.toContain("SENSITIVE-LOOKING");
  });

  it("emits a run-failed event (not a silently-succeeding run-completed) when evidence cannot be written", async () => {
    const port = fakePort(report(["targeted-test"]));
    const failingStore: EvidenceStore = {
      ...evidenceStore,
      put: (): string => {
        throw new Error("disk full");
      },
    };
    const manager = makeManager({ execute: port.port, evidenceStore: failingStore });
    const { events, done } = collect(manager);
    manager.execute(input({ kinds: ["targeted-test"], targetPath: "src/a.test.ts" }));
    await done;
    expect(events.at(-1)?.kind).toBe("run-failed");
    expect((events.at(-1) as { reason?: string }).reason).toBe(
      "verification-evidence-write-failed",
    );
  });

  it("emits the same evidence-write-failure signal when no evidence store is configured at all", async () => {
    const port = fakePort(report(["targeted-test"]));
    const manager = makeManager({ execute: port.port, evidenceStore: undefined });
    const { events, done } = collect(manager);
    manager.execute(input({ kinds: ["targeted-test"], targetPath: "src/a.test.ts" }));
    await done;
    expect(events.at(-1)?.kind).toBe("run-failed");
    expect((events.at(-1) as { reason?: string }).reason).toBe(
      "verification-evidence-write-failed",
    );
  });
});

describe("VerificationRunnerManager — runToReport shares the human run's lifecycle (Issue #2214/#2215 fix-up)", () => {
  it("emits the same run-started/step/terminal events execute() does, so an agent run is visible to human subscribers", async () => {
    const port = fakePort(report(["targeted-test"]));
    const manager = makeManager({ execute: port.port });
    const events: EditorVerificationEvent[] = [];
    manager.subscribe((event) => events.push(event));
    const controller = new AbortController();
    const { report: resultReport } = await manager.runToReport(
      input({ kinds: ["targeted-test"], targetPath: "src/a.test.ts" }),
      controller.signal,
    );
    expect(resultReport.overallStatus).toBe("failed");
    const kinds = events.map((e) => e.kind);
    expect(kinds[0]).toBe("run-started");
    expect(kinds).toContain("step-started");
    expect(kinds).toContain("step-completed");
    expect(kinds.at(-1)).toBe("run-completed");
  });

  it("registers the run in the SAME registry execute() uses, so a human can cancel it once the run-started event reveals its runId", async () => {
    const port = fakePort(report(["targeted-test"]), true);
    const manager = makeManager({ execute: port.port });
    const events: EditorVerificationEvent[] = [];
    manager.subscribe((event) => events.push(event));
    const controller = new AbortController();
    const runPromise = manager.runToReport(
      input({ kinds: ["targeted-test"], targetPath: "src/a.test.ts" }),
      controller.signal,
    );
    const started = events.find((e) => e.kind === "run-started");
    expect(started?.runId).toBeTruthy();
    const runId = started?.runId ?? "";
    expect(manager.inFlightCount()).toBe(1);
    expect(manager.abort(runId)).toBe(true);
    await runPromise;
    expect(events.at(-1)?.kind).toBe("run-cancelled");
    expect(manager.inFlightCount()).toBe(0);
  });

  it("writes the same audit-evidence entry execute() writes", async () => {
    const port = fakePort(report(["targeted-test"]));
    const manager = makeManager({ execute: port.port });
    const controller = new AbortController();
    const events: EditorVerificationEvent[] = [];
    manager.subscribe((event) => events.push(event));
    await manager.runToReport(
      input({ kinds: ["targeted-test"], targetPath: "src/a.test.ts" }),
      controller.signal,
    );
    const started = events.find((e) => e.kind === "run-started");
    const raw = evidenceStore.get(started?.runId ?? "");
    expect(raw).toBeDefined();
  });

  it("rejects (fail-closed) when evidence cannot be written, instead of returning an unaudited report", async () => {
    const port = fakePort(report(["targeted-test"]));
    const failingStore: EvidenceStore = {
      ...evidenceStore,
      put: (): string => {
        throw new Error("disk full");
      },
    };
    const manager = makeManager({ execute: port.port, evidenceStore: failingStore });
    const controller = new AbortController();
    const onWithheldReport = vi.fn();
    await expect(
      manager.runToReport(
        input({ kinds: ["targeted-test"], targetPath: "src/a.test.ts", onWithheldReport }),
        controller.signal,
      ),
    ).rejects.toThrow(VerificationRunnerError);
    // Nothing is returned, but what ran is handed over: a red result stays owed.
    expect(onWithheldReport).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ report: report(["targeted-test"]) }),
    );
  });
});

// #3452: the agent path's own plumbing around the injected execute port -- runToReport must ask
// for a dependency bootstrap and forward every orchestrator output through onStepOutput, bounded,
// and must leave exactly one body-free activity line behind for a report that bootstrapped
// dependencies (and none for one that did not).
describe("VerificationRunnerManager — runToReport's dependency-bootstrap and step-output plumbing (#3452)", () => {
  it('passes dependencyBootstrap "auto" and an onStepOutput sink to the execute port, and returns everything pushed through it as failureOutput', async () => {
    const outputs: VerificationStepOutput[] = [
      { step: "dependencies", scriptName: undefined, excerpt: "npm install failed" },
      { step: "targeted-test", scriptName: "vitest", excerpt: "1 failing" },
    ];
    let observedBootstrap: "off" | "auto" | undefined;
    let observedOnStepOutput: ((output: VerificationStepOutput) => void) | undefined;
    const port: VerificationExecutePort = (args) => {
      observedBootstrap = args.dependencyBootstrap;
      observedOnStepOutput = args.onStepOutput;
      for (const output of outputs) args.onStepOutput?.(output);
      return Promise.resolve({
        report: report(["targeted-test"]),
        probe: { available: true, backend: "test-backend" },
      });
    };
    const manager = makeManager({ execute: port });

    const { failureOutput } = await manager.runToReport(
      input({ kinds: ["targeted-test"], targetPath: "src/a.test.ts" }),
      new AbortController().signal,
    );

    expect(observedBootstrap).toBe("auto");
    expect(typeof observedOnStepOutput).toBe("function");
    expect(failureOutput).toEqual(outputs);
  });

  it("hands a native run's host platform to the execute port, and none for a run without one", async () => {
    const observed: unknown[] = [];
    const port: VerificationExecutePort = (args) => {
      observed.push(args.sharedHostPlatform);
      return Promise.resolve({
        report: report(["targeted-test"]),
        probe: { available: true, backend: "test-backend" },
      });
    };
    const manager = makeManager({ execute: port });
    const host = { os: "darwin", cpu: "arm64" } as const;

    await manager.runToReport(
      {
        ...input({ kinds: ["targeted-test"], targetPath: "src/a.test.ts" }),
        sharedHostPlatform: host,
      },
      new AbortController().signal,
    );
    await manager.runToReport(
      input({ kinds: ["targeted-test"], targetPath: "src/a.test.ts" }),
      new AbortController().signal,
    );

    expect(observed).toEqual([host, undefined]);
  });

  it("caps failureOutput at 8 entries even when the port pushes more through onStepOutput", async () => {
    // MAX_FAILURE_OUTPUTS (verificationRunner.ts) is 8 and module-private; pinned by its observable
    // effect rather than by importing it.
    const many: VerificationStepOutput[] = Array.from({ length: 12 }, (_, index) => ({
      step: "targeted-test",
      scriptName: "vitest",
      excerpt: `failure ${String(index)}`,
    }));
    const port: VerificationExecutePort = (args) => {
      for (const output of many) args.onStepOutput?.(output);
      return Promise.resolve({
        report: report(["targeted-test"]),
        probe: { available: true, backend: "test-backend" },
      });
    };
    const manager = makeManager({ execute: port });

    const { failureOutput } = await manager.runToReport(
      input({ kinds: ["targeted-test"], targetPath: "src/a.test.ts" }),
      new AbortController().signal,
    );

    expect(failureOutput).toHaveLength(8);
    expect(failureOutput).toEqual(many.slice(0, 8));
  });

  it("writes exactly one body-free editor.verification.dependencies activity line when the report carries a dependencies summary", async () => {
    const events: ServerLogEvent[] = [];
    const withDependencies: VerificationReport = {
      ...report(["targeted-test"]),
      dependencies: { state: "installed", lockfile: "created", exitCode: 0, durationMs: 4_200 },
    };
    const manager = makeManager({
      activityLog: { write: (event): void => void events.push(event) },
      execute: fakePort(withDependencies).port,
    });

    await manager.runToReport(
      input({
        kinds: ["targeted-test"],
        targetPath: "src/a.test.ts",
        correlationId: "deps-present",
      }),
      new AbortController().signal,
    );

    const dependencyLines = events.filter(
      (event) => event.op === "editor.verification.dependencies",
    );
    expect(dependencyLines).toHaveLength(1);
    expect(dependencyLines[0]).toMatchObject({
      op: "editor.verification.dependencies",
      correlationId: "deps-present",
      extra: { state: "installed", lockfile: "created", exitCode: 0, durationMs: 4_200 },
    });
    expect(JSON.stringify(dependencyLines)).not.toContain(workspaceRoot);
    const proven = expectActivityLogProof(
      "editor.verification.dependencies.emitted-line",
      formatActivityLogProofLine(dependencyLines[0] ?? {}),
    );
    expect(proven).toMatchObject({ state: "installed", lockfile: "created" });
  });

  // #4877: the line names which registry the install was handed, never its address.
  it("names the configured registry's kind and its proxy route on the dependencies line", async () => {
    const events: ServerLogEvent[] = [];
    const withDependencies: VerificationReport = {
      ...report(["targeted-test"]),
      dependencies: { state: "installed", lockfile: "present", exitCode: 0, durationMs: 10 },
    };
    const manager = makeManager({
      activityLog: { write: (event): void => void events.push(event) },
      execute: fakePort(withDependencies).port,
      dependencyRegistry: () => ({
        url: "https://nexus.example.test/repository/npm-group/",
        scopes: [
          {
            scope: "@corp",
            url: "https://nexus.example.test/corp/",
            upstreamProxy: "http://proxy.example.test:3128",
          },
          { scope: "@gone", url: "https://unusable-scope-registry.invalid/" },
        ],
      }),
    });

    await manager.runToReport(
      input({
        kinds: ["targeted-test"],
        targetPath: "src/a.test.ts",
        correlationId: "deps-gateway",
      }),
      new AbortController().signal,
    );

    const line = events.find((event) => event.op === "editor.verification.dependencies");
    expect(line).toMatchObject({
      correlationId: "deps-gateway",
      extra: {
        registrySource: "configured",
        registryProxied: true,
        registryScopeCount: 2,
        registryUnusableScopeCount: 1,
      },
    });
    expect(JSON.stringify(line)).not.toContain("@corp");
    expect(JSON.stringify(line)).not.toContain("nexus.example.test");
    expect(JSON.stringify(line)).not.toContain("proxy.example.test");
  });

  // #4522: an install for the native runtime's own shell names that consumer and its closed refusal,
  // so the timeline tells it from the governed steps' own install.
  it.each(["lockfile-mismatch", "installed-platform-foreign"] as const)(
    "names the host-shell consumer and its refusal %s on the dependencies line",
    async (refusalReason) => {
      const events: ServerLogEvent[] = [];
      const hostShell: VerificationReport = {
        ...report(["targeted-test"]),
        dependencies: {
          state: "refused",
          lockfile: "present",
          exitCode: null,
          durationMs: 3,
          detail: "the lockfile does not record what package.json declares",
          refusalReason,
          consumer: "host-shell",
        },
      };
      const manager = makeManager({
        activityLog: { write: (event): void => void events.push(event) },
        execute: fakePort(hostShell).port,
      });

      await manager.runToReport(
        input({
          kinds: ["targeted-test"],
          targetPath: "src/a.test.ts",
          correlationId: "deps-shell",
        }),
        new AbortController().signal,
      );

      const line = events.find((event) => event.op === "editor.verification.dependencies");
      expect(line).toMatchObject({
        correlationId: "deps-shell",
        extra: { state: "refused", refusalReason, consumer: "host-shell" },
      });
      const proven = expectActivityLogProof(
        "editor.verification.dependencies.emitted-line",
        formatActivityLogProofLine(line ?? {}),
      );
      expect(proven).toMatchObject({ consumer: "host-shell", refusalReason });
      expect(JSON.stringify(line)).not.toContain("package.json declares");
    },
  );

  // #4522: a tree Keiko did not install is left alone, and the timeline says so: nothing installed,
  // no receipt of this process, for the run's own shell.
  it("records a tree it left alone for the host shell without a receipt", async () => {
    const events: ServerLogEvent[] = [];
    const leftAlone: VerificationReport = {
      ...report(["targeted-test"]),
      dependencies: {
        state: "none",
        lockfile: "present",
        exitCode: null,
        durationMs: 0,
        completionReceipt: "missing",
        completionRecorded: false,
        consumer: "host-shell",
      },
    };
    // The summary the orchestrator emits for this tree, which the run-completed event validates.
    expect(isVerificationDependencySummary(leftAlone.dependencies)).toBe(true);
    const manager = makeManager({
      activityLog: { write: (event): void => void events.push(event) },
      execute: fakePort(leftAlone).port,
    });

    await manager.runToReport(
      input({ kinds: ["targeted-test"], targetPath: "src/a.test.ts", correlationId: "deps-left" }),
      new AbortController().signal,
    );

    const line = events.find((event) => event.op === "editor.verification.dependencies");
    const proven = expectActivityLogProof(
      "editor.verification.dependencies.emitted-line",
      formatActivityLogProofLine(line ?? {}),
    );
    expect(proven).toMatchObject({
      state: "none",
      completionReceipt: "missing",
      completionRecorded: false,
      consumer: "host-shell",
    });
  });

  // Whether an install over an existing tree could keep npm's record of the package sources.
  it.each([true, false])(
    "says on the dependencies line that the record was kept: %s",
    async (kept) => {
      const events: ServerLogEvent[] = [];
      const reinstalled: VerificationReport = {
        ...report(["targeted-test"]),
        dependencies: {
          state: "installed",
          lockfile: "present",
          exitCode: 0,
          durationMs: 5,
          recordKept: kept,
        },
      };
      expect(isVerificationDependencySummary(reinstalled.dependencies)).toBe(true);
      const manager = makeManager({
        activityLog: { write: (event): void => void events.push(event) },
        execute: fakePort(reinstalled).port,
      });

      await manager.runToReport(
        input({
          kinds: ["targeted-test"],
          targetPath: "src/a.test.ts",
          correlationId: "deps-kept",
        }),
        new AbortController().signal,
      );

      const line = events.find((event) => event.op === "editor.verification.dependencies");
      expect(formatActivityLogProofLine(line ?? {})).toContain(`"recordKept":${String(kept)}`);
    },
  );

  it("carries the install's registry egress counts on the dependencies line", async () => {
    const events: ServerLogEvent[] = [];
    const withEgress: VerificationReport = {
      ...report(["targeted-test"]),
      dependencies: {
        state: "refused",
        lockfile: "absent",
        exitCode: 1,
        durationMs: 900,
        egress: { allowed: 4, refused: 1 },
      },
    };
    const manager = makeManager({
      activityLog: { write: (event): void => void events.push(event) },
      execute: fakePort(withEgress).port,
    });

    await manager.runToReport(
      input({
        kinds: ["targeted-test"],
        targetPath: "src/a.test.ts",
        correlationId: "deps-egress",
      }),
      new AbortController().signal,
    );

    const line = events.find((event) => event.op === "editor.verification.dependencies");
    expect(line).toMatchObject({
      correlationId: "deps-egress",
      extra: { state: "refused", egressAllowed: 4, egressRefused: 1 },
    });
  });

  // Keiko 1.3.0 test on macOS (#3897): the line said only `refused`, so the log could not tell a
  // container that cannot install for this host from a refused source. It now names the closed reason.
  it("names a refused bootstrap's closed reason on the dependencies line", async () => {
    const events: ServerLogEvent[] = [];
    const refused: VerificationReport = {
      ...report(["targeted-test"]),
      dependencies: {
        state: "refused",
        lockfile: "present",
        exitCode: null,
        durationMs: 0,
        detail: "dependency installation refused",
        refusalReason: "install-target-foreign",
      },
    };
    const manager = makeManager({
      activityLog: { write: (event): void => void events.push(event) },
      execute: fakePort(refused).port,
    });

    await manager.runToReport(
      input({
        kinds: ["targeted-test"],
        targetPath: "src/a.test.ts",
        correlationId: "deps-foreign",
      }),
      new AbortController().signal,
    );

    const line = events.find((event) => event.op === "editor.verification.dependencies");
    expect(line).toMatchObject({
      correlationId: "deps-foreign",
      extra: { state: "refused", refusalReason: "install-target-foreign" },
    });
    expect(
      expectActivityLogProof(
        "editor.verification.dependencies.emitted-line",
        formatActivityLogProofLine(line ?? {}),
      ),
    ).toMatchObject({ state: "refused", refusalReason: "install-target-foreign" });
  });

  it("writes no editor.verification.dependencies line when the report carries no dependencies summary", async () => {
    const events: ServerLogEvent[] = [];
    const manager = makeManager({
      activityLog: { write: (event): void => void events.push(event) },
      execute: fakePort(report(["targeted-test"])).port,
    });

    await manager.runToReport(
      input({
        kinds: ["targeted-test"],
        targetPath: "src/a.test.ts",
        correlationId: "deps-absent",
      }),
      new AbortController().signal,
    );

    expect(events.some((event) => event.op === "editor.verification.dependencies")).toBe(false);
  });

  // #3452 follow-up: `executeAndReport` (the human path behind `execute`/`runPlan`) built the
  // SAME dependencyBootstrap request and recorded the same activity line by hand, alongside
  // executeAgentPlan's copy above -- and only the agent path was ever driven through a test. Both
  // call sites now build their orchestrator options from one shared helper (buildExecuteArgs); this
  // proves the human path gets identical behaviour rather than merely trusting the refactor.
  it('passes dependencyBootstrap "auto" to the execute port and writes the dependencies activity line for a human-triggered run', async () => {
    const withDependencies: VerificationReport = {
      ...report(["targeted-test"]),
      dependencies: { state: "installed", lockfile: "created", exitCode: 0, durationMs: 4_200 },
    };
    let observedBootstrap: "off" | "auto" | undefined;
    const port: VerificationExecutePort = (args) => {
      observedBootstrap = args.dependencyBootstrap;
      return Promise.resolve({
        report: withDependencies,
        probe: { available: true, backend: "test-backend" },
      });
    };
    const events: ServerLogEvent[] = [];
    const manager = makeManager({
      execute: port,
      activityLog: { write: (event): void => void events.push(event) },
    });
    const { done } = collect(manager);

    manager.execute(
      input({
        kinds: ["targeted-test"],
        targetPath: "src/a.test.ts",
        correlationId: "human-deps-present",
      }),
    );
    await done;

    expect(observedBootstrap).toBe("auto");
    const dependencyLines = events.filter(
      (event) => event.op === "editor.verification.dependencies",
    );
    expect(dependencyLines).toHaveLength(1);
    expect(dependencyLines[0]).toMatchObject({
      op: "editor.verification.dependencies",
      correlationId: "human-deps-present",
      extra: { state: "installed", lockfile: "created", exitCode: 0, durationMs: 4_200 },
    });
  });
});

describe("VerificationRunnerManager — catalog + edge cases", () => {
  it("records every closed terminal status count in the completion activity", async () => {
    const base = report(["typecheck", "lint"]);
    const terminalFailures: VerificationReport = {
      ...base,
      results: base.results.map((result, index) => ({
        ...result,
        status: index === 0 ? "timed-out" : "resource-exceeded",
      })),
      counts: counts({ "timed-out": 1, "resource-exceeded": 1 }),
    };
    const events: ServerLogEvent[] = [];
    const manager = makeManager({
      activityLog: { write: (event): void => void events.push(event) },
      execute: fakePort(terminalFailures).port,
      isWorkspaceTrustedForPackageScripts: () => true,
    });

    await manager.runToReport(
      input({ kinds: ["typecheck", "lint"], correlationId: "terminal-status-counts" }),
      new AbortController().signal,
    );

    expect(events).toContainEqual(
      expect.objectContaining({
        op: "editor.verification.execute",
        correlationId: "terminal-status-counts",
        extra: {
          completeness: "complete",
          state: "completed",
          loss: "none",
          runnerId: "vitest",
          verificationStatus: "failed",
          stepCount: 2,
          passedCount: 0,
          failedCount: 0,
          skippedCount: 0,
          deniedCount: 0,
          timedOutCount: 1,
          cancelledCount: 0,
          resourceExceededCount: 1,
          // F14 (#3873): the same line now also attributes the run's wall time and names the
          // isolation that applied. The twelve fields above are unchanged and still compared with
          // exact equality, so this pin only grew: an unregistered extra field still fails it.
          // The fixture's two 5 ms steps outlast its 5 ms report total, so the time outside the
          // steps clamps to zero, and the fake port's "test-backend" is not a sandbox backend.
          durationMs: 5,
          outsideStepsMs: 0,
          maxStepDurationMs: 5,
          typecheckStatus: "timed-out",
          typecheckDurationMs: 5,
          lintStatus: "resource-exceeded",
          lintDurationMs: 5,
          isolationBackend: "unknown",
          isolationAvailable: true,
        },
      }),
    );
  });

  it("records the selected Node runner and successful completion in the activity timeline", async () => {
    writeFileSync(
      join(workspaceRoot, "package.json"),
      JSON.stringify({ name: "fixture", scripts: { test: "node --test" } }),
      "utf8",
    );
    writeFileSync(join(workspaceRoot, "src", "native.test.js"), "", "utf8");
    const events: ServerLogEvent[] = [];
    const manager = makeManager({
      activityLog: { write: (event): void => void events.push(event) },
      execute: fakePort({ ...report(["targeted-test"]), overallStatus: "passed" }).port,
    });

    await manager.runToReport(
      input({
        kinds: ["targeted-test"],
        targetPath: "src/native.test.js",
        correlationId: "node-runner-success",
      }),
      new AbortController().signal,
    );

    expect(events).toContainEqual(
      expect.objectContaining({
        op: "editor.verification.execute",
        correlationId: "node-runner-success",
        extra: expect.objectContaining({
          state: "completed",
          runnerId: "node-test",
          verificationStatus: "passed",
        }) as unknown,
      }),
    );
  });

  it("records a closed Node runner refusal before execution", () => {
    writeFileSync(
      join(workspaceRoot, "package.json"),
      JSON.stringify({ name: "fixture", scripts: { test: "node --test" } }),
      "utf8",
    );
    const events: ServerLogEvent[] = [];
    const port = fakePort(report(["targeted-test"]));
    const manager = makeManager({
      activityLog: { write: (event): void => void events.push(event) },
      execute: port.port,
    });

    expect(() =>
      manager.execute(
        input({
          kinds: ["targeted-test"],
          targetPath: "src/missing.test.js",
          correlationId: "node-runner-refused",
        }),
      ),
    ).toThrow(expect.objectContaining({ code: "NO_RUNNABLE_STEPS" }));
    expect(port.calls).toBe(0);
    expect(events).toContainEqual(
      expect.objectContaining({
        op: "editor.verification.execute",
        correlationId: "node-runner-refused",
        errorKind: "invalid-request",
        extra: expect.objectContaining({
          state: "refused",
          runnerId: "node-test",
          reason: "NO_RUNNABLE_STEPS",
        }) as unknown,
      }),
    );
  });

  it("plans a Node native targeted test instead of reporting no runnable steps", async () => {
    writeFileSync(
      join(workspaceRoot, "package.json"),
      JSON.stringify({ name: "fixture", scripts: { test: "node --test" } }),
      "utf8",
    );
    writeFileSync(join(workspaceRoot, "src", "native.test.js"), "", "utf8");
    const port = fakePort(report(["targeted-test"]));
    const manager = makeManager({ execute: port.port });

    await manager.runToReport(
      input({ kinds: ["targeted-test"], targetPath: "src/native.test.js" }),
      new AbortController().signal,
    );

    expect(manager.discover(workspaceRoot).kinds).toContainEqual(
      expect.objectContaining({ kind: "targeted-test", available: true }),
    );
    expect(port.calls).toBe(1);
  });

  it("projects available kinds and trust state; targeted-test is trusted and framework-gated", () => {
    const manager = makeManager();
    const catalog = manager.discover(workspaceRoot);
    const byKind = new Map(catalog.kinds.map((k) => [k.kind, k]));
    expect(byKind.get("typecheck")?.available).toBe(true);
    expect(byKind.get("typecheck")?.trustState).toBe("approval-required");
    expect(byKind.get("build")?.available).toBe(false); // no build script in the fixture
    expect(byKind.get("targeted-test")?.trustState).toBe("trusted");
    expect(byKind.get("targeted-test")?.available).toBe(true); // vitest present
  });

  it("throws PROJECT_NOT_FOUND for an unknown project id", () => {
    const manager = makeManager();
    expect(() => manager.discover("/nope")).toThrow(VerificationRunnerError);
  });

  it("throws NO_RUNNABLE_STEPS when targeted-test resolves no file", () => {
    const port = fakePort(report(["targeted-test"]));
    const manager = makeManager({ execute: port.port });
    expect(() =>
      manager.execute(input({ kinds: ["targeted-test"], targetPath: "src/missing.test.ts" })),
    ).toThrow(VerificationRunnerError);
  });
});

// The ONE package-script trust rule every consumer asks (verification runner, command runner, agent
// verification route). An ordinary root is decided by its own standing grant alone — the worktree
// decider is never consulted for it — and any decider that throws fails the decision closed under
// its own reason instead of surfacing as an admitted run or an unexplained refusal.
describe("decideScriptTrust", () => {
  const ordinary: WorkspaceRootAccess = {
    kind: "ordinary",
    canonicalRoot: "/ordinary",
    fs: nodeWorkspaceFs,
  };

  it("decides an ordinary root by its own standing grant alone", () => {
    const worktreeHumanGrant = vi.fn((): boolean => true);
    expect(
      decideScriptTrust({
        access: ordinary,
        repositoryFs: nodeWorkspaceFs,
        standingTrust: (): boolean => true,
        worktreeHumanGrant,
        runAdmittedManifest: (): boolean => false,
      }),
    ).toEqual({ trusted: true, basis: "own-root" });
    expect(
      decideScriptTrust({
        access: ordinary,
        repositoryFs: nodeWorkspaceFs,
        standingTrust: (): boolean => false,
        worktreeHumanGrant,
        runAdmittedManifest: (): boolean => false,
      }),
    ).toEqual({ trusted: false, refusal: "root-not-trusted" });
    expect(worktreeHumanGrant).not.toHaveBeenCalled();
  });

  it("fails closed under its own reason when a decider throws", () => {
    expect(
      decideScriptTrust({
        access: ordinary,
        repositoryFs: nodeWorkspaceFs,
        standingTrust: (): boolean => {
          throw new Error("trust store unavailable");
        },
        worktreeHumanGrant: (): boolean => true,
        runAdmittedManifest: (): boolean => true,
      }),
    ).toEqual({ trusted: false, refusal: "decision-failed" });
  });

  // ADR-0147 D3, autonomous-delivery amendment (owner decision, 2026-09-10): the run's own manifest
  // is a basis only UNDER the repository's standing grant and only after the explicit worktree
  // grant was asked; a repository nobody trusted admits no run manifest, and an ordinary root never
  // consults it.
  describe("run-manifest basis", () => {
    const worktreeDir = mkdtempSync(join(tmpdir(), "keiko-run-manifest-"));
    const repositoryDir = mkdtempSync(join(tmpdir(), "keiko-run-manifest-repo-"));
    writeFileSync(join(repositoryDir, "package.json"), PACKAGE_JSON, "utf8");
    writeFileSync(
      join(worktreeDir, "package.json"),
      PACKAGE_JSON.replace('"vitest run"', '"vitest run --coverage"'),
      "utf8",
    );
    const drifted: WorkspaceRootAccess = {
      kind: "managed-task",
      canonicalRoot: worktreeDir,
      fs: nodeWorkspaceFs,
      repositoryRoot: repositoryDir,
    };
    afterAll(() => {
      rmSync(worktreeDir, { recursive: true, force: true });
      rmSync(repositoryDir, { recursive: true, force: true });
    });

    it("admits a drifted worktree under the repository's grant when the run left the manifest", () => {
      const runAdmittedManifest = vi.fn((): boolean => true);
      expect(
        decideScriptTrust({
          access: drifted,
          repositoryFs: nodeWorkspaceFs,
          standingTrust: (): boolean => true,
          worktreeHumanGrant: (): boolean => false,
          runAdmittedManifest,
        }),
      ).toEqual({ trusted: true, basis: "run-manifest" });
      expect(runAdmittedManifest).toHaveBeenCalledOnce();
    });

    it("prefers the explicit worktree grant and never asks the run when it holds", () => {
      const runAdmittedManifest = vi.fn((): boolean => true);
      expect(
        decideScriptTrust({
          access: drifted,
          repositoryFs: nodeWorkspaceFs,
          standingTrust: (): boolean => true,
          worktreeHumanGrant: (): boolean => true,
          runAdmittedManifest,
        }),
      ).toEqual({ trusted: true, basis: "worktree-human-grant" });
      expect(runAdmittedManifest).not.toHaveBeenCalled();
    });

    it("admits no run manifest for a repository nobody trusted", () => {
      const runAdmittedManifest = vi.fn((): boolean => true);
      expect(
        decideScriptTrust({
          access: drifted,
          repositoryFs: nodeWorkspaceFs,
          standingTrust: (): boolean => false,
          worktreeHumanGrant: (): boolean => false,
          runAdmittedManifest,
        }),
      ).toEqual({ trusted: false, refusal: "repository-not-trusted" });
      expect(runAdmittedManifest).not.toHaveBeenCalled();
    });

    it("still refuses the drift when the run left a different manifest than the one now present", () => {
      expect(
        decideScriptTrust({
          access: drifted,
          repositoryFs: nodeWorkspaceFs,
          standingTrust: (): boolean => true,
          worktreeHumanGrant: (): boolean => false,
          runAdmittedManifest: (): boolean => false,
        }),
      ).toEqual({ trusted: false, refusal: "worktree-manifest-drift" });
    });
  });
});

// F14 (#3873): a targeted-test verification took 28.5 s inside the Workbench run, the same path
// took 236 ms called directly, and the log held nothing between `workspace acquired` and
// `released`: the completion line carried neither a duration nor the isolation that ran the step.
// These pins prove the completion line now lets a reader attribute the wall time -- to the
// isolation probe, the dependency bootstrap or the steps themselves -- from the persisted line
// alone, through the real registered formatter, without a single command, argument, path or output.
type TimedStep = readonly [kind: VerificationKind, status: VerificationStatus, durationMs: number];

// Distinct, recognisable per-step wall times, so a test can tell which one a logged number came
// from. The command-bearing fields are sentinels the completion line must never repeat.
function timedReport(
  steps: readonly TimedStep[],
  totalMs: number,
  over: Partial<VerificationReport> = {},
): VerificationReport {
  const results = steps.map(([kind, status, durationMs]): VerificationResult => ({
    kind,
    scriptName: "SCRIPT-NAME-SENTINEL",
    command: "npm",
    args: ["run", "ARGUMENT-SENTINEL"],
    status,
    exitCode: status === "passed" ? 0 : 1,
    signal: null,
    durationMs,
    truncated: false,
    redacted: true,
    outputSummary: "OUTPUT-SENTINEL",
    appliedLimits: [],
    detail: "DETAIL-SENTINEL",
  }));
  const tally = counts({});
  for (const result of results) tally[result.status] += 1;
  return {
    workspaceRoot: "/ws",
    results,
    overallStatus: results.every((result) => result.status === "passed") ? "passed" : "failed",
    startedAtMs: 1,
    durationMs: totalMs,
    counts: tally,
    ...over,
  };
}

function completionLine(
  events: readonly ServerLogEvent[],
  correlationId: string,
): Record<string, unknown> {
  const event = events.find(
    (entry) =>
      entry.op === "editor.verification.execute" &&
      entry.correlationId === correlationId &&
      entry.extra?.state === "completed",
  );
  if (event === undefined) throw new Error("completion line missing");
  return expectActivityLogProof(
    "editor.verification.execute.emitted-line",
    formatActivityLogProofLine(event),
  );
}

const PLANNED_EVERY_KIND = ["typecheck", "lint", "test", "build", "targeted-test"] as const;
const STEP_FIELD_PREFIXES = ["test", "targetedTest", "typecheck", "lint", "build"] as const;

describe("VerificationRunnerManager — the completion line attributes a run's wall time (F14, #3873)", () => {
  function recordingManager(
    execute: VerificationExecutePort,
    over: Partial<VerificationRunnerManagerOptions> = {},
  ): { readonly manager: VerificationRunnerManager; readonly events: ServerLogEvent[] } {
    const events: ServerLogEvent[] = [];
    const manager = makeManager({
      activityLog: { write: (event): void => void events.push(event) },
      execute,
      isWorkspaceTrustedForPackageScripts: () => true,
      ...over,
    });
    return { manager, events };
  }

  it("attributes the 28.5 s run from the persisted line alone: total, outside-steps and step wall time, probe, isolation and bootstrap", async () => {
    // The F14 shape: one 236 ms targeted test inside a 28.5 s verification.
    const slow = timedReport([["targeted-test", "passed", 236]], 28_512, {
      overallStatus: "passed",
      dependencies: { state: "current", lockfile: "present", exitCode: null, durationMs: 0 },
    });
    const { manager, events } = recordingManager(
      fakePort(slow, false, {
        probe: { available: true, backend: "container-docker" },
        probeDurationMs: 7,
        networkEnforcement: "enforce-or-fail-closed",
      }).port,
    );

    await manager.runToReport(
      input({
        kinds: ["targeted-test"],
        targetPath: "src/a.test.ts",
        correlationId: "f14-slow-run",
      }),
      new AbortController().signal,
    );

    const line = completionLine(events, "f14-slow-run");
    expect(line).toMatchObject({
      op: "editor.verification.execute",
      correlationId: "f14-slow-run",
      state: "completed",
      verificationStatus: "passed",
      durationMs: 28_512,
      outsideStepsMs: 28_276,
      maxStepDurationMs: 236,
      targetedTestStatus: "passed",
      targetedTestDurationMs: 236,
      probeDurationMs: 7,
      isolationBackend: "container-docker",
      isolationAvailable: true,
      networkEnforcement: "enforce-or-fail-closed",
      dependencyBootstrap: "current",
    });
    // A kind the run did not plan leaves no field behind.
    for (const prefix of STEP_FIELD_PREFIXES.filter((entry) => entry !== "targetedTest")) {
      expect(line).not.toHaveProperty(`${prefix}Status`);
      expect(line).not.toHaveProperty(`${prefix}DurationMs`);
    }
    const text = JSON.stringify(line);
    for (const sentinel of [
      "SCRIPT-NAME-SENTINEL",
      "ARGUMENT-SENTINEL",
      "OUTPUT-SENTINEL",
      "DETAIL-SENTINEL",
      workspaceRoot,
    ]) {
      expect(text).not.toContain(sentinel);
    }
  });

  it("records each planned kind's status and wall time under its own closed field", async () => {
    const everyKind = timedReport(
      [
        ["typecheck", "passed", 1_100],
        ["lint", "failed", 2_200],
        ["test", "timed-out", 120_000],
        ["build", "skipped", 0],
        ["targeted-test", "denied", 0],
      ],
      125_000,
    );
    const { manager, events } = recordingManager(fakePort(everyKind).port);

    await manager.runToReport(
      input({
        kinds: [...PLANNED_EVERY_KIND],
        targetPath: "src/a.test.ts",
        correlationId: "f14-every-kind",
      }),
      new AbortController().signal,
    );

    expect(completionLine(events, "f14-every-kind")).toMatchObject({
      typecheckStatus: "passed",
      typecheckDurationMs: 1_100,
      lintStatus: "failed",
      lintDurationMs: 2_200,
      testStatus: "timed-out",
      testDurationMs: 120_000,
      buildStatus: "skipped",
      buildDurationMs: 0,
      targetedTestStatus: "denied",
      targetedTestDurationMs: 0,
      maxStepDurationMs: 120_000,
      durationMs: 125_000,
      // The report's total minus the five steps: what the bootstrap decision and orchestration took.
      outsideStepsMs: 1_700,
    });
  });

  it("keeps the fully populated line inside the persisted-line bound, with every duration fifteen digits long", async () => {
    // ~31,700 years: far beyond any real run, and still a safe integer once the evidence entry adds
    // the run's start time to it.
    const ceiling = 999_999_999_999_999;
    const worst = timedReport(
      [
        ["typecheck", "resource-exceeded", ceiling],
        ["lint", "resource-exceeded", ceiling],
        ["test", "resource-exceeded", ceiling],
        ["build", "resource-exceeded", ceiling],
        ["targeted-test", "resource-exceeded", ceiling],
      ],
      ceiling,
      {
        dependencies: { state: "timed-out", lockfile: "created", exitCode: 1, durationMs: ceiling },
      },
    );
    const { manager, events } = recordingManager(
      fakePort(worst, false, {
        probe: { available: true, backend: "container-podman" },
        probeDurationMs: ceiling,
        networkEnforcement: "enforce-or-fail-closed",
      }).port,
    );

    await manager.runToReport(
      input({
        kinds: [...PLANNED_EVERY_KIND],
        targetPath: "src/a.test.ts",
        correlationId: "f14-worst-case",
      }),
      new AbortController().signal,
    );

    const event = events.find(
      (entry) => entry.op === "editor.verification.execute" && entry.extra?.state === "completed",
    );
    expect(Buffer.byteLength(formatActivityLogProofLine(event ?? {}), "utf8")).toBeLessThanOrEqual(
      MAX_LOG_LINE_BYTES,
    );
    expect(completionLine(events, "f14-worst-case")).toMatchObject({
      durationMs: ceiling,
      outsideStepsMs: 0,
      maxStepDurationMs: ceiling,
      probeDurationMs: ceiling,
      dependencyBootstrap: "timed-out",
    });
  });

  it("rounds a fractional wall time to whole milliseconds instead of losing the line", async () => {
    const fractional = timedReport([["typecheck", "passed", 12.6]], 20.4, {
      overallStatus: "passed",
    });
    const { manager, events } = recordingManager(
      fakePort(fractional, false, {
        probe: { available: true, backend: "bubblewrap" },
        probeDurationMs: 0.4,
      }).port,
    );

    await manager.runToReport(
      input({ kinds: ["typecheck"], correlationId: "f14-fractional" }),
      new AbortController().signal,
    );

    expect(completionLine(events, "f14-fractional")).toMatchObject({
      durationMs: 20,
      typecheckDurationMs: 13,
      maxStepDurationMs: 13,
      outsideStepsMs: 7,
      probeDurationMs: 0,
    });
  });

  it("still attributes a run the operator aborted: its wall time, isolation and cancelled step", async () => {
    const cancelled = timedReport([["targeted-test", "cancelled", 1_875]], 1_900, {
      overallStatus: "cancelled",
    });
    const { manager, events } = recordingManager(
      fakePort(cancelled, true, {
        probe: { available: true, backend: "seatbelt" },
        probeDurationMs: 2,
        networkEnforcement: "enforce-or-fail-closed",
      }).port,
    );
    const { done } = collect(manager);

    const start = manager.execute(
      input({
        kinds: ["targeted-test"],
        targetPath: "src/a.test.ts",
        correlationId: "f14-aborted-run",
      }),
    );
    expect(manager.abort(start.runId)).toBe(true);
    await done;

    expect(completionLine(events, "f14-aborted-run")).toMatchObject({
      verificationStatus: "cancelled",
      cancelledCount: 1,
      targetedTestStatus: "cancelled",
      targetedTestDurationMs: 1_875,
      durationMs: 1_900,
      outsideStepsMs: 25,
      isolationBackend: "seatbelt",
      isolationAvailable: true,
      networkEnforcement: "enforce-or-fail-closed",
    });
  });

  it("names the fail-closed isolation of a run the host could not confine and denied before spawning", async () => {
    const denied = timedReport([["typecheck", "denied", 0]], 3);
    const { manager, events } = recordingManager(
      fakePort(denied, false, {
        probe: { available: false, backend: "none" },
        probeDurationMs: 1,
        networkEnforcement: "enforce-or-fail-closed",
      }).port,
    );

    await manager.runToReport(
      input({ kinds: ["typecheck"], correlationId: "f14-fail-closed" }),
      new AbortController().signal,
    );

    expect(completionLine(events, "f14-fail-closed")).toMatchObject({
      verificationStatus: "failed",
      deniedCount: 1,
      typecheckStatus: "denied",
      typecheckDurationMs: 0,
      isolationBackend: "none",
      isolationAvailable: false,
      networkEnforcement: "enforce-or-fail-closed",
    });
  });

  it("claims only what the execution reported: an unlisted backend label is unknown and nothing is invented", async () => {
    const { manager, events } = recordingManager(
      fakePort(timedReport([], 4, { overallStatus: "failed" })).port,
    );

    await manager.runToReport(
      input({ kinds: ["typecheck"], correlationId: "f14-unreported" }),
      new AbortController().signal,
    );

    const line = completionLine(events, "f14-unreported");
    expect(line).toMatchObject({ isolationBackend: "unknown", isolationAvailable: true });
    for (const absent of [
      "probeDurationMs",
      "networkEnforcement",
      "dependencyBootstrap",
      "maxStepDurationMs",
    ]) {
      expect(line).not.toHaveProperty(absent);
    }
  });

  it.each(["none", "current", "installed", "refused", "failed", "timed-out", "cancelled"] as const)(
    "records the dependency bootstrap outcome %s on the completion line",
    async (state) => {
      const bootstrapped = timedReport([["typecheck", "skipped", 0]], 9, {
        dependencies: { state, lockfile: "present", exitCode: null, durationMs: 0 },
      });
      const { manager, events } = recordingManager(fakePort(bootstrapped).port);

      await manager.runToReport(
        input({ kinds: ["typecheck"], correlationId: "f14-bootstrap-state" }),
        new AbortController().signal,
      );

      expect(completionLine(events, "f14-bootstrap-state")).toMatchObject({
        dependencyBootstrap: state,
      });
    },
  );

  it("gives the human-triggered run the same attribution as the agent run", async () => {
    const human = timedReport([["targeted-test", "failed", 410]], 520);
    const { manager, events } = recordingManager(
      fakePort(human, false, {
        probe: { available: true, backend: "bubblewrap" },
        probeDurationMs: 3,
        networkEnforcement: "enforce-or-fail-closed",
      }).port,
    );
    const { done } = collect(manager);

    manager.execute(
      input({
        kinds: ["targeted-test"],
        targetPath: "src/a.test.ts",
        correlationId: "f14-human-run",
      }),
    );
    await done;

    expect(completionLine(events, "f14-human-run")).toMatchObject({
      verificationStatus: "failed",
      durationMs: 520,
      outsideStepsMs: 110,
      targetedTestStatus: "failed",
      targetedTestDurationMs: 410,
      probeDurationMs: 3,
      isolationBackend: "bubblewrap",
    });
  });

  it("leaves a run whose execution threw with its refusal line only, never a half-filled completion", async () => {
    const { manager, events } = recordingManager(() => Promise.reject(new Error("execution lost")));

    await expect(
      manager.runToReport(
        input({ kinds: ["typecheck"], correlationId: "f14-execution-threw" }),
        new AbortController().signal,
      ),
    ).rejects.toThrow("execution lost");

    const states = events
      .filter((event) => event.op === "editor.verification.execute")
      .map((event) => event.extra?.state);
    expect(states).toEqual(["selected", "refused"]);
  });
});

describe("verification diagnostic retention", () => {
  function retained(events: readonly ServerLogEvent[], op: string): number {
    const event = events.find((entry) => entry.op === op && entry.extra?.state !== "selected");
    if (event === undefined) throw new Error("verification event missing");
    formatActivityLogProofLine(event);
    return observedFailureQuery([event]).events.filter((entry) => entry.parsed.view.op === op)
      .length;
  }

  it.each(["none", "current", "installed", "failed", "timed-out", "cancelled"] as const)(
    "keeps only actual dependency failures mandatory: %s",
    async (state) => {
      const events: ServerLogEvent[] = [];
      const failed = state === "failed" || state === "timed-out" || state === "cancelled";
      const result: VerificationReport = {
        ...report(["typecheck"]),
        dependencies: { state, lockfile: "present", exitCode: failed ? 1 : 0, durationMs: 1 },
      };
      const manager = makeManager({
        execute: fakePort(result).port,
        activityLog: {
          write: (event): void => {
            events.push(event);
          },
        },
        isWorkspaceTrustedForPackageScripts: () => true,
      });
      await manager.runToReport(
        input({ correlationId: "dependency-retention-proof" }),
        new AbortController().signal,
      );
      expect(retained(events, "editor.verification.dependencies")).toBe(failed ? 1 : 0);
    },
  );

  it.each(["passed", "skipped", "denied", "failed", "timed-out", "resource-exceeded"] as const)(
    "keeps actual completed verification failure mandatory: %s",
    async (status) => {
      const events: ServerLogEvent[] = [];
      const base = report(["typecheck"]);
      const result: VerificationReport = {
        ...base,
        overallStatus: status,
        counts: counts({ [status]: 1 }),
        results: base.results.map((step) => ({ ...step, status })),
      };
      const manager = makeManager({
        execute: fakePort(result).port,
        activityLog: {
          write: (event): void => {
            events.push(event);
          },
        },
        isWorkspaceTrustedForPackageScripts: () => true,
      });
      await manager.runToReport(
        input({ correlationId: "verification-retention-proof" }),
        new AbortController().signal,
      );
      const failed =
        status === "failed" || status === "timed-out" || status === "resource-exceeded";
      expect(retained(events, "editor.verification.execute")).toBe(failed ? 1 : 0);
    },
  );
});

describe("VerificationRunnerManager — targeted project evidence", () => {
  function nestedProject(): void {
    mkdirSync(join(workspaceRoot, "packages/ui/src"), { recursive: true });
    writeFileSync(join(workspaceRoot, "packages/ui/package.json"), "{}");
    writeFileSync(join(workspaceRoot, "packages/ui/vitest.config.mjs"), "export default {};");
    writeFileSync(join(workspaceRoot, "packages/ui/src/a.test.ts"), "");
  }

  it("records actual nested selection on the existing Workbench verification caller", async () => {
    nestedProject();
    const events: ServerLogEvent[] = [];
    const port = fakePort(report(["targeted-test"]));
    const manager = makeManager({
      execute: port.port,
      activityLog: {
        write: (event) => {
          events.push(event);
        },
      },
    });
    await manager.runToReport(
      input({
        kinds: ["targeted-test"],
        targetPath: "packages/ui/src/a.test.ts",
        correlationId: "nested-selection-evidence",
      }),
      new AbortController().signal,
    );
    const event = events.find((item) => item.extra?.state === "selected");
    if (event === undefined) throw new Error("targeted project evidence missing");
    const line = expectActivityLogProof(
      "editor.verification.execute.emitted-line",
      formatActivityLogProofLine(event),
    );
    expect(line).toMatchObject({
      targetedProjectCount: 1,
      nestedProjectCount: 1,
    });
    expect(line.targetedProjectRootSha256).toMatch(/^[a-f\d]{64}$/u);
    expect(JSON.stringify(events)).not.toContain("packages/ui");
    expect(JSON.stringify(events)).not.toContain(workspaceRoot);
  });

  // FU-1221-37.1: the check list names where the check ran, not the folder somebody asked for.
  it("says which package a check ran in when none was asked for", async () => {
    nestedProject();
    const port = fakePort(report(["targeted-test"]));
    const outcome = await makeManager({ execute: port.port }).runToReport(
      input({ kinds: ["targeted-test"], targetPath: "packages/ui/src/a.test.ts" }),
      new AbortController().signal,
    );
    expect(outcome.packageDir).toBe("packages/ui");
  });

  it("distinguishes ordinary root tests from nested projects without inventing a root", async () => {
    const events: ServerLogEvent[] = [];
    const manager = makeManager({
      execute: fakePort(report(["targeted-test"])).port,
      activityLog: {
        write: (event) => {
          events.push(event);
        },
      },
    });
    await manager.runToReport(
      input({ kinds: ["targeted-test"], targetPath: "src/a.test.ts" }),
      new AbortController().signal,
    );
    const event = events.find((item) => item.extra?.state === "selected");
    if (event === undefined) throw new Error("root project evidence missing");
    const line = expectActivityLogProof(
      "editor.verification.execute.emitted-line",
      formatActivityLogProofLine(event),
    );
    expect(line).toMatchObject({ targetedProjectCount: 1, nestedProjectCount: 0 });
    expect(line.targetedProjectRootSha256).toMatch(/^[a-f\d]{64}$/u);
  });

  it("retains the actual final guard cause in the existing log when a report fails", async () => {
    nestedProject();
    const events: ServerLogEvent[] = [];
    const records: ServerDiagnosticRecord[] = [];
    const failure = new Error("PRIVATE_FINAL_GUARD", { cause: new TypeError("PRIVATE_CAUSE") });
    const availability = vi.spyOn(sandbox, "probeBackends").mockReturnValue({
      bubblewrap: true,
      unshare: false,
      seatbelt: false,
      docker: false,
      podman: false,
    });
    const platform = vi.spyOn(sandbox, "currentPlatform").mockReturnValue("linux");
    const manager = makeManager({
      diagnostics: {
        record: (record) => {
          records.push(record);
        },
      },
      activityLog: {
        write: (event) => {
          events.push(event);
        },
      },
      execute: (args) =>
        executeVerificationEnforced({
          ...args,
          dependencyBootstrap: "off",
          fs: {
            ...nodeWorkspaceFs,
            stat: (path) => {
              if (path === join(realpathSync(workspaceRoot), "packages/ui")) throw failure;
              return nodeWorkspaceFs.stat(path);
            },
          },
        }),
    });
    try {
      const outcome = await manager.runToReport(
        input({
          kinds: ["targeted-test"],
          targetPath: "packages/ui/src/a.test.ts",
          correlationId: "final-guard-evidence",
        }),
        new AbortController().signal,
      );
      expect(outcome.report.overallStatus).toBe("failed");
      const event = events.find((item) => item.extra?.state === "refused");
      if (event === undefined) throw new Error("targeted project evidence missing");
      const line = expectActivityLogProof(
        "editor.verification.execute.emitted-line",
        formatActivityLogProofLine(event),
      );
      expect(line).toMatchObject({
        targetedProjectRefused: true,
        reason: "INTERNAL",
      });
      expect(Array.isArray(line.frames)).toBe(true);
      expect(line.causeChain).toContain("TypeError");
      expect(records).toHaveLength(1);
      expect(JSON.stringify({ events, records })).not.toContain("PRIVATE_");
      expect(JSON.stringify({ events, records })).not.toContain(workspaceRoot);
    } finally {
      availability.mockRestore();
      platform.mockRestore();
    }
  });
});

// Owner decision (2026-11-02): in Full access the validated Authority Envelope already allows file
// and command work inside the run's workspace, so package-script trust is a mode-dependent
// disposition, not a hard denial. Ask for approval and Supervised workspace keep asking, exactly as
// before; the basis is recorded on the existing selection line.
describe("decideScriptTrust — autonomous envelope basis", () => {
  const root = mkdtempSync(join(tmpdir(), "keiko-envelope-"));
  const repository = mkdtempSync(join(tmpdir(), "keiko-envelope-repo-"));
  writeFileSync(join(root, "package.json"), PACKAGE_JSON, "utf8");
  afterAll(() => {
    rmSync(root, { recursive: true, force: true });
    rmSync(repository, { recursive: true, force: true });
  });
  const ordinary: WorkspaceRootAccess = {
    kind: "ordinary",
    canonicalRoot: root,
    fs: nodeWorkspaceFs,
  };
  const worktree: WorkspaceRootAccess = {
    kind: "managed-task",
    canonicalRoot: root,
    fs: nodeWorkspaceFs,
    repositoryRoot: repository,
  };
  function decide(
    access: WorkspaceRootAccess,
    autonomyMode: Parameters<typeof decideScriptTrust>[0]["autonomyMode"],
    standing = false,
  ): ReturnType<typeof decideScriptTrust> {
    return decideScriptTrust({
      access,
      autonomyMode,
      repositoryFs: nodeWorkspaceFs,
      standingTrust: (): boolean => standing,
      worktreeHumanGrant: (): boolean => false,
      runAdmittedManifest: (): boolean => false,
    });
  }

  it("admits the run's own root in autonomous-delivery without an operator decision", () => {
    const decision = decide(ordinary, "autonomous-delivery");
    expect(decision).toMatchObject({ trusted: true, basis: "autonomous-envelope" });
    expect(decision.trusted && decision.manifestDigest).toMatch(/^[0-9a-f]{64}$/u);
    expect(decide(worktree, "autonomous-delivery")).toMatchObject({
      trusted: true,
      basis: "autonomous-envelope",
    });
  });

  it.each([["governed-assist"], ["supervised-coding"], [undefined]] as const)(
    "keeps asking in %s (an ordinary root and a managed worktree)",
    (mode) => {
      expect(decide(ordinary, mode)).toEqual({ trusted: false, refusal: "root-not-trusted" });
      expect(decide(worktree, mode)).toEqual({
        trusted: false,
        refusal: "repository-not-trusted",
      });
    },
  );

  it("prefers an established basis over the envelope", () => {
    expect(decide(ordinary, "autonomous-delivery", true)).toEqual({
      trusted: true,
      basis: "own-root",
    });
  });

  it("admits a root without a manifest, but never one whose manifest basis is unknown", () => {
    const empty = mkdtempSync(join(tmpdir(), "keiko-envelope-empty-"));
    const broken = mkdtempSync(join(tmpdir(), "keiko-envelope-broken-"));
    try {
      writeFileSync(join(broken, "package.json"), "{ not json", "utf8");
      expect(
        decide(
          { kind: "ordinary", canonicalRoot: empty, fs: nodeWorkspaceFs },
          "autonomous-delivery",
        ),
      ).toEqual({ trusted: true, basis: "autonomous-envelope" });
      expect(
        decide(
          { kind: "ordinary", canonicalRoot: broken, fs: nodeWorkspaceFs },
          "autonomous-delivery",
        ),
      ).toEqual({ trusted: false, refusal: "root-not-trusted" });
    } finally {
      rmSync(empty, { recursive: true, force: true });
      rmSync(broken, { recursive: true, force: true });
    }
  });
});

describe("VerificationRunnerManager — script trust by autonomy mode and plan content", () => {
  function recording(): {
    readonly manager: VerificationRunnerManager;
    readonly events: ServerLogEvent[];
  } {
    const events: ServerLogEvent[] = [];
    const manager = makeManager({
      execute: fakePort(report(["typecheck"])).port,
      activityLog: { write: (event): void => void events.push(event) },
    });
    return { manager, events };
  }

  it("verifies without a trust pause in Full access and names the basis on the selection line", async () => {
    const { manager, events } = recording();
    await manager.runToReport(
      { ...input({ correlationId: "envelope-run" }), autonomyMode: "autonomous-delivery" },
      new AbortController().signal,
    );
    const selected = events.find((event) => event.extra?.state === "selected");
    expect(selected?.extra).toMatchObject({ trustBasis: "autonomous-envelope" });
    expect(selected?.extra?.trustManifestDigest).toMatch(/^[0-9a-f]{64}$/u);
  });

  it.each([["governed-assist"], ["supervised-coding"], [undefined]] as const)(
    "still refuses package scripts in %s until the operator allows them",
    async (autonomyMode) => {
      const { manager } = recording();
      await expect(
        manager.runToReport(
          { ...input(), ...(autonomyMode === undefined ? {} : { autonomyMode }) },
          new AbortController().signal,
        ),
      ).rejects.toMatchObject({ code: "WORKSPACE_TRUST_REQUIRED" });
    },
  );

  it("answers the wait probe with the run's mode", () => {
    const manager = makeManager();
    expect(manager.scriptTrustFor(workspaceRoot)).toMatchObject({ trusted: false });
    expect(manager.scriptTrustFor(workspaceRoot, "governed-assist")).toMatchObject({
      trusted: false,
    });
    expect(manager.scriptTrustFor(workspaceRoot, "autonomous-delivery")).toMatchObject({
      trusted: true,
      basis: "autonomous-envelope",
    });
  });

  it("never asks for trust when the plan holds no script that would run", async () => {
    writeFileSync(join(workspaceRoot, "package.json"), JSON.stringify({ name: "no-scripts" }));
    const { manager } = recording();
    const outcome = await manager.runToReport(
      input({ kinds: ["lint"] }),
      new AbortController().signal,
    );
    expect(outcome.report.overallStatus).toBeDefined();
    rmSync(join(workspaceRoot, "package.json"));
    await expect(
      manager.runToReport(input({ kinds: ["test"] }), new AbortController().signal),
    ).resolves.toBeDefined();
  });
});

describe("VerificationRunnerManager — nested packages in a repository without a root package.json", () => {
  const NESTED = "web/src/main/typescript/app";
  let mavenRoot: string;
  let mavenStore: UiStore;

  beforeEach(() => {
    mavenRoot = realpathSync(mkdtempSync(join(tmpdir(), "keiko-maven-")));
    writeFileSync(join(mavenRoot, "pom.xml"), "<project/>", "utf8");
    mkdirSync(join(mavenRoot, NESTED, "src"), { recursive: true });
    writeFileSync(
      join(mavenRoot, NESTED, "package.json"),
      JSON.stringify({
        name: "app",
        scripts: { test: "vitest run" },
        devDependencies: { vitest: "4.1.11" },
      }),
    );
    writeFileSync(join(mavenRoot, NESTED, "yarn.lock"), "# yarn lockfile v1\n");
    writeFileSync(join(mavenRoot, NESTED, "src", "widget.test.ts"), "");
    mavenStore = createInMemoryUiStore();
    mavenStore.createProject(mavenRoot, "maven");
  });
  afterEach(() => {
    mavenStore.close();
    rmSync(mavenRoot, { recursive: true, force: true });
  });

  function planner(): {
    readonly manager: VerificationRunnerManager;
    readonly plans: Parameters<VerificationExecutePort>[0]["plan"][];
  } {
    const plans: Parameters<VerificationExecutePort>[0]["plan"][] = [];
    const manager = createVerificationRunnerManager({
      store: mavenStore,
      evidenceStore,
      isWorkspaceTrustedForPackageScripts: () => true,
      execute: (args) => {
        plans.push(args.plan);
        return Promise.resolve({
          report: report(["test"]),
          probe: { available: true, backend: "test-backend" },
        });
      },
    });
    return { manager, plans };
  }
  const run = (
    manager: VerificationRunnerManager,
    over: Partial<VerificationRunInput>,
  ): Promise<unknown> =>
    manager.runToReport(
      { projectId: mavenRoot, kinds: ["test"], ...over },
      new AbortController().signal,
    );

  it("finds the single nested package and plans its yarn script, skipped until installed", async () => {
    const { manager, plans } = planner();
    await run(manager, {});
    expect(plans[0]).toMatchObject({ packageDir: NESTED, packageManager: "yarn" });
    expect(plans[0]?.steps[0]).toMatchObject({
      command: "yarn",
      args: ["run", "test"],
      cwd: NESTED,
      skipReason: "native shell required: yarn dependencies are not installed",
    });
  });

  it("runs the yarn script once the package's own tree is installed", async () => {
    mkdirSync(join(mavenRoot, NESTED, "node_modules"));
    const { manager, plans } = planner();
    await run(manager, {});
    expect(plans[0]?.steps[0]?.skipReason).toBeUndefined();
  });

  it("verifies a targeted test through the package that holds it", async () => {
    mkdirSync(join(mavenRoot, NESTED, "node_modules"));
    const { manager, plans } = planner();
    await run(manager, { kinds: ["targeted-test"], targetPath: `${NESTED}/src/widget.test.ts` });
    expect(plans[0]?.steps).toEqual([
      expect.objectContaining({
        kind: "targeted-test",
        command: "npx",
        args: ["vitest", "run", "--root", NESTED, "src/widget.test.ts"],
      }),
    ]);
    expect(plans[0]?.steps[0]?.cwd).toBeUndefined();
  });

  it("honours an explicit packageDir", async () => {
    writeFileSync(join(mavenRoot, "other.txt"), "");
    mkdirSync(join(mavenRoot, "tools"));
    writeFileSync(
      join(mavenRoot, "tools", "package.json"),
      JSON.stringify({ scripts: { test: "x" } }),
    );
    const { manager, plans } = planner();
    await run(manager, { packageDir: "tools" });
    expect(plans[0]).toMatchObject({ packageDir: "tools", packageManager: "npm" });
  });

  it("refuses an ambiguous workspace with the candidate folders, without asking for trust", async () => {
    mkdirSync(join(mavenRoot, "tools"));
    writeFileSync(join(mavenRoot, "tools", "package.json"), "{}");
    const manager = createVerificationRunnerManager({
      store: mavenStore,
      evidenceStore,
      execute: fakePort(report(["test"])).port,
    });
    await expect(run(manager, {})).rejects.toMatchObject({
      code: "NO_RUNNABLE_STEPS",
      candidates: ["tools", NESTED],
    });
  });

  it.each(["../escape", "/etc", "nothing-here"])(
    "refuses the packageDir %j",
    async (packageDir) => {
      const { manager, plans } = planner();
      await expect(run(manager, { packageDir })).rejects.toMatchObject({
        code: "NO_RUNNABLE_STEPS",
      });
      expect(plans).toHaveLength(0);
    },
  );

  it("leaves a root package.json untouched: the root plan, npm, no package folder", async () => {
    writeFileSync(
      join(mavenRoot, "package.json"),
      JSON.stringify({ name: "root", scripts: { test: "vitest run" } }),
    );
    writeFileSync(join(mavenRoot, "README.md"), "");
    const { manager, plans } = planner();
    await run(manager, { targetPath: "README.md", kinds: ["test"] });
    expect(plans[0]?.packageDir).toBeUndefined();
    expect(plans[0]?.steps[0]).toMatchObject({ command: "npm", args: ["test"] });
    expect(plans[0]?.steps[0]?.cwd).toBeUndefined();
  });

  it("runs the scripts of the package that holds the target, also below a root package.json", async () => {
    writeFileSync(
      join(mavenRoot, "package.json"),
      JSON.stringify({ name: "root", scripts: { test: "vitest run" } }),
    );
    const { manager, plans } = planner();
    await run(manager, { targetPath: `${NESTED}/src/widget.test.ts`, kinds: ["test"] });
    expect(plans[0]).toMatchObject({ packageDir: NESTED, packageManager: "yarn" });
    expect(plans[0]?.steps[0]).toMatchObject({ command: "yarn", cwd: NESTED });
  });
});

describe("VerificationRunnerManager — previewCommands for the approval card (ADR-0124 D6)", () => {
  function silent(): {
    readonly manager: VerificationRunnerManager;
    readonly touched: string[];
  } {
    const touched: string[] = [];
    const manager = makeManager({
      execute: ((): never => {
        touched.push("execute");
        throw new TypeError("preview must not execute");
      }) as unknown as VerificationRunnerManagerOptions["execute"],
      probeIsolation: (): never => {
        touched.push("probeIsolation");
        throw new TypeError("preview must not probe isolation");
      },
      isWorkspaceTrustedForPackageScripts: (): boolean => {
        touched.push("trust");
        return false;
      },
      activityLog: { write: (): void => void touched.push("activityLog") },
      diagnostics: { record: (): void => void touched.push("diagnostics") },
    });
    return { manager, touched };
  }

  it("plans the project's own typecheck command without a trust decision, probe, spawn or log line", () => {
    const { manager, touched } = silent();
    const preview = manager.previewCommands({ projectId: workspaceRoot, kinds: ["typecheck"] });
    if (preview.kind !== "steps") throw new TypeError("expected planned steps");
    expect(preview.steps).toHaveLength(1);
    expect(preview.steps[0]?.command).toBe("npm");
    expect(preview.steps[0]?.args).toContain("typecheck");
    expect(preview.probeFailures).toBe(0);
    expect(touched).toEqual([]);
    expect(manager.inFlightCount()).toBe(0);
  });

  it("carries the script body behind npm run, read from the same package.json", () => {
    writeFileSync(
      join(workspaceRoot, "package.json"),
      JSON.stringify({ name: "x", scripts: { typecheck: "tsc --noEmit -p tsconfig.app.json" } }),
    );
    const preview = silentPreview({ kinds: ["typecheck"] });
    if (preview.kind !== "steps") throw new TypeError("expected planned steps");
    expect(preview.steps[0]).toMatchObject({
      scriptName: "typecheck",
      scriptBody: "tsc --noEmit -p tsconfig.app.json",
    });
  });

  it("carries the pre and post scripts npm runs around the script, and says so when it cannot tell", () => {
    writeFileSync(
      join(workspaceRoot, "package.json"),
      JSON.stringify({
        scripts: { pretest: "node pre.js", test: "vitest run", posttest: "node post.js" },
      }),
    );
    const shown = silentPreview({ kinds: ["test"] });
    if (shown.kind !== "steps") throw new TypeError("expected planned steps");
    expect(shown.steps[0]?.lifecycle).toEqual({
      known: true,
      pre: "node pre.js",
      post: "node post.js",
    });
    writeFileSync(join(workspaceRoot, ".npmrc"), "script-shell=/bin/zsh\n");
    const refused = silentPreview({ kinds: ["test"] });
    if (refused.kind !== "steps") throw new TypeError("expected planned steps");
    expect(refused.steps[0]?.lifecycle).toEqual({ known: false });
  });

  it("sees a package.json rewritten between preview and run: the planned script body changes", () => {
    const bodyOf = (): string | undefined => {
      const preview = silentPreview({ kinds: ["typecheck"] });
      return preview.kind === "steps" ? preview.steps[0]?.scriptBody : undefined;
    };
    writeFileSync(
      join(workspaceRoot, "package.json"),
      JSON.stringify({ scripts: { typecheck: "tsc --noEmit" } }),
    );
    const shown = bodyOf();
    writeFileSync(
      join(workspaceRoot, "package.json"),
      JSON.stringify({ scripts: { typecheck: "node steal.js && tsc --noEmit" } }),
    );
    expect(shown).toBe("tsc --noEmit");
    expect(bodyOf()).toBe("node steal.js && tsc --noEmit");
  });

  it("throws the runner's own not-found for an unknown workspace, still silently", () => {
    const { manager, touched } = silent();
    expect(() => manager.previewCommands({ projectId: "/no/such/root", kinds: ["test"] })).toThrow(
      VerificationRunnerError,
    );
    expect(touched).toEqual([]);
  });

  it("asks for a package choice when the workspace holds several and the ask names none", () => {
    rmSync(join(workspaceRoot, "package.json"));
    for (const name of ["a", "b"]) {
      mkdirSync(join(workspaceRoot, name), { recursive: true });
      writeFileSync(
        join(workspaceRoot, name, "package.json"),
        JSON.stringify({ name, scripts: { test: "vitest run" } }),
      );
    }
    const { manager, touched } = silent();
    expect(manager.previewCommands({ projectId: workspaceRoot, kinds: ["test"] })).toMatchObject({
      kind: "package-selection-required",
    });
    expect(touched).toEqual([]);
  });

  it("does not guess whether Maven runs: a Maven project is host-dependent, never a probe", () => {
    rmSync(join(workspaceRoot, "package.json"));
    writeFileSync(join(workspaceRoot, "pom.xml"), "<project/>", "utf8");
    const { manager, touched } = silent();
    expect(manager.previewCommands({ projectId: workspaceRoot, kinds: ["test"] })).toMatchObject({
      kind: "host-dependent",
    });
    expect(touched).toEqual([]);
  });

  it("counts a package folder it could not read, without writing a line", () => {
    const { manager, touched } = silent();
    expect(
      manager.previewCommands({ projectId: workspaceRoot, kinds: ["test"], packageDir: "nope" }),
    ).toMatchObject({ kind: "unresolved" });
    expect(touched).toEqual([]);
  });

  function silentPreview(over: Partial<VerificationPreviewInput>): VerificationCommandPreview {
    return silent().manager.previewCommands({ projectId: workspaceRoot, kinds: ["test"], ...over });
  }

  describe("equals what execute plans", () => {
    const NESTED = "web/app";

    function nestedWorkspace(): void {
      rmSync(join(workspaceRoot, "package.json"));
      for (const dir of [NESTED, "tools"]) {
        mkdirSync(join(workspaceRoot, dir), { recursive: true });
        writeFileSync(
          join(workspaceRoot, dir, "package.json"),
          JSON.stringify({
            name: dir,
            scripts: { test: `vitest run ${dir}` },
            devDependencies: { vitest: "4.1.11" },
          }),
        );
        mkdirSync(join(workspaceRoot, dir, "node_modules"));
      }
    }

    async function plannedByExecute(
      over: Partial<VerificationRunInput>,
    ): Promise<readonly { command: string; args: readonly string[]; cwd?: string | undefined }[]> {
      const plans: Parameters<VerificationExecutePort>[0]["plan"][] = [];
      const manager = makeManager({
        isWorkspaceTrustedForPackageScripts: () => true,
        execute: (args) => {
          plans.push(args.plan);
          return Promise.resolve({
            report: report(["test"]),
            probe: { available: true, backend: "test-backend" },
          });
        },
      });
      await manager.runToReport(input({ kinds: ["test"], ...over }), new AbortController().signal);
      return (plans[0]?.steps ?? []).filter((step) => step.skipReason === undefined);
    }

    it.each([["web/app"], ["tools"]])(
      "plans the same steps for packageDir %s as the run does",
      async (packageDir) => {
        nestedWorkspace();
        const planned = await plannedByExecute({ packageDir });
        const preview = silentPreview({ kinds: ["test"], packageDir });
        if (preview.kind !== "steps") throw new TypeError("expected planned steps");
        expect(planned.length).toBeGreaterThan(0);
        expect(preview.steps.map(({ command, args, cwd }) => ({ command, args, cwd }))).toEqual(
          planned.map(({ command, args, cwd }) => ({ command, args, cwd })),
        );
      },
    );

    it("plans a targeted test through the package that holds it, as the run does", async () => {
      nestedWorkspace();
      mkdirSync(join(workspaceRoot, NESTED, "src"));
      writeFileSync(join(workspaceRoot, NESTED, "src", "a.test.ts"), "");
      const target = `${NESTED}/src/a.test.ts`;
      const planned = await plannedByExecute({ kinds: ["targeted-test"], targetPath: target });
      const preview = silentPreview({ kinds: ["targeted-test"], targetPath: target });
      if (preview.kind !== "steps") throw new TypeError("expected planned steps");
      expect(preview.steps.map(({ command, args }) => ({ command, args }))).toEqual(
        planned.map(({ command, args }) => ({ command, args })),
      );
    });
  });
});
