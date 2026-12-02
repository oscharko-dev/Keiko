import { Buffer } from "node:buffer";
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

it("keeps Jira ciphertext when its metadata is missing and retries after a valid snapshot returns", (context) => {
  const { open, path, vault, log } = fixture(context);
  const stored = open().create(input);
  const metadata = readFileSync(path);
  vault.set(ORPHAN, "synthetic-jira-orphan");
  unlinkSync(path);

  const custody = open();
  expect(() => custody.create(input, undefined, CORRELATION)).toThrow(
    expect.objectContaining({ code: "vault-unavailable" }),
  );
  expect([...vault.list()].sort()).toEqual([ORPHAN, stored.authRef].sort());
  expect(existsSync(path)).toBe(false);
  const cleanup = log.events.filter(({ op }) => op === "atlassian.credential.cleanup");
  expect(cleanup).toHaveLength(1);
  expect(cleanup[0]).toMatchObject({
    correlationId: CORRELATION,
    extra: { phase: "recovery", outcome: "refused", reason: "metadata-missing" },
  });

  writeFileSync(path, metadata, { mode: 0o600 });
  const next = custody.create(input, undefined, CORRELATION);
  expect([...vault.list()].sort()).toEqual([stored.authRef, next.authRef].sort());
  expect(
    log.events.filter(({ op }) => op === "atlassian.credential.cleanup").at(-1)?.extra,
  ).toMatchObject({
    phase: "recovery",
    outcome: "completed",
    recoveredCount: 1,
  });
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
  "rejects a linked empty Jira metadata file during recovery",
  (context) => {
    const { open, path, vault, log } = fixture(context);
    const retained = open().create(input);
    const target = join(dirname(path), "unrelated-empty.json");
    writeFileSync(target, '{"version":1,"credentials":{}}', { mode: 0o600 });
    unlinkSync(path);
    symlinkSync(target, path, "file");

    expect(() => open().create(input, undefined, CORRELATION)).toThrow("symlinked path");
    expect(vault.list()).toEqual([retained.authRef]);
    expect(log.events.find(({ op }) => op === "atlassian.credential.cleanup")).toMatchObject({
      correlationId: CORRELATION,
      extra: { phase: "recovery", outcome: "refused" },
    });
  },
);

it("resumes Jira cleanup on a later credential operation when a bounded pass was incomplete", (context) => {
  const { open, vault, log } = fixture(context);
  const retained = open().create(input);
  const orphans = Array.from({ length: 65 }, (_, index) => {
    const key = Buffer.alloc(16);
    key.writeUInt8(index);
    return [`atlassian-cred:${key.toString("base64url")}`, "synthetic-jira-orphan"] as const;
  });
  vault.setMany(new Map(orphans));
  const custody = open();
  const first = custody.create(input, undefined, CORRELATION);
  expect(vault.list()).toHaveLength(3);
  const next = custody.create(input, undefined, "jira-next-recovery-fixture");
  expect([...vault.list()].sort()).toEqual([retained.authRef, first.authRef, next.authRef].sort());
  const events = log.events.filter(({ op }) => op === "atlassian.credential.cleanup");
  expect(events.map(({ correlationId, extra }) => [correlationId, extra?.recoveredCount])).toEqual([
    [CORRELATION, 64],
    ["jira-next-recovery-fixture", 1],
  ]);
});
