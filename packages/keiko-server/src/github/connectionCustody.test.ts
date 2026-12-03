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

/**
 * A process that stops right after its next metadata commit: the commit is durable, and nothing the
 * process attempts afterwards reaches the vault or the journal.
 */
interface StoppableProcess {
  stopAfterNextCommit: boolean;
  /** Stops instead of committing: the vault write before it is durable, the metadata is not. */
  stopBeforeNextCommit?: boolean;
  stopped: boolean;
}

class ProcessStopped extends Error {}

function alive(process: StoppableProcess | undefined): void {
  if (process?.stopped === true) throw new ProcessStopped("The synthetic process has stopped.");
}

type Metadata = ReturnType<typeof createGitHubConnectionMetadataStore>;
type Journal = ReturnType<typeof createConnectorCredentialRetirementJournal>;
type Vault = ReturnType<typeof createLocalSecretVault>;

function stoppableMetadata(metadata: Metadata, process: StoppableProcess | undefined): Metadata {
  return {
    ...metadata,
    write: (records): void => {
      alive(process);
      if (process?.stopBeforeNextCommit === true) process.stopped = true;
      alive(process);
      metadata.write(records);
      if (process?.stopAfterNextCommit !== true) return;
      process.stopped = true;
      alive(process);
    },
  };
}

function stoppableJournal(journal: Journal, process: StoppableProcess | undefined): Journal {
  return {
    list: () => journal.list(),
    add: (reference): boolean => {
      alive(process);
      return journal.add(reference);
    },
    remove: (reference): void => {
      alive(process);
      journal.remove(reference);
    },
  };
}

function stoppableVault(vault: Vault, process: StoppableProcess | undefined): Vault {
  if (process === undefined) return vault;
  return new Proxy(vault, {
    get(target, property, receiver): unknown {
      const value: unknown = Reflect.get(target, property, receiver);
      if (typeof value !== "function" || (property !== "set" && property !== "delete"))
        return value;
      return (...args: unknown[]): unknown => {
        alive(process);
        return Reflect.apply(value, target, args);
      };
    },
  });
}

