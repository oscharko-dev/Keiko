import type { AskHumanFailureKind } from "./log.js";

/**
 * The owner could not reach its store, so nothing was shown to the person and no result can be
 * trusted. The failure is already logged; a composition maps it to its own error surface.
 */
export class AskHumanUnavailableError extends Error {
  readonly code = "ASK_HUMAN_UNAVAILABLE";
  readonly failureKind: Extract<AskHumanFailureKind, "store-write" | "resume">;

  constructor(
    failureKind: Extract<AskHumanFailureKind, "store-write" | "resume">,
    options?: { readonly cause?: unknown },
  ) {
    super(
      failureKind === "resume"
        ? "The Ask Human store could not return the request."
        : "The Ask Human store could not record the request.",
      options,
    );
    this.name = "AskHumanUnavailableError";
    this.failureKind = failureKind;
  }
}

/** Too many concurrent writers changed the same run; the bound stops a runaway retry loop. */
export class AskHumanContentionError extends Error {
  readonly code = "ASK_HUMAN_CONTENTION";

  constructor() {
    super("The Ask Human store kept changing under concurrent writers.");
    this.name = "AskHumanContentionError";
  }
}
