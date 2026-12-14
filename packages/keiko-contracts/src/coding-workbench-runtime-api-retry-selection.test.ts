import { describe, expect, it } from "vitest";
import {
  codingWorkbenchRunStartSelection,
  parseCodingWorkbenchRunStartSelection,
  parseCodingWorkbenchRuntimeStartRequest,
  resolveCodingWorkbenchRuntimeRetryRequest,
  type CodingWorkbenchRunStartSelection,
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

function resolved(
  body: Record<string, unknown>,
  frozen: CodingWorkbenchRunStartSelection,
): ReturnType<typeof resolveCodingWorkbenchRuntimeRetryRequest> {
  return resolveCodingWorkbenchRuntimeRetryRequest({ ...start, ...body }, frozen);
}

function value(
  result: ReturnType<typeof resolveCodingWorkbenchRuntimeRetryRequest>,
): CodingWorkbenchRuntimeStartRequest {
  if (!result.ok) throw new Error(result.errors.join("; "));
  return result.value;
}

const capsule = (capsuleId: string): Record<string, string> => ({ kind: "capsule", capsuleId });

// R6 (#4698): one frozen start selection, inherited by a Retry that may only narrow it.
describe("the frozen start selection of a run", () => {
  it("freezes memory on by default and only the selection fields a start states", () => {
    expect(admitted()).toEqual({ projectMemory: { enabled: true } });
    expect(admitted({ projectMemory: { enabled: false }, mcpServers: ["docs"] })).toEqual({
      projectMemory: { enabled: false },
      mcpServers: ["docs"],
    });
  });

  it("validates a persisted selection with the start's own field rules", () => {
    expect(parseCodingWorkbenchRunStartSelection(admitted({ mcpServers: ["docs"] })).ok).toBe(true);
    expect(parseCodingWorkbenchRunStartSelection({}).ok).toBe(false);
    expect(
      parseCodingWorkbenchRunStartSelection({ projectMemory: { enabled: true }, taskIntent: "x" })
        .ok,
    ).toBe(false);
    expect(
      parseCodingWorkbenchRunStartSelection({
        projectMemory: { enabled: true },
        connectorScopes: ["issue-tracker.admin"],
      }).ok,
    ).toBe(false);
    expect(parseCodingWorkbenchRunStartSelection(null).ok).toBe(false);
  });
});

describe("a Retry resolved against its predecessor's selection", () => {
  it("inherits every selection field the body leaves out", () => {
    const frozen = admitted({
      projectMemory: { enabled: false },
      knowledgeScopes: [capsule("c-1")],
      mcpServers: ["docs"],
    });

    expect(value(resolved({}, frozen))).toMatchObject({
      projectMemory: { enabled: false },
      knowledgeScopes: [capsule("c-1")],
      mcpServers: ["docs"],
    });
  });

  it("accepts a body that only narrows: memory off, fewer scopes, the same Pod", () => {
    const frozen = admitted({
      knowledgeScopes: [capsule("c-1"), capsule("c-2")],
      mcpServers: ["docs", "wiki"],
    });

    expect(
      value(
        resolved(
          {
            projectMemory: { enabled: false },
            knowledgeScopes: [{ capsuleId: "c-2", kind: "capsule" }],
            mcpServers: [],
          },
          frozen,
        ),
      ),
    ).toMatchObject({
      projectMemory: { enabled: false },
      knowledgeScopes: [{ capsuleId: "c-2", kind: "capsule" }],
      mcpServers: [],
    });
  });

  it.each([
    [
      "memory on after a run with memory off",
      { projectMemory: { enabled: true } },
      "projectMemory",
    ],
    [
      "a Knowledge scope it was not admitted with",
      { knowledgeScopes: [capsule("c-9")] },
      "knowledgeScopes",
    ],
    ["another MCP server", { mcpServers: ["shell"] }, "mcpServers"],
  ])("refuses a body that widens the snapshot: %s", (_name, body, field) => {
    const frozen = admitted({
      projectMemory: { enabled: false },
      knowledgeScopes: [capsule("c-1")],
      mcpServers: ["docs"],
    });

    expect(resolved(body, frozen)).toEqual({
      ok: false,
      errors: [`body contradicts the run's start snapshot: ${field}`],
    });
  });

  it("refuses a Pod the run was not admitted with", () => {
    const frozen = admitted();
    const result = resolved({ githubPodId: "pod-github-1" }, frozen);

    expect(result.ok).toBe(false);
  });

  it("requires the memory choice only when the predecessor froze no selection", () => {
    expect(resolveCodingWorkbenchRuntimeRetryRequest(start, undefined).ok).toBe(false);
    expect(
      resolveCodingWorkbenchRuntimeRetryRequest(
        { ...start, projectMemory: { enabled: true } },
        undefined,
      ).ok,
    ).toBe(true);
  });

  it("refuses a malformed body before it looks at the selection", () => {
    expect(
      resolveCodingWorkbenchRuntimeRetryRequest({ ...start, taskIntent: "" }, admitted()).ok,
    ).toBe(false);
  });
});
