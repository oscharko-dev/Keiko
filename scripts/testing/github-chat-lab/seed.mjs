import { createHash, randomBytes } from "node:crypto";
import { assertLabRepository, githubActor, labApi } from "./lab-api.mjs";
import { readFixtureRegistry, saveFixtureRegistry } from "./fixture-registry.mjs";
import { runLabCommand } from "./lab-cli.mjs";
import { checkedLabEvidence } from "./lab-evidence.mjs";
import { loadLabAuthorSession, loadLabSession, requireLab } from "./lab-session.mjs";
import { withLabLock } from "./lab-lock.mjs";
import { prepareDefaultBranch, provisionRepository, seedAuthorFixtures } from "./seed-author.mjs";
import {
  archivePreviousGeneration,
  completeReviewFixtures,
  seedAuthorReview,
} from "./seed-reviewer.mjs";
import { verifyFixtureSet } from "./readback.mjs";

const OPERATION = "github-lab-seed";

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

async function authenticateRoles(session, review, fetchImpl) {
  const authorApi = labApi(session.authorToken, { fetchImpl });
  const author = await githubActor(authorApi, "author");
  if (!review) return { authorApi, author };
  const reviewerApi = labApi(session.reviewerToken, { fetchImpl });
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
  const fixtureDigest = createHash("sha256").update(JSON.stringify(fixtures)).digest("hex");
  return { fixtureCount: fixtures.length, accountCount: 2, complete: true, fixtureDigest };
}

/** Seed or reset through the same locked path used by the command. */
export async function seedGitHubLab(directory, mode, { fetchImpl } = {}) {
  requireLab(["author", "reset"].includes(mode), "usage-seed-author-or-reset");
  const session = mode === "author" ? loadLabAuthorSession(directory) : loadLabSession(directory);
  const result = await withLabLock(session.directory, async () => {
    const roles = await authenticateRoles(session, mode === "reset", fetchImpl);
    const prepared = await seedAuthor(session, roles);
    if (mode === "reset") return completeSeed(session, prepared, roles);
    return {
      fixtureCount: Object.keys(prepared.ledger.pending.pulls).length,
      accountCount: 1,
      complete: false,
    };
  });
  return checkedLabEvidence({ operation: OPERATION, passed: true, ...result }, [
    session.directory,
    session.repository,
    session.authorToken,
    session.reviewerToken,
  ]);
}

async function main([mode, directory]) {
  requireLab(
    ["author", "reset"].includes(mode) && process.argv.length === 4,
    "usage-seed-author-or-reset",
  );
  return seedGitHubLab(directory, mode);
}

await runLabCommand(import.meta.url, OPERATION, main);
