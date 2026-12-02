import { pathToFileURL } from "node:url";
import { assertLabRepository, expectGitHub, githubActor, labApi } from "./lab-api.mjs";
import { activeFixtureGeneration, readFixtureRegistry } from "./fixture-registry.mjs";
import { labFailure, loadLabSession, requireLab } from "./lab-session.mjs";
import { withLabLock } from "./lab-lock.mjs";
import { verifyFixtureSet } from "./readback.mjs";

function scopesAllowPrivateLab(scopes) {
  return scopes === null || scopes.split(",").some((scope) => scope.trim() === "repo");
}

async function repositoryFor(api, selected, actor) {
  const repository = await assertLabRepository(api, selected);
  requireLab(
    repository.permissions?.pull === true && repository.permissions?.push === true,
    `${actor}-repository-write-required`,
  );
  requireLab(
    scopesAllowPrivateLab(repository.classicScopes),
    `${actor}-private-repository-scope-required`,
  );
  expectGitHub(
    await api(`/repos/${selected}/pulls?per_page=1`),
    200,
    `${actor}-pull-read-permission-required`,
  );
  return repository;
}

export async function inspectLabAccess(session, { fetchImpl, signal } = {}) {
  const authorApi = labApi(session.authorToken, { fetchImpl, signal });
  const reviewerApi = labApi(session.reviewerToken, { fetchImpl, signal });
  const author = await githubActor(authorApi, "author");
  const reviewer = await githubActor(reviewerApi, "reviewer");
  requireLab(author.id !== reviewer.id, "distinct-lab-accounts-required");
  const repository = await repositoryFor(authorApi, session.repository, "author");
  const reviewerRepository = await repositoryFor(reviewerApi, session.repository, "reviewer");
  requireLab(repository.id === reviewerRepository.id, "lab-repository-identity-mismatch");
  return { authorApi, reviewerApi, author, reviewer, repository };
}

/** Every normal journey calls this verifier before model startup or invocation. */
export async function preflight(
  session,
  { readRegistry = readFixtureRegistry, ...requestOptions } = {},
) {
  const access = await inspectLabAccess(session, requestOptions);
  const registry = readRegistry(session.directory, access.repository.id);
  const generation = activeFixtureGeneration(registry);
  const fixtures = await verifyFixtureSet(
    access.reviewerApi,
    access.repository,
    generation,
    access.author,
    access.reviewer,
  );
  return { ...access, generation, fixtures };
}

async function main(args) {
  const [directory] = args;
  requireLab(args.length === 1, "usage-preflight-private-directory");
  const session = loadLabSession(directory);
  return withLabLock(session.directory, async () => {
    const verdict = await preflight(session);
    return {
      operation: "github-lab-preflight",
      passed: true,
      accountCount: 2,
      fixtureCount: verdict.fixtures.length,
    };
  });
}

if (process.argv[1] !== undefined && pathToFileURL(process.argv[1]).href === import.meta.url) {
  await main(process.argv.slice(2)).then(
    (result) => {
      console.log(JSON.stringify(result));
    },
    (error) => {
      console.log(
        JSON.stringify({
          operation: "github-lab-preflight",
          passed: false,
          reason: labFailure(error),
        }),
      );
      process.exitCode = 1;
    },
  );
}
