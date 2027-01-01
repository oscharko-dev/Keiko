import { describe, expect, it } from "vitest";
import type { CapsuleHealth } from "@oscharko-dev/keiko-contracts";
import { translateLocalKnowledge, type I18nTranslate } from "./local-knowledge-i18n";
import {
  compatibilityReasonLabel,
  compatibilityReasonText,
  contextualSourceText,
  runErrorText,
  staleReasonTexts,
} from "./run-reason-text";

const english: I18nTranslate = (key, values) => translateLocalKnowledge("en", key, values);
const german: I18nTranslate = (key, values) => translateLocalKnowledge("de", key, values);

describe("runErrorText", () => {
  it("names the cause in the interface language", () => {
    expect(runErrorText("EMBEDDING_GATEWAY_UNAVAILABLE", english)).toMatch(/^The search model/u);
    expect(runErrorText("EMBEDDING_GATEWAY_UNAVAILABLE", german)).toMatch(/^Das Suchmodell war/u);
  });

  it.each([undefined, "", "constructor", "A_CODE_OF_A_NEWER_SERVER"])(
    "says that an unknown cause %j is unexpected instead of guessing",
    (code) => {
      expect(runErrorText(code, german)).toBe(
        "Das Einlesen wurde durch einen unerwarteten Fehler beendet. Versuche es erneut.",
      );
    },
  );
});

describe("the codes a run or a document ends with", () => {
  it.each([
    "PDF_BROKEN",
    "ENOSPC",
    "INDEXING_INTERNAL_ERROR",
    "INTERNAL_ERROR",
    "ENCRYPTED_PDF",
    "DISCOVERY_FAILED:ENCRYPTED_DOCUMENT",
    "DISCOVERY_FAILED:POLICY_DENIED",
    "DISCOVERY_LIMIT_REACHED",
    "UNIT_LIMIT_REACHED",
    "DISCOVERY_FAILED:MALFORMED_INPUT",
  ])("names %s instead of calling it unknown", (code) => {
    for (const t of [english, german]) {
      expect(runErrorText(code, t)).not.toBe(runErrorText(undefined, t));
    }
  });
});

describe("what a refusal is about", () => {
  // FU-1223-01.3: content above the size ceiling is no damaged file, and splitting it helps.
  it("names the size and the next step for a document that is too large", () => {
    expect(runErrorText("DISCOVERY_FAILED:OVERSIZED_FILE", english)).toMatch(
      /larger than Keiko can process\. Split it into smaller documents/u,
    );
    expect(runErrorText("DISCOVERY_FAILED:OVERSIZED_FILE", german)).toMatch(
      /größer, als Keiko verarbeiten kann\. Teile es in kleinere Dokumente auf/u,
    );
  });

  it("tells a refused location, the pod's own rules and a link out of the folder apart", () => {
    expect(runErrorText("DISCOVERY_FAILED:POLICY_DENIED", english)).toMatch(/this location/u);
    expect(runErrorText("POLICY_DENIED", english)).toMatch(/^The rules of this pod/u);
    expect(runErrorText("DISCOVERY_FAILED:PATH_ESCAPE", english)).toMatch(
      /^The chosen folder, or a link in it, leads to a place Keiko may not read/u,
    );
  });
});

describe("compatibilityReasonText", () => {
  it("keeps the next step for a reason a newer server sends", () => {
    expect(compatibilityReasonText("something-new" as never, english)).toMatch(
      /^Embedding compatibility could not be confirmed/u,
    );
  });
});

describe("compatibilityReasonLabel", () => {
  const reasons = [
    "current-model-matches-pinned",
    "gateway-config-missing",
    "no-current-embedding-model",
    "pinned-model-not-configured",
    "configured-model-not-embedding",
    "gateway-provider-mismatch",
    "pinned-model-not-central",
  ] as const;

  it.each([
    ["en", english, "The pod's search model is no longer set up"],
    ["de", german, "Das Suchmodell des Pods ist nicht mehr eingerichtet"],
  ] as const)("tells every cause apart in words (%s)", (_locale, t, notConfigured) => {
    const labels = reasons.map((reason) => compatibilityReasonLabel(reason, t));
    expect(new Set(labels).size).toBe(reasons.length);
    for (const label of labels) expect(label).not.toMatch(/\w-\w+-\w|localKnowledge\./u);
    expect(compatibilityReasonLabel("pinned-model-not-configured", t)).toBe(notConfigured);
  });

  it.each([undefined, "", "constructor", "a-reason-of-a-newer-server"])(
    "never shows the unknown reason %j",
    (reason) => {
      expect(compatibilityReasonLabel(reason as never, english)).toBe("No details available");
      expect(compatibilityReasonLabel(reason as never, german)).toBe(
        "Keine Einzelheiten verfügbar",
      );
    },
  );
});

describe("contextualSourceText", () => {
  it.each(["constructor", "a-source-of-a-newer-server"])(
    "never shows the unknown source %j",
    (source) => {
      expect(contextualSourceText(source as never, english)).toBe("unknown");
      expect(contextualSourceText(source as never, german)).toBe("unbekannt");
    },
  );
});

describe("staleReasonTexts", () => {
  const health = {
    staleReasons: ["model", "error", "context", "rebuild"],
    lifecycleState: "error",
    embeddingCompatibility: { status: "incompatible", reason: "gateway-provider-mismatch" },
    contextualRetrieval: { status: "degraded", rebuildRequired: true },
  } as unknown as CapsuleHealth;

  it("names every reason the server counts, none in the server's words", () => {
    expect(staleReasonTexts(health, german)).toEqual([
      "Die Verbindung des Suchmodells hat sich geändert. Lies den Pod erneut ein.",
      "Der letzte Lauf endete mit Fehlern.",
      expect.stringMatching(/^Das Kontextmodell ist nicht verfügbar\./u),
      expect.stringMatching(/^Die Einstellungen für kontextuelles Retrieval/u),
    ]);
  });

  it("adds no second sentence to a named cause when the pod is only outdated", () => {
    const stale = {
      staleReasons: ["model"],
      lifecycleState: "stale",
      embeddingCompatibility: health.embeddingCompatibility,
    } as unknown as CapsuleHealth;
    expect(staleReasonTexts(stale, english)).toHaveLength(1);
    const { embeddingCompatibility: _cause, ...unnamed } = stale;
    void _cause;
    expect(staleReasonTexts(unnamed, english)).toHaveLength(1);
  });

  it("says nothing for a pod the server calls current", () => {
    expect(staleReasonTexts({ ...health, staleReasons: [] }, english)).toEqual([]);
  });
});
