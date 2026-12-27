"use client";

import { useEffect, type ReactNode, type RefObject } from "react";

import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import { modelSetupStep, type SetupCondition, type SetupStep } from "@/lib/setup-condition";
import type { ModelActivation } from "@/lib/useModelActivation";
import { SetupHint, type SetupHintAction } from "../../SetupHint";
import {
  useCodingWorkbenchTranslate,
  type CodingWorkbenchTranslate,
} from "./coding-workbench-i18n";
import type { WorkbenchModelReadiness } from "./codingWorkbenchModelReadiness";

// #4848: a Workbench that only waits to be set up says what comes next, calmly. A model nobody
// activated yet keeps its in-place activation (U-12) as the hint's action; any other model step
// opens Settings > Models; a missing repository opens the window's own repository picker. A
// repository alone needs no hint: the setup card below already is that step. A chosen model that is
// gone opens the composer's own model picker: the person chooses, never Keiko.

interface HintInput {
  readonly readiness: WorkbenchModelReadiness | null;
  readonly activation: ModelActivation;
  readonly onOpenSettings: (() => void) | undefined;
  /** Both absent while their picker is locked: the hint then names the step without the action. */
  readonly onChooseRepository: (() => void) | undefined;
  readonly onChooseModel: (() => void) | undefined;
  readonly modelContextTooSmall: boolean;
}

/** The model this window can activate in place, or null. */
function inPlaceModel(input: HintInput, first: SetupStep): string | null {
  return first === "activate-model" && input.readiness?.kind === "not-activated"
    ? input.readiness.modelId
    : null;
}

function stepAction(
  step: SetupStep,
  input: HintInput,
  t: CodingWorkbenchTranslate,
  primary: boolean,
): SetupHintAction | null {
  if (step === "choose-repository") {
    if (input.onChooseRepository === undefined) return null;
    const label = t("codingWorkbench.setupHint.action.choose-repository");
    return { label, onSelect: input.onChooseRepository, primary };
  }
  if (step === "choose-another-model") {
    if (input.onChooseModel === undefined) return null;
    const label = t("codingWorkbench.setupHint.action.choose-another-model");
    return { label, onSelect: input.onChooseModel, primary };
  }
  const model = inPlaceModel(input, step);
  if (model !== null) {
    return {
      label: t("codingWorkbench.modelActivation.action", { model }),
      onSelect: (): void => input.activation.activate(model),
      primary,
      testId: "coding-workbench-model-activation",
    };
  }
  const open = input.onOpenSettings;
  if (open === undefined) return null;
  return { label: t(`codingWorkbench.setupHint.action.${step}`), onSelect: open, primary };
}

function hintActions(
  steps: readonly SetupStep[],
  input: HintInput,
  t: CodingWorkbenchTranslate,
): readonly SetupHintAction[] {
  return steps
    .map((step, index) => stepAction(step, input, t, index === 0))
    .filter((action): action is SetupHintAction => action !== null);
}

/** Focuses and opens one of the window's own pickers, found by its accessible name. */
export function openWorkbenchPicker(scope: RefObject<HTMLElement | null>, name: string): void {
  const label = JSON.stringify(name);
  const picker = scope.current?.querySelector<HTMLElement>(`[aria-label=${label}]`);
  picker?.focus();
  picker?.click();
}

export function CodingWorkbenchSetupHint({
  setup,
  ...input
}: HintInput & { readonly setup: SetupCondition }): ReactNode {
  const t = useCodingWorkbenchTranslate();
  const step = modelSetupStep(setup);
  const running = input.activation.state.status === "running";
  const steps = setup.kind === "setup-needed" ? setup.steps : [];
  const shownSteps = step === null || running ? "" : steps.join("+");
  useEffect(() => {
    // Body-free: the closed step names only, never a model or repository.
    if (shownSteps !== "")
      reportClientDiagnostic(`[keiko] coding workbench setup hint: ${shownSteps}`);
  }, [shownSteps]);
  if (step === null || running) return null;
  const model = inPlaceModel(input, step);
  return (
    <SetupHint
      mark="model"
      testId="coding-workbench-setup-hint"
      title={t(`codingWorkbench.setupHint.${step}.title`)}
      body={modelSetupBody(step, model, input.modelContextTooSmall, t)}
      actions={hintActions(steps, input, t)}
    />
  );
}

function modelSetupBody(
  step: NonNullable<ReturnType<typeof modelSetupStep>>,
  model: string | null,
  contextTooSmall: boolean,
  t: CodingWorkbenchTranslate,
): string {
  if (model !== null) {
    return t("codingWorkbench.source.unavailableReason.conversation-not-activated", { model });
  }
  if (step === "choose-model" && contextTooSmall) {
    return t("codingWorkbench.source.unavailableReason.model-context-window-insufficient");
  }
  return t(`codingWorkbench.setupHint.${step}.body`);
}
