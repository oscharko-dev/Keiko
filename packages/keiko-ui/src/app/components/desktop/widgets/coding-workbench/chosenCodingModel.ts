import { useCallback, useState } from "react";
import type { ModelCapability } from "@oscharko-dev/keiko-contracts";

// Keiko never puts another model in the place of one the person chose. Only a default this window
// elected itself gives way to another default; every other selection counts as the person's. While
// the gateway lists the chosen model, the window keeps it selected, also when it is not activated or
// failed its check: the notices of that model say what to do. When it is listed no longer, nothing
// is selected and the setup hint asks the person (`chosen-model-removed`, ADR-0171 D2), until the
// model is listed again or the person picks one, whatever another window saves meanwhile.

export interface ChosenCodingModel {
  /** The chosen model that was gone, until it is selected again or the person picks another. */
  readonly lost: string | undefined;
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

function lists(models: readonly ModelCapability[], modelId: string | null): boolean {
  return models.some((model) => model.id === modelId);
}

interface ElectedDefault {
  readonly modelId: string;
  /** The saved choice could not be read yet, so this default only stands in for it. */
  readonly standsIn: boolean;
  /** The choice it stood in for, taken as soon as no run works with the default. */
  readonly owedId: string | null;
}

function chosenModelId(
  input: ChosenCodingModelInput,
  elected: ElectedDefault | null,
  lostId: string | null,
): string | null {
  if (input.selectedId === null) return lostId ?? elected?.owedId ?? input.savedId;
  if (input.selectedId !== elected?.modelId) return input.selectedId;
  // A choice saved later, in another window, is for windows opened from then on.
  return input.running ? null : elected.owedId;
}

function lostModelId(
  input: ChosenCodingModelInput,
  chosenId: string | null,
  isListed: boolean,
  lostId: string | null,
): string | null {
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
  { savedKnown, savedId }: ChosenCodingModelInput,
): ElectedDefault | null {
  if (elected?.standsIn !== true || !savedKnown) return elected;
  return savedId === elected.modelId ? null : { ...elected, standsIn: false, owedId: savedId };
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
  const [lostId, setLostId] = useState<string | null>(null);
  const chosenId = chosenModelId(input, elected, lostId);
  const isListed = chosenId !== null && lists(input.configured, chosenId);
  const lost = lostModelId(input, chosenId, isListed, lostId);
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
    listed: isListed ? chosenId : undefined,
    elected: input.selectedId !== null && input.selectedId === elected?.modelId,
    adopted,
    picked,
  };
}
