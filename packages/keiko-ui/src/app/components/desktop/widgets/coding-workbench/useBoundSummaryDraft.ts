import { useCallback, useEffect, useMemo, useReducer, useRef, type RefObject } from "react";
import { codingWorkbenchRequestDraftTask } from "@oscharko-dev/keiko-contracts/bff-wire";
import { newClientCorrelationId } from "@/lib/bff-correlation";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import type { DraftJoinHold } from "./useSentDraftHold";

import type { DraftEntry } from "../../hooks/chat-draft-state";
import { usePrivateDraft, type ChatDraftPersistence } from "../../hooks/useChatDraft";

export interface SummaryDraft {
  readonly active: boolean;
  readonly text: string;
  readonly change: (text: string) => void;
  readonly insert: (request: string) => void;
  /**
   * Drops the shown request once it was sent, while it still owns the draft. It stays bound to the
   * checkout it was offered for, which may not be the one on screen when the answer arrives.
   * Absent while the saved draft is shown.
   */
  readonly discardSent: ((sent: string) => void) | undefined;
  /**
   * Keeps an older saved request, read late, apart from the shown one while that is being sent, so
   * that discarding the sent text still finds it. Returns how to end the hold. Absent
   * while the saved draft is shown.
   */
  readonly holdSent: (() => () => void) | undefined;
  readonly joinHold?: DraftJoinHold | undefined;
  /** How the request itself is saved. Absent without a checkout to bind it to. */
  readonly persistence: ChatDraftPersistence | undefined;
}

/** An earlier request still tracked by Close, with recovery scoped to its private draft key. */
export function useEarlierSummaryDraft(
  controller: ReturnType<typeof usePrivateDraft>["controller"],
  visibleKey: string | undefined,
): ReturnType<typeof usePrivateDraft> | undefined {
  const key = controller.firstUnsavedKey(
    (candidate) =>
      candidate !== visibleKey && codingWorkbenchRequestDraftTask(candidate) !== undefined,
  );
  const draft = usePrivateDraft(key, "coding-workbench", undefined, controller);
  useEffect(() => {
    if (key !== undefined)
      reportClientDiagnostic("Coding Workbench showed recovery for an earlier summary draft.", {
        composerActivity: "summary-draft-recovery-shown",
      });
  }, [key]);
  return key === undefined ? undefined : draft;
}

/** What a send of the request does with it: hold it while it is under way, drop it once taken. */
function useSentRequest(
  controller: ReturnType<typeof usePrivateDraft>["controller"],
  target: string | undefined,
): {
  readonly discardSent: (sent: string) => void;
  readonly holdSent: () => () => void;
  readonly joinHold: DraftJoinHold;
} {
  const entry = target === undefined ? undefined : controller.entry(target);
  const observedEdit = entry?.editVersion;
  const heldEdits = useRef(new WeakMap<DraftEntry, number>());
  const discardSent = useCallback(
    (sent: string): void => {
      if (target === undefined || entry === undefined || entry.disposed || entry.text !== sent)
        return;
      if (entry.editVersion === (heldEdits.current.get(entry) ?? observedEdit)) {
        controller.setText(target, "");
      } else {
        reportClientDiagnostic("Coding Workbench kept a changed summary draft after send.", {
          composerActivity: "summary-draft-retained",
        });
      }
    },
    [controller, entry, observedEdit, target],
  );
  const joinHold = useMemo(
    (): DraftJoinHold => ({
      hold: (holder): void => {
        if (target === undefined || entry === undefined || entry.disposed) return;
        // Start can hold this request during issue preview, before the mutation becomes pending.
        // Its later settlement hold shares the same edit, even after a remote reread.
        if (entry.holds.size === 0) heldEdits.current.set(entry, entry.editVersion);
        controller.holdJoin(target, holder);
      },
      release: (holder): void => {
        if (target === undefined || entry === undefined || entry.disposed) return;
        controller.releaseJoin(target, holder);
        if (entry.holds.size === 0) heldEdits.current.delete(entry);
      },
    }),
    [controller, entry, target],
  );
  const holdSent = useCallback((): (() => void) => {
    const holder = newClientCorrelationId();
    joinHold.hold(holder);
    return (): void => joinHold.release(holder);
  }, [joinHold]);
  return { discardSent, holdSent, joinHold };
}

/** The requests the person has seen, and the one the field showed last. */
function useSeenRequests(
  controller: ReturnType<typeof usePrivateDraft>["controller"],
  target: string | undefined,
  text: string,
  textArrived: boolean | undefined,
): {
  readonly seen: RefObject<ReadonlySet<string>>;
  /** Records which request the field shows in this render, if any; the person sees it now. */
  readonly show: (request: string | undefined) => void;
} {
  // A request read from the server arrives late. Unseen, it never takes the place of the window's own text,
  // typed or restored, nor of the empty field the person is in: their next key or Enter would reach a
  // text they did not see coming. One that was shown, or that they asked for, stays shown, but only
  // until it is empty: the next one is new to the person again.
  const seen = useRef<ReadonlySet<string>>(new Set());
  const shown = useRef<string | undefined>(undefined);
  // A new task or history selection can change the window draft while a request is away.
  // Keep the request private to its checkout, but let the newer draft keep the field on return.
  const previousText = useRef(text);
  const unchanged = previousText.current === text;
  previousText.current = text;
  // A saved draft that arrives behind the shown request does not take the field from it either: the
  // person's next key belongs to the request they see.
  const stays = textArrived === true && shown.current === target ? target : undefined;
  seen.current = new Set(
    [...seen.current].filter(
      (key) => (unchanged || key === stays) && controller.entry(key).text !== "",
    ),
  );
  const show = (request: string | undefined): void => {
    shown.current = request;
    if (request !== undefined) seen.current = new Set([...seen.current, request]);
  };
  return { seen, show };
}

/**
 * A request the turn summary offered, bound to the task and checkout it was offered for. Another
 * checkout shows the saved draft instead and never this request, but the person may have edited it:
 * it is kept, also across a reload, and shown again with its own checkout, until it is sent or
 * cleared. `target` names that checkout and is the request's own private draft on the server.
 *
 * `text` is the window's own saved text. A request the person has not seen yet waits while that text
 * is not blank, and while `held`: they are in the composer, or the saved text is not known yet.
 * `textArrived` says that a saved draft, not the person, last changed that text.
 */
export function useBoundSummaryDraft(
  target: string | undefined,
  text: string,
  setText: (text: string) => void,
  focus: () => void,
  held: boolean,
  sharedController: ReturnType<typeof usePrivateDraft>["controller"],
  textArrived?: boolean,
): SummaryDraft {
  const request = usePrivateDraft(target, "coding-workbench", undefined, sharedController);
  const { controller } = request;
  const [, reveal] = useReducer((count: number): number => count + 1, 0);
  const { seen, show } = useSeenRequests(controller, target, text, textArrived);
  const offered = target !== undefined && request.text !== "";
  const active = offered && (seen.current.has(target) || (!held && text.trim() === ""));
  show(active ? target : undefined);
  const sending = useSentRequest(controller, target);
  return {
    active,
    text: active ? request.text : text,
    change: active ? request.setText : setText,
    insert: (next): void => {
      if (target === undefined) return;
      seen.current = new Set([...seen.current, target]);
      // One that still waits unseen is shown instead of being overwritten.
      if (request.text === "") request.setText(next);
      else reveal();
      focus();
    },
    ...(active ? sending : { discardSent: undefined, holdSent: undefined }),
    persistence: target === undefined ? undefined : request.persistence,
  };
}
