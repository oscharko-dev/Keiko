import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import type { CatalogJsonObject } from "@oscharko-dev/keiko-contracts/runtime/governed-tool-catalog";
import type {
  ManagedMcpInvocationContext,
  ManagedMcpToolResult,
} from "@oscharko-dev/keiko-contracts/runtime/managed-mcp";
import { githubConnectionEndpoints } from "../github-connection-url.js";
import { GITHUB_ENTERPRISE_SERVER_RELEASES } from "../github-connection-verification.js";
import { unsupportedGitHubOperation } from "./accountingAnswer.js";
import {
  GITHUB_ACCOUNTING_DEPLOYMENTS,
  GITHUB_ACCOUNTING_ROUTES,
  GITHUB_ACCOUNTING_VARIANTS,
} from "./accountingLedger.generated.js";
import { createGitHubChatProvider } from "./chatCatalog.js";
import { githubReadOperations, githubWriteOperations } from "./registry.js";
import { createGitHubReadProvider } from "./provider.js";
import { createGitHubRepositoryScope } from "./repositoryScope.js";

const RERUN = "POST /repos/{owner}/{repo}/actions/runs/{run_id}/rerun";
const CANCEL = "POST /repos/{owner}/{repo}/actions/runs/{run_id}/force-cancel";
const JOB_LOG = "GET /repos/{owner}/{repo}/actions/jobs/{job_id}/logs";
const LOGS = "GET /repos/{owner}/{repo}/actions/runs/{run_id}/logs";

// "Each supported release is qualified or recorded" (#4617) holds only while the ledger grades
// exactly the deployments a connection can be verified against: GitHub.com, Enterprise Cloud with
// data residency, and every Enterprise Server release the verification names.
describe("the ledger's deployments", () => {
  it("are exactly the deployments and releases a connection is verified against", () => {
    expect([...GITHUB_ACCOUNTING_DEPLOYMENTS]).toEqual([
      "api.github.com",
      "ghec",
      ...GITHUB_ENTERPRISE_SERVER_RELEASES.map((release) => `ghes-${release}`),
    ]);
  });

  it("grades every operation for every deployment", () => {
    for (const variant of GITHUB_ACCOUNTING_VARIANTS) {
      expect(variant.split(";")).toHaveLength(GITHUB_ACCOUNTING_DEPLOYMENTS.length);
    }
  });
});

describe("the ledger's answer for a route that github.content reads as a file", () => {
  it.each(["readme", "README", "license", "GET /repos/{owner}/{repo}/readme"])(
    "tells the model how to read %s, not only that it is not supported",
    (name) => {
      const answer = unsupportedGitHubOperation(name, "github-com");
      expect(answer?.why).toContain("github.content");
      expect(answer?.why.length).toBeLessThanOrEqual(400);
    },
  );
});

