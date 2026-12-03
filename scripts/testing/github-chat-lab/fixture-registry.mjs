import { existsSync } from "node:fs";
import { join } from "node:path";
import { FIXTURES, GENERATION } from "./fixtures.mjs";
import { readLabJson, requireLab } from "./lab-session.mjs";
import { privateJson } from "../jira-chat-lab/private-json.mjs";

const FILE = "fixture-registry.json";
export const COMMIT_SHA = /^[a-f0-9]{40}$/u;

function knownFixtureKeys(records) {
  return (
    typeof records === "object" &&
    records !== null &&
    !Array.isArray(records) &&
    Object.keys(records).every((key) => FIXTURES.some((fixture) => fixture.key === key))
  );
}

function validFixture(record) {
  return (
    Number.isSafeInteger(record?.number) &&
    record.number > 0 &&
    COMMIT_SHA.test(record.headSha) &&
    (record.initialHeadSha === undefined || COMMIT_SHA.test(record.initialHeadSha)) &&
    (record.initialDraftObserved === undefined || record.initialDraftObserved === true)
  );
}

/** The GitHub account that opened a generation's pull requests; absent in older registries. */
function validAccountId(value) {
  return Number.isSafeInteger(value) && value > 0;
}

function validGeneration(generation) {
  if (generation === undefined) return true;
  return (
    GENERATION.test(generation?.id) &&
    COMMIT_SHA.test(generation.baseSha) &&
    (generation.authorId === undefined || validAccountId(generation.authorId)) &&
    knownFixtureKeys(generation.pulls) &&
    Object.values(generation.pulls).every(validFixture)
  );
}

export function readFixtureRegistry(directory, repositoryId, { allowMissing = false } = {}) {
  if (allowMissing && !existsSync(join(directory, FILE))) {
    return { version: 1, repositoryId };
  }
  const value = readLabJson(directory, FILE, "fixture-registry-incomplete");
  requireLab(
    value?.version === 1 &&
      value.repositoryId === repositoryId &&
      validGeneration(value.active) &&
      validGeneration(value.pending),
    "fixture-registry-incomplete",
  );
  return value;
}

export function saveFixtureRegistry(directory, state) {
  privateJson(join(directory, FILE), state);
}

export function activeFixtureGeneration(registry) {
  requireLab(
    registry.active !== undefined && registry.pending === undefined,
    "fixture-reset-incomplete",
  );
  requireLab(
    FIXTURES.every(({ key }) => validFixture(registry.active.pulls[key])),
    "fixture-registry-incomplete",
  );
  return registry.active;
}
