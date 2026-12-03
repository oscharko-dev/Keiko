import { createHash } from "node:crypto";
import { assertLabRepository } from "./lab-api.mjs";
import { readFixtureRegistry } from "./fixture-registry.mjs";
import { FIXTURES } from "./fixtures.mjs";
import { runLabCommand, runReadReceipt } from "./lab-cli.mjs";
import { checkedLabEvidence } from "./lab-evidence.mjs";
import { labRoles } from "./lab-roles.mjs";
import { loadLabSession, requireLab } from "./lab-session.mjs";
import { withLabLock } from "./lab-lock.mjs";
import { preflight } from "./preflight.mjs";
import { observePull } from "./readback.mjs";
import { withResourceGuard } from "./resources.mjs";

const SAMPLE_FIXTURE = FIXTURES.find(({ key }) => key === "small");
const OPERATION = "github-lab-sample";
const DIGEST = (value) => createHash("sha256").update(value).digest("hex");

function sameRead(item, observed) {
  return (
    item?.number === observed.number &&
    item.title === observed.raw.title &&
    item.state === observed.raw.state &&
    item.fileCount === observed.fileCount &&
    item.head === observed.raw.head.sha
  );
}

export async function verifySampleJourney({ reader, repository, generation, run }) {
  const number = generation.pulls.small?.number;
  requireLab(Number.isSafeInteger(number), "sample-fixture-missing");
  const before = await observePull(reader, repository.full_name, generation, SAMPLE_FIXTURE);
  const actual = await run({ number, repository: repository.full_name });
  const after = await observePull(reader, repository.full_name, generation, SAMPLE_FIXTURE);
  requireLab(
    before.raw.head.sha === after.raw.head.sha && sameRead(actual, after),
    "sample-readback-mismatch",
  );
  return checkedLabEvidence(
    {
      fixture: "small",
      state: after.state,
      fileCount: after.fileCount,
      headDigest: DIGEST(after.raw.head.sha),
    },
    [repository.full_name, after.raw.head.sha],
  );
}

async function authorDraftAccess(session, signal) {
  const { authorApi, operator } = await labRoles(session, { signal, review: false });
  const repository = await assertLabRepository(authorApi, session.repository);
  const registry = readFixtureRegistry(session.directory, repository.id);
  requireLab(registry.pending !== undefined, "author-fixture-set-missing");
  return {
    reader: authorApi,
    accountId: operator.id,
    credential: session.authorToken ?? session.reviewerToken,
    repository,
    generation: registry.pending,
  };
}

export async function scopeForSample(session, signal, draft) {
  if (draft) return authorDraftAccess(session, signal);
  const { reviewer, reviewerApi, repository, generation } = await preflight(session, { signal });
  return {
    reader: reviewerApi,
    accountId: reviewer.id,
    credential: session.reviewerToken,
    repository,
    generation,
  };
}

async function runSample(session, signal, draft) {
  const access = await scopeForSample(session, signal, draft);
  const { repository, credential, accountId } = access;
  const { productRead } = await import("./product-read.mjs");
  return verifySampleJourney({
    ...access,
    run: ({ number }) => productRead(repository, credential, accountId, number, signal),
  });
}

/** Drive one browser-owned model while keeping credential custody in the lab and API client. */
export async function runModelSample(directory, modelId, browserProbe) {
  requireLab(
    typeof modelId === "string" &&
      modelId.trim() === modelId &&
      modelId.length > 0 &&
      modelId.length <= 256,
    "one-model-required",
  );
  const session = loadLabSession(directory);
  return withLabLock(session.directory, () =>
    withResourceGuard(async (signal) => {
      const { reader, repository, generation } = await scopeForSample(session, signal, false);
      return verifySampleJourney({
        reader,
        repository,
        generation,
        run: (fixture) => browserProbe({ ...fixture, modelId, signal }),
      });
    }),
  );
}

await runLabCommand(import.meta.url, OPERATION, (args) =>
  runReadReceipt(args, {
    operation: OPERATION,
    evidenceFile: "sample-journey.evidence.json",
    usage: "usage-journey-private-directory",
    run: runSample,
  }),
);
