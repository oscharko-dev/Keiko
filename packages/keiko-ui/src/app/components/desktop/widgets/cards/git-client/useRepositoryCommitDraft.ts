import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import {
  useChatDraftUnloadGuard,
  usePrivateDraft,
  type ChatDraftPersistence,
} from "../../../hooks/useChatDraft";
import { registerWindowClosePreparation } from "../../../windows/chatWindowActivity";
import type { GitMutationOutcome } from "./git-client-seam";

interface Fields {
  readonly summary: string;
  readonly body: string;
}

interface Recovery {
  readonly text: string;
  readonly discard: () => void;
}

interface CommitDraft extends Fields {
  readonly canSuggest: boolean;
  readonly messageVersion: number;
  readonly recovery: Recovery | undefined;
  readonly leaveCheckout: () => Promise<boolean>;
  readonly persistence: ChatDraftPersistence | undefined;
  readonly setSummary: (summary: string) => void;
  readonly setBody: (body: string) => void;
  readonly applySuggestion: (fields: Fields | undefined) => void;
  readonly commitMessage: (
    perform: () => Promise<GitMutationOutcome>,
  ) => Promise<GitMutationOutcome>;
}

// The subject is a single-line input. Only the first LF is structural. All spaces and every
// other line ending belong to the author until the existing commit formatter builds the preview.
function fields(text: string): Fields {
  const split = text.indexOf("\n");
  return split < 0
    ? { summary: text, body: "" }
    : { summary: text.slice(0, split), body: text.slice(split + 1) };
}

function serialize({ summary, body }: Fields): string {
  return summary === "" && body === "" ? "" : summary + "\n" + body;
}

function useSelection(path: string | null, owner: string | undefined): string | undefined {
  const [last, setLast] = useState({ path, owner });
  // A failed refresh cannot reassign the open message. Each read and write still proves ownership.
  if (last.path !== path || (owner !== undefined && last.owner !== owner)) {
    setLast({ path, owner });
  }
  const verified = owner ?? (last.path === path ? last.owner : undefined);
  return path === null || verified === undefined ? undefined : verified + path;
}

type Message = ReturnType<typeof usePrivateDraft>;
type Suggestion = { readonly slot: string; readonly version: number; readonly fields: Fields };

function useSlotDiagnostic(controller: Message["controller"], slot: string): void {
  const lastSlot = useRef(slot);
  useLayoutEffect(() => {
    const previousSlot = lastSlot.current;
    if (previousSlot === slot) return;
    if (controller.entry(previousSlot).text.trim() !== "") {
      reportClientDiagnostic("git-client: commit draft cleared (repository-selection-changed)");
    }
    lastSlot.current = slot;
  }, [controller, slot]);
}

function useCommitFields(
  key: string | undefined,
  draft: Message,
): Pick<CommitDraft, "applySuggestion" | "setSummary" | "setBody"> & {
  readonly proposed: Fields | undefined;
  readonly canSuggest: boolean;
  readonly discardSubmitted: () => void;
} {
  const { controller, setText } = draft;
  const slot = key ?? "";
  const [suggestion, setSuggestion] = useState<Suggestion>();
  // A proposal cannot cover either side of a saved-message choice. Invalidate both the
  // request and its callback, even when resolving the conflict returns identical visible text.
  const entry = controller.entry(slot);
  const version = entry.editVersion;
  const canSuggest = entry.base !== undefined && !entry.conflict;
  const proposed =
    canSuggest && suggestion?.slot === slot && suggestion.version === version
      ? suggestion.fields
      : undefined;
  if (suggestion !== undefined && proposed === undefined) setSuggestion(undefined);
  useSlotDiagnostic(controller, slot);
  const change = useCallback(
    (part: Partial<Fields>): void => {
      // Both changes can arrive in one event before React renders again.
      if (key === undefined) return;
      const current = proposed ?? fields(controller.entry(slot).text);
      setSuggestion(undefined);
      setText(serialize({ ...current, ...part }));
    },
    [controller, slot, key, proposed, setText],
  );
  const setSummary = useCallback((summary: string): void => change({ summary }), [change]);
  const setBody = useCallback((body: string): void => change({ body }), [change]);
  const applySuggestion = useCallback(
    (draft: Fields | undefined): void => {
      if (canSuggest && !entry.conflict && entry.editVersion === version)
        setSuggestion(draft === undefined ? undefined : { slot, fields: draft, version });
    },
    [canSuggest, entry, slot, version],
  );
  const discardSubmitted = useCallback((): void => {
    setSuggestion((current) => (current === suggestion ? undefined : current));
  }, [suggestion]);
  return { setSummary, setBody, applySuggestion, proposed, discardSubmitted, canSuggest };
}

function useDraftClose(
  windowId: string | undefined,
  { prepareClose, isCloseReady }: ChatDraftPersistence,
): void {
  useLayoutEffect(() => {
    if (windowId === undefined) return;
    return registerWindowClosePreparation(windowId, prepareClose, isCloseReady);
  }, [windowId, prepareClose, isCloseReady]);
}

// A replacement at the same path can arrive without a navigation event. A local conflict then
// has no live checkout to return to. Keep a recoverable copy outside the new commit fields.
function recoveryForOtherCheckout({ controller }: Message, slot: string): Recovery | undefined {
  const prior = controller.firstUnsavedKey((key) => key !== slot && !controller.entry(key).pending);
  if (prior === undefined) return undefined;
  const entry = controller.entry(prior);
  const version = entry.editVersion;
  return {
    text: entry.text,
    discard: (): void => {
      if (controller.entry(prior) === entry && entry.editVersion === version && !entry.pending)
        controller.forget(prior);
    },
  };
}

export function useRepositoryCommitDraft(
  path: string | null,
  owner: string | undefined,
  windowId?: string,
): CommitDraft {
  const key = useSelection(path, owner);
  const draft = usePrivateDraft(key, "git-commit");
  const { controller, text, persistence } = draft;
  useDraftClose(windowId, persistence);
  useChatDraftUnloadGuard(controller, 0);
  const slot = key ?? "";
  const { setSummary, setBody, applySuggestion, proposed, discardSubmitted, canSuggest } =
    useCommitFields(key, draft);
  // Capture what was visible when this callback was offered. The preview may resolve after
  // a focus read adopted another window's newer revision, including identical subject and body.
  const version = controller.entry(slot).editVersion;
  const commitMessage = useCallback(
    async (perform: () => Promise<GitMutationOutcome>): Promise<GitMutationOutcome> => {
      const entry = controller.entry(slot);
      const result = await perform();
      if (result.status === "succeeded") {
        discardSubmitted();
        if (
          controller.entry(slot) === entry &&
          entry.editVersion === version &&
          entry.text === text &&
          !entry.conflict &&
          slot !== ""
        ) {
          controller.setText(slot, "");
          void controller.prepareClose();
        }
      }
      return result;
    },
    [controller, slot, discardSubmitted, text, version],
  );
  return {
    ...(proposed ?? fields(text)),
    setSummary,
    setBody,
    applySuggestion,
    canSuggest,
    messageVersion: version,
    commitMessage,
    leaveCheckout: persistence.prepareClose,
    recovery: recoveryForOtherCheckout(draft, slot),
    persistence: key === undefined ? undefined : persistence,
  };
}
