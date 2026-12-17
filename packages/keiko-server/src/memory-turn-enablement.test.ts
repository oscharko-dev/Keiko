// #4698 review: an answer shows the memory its attempts already sent, whatever the switch says now.
import { describe, expect, it, vi } from "vitest";
import type { ConversationMemoryResultWire } from "@oscharko-dev/keiko-contracts/bff-wire";
import type { MemoryId } from "@oscharko-dev/keiko-contracts/memory";
import type { MemoryRenderedVersion } from "@oscharko-dev/keiko-contracts/memory-workflow-port";
import type { UiHandlerDeps } from "./deps.js";
import { bindChatMemoryRenderedVersion, chatMemoryRenderedVersion } from "./memory-admission.js";
import { answerMemoryResult, emptyMemoryResult } from "./memory-turn-enablement.js";

const SENT: ConversationMemoryResultWire = {
  context: {
    enabled: true,
    text: "# Relevant memories\n- (relevant) The deploy window is Tuesday.",
    memories: [],
    budget: { tokens: 400, used: 20 },
  },
  actions: [],
};

// Memory switched off by the operator after the attempts went out; no vault to re-read.
const MEMORY_OFF = {
  memoryOperatorSwitch: "off",
  memoryVault: undefined,
} as unknown as UiHandlerDeps;

const RENDERED_VERSION: MemoryRenderedVersion = {
  bodySha256: "a".repeat(64),
  earlier: [{ memoryId: "mem-earlier" as MemoryId, bodySha256: "b".repeat(64) }],
};

// A result as retrieval stamps it: each entry has its own server-only association.
const VERSIONED: ConversationMemoryResultWire = {
  ...SENT,
  context: {
    ...SENT.context,
    memories: [
      bindChatMemoryRenderedVersion(
        {
          memoryId: "mem-1",
          bodyExcerpt: "The deploy window is Tuesday.",
          inclusionReason: "relevant",
          sourceKind: "explicit-user-instruction",
          sensitivity: "public",
          confidence: 0.9,
          status: "accepted",
          capturedAt: 1,
        },
        RENDERED_VERSION,
      ),
    ],
    profile: {
      tokens: 4,
      entries: [
        bindChatMemoryRenderedVersion(
          { memoryId: "mem-2", text: "Prefers pnpm." },
          RENDERED_VERSION,
        ),
      ],
    },
  },
};

// Memory on; no vault to re-read, so a precomputed result passes through unfiltered.
const MEMORY_ON = {
  memoryVault: undefined,
  store: { readMemoryPersonSetting: () => ({ enabled: true }) },
} as unknown as UiHandlerDeps;

type Recall = () => Promise<ConversationMemoryResultWire>;
const recallNothing: Recall = () => Promise.resolve(emptyMemoryResult(true));
const recallVersioned: Recall = () => Promise.resolve(VERSIONED);

describe("answerMemoryResult", () => {
  it.each([
    ["a precomputed result", VERSIONED, recallNothing],
    ["a fresh recall", undefined, recallVersioned],
  ])("never hands %s to the browser with its rendered versions", async (_name, sent, recall) => {
    const shown = await answerMemoryResult(MEMORY_ON, { enabled: true }, sent, recall);
    expect(shown.context.memories.map((entry) => entry.memoryId)).toEqual(["mem-1"]);
    expect(shown.context.profile?.entries).toEqual([{ memoryId: "mem-2", text: "Prefers pnpm." }]);
    const serialized = JSON.stringify(shown);
    expect(serialized).not.toContain("version");
    expect(serialized).not.toContain(RENDERED_VERSION.bodySha256);
    expect(serialized).not.toContain("mem-earlier");
    for (const entry of [...shown.context.memories, ...(shown.context.profile?.entries ?? [])]) {
      expect(chatMemoryRenderedVersion(entry)).toBe(RENDERED_VERSION);
    }
  });

  it("keeps a precomputed result the attempts sent after Memory was switched off", async () => {
    const recall = vi.fn(() => Promise.resolve(emptyMemoryResult(true)));
    await expect(answerMemoryResult(MEMORY_OFF, { enabled: true }, SENT, recall)).resolves.toEqual(
      SENT,
    );
    expect(recall).not.toHaveBeenCalled();
  });

  it("asks the live switch before a fresh recall", async () => {
    const recall = vi.fn(() => Promise.resolve(SENT));
    await expect(
      answerMemoryResult(MEMORY_OFF, { enabled: true }, undefined, recall),
    ).resolves.toEqual(emptyMemoryResult(false));
    expect(recall).not.toHaveBeenCalled();
  });
});
