import { ApiError } from "./api";

function isNamed(entry: unknown, name: string): boolean {
  return (
    typeof entry === "object" &&
    entry !== null &&
    typeof (entry as Partial<Record<string, unknown>>)[name] === "string"
  );
}

/**
 * An answer without its list, or with an entry that lacks the field it is known by, is a failed
 * read, never an empty or a shorter list: the Workbench reads its connectors as soon as it opens
 * (#4698), and only a list read without failure may drop a chosen one. Used as the validator of a
 * list request, so that the failure carries the correlation id of the answer.
 */
export function withList<T extends object>(value: unknown, key: keyof T & string, name: string): T {
  const list = (value as Partial<Record<string, unknown>> | null)?.[key];
  if (!Array.isArray(list) || !list.every((entry) => isNamed(entry, name)))
    throw new ApiError("CONTRACT_VALIDATION_FAILED", `The answer carries no valid ${key}.`, 502);
  return value as T;
}
