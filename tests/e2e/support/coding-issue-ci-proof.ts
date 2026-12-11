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

/** Parses every record strictly: a final read accepts no partial or malformed line. */
export function parseActivityLogRecords(text: string): readonly ActivityLogLine[] {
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
export function ciReadinessProof(
  lines: readonly ActivityLogLine[],
  display: CiReadinessDisplay,
): CiReadinessProof {
  const first = lines.findIndex((line) => isSubjectObservation(line, display));
  if (first < 0) return { observations: 0, displayed: 0 };
  const after = lines.slice(first);
  return {
    observations: after.filter((line) => isSubjectObservation(line, display)).length,
    displayed: after.filter((line) => isSubjectDisplay(line, display)).length,
  };
}
