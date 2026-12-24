import type { AskHumanFailureKind } from "./log.js";

export type AskHumanUnavailableKind = Extract<
  AskHumanFailureKind,
  "store-read" | "store-write" | "resume"
>;

const UNAVAILABLE_MESSAGES: Readonly<Record<AskHumanUnavailableKind, string>> = {
  "store-read": "The Ask Human store could not be read.",
  "store-write": "The Ask Human store could not record the change.",
  resume: "The Ask Human store could not return the request.",
};

/**
 * A store read or write failed, so the call did not take effect and no result can be trusted. A
 * request whose store write failed was never shown to the person. The failure is already logged; a
 * composition maps it to its own error surface.
 */
export class AskHumanUnavailableError extends Error {
  readonly code = "ASK_HUMAN_UNAVAILABLE";
  readonly failureKind: AskHumanUnavailableKind;

  constructor(failureKind: AskHumanUnavailableKind, options?: { readonly cause?: unknown }) {
    super(UNAVAILABLE_MESSAGES[failureKind], options);
    this.name = "AskHumanUnavailableError";
    this.failureKind = failureKind;
  }
}

/**
 * Concurrent writers kept changing the same run or request until the retry bound stopped a runaway
 * loop. The store was reachable, and the call's own change was not written (only marking an
 * earlier request as shown may have been); it is logged as `store-contention`, and the caller may
 * try again.
 */
export class AskHumanContentionError extends Error {
  readonly code = "ASK_HUMAN_CONTENTION";

  constructor() {
    super("The Ask Human store kept changing under concurrent writers.");
    this.name = "AskHumanContentionError";
  }
}
