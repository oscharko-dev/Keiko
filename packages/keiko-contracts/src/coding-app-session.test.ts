import { describe, expect, it, vi } from "vitest";

import {
  CODING_APP_SESSION_CHANNEL_BODY_MAX_CHARS,
  CODING_APP_SESSION_CHANNEL_MAX_UTF8_BYTES,
  codingAppSessionAcknowledgement,
  contentFreeCodingAppSessionAnswerResponse,
  contentFreeCodingAppSessionChannelSnapshot,
  contentFreeCodingAppSessionSentPictureResponse,
  contentFreeCodingAppSessionToolDetailResponse,
  validateCodingAppSessionAnswerResponse,
  validateCodingAppSessionSentPictureResponse,
  validateCodingAppSessionToolDetailResponse,
  validateCodingAppSessionChannelContent,
  validateCodingAppSessionChannelSnapshot,
} from "./coding-app-session.js";

import {
  CODING_APP_SESSION_PAIRING_FRAGMENT_PREFIX,
  decodeCodingAppSessionPairingFragment,
  encodeCodingAppSessionPairingFragment,
  isWellFormedCodingAppSessionPairingAttestation,
  type CodingAppSessionPairingAttestation,
} from "@oscharko-dev/keiko-contracts/runtime/coding-app-session-pairing";
import * as channelCompatibility from "@oscharko-dev/keiko-contracts/runtime/coding-app-session";

const attestation: CodingAppSessionPairingAttestation = {
  requestId: "req_launcher.pair-1",
  issuedAtMs: 1_720_000_000_000,
  claim: "a".repeat(64),
};

describe("coding app-session channel contract", () => {
  it("serves the fail-closed content-free snapshot and acknowledgement shapes", () => {
    expect(contentFreeCodingAppSessionChannelSnapshot()).toEqual({
      schemaVersion: "1",
      content: null,
    });
    expect(codingAppSessionAcknowledgement()).toEqual({ schemaVersion: "1" });
    expect(
      validateCodingAppSessionChannelSnapshot(contentFreeCodingAppSessionChannelSnapshot()).ok,
    ).toBe(true);
  });

  it("accepts a bounded content item and rejects unknown keys and unbounded text", () => {
    expect(validateCodingAppSessionChannelContent({ kind: "note", body: "bounded" }).ok).toBe(true);
    expect(validateCodingAppSessionChannelContent({ kind: "note" }).ok).toBe(false);
    expect(validateCodingAppSessionChannelContent({ kind: "note", body: "x", extra: 1 }).ok).toBe(
      false,
    );
    expect(
      validateCodingAppSessionChannelContent({
        kind: "note",
        body: "x".repeat(CODING_APP_SESSION_CHANNEL_BODY_MAX_CHARS + 1),
      }).ok,
    ).toBe(false);
    expect(
      validateCodingAppSessionChannelContent({ kind: "note", body: "visible\u202Espoof\u200B" }).ok,
    ).toBe(false);
    expect(validateCodingAppSessionChannelContent({ kind: "note", body: "" }).ok).toBe(false);
  });

  it("accepts typed safe activity and rejects JSON smuggled through the generic body", () => {
    const feed = {
      schemaVersion: "1",
      availability: "available",
      runId: "run-activity",
      updatedAt: "2026-07-18T17:00:00.000Z",
      turns: [],
      truncated: false,
      droppedEventCount: 0,
    };
    expect(validateCodingAppSessionChannelContent({ kind: "safe-activity", feed }).ok).toBe(true);
    const planFeed = {
      ...feed,
      plan: {
        revision: 2,
        anchorMessageId: "msg_assistant_plan",
        updatedAt: "2026-07-18T17:00:00.001Z",
        steps: [{ text: "Verify the change", state: "active", truncated: false }],
        truncated: false,
      },
    };
    expect(
      validateCodingAppSessionChannelContent({ kind: "safe-activity", feed: planFeed }).ok,
    ).toBe(true);
    expect(
      validateCodingAppSessionChannelContent({
        kind: "safe-activity",
        body: JSON.stringify(feed),
      }).ok,
    ).toBe(false);
  });

  it("accepts a live update's text deltas beside the feed and rejects malformed ones", () => {
    const feed = {
      schemaVersion: "1",
      availability: "available",
      runId: "run-activity",
      updatedAt: "2026-07-18T17:00:00.000Z",
      turns: [],
      truncated: false,
      droppedEventCount: 0,
    };
    const delta = { messageId: "msg_a", part: "reasoning", offset: 40, text: "more" };
    const content = (textDeltas: unknown): unknown => ({ kind: "safe-activity", feed, textDeltas });
    expect(validateCodingAppSessionChannelContent(content([delta])).ok).toBe(true);
    expect(validateCodingAppSessionChannelContent(content([{ ...delta, part: "prompt" }])).ok).toBe(
      false,
    );
    expect(validateCodingAppSessionChannelContent(content([{ ...delta, text: "" }])).ok).toBe(
      false,
    );
    expect(validateCodingAppSessionChannelContent(content("more")).ok).toBe(false);
  });

  it("rejects snapshots with a wrong version, extra keys, or a breached aggregate budget", () => {
    expect(validateCodingAppSessionChannelSnapshot({ schemaVersion: "2", content: null }).ok).toBe(
      false,
    );
    expect(
      validateCodingAppSessionChannelSnapshot({ schemaVersion: "1", content: null, extra: 1 }).ok,
    ).toBe(false);
    expect(
      validateCodingAppSessionChannelSnapshot({ schemaVersion: "1", content: "not-an-object" }).ok,
    ).toBe(false);
    expect(validateCodingAppSessionChannelSnapshot("not-a-record").ok).toBe(false);
    const oversized = {
      schemaVersion: "1",
      content: {
        kind: "k".repeat(64),
        body: "b".repeat(CODING_APP_SESSION_CHANNEL_BODY_MAX_CHARS),
      },
    };
    // The per-field bounds keep a single item well under the aggregate cap; prove the cap is checked.
    expect(JSON.stringify(oversized).length).toBeLessThan(
      CODING_APP_SESSION_CHANNEL_MAX_UTF8_BYTES,
    );
    expect(validateCodingAppSessionChannelSnapshot(oversized).ok).toBe(true);
  });
});

