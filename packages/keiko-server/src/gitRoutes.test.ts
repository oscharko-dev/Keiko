import { captureActivityLog } from "./activityLogCapture.test-support.js";
import { unreadableGitHubServer } from "./github/connectedServer.test-support.js";
import { parseUnifiedDiff } from "@oscharko-dev/keiko-contracts/runtime/unified-diff";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../tests/support/activity-log-proof.js";
import {
  plantDirectoryRedirect,
  plantSymlinkOrSkip,
} from "../../../tests/support/symlink-fixture.js";
import { Buffer } from "node:buffer";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  GIT_EDITOR_BLAME_MAX_BYTES,
  GIT_EDITOR_BLAME_MAX_LINES,
  GIT_EDITOR_DIFF_MAX_BYTES,
  GIT_EDITOR_DIFF_MAX_FILES,
  parseGitEditorBlameResponse,
  parseGitEditorDiffResponse,
} from "@oscharko-dev/keiko-contracts/runtime/git-editor";
import { defaultGitProcessRunner, type GitRefusalClass } from "@oscharko-dev/keiko-git";
import {
  buildRedactor,
  createInMemoryUiStore,
  createRunRegistry,
  type UiHandlerDeps,
} from "./index.js";
import { matchRoute, type RouteContext, type RouteResult } from "./routes.js";
import type { ServerDiagnosticRecord } from "./diagnostics-log.js";
import type { ServerLogSink } from "./observability/index.js";
import type { UiStore } from "./store/index.js";
import { deferred, mockRequest, mockResponse } from "./_support.js";
import {
  GIT_DIFF_ROUTE_TEMPLATE,
  GIT_STRUCTURED_DIFF_ROUTE_TEMPLATE,
  handleGitBranches,
  handleGitBlame,
  handleGitDiff,
  handleGitStructuredDiff,
  handleGitStatus,
  deadlineBoundGitRunner,
  GIT_HTTP_READ_DEADLINE_MS,
  platformGitPath,
  readBoundedSnapshotBytes,
  rethrowSnapshotPathError,
  rethrowSnapshotRaceError,
  optionsWithDefaults,
  DEFAULT_MAX_CHANGES,
  parseStatus,
  keikoFileFilter,
  selectedRootPathspecArgs,
  type GitProcessRunner,
} from "./gitRoutes.js";
import { parsePorcelainV2Branch } from "./gitPorcelainStatus.js";
import { handleGitHistory, handleGitRemotes, handleGitSummary } from "./gitRepositoryReads.js";

let root: string;
let store: UiStore;

function deps(runner: GitProcessRunner, redactor = buildRedactor({})): UiHandlerDeps {
  return {
    config: undefined,
    configPresent: false,
    evidenceStore: { put: () => "", list: () => [], get: () => undefined, delete: () => undefined },
    env: {},
    redactor,
    registry: createRunRegistry(),
    modelPortFactory: () => undefined,
    store,
    gitRouteOptions: { runner, maxDiffBytes: 64, maxStatusBytes: 4096, maxChanges: 10 },
  };
}

function ctx(path: string, correlationId?: string): RouteContext {
  return {
    req: mockRequest(),
    res: mockResponse().res,
    params: {},
    url: new URL(`http://localhost${path}`),
    correlationId,
  };
}

const ok = (stdout: string): Awaited<ReturnType<GitProcessRunner>> => ({
  exitCode: 0,
  signal: null,
  stdout,
  stderr: "",
  truncated: false,
});

const fail = (stderr: string, exitCode = 128): Awaited<ReturnType<GitProcessRunner>> => ({
  exitCode,
  signal: null,
  stdout: "",
  stderr,
  truncated: false,
});

const structuredUnavailableFailures = [
  {
    name: "is blocked by unsafe ownership",
    result: fail("fatal: detected dubious ownership in repository at '/private/repository'"),
  },
] as const;

const structuredOperationalFailures = [
  {
    name: "times out",
    result: {
      ...fail("timed out while reading /private/repository"),
      timedOut: true,
      truncated: true,
    },
  },
  {
    name: "cannot spawn Git",
    result: fail("spawn git ENOENT for /private/repository", 127),
  },
] as const;

async function runRealGit(args: readonly string[]): Promise<void> {
  const result = await defaultGitProcessRunner(args, {
    cwd: root,
    maxBytes: 4096,
    timeoutMs: 60_000,
  });
  expect(result.exitCode, result.stderr).toBe(0);
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "keiko-git-route-"));
  store = createInMemoryUiStore();
  store.createProject(root, "fixture");
});

afterEach(async () => {
  store.close();
  await rm(root, { recursive: true, force: true });
});

describe("one deadline for a whole Git read (#4795)", () => {
  it.each([
    ["status", handleGitStatus, "status"],
    ["branches", handleGitBranches, "for-each-ref"],
    ["summary", handleGitSummary, "status"],
    ["remotes", handleGitRemotes, "remote"],
    ["history", handleGitHistory, "log"],
  ] as const)(
    "refuses partial %s after the deadline even when Git exits zero",
    async (route, handle, command) => {
      const activity = captureActivityLog();
      const runner = vi.fn<GitProcessRunner>((args) => {
        if (args.includes(command)) {
          return Promise.resolve({ ...ok(""), timedOut: true, truncated: true });
        }
        return Promise.resolve(ok(args.includes("rev-parse") ? `${root}\n` : ""));
      });
      const base = deps(runner);
      const result = await handle(
        ctx(`/api/git/${route}?root=${encodeURIComponent(root)}`, "close-race"),
        { ...base, gitRouteOptions: { ...base.gitRouteOptions, activityLog: activity.sink } },
      );
      expect(activity.withOp("git.process.failed")[0]).toMatchObject({
        correlationId: "close-race",
        errorKind: "timeout",
        extra: { failureKind: "timeout", exitCode: 0, timedOut: true, truncated: true },
      });
      expect(result).toMatchObject({ status: 200, body: { available: false, reason: "timeout" } });
    },
  );

  it.each([
    [
      "diff",
      handleGitDiff,
      "diff?scope=worktree&",
      { status: 200, body: { available: false, reason: "git-missing" } },
    ],
    [
      "structured diff",
      handleGitStructuredDiff,
      "diff/structured?scope=unstaged&",
      { status: 500, body: { error: { code: "GIT_DIFF_FAILED" } } },
    ],
    [
      "blame",
      handleGitBlame,
      "blame?path=app.ts&startLine=1&maxLines=1&",
      { status: 500, body: { error: { code: "GIT_BLAME_FAILED" } } },
    ],
  ] as const)(
    "preserves launch failure when the %s deadline races spawn",
    async (_name, handle, path, expected) => {
      const activity = captureActivityLog();
      const runner = vi
        .fn<GitProcessRunner>()
        .mockResolvedValueOnce(ok(`${root}\n`))
        .mockResolvedValue({ ...fail("spawn git ENOENT", 127), timedOut: true, truncated: true });
      const base = deps(runner);
      const result = await handle(
        ctx(`/api/git/${path}root=${encodeURIComponent(root)}`, "launch-race"),
        { ...base, gitRouteOptions: { ...base.gitRouteOptions, activityLog: activity.sink } },
      );
      expect(activity.withOp("git.process.failed")[0]).toMatchObject({
        correlationId: "launch-race",
        errorKind: "unavailable",
        extra: { failureKind: "git-missing", exitCode: 127, timedOut: true },
      });
      expect(result).toMatchObject(expected);
    },
  );

  it("gives each run the time left and settles a run after the deadline without starting Git", async () => {
    let clock = 0;
    const runner = vi.fn<GitProcessRunner>(() => Promise.resolve(ok("")));
    const bounded = deadlineBoundGitRunner(runner, 1_000, () => clock);
    await bounded(["status"], { cwd: root, maxBytes: 64, timeoutMs: 30_000, stallTimeoutMs: 5 });
    clock = 900;
    await bounded(["rev-parse"], { cwd: root, maxBytes: 64, timeoutMs: 30_000 });
    clock = 1_000;
    const spent = await bounded(["diff"], { cwd: root, maxBytes: 64, timeoutMs: 30_000 });

    expect(runner).toHaveBeenCalledTimes(2);
    expect(runner.mock.calls[0]?.[1]).toMatchObject({
      timeoutMs: 1_000,
      stallTimeoutMs: undefined,
    });
    expect(runner.mock.calls[1]?.[1]).toMatchObject({ timeoutMs: 100 });
    expect(spent).toMatchObject({ exitCode: null, timedOut: true, truncated: true });
  });

  it("bounds a status read by the route deadline even when a longer run timeout is configured", async () => {
    const runner = vi
      .fn<GitProcessRunner>(() => Promise.resolve(ok("")))
      .mockResolvedValueOnce(ok(`${root}\n`))
      .mockResolvedValueOnce(ok(`${root}\n`))
      .mockResolvedValueOnce(ok("## main\0"));
    const base = deps(runner);
    const result = await handleGitStatus(ctx(`/api/git/status?root=${encodeURIComponent(root)}`), {
      ...base,
      gitRouteOptions: { ...base.gitRouteOptions, timeoutMs: 10 * GIT_HTTP_READ_DEADLINE_MS },
    });

    expect(result.status).toBe(200);
    expect(runner.mock.calls.length).toBeGreaterThan(0);
    for (const [, options] of runner.mock.calls) {
      expect(options.timeoutMs).toBeLessThanOrEqual(GIT_HTTP_READ_DEADLINE_MS);
    }
  });

  it.each([
    [
      "diff",
      (c: RouteContext, d: UiHandlerDeps): Promise<RouteResult> => handleGitDiff(c, d),
      "/api/git/diff?scope=worktree&path=a.ts&",
    ],
    [
      "structured diff",
      (c: RouteContext, d: UiHandlerDeps): Promise<RouteResult> => handleGitStructuredDiff(c, d),
      "/api/git/diff/structured?scope=unstaged&",
    ],
    [
      "summary",
      (c: RouteContext, d: UiHandlerDeps): Promise<RouteResult> => handleGitSummary(c, d),
      "/api/git/summary?",
    ],
    [
      "branches",
      (c: RouteContext, d: UiHandlerDeps): Promise<RouteResult> => handleGitBranches(c, d),
      "/api/git/branches?",
    ],
    [
      "blame",
      (c: RouteContext, d: UiHandlerDeps): Promise<RouteResult> => handleGitBlame(c, d),
      "/api/git/blame?path=src%2Fapp.ts&startLine=1&maxLines=20&",
    ],
    [
      "history",
      (c: RouteContext, d: UiHandlerDeps): Promise<RouteResult> => handleGitHistory(c, d),
      "/api/git/history?",
    ],
    [
      "remotes",
      (c: RouteContext, d: UiHandlerDeps): Promise<RouteResult> => handleGitRemotes(c, d),
      "/api/git/remotes?",
    ],
  ])("bounds the %s read by the same deadline", async (_name, handle, path) => {
    const runner = vi.fn<GitProcessRunner>(() => Promise.resolve(ok(`${root}\n`)));
    const base = deps(runner);
    await handle(ctx(`${path}root=${encodeURIComponent(root)}`), {
      ...base,
      gitRouteOptions: { ...base.gitRouteOptions, timeoutMs: 10 * GIT_HTTP_READ_DEADLINE_MS },
    });

    expect(runner.mock.calls.length).toBeGreaterThan(0);
    for (const [, options] of runner.mock.calls) {
      expect(options.timeoutMs).toBeLessThanOrEqual(GIT_HTTP_READ_DEADLINE_MS);
    }
  });

  it.each([
    ["structured diff", handleGitStructuredDiff, "/api/git/diff/structured?scope=unstaged&"],
    ["blame", handleGitBlame, "/api/git/blame?path=app.ts&startLine=1&maxLines=1&"],
  ] as const)(
    "never returns an empty %s when repository resolution times out",
    async (_name, handle, path) => {
      const runner = vi.fn<GitProcessRunner>();
      const result = await handle(
        ctx(`${path}root=${encodeURIComponent(root)}`, "membership-timeout"),
        deps(runner),
        { runner, readDeadlineMs: 0 },
      );
      expect(runner).not.toHaveBeenCalled();
      expect(result).toMatchObject({
        status: 504,
        body: { error: { code: "GIT_READ_TIMEOUT", correlationId: "membership-timeout" } },
      });
    },
  );

  it.each([
    [
      "diff",
      handleGitStructuredDiff,
      "/api/git/diff/structured?scope=unstaged&",
      "GIT_DIFF_FAILED",
    ],
    [
      "blame",
      handleGitBlame,
      "/api/git/blame?path=app.ts&startLine=1&maxLines=1&",
      "GIT_BLAME_FAILED",
    ],
  ] as const)("reports Git lookup failure for %s", async (_name, handle, path, code) => {
    for (const exitCode of [127, 128]) {
      const runner = vi
        .fn<GitProcessRunner>()
        .mockResolvedValueOnce(fail("could not run Git in /private/repository", exitCode));
      const result = await handle(
        ctx(`${path}root=${encodeURIComponent(root)}`, "membership-failed"),
        deps(runner),
      );
      expect(result).toMatchObject({
        status: 500,
        body: { error: { code, correlationId: "membership-failed" } },
      });
      expect(JSON.stringify(result.body)).not.toContain("private/repository");
      expect(runner).toHaveBeenCalledTimes(1);
    }
  });

  it("answers a status read whose deadline is spent as unavailable without starting Git", async () => {
    const runner = vi.fn<GitProcessRunner>(() => Promise.resolve(ok("")));
    const activity = captureActivityLog();
    const base = deps(runner);
    const result = await handleGitStatus(
      { ...ctx(`/api/git/status?root=${encodeURIComponent(root)}`), correlationId: "deadline-cid" },
      {
        ...base,
        gitRouteOptions: {
          ...base.gitRouteOptions,
          readDeadlineMs: 0,
          activityLog: activity.sink,
        },
      },
    );

    expect(runner).not.toHaveBeenCalled();
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({ available: false, reason: "timeout" });
    // The log tells a spent read deadline (Git never started) apart from a Git that hung.
    const failures = activity.withOp("git.process.failed");
    expect(failures.length).toBeGreaterThan(0);
    expect(failures[0]).toMatchObject({
      correlationId: "deadline-cid",
      errorKind: "timeout",
      extra: { endedBy: "not-started", timedOut: true, readDeadlineSpent: true },
    });
  });
});

describe.each([
  { command: "status", path: "status", query: "", code: "GIT_READ_CANCELLED" },
  {
    command: "blame",
    path: "blame",
    query: "&path=app.ts&startLine=1&maxLines=1",
    code: "GIT_READ_CANCELLED",
  },
  {
    command: "diff",
    path: "diff/structured",
    query: "&path=app.ts&scope=unstaged",
    code: "GIT_DIFF_CANCELLED",
  },
  { command: "for-each-ref", path: "branches", query: "", code: "GIT_READ_CANCELLED" },
  { command: "log", path: "history", query: "", code: "GIT_READ_CANCELLED" },
  { command: "remote", path: "remotes", query: "", code: "GIT_READ_CANCELLED" },
])("Git $path cancellation", ({ command, path, query, code }) => {
  const route = matchRoute("GET", `/api/git/${path}`);
  if (route === undefined || route === "method-not-allowed") {
    throw new Error(`Missing GET route for Git ${path}`);
  }
  const { handler: handle } = route.definition;

  it.each(["request abort", "response close", "upstream abort"] as const)(
    "stops the running read on %s",
    async (source) => {
      const readStarted = deferred<AbortSignal | undefined>();
      const finished = deferred<Awaited<ReturnType<GitProcessRunner>>>();
      const runner = vi.fn<GitProcessRunner>((args, { abortSignal }) => {
        if (!args.includes(command)) return Promise.resolve(ok(`${root}\n`));
        abortSignal?.addEventListener(
          "abort",
          // A closing process can still report exit code zero with incomplete output.
          () => {
            finished.resolve({ ...ok(""), aborted: true, truncated: true });
          },
          { once: true },
        );
        readStarted.resolve(abortSignal);
        return finished.promise;
      });
      const correlationId = "corr-editor-git-cancel";
      const request = ctx(
        `/api/git/${path}?root=${encodeURIComponent(root)}${query}`,
        correlationId,
      );
      const upstream = new AbortController();
      const activity = captureActivityLog();
      const base = deps(runner);
      const pending = Promise.resolve(
        handle(request, {
          ...base,
          gitRouteOptions: {
            ...base.gitRouteOptions,
            abortSignal: upstream.signal,
            activityLog: activity.sink,
          },
        }),
      );
      try {
        const signal = await Promise.race([readStarted.promise, pending.then(() => undefined)]);
        if (source === "request abort") request.req.emit("aborted");
        else if (source === "response close") request.res.emit("close");
        else upstream.abort();

        expect(signal?.aborted).toBe(true);
        await expect(pending).resolves.toMatchObject({
          status: 499,
          body: { error: { code, correlationId } },
        });
        expect(runner).toHaveBeenCalledTimes(2);
        expect(runner.mock.calls[0]?.[1].abortSignal).toBe(signal);
        expect(activity.withOp("git.process.failed")).toMatchObject([
          {
            correlationId,
            level: "info",
            errorKind: "cancelled",
            extra: { aborted: true, failureKind: "git-cancelled" },
          },
        ]);
        expect(request.req.listenerCount("aborted")).toBe(0);
        expect(request.res.listenerCount("close")).toBe(0);
      } finally {
        finished.resolve(ok(""));
        await pending;
      }
    },
  );

  it("does not start Git for an already cancelled request", async () => {
    const runner = vi.fn<GitProcessRunner>(() => Promise.resolve(fail("")));
    const request = ctx(`/api/git/${path}?root=${encodeURIComponent(root)}${query}`);
    const base = deps(runner);
    const result = await handle(request, {
      ...base,
      gitRouteOptions: { ...base.gitRouteOptions, abortSignal: AbortSignal.abort() },
    });

    expect(runner).not.toHaveBeenCalled();
    expect(result).toMatchObject({ status: 499, body: { error: { code } } });
    expect(request.req.listenerCount("aborted")).toBe(0);
    expect(request.res.listenerCount("close")).toBe(0);
  });
});

