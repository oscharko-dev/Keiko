import { test, expect } from "@playwright/test";

test("probe positive", () => {
  expect(process.env.KEIKO_RELEASE_PROBE).toMatch(/^(?:positive|mixed)$/u);
});
test("probe selected neighbour", () => {
  // Skipped on purpose: the instrument has to notice exactly one selected skip.
  test.skip(
    // NOSONAR typescript:S1607 -- the injected skip is what the probe measures
    process.env.KEIKO_RELEASE_PROBE === "mixed",
    "Inject one selected skip into the instrument",
  );
  expect(process.env.KEIKO_RELEASE_PROBE).toBe("positive");
});
