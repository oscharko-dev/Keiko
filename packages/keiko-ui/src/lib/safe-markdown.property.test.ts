import { expect, it } from "vitest";
import { checkProperty, propertySettings } from "../../../../tests/support/property-testing";
import { parseSafeMarkdown } from "./safe-markdown";

it("keeps every differently sized backtick run literal inside inline code", async () => {
  const name = "inline code closes on a complete delimiter run of its own length";
  const { runs } = propertySettings({ name });
  let checked = 0;
  await checkProperty({
    name,
    generate: (random) => {
      const length = random.integer(2, 14);
      return {
        length,
        shorter: random.integer(1, length - 1),
        longer: random.integer(length + 1, 18),
        segment: random.pick(["a_b", "a*b", "a[b]", "Änderung", "資料"]),
      };
    },
    property: ({ length, shorter, longer, segment }) => {
      const marker = "`".repeat(length);
      const literal = `${segment}${"`".repeat(shorter)}text${"`".repeat(longer)}${segment}`;
      const source = `Path ${marker}${literal}${marker}.`;
      expect(parseSafeMarkdown(source)[0]?.children).toEqual([
        { kind: "text", text: "Path " },
        { kind: "inline-code", text: literal },
        { kind: "text", text: "." },
      ]);
      checked += 1;
    },
  });
  expect(checked).toBe(runs);
});
