import type { GitDeliveryObservationRead } from "@oscharko-dev/keiko-contracts/runtime/github-connectors";

type JsonRow = Readonly<Record<string, unknown>>;
type Selection = readonly (string | readonly [name: string, field: string])[];

function row(value: unknown): JsonRow | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as JsonRow)
    : undefined;
}

function read(value: unknown, path: string): unknown {
  let selected = value;
  for (const part of path.split(".")) selected = row(selected)?.[part];
  return selected ?? null;
}

function select(value: unknown, selection: Selection): JsonRow {
  return Object.fromEntries(
    selection.map((field) => {
      const [name, path] = typeof field === "string" ? [field, field] : field;
      return [name, read(value, path)];
    }),
  );
}

function list(value: unknown, project: (item: unknown) => unknown): readonly unknown[] | undefined {
  return Array.isArray(value) ? value.map(project) : undefined;
}

function counted(value: unknown, key: string, project: (item: unknown) => unknown): JsonRow {
  return {
    total: read(value, "total_count"),
    values: list(read(value, key), project),
  };
}

const IDENTITY = [
  "number",
  ["externalId", "node_id"],
  ["url", "html_url"],
  ["repository", "base.repo.full_name"],
  ["headRepository", "head.repo.full_name"],
  ["headRef", "head.ref"],
  ["headSha", "head.sha"],
  ["baseRef", "base.ref"],
  ["baseSha", "base.sha"],
  "state",
  ["isDraft", "draft"],
] as const satisfies Selection;

const CHECK_COMMON = [
  "id",
  "name",
  ["headSha", "head_sha"],
  ["appId", "app.id"],
  "status",
  "conclusion",
  ["suiteId", "check_suite.id"],
  ["annotationCount", "output.annotations_count"],
] as const satisfies Selection;

const CHECK_LIST = [
  ...CHECK_COMMON,
  ["startedAt", "started_at"],
  ["completedAt", "completed_at"],
] as const satisfies Selection;

const RUN_COMMON = [
  "id",
  ["workflowId", "workflow_id"],
  "path",
  ["headSha", "head_sha"],
  "event",
  "status",
  "conclusion",
  ["runAttempt", "run_attempt"],
  ["repositoryId", "repository.id"],
  ["headRepositoryId", "head_repository.id"],
  ["createdAt", "created_at"],
  ["updatedAt", "updated_at"],
] as const satisfies Selection;

function workflowRun(value: unknown, failure: boolean): JsonRow {
  const identity = select(value, RUN_COMMON);
  return {
    ...identity,
    pullRequests: list(read(value, "pull_requests"), (pull) =>
      select(pull, ["number", ["headSha", "head.sha"], ["baseSha", "base.sha"]]),
    ),
    referencedWorkflows: list(read(value, "referenced_workflows") ?? [], (workflow) =>
      select(workflow, ["path", "sha", "ref"]),
    ),
    ...(failure ? select(value, ["url", ["repository", "repository.full_name"]]) : {}),
  };
}

function pullRequest(value: unknown): JsonRow {
  return {
    identity: select(value, IDENTITY),
    ...select(value, [
      ["repositoryId", "base.repo.id"],
      "mergeable",
      ["mergeState", "mergeable_state"],
      "merged",
    ]),
  };
}

function ciProtection(value: unknown): JsonRow {
  return {
    checks: read(value, "required_status_checks"),
    reviewCount: read(value, "required_pull_request_reviews.required_approving_review_count") ?? 0,
    strict: read(value, "required_status_checks.strict") ?? false,
  };
}

const CI_PROJECTIONS: Readonly<
  Record<Extract<GitDeliveryObservationRead, { kind: "ci" }>["view"], (value: unknown) => unknown>
> = {
  "pull-request": pullRequest,
  branch: (value) => select(value, ["name", "protected", ["sha", "commit.sha"]]),
  "branch-protection": ciProtection,
  "branch-rules": (value) =>
    list(value, (rule) =>
      select(rule, ["type", "ruleset_id", "ruleset_source_type", "parameters"]),
    ),
  "check-runs": (value) => counted(value, "check_runs", (check) => select(check, CHECK_LIST)),
  "commit-statuses": (value) =>
    list(value, (status) =>
      select(status, [
        "id",
        "context",
        "state",
        ["creatorId", "creator.id"],
        ["createdAt", "created_at"],
        ["updatedAt", "updated_at"],
      ]),
    ),
  "workflow-runs": (value) => counted(value, "workflow_runs", (run) => workflowRun(run, false)),
  reviews: (value) =>
    list(value, (review) =>
      select(review, [
        "id",
        ["userId", "user.id"],
        "state",
        ["commitSha", "commit_id"],
        ["submittedAt", "submitted_at"],
      ]),
    ),
};

function job(value: unknown): JsonRow {
  return {
    ...select(value, [
      "id",
      "url",
      ["runId", "run_id"],
      ["headSha", "head_sha"],
      "name",
      "status",
      "conclusion",
    ]),
    steps: list(read(value, "steps"), (step) =>
      select(step, ["number", "name", "status", "conclusion"]),
    ),
  };
}

const FAILURE_PROJECTIONS: Readonly<
  Record<
    Extract<GitDeliveryObservationRead, { kind: "failure" }>["view"],
    (value: unknown) => unknown
  >
> = {
  "check-run": (value) =>
    select(value, [
      ...CHECK_COMMON,
      "url",
      ["title", "output.title"],
      ["summary", "output.summary"],
      ["text", "output.text"],
    ]),
  annotations: (value) =>
    list(value, (annotation) =>
      select(annotation, [
        "path",
        ["startLine", "start_line"],
        ["endLine", "end_line"],
        ["level", "annotation_level"],
        "title",
        "message",
        ["details", "raw_details"],
      ]),
    ),
  "workflow-run": (value) => workflowRun(value, true),
  jobs: (value) => counted(value, "jobs", job),
};

/** Transport responses pass through fixed projections before the Git Delivery validators. */
export function projectGitHubDeliveryObservation(
  operation: Exclude<GitDeliveryObservationRead, { kind: "journey" }>,
  body: unknown,
): unknown;
export function projectGitHubDeliveryObservation(
  operation: GitDeliveryObservationRead,
  body: unknown,
  repositoryId: number,
): unknown;
export function projectGitHubDeliveryObservation(
  operation: GitDeliveryObservationRead,
  body: unknown,
  repositoryId?: number,
): unknown {
  switch (operation.kind) {
    case "ci":
      return CI_PROJECTIONS[operation.view](body);
    case "failure":
      return FAILURE_PROJECTIONS[operation.view](body);
    case "workflow-repository":
      return select(body, ["id", ["repository", "full_name"]]);
    case "workflow-revision":
      return select(body, ["sha"]);
    case "journey":
      return repositoryId !== undefined && read(body, "data.repository.databaseId") === repositoryId
        ? body
        : undefined;
  }
}
