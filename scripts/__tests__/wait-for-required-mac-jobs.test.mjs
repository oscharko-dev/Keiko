import { Buffer } from "node:buffer";
import { readFileSync } from "node:fs";
import { URL } from "node:url";

import { afterEach, describe, expect, it, vi } from "vitest";
import { parse } from "yaml";

import {
  main,
  REQUIRED_MAC_JOBS,
  requiredMacJobsEnded,
  waitForRequiredMacJobs,
} from "../wait-for-required-mac-jobs.mjs";

const REPO = "owner/repo";
const change = { repo: REPO, base: "base-sha", head: "head-sha", merge: "merge-sha" };
const ended = REQUIRED_MAC_JOBS.map((name) => ({ name, status: "completed" }));
const running = REQUIRED_MAC_JOBS.map((name) => ({ name, status: "in_progress" }));
const manifest = (version) => ({
  content: Buffer.from(JSON.stringify({ version })).toString("base64"),
});

/** The API as the script reads it; `runs` is asked once a round and its last answer repeats. */
function api({ versions = ["1.0.0", "1.0.0"], headVersion = versions[1], runs }) {
  const rounds = [...runs];
  let jobs = [];
  return vi.fn(async (path) => {
    if (path.endsWith(`package.json?ref=${change.base}`)) return manifest(versions[0]);
    if (path.endsWith(`package.json?ref=${change.merge}`)) return manifest(versions[1]);
    if (path.endsWith(`package.json?ref=${change.head}`)) return manifest(headVersion);
    if (path.includes("/actions/workflows/ci.yml/runs?head_sha=head-sha&event=pull_request")) {
      const round = rounds.length > 1 ? rounds.shift() : rounds[0];
      if (round instanceof Error) throw round;
      jobs = round?.jobs ?? [];
      return { workflow_runs: round === null ? [] : [{ id: 7, status: round.status }] };
    }
    const page = Number(/&page=(\d+)$/u.exec(path)[1]);
    return { jobs: jobs.slice((page - 1) * 30, page * 30) };
  });
}

/** A clock that only moves when the script waits. */
function clock() {
  let at = 0;
  return {
    now: () => at,
    wait: vi.fn(async (milliseconds) => {
      at += milliseconds;
    }),
  };
}

const wait = async (read, time = clock()) => ({
  line: await waitForRequiredMacJobs(change, { read, ...time }),
  waits: time.wait.mock.calls.length,
});

describe("when the required macOS jobs are over", () => {
  it("is once the run ended, or each of them did", () => {
    expect(requiredMacJobsEnded({ status: "completed" }, [])).toBe(true);
    expect(requiredMacJobsEnded({ status: "in_progress" }, ended)).toBe(true);
    expect(requiredMacJobsEnded({ status: "in_progress" }, ended.slice(1))).toBe(false);
    expect(requiredMacJobsEnded({ status: "in_progress" }, running)).toBe(false);
  });

  it("counts a leg that our Mac answers on Linux as one that asks for no Mac", () => {
    const [smoke, secureRead] = running;
    const answered = { ...smoke, labels: ["ubuntu-latest"] };
    const hosted = { ...smoke, labels: ["macos-latest"] };
    const done = { ...secureRead, status: "completed" };

    expect(requiredMacJobsEnded({ status: "in_progress" }, [answered, done])).toBe(true);
    expect(requiredMacJobsEnded({ status: "in_progress" }, [hosted, done])).toBe(false);
  });

  it("waits for the two jobs of ci.yml that ask for a hosted arm64 Mac", () => {
    expect(REQUIRED_MAC_JOBS).toEqual([
      "Cross-platform smoke (macos-latest)",
      "Portable secure-read smoke (macos-arm64)",
    ]);
  });
});

