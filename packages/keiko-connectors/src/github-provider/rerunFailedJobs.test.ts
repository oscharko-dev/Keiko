import { describe, expect, it, vi, type Mock } from "vitest";
import { githubConnectionEndpoints } from "../github-connection-url.js";
import { executeGitHubMutation } from "./everydayMutation.js";
import { GITHUB_RERUN_READBACK_DELAYS_MS, previewGitHubRerun } from "./rerunFailedJobs.js";
import { gitHubReviewWriteWire } from "./requests.js";
import { GITHUB_NOT_SUPPORTED_RULE } from "./refusals.js";
import { githubWriteOperations } from "./registry.js";
import { createGitHubRepositoryScope } from "./repositoryScope.js";
import type { GitHubReviewSubmitPorts } from "./reviewPublication.js";

const repository = { id: 17, owner: "fixture", name: "sample" };
const endpoints = githubConnectionEndpoints("https://github.com");
if (!endpoints) throw new Error("Missing endpoints");
const binding = {
  accountId: 31,
  endpoints,
  scope: createGitHubRepositoryScope([repository], 17, 1),
};
const HEAD = "a".repeat(40);
const MOVED = "b".repeat(40);
const PULL_PATH = "/repositories/17/pulls/7";
const RUN_PATH = "/repositories/17/actions/runs/900";
const ARGS = { number: 7, runId: 900 };
const instant = (): Promise<void> => Promise.resolve();

function response(
  body: unknown,
  status = 200,
): { kind: "response"; status: number; body: unknown; headers: Headers } {
  return { kind: "response" as const, body, status, headers: new Headers() };
}
const pull = (head = HEAD): ReturnType<typeof response> =>
  response({ number: 7, head: { sha: head } });
const run = (overrides: Readonly<Record<string, unknown>> = {}): ReturnType<typeof response> =>
  response({
    id: 900,
    name: "CI",
    event: "pull_request",
    head_sha: HEAD,
    status: "completed",
    conclusion: "failure",
    run_attempt: 1,
    repository: { id: 17 },
    ...overrides,
  });

type Reply = ReturnType<typeof response>;
/** GitHub as the re-run sees it: every read of a path answers in order, the last one repeating. */
function github(routes: Readonly<Record<string, readonly Reply[]>>): Mock {
  const served = new Map<string, number>();
  return vi.fn((request: { readonly path: string }) => {
    const replies = routes[request.path];
    if (replies === undefined) return Promise.resolve(response({ message: "Not Found" }, 404));
    const index = served.get(request.path) ?? 0;
    served.set(request.path, index + 1);
    return Promise.resolve(replies[Math.min(index, replies.length - 1)]);
  });
}

function ports(
  read: Mock,
  write: Reply = response({}, 201),
): {
  read: Mock<GitHubReviewSubmitPorts["read"]>;
  write: Mock<GitHubReviewSubmitPorts["write"]>;
  current: () => boolean;
  pause: () => Promise<void>;
} {
  return {
    pause: instant,
    read: read as Mock<GitHubReviewSubmitPorts["read"]>,
    write: vi.fn<GitHubReviewSubmitPorts["write"]>(() => Promise.resolve(write)),
    current: () => true,
  };
}

