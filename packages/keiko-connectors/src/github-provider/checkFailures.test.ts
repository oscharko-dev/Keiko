import { describe, expect, it, vi } from "vitest";
import {
  GIT_CI_FAILURE_MAX_INPUT_BYTES,
  GIT_CI_FAILURE_MAX_PAGES,
  isGitCiFailureContextResult,
} from "@oscharko-dev/keiko-contracts/runtime/git-delivery-provider";
import type { ManagedMcpInvocationContext } from "@oscharko-dev/keiko-contracts/runtime/managed-mcp";
import { createManagedMcpHost } from "@oscharko-dev/keiko-mcp";
import { githubConnectionEndpoints } from "../github-connection-url.js";
import { createGitHubChatProvider } from "./chatCatalog.js";
import {
  GITHUB_CHECK_FAILURE_LOG_READS,
  GITHUB_JOB_LOG_TIMEOUT_MS,
  GITHUB_READ_MAX_ITEMS,
  GITHUB_READ_RESULT,
  githubReadOperations,
  githubWriteOperations,
} from "./registry.js";
import { gitHubJobLogExcerpt, readGitHubCheckFailures } from "./checkFailures.js";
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

const LOG = [
  "2026-12-08T10:00:00.1234567Z ##[group]Run npm test",
  "2026-12-08T10:00:01.0000000Z > vitest run",
  "2026-12-08T10:00:02.0000000Z FAIL src/a.test.ts > adds",
  "2026-12-08T10:00:02.5000000Z ##[error]Process completed with exit code 1.",
  "2026-12-08T10:00:03.0000000Z Post job cleanup.",
  "",
].join("\r\n");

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
  "/pulls/7/files": ok([{ filename: "src/a.ts" }]),
  [`/commits/${HEAD}/check-runs`]: ok({ check_runs: [FAILED, PASSED] }),
  "/check-runs/301/annotations": ok([ANNOTATION]),
  "/actions/jobs/301": ok(JOB),
  [`/commits/${HEAD}/status`]: ok({ state: "success", statuses: [] }),
  // Every failed job's log; a test that needs another answer overrides this key.
  "/logs": ok(LOG),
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
  "GET /repos/{owner}/{repo}/actions/jobs/{job_id}/logs",
  "GET /repos/{owner}/{repo}/check-runs/{check_run_id}/annotations",
  "GET /repos/{owner}/{repo}/commits/{ref}/check-runs",
  "GET /repos/{owner}/{repo}/commits/{ref}/status",
  "GET /repos/{owner}/{repo}/pulls/{pull_number}",
  "GET /repos/{owner}/{repo}/pulls/{pull_number}/files",
];