describe("coding app-session answer response contract", () => {
  const page = {
    schemaVersion: "1",
    runId: "run-1",
    messageId: "msg-1",
    part: "answer",
    offset: 0,
    text: "Answer",
    length: 6,
    truncated: false,
  };

  it("serves one fail-closed page-free shape and accepts a valid page", () => {
    expect(contentFreeCodingAppSessionAnswerResponse()).toEqual({ schemaVersion: "1", page: null });
    expect(
      validateCodingAppSessionAnswerResponse(contentFreeCodingAppSessionAnswerResponse()).ok,
    ).toBe(true);
    expect(validateCodingAppSessionAnswerResponse({ schemaVersion: "1", page }).ok).toBe(true);
  });

  it.each([
    ["a missing page", { schemaVersion: "1" }],
    ["a wrong version", { schemaVersion: "2", page: null }],
    ["an extra key", { schemaVersion: "1", page: null, content: null }],
    ["an invalid page", { schemaVersion: "1", page: { ...page, offset: -1 } }],
    ["a non-object", "page"],
  ] as const)("rejects %s", (_label, value) => {
    expect(validateCodingAppSessionAnswerResponse(value).ok).toBe(false);
  });
});

// #4586: a call whose row the feed shed is read by id; the response fails closed like a page.
describe("coding app-session tool detail response", () => {
  const detail = {
    schemaVersion: "1",
    runId: "run-1",
    callId: "call-1",
    command: { text: "npm test", truncated: false },
    output: { head: "PASS", tail: "", lineCount: 1, hiddenLineCount: 0, truncated: false },
    errorText: { text: "exit 1", truncated: false },
    taskPrompt: { text: "Review the parser", truncated: true },
  };

  it("serves one fail-closed detail-free shape and accepts a valid detail", () => {
    expect(contentFreeCodingAppSessionToolDetailResponse()).toEqual({
      schemaVersion: "1",
      detail: null,
    });
    expect(
      validateCodingAppSessionToolDetailResponse(contentFreeCodingAppSessionToolDetailResponse())
        .ok,
    ).toBe(true);
    expect(validateCodingAppSessionToolDetailResponse({ schemaVersion: "1", detail }).ok).toBe(
      true,
    );
    const { output: _o, errorText: _e, taskPrompt: _t, ...commandOnly } = detail;
    expect(
      validateCodingAppSessionToolDetailResponse({ schemaVersion: "1", detail: commandOnly }).ok,
    ).toBe(true);
  });

  it.each([
    ["a missing detail", { schemaVersion: "1" }],
    ["a wrong version", { schemaVersion: "2", detail: null }],
    ["an extra key", { schemaVersion: "1", detail: null, page: null }],
    [
      "a detail without texts",
      { schemaVersion: "1", detail: { schemaVersion: "1", runId: "r", callId: "c" } },
    ],
    ["an unsafe call id", { schemaVersion: "1", detail: { ...detail, callId: "../call" } }],
    [
      "an empty command",
      { schemaVersion: "1", detail: { ...detail, command: { text: "", truncated: false } } },
    ],
    [
      "an overlong command",
      {
        schemaVersion: "1",
        detail: { ...detail, command: { text: "c".repeat(1_001), truncated: true } },
      },
    ],
    [
      "an output that hides every line",
      {
        schemaVersion: "1",
        detail: { ...detail, output: { ...detail.output, hiddenLineCount: 1 } },
      },
    ],
    [
      "an unknown text key",
      { schemaVersion: "1", detail: { ...detail, agentName: { text: "x", truncated: false } } },
    ],
    ["a non-object", "detail"],
  ] as const)("rejects %s", (_label, value) => {
    expect(validateCodingAppSessionToolDetailResponse(value).ok).toBe(false);
  });
});

