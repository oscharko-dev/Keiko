// Parallel Coding Workbenches (owner decision 2026-12-12) may share one Local checkout. Every branch
// switch Keiko's Git kernel runs moves that checkout's HEAD, so the kernel takes the one
// shared-checkout claim around it, whoever asked for it (the Git Client, a run's task branch, a
// Chat's Git write). These pins drive the real kernel against a real temporary repository.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { WorkspaceInfo } from "@oscharko-dev/keiko-workspace";
import type { GitDeliveryRepoPolicyPack } from "@oscharko-dev/keiko-contracts";
import { GIT_DELIVERY_POLICY_SCHEMA_VERSION } from "@oscharko-dev/keiko-contracts/runtime/git-delivery-policy";
import type { EvidenceStore } from "@oscharko-dev/keiko-evidence";
import { buildRedactor } from "../index.js";
import {
  holdWorkbenchCheckout,
  registerWorkbenchRunCheckouts,
  workbenchCheckoutHeld,
} from "../workbench-checkout.js";
import type { GitMutationCommand } from "@oscharko-dev/keiko-tools";
import {
  executeGovernedMutation,
  gitCommandMovesCheckoutHead,
  type GitDeliveryExecutionSeams,
} from "./execution.js";

const ALLOW_LOCAL: GitDeliveryRepoPolicyPack = {
  schemaVersion: GIT_DELIVERY_POLICY_SCHEMA_VERSION,
  repoId: "repo",
  rules: [],
  defaultRule: {
    decision: "constrained",
    constraints: [{ kind: "risk-class-ceiling", maxRiskClass: "local-mutation" }],
  },
};
const SEAMS: GitDeliveryExecutionSeams = { policyPacks: { repoPack: ALLOW_LOCAL } };

let root: string;

function git(args: readonly string[]): string {
  return execFileSync("git", [...args], { cwd: root, encoding: "utf8" }).trim();
}

function workspace(): WorkspaceInfo {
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

function deps(): {
  readonly env: Readonly<Record<string, string>>;
  readonly evidenceStore: EvidenceStore;
  readonly redactor: ReturnType<typeof buildRedactor>;
} {
  const evidenceStore = { append: vi.fn(), list: vi.fn(() => []) } as unknown as EvidenceStore;
  return { env: {}, evidenceStore, redactor: buildRedactor({}) };
}

function run(
  command: GitMutationCommand,
  seams: GitDeliveryExecutionSeams = SEAMS,
): ReturnType<typeof executeGovernedMutation> {
  return executeGovernedMutation(
    command,
    { required: false },
    workspace(),
    deps(),
    seams,
    undefined,
  );
}

function switchTo(
  branchName: string,
  seams: GitDeliveryExecutionSeams = SEAMS,
): ReturnType<typeof executeGovernedMutation> {
  return run({ kind: "branch-switch", branchName }, seams);
}

const ZERO_OID = "0".repeat(40);

function errorCodeOf(result: Awaited<ReturnType<typeof executeGovernedMutation>>): unknown {
  // The kernel's taxonomy files a `conflict` as recovery-required: re-resolve and try again.
  return result.outcome.status === "recovery-required"
    ? result.outcome.executionResult.errorCode
    : result.outcome.status;
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "keiko-gd-claim-")));
  vi.stubEnv("HOME", root);
  vi.stubEnv("XDG_CONFIG_HOME", root);
  git(["init", "-q", "-b", "main"]);
  git(["config", "user.email", "test@keiko.example"]);
  git(["config", "user.name", "Keiko Test"]);
  git(["config", "commit.gpgsign", "false"]);
  writeFileSync(join(root, "README.md"), "# demo\n");
  git(["add", "README.md"]);
  git(["commit", "-q", "-m", "initial"]);
  git(["branch", "feature"]);
});

afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

describe("the Git kernel's branch switch takes the shared-checkout claim", () => {
  it("refuses while another branch change holds the checkout and leaves HEAD where it is", async () => {
    const release = holdWorkbenchCheckout(root);
    try {
      const result = await switchTo("feature");
      // The kernel's taxonomy files a `conflict` as recovery-required: re-resolve and try again.
      expect(result.outcome.status).toBe("recovery-required");
      expect(
        result.outcome.status === "recovery-required"
          ? result.outcome.executionResult.errorCode
          : undefined,
      ).toBe("conflict");
      expect(git(["rev-parse", "--abbrev-ref", "HEAD"])).toBe("main");
    } finally {
      release?.();
    }
  });

  it("refuses while a Workbench's run uses the checkout", async () => {
    const unregister = registerWorkbenchRunCheckouts((candidate) => candidate === root);
    try {
      const result = await switchTo("feature");
      // The kernel's taxonomy files a `conflict` as recovery-required: re-resolve and try again.
      expect(result.outcome.status).toBe("recovery-required");
      expect(
        result.outcome.status === "recovery-required"
          ? result.outcome.executionResult.errorCode
          : undefined,
      ).toBe("conflict");
      expect(git(["rev-parse", "--abbrev-ref", "HEAD"])).toBe("main");
    } finally {
      unregister();
    }
  });

  it("holds the claim while it switches and gives it back afterwards", async () => {
    const result = await switchTo("feature");
    expect(result.outcome.status).toBe("succeeded");
    expect(git(["rev-parse", "--abbrev-ref", "HEAD"])).toBe("feature");
    expect(workbenchCheckoutHeld(root)).toBe(false);
  });

  it("takes no claim of its own for a caller that already holds it", async () => {
    const release = holdWorkbenchCheckout(root);
    try {
      const result = await switchTo("feature", { ...SEAMS, checkoutClaimHeld: true });
      expect(result.outcome.status).toBe("succeeded");
      expect(git(["rev-parse", "--abbrev-ref", "HEAD"])).toBe("feature");
    } finally {
      release?.();
    }
  });
});

