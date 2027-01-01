import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { MemoryId } from "@oscharko-dev/keiko-contracts";
import type { MemoryRecord, MemoryScope, UserId } from "@oscharko-dev/keiko-contracts/memory";
import { poolWordsOf } from "@oscharko-dev/keiko-memory-retrieval";
import { createMemoryVault, type MemoryVaultStore } from "@oscharko-dev/keiko-memory-vault";
import { memoriesUsedInAnswer, memoriesUsedInConversationAnswer } from "./memory-answer-use.js";

const cleanups: (() => void)[] = [];

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function blockEntry(id: string, bodyExcerpt: string): { memoryId: MemoryId; bodyExcerpt: string } {
  return { memoryId: id as MemoryId, bodyExcerpt };
}

function used(
  memories: readonly { memoryId: MemoryId; bodyExcerpt: string }[],
  answer: string,
  store?: readonly string[],
): readonly MemoryId[] {
  // The memories themselves, each once, stand for the store unless a test names one; a named store
  // holds a memory when it holds its text.
  const own = new Map(memories.map((memory) => [memory.memoryId, memory.bodyExcerpt]));
  const texts = store ?? [...own.values()];
  const pool = {
    words: poolWordsOf(texts),
    memoryIds: new Set<string>(
      [...own].filter(([, body]) => texts.includes(body)).map(([id]) => id),
    ),
  };
  return memoriesUsedInAnswer(memories, answer, pool);
}

describe("memoriesUsedInAnswer", () => {
  it("names a memory only when the answer uses its distinctive content", () => {
    expect(
      used(
        [
          blockEntry("used", "Use pnpm instead of npm for installs."),
          blockEntry("unused", "The user prefers compact terminal prompts."),
        ],
        "Use pnpm instead of npm for the install command.",
      ),
    ).toEqual(["used"]);
  });

  it("requires a whole repeated token before a bare Forget can target a recalled fact", () => {
    const memories = [blockEntry("db", "我爱Postgres")];
    expect(used(memories, "我用Postgres")).toEqual([]);
    expect(used(memories, "我爱Postgres")).toEqual(["db"]);
  });

  it("allows a short identity answer when the memory has few distinctive tokens", () => {
    expect(used([blockEntry("name", "My name is Paul.")], "Paul")).toEqual(["name"]);
  });

  it("names at most three memories per answer and each one once", () => {
    expect(
      used(
        [
          blockEntry("a", "The deploy target is staging-alpha."),
          blockEntry("a", "The deploy target is staging-alpha."),
          blockEntry("b", "The editor theme is solarized-light."),
          blockEntry("c", "The shell profile is zsh-prod."),
          blockEntry("d", "The registry mirror is artifactory-east."),
        ],
        "Use staging-alpha with solarized-light, zsh-prod and artifactory-east.",
      ),
    ).toEqual(["a", "b", "c"]);
  });

  it("names nothing for an empty answer or a memory of short words only", () => {
    expect(used([blockEntry("a", "Keiko uses Vitest.")], "")).toEqual([]);
    expect(used([blockEntry("g", "I am ok")], "I am ok")).toEqual([]);
  });
});

// Review of #4205 L5: with no word list, a word several memories state cannot tell which of them an
// answer used; only a word no other memory states can.
const STORE = [
  "The cat and the dog sleep.",
  "The train and the bus are late.",
  "The tea and the cake are ready.",
  "The desk and the chair are new.",
  "The lamp and the rug are old.",
  "Paul likes jazz.",
  "Anna rides bikes.",
  "Kafka runs here.",
];

