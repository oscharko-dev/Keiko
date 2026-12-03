import { setTimeout as delay } from "node:timers/promises";
import { expectGitHub, githubActor, labApi } from "./lab-api.mjs";
import { ACTIONS_AUTHOR, LabError, labRepositoryName, requireLab } from "./lab-session.mjs";

export const AUTHOR_WORKFLOW_NAME = "keiko-lab-author.yml";
/** `run-name` of the author workflow, followed by the fixture branch. */
const AUTHOR_RUN_PREFIX = "keiko-lab-author ";
const ACTIONS_BOT_ROUTE = "/users/github-actions%5Bbot%5D";
const DISPATCH_ATTEMPTS = 12;
const CLOCK_SKEW_MS = 60_000;

function pullsRoute(repo) {
  return `/repos/${repo.full_name}/pulls`;
}

/** The pull-request author is the credential holder. */
export function tokenPullAuthor(api) {
  return async (repo, data) =>
    expectGitHub(
      await api(pullsRoute(repo), { method: "POST", data }),
      201,
      "fixture-pull-create-refused",
    );
}

async function dispatchAuthor(api, repo, data, pause) {
  const route = `/repos/${repo.full_name}/actions/workflows/${AUTHOR_WORKFLOW_NAME}/dispatches`;
  const inputs = {
    head: data.head,
    base: data.base,
    title: data.title,
    body: data.body,
    draft: String(data.draft === true),
  };
  // GitHub can answer 404 for a workflow file that was committed moments ago.
  for (let attempt = 0; attempt < DISPATCH_ATTEMPTS; attempt += 1) {
    const response = await api(route, {
      method: "POST",
      data: { ref: repo.default_branch, inputs },
      statusOnly: true,
    });
    if (response.status === 204 || response.status === 200) return;
    requireLab(
      response.status === 404 && attempt < DISPATCH_ATTEMPTS - 1,
      "fixture-author-dispatch-refused",
    );
    await pause();
  }
}

async function authoredPull(api, repo, head, author) {
  const [owner] = labRepositoryName(repo.full_name).split("/");
  const selector = encodeURIComponent(`${owner}:${head}`);
  const rows = expectGitHub(
    await api(`${pullsRoute(repo)}?state=all&head=${selector}`),
    200,
    "fixture-pull-list-refused",
  );
  requireLab(Array.isArray(rows) && rows.length <= 1, "fixture-pull-ambiguous");
  if (rows.length === 0) return undefined;
  requireLab(rows[0].user?.id === author.id, "fixture-pull-identity-mismatch");
  return expectGitHub(
    await api(`${pullsRoute(repo)}/${rows[0].number}`),
    200,
    "fixture-pull-read-refused",
  );
}

/** The lab workflow's runs for one fixture branch, as far back as this attempt can have started. */
async function authorRuns(api, repo, head, since) {
  const created = encodeURIComponent(`>=${new Date(since - CLOCK_SKEW_MS).toISOString()}`);
  const route = `/repos/${repo.full_name}/actions/workflows/${AUTHOR_WORKFLOW_NAME}/runs`;
  const listed = expectGitHub(
    await api(`${route}?event=workflow_dispatch&per_page=20&created=${created}`),
    200,
    "fixture-author-run-read-refused",
  );
  requireLab(Array.isArray(listed?.workflow_runs), "fixture-author-run-read-refused");
  return listed.workflow_runs.filter(
    (run) => run.display_title === `${AUTHOR_RUN_PREFIX}${head}` && Number.isSafeInteger(run.id),
  );
}

/**
 * A run that ended without success will never open the pull request: stop instead of waiting.
 * Only a run that did not exist before this dispatch counts. A retry reuses the branch and the
 * title, so an earlier attempt's failure is still listed while the new run is in progress.
 */
async function authorRunFailed(api, repo, head, since, earlier) {
  const runs = await authorRuns(api, repo, head, since);
  return runs.some(
    (run) => !earlier.has(run.id) && run.status === "completed" && run.conclusion !== "success",
  );
}

/**
 * The repository's GitHub Actions identity opens the pull request. The operator's credential only
 * dispatches the lab workflow and waits for its effect, so the pull request is not the operator's
 * own and can receive that person's pending, approving and change-requesting reviews.
 */
function actionsPullAuthor(api, author, { attempts = 60, intervalMs = 5000 } = {}) {
  const pause = () => delay(intervalMs);
  return async (repo, data) => {
    const since = Date.now();
    const earlier = new Set((await authorRuns(api, repo, data.head, since)).map(({ id }) => id));
    await dispatchAuthor(api, repo, data, pause);
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      const pull = await authoredPull(api, repo, data.head, author);
      if (pull !== undefined) return pull;
      requireLab(
        !(await authorRunFailed(api, repo, data.head, since, earlier)),
        "fixture-author-workflow-failed",
      );
      if (attempt < attempts - 1) await pause();
    }
    throw new LabError("fixture-author-workflow-incomplete");
  };
}

async function actionsBot(api) {
  const bot = expectGitHub(
    await api(ACTIONS_BOT_ROUTE),
    200,
    "actions-author-identity-unavailable",
  );
  requireLab(
    Number.isSafeInteger(bot?.id) && bot.type === "Bot" && typeof bot.login === "string",
    "actions-author-identity-invalid",
  );
  return { id: bot.id, login: bot.login };
}

async function tokenRoles(session, { fetchImpl, signal, review }) {
  const authorApi = labApi(session.authorToken, { fetchImpl, signal });
  const author = await githubActor(authorApi, "author");
  const roles = {
    authorApi,
    author,
    operator: author,
    openPull: tokenPullAuthor(authorApi),
    actionsAuthor: false,
  };
  if (!review) return roles;
  const reviewerApi = labApi(session.reviewerToken, { fetchImpl, signal });
  const reviewer = await githubActor(reviewerApi, "reviewer");
  requireLab(author.id !== reviewer.id, "distinct-lab-accounts-required");
  return { ...roles, reviewerApi, reviewer };
}

async function actionsRoles(session, { fetchImpl, signal, authorPoll }) {
  const api = labApi(session.reviewerToken, { fetchImpl, signal });
  const reviewer = await githubActor(api, "reviewer");
  const author = await actionsBot(api);
  requireLab(author.id !== reviewer.id, "distinct-lab-accounts-required");
  return {
    authorApi: api,
    author,
    operator: reviewer,
    reviewerApi: api,
    reviewer,
    openPull: actionsPullAuthor(api, author, authorPoll),
    actionsAuthor: true,
  };
}

/**
 * Resolve who opens fixture pull requests (`author`), whose credential performs repository
 * changes (`operator`, behind `authorApi`) and who reviews (`reviewer`). With two tokens the author
 * and the operator are the same account. With the Actions author they differ: the workflow
 * identity owns the pull requests and the reviewer's credential does everything else.
 */
export async function labRoles(session, { fetchImpl, signal, review = true, authorPoll } = {}) {
  if (session.author === ACTIONS_AUTHOR)
    return actionsRoles(session, { fetchImpl, signal, authorPoll });
  return tokenRoles(session, { fetchImpl, signal, review });
}
