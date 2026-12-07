import { describe, expect, it, vi } from "vitest";
import {
  GIT_CI_FAILURE_MAX_INPUT_BYTES,
  isGitCiFailureContextResult,
} from "@oscharko-dev/keiko-contracts/runtime/git-delivery-provider";
import type { ManagedMcpInvocationContext } from "@oscharko-dev/keiko-contracts/runtime/managed-mcp";
import { githubConnectionEndpoints } from "../github-connection-url.js";
import { readGitHubCheckFailures } from "./checkFailures.js";
import { checkFailuresResult } from "./checkFailureResult.js";
import { createGitHubReadProvider, type GitHubHttpReadResult } from "./provider.js";
import { createGitHubRepositoryScope } from "./repositoryScope.js";
import type { GitHubRestReadRequest } from "./requests.js";

const repository = { id: 17, owner: "fixture", name: "sample" };
const HEAD = "a".repeat(40);
const BASE = "b".repeat(40);
const PULL = { number: 7, head: { sha: HEAD }, base: { sha: BASE } };
const CONNECTION_VALUE = "lab-connection-value-0417";

function ok(body: unknown, more = false): GitHubHttpReadResult {
  return { kind: "response", status: 200, headers: new Headers(), body, more };
}
const FAILED = {
  id: 301,
  head_sha: HEAD,
  status: "completed",
  conclusion: "failure",
  app: { slug: "github-actions" },
  output: {
    title: "Build failed",
    summary: "2 errors",
    text: "\u001b[31mred\u001b[0m",
    annotations_count: 1,
  },
};
const PASSED = { ...FAILED, id: 302, conclusion: "success" };
const ANNOTATION = {
  path: "src/a.ts",
  start_line: 3,
  end_line: 3,
  annotation_level: "failure",
  message: "Type error",
  title: "TS2322",
  raw_details: null,
};
const JOB = {
  id: 301,
  run_id: 900,
  head_sha: HEAD,
  name: "build",
  status: "completed",
  conclusion: "failure",
  steps: [
    { number: 1, name: "checkout", status: "completed", conclusion: "success" },
    { number: 2, name: "test", status: "completed", conclusion: "failure" },
  ],
};

type Route = GitHubHttpReadResult | ((request: GitHubRestReadRequest) => GitHubHttpReadResult);
type Routes = Readonly<Record<string, Route>>;
function reader(routes: Routes): {
  read: (request: unknown) => Promise<GitHubHttpReadResult>;
  paths: string[];
} {
  const paths: string[] = [];
  return {
    paths,
    read: (request): Promise<GitHubHttpReadResult> => {
      const { path } = request as GitHubRestReadRequest;
      paths.push(path);
      const key = Object.keys(routes).find((route) => path.endsWith(route));
      const route = key === undefined ? undefined : routes[key];
      if (route === undefined) throw new Error("Unexpected read " + path);
      return Promise.resolve(
        typeof route === "function" ? route(request as GitHubRestReadRequest) : route,
      );
    },
  };
}
const BASE_ROUTES: Routes = {
  "/pulls/7": ok(PULL),
  [`/commits/${HEAD}/check-runs`]: ok({ check_runs: [FAILED, PASSED] }),
  "/check-runs/301/annotations": ok([ANNOTATION]),
  "/actions/jobs/301": ok(JOB),
};

/** Answers page n of a paginated route with pages[n - 1]; GitHub announces a further page. */
function paged(pages: readonly unknown[], moreAfterLast = false): Route {
  return (request) => {
    const page = Number(request.query.get("page"));
    return ok(pages[page - 1], page < pages.length || moreAfterLast);
  };
}
function pagesRead(paths: readonly string[], route: string): number {
  return paths.filter((path) => path.endsWith(route)).length;
}

// The REST accounting grades exactly these routes for github.check-failures (SECONDARY_READS in
// scripts/testing/github-chat-lab/openapi-inventory.mjs): a new read changes both lists (#4617).
const DOCUMENTED_ROUTES = [
  "GET /repos/{owner}/{repo}/actions/jobs/{job_id}",
  "GET /repos/{owner}/{repo}/check-runs/{check_run_id}/annotations",
  "GET /repos/{owner}/{repo}/commits/{ref}/check-runs",
  "GET /repos/{owner}/{repo}/pulls/{pull_number}",
];

