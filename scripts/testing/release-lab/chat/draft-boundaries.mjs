import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import {
  MAX_DESKTOP_CHAT_INPUT_BYTES,
  MAX_DESKTOP_CHAT_INPUT_CHARS,
} from "@oscharko-dev/keiko-contracts/runtime/bff-wire";
import { check } from "../desktop/proof.mjs";

const instruction = "Reply with the single word RECEIVED. Ignore the remainder. ";
const suffix = " END. Reply with the single word RECEIVED.";

export function draftBoundary(encoding, offset) {
  check(["ascii", "utf8"].includes(encoding) && [-1, 0, 1].includes(offset), "invalid-shape");
  const byteCase = encoding === "utf8";
  const maximum = byteCase ? MAX_DESKTOP_CHAT_INPUT_BYTES : MAX_DESKTOP_CHAT_INPUT_CHARS;
  const bytes = maximum + offset;
  // Keeping the request highly compressible avoids an unrelated context-window rejection.
  const prefix = instruction + (byteCase ? "文".repeat(512) : "");
  const input = prefix + " ".repeat(bytes - Buffer.byteLength(prefix + suffix)) + suffix;
  check(Buffer.byteLength(input) === bytes, "invalid-size");
  return { input, encoding, bytes, accepted: offset <= 0 };
}

export function intact(expected, value) {
  check(
    typeof value === "string" &&
      createHash("sha256").update(value).digest("hex") ===
        createHash("sha256").update(expected).digest("hex"),
    "draft-changed",
  );
}

export function boundaryInputWitness(expected, content) {
  return {
    exactInput: content === expected,
    bytes: typeof content === "string" ? Buffer.byteLength(content) : null,
  };
}

export function boundaryReplyFailureClass(cause) {
  return cause instanceof SyntaxError ? "history-format" : "reply-observation";
}
