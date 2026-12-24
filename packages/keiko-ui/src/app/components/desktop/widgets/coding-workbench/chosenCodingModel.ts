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
  /** The window selected this model by itself; `elected` when no choice led to it. */
  readonly adopted: (modelId: string | null, elected: boolean) => void;
  readonly picked: () => void;
}

export interface ChosenCodingModelInput {
  readonly selectedId: string | null;
  readonly savedId: string | null;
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

function chosenModelId(
  input: ChosenCodingModelInput,
  electedId: string | null,
  lostId: string | null,
): string | null {
  if (input.selectedId === null) return lostId ?? input.savedId;
  if (input.selectedId !== electedId) return input.selectedId;
  return lists(input.offered, electedId) ? null : input.savedId;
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

export function useChosenCodingModel(input: ChosenCodingModelInput): ChosenCodingModel {
  const [electedId, setElectedId] = useState<string | null>(null);
  const [lostId, setLostId] = useState<string | null>(null);
  const chosenId = chosenModelId(input, electedId, lostId);
  const isListed = chosenId !== null && lists(input.configured, chosenId);
  const lost = lostModelId(input, chosenId, isListed, lostId);
  if (lost !== lostId) setLostId(lost);
  const adopted = useCallback((modelId: string | null, elected: boolean): void => {
    setElectedId(elected ? modelId : null);
  }, []);
  const picked = useCallback((): void => {
    setElectedId(null);
    setLostId(null);
  }, []);
  return {
    lost: lost ?? undefined,
    asks: lost !== null && !isListed && (input.loading || input.offered.length > 0),
    listed: isListed ? chosenId : undefined,
    adopted,
    picked,
  };
}
