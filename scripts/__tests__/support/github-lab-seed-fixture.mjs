import { Buffer } from "node:buffer";
import { URL } from "node:url";
import { CHECK_NAMES } from "../../testing/github-chat-lab/fixtures.mjs";

export const SYNTHETIC_LAB = {
  id: 401,
  full_name: "example-team/synthetic-lab-reset",
  private: true,
  description: "Synthetic GitHub connector qualification lab",
  archived: false,
  fork: false,
  default_branch: "main",
  permissions: { pull: true, push: true },
};
export const AUTHOR_TOKEN = "synthetic-author-fixture-token";
export const REVIEWER_TOKEN = "synthetic-reviewer-fixture-token";
const AUTHOR = { id: 201, login: "fixture-author" };
const REVIEWER = { id: 202, login: "fixture-reviewer" };
/** The identity GitHub gives pull requests that a repository workflow opens. */
export const ACTIONS_BOT = { id: 203, login: "github-actions[bot]", type: "Bot" };
const ACTIONS_BOT_ROUTE = "/users/github-actions%5Bbot%5D";
const AUTHOR_WORKFLOW = "keiko-lab-author.yml/";
const ROOT = `/repos/${SYNTHETIC_LAB.full_name}`;
const SHA = (n) => n.toString(16).padStart(40, "0");
const BASE = SHA(1);
const EMPTY_TREE = SHA(2);
const ok = (payload, status = 200) => globalThis.Response.json(payload, { status });
const missing = () => ok({ message: "Synthetic object absent" }, 404);

function actorFor(headers) {
  const authorization = new globalThis.Headers(headers).get("authorization");
  if (authorization === `Bearer ${AUTHOR_TOKEN}`) return AUTHOR;
  if (authorization === `Bearer ${REVIEWER_TOKEN}`) return REVIEWER;
  throw new Error("Unscripted fixture actor");
}

function createData() {
  let counter = 2;
  return {
    sha: () => SHA(++counter),
    files: new Map(),
    refs: new Map([["main", BASE]]),
    commits: new Map([[BASE, { tree: { sha: EMPTY_TREE }, parents: [] }]]),
    trees: new Map([[EMPTY_TREE, []]]),
    pulls: new Map(),
    statuses: new Map(),
    checks: new Map(),
    authorDispatches: [],
    authorRuns: [],
    lateAuthorRuns: new Map(),
    // Tests replace these to script a foreign pull-request owner or a malformed bot account.
    actionsBot: ACTIONS_BOT,
    workflowIdentity: ACTIONS_BOT,
    authorWorkflowMissing: false,
    interruption: undefined,
  };
}

function nextResponse(value) {
  return value === undefined ? missing() : ok(value);
}

function interrupted(data, key) {
  if (data.interruption !== key) return false;
  data.interruption = undefined;
  return true;
}

function readContent(data, path, ref) {
  if (ref === "main") return data.files.get(path);
  const tree = data.commits.get(ref)?.tree.sha;
  const text = data.trees.get(tree)?.find((file) => file.path === path)?.content;
  return text === undefined
    ? undefined
    : { encoding: "base64", content: Buffer.from(text).toString("base64") };
}

function contents(data, path, request) {
  if (request.method === "GET")
    return nextResponse(readContent(data, path, request.url.searchParams.get("ref")));
  const prior = data.files.get(path);
  data.files.set(path, { sha: data.sha(), encoding: "base64", content: request.body.content });
  return ok({}, prior === undefined ? 201 : 200);
}