describe("the ledger's answer for an operation Keiko does not run", () => {
  it.each([
    RERUN,
    "POST actions/runs/{run_id}/rerun",
    "post /repos/{owner}/{repo}/actions/runs/{run_id}/rerun",
    "/repos/{owner}/{repo}/actions/runs/{run_id}/rerun",
    "actions/runs/{run_id}/rerun",
  ])("resolves %s to the one route it names", (name) => {
    const answer = unsupportedGitHubOperation(name, "github-com");
    expect(answer?.route).toBe(RERUN);
  });

  it.each(["force-cancel", "force_cancel", "  Force-Cancel "])(
    "resolves the short name %j when exactly one route ends with it",
    (name) => {
      expect(unsupportedGitHubOperation(name, "github-com")?.route).toBe(CANCEL);
    },
  );

  // A model never sees the route strings; it sends a verb and a noun (#4659).
  const RELEASE = "/repos/{owner}/{repo}/releases/{release_id}";
  it.each([
    ["delete_release", `DELETE ${RELEASE}`],
    ["github_delete_release", `DELETE ${RELEASE}`],
    ["github.delete-release", `DELETE ${RELEASE}`],
    ["deleteRelease", `DELETE ${RELEASE}`],
    ["cancel_workflow_run", "POST /repos/{owner}/{repo}/actions/runs/{run_id}/cancel"],
    ["github-cancel-workflow-run", "POST /repos/{owner}/{repo}/actions/runs/{run_id}/cancel"],
    ["force_cancel_workflow_run", CANCEL],
    [
      "create_workflow_dispatch",
      "POST /repos/{owner}/{repo}/actions/workflows/{workflow_id}/dispatches",
    ],
  ])("resolves the verb-and-noun name %s to the one route it means", (name, route) => {
    const answer = unsupportedGitHubOperation(name, "github-com");
    expect(answer?.route).toBe(route);
    expect(answer?.why).toMatch(/\S/u);
  });

  it.each([
    "add_labels",
    "add_label",
    "remove_label",
    "remove_labels",
    "github_set_labels",
    "set_milestone",
    "remove_milestone",
    "add_issue_labels",
    "assign_assignees",
  ])("answers the issue-scoped name %s by naming github.update-issue", (name) => {
    const answer = unsupportedGitHubOperation(name, "github-com");
    expect(answer?.why).toContain("github.update-issue");
    expect(answer?.route).not.toMatch(/\/(labels|milestones)\b/u);
  });

  it.each(["create_label", "delete_label", "create_milestone"])(
    "keeps the repository-level name %s on its repository route",
    (name) => {
      expect(unsupportedGitHubOperation(name, "github-com")?.route).toMatch(
        /\/repos\/\{owner\}\/\{repo\}\/(labels|milestones)/u,
      );
    },
  );

  it.each([
    "create_issue",
    "update_issue",
    "github_create_issue",
    "create_release",
    "github-create-release",
    // PATCH releases/{release_id} is the publication write: graded executable, not unsupported.
    "update-release",
    "github_updateRelease",
    "check-runs",
    "merge_pull_request",
    "rerun_failed_jobs",
    "delete_branch",
    "github_comment_issue",
    "list_issue_comments",
  ])("never grades the runnable name %s as not supported", (name) => {
    expect(unsupportedGitHubOperation(name, "github-com")).toBeUndefined();
  });

  it("never grades any operation Keiko lists as not supported, in any spelling", () => {
    const tools = [...githubReadOperations(), ...githubWriteOperations].map(({ tool }) => tool);
    expect(tools.length).toBeGreaterThan(30);
    for (const tool of tools)
      for (const spelling of [tool, tool.replaceAll(/[.-]/gu, "_"), tool.replace("github.", "")])
        expect(unsupportedGitHubOperation(spelling, "github-com")).toBeUndefined();
  });

  it.each([
    "delete",
    "delete_",
    "release_delete",
    "delete_the_release_please_now_and_everything",
    "delete release; drop table",
    "delete_release\nupdate_release",
    "delete_$(whoami)",
    "constructor",
    "toString",
    "delete___proto__",
    "DELETE_RELEASES_RELEASE_ID",
    "😀_release",
    "create_".repeat(40),
    "\u0000delete_release",
  ])("gives no answer for the garbage name %j", (name) => {
    expect(unsupportedGitHubOperation(name, "github-com")).toBeUndefined();
  });

  it("does not offer a route that Keiko runs, such as the re-run of failed jobs", () => {
    expect(
      unsupportedGitHubOperation(
        "POST /repos/{owner}/{repo}/actions/runs/{run_id}/rerun-failed-jobs",
        "github-com",
      ),
    ).toBeUndefined();
  });

  it("does not offer a failed job's log, which Keiko reads for the failed-check analysis", () => {
    for (const deployment of ["github-com", "enterprise-cloud", "enterprise-server"] as const)
      expect(unsupportedGitHubOperation(JOB_LOG, deployment)).toBeUndefined();
  });

  it("grades a run's log archive as not planned and says why, for every deployment kind", () => {
    for (const deployment of ["github-com", "enterprise-cloud", "enterprise-server"] as const) {
      expect(unsupportedGitHubOperation(LOGS, deployment)).toMatchObject({
        route: LOGS,
        grade: "not-planned",
        why: expect.stringContaining("does not unpack untrusted archives") as unknown,
      });
    }
  });

  it("refuses to guess: an ambiguous, unknown, executable or oversized name has no answer", () => {
    expect(unsupportedGitHubOperation("logs", "github-com")).toBeUndefined();
    expect(unsupportedGitHubOperation("rerun", "github-com")).toBeUndefined();
    expect(unsupportedGitHubOperation("actions/runs/{run_id}/logs", "github-com")).toBeUndefined();
    expect(unsupportedGitHubOperation("frobnicate", "github-com")).toBeUndefined();
    expect(unsupportedGitHubOperation("", "github-com")).toBeUndefined();
    expect(unsupportedGitHubOperation("x".repeat(500), "github-com")).toBeUndefined();
    expect(unsupportedGitHubOperation("GET /user", "github-com")).toBeUndefined();
    expect(unsupportedGitHubOperation("__proto__", "github-com")).toBeUndefined();
    expect(unsupportedGitHubOperation("GET ", "github-com")).toBeUndefined();
    expect(
      unsupportedGitHubOperation("GET \n/repos/{owner}/{repo}/x\ny", "github-com"),
    ).toBeUndefined();
    expect(unsupportedGitHubOperation(`GET ${"/".repeat(50_000)}x`, "github-com")).toBeUndefined();
  });

  it("embeds exactly the tracked ledger", () => {
    const ledger = JSON.parse(
      readFileSync(
        new URL(
          "../../../../docs/local-knowledge/github-api-coverage/accounting-ledger.json",
          import.meta.url,
        ),
        "utf8",
      ),
    ) as { operations: Record<string, Record<string, string>> };
    expect(Object.keys(GITHUB_ACCOUNTING_ROUTES).sort()).toEqual(
      Object.keys(ledger.operations).sort(),
    );
    for (const [identity, index] of Object.entries(GITHUB_ACCOUNTING_ROUTES))
      expect(GITHUB_ACCOUNTING_VARIANTS[index]?.split(";")).toEqual(
        Object.values(ledger.operations[identity] ?? {}),
      );
  });
});

