import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, it, type TestContext } from "vitest";
import { NO_LOCAL_VAULT_KEYCHAIN } from "@oscharko-dev/keiko-security/secret-vault";
import { createBufferedServerLogSink } from "../../../../tests/support/buffered-server-log.js";
import { atlassianCredentialMetadataPath } from "./credentialMetadataStore.js";
import { openAtlassianCredentialVault } from "./credentialVault.js";
import { buildAtlassianConnectorCredentialDeps } from "./wiring.js";

const CORRELATION = "jira-credential-recovery-fixture";
const ORPHAN = "atlassian-cred:aaaaaaaaaaaaaaaaaaaaaa";
const UNJOURNALED = ["a", "b", "c"].map((digit) => `atlassian-cred:${digit.repeat(22)}`);
const input = {
  provider: "jira",
  displayName: "Synthetic Jira credential",
  baseUrl: "https://jira.example.invalid",
  authScheme: "basic-api-token",
  accountEmail: "fixture@example.invalid",
  apiToken: "synthetic-jira-credential",
};

function fixture({ onTestFinished }: TestContext): {
  readonly log: ReturnType<typeof createBufferedServerLogSink>;
  readonly path: string;
  readonly vault: ReturnType<typeof openAtlassianCredentialVault>;
  readonly open: () => ReturnType<typeof buildAtlassianConnectorCredentialDeps>["custody"];
} {
  const directory = mkdtempSync(join(realpathSync(tmpdir()), "keiko-jira-credential-recovery-"));
  onTestFinished(() => {
    rmSync(directory, { recursive: true, force: true });
  });
  const log = createBufferedServerLogSink();
  const options = {
    configPath: join(directory, "keiko.config.json"),
    env: { KEIKO_OS_KEYCHAIN: "off" },
    keychainAccess: NO_LOCAL_VAULT_KEYCHAIN,
    egress: (): undefined => undefined,
    activityLog: log,
  };
  return {
    log,
    path: atlassianCredentialMetadataPath(options.configPath),
    vault: openAtlassianCredentialVault(options),
    open: () => buildAtlassianConnectorCredentialDeps(options).custody,
  };
}

it("keeps three unjournaled Jira tokens with a valid empty metadata snapshot", (context) => {
  const { open, path, vault, log } = fixture(context);
  open().create(input);
  vault.replaceAll(new Map(UNJOURNALED.map((reference) => [reference, input.apiToken])));
  writeFileSync(path, '{"version":1,"credentials":{}}', { mode: 0o600 });
  const created = open().create(input, undefined, CORRELATION);
  expect([...vault.list()].sort()).toEqual([...UNJOURNALED, created.authRef].sort());
  expect(log.events.filter(({ op }) => op === "atlassian.credential.cleanup")).toEqual([]);
});

it("creates Jira metadata again without retiring unjournaled refs from the missing snapshot", (context) => {
  const { open, path, vault, log } = fixture(context);
  const stored = open().create(input);
  const metadata = readFileSync(path);
  vault.set(ORPHAN, "synthetic-jira-orphan");
  unlinkSync(path);

  const custody = open();
  expect(existsSync(path)).toBe(false);
  const next = custody.create(input, undefined, CORRELATION);
  expect(custody.getMetadata(next.authRef)).toEqual(next);
  expect([...vault.list()].sort()).toEqual([ORPHAN, stored.authRef, next.authRef].sort());
  writeFileSync(path, metadata, { mode: 0o600 });
  expect(custody.getMetadata(stored.authRef)).toEqual(stored);
  expect([...vault.list()].sort()).toEqual([ORPHAN, stored.authRef, next.authRef].sort());
  expect(log.events.filter(({ op }) => op === "atlassian.credential.cleanup")).toEqual([]);
});

it("creates a Jira credential while the same reference holds an unrelated collection lease", (context) => {
  const { open, vault } = fixture(context);
  const release = vault.acquireLease?.("atlassian-credential-custody", "collection");
  if (release === undefined) throw new Error("Missing fixture collection lease");
  try {
    const stored = open().create(input, undefined, CORRELATION);
    expect(vault.list()).toEqual([stored.authRef]);
  } finally {
    release();
  }
});

it.skipIf(process.platform === "win32")(
  "rejects recreating Jira metadata through a linked empty file and keeps existing tokens",
  (context) => {
    const { open, path, vault, log } = fixture(context);
    const retained = open().create(input);
    const target = join(dirname(path), "unrelated-empty.json");
    writeFileSync(target, '{"version":1,"credentials":{}}', { mode: 0o600 });
    unlinkSync(path);
    symlinkSync(target, path, "file");

    expect(() => open().create(input, undefined, CORRELATION)).toThrow("symlinked path");
    expect(vault.list()).toEqual([retained.authRef]);
    expect(log.events.filter(({ op }) => op === "atlassian.credential.cleanup")).toEqual([]);
  },
);