function gitObject(data, path, request) {
  const { method, body } = request;
  if (method === "GET") return readGitObject(data, path);
  if (path === "refs") {
    data.refs.set(body.ref.replace(/^refs\/heads\//u, ""), body.sha);
    return ok({}, 201);
  }
  if (path === "blobs") return ok({ sha: data.sha() }, 201);
  if (path === "trees") {
    const sha = data.sha();
    data.trees.set(sha, body.tree);
    return ok({ sha }, 201);
  }
  if (path === "commits") {
    const sha = data.sha();
    data.commits.set(sha, {
      tree: { sha: body.tree },
      parents: body.parents.map((parent) => ({ sha: parent })),
      message: body.message,
    });
    return ok({ sha }, 201);
  }
  return moveHead(data, path, body);
}

function readGitObject(data, path) {
  if (path.startsWith("commits/")) return nextResponse(data.commits.get(path.slice(8)));
  if (!path.startsWith("ref/heads/")) throw new Error("Unscripted git read");
  const sha = data.refs.get(path.slice(10));
  return nextResponse(sha === undefined ? undefined : { object: { sha } });
}

function moveHead(data, path, body) {
  const branch = path.slice("refs/heads/".length);
  if (!path.startsWith("refs/heads/") || body.force !== false)
    throw new Error("Unscripted git write");
  data.refs.set(branch, body.sha);
  // GitHub may still report the previous head right after it accepted the ref update.
  const lagging = interrupted(data, "head-lag");
  for (const pull of data.pulls.values()) {
    if (pull.head.ref !== branch) continue;
    if (lagging) data.laggingHead = { number: pull.number, sha: pull.head.sha };
    pull.head.sha = body.sha;
  }
  return ok({});
}

function createPull(data, { actor, body }) {
  const sha = data.refs.get(body.head);
  const number = 1 + data.pulls.size;
  const tree = data.commits.get(sha)?.tree.sha;
  // A reviewer credential never opens a fixture: GitHub would make that pull request its own.
  if (![AUTHOR.id, ACTIONS_BOT.id].includes(actor.id) || tree === undefined)
    throw new Error("Unscripted pull creation");
  const pull = {
    number,
    title: body.title,
    body: body.body,
    user: actor,
    state: "open",
    draft: body.draft,
    mergeable: true,
    merged: false,
    node_id: `P_${String(number)}`,
    head: { sha, ref: body.head, repo: SYNTHETIC_LAB },
    changed_files: data.trees.get(tree).length,
    reviews: [],
    comments: [],
    threads: [],
    requested: [],
  };
  data.pulls.set(number, pull);
  return ok(pull, 201);
}

function pullList(data, request) {
  if (request.method === "POST") return createPull(data, request);
  const head = request.url.searchParams.get("head");
  if (head === null) return ok([...data.pulls.values()]);
  const [owner, branch] = head.split(":");
  if (owner !== SYNTHETIC_LAB.full_name.split("/")[0]) throw new Error("Unscripted pull selector");
  finishLateAuthorRun(data, branch);
  return ok([...data.pulls.values()].filter((pull) => pull.head.ref === branch));
}

function review(data, pull, request) {
  const { body, actor, method } = request;
  if (method === "GET") return ok(pull.reviews);
  const state = { APPROVE: "APPROVED", COMMENT: "COMMENTED", REQUEST_CHANGES: "CHANGES_REQUESTED" };
  if (body.commit_id !== pull.head.sha) throw new Error("Unscripted review commit");
  // GitHub refuses an approval or a change request on one's own pull request.
  if (["APPROVE", "REQUEST_CHANGES"].includes(body.event) && actor.id === pull.user.id)
    return ok({ message: "Synthetic own pull request" }, 422);
  const value = { user: actor, state: state[body.event] ?? "PENDING" };
  pull.reviews.push(value);
  for (const comment of body.comments ?? []) {
    pull.threads.push({
      id: data.sha(),
      isResolved: false,
      comments: { nodes: [{ body: comment.body }] },
    });
  }
  return ok(value);
}

function pullActions(data, pull, path, request) {
  if (path === "merge") return mergePull(data, pull, request.body);
  if (path === "reviews") return review(data, pull, request);
  if (path === "requested_reviewers") return requestReview(pull, request);
  if (path === "files") return ok(Array.from({ length: 20 }, () => ({})));
  if (path !== undefined) throw new Error("Unscripted pull subroute");
  if (request.accept === "application/vnd.github.diff") return ok({}, 406);
  if (request.method === "PATCH") pull.state = request.body.state;
  return request.method === "GET" ? readPull(data, pull) : ok(pull);
}

function readPull(data, pull) {
  if (data.laggingHead?.number !== pull.number) return ok(pull);
  const { sha } = data.laggingHead;
  data.laggingHead = undefined;
  return ok({ ...pull, head: { ...pull.head, sha } });
}

function mergePull(data, pull, body) {
  if (interrupted(data, "merge")) return ok({}, 503);
  if (body.sha !== pull.head.sha) return ok({}, 409);
  pull.merged = true;
  pull.state = "closed";
  return ok({ merged: true });
}

function requestReview(pull, request) {
  if (request.method === "GET") return ok({ users: pull.requested });
  if (request.body.reviewers[0] !== REVIEWER.login) throw new Error("Unscripted reviewer");
  // GitHub refuses a review request addressed to the pull request's author.
  if (pull.user.id === REVIEWER.id) return ok({ message: "Synthetic author request" }, 422);
  pull.requested.push(REVIEWER);
  return ok({}, 201);
}

function graph(data, { query, variables }) {
  if (query.includes("LabReadbackThreads")) {
    const pull = data.pulls.get(variables.number);
    return ok({
      data: { repository: { pullRequest: { reviewThreads: { nodes: pull.threads } } } },
    });
  }
  if (query.includes("LabResolveThread")) {
    const thread = [...data.pulls.values()]
      .flatMap((pull) => pull.threads)
      .find(({ id }) => id === variables.id);
    thread.isResolved = true;
    return ok({ data: { resolveReviewThread: { thread: { isResolved: true } } } });
  }
  if (query.includes("LabPublishFixture")) {
    if (interrupted(data, "publish")) return ok({}, 503);
    const pull = [...data.pulls.values()].find((item) => item.node_id === variables.id);
    pull.draft = false;
    return ok({ data: { markPullRequestReadyForReview: { pullRequest: { isDraft: false } } } });
  }
  throw new Error("Unscripted GraphQL operation");
}

function checkFixture(data, body) {
  data.checks.set(body.inputs.head, [
    { name: CHECK_NAMES[0], status: "completed", conclusion: "success" },
    { name: CHECK_NAMES[1], status: "completed", conclusion: "failure" },
    { name: CHECK_NAMES[2], status: "queued", conclusion: null },
  ]);
  return new globalThis.Response(null, { status: 204 });
}

const ACCEPTED = () => new globalThis.Response(null, { status: 204 });
const STALLED_RUNS = { "author-run": "in_progress", "author-run-failed": "completed" };

function recordAuthorRun(data, head, status, conclusion) {
  const run = {
    id: data.authorRuns.length + 1,
    display_title: `keiko-lab-author ${head}`,
    status,
    conclusion,
    created_at: new Date().toISOString(),
  };
  data.authorRuns.push(run);
  return run;
}

/** A run that is still in progress when first observed and opens its pull request afterwards. */
function finishLateAuthorRun(data, head) {
  const late = data.lateAuthorRuns.get(head);
  if (late === undefined) return;
  if (late.polls > 0) {
    late.polls -= 1;
    return;
  }
  data.lateAuthorRuns.delete(head);
  Object.assign(late.run, { status: "completed", conclusion: "success" });
  createPull(data, { actor: data.workflowIdentity, body: late.pull });
}

/** Scripts a run that opens no pull request at dispatch: late, still running, or failed. */
function unfinishedAuthorRun(data, pull) {
  if (data.interruption === "author-run-late") {
    const run = recordAuthorRun(data, pull.head, "in_progress", null);
    data.lateAuthorRuns.set(pull.head, { run, pull, polls: 1 });
    return true;
  }
  const stalled = STALLED_RUNS[data.interruption];
  if (stalled === undefined) return false;
  recordAuthorRun(data, pull.head, stalled, stalled === "completed" ? "failure" : null);
  return true;
}

/** The author workflow runs with the repository's own identity and opens one pull request. */
function authorFixture(data, body) {
  if (data.authorWorkflowMissing || interrupted(data, "author-unregistered")) return missing();
  if (interrupted(data, "author-dispatch")) return ok({ message: "Synthetic refusal" }, 403);
  const { head, base, title, body: text, draft } = body.inputs;
  if (![head, base, title, text].every((value) => typeof value === "string"))
    throw new Error("Unscripted author workflow input");
  if (draft !== "true" && draft !== "false") throw new Error("Unscripted author workflow draft");
  data.authorDispatches.push(body.inputs);
  const pull = { head, base, title, body: text, draft: draft === "true" };
  if (unfinishedAuthorRun(data, pull)) return ACCEPTED();
  recordAuthorRun(data, head, "completed", "success");
  if (![...data.pulls.values()].some((entry) => entry.head.ref === head))
    createPull(data, { actor: data.workflowIdentity, body: pull });
  return ACCEPTED();
}

function authorWorkflow(data, path, request) {
  if (path === "dispatches") return authorFixture(data, request.body);
  if (path !== "runs" || request.method !== "GET") throw new Error("Unscripted author workflow");
  const since = request.url.searchParams.get("created");
  if (request.url.searchParams.get("event") !== "workflow_dispatch" || !since?.startsWith(">="))
    throw new Error("Unscripted author run query");
  return ok({ workflow_runs: data.authorRuns.filter((run) => run.created_at >= since.slice(2)) });
}

function workflowDispatch(data, path, request) {
  if (path.startsWith(AUTHOR_WORKFLOW))
    return authorWorkflow(data, path.slice(AUTHOR_WORKFLOW.length), request);
  return checkFixture(data, request.body);
}

function compare(data, path) {
  const [base, head] = path.split("...");
  let current = head;
  let ahead = 0;
  while (current !== base && current !== undefined) {
    current = data.commits.get(current)?.parents[0]?.sha;
    ahead += 1;
  }
  return ok({
    status: current === base ? "ahead" : "diverged",
    ahead_by: ahead,
    base_commit: { sha: base },
    merge_base_commit: { sha: current },
  });
}

function localMutation(data, path, request) {
  const [, number, suffix] = /^(?:pulls|issues)\/(\d+)(?:\/(\w+))?$/u.exec(path) ?? [];
  const pull = data.pulls.get(Number(number));
  if (pull === undefined) return undefined;
  if (!path.startsWith("issues/")) return pullActions(data, pull, suffix, request);
  if (request.method === "GET") return ok(pull.comments);
  pull.comments.push(request.body);
  return ok({}, 201);
}

function storeStatus(data, sha, request) {
  data.statuses.set(sha, [...(data.statuses.get(sha) ?? []), request.body]);
  return ok({}, 201);
}

function readCheckState(data, path) {
  const [sha, kind] = path.split("/");
  if (kind === "status") return ok({ statuses: data.statuses.get(sha) ?? [] });
  if (kind === "check-runs") return ok({ check_runs: data.checks.get(sha) ?? [] });
  throw new Error("Unscripted check query");
}

const REPO_ROUTES = [
  ["contents/", contents],
  ["git/", gitObject],
  ["actions/workflows/", workflowDispatch],
  ["compare/", compare],
  ["statuses/", storeStatus],
  ["commits/", readCheckState],
];

function repoRequest(data, path, request) {
  if (path === "") return ok(SYNTHETIC_LAB);
  if (path === "pulls") return pullList(data, request);
  if (path === "commits") return ok([{ sha: data.refs.get("main") }]);
  for (const [prefix, handle] of REPO_ROUTES)
    if (path.startsWith(prefix)) return handle(data, path.slice(prefix.length), request);
  const pull = localMutation(data, path, request);
  if (pull !== undefined) return pull;
  throw new Error("Unscripted repository route");
}

export function scriptedGitHubSeed() {
  const data = createData();
  const fetchImpl = (input, init) => {
    const url = new URL(input);
    if (url.origin !== "https://api.github.com") throw new Error("Unscripted fixture host");
    const actor = actorFor(init.headers);
    const request = {
      url,
      actor,
      method: init.method,
      body: init.body === undefined ? undefined : JSON.parse(init.body),
      accept: new globalThis.Headers(init.headers).get("accept"),
    };
    const path = url.pathname;
    if (path === "/user") return Promise.resolve(ok(actor));
    if (path === ACTIONS_BOT_ROUTE) return Promise.resolve(ok(data.actionsBot));
    if (path === "/rate_limit")
      return Promise.resolve(
        ok({ resources: { core: { remaining: 1000 }, graphql: { remaining: 1000 } } }),
      );
    if (path === "/graphql") return Promise.resolve(graph(data, request.body));
    if (path === ROOT || path.startsWith(`${ROOT}/`))
      return Promise.resolve(repoRequest(data, path.slice(ROOT.length + 1), request));
    throw new Error("Unscripted fixture API route");
  };
  return {
    fetchImpl,
    data,
    interrupt: (phase) => {
      data.interruption = phase;
    },
  };
}