describe("GET /api/git/status", () => {
  it("counts Keiko files before the row bound without swallowing project paths (#5050)", async () => {
    await runRealGit(["init", "-q"]);
    const activity = captureActivityLog();
    const payload = "node_modules/@oscharko-dev/keiko";
    const rows = Array.from({ length: 500 }, (_, i) => `?? ${payload}/dist/${String(i)}.js`);
    const project = [
      "logs/server.log",
      "evidence/run.json",
      "node_modules/project/index.js",
      "src/.keiko/logs/mine",
      ".keiko-old/logs/a",
      `${payload}-extra/logs/b`,
      "src/app.ts",
    ];
    const stdout = [
      "## main",
      ...rows,
      " M .keiko/logs/private.log",
      "?? .keiko/evidence/run.json",
      ...project.map((name) => `?? ${name}`),
      "A  .keiko/staged",
      "UU .keiko/conflict",
      "",
    ].join("\0");
    const runner = vi.fn<GitProcessRunner>((args) =>
      Promise.resolve(ok(args.includes("status") ? stdout : `${root}\n`)),
    );
    const base = deps(runner);
    vi.stubEnv("KEIKO_STATE_DIR", join(root, ".keiko"));
    try {
      const read = async (option: string): Promise<unknown> =>
        (
          await handleGitStatus(
            ctx(`/api/git/status?root=${encodeURIComponent(root)}${option}`, "filter-5050"),
            { ...base, gitRouteOptions: { ...base.gitRouteOptions, activityLog: activity.sink } },
          )
        ).body;
      expect(await read("&hideKeikoFiles=true")).toMatchObject({
        hiddenKeikoCount: 502,
        totalChanges: 9,
        truncated: false,
        clean: false,
        untrackedCount: 7,
        stagedCount: 2,
        conflictedCount: 1,
        changes: [...project, ".keiko/staged", ".keiko/conflict"].map((path) => ({ path })),
      });
      expect(await read("")).toMatchObject({ totalChanges: 511, truncated: true });
      const line = activity.withOp("git.status.bounded")[0];
      expect(line).toMatchObject({
        correlationId: "filter-5050",
        extra: { hiddenKeikoCount: 502, shownRecordCount: 9 },
      });
      expect(JSON.stringify(line)).not.toContain("private.log");
      expect(
        expectActivityLogProof(
          "git.status.bounded.emitted-line",
          formatActivityLogProofLine(line ?? {}),
        ),
      ).toMatchObject({ hiddenKeikoCount: 502, shownRecordCount: 9 });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("matches the selected checkout, including Windows case, without guessing by basename", () => {
    const state = join(root, "nested", ".keiko");
    const owns = keikoFileFilter(root, [state, join(root, "..", "sibling", ".keiko")]);
    const raw = [
      "## main",
      "?? sub/nested/.keiko/logs/x",
      "?? sub/nested/.keiko/node_modules/a",
      "?? sub/nested/.keiko/evidence/x",
      "?? sub/nested/.keiko-old/logs/x",
      "?? sub/logs/x",
      "",
    ].join("\0");
    const status = parseStatus(raw, root, root, "sub", 2, false, { owns });
    expect(status).toMatchObject({
      changes: [{ path: "nested/.keiko-old/logs/x" }, { path: "logs/x" }],
      hiddenKeikoCount: 3,
      totalChanges: 2,
      truncated: false,
    });
    expect(owns("nested/.KEIKO/logs/x")).toBe(process.platform === "win32");
    expect(owns("node_modules/@oscharko-dev/keiko-ui/app.js")).toBe(false);
    expect(owns("node_modules/@oscharko-dev/keiko/dist/app.js")).toBe(true);
    expect(owns("node_modules\\@oscharko-dev\\keiko/file")).toBe(false);
    expect(owns("system/Keiko/app/index.js")).toBe(true);
    expect(owns("system/Keiko/logs/notes.txt")).toBe(false);
  });

  // macOS temporary and home folders can be spelled through a link, while the root under review
  // is the real path: the data folder must be recognised under either spelling.
  it("knows a data folder that is configured through a link to the checkout (#5050)", async () => {
    const outside = await mkdtemp(join(tmpdir(), "keiko-git-alias-"));
    try {
      const alias = join(outside, "checkout");
      await symlink(root, alias, "junction");
      const owns = keikoFileFilter(await realpath(root), [join(alias, ".keiko")]);
      expect(owns(".keiko/logs/x")).toBe(true);
      expect(owns("src/app.ts")).toBe(false);
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });

  it("keeps an all-hidden tree dirty and a byte-cut listing incomplete (#5050)", () => {
    const raw = "## main\0?? .keiko/logs/server.log\0";
    const owns = keikoFileFilter(root, [join(root, ".keiko")]);
    const read = (cut: boolean): ReturnType<typeof parseStatus> =>
      parseStatus(raw, root, root, "", 1, cut, { owns });
    expect(read(false)).toMatchObject({
      changes: [],
      clean: false,
      totalChanges: 0,
      hiddenKeikoCount: 1,
      truncated: false,
    });
    expect(read(true)).toMatchObject({ changes: [], hiddenKeikoCount: 1, truncated: true });
    expect(read(true)).not.toHaveProperty("totalChanges");
    expect(
      parseStatus(raw, root, root, "", 1, false, { owns: keikoFileFilter(root, []) }),
    ).toMatchObject({ changes: [{ path: ".keiko/logs/server.log" }], hiddenKeikoCount: 0 });
  });

  it("marks a file replaced by a folder because even a literal Git add descends into it", () => {
    const raw =
      "## main\0 D node_modules\0?? node_modules/@oscharko-dev/keiko/index.js\0?? src/main.ts\0";
    expect(
      parseStatus(raw, root, root, "", 2, false, { owns: keikoFileFilter(root, []) }),
    ).toMatchObject({
      hiddenKeikoCount: 1,
      truncated: false,
      changes: [{ path: "node_modules", containsHiddenKeikoFiles: true }, { path: "src/main.ts" }],
    });
  });

  it("returns a clean branch status", async () => {
    const runner = vi
      .fn<GitProcessRunner>(() => Promise.resolve(ok("")))
      .mockResolvedValueOnce(ok(`${root}\n`))
      .mockResolvedValueOnce(ok("## main\0"));

    const result = await handleGitStatus(
      ctx(`/api/git/status?root=${encodeURIComponent(root)}`),
      deps(runner),
    );

    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({
      state: "available",
      available: true,
      branch: "main",
      detached: false,
      clean: true,
      changes: [],
    });
  });

  it("names the commit of a detached HEAD and leaves it out when HEAD has no commit", async () => {
    const oid = "0123456789abcdef0123456789abcdef01234567";
    const statusOf = async (head: Awaited<ReturnType<GitProcessRunner>>): Promise<unknown> => {
      const runner = vi
        .fn<GitProcessRunner>(() => Promise.resolve(ok("")))
        .mockResolvedValueOnce(ok(`${root}\n`))
        .mockResolvedValueOnce(ok("## HEAD (no branch)\0"))
        .mockResolvedValueOnce(head);
      return (
        await handleGitStatus(ctx(`/api/git/status?root=${encodeURIComponent(root)}`), deps(runner))
      ).body;
    };
    expect(await statusOf(ok(`${oid}\n`))).toMatchObject({ detached: true, headCommit: oid });
    const unborn = (await statusOf({ ...ok(""), exitCode: 1 })) as { headCommit?: unknown };
    expect(unborn.headCommit).toBeUndefined();
    const hostile = (await statusOf(ok("--upload-pack=x\n"))) as { headCommit?: unknown };
    expect(hostile.headCommit).toBeUndefined();
  });

  it("strips an ahead/behind tracking-info suffix from the branch name", async () => {
    const runner = vi
      .fn<GitProcessRunner>(() => Promise.resolve(ok("")))
      .mockResolvedValueOnce(ok(`${root}\n`))
      .mockResolvedValueOnce(ok("## main...origin/main [ahead 2, behind 1]\0"));

    const result = await handleGitStatus(
      ctx(`/api/git/status?root=${encodeURIComponent(root)}`),
      deps(runner),
    );

    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({ branch: "main", detached: false });
  });

  // Regression for S8786: the branch header is parsed with `/\s+\[.*$/` replaced by a linear
  // scan (see gitRoutes.ts's stripTrackingSuffix). The old pattern's `\s+` was unanchored and
  // had to retry its whitespace-run scan at every offset whenever no `[` followed, making a long
  // bracket-free run of whitespace quadratic. This asserts the parse still completes quickly for
  // a header shaped exactly like that failure case.
  it("parses a branch header with a long whitespace run and no tracking bracket in bounded time", async () => {
    const adversarialBranch = `x${" ".repeat(20_000)}`;
    const runner = vi
      .fn<GitProcessRunner>(() => Promise.resolve(ok("")))
      .mockResolvedValueOnce(ok(`${root}\n`))
      .mockResolvedValueOnce(ok(`## ${adversarialBranch}\0`));

    const start = Date.now();
    const result = await handleGitStatus(
      ctx(`/api/git/status?root=${encodeURIComponent(root)}`),
      deps(runner),
    );
    const elapsedMs = Date.now() - start;

    expect(elapsedMs).toBeLessThan(2000);
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({ branch: "x", detached: false });
  });

  it("parses staged, unstaged, untracked, branch, and detached porcelain states", async () => {
    const runner = vi
      .fn<GitProcessRunner>(() => Promise.resolve(ok("")))
      .mockResolvedValueOnce(ok(`${root}\n`))
      .mockResolvedValueOnce(
        ok("## HEAD (no branch)\0M  src/staged.ts\0 M src/dirty.ts\0?? src/new.ts\0"),
      );

    const result = await handleGitStatus(
      ctx(`/api/git/status?root=${encodeURIComponent(root)}`),
      deps(runner),
    );

    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({
      state: "available",
      detached: true,
      clean: false,
      stagedCount: 1,
      unstagedCount: 1,
      untrackedCount: 1,
    });
    expect(result.body).toMatchObject({
      changes: [
        { path: "src/staged.ts", staged: true },
        { path: "src/dirty.ts", unstaged: true },
        { path: "src/new.ts", untracked: true },
      ],
    });
  });

  it("parses unborn branches, rename metadata, conflicts, selected-root prefixes, and max-change truncation", async () => {
    const selectedRoot = join(root, "workspace");
    await mkdir(selectedRoot);
    store.createProject(selectedRoot, "nested fixture");
    const runner = vi
      .fn<GitProcessRunner>(() => Promise.resolve(ok("")))
      // rev-parse --show-toplevel --show-prefix: git reports the prefix with a trailing slash.
      .mockResolvedValueOnce(ok(`${root}\nworkspace/\n`))
      .mockResolvedValueOnce(
        ok(
          [
            "## No commits yet on main",
            "R  workspace/src/new-name.ts",
            "workspace/src/old-name.ts",
            "AA workspace/src/conflict.ts",
            "M  workspace/src/visible.ts",
            "M  other-package/hidden.ts",
          ].join("\0") + "\0",
        ),
      );

    const result = await handleGitStatus(
      ctx(`/api/git/status?root=${encodeURIComponent(selectedRoot)}`),
      deps(runner, (value) => value),
      { runner, maxStatusBytes: 4096, maxChanges: 2 },
    );

    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({
      state: "available",
      branch: "main",
      clean: false,
      truncated: true,
      maxChanges: 2,
      stagedCount: 2,
      unstagedCount: 1,
      untrackedCount: 0,
      conflictedCount: 1,
      changes: [
        {
          path: "src/new-name.ts",
          oldPath: "src/old-name.ts",
          indexStatus: "R",
          worktreeStatus: " ",
          staged: true,
        },
        {
          path: "src/conflict.ts",
          indexStatus: "A",
          worktreeStatus: "A",
          staged: true,
          unstaged: true,
          conflicted: true,
        },
      ],
    });
    expect(runner.mock.calls[1]?.[0]).toEqual(
      expect.arrayContaining(["--", ":(literal)workspace"]),
    );
  });

  it("marks process-truncated status output as truncated even when change count is below cap", async () => {
    const runner = vi
      .fn<GitProcessRunner>(() => Promise.resolve(ok("")))
      .mockResolvedValueOnce(ok(`${root}\n`))
      .mockResolvedValueOnce({
        ...ok("## main\0M  src/app.ts\0"),
        truncated: true,
      });

    const result = await handleGitStatus(
      ctx(`/api/git/status?root=${encodeURIComponent(root)}`),
      deps(runner),
    );

    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({
      state: "available",
      truncated: true,
      changes: [{ path: "src/app.ts" }],
    });
  });

  it("skips the old-path field of worktree-side renames and reports typechanges as modifications", async () => {
    // Y=R (unstaged rename detection, git >= 2.18) also emits a NUL-separated original-path
    // field; failing to skip it used to surface the old path as a phantom change record. T
    // (typechange) is not part of the wire vocabulary and must degrade to M, not to clean.
    const runner = vi
      .fn<GitProcessRunner>(() => Promise.resolve(ok("")))
      .mockResolvedValueOnce(ok(`${root}\n`))
      .mockResolvedValueOnce(
        ok(
          [
            "## main",
            " R src/renamed-in-worktree.ts",
            "src/original-name.ts",
            " T src/now-a-symlink.ts",
            "T  src/staged-typechange.ts",
          ].join("\0") + "\0",
        ),
      );

    const result = await handleGitStatus(
      ctx(`/api/git/status?root=${encodeURIComponent(root)}`),
      deps(runner),
    );

    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({
      state: "available",
      changes: [
        { path: "src/renamed-in-worktree.ts", worktreeStatus: "R", unstaged: true },
        { path: "src/now-a-symlink.ts", worktreeStatus: "M", unstaged: true },
        { path: "src/staged-typechange.ts", indexStatus: "M", staged: true },
      ],
    });
    const paths = (result.body as { changes: readonly { path: string }[] }).changes.map(
      (change) => change.path,
    );
    expect(paths).not.toContain("src/original-name.ts");
  });

  it("handles detached-at headers, ignored/unknown status codes, and copy old paths outside the selected root", async () => {
    const selectedRoot = join(root, "workspace");
    await mkdir(selectedRoot);
    store.createProject(selectedRoot, "nested fixture");
    const runner = vi
      .fn<GitProcessRunner>(() => Promise.resolve(ok("")))
      .mockResolvedValueOnce(ok(`${root}\nworkspace/\n`))
      .mockResolvedValueOnce(
        ok(
          [
            "## HEAD detached at abc123",
            "!! workspace/build/cache.bin",
            "Z  workspace/src/unknown.ts",
            "C  workspace/src/copied.ts",
            "other-package/source.ts",
            "short",
          ].join("\0") + "\0",
        ),
      );

    const result = await handleGitStatus(
      ctx(`/api/git/status?root=${encodeURIComponent(selectedRoot)}`),
      deps(runner, (value) => value),
    );

    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({
      state: "available",
      detached: true,
      clean: false,
      changes: [
        {
          path: "build/cache.bin",
          indexStatus: "!",
          worktreeStatus: "!",
          staged: false,
          unstaged: false,
        },
        {
          path: "src/unknown.ts",
          indexStatus: " ",
          worktreeStatus: " ",
          staged: false,
          unstaged: false,
        },
        {
          path: "src/copied.ts",
          oldPath: undefined,
          indexStatus: "C",
          staged: true,
        },
      ],
    });
  });

  // PR #4568 review: the Git window binds a generated commit draft to what is staged; the same path
  // staged again with other content keeps its path and index status, so the status names a digest
  // of the staged object ids, never their content.
  it("names a digest of the staged object ids that moves when the same path is staged again", async () => {
    const read = async (): Promise<Record<string, unknown>> =>
      (
        await handleGitStatus(
          ctx(`/api/git/status?root=${encodeURIComponent(root)}`),
          deps(defaultGitProcessRunner),
        )
      ).body as Record<string, unknown>;
    await runRealGit(["init", "--quiet"]);
    expect((await read()).stagedDigest).toBeUndefined();
    await writeFile(join(root, "a.md"), "first");
    await runRealGit(["add", "a.md"]);
    const first = await read();
    expect(first.stagedDigest).toMatch(/^[a-f0-9]{64}$/u);
    expect(await read()).toMatchObject({ stagedDigest: first.stagedDigest });
    await writeFile(join(root, "a.md"), "second");
    await runRealGit(["add", "a.md"]);
    const second = await read();
    expect(second).toMatchObject({ stagedCount: 1, changes: first.changes });
    expect(second.stagedDigest).toMatch(/^[a-f0-9]{64}$/u);
    expect(second.stagedDigest).not.toBe(first.stagedDigest);
    expect(JSON.stringify(second)).not.toContain("second");
  });

  // PR #4568 audit pin: the raw listing names every index entry whatever the person's diff
  // configuration hides, so a submodule pointer staged again moves the digest even with
  // diff.ignoreSubmodules=all.
  it("moves the staged digest for a staged submodule pointer the diff configuration hides", async () => {
    const read = async (): Promise<Record<string, unknown>> =>
      (
        await handleGitStatus(
          ctx(`/api/git/status?root=${encodeURIComponent(root)}`),
          deps(defaultGitProcessRunner),
        )
      ).body as Record<string, unknown>;
    await runRealGit(["init", "--quiet"]);
    await runRealGit(["config", "diff.ignoreSubmodules", "all"]);
    await writeFile(join(root, "a.md"), "first");
    await runRealGit(["add", "a.md"]);
    const pointer = (oid: string): Promise<unknown> =>
      runRealGit(["update-index", "--add", "--cacheinfo", `160000,${oid},vendor`]);
    await pointer("1".repeat(40));
    const first = await read();
    await pointer("2".repeat(40));
    const second = await read();
    expect(first.stagedDigest).toMatch(/^[a-f0-9]{64}$/u);
    expect(second.stagedDigest).toMatch(/^[a-f0-9]{64}$/u);
    expect(second.stagedDigest).not.toBe(first.stagedDigest);
  });

  // PR #4568 audit: a folder-scoped status shows no staged change outside its folder, yet a commit
  // takes the whole index, so the digest still names what is staged there.
  it("names the staged digest of the whole index in a status scoped to a folder", async () => {
    await runRealGit(["init", "--quiet"]);
    await mkdir(join(root, "sub"));
    await writeFile(join(root, "sub", "inside.md"), "inside");
    await writeFile(join(root, "outside.md"), "outside");
    await runRealGit(["add", "outside.md"]);
    const scoped = (
      await handleGitStatus(
        ctx(`/api/git/status?root=${encodeURIComponent(join(root, "sub"))}`),
        deps(defaultGitProcessRunner),
      )
    ).body as Record<string, unknown>;
    expect(scoped.stagedCount).toBe(0);
    expect(scoped.stagedDigest).toMatch(/^[a-f0-9]{64}$/u);
  });

  // PR #4568 review: a `path`-filtered status of the repository root shows no staged change of
  // another path either, so it names the whole index's digest as well.
  it("names the staged digest of the whole index in a path-filtered status", async () => {
    await runRealGit(["init", "--quiet"]);
    await mkdir(join(root, "sub"));
    await writeFile(join(root, "sub", "inside.md"), "inside");
    await writeFile(join(root, "outside.md"), "outside");
    await runRealGit(["add", "outside.md"]);
    const filtered = (
      await handleGitStatus(
        ctx(`/api/git/status?root=${encodeURIComponent(root)}&path=sub%2Finside.md`),
        deps(defaultGitProcessRunner),
      )
    ).body as Record<string, unknown>;
    expect(filtered.stagedCount).toBe(0);
    expect(filtered.stagedDigest).toMatch(/^[a-f0-9]{64}$/u);
  });

  it("reports selected ignored roots and derives untracked folders from real Git records", async () => {
    await runRealGit(["init", "--quiet"]);
    await mkdir(join(root, "new"));
    await mkdir(join(root, "mixed"));
    await mkdir(join(root, "dist"));
    await writeFile(join(root, ".gitignore"), "dist/\n");
    await writeFile(join(root, "new", "inside.md"), "new");
    await writeFile(join(root, "mixed", "tracked.md"), "tracked");
    await runRealGit(["add", ".gitignore", "mixed/tracked.md"]);
    await writeFile(join(root, "mixed", "new.md"), "new");
    await writeFile(join(root, "dist", "inside.md"), "ignored");
    const status = await handleGitStatus(
      ctx(`/api/git/status?root=${encodeURIComponent(root)}&includeIgnored=true`),
      deps(defaultGitProcessRunner),
    );
    expect(status.body).toMatchObject({ untrackedDirectories: ["new"] });
    const incompleteRunner: GitProcessRunner = async (args, options) => {
      const response = await defaultGitProcessRunner(args, options);
      return args.includes("ls-files") ? { ...response, truncated: true } : response;
    };
    const incomplete = await handleGitStatus(
      ctx(`/api/git/status?root=${encodeURIComponent(root)}&includeIgnored=true`),
      deps(incompleteRunner),
    );
    expect(incomplete.body).not.toHaveProperty("untrackedDirectories");
    const limited = await handleGitStatus(
      ctx(`/api/git/status?root=${encodeURIComponent(root)}&includeIgnored=true`),
      {
        ...deps(defaultGitProcessRunner),
        gitRouteOptions: { runner: defaultGitProcessRunner, maxChanges: 1 },
      },
    );
    expect(limited.body).toHaveProperty("truncated", true);
    expect(limited.body).not.toHaveProperty("untrackedDirectories");
    const selected = await handleGitStatus(
      ctx(`/api/git/status?root=${encodeURIComponent(join(root, "dist"))}&includeIgnored=true`),
      deps(defaultGitProcessRunner),
    );
    expect(selected.body).toMatchObject({ selectedRootIgnored: true, changes: [] });
  });

  it("opts into ignored entries without counting ignored-only paths as dirty", async () => {
    const runner = vi
      .fn<GitProcessRunner>(() => Promise.resolve(ok("")))
      .mockResolvedValueOnce(ok(`${root}\n`))
      .mockResolvedValueOnce(ok("## main\0!! build/cache.bin\0"));

    const result = await handleGitStatus(
      ctx(`/api/git/status?root=${encodeURIComponent(root)}&includeIgnored=true`),
      deps(runner),
    );

    expect(result.body).toMatchObject({
      clean: true,
      stagedCount: 0,
      unstagedCount: 0,
      untrackedCount: 0,
      conflictedCount: 0,
      changes: [{ path: "build/cache.bin", indexStatus: "!", worktreeStatus: "!" }],
    });
    expect(runner.mock.calls[1]?.[0]).toEqual(expect.arrayContaining(["--ignored=matching"]));
  });

  it("preserves the default status invocation and rejects invalid ignored options", async () => {
    const runner = vi
      .fn<GitProcessRunner>(() => Promise.resolve(ok("")))
      .mockResolvedValueOnce(ok(`${root}\n`))
      .mockResolvedValueOnce(ok("## main\0"));

    const result = await handleGitStatus(
      ctx(`/api/git/status?root=${encodeURIComponent(root)}`),
      deps(runner),
    );

    expect(result.body).toMatchObject({ clean: true, changes: [] });
    expect(runner.mock.calls[1]?.[0]).not.toContain("--ignored=matching");

    const invalid = await handleGitStatus(
      ctx(`/api/git/status?root=${encodeURIComponent(root)}&includeIgnored=yes`),
      deps(vi.fn<GitProcessRunner>(() => Promise.resolve(ok("")))),
    );
    expect(invalid).toMatchObject({ status: 400, body: { error: { code: "BAD_REQUEST" } } });
  });

  it("scopes status to one literal selected-root path and drops unrelated output", async () => {
    const selectedRoot = join(root, "workspace");
    await mkdir(selectedRoot);
    store.createProject(selectedRoot, "nested fixture");
    const path = "src/:(top)*.ts";
    const runner = vi
      .fn<GitProcessRunner>(() => Promise.resolve(ok("")))
      .mockResolvedValueOnce(ok(`${root}\nworkspace/\n`))
      .mockResolvedValueOnce(
        ok(
          [
            "## main",
            ` M workspace/${path}`,
            "?? workspace/.env.production",
            "M  other-package/credentials.json",
          ].join("\0") + "\0",
        ),
      );

    const result = await handleGitStatus(
      ctx(
        `/api/git/status?root=${encodeURIComponent(selectedRoot)}&path=${encodeURIComponent(path)}`,
      ),
      deps(runner, (value) => value),
    );

    expect(result).toMatchObject({
      status: 200,
      body: {
        clean: false,
        stagedCount: 0,
        unstagedCount: 1,
        untrackedCount: 0,
        changes: [{ path, unstaged: true }],
      },
    });
    expect(JSON.stringify(result.body)).not.toContain(".env.production");
    expect(JSON.stringify(result.body)).not.toContain("credentials.json");
    expect(runner.mock.calls[1]?.[0].slice(-2)).toEqual(["--", `:(literal)workspace/${path}`]);
  });

  it.each(["../secret.ts", "/absolute.ts", "src/../../secret.ts"])(
    "rejects invalid file-scoped status path %s before invoking Git",
    async (path) => {
      const runner = vi.fn<GitProcessRunner>(() => Promise.resolve(ok("")));

      const result = await handleGitStatus(
        ctx(`/api/git/status?root=${encodeURIComponent(root)}&path=${encodeURIComponent(path)}`),
        deps(runner),
      );

      expect(result).toMatchObject({ status: 400, body: { error: { code: "BAD_PATH" } } });
      expect(runner).not.toHaveBeenCalled();
    },
  );

  it("rejects a file-scoped status symlink escape before running status", async () => {
    const outside = await mkdtemp(join(tmpdir(), "keiko-git-route-outside-"));
    try {
      plantDirectoryRedirect(outside, join(root, "escape"));
      const runner = vi.fn<GitProcessRunner>().mockResolvedValueOnce(ok(`${root}\n`));

      const result = await handleGitStatus(
        ctx(`/api/git/status?root=${encodeURIComponent(root)}&path=escape%2Fsecret.ts`),
        deps(runner),
      );

      expect(result).toMatchObject({ status: 400, body: { error: { code: "BAD_PATH" } } });
      expect(runner).toHaveBeenCalledTimes(1);
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });

  it("surfaces non-repositories as a clean unavailable state", async () => {
    const runner = vi
      .fn<GitProcessRunner>()
      .mockResolvedValueOnce(fail("fatal: not a git repository"));

    const result = await handleGitStatus(
      ctx(`/api/git/status?root=${encodeURIComponent(root)}`),
      deps(runner),
    );

    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({
      state: "unavailable",
      available: false,
      reason: "not-a-repository",
      clean: true,
      changes: [],
    });
  });

  it("surfaces unsafe ownership without bypassing Git safe.directory protections", async () => {
    const runner = vi
      .fn<GitProcessRunner>()
      .mockResolvedValueOnce(fail("fatal: detected dubious ownership in repository at '/secret'"));

    const result = await handleGitStatus(
      ctx(`/api/git/status?root=${encodeURIComponent(root)}`),
      deps(runner),
    );

    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({
      state: "unsafe",
      available: false,
      reason: "unsafe-repository",
    });
    expect(JSON.stringify(result.body)).not.toContain("/secret");
  });

  it("surfaces repository roots outside the selected folder as unavailable", async () => {
    const selectedRoot = join(root, "workspace");
    const outsideRoot = join(root, "outside");
    await mkdir(selectedRoot);
    await mkdir(outsideRoot);
    store.createProject(selectedRoot, "nested fixture");
    const runner = vi.fn<GitProcessRunner>().mockResolvedValueOnce(ok(`${outsideRoot}\n`));

    const result = await handleGitStatus(
      ctx(`/api/git/status?root=${encodeURIComponent(selectedRoot)}`),
      deps(runner),
    );

    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({
      state: "unavailable",
      available: false,
      reason: "repository-root-outside-root",
      clean: true,
    });
  });

  it("redacts generic status failures and maps missing Git separately", async () => {
    const runner = vi
      .fn<GitProcessRunner>()
      .mockResolvedValueOnce(ok(`${root}\n`))
      .mockResolvedValueOnce(fail("fatal: could not read /secret/repo/config"));
    const redactor = buildRedactor({ GIT_CONFIG_SECRET: "/secret/repo/config" });

    const result = await handleGitStatus(
      ctx(`/api/git/status?root=${encodeURIComponent(root)}`),
      deps(runner, redactor),
    );

    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({
      state: "unavailable",
      reason: "git-error",
      message: "Git status is unavailable for this folder.",
    });
    expect(JSON.stringify(result.body)).not.toContain("/secret/repo/config");
  });

  it("maps missing Git status failures to a git-missing unavailable state", async () => {
    const runner = vi.fn<GitProcessRunner>().mockResolvedValueOnce(fail("spawn git ENOENT", 127));

    const result = await handleGitStatus(
      ctx(`/api/git/status?root=${encodeURIComponent(root)}`),
      deps(runner),
    );

    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({
      state: "unavailable",
      reason: "git-missing",
      available: false,
    });
  });
});

// A large untracked tree makes `git status` outgrow the byte cap; the runner then kills git and
// returns this exact shape. That cut is a bounded, truncated answer, not a failed status.
describe("GET /api/git/status — byte-cap cut (large untracked tree)", () => {
  const capCut = (
    stdout: string,
    overrides: Partial<Awaited<ReturnType<GitProcessRunner>>> = {},
  ): Awaited<ReturnType<GitProcessRunner>> => ({
    exitCode: null,
    signal: "SIGTERM",
    stdout,
    stderr: "",
    truncated: true,
    ...overrides,
  });

  async function statusFor(
    statusRun: Awaited<ReturnType<GitProcessRunner>>,
    activityLog?: ServerLogSink,
  ): Promise<Awaited<ReturnType<typeof handleGitStatus>>> {
    const runner = vi
      .fn<GitProcessRunner>(() => Promise.resolve(ok("")))
      .mockResolvedValueOnce(ok(`${root}\n`))
      .mockResolvedValueOnce(statusRun);
    const base = deps(runner);
    return handleGitStatus(
      ctx(`/api/git/status?root=${encodeURIComponent(root)}`, "corr-status-cut-01"),
      activityLog === undefined
        ? base
        : { ...base, gitRouteOptions: { ...base.gitRouteOptions, runner, activityLog } },
    );
  }

  it.each([
    {
      name: "inside a plain record",
      stdout: "## main...origin/main [ahead 1]\0 M a.ts\0?? node_modules/pkg/ind",
      paths: ["a.ts"],
    },
    {
      name: "right after a NUL",
      stdout: "## main\0 M a.ts\0?? b.ts\0",
      paths: ["a.ts", "b.ts"],
    },
    {
      name: "inside the old-path record of a rename",
      stdout: "## main\0 M a.ts\0R  renamed.ts\0old-na",
      paths: ["a.ts"],
    },
    {
      name: "right after the first record of a rename",
      stdout: "## main\0 M a.ts\0R  renamed.ts\0",
      paths: ["a.ts"],
    },
    {
      name: "after a complete rename pair",
      stdout: "## main\0R  renamed.ts\0old.ts\0?? half",
      paths: ["renamed.ts"],
    },
  ])("answers a bounded status when the cap cut it $name", async ({ stdout, paths }) => {
    const activity = captureActivityLog();

    const result = await statusFor(capCut(stdout), activity.sink);

    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({
      state: "available",
      available: true,
      branch: "main",
      truncated: true,
      clean: false,
    });
    const body = result.body as { readonly changes: readonly { readonly path: string }[] };
    expect(body.changes.map((change) => change.path)).toEqual(paths);
    expect(JSON.stringify(body.changes)).not.toContain("old-na");
    expect(JSON.stringify(body.changes)).not.toContain("node_modules");
    // The cap is the declared outcome of this read, so the observer records no failed git run.
    expect(activity.withOp("git.process.failed")).toHaveLength(0);
    expect(activity.withOp("git.status.bounded")).toHaveLength(1);
  });

  it("keeps a rename pair whole and reads its old path", async () => {
    const result = await statusFor(capCut("## main\0R  renamed.ts\0old.ts\0?? half"));

    expect(result.body).toMatchObject({
      changes: [{ path: "renamed.ts", oldPath: "old.ts", staged: true }],
    });
  });

  it("answers available and truncated when the branch header is the only complete record", async () => {
    const result = await statusFor(capCut("## feature/x...origin/feature/x [behind 2]\0?? node_"));

    expect(result.body).toMatchObject({
      available: true,
      branch: "feature/x",
      truncated: true,
      changes: [],
      // The unseen remainder is not "clean".
      clean: false,
    });
  });

  it("records the bounded cut on the activity log without a body", async () => {
    const activity = captureActivityLog();

    await statusFor(capCut("## main\0 M a.ts\0?? secret-path/ha"), activity.sink);

    const lines = activity.withOp("git.status.bounded");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      correlationId: "corr-status-cut-01",
      extra: {
        surface: "status",
        shownRecordCount: 2,
        partialRecordDropped: true,
        maxBytes: 4096,
      },
    });
    expect(JSON.stringify(lines[0])).not.toContain("secret-path");
    const persisted = expectActivityLogProof(
      "git.status.bounded.emitted-line",
      formatActivityLogProofLine(lines[0] ?? {}),
    );
    expect(persisted).toMatchObject({ surface: "status", partialRecordDropped: true });
  });

  // A status with one of git's own notices is as valid as one without: an untracked folder git
  // could not open must not make a large repository unusable again.
  it("keeps a cut status a bounded read when git only printed warnings", async () => {
    const result = await statusFor(
      capCut("## main\0 M a.ts\0?? node_", {
        stderr: "warning: could not open directory 'locked/': Permission denied\n",
      }),
    );

    expect(result.body).toMatchObject({
      available: true,
      truncated: true,
      changes: [{ path: "a.ts" }],
    });
  });

  it.each([
    { name: "a cut header", run: capCut("## ma") },
    { name: "an empty cut", run: capCut("") },
    { name: "a timeout", run: capCut("## main\0 M a.ts\0", { timedOut: true }) },
    { name: "an abort", run: capCut("## main\0 M a.ts\0", { aborted: true }) },
    { name: "git error output", run: capCut("## main\0 M a.ts\0", { stderr: "fatal: oops" }) },
    {
      name: "git error output after a warning",
      run: capCut("## main\0 M a.ts\0", { stderr: "warning: x\nerror: unable to stat\n" }),
    },
    { name: "a hint without a warning", run: capCut("## main\0", { stderr: "hint: try this\n" }) },
    { name: "an exit status git chose itself", run: capCut("## main\0", { exitCode: 128 }) },
    {
      name: "a refusal",
      run: capCut("## main\0", { refusal: "config-override" as GitRefusalClass }),
    },
  ])("keeps $name a failure", async ({ run }) => {
    const result = await statusFor(run);

    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({ available: false, state: "unavailable" });
  });

  it("reads a status larger than the cap from a real repository as bounded and truncated", async () => {
    await runRealGit(["init", "--quiet", "--initial-branch=trunk"]);
    for (let dir = 0; dir < 6; dir += 1) {
      const folder = join(root, "node_modules", `pkg-${String(dir)}`);
      await mkdir(folder, { recursive: true });
      for (let file = 0; file < 40; file += 1) {
        await writeFile(join(folder, `file-with-a-long-name-${String(file)}.js`), "x", "utf8");
      }
    }
    const base = deps(defaultGitProcessRunner);
    const activity = captureActivityLog();

    const result = await handleGitStatus(
      ctx(`/api/git/status?root=${encodeURIComponent(root)}`, "corr-status-real-01"),
      {
        ...base,
        gitRouteOptions: {
          ...base.gitRouteOptions,
          runner: defaultGitProcessRunner,
          maxStatusBytes: 2048,
          maxChanges: 500,
          activityLog: activity.sink,
        },
      },
    );

    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({
      available: true,
      state: "available",
      branch: "trunk",
      truncated: true,
    });
    const changes = (result.body as { readonly changes: readonly { readonly path: string }[] })
      .changes;
    expect(changes.length).toBeGreaterThan(0);
    expect(changes.every((change) => change.path.startsWith("node_modules/pkg-"))).toBe(true);
    expect(changes.every((change) => change.path.endsWith(".js"))).toBe(true);
    expect(activity.withOp("git.process.failed")).toHaveLength(0);
    expect(activity.withOp("git.status.bounded")).toHaveLength(1);
  });
});

describe("GET /api/git/branches", () => {
  it("returns local branches with current marker and head refs", async () => {
    const runner = vi
      .fn<GitProcessRunner>()
      .mockResolvedValueOnce(ok(`${root}\n`))
      .mockResolvedValueOnce(ok("main\0aaa111\0*\0release\0bbb222\0\0"));

    const result = await handleGitBranches(
      ctx(`/api/git/branches?root=${encodeURIComponent(root)}`),
      deps(runner),
    );

    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({
      schemaVersion: "1",
      root,
      available: true,
      state: "available",
      branches: [
        { name: "main", headRefHash: "aaa111", current: true },
        { name: "release", headRefHash: "bbb222", current: false },
      ],
      truncated: false,
    });
    expect(runner.mock.calls[1]?.[0]).toEqual(
      expect.arrayContaining(["for-each-ref", "refs/heads"]),
    );
  });

  async function branchesBody(
    ...replies: readonly Awaited<ReturnType<GitProcessRunner>>[]
  ): Promise<{
    readonly body: unknown;
    readonly runner: ReturnType<typeof vi.fn<GitProcessRunner>>;
  }> {
    const runner = vi.fn<GitProcessRunner>().mockResolvedValueOnce(ok(`${root}\n`));
    for (const reply of replies) runner.mockResolvedValueOnce(reply);
    const result = await handleGitBranches(
      ctx(`/api/git/branches?root=${encodeURIComponent(root)}`),
      deps(runner),
    );
    return { body: result.body, runner };
  }
  const exit1 = { ...ok(""), exitCode: 1 };

  it("names the unborn branch of a repository with no commit, apart from the branch list", async () => {
    const { body, runner } = await branchesBody(ok(""), exit1, ok("refs/heads/main\n"));
    expect(body).toMatchObject({ available: true, branches: [], unbornBranch: "main" });
    expect(runner.mock.calls[2]?.[0]).toEqual(
      expect.arrayContaining(["rev-parse", "--verify", "--quiet", "HEAD"]),
    );
    expect(runner.mock.calls[3]?.[0]).toEqual(expect.arrayContaining(["symbolic-ref", "HEAD"]));
  });

  it("reports no unborn branch when HEAD resolves, as with a truncated list", async () => {
    const { body } = await branchesBody(
      { ...ok("other\0aaa111\0\0"), truncated: true },
      ok("a1\n"),
    );
    expect(body).not.toHaveProperty("unbornBranch");
  });

  it("reports no unborn branch when HEAD is symbolic on something other than a local branch", async () => {
    const { body } = await branchesBody(ok(""), exit1, ok("refs/remotes/origin/main\n"));
    expect(body).not.toHaveProperty("unbornBranch");
  });

  it.each([
    ["HEAD check", []],
    ["branch name read", [exit1]],
  ])("answers a timeout, not an empty branch list, when the %s is cut", async (_step, before) => {
    const cut = { ...ok(""), exitCode: null, timedOut: true };
    const { body } = await branchesBody(ok(""), ...before, cut);
    expect(body).toMatchObject({ available: false, reason: "timeout", branches: [] });
  });

  it("reports no unborn branch for a detached HEAD", async () => {
    const { body } = await branchesBody(ok(""), exit1, exit1);
    expect(body).not.toHaveProperty("unbornBranch");
  });
});

// The one translation from a selected-root prefix to git arguments. Both branches matter: an empty
// prefix (the selected root IS the repository root) must add nothing, and a non-empty one must
// arrive as a LITERAL path after `--`, so a directory whose name begins with `-` or looks like a
// pathspec magic signature can never be re-read by git as an option or as magic.
describe("selectedRootPathspecArgs", () => {
  it("adds nothing when the selected root is the repository root", (): void => {
    expect(selectedRootPathspecArgs("")).toEqual([]);
    // `.` is git's other spelling of "no prefix"; it must not become a pathspec of its own.
    expect(selectedRootPathspecArgs(".")).toEqual([]);
  });

  it("confines an ordinary subfolder behind the pathspec separator", (): void => {
    expect(selectedRootPathspecArgs("packages/app")).toEqual(["--", ":(literal)packages/app"]);
  });

  it("keeps option-shaped and magic-shaped directory names literal", (): void => {
    expect(selectedRootPathspecArgs("-upload-pack=evil")).toEqual([
      "--",
      ":(literal)-upload-pack=evil",
    ]);
    expect(selectedRootPathspecArgs(":(icase)secrets")).toEqual([
      "--",
      ":(literal):(icase)secrets",
    ]);
  });
});

describe("GET /api/git/diff", () => {
  it("normalizes separators only on Windows Git paths", (): void => {
    expect(platformGitPath("src\\new.ts", "win32")).toBe("src/new.ts");
    expect(platformGitPath("literal\\name.ts", "darwin")).toBe("literal\\name.ts");
    expect(platformGitPath("literal\\name.ts", "linux")).toBe("literal\\name.ts");
  });

  it("reads a bounded snapshot through repeated short descriptor reads", async (): Promise<void> => {
    const source = Buffer.from("complete", "utf8");
    let calls = 0;
    const descriptor = {
      read: (
        buffer: Buffer,
        offset: number,
        length: number,
        position: number,
      ): Promise<{ readonly bytesRead: number }> => {
        calls += 1;
        const bytesRead = Math.min(2, length, source.length - position);
        if (bytesRead > 0) source.copy(buffer, offset, position, position + bytesRead);
        return Promise.resolve({ bytesRead });
      },
    };

    const snapshot = await readBoundedSnapshotBytes(descriptor, source.length);

    expect(snapshot.toString("utf8")).toBe("complete");
    expect(calls).toBeGreaterThan(1);
  });

  it("classifies only path-race failures as stale snapshots", (): void => {
    const disappeared = Object.assign(new Error("gone"), { code: "ENOENT" });
    expect((): never => rethrowSnapshotPathError(disappeared)).toThrow(
      expect.objectContaining({ code: "STALE_PATH", status: 409 }),
    );

    const denied = Object.assign(new Error("private permission detail"), { code: "EACCES" });
    expect((): never => rethrowSnapshotPathError(denied)).toThrow(denied);

    const cyclic = Object.assign(new Error("stable link cycle"), { code: "ELOOP" });
    expect((): never => rethrowSnapshotPathError(cyclic)).toThrow(cyclic);
    expect((): never => rethrowSnapshotRaceError(cyclic)).toThrow(
      expect.objectContaining({ code: "STALE_PATH", status: 409 }),
    );
  });

  it("rejects path traversal before invoking Git diff", async () => {
    const runner = vi.fn<GitProcessRunner>();

    const result = await handleGitDiff(
      ctx(`/api/git/diff?root=${encodeURIComponent(root)}&path=..%2Fsecret`),
      deps(runner),
    );

    expect(result.status).toBe(400);
    expect(result.body).toMatchObject({ error: { code: "BAD_PATH" } });
    expect(runner).not.toHaveBeenCalled();
  });

  it.each(["response close", "request abort", "parent abort"] as const)(
    "cancels both running diff reads on %s",
    async (source): Promise<void> => {
      const bothStarted = deferred<undefined>();
      const release = deferred<undefined>();
      const signals: (AbortSignal | undefined)[] = [];
      const upstream = new AbortController();
      const runner = vi
        .fn<GitProcessRunner>()
        .mockResolvedValueOnce(ok(`${root}\n`))
        .mockImplementation((_args, { abortSignal }) => {
          const stopped = deferred<Awaited<ReturnType<GitProcessRunner>>>();
          abortSignal?.addEventListener(
            "abort",
            () => {
              stopped.resolve({ ...fail(""), aborted: true, truncated: true });
            },
            { once: true },
          );
          signals.push(abortSignal);
          if (signals.length === 2) bothStarted.resolve(undefined);
          return Promise.race([stopped.promise, release.promise.then(() => ok(""))]);
        });
      const correlationId = "corr-diff-disconnect-01";
      const request = ctx(
        "/api/git/diff?root=" + encodeURIComponent(root) + "&path=src%2Fapp.ts",
        correlationId,
      );
      const activity = captureActivityLog();
      const pending = handleGitDiff(request, deps(runner), {
        runner,
        abortSignal: upstream.signal,
        activityLog: activity.sink,
      });
      try {
        await bothStarted.promise;
        expect(runner.mock.calls.slice(1).map(([args]) => args.includes("--cached"))).toEqual([
          true,
          false,
        ]);

        if (source === "response close") request.res.emit("close");
        else if (source === "request abort") request.req.emit("aborted");
        else upstream.abort();

        expect(signals.map((signal) => signal?.aborted)).toEqual([true, true]);
        expect(runner.mock.calls[0]?.[1].abortSignal).toBe(signals[0]);
        await expect(pending).resolves.toMatchObject({
          status: 499,
          body: { error: { code: "GIT_DIFF_CANCELLED", correlationId } },
        });
        expect(activity.withOp("git.process.failed")).toMatchObject([
          { correlationId, level: "info", extra: { aborted: true, failureKind: "git-cancelled" } },
          { correlationId, level: "info", extra: { aborted: true, failureKind: "git-cancelled" } },
        ]);
        expect(request.req.listenerCount("aborted")).toBe(0);
        expect(request.res.listenerCount("close")).toBe(0);
      } finally {
        release.resolve(undefined);
        await pending;
      }
    },
  );

  it("uses fixed no-external-diff Git args and returns bounded diff text", async () => {
    const runner = vi
      .fn<GitProcessRunner>()
      .mockResolvedValueOnce(ok(`${root}\n`))
      .mockResolvedValueOnce(ok("diff --git a/src/app.ts b/src/app.ts\n-secret\n+redacted\n"));

    const result = await handleGitDiff(
      ctx(`/api/git/diff?root=${encodeURIComponent(root)}&path=src%2Fapp.ts&scope=worktree`),
      deps(runner),
    );

    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({
      state: "available",
      available: true,
      path: "src/app.ts",
      scope: "worktree",
      truncated: false,
    });
    const diffArgs = runner.mock.calls[1]?.[0] ?? [];
    expect(diffArgs).toEqual(
      expect.arrayContaining(["diff", "--no-ext-diff", "--no-textconv", "--no-color", "--"]),
    );
    expect(diffArgs).not.toContain("--ext-diff");
    expect(diffArgs).not.toContain("--textconv");
  });

  it("literalizes selected diff paths so Git pathspec magic cannot expand", async () => {
    const runner = vi
      .fn<GitProcessRunner>()
      .mockResolvedValueOnce(ok(`${root}\n`))
      .mockResolvedValueOnce(ok("diff --git a/:(top)* b/:(top)*\n+literal\n"));

    const result = await handleGitDiff(
      ctx(
        `/api/git/diff?root=${encodeURIComponent(root)}&path=${encodeURIComponent(
          ":(top)*",
        )}&scope=worktree`,
      ),
      deps(runner),
    );

    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({ path: ":(top)*", scope: "worktree" });
    const diffArgs = runner.mock.calls[1]?.[0] ?? [];
    expect(diffArgs.slice(-2)).toEqual(["--", ":(literal):(top)*"]);
  });

  it("returns staged diffs with cached Git args and no path when only a nested root is selected", async () => {
    const selectedRoot = join(root, "workspace");
    await mkdir(selectedRoot);
    store.createProject(selectedRoot, "nested fixture");
    const runner = vi
      .fn<GitProcessRunner>()
      .mockResolvedValueOnce(ok(`${selectedRoot}\n`))
      .mockResolvedValueOnce(
        ok("diff --git a/f b/f\n--- /dev/null\n+++ b/f\n@@ -0,0 +1 @@\n+staged\n"),
      );

    const result = await handleGitDiff(
      ctx(`/api/git/diff?root=${encodeURIComponent(selectedRoot)}&scope=staged`),
      deps(runner),
    );

    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({
      state: "available",
      scope: "staged",
      path: undefined,
      diff: "diff --git a/f b/f\n--- /dev/null\n+++ b/f\n@@ -0,0 +1 @@\n+staged\n",
    });
    expect(runner.mock.calls[1]?.[0]).toEqual(expect.arrayContaining(["--cached"]));
  });

  it("returns unavailable diff envelopes for non-repositories and unsafe diff failures", async () => {
    const nonRepoRunner = vi
      .fn<GitProcessRunner>()
      .mockResolvedValueOnce(fail("fatal: not a git repository"));

    const nonRepoResult = await handleGitDiff(
      ctx(`/api/git/diff?root=${encodeURIComponent(root)}&scope=worktree`),
      deps(nonRepoRunner),
    );

    expect(nonRepoResult.status).toBe(200);
    expect(nonRepoResult.body).toMatchObject({
      state: "unavailable",
      available: false,
      reason: "not-a-repository",
      diff: "",
    });

    const unsafeRunner = vi
      .fn<GitProcessRunner>()
      .mockResolvedValueOnce(ok(`${root}\n`))
      .mockResolvedValueOnce(fail("fatal: detected dubious ownership in repository"));

    const unsafeResult = await handleGitDiff(
      ctx(`/api/git/diff?root=${encodeURIComponent(root)}&scope=worktree`),
      deps(unsafeRunner),
    );

    expect(unsafeResult.status).toBe(200);
    expect(unsafeResult.body).toMatchObject({
      state: "unsafe",
      available: false,
      reason: "unsafe-repository",
      diff: "",
    });

    const missingRunner = vi
      .fn<GitProcessRunner>()
      .mockResolvedValueOnce(ok(`${root}\n`))
      .mockResolvedValueOnce(fail("git executable unavailable", 127));

    const missingResult = await handleGitDiff(
      ctx(`/api/git/diff?root=${encodeURIComponent(root)}&scope=staged`),
      deps(missingRunner),
    );

    expect(missingResult.status).toBe(200);
    expect(missingResult.body).toMatchObject({
      state: "unavailable",
      available: false,
      reason: "git-missing",
      diff: "",
    });
  });

  it("rejects invalid diff scopes and converts ordinary diff failures to error envelopes", async () => {
    const invalidScope = await handleGitDiff(
      ctx(`/api/git/diff?root=${encodeURIComponent(root)}&scope=remote`),
      deps(vi.fn<GitProcessRunner>()),
    );

    expect(invalidScope.status).toBe(400);
    expect(invalidScope.body).toMatchObject({ error: { code: "BAD_REQUEST" } });

    const runner = vi
      .fn<GitProcessRunner>()
      .mockResolvedValueOnce(ok(`${root}\n`))
      .mockResolvedValueOnce(fail("fatal: ambiguous argument"));

    const result = await handleGitDiff(
      ctx(`/api/git/diff?root=${encodeURIComponent(root)}&scope=worktree`),
      deps(runner),
    );

    expect(result.status).toBe(500);
    expect(result.body).toMatchObject({ error: { code: "GIT_DIFF_FAILED" } });
  });

  it("caps combined all-scope diff output", async () => {
    const runner = vi
      .fn<GitProcessRunner>()
      .mockResolvedValueOnce(ok(`${root}\n`))
      .mockResolvedValueOnce(ok("staged-output"))
      .mockResolvedValueOnce(ok("worktree-output"));

    const result = await handleGitDiff(
      ctx(`/api/git/diff?root=${encodeURIComponent(root)}&scope=all`),
      deps(runner, (value) => value),
      { maxDiffBytes: 12, runner, maxStatusBytes: 4096, maxChanges: 10 },
    );

    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({ truncated: true, diff: "staged-outpu" });
  });

  it("returns a tracked diff cut at the byte cap as truncated instead of failing (#4113)", async (): Promise<void> => {
    // The real runner kills git once the output reaches the cap, so the result carries a signal
    // and a non-zero exit. That cut is the intended bounded view, not a failed diff.
    await runRealGit(["init", "--quiet"]);
    await runRealGit(["config", "user.name", "Keiko Lab"]);
    await runRealGit(["config", "user.email", "lab@keiko.invalid"]);
    await runRealGit(["config", "commit.gpgsign", "false"]);
    const rows = (field: string): string =>
      Array.from(
        { length: 16_000 },
        (_, index) => `  { id: ${String(index)}, ${field}: ${String(index)} },`,
      ).join("\n");
    await writeFile(
      join(root, "stations.ts"),
      `export const stations = [\n${rows("elevationM")}\n];\n`,
      "utf8",
    );
    await runRealGit(["add", "stations.ts"]);
    await runRealGit(["commit", "--quiet", "-m", "baseline"]);
    await writeFile(
      join(root, "stations.ts"),
      `export const stations = [\n${rows("elevationMeters")}\n];\n`,
      "utf8",
    );
    const activity = captureActivityLog();
    // The production redactor: the cut prefix must stay readable, not be masked whole (#4114).
    const routeDeps = deps(defaultGitProcessRunner);

    const raw = await handleGitDiff(
      ctx(`/api/git/diff?root=${encodeURIComponent(root)}&scope=worktree`, "corr-diff-view-01"),
      routeDeps,
      {
        runner: defaultGitProcessRunner,
        maxDiffBytes: 4_096,
        maxStatusBytes: 4_096,
        maxChanges: 10,
        activityLog: activity.sink,
      },
    );
    expect(raw.status).toBe(200);
    expect(raw.body).toMatchObject({
      available: true,
      truncated: true,
      lineTotals: { addedLines: 16_000, removedLines: 16_000 },
    });
    const diff = (raw.body as { readonly diff: string }).diff;
    expect(diff).toContain("diff --git a/stations.ts");
    // A whole-file rewrite lists every removal first, so the bounded prefix shows removals only.
    expect(diff).toContain("-  { id: 0, elevationM: 0 },\n");
    expect(diff).toMatch(/^@@ -1,\d+ \+1,1 @@$/mu);
    expect(diff).not.toContain("[REDACTED]");
    expect(diff.endsWith("\n")).toBe(true);
    expect(() => parseUnifiedDiff(diff)).not.toThrow();
    // The cap is the declared outcome of this read, so the observer records no failed git run.
    expect(activity.withOp("git.process.failed")).toHaveLength(0);
    const lines = activity.withOp("git.diff.view-bounded");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      correlationId: "corr-diff-view-01",
      extra: {
        truncated: true,
        maxBytes: 4_096,
        totalsAvailable: true,
        shownBytes: Buffer.byteLength(diff, "utf8"),
        credentialFloorFileCount: 1,
      },
    });
    const persisted = expectActivityLogProof(
      "git.diff.view-bounded.emitted-line",
      formatActivityLogProofLine(lines[0] ?? {}),
    );
    expect(persisted).toMatchObject({ truncated: true, credentialFloorFileCount: 1 });

    const structured = await handleGitStructuredDiff(
      ctx(`/api/git/diff/structured?root=${encodeURIComponent(root)}&scope=unstaged`),
      routeDeps,
    );
    expect(structured.status).toBe(200);
    expect(structured.body).toMatchObject({ truncated: true });
  });

  // Without a side to compare with, Git shows a file in conflict in its three-column form, which
  // the reader of the Git window dropped: the window said the file had no change to show.
  it("shows both sides of a file in conflict, and leaves the other files as they were", async () => {
    const commit = async (args: readonly string[]): Promise<void> => {
      await runRealGit([
        "-c",
        "user.name=Keiko Test",
        "-c",
        "user.email=keiko@example.test",
        "-c",
        "commit.gpgsign=false",
        ...args,
      ]);
    };
    await runRealGit(["init", "--quiet", "--initial-branch=main"]);
    await runRealGit(["config", "core.autocrlf", "false"]);
    await writeFile(join(root, "price.txt"), "base\n", "utf8");
    await writeFile(join(root, "other.txt"), "one\n", "utf8");
    await runRealGit(["add", "."]);
    await commit(["commit", "--quiet", "-m", "base"]);
    await runRealGit(["checkout", "--quiet", "-b", "theirs"]);
    await writeFile(join(root, "price.txt"), "from them\n", "utf8");
    await commit(["commit", "--quiet", "-a", "-m", "theirs"]);
    await runRealGit(["checkout", "--quiet", "main"]);
    await writeFile(join(root, "price.txt"), "from me\n", "utf8");
    await commit(["commit", "--quiet", "-a", "-m", "ours"]);
    await expect(commit(["merge", "--quiet", "theirs"])).rejects.toBeDefined();
    await writeFile(join(root, "other.txt"), "two\n", "utf8");
    const routeDeps = deps(defaultGitProcessRunner);
    const read = async (query: string): Promise<string> => {
      const result = await handleGitStructuredDiff(
        ctx(`/api/git/diff/structured?root=${encodeURIComponent(root)}&${query}`),
        routeDeps,
      );
      expect(result.status).toBe(200);
      return JSON.stringify(result.body);
    };

    const conflict = await read("scope=unstaged&path=price.txt");
    for (const part of ["<<<<<<< ", "from me", "=======", "from them", ">>>>>>> "])
      expect(conflict).toContain(part);
    const all = await read("scope=unstaged");
    expect(all).toContain("from them");
    expect(all).toContain("two");
    expect(all).toContain('"truncated":false,"totalFiles":2');

    // A capped view that starts with Git's note about the conflict is still a bounded diff.
    const capped = await handleGitDiff(
      ctx(`/api/git/diff?root=${encodeURIComponent(root)}&scope=worktree`),
      routeDeps,
      {
        runner: async (args, options) => {
          const result = await defaultGitProcessRunner(args, options);
          return args.includes("--ours")
            ? {
                ...result,
                exitCode: null,
                signal: "SIGTERM",
                truncated: true,
                stdout: `* Unmerged path price.txt\n${result.stdout}`,
              }
            : result;
        },
        maxDiffBytes: 4_096,
        maxStatusBytes: 4_096,
        maxChanges: 10,
      },
    );
    expect(capped).toMatchObject({ status: 200, body: { truncated: true } });

    await runRealGit(["add", "other.txt"]);
    const staged = await read("scope=staged");
    expect(staged).toContain("two");
    expect(staged).toContain('"truncated":false,"totalFiles":1');
  });

  const cutPrefix = "diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1,4 +1,4 @@\n-old\n";
  const cutRun = (
    overrides: Partial<Awaited<ReturnType<GitProcessRunner>>>,
  ): Awaited<ReturnType<GitProcessRunner>> => ({
    exitCode: null,
    signal: "SIGTERM",
    stdout: cutPrefix,
    stderr: "",
    truncated: true,
    ...overrides,
  });

  it("correlates a bounded diff timeout with the process failure and one route diagnostic", async () => {
    const activity = captureActivityLog();
    const diagnostics: ServerDiagnosticRecord[] = [];
    const runner = vi
      .fn<GitProcessRunner>()
      .mockResolvedValueOnce(ok(`${root}\n`))
      .mockResolvedValue(cutRun({ timedOut: true, stderr: "private/repository" }));
    const base = deps(runner);
    const result = await handleGitDiff(
      ctx(`/api/git/diff?root=${encodeURIComponent(root)}&scope=all`, "diff-timeout"),
      {
        ...base,
        gitRouteOptions: { ...base.gitRouteOptions, activityLog: activity.sink },
        diagnostics: { record: (record): void => void diagnostics.push(record) },
      },
    );

    expect(result).toMatchObject({
      status: 504,
      body: { error: { code: "GIT_READ_TIMEOUT", correlationId: "diff-timeout" } },
    });
    expect(activity.withOp("git.process.failed")).toHaveLength(2);
    expect(diagnostics).toMatchObject([
      {
        correlationId: "diff-timeout",
        operation: "GET /api/git/diff",
        source: "git-routes",
        code: "ETIMEDOUT",
        message: "The bounded diff read was unavailable.",
      },
    ]);
    expect(JSON.stringify(diagnostics)).not.toContain("private/repository");
    expect(JSON.stringify(diagnostics)).not.toContain(root);
  });

  // Keep the mock inside this route fixture's 64-byte cap. A *second* cut that
  // removes its only hunk can legitimately mask the entire file during redaction.
  const statisticsCut = cutRun({ stdout: cutPrefix.replaceAll("a.ts", "f") });

  it.each([
    ["binary", "-\t-\tf\0"],
    ["mismatched path", "6000\t6000\tb.ts\0"],
    ["incomplete stats", "6000\t6000\tf"],
  ])("keeps a clipped patch without claiming totals for %s", async (_reason, output) => {
    const runner = vi
      .fn<GitProcessRunner>()
      .mockResolvedValueOnce(ok(`${root}\n`))
      .mockResolvedValueOnce(statisticsCut)
      .mockResolvedValueOnce(ok(output));
    const response = await handleGitDiff(
      ctx(`/api/git/diff?root=${encodeURIComponent(root)}&scope=worktree`),
      deps(runner),
    );
    expect(response.body).toMatchObject({ available: true, truncated: true });
    expect(response.body).not.toHaveProperty("lineTotals");
  });

  it("counts a cut diff independently of the reconciled hunk", async () => {
    const runner = vi
      .fn<GitProcessRunner>()
      .mockResolvedValueOnce(ok(root + "\n"))
      .mockResolvedValueOnce(statisticsCut)
      .mockResolvedValueOnce(ok("6000\t6000\tf\0"));
    const response = await handleGitDiff(
      ctx(`/api/git/diff?root=${encodeURIComponent(root)}&scope=worktree`),
      deps(runner),
    );
    expect(response.body).toMatchObject({
      truncated: true,
      lineTotals: { addedLines: 6000, removedLines: 6000 },
    });
    expect(runner.mock.calls[2]?.[0]).toContain("--numstat");
  });

  // Git's own notices are not error output. On Windows nearly every diff of a file with LF line
  // endings carried the line-ending warning, and a large one was read as a failed diff.
  it("keeps a cut diff a bounded view when git only printed warnings", async () => {
    const runner = vi
      .fn<GitProcessRunner>()
      .mockResolvedValueOnce(ok(`${root}\n`))
      .mockResolvedValueOnce(
        cutRun({
          stderr:
            "warning: in the working copy of 'a.ts', LF will be replaced by CRLF the next time Git touches it\n",
        }),
      )
      .mockResolvedValueOnce(ok(""));

    const response = await handleGitDiff(
      ctx(`/api/git/diff?root=${encodeURIComponent(root)}&scope=worktree`),
      deps(runner),
    );

    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ available: true, truncated: true });
  });

  it.each([
    { name: "a timeout", result: cutRun({ timedOut: true }) },
    { name: "an abort", result: cutRun({ aborted: true }) },
    { name: "a refusal", result: cutRun({ refusal: "diff-enabling-flag" }) },
    { name: "git error output", result: cutRun({ stderr: "fatal: unable to read blob" }) },
    {
      name: "git error output after a warning",
      result: cutRun({ stderr: "warning: LF will be replaced\nfatal: unable to read blob\n" }),
    },
    { name: "a genuine non-zero git exit", result: cutRun({ exitCode: 128, signal: null }) },
  ])(
    "keeps a truncated diff that ended with $name a failure (#4113)",
    async ({ result }): Promise<void> => {
      const runner = vi
        .fn<GitProcessRunner>()
        .mockResolvedValueOnce(ok(`${root}\n`))
        .mockResolvedValueOnce(result);

      const response = await handleGitDiff(
        ctx(`/api/git/diff?root=${encodeURIComponent(root)}&scope=worktree`),
        deps(runner),
      );

      expect(response.status).not.toBe(200);
      if (result.timedOut)
        expect(response).toMatchObject({
          status: 504,
          body: { error: { code: "GIT_READ_TIMEOUT" } },
        });
    },
  );

  it("keeps token shapes and configured secrets masked in a floored diff view (#4114)", async (): Promise<void> => {
    const token = "ghp_" + "abcdefghijklmnopqrstuvwxyz0123456789";
    const runner = vi
      .fn<GitProcessRunner>()
      .mockResolvedValueOnce(ok(`${root}\n`))
      .mockResolvedValueOnce(
        ok(
          [
            "diff --git a/config.ts b/config.ts",
            "index 1111111..2222222 100644",
            "--- a/config.ts",
            "+++ b/config.ts",
            "@@ -1,2 +1,2 @@",
            `-  { token: "${token}" },`,
            '+  { token: "none" },',
            "   { id: 1 },",
            "",
          ].join("\n"),
        ),
      );
    const activity = captureActivityLog();

    const result = await handleGitDiff(
      ctx(`/api/git/diff?root=${encodeURIComponent(root)}&scope=worktree`),
      deps(runner),
      {
        runner,
        maxDiffBytes: 4_096,
        maxStatusBytes: 4_096,
        maxChanges: 10,
        activityLog: activity.sink,
      },
    );

    expect(result.status).toBe(200);
    const diff = (result.body as { readonly diff: string }).diff;
    expect(diff).not.toContain(token);
    expect(diff).toContain('+  { token: "none" },\n');
    expect(diff).toContain("   { id: 1 },\n");
    expect(activity.withOp("git.diff.view-bounded")[0]).toMatchObject({
      extra: { truncated: false, credentialFloorFileCount: 1 },
    });
  });
});

