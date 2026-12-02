import { randomBytes } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi, type TestContext } from "vitest";
import {
  createGitHubConnectionCustody,
  githubConnectionEndpoints,
  GitHubConnectionStorageError,
  isGitHubSecretRef,
} from "@oscharko-dev/keiko-connectors";
import { createLocalSecretVault } from "@oscharko-dev/keiko-security/secret-vault";
import { createGitHubConnectionMetadataStore } from "./connectionStore.js";
import { createConnectorCredentialRetirementJournal } from "../connector-credential-retirement.js";

const CORRELATION = "github-custody-recovery-test";
const TOKEN = "synthetic-github-credential";
const CONTEXT = { correlationId: CORRELATION, current: (): boolean => true };
const UNJOURNALED = [1, 2, 3].map(
  (id) => `github-pat:bd2c53ed-1244-4444-8444-41d7aba12c4${String(id)}`,
);

function fixture({ onTestFinished }: TestContext): {
  readonly configPath: string;
  readonly metadataPath: string;
  readonly open: () => ReturnType<typeof createGitHubConnectionCustody>;
  readonly vault: ReturnType<typeof createLocalSecretVault>;
  readonly cleanup: ReturnType<typeof vi.fn>;
} {
  const directory = mkdtempSync(join(realpathSync(tmpdir()), "keiko-github-custody-"));
  const configPath = join(directory, "keiko.config.json");
  const metadataPath = join(directory, "credentials", "github-connections.metadata.json");
  onTestFinished(() => {
    rmSync(directory, { recursive: true, force: true });
  });
  const vault = createLocalSecretVault({
    key: randomBytes(32),
    storePath: join(directory, "github.vault"),
  });
  const endpoints = githubConnectionEndpoints("https://github.com");
  if (endpoints === undefined) throw new Error("Missing fixture GitHub endpoints");
  const cleanup = vi.fn();
  const open = (): ReturnType<typeof createGitHubConnectionCustody> =>
    createGitHubConnectionCustody({
      metadata: createGitHubConnectionMetadataStore(configPath),
      vault,
      retirementJournal: createConnectorCredentialRetirementJournal(
        configPath,
        "github-connection-retirements.json",
        isGitHubSecretRef,
      ),
      verify: (_url, resolveToken) => {
        if (resolveToken() === undefined) throw new Error("Missing fixture candidate token");
        return Promise.resolve({
          status: "verified",
          account: { id: 21, login: "fixture-account" },
          permissions: { state: "not-yet-verified" },
          target: { endpoints, addressClass: "public" },
        });
      },
      recordCleanupFailure: cleanup,
    });
  return { configPath, metadataPath, open, vault, cleanup };
}

it("keeps three unjournaled GitHub tokens with a valid empty metadata snapshot", async (context) => {
  const { open, metadataPath, vault, cleanup } = fixture(context);
  await open().custody.save("https://github.com", TOKEN, undefined, CONTEXT);
  vault.replaceAll(new Map(UNJOURNALED.map((reference) => [reference, TOKEN])));
  writeFileSync(metadataPath, '{"version":1,"connections":[]}', { mode: 0o600 });
  expect(open().custody.list(CORRELATION)).toEqual([]);
  expect([...vault.list()].sort()).toEqual([...UNJOURNALED].sort());
  expect(cleanup).not.toHaveBeenCalled();
});

it("creates GitHub metadata again without retiring unjournaled refs from the missing snapshot", async (context) => {
  const { open, metadataPath, vault, cleanup } = fixture(context);
  const stored = await open().custody.save("https://github.com", TOKEN, undefined, CONTEXT);
  if (stored.status !== "saved") throw new Error("Missing saved fixture credential");
  const [retained] = vault.list();
  if (retained === undefined) throw new Error("Missing saved fixture ciphertext");
  const metadata = readFileSync(metadataPath);
  const orphan = "github-pat:bd2c53ed-1244-4444-8444-41d7aba12c40";
  vault.set(orphan, "synthetic-github-orphan");
  unlinkSync(metadataPath);

  const { custody, execution } = open();
  expect(custody.list(CORRELATION)).toEqual([]);
  expect([...vault.list()].sort()).toEqual([orphan, retained].sort());
  expect(existsSync(metadataPath)).toBe(false);
  const replacement = await custody.save(
    "https://github.com",
    `${TOKEN}-other`,
    undefined,
    CONTEXT,
  );
  if (replacement.status !== "saved") throw new Error("Missing new fixture credential");
  expect(custody.list(CORRELATION)).toEqual([replacement.connection]);
  const retainedAfterCreate = vault.list();
  expect(retainedAfterCreate).toHaveLength(3);
  expect(retainedAfterCreate).toContain(orphan);
  expect(retainedAfterCreate).toContain(retained);
  writeFileSync(metadataPath, "{invalid", { mode: 0o600 });
  expect(() => custody.list(CORRELATION)).toThrow(GitHubConnectionStorageError);
  expect(vault.list()).toEqual(retainedAfterCreate);
  writeFileSync(metadataPath, metadata, { mode: 0o600 });
  expect(execution.resolveForExecution(stored.connection, CORRELATION)).toBe(TOKEN);
  expect(vault.list()).toEqual(retainedAfterCreate);
  expect(cleanup).not.toHaveBeenCalled();
});

