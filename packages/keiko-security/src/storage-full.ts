// Pure: it reads unknown errors only, so every store and every server route can ask the same question.
import { sqliteErrorLike } from "./sqlite-corruption.js";

// SQLite's primary result code for a database or write-ahead log that could not grow.
const SQLITE_FULL = 13;
const FULL_CODES: ReadonlySet<unknown> = new Set(["ENOSPC", "EDQUOT", "SQLITE_FULL"]);
// A cause chain can be cyclic; no wrapper in the code base nests deeper than a few layers.
const MAX_CAUSE_DEPTH = 8;

/** Whether a write failed because the disk or the person's quota is full, however it was wrapped. */
export function isStorageFullError(error: unknown): boolean {
  let current = error;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH && current !== undefined; depth += 1) {
    const { code, errcode } = sqliteErrorLike(current);
    if (FULL_CODES.has(code) || errcode === SQLITE_FULL) return true;
    current = current instanceof Error ? current.cause : undefined;
  }
  return false;
}

/** SQLite READONLY (8) and its extended results. A generic EACCES could concern an unrelated file. */
export function isStorageReadOnlyError(error: unknown): boolean {
  let current = error;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH && current !== undefined; depth += 1) {
    const { code, errcode } = sqliteErrorLike(current);
    if (code === "SQLITE_READONLY") return true;
    if (
      code === "ERR_SQLITE_ERROR" &&
      typeof errcode === "number" &&
      Number.isSafeInteger(errcode) &&
      errcode > 0 &&
      errcode % 256 === 8
    )
      return true;
    current = current instanceof Error ? current.cause : undefined;
  }
  return false;
}
