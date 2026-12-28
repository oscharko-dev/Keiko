import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";
import { parse } from "yaml";

import { alreadyProven, main, needOf } from "../resolve-nightly-need.mjs";

const ROOT = resolve(import.meta.dirname, "../..");
const SHA = "a".repeat(40);
const run = (over = {}) => ({
  id: 1,
  head_branch: "dev",
  head_sha: SHA,
  event: "schedule",
  status: "completed",
  conclusion: "success",
  run_started_at: "2026-12-23T13:37:00Z",
  ...over,
});
const asked = (runs, over = {}) =>
  alreadyProven({ runs, sha: SHA, runId: "99", attempt: "1", ...over });

afterEach(() => vi.restoreAllMocks());

describe("resolve-nightly-need", () => {
  it("skips only after a green last run of this very commit", () => {
    expect(asked([run()])).toBe(true);
    expect(asked([run({ event: "workflow_dispatch" })])).toBe(true);
  });

  it.each([
    ["no run yet", []],
    ["an unreadable list", undefined],
    ["another commit", [run({ head_sha: "b".repeat(40) })]],
    ["a red last run", [run({ conclusion: "failure" })]],
    ["a cancelled last run", [run({ conclusion: "cancelled" })]],
    ["a pull request's run only", [run({ event: "pull_request" })]],
    ["a run of another branch", [run({ head_branch: "feature" })]],
    [
      "a red run after the green one",
      [run(), run({ id: 2, conclusion: "failure", run_started_at: "2026-12-23T18:00:00Z" })],
    ],
    ["only this run itself", [run({ id: 99 })]],
    [
      "an older run still open beside a newer green one",
      [
        run({
          id: 2,
          status: "in_progress",
          conclusion: null,
          run_started_at: "2026-12-23T08:00:00Z",
        }),
        run(),
      ],
    ],
    [
      "a run still in flight beside a green one",
      [
        run(),
        run({
          id: 2,
          status: "in_progress",
          conclusion: null,
          run_started_at: "2026-12-23T18:00:00Z",
        }),
      ],
    ],
  ])("runs after %s", (_case, runs) => {
    expect(asked(runs)).toBe(false);
  });

  it("runs on a repeated attempt", () => {
    expect(asked([run()], { attempt: "2" })).toBe(false);
  });

  const env = {
    GITHUB_API_URL: "https://api.example.test",
    GITHUB_REPOSITORY: "o/r",
    GITHUB_TOKEN: "t",
    GITHUB_SHA: SHA,
    GITHUB_RUN_ID: "99",
    GITHUB_RUN_ATTEMPT: "1",
  };
  const answer =
    (body, ok = true) =>
    () =>
      Promise.resolve({ ok, status: ok ? 200 : 502, json: () => Promise.resolve(body) });

  it("asks GitHub for the workflow's runs on dev", async () => {
    const request = vi.fn(answer({ workflow_runs: [run()] }));
    await expect(needOf("x.yml", env, request)).resolves.toMatchObject({ proven: true });
    expect(request.mock.calls[0][0]).toBe(
      "https://api.example.test/repos/o/r/actions/workflows/x.yml/runs?branch=dev&per_page=50",
    );
  });

  it("asks without the token where the token may not list runs", async () => {
    const refused = () => Promise.resolve({ ok: false, status: 403 });
    const request = vi
      .fn()
      .mockImplementationOnce(refused)
      .mockImplementationOnce(answer({ workflow_runs: [run()] }));
    await expect(needOf("x.yml", env, request)).resolves.toMatchObject({ proven: true });
    expect(request.mock.calls[1][1].headers).not.toHaveProperty("authorization");
  });

  it("says why a repeated attempt runs, although the commit is proven", async () => {
    const again = { ...env, GITHUB_RUN_ATTEMPT: "2" };
    const request = answer({ workflow_runs: [run()] });
    await expect(needOf("x.yml", again, request)).resolves.toEqual({
      proven: false,
      line: "This is a repeated attempt of x.yml; it runs.",
    });
  });

  it("runs when GitHub cannot be asked", async () => {
    for (const request of [answer({}, false), () => Promise.reject(new Error("offline"))]) {
      await expect(needOf("x.yml", env, request)).resolves.toMatchObject({ proven: false });
    }
  });

  it("writes the answer for the workflow and refuses a missing name", async () => {
    const folder = mkdtempSync(join(tmpdir(), "keiko-need-"));
    const output = join(folder, "out");
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(globalThis, "fetch").mockImplementation(answer({ workflow_runs: [] }));
    try {
      await expect(main(["x.yml"], { ...env, GITHUB_OUTPUT: output })).resolves.toBe(0);
      expect(readFileSync(output, "utf8")).toBe("proven=false\n");
      await expect(main([], env)).resolves.toBe(2);
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });
});

describe.each([
  ["macos-native-boundary.yml", "native-boundary", "nightly-need"],
  ["windows-governed-checks.yml", "governed-checks", "nightly-need"],
])("the nightly start of %s", (file, job, needs) => {
  const workflow = parse(readFileSync(join(ROOT, ".github/workflows", file), "utf8"));

  it("asks only on the schedule, and runs whenever it got no yes", () => {
    const need = workflow.jobs["nightly-need"];
    expect(need.if).toBe("github.event_name == 'schedule'");
    expect(need.steps.at(-1).run).toBe(`node scripts/resolve-nightly-need.mjs ${file}`);
    const admission = file === "windows-governed-checks.yml";
    const original = "!cancelled() && needs.nightly-need.outputs.proven != 'true'";
    const when = admission
      ? "!cancelled() && !contains(needs.input-plan.outputs.omitted, ',governed-checks,') && needs.nightly-need.outputs.proven != 'true'"
      : original;
    expect(workflow.jobs[job].needs).toEqual(admission ? [needs, "input-plan"] : needs);
    expect(workflow.jobs[job].if).toBe("${{ " + when + " }}");
  });
});
