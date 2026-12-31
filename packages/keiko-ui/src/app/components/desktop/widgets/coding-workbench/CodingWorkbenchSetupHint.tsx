"use client";

import { useEffect, useState, type ReactNode } from "react";

import { fetchConfig } from "@/lib/api";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import { clientErrorEvidence } from "@/lib/client-error-evidence";
import { correlationIdOf } from "@/lib/client-error-summary";
import { bffRequestErrorKind } from "@/lib/http";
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
    return { step, label, onSelect: input.onChooseRepository, primary };
  }
  if (step === "choose-another-model") {
    if (input.onChooseModel === undefined) return null;
    const label = t("codingWorkbench.setupHint.action.choose-another-model");
    return { step, label, onSelect: input.onChooseModel, primary };
  }
  const model = inPlaceModel(input, step);
  if (model !== null) {
    return {
      step,
      label: t("codingWorkbench.modelActivation.action", { model }),
      onSelect: (): void => input.activation.activate(model),
      primary,
      testId: "coding-workbench-model-activation",
    };
  }
  const open = input.onOpenSettings;
  if (open === undefined) return null;
  return { step, label: t(`codingWorkbench.setupHint.action.${step}`), onSelect: open, primary };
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

// A window can remount while the same setup step remains visible. Only retain
// its closed step names for this page session. No window key goes into evidence.
const lastHints = new Map<string, string>();

function recordHint(windowKey: string | undefined, steps: string): void {
  if (windowKey !== undefined) {
    if (steps === "") {
      lastHints.delete(windowKey);
      return;
    }
    if (lastHints.get(windowKey) === steps) return;
    lastHints.set(windowKey, steps);
  }
  if (steps !== "") reportClientDiagnostic(`[keiko] coding workbench setup hint: ${steps}`);
}

// A stored model record the server refused for its permissions explains why the model is no longer
// activated. It explains nothing else: a removed model or a too small context keeps its own words.
function useModelMemoryRefused(step: SetupStep | null): boolean {
  const [refused, setRefused] = useState(false);
  useEffect(() => {
    let current = true;
    if (step === null) return undefined;
    fetchConfig().then(
      (answer) => {
        if (current) setRefused(answer.config?.modelMemoryRefused === true);
      },
      (error: unknown) => {
        reportClientDiagnostic("[keiko] coding workbench setup hint: model record state unread", {
          correlationId: correlationIdOf(error),
          errorKind: bffRequestErrorKind(error),
          errorEvidence: clientErrorEvidence(error),
        });
      },
    );
    return (): void => {
      current = false;
    };
  }, [step]);
  return step === "activate-model" && refused;
}

export function CodingWorkbenchSetupHint({
  windowKey,
  setup,
  ...input
}: HintInput & {
  readonly setup: SetupCondition;
  readonly windowKey: string | undefined;
}): ReactNode {
  const t = useCodingWorkbenchTranslate();
  const step = modelSetupStep(setup);
  const running = input.activation.state.status === "running";
  const refused = useModelMemoryRefused(step);
  const steps = setup.kind === "setup-needed" ? setup.steps : [];
  const shownSteps = step === null || running ? "" : steps.join("+");
  useEffect(() => {
    recordHint(windowKey, shownSteps);
  }, [windowKey, shownSteps]);
  if (step === null || running) return null;
  const model = inPlaceModel(input, step);
  const actions = hintActions(steps, input, t);
  return (
    <SetupHint
      mark="model"
      testId="coding-workbench-setup-hint"
      title={t(`codingWorkbench.setupHint.${refused ? "memory-refused" : step}.title`)}
      body={
        refused
          ? t("codingWorkbench.setupHint.memory-refused.body")
          : modelSetupBody(step, model, input.modelContextTooSmall, actions, t)
      }
      actions={actions}
    />
  );
}

function modelSetupBody(
  step: NonNullable<ReturnType<typeof modelSetupStep>>,
  model: string | null,
  contextTooSmall: boolean,
  actions: readonly SetupHintAction[],
  t: CodingWorkbenchTranslate,
): string {
  if (model !== null) {
    return t("codingWorkbench.source.unavailableReason.conversation-not-activated", { model });
  }
  if (step === "choose-model" && contextTooSmall) {
    return t("codingWorkbench.source.unavailableReason.model-context-window-insufficient");
  }
  // Beside its action the sentence names only what is missing; without one it names the path.
  const hasAction = actions.some((action) => action.step === step);
  if (!hasAction && (step === "choose-model" || step === "activate-model")) {
    return t(`codingWorkbench.setupHint.${step}.bodyWithPath`);
  }
  return t(`codingWorkbench.setupHint.${step}.body`);
}
