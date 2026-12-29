import { expect, it } from "vitest";
import * as entry from "./entry.js";

it("keeps command authority out of the importable executable API", () => {
  expect(Object.keys(entry)).toEqual(["standaloneVersion"]);
});
