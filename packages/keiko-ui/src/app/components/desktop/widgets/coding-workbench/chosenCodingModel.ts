import { useCallback, useState } from "react";
import type { ModelCapability } from "@oscharko-dev/keiko-contracts";

// Keiko never puts another model in the place of one the person chose. Only a default this window
// elected itself gives way to another default; every other selection counts as the person's. While
// the gateway lists the chosen model, the window keeps it selected, also when it is not activated or
// failed its check: the notices of that model say what to do. When it is listed no longer, nothing
// is selected and the setup hint asks the person (`chosen-model-removed`, ADR-0171 D2), until the
// model is listed again or the person picks one, whatever another window saves meanwhile. After a
// reload the server only says that the chosen model is gone, not which one it was (`UNNAMED_MODEL`).

/** The person's choice while its model is not configured and the server cannot name it. */
export const UNNAMED_MODEL: unique symbol = Symbol("unnamed chosen model");
type ChosenModelId = string | typeof UNNAMED_MODEL;

export interface ChosenCodingModel {
  /** The chosen model that was gone, until it is selected again or the person picks another. */
  readonly lost: ChosenModelId | undefined;
  /** Whether the hint asks for another model: there is one to choose, or the list is being read. */
  readonly asks: boolean;
  /** The chosen model while it is listed, whether it can be used or not. */
  readonly listed: string | undefined;
  /** The selected model is a default this window elected, which may give way to another. */
  readonly elected: boolean;
  /** The window selected this model by itself; `elected` when no choice led to it. */
  readonly adopted: (modelId: string | null, elected: boolean) => void;
  readonly picked: () => void;
}

export interface ChosenCodingModelInput {
  readonly selectedId: string | null;
  readonly savedId: string | null;
  /** The server said which model the person chose last, or that there is none. */
  readonly savedKnown: boolean;
  /** A choice is stored, but its model is not configured, so `savedId` is null. */
  readonly savedRemoved?: boolean | undefined;
  /** `savedId` is that removed model, configured again. */
  readonly savedReturned?: boolean | undefined;
  /** A run works with the selected model, so the selection stays. */
  readonly running: boolean;
  /** Every configured model, activated or not. */
  readonly configured: readonly ModelCapability[];
  /** The coding models the picker offers; empty while the list is read again. */
  readonly offered: readonly ModelCapability[];
  readonly loading: boolean;
  /** The model list and the saved choice were read, so an absent model is really gone. */
  readonly settled: boolean;
}

function lists(models: readonly ModelCapability[], modelId: ChosenModelId | null): boolean {
  return models.some((model) => model.id === modelId);
}

function savedChoice(input: ChosenCodingModelInput): ChosenModelId | null {
  return input.savedRemoved === true ? UNNAMED_MODEL : input.savedId;
}

/** The removed choice has its name again once its model is configured again. */
function named(input: ChosenCodingModelInput, id: ChosenModelId | null): ChosenModelId | null {
  return id === UNNAMED_MODEL && input.savedReturned === true ? input.savedId : id;
}

/** The model's id, or undefined when there is none to name. */
export function nameOf(id: ChosenModelId | null | undefined): string | undefined {
  return typeof id === "string" ? id : undefined;
}

interface ElectedDefault {
  readonly modelId: string;
  /** The saved choice could not be read yet, so this default only stands in for it. */
  readonly standsIn: boolean;
  /** The choice it stood in for, taken as soon as no run works with the default. */
  readonly owedId: ChosenModelId | null;
}

function chosenModelId(
  input: ChosenCodingModelInput,
  elected: ElectedDefault | null,
  lostId: ChosenModelId | null,
): ChosenModelId | null {
  if (input.selectedId === null) return lostId ?? elected?.owedId ?? savedChoice(input);
  if (input.selectedId !== elected?.modelId) return input.selectedId;
  // A choice saved later, in another window, is for windows opened from then on.
  return input.running ? null : elected.owedId;
}

function lostModelId(
  input: ChosenCodingModelInput,
  chosenId: ChosenModelId | null,
  isListed: boolean,
  lostId: ChosenModelId | null,
): ChosenModelId | null {
  if (isListed && input.selectedId !== null) return null;
  if (!input.settled || isListed) return lostId;
  return chosenId;
}

/**
 * The first answer about the saved choice settles what the default stood in for: nothing, another
 * model, or the default itself, which then is the person's choice.
 */
function settledDefault(
  elected: ElectedDefault | null,
  input: ChosenCodingModelInput,
): ElectedDefault | null {
  if (elected?.standsIn !== true || !input.savedKnown) return elected;
  const owedId = savedChoice(input);
  return owedId === elected.modelId ? null : { ...elected, standsIn: false, owedId };
}

/** Another default, or none for now, still owes the choice the one before it owed. */
function nextDefault(
  previous: ElectedDefault | null,
  modelId: string | null,
  savedKnown: boolean,
): ElectedDefault | null {
  const owedId = previous?.owedId ?? null;
  if (modelId === null) return previous?.standsIn === true || owedId !== null ? previous : null;
  return { modelId, standsIn: !savedKnown, owedId };
}

/** Another model can be picked, or the list that would name one is being read. */
function canAsk(input: ChosenCodingModelInput): boolean {
  return input.loading || input.offered.length > 0;
}

export function useChosenCodingModel(input: ChosenCodingModelInput): ChosenCodingModel {
  const [elected, setElected] = useState<ElectedDefault | null>(null);
  const [lostId, setLostId] = useState<ChosenModelId | null>(null);
  const chosenId = named(input, chosenModelId(input, elected, lostId));
  const isListed = chosenId !== null && lists(input.configured, chosenId);
  const lost = lostModelId(input, chosenId, isListed, named(input, lostId));
  if (lost !== lostId) setLostId(lost);
  const { savedKnown } = input;
  const settled = settledDefault(elected, input);
  if (settled !== elected) setElected(settled);
  const adopted = useCallback(
    (modelId: string | null, byDefault: boolean): void => {
      setElected((previous) => (byDefault ? nextDefault(previous, modelId, savedKnown) : null));
    },
    [savedKnown],
  );
  const picked = useCallback((): void => {
    setElected(null);
    setLostId(null);
  }, []);
  return {
    lost: lost ?? undefined,
    asks: lost !== null && !isListed && canAsk(input),
    listed: isListed ? nameOf(chosenId) : undefined,
    elected: input.selectedId !== null && input.selectedId === elected?.modelId,
    adopted,
    picked,
  };
}