function documentedRoute(path: string): string {
  return path
    .replace(/^\/repositories\/\d+/u, "GET /repos/{owner}/{repo}")
    .replace(/\/pulls\/\d+$/u, "/pulls/{pull_number}")
    .replace(/\/commits\/[0-9a-f]{40}\//u, "/commits/{ref}/")
    .replace(/\/check-runs\/\d+\//u, "/check-runs/{check_run_id}/")
    .replace(/\/actions\/jobs\/\d+$/u, "/actions/jobs/{job_id}");
}

describe("check failure analysis", () => {
  it("reads only the documented routes the REST accounting grades for it", async () => {
    const { read, paths } = reader(BASE_ROUTES);
    const result = await readGitHubCheckFailures(read, repository, 7);
    if ("reason" in result) throw new Error(result.reason);
    expect([...new Set(paths.map(documentedRoute))].sort()).toEqual(DOCUMENTED_ROUTES);
  });

  it("reads failed check runs from a following page and keeps them in id order", async () => {
    const other = { ...FAILED, id: 305, app: { slug: "other" }, output: { summary: "lint" } };
    const { read, paths } = reader({
      ...BASE_ROUTES,
      [`/commits/${HEAD}/check-runs`]: paged([{ check_runs: [other] }, { check_runs: [FAILED] }]),
    });
    const result = await readGitHubCheckFailures(read, repository, 7);
    if ("reason" in result) throw new Error(result.reason);
    expect(pagesRead(paths, `/commits/${HEAD}/check-runs`)).toBe(2);
    expect(result.failedCheckCount).toBe(2);
    expect(
      result.context.entries.flatMap((entry) =>
        entry.kind === "check-summary" ? [entry.sourceId] : [],
      ),
    ).toEqual([301, 305]);
    expect(result.context.completeness.complete).toBe(true);
  });

  it("stops after three pages of check runs and marks the context incomplete", async () => {
    const { read, paths } = reader({
      ...BASE_ROUTES,
      [`/commits/${HEAD}/check-runs`]: paged(
        [{ check_runs: [FAILED] }, { check_runs: [PASSED] }, { check_runs: [PASSED] }],
        true,
      ),
    });
    const result = await readGitHubCheckFailures(read, repository, 7);
    if ("reason" in result) throw new Error(result.reason);
    expect(pagesRead(paths, `/commits/${HEAD}/check-runs`)).toBe(3);
    expect(result.failedCheckCount).toBe(1);
    expect(result.context.completeness.complete).toBe(false);
  });

  it("reads annotations across two pages, then marks the context incomplete", async () => {
    const second = { ...ANNOTATION, message: "Second error" };
    const { read, paths } = reader({
      ...BASE_ROUTES,
      "/check-runs/301/annotations": paged([[ANNOTATION], [second]], true),
    });
    const result = await readGitHubCheckFailures(read, repository, 7);
    if ("reason" in result) throw new Error(result.reason);
    expect(pagesRead(paths, "/check-runs/301/annotations")).toBe(2);
    expect(
      result.context.entries.flatMap((entry) => (entry.kind === "annotation" ? [entry.text] : [])),
    ).toEqual(["Type error", "Second error"]);
    expect(result.context.completeness.complete).toBe(false);
  });

  it("refuses a malformed check-run page that follows a readable one", async () => {
    const { read } = reader({
      ...BASE_ROUTES,
      [`/commits/${HEAD}/check-runs`]: paged([{ check_runs: [FAILED] }, { check_runs: "x" }]),
    });
    expect(await readGitHubCheckFailures(read, repository, 7)).toEqual({
      reason: "github-response-unavailable",
    });
  });
  it("reads failed checks, annotations and failed steps as one valid bounded context", async () => {
    const { read, paths } = reader(BASE_ROUTES);
    const result = await readGitHubCheckFailures(read, repository, 7);
    if ("reason" in result) throw new Error(result.reason);
    expect(isGitCiFailureContextResult({ status: "observed", context: result.context })).toBe(true);
    expect(result.failedCheckCount).toBe(1);
    expect(result.context.entries.map((entry) => entry.kind)).toEqual([
      "check-summary",
      "annotation",
      "job",
      "step",
    ]);
    // Terminal sequences never reach the model.
    expect(result.context.entries[0]?.text).toBe("2 errors\nred");
    expect(result.context.sourceCount).toBe(2);
    expect(paths.filter((path) => path.endsWith("/pulls/7"))).toHaveLength(2);
    expect(result.context.completeness.complete).toBe(true);
  });

  it("reports nothing to analyse when no check failed", async () => {
    const { read } = reader({
      ...BASE_ROUTES,
      [`/commits/${HEAD}/check-runs`]: ok({ check_runs: [PASSED] }),
    });
    const result = await readGitHubCheckFailures(read, repository, 7);
    if ("reason" in result) throw new Error(result.reason);
    expect(result.failedCheckCount).toBe(0);
    expect(result.context.entries).toEqual([]);
  });

  it("refuses when the head moved while the checks were read", async () => {
    let reads = 0;
    const { read } = reader({
      ...BASE_ROUTES,
      "/pulls/7": () => ok(++reads === 1 ? PULL : { ...PULL, head: { sha: "c".repeat(40) } }),
    });
    await expect(readGitHubCheckFailures(read, repository, 7)).resolves.toEqual({
      reason: "pull-request-changed",
    });
  });

  it("keeps the context and says so when job steps are not permitted", async () => {
    const { read } = reader({
      ...BASE_ROUTES,
      "/actions/jobs/301": { kind: "response", status: 403, headers: new Headers(), body: {} },
    });
    const result = await readGitHubCheckFailures(read, repository, 7);
    if ("reason" in result) throw new Error(result.reason);
    expect(result.jobDetailUnavailable).toBe(true);
    expect(result.context.entries.some((entry) => entry.kind === "job")).toBe(false);
  });

  it.each([
    [
      "a malformed annotation",
      { "/check-runs/301/annotations": ok([{ ...ANNOTATION, start_line: 0 }]) },
    ],
    [
      "a check list of the wrong shape",
      { [`/commits/${HEAD}/check-runs`]: ok({ check_runs: "x" }) },
    ],
    ["a job of another run head", { "/actions/jobs/301": ok({ ...JOB, head_sha: BASE }) }],
    ["a pull request without commits", { "/pulls/7": ok({ number: 7 }) }],
  ])("refuses %s as an unusable response", async (_name, override) => {
    const { read } = reader({ ...BASE_ROUTES, ...override });
    await expect(readGitHubCheckFailures(read, repository, 7)).resolves.toEqual({
      reason: "github-response-unavailable",
    });
  });

  it("marks the context incomplete beyond four sources", async () => {
    const many = [301, 303, 304, 305, 306].map((id) => ({
      ...FAILED,
      id,
      app: { slug: "other" },
      output: { title: "t", summary: "s" },
    }));
    const { read } = reader({
      ...BASE_ROUTES,
      [`/commits/${HEAD}/check-runs`]: ok({ check_runs: many }),
    });
    const result = await readGitHubCheckFailures(read, repository, 7);
    if ("reason" in result) throw new Error(result.reason);
    expect(result.context.sourceCount).toBe(4);
    expect(result.context.completeness.complete).toBe(false);
  });

  it("keeps the context and marks it incomplete when a page would pass the byte bound", async () => {
    const wide = { ...ANNOTATION, raw_details: "x".repeat(GIT_CI_FAILURE_MAX_INPUT_BYTES) };
    const { read, paths } = reader({ ...BASE_ROUTES, "/check-runs/301/annotations": ok([wide]) });
    const result = await readGitHubCheckFailures(read, repository, 7);
    if ("reason" in result) throw new Error(result.reason);
    expect(isGitCiFailureContextResult({ status: "observed", context: result.context })).toBe(true);
    expect(result.context.completeness.bytes).toBeLessThanOrEqual(GIT_CI_FAILURE_MAX_INPUT_BYTES);
    expect(result.context.completeness.complete).toBe(false);
    // The oversized page is dropped; the job read after it and the closing identity read still run.
    expect(result.context.entries.map((entry) => entry.kind)).toEqual([
      "check-summary",
      "job",
      "step",
    ]);
    expect(paths.filter((path) => path.endsWith("/pulls/7"))).toHaveLength(2);
  });

  it("propagates an authority loss instead of a partial context", async () => {
    const { read } = reader({ ...BASE_ROUTES, "/actions/jobs/301": { kind: "stale-connection" } });
    await expect(readGitHubCheckFailures(read, repository, 7)).resolves.toEqual({
      reason: "connection-changed",
    });
  });
});

describe("check failure result for Chat", () => {
  const limits = { maxTextBytes: 4096, maxResultBytes: 60000 };
  async function failures(): Promise<
    Exclude<Awaited<ReturnType<typeof readGitHubCheckFailures>>, { reason: unknown }>
  > {
    const result = await readGitHubCheckFailures(reader(BASE_ROUTES).read, repository, 7);
    if ("reason" in result) throw new Error(result.reason);
    return result;
  }

  it("marks provider text untrusted and states the count first", async () => {
    const { data } = checkFailuresResult(await failures(), limits);
    const items = data.items as readonly Record<string, unknown>[];
    expect(data).toMatchObject({
      outcome: "succeeded",
      operation: "github.check-failures",
      revision: HEAD,
    });
    expect(items[0]).toMatchObject({ type: "summary", checkCount: 1, status: "complete" });
    expect(items.slice(1).every((item) => item.untrusted === true)).toBe(true);
    expect(items.find((item) => item.type === "job")?.text).toBe("Workflow job failed.");
  });

  it("refuses a context that spells the connection credential", async () => {
    const found = await failures();
    const result = checkFailuresResult(
      { ...found, confidential: (text) => text.includes("Type error") },
      limits,
    );
    expect(result).toMatchObject({ isError: true, data: { reason: "credential-reflected" } });
  });

  it("refuses a context whose hidden comment splits the connection credential", async () => {
    const found = await failures();
    const entries = found.context.entries.map((entry) =>
      entry.kind === "annotation"
        ? { ...entry, text: "lab-connection<!-- x -->-value-0417" }
        : entry,
    );
    const result = checkFailuresResult(
      {
        ...found,
        context: { ...found.context, entries },
        confidential: (text) => text.includes(CONNECTION_VALUE),
      },
      limits,
    );
    expect(result).toMatchObject({ isError: true, data: { reason: "credential-reflected" } });
  });
});

describe("the connection credential in check output", () => {
  /** Every reply carries the transport's test for its own credential, as the real transport does. */
  function guarded(routes: Routes): Routes {
    const exposesCredential = (text: string): boolean => text.includes(CONNECTION_VALUE);
    return Object.fromEntries(
      Object.entries(routes).map(([path, route]) => [
        path,
        (request: GitHubRestReadRequest): GitHubHttpReadResult => {
          const reply = typeof route === "function" ? route(request) : route;
          return reply.kind === "response" ? { ...reply, exposesCredential } : reply;
        },
      ]),
    );
  }

  it.each([
    ["split by a hidden comment", "Leaked lab-connection<!-- x -->-value-0417 here"],
    ["cut by the text bound", "x".repeat(2_040) + CONNECTION_VALUE],
  ])("refuses the read when check output spells it %s", async (_name, summary) => {
    const run = { ...FAILED, output: { ...FAILED.output, summary } };
    const { read } = reader(
      guarded({ ...BASE_ROUTES, [`/commits/${HEAD}/check-runs`]: ok({ check_runs: [run] }) }),
    );
    await expect(readGitHubCheckFailures(read, repository, 7)).resolves.toEqual({
      reason: "credential-reflected",
    });
  });

  it("keeps ordinary check output readable under the same test", async () => {
    const result = await readGitHubCheckFailures(reader(guarded(BASE_ROUTES)).read, repository, 7);
    expect(result).not.toHaveProperty("reason");
  });
});

describe("check failures through the provider", () => {
  const context: ManagedMcpInvocationContext = {
    invocationId: "i",
    correlationId: "check-failures-correlation",
    signal: new AbortController().signal,
    beforeEffect: () => true,
  };
  function provider(routes: Routes): {
    tool: NonNullable<ReturnType<ReturnType<typeof createGitHubReadProvider>["tools"]>[number]>;
    recordRead: ReturnType<typeof vi.fn>;
  } {
    const endpoints = githubConnectionEndpoints("https://github.com");
    if (!endpoints) throw new Error("endpoints");
    const recordRead = vi.fn();
    const routed = reader(routes);
    const read = createGitHubReadProvider({
      binding: () => ({
        endpoints,
        scope: createGitHubRepositoryScope([repository], 17, 1),
        accountId: 1,
      }),
      request: (_binding, request) => routed.read(request),
      activity: { recordRead },
      maxTextBytes: () => 4096,
    });
    const tool = read.tools().find(({ name }) => name === "github.check-failures");
    if (tool === undefined) throw new Error("missing tool");
    return { tool, recordRead };
  }

  it("answers a Pod pull request and records a body-free completed read", async () => {
    const { tool, recordRead } = provider(BASE_ROUTES);
    const result = await tool.execute({ number: 7 }, context);
    expect(result.isError).not.toBe(true);
    expect(result.data).toMatchObject({
      operation: "github.check-failures",
      repository: "fixture/sample",
    });
    expect(recordRead).toHaveBeenCalledWith("check-failures-correlation", "github.check-failures", {
      outcome: "completed",
      hiddenContentCount: expect.any(Number) as number,
      trimmed: false,
    });
  });

  it("refuses a repository outside the Pod before any request", async () => {
    const { tool, recordRead } = provider({});
    const result = await tool.execute({ number: 7, repository: "other/x" }, context);
    expect(result).toMatchObject({ isError: true, data: { reason: "repository-outside-scope" } });
    expect(recordRead).toHaveBeenCalledWith(
      "check-failures-correlation",
      "github.check-failures",
      expect.objectContaining({ outcome: "refused", reason: "repository-outside-scope" }),
    );
  });

  it("refuses arguments outside the declared schema", async () => {
    const { tool } = provider({});
    await expect(tool.execute({}, context)).resolves.toMatchObject({ isError: true });
  });
});
