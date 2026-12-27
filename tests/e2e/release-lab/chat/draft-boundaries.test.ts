import { Buffer } from "node:buffer";
import { expect, it } from "vitest";
import {
  MAX_DESKTOP_CHAT_INPUT_BYTES,
  MAX_DESKTOP_CHAT_INPUT_CHARS,
} from "@oscharko-dev/keiko-contracts/runtime/bff-wire";
import {
  boundaryInputWitness,
  boundaryReplyFailureClass,
  draftBoundary,
  intact,
} from "../../../../scripts/testing/release-lab/chat/draft-boundaries.mjs";

it.each([-1, 0, 1])("LAB-0027 isolates code units and UTF-8 bytes at offset %i", (delta) => {
  const ascii = draftBoundary("ascii", delta);
  const utf = draftBoundary("utf8", delta);
  expect(ascii.input).toHaveLength(MAX_DESKTOP_CHAT_INPUT_CHARS + delta);
  expect(utf.input.length).toBeLessThan(MAX_DESKTOP_CHAT_INPUT_CHARS);
  expect(Buffer.byteLength(utf.input)).toBe(MAX_DESKTOP_CHAT_INPUT_BYTES + delta);
  for (const sample of [ascii, utf]) {
    expect(sample.accepted).toBe(delta <= 0);
    expect(() => {
      intact(sample.input, sample.input);
    }).not.toThrow();
    expect(() => {
      intact(sample.input, sample.input.slice(0, -1));
    }).toThrow(/draft-changed/u);
    expect(() => {
      intact(sample.input, sample.input.slice(0, -1) + "X");
    }).toThrow(/draft-changed/u);
  }
});
it("refuses test shapes that fall outside the boundary matrix", () => {
  expect(() => draftBoundary("utf8", -2)).toThrow(/invalid-shape/u);
  expect(() => draftBoundary("other", 0)).toThrow(/invalid-shape/u);
});

it("keeps body-free byte and equality evidence for exact, changed and absent input", () => {
  const { input, bytes } = draftBoundary("utf8", -1);
  expect(boundaryInputWitness(input, input)).toEqual({ exactInput: true, bytes });
  expect(boundaryInputWitness(input, input.slice(0, -1) + "X")).toEqual({
    exactInput: false,
    bytes,
  });
  expect(boundaryInputWitness(input, undefined)).toEqual({ exactInput: false, bytes: null });
});

it("keeps malformed history and reply errors in closed classes without carrying response text", () => {
  const fragment = "private response fragment";
  expect(boundaryReplyFailureClass(new SyntaxError(fragment))).toBe("history-format");
  expect(boundaryReplyFailureClass(new Error(fragment))).toBe("reply-observation");
});
