import { describe, expect, it } from "vitest";
import {
  assertFrequencyFloor,
  checkProperty,
  propertySettings,
  type Random,
} from "../../../../../../../tests/support/property-testing";
import { strictUtf8 } from "./documentContext";

// Review of #4581: the browser's plain-text read accepts exactly what a fatal UTF-8 decoder
// accepts, and nothing it would have replaced with U+FFFD.

function fatalDecode(bytes: Uint8Array, cut: boolean): string | undefined {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes, { stream: cut });
  } catch {
    return undefined;
  }
}

interface ByteCase {
  readonly bytes: number[];
  readonly cut: boolean;
}

function byteCase(random: Random): ByteCase {
  // Mostly valid text, cut at a random byte, with a random byte overwritten half of the time.
  const text = Array.from({ length: random.integer(0, 12) }, () =>
    random.pick(["a", "é", "€", "😀", "\uFFFD", "\uFEFF", "\u0000"]),
  ).join("");
  const encoded = [...new TextEncoder().encode(text)];
  const end = random.integer(0, encoded.length);
  const bytes = encoded.slice(0, end);
  if (bytes.length > 0 && random.chance(0.5))
    bytes[random.integer(0, bytes.length - 1)] = random.integer(0, 255);
  return { bytes, cut: random.chance(0.5) };
}

function* shrinkCase(value: ByteCase): Iterable<ByteCase> {
  for (let index = 0; index < value.bytes.length; index += 1)
    yield { ...value, bytes: value.bytes.filter((_, at) => at !== index) };
}

describe("strictUtf8", () => {
  it("accepts exactly the bytes a fatal UTF-8 decoder accepts", async () => {
    const name = "strict utf-8 equals the fatal decoder";
    const settings = propertySettings({ name });
    let checked = 0;
    let refused = 0;
    await checkProperty<ByteCase>({
      name,
      generate: byteCase,
      shrink: shrinkCase,
      property: ({ bytes, cut }) => {
        const input = new Uint8Array(bytes);
        const expected = fatalDecode(input, cut);
        expect(strictUtf8(input, cut)).toBe(expected);
        checked += 1;
        if (expected === undefined) refused += 1;
      },
    });
    expect(checked).toBe(settings.runs);
    // Vacuity, validated at the default 200 runs: accepted and refused bytes each occur often. A
    // replay with fewer runs (one generated case) is decided by the property's own assertion.
    const floor = { runs: settings.runs, validatedRuns: 200, share: 1 / 10 };
    assertFrequencyFloor({ ...floor, what: "refused bytes", count: refused });
    assertFrequencyFloor({ ...floor, what: "accepted bytes", count: checked - refused });
  });
});
