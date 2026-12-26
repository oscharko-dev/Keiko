// Upgrade lab (#4956), shared session helpers: a failure of the bench itself, never of the product.
// Every bench failure carries one reason from a closed list (an unknown one becomes `internal`),
// so a result file names what broke without free text; the message goes only to bench-error.log.
// The run then ends with exit code 2.
export const BENCH_FAILURE_REASONS = Object.freeze([
  "usage",
  "prepare",
  "artifact-record",
  "start",
  "readiness",
  "pairing",
  "stop-clean",
  "stop-unclean",
  "process-left",
  "port-left",
  "browser",
  "unknown-version-range",
  "seed",
  "negative-control",
  "negative-control-skipped",
  "unreadable",
  "unsupported-target",
  "target-start",
  "target-stop",
  "service-stop",
  "service-lost",
  "real-folder-touched",
  "real-folder-unlisted",
  "output-folder",
  "internal",
]);

export class BenchError extends Error {
  constructor(reason, message, options) {
    super(message, options);
    this.name = "BenchError";
    this.reason = BENCH_FAILURE_REASONS.includes(reason) ? reason : "internal";
  }
}

/** The closed reason of any error: a bench error keeps its own, anything else is `internal`. */
export function benchFailureReason(error) {
  return error instanceof BenchError ? error.reason : "internal";
}
