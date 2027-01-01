import { describe, expect, it } from "vitest";
import { ASK_HUMAN_LIMITS } from "@oscharko-dev/keiko-contracts/runtime/ask-human";
import { redactContent, sha256Hex } from "@oscharko-dev/keiko-security";
import {
  draftAfterRefusal,
  floorAnswer,
  parseAskHumanResponse,
  utf8Bytes,
  type AskHumanMaterialBounds,
  type ParsedResponse,
} from "./response.js";
import { syntheticGithubToken, createSequenceIds } from "./testing.js";

const BOUNDS: AskHumanMaterialBounds = {
  materialMaxItems: ASK_HUMAN_LIMITS.materialMaxItems,
  materialMaxBytes: ASK_HUMAN_LIMITS.materialMaxBytes,
  answerMaxBytes: ASK_HUMAN_LIMITS.answerMaxBytes,
  materialTitleMaxChars: ASK_HUMAN_LIMITS.materialTitleMaxChars,
};
const SMALL: AskHumanMaterialBounds = {
  materialMaxItems: 2,
  materialMaxBytes: 10,
  answerMaxBytes: 15,
  materialTitleMaxChars: 5,
};
const TOKEN = syntheticGithubToken();

function reason(raw: unknown, bounds = BOUNDS): unknown {
  const parsed = parseAskHumanResponse(raw, bounds);
  return parsed.ok ? "ok" : parsed.reason;
}