const repository = { id: 17, owner: "fixture", name: "sample" };
const endpoints = githubConnectionEndpoints("https://github.com");
if (!endpoints) throw new Error("Missing endpoints");
const binding = {
  accountId: 31,
  endpoints,
  scope: createGitHubRepositoryScope([repository], 17, 1),
};
const context: ManagedMcpInvocationContext = {
  correlationId: "corr",
  invocationId: "invocation",
  beforeEffect: () => true,
  signal: new AbortController().signal,
};

function chat(): ReturnType<typeof createGitHubChatProvider> {
  return createGitHubChatProvider(
    createGitHubReadProvider<ManagedMcpInvocationContext>({
      binding: () => binding,
      request: vi.fn(),
      activity: { recordRead: vi.fn(), recordWrite: vi.fn() },
      maxTextBytes: () => 2048,
      everydayWrite: vi.fn(),
    }),
  );
}
function run(name: string, args: CatalogJsonObject): () => Promise<ManagedMcpToolResult> {
  const found = chat()
    .tools()
    .find((tool) => tool.name === name);
  if (!found) throw new Error("Missing " + name);
  return () => found.execute(args, context);
}

describe("not supported yet through describe, read and write", () => {
  const expected = {
    isError: true,
    data: {
      outcome: "refused",
      reason: "operation-not-supported",
      route: LOGS,
      grade: "not-planned",
    },
  };
  it.each([
    ["github.describe", { operation: LOGS }],
    ["github.read", { operation: LOGS }],
    ["github.write", { operation: LOGS }],
  ])("%s answers with the grade and reason, not unknown-operation", async (tool, args) => {
    const result = await run(tool, args)();
    expect(result).toMatchObject(expected);
    expect(result.data.why).toEqual(expect.stringContaining("log archive"));
    expect(result.data.reason).not.toBe("unknown-operation");
  });

  it.each(["github.describe", "github.read", "github.write"])(
    "%s keeps unknown-operation for a name the ledger does not know",
    async (tool) => {
      const result = await run(tool, { operation: "frobnicate" })();
      expect(result.data.reason).toBe("unknown-operation");
      expect(result.data).not.toHaveProperty("grade");
    },
  );

  it("describes the re-run write as supported, with its arguments", async () => {
    const result = await run("github.describe", { operation: "github.rerun-failed-jobs" })();
    expect(result.data).toMatchObject({
      outcome: "succeeded",
      executor: "github_write",
      required: ["number", "runId"],
    });
  });
});
