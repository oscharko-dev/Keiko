import { renderHook } from "@testing-library/react";
import { useRef, type Dispatch } from "react";
import { describe, expect, it, vi } from "vitest";
import { useCodingWorkbenchRuntimeActions } from "./coding-workbench-runtime-actions";
import {
  createInitialCodingWorkbenchRuntimeState,
  type CodingWorkbenchRuntimeStateAction,
} from "./coding-workbench-live-state";
import type { RuntimeMutationActions, RuntimeResources } from "./coding-workbench-runtime-hooks";

function mutations(): RuntimeMutationActions {
  return {
    start: vi.fn(() => Promise.resolve()),
    cancelStart: vi.fn(),
    leaveStart: vi.fn(),
    decideApproval: vi.fn(() => Promise.resolve()),
    stop: vi.fn(() => Promise.resolve()),
    takeover: vi.fn(() => Promise.resolve()),
    retry: vi.fn(() => Promise.resolve()),
    pause: vi.fn(() => Promise.resolve()),
    resume: vi.fn(() => Promise.resolve()),
    submitFollowUp: vi.fn(() => Promise.resolve()),
    revert: vi.fn(() => Promise.resolve()),
    inboxAction: vi.fn(() => Promise.resolve()),
    revokeResearchGrant: vi.fn(() => Promise.resolve()),
  };
}

function renderActions(
  dispatch: Dispatch<CodingWorkbenchRuntimeStateAction>,
  mutationActions = mutations(),
): {
  readonly actions: ReturnType<typeof useCodingWorkbenchRuntimeActions>;
  readonly resources: RuntimeResources;
} {
  let resources: RuntimeResources | undefined;
  const view = renderHook(() => {
    const stateRef = useRef(createInitialCodingWorkbenchRuntimeState());
    const profileSequence = useRef(0);
    const sourceSequence = useRef(0);
    resources = {
      prepareCodexSetup: vi.fn(() => Promise.resolve()),
      profileSequence,
      refreshProfile: vi.fn(() => Promise.resolve()),
      refreshRun: vi.fn(() => Promise.resolve()),
      readRunQuietly: vi.fn(() => Promise.resolve(true)),
      refreshRuntime: vi.fn(() => Promise.resolve()),
      refreshSource: vi.fn(() => Promise.resolve()),
      sourceSequence,
    };
    return useCodingWorkbenchRuntimeActions({
      stateRef,
      dispatch,
      resources,
      mutations: mutationActions,
      intent: { current: { pickedModelId: null, startWait: null } },
    });
  });
  if (resources === undefined) throw new Error("resources were not initialized");
  return { actions: view.result.current, resources };
}

describe("useCodingWorkbenchRuntimeActions", () => {
  it("dispatches a mode selection intent", () => {
    const dispatch = vi.fn();
    const { actions } = renderActions(dispatch);
    actions.setRequestedMode("supervised-coding");
    expect(dispatch).toHaveBeenCalledWith({ kind: "select-mode", mode: "supervised-coding" });
  });

  // A later yes must not send the left task's prompt from another task.
  it("tells the start under way that the person left its task", () => {
    const actions = mutations();
    renderActions(vi.fn(), actions).actions.dismissRefusal();
    expect(actions.leaveStart).toHaveBeenCalledOnce();
    expect(actions.cancelStart).not.toHaveBeenCalled();
  });

  it("dispatches a primary agent selection intent", () => {
    const dispatch = vi.fn();
    const { actions } = renderActions(dispatch);
    actions.setAgent("plan");
    expect(dispatch).toHaveBeenCalledWith({ kind: "select-agent", agent: "plan" });
  });

  it("dispatches model and reasoning selections", () => {
    const dispatch = vi.fn();
    const { actions } = renderActions(dispatch);

    actions.setSelectedModel("gpt-5.4");
    actions.setReasoningEffort("high");

    expect(dispatch).toHaveBeenNthCalledWith(1, {
      kind: "select-model",
      modelId: "gpt-5.4",
    });
    expect(dispatch).toHaveBeenNthCalledWith(2, {
      kind: "select-reasoning-effort",
      effort: "high",
    });
  });

  it("ignores re-selecting the active runtime preference without bumping sequences", () => {
    const dispatch = vi.fn();
    const { actions, resources } = renderActions(dispatch);
    actions.setRuntimePreference("managed-gateway");
    expect(dispatch).not.toHaveBeenCalled();
    expect(resources.profileSequence.current).toBe(0);
    expect(resources.sourceSequence.current).toBe(0);
  });

  it("invalidates in-flight profile and source refreshes when the preference changes", () => {
    const dispatch = vi.fn();
    const { actions, resources } = renderActions(dispatch);
    actions.setRuntimePreference("codex-subscription");
    expect(dispatch).toHaveBeenCalledWith({
      kind: "select-runtime-preference",
      preference: "codex-subscription",
    });
    expect(resources.profileSequence.current).toBe(1);
    expect(resources.sourceSequence.current).toBe(1);
  });
});
