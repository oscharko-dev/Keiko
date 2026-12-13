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
import { executeGovernedMutation, type GitDeliveryExecutionSeams } from "./execution.js";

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
  readonly evidenceStore: EvidenceStore;
  readonly redactor: ReturnType<typeof buildRedactor>;
} {
  const evidenceStore = { append: vi.fn(), list: vi.fn(() => []) } as unknown as EvidenceStore;
  return { evidenceStore, redactor: buildRedactor({}) };
}

function switchTo(
  branchName: string,
  seams: GitDeliveryExecutionSeams = SEAMS,
): ReturnType<typeof executeGovernedMutation> {
  return executeGovernedMutation(
    { kind: "branch-switch", branchName },
    { required: false },
    workspace(),
    deps(),
    seams,
    undefined,
  );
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
    const unregister = registerWorkbenchRunCheckouts(new Map([[1, (): string => root]]));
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
