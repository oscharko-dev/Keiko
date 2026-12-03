import { createHash, randomBytes } from "node:crypto";
import { assertLabRepository } from "./lab-api.mjs";
import { readFixtureRegistry, saveFixtureRegistry } from "./fixture-registry.mjs";
import { runLabCommand } from "./lab-cli.mjs";
import { checkedLabEvidence } from "./lab-evidence.mjs";
import { labRoles } from "./lab-roles.mjs";
import {
  labSessionSecrets,
  loadLabAuthorSession,
  loadLabSession,
  requireLab,
} from "./lab-session.mjs";
import { withLabLock } from "./lab-lock.mjs";
import {
  ensureAuthorWorkflow,
  prepareDefaultBranch,
  provisionRepository,
  seedAuthorFixtures,
} from "./seed-author.mjs";
import {
  archivePreviousGeneration,
  completeReviewFixtures,
  previousGenerationAuthor,
  seedAuthorReview,
} from "./seed-reviewer.mjs";
import { verifyFixtureSet } from "./readback.mjs";

const OPERATION = "github-lab-seed";

// A generation belongs to the identity that opened it. Resuming it under another one would mix two
// authors in one fixture set, so the pending generation is finished or removed first.
async function pendingGeneration(api, session, repository, ledger, author) {
  if (ledger.pending === undefined) {
    const baseSha = await prepareDefaultBranch(api, repository);
    ledger.pending = {
      id: randomBytes(12).toString("hex"),
      baseSha,
      authorId: author.id,
      pulls: {},
    };
    saveFixtureRegistry(session.directory, ledger);
  }
  const { authorId } = ledger.pending;
  requireLab(authorId === undefined || authorId === author.id, "pending-generation-author-changed");
}

function recordFixture(directory, ledger) {
  return (key, value) => {
    ledger.pending.pulls[key] = value;
    saveFixtureRegistry(directory, ledger);
  };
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
  if (roles.actionsAuthor) await ensureAuthorWorkflow(api, repository);
  const ledger = readFixtureRegistry(session.directory, repository.id, { allowMissing: true });
  // Read before anything is created: a previous generation that cannot be retired must not leave
  // a new pending one behind.
  const previousAuthor = await previousGenerationAuthor(api, repository, ledger.active);
  await pendingGeneration(api, session, repository, ledger, author);
  const record = recordFixture(session.directory, ledger);
  await seedAuthorFixtures(api, repository, ledger.pending, author, record, roles.openPull);
  // The thread comments belong to whoever holds the operating credential.
  await seedAuthorReview(api, repository, ledger.pending, roles.operator);
  return { api, author, previousAuthor, repository, ledger, record };
}

async function completeSeed(session, prepared, { reviewerApi, reviewer }, headPoll) {
  const { api, author, previousAuthor, repository, ledger, record } = prepared;
  await completeReviewFixtures(
    api,
    reviewerApi,
    repository,
    ledger.pending,
    reviewer,
    record,
    headPoll,
  );
  const fixtures = await verifyFixtureSet(
    reviewerApi,
    repository,
    ledger.pending,
    author,
    reviewer,
  );
  await archivePreviousGeneration(api, repository, ledger.active, previousAuthor);
  saveFixtureRegistry(session.directory, {
    version: 1,
    repositoryId: repository.id,
    active: ledger.pending,
  });
  const fixtureDigest = createHash("sha256").update(JSON.stringify(fixtures)).digest("hex");
  return { fixtureCount: fixtures.length, accountCount: 2, complete: true, fixtureDigest };
}

/** Seed or reset through the same locked path used by the command. */
export async function seedGitHubLab(directory, mode, { fetchImpl, authorPoll, headPoll } = {}) {
  requireLab(["author", "reset"].includes(mode), "usage-seed-author-or-reset");
  const session = mode === "author" ? loadLabAuthorSession(directory) : loadLabSession(directory);
  const result = await withLabLock(session.directory, async () => {
    const roles = await labRoles(session, { fetchImpl, review: mode === "reset", authorPoll });
    const prepared = await seedAuthor(session, roles);
    if (mode === "reset") return completeSeed(session, prepared, roles, headPoll);
    return {
      fixtureCount: Object.keys(prepared.ledger.pending.pulls).length,
      accountCount: 1,
      complete: false,
    };
  });
  return checkedLabEvidence(
    { operation: OPERATION, passed: true, ...result },
    labSessionSecrets(session),
  );
}

async function main([mode, directory]) {
  requireLab(
    ["author", "reset"].includes(mode) && process.argv.length === 4,
    "usage-seed-author-or-reset",
  );
  return seedGitHubLab(directory, mode);
}

await runLabCommand(import.meta.url, OPERATION, main);
