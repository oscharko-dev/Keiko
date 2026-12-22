import { describe, expect, it } from "vitest";
import { ASK_HUMAN_LIMITS } from "@oscharko-dev/keiko-contracts/runtime/ask-human";
import { redactContent, sha256Hex } from "@oscharko-dev/keiko-security";
import {
  floorAnswer,
  parseAskHumanResponse,
  utf8Bytes,
  type AskHumanMaterialBounds,
  type ParsedResponse,
} from "./response.js";
import { createSequenceIds } from "./testing.js";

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
const TOKEN = "ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef0123";

function reason(raw: unknown, optionCount = 0, bounds = BOUNDS): unknown {
  const parsed = parseAskHumanResponse(raw, optionCount, bounds);
  return parsed.ok ? "ok" : parsed.reason;
}

describe("parseAskHumanResponse", () => {
  it("accepts decline, dismiss and stop asking only without other fields", () => {
    for (const action of ["decline", "dismiss", "stop_asking"]) {
      expect(parseAskHumanResponse({ action }, 0, BOUNDS)).toEqual({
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

  it("needs text, an option or material in an answer", () => {
    expect(reason({ action: "answer" })).toBe("invalid_response");
    expect(reason({ action: "answer", text: "   " })).toBe("invalid_response");
    expect(reason({ action: "answer", text: "yes" })).toBe("ok");
    expect(reason({ action: "answer", optionIndex: 0 }, 1)).toBe("ok");
    expect(reason({ action: "answer", material: [{ text: "page" }] })).toBe("ok");
  });

  it("accepts an option index only within the request's options", () => {
    expect(reason({ action: "answer", optionIndex: 1 }, 2)).toBe("ok");
    for (const optionIndex of [2, -1, 0.5, "0", Number.NaN]) {
      expect(reason({ action: "answer", optionIndex }, 2)).toBe("invalid_response");
    }
    expect(reason({ action: "answer", optionIndex: 0 }, 0)).toBe("invalid_response");
  });

  it("refuses a text that is not well-formed or larger than one piece", () => {
    expect(reason({ action: "answer", text: "broken \ud800" })).toBe("invalid_response");
    expect(reason({ action: "answer", text: "x".repeat(11) }, 0, SMALL)).toBe("invalid_response");
    expect(reason({ action: "answer", text: 3 })).toBe("invalid_response");
  });

  it("refuses a non-boolean saveMaterial", () => {
    expect(reason({ action: "answer", text: "a", saveMaterial: "yes" })).toBe("invalid_response");
  });

  it("rejects material as a whole when one piece breaks a bound", () => {
    expect(reason({ action: "answer", material: [{ text: "a" }, { text: "b" }] }, 0, SMALL)).toBe(
      "ok",
    );
    expect(
      reason(
        { action: "answer", material: [{ text: "a" }, { text: "b" }, { text: "c" }] },
        0,
        SMALL,
      ),
    ).toBe("material_rejected");
    expect(reason({ action: "answer", material: [{ text: "x".repeat(11) }] }, 0, SMALL)).toBe(
      "material_rejected",
    );
    expect(reason({ action: "answer", material: [{ text: "x".repeat(10) }] }, 0, SMALL)).toBe("ok");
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
    expect(reason({ action: "answer", material: [{ title: "Notes", text: "a" }] }, 0, SMALL)).toBe(
      "ok",
    );
    expect(reason({ action: "answer", material: [{ title: "Notes!", text: "a" }] }, 0, SMALL)).toBe(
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
    expect(reason(parts, 0, SMALL)).toBe("material_rejected");
    expect(reason({ ...parts, text: "x".repeat(7) }, 0, SMALL)).toBe("ok");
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
    expect(reason({ action: "answer", text: "x".repeat(11) }, 0, SMALL)).toBe("invalid_response");
    expect(reason({ action: "answer", text: "\u00e9".repeat(6) }, 0, SMALL)).toBe(
      "invalid_response",
    );
    expect(reason({ action: "answer", text: "\u00e9".repeat(5) }, 0, SMALL)).toBe("ok");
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

  it("drops a blank text when an option or material carries the answer", () => {
    expect(
      parseAskHumanResponse({ action: "answer", text: "  ", optionIndex: 0 }, 1, BOUNDS),
    ).toEqual({
      ok: true,
      response: { action: "answer", optionIndex: 0, material: [], saveMaterial: false },
    });
  });
});

describe("floorAnswer", () => {
  const answer = (
    response: Extract<ParsedResponse, { action: "answer" }>,
  ): ReturnType<typeof floorAnswer> =>
    floorAnswer(
      response,
      ["First", "Second"],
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
      undefined,
      "2026-12-22T12:00:00.000Z",
      { contentPolicy: "redact", secrets: [] },
      createSequenceIds(),
    );
    expect(strict.text).toBe(redactContent("Mail jane@example.com", "redact"));
  });

  it("names the option the model offered", () => {
    expect(answer({ action: "answer", optionIndex: 1, material: [], saveMaterial: false })).toEqual(
      { option: { index: 1, label: "Second" }, material: [] },
    );
  });
});

describe("text measures", () => {
  it("counts UTF-8 bytes", () => {
    expect(utf8Bytes("a\u00e9\u{1F600}")).toBe(1 + 2 + 4);
  });
});
