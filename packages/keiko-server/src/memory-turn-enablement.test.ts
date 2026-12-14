// #4698 review: an answer shows the memory its attempts already sent, whatever the switch says now.
import { describe, expect, it, vi } from "vitest";
import type { ConversationMemoryResultWire } from "@oscharko-dev/keiko-contracts/bff-wire";
import type { UiHandlerDeps } from "./deps.js";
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

describe("answerMemoryResult", () => {
  it("keeps a precomputed result the attempts sent after Memory was switched off", async () => {
    const recall = vi.fn(() => Promise.resolve(emptyMemoryResult(true)));
    await expect(answerMemoryResult(MEMORY_OFF, { enabled: true }, SENT, recall)).resolves.toBe(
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