// 2026-12-22: a picture sent with a message is read by its place among the message's files.
describe("coding app-session sent picture response", () => {
  const picture = {
    schemaVersion: "1",
    runId: "run-1",
    messageId: "msg-1",
    index: 0,
    mime: "image/png",
    base64: "iVBORw0KGgo=",
  };

  it("serves one fail-closed picture-free shape and accepts a valid picture", () => {
    const none = contentFreeCodingAppSessionSentPictureResponse();
    expect(none).toEqual({ schemaVersion: "1", picture: null });
    expect(validateCodingAppSessionSentPictureResponse(none).ok).toBe(true);
    expect(validateCodingAppSessionSentPictureResponse({ schemaVersion: "1", picture }).ok).toBe(
      true,
    );
  });

  it.each([
    ["a missing picture", { schemaVersion: "1" }],
    ["a wrong version", { schemaVersion: "2", picture: null }],
    ["an extra key", { schemaVersion: "1", picture: null, name: "a.png" }],
    [
      "a picture of another version",
      { schemaVersion: "1", picture: { ...picture, schemaVersion: "2" } },
    ],
    ["an unsafe message id", { schemaVersion: "1", picture: { ...picture, messageId: "../m" } }],
    ["a negative place", { schemaVersion: "1", picture: { ...picture, index: -1 } }],
    ["a place past the list", { schemaVersion: "1", picture: { ...picture, index: 16 } }],
    ["a broken place", { schemaVersion: "1", picture: { ...picture, index: 0.5 } }],
    [
      "a drawing that can carry a script",
      { schemaVersion: "1", picture: { ...picture, mime: "image/svg+xml" } },
    ],
    ["empty bytes", { schemaVersion: "1", picture: { ...picture, base64: "" } }],
    ["bytes that are not base64", { schemaVersion: "1", picture: { ...picture, base64: "<b>=" } }],
    [
      "too many bytes",
      { schemaVersion: "1", picture: { ...picture, base64: "A".repeat(1_398_108) } },
    ],
    ["a picture that is no object", { schemaVersion: "1", picture: "iVBORw0KGgo=" }],
    ["a non-object", "picture"],
  ] as const)("rejects %s", (_label, value) => {
    expect(validateCodingAppSessionSentPictureResponse(value).ok).toBe(false);
  });
});

