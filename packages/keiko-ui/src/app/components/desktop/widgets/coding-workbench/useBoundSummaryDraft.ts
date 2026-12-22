import { useState } from "react";

export interface SummaryDraft {
  readonly active: boolean;
  readonly text: string;
  readonly change: (text: string) => void;
  readonly insert: (request: string) => void;
  /**
   * Drops the shown request once it was sent, unless it was edited since. It stays bound to the
   * checkout it was offered for, which may not be the one on screen when the answer arrives.
   * Absent while the saved draft is shown.
   */
  readonly discardSent: ((sent: string) => void) | undefined;
}

/**
 * A request the turn summary offered, bound to the task and checkout it was offered for. Another
 * checkout shows the saved draft instead and never this request, but the person may have edited it:
 * it is kept, and shown again with its own checkout, until it is sent or cleared.
 */
export function useBoundSummaryDraft(
  target: string | undefined,
  text: string,
  setText: (text: string) => void,
  focus: () => void,
): SummaryDraft {
  const [offers, setOffers] = useState<ReadonlyMap<string, string>>(() => new Map());
  const offered = target === undefined ? undefined : offers.get(target);
  const offer = (next: string): void => {
    if (target === undefined) return;
    setOffers((current) => {
      const changed = new Map(current);
      if (next === "") changed.delete(target);
      else changed.set(target, next);
      return changed;
    });
  };
  const discardSent = (sent: string): void => {
    if (target === undefined) return;
    setOffers((current) => {
      if (current.get(target) !== sent) return current;
      const changed = new Map(current);
      changed.delete(target);
      return changed;
    });
  };
  return {
    active: offered !== undefined,
    text: offered ?? text,
    change: offered === undefined ? setText : offer,
    insert: (request): void => {
      if (target === undefined) return;
      offer(request);
      focus();
    },
    discardSent: offered === undefined ? undefined : discardSent,
  };
}
