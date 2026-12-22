export function median(values) {
  if (values.length === 0) return undefined;
  const sorted = values.toSorted((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[middle]
    : Math.round((sorted[middle - 1] + sorted[middle]) / 2);
}

function spread(rows, field) {
  const values = rows.map((row) => row[field]).filter((value) => value !== undefined);
  return {
    measured: values.length,
    median: median(values),
    maximum: values.toSorted((a, b) => b - a)[0],
  };
}

/**
 * One case: how long the cleanup took, and every repetition that did not prove or finish it. A run
 * that ended before the event has no cleanup to time; it only counts as a repetition.
 */
export function cleanupSummary(repetitions) {
  const rows = repetitions.filter(({ reachedEvent }) => reachedEvent === true);
  const count = (matches) => rows.filter(matches).length;
  return {
    repetitions: repetitions.length,
    broken: repetitions.filter(({ error }) => error !== undefined).length,
    endedBeforeEvent: repetitions.filter(({ reachedEvent }) => reachedEvent === false).length,
    reachedEvent: rows.length,
    ended: [...new Set(rows.map(({ killed }) => killed).filter((name) => name !== undefined))],
    helperSeen: count(({ helperSeen }) => helperSeen),
    supervisorAnsweredMs: spread(rows, "supervisorAnsweredMs"),
    runtimeLivedMs: spread(rows, "runtimeLivedMs"),
    processesGoneMs: spread(rows, "processesGoneMs"),
    acceptsMessageMs: spread(rows, "acceptsMessageMs"),
    unproven: count(({ unproven }) => unproven),
    neverGone: count(({ processesGoneMs }) => processesGoneMs === undefined),
    neverAccepted: count(({ acceptsMessageMs }) => acceptsMessageMs === undefined),
    states: Object.fromEntries(
      [...new Set(rows.map(({ state }) => state))].map((state) => [
        state,
        count((row) => row.state === state),
      ]),
    ),
  };
}

/**
 * What an unreleased candidate must not do: end before the event, leave a process behind or keep the
 * window closed. A published release is only measured, so its known defects do not fail the job.
 */
export function cleanupDefects({ endedBeforeEvent, neverGone, neverAccepted }) {
  return [
    ["ended before the event", endedBeforeEvent],
    ["left a process behind", neverGone],
    ["accepted no further message", neverAccepted],
  ]
    .filter(([, count]) => count > 0)
    .map(([defect, count]) => `${count} repetitions ${defect}`);
}

/**
 * From the hand-over of the launch data to the supervisor's first word, as Keiko logged both; absent
 * without a confined supervisor.
 */
export function supervisorAnsweredMs(lines, runId) {
  const [handedOver, answered] = ["spawned", "stale-grants-swept"].map((event) =>
    lines.find(
      ({ op, correlationId }) => correlationId === runId && op === `runtime.confinement.${event}`,
    ),
  );
  if (handedOver === undefined || answered === undefined) return undefined;
  return Date.parse(answered.ts) - Date.parse(handedOver.ts);
}
