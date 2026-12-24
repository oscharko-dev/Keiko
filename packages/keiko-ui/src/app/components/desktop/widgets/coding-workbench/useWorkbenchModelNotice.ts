import {
  codingWorkbenchVisibleIdentity,
  type CodingWorkbenchRuntimeState,
} from "@/lib/coding-workbench-live-state";
import type { ChatSessionCatalog } from "../../context/ChatSessionContext";
import { useModelActivation, type ModelActivation } from "@/lib/useModelActivation";
import {
  catalogVerdicts,
  CHOSEN_MODEL_REMOVED_BLOCKER,
  classifySetup,
  type SetupCondition,
} from "@/lib/setup-condition";
import type { CodingWorkbenchTranslate } from "./coding-workbench-i18n";
import { useSavedCodingModel } from "./codingModelPreference";
import { visibleWorkbenchNotice, type WorkbenchAlertNotice } from "./codingWorkbenchLabels";
import {
  configuredCatalogModels,
  workbenchModelReadiness,
  type WorkbenchModelReadiness,
} from "./codingWorkbenchModelReadiness";

export interface WorkbenchModelNotice {
  /** The visible sentence and severity selected from the same readiness or failure fact. */
  readonly alert: WorkbenchAlertNotice | null;
  readonly modelReadiness: WorkbenchModelReadiness | null;
  readonly modelActivation: ModelActivation;
  /** Whether what is missing is a setup step (a calm hint) or a real failure (#4848). */
  readonly setup: SetupCondition;
  /** The model in question is not known yet, because the saved choice has not been read. */
  readonly awaitingSavedModel: boolean;
}

// The source's closed reason for having no usable model, or null when it has one.
function sourceBlocker(state: CodingWorkbenchRuntimeState): string | null {
  const source = state.source.value;
  if (state.source.status !== "ready" || source === null || source.available) return null;
  return source.unavailableReason ?? null;
}

// Until the saved choice has arrived, a missing activation cannot say which model is meant: the
// elected default may not be the person's model (#4873).
function awaitsSavedChoice(state: CodingWorkbenchRuntimeState, savedLoaded: boolean): boolean {
  return (
    !savedLoaded &&
    state.selectedModelId === null &&
    sourceBlocker(state) === "conversation-not-ready"
  );
}

// A working run keeps its own model and its composer offers no other, and before a repository is
// chosen there is no composer: nothing to choose yet.
function asksForAnotherModel(input: {
  readonly state: CodingWorkbenchRuntimeState;
  readonly setupVisible: boolean;
  readonly chosenModelRemoved: boolean;
}): boolean {
  if (!input.chosenModelRemoved || input.setupVisible) return false;
  return codingWorkbenchVisibleIdentity(input.state).source === "selection";
}

function modelBlocker(
  state: CodingWorkbenchRuntimeState,
  choiceRemoved: boolean,
  choiceUnknown: boolean,
): string | null {
  if (choiceRemoved) return CHOSEN_MODEL_REMOVED_BLOCKER;
  return choiceUnknown ? null : sourceBlocker(state);
}

/**
 * The Workbench's alert and its in-place model activation (U-12, #4491): which sentence the alert
 * carries ("not activated yet" or "did not pass its readiness check") and the person's own
 * activation, which runs the same check as Settings > Models. While it runs, the "checking" state
 * replaces the alert instead of repeating it.
 */
export function useWorkbenchModelNotice(input: {
  readonly state: CodingWorkbenchRuntimeState;
  readonly catalog: ChatSessionCatalog | null;
  readonly t: CodingWorkbenchTranslate;
  readonly setupVisible: boolean;
  readonly authorityError: string | null;
  /** The chosen model is gone and another one can be picked (`useCodingModelSelection`). */
  readonly chosenModelRemoved: boolean;
  /** The branch the checkout moved to outside Keiko since the window last read it (U-39). */
  readonly checkoutBranchChangedTo?: string | null;
}): WorkbenchModelNotice {
  const { state, t } = input;
  const modelActivation = useModelActivation("coding-workbench");
  const saved = useSavedCodingModel();
  const unknown = awaitsSavedChoice(state, saved.loaded);
  const readiness = workbenchModelReadiness({
    state,
    models: configuredCatalogModels(input.catalog),
    savedModelId: saved.modelId,
    activation: modelActivation.state,
  });
  const removed = asksForAnotherModel(input);
  const modelReadiness = unknown || removed ? null : readiness;
  const setup = classifySetup({
    modelBlocker: modelBlocker(state, removed, unknown),
    modelReadiness: modelReadiness?.kind ?? null,
    catalog: catalogVerdicts(input.catalog?.modelCatalogRead?.capabilities),
    repositoryBound: !input.setupVisible,
  });
  const alert =
    unknown || modelActivation.state.status === "running"
      ? null
      : visibleWorkbenchNotice(
          state,
          t,
          input.setupVisible,
          input.authorityError,
          modelReadiness,
          input.checkoutBranchChangedTo ?? null,
          setup,
        );
  return { alert, modelReadiness, modelActivation, setup, awaitingSavedModel: unknown };
}
