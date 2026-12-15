/**
 * The shape most Activity Log fields share: an optional, body-free count. One declaration for every
 * operation registered in the server, so a count field is one line and cannot drift between logs.
 */
export const OPTIONAL_COUNT_FIELD = {
  type: "integer",
  dataClass: "count",
  required: false,
} as const;

/** A required count: how many of something one operation saw or did. */
export const REQUIRED_COUNT_FIELD = {
  type: "integer",
  dataClass: "count",
  required: true,
} as const;

/** A required opaque identifier (a run, request or job id), never a value a person typed. */
export const REQUIRED_OPAQUE_ID_FIELD = {
  type: "string",
  dataClass: "opaque-id",
  required: true,
  maxLength: 128,
} as const;
