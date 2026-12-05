/** Closed mutation-store errors for adaptation by the host. */
export class MutationJournalError extends Error {
  public constructor(
    public readonly code: "INVALID_REQUEST" | "INTERNAL",
    message: string,
    public readonly status: number,
  ) {
    super(message);
    this.name = "MutationJournalError";
  }
}

export function invalidRequest(message: string): MutationJournalError {
  return new MutationJournalError("INVALID_REQUEST", message, 400);
}