describe("memoriesUsedInAnswer weighed against the store", () => {
  const cat = [blockEntry("cat", STORE[0] ?? "")];

  it("never names a memory for words most memories state", () => {
    expect(used(cat, "The answer and the result follow.", STORE)).toEqual([]);
    // "the" and "and" are common here, so "cat" alone is one of three distinctive words: enough.
    expect(used(cat, "The cat and the moon.", STORE)).toEqual(["cat"]);
  });

  it("never names a memory in a small store for words other memories share", () => {
    const small = ["The cat and the dog sleep.", "Paul likes jazz and tea.", "The bus is late."];
    expect(used(cat, "The answer and the result follow.", small)).toEqual([]);
    expect(used(cat, "Your cat and dog sleep.", small)).toEqual(["cat"]);
  });

  it.each([false, true])(
    "attributes near duplicates only by their unique detail (reversed: %s)",
    (reversed) => {
      const berlin = blockEntry("berlin", "The Atlas workshop is in Kreuzberg.");
      const hamburg = blockEntry("hamburg", "The Atlas workshop is in Altona.");
      const pair = reversed ? [hamburg, berlin] : [berlin, hamburg];
      expect(used(pair, "The Atlas workshop is tomorrow.")).toEqual([]);
      expect(used(pair, berlin.bodyExcerpt)).toEqual([berlin.memoryId]);
      expect(used(pair, hamburg.bodyExcerpt)).toEqual([hamburg.memoryId]);
    },
  );

  it("never names a memory for a topic several memories share", () => {
    const postgres = ["Wir nutzen Postgres heute.", "Postgres läuft im Cluster."];
    const memories = [blockEntry("pg", postgres[0] ?? "")];
    expect(used(memories, "Postgres ist schnell.", postgres)).toEqual([]);
    expect(used(memories, "Ihr nutzen Postgres heute.", postgres)).toEqual(["pg"]);
  });

  it("never names a recalled memory the store no longer holds for a word another memory states", () => {
    const gone = [blockEntry("gone", "Wir nutzen Postgres heute.")];
    const store = ["Postgres läuft im Cluster.", "Paul mag Jazz.", "Anna fährt Rad."];
    expect(used(gone, "Postgres läuft gut.", store)).toEqual([]);
    expect(used(gone, "Ihr nutzen Postgres heute.", store)).toEqual(["gone"]);
  });

  it("still names a memory whose own words the answer repeats", () => {
    expect(used(cat, "Your cat and dog sleep.", STORE)).toEqual(["cat"]);
  });
});

const USER_SCOPE: MemoryScope = { kind: "user", userId: "local-operator" as UserId };

function makeVault(): MemoryVaultStore {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "keiko-mem-answer-use-"));
  const vault = createMemoryVault({
    memoryDir: dir,
    env: { KEIKO_MEMORY_DIR: dir },
    vaultKey: Buffer.alloc(32, 5),
  });
  cleanups.push(() => {
    vault.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return vault;
}

function stored(id: string, body: string, at: number): MemoryRecord {
  return {
    id: id as MemoryId,
    schemaVersion: "1",
    scope: USER_SCOPE,
    type: "semantic-fact",
    body,
    provenance: {
      sourceKind: "system-default",
      capturedAt: at,
      confidence: 0.6,
      sensitivity: "public",
    },
    validity: { validFrom: at },
    status: "accepted",
    pinned: false,
    tags: [],
    createdAt: at,
    updatedAt: at,
  };
}

describe("memoriesUsedInConversationAnswer", () => {
  it("weighs the answer against the memories of the recalled scopes", () => {
    const vault = makeVault();
    const at = Date.now() - 10_000;
    STORE.forEach((body, index) => {
      vault.insertMemory(stored(`m${String(index)}`, body, at + index));
    });
    const memories = [blockEntry("m0", STORE[0] ?? "")];
    expect(
      memoriesUsedInConversationAnswer(
        vault,
        [USER_SCOPE],
        memories,
        "The answer and the result follow.",
      ),
    ).toEqual([]);
    expect(
      memoriesUsedInConversationAnswer(vault, [USER_SCOPE], memories, "Your cat and dog sleep."),
    ).toEqual(["m0"]);
  });
});
