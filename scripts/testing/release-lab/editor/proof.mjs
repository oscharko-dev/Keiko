import { isDeepStrictEqual } from "node:util";
import { check } from "../desktop/proof.mjs";

export function assertFiles(expected, observed) {
  check(
    Object.keys(expected).length > 0 && isDeepStrictEqual(expected, observed),
    "reviewed-file-changed",
  );
}

export function assertPaths(expected, observed) {
  check(
    Array.isArray(observed) &&
      expected.length > 0 &&
      new Set(expected).size === expected.length &&
      isDeepStrictEqual(expected.toSorted(), observed.toSorted()),
    "reviewed-set-changed",
  );
}

export function assertLimit(response, expected, names) {
  check(response.status === expected, "editor-boundary-status");
  if (expected === 200) assertPaths(names, response.paths);
  else check(response.code === "INVALID_REQUEST", "editor-unrelated-error");
}
