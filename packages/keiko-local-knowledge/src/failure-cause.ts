// The throw behind a failure that travels on as a plain value (FU-1223-04.6).
//
// An indexing run turns what it catches into an `IndexingJobError`, a `DiscoveryError` or a parser
// diagnostic: a closed code and a fixed text. The code says what the failure means, not where it was
// thrown, so the throw stays attached for the Activity Log line that reports the failure.
//
// It is attached beside the value and never as a field of it: these values are stored, compared and
// sent to the interface, and a caught error can quote a path or a customer's text. A copy of a failure
// does not inherit the throw; whoever copies one attaches it again.
const CAUSES = new WeakMap<object, unknown>();

/** Attaches what was thrown to the new value `failure` and returns it; undefined attaches nothing. */
export function withFailureCause<T extends object>(failure: T, cause: unknown): T {
  if (cause !== undefined) CAUSES.set(failure, cause);
  return failure;
}

/** What was thrown behind this failure; undefined when nothing was, or it is not known. */
export function failureCauseOf(failure: object | undefined): unknown {
  return failure === undefined ? undefined : CAUSES.get(failure);
}