describe("parseAskHumanResponse", () => {
  it("refuses an oversized material list before examining its elements", () => {
    const material = Array.from({ length: SMALL.materialMaxItems + 1 }, () => ({ text: "a" }));
    Object.defineProperty(material, String(SMALL.materialMaxItems), {
      get: (): never => {
        throw new Error("An oversized list must never read this element.");
      },
    });
    expect(reason({ action: "answer", material }, SMALL)).toBe("material_rejected");
  });

  it("accepts decline, dismiss and stop asking only without other fields", () => {
    for (const action of ["decline", "dismiss", "stop_asking"]) {
      expect(parseAskHumanResponse({ action }, BOUNDS)).toEqual({
        ok: true,
        response: { action },
      });
      expect(reason({ action, text: "why" })).toBe("invalid_response");
    }
  });

  it("refuses unknown actions, non-objects and unknown fields", () => {
    for (const raw of [
      null,
      "answer",
      [],
      { action: "approve" },
      { action: "answer", text: "a", grant: true },
    ]) {
      expect(reason(raw)).toBe("invalid_response");
    }
  });

  it("needs text or material in an answer", () => {
    expect(reason({ action: "answer" })).toBe("invalid_response");
    expect(reason({ action: "answer", text: "   " })).toBe("invalid_response");
    expect(reason({ action: "answer", text: "yes" })).toBe("ok");
    expect(reason({ action: "answer", material: [{ text: "page" }] })).toBe("ok");
  });

  it("refuses a choice field even with valid text", () => {
    for (const choice of [0, -1, "0", Number.NaN]) {
      expect(reason({ action: "answer", text: "Policy version 2", choice })).toBe(
        "invalid_response",
      );
    }
  });

  it("refuses a text that is not well-formed or larger than one piece", () => {
    expect(reason({ action: "answer", text: "broken \ud800" })).toBe("invalid_response");
    expect(reason({ action: "answer", text: "x".repeat(11) }, SMALL)).toBe("invalid_response");
    expect(reason({ action: "answer", text: 3 })).toBe("invalid_response");
  });

  it("refuses a non-boolean saveMaterial", () => {
    expect(reason({ action: "answer", text: "a", saveMaterial: "yes" })).toBe("invalid_response");
  });

  it("rejects material as a whole when one piece breaks a bound", () => {
    expect(reason({ action: "answer", material: [{ text: "a" }, { text: "b" }] }, SMALL)).toBe(
      "ok",
    );
    const threePieces = {
      action: "answer",
      material: [{ text: "a" }, { text: "b" }, { text: "c" }],
    };
    expect(reason(threePieces)).toBe("ok");
    expect(reason(threePieces, SMALL)).toBe("material_rejected");
    expect(reason({ action: "answer", material: [{ text: "x".repeat(11) }] }, SMALL)).toBe(
      "material_rejected",
    );
    expect(reason({ action: "answer", material: [{ text: "x".repeat(10) }] }, SMALL)).toBe("ok");
    expect(reason({ action: "answer", material: [{ text: "lone \udc00" }] })).toBe(
      "material_rejected",
    );
    expect(reason({ action: "answer", material: [{ text: " " }] })).toBe("material_rejected");
    expect(reason({ action: "answer", material: [{ text: "a", path: "/etc" }] })).toBe(
      "material_rejected",
    );
    expect(reason({ action: "answer", material: "page" })).toBe("material_rejected");
    expect(reason({ action: "answer", material: [null] })).toBe("material_rejected");
  });

  it("bounds a material title and refuses control characters in it", () => {
    expect(reason({ action: "answer", material: [{ title: "Notes", text: "a" }] }, SMALL)).toBe(
      "ok",
    );
    expect(reason({ action: "answer", material: [{ title: "Notes!", text: "a" }] }, SMALL)).toBe(
      "material_rejected",
    );
    expect(reason({ action: "answer", material: [{ title: "a\u0000", text: "a" }] })).toBe(
      "material_rejected",
    );
    expect(reason({ action: "answer", material: [{ title: " ", text: "a" }] })).toBe(
      "material_rejected",
    );
    expect(reason({ action: "answer", material: [{ title: 1, text: "a" }] })).toBe(
      "material_rejected",
    );
  });

  it("bounds the whole answer, text and material together", () => {
    const parts = { action: "answer", text: "x".repeat(8), material: [{ text: "y".repeat(8) }] };
    expect(reason(parts, SMALL)).toBe("material_rejected");
    expect(reason({ ...parts, text: "x".repeat(7) }, SMALL)).toBe("ok");
  });

  it("refuses a lone surrogate or a bidi override in a material title", () => {
    expect(reason({ action: "answer", material: [{ title: "half \ud83d", text: "a" }] })).toBe(
      "material_rejected",
    );
    expect(reason({ action: "answer", material: [{ title: "a\u202Eb", text: "a" }] })).toBe(
      "material_rejected",
    );
  });

  it("refuses a text longer than the byte bound before it encodes it", () => {
    // More UTF-16 units than bytes allowed is too large whatever it holds.
    expect(reason({ action: "answer", text: "x".repeat(11) }, SMALL)).toBe("invalid_response");
    expect(reason({ action: "answer", text: "\u00e9".repeat(6) }, SMALL)).toBe("invalid_response");
    expect(reason({ action: "answer", text: "\u00e9".repeat(5) }, SMALL)).toBe("ok");
  });

  it("never calls a getter in a response or its material", () => {
    let reads = 0;
    const getter = (): string => {
      reads += 1;
      return "changes on every read";
    };
    const response = { action: "answer" };
    Object.defineProperty(response, "text", { enumerable: true, get: getter });
    expect(reason(response)).toBe("invalid_response");
    const item = {};
    Object.defineProperty(item, "text", { enumerable: true, get: getter });
    expect(reason({ action: "answer", material: [item] })).toBe("invalid_response");
    expect(reads).toBe(0);
  });

  it("refuses a proxy whose traps throw, without throwing itself", () => {
    const hostile = new Proxy(
      { action: "decline" },
      {
        getPrototypeOf: (): never => {
          throw new Error("trap");
        },
      },
    );
    expect(reason(hostile)).toBe("invalid_response");
  });

  it("refuses material nested deeper than a list of pieces", () => {
    expect(reason({ action: "answer", material: [{ text: { deep: "a" } }] })).toBe(
      "material_rejected",
    );
  });

  it("drops blank answer text when material carries the information", () => {
    const material = [{ text: "The source lists version 2." }];
    expect(parseAskHumanResponse({ action: "answer", text: "  ", material }, BOUNDS)).toEqual({
      ok: true,
      response: { action: "answer", material, saveMaterial: false },
    });
  });
});

