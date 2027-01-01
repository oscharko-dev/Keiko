import { useEffect, useMemo } from "react";

import { newClientCorrelationId } from "@/lib/bff-correlation";
import type { CodingWorkbenchRuntimeActions } from "@/lib/coding-workbench-runtime-actions";

/** Holds an older saved draft, read late, apart from the text of this window's composer. */
export interface DraftJoinHold {
  readonly hold: (holder: string) => void;
  readonly release: (holder: string) => void;
}

/** Runs a submission that takes the composer's text, from the press until it has ended. */
export type HoldDraftWhile = (submission: () => Promise<void>) => Promise<void>;

/**
 * Keeps an older saved draft apart from the text a request consumes, so a success
 * removes only what was sent. The returned actions hold it from their call on, before the request
 * shows as pending; `claimed` then holds it until the window has settled the draft. A submission
 * that does something else first (a start that looks up its issue) runs inside `holdDraftWhile`.
 */
export function useSentDraftHold(
  actions: CodingWorkbenchRuntimeActions,
  claimed: boolean,
  draft: DraftJoinHold | undefined,
): { readonly actions: CodingWorkbenchRuntimeActions; readonly holdDraftWhile: HoldDraftWhile } {
  useEffect(() => {
    if (!claimed || draft === undefined) return;
    draft.hold("claimed");
    return (): void => draft.release("claimed");
  }, [claimed, draft]);
  return useMemo(() => {
    if (draft === undefined) return { actions, holdDraftWhile: (submission) => submission() };
    const holdDraftWhile: HoldDraftWhile = async (submission) => {
      const holder = newClientCorrelationId();
      draft.hold(holder);
      try {
        await submission();
      } finally {
        draft.release(holder);
      }
    };
    const holding =
      <Args extends readonly unknown[]>(send: (...args: Args) => Promise<void>) =>
      (...args: Args): Promise<void> =>
        holdDraftWhile(() => send(...args));
    return {
      holdDraftWhile,
      actions: {
        ...actions,
        start: holding(actions.start),
        submitFollowUp: holding(actions.submitFollowUp),
        retry: holding(actions.retry),
      },
    };
  }, [actions, draft]);
}
