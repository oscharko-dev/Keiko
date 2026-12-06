import { expect, it } from "vitest";
import { checkProperty, propertySettings } from "../../../tests/support/property-testing.js";
import { fetchMapsTrackingRef } from "./git-publish-gateway.js";

it("creates a tracking candidate only for an unambiguous effective Git fetch refspec", async () => {
  const name = "connected tracking obeys configured fetch mapping order and exclusions";
  let cases = 0;
  await checkProperty({
    name,
    generate: (random) => `topic-${String(random.integer(1, 10_000))}`,
    property: (topic) => {
      const source = `refs/heads/${topic}/feature`;
      const tracking = `refs/remotes/origin/${topic}/feature`;
      const exact = `${source}:${tracking}`;
      const wildcard = `+refs/heads/${topic}/*:refs/remotes/origin/${topic}/*`;
      const unrelated = "refs/heads/main:refs/remotes/origin/main";
      const fixtures = [
        [true, [unrelated, exact]],
        [true, [`^refs/heads/${topic}/unrelated`, wildcard, unrelated]],
        [false, [exact, `^${source}`]],
        [false, [`^refs/heads/${topic}/*`, wildcard]],
        [false, [`${source}:refs/remotes/other/feature`, exact]],
        [false, [exact, `refs/heads/${topic}/unrelated:${tracking}`]],
        [false, [`${unrelated}\n${exact}`]],
        [false, [`+refs/heads/${topic}/*:refs/remotes/origin/${topic}/**`, exact]],
        [false, [`+refs/heads/${topic}/*/x/*:refs/remotes/origin/${topic}/*`, exact]],
      ] as const;
      for (const [expected, specs] of fixtures) {
        expect(fetchMapsTrackingRef(`${specs.join("\0")}\0`, source, tracking)).toBe(expected);
        cases += 1;
      }
      expect(fetchMapsTrackingRef(exact, source, tracking)).toBe(false);
      cases += 1;
    },
  });
  expect(cases).toBe(10 * propertySettings({ name }).runs);
});