function documentedRoute(path: string): string {
  return path
    .replace(/^\/repositories\/\d+/u, "GET /repos/{owner}/{repo}")
    .replace(/\/pulls\/\d+(\/files)?$/u, "/pulls/{pull_number}$1")
    .replace(/\/commits\/[0-9a-f]{40}\//u, "/commits/{ref}/")
    .replace(/\/check-runs\/\d+\//u, "/check-runs/{check_run_id}/")
    .replace(/\/actions\/jobs\/\d+(\/logs)?$/u, "/actions/jobs/{job_id}$1");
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

  it("reads check-run pages up to its share of the call budget, then marks the context incomplete", async () => {
    const { read, paths } = reader({
      ...BASE_ROUTES,
      [`/commits/${HEAD}/check-runs`]: () => ok({ check_runs: [PASSED] }, true),
    });
    const result = await readGitHubCheckFailures(read, repository, 7);
    if ("reason" in result) throw new Error(result.reason);
    // Half of the content calls, more than the fixed three the list used to stop at.
    expect(pagesRead(paths, `/commits/${HEAD}/check-runs`)).toBe(
      Math.floor((GIT_CI_FAILURE_MAX_PAGES - 1) / 2),
    );
    expect(result.checkCountKnown).toBe(false);
    expect(result.context.completeness.complete).toBe(false);
  });

  it("splits what is left of the call budget between annotations, then marks the context incomplete", async () => {
    const { read, paths } = reader({
      ...BASE_ROUTES,
      "/check-runs/301/annotations": () => ok([ANNOTATION], true),
    });
    const result = await readGitHubCheckFailures(read, repository, 7);
    if ("reason" in result) throw new Error(result.reason);
    const pages = pagesRead(paths, "/check-runs/301/annotations");
    // One failed run with a job: every remaining content call but the job read, never a fixed two.
    expect(pages).toBeGreaterThan(2);
    expect(pages + pagesRead(paths, "/actions/jobs/301")).toBeLessThanOrEqual(
      GIT_CI_FAILURE_MAX_PAGES - 1,
    );
    expect(result.context.completeness.complete).toBe(false);
  });

  it("leaves other failed runs their share of the calls when one has endless annotations", async () => {
    const second = { ...FAILED, id: 305, output: { ...FAILED.output, annotations_count: 1 } };
    const { read, paths } = reader({
      ...BASE_ROUTES,
      [`/commits/${HEAD}/check-runs`]: ok({ check_runs: [FAILED, second] }),
      "/check-runs/301/annotations": () => ok([ANNOTATION], true),
      "/check-runs/305/annotations": ok([{ ...ANNOTATION, message: "Second run" }]),
      "/actions/jobs/305": ok({ ...JOB, id: 305 }),
    });
    const result = await readGitHubCheckFailures(read, repository, 7);
    if ("reason" in result) throw new Error(result.reason);
    expect(pagesRead(paths, "/check-runs/305/annotations")).toBe(1);
    expect(pagesRead(paths, "/check-runs/301/annotations")).toBeLessThan(
      GIT_CI_FAILURE_MAX_PAGES - 1,
    );
  });

  it("reads annotations across several pages in order", async () => {
    const second = { ...ANNOTATION, message: "Second error" };
    const { read } = reader({
      ...BASE_ROUTES,
      "/check-runs/301/annotations": paged([[ANNOTATION], [second]]),
    });
    const result = await readGitHubCheckFailures(read, repository, 7);
    if ("reason" in result) throw new Error(result.reason);
    expect(
      result.context.entries.flatMap((entry) => (entry.kind === "annotation" ? [entry.text] : [])),
    ).toEqual(["Type error", "Second error"]);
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
      "log",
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

  it("keeps the context and says so when GitHub no longer has the job", async () => {
    const gone: GitHubHttpReadResult = {
      kind: "response",
      status: 404,
      headers: new Headers(),
      body: {},
      insideRepository: true,
    };
    const { read } = reader({ ...BASE_ROUTES, "/actions/jobs/301": gone });
    const result = await readGitHubCheckFailures(read, repository, 7);
    if ("reason" in result) throw new Error(result.reason);
    expect(result.jobDetailUnavailable).toBe(true);
    const missing = reader({ ...BASE_ROUTES, "/pulls/7": gone });
    await expect(readGitHubCheckFailures(missing.read, repository, 7)).resolves.toEqual({
      reason: "github-target-not-found",
    });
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
    // The oversized page is dropped; the job and its log read after it and the closing identity
    // read still run.
    expect(result.context.entries.map((entry) => entry.kind)).toEqual([
      "check-summary",
      "job",
      "step",
      "log",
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

describe("the end of a failed job's log", () => {
  const unreadable: GitHubHttpReadResult = {
    kind: "response",
    status: 403,
    headers: new Headers(),
    body: { message: "Resource not accessible by integration" },
  };

  it("reads the log of the failed job by its immutable IDs and keeps the failure's last lines", async () => {
    const requests: GitHubRestReadRequest[] = [];
    const { read } = reader({
      ...BASE_ROUTES,
      "/logs": (request) => {
        requests.push(request);
        return ok(LOG);
      },
    });
    const result = await readGitHubCheckFailures(read, repository, 7);
    if ("reason" in result) throw new Error(result.reason);
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      kind: "rest",
      accept: "log",
      path: "/repositories/17/actions/jobs/301/logs",
    });
    expect(requests[0]?.query.size).toBe(0);
    expect(result.logUnavailable).toBe(false);
    expect(result.context.entries.at(-1)).toEqual({
      kind: "log",
      sourceKind: "workflow-run",
      sourceId: 900,
      jobId: 301,
      title: "build",
      text: [
        "##[group]Run npm test",
        "> vitest run",
        "FAIL src/a.test.ts > adds",
        "##[error]Process completed with exit code 1.",
      ].join("\n"),
    });
    expect(result.context.completeness.complete).toBe(true);
  });

  // The Release 3 lab walk on 5e42006ce: GitHub masks a step's secret as "***" in its env block,
  // and the projection read that block as YAML, refused the alias "***" and masked everything
  // after it, so the excerpt lost the error mark it exists to show. A job log is plain text.
  it("keeps the error mark after a step's masked secret and still masks credentials", async () => {
    const secret = ["hunter2", "synthetic"].join("-");
    const log = [
      "##[group]Run node check.mjs",
      "shell: /usr/bin/bash -e {0}",
      "env:",
      "  FIXTURE_HEAD: keiko-lab-log-fixture",
      "  GH_TOKEN: ***",
      "##[endgroup]",
      `Error: Synthetic fixture identity required (password=${secret})`,
      "##[error]Process completed with exit code 1.",
      "Cleaning up orphan processes",
    ]
      .map((line) => `2026-12-08T10:00:00.0000000Z ${line}`)
      .join("\n");
    const { read } = reader({ ...BASE_ROUTES, "/logs": ok(log) });
    const result = await readGitHubCheckFailures(read, repository, 7);
    if ("reason" in result) throw new Error(result.reason);
    const entry = result.context.entries.at(-1);
    expect(entry?.kind).toBe("log");
    expect(entry?.text).toMatch(/\n##\[error\]Process completed with exit code 1\.$/u);
    expect(entry?.text).toContain("Error: Synthetic fixture identity required (password=");
    expect(entry?.text).toContain("GH_TOKEN: [REDACTED]");
    expect(entry?.text).not.toContain(secret);
  });

  it("masks a YAML block or folded scalar's value in a log and keeps the error mark", async () => {
    const block = ["block", "fixture", "value"].join("-");
    const folded = ["folded", "fixture", "value"].join("-");
    const log = [
      "env:",
      "  GH_TOKEN: ***",
      "config:",
      "  password: |",
      `    ${block}`,
      "  retries: 1",
      "  api_key: >-",
      `    ${folded}`,
      "##[error]Process completed with exit code 1.",
    ]
      .map((line) => `2026-12-08T10:00:00.0000000Z ${line}`)
      .join("\n");
    const { read } = reader({ ...BASE_ROUTES, "/logs": ok(log) });
    const result = await readGitHubCheckFailures(read, repository, 7);
    if ("reason" in result) throw new Error(result.reason);
    const entry = result.context.entries.at(-1);
    expect(entry?.kind).toBe("log");
    expect(entry?.text).toMatch(/\n##\[error\]Process completed with exit code 1\.$/u);
    expect(entry?.text).not.toContain(block);
    expect(entry?.text).not.toContain(folded);
  });

  // #4659 review: the excerpt was cut first and redacted afterwards, so the redactor never saw the
  // `password: |` above the 40-line window that makes the lines inside it a secret.
  it("masks a block scalar's value whose key is above the excerpt's window", async () => {
    const secret = ["block", "value", "below", "the", "window"].join("-");
    const log = [
      "config:",
      "  password: |",
      ...Array.from({ length: 44 }, (_, index) => `    filler-${String(index)}`),
      `    ${secret}`,
      "##[error]Process completed with exit code 1.",
    ]
      .map((line) => `2026-12-08T10:00:00.0000000Z ${line}`)
      .join("\n");
    const { read } = reader({ ...BASE_ROUTES, "/logs": ok(log) });
    const result = await readGitHubCheckFailures(read, repository, 7);
    if ("reason" in result) throw new Error(result.reason);
    const entry = result.context.entries.at(-1);
    expect(entry?.kind).toBe("log");
    expect(entry?.text).not.toContain("password");
    expect(entry?.text).not.toContain(secret);
    expect(entry?.text).toMatch(/\n##\[error\]Process completed with exit code 1\.$/u);
  });

  // #4659 review round 8: the walk up from the window stopped at the first less indented line that
  // is no key, and a block marker allowed no comment, so these shapes showed the secret again.
  async function excerptOf(lines: readonly string[]): Promise<string> {
    const log = [...lines, "##[error]Process completed with exit code 1."]
      .map((line) => `2026-12-08T10:00:00.0000000Z ${line}`)
      .join("\n");
    const { read } = reader({ ...BASE_ROUTES, "/logs": ok(log) });
    const result = await readGitHubCheckFailures(read, repository, 7);
    if ("reason" in result) throw new Error(result.reason);
    const entry = result.context.entries.at(-1);
    expect(entry?.kind).toBe("log");
    expect(entry?.text).toMatch(/\n##\[error\]Process completed with exit code 1\.$/u);
    return entry?.text ?? "";
  }
  const fill = (indent: string, prefix = "filler"): string[] =>
    Array.from({ length: 44 }, (_, index) => `${indent}${prefix}-${String(index)}`);

  it("masks a block value whose first line is less indented than the lines in the window", async () => {
    const secret = ["deeper", "block", "value"].join("-");
    const text = await excerptOf([
      "config:",
      "  password: |",
      "    first",
      ...fill("      "),
      `      ${secret}`,
    ]);
    expect(text).not.toContain(secret);
    expect(text).not.toContain("filler-");
  });

  it("masks a block value whose marker carries a comment", async () => {
    const secret = ["commented", "block", "value"].join("-");
    const text = await excerptOf([
      "config:",
      "  password: | # prod",
      ...fill("    "),
      `    ${secret}`,
    ]);
    expect(text).not.toContain(secret);
    expect(text).not.toContain("filler-");
  });

  it("keeps the failure lines readable when a credential key is far above the window", async () => {
    const text = await excerptOf([
      "password:",
      "login prompt shown",
      ...Array.from({ length: 500 }, () => "PASS"),
      "FAIL src/payment.test.ts",
      ...Array.from({ length: 45 }, (_, index) => `    assertion-${String(index)} failed`),
    ]);
    expect(text).toContain("assertion-44 failed");
    expect(text).not.toContain("[REDACTED]");
  });

  it.each([
    ["an anchor", "password: &pw |"],
    ["a tag", "password: !!str |"],
    ["a comment after a bare key", "password: # the value"],
    ["only an anchor", "password: &pw"],
    ["an anchor and a comment", "password: &pw # the value"],
  ])("masks a block value whose key line carries %s", async (_name, keyLine) => {
    const secret = ["anchored", "block", "value"].join("-");
    const text = await excerptOf(["config:", `  ${keyLine}`, ...fill("    "), `    ${secret}`]);
    expect(text).not.toContain(secret);
    expect(text).not.toContain("filler-");
  });

  // Documented limit: a multi-line quoted scalar (`password: "first`) is not recognised as a key
  // line, so its continuation lines stay readable when the key is above the window.

  // #4659 review round 10: in list mode a non-owning column-0 line left the walk in list mode, so
  // it climbed the whole log to a credential key and blanked a window of everyday `- ` lines.
  it("keeps list lines readable when a credential key is far above them", async () => {
    const text = await excerptOf([
      "password:",
      "login prompt shown",
      ...Array.from({ length: 500 }, () => "PASS"),
      ...Array.from(
        { length: 39 },
        (_, index) => `- expected status 200 for case ${String(index)}`,
      ),
    ]);
    expect(text).toContain("- expected status 200 for case 0");
    expect(text).toContain("- expected status 200 for case 38");
    expect(text).not.toContain("[REDACTED]");
  });

  it("still masks list items whose credential key has a comment line between", async () => {
    const secret = ["commented", "list", "value"].join("-");
    const text = await excerptOf(["password:", "# rotated weekly", ...fill("- "), `- ${secret}`]);
    expect(text).not.toContain(secret);
    expect(text).not.toContain("filler-");
  });

  it("masks list items at a credential key's own indent when the key is above the window", async () => {
    const secret = ["listed", "token", "value"].join("-");
    const text = await excerptOf(["config:", "  token:", ...fill("  - "), `  - ${secret}`]);
    expect(text).not.toContain(secret);
    expect(text).not.toContain("filler-");
  });

  it("keeps ordinary lines readable when the owning keys are not secrets", async () => {
    const text = await excerptOf(["config:", "  note: | # build", "    first", ...fill("      ")]);
    expect(text).toContain("filler-43");
    const listed = await excerptOf(["config:", "  steps:", ...fill("  - ")]);
    expect(listed).toContain("filler-43");
  });

  // #4659 review: replacing every "***" turned the one line that names the failure into a hidden
  // secret. Only a value that is GitHub's mark alone is shown as redacted.
  it("keeps the asterisks of an ordinary failure line and still masks a masked value", async () => {
    const log = [
      "env:",
      "  GH_TOKEN: ***",
      "make: *** [Makefile:3: test] Error 1",
      "*** 3 tests failed ***",
      "##[error]Process completed with exit code 2.",
    ]
      .map((line) => `2026-12-08T10:00:00.0000000Z ${line}`)
      .join("\n");
    const { read } = reader({ ...BASE_ROUTES, "/logs": ok(log) });
    const result = await readGitHubCheckFailures(read, repository, 7);
    if ("reason" in result) throw new Error(result.reason);
    const text = result.context.entries.at(-1)?.text ?? "";
    expect(text).toContain("GH_TOKEN: [REDACTED]");
    expect(text).toContain("make: *** [Makefile:3: test] Error 1");
    expect(text).toContain("*** 3 tests failed ***");
    expect(text).toMatch(/\n##\[error\]Process completed with exit code 2\.$/u);
  });

  it("masks a block scalar's value in an annotation and a status", async () => {
    const block = ["block", "fixture", "value"].join("-");
    const message = `config:\n  password: |\n    ${block}\n  retries: 1`;
    const { read } = reader({
      ...BASE_ROUTES,
      "/check-runs/301/annotations": ok([{ ...ANNOTATION, message }]),
      [`/commits/${HEAD}/status`]: ok({
        state: "failure",
        statuses: [{ state: "failure", context: "ci/legacy", description: message }],
      }),
    });
    const result = await readGitHubCheckFailures(read, repository, 7);
    if ("reason" in result) throw new Error(result.reason);
    const texts = [
      ...result.context.entries.map((entry) => entry.text),
      ...result.failedStatuses.map((status) => status.description),
    ];
    expect(texts.join("\n")).not.toContain(block);
  });

  it("reads no log for a job that did not fail", async () => {
    const { read, paths } = reader({
      ...BASE_ROUTES,
      "/actions/jobs/301": ok({ ...JOB, conclusion: "success", steps: [] }),
    });
    const result = await readGitHubCheckFailures(read, repository, 7);
    if ("reason" in result) throw new Error(result.reason);
    expect(paths.some((path) => path.endsWith("/logs"))).toBe(false);
    expect(result.logUnavailable).toBe(false);
  });

  it.each([
    ["a refused log", unreadable],
    [
      "a log too large to excerpt",
      { kind: "response", status: 200, headers: new Headers(), body: undefined, truncated: true },
    ],
    ["a log the storage would not serve", ok(undefined)],
    [
      "a log storage the network policy refuses",
      { kind: "transport-failure", reason: "target-refused" },
    ],
    ["an unreachable log storage", { kind: "transport-failure", reason: "unreachable" }],
  ] satisfies readonly [string, GitHubHttpReadResult][])(
    "keeps the rest of the context and says so for %s",
    async (_case, answer) => {
      const { read } = reader({ ...BASE_ROUTES, "/logs": answer });
      const result = await readGitHubCheckFailures(read, repository, 7);
      if ("reason" in result) throw new Error(result.reason);
      expect(result.logUnavailable).toBe(true);
      expect(result.context.entries.map((entry) => entry.kind)).toEqual([
        "check-summary",
        "annotation",
        "job",
        "step",
      ]);
      expect(result.context.completeness.complete).toBe(true);
    },
  );

  it.each([
    [
      "a primary rate limit, with its reset time",
      {
        kind: "response",
        status: 403,
        headers: new Headers({ "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1765200000" }),
        body: { message: "API rate limit exceeded" },
      },
      { reason: "primary-rate-limit", resetAt: 1765200000 },
    ],
    [
      "a secondary rate limit, with its wait",
      { kind: "response", status: 429, headers: new Headers({ "retry-after": "60" }), body: {} },
      { reason: "secondary-rate-limit", retryAfterSeconds: 60 },
    ],
    [
      "a log that spells the credential",
      { kind: "transport-failure", reason: "credential-reflected" },
      { reason: "credential-reflected" },
    ],
  ] satisfies readonly [string, GitHubHttpReadResult, Record<string, unknown>][])(
    "refuses the whole read with GitHub's own reason for %s",
    async (_case, answer, refusal) => {
      const { read } = reader({ ...BASE_ROUTES, "/logs": answer });
      await expect(readGitHubCheckFailures(read, repository, 7)).resolves.toEqual(refusal);
    },
  );

  it("excerpts at most two failed jobs' logs per read and says that more failed", async () => {
    const ids = [301, 303, 304];
    const routes: Record<string, GitHubHttpReadResult> = {};
    for (const id of ids) {
      routes[`/check-runs/${String(id)}/annotations`] = ok([]);
      // Three jobs of one workflow run: four sources, so every job is read.
      routes[`/actions/jobs/${String(id)}`] = ok({ ...JOB, id });
    }
    const { read, paths } = reader({
      ...BASE_ROUTES,
      ...routes,
      [`/commits/${HEAD}/check-runs`]: ok({
        check_runs: ids.map((id) => ({ ...FAILED, id, output: { title: "t", summary: "s" } })),
      }),
    });
    const result = await readGitHubCheckFailures(read, repository, 7);
    if ("reason" in result) throw new Error(result.reason);
    expect(paths.filter((path) => path.endsWith("/logs"))).toHaveLength(2);
    expect(result.context.entries.filter((entry) => entry.kind === "log")).toHaveLength(2);
    expect(result.logUnavailable).toBe(true);
    expect(result.context.completeness.pages).toBeLessThanOrEqual(GIT_CI_FAILURE_MAX_PAGES);
  });

  it("refuses the read when the excerpt the transport flags spells the credential", async () => {
    const { read } = reader({
      ...BASE_ROUTES,
      "/logs": {
        kind: "response",
        status: 200,
        headers: new Headers(),
        body: `##[error]token ${CONNECTION_VALUE}`,
        exposesCredential: (text: string) => text.includes(CONNECTION_VALUE),
      },
    });
    await expect(readGitHubCheckFailures(read, repository, 7)).resolves.toEqual({
      reason: "credential-reflected",
    });
  });
});

describe("gitHubJobLogExcerpt", () => {
  it("ends at GitHub's last error mark and drops line times", () => {
    expect(
      gitHubJobLogExcerpt(
        [
          "2026-12-08T10:00:00Z a",
          "2026-12-08T10:00:01.5Z ##[error]first",
          "b",
          "##[error]second",
          "cleanup",
        ].join("\n"),
      ),
    ).toBe(["a", "##[error]first", "b", "##[error]second"].join("\n"));
  });

  it("keeps the last lines when no line carries an error mark, without trailing blank lines", () => {
    const lines = Array.from({ length: 60 }, (_, index) => `line ${String(index)}`);
    const excerpt = gitHubJobLogExcerpt(`${lines.join("\r\n")}\r\n\r\n   \n`);
    expect(excerpt.split("\n")).toEqual(lines.slice(20));
  });

  it("keeps an error mark on the first line and answers an empty log with nothing", () => {
    expect(gitHubJobLogExcerpt("##[error]only\nafter")).toBe("##[error]only");
    expect(gitHubJobLogExcerpt("")).toBe("");
    expect(gitHubJobLogExcerpt("\n\n")).toBe("");
  });

  it("keeps a time that is not a line's leading time", () => {
    expect(gitHubJobLogExcerpt("at 2026-12-08T10:00:00Z done")).toBe(
      "at 2026-12-08T10:00:00Z done",
    );
  });
});

describe("check list size and commit statuses", () => {
  const STATUS_ROUTE = `/commits/${HEAD}/status`;
  /** A run row of the size GitHub sends for a passing Actions job (about 3.6 KB). */
  function realisticRow(id: number, failed: boolean): Record<string, unknown> {
    return {
      ...PASSED,
      id,
      conclusion: failed ? "failure" : "success",
      app: { slug: "other" },
      output: { title: "t", summary: failed ? "broken" : null, annotations_count: 0 },
      padding: "p".repeat(3_400),
    };
  }
  const status = (state: string, context: string, description: string | null): unknown => ({
    state,
    context,
    description,
  });

  it("keeps the failed count when the list page is far larger than the content bound", async () => {
    const rows = Array.from({ length: 92 }, (_unused, index) =>
      realisticRow(1_000 + index, index % 23 === 0),
    );
    expect(Buffer.byteLength(JSON.stringify({ check_runs: rows }))).toBeGreaterThan(
      GIT_CI_FAILURE_MAX_INPUT_BYTES,
    );
    const { read } = reader({
      ...BASE_ROUTES,
      [`/commits/${HEAD}/check-runs`]: ok({ check_runs: rows }),
    });
    const result = await readGitHubCheckFailures(read, repository, 7);
    if ("reason" in result) throw new Error(result.reason);
    expect(result.failedCheckCount).toBe(4);
    expect(result.checkCountKnown).toBe(true);
    const { data } = checkFailuresResult(result, { maxTextBytes: 4096, maxResultBytes: 60000 });
    expect((data.items as readonly Record<string, unknown>[])[0]).toMatchObject({
      checkCount: 4,
    });
  });

  it("counts and analyses 100 failing check runs of the size GitHub sends", async () => {
    const rows = Array.from({ length: 100 }, (_unused, index) => realisticRow(2_000 + index, true));
    const { read } = reader({
      ...BASE_ROUTES,
      [`/commits/${HEAD}/check-runs`]: ok({ check_runs: rows }),
    });
    const result = await readGitHubCheckFailures(read, repository, 7);
    if ("reason" in result) throw new Error(result.reason);
    expect(result.failedCheckCount).toBe(100);
    expect(result.checkCountKnown).toBe(true);
    expect(result.context.entries.length).toBeGreaterThan(0);
    const { data } = checkFailuresResult(result, { maxTextBytes: 4096, maxResultBytes: 60000 });
    expect((data.items as readonly Record<string, unknown>[])[0]).toMatchObject({
      type: "summary",
      checkCount: 100,
      status: "incomplete",
    });
  });

  it("keeps counting failed runs whose detail no longer fits the byte bound", async () => {
    const rows = Array.from({ length: 100 }, (_unused, index) => ({
      ...realisticRow(3_000 + index, true),
      output: { title: "t", summary: "s".repeat(4_000), annotations_count: 0 },
    }));
    const { read } = reader({
      ...BASE_ROUTES,
      [`/commits/${HEAD}/check-runs`]: ok({ check_runs: rows }),
    });
    const result = await readGitHubCheckFailures(read, repository, 7);
    if ("reason" in result) throw new Error(result.reason);
    expect(result.failedCheckCount).toBe(100);
    expect(result.checkCountKnown).toBe(true);
    expect(result.context.completeness.complete).toBe(false);
    expect(result.context.completeness.bytes).toBeLessThanOrEqual(GIT_CI_FAILURE_MAX_INPUT_BYTES);
    expect(result.context.entries.length).toBeGreaterThan(0);
  });

  it("keeps the failed statuses it read when the status list does not reach its end", async () => {
    const { read } = reader({
      ...BASE_ROUTES,
      [`/commits/${HEAD}/check-runs`]: ok({ check_runs: [PASSED] }),
      [STATUS_ROUTE]: ok({ statuses: [status("failure", "ci/legacy", "Build broke")] }, true),
    });
    const result = await readGitHubCheckFailures(read, repository, 7);
    if ("reason" in result) throw new Error(result.reason);
    expect(result.failedStatuses).toEqual([{ context: "ci/legacy", description: "Build broke" }]);
    expect(result.statusUnavailable).toBe(true);
    const { data } = checkFailuresResult(result, { maxTextBytes: 4096, maxResultBytes: 60000 });
    const items = data.items as readonly Record<string, unknown>[];
    expect(items[0]).toMatchObject({ type: "summary", status: "incomplete" });
    expect(items[0]).not.toHaveProperty("checkCount");
    expect(items.slice(1)).toContainEqual(
      expect.objectContaining({ type: "status", id: "ci/legacy" }),
    );
  });

  it("states no check count when the list was not read to its end", async () => {
    const { read } = reader({
      ...BASE_ROUTES,
      [`/commits/${HEAD}/check-runs`]: (request) =>
        ok({ check_runs: [request.query.get("page") === "1" ? FAILED : PASSED] }, true),
    });
    const result = await readGitHubCheckFailures(read, repository, 7);
    if ("reason" in result) throw new Error(result.reason);
    expect(result.checkCountKnown).toBe(false);
    const { data } = checkFailuresResult(result, { maxTextBytes: 4096, maxResultBytes: 60000 });
    const summary = (data.items as readonly Record<string, unknown>[])[0];
    expect(summary).toMatchObject({ type: "summary", status: "incomplete" });
    expect(summary).not.toHaveProperty("checkCount");
  });

  it("reports and counts a failing commit status while every check run is green", async () => {
    const { read } = reader({
      ...BASE_ROUTES,
      [`/commits/${HEAD}/check-runs`]: ok({ check_runs: [PASSED] }),
      [STATUS_ROUTE]: ok({
        state: "failure",
        statuses: [
          status("failure", "ci/legacy", "Build broke"),
          status("success", "ci/other", "fine"),
          status("error", "ci/err", null),
        ],
      }),
    });
    const result = await readGitHubCheckFailures(read, repository, 7);
    if ("reason" in result) throw new Error(result.reason);
    const { data } = checkFailuresResult(result, { maxTextBytes: 4096, maxResultBytes: 60000 });
    const items = data.items as readonly Record<string, unknown>[];
    expect(items[0]).toMatchObject({ type: "summary", checkCount: 2, status: "complete" });
    expect(items.slice(1)).toEqual([
      { type: "status", id: "ci/legacy", title: "ci/legacy", text: "Build broke", untrusted: true },
      { type: "status", id: "ci/err", title: "ci/err", text: "", untrusted: true },
    ]);
  });

  it("marks the result incomplete and says so when commit statuses are not permitted", async () => {
    const { read } = reader({
      ...BASE_ROUTES,
      [STATUS_ROUTE]: { kind: "response", status: 403, headers: new Headers(), body: {} },
      "/actions/jobs/301": { kind: "response", status: 403, headers: new Headers(), body: {} },
    });
    const result = await readGitHubCheckFailures(read, repository, 7);
    if ("reason" in result) throw new Error(result.reason);
    const { data } = checkFailuresResult(result, { maxTextBytes: 4096, maxResultBytes: 60000 });
    const summary = (data.items as readonly Record<string, unknown>[])[0];
    expect(summary).toMatchObject({ status: "incomplete" });
    expect(summary).not.toHaveProperty("checkCount");
    expect(String(summary?.text)).toMatch(/commit statuses could not be read/iu);
    expect(String(summary?.text)).toMatch(/job steps could not be read/iu);
    // The card shows these closed flags in the person's language, never the model's note.
    expect(summary?.gaps).toEqual(["status", "job-detail"]);
  });

  it("refuses the read when a status description spells the connection credential", async () => {
    const exposesCredential = (text: string): boolean => text.includes(CONNECTION_VALUE);
    const { read } = reader({
      ...BASE_ROUTES,
      [STATUS_ROUTE]: {
        kind: "response",
        status: 200,
        headers: new Headers(),
        body: {
          state: "failure",
          statuses: [
            status(
              "failure",
              "ci/x",
              `leak ${CONNECTION_VALUE.slice(0, 8)}<!-- -->${CONNECTION_VALUE.slice(8)}`,
            ),
          ],
        },
        exposesCredential,
      },
    });
    const result = await readGitHubCheckFailures(read, repository, 7);
    if ("reason" in result) {
      expect(result.reason).toBe("credential-reflected");
      return;
    }
    expect(
      checkFailuresResult(result, { maxTextBytes: 4096, maxResultBytes: 60000 }),
    ).toMatchObject({ isError: true, data: { reason: "credential-reflected" } });
  });

  it("strips terminal sequences from a status and redacts a credential it carries", async () => {
    // A credential unrelated to the connection's token, built so no literal looks like one.
    const value = ["hunter2", "synthetic"].join("-");
    const { read } = reader({
      ...BASE_ROUTES,
      [`/commits/${HEAD}/check-runs`]: ok({ check_runs: [PASSED] }),
      [STATUS_ROUTE]: ok({
        statuses: [
          status(
            "failure",
            "\u001b[1mci/deploy\u001b[0m",
            `\u001b[31mDeploy failed\u001b[0m with password=${value}`,
          ),
        ],
      }),
    });
    const result = await readGitHubCheckFailures(read, repository, 7);
    if ("reason" in result) throw new Error(result.reason);
    const [entry] = result.failedStatuses;
    expect(entry?.context).toBe("ci/deploy");
    expect(entry?.description).toMatch(/^Deploy failed with password=/u);
    const kept = JSON.stringify(result.failedStatuses);
    expect(kept).not.toContain(value);
    expect(kept).not.toContain("\\u001b");
    const { data } = checkFailuresResult(result, { maxTextBytes: 4096, maxResultBytes: 60000 });
    expect(JSON.stringify(data)).not.toContain(value);
    expect(JSON.stringify(data)).not.toContain("\\u001b");
  });

  it("still refuses when the head moves while the statuses are read", async () => {
    let reads = 0;
    const { read } = reader({
      ...BASE_ROUTES,
      "/pulls/7": () => ok(++reads === 1 ? PULL : { ...PULL, head: { sha: "c".repeat(40) } }),
    });
    await expect(readGitHubCheckFailures(read, repository, 7)).resolves.toEqual({
      reason: "pull-request-changed",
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

  // `id` named a workflow run for job, step and log rows but a check run for annotations, and the
  // re-run operation asks for "the run id": each row now names which id it carries (#4659).
  it("names the workflow run id and the check run id apart, so a re-run takes the right one", async () => {
    const { data } = checkFailuresResult(await failures(), limits);
    const items = data.items as readonly Record<string, unknown>[];
    for (const item of items.filter((entry) => entry.type !== "summary" && entry.type !== "status"))
      expect(item).not.toHaveProperty("id");
    const rows = (types: readonly string[]): readonly Record<string, unknown>[] =>
      items.filter((item) => types.includes(String(item.type)));
    expect(rows(["log"])).toHaveLength(1);
    expect(rows(["job"])).toHaveLength(1);
    expect(rows(["check-summary"])).toHaveLength(1);
    expect(rows(["annotation"])).toHaveLength(1);
    for (const item of rows(["job", "step", "log"])) {
      expect(item).toMatchObject({ runId: 900 });
      expect(item).not.toHaveProperty("checkRunId");
    }
    for (const item of rows(["check-summary", "annotation"])) {
      expect(item).toMatchObject({ checkRunId: 301 });
      expect(item).not.toHaveProperty("runId");
    }
  });

  it("tells the model which id the re-run takes, in both operations' descriptions", () => {
    const descriptions = new Map(
      [...githubReadOperations(), ...githubWriteOperations].map((operation) => [
        operation.tool,
        operation.declaration.descriptor.description,
      ]),
    );
    expect(descriptions.get("github.check-failures")).toMatch(
      /github\.rerun-failed-jobs takes a row's runId/u,
    );
    expect(descriptions.get("github.check-failures")).toMatch(/never checkRunId/u);
    const item = GITHUB_READ_RESULT.properties.items.items.properties;
    expect(item.runId.description).toContain("github.rerun-failed-jobs");
    expect(item.checkRunId.description).toContain("not a workflow run id");
    expect(descriptions.get("github.rerun-failed-jobs")).toMatch(
      /the runId of a github\.check-failures job, step or log row, never a checkRunId/u,
    );
  });

  it("shows a failed job's log excerpt as untrusted text and says when logs are missing", async () => {
    const { data } = checkFailuresResult(await failures(), limits);
    const items = data.items as readonly Record<string, unknown>[];
    expect(items.find((item) => item.type === "log")).toMatchObject({
      runId: 900,
      title: "build",
      untrusted: true,
      text: expect.stringMatching(/##\[error\]Process completed with exit code 1\.$/u) as unknown,
    });
    expect(items[0]).not.toHaveProperty("text");
    const missing = checkFailuresResult({ ...(await failures()), logUnavailable: true }, limits);
    const summary = (missing.data.items as readonly Record<string, unknown>[])[0];
    expect(summary?.text).toEqual(
      expect.stringContaining("Not every failed job's log could be excerpted") as unknown,
    );
    // A log that was not excerpted is named, not a partial read.
    expect(missing.data.truncated).toBe(false);
  });

  it("keeps the end of a log excerpt when the text budget runs short", async () => {
    const base = await failures();
    const lines = Array.from({ length: 40 }, (_, index) => `step output ${String(index)}`);
    const text = [...lines, "##[error]the reason"].join("\n");
    const entries = base.context.entries.map((entry) =>
      entry.kind === "log" ? { ...entry, text } : entry,
    );
    const { data } = checkFailuresResult(
      { ...base, context: { ...base.context, entries } },
      { maxTextBytes: 200, maxResultBytes: 60000 },
    );
    const log = (data.items as readonly Record<string, unknown>[]).find(
      (item) => item.type === "log",
    );
    expect(typeof log?.text).toBe("string");
    expect(String(log?.text)).toMatch(/^….*##\[error\]the reason$/su);
    expect(data.truncated).toBe(true);
  });

  it("keeps a log's text after an unterminated HTML comment mark", async () => {
    const base = await failures();
    const text = 'expected "<!--" to be escaped\n##[error]the reason';
    const entries = base.context.entries.map((entry) =>
      entry.kind === "log" ? { ...entry, text } : entry,
    );
    const { data } = checkFailuresResult(
      { ...base, context: { ...base.context, entries } },
      { maxTextBytes: 4096, maxResultBytes: 60000 },
    );
    const log = (data.items as readonly Record<string, unknown>[]).find(
      (item) => item.type === "log",
    );
    expect(log?.text).toBe(text);
    expect(data.truncated).toBe(false);
  });

  it("keeps annotation and status text after an unterminated HTML comment mark", async () => {
    const base = await failures();
    const message = 'expected "<!--" to be escaped; the reason follows';
    const entries = base.context.entries.map((entry) =>
      entry.kind === "annotation" ? { ...entry, text: message } : entry,
    );
    const { data } = checkFailuresResult(
      {
        ...base,
        context: { ...base.context, entries },
        failedStatuses: [{ context: "ci/legacy", description: message }],
      },
      limits,
    );
    const items = data.items as readonly Record<string, unknown>[];
    expect(items.find((item) => item.type === "annotation")?.text).toBe(message);
    expect(items.find((item) => item.type === "status")?.text).toBe(message);
    expect(data.truncated).toBe(false);
  });

  it("keeps the job and log rows, with their run id, when annotations would use the whole text budget", async () => {
    const base = await failures();
    const annotation = base.context.entries.find((entry) => entry.kind === "annotation");
    if (annotation === undefined) throw new Error("fixture has an annotation");
    const many = Array.from({ length: 8 }, () => ({ ...annotation, text: "x".repeat(2048) }));
    const rest = base.context.entries.filter((entry) => entry.kind !== "annotation");
    const { data } = checkFailuresResult(
      { ...base, context: { ...base.context, entries: [...many, ...rest] } },
      limits,
    );
    const items = data.items as readonly Record<string, unknown>[];
    expect(items.find((item) => item.type === "job")).toMatchObject({ runId: 900 });
    expect(String(items.find((item) => item.type === "log")?.text)).toContain("##[error]");
    expect(data.truncated).toBe(true);
    expect(String(items[0]?.text)).toContain("left out");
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

  it("tells the model when GitHub allows the next read after a rate limit on a job's log", async () => {
    const { tool } = provider({
      ...BASE_ROUTES,
      "/logs": {
        kind: "response",
        status: 403,
        headers: new Headers({ "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1765200000" }),
        body: {},
      },
    });
    const result = await tool.execute({ number: 7 }, context);
    expect(result).toMatchObject({
      isError: true,
      data: { reason: "primary-rate-limit", resetAt: 1765200000 },
    });
  });

  it("refuses arguments outside the declared schema", async () => {
    const { tool } = provider({});
    await expect(tool.execute({}, context)).resolves.toMatchObject({ isError: true });
  });
});

describe("annotations related to the pull request's changes", () => {
  const ELSEWHERE = { ...ANNOTATION, path: "docs/other.md", message: "Elsewhere" };
  const relations = async (routes: Routes): Promise<Record<string, unknown>> => {
    const { read } = reader(routes);
    const result = await readGitHubCheckFailures(read, repository, 7);
    if ("reason" in result) throw new Error(result.reason);
    const data = checkFailuresResult(result, { maxTextBytes: 8192, maxResultBytes: 65536 }).data;
    const items = Array.isArray(data.items)
      ? (data.items as readonly Record<string, unknown>[])
      : [];
    return Object.fromEntries(
      items
        .filter((item) => item.type === "annotation")
        .map((item): [string, unknown] => [String(item.path), item.inChange]),
    );
  };

  it("marks a file the pull request changes as inside and any other as outside", async () => {
    await expect(
      relations({ ...BASE_ROUTES, "/check-runs/301/annotations": ok([ANNOTATION, ELSEWHERE]) }),
    ).resolves.toEqual({ "src/a.ts": "inside", "docs/other.md": "outside" });
  });

  it("says unknown, never outside, for a job-level annotation that GitHub puts on the .github path", async () => {
    const jobLevel = {
      ...ANNOTATION,
      path: ".github",
      message: "Process completed with exit code 1.",
    };
    await expect(
      relations({ ...BASE_ROUTES, "/check-runs/301/annotations": ok([ANNOTATION, jobLevel]) }),
    ).resolves.toEqual({ "src/a.ts": "inside", ".github": "unknown" });
  });

  it("says unknown, never outside, for a path too long to compare whole", async () => {
    // The shared context cuts a path at 256 bytes; the changed file keeps its full name.
    const long = `src/${"d".repeat(300)}/deep.ts`;
    const found = await relations({
      ...BASE_ROUTES,
      "/pulls/7/files": ok([{ filename: long }]),
      "/check-runs/301/annotations": ok([{ ...ANNOTATION, path: long }]),
    });
    expect(Object.values(found)).toEqual(["unknown"]);
  });

  it("counts the previous name of a renamed file as part of the change", async () => {
    await expect(
      relations({
        ...BASE_ROUTES,
        "/pulls/7/files": ok([{ filename: "src/new.ts", previous_filename: "src/a.ts" }]),
      }),
    ).resolves.toEqual({ "src/a.ts": "inside" });
  });

  it("says unknown, never outside, when the file list is not read to its end", async () => {
    await expect(
      relations({
        ...BASE_ROUTES,
        "/pulls/7/files": () => ok([{ filename: "src/x.ts" }], true),
        "/check-runs/301/annotations": ok([ANNOTATION]),
      }),
    ).resolves.toEqual({ "src/a.ts": "unknown" });
  });

  it("says unknown when the file list is refused for permissions", async () => {
    await expect(
      relations({
        ...BASE_ROUTES,
        "/pulls/7/files": { kind: "response", status: 403, headers: new Headers(), body: {} },
      }),
    ).resolves.toEqual({ "src/a.ts": "unknown" });
  });

  it("stops reading the file list at its share of the call budget", async () => {
    const { read, paths } = reader({ ...BASE_ROUTES, "/pulls/7/files": () => ok([], true) });
    await readGitHubCheckFailures(read, repository, 7);
    expect(pagesRead(paths, "/pulls/7/files")).toBe(Math.floor((GIT_CI_FAILURE_MAX_PAGES - 1) / 4));
  });

  it("says unknown, never refuses, when the file list is cut by the transport", async () => {
    // A large pull request's page with its patches passes the transport cap and is cut.
    await expect(
      relations({
        ...BASE_ROUTES,
        "/pulls/7/files": {
          kind: "response",
          status: 200,
          headers: new Headers(),
          body: undefined,
          truncated: true,
        },
      }),
    ).resolves.toEqual({ "src/a.ts": "unknown" });
  });

  it("asks for a small page of changed files, as its patches are large", async () => {
    const queries: URLSearchParams[] = [];
    const { read } = reader({
      ...BASE_ROUTES,
      "/pulls/7/files": (request) => {
        queries.push(request.query);
        return ok([{ filename: "src/a.ts" }]);
      },
    });
    await readGitHubCheckFailures(read, repository, 7);
    expect(Number(queries[0]?.get("per_page"))).toBeLessThanOrEqual(30);
  });

  it("refuses a malformed file list", async () => {
    const { read } = reader({ ...BASE_ROUTES, "/pulls/7/files": ok("x") });
    await expect(readGitHubCheckFailures(read, repository, 7)).resolves.toEqual({
      reason: "github-response-unavailable",
    });
  });
});

describe("where a commit status says its details are", () => {
  const status = (target_url: unknown): Routes => ({
    ...BASE_ROUTES,
    [`/commits/${HEAD}/status`]: ok({
      state: "failure",
      statuses: [{ state: "failure", context: "ci/legacy", description: "red", target_url }],
    }),
  });
  const details = async (routes: Routes): Promise<unknown> => {
    const { read } = reader(routes);
    const result = await readGitHubCheckFailures(read, repository, 7);
    if ("reason" in result) throw new Error(result.reason);
    return result.failedStatuses[0]?.details;
  };

  it("keeps host and path only, as plain text without scheme, query, fragment or credentials", async () => {
    await expect(
      details(status("https://user:secret@ci.example.test:8443/build/42?token=abc#frag")),
    ).resolves.toBe("ci.example.test/build/42");
  });

  it.each([["javascript:alert(1)"], ["not a url"], [42], [null], ["x://"], ["a".repeat(3000)]])(
    "shows nothing for %j",
    async (value) => {
      await expect(details(status(value))).resolves.toBeUndefined();
    },
  );

  it("shows the place in the Chat result, as untrusted text", async () => {
    const { read } = reader(status("https://ci.example.test/build/42?x=1"));
    const result = await readGitHubCheckFailures(read, repository, 7);
    if ("reason" in result) throw new Error(result.reason);
    const { data } = checkFailuresResult(result, { maxTextBytes: 8192, maxResultBytes: 65536 });
    expect(JSON.stringify(data)).toContain('"details":"ci.example.test/build/42"');
    expect(JSON.stringify(data)).not.toContain("x=1");
  });
});

describe("check failures through the managed host's result schema", () => {
  const context: ManagedMcpInvocationContext = {
    invocationId: "i",
    correlationId: "check-failures-host",
    signal: new AbortController().signal,
    beforeEffect: () => true,
  };
  const FAILED_STATUS = {
    state: "failure",
    statuses: [
      {
        state: "failure",
        context: "ci/legacy",
        description: "Legacy build failed",
        target_url: "https://ci.example.test/build/42",
      },
    ],
  };

  /** Chat's own path: github.read over the managed host, which validates every result. */
  async function viaHost(routes: Routes): Promise<{
    readonly result: Record<string, unknown>;
    readonly recordRead: ReturnType<typeof vi.fn>;
  }> {
    const endpoints = githubConnectionEndpoints("https://github.com");
    if (!endpoints) throw new Error("endpoints");
    const recordRead = vi.fn();
    const routed = reader(routes);
    const provider = createGitHubChatProvider(
      createGitHubReadProvider<ManagedMcpInvocationContext>({
        binding: () => ({
          endpoints,
          scope: createGitHubRepositoryScope([repository], 17, 1),
          accountId: 1,
        }),
        request: (_binding, request) => routed.read(request),
        activity: { recordRead },
        maxTextBytes: () => 8192,
      }),
    );
    const host = createManagedMcpHost({ providers: [provider], log: { write: () => undefined } });
    try {
      await host.admit("check-failures-host");
      const result = (await host.call(
        "github.read",
        { operation: "github.check-failures", number: 7 },
        context,
      )) as Record<string, unknown>;
      return { result, recordRead };
    } finally {
      await host.close();
    }
  }

  it("serves an annotation with its relation to the change and a status with its place", async () => {
    const { result } = await viaHost({
      ...BASE_ROUTES,
      [`/commits/${HEAD}/status`]: ok(FAILED_STATUS),
    });
    expect(result).toMatchObject({ outcome: "succeeded", operation: "github.check-failures" });
    expect(result.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: "annotation", path: "src/a.ts", inChange: "inside" }),
        expect.objectContaining({ type: "status", details: "ci.example.test/build/42" }),
      ]),
    );
  });

  it("caps the rows at the schema bound and says so, instead of failing the operation", async () => {
    const statuses = Array.from({ length: 100 }, (_, index) => ({
      state: "failure",
      context: `ci/job-${String(index)}`,
      description: "failed",
    }));
    const { result } = await viaHost({
      ...BASE_ROUTES,
      [`/commits/${HEAD}/check-runs`]: ok({ check_runs: [] }),
      [`/commits/${HEAD}/status`]: ok({ state: "failure", statuses }),
    });
    const items = result.items as readonly Record<string, unknown>[];
    expect(result).toMatchObject({ outcome: "succeeded", truncated: true });
    expect(items.length).toBeLessThanOrEqual(GITHUB_READ_MAX_ITEMS);
    expect(items[0]).toMatchObject({ type: "summary", status: "incomplete" });
    expect(String(items[0]?.text)).toContain("left out");
  });
});

describe("the deadline of the failed-check explanation", () => {
  it("lets every log it may read take its full log timeout before the operation's deadline ends it", () => {
    const check = githubReadOperations().find(({ tool }) => tool === "github.check-failures");
    const deadline = check?.declaration.descriptor.bounds.maxDurationMs ?? 0;
    // A log storage answering after 35 s is a slow log, not a reason to lose the whole explanation.
    expect(GITHUB_JOB_LOG_TIMEOUT_MS).toBeGreaterThan(35_000);
    expect(deadline).toBeGreaterThan(GITHUB_CHECK_FAILURE_LOG_READS * GITHUB_JOB_LOG_TIMEOUT_MS);
  });
});

describe("a page above the transport cap", () => {
  const CUT: GitHubHttpReadResult = {
    kind: "response",
    status: 200,
    headers: new Headers(),
    body: undefined,
    truncated: true,
  };

  it("skips an annotation page and marks the context incomplete, never refusing the explanation", async () => {
    const result = await readGitHubCheckFailures(
      reader({ ...BASE_ROUTES, "/check-runs/301/annotations": CUT }).read,
      repository,
      7,
    );
    if ("reason" in result) throw new Error(result.reason);
    expect(result.context.entries.some((entry) => entry.kind === "job")).toBe(true);
    expect(result.context.entries.some((entry) => entry.kind === "annotation")).toBe(false);
    expect(result.context.completeness.complete).toBe(false);
    expect(
      checkFailuresResult(result, { maxTextBytes: 4096, maxResultBytes: 60000 }).data,
    ).toMatchObject({ outcome: "succeeded", truncated: true });
  });

  it("stops at a check-run page the transport cut and says the failed count is not known", async () => {
    const result = await readGitHubCheckFailures(
      reader({ ...BASE_ROUTES, [`/commits/${HEAD}/check-runs`]: CUT }).read,
      repository,
      7,
    );
    if ("reason" in result) throw new Error(result.reason);
    expect(result.checkCountKnown).toBe(false);
    expect(result.context.completeness.complete).toBe(false);
  });
});

describe("a job log's excerpt window", () => {
  // #4659 review: the projection ran over the whole tail, so one secret-named block scalar far
  // above the window made the redactor mask everything after it, the error mark included.
  it("keeps the error mark when a block scalar far above the window is redacted", async () => {
    const secret = ["early", "block", "value"].join("-");
    const log = [
      "config:",
      "  token: |-",
      `    ${secret}`,
      ...Array.from({ length: 300 }, (_, index) => `output ${String(index)}`),
      "> vitest run",
      "AssertionError: expected 2 to be 3",
      "##[error]Process completed with exit code 1.",
    ]
      .map((line) => `2026-12-08T10:00:00.0000000Z ${line}`)
      .join("\n");
    const { read } = reader({ ...BASE_ROUTES, "/logs": ok(log) });
    const result = await readGitHubCheckFailures(read, repository, 7);
    if ("reason" in result) throw new Error(result.reason);
    const text = result.context.entries.at(-1)?.text ?? "";
    expect(text.split("\n")).toHaveLength(40);
    expect(text).toContain("AssertionError: expected 2 to be 3");
    expect(text).toMatch(/\n##\[error\]Process completed with exit code 1\.$/u);
    expect(text).not.toContain(secret);
  });
});
