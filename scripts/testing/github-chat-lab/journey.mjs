import { createHash } from "node:crypto";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { privateJson } from "../jira-chat-lab/private-json.mjs";
import { assertLabRepository, githubActor, labApi } from "./lab-api.mjs";
import { readFixtureRegistry } from "./fixture-registry.mjs";
import { FIXTURES } from "./fixtures.mjs";
import { labFailure, loadLabAuthorSession, loadLabSession, requireLab } from "./lab-session.mjs";
import { withLabLock } from "./lab-lock.mjs";
import { preflight } from "./preflight.mjs";
import { observePull } from "./readback.mjs";
import { withResourceGuard } from "./resources.mjs";

const SAMPLE_FIXTURE = FIXTURES.find(({ key }) => key === "small");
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
  return {
    fixture: "small",
    state: after.state,
    fileCount: after.fileCount,
    headDigest: DIGEST(after.raw.head.sha),
  };
}

async function authorDraftAccess(session, signal) {
  const authorApi = labApi(session.authorToken, { signal });
  const author = await githubActor(authorApi, "author");
  const repository = await assertLabRepository(authorApi, session.repository);
  const registry = readFixtureRegistry(session.directory, repository.id);
  requireLab(registry.pending !== undefined, "author-fixture-set-missing");
  return {
    reader: authorApi,
    accountId: author.id,
    credential: session.authorToken,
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

async function main(args) {
  const [directory, mode] = args;
  requireLab(
    directory !== undefined &&
      (args.length === 1 || (args.length === 2 && mode === "--author-seed")),
    "usage-journey-private-directory",
  );
  const draft = mode === "--author-seed";
  const session = draft ? loadLabAuthorSession(directory) : loadLabSession(directory);
  return withLabLock(session.directory, async () => {
    const facts = await withResourceGuard((signal) => runSample(session, signal, draft));
    const result = {
      operation: "github-lab-sample",
      passed: true,
      preflightComplete: !draft,
      ...facts,
    };
    privateJson(join(session.directory, "sample-journey.evidence.json"), result);
    return result;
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
          operation: "github-lab-sample",
          passed: false,
          reason: labFailure(error),
        }),
      );
      process.exitCode = 1;
    },
  );
}