describe("re-running failed jobs", () => {
  it("sends one body-less POST for the run and proves the advanced attempt by reading it back", async () => {
    const p = ports(
      github({ [PULL_PATH]: [pull()], [RUN_PATH]: [run(), run({ run_attempt: 2 })] }),
    );
    const result = await executeGitHubMutation("github.rerun-failed-jobs", ARGS, binding, p);
    expect(result).toEqual({ outcome: "completed", number: 7 });
    expect(p.write).toHaveBeenCalledTimes(1);
    const sent = p.write.mock.calls[0]?.[0];
    expect(sent === undefined ? undefined : gitHubReviewWriteWire(sent)).toEqual({
      method: "POST",
      path: "/repositories/17/actions/runs/900/rerun-failed-jobs",
    });
  });

  it("does not report success when the run's attempt did not advance", async () => {
    const p = ports(github({ [PULL_PATH]: [pull()], [RUN_PATH]: [run()] }));
    await expect(
      executeGitHubMutation("github.rerun-failed-jobs", ARGS, binding, p),
    ).resolves.toEqual({ outcome: "refused", reason: "outcome-unknown" });
    expect(p.write).toHaveBeenCalledTimes(1);
  });

  it("waits, within a bound, for GitHub to register the next attempt before reading it back", async () => {
    const pause = vi.fn(instant);
    const read = github({
      [PULL_PATH]: [pull()],
      [RUN_PATH]: [run(), run(), run(), run({ run_attempt: 2 })],
    });
    const p = { ...ports(read), pause };
    await expect(
      executeGitHubMutation("github.rerun-failed-jobs", ARGS, binding, p),
    ).resolves.toEqual({ outcome: "completed", number: 7 });
    expect(pause).toHaveBeenCalledTimes(2);
    expect(p.write).toHaveBeenCalledTimes(1);
  });

  it("stops waiting after the bounded number of reads", async () => {
    const pause = vi.fn(instant);
    const read = github({ [PULL_PATH]: [pull()], [RUN_PATH]: [run()] });
    const p = { ...ports(read), pause };
    await executeGitHubMutation("github.rerun-failed-jobs", ARGS, binding, p);
    expect(pause).toHaveBeenCalledTimes(GITHUB_RERUN_READBACK_DELAYS_MS.length);
  });

  it("stops the readback at once when the person aborts, without another read or pause", async () => {
    const controller = new AbortController();
    const pause = vi.fn(() => {
      controller.abort();
      return Promise.resolve();
    });
    const read = github({ [PULL_PATH]: [pull()], [RUN_PATH]: [run()] });
    const p = { ...ports(read), pause, signal: controller.signal };
    await expect(
      executeGitHubMutation("github.rerun-failed-jobs", ARGS, binding, p),
    ).resolves.toEqual({ outcome: "refused", reason: "outcome-unknown" });
    expect(pause).toHaveBeenCalledTimes(1);
    // The pull request and the run before the request, one readback right after it, then none.
    expect(read).toHaveBeenCalledTimes(3);
  });

  it("does not wait at all when the person already aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    const pause = vi.fn(instant);
    const read = github({ [PULL_PATH]: [pull()], [RUN_PATH]: [run()] });
    const p = { ...ports(read), pause, signal: controller.signal };
    await executeGitHubMutation("github.rerun-failed-jobs", ARGS, binding, p);
    expect(pause).not.toHaveBeenCalled();
  });

  it("does not run a run that moved on since the card showed it", async () => {
    const p = {
      ...ports(github({ [PULL_PATH]: [pull()], [RUN_PATH]: [run({ run_attempt: 3 })] })),
      approvedRerun: { head: HEAD, attempt: 2 },
    };
    await expect(
      executeGitHubMutation("github.rerun-failed-jobs", ARGS, binding, p),
    ).resolves.toEqual({ outcome: "refused", reason: "approval-stale" });
    expect(p.write).not.toHaveBeenCalled();
  });

  it("reads the workflow, event, attempt and head the card shows", async () => {
    const read = github({
      [PULL_PATH]: [pull()],
      [RUN_PATH]: [run({ name: "  Release\u0007 build  ", event: "workflow_dispatch" })],
    });
    await expect(previewGitHubRerun(read, 17, ARGS)).resolves.toEqual({
      pin: { head: HEAD, attempt: 1 },
      rerun: { workflow: "Release build", event: "workflow_dispatch", attempt: 1, head: HEAD },
    });
  });

  it.each(["\u202E", "\u2066", "\u2069", "\u200B", "\u200D", "\u00AD", "\uFEFF"])(
    "drops the format character U+%s from an untrusted workflow name before it reaches the card",
    async (character) => {
      const read = github({
        [PULL_PATH]: [pull()],
        [RUN_PATH]: [run({ name: `Re${character}lease` })],
      });
      const preview = await previewGitHubRerun(read, 17, ARGS);
      expect(preview).toMatchObject({ rerun: { workflow: "Release" } });
    },
  );

  it.each([
    ["no name", { name: undefined, path: undefined }],
    ["an event that is not a plain word", { event: "push; drop" }],
  ])("shows nothing for a run with %s", async (_name, overrides) => {
    const read = github({ [PULL_PATH]: [pull()], [RUN_PATH]: [run(overrides)] });
    await expect(previewGitHubRerun(read, 17, ARGS)).resolves.toEqual({
      reason: "github-response-unavailable",
    });
  });

  it("does not report success when the readback shows another head", async () => {
    const p = ports(
      github({
        [PULL_PATH]: [pull()],
        [RUN_PATH]: [run(), run({ run_attempt: 2, head_sha: MOVED })],
      }),
    );
    await expect(
      executeGitHubMutation("github.rerun-failed-jobs", ARGS, binding, p),
    ).resolves.toMatchObject({ outcome: "refused", reason: "outcome-unknown" });
  });

  it.each([
    ["a run at another head than the pull request", { head_sha: MOVED }, "pull-request-changed"],
    ["a run that is still running", { status: "in_progress", conclusion: null }, "run-in-progress"],
    ["a successful run", { conclusion: "success" }, "invalid-arguments"],
    ["a run of another repository", { repository: { id: 18 } }, "github-response-unavailable"],
    ["a run with another id", { id: 901 }, "github-response-unavailable"],
    ["a run without an attempt", { run_attempt: 0 }, "github-response-unavailable"],
  ])("refuses %s before anything is written", async (_name, overrides, reason) => {
    const p = ports(github({ [PULL_PATH]: [pull()], [RUN_PATH]: [run(overrides)] }));
    await expect(
      executeGitHubMutation("github.rerun-failed-jobs", ARGS, binding, p),
    ).resolves.toEqual({ outcome: "refused", reason });
    expect(p.write).not.toHaveBeenCalled();
  });

  it.each([{ number: 7 }, { runId: 900 }, { number: 0, runId: 900 }, { number: 7, runId: "9" }])(
    "refuses the arguments %j before any read",
    async (args) => {
      const read = github({});
      const p = ports(read);
      await expect(
        executeGitHubMutation("github.rerun-failed-jobs", args, binding, p),
      ).resolves.toEqual({ outcome: "refused", reason: "invalid-arguments" });
      expect(read).not.toHaveBeenCalled();
      expect(p.write).not.toHaveBeenCalled();
    },
  );

  it("refuses a pull request that is not the one named", async () => {
    const p = ports(github({ [PULL_PATH]: [response({ number: 8, head: { sha: HEAD } })] }));
    await expect(
      executeGitHubMutation("github.rerun-failed-jobs", ARGS, binding, p),
    ).resolves.toEqual({ outcome: "refused", reason: "github-response-unavailable" });
    expect(p.write).not.toHaveBeenCalled();
  });

  it("states a rejected request and writes nothing again", async () => {
    const p = ports(
      github({ [PULL_PATH]: [pull()], [RUN_PATH]: [run()] }),
      response(
        {
          message: "Must have admin rights to Repository.",
          documentation_url: "https://docs.github.com/rest/actions/workflow-runs",
        },
        403,
      ),
    );
    const result = await executeGitHubMutation("github.rerun-failed-jobs", ARGS, binding, p);
    expect(result).toEqual({ outcome: "refused", reason: "access-forbidden" });
    expect(p.write).toHaveBeenCalledTimes(1);
  });

  it("does not encode a re-run that has no pin or a malformed run id", () => {
    const base = { kind: "everyday", repositoryId: 17, tool: "github.rerun-failed-jobs" } as const;
    expect(gitHubReviewWriteWire({ ...base, args: ARGS })).toBeUndefined();
    expect(
      gitHubReviewWriteWire({
        ...base,
        args: { number: 7, runId: -1 },
        rerun: { head: HEAD, attempt: 1 },
      }),
    ).toBeUndefined();
  });

  it("registers the write with its run id and the pull request number", () => {
    const entry = githubWriteOperations.find(({ tool }) => tool === "github.rerun-failed-jobs");
    expect(entry?.declaration.descriptor.inputSchema.required).toEqual(["number", "runId"]);
    expect(GITHUB_NOT_SUPPORTED_RULE).toMatch(/not support/u);
  });
});
