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
}

export interface CiReadinessProof {
  readonly observations: number;
  readonly displayed: number;
}

/**
 * Parses complete records strictly. With `deferTail`, an unparsable last record is the active
 * segment's unfinished write and is left for the next sample; any other malformed record throws.
 */
export function parseActivityLogLines(
  log: string,
  options: { readonly deferTail: boolean },
): readonly ActivityLogLine[] {
  const rows = log.split("\n").filter((row) => row.trim() !== "");
  return rows.flatMap((row, index) => {
    try {
      return [JSON.parse(row) as ActivityLogLine];
    } catch (error) {
      if (options.deferTail && index === rows.length - 1) return [];
      throw error;
    }
  });
}

export function ciReadinessProof(
  lines: readonly ActivityLogLine[],
  display: CiReadinessDisplay,
): CiReadinessProof {
  const observations = lines.filter(
    (line) =>
      line.op === "git.ci-observation" &&
      line.runId === display.runId &&
      line.correlationId === display.runId &&
      line.phase === "observed" &&
      line.state === display.state &&
      line.headSha === display.headSha,
  ).length;
  // The card reports with its snapshot's run id as the correlation id (#4271); the head is proven
  // by the paired observation above.
  const displayed = lines.filter(
    (line) =>
      line.op === "client.coding-workbench.interaction" &&
      line.interaction === "delivery-step-shown" &&
      line.deliveryStep === "ci-readiness" &&
      line.deliveryState === display.state &&
      line.correlationId === display.runId,
  ).length;
  return { observations, displayed };
}
