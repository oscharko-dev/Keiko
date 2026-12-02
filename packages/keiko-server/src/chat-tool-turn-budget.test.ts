import { describe, expect, it } from "vitest";
import { DEFAULT_LIMITS } from "@oscharko-dev/keiko-contracts/runtime/harness";
import {
  CHAT_TOOL_TURN_BUDGET,
  chatToolTurnBudget,
  chatToolTurnLimits,
} from "./chat-tool-turn-budget.js";
import { JIRA_DRAFT_BATCH_DURATION_MS_MAX } from "@oscharko-dev/keiko-connectors/jira-provider";
import { jiraMutationDeclarations } from "@oscharko-dev/keiko-connectors/jira-provider";

describe("chat tool turn budget (#4175)", () => {
  // Owner decision 2026-11-24: self-hosted models cost nothing per call, so healthy long work
  // (a 200-300 requirement import, long Jira/MCP analyses) is never ended by a small bound.
  it("pins the owner-decided turn bounds", () => {
    expect(CHAT_TOOL_TURN_BUDGET.maxToolCalls).toBe(10_000);
    expect(CHAT_TOOL_TURN_BUDGET.maxRuntimeMs).toBe(480 * 60_000);
    expect(chatToolTurnLimits(CHAT_TOOL_TURN_BUDGET)).toMatchObject({
      maxIterations: 10_001,
      maxModelCalls: 20_002,
      maxWallTimeMs: 480 * 60_000,
    });
  });

  it("keeps the Jira batch deadlines below the turn deadline", () => {
    expect(JIRA_DRAFT_BATCH_DURATION_MS_MAX).toBe(CHAT_TOOL_TURN_BUDGET.maxRuntimeMs - 15 * 60_000);
    const draft = jiraMutationDeclarations().find((entry) => entry.name === "jira.draft");
    expect(draft?.descriptor.bounds.maxDurationMs).toBe(
      CHAT_TOOL_TURN_BUDGET.maxRuntimeMs - 10 * 60_000,
    );
  });

  it("is sized beyond the former fixed coding-harness caps", () => {
    expect(CHAT_TOOL_TURN_BUDGET.maxRuntimeMs).toBeGreaterThan(DEFAULT_LIMITS.maxWallTimeMs);
    expect(CHAT_TOOL_TURN_BUDGET.maxToolCalls).toBeGreaterThan(DEFAULT_LIMITS.maxToolCalls);
    expect(CHAT_TOOL_TURN_BUDGET.maxPatchBytes).toBe(0);
    // Keiko does not limit tokens (#4346): the turn budget carries no cumulative prompt quota.
    expect(Object.keys(CHAT_TOOL_TURN_BUDGET).sort()).toEqual([
      "maxPatchBytes",
      "maxRuntimeMs",
      "maxToolCalls",
    ]);
    expect(Object.isFrozen(CHAT_TOOL_TURN_BUDGET)).toBe(true);
  });

  it("derives every loop ceiling from the envelope budget", () => {
    const budget = {
      maxRuntimeMs: 1_000,
      maxToolCalls: 4,
      maxPatchBytes: 0,
    } as const;
    expect(chatToolTurnLimits(budget)).toMatchObject({
      maxIterations: 5,
      maxModelCalls: 10,
      maxToolCalls: 4,
      maxWallTimeMs: 1_000,
    });
  });

  it("uses a composed budget and falls back to the default", () => {
    const narrow = {
      maxRuntimeMs: 1,
      maxToolCalls: 1,
      maxPatchBytes: 0,
    } as const;
    expect(chatToolTurnBudget({ chatToolTurnBudget: narrow })).toBe(narrow);
    expect(chatToolTurnBudget({})).toBe(CHAT_TOOL_TURN_BUDGET);
  });

  it("never widens the default the stored transcript admits", () => {
    const wide = {
      maxRuntimeMs: 1,
      maxToolCalls: CHAT_TOOL_TURN_BUDGET.maxToolCalls + 1,
      maxPatchBytes: 0,
    } as const;
    expect(chatToolTurnBudget({ chatToolTurnBudget: wide })).toEqual({
      maxRuntimeMs: 1,
      maxToolCalls: CHAT_TOOL_TURN_BUDGET.maxToolCalls,
      maxPatchBytes: 0,
    });
  });
});
