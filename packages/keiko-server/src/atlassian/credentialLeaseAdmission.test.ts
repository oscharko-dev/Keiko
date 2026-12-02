import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { NO_LOCAL_VAULT_KEYCHAIN } from "@oscharko-dev/keiko-security/secret-vault";
import { createBufferedServerLogSink } from "../../../../tests/support/buffered-server-log.js";
import { openAtlassianCredentialVault } from "./credentialVault.js";
import { buildAtlassianConnectorCredentialDeps } from "./wiring.js";

it("returns Jira vault-unavailable when a real connector custody lease stays occupied", ({
  onTestFinished,
}) => {
  const directory = mkdtempSync(join(realpathSync(tmpdir()), "keiko-jira-lease-admission-"));
  onTestFinished(() => {
    rmSync(directory, { recursive: true, force: true });
  });
  const options = {
    configPath: join(directory, "keiko.config.json"),
    env: { KEIKO_OS_KEYCHAIN: "off" },
    keychainAccess: NO_LOCAL_VAULT_KEYCHAIN,
    egress: (): undefined => undefined,
    activityLog: createBufferedServerLogSink(),
  };
  const vault = openAtlassianCredentialVault(options);
  const custody = buildAtlassianConnectorCredentialDeps(options).custody;
  const input = {
    provider: "jira",
    displayName: "Synthetic Jira credential",
    baseUrl: "https://jira.example.invalid",
    authScheme: "basic-api-token",
    accountEmail: "fixture@example.invalid",
    apiToken: "synthetic-lease-fixture-credential",
  };
  const release = vault.acquireLease?.("fixture-other-connector", "connector-custody");
  if (release === undefined) throw new Error("Missing fixture connector custody lease");
  try {
    expect(() => custody.create(input, undefined, "jira-lease-admission-proof")).toThrow(
      expect.objectContaining({ code: "vault-unavailable" }),
    );
    expect(vault.list()).toEqual([]);
  } finally {
    release();
  }
  const created = custody.create(input, undefined, "jira-lease-admission-proof");
  expect(vault.list()).toEqual([created.authRef]);
});
