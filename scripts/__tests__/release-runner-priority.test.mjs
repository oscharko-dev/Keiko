import { readFileSync } from "node:fs";
import { URLSearchParams } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { cancelCompetingRuns, RELEASE_RUNNER_LABELS } from "../release-runner-priority.mjs";

const repository = "owner/repo";
const head = "1".repeat(40);
const root = `repos/${repository}`;

function run(id, event, details = {}) {
  return {
    id,
    event,
    status: "in_progress",
    repository: { full_name: repository },
    head_sha: head,
    pull_requests: [{ number: id }],
    ...details,
  };
}

function fixture(runs, overrides = {}) {
  const cancelled = [];
  const jobs = (id) => [{ status: "queued", labels: ["windows-2025"], ...overrides.jobs?.[id] }];
  const read = (path) => {
    if (path.includes("/actions/runs?")) {
      const params = new URLSearchParams(path.split("?")[1]);
      return {
        workflow_runs: runs.filter(
          (entry) => entry.event === params.get("event") && entry.status === params.get("status"),
        ),
      };
    }
    const jobId = /\/runs\/(\d+)\/jobs/u.exec(path)?.[1];
    if (jobId) return { jobs: jobs(jobId) };
    const number = Number(path.split("/").at(-1));
    return {
      number,
      state: "open",
      head: { sha: head },
      base: { repo: { full_name: repository } },
      ...overrides.pulls?.[number],
    };
  };
  const count = cancelCompetingRuns({
    repository,
    releaseRunId: 99,
    read,
    cancel(path) {
      cancelled.push(path);
      return true;
    },
  });
  return { count, cancelled };
}

it("uses the tag build's free hosted labels and leaves the build independent of cancellation", () => {
  const tag = parse(readFileSync(".github/workflows/portable-assets.yml", "utf8"));
  const native = parse(
    readFileSync(".github/workflows/coding-workbench-customer-shape.yml", "utf8"),
  );
  const targetLabels = native.jobs["qualify-npm-runtime"].strategy.matrix.include.map(
    ({ runner }) => runner,
  );
  expect(new Set(RELEASE_RUNNER_LABELS)).toEqual(
    new Set([tag.jobs.assemble["runs-on"], ...targetLabels]),
  );
  expect(tag.jobs["prioritize-release"]["runs-on"]).toBe("ubuntu-slim");
  expect(tag.jobs["prioritize-release"].permissions.actions).toBe("write");
  for (const [id, job] of Object.entries(tag.jobs)) {
    if (id !== "prioritize-release") expect(job.permissions?.actions).not.toBe("write");
    expect([job.needs].flat()).not.toContain("prioritize-release");
  }
});

describe("release runner cancellation", () => {
  it("clears schedules and closed or superseded PR runs on the same labels", () => {
    const result = fixture([run(1, "schedule"), run(2, "pull_request"), run(3, "pull_request")], {
      pulls: { 2: { state: "closed" }, 3: { head: { sha: "2".repeat(40) } } },
    });
    expect(result.count).toBe(3);
    expect(result.cancelled).toEqual([1, 2, 3].map((id) => `${root}/actions/runs/${id}/cancel`));
  });

  it("leaves current, ambiguous, unrelated, completed and other-label work alone", () => {
    const result = fixture(
      [
        run(1, "pull_request"),
        run(2, "pull_request", { pull_requests: [] }),
        run(3, "schedule", { repository: { full_name: "other/repo" } }),
        run(4, "schedule", { status: "completed" }),
        run(5, "schedule"),
        run(6, "workflow_dispatch"),
        run(99, "schedule"),
      ],
      { jobs: { 5: { labels: ["custom-runner"] } } },
    );
    expect(result).toEqual({ count: 0, cancelled: [] });
  });
});