describe("the wait of the boundary proofs", () => {
  it("lasts until the run of this head exists and its required jobs ended", async () => {
    const read = api({
      runs: [
        // More rounds without a run than unreadable answers are accepted: none is one.
        ...Array(6).fill(null),
        { status: "queued", jobs: [] },
        { status: "in_progress", jobs: running },
        { status: "in_progress", jobs: [...Array(30).fill({ name: "other" }), ...ended] },
      ],
    });
    await expect(wait(read)).resolves.toEqual({
      line: "The required macOS jobs of this head ask for no more Macs.",
      waits: 8,
    });
  });

  it("does not hold back a release", async () => {
    const read = api({ versions: ["1.0.0", "1.1.0"], runs: [null] });
    await expect(wait(read)).resolves.toEqual({ line: "A release is not held back.", waits: 0 });
  });

  it("judges the version by the merge candidate, not by a head behind a release cut", async () => {
    const read = api({
      versions: ["1.1.0", "1.1.0"],
      headVersion: "1.0.0",
      runs: [{ status: "completed" }],
    });
    await expect(wait(read)).resolves.toEqual({
      line: "The required macOS jobs of this head ask for no more Macs.",
      waits: 0,
    });
  });

  it("holds nothing back when the version cannot be read", async () => {
    const read = vi.fn().mockRejectedValue(new Error("down"));
    await expect(wait(read)).resolves.toMatchObject({
      line: "The version could not be read (down); nothing is held back.",
      waits: 0,
    });
  });

  it("gives up after five unreadable answers in a row, not after five in all", async () => {
    const down = new Error("GitHub API 502");
    const open = { status: "in_progress", jobs: running };
    const read = api({ runs: [down, down, down, down, open, down] });
    await expect(wait(read)).resolves.toEqual({
      line: "The run of ci.yml could not be read (GitHub API 502); no longer waiting.",
      waits: 9,
    });
  });

  it("ends after an hour at the latest", async () => {
    const time = clock();
    const read = api({ runs: [{ status: "in_progress", jobs: running }] });
    await expect(wait(read, time)).resolves.toMatchObject({
      line: "The required macOS jobs did not end within an hour; no longer waiting.",
    });
    expect(time.now()).toBe(60 * 60_000);
  });
});

describe("the command", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const env = {
    GITHUB_REPOSITORY: REPO,
    BASE_SHA: "base-sha",
    HEAD_SHA: "head-sha",
    GITHUB_SHA: "merge-sha",
    GITHUB_TOKEN: "t",
  };

  it("asks GitHub with the job's token and prints why it ends", async () => {
    // The head alone would look like a release: the command has to hand over the merge candidate.
    const read = api({ headVersion: "1.1.0", runs: [{ status: "completed" }] });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url) => {
        const body = await read(url.replace("https://api.github.com", ""));
        return { ok: true, status: 200, json: async () => body };
      }),
    );
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    await expect(main(env, clock())).resolves.toBe(0);
    expect(log).toHaveBeenCalledWith("The required macOS jobs of this head ask for no more Macs.");
    expect(globalThis.fetch.mock.calls[0][1].headers.authorization).toBe("Bearer t");
  });

  it("refuses a call without the change to wait for", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await expect(main({ ...env, HEAD_SHA: "" })).resolves.toBe(2);
    expect(error).toHaveBeenCalledOnce();
  });
});

describe("the boundary workflow", () => {
  const workflow = parse(
    readFileSync(
      new URL("../../.github/workflows/macos-native-boundary.yml", import.meta.url),
      "utf8",
    ),
  );

  it("replaces the run of an older head of a pull request, and no other run", () => {
    expect(workflow.concurrency).toEqual({
      group:
        "macos-native-boundary-${{ github.event_name == 'pull_request' && github.event.pull_request.number || github.run_id }}",
      "cancel-in-progress": "${{ github.event_name == 'pull_request' }}",
    });
  });

  it("waits on Linux for a pull request only, and proves whatever the wait ends as", () => {
    const first = workflow.jobs["required-mac-jobs"];
    expect(first.if).toBe("github.event_name == 'pull_request'");
    expect(first["runs-on"]).toBe("ubuntu-latest");
    // The release calls this workflow and grants it no more than this.
    expect(first.permissions).toEqual({ contents: "read" });
    expect(first["timeout-minutes"]).toBeGreaterThan(60);
    expect(first.steps.at(-1)).toMatchObject({
      run: "node scripts/wait-for-required-mac-jobs.mjs",
      env: {
        BASE_SHA: "${{ github.event.pull_request.base.sha }}",
        HEAD_SHA: "${{ github.event.pull_request.head.sha }}",
        GITHUB_TOKEN: "${{ github.token }}",
      },
    });
    const proofs = workflow.jobs["native-boundary"];
    expect(proofs.needs).toContain("required-mac-jobs");
    // `!cancelled()` starts it after a skipped or failed wait alike.
    expect(proofs.if).toBe("${{ !cancelled() && needs.nightly-need.outputs.proven != 'true' }}");
  });
});
