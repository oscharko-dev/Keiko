import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, it, vi } from "vitest";
import type { ActivityLogErrorKind } from "@oscharko-dev/keiko-contracts/runtime/observability";
import {
  expectActivityLogProof,
  persistedActivityLogLines,
  readPersistedActivityLog,
} from "../../../../tests/support/activity-log-proof.js";
import { createFileServerLogSink } from "../observability/index.js";
import { recordJiraCredentialCleanup } from "./credentialActivity.js";
import {
  AtlassianCredentialMetadataStoreError,
  atlassianCredentialMetadataPath,
  createAtlassianCredentialMetadataStore,
} from "./credentialMetadataStore.js";

vi.mock("node:fs", { spy: true });

const CORRELATION = "jira-credential-metadata-read-proof";
const PRIVATE_DETAIL = "synthetic private metadata read detail";

function fixture(onTestFinished: (cleanup: () => void) => void): {
  readonly root: string;
  readonly path: string;
  readonly log: ReturnType<typeof createFileServerLogSink>;
  readonly store: ReturnType<typeof createAtlassianCredentialMetadataStore>;
} {
  const root = fs.mkdtempSync(join(fs.realpathSync(tmpdir()), "keiko-jira-metadata-read-"));
  const configPath = join(root, "keiko.config.json");
  const path = atlassianCredentialMetadataPath(configPath);
  const log = createFileServerLogSink(root);
  onTestFinished(() => {
    log.close?.();
    fs.rmSync(root, { recursive: true, force: true });
  });
  fs.mkdirSync(dirname(path), { recursive: true });
  return { root, path, log, store: createAtlassianCredentialMetadataStore({ configPath }) };
}

function observeReadFailure(f: ReturnType<typeof fixture>): unknown {
  try {
    f.store.list();
  } catch (error) {
    recordJiraCredentialCleanup({ activityLog: f.log }, CORRELATION, {
      phase: "recovery",
      outcome: "refused",
      error,
    });
    return error;
  }
  throw new Error("Expected the Jira metadata read to fail closed.");
}

function expectLoggedKind(f: ReturnType<typeof fixture>, errorKind: ActivityLogErrorKind): void {
  f.log.flush?.();
  const raw = readPersistedActivityLog(f.root);
  const [line, ...extra] = persistedActivityLogLines(raw, "atlassian.credential.cleanup");
  if (line === undefined) throw new Error("Missing Jira metadata cleanup refusal.");
  expect(extra).toEqual([]);
  expect(expectActivityLogProof("atlassian.credential.cleanup.body-free", line)).toMatchObject({
    correlationId: CORRELATION,
    outcome: "refused",
    phase: "recovery",
    errorKind,
  });
  expect(line).not.toContain(PRIVATE_DETAIL);
  expect(line).not.toContain(f.root);
}

it.for([
  ["EACCES", "permission-denied"],
  ["EISDIR", "read-failed"],
] as const)(
  "records Jira metadata read %s as %s",
  async ([code, errorKind], { onTestFinished }) => {
    const f = fixture(onTestFinished);
    fs.writeFileSync(f.path, '{"version":1,"credentials":{}}');
    const { readFileSync: originalRead } = await vi.importActual<typeof fs>("node:fs");
    const fault = Object.assign(new Error(PRIVATE_DETAIL), { code });
    const read = vi.mocked(fs.readFileSync).mockImplementation((path, options) => {
      if (path === f.path) throw fault;
      return originalRead(path, options);
    });
    try {
      const observed = observeReadFailure(f);
      expect(observed).toBeInstanceOf(AtlassianCredentialMetadataStoreError);
      expectLoggedKind(f, errorKind);
      expect(observed).toMatchObject({ code: "METADATA_STORE_READ_FAILED", cause: fault });
    } finally {
      read.mockRestore();
    }
  },
);

it.for([
  ["invalid JSON", "{", "METADATA_STORE_INVALID_JSON"],
  ["invalid schema", '{"version":1,"credentials":[]}', "METADATA_STORE_INVALID_SCHEMA"],
] as const)(
  "keeps %s distinct in the Jira metadata adapter",
  ([, document, code], { onTestFinished }) => {
    const f = fixture(onTestFinished);
    fs.writeFileSync(f.path, document);
    expect(observeReadFailure(f)).toMatchObject({ code });
    expectLoggedKind(f, "validation-failed");
  },
);
