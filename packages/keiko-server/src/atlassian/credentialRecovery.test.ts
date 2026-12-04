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
import { expect, it, vi, type TestContext } from "vitest";
import {
  ConnectorCredentialMetadataMissingError,
  createAtlassianCredentialCustody,
} from "@oscharko-dev/keiko-connectors";
import { isAtlassianConnectorAuthRef } from "@oscharko-dev/keiko-contracts/runtime/atlassian-connectors";
import { NO_LOCAL_VAULT_KEYCHAIN } from "@oscharko-dev/keiko-security/secret-vault";
import {
  expectActivityLogProof,
  persistedActivityLogLines,
  readPersistedActivityLog,
} from "../../../../tests/support/activity-log-proof.js";
import { createBufferedServerLogSink } from "../../../../tests/support/buffered-server-log.js";
import { createConnectorCredentialRetirementJournal } from "../connector-credential-retirement.js";
import { createFileServerLogSink } from "../observability/index.js";
import {
  atlassianCredentialMetadataPath,
  createAtlassianCredentialMetadataStore,
} from "./credentialMetadataStore.js";
import * as credentialVault from "./credentialVault.js";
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
const livePodInput = {
  provider: "jira",
  displayName: "Synthetic Jira Live Pod",
  baseUrl: "https://jira.example.invalid",
  authScheme: "bearer-pat",
  deployment: "data-center",
  apiToken: "synthetic-jira-live-pod-credential",
};

type WiringOptions = Parameters<typeof buildAtlassianConnectorCredentialDeps>[0];

function fixture({ onTestFinished }: TestContext): {
  readonly configPath: string;
  readonly log: ReturnType<typeof createBufferedServerLogSink>;
  readonly path: string;
  readonly vault: ReturnType<typeof credentialVault.openAtlassianCredentialVault>;
  readonly open: (
    activityLog?: WiringOptions["activityLog"],
  ) => ReturnType<typeof buildAtlassianConnectorCredentialDeps>["custody"];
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
    configPath: options.configPath,
    log,
    path: atlassianCredentialMetadataPath(options.configPath),
    vault: credentialVault.openAtlassianCredentialVault(options),
    open: (activityLog = log) =>
      buildAtlassianConnectorCredentialDeps({ ...options, activityLog }).custody,
  };
}

function refuseNextRetirement({ onTestFinished }: TestContext): (reference: string) => void {
  const openVault = credentialVault.openAtlassianCredentialVault;
  let failReference: string | undefined;
  const openSpy = vi
    .spyOn(credentialVault, "openAtlassianCredentialVault")
    .mockImplementation((options) => {
      const vault = openVault(options);
      return {
        ...vault,
        delete: (reference): void => {
          if (reference === failReference) {
            failReference = undefined;
            throw Object.assign(new Error("synthetic private retirement failure"), {
              code: "EACCES",
            });
          }
          vault.delete(reference);
        },
      };
    });
  onTestFinished(() => {
    openSpy.mockRestore();
  });
  return (reference): void => {
    failReference = reference;
  };
}

it.for(["first Settings list after restart", "repeated DELETE"] as const)(
  "settles a failed Live Pod deletion on %s",
  (trigger, context) => {
    const { configPath, open, vault } = fixture(context);
    const stateDir = dirname(configPath);
    const sink = createFileServerLogSink(stateDir, { level: "debug" });
    context.onTestFinished(() => sink.close?.());
    const refuse = refuseNextRetirement(context);
    const journal = createConnectorCredentialRetirementJournal(
      configPath,
      "atlassian-connector-credentials.retirements.json",
      isAtlassianConnectorAuthRef,
    );
    const custody = open(sink);
    const owner = "a".repeat(64);
    const retired = custody.create(
      { ...livePodInput, livePodCreationRequestId: "7765d9e4-fc9a-46d5-aea4-24880fec5e1e" },
      owner,
    );
    const active = custody.create(
      { ...livePodInput, livePodCreationRequestId: "b097410b-aae0-4991-b09a-2d247a3d08ff" },
      owner,
    );
    const cloud = custody.create({ ...input, deployment: "cloud" });
    const retained = [active.authRef, cloud.authRef].sort();
    refuse(retired.authRef);
    expect(() => custody.delete(retired.authRef, CORRELATION)).toThrow(
      expect.objectContaining({ code: "vault-unavailable" }),
    );
    expect(custody.getMetadata(retired.authRef)).toMatchObject({
      livePod: { credentialOperation: "delete" },
    });
    expect(journal.list()).toEqual([retired.authRef]);
    expect([...vault.list()].sort()).toEqual([...retained, retired.authRef].sort());

    const recovered = trigger === "first Settings list after restart" ? open(sink) : custody;
    if (trigger === "repeated DELETE")
      expect(recovered.delete(retired.authRef, CORRELATION)).toBe(true);
    const listed = recovered.list(CORRELATION);
    expect([...vault.list()].sort()).toEqual(retained);
    expect(recovered.getMetadata(retired.authRef)).toBeUndefined();
    expect(journal.list()).toEqual([]);
    expect(listed.map(({ authRef }) => authRef).sort()).toEqual(retained);
    expect(recovered.list()).toEqual(listed);
    sink.flush?.();
    const raw = readPersistedActivityLog(stateDir);
    const recovery = persistedActivityLogLines(raw, "atlassian.credential.cleanup").map((line) =>
      expectActivityLogProof("atlassian.credential.cleanup.body-free", line),
    );
    expect(recovery.filter(({ outcome }) => outcome === "completed")).toEqual([
      expect.objectContaining({
        correlationId: CORRELATION,
        phase: "recovery",
        outcome: "completed",
        recoveredCount: 1,
      }),
    ]);
    for (const canary of [
      retired.authRef,
      livePodInput.apiToken,
      "synthetic private retirement failure",
    ])
      expect(raw).not.toContain(canary);
  },
);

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

it("refuses a Jira Live Pod token update if its validated metadata disappears before writing", (context) => {
  const { configPath, path, vault } = fixture(context);
  const metadataStore = createAtlassianCredentialMetadataStore({ configPath });
  const { custody } = createAtlassianCredentialCustody({ metadataStore, vault });
  const stored = custody.create(
    { ...livePodInput, livePodCreationRequestId: "fbfcbbf1-06fb-44e1-94da-ba3bb8c5325a" },
    "a".repeat(64),
  );
  if (stored.deployment !== "data-center")
    throw new Error("Missing fixture Data Center credential");
  const vaultPath = credentialVault.atlassianCredentialStorePath(configPath);
  const ciphertext = readFileSync(vaultPath);
  const get = metadataStore.get;
  const lookup = vi.spyOn(metadataStore, "get").mockImplementationOnce((reference) => {
    const metadata = get(reference);
    expect(metadata).toEqual(stored);
    unlinkSync(path);
    return metadata;
  });

  expect(() =>
    custody.updateLivePod(stored.authRef, {
      expectedGeneration: stored.generation,
      apiToken: "synthetic-replacement-credential",
    }),
  ).toThrow(ConnectorCredentialMetadataMissingError);
  expect(lookup).toHaveBeenCalledExactlyOnceWith(stored.authRef);
  expect(existsSync(path)).toBe(false);
  expect(readFileSync(vaultPath)).toEqual(ciphertext);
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
