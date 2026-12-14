import { describe, expect, it } from "vitest";
import {
  codingWorkbenchRunStartSelection,
  parseCodingWorkbenchRunStartSelection,
  parseCodingWorkbenchRuntimeStartRequest,
  resolveCodingWorkbenchRuntimeRetryRequest,
  validateCodingWorkbenchRuntimeSnapshot,
  type CodingWorkbenchKnowledgeScope,
  type CodingWorkbenchRunStartSelection,
  type CodingWorkbenchRuntimeRetryResolution,
  type CodingWorkbenchRuntimeStartRequest,
} from "./coding-workbench-runtime-api.js";

const start = {
  requestId: "request-1",
  taskIntent: "Fix the parser",
  requestedMode: "governed-assist",
  expectedWorkspace: { root: "/repo" },
} as const;

function admitted(extra: Record<string, unknown> = {}): CodingWorkbenchRunStartSelection {
  const parsed = parseCodingWorkbenchRuntimeStartRequest({ ...start, ...extra });
  if (!parsed.ok) throw new Error(parsed.errors.join("; "));
  return codingWorkbenchRunStartSelection(parsed.value);
}

function retry(
  frozen: CodingWorkbenchRunStartSelection,
  body: Record<string, unknown> = start,
): CodingWorkbenchRuntimeRetryResolution {
  return resolveCodingWorkbenchRuntimeRetryRequest(body, frozen, "governed-assist");
}

function value(result: CodingWorkbenchRuntimeRetryResolution): CodingWorkbenchRuntimeStartRequest {
  if (!result.ok) throw new Error(JSON.stringify(result));
  return result.value;
}

const capsule = (capsuleId: string): CodingWorkbenchKnowledgeScope => ({
  kind: "capsule",
  capsuleId,
});

// R6 (#4698): one explicit frozen start selection, inherited whole by a Retry, which states none.
// Nothing in it means something by being absent.
describe("the frozen start selection of a run", () => {
  it("states every field, the start's defaults included", () => {
    expect(admitted()).toEqual({
      projectMemory: { enabled: true },
      jiraPodId: null,
      githubPodId: null,
      knowledgeScopes: [],
      connectorScopes: [],
      mcpServers: "all-enabled",
    });
    expect(admitted({ projectMemory: { enabled: false }, mcpServers: [] })).toMatchObject({
      projectMemory: { enabled: false },
      mcpServers: [],
    });
  });

  it("validates a selection with the start's own field rules and requires every field", () => {
    expect(parseCodingWorkbenchRunStartSelection(admitted({ mcpServers: ["docs"] })).ok).toBe(true);
    expect(parseCodingWorkbenchRunStartSelection({ projectMemory: { enabled: true } }).ok).toBe(
      false,
    );
    expect(parseCodingWorkbenchRunStartSelection({ ...admitted(), taskIntent: "x" }).ok).toBe(
      false,
    );
    expect(
      parseCodingWorkbenchRunStartSelection({
        ...admitted(),
        connectorScopes: ["issue-tracker.admin"],
      }).ok,
    ).toBe(false);
    expect(parseCodingWorkbenchRunStartSelection({ ...admitted(), mcpServers: "every" }).ok).toBe(
      false,
    );
    expect(parseCodingWorkbenchRunStartSelection(null).ok).toBe(false);
  });

  it("is projected on the run snapshot and validated there", () => {
    const snapshot = {
      schemaVersion: "1",
      state: "recovery-required",
      revision: 1,
      updatedAt: "2026-12-14T00:00:00.000Z",
      runId: "run-1",
      startSelection: admitted({ projectMemory: { enabled: false } }),
    };
    expect(validateCodingWorkbenchRuntimeSnapshot(snapshot).ok).toBe(true);
    expect(
      validateCodingWorkbenchRuntimeSnapshot({
        ...snapshot,
        startSelection: { projectMemory: { enabled: false } },
      }).ok,
    ).toBe(false);
  });
});

describe("a Retry resolved against its predecessor's selection", () => {
  it("inherits the whole selection when the body states none", () => {
    const frozen = admitted({
      projectMemory: { enabled: false },
      knowledgeScopes: [capsule("c-1")],
      mcpServers: ["docs"],
    });

    expect(value(retry(frozen))).toMatchObject({
      projectMemory: { enabled: false },
      knowledgeScopes: [capsule("c-1")],
      mcpServers: ["docs"],
    });
  });

  it("inherits Pods, grants and the empty MCP choice exactly as frozen", () => {
    const frozen = admitted({
      jiraPodId: "11111111-1111-4111-8111-111111111111",
      githubPodId: "33333333-3333-4333-8333-333333333333",
      connectorScopes: ["issue-tracker.admin"],
      mcpServers: [],
    });
    expect(value(retry(frozen))).toMatchObject({
      jiraPodId: "11111111-1111-4111-8111-111111111111",
      githubPodId: "33333333-3333-4333-8333-333333333333",
      connectorScopes: ["issue-tracker.admin"],
      mcpServers: [],
    });
    expect(value(retry(admitted()))).not.toHaveProperty("mcpServers");
  });

  // #4698 review: a different selection is a new task's decision, so a Retry body that states any
  // selection, narrower or wider, is refused as invalid; nothing it states is read.
  it.each([
    ["a whole selection", { selection: { projectMemory: { enabled: false } } }],
    ["Project Memory", { projectMemory: { enabled: false } }],
    ["a Jira Pod", { jiraPodId: "22222222-2222-4222-8222-222222222222" }],
    ["a GitHub Pod", { githubPodId: "44444444-4444-4444-8444-444444444444" }],
    ["Knowledge scopes", { knowledgeScopes: [capsule("c-1")] }],
    ["connector scopes", { connectorScopes: [] }],
    ["MCP servers", { mcpServers: [] }],
  ])("refuses a Retry body that states %s", (_name, stated) => {
    expect(retry(admitted(), { ...start, ...stated })).toMatchObject({
      ok: false,
      kind: "invalid",
    });
  });

  it("refuses a malformed body before it looks at the selection", () => {
    expect(
      resolveCodingWorkbenchRuntimeRetryRequest(
        { ...start, taskIntent: "" },
        admitted(),
        "governed-assist",
      ),
    ).toMatchObject({ ok: false, kind: "invalid" });
  });

  // #4698 review: a Retry keeps or narrows its predecessor's mode; a broader one is refused, named.
  it("caps the mode at the mode the predecessor was started with", () => {
    const body = { ...start, requestedMode: "autonomous-delivery" };
    expect(
      resolveCodingWorkbenchRuntimeRetryRequest(body, admitted(), "supervised-coding"),
    ).toEqual({ ok: false, kind: "selection-widened", field: "requestedMode" });
    expect(
      value(resolveCodingWorkbenchRuntimeRetryRequest(body, admitted(), "autonomous-delivery"))
        .requestedMode,
    ).toBe("autonomous-delivery");
    expect(
      value(resolveCodingWorkbenchRuntimeRetryRequest(start, admitted(), "autonomous-delivery"))
        .requestedMode,
    ).toBe("governed-assist");
  });
});