describe("GET /api/git/diff/structured", () => {
  it.each(["raw", "structured"])(
    "renders an untracked LF file beside a Git warning (%s)",
    async (view) => {
      await runRealGit(["init", "--quiet"]);
      await writeFile(join(root, "notes.txt"), "added\n", "utf8");
      const runner: GitProcessRunner = async (args, options) => {
        if (!args.includes("--no-index")) return defaultGitProcessRunner(args, options);
        const result = await defaultGitProcessRunner(
          ["-c", "core.autocrlf=true", ...args],
          options,
        );
        // The conversion notice itself is no longer asked for; any other warning must do no harm.
        expect(result).toMatchObject({ exitCode: 1, stderr: "" });
        return { ...result, stderr: "warning: could not open directory 'x/'\n" };
      };
      const path = `root=${encodeURIComponent(root)}&path=notes.txt`;
      if (view === "structured") {
        const response = await handleGitStructuredDiff(
          ctx(`/api/git/diff/structured?${path}&scope=unstaged`),
          deps(runner),
        );
        expect(response.status).toBe(200);
        expect(response.body).toMatchObject({ files: [{ status: "added", addedLines: 1 }] });
      } else {
        const response = await handleGitDiff(ctx(`/api/git/diff?${path}&scope=all`), deps(runner), {
          runner,
          maxDiffBytes: 4096,
          maxStatusBytes: 4096,
          maxChanges: 10,
        });
        expect(response.status).toBe(200);
        expect(response.body).toHaveProperty("diff", expect.stringContaining("+added"));
      }
    },
  );

  it.each([
    { stderr: "warning: conversion\nfatal: missing" },
    { exitCode: 128, truncated: true },
    { aborted: true },
    { timedOut: true },
    { stdout: "malformed" },
  ])("rejects unsuccessful no-index output with %o", async (failure) => {
    await writeFile(join(root, "notes.txt"), "added\n", "utf8");
    const runner = vi
      .fn<GitProcessRunner>()
      .mockResolvedValueOnce(ok(`${root}\n`))
      .mockResolvedValueOnce(ok(""))
      .mockResolvedValueOnce(ok("notes.txt\0"))
      .mockResolvedValueOnce({
        ...ok("diff --git a/notes.txt b/notes.txt\n"),
        exitCode: 1,
        ...failure,
      });
    const result = await handleGitDiff(
      ctx(`/api/git/diff?root=${encodeURIComponent(root)}&scope=worktree&path=notes.txt`),
      deps(runner),
    );
    expect(runner.mock.calls.at(-1)?.[0]).toContain("--no-index");
    expect(result.status).toBe("timedOut" in failure ? 504 : 500);
  });

  describe.each(["raw", "structured"])("the %s view after a failed diff", (view) => {
    it.each([
      { timedOut: true },
      { aborted: true },
      { stderr: "warning: conversion\nfatal: missing" },
    ])("rejects unsuccessful untracked discovery with %o", async (failure) => {
      for (const names of ["", "notes.txt\0"]) {
        const runner = vi
          .fn<GitProcessRunner>()
          .mockResolvedValueOnce(ok(`${root}\n`))
          .mockResolvedValueOnce(ok(""))
          .mockResolvedValueOnce({ ...ok(names), ...failure });
        const path = "root=" + encodeURIComponent(root) + "&path=notes.txt";
        const result =
          view === "raw"
            ? await handleGitDiff(ctx("/api/git/diff?" + path + "&scope=worktree"), deps(runner))
            : await handleGitStructuredDiff(
                ctx("/api/git/diff/structured?" + path + "&scope=unstaged"),
                deps(runner),
              );
        expect(runner.mock.calls.at(-1)?.[0]).toContain("ls-files");
        expect(result.status).toBe("timedOut" in failure ? 504 : 500);
      }
    });

    it.each([
      { timedOut: true },
      { aborted: true },
      { stderr: "warning: conversion\nfatal: missing" },
    ])("rejects a zero-exit partial answer with %o", async (failure) => {
      await writeFile(join(root, "notes.txt"), "added\n", "utf8");
      for (const tracked of [true, false]) {
        const runner = vi.fn<GitProcessRunner>().mockResolvedValueOnce(ok(`${root}\n`));
        if (!tracked) runner.mockResolvedValueOnce(ok("")).mockResolvedValueOnce(ok("notes.txt\0"));
        runner.mockResolvedValueOnce({
          ...ok("diff --git a/notes.txt b/notes.txt\n"),
          truncated: true,
          ...failure,
        });
        const path = `root=${encodeURIComponent(root)}&path=notes.txt`;
        const result =
          view === "structured"
            ? await handleGitStructuredDiff(
                ctx(`/api/git/diff/structured?${path}&scope=unstaged`),
                deps(runner),
              )
            : await handleGitDiff(ctx(`/api/git/diff?${path}&scope=worktree`), deps(runner));
        expect(runner.mock.calls.at(-1)?.[0].includes("--no-index")).toBe(!tracked);
        expect.soft(result.status).toBe("timedOut" in failure ? 504 : 500);
      }
    });
  });

  it("binds stage selectors only to a complete index to worktree comparison", async () => {
    await runRealGit(["init", "--quiet"]);
    await writeFile(join(root, "notes.txt"), "before\n");
    await runRealGit(["add", "--", "notes.txt"]);
    await writeFile(join(root, "notes.txt"), "stage-preview-sample-value\n");
    const read = async (scope: string): Promise<unknown> => {
      const result = await handleGitStructuredDiff(
        ctx(
          "/api/git/diff/structured?root=" +
            encodeURIComponent(root) +
            "&path=notes.txt&scope=" +
            scope,
        ),
        deps(defaultGitProcessRunner),
      );
      expect(parseGitEditorDiffResponse(result.body)).toMatchObject({ ok: true });
      return result.body;
    };
    expect(JSON.stringify(await read("unstaged"))).toMatch(/"stageId":"[a-f0-9]{64}:1"/u);
    expect(JSON.stringify(await read("staged"))).not.toContain("stageId");
    const masked = await handleGitStructuredDiff(
      ctx(
        "/api/git/diff/structured?root=" +
          encodeURIComponent(root) +
          "&path=notes.txt&scope=unstaged",
      ),
      deps(
        defaultGitProcessRunner,
        buildRedactor({ KEIKO_DEFAULT_API_KEY: "stage-preview-sample-value" }),
      ),
    );
    expect(JSON.stringify(masked.body)).not.toContain("stage-preview-sample-value");
    expect(JSON.stringify(masked.body)).not.toContain("stageId");
  });

  it("renders an untracked text file as a complete added-file diff", async (): Promise<void> => {
    await runRealGit(["init", "--quiet"]);
    await writeFile(join(root, "notes.txt"), "first line\nsecond line\n", "utf8");
    const routeDeps = deps(defaultGitProcessRunner);

    const result = await handleGitStructuredDiff(
      ctx(
        `/api/git/diff/structured?root=${encodeURIComponent(root)}&scope=unstaged&path=notes.txt`,
      ),
      routeDeps,
    );
    expect(result.status).toBe(200);
    expect(parseGitEditorDiffResponse(result.body)).toMatchObject({ ok: true });
    expect(result.body).toMatchObject({
      scope: "unstaged",
      truncated: false,
      files: [
        {
          path: "notes.txt",
          layer: "worktree",
          status: "added",
          binary: false,
          addedLines: 2,
          removedLines: 0,
          truncated: false,
        },
      ],
    });

    const raw = await handleGitDiff(
      ctx(`/api/git/diff?root=${encodeURIComponent(root)}&scope=worktree&path=notes.txt`),
      routeDeps,
      {
        runner: defaultGitProcessRunner,
        maxDiffBytes: 4_096,
        maxStatusBytes: 4_096,
        maxChanges: 10,
      },
    );
    expect(raw.status).toBe(200);
    expect(raw.body).toMatchObject({ truncated: false });
    expect(raw.body).toHaveProperty("diff", expect.stringContaining("+first line"));
  });

  it("classifies an untracked binary file without exposing its body", async (): Promise<void> => {
    await runRealGit(["init", "--quiet"]);
    await writeFile(join(root, "asset.bin"), Uint8Array.from([0, 1, 2, 3]));

    const result = await handleGitStructuredDiff(
      ctx(
        `/api/git/diff/structured?root=${encodeURIComponent(root)}&scope=unstaged&path=asset.bin`,
      ),
      deps(defaultGitProcessRunner),
    );

    expect(result.status).toBe(200);
    expect(parseGitEditorDiffResponse(result.body)).toMatchObject({ ok: true });
    expect(result.body).toMatchObject({
      files: [
        {
          path: "asset.bin",
          status: "added",
          binary: true,
          hunks: [],
          addedLines: 0,
          removedLines: 0,
        },
      ],
    });
    expect(JSON.stringify(result.body)).not.toContain("\\u0000");
  });

  it("keeps an empty untracked file visible as an added file", async (): Promise<void> => {
    await runRealGit(["init", "--quiet"]);
    await writeFile(join(root, "empty.txt"), "", "utf8");

    const result = await handleGitStructuredDiff(
      ctx(
        `/api/git/diff/structured?root=${encodeURIComponent(root)}&scope=unstaged&path=empty.txt`,
      ),
      deps(defaultGitProcessRunner),
    );

    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({
      files: [
        {
          path: "empty.txt",
          status: "added",
          binary: false,
          hunks: [],
          addedLines: 0,
          removedLines: 0,
        },
      ],
    });
  });

  it("fails closed when Git cannot read a confirmed untracked file", async (): Promise<void> => {
    await writeFile(join(root, "notes.txt"), "content\n", "utf8");
    const runner = vi
      .fn<GitProcessRunner>()
      .mockResolvedValueOnce(ok(`${root}\n`))
      .mockResolvedValueOnce(ok(""))
      .mockResolvedValueOnce(ok("notes.txt\0"))
      .mockResolvedValueOnce(fail("fatal: cannot open '/private/secret'", 1));

    const result = await handleGitStructuredDiff(
      ctx(
        `/api/git/diff/structured?root=${encodeURIComponent(root)}&scope=unstaged&path=notes.txt`,
        "cid-untracked-read",
      ),
      deps(runner),
    );

    expect(result).toMatchObject({
      status: 500,
      body: { error: { code: "GIT_DIFF_FAILED", correlationId: "cid-untracked-read" } },
    });
    expect(JSON.stringify(result.body)).not.toContain("private/secret");
  });

  it("fails closed on truncated untracked confirmation without reading the file", async (): Promise<void> => {
    await writeFile(join(root, "notes.txt"), "content\n", "utf8");
    const diagnostics: ServerDiagnosticRecord[] = [];
    const runner = vi
      .fn<GitProcessRunner>()
      .mockResolvedValueOnce(ok(`${root}\n`))
      .mockResolvedValueOnce(ok(""))
      .mockResolvedValueOnce({ ...ok("notes.txt\0"), truncated: true });

    const result = await handleGitDiff(
      ctx(
        `/api/git/diff?root=${encodeURIComponent(root)}&scope=worktree&path=notes.txt`,
        "cid-untracked-enumeration",
      ),
      {
        ...deps(runner),
        diagnostics: { record: (record): void => void diagnostics.push(record) },
      },
    );

    expect(result).toMatchObject({
      status: 500,
      body: {
        error: { code: "GIT_DIFF_FAILED", correlationId: "cid-untracked-enumeration" },
      },
    });
    expect(runner).toHaveBeenCalledTimes(3);
    expect(runner.mock.calls.flatMap(([args]) => args)).not.toContain("--no-index");
    expect(diagnostics).toContainEqual(
      expect.objectContaining({
        correlationId: "cid-untracked-enumeration",
        operation: "GET /api/git/diff",
        message: "The bounded diff read was unavailable.",
      }),
    );
  });

  it("bounds the real untracked producer and refuses an incomplete source preview", async (): Promise<void> => {
    await runRealGit(["init", "--quiet"]);
    await writeFile(join(root, "large.txt"), "large line\n".repeat(200), "utf8");
    const outputs: string[] = [];
    const runner: GitProcessRunner = async (args, options) => {
      const output = await defaultGitProcessRunner(args, options);
      if (args.includes("--no-index")) {
        expect(options.maxBytes).toBe(96);
        expect(output.truncated).toBe(true);
        outputs.push(output.stdout);
      }
      return output;
    };

    const result = await handleGitDiff(
      ctx(`/api/git/diff?root=${encodeURIComponent(root)}&scope=worktree&path=large.txt`),
      deps(runner),
      {
        runner,
        maxDiffBytes: 96,
        maxStatusBytes: 4_096,
        maxChanges: 10,
      },
    );

    expect(result.status).toBe(200);
    // Relocate the bounded prefix pin to its real producer. Useful incomplete preview and
    // Workbench truncation presentation remain deferred to #4051; source refusal stays strict.
    expect(outputs).toEqual([expect.stringMatching(/^diff --git /u)]);
    expect(Buffer.byteLength(outputs[0] ?? "", "utf8")).toBe(96);
    const projected: unknown = buildRedactor({})(outputs[0] ?? "");
    expect(projected).toEqual(expect.stringMatching(/^\[REDACTED\]\s*$/u));
    if (typeof projected !== "string") throw new TypeError("Expected projected diff text");
    expect(Buffer.byteLength(projected, "utf8")).toBeLessThanOrEqual(96);
    expect(result.body).toMatchObject({
      available: true,
      truncated: true,
      scope: "worktree",
      path: "large.txt",
      maxBytes: 96,
      diff: projected,
    });
  });

  it("shows a large change whose line endings Git would convert", async () => {
    await runRealGit(["init", "--quiet"]);
    await runRealGit(["config", "core.autocrlf", "true"]);
    const names = Array.from({ length: 60 }, (_, index) => `file-${String(index)}.txt`);
    for (const name of names) await writeFile(join(root, name), "before\n", "utf8");
    await runRealGit(["-c", "core.safecrlf=false", "add", "--all"]);
    for (const name of names) await writeFile(join(root, name), "after\n", "utf8");

    const result = await handleGitDiff(
      ctx(`/api/git/diff?root=${encodeURIComponent(root)}&scope=worktree`),
      deps(defaultGitProcessRunner, (value) => value),
      {
        runner: defaultGitProcessRunner,
        maxDiffBytes: 4_096,
        maxStatusBytes: 4_096,
        maxChanges: 100,
      },
    );

    expect(result).toMatchObject({ status: 200, body: { available: true, truncated: true } });
    expect(result.body).toHaveProperty("diff", expect.stringMatching(/^diff --git /u));
  });

  it("rejects a symlink swap after Git confirms the untracked path", async (): Promise<void> => {
    const directory = join(root, "inside");
    const outside = await mkdtemp(join(tmpdir(), "keiko-git-outside-"));
    await mkdir(directory);
    await writeFile(join(directory, "notes.txt"), "inside\n", "utf8");
    await writeFile(join(outside, "notes.txt"), "outside-secret\n", "utf8");
    let noteEnumerationStarted: (() => void) | undefined;
    let releaseEnumeration: (() => void) | undefined;
    const enumerationStarted = new Promise<void>((resolveStarted): void => {
      noteEnumerationStarted = resolveStarted;
    });
    const enumerationRelease = new Promise<void>((resolveRelease): void => {
      releaseEnumeration = resolveRelease;
    });
    const runner = vi
      .fn<GitProcessRunner>()
      .mockResolvedValueOnce(ok(`${root}\n`))
      .mockResolvedValueOnce(ok(""))
      .mockImplementationOnce(async (): Promise<Awaited<ReturnType<GitProcessRunner>>> => {
        noteEnumerationStarted?.();
        await enumerationRelease;
        return ok("inside/notes.txt\0");
      });
    const diagnostics: ServerDiagnosticRecord[] = [];

    const pending = handleGitDiff(
      ctx(
        `/api/git/diff?root=${encodeURIComponent(root)}&scope=worktree&path=inside%2Fnotes.txt`,
        "cid-untracked-swap",
      ),
      {
        ...deps(runner),
        diagnostics: { record: (record): void => void diagnostics.push(record) },
      },
    );
    await enumerationStarted;
    await rm(directory, { recursive: true });
    plantDirectoryRedirect(outside, directory);
    // Windows may refuse to follow a link an ordinary account made in a remote session. Then the read
    // fails instead of finding the target outside; both answers keep the outside file unread.
    const followed = await realpath(directory).then(
      () => true,
      () => false,
    );
    releaseEnumeration?.();
    const result = await pending;
    await rm(outside, { recursive: true, force: true });

    expect(followed || process.platform === "win32").toBe(true);
    expect(result).toMatchObject({
      status: followed ? 400 : 500,
      body: {
        error: {
          code: followed ? "BAD_PATH" : "GIT_DIFF_FAILED",
          correlationId: "cid-untracked-swap",
        },
      },
    });
    expect(JSON.stringify(result.body)).not.toContain("outside-secret");
    expect(runner).toHaveBeenCalledTimes(3);
    expect(diagnostics).toContainEqual(
      expect.objectContaining({
        correlationId: "cid-untracked-swap",
        operation: "GET /api/git/diff",
      }),
    );
  });

  it("returns correlated STALE_PATH when a file changes during snapshot reading", async (): Promise<void> => {
    await runRealGit(["init", "--quiet"]);
    const target = join(root, "changing.txt");
    await writeFile(target, "before\n", "utf8");
    const diagnostics: ServerDiagnosticRecord[] = [];

    const result = await handleGitDiff(
      ctx(
        `/api/git/diff?root=${encodeURIComponent(root)}&scope=worktree&path=changing.txt`,
        "cid-untracked-stale",
      ),
      {
        ...deps(defaultGitProcessRunner),
        diagnostics: { record: (record): void => void diagnostics.push(record) },
      },
      {
        runner: defaultGitProcessRunner,
        maxDiffBytes: 4_096,
        maxStatusBytes: 4_096,
        maxChanges: 10,
        snapshotReadObserver: async (): Promise<void> => {
          await writeFile(target, "changed-after-read\n", "utf8");
        },
      },
    );

    expect(result).toMatchObject({
      status: 409,
      body: { error: { code: "STALE_PATH", correlationId: "cid-untracked-stale" } },
    });
    expect(diagnostics).toContainEqual(
      expect.objectContaining({
        correlationId: "cid-untracked-stale",
        message: "The bounded diff read was unavailable.",
      }),
    );
  });

  it("returns correlated STALE_PATH when the requested file is replaced after reading", async (): Promise<void> => {
    await runRealGit(["init", "--quiet"]);
    const target = join(root, "replaced.txt");
    const displaced = join(root, "displaced.txt");
    await writeFile(target, "captured\n", "utf8");

    const result = await handleGitDiff(
      ctx(
        `/api/git/diff?root=${encodeURIComponent(root)}&scope=worktree&path=replaced.txt`,
        "cid-untracked-replaced",
      ),
      deps(defaultGitProcessRunner),
      {
        runner: defaultGitProcessRunner,
        maxDiffBytes: 4_096,
        maxStatusBytes: 4_096,
        maxChanges: 10,
        snapshotReadObserver: async (): Promise<void> => {
          await rename(target, displaced);
          await writeFile(target, "replacement\n", "utf8");
        },
      },
    );

    expect(result).toMatchObject({
      status: 409,
      body: { error: { code: "STALE_PATH", correlationId: "cid-untracked-replaced" } },
    });
    expect(JSON.stringify(result.body)).not.toContain("captured");
  });

  it("rejects an outside-root replacement after snapshot reading", async (context): Promise<void> => {
    await runRealGit(["init", "--quiet"]);
    const target = join(root, "escaped.txt");
    const displaced = join(root, "escaped-original.txt");
    const outside = await mkdtemp(join(tmpdir(), "keiko-git-outside-"));
    const outsideTarget = join(outside, "secret.txt");
    await writeFile(target, "captured\n", "utf8");
    await writeFile(outsideTarget, "outside-secret\n", "utf8");

    try {
      // The swap runs inside the route, which would answer a missing Windows privilege with a 500.
      plantSymlinkOrSkip(context, outsideTarget, join(outside, "probe"), "file");
      const result = await handleGitDiff(
        ctx(
          `/api/git/diff?root=${encodeURIComponent(root)}&scope=worktree&path=escaped.txt`,
          "cid-untracked-escaped",
        ),
        deps(defaultGitProcessRunner),
        {
          runner: defaultGitProcessRunner,
          maxDiffBytes: 4_096,
          maxStatusBytes: 4_096,
          maxChanges: 10,
          snapshotReadObserver: async (): Promise<void> => {
            await rename(target, displaced);
            await symlink(outsideTarget, target);
          },
        },
      );

      expect(result).toMatchObject({
        status: 400,
        body: { error: { code: "BAD_PATH", correlationId: "cid-untracked-escaped" } },
      });
      expect(JSON.stringify(result.body)).not.toContain("outside-secret");
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });

  it("returns STALE_PATH when a symlink loop appears after reading", async (context): Promise<void> => {
    await runRealGit(["init", "--quiet"]);
    const target = join(root, "looping.txt");
    const displaced = join(root, "looping-original.txt");
    const peer = join(root, "loop-peer.txt");
    await writeFile(target, "captured\n", "utf8");
    plantSymlinkOrSkip(context, "looping.txt", peer, "file");

    const result = await handleGitDiff(
      ctx(
        `/api/git/diff?root=${encodeURIComponent(root)}&scope=worktree&path=looping.txt`,
        "cid-untracked-loop-race",
      ),
      deps(defaultGitProcessRunner),
      {
        runner: defaultGitProcessRunner,
        maxDiffBytes: 4_096,
        maxStatusBytes: 4_096,
        maxChanges: 10,
        snapshotReadObserver: async (): Promise<void> => {
          await rename(target, displaced);
          await symlink("loop-peer.txt", target);
        },
      },
    );

    expect(result).toMatchObject({
      status: 409,
      body: { error: { code: "STALE_PATH", correlationId: "cid-untracked-loop-race" } },
    });
    expect(JSON.stringify(result.body)).not.toContain("captured");
  });

  it("treats a stable cyclic symlink as a non-retryable Git diff failure", async (context): Promise<void> => {
    await runRealGit(["init", "--quiet"]);
    plantSymlinkOrSkip(context, "cycle.txt", join(root, "cycle.txt"), "file");

    const result = await handleGitDiff(
      ctx(
        `/api/git/diff?root=${encodeURIComponent(root)}&scope=worktree&path=cycle.txt`,
        "cid-untracked-cycle",
      ),
      deps(defaultGitProcessRunner),
      {
        runner: defaultGitProcessRunner,
        maxDiffBytes: 4_096,
        maxStatusBytes: 4_096,
        maxChanges: 10,
      },
    );

    expect(result).toMatchObject({
      status: 500,
      body: { error: { code: "GIT_DIFF_FAILED", correlationId: "cid-untracked-cycle" } },
    });
  });

  it("maps ordinary snapshot failures to a correlated Git diff error", async (): Promise<void> => {
    await runRealGit(["init", "--quiet"]);
    await writeFile(join(root, "failure.txt"), "content\n", "utf8");
    const diagnostics: ServerDiagnosticRecord[] = [];

    const result = await handleGitDiff(
      ctx(
        `/api/git/diff?root=${encodeURIComponent(root)}&scope=worktree&path=failure.txt`,
        "cid-untracked-io",
      ),
      {
        ...deps(defaultGitProcessRunner),
        diagnostics: { record: (record): void => void diagnostics.push(record) },
      },
      {
        runner: defaultGitProcessRunner,
        maxDiffBytes: 4_096,
        maxStatusBytes: 4_096,
        maxChanges: 10,
        snapshotReadObserver: (): never => {
          throw new Error("private snapshot failure");
        },
      },
    );

    expect(result).toMatchObject({
      status: 500,
      body: { error: { code: "GIT_DIFF_FAILED", correlationId: "cid-untracked-io" } },
    });
    expect(JSON.stringify(result.body)).not.toContain("private snapshot failure");
    expect(diagnostics).toContainEqual(
      expect.objectContaining({
        correlationId: "cid-untracked-io",
        operation: "GET /api/git/diff",
        errorClass: "Error",
      }),
    );
  });

  it("returns contract-valid staged hunks and fixed hardened diff arguments", async () => {
    const runner = vi
      .fn<GitProcessRunner>()
      .mockResolvedValueOnce(ok(`${root}\n`))
      .mockResolvedValueOnce(
        ok(
          [
            "diff --git a/src/app.ts b/src/app.ts",
            "--- a/src/app.ts",
            "+++ b/src/app.ts",
            "@@ -1 +1,2 @@",
            "-old",
            "+new",
            "+more",
            "",
          ].join("\n"),
        ),
      );

    const result = await handleGitStructuredDiff(
      ctx(
        `/api/git/diff/structured?root=${encodeURIComponent(root)}&scope=staged&path=src%2Fapp.ts`,
      ),
      deps(runner),
    );

    expect(result.status).toBe(200);
    expect(parseGitEditorDiffResponse(result.body)).toMatchObject({ ok: true });
    expect(result.body).toMatchObject({
      schemaVersion: "1",
      scope: "staged",
      files: [
        {
          path: "src/app.ts",
          layer: "staged",
          hunks: [{ oldStart: 1, oldCount: 1, newStart: 1, newCount: 2 }],
        },
      ],
    });
    expect(runner.mock.calls[1]?.[0]).toEqual(
      expect.arrayContaining([
        "diff",
        "--no-ext-diff",
        "--no-textconv",
        "--no-color",
        "--cached",
        "--",
        ":(literal)src/app.ts",
      ]),
    );
  });

  it("reports process truncation and drops the incomplete final hunk", async () => {
    const runner = vi
      .fn<GitProcessRunner>()
      .mockResolvedValueOnce(ok(`${root}\n`))
      .mockResolvedValueOnce({
        ...ok("diff --git a/src/app.ts b/src/app.ts\n@@ -1,2 +1,2 @@\n line\n-old\n+new"),
        truncated: true,
      })
      .mockResolvedValueOnce(ok("1\t1\tsrc/app.ts\0"));

    const result = await handleGitStructuredDiff(
      ctx(`/api/git/diff/structured?root=${encodeURIComponent(root)}&scope=unstaged`),
      deps(runner),
    );

    expect(parseGitEditorDiffResponse(result.body)).toMatchObject({ ok: true });
    expect(result.body).toMatchObject({
      truncated: true,
      files: [
        {
          path: "src/app.ts",
          hunks: [],
          truncated: true,
          lineTotals: { addedLines: 1, removedLines: 1 },
        },
      ],
    });
  });

  it("rejects hostile paths and returns content-free correlated failures", async () => {
    const traversalRunner = vi.fn<GitProcessRunner>();
    const traversal = await handleGitStructuredDiff(
      ctx(`/api/git/diff/structured?root=${encodeURIComponent(root)}&scope=staged&path=..%2Fx`),
      deps(traversalRunner),
    );
    expect(traversal.status).toBe(400);
    expect(traversalRunner).not.toHaveBeenCalled();

    const runner = vi
      .fn<GitProcessRunner>()
      .mockResolvedValueOnce(ok(`${root}\n`))
      .mockResolvedValueOnce(fail("fatal: leaked diff /private/repo"));
    const failed = await handleGitStructuredDiff(
      ctx(
        `/api/git/diff/structured?root=${encodeURIComponent(root)}&scope=staged`,
        "cid-diff-2228",
      ),
      deps(runner),
    );
    expect(failed).toMatchObject({
      status: 500,
      body: { error: { code: "GIT_DIFF_FAILED", correlationId: "cid-diff-2228" } },
    });
    expect(JSON.stringify(failed.body)).not.toContain("private/repo");
  });

  it("returns a schema-valid empty response when the repository is unavailable", async () => {
    const runner = vi
      .fn<GitProcessRunner>()
      .mockResolvedValueOnce(fail("fatal: not a git repository"));

    const result = await handleGitStructuredDiff(
      ctx(`/api/git/diff/structured?root=${encodeURIComponent(root)}&scope=staged`),
      deps(runner),
    );

    expect(result.status).toBe(200);
    expect(parseGitEditorDiffResponse(result.body)).toMatchObject({ ok: true });
    expect(result.body).toMatchObject({
      scope: "staged",
      files: [],
      totalFiles: 0,
      truncated: false,
    });
  });

  it.each(structuredUnavailableFailures)(
    "returns the route-specific empty response when diff $name after membership",
    async ({ result: failure }) => {
      const runner = vi
        .fn<GitProcessRunner>()
        .mockResolvedValueOnce(ok(`${root}\n`))
        .mockResolvedValueOnce(failure);

      const result = await handleGitStructuredDiff(
        ctx(`/api/git/diff/structured?root=${encodeURIComponent(root)}&scope=unstaged`),
        deps(runner),
      );

      expect(result.status).toBe(200);
      expect(parseGitEditorDiffResponse(result.body)).toMatchObject({ ok: true });
      expect(result.body).toEqual({
        schemaVersion: "1",
        scope: "unstaged",
        files: [],
        truncated: false,
        totalFiles: 0,
        totalBytes: 0,
        maxBytes: GIT_EDITOR_DIFF_MAX_BYTES,
        maxFiles: GIT_EDITOR_DIFF_MAX_FILES,
      });
      expect(JSON.stringify(result.body)).not.toContain("private/repository");
    },
  );

  it.each(structuredOperationalFailures)(
    "returns a correlated failure when diff $name after membership",
    async ({ result: failure }) => {
      const runner = vi
        .fn<GitProcessRunner>()
        .mockResolvedValueOnce(ok(`${root}\n`))
        .mockResolvedValueOnce(failure);

      const result = await handleGitStructuredDiff(
        ctx(
          `/api/git/diff/structured?root=${encodeURIComponent(root)}&scope=unstaged`,
          "cid-diff-operational",
        ),
        deps(runner),
      );

      expect(result).toMatchObject({
        status: failure.timedOut ? 504 : 500,
        body: {
          error: {
            code: failure.timedOut ? "GIT_READ_TIMEOUT" : "GIT_DIFF_FAILED",
            correlationId: "cid-diff-operational",
          },
        },
      });
      expect(JSON.stringify(result.body)).not.toContain("private/repository");
    },
  );

  it("rejects a symlink escape through the diff route's path parameter before diffing", async () => {
    const outside = await mkdtemp(join(tmpdir(), "keiko-git-route-outside-"));
    plantDirectoryRedirect(outside, join(root, "escape"));
    const symlinkRunner = vi.fn<GitProcessRunner>().mockResolvedValueOnce(ok(`${root}\n`));
    const escaped = await handleGitStructuredDiff(
      ctx(
        `/api/git/diff/structured?root=${encodeURIComponent(root)}&scope=staged&path=escape%2Fsecret.ts`,
      ),
      deps(symlinkRunner),
    );
    const rawRunner = vi.fn<GitProcessRunner>().mockResolvedValueOnce(ok(`${root}\n`));
    const rawEscaped = await handleGitDiff(
      ctx(`/api/git/diff?root=${encodeURIComponent(root)}&scope=worktree&path=escape%2Fsecret.ts`),
      deps(rawRunner),
    );
    await rm(outside, { recursive: true, force: true });
    expect(escaped.status).toBe(400);
    expect(symlinkRunner).toHaveBeenCalledTimes(1);
    expect(rawEscaped.status).toBe(400);
    expect(rawRunner).toHaveBeenCalledTimes(1);
  });
});

describe("Git path that cannot be resolved", () => {
  // A name beyond the file system's limit is a failure other than "missing" on every POSIX host, also
  // for root. Windows calls it missing, so these cases do not run there. Where Windows refuses to
  // follow a junction, the cases that plant one before the request expect the same 400.
  const unresolvable = "n".repeat(300);

  it.skipIf(process.platform === "win32").each([
    ["status", handleGitStatus, "/api/git/status?"],
    ["diff", handleGitDiff, "/api/git/diff?scope=worktree&"],
    ["structured diff", handleGitStructuredDiff, "/api/git/diff/structured?scope=staged&"],
    ["blame", handleGitBlame, "/api/git/blame?startLine=1&maxLines=1&"],
  ] as const)("refuses the %s read and records why", async (_name, read, url) => {
    const activity = captureActivityLog();
    const runner = vi.fn<GitProcessRunner>().mockResolvedValueOnce(ok(`${root}\n`));
    const base = deps(runner);

    const result = await read(
      ctx(`${url}root=${encodeURIComponent(root)}&path=${unresolvable}`, "corr-path-unverified"),
      { ...base, gitRouteOptions: { ...base.gitRouteOptions, runner, activityLog: activity.sink } },
    );

    expect(result).toMatchObject({ status: 400, body: { error: { code: "BAD_PATH" } } });
    expect(runner).toHaveBeenCalledTimes(1);
    const lines = activity.withOp("git.path.containment-unverified");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      correlationId: "corr-path-unverified",
      extra: { reason: "unresolvable" },
    });
    expect(JSON.stringify(lines[0])).not.toContain(unresolvable);
    const persisted = expectActivityLogProof(
      "git.path.containment-unverified.emitted-line",
      formatActivityLogProofLine(lines[0] ?? {}),
    );
    expect(persisted).toMatchObject({ reason: "unresolvable" });
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "names a folder the account may not enter",
    async () => {
      const activity = captureActivityLog();
      const closed = join(root, "closed");
      await mkdir(closed);
      await chmod(closed, 0o000);
      const runner = vi.fn<GitProcessRunner>().mockResolvedValueOnce(ok(`${root}\n`));
      const base = deps(runner);
      try {
        const result = await handleGitStatus(
          ctx(`/api/git/status?root=${encodeURIComponent(root)}&path=closed%2Fnote.txt`),
          {
            ...base,
            gitRouteOptions: { ...base.gitRouteOptions, runner, activityLog: activity.sink },
          },
        );
        expect(result).toMatchObject({ status: 400, body: { error: { code: "BAD_PATH" } } });
        expect(activity.withOp("git.path.containment-unverified")[0]).toMatchObject({
          extra: { reason: "access-denied" },
        });
      } finally {
        await chmod(closed, 0o700);
      }
    },
  );

  it("judges a path below a file by that file", async () => {
    await writeFile(join(root, "note"), "a file where a folder was\n");
    const runner = vi.fn<GitProcessRunner>(() => Promise.resolve(ok(`${root}\n`)));

    await handleGitStatus(
      ctx(`/api/git/status?root=${encodeURIComponent(root)}&path=note%2Fgone.txt`),
      deps(runner),
    );

    expect(runner.mock.calls.some(([args]) => args.includes("status"))).toBe(true);
  });

  it("refuses a path below a file link that leads outside", async (context) => {
    const outside = await mkdtemp(join(tmpdir(), "keiko-git-route-outside-"));
    try {
      await writeFile(join(outside, "secret.txt"), "outside\n");
      plantSymlinkOrSkip(context, join(outside, "secret.txt"), join(root, "note"), "file");
      const runner = vi.fn<GitProcessRunner>().mockResolvedValueOnce(ok(`${root}\n`));

      const result = await handleGitStatus(
        ctx(`/api/git/status?root=${encodeURIComponent(root)}&path=note%2Fgone.txt`),
        deps(runner),
      );

      expect(result).toMatchObject({ status: 400, body: { error: { code: "BAD_PATH" } } });
      expect(runner).toHaveBeenCalledTimes(1);
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });

  it("leaves a loop of links to Git", async (context) => {
    plantSymlinkOrSkip(context, "cycle.txt", join(root, "cycle.txt"), "file");
    const runner = vi.fn<GitProcessRunner>(() => Promise.resolve(ok(`${root}\n`)));

    await handleGitStatus(
      ctx(`/api/git/status?root=${encodeURIComponent(root)}&path=cycle.txt`),
      deps(runner),
    );

    expect(runner.mock.calls.some(([args]) => args.includes("status"))).toBe(true);
  });
});

describe("editor Git read availability", () => {
  it.each([
    ["structured diff", handleGitStructuredDiff, "/api/git/diff/structured?scope=staged"],
    ["blame", handleGitBlame, "/api/git/blame?path=src%2Fapp.ts&startLine=1&maxLines=10"],
  ] as const)(
    "distinguishes an unavailable %s from a clean empty result",
    async (_name, read, url) => {
      const request = (): RouteContext => ctx(`${url}&root=${encodeURIComponent(root)}`);
      const repository = ok(`${root}\n`);
      const available = await read(
        request(),
        deps(
          vi.fn<GitProcessRunner>().mockResolvedValueOnce(repository).mockResolvedValueOnce(ok("")),
        ),
      );
      const membership = await read(
        request(),
        deps(vi.fn<GitProcessRunner>().mockResolvedValueOnce(fail("fatal: not a git repository"))),
      );
      const process = await read(
        request(),
        deps(
          vi
            .fn<GitProcessRunner>()
            .mockResolvedValueOnce(repository)
            .mockResolvedValueOnce(structuredUnavailableFailures[0].result),
        ),
      );

      expect(available.status).toBe(200);
      expect(available.headers?.["X-Keiko-Git-Read-Unavailable"]).toBeUndefined();
      for (const result of [membership, process]) {
        expect(result).toMatchObject({
          status: 200,
          headers: { "X-Keiko-Git-Read-Unavailable": "1" },
        });
        expect(result.body).toEqual(available.body);
      }
    },
  );
});

describe("GET /api/git/blame", () => {
  it("returns bounded contract-valid metadata with no email or source text", async () => {
    const hash = "a".repeat(40);
    const runner = vi
      .fn<GitProcessRunner>()
      .mockResolvedValueOnce(ok(`${root}\n`))
      .mockResolvedValueOnce(
        ok(
          [
            `${hash} 3 3 1`,
            "author Ada Lovelace",
            "author-mail <private@example.test>",
            "author-time 1752172800",
            "author-tz +0000",
            "summary Add route",
            "filename src/app.ts",
            "\tconst privateSource = true;",
            "",
          ].join("\n"),
        ),
      );

    const result = await handleGitBlame(
      ctx(
        `/api/git/blame?root=${encodeURIComponent(root)}&path=src%2Fapp.ts&startLine=3&maxLines=20`,
      ),
      deps(runner),
    );

    expect(result.status).toBe(200);
    expect(parseGitEditorBlameResponse(result.body)).toMatchObject({ ok: true });
    expect(result.body).toMatchObject({
      path: "src/app.ts",
      startLine: 3,
      lines: [{ line: 3, commitHash: hash, author: "Ada Lovelace", summary: "Add route" }],
    });
    expect(JSON.stringify(result.body)).not.toContain("private@example.test");
    expect(JSON.stringify(result.body)).not.toContain("privateSource");
    expect(runner.mock.calls[1]?.[0]).toEqual(
      expect.arrayContaining([
        "blame",
        "--line-porcelain",
        "--no-textconv",
        "-L",
        "3,22",
        "--",
        "src/app.ts",
      ]),
    );
  });

  it("executes real blame for a leading-dash filename and redacts an email author name", async () => {
    await runRealGit(["init", "-q"]);
    await runRealGit(["config", "user.email", "private@example.invalid"]);
    await runRealGit(["config", "user.name", "private@example.invalid"]);
    await runRealGit(["config", "commit.gpgsign", "false"]);
    await writeFile(join(root, "-leading.ts"), "export const value = 1;\n", "utf8");
    await runRealGit(["add", "--", "-leading.ts"]);
    await runRealGit(["commit", "-q", "-m", "Add leading filename"]);

    const result = await handleGitBlame(
      ctx(
        `/api/git/blame?root=${encodeURIComponent(root)}&path=-leading.ts&startLine=1&maxLines=1`,
      ),
      deps(defaultGitProcessRunner),
    );

    expect(result).toMatchObject({
      status: 200,
      body: {
        path: "-leading.ts",
        lines: [{ line: 1, author: "Private author", summary: "Add leading filename" }],
      },
    });
    expect(JSON.stringify(result.body)).not.toContain("private@example.invalid");
  });

  it("rejects traversal and symlink escapes before blame execution", async () => {
    const traversalRunner = vi.fn<GitProcessRunner>();
    const traversal = await handleGitBlame(
      ctx(`/api/git/blame?root=${encodeURIComponent(root)}&path=..%2Fx&startLine=1&maxLines=1`),
      deps(traversalRunner),
    );
    expect(traversal.status).toBe(400);
    expect(traversalRunner).not.toHaveBeenCalled();

    const outside = await mkdtemp(join(tmpdir(), "keiko-git-route-outside-"));
    plantDirectoryRedirect(outside, join(root, "escape"));
    const symlinkRunner = vi.fn<GitProcessRunner>().mockResolvedValueOnce(ok(`${root}\n`));
    const escaped = await handleGitBlame(
      ctx(
        `/api/git/blame?root=${encodeURIComponent(root)}&path=escape%2Fsecret.ts&startLine=1&maxLines=1`,
      ),
      deps(symlinkRunner),
    );
    await rm(outside, { recursive: true, force: true });
    expect(escaped.status).toBe(400);
    expect(symlinkRunner).toHaveBeenCalledTimes(1);
  });

  it("maps ordinary blame failures to content-free correlated 500s", async () => {
    const runner = vi
      .fn<GitProcessRunner>()
      .mockResolvedValueOnce(ok(`${root}\n`))
      .mockResolvedValueOnce(fail("author-mail <secret@example.test> source /private/repo"));
    const result = await handleGitBlame(
      ctx(
        `/api/git/blame?root=${encodeURIComponent(root)}&path=src%2Fapp.ts&startLine=1&maxLines=1`,
        "cid-blame-2228",
      ),
      deps(runner),
    );

    expect(result).toMatchObject({
      status: 500,
      body: { error: { code: "GIT_BLAME_FAILED", correlationId: "cid-blame-2228" } },
    });
    expect(JSON.stringify(result.body)).not.toContain("secret@example.test");
    expect(JSON.stringify(result.body)).not.toContain("private/repo");
  });

  it("returns a schema-valid empty response when the repository is unavailable", async () => {
    const runner = vi
      .fn<GitProcessRunner>()
      .mockResolvedValueOnce(fail("fatal: not a git repository"));

    const result = await handleGitBlame(
      ctx(
        `/api/git/blame?root=${encodeURIComponent(root)}&path=src%2Fapp.ts&startLine=1&maxLines=10`,
      ),
      deps(runner),
    );

    expect(result.status).toBe(200);
    expect(parseGitEditorBlameResponse(result.body)).toMatchObject({ ok: true });
    expect(result.body).toMatchObject({
      path: "src/app.ts",
      startLine: 1,
      lines: [],
      totalLines: 0,
      truncated: false,
    });
  });

  it.each(structuredUnavailableFailures)(
    "returns the route-specific empty response when blame $name after membership",
    async ({ result: failure }) => {
      const runner = vi
        .fn<GitProcessRunner>()
        .mockResolvedValueOnce(ok(`${root}\n`))
        .mockResolvedValueOnce(failure);

      const result = await handleGitBlame(
        ctx(
          `/api/git/blame?root=${encodeURIComponent(root)}&path=src%2Fboundary.ts&startLine=7&maxLines=10`,
        ),
        deps(runner),
      );

      expect(result.status).toBe(200);
      expect(parseGitEditorBlameResponse(result.body)).toMatchObject({ ok: true });
      expect(result.body).toEqual({
        schemaVersion: "1",
        path: "src/boundary.ts",
        startLine: 7,
        lines: [],
        truncated: false,
        totalLines: 0,
        totalBytes: 0,
        maxBytes: GIT_EDITOR_BLAME_MAX_BYTES,
        maxLines: GIT_EDITOR_BLAME_MAX_LINES,
      });
      expect(JSON.stringify(result.body)).not.toContain("private/repository");
    },
  );

  it.each(structuredOperationalFailures)(
    "returns a correlated failure when blame $name after membership",
    async ({ result: failure }) => {
      const runner = vi
        .fn<GitProcessRunner>()
        .mockResolvedValueOnce(ok(`${root}\n`))
        .mockResolvedValueOnce(failure);

      const result = await handleGitBlame(
        ctx(
          `/api/git/blame?root=${encodeURIComponent(root)}&path=src%2Fboundary.ts&startLine=7&maxLines=10`,
          "cid-blame-operational",
        ),
        deps(runner),
      );

      expect(result).toMatchObject({
        status: failure.timedOut ? 504 : 500,
        body: {
          error: {
            code: failure.timedOut ? "GIT_READ_TIMEOUT" : "GIT_BLAME_FAILED",
            correlationId: "cid-blame-operational",
          },
        },
      });
      expect(JSON.stringify(result.body)).not.toContain("private/repository");
    },
  );
});

// The `operation` string `gitReadErrorBody` reports for a diff failure is built from
// `GIT_DIFF_ROUTE_TEMPLATE` / `GIT_STRUCTURED_DIFF_ROUTE_TEMPLATE` (gitRoutes.ts), a literal
// that used to be restated separately in routes.ts's own `pattern` field with nothing linking
// the two — a route rename could silently leave the diagnostic reporting the old path. Both
// constants are now imported into routes.ts as the registered `pattern`, so this pin resolves
// each one through the real router (`matchRoute`) rather than comparing the constant to itself.
describe("git diff route templates stay pinned to the registered routes", () => {
  it("resolves GIT_DIFF_ROUTE_TEMPLATE to the route actually registered for GET /api/git/diff", () => {
    const match = matchRoute("GET", GIT_DIFF_ROUTE_TEMPLATE);
    expect(match).not.toBe("method-not-allowed");
    expect(match).not.toBeUndefined();
    expect((match as { definition: { pattern: string } }).definition.pattern).toBe(
      GIT_DIFF_ROUTE_TEMPLATE,
    );
  });

  it("resolves GIT_STRUCTURED_DIFF_ROUTE_TEMPLATE to the route actually registered for GET /api/git/diff/structured", () => {
    const match = matchRoute("GET", GIT_STRUCTURED_DIFF_ROUTE_TEMPLATE);
    expect(match).not.toBe("method-not-allowed");
    expect(match).not.toBeUndefined();
    expect((match as { definition: { pattern: string } }).definition.pattern).toBe(
      GIT_STRUCTURED_DIFF_ROUTE_TEMPLATE,
    );
  });
});

describe("git route activity log (AGENTS.md §8 Rule 1)", () => {
  // Every read-only git route answers a failed run with a redacted, content-free body by design.
  // Before this wiring nothing about WHY it failed reached `<stateDir>/logs/server.log` — not an
  // ordinary "not a git repository" and not the spawn-boundary security refusal — so a defect
  // could not be reconstructed from a customer's log alone, which is the log's whole contract.

  function activityDeps(
    runner: GitProcessRunner,
    activityLog: ServerLogSink,
  ): ReturnType<typeof deps> {
    const base = deps(runner);
    return {
      ...base,
      gitRouteOptions: { ...base.gitRouteOptions, runner, activityLog },
    };
  }

  const refused = (
    option: string,
    refusal: GitRefusalClass,
  ): Awaited<ReturnType<GitProcessRunner>> => ({
    exitCode: 128,
    signal: null,
    stdout: "",
    stderr: `refused git option: ${option}`,
    truncated: false,
    refusal,
  });

  it("reports the membership read's failure — the outcome a per-route hook would have missed", async () => {
    // `resolveRepository` runs `rev-parse` through keiko-git's own resolveGitMembership, so this
    // most common failure of all never passes through a route handler's own body. It is observed
    // because the OBSERVATION SITS ON THE RUNNER, and this test is what pins that placement.
    const activity = captureActivityLog();
    const runner = vi
      .fn<GitProcessRunner>()
      .mockResolvedValue(fail("fatal: not a git repository (or any of the parent directories)"));

    const result = await handleGitStatus(
      ctx(`/api/git/status?root=${encodeURIComponent(root)}`, "corr-membership-0001"),
      activityDeps(runner, activity.sink),
    );

    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({ available: false, reason: "not-a-repository" });
    expect(activity.events).toHaveLength(1);
    // #4271: a folder without Git is a supported workspace, so the membership answer is routine.
    expect(activity.events[0]).toMatchObject({
      level: "info",
      category: "diagnostic",
      op: "git.process.failed",
      correlationId: "corr-membership-0001",
      errorKind: "unavailable",
      extra: { subcommand: "rev-parse", exitCode: 128, failureKind: "not-a-repository" },
    });
  });

  it("reports a spawn-boundary refusal on a git route as a security event", async () => {
    // The gap #3348's preflight inherited: its new `--ext-diff`/`--textconv` and `-c <denied key>`
    // rejections reuse the same GitProcessResult shape as the pre-existing `--upload-pack` refusal,
    // so "a caller tried to override diff.external through a git route" was swallowed into a
    // redacted 200 body with no trace anywhere.
    const activity = captureActivityLog();
    const runner = vi
      .fn<GitProcessRunner>()
      .mockResolvedValueOnce(ok(`${root}\n`))
      .mockResolvedValueOnce(refused("-c diff.external", "config-override"));

    const result = await handleGitStatus(
      ctx(`/api/git/status?root=${encodeURIComponent(root)}`, "corr-refusal-route-01"),
      activityDeps(runner, activity.sink),
    );

    expect(result.status).toBe(200);
    expect(activity.events).toHaveLength(1);
    expect(activity.events[0]).toMatchObject({
      level: "error",
      category: "security",
      op: "git.process.refused",
      correlationId: "corr-refusal-route-01",
      errorKind: "authority-denied",
      extra: {
        subcommand: "status",
        exitCode: 128,
        refusal: "config-override",
        failureKind: "git-option-refused",
      },
    });
  });

  // EVERY handler in this module, not a sample: each one threads `ctx.correlationId` into
  // `optionsWithDefaults` by hand, so a wrong-but-valid value (a stray `undefined`) type-checks
  // and would bind a whole request's git failures to the wrong id. The query strings are the ones
  // each route's own tests use, so a handler that rejects its input before ever reaching the
  // runner would fail here rather than pass vacuously.
  const ROUTE_HANDLERS = [
    { label: "status", run: handleGitStatus, query: "" },
    { label: "branches", run: handleGitBranches, query: "" },
    // `/api/git/diff` and `/api/git/diff/structured` take DIFFERENT scope vocabularies
    // (all|worktree|staged vs staged|unstaged); a scope the route rejects 400s before git runs,
    // so the wrong literal here would make this row pass for the wrong reason — an empty log
    // because nothing was ever spawned.
    { label: "diff", run: handleGitDiff, query: "&scope=worktree" },
    { label: "structured", run: handleGitStructuredDiff, query: "&scope=unstaged&path=notes.txt" },
    { label: "blame", run: handleGitBlame, query: "&path=notes.txt&startLine=1&maxLines=5" },
  ] as const;

  it.each(ROUTE_HANDLERS)(
    "observes the $label route and binds it to that request's correlation id",
    async ({ label, run, query }) => {
      // The reason the wrapper lives in optionsWithDefaults: a route added tomorrow is observed
      // without its author opting in. Each of these reaches the runner through its own handler.
      const activity = captureActivityLog();
      const correlationId = `corr-route-${label}-01`;
      const runner = vi
        .fn<GitProcessRunner>()
        .mockResolvedValueOnce(ok(`${root}\n`))
        .mockResolvedValue(refused("--upload-pack", "remote-command-option"));

      await run(
        ctx(`/api/git/x?root=${encodeURIComponent(root)}${query}`, correlationId),
        activityDeps(runner, activity.sink),
      );

      const refusals = activity.events.filter((event) => event.op === "git.process.refused");
      expect(refusals, `${label} must report the refusal`).not.toHaveLength(0);
      expect(refusals[0]).toMatchObject({ correlationId, category: "security" });
    },
  );

  it.each([
    { label: "a scope this route does not accept", run: handleGitDiff, query: "&scope=unstaged" },
    {
      label: "an option-like path",
      run: handleGitBlame,
      query: "&path=-x.ts&startLine=1&maxLines=1",
    },
    {
      label: "no path for a structured diff",
      run: handleGitStructuredDiff,
      query: "&scope=unstaged",
    },
  ])("writes no process line for $label, because no git run failed", async ({ run, query }) => {
    // The complement of every test above. `git.process.*` reports a git PROCESS outcome, so the
    // line count is tied to what the runner actually did — never to the HTTP status. Here every
    // admitted run succeeds, so whether the route answers 400 (input rejected before the spawn)
    // or 200 (a content-free projection), the log must stay empty: a line would tell an operator
    // a git command failed when none did.
    const activity = captureActivityLog();
    const runner = vi.fn<GitProcessRunner>().mockResolvedValue(ok(`${root}\n`));

    await run(
      ctx(`/api/git/x?root=${encodeURIComponent(root)}${query}`, "corr-rejected-0001"),
      activityDeps(runner, activity.sink),
    );

    expect(activity.events.filter((event) => event.op.startsWith("git.process."))).toEqual([]);
  });

  it("writes nothing when every git run succeeds", async () => {
    const activity = captureActivityLog();
    const runner = vi
      .fn<GitProcessRunner>(() => Promise.resolve(ok("")))
      .mockResolvedValueOnce(ok(`${root}\n`))
      .mockResolvedValueOnce(ok("## main\0"));

    const result = await handleGitStatus(
      ctx(`/api/git/status?root=${encodeURIComponent(root)}`, "corr-success-route-1"),
      activityDeps(runner, activity.sink),
    );

    expect(result.status).toBe(200);
    expect(activity.events).toEqual([]);
  });

  it("keeps the raw runner reachable as an identity, and never as the route's runner", () => {
    // `runnerIdentity` exists only so gitRepositoryReads can partition its git-summary cache by
    // the UNDERLYING runner: `runner` is a fresh per-request wrapper, so keying the cache on it
    // would mint a unique key per request and silently retire the cache. Both halves are pinned
    // here — the identity must be the exact function supplied, and the callable one must not be.
    const raw = vi.fn<GitProcessRunner>();

    const normalized = optionsWithDefaults({ runner: raw }, "corr-identity-00001");

    expect(normalized.runnerIdentity).toBe(raw);
    expect(normalized.runner).not.toBe(raw);
  });
});

describe("workspace writer names in Git read views", () => {
  const token = "e374b1f1-37fc-43bc-9eba-fb9dc33b7aea";
  const removed = `.keiko-remove.${token}.tmp`;
  const written = `.file name.md.keiko-write.132.${token}.tmp`;

  it("omits aliases from Changes and summary while retaining raw sync readiness", async () => {
    await runRealGit(["init", "--quiet"]);
    await mkdir(join(root, "docs"));
    await writeFile(join(root, removed), "held");
    await writeFile(join(root, "docs", written), "pending");
    const query = `root=${encodeURIComponent(root)}`;
    const owner = deps(defaultGitProcessRunner);
    const statusUrl = `/api/git/status?${query}&includeIgnored=true`;
    const status = await handleGitStatus(ctx(statusUrl), owner);
    const summary = await handleGitSummary(ctx(`/api/git/summary?${query}`), owner);
    expect(status.body).toMatchObject({
      clean: true,
      changes: [],
      totalChanges: 0,
      untrackedCount: 0,
      truncated: false,
    });
    expect(status.body).not.toHaveProperty("untrackedDirectories");
    expect(summary.body).toMatchObject({ clean: true, untrackedCount: 0 });
    const raw = await defaultGitProcessRunner(
      ["status", "--porcelain=v2", "--branch", "-z", "--untracked-files=all"],
      { cwd: root, maxBytes: 4096, timeoutMs: 60_000 },
    );
    expect(parsePorcelainV2Branch(raw.stdout)).toMatchObject({ dirty: true, untrackedCount: 2 });
  });

  it("skips only untracked previews and leaves the same file visible once tracked", async () => {
    await runRealGit(["init", "--quiet"]);
    await writeFile(join(root, removed), "held\n");
    const query = `/api/git/diff?root=${encodeURIComponent(root)}&scope=worktree&path=${removed}`;
    const diff = (): Promise<RouteResult> =>
      handleGitDiff(ctx(query), deps(defaultGitProcessRunner), {
        runner: defaultGitProcessRunner,
        maxDiffBytes: 4096,
      });
    expect((await diff()).body).toMatchObject({ available: true, truncated: false, diff: "" });
    expect(await readFile(join(root, removed), "utf8")).toBe("held\n");
    await runRealGit(["add", "--force", "--", removed]);
    await writeFile(join(root, removed), "tracked\n");
    expect((await diff()).body).toHaveProperty("diff", expect.stringContaining("+tracked"));
  });

  it("filters before the list bound without hiding tracked paths, renames or near matches", () => {
    const visible = [
      ` M src/${removed}`,
      `A  src/${written}`,
      "?? src/.keiko-remove.notes.tmp",
      `?? src/.keiko-remove.${token.replace("-43bc-", "-13bc-")}.tmp`,
      `?? src/.file.keiko-write.0.${token}.tmp`,
      `?? src/${written}/inside.txt`,
    ];
    const records = ["## main", `!! src/a/${written}`, `?? src/b/${removed}`, ...visible];
    const raw = `${records.join("\0")}\0`;
    const status = parseStatus(raw, "/repo/src", "/repo", "src", visible.length, false);
    expect(status).toMatchObject({
      totalChanges: visible.length,
      untrackedCount: 4,
      stagedCount: 1,
      unstagedCount: 1,
      truncated: false,
    });
    const paths = visible.map((row) => row.slice(7));
    expect(status.changes.map((change) => change.path)).toEqual(paths);
    const moved = `## main\0?? nested/${removed}\0R  ${written}\0${removed}\0`;
    const exact = parseStatus(moved, "/repo", "/repo", "", 1, false);
    expect(exact).toMatchObject({
      truncated: false,
      totalChanges: 1,
      stagedCount: 1,
      changes: [{ path: written, oldPath: removed }],
    });
    const extra = moved + " M other.ts\0";
    expect(parseStatus(extra, "/repo", "/repo", "", 1, false)).toMatchObject({
      truncated: true,
      totalChanges: 2,
      changes: [{ path: written, oldPath: removed }],
    });
    expect(
      parseStatus(extra, "/repo", "/repo", "", 1, false, { scopedPath: "other.ts" }),
    ).toMatchObject({
      truncated: false,
      totalChanges: 1,
      changes: [{ path: "other.ts" }],
    });
  });

  it("keeps a byte cut unknown even if the only complete record is a staging name", () => {
    const raw = `## main\0?? ${removed}\0`;
    const result = parseStatus(raw, "/repo", "/repo", "", 1, true, { scopedPath: removed });
    expect(result).toMatchObject({ clean: false, changes: [], truncated: true, untrackedCount: 0 });
    expect(result).not.toHaveProperty("totalChanges");
  });
});

describe("status total change count (#4491 U-7)", () => {
  it("reports the exact total beyond the list bound instead of the bound", () => {
    const total = DEFAULT_MAX_CHANGES + 100;
    const records = [
      "## main",
      ...Array.from({ length: total }, (_, index) => `?? src/file-${String(index)}.ts`),
    ];
    const status = parseStatus(
      `${records.join("\0")}\0`,
      "/repo",
      "/repo",
      "",
      DEFAULT_MAX_CHANGES,
      false,
    );
    expect(status.changes).toHaveLength(DEFAULT_MAX_CHANGES);
    expect(status.truncated).toBe(true);
    expect(status.totalChanges).toBe(total);
  });

  it("omits the total when git's output was cut by the byte cap", () => {
    const records = [
      "## main",
      ...Array.from({ length: DEFAULT_MAX_CHANGES + 100 }, (_, i) => `?? src/f-${String(i)}.ts`),
    ];
    const status = parseStatus(
      `${records.join("\0")}\0`,
      "/repo",
      "/repo",
      "",
      DEFAULT_MAX_CHANGES,
      true,
    );
    expect(status.truncated).toBe(true);
    expect(status).not.toHaveProperty("totalChanges");
  });

  it("reports the listed count as the total when nothing is cut", () => {
    const status = parseStatus("## main\0 M a.ts\0?? b.ts\0", "/repo", "/repo", "", 10, false);
    expect(status.truncated).toBe(false);
    expect(status.totalChanges).toBe(2);
  });
});

describe("GET /api/git/remotes with a redirected address", () => {
  it("names where the person's Git settings send a fetch, without a sign-in part", async () => {
    const home = mkdtempSync(join(tmpdir(), "keiko-remote-redirect-"));
    const repo = join(home, "repo");
    const git = (...args: string[]): void => {
      execFileSync("git", args, {
        env: { ...process.env, HOME: home, GIT_CONFIG_GLOBAL: "/dev/null" },
        stdio: "ignore",
      });
    };
    git("init", "-q", "--", repo);
    git("-C", repo, "remote", "add", "origin", "https://old.example.invalid/app.git");
    writeFileSync(
      join(home, ".gitconfig"),
      '[url "https://person@mirror.example.invalid/"]\n insteadOf = https://old.example.invalid/\n',
    );
    vi.stubEnv("HOME", home);
    vi.stubEnv("USERPROFILE", home);
    vi.stubEnv("GIT_CONFIG_GLOBAL", undefined);
    try {
      const result = await handleGitRemotes(
        ctx(`/api/git/remotes?root=${encodeURIComponent(repo)}`),
        {
          ...deps(defaultGitProcessRunner),
          gitRouteOptions: { runner: defaultGitProcessRunner },
        },
      );
      expect(result.body).toMatchObject({
        remotes: [
          {
            name: "origin",
            fetchUrl: "https://old.example.invalid/app.git",
            redirectedTo: "https://mirror.example.invalid/app.git",
          },
        ],
      });
    } finally {
      vi.unstubAllEnvs();
      rmSync(home, { recursive: true, force: true });
    }
  });

  it("lists a github.com remote while the connections cannot be read", async () => {
    const home = mkdtempSync(join(tmpdir(), "keiko-remote-store-"));
    const repo = join(home, "repo");
    const git = (...args: string[]): void => {
      execFileSync("git", args, {
        env: { ...process.env, HOME: home, GIT_CONFIG_GLOBAL: "/dev/null" },
        stdio: "ignore",
      });
    };
    git("init", "-q", "--", repo);
    git("-C", repo, "remote", "add", "origin", "https://github.com/acme/app.git");
    vi.stubEnv("HOME", home);
    vi.stubEnv("USERPROFILE", home);
    try {
      const result = await handleGitRemotes(
        ctx(`/api/git/remotes?root=${encodeURIComponent(repo)}`),
        {
          ...deps(defaultGitProcessRunner),
          ...(unreadableGitHubServer("https://git.example.test", ["acme/app"]) as object),
          gitRouteOptions: { runner: defaultGitProcessRunner },
        },
      );
      expect(result).toMatchObject({
        status: 200,
        body: { remotes: [{ name: "origin", fetchUrl: "https://github.com/acme/app.git" }] },
      });
    } finally {
      vi.unstubAllEnvs();
      rmSync(home, { recursive: true, force: true });
    }
  });
});
