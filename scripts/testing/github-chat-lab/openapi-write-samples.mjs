import {
  githubWriteOperations,
  gitHubReviewWriteWire,
} from "@oscharko-dev/keiko-connectors/github-provider";

// Vary accepted inputs at the registry boundary. The transport builds the actual method,
// endpoint, translated body names and omission of optional fields.
const repositoryId = 837;
const number = 151;
const head = "b".repeat(40);
const branch = "fixture-ref";
const VALUES = {
  repository: "fixture/project",
  number,
  title: "title",
  body: "body",
  state: "open",
  assignees: ["assignee"],
  labels: ["label"],
  reviewers: ["reviewer"],
  teamReviewers: ["team"],
  milestone: 1,
  branch,
  head: "source",
  base: "target",
  draft: true,
  commit: head,
  threadId: "PRRT_fixture",
  strategy: "squash",
  tag: "v1.0.0",
  target: "target",
  prerelease: false,
  releaseId: 4101,
  runId: 9101,
};

function declaredArguments(schema, keys) {
  return Object.fromEntries(
    keys.map((key) => {
      if (!Object.hasOwn(VALUES, key) || !Object.hasOwn(schema.properties, key))
        throw new TypeError("GitHub OpenAPI inventory failed (missing-write-input)");
      return [key, VALUES[key]];
    }),
  );
}

// A publication is encoded only with the approval its card binds: a new tag is created at the
// approved commit, an existing tag stays where it is.
const APPROVED_RELEASE = {
  tag: VALUES.tag,
  title: VALUES.title,
  body: VALUES.body,
  prerelease: VALUES.prerelease,
  commit: head,
};

function approvals(tool) {
  if (tool === "github.rerun-failed-jobs") return [{ rerun: { head, attempt: 1 } }];
  if (tool !== "github.publish-release") return [{}];
  return [false, true].map((tagExists) => ({
    approvedRelease: { ...APPROVED_RELEASE, tagExists },
  }));
}

function samplesFor(operation) {
  const { tool, declaration } = operation;
  if (tool === "github.merge-pull-request")
    return [{ kind: "merge-pull", repositoryId, number, head, strategy: "squash" }];
  const schema = declaration.descriptor.inputSchema;
  const alternatives = schema.anyOf ?? [{ required: [] }];
  const variants = [
    Object.keys(schema.properties),
    ...alternatives.map((item) => [...schema.required, ...item.required]),
  ];
  return variants.flatMap((keys) =>
    approvals(tool).map((approval) => ({
      kind: "everyday",
      tool,
      repositoryId,
      args: declaredArguments(schema, keys),
      nodeId: "PR_fixture",
      ...approval,
    })),
  );
}

function nativeIdentity(wire) {
  const root = `/repositories/${String(repositoryId)}`;
  if (!wire.path.startsWith(root + "/"))
    throw new TypeError("GitHub OpenAPI inventory failed (unscoped-write)");
  const tail = wire.path
    .slice(root.length)
    .replace(`/issues/${String(number)}`, "/issues/{issue_number}")
    .replace(`/pulls/${String(number)}`, "/pulls/{pull_number}")
    .replace("/comments/211/replies", "/comments/{comment_id}/replies")
    .replace(`/git/refs/heads/${branch}`, "/git/refs/{ref}")
    .replace(`/releases/${String(VALUES.releaseId)}`, "/releases/{release_id}")
    .replace(`/actions/runs/${String(VALUES.runId)}/`, "/actions/runs/{run_id}/");
  return `${wire.method} /repos/{owner}/{repo}${tail}`;
}

export function productionRestWrites() {
  const rows = new Map();
  const review = { repositoryId, number, head, event: "COMMENT", body: "body" };
  const requests = [
    ...githubWriteOperations.flatMap(samplesFor),
    {
      ...review,
      kind: "create-review",
      comments: [{ path: "file", line: 2, side: "RIGHT", body: "body" }],
    },
    { ...review, kind: "reply-review-comment", comment: 211 },
  ];
  for (const request of requests) {
    const wire = gitHubReviewWriteWire(request);
    if (!wire) throw new TypeError("GitHub OpenAPI inventory failed (missing-write-wire)");
    if (wire.graphql === true) continue;
    const identity = nativeIdentity(wire);
    const bodies = rows.get(identity) ?? [];
    bodies.push(wire.body === undefined ? undefined : JSON.parse(wire.body));
    rows.set(identity, bodies);
  }
  return rows;
}
