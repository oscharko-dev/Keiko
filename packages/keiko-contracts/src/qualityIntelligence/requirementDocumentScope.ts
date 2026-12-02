export const REQUIREMENT_DOCUMENT_SCOPE_LENGTH = 8;
export const REQUIREMENT_DOCUMENT_SCOPE_MAX_LENGTH = 32;
export const REQUIREMENT_DOCUMENT_SCOPE_PATTERN = "^(?:[0-9a-f]{8}){1,4}$";
/** Standard JSON Schema uses four safe atomic patterns, never a nested-repetition regex. */
export const REQUIREMENT_DOCUMENT_SCOPE_SCHEMA = {
  type: "string",
  maxLength: REQUIREMENT_DOCUMENT_SCOPE_MAX_LENGTH,
  anyOf: Array.from(
    { length: REQUIREMENT_DOCUMENT_SCOPE_MAX_LENGTH / REQUIREMENT_DOCUMENT_SCOPE_LENGTH },
    (_, index) => ({
      type: "string",
      pattern: `^[0-9a-f]{${String((index + 1) * REQUIREMENT_DOCUMENT_SCOPE_LENGTH)}}$`,
    }),
  ),
} as const;
