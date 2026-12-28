import { join } from "node:path";
import { Script } from "node:vm";
import { expect, it, vi, type Mock } from "vitest";
import { repositoryInstructionSource } from "./opencodeNativeRepositoryInstructions.js";

interface Entry {
  readonly key: string;
  readonly value: string;
}

interface EntryPort {
  readonly list: (input: { readonly sessionID: string }) => Promise<readonly Entry[]>;
  readonly put: (input: Entry & { readonly sessionID: string }) => Promise<void>;
  readonly remove: (input: { readonly sessionID: string; readonly key: string }) => Promise<void>;
}

interface InstructionsFixture {
  readonly entries: ReadonlyMap<string, string>;
  readonly bind: () => Promise<void>;
  readonly copy: (text: string | undefined) => void;
  readonly refuseRead: (error: Error) => void;
  readonly put: Mock<EntryPort["put"]>;
  readonly remove: Mock<EntryPort["remove"]>;
}

function fixture(): InstructionsFixture {
  let copy: string | undefined;
  let readFailure: Error | undefined;
  const entries = new Map([["another-plugin", "Other session instructions."]]);
  const put = vi.fn<EntryPort["put"]>(({ sessionID, key, value }) => {
    expect(sessionID).toBe("ses_run");
    expect(Buffer.byteLength(JSON.stringify(value), "utf8")).toBeLessThanOrEqual(256 * 1024);
    entries.set(key, value);
    return Promise.resolve();
  });
  const remove = vi.fn<EntryPort["remove"]>(({ sessionID, key }) => {
    expect(sessionID).toBe("ses_run");
    entries.delete(key);
    return Promise.resolve();
  });
  const bind = new Script(
    repositoryInstructionSource().replace(/^import .*$/gmu, "") + "\nbindRepositoryInstructions;",
  ).runInNewContext({
    Buffer,
    join,
    process: { env: { OPENCODE_CONFIG_DIR: "/keiko-test/private" } },
    readFile: (target: string): Promise<string> => {
      expect(target).toBe(join("/keiko-test/private", "keiko-repository-instructions.md"));
      if (readFailure !== undefined) return Promise.reject(readFailure);
      if (copy === undefined) {
        return Promise.reject(Object.assign(new Error("Fixture absent"), { code: "ENOENT" }));
      }
      return Promise.resolve(copy);
    },
  }) as (
    ctx: { session: { instructions: { entry: EntryPort } } },
    sessionID: string,
  ) => Promise<void>;
  const entry: EntryPort = {
    list: () => Promise.resolve([...entries].map(([key, value]) => ({ key, value }))),
    put,
    remove,
  };
  return {
    entries,
    bind: (): Promise<void> => bind({ session: { instructions: { entry } } }, "ses_run"),
    copy: (text: string | undefined): void => {
      copy = text;
    },
    refuseRead: (error: Error): void => {
      readFailure = error;
    },
    put,
    remove,
  };
}

it("attaches, replaces and removes only Keiko's instruction entries", async () => {
  const producer = fixture();
  await producer.bind();
  expect(producer.put).not.toHaveBeenCalled();
  producer.copy("Use tabs.");
  await producer.bind();
  await producer.bind();
  expect(producer.put).toHaveBeenCalledOnce();
  producer.copy("Use spaces.");
  await producer.bind();
  expect(producer.entries.get("keiko-repository-instructions-000")).toBe("Use spaces.");
  producer.copy(undefined);
  await producer.bind();
  expect(producer.remove).toHaveBeenCalledOnce();
  expect([...producer.entries]).toEqual([["another-plugin", "Other session instructions."]]);
});

it("keeps private custody failures out of model requests and error text", async () => {
  const producer = fixture();
  producer.copy("Use tabs.");
  await producer.bind();
  const failure = new Error("An internal reason with a private filename");
  producer.refuseRead(failure);
  await expect(producer.bind()).rejects.toThrow(
    /^The runtime could not read the repository instructions\.$/u,
  );
  expect(producer.put).toHaveBeenCalledOnce();
  expect(producer.remove).not.toHaveBeenCalled();
});

it("rejects a failed instruction entry update before admitting the prompt", async () => {
  const producer = fixture();
  producer.copy("Use tabs.");
  producer.put.mockRejectedValueOnce(new Error("An internal reason with a private filename"));
  await expect(producer.bind()).rejects.toThrow(
    /^The runtime could not attach the repository instructions\.$/u,
  );
  expect(producer.entries.has("keiko-repository-instructions-000")).toBe(false);
});

it("preserves oversized JSON text in order and removes old parts when it shrinks", async () => {
  const producer = fixture();
  const copy = 'Use "quotes", \\ and Unicode \u{1f642}.\n\x01'.repeat(9_000);
  producer.copy(copy);
  await producer.bind();
  expect(producer.put.mock.calls.length).toBeGreaterThan(1);
  expect(producer.put.mock.calls.map(([entry]) => entry.value).join("")).toBe(copy);
  producer.copy("Shorter instructions.");
  await producer.bind();
  expect([...producer.entries]).toEqual([
    ["another-plugin", "Other session instructions."],
    ["keiko-repository-instructions-000", "Shorter instructions."],
  ]);
});