function fixture({ onTestFinished }: TestContext): {
  readonly configPath: string;
  readonly metadataPath: string;
  readonly open: (process?: StoppableProcess) => ReturnType<typeof createGitHubConnectionCustody>;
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
  const open = (process?: StoppableProcess): ReturnType<typeof createGitHubConnectionCustody> =>
    createGitHubConnectionCustody({
      metadata: stoppableMetadata(createGitHubConnectionMetadataStore(configPath), process),
      vault: stoppableVault(vault, process),
      retirementJournal: stoppableJournal(
        createConnectorCredentialRetirementJournal(
          configPath,
          "github-connection-retirements.json",
          isGitHubSecretRef,
        ),
        process,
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

it("stores a new connection under the id its caller reserved", async (context) => {
  const { open } = fixture(context);
  const reserved = "github:99999999-aaaa-4bbb-8ccc-dddddddddddd";
  const { custody } = open();
  const stored = await custody.saveReplacement("https://github.com", TOKEN, CONTEXT, {
    id: reserved,
    accountId: 21,
    addressClass: "public",
  });
  expect(stored).toMatchObject({
    status: "saved",
    connection: { id: reserved, generation: 1 },
    staged: false,
  });
  expect(custody.list(CORRELATION).map(({ id }) => id)).toEqual([reserved]);
});

it.for(["public", "private"] as const)(
  "verifies a replacement token at the %s network class its connection was admitted with",
  async (addressClass, context) => {
    const { configPath, vault } = fixture(context);
    const endpoints = githubConnectionEndpoints("https://github.com");
    if (endpoints === undefined) throw new Error("Missing fixture GitHub endpoints");
    const verify = vi.fn(
      (_url: string, resolveToken: () => string | undefined, _expected: unknown) => {
        resolveToken();
        return Promise.resolve({
          status: "verified" as const,
          account: { id: 21, login: "fixture-account" },
          permissions: { state: "not-yet-verified" as const },
          target: { endpoints, addressClass: "public" as const },
        });
      },
    );
    const { custody } = createGitHubConnectionCustody({
      metadata: createGitHubConnectionMetadataStore(configPath),
      vault,
      verify,
      recordCleanupFailure: vi.fn(),
    });
    await custody.saveReplacement("https://github.com", TOKEN, CONTEXT, {
      id: "github:99999999-aaaa-4bbb-8ccc-dddddddddddd",
      accountId: 21,
      addressClass,
    });
    // A credential-only change never admits the host under another network class.
    expect(verify).toHaveBeenCalledOnce();
    expect(verify.mock.calls[0]?.[2]).toBe(addressClass);
  },
);

it("stages a replacement's new token that the full store holds as one more", async (context) => {
  const { open } = fixture(context);
  const { custody, execution } = open();
  for (let index = 0; index < 32; index += 1)
    await custody.save("https://github.com", TOKEN, undefined, CONTEXT);
  const reserved = "github:99999999-aaaa-4bbb-8ccc-dddddddddddd";
  const stored = await custody.saveReplacement("https://github.com", TOKEN, CONTEXT, {
    id: reserved,
    accountId: 21,
    addressClass: "public",
  });
  expect(stored).toMatchObject({ status: "saved", staged: true });
  const staged = { id: reserved, generation: 1 };
  // Only the replacement reads it: no listing, no check, no removal and no edit reach it.
  expect(custody.list(CORRELATION)).toHaveLength(32);
  expect(execution.read(staged)?.staged).toBe(true);
  await expect(custody.verify(staged, CONTEXT)).rejects.toMatchObject({ code: "changed" });
  expect(() => {
    custody.remove(staged, CONTEXT);
  }).toThrow(expect.objectContaining({ code: "changed" }));
  await expect(custody.save("https://github.com", TOKEN, staged, CONTEXT)).rejects.toMatchObject({
    code: "changed",
  });
  // A further replacement finds the store over and stores nothing.
  await expect(
    custody.saveReplacement("https://github.com", TOKEN, CONTEXT, {
      id: "github:99999999-aaaa-4bbb-8ccc-eeeeeeeeeeee",
      accountId: 21,
      addressClass: "public",
    }),
  ).rejects.toMatchObject({ code: "credential-limit" });
  // Promoted with the connection it replaces gone in the same write, the store is full again.
  const [replaced] = custody.list(CORRELATION);
  if (replaced === undefined) throw new Error("Missing fixture connection");
  expect(
    execution.withCustodyLease(() => execution.promoteWithinLease(staged, replaced, CORRELATION)),
  ).toBe(true);
  const listed = custody.list(CORRELATION).map(({ id }) => id);
  expect(listed).toHaveLength(32);
  expect(listed).toContain(reserved);
  expect(listed).not.toContain(replaced.id);
  expect(() =>
    execution.withCustodyLease(() => execution.promoteWithinLease(staged, undefined, CORRELATION)),
  ).toThrow(expect.objectContaining({ code: "changed" }));
});

it.for([
  ["goes when the store has no room for it", 0, false],
  ["stays when the store has room for it beside the promoted one", 1, true],
] as const)(
  "promotes a staged token past a token saved since under the connection it replaced, which %s",
  async ([, freed, kept], context) => {
    const { open } = fixture(context);
    const { custody, execution } = open();
    for (let index = 0; index < 32; index += 1)
      await custody.save("https://github.com", TOKEN, undefined, CONTEXT);
    const staged = { id: "github:99999999-aaaa-4bbb-8ccc-dddddddddddd", generation: 1 };
    await custody.saveReplacement("https://github.com", TOKEN, CONTEXT, {
      id: staged.id,
      accountId: 21,
      addressClass: "public",
    });
    const [replaced, other] = custody.list(CORRELATION);
    if (replaced === undefined || other === undefined)
      throw new Error("Missing fixture connection");
    // A token saved under the replaced connection after its Pods moved, and maybe a freed slot.
    const newer = await custody.save("https://github.com", TOKEN, replaced, CONTEXT);
    if (newer.status !== "saved") throw new Error("Missing newer generation");
    if (freed > 0) custody.remove(other, CONTEXT);
    execution.withCustodyLease(() => execution.promoteWithinLease(staged, replaced, CORRELATION));
    const listed = custody.list(CORRELATION).map(({ id }) => id);
    // The store never lists more than its bound; the newer token stays only where it fits.
    expect(listed.length).toBeLessThanOrEqual(32);
    expect(listed).toContain(staged.id);
    expect(listed.includes(replaced.id)).toBe(kept);
  },
);

it("counts a staged token apart from the store's bound and holds at most one", async (context) => {
  const { open } = fixture(context);
  const { custody, execution } = open();
  for (let index = 0; index < 32; index += 1)
    await custody.save("https://github.com", TOKEN, undefined, CONTEXT);
  const first = { id: "github:99999999-aaaa-4bbb-8ccc-dddddddddddd", generation: 1 };
  const saved = await custody.saveReplacement("https://github.com", TOKEN, CONTEXT, {
    id: first.id,
    accountId: 21,
    addressClass: "public",
  });
  expect(saved).toMatchObject({ status: "saved", staged: true });
  // A freed slot takes a further replacement's token as an ordinary connection, not a second staged
  // one, and an ordinary connection fits there too while the staged one waits.
  const [freed] = custody.list(CORRELATION);
  if (freed === undefined) throw new Error("Missing fixture connection");
  custody.remove(freed, CONTEXT);
  const second = await custody.saveReplacement("https://github.com", TOKEN, CONTEXT, {
    id: "github:99999999-aaaa-4bbb-8ccc-eeeeeeeeeeee",
    accountId: 21,
    addressClass: "public",
  });
  expect(second).toMatchObject({ status: "saved", staged: false });
  expect(custody.list(CORRELATION)).toHaveLength(32);
  expect(execution.read(first)?.staged).toBe(true);
  // Full again with one staged token: neither a connection nor a replacement fits.
  await expect(custody.save("https://github.com", TOKEN, undefined, CONTEXT)).rejects.toMatchObject(
    { code: "credential-limit" },
  );
  await expect(
    custody.saveReplacement("https://github.com", TOKEN, CONTEXT, {
      id: "github:99999999-aaaa-4bbb-8ccc-ffffffffffff",
      accountId: 21,
      addressClass: "public",
    }),
  ).rejects.toMatchObject({ code: "credential-limit" });
});

it("stores nothing for a replacement token of another account", async (context) => {
  const { open, vault } = fixture(context);
  const { custody } = open();
  const refused = await custody.saveReplacement("https://github.com", TOKEN, CONTEXT, {
    id: "github:99999999-aaaa-4bbb-8ccc-dddddddddddd",
    accountId: 22,
    addressClass: "public",
  });
  // The account is compared before anything is written: no connection, no secret, no metadata.
  expect(refused).toEqual({ status: "refused", reason: "different-account" });
  expect(custody.list(CORRELATION)).toEqual([]);
  expect(vault.list()).toEqual([]);
});

it.for([
  ["an id that is already stored", "github:99999999-aaaa-4bbb-8ccc-dddddddddddd"],
  ["a value that is no connection id", "github:not-an-id"],
] as const)(
  "refuses %s as a reserved id and stores no second token",
  async ([, reserved], context) => {
    const { open, vault } = fixture(context);
    const { custody } = open();
    await custody.saveReplacement("https://github.com", TOKEN, CONTEXT, {
      id: "github:99999999-aaaa-4bbb-8ccc-dddddddddddd",
      accountId: 21,
      addressClass: "public",
    });
    const stored = vault.list().length;
    await expect(
      custody.saveReplacement("https://github.com", TOKEN, CONTEXT, {
        id: reserved,
        accountId: 21,
        addressClass: "public",
      }),
    ).rejects.toMatchObject({ code: "changed" });
    expect(custody.list(CORRELATION)).toHaveLength(1);
    expect(vault.list()).toHaveLength(stored);
  },
);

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

function journalOf(configPath: string): Journal {
  return createConnectorCredentialRetirementJournal(
    configPath,
    "github-connection-retirements.json",
    isGitHubSecretRef,
  );
}

it("retires a removed GitHub token after the process stopped between the metadata commit and the vault deletion", async (context) => {
  const { configPath, open, vault, cleanup } = fixture(context);
  const saved = await open().custody.save("https://github.com", TOKEN, undefined, CONTEXT);
  if (saved.status !== "saved") throw new Error("Missing saved fixture credential");
  const [reference] = vault.list();
  if (reference === undefined) throw new Error("Missing fixture ciphertext");
  expect(journalOf(configPath).list()).toEqual([]);

  const process = { stopAfterNextCommit: true, stopped: false };
  expect(() => {
    open(process).custody.remove(saved.connection, CONTEXT);
  }).toThrow(ProcessStopped);
  expect(vault.list()).toEqual([reference]);
  expect(journalOf(configPath).list()).toEqual([reference]);

  const restarted = open().custody;
  expect(restarted.list(CORRELATION)).toEqual([]);
  expect(vault.list()).toEqual([]);
  expect(journalOf(configPath).list()).toEqual([]);
  expect(cleanup).not.toHaveBeenCalled();
});

it("retires the replaced GitHub token and keeps the new one after the process stopped during a rotation", async (context) => {
  const { configPath, open, vault } = fixture(context);
  const saved = await open().custody.save("https://github.com", TOKEN, undefined, CONTEXT);
  if (saved.status !== "saved") throw new Error("Missing saved fixture credential");
  const [prior] = vault.list();
  if (prior === undefined) throw new Error("Missing fixture ciphertext");

  const process = { stopAfterNextCommit: true, stopped: false };
  await expect(
    open(process).custody.save("https://github.com", `${TOKEN}-rotated`, saved.connection, CONTEXT),
  ).rejects.toThrow(ProcessStopped);
  expect(vault.list()).toHaveLength(2);
  expect([...journalOf(configPath).list()].sort()).toEqual([...vault.list()].sort());

  const restarted = open();
  const [rotated] = restarted.custody.list(CORRELATION);
  if (rotated === undefined) throw new Error("Missing rotated fixture connection");
  expect(rotated).toMatchObject({ id: saved.connection.id, generation: 2 });
  expect(restarted.execution.resolveForExecution(rotated, CORRELATION)).toBe(`${TOKEN}-rotated`);
  expect(vault.list()).toHaveLength(1);
  expect(vault.list()).not.toContain(prior);
  expect(journalOf(configPath).list()).toEqual([]);
});

it("keeps the token and its connection when the retirement intent cannot be written", async (context) => {
  const { configPath, open, vault } = fixture(context);
  const { custody, execution } = open();
  const saved = await custody.save("https://github.com", TOKEN, undefined, CONTEXT);
  if (saved.status !== "saved") throw new Error("Missing saved fixture credential");
  const journalPath = join(configPath, "..", "credentials", "github-connection-retirements.json");
  writeFileSync(journalPath, "{invalid", { mode: 0o600 });
  expect(() => {
    custody.remove(saved.connection, CONTEXT);
  }).toThrow();
  rmSync(journalPath);
  expect(open().custody.list(CORRELATION)).toEqual([saved.connection]);
  expect(execution.resolveForExecution(saved.connection, CORRELATION)).toBe(TOKEN);
  expect(vault.list()).toHaveLength(1);
});

it("leaves no retirement intent behind after an ordinary save, rotation and removal", async (context) => {
  const { configPath, open, vault } = fixture(context);
  const { custody } = open();
  const saved = await custody.save("https://github.com", TOKEN, undefined, CONTEXT);
  if (saved.status !== "saved") throw new Error("Missing saved fixture credential");
  expect(journalOf(configPath).list()).toEqual([]);
  const rotated = await custody.save("https://github.com", `${TOKEN}-2`, saved.connection, CONTEXT);
  if (rotated.status !== "saved") throw new Error("Missing rotated fixture credential");
  expect(journalOf(configPath).list()).toEqual([]);
  custody.remove(rotated.connection, CONTEXT);
  expect(journalOf(configPath).list()).toEqual([]);
  expect(vault.list()).toEqual([]);
});

it("retires a token journaled before any metadata existed once the same process creates the first snapshot", async (context) => {
  const { configPath, open, vault, cleanup } = fixture(context);
  const process = { stopAfterNextCommit: false, stopBeforeNextCommit: true, stopped: false };
  await expect(
    open(process).custody.save("https://github.com", TOKEN, undefined, CONTEXT),
  ).rejects.toThrow(ProcessStopped);
  const [orphan] = vault.list();
  if (orphan === undefined) throw new Error("Missing interrupted fixture ciphertext");
  expect(journalOf(configPath).list()).toEqual([orphan]);

  // One process from here on. Without a snapshot the replay keeps the reference.
  cleanup.mockClear();
  const { custody } = open();
  expect(custody.list(CORRELATION)).toEqual([]);
  expect(vault.list()).toEqual([orphan]);
  expect(cleanup).toHaveBeenCalledExactlyOnceWith(
    CORRELATION,
    expect.objectContaining({ code: "metadata-missing" }),
  );
  expect(custody.list(CORRELATION)).toEqual([]);
  expect(cleanup).toHaveBeenCalledTimes(1);

  const saved = await custody.save("https://github.com", `${TOKEN}-next`, undefined, CONTEXT);
  if (saved.status !== "saved") throw new Error("Missing saved fixture credential");
  expect(vault.list()).toHaveLength(1);
  expect(vault.list()).not.toContain(orphan);
  expect(journalOf(configPath).list()).toEqual([]);
});
