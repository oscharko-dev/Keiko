import { platformRuntimeDependencyEntries } from "../release-workspace-policy.mjs";
import { compareStrings } from "./compare-strings.mjs";

export function selectedRuntimePins(manifest) {
  const pins = platformRuntimeDependencyEntries(manifest).map(({ field, name, specifier }) => [
    field,
    name,
    specifier,
  ]);
  return JSON.stringify(
    pins.sort(
      ([field, left], [other, right]) =>
        compareStrings(field, other) || compareStrings(left, right),
    ),
  );
}