it("rotates and removes a GitHub credential through the direct custody and execution ports", async (context) => {
  const { open, vault } = fixture(context);
  const { custody, execution } = open();
  const created = await custody.save("https://github.com", TOKEN, undefined, CONTEXT);
  if (created.status !== "saved") throw new Error("Missing saved fixture credential");
  const [before] = vault.list();
  const edited = await custody.save(
    "https://github.com",
    `${TOKEN}-rotated`,
    created.connection,
    CONTEXT,
  );
  if (edited.status !== "saved") throw new Error("Missing rotated fixture credential");
  expect(edited.connection).toMatchObject({ id: created.connection.id, generation: 2 });
  expect(execution.resolveForExecution(created.connection, CORRELATION)).toBeUndefined();
  expect(execution.resolveForExecution(edited.connection, CORRELATION)).toBe(`${TOKEN}-rotated`);
  expect(vault.list()).toHaveLength(1);
  expect(vault.list()).not.toContain(before);
  await expect(custody.verify(edited.connection, CONTEXT)).resolves.toMatchObject({
    status: "saved",
    connection: { id: edited.connection.id, generation: 2 },
  });
  custody.remove(edited.connection, CONTEXT);
  expect(custody.list(CORRELATION)).toEqual([]);
  expect(vault.list()).toEqual([]);
});

it("keeps a journaled GitHub token until a metadata snapshot can protect the restored connection", async (context) => {
  const { configPath, metadataPath, open, vault, cleanup } = fixture(context);
  const { custody } = open();
  const saved = await custody.save("https://github.com", TOKEN, undefined, CONTEXT);
  if (saved.status !== "saved") throw new Error("Missing saved fixture credential");
  const metadata = readFileSync(metadataPath);
  const [reference] = vault.list();
  if (reference === undefined) throw new Error("Missing fixture ciphertext");
  const denied = new Error("Synthetic cannot retire credential");
  const remove = vi.spyOn(vault, "delete").mockImplementationOnce(() => {
    throw denied;
  });
  const rotated = await custody.save(
    "https://github.com",
    `${TOKEN}-other`,
    saved.connection,
    CONTEXT,
  );
  expect(rotated.status).toBe("saved");
  expect(cleanup).toHaveBeenCalledExactlyOnceWith(CORRELATION, denied);
  cleanup.mockClear();
  remove.mockClear();
  const journal = createConnectorCredentialRetirementJournal(
    configPath,
    "github-connection-retirements.json",
    isGitHubSecretRef,
  );
  expect(journal.list()).toEqual([reference]);

  unlinkSync(metadataPath);
  const pending = open().custody;
  expect(pending.list(CORRELATION)).toEqual([]);
  expect(pending.list(CORRELATION)).toEqual([]);
  expect(remove).not.toHaveBeenCalled();
  expect(vault.list()).toContain(reference);
  expect(journal.list()).toEqual([reference]);
  expect(cleanup).toHaveBeenCalledExactlyOnceWith(
    CORRELATION,
    expect.objectContaining({ code: "metadata-missing" }),
  );

  writeFileSync(metadataPath, metadata, { mode: 0o600 });
  const restored = open();
  expect(restored.custody.list(CORRELATION)).toEqual([saved.connection]);
  expect(restored.execution.resolveForExecution(saved.connection, CORRELATION)).toBe(TOKEN);
  expect(remove).not.toHaveBeenCalled();
  expect(journal.list()).toEqual([]);
});
