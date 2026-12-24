import { useCallback, useState } from "react";
import type { ModelCapability } from "@oscharko-dev/keiko-contracts";

// Keiko never puts another model in the place of one the person chose. Only a default this window
// elected itself may give way to another default; every other selection is a person's (a pick, the
// saved choice, the model of a run). When the gateway lists that model no longer, nothing is
// selected and the setup hint asks the person (`chosen-model-removed`, ADR-0171 D2).

export interface ChosenCodingModel {
  /** The chosen model that is gone, while the gateway still lists other coding models. */
  readonly removed: string | undefined;
  /** The choice to come back to as soon as it is listed again. */
  readonly remembered: string | null;
  /** The window selected this model by itself; `elected` when no choice led to it. */
  readonly adopted: (modelId: string | null, elected: boolean) => void;
  readonly picked: () => void;
}

export interface ChosenCodingModelInput {
  readonly selectedId: string | null;
  readonly savedId: string | null;
  /** Every configured model, activated or not. */
  readonly configured: readonly ModelCapability[];
  /** The coding models the picker offers. */
  readonly offered: readonly ModelCapability[];
  /** The model list and the saved choice were read, so an absent model is really gone. */
  readonly settled: boolean;
}

function chosenModelId(
  input: ChosenCodingModelInput,
  electedId: string | null,
  lostId: string | null,
): string | null {
  const own = input.selectedId ?? lostId;
  if (own === null) return input.savedId;
  return own === electedId ? null : own;
}

function removedChoice(input: ChosenCodingModelInput, chosen: string | null): string | undefined {
  if (!input.settled || chosen === null || input.offered.length === 0) return undefined;
  return input.configured.some((model) => model.id === chosen) ? undefined : chosen;
}

export function useChosenCodingModel(input: ChosenCodingModelInput): ChosenCodingModel {
  const [electedId, setElectedId] = useState<string | null>(null);
  const [lostId, setLostId] = useState<string | null>(null);
  const removed = removedChoice(input, chosenModelId(input, electedId, lostId));
  const adopted = useCallback(
    (modelId: string | null, elected: boolean): void => {
      setElectedId(elected ? modelId : null);
      setLostId(removed ?? null);
    },
    [removed],
  );
  const picked = useCallback((): void => {
    setElectedId(null);
    setLostId(null);
  }, []);
  return { removed, remembered: removed ?? lostId ?? input.savedId, adopted, picked };
}
