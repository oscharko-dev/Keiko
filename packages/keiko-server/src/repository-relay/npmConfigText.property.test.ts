import { expect, it } from "vitest";
import {
  checkProperty,
  oneOf,
  shrinkString,
  textOf,
  unicodeString,
} from "../../../../tests/support/property-testing.js";
import { npmConfigEntries, npmConfigText } from "./npmConfigText.js";

// #4885: a value Keiko writes into npm's configuration is read back unchanged, whatever it holds.
it("reads back every value it wrote", async () => {
  await checkProperty<string>({
    name: "npmConfigText round trip",
    generate: textOf(
      oneOf(unicodeString(6), (random) =>
        random.pick([";", "#", "\\", '"', "'", "=", " ", "\n", "null", "https://"]),
      ),
      0,
      12,
    ),
    shrink: shrinkString,
    property: (value) => {
      expect(npmConfigEntries(`key=${npmConfigText(value)}`)).toEqual([["key", value]]);
    },
  });
});