describe("floorAnswer", () => {
  const answer = (
    response: Extract<ParsedResponse, { action: "answer" }>,
  ): ReturnType<typeof floorAnswer> =>
    floorAnswer(
      response,
      "2026-12-22T12:00:00.000Z",
      { contentPolicy: "preserve", secrets: ["s3cr3t-value"] },
      createSequenceIds("t"),
    );

  it("passes the text, titles and material through the credential floor before the model sees them", () => {
    const result = answer({
      action: "answer",
      text: `Use ${TOKEN} or s3cr3t-value.`,
      material: [{ title: `Key ${TOKEN}`, text: `Mirror token ${TOKEN}` }],
      saveMaterial: false,
    });
    expect(result.text).not.toContain(TOKEN);
    expect(result.text).not.toContain("s3cr3t-value");
    const [material] = result.material;
    expect(material?.title).not.toContain(TOKEN);
    expect(material?.text).toBe(redactContent(`Mirror token ${TOKEN}`, "preserve"));
    expect(material).toMatchObject({
      materialId: "t-material-1",
      provenance: "human-supplied",
      suppliedAt: "2026-12-22T12:00:00.000Z",
      reduced: true,
    });
    expect(material?.digest).toBe(sha256Hex(material?.text ?? ""));
    expect(material?.bytes).toBe(utf8Bytes(material?.text ?? ""));
  });

  it("marks material as reduced when the floor changed only its title", () => {
    const result = answer({
      action: "answer",
      material: [{ title: `Key ${TOKEN}`, text: "No secret in the text." }],
      saveMaterial: false,
    });
    expect(result.material[0]).toMatchObject({ text: "No secret in the text.", reduced: true });
  });

  it("keeps personal data and code under the default policy and marks unchanged material", () => {
    const text = "Contact jane@example.com; call open() then connect().";
    const result = answer({ action: "answer", material: [{ text }], saveMaterial: false });
    expect(result.material[0]).toMatchObject({ text, reduced: false });
  });

  it("applies the strict projection when the deployment asks for it", () => {
    const strict = floorAnswer(
      { action: "answer", text: "Mail jane@example.com", material: [], saveMaterial: false },
      "2026-12-22T12:00:00.000Z",
      { contentPolicy: "redact", secrets: [] },
      createSequenceIds(),
    );
    expect(strict.text).toBe(redactContent("Mail jane@example.com", "redact"));
  });

  it("returns the supplied text and an empty material list for a text-only answer", () => {
    const text = "Yes, the archive is dated 2026.";
    expect(answer({ action: "answer", text, material: [], saveMaterial: false })).toEqual({
      text,
      material: [],
    });
  });
});

describe("draftAfterRefusal", () => {
  const floor = { contentPolicy: "preserve", secrets: [] } as const;

  it("keeps valid material when the separate answer text is outside its bound", () => {
    const material = [{ title: "Notes", text: "June" }];
    expect(
      draftAfterRefusal({ action: "answer", text: "x".repeat(11), material }, SMALL, floor),
    ).toEqual({ material });
  });

  it("drops the material block when only the combined answer exceeds its bound", () => {
    const text = "x".repeat(8);
    const material = [{ text: "y".repeat(8) }];
    expect(draftAfterRefusal({ action: "answer", text, material }, SMALL, floor)).toEqual({ text });
  });

  it("returns no draft for an unreadable or unrelated response", () => {
    for (const raw of [
      null,
      { action: "decline", text: "unrelated" },
      { action: "answer", unknown: true },
    ]) {
      expect(draftAfterRefusal(raw, SMALL, floor)).toEqual({});
    }
  });
});

describe("text measures", () => {
  it("counts UTF-8 bytes", () => {
    expect(utf8Bytes("a\u00e9\u{1F600}")).toBe(1 + 2 + 4);
  });
});
