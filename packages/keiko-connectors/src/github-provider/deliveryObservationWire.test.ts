import { describe, expect, it } from "vitest";
import type { GitDeliveryObservationRead } from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import { githubDeliveryObservationRequest } from "./deliveryObservationWire.js";
import { projectGitHubDeliveryObservation } from "./deliveryObservationProjection.js";

const REPO = { id: 21, owner: "Team", name: "Project" };
const HEAD = "a".repeat(40);
const CI = {
  kind: "ci",
  repository: "team/project",
  view: "check-runs",
  pull: "23",
  branch: "work/dev",
  head: HEAD,
  page: 2,
} as const satisfies GitDeliveryObservationRead;

describe("Git Delivery observation operations", () => {
  it("uses the immutable repository and bounded exact revision for paginated checks", () => {
    const operation = githubDeliveryObservationRequest(REPO, CI);
    expect(operation).toMatchObject({
      kind: "rest",
      path: `/repositories/21/commits/${HEAD}/check-runs`,
    });
    expect(operation?.kind === "rest" && Object.fromEntries(operation.query)).toEqual({
      filter: "all",
      per_page: "100",
      page: "2",
    });
    expect(githubDeliveryObservationRequest(REPO, { ...CI, page: 6 })).toBeUndefined();
    expect(
      githubDeliveryObservationRequest(REPO, { ...CI, head: "refs/heads/main" }),
    ).toBeUndefined();
  });

  it.each([
    ["pull-request", "/pulls/23", {}],
    ["branch", "/branches/work%2Fdev", {}],
    ["branch-protection", "/branches/work%2Fdev/protection", {}],
    ["branch-rules", "/rules/branches/work%2Fdev", { per_page: "100", page: "2" }],
    ["check-runs", `/commits/${HEAD}/check-runs`, { filter: "all", per_page: "100", page: "2" }],
    ["commit-statuses", `/commits/${HEAD}/statuses`, { per_page: "100", page: "2" }],
    ["workflow-runs", "/actions/runs", { head_sha: HEAD, per_page: "100", page: "2" }],
    ["reviews", "/pulls/23/reviews", { per_page: "100", page: "2" }],
  ] as const)("addresses the %s view at its fixed GitHub endpoint", (view, path, query) => {
    const operation = githubDeliveryObservationRequest(REPO, { ...CI, view });
    expect(operation).toMatchObject({ kind: "rest", accept: "json" });
    expect(operation?.kind === "rest" && operation.path).toBe(`/repositories/21${path}`);
    expect(operation?.kind === "rest" && Object.fromEntries(operation.query)).toEqual(query);
  });

  it.each([
    ["check-run", "/check-runs/77", {}],
    ["annotations", "/check-runs/77/annotations", { per_page: "50", page: "2" }],
    ["workflow-run", "/actions/runs/77", {}],
    ["jobs", "/actions/runs/77/attempts/3/jobs", { per_page: "50", page: "2" }],
  ] as const)("addresses the %s failure view at its fixed GitHub endpoint", (view, path, query) => {
    const operation = githubDeliveryObservationRequest(REPO, {
      kind: "failure",
      repository: "team/project",
      view,
      id: 77,
      attempt: 3,
      page: 2,
    });
    expect(operation?.kind === "rest" && operation.path).toBe(`/repositories/21${path}`);
    expect(operation?.kind === "rest" && Object.fromEntries(operation.query)).toEqual(query);
  });

  it.each([
    ["a zero pull number", { pull: "0" }],
    ["a pull number with a leading zero", { pull: "01" }],
    ["a pull number that is not a number", { pull: "23/merge" }],
    ["an abbreviated head", { head: "a".repeat(7) }],
    ["an uppercase head", { head: "A".repeat(40) }],
    ["a branch that walks out of its path", { branch: "../main" }],
    ["a branch with a space", { branch: "work dev" }],
    ["page zero", { page: 0 }],
    ["a fractional page", { page: 1.5 }],
    ["a page past the bound", { page: 6 }],
    ["a view GitHub is not asked for", { view: "issues" }],
  ])("builds no check read for %s", (_label, change) => {
    const read = { ...CI, ...change } as GitDeliveryObservationRead;
    expect(githubDeliveryObservationRequest(REPO, read)).toBeUndefined();
  });

  it.each([
    ["a zero run", { id: 0 }],
    ["a negative attempt", { attempt: -1 }],
    ["a third failure page", { page: 3 }],
    ["page zero", { page: 0 }],
    ["a view GitHub is not asked for", { view: "logs" }],
  ])("builds no failure read for %s", (_label, change) => {
    const read = {
      kind: "failure",
      repository: "team/project",
      view: "annotations",
      id: 77,
      attempt: 3,
      page: 1,
      ...change,
    } as GitDeliveryObservationRead;
    expect(githubDeliveryObservationRequest(REPO, read)).toBeUndefined();
  });

  it("refuses workflow repository lookups outside the authorized repository", () => {
    expect(
      githubDeliveryObservationRequest(REPO, {
        kind: "workflow-repository",
        repository: REPO.owner + "/" + REPO.name,
        id: 56,
      }),
    ).toBeUndefined();
  });

  it("fixes the journey query variables to the verified repository instead of the request name", () => {
    const op = {
      kind: "journey",
      repository: "team/project",
      pull: 23,
      issue: 22,
      cursor: "AABB_==",
    } as const;
    expect(githubDeliveryObservationRequest(REPO, op)).toEqual({
      kind: "delivery-journey",
      variables: { owner: "Team", name: "Project", pr: 23, issue: 22, cursor: "AABB_==" },
    });
    expect(
      githubDeliveryObservationRequest(REPO, { ...op, cursor: "query { viewer }" }),
    ).toBeUndefined();
    expect(
      githubDeliveryObservationRequest(REPO, { ...op, repository: "other/project" }),
    ).toBeUndefined();
  });

  it("projects journey pages only for the immutable repository ID bound to the workspace", () => {
    const journey = {
      kind: "journey",
      repository: "team/project",
      pull: 23,
      issue: 22,
      cursor: undefined,
    } as const;
    const bound = {
      data: {
        repository: { nameWithOwner: "Team/Project", databaseId: REPO.id },
      },
    };
    expect(projectGitHubDeliveryObservation(journey, bound, REPO.id)).toBe(bound);
    const continuation = { ...journey, cursor: "AABB_==" };
    for (const id of [REPO.id + 1, String(REPO.id), null, undefined]) {
      const replacement = {
        data: { repository: { nameWithOwner: "Team/Project", databaseId: id } },
      };
      expect(projectGitHubDeliveryObservation(journey, replacement, REPO.id)).toBeUndefined();
      expect(projectGitHubDeliveryObservation(continuation, replacement, REPO.id)).toBeUndefined();
    }
  });

  it("projects check identity and status while excluding its native diagnostic text", () => {
    expect(
      projectGitHubDeliveryObservation(CI, {
        total_count: 1,
        check_runs: [
          {
            id: 123,
            name: "lint",
            head_sha: HEAD,
            status: "completed",
            conclusion: "success",
            app: { id: 5 },
            check_suite: { id: 33 },
            output: { annotations_count: 2, summary: "body" },
          },
        ],
      }),
    ).toEqual({
      total: 1,
      values: [
        {
          id: 123,
          name: "lint",
          headSha: HEAD,
          status: "completed",
          conclusion: "success",
          appId: 5,
          suiteId: 33,
          annotationCount: 2,
          startedAt: null,
          completedAt: null,
        },
      ],
    });
  });
});