describe("one predicate names every HEAD move that takes the claim", () => {
  it.each<[string, GitMutationCommand, boolean]>([
    ["a branch switch", { kind: "branch-switch", branchName: "feature" }, true],
    [
      "a branch created from an unborn HEAD",
      {
        kind: "branch-create",
        branchName: "x",
        baseBranchName: "main",
        startPointRefHash: ZERO_OID,
      },
      true,
    ],
    [
      "a branch created from a commit",
      {
        kind: "branch-create",
        branchName: "x",
        baseBranchName: "main",
        startPointRefHash: "a".repeat(40),
      },
      false,
    ],
    ["an abort", { kind: "abort", operationToAbort: "merge", preserveIndexChanges: false }, true],
    [
      "a recovery",
      {
        kind: "recovery",
        recoveryStrategyHint: "mixed-reset",
        targetRefHash: "a".repeat(40),
        affectedPathspecs: [],
      },
      true,
    ],
    ["staging", { kind: "stage", pathspecs: ["README.md"], includeUntracked: false }, false],
  ])("%s", (_name, command, moves) => {
    expect(gitCommandMovesCheckoutHead(command)).toBe(moves);
  });
});

describe("a branch created from an unborn HEAD takes the shared-checkout claim", () => {
  beforeEach(() => {
    rmSync(root, { recursive: true, force: true });
    root = realpathSync(mkdtempSync(join(tmpdir(), "keiko-gd-unborn-")));
    vi.stubEnv("HOME", root);
    vi.stubEnv("XDG_CONFIG_HOME", root);
    git(["init", "-q", "-b", "main"]);
  });

  const createFromUnborn = (
    seams: GitDeliveryExecutionSeams = SEAMS,
  ): ReturnType<typeof executeGovernedMutation> =>
    run(
      {
        kind: "branch-create",
        branchName: "work",
        baseBranchName: "main",
        startPointRefHash: ZERO_OID,
      },
      seams,
    );

  it("refuses while a Workbench's run uses the checkout and leaves HEAD on the unborn branch", async () => {
    const unregister = registerWorkbenchRunCheckouts((candidate) => candidate === root);
    try {
      const result = await createFromUnborn();
      expect(errorCodeOf(result)).toBe("conflict");
      expect(git(["symbolic-ref", "HEAD"])).toBe("refs/heads/main");
    } finally {
      unregister();
    }
  });

  it("re-points HEAD when nothing holds the checkout and gives the claim back", async () => {
    const result = await createFromUnborn();
    expect(result.outcome.status).toBe("succeeded");
    expect(git(["symbolic-ref", "HEAD"])).toBe("refs/heads/work");
    expect(workbenchCheckoutHeld(root)).toBe(false);
  });

  it("takes no claim of its own for a caller that already holds it", async () => {
    const release = holdWorkbenchCheckout(root);
    try {
      const result = await createFromUnborn({ ...SEAMS, checkoutClaimHeld: true });
      expect(result.outcome.status).toBe("succeeded");
      expect(git(["symbolic-ref", "HEAD"])).toBe("refs/heads/work");
    } finally {
      release?.();
    }
  });
});

describe("a branch created from a commit stays independent of the claim", () => {
  it("creates the branch while a Workbench's run uses the checkout and leaves HEAD alone", async () => {
    const unregister = registerWorkbenchRunCheckouts((candidate) => candidate === root);
    try {
      const head = git(["rev-parse", "HEAD"]);
      const result = await run({
        kind: "branch-create",
        branchName: "other",
        baseBranchName: "main",
        startPointRefHash: head,
      });
      expect(result.outcome.status).toBe("succeeded");
      expect(git(["rev-parse", "--abbrev-ref", "HEAD"])).toBe("main");
      expect(git(["rev-parse", "other"])).toBe(head);
    } finally {
      unregister();
    }
  });
});

describe("a governed recovery takes the shared-checkout claim", () => {
  const ALLOW_RECOVERY: GitDeliveryExecutionSeams = {
    policyPacks: {
      repoPack: {
        ...ALLOW_LOCAL,
        defaultRule: {
          decision: "constrained",
          constraints: [{ kind: "risk-class-ceiling", maxRiskClass: "recovery-or-rewrite" }],
        },
      },
    },
  };
  let before = "";
  let tip = "";

  beforeEach(() => {
    before = git(["rev-parse", "HEAD"]);
    writeFileSync(join(root, "README.md"), "# second\n");
    git(["commit", "-q", "-am", "second"]);
    tip = git(["rev-parse", "HEAD"]);
  });

  const resetTo = (target: string): ReturnType<typeof executeGovernedMutation> =>
    run(
      {
        kind: "recovery",
        recoveryStrategyHint: "soft-reset",
        targetRefHash: target,
        affectedPathspecs: [],
      },
      ALLOW_RECOVERY,
    );

  it("refuses while a Workbench's run uses the checkout and resets nothing", async () => {
    const unregister = registerWorkbenchRunCheckouts((candidate) => candidate === root);
    try {
      const result = await resetTo(before);
      expect(errorCodeOf(result)).toBe("conflict");
      expect(git(["rev-parse", "HEAD"])).toBe(tip);
    } finally {
      unregister();
    }
  });

  it("resets when nothing holds the checkout and gives the claim back", async () => {
    const result = await resetTo(before);
    expect(result.outcome.status).toBe("succeeded");
    expect(git(["rev-parse", "HEAD"])).toBe(before);
    expect(workbenchCheckoutHeld(root)).toBe(false);
  });
});
