"use client";

import { useEffect, useReducer, useRef, useState, type RefObject } from "react";
import type {
  CodingWorkbenchMode,
  CodingWorkbenchRuntimePreference,
} from "@oscharko-dev/keiko-contracts";
import type { ActiveWorkspaceApi } from "@/app/components/desktop/context/ActiveWorkspaceContext";
import {
  createInitialCodingWorkbenchRuntimeState,
  STREAMABLE_CODING_WORKBENCH_RUNTIME_STATES,
  type CodingWorkbenchRuntimeState,
} from "./coding-workbench-live-state";
import {
  useCodingWorkbenchRuntimeMutations,
  useCodingWorkbenchRuntimeResources,
} from "./coding-workbench-runtime-hooks";
import {
  useCodingWorkbenchRuntimeActions,
  type CodingWorkbenchModelIntent,
  type CodingWorkbenchRuntimeActions,
} from "./coding-workbench-runtime-actions";
import {
  codingWorkbenchStreamRunId,
  useCodingWorkbenchPairingEffect,
  useCodingWorkbenchRuntimeRefreshEffects,
  useCodingWorkbenchRuntimeStream,
  useCodingWorkbenchSessionRenewalEffect,
  useCodingWorkbenchWorkspaceEffect,
} from "./coding-workbench-runtime-effects";
import { codingWorkbenchRuntimeReducer } from "./coding-workbench-live-state";

export type { CodingWorkbenchRuntimeActions } from "./coding-workbench-runtime-actions";

export interface UseCodingWorkbenchRuntimeInput {
  readonly workspace: Pick<
    ActiveWorkspaceApi,
    | "activeBinding"
    | "activeInstance"
    | "loading"
    | "switching"
    | "error"
    | "readFailed"
    | "refresh"
  >;
  readonly initialRequestedMode?: CodingWorkbenchMode | undefined;
  readonly initialRuntimePreference?: CodingWorkbenchRuntimePreference | undefined;
}

export interface UseCodingWorkbenchRuntimeResult {
  readonly state: CodingWorkbenchRuntimeState;
  readonly actions: CodingWorkbenchRuntimeActions;
}

// #2386: a paused run stays live — the stream must survive Pause, or the follow-up's
// task-submitted event (and any later question signal) never reaches the timeline.
export const STREAMABLE_RUNTIME_STATES = STREAMABLE_CODING_WORKBENCH_RUNTIME_STATES;

// What the window itself owns about the model check: the person's pick, and a Start's wait.
// Closing the window ends the wait of a Start that is checking its model.
function useModelIntent(): RefObject<CodingWorkbenchModelIntent> {
  const intent = useRef<CodingWorkbenchModelIntent>({ pickedModelId: null, startWait: null });
  useEffect(
    () => (): void => {
      intent.current.startWait?.abort();
    },
    [],
  );
  return intent;
}

export function useCodingWorkbenchRuntime(
  input: UseCodingWorkbenchRuntimeInput,
): UseCodingWorkbenchRuntimeResult {
  const { activeBinding, activeInstance, error, readFailed, loading, switching } = input.workspace;
  const [state, dispatch] = useReducer(codingWorkbenchRuntimeReducer, undefined, () =>
    createInitialCodingWorkbenchRuntimeState(
      input.initialRequestedMode,
      input.initialRuntimePreference,
    ),
  );
  const [streamEpoch, setStreamEpoch] = useState(0);
  const stateRef = useRef(state);
  stateRef.current = state;
  const resources = useCodingWorkbenchRuntimeResources(stateRef, dispatch);
  const mutations = useCodingWorkbenchRuntimeMutations({
    stateRef,
    refreshRun: resources.refreshRun,
    dispatch,
  });
  useCodingWorkbenchPairingEffect(dispatch);
  useCodingWorkbenchSessionRenewalEffect(dispatch);
  const intent = useModelIntent();
  useCodingWorkbenchRuntimeRefreshEffects({ state, ...resources, intent });
  // Only an unreadable binding fails the workspace resource; a refused mutation left it standing.
  useCodingWorkbenchWorkspaceEffect({
    activeBinding,
    activeInstance,
    error: readFailed ? error : null,
    loading,
    switching,
    dispatch,
  });
  const streamRunId = codingWorkbenchStreamRunId(state, STREAMABLE_RUNTIME_STATES);
  useCodingWorkbenchRuntimeStream({
    runId: streamRunId,
    streamEpoch,
    stateRef,
    refreshRun: resources.refreshRun,
    dispatch,
    setStreamEpoch,
  });

  const actions = useCodingWorkbenchRuntimeActions({
    stateRef,
    dispatch,
    resources,
    mutations,
    intent,
  });
  return { state, actions };
}
