import { knowledgeErrorKind } from "./knowledge-log.js";

const MAX_CAUSE_DEPTH = 8;

// The class of what went wrong first. A wrapper such as `PERSISTENCE_FAILED` says where an error was
// caught; the store's own numbered result says whether it was full, busy or read-only.
// The way down reads stored values only, so a getter of a foreign error cannot end it.
export function rootErrorKind(error: unknown): string {
  let root = error;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH; depth += 1) {
    const cause = storedValue(root, "cause");
    if (cause === undefined) break;
    root = cause;
  }
  const result = storedValue(root, "errcode");
  return Number.isSafeInteger(result) ? `SQLITE_${String(result)}` : knowledgeErrorKind(root);
}

function storedValue(error: unknown, name: "cause" | "errcode"): unknown {
  return error instanceof Error ? Object.getOwnPropertyDescriptor(error, name)?.value : undefined;
}
