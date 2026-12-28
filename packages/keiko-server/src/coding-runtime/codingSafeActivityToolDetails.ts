import {
  codingSafeActivityToolDetailChars,
  type CodingSafeActivityToolDetail,
  type CodingSafeActivityToolPresentation,
} from "@oscharko-dev/keiko-contracts/runtime/coding-safe-activity";

/** The texts a row sheds under byte pressure: what a call ran, sent, printed, failed with or asked. */
export type HeldToolDetail = Omit<
  CodingSafeActivityToolDetail,
  "schemaVersion" | "runId" | "callId"
>;

/**
 * Shed call texts (#4586) and complete edit diffs, beside the feed, by call id. A row that
 * shed its detail says so (`detailOmitted`) and its texts are read from here. They leave with the
 * row. `chars` counts the held texts in UTF-16 code units against `maxChars`, a memory bound alone:
 * when it is reached the oldest held detail goes first and its row reads no detail.
 */
export interface RetainedToolDetails {
  readonly byCall: Map<string, HeldDetailEntry>;
  readonly maxChars: number;
  chars: number;
}

interface HeldDetailEntry {
  readonly detail: HeldToolDetail;
  readonly chars: number;
}

export function createRetainedToolDetails(maxChars: number): RetainedToolDetails {
  return { byCall: new Map(), maxChars, chars: 0 };
}

export function cloneRetainedToolDetails(store: RetainedToolDetails): RetainedToolDetails {
  return { byCall: new Map(store.byCall), maxChars: store.maxChars, chars: store.chars };
}

/** Puts `source`'s state back into `target`, keeping `target`'s identity. */
export function restoreRetainedToolDetails(
  target: RetainedToolDetails,
  source: RetainedToolDetails,
): void {
  target.byCall.clear();
  for (const [callId, entry] of source.byCall) target.byCall.set(callId, entry);
  target.chars = source.chars;
}

/** The shed texts of a presentation, or undefined when it carries none. */
export function toolDetailTexts(
  presentation: CodingSafeActivityToolPresentation | undefined,
): HeldToolDetail | undefined {
  if (presentation === undefined) return undefined;
  const { command, input, output, errorText, taskPrompt } = presentation;
  const detail: HeldToolDetail = {
    ...(command === undefined ? {} : { command }),
    ...(input === undefined ? {} : { input }),
    ...(output === undefined ? {} : { output }),
    ...(errorText === undefined ? {} : { errorText }),
    ...(taskPrompt === undefined ? {} : { taskPrompt }),
  };
  return Object.keys(detail).length === 0 ? undefined : Object.freeze(detail);
}

/** A detail read combines the visible or shed preview with the separately retained diff. */
export function readableToolDetail(
  presentation: CodingSafeActivityToolPresentation | undefined,
  held: HeldToolDetail | undefined,
): HeldToolDetail | undefined {
  if (presentation?.textsWithheld === true) return undefined;
  if (presentation?.detailOmitted === true) return held;
  const texts = toolDetailTexts(presentation);
  return held?.fullDiff === undefined ? texts : { ...texts, fullDiff: held.fullDiff };
}

/**
 * Holds the texts a row is about to shed. A newer hold for the same call replaces the older one;
 * the oldest holds go while the store is over its bound. A detail larger than the whole bound is
 * not held.
 */
export function holdToolDetail(
  store: RetainedToolDetails,
  callId: string,
  detail: HeldToolDetail,
): void {
  releaseToolDetail(store, callId);
  const chars = codingSafeActivityToolDetailChars(detail);
  if (chars > store.maxChars) return;
  store.byCall.set(callId, { detail, chars });
  store.chars += chars;
  for (const [oldest, entry] of store.byCall) {
    if (store.chars <= store.maxChars) return;
    store.byCall.delete(oldest);
    store.chars -= entry.chars;
  }
}

export function releaseToolDetail(store: RetainedToolDetails, callId: string): void {
  const entry = store.byCall.get(callId);
  if (entry === undefined) return;
  store.byCall.delete(callId);
  store.chars -= entry.chars;
}

export function heldToolDetail(
  store: RetainedToolDetails,
  callId: string,
): HeldToolDetail | undefined {
  return store.byCall.get(callId)?.detail;
}