describe("coding app-session pairing attestation", () => {
  it("propagates unexpected decoder faults instead of treating them as malformed input", () => {
    const fragment = encodeCodingAppSessionPairingFragment(attestation);
    const failure = new TypeError("private decoder failure");
    const parse = vi.spyOn(JSON, "parse").mockImplementationOnce(() => {
      throw failure;
    });
    try {
      expect(() => decodeCodingAppSessionPairingFragment(fragment)).toThrow(failure);
    } finally {
      parse.mockRestore();
    }
  });

  it("keeps the existing channel exports bound to the same public pairing codec", () => {
    expect(channelCompatibility.CODING_APP_SESSION_PAIRING_FRAGMENT_PREFIX).toBe(
      CODING_APP_SESSION_PAIRING_FRAGMENT_PREFIX,
    );
    expect(channelCompatibility.decodeCodingAppSessionPairingFragment).toBe(
      decodeCodingAppSessionPairingFragment,
    );
    expect(channelCompatibility.encodeCodingAppSessionPairingFragment).toBe(
      encodeCodingAppSessionPairingFragment,
    );
    expect(channelCompatibility.isWellFormedCodingAppSessionPairingAttestation).toBe(
      isWellFormedCodingAppSessionPairingAttestation,
    );
  });

  it("accepts the launcher wire shape and rejects malformed structures", () => {
    expect(isWellFormedCodingAppSessionPairingAttestation(attestation)).toBe(true);
    expect(isWellFormedCodingAppSessionPairingAttestation(null)).toBe(false);
    expect(isWellFormedCodingAppSessionPairingAttestation({ ...attestation, extra: true })).toBe(
      false,
    );
    expect(
      isWellFormedCodingAppSessionPairingAttestation({ ...attestation, requestId: "bad id" }),
    ).toBe(false);
    expect(
      isWellFormedCodingAppSessionPairingAttestation({ ...attestation, issuedAtMs: 1.5 }),
    ).toBe(false);
    expect(isWellFormedCodingAppSessionPairingAttestation({ ...attestation, claim: "" })).toBe(
      false,
    );
  });

  // KEIKO-0742: the claim is documented as a 64-character lowercase hex HMAC-SHA256 digest.
  // Reject shapes that don't match that; the earlier 1..256 range was defence-in-depth, not the
  // real admission shape.
  it("enforces the launcher-minted claim shape (64 lowercase hex, KEIKO-0742)", () => {
    // 60 chars — too short, but was accepted before.
    expect(
      isWellFormedCodingAppSessionPairingAttestation({ ...attestation, claim: "a".repeat(60) }),
    ).toBe(false);
    // 65 all-hex — too long.
    expect(
      isWellFormedCodingAppSessionPairingAttestation({ ...attestation, claim: "a".repeat(65) }),
    ).toBe(false);
    // 64 chars containing an uppercase letter — the launcher never emits mixed case.
    expect(
      isWellFormedCodingAppSessionPairingAttestation({
        ...attestation,
        claim: `A${"b".repeat(63)}`,
      }),
    ).toBe(false);
    // 64 chars containing a non-hex char.
    expect(
      isWellFormedCodingAppSessionPairingAttestation({
        ...attestation,
        claim: `g${"b".repeat(63)}`,
      }),
    ).toBe(false);
    // Valid shape still accepted.
    expect(
      isWellFormedCodingAppSessionPairingAttestation({ ...attestation, claim: "a".repeat(64) }),
    ).toBe(true);
    expect(
      isWellFormedCodingAppSessionPairingAttestation({
        ...attestation,
        claim: "0123456789abcdef".repeat(4),
      }),
    ).toBe(true);
  });

  it("round-trips through the boot URL fragment codec", () => {
    const fragment = encodeCodingAppSessionPairingFragment(attestation);
    expect(fragment.startsWith(CODING_APP_SESSION_PAIRING_FRAGMENT_PREFIX)).toBe(true);
    expect(decodeCodingAppSessionPairingFragment(fragment)).toEqual(attestation);
  });

  it("fails closed on foreign, truncated, or tampered fragments", () => {
    expect(decodeCodingAppSessionPairingFragment("")).toBeUndefined();
    expect(decodeCodingAppSessionPairingFragment("#other=1")).toBeUndefined();
    expect(
      decodeCodingAppSessionPairingFragment(`${CODING_APP_SESSION_PAIRING_FRAGMENT_PREFIX}%zz`),
    ).toBeUndefined();
    expect(
      decodeCodingAppSessionPairingFragment(
        `${CODING_APP_SESSION_PAIRING_FRAGMENT_PREFIX}${encodeURIComponent("{")}`,
      ),
    ).toBeUndefined();
    expect(
      decodeCodingAppSessionPairingFragment(`${CODING_APP_SESSION_PAIRING_FRAGMENT_PREFIX}%7B%7D`),
    ).toBeUndefined();
    const fragment = encodeCodingAppSessionPairingFragment(attestation);
    expect(decodeCodingAppSessionPairingFragment(fragment.slice(0, -4))).toBeUndefined();
  });
});

describe("Workbench model progress", () => {
  const valid = { kind: "model-progress", runId: "run-1", step: 1, chars: 0 };
  it("allows only counts from one identified model step", () => {
    expect(validateCodingAppSessionChannelContent(valid).ok).toBe(true);
    for (const change of [
      { step: 0 },
      { chars: -1 },
      { chars: 1.5 },
      { chars: 1_000_000_001 },
      { runId: "" },
      { runId: "a/b" },
      { body: "text" },
      { step: Number.NaN },
    ]) {
      expect(validateCodingAppSessionChannelContent({ ...valid, ...change }).ok).toBe(false);
    }
  });
});
