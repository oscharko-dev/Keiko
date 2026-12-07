import { catalogJsonBytes } from "@oscharko-dev/keiko-tool-catalog";

/** The longest name one `paths` item of the Chat Git write result holds. */
export const MAX_RESULT_PATH_CHARS = 1_024;
/** The bound of one whole Chat Git write result. */
export const MAX_RESULT_BYTES = 8_192;
// The bound holds the whole settled envelope; its identity, digests and metrics take about 500 bytes.
const MAX_DATA_BYTES = MAX_RESULT_BYTES - 1_024;

/**
 * As many of the change's files as one result holds; `pathCount` still counts them all. A longer
 * list, or a name longer than one result item holds, would fail the result after Git already made
 * the change, so the change would read as failed: such a name is counted but not listed.
 */
export function resultPathsWithin(
  data: Readonly<Record<string, string | number>>,
  paths: readonly string[],
): string[] {
  const kept: string[] = [];
  let bytes = catalogJsonBytes({ ...data, paths: [] });
  for (const path of paths) {
    if (path.length > MAX_RESULT_PATH_CHARS) continue;
    bytes += catalogJsonBytes(path) + (kept.length === 0 ? 0 : 1);
    if (bytes > MAX_DATA_BYTES) break;
    kept.push(path);
  }
  return kept;
}
