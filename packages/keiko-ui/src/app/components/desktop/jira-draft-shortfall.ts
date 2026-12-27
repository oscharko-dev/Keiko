// What a draft write left out. A leaf module: the headline (jira-tool-presentation) and the counts
// (jira-tool-outcome) read the same result, and neither may import the other for it.

type DraftData = Readonly<Record<string, unknown>>;

const UNCREATED = ["failed", "skipped", "pending"] as const;
/** The person turned these off in the review: not created, and no shortfall. */
const EXCLUDED = "excluded";

function rowStates(data: DraftData): readonly unknown[] {
  const rows: readonly unknown[] = Array.isArray(data.items) ? data.items : [];
  return rows.map((row) =>
    row !== null && typeof row === "object" && "state" in row ? row.state : undefined,
  );
}

/** A result that reports draft rows by state, or lists its keys as ranges, is a draft write. */
function reportsDraftRows(data: DraftData): boolean {
  return data.compact === true || rowStates(data).some((state) => typeof state === "string");
}

function countOf(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

/** The result's own counts, else its rows. */
function statesTotal(data: DraftData, states: readonly string[]): number {
  const counts = states.map((state) => countOf(data[`${state}Count`]));
  if (counts.some((value) => value !== undefined))
    return counts.reduce<number>((sum, value) => sum + (value ?? 0), 0);
  const wanted: ReadonlySet<unknown> = new Set(states);
  return rowStates(data).filter((state) => wanted.has(state)).length;
}

/** Every issue of the draft that does not exist in Jira; none for another tool. */
export function jiraDraftNotCreated(data: DraftData): number | undefined {
  if (!reportsDraftRows(data)) return undefined;
  const total = statesTotal(data, [...UNCREATED, EXCLUDED]);
  return total > 0 ? total : undefined;
}

/** An interrupted run has no result data: its rows are the stored draft progress. */
export function jiraDraftData(data: DraftData, progress: DraftData | undefined): DraftData {
  return reportsDraftRows(data) || progress === undefined ? data : progress;
}

/**
 * Whether an issue the person wanted was not created, although the headline would not say so: the
 * write was confirmed, or some of the draft's issues do exist.
 */
export function jiraDraftFellShort(data: DraftData, confirmed: boolean): boolean {
  if (!reportsDraftRows(data) || statesTotal(data, UNCREATED) === 0) return false;
  return confirmed || statesTotal(data, ["created", "existing"]) > 0;
}
