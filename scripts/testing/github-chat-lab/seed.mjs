import { randomBytes } from "node:crypto";
import { pathToFileURL } from "node:url";
import { assertLabRepository, githubActor, labApi } from "./lab-api.mjs";
import { readFixtureRegistry, saveFixtureRegistry } from "./fixture-registry.mjs";
import { labFailure, loadLabAuthorSession, loadLabSession, requireLab } from "./lab-session.mjs";
import { withLabLock } from "./lab-lock.mjs";
import { prepareDefaultBranch, provisionRepository, seedAuthorFixtures } from "./seed-author.mjs";
import {
  archivePreviousGeneration,
  completeReviewFixtures,
  seedAuthorReview,
} from "./seed-reviewer.mjs";
import { verifyFixtureSet } from "./readback.mjs";

async function pendingGeneration(api, session, repository) {
  const ledger = readFixtureRegistry(session.directory, repository.id, { allowMissing: true });
  if (ledger.pending === undefined) {
    const baseSha = await prepareDefaultBranch(api, repository);
    ledger.pending = { id: randomBytes(12).toString("hex"), baseSha, pulls: {} };
    saveFixtureRegistry(session.directory, ledger);
  }
  return ledger;
}

function recordFixture(directory, ledger) {
  return (key, value) => {
    ledger.pending.pulls[key] = value;
    saveFixtureRegistry(directory, ledger);
  };
}

async function authenticateRoles(session, review) {
  const authorApi = labApi(session.authorToken);
  const author = await githubActor(authorApi, "author");
  if (!review) return { authorApi, author };
  const reviewerApi = labApi(session.reviewerToken);
  const reviewer = await githubActor(reviewerApi, "reviewer");
  requireLab(author.id !== reviewer.id, "distinct-lab-accounts-required");
  return { authorApi, author, reviewerApi, reviewer };
}

async function assertReviewerAccess(roles, repository) {
  if (roles.reviewerApi === undefined) return;
  const visible = await assertLabRepository(roles.reviewerApi, repository.full_name);
  requireLab(
    visible.id === repository.id && visible.permissions?.push === true,
    "reviewer-repository-write-required",
  );
}

async function seedAuthor(session, roles) {
  const { authorApi: api, author } = roles;
  const repository = await provisionRepository(api, session.repository);
  requireLab(repository.permissions?.push === true, "author-repository-write-required");
  await assertReviewerAccess(roles, repository);
  const ledger = await pendingGeneration(api, session, repository);
  const record = recordFixture(session.directory, ledger);
  await seedAuthorFixtures(api, repository, ledger.pending, author, record);
  await seedAuthorReview(api, repository, ledger.pending, author);
  return { api, author, repository, ledger, record };
}

async function completeSeed(session, prepared, { reviewerApi, reviewer }) {
  const { api, author, repository, ledger, record } = prepared;
  await completeReviewFixtures(api, reviewerApi, repository, ledger.pending, reviewer, record);
  const fixtures = await verifyFixtureSet(
    reviewerApi,
    repository,
    ledger.pending,
    author,
    reviewer,
  );
  await archivePreviousGeneration(api, repository, ledger.active, author);
  saveFixtureRegistry(session.directory, {
    version: 1,
    repositoryId: repository.id,
    active: ledger.pending,
  });
  return { fixtureCount: fixtures.length, accountCount: 2, complete: true };
}

async function main([mode, directory]) {
  requireLab(
    ["author", "reset"].includes(mode) && process.argv.length === 4,
    "usage-seed-author-or-reset",
  );
  const session = mode === "author" ? loadLabAuthorSession(directory) : loadLabSession(directory);
  return withLabLock(session.directory, async () => {
    const roles = await authenticateRoles(session, mode === "reset");
    const prepared = await seedAuthor(session, roles);
    if (mode === "reset") return completeSeed(session, prepared, roles);
    return {
      fixtureCount: Object.keys(prepared.ledger.pending.pulls).length,
      accountCount: 1,
      complete: false,
    };
  });
}

if (process.argv[1] !== undefined && pathToFileURL(process.argv[1]).href === import.meta.url) {
  await main(process.argv.slice(2)).then(
    (result) => {
      console.log(JSON.stringify({ operation: "github-lab-seed", passed: true, ...result }));
    },
    (error) => {
      console.log(
        JSON.stringify({ operation: "github-lab-seed", passed: false, reason: labFailure(error) }),
      );
      process.exitCode = 1;
    },
  );
}
