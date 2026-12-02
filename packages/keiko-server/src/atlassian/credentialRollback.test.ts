import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { isAtlassianConnectorAuthRef } from "@oscharko-dev/keiko-contracts/runtime/atlassian-connectors";
import {
  NO_LOCAL_VAULT_KEYCHAIN,
  type LocalSecretVault,
} from "@oscharko-dev/keiko-security/secret-vault";
import {
  expectActivityLogProof,
  persistedActivityLogLines,
  readPersistedActivityLog,
} from "../../../../tests/support/activity-log-proof.js";
import { createFileServerLogSink } from "../observability/index.js";
import * as privateJson from "../private-json.js";
import * as credentialVault from "./credentialVault.js";
import { buildAtlassianConnectorCredentialDeps } from "./wiring.js";

const CORRELATION = "jira-credential-rollback-proof";
const TOKEN = "synthetic-rollback-credential";
const ORIGIN = "https://jira.example.invalid";
const SECRET_ERROR_DETAIL = "private vault delete detail";
const input = {
  provider: "jira",
  displayName: "Synthetic Jira credential",
  baseUrl: ORIGIN,
  authScheme: "basic-api-token",
  accountEmail: "fixture@example.invalid",
  apiToken: TOKEN,
};

it("reports a failed Jira rollback, preserves the metadata error, and reclaims only its orphan", ({
  onTestFinished,
}) => {
  const stateDir = mkdtempSync(join(realpathSync(tmpdir()), "keiko-jira-credential-rollback-"));
  const log = createFileServerLogSink(stateDir, { level: "debug" });
  const vaults: LocalSecretVault[] = [];
  const open = credentialVault.openAtlassianCredentialVault;
  let denyDelete = false;
  const openSpy = vi
    .spyOn(credentialVault, "openAtlassianCredentialVault")
    .mockImplementation((options) => {
      const vault = open(options);
      vaults.push(vault);
      return {
        ...vault,
        delete: (reference): void => {
          if (denyDelete && isAtlassianConnectorAuthRef(reference))
            throw Object.assign(new Error(SECRET_ERROR_DETAIL), { code: "EACCES" });
          vault.delete(reference);
        },
      };
    });
  onTestFinished(() => {
    openSpy.mockRestore();
    log.close?.();
    rmSync(stateDir, { recursive: true, force: true });
  });
  const restart = (): ReturnType<typeof buildAtlassianConnectorCredentialDeps> =>
    buildAtlassianConnectorCredentialDeps({
      configPath: join(stateDir, "keiko.config.json"),
      env: { KEIKO_OS_KEYCHAIN: "off" },
      keychainAccess: NO_LOCAL_VAULT_KEYCHAIN,
      egress: () => undefined,
      activityLog: log,
    });
  const custody = restart().custody;
  const retained = custody.create(input);
  const fault = new Error("synthetic original metadata write failure");
  const metadataWrite = vi.spyOn(privateJson, "savePrivateJson").mockImplementationOnce(() => {
    throw fault;
  });
  denyDelete = true;
  let caught: unknown;
  try {
    custody.create(input, undefined, CORRELATION);
  } catch (error) {
    caught = error;
  } finally {
    metadataWrite.mockRestore();
    denyDelete = false;
  }
  expect(caught).toBe(fault);
  expect(vaults[0]?.list().filter(isAtlassianConnectorAuthRef)).toHaveLength(2);
  log.flush?.();
  const raw = readPersistedActivityLog(stateDir);
  const [line, ...extra] = persistedActivityLogLines(raw, "atlassian.credential.cleanup");
  if (line === undefined) throw new Error("Missing failed Jira credential rollback activity");
  expect(extra).toEqual([]);
  expect(expectActivityLogProof("atlassian.credential.cleanup.body-free", line)).toMatchObject({
    correlationId: CORRELATION,
    phase: "rollback",
    errorKind: "permission-denied",
  });
  for (const canary of [TOKEN, ORIGIN, SECRET_ERROR_DETAIL, fault.message, retained.authRef])
    expect(raw).not.toContain(canary);
  const next = restart().custody.create(input);
  expect(vaults[1]?.list().filter(isAtlassianConnectorAuthRef).sort()).toEqual(
    [retained.authRef, next.authRef].sort(),
  );
  log.flush?.();
  const [rollback, recovery, ...extraRecovery] = persistedActivityLogLines(
    readPersistedActivityLog(stateDir),
    "atlassian.credential.cleanup",
  );
  if (recovery === undefined)
    throw new Error("Missing successful Jira credential recovery activity");
  expect(rollback).toBe(line);
  expect(extraRecovery).toEqual([]);
  expect(expectActivityLogProof("atlassian.credential.cleanup.body-free", recovery)).toMatchObject({
    phase: "recovery",
    outcome: "completed",
    recoveredCount: 1,
  });
});
