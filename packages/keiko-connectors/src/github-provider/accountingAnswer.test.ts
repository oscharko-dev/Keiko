import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import type { CatalogJsonObject } from "@oscharko-dev/keiko-contracts/runtime/governed-tool-catalog";
import type {
  ManagedMcpInvocationContext,
  ManagedMcpToolResult,
} from "@oscharko-dev/keiko-contracts/runtime/managed-mcp";
import { githubConnectionEndpoints } from "../github-connection-url.js";
import { unsupportedGitHubOperation } from "./accountingAnswer.js";
import {
  GITHUB_ACCOUNTING_ROUTES,
  GITHUB_ACCOUNTING_VARIANTS,
} from "./accountingLedger.generated.js";
import { createGitHubChatProvider } from "./chatCatalog.js";
import { createGitHubReadProvider } from "./provider.js";
import { createGitHubRepositoryScope } from "./repositoryScope.js";

const RERUN = "POST /repos/{owner}/{repo}/actions/runs/{run_id}/rerun";
const CANCEL = "POST /repos/{owner}/{repo}/actions/runs/{run_id}/force-cancel";
const JOB_LOG = "GET /repos/{owner}/{repo}/actions/jobs/{job_id}/logs";
const LOGS = "GET /repos/{owner}/{repo}/actions/runs/{run_id}/logs";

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
