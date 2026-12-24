import { expect, it } from "vitest";
import { registrationProblems } from "../../../../scripts/testing/release-lab/qualification/registration.mjs";
it("validates the new instrument entries together with the existing register", () => {
  expect(registrationProblems()).toEqual([]);
});
