// The causal pair the #3388 receipt claims, read from the fixture's Activity Log: the server's
// completed `technical-ready` observation of the subject run at the captured head, and the
// browser's `delivery-step-shown` report of that same state for that same run. Kept free of
// Playwright so its negative cases run as a plain unit test.

export type ActivityLogLine = Readonly<Record<string, unknown>>;

/** The "technical-ready" render the journey established first-hand for its own run and head. */
export interface CiReadinessDisplay {
  readonly state: "technical-ready";
  readonly runId: string;
  readonly headSha: string;
  /** Activity Log sizes taken before the journey observed `headSha`; only later records count. */
  readonly logCursor: ReadonlyMap<string, number>;
}

export interface CiReadinessProof {
  readonly observations: number;
  readonly displayed: number;
}

function parseActivityLogRecords(text: string): readonly ActivityLogLine[] {
  return text
    .split("\n")
    .filter((row) => row.trim() !== "")
    .map((row) => JSON.parse(row) as ActivityLogLine);
}
/**
 * Parses each segment's complete records while the log is live. A segment's unterminated tail is
 * a write still in progress and waits for the next sample; every newline-terminated record is
 * parsed strictly.
 */
export function completeSegmentRecords(segments: readonly string[]): readonly ActivityLogLine[] {
  return segments.flatMap((segment) =>
    parseActivityLogRecords(segment.slice(0, segment.lastIndexOf("\n") + 1)),
  );
}
/**
 * Parses a final evidence window strictly: every record must be complete and newline-terminated,
 * because the writer can leave valid JSON bytes whose terminator a short write has not yet added.
 */
export function terminatedSegmentRecords(segments: readonly string[]): readonly ActivityLogLine[] {
  for (const segment of segments)
    if (segment !== "" && !segment.endsWith("\n"))
      throw new Error("Activity Log evidence window ends in an unterminated record");
  return segments.flatMap(parseActivityLogRecords);
}

function isSubjectObservation(line: ActivityLogLine, display: CiReadinessDisplay): boolean {
  return (
    line.op === "git.ci-observation" &&
    line.runId === display.runId &&
    line.correlationId === display.runId &&
    line.phase === "observed" &&
    line.state === display.state &&
    line.headSha === display.headSha
  );
}
// The card reports with its snapshot's run id as the correlation id (#4271) and carries no head;
// a report counts only after the subject head's observation, so it renders that head.
function isSubjectDisplay(line: ActivityLogLine, display: CiReadinessDisplay): boolean {
  return (
    line.op === "client.coding-workbench.interaction" &&
    line.interaction === "delivery-step-shown" &&
    line.deliveryStep === "ci-readiness" &&
    line.deliveryState === display.state &&
    line.correlationId === display.runId
  );
}
function isRunObservation(line: ActivityLogLine, display: CiReadinessDisplay): boolean {
  return (
    line.op === "git.ci-observation" && line.runId === display.runId && line.phase === "observed"
  );
}
/**
 * A report counts only while the run's latest completed observation is the subject's head and
 * state: a later observation of another head or state ends that eligibility.
 */
export function ciReadinessProof(
  lines: readonly ActivityLogLine[],
  display: CiReadinessDisplay,
): CiReadinessProof {
  let eligible = false;
  let observations = 0;
  let displayed = 0;
  for (const line of lines) {
    if (isRunObservation(line, display)) {
      eligible = isSubjectObservation(line, display);
      if (eligible) observations += 1;
    } else if (eligible && isSubjectDisplay(line, display)) displayed += 1;
  }
  return { observations, displayed };
}

/** One read of the live Activity Log: every segment whole, and the same bytes after the cursor. */
export interface CiReceiptSample {
  /** False when a listed segment vanished before it was read (a seal between listing and read). */
  readonly complete: boolean;
  readonly segments: readonly string[];
  readonly window: readonly string[];
}
export interface CiReceiptEvidence extends CiReadinessProof {
  readonly log: string;
}
export interface CiReceiptSettleOptions {
  readonly timeoutMs: number;
  readonly intervalMs: number;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
}

type SampleVerdict =
  | { readonly settled: true; readonly proof: CiReadinessProof }
  | { readonly settled: false; readonly reason: string };

function judgeSample(sample: CiReceiptSample, display: CiReadinessDisplay): SampleVerdict {
  if (!sample.complete)
    return { settled: false, reason: "a listed segment vanished during the read" };
  if (sample.segments.some((text) => text !== "" && !text.endsWith("\n")))
    return { settled: false, reason: "a record is still being written" };
  // Strict: a malformed newline-terminated record throws here and is never retried.
  const proof = ciReadinessProof(terminatedSegmentRecords(sample.window), display);
  return proof.observations > 0 && proof.displayed > 0
    ? { settled: true, proof }
    : { settled: false, reason: "the causal pair is missing" };
}

/**
 * Samples the live log until one read is complete and holds the causal pair: an unterminated tail
 * (a short write) and a sample taken across a segment seal (a listed segment missing, or the pair
 * not yet visible) are transient and read again, bounded by
 * `timeoutMs`. The returned evidence comes from that single accepted sample.
 */
export async function settleCiReceiptEvidence(
  read: () => CiReceiptSample,
  display: CiReadinessDisplay,
  options: CiReceiptSettleOptions,
): Promise<CiReceiptEvidence> {
  const now = options.now ?? Date.now;
  const sleep =
    options.sleep ??
    ((ms: number): Promise<void> =>
      new Promise((resolve) => {
        setTimeout(resolve, ms);
      }));
  const deadline = now() + options.timeoutMs;
  for (;;) {
    const sample = read();
    const verdict = judgeSample(sample, display);
    if (verdict.settled) return { ...verdict.proof, log: sample.segments.join("") };
    if (now() >= deadline)
      throw new Error(`Activity Log receipt did not settle: ${verdict.reason}`);
    await sleep(options.intervalMs);
  }
}
