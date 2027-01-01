import { beforeEach, describe, expect, it } from "vitest";
import { UNSUPPORTED_DOCUMENT_GUIDANCE_CODES } from "@oscharko-dev/keiko-contracts/runtime/local-knowledge-records";
import {
  MANUAL_REFRESH_REASON_CODES,
  MANUAL_REFRESH_REASON_GUIDANCE,
} from "@oscharko-dev/keiko-contracts/runtime/html-manual-refresh";

import {
  loadOptionalWidgetMessages as loadLocaleMessages,
  translateOptionalWidget as translate,
} from "@/lib/optional-widget-i18n";
import type { KnowledgePodGuidanceCode, KnowledgePodUiGuidance } from "@/lib/local-knowledge-api";
import { DE_LOCAL_KNOWLEDGE_MESSAGES } from "./local-knowledge-i18n.de";
import { EN_LOCAL_KNOWLEDGE_MESSAGES } from "./local-knowledge-i18n.en";
import {
  knowledgePodGuidanceText,
  manualRefreshReasonText,
  translateLocalKnowledge,
  unsupportedGuidanceText,
  type I18nTranslate,
} from "./local-knowledge-i18n";

it.each([
  ["needed", "Pods still using Old"],
  ["neededUnconfigured", "Pods still using Old"],
  ["stopNote", "Stopping keeps each remaining pod on its current model"],
  ["stopNoteUnconfigured", "Pods still using Old"],
] as const)("limits %s to affected pods", (key, words) => {
  const values = { from: "Old", to: "New" };
  expect(translateLocalKnowledge("en", `localKnowledge.migration.${key}`, values)).toContain(words);
  expect(translateLocalKnowledge("de", `localKnowledge.migration.${key}`, values)).not.toMatch(
    /jeder Pod|jeden Pod|Jeder Knowledge Pod/u,
  );
});

it("keeps stopping the run separate from the states of its pods", () => {
  for (const messages of [EN_LOCAL_KNOWLEDGE_MESSAGES, DE_LOCAL_KNOWLEDGE_MESSAGES]) {
    expect(Object.hasOwn(messages, "localKnowledge.migration.state.stopped")).toBe(false);
    expect(messages["localKnowledge.migration.state.pending"]).toBeTruthy();
  }
});

describe("local knowledge translations", () => {
  it("uses the Knowledge Pods processing glossary across the search model migration", () => {
    const migrationText = (messages: Readonly<Record<string, string>>): string =>
      Object.entries(messages)
        .filter(([key]) => key.startsWith("localKnowledge.migration."))
        .map(([, copy]) => copy)
        .join("\n");
    expect(migrationText(EN_LOCAL_KNOWLEDGE_MESSAGES)).not.toMatch(
      /\b(?:re-?index|indexed|embedding model)/iu,
    );
    expect(migrationText(DE_LOCAL_KNOWLEDGE_MESSAGES)).not.toMatch(
      /indexier|indizier|embedding-modell/iu,
    );
    expect(translateLocalKnowledge("en", "localKnowledge.migration.choice.reindex")).toBe(
      "Process again",
    );
    expect(translateLocalKnowledge("de", "localKnowledge.migration.choice.reindex")).toBe(
      "Neu einlesen",
    );
  });

  it("explains where processing resumes after Keiko closes in both run states", () => {
    for (const key of [
      "localKnowledge.run.note",
      "localKnowledge.run.noteAnsweringLarge",
    ] as const) {
      expect(translateLocalKnowledge("de", key)).toContain(
        "Beendest du Keiko, geht es beim nächsten Start an dieser Stelle weiter.",
      );
    }
  });

  it("uses the visible German resume action in recovery guidance and its accessible name", () => {
    const label = translateLocalKnowledge("de", "localKnowledge.pod.action.continue");
    expect(translateLocalKnowledge("de", "localKnowledge.detail.recovery.resumeAria")).toContain(
      label,
    );
    expect(translateLocalKnowledge("de", "localKnowledge.detail.recovery.resumable")).toContain(
      label,
    );
  });

  it("interpolates every named value", () => {
    expect(
      translateLocalKnowledge("en", "localKnowledge.pod.delete.keptIn", { location: "tmp › docs" }),
    ).toBe("Your files in tmp › docs stay untouched.");
    expect(
      translateLocalKnowledge("de", "localKnowledge.detail.diagnostics.groupAria", {
        severity: "Warnung",
        code: "PARSER_LIMIT",
        count: 2,
      }),
    ).toBe("Warnung: PARSER_LIMIT (2x)");
  });
});

// 0.3.0 release audit — the server may only send an unsupported-document REASON CODE; the operator
// copy is owned here. The list is read from the contract, so a code added there without catalog
// entries fails this suite instead of shipping an untranslated (or missing) next step.
// WCAG 2.5.3 (label in name): a person who says the words on a button must reach it.
describe.each([
  ["en", EN_LOCAL_KNOWLEDGE_MESSAGES],
  ["de", DE_LOCAL_KNOWLEDGE_MESSAGES],
] as const)("button names (%s)", (_locale, catalog) => {
  const messages: Readonly<Record<string, string>> = catalog;
  const named = Object.keys(messages)
    .filter((key) => key.endsWith(".aria"))
    .map((key) => [key, `${key.slice(0, -".aria".length)}.button`] as const)
    .filter(([, button]) => messages[button] !== undefined);

  // A renamed key would otherwise drop out of the rule without a failure.
  it("holds every pair of name and button", () => {
    expect(named.map(([name]) => name.split(".").at(-2)).sort()).toEqual([
      "index",
      "rebuild",
      "reembed",
      "repair",
    ]);
  });

  it.each(named)("%s contains the words on its button", (name, button) => {
    expect(messages[name]?.toLowerCase()).toContain(messages[button]?.toLowerCase());
  });
});

describe("unsupported-document remediation copy", () => {
  it("resolves every contract code to distinct English and German text", () => {
    const english = new Set<string>();
    const german = new Set<string>();
    for (const code of UNSUPPORTED_DOCUMENT_GUIDANCE_CODES) {
      const en = unsupportedGuidanceText(code, (key, values) =>
        translateLocalKnowledge("en", key, values),
      );
      const de = unsupportedGuidanceText(code, (key, values) =>
        translateLocalKnowledge("de", key, values),
      );
      expect(en.length).toBeGreaterThan(0);
      expect(de.length).toBeGreaterThan(0);
      expect(de).not.toBe(en);
      expect(en).not.toContain(code);
      english.add(en);
      german.add(de);
    }
    expect(english).toHaveLength(UNSUPPORTED_DOCUMENT_GUIDANCE_CODES.length);
    expect(german).toHaveLength(UNSUPPORTED_DOCUMENT_GUIDANCE_CODES.length);
  });

  it("falls back to the generic remediation for an unknown or malformed code", () => {
    const en = (key: Parameters<typeof translateLocalKnowledge>[1]): string =>
      translateLocalKnowledge("en", key);
    const generic = unsupportedGuidanceText("unsupported-format", en);
    for (const unknown of ["", " ", "pdf-needs-ocr ", "PDF-NEEDS-OCR", "__proto__", "toString"]) {
      expect(unsupportedGuidanceText(unknown, en)).toBe(generic);
    }
  });
});

// PR #3678 audit O15 — the chat grounding suffix ("test (Fehler)") and the Knowledge Pods panel
// ("Fehlgeschlagen") named the same lifecycle state with two German words, and a draft pod read
// "nicht indexiert" in the chat but "Entwurf" in the panel. One wording per state, in both places;
// the chat suffix is only lower-cased where German grammar allows it.
describe("lifecycle state wording across the chat and the Knowledge Pods panel", () => {
  const STATES = ["draft", "indexing", "stale", "deleting", "error"] as const;

  // The German core catalog is lazy (and reset before every test): without loading it,
  // `translate("de", …)` answers in English.
  beforeEach(async () => {
    await loadLocaleMessages("de");
  });

  it.each(STATES)("names the %s state with one German word in both catalogs", (state) => {
    const chat = translate("de", `chat.grounding.state.${state}`);
    const panel = translateLocalKnowledge("de", `localKnowledge.state.${state}`);
    expect(chat.toLowerCase()).toBe(panel.toLowerCase());
  });
});

const en: I18nTranslate = (key, values) => translateLocalKnowledge("en", key, values);
const de: I18nTranslate = (key, values) => translateLocalKnowledge("de", key, values);

const GUIDANCE_CODES: readonly KnowledgePodGuidanceCode[] = [
  "embedding-mismatch",
  "embedding-unavailable",
  "reindex-recommended",
  "embedding-opaque",
  "manual-ready",
  "manual-degraded",
  "manual-indexing",
  "manual-unavailable",
  "future-member-placeholder",
  "members-unavailable",
  "members-not-ready",
  "retrieval-degraded",
  "embedding-readiness-warning",
  "policy-denied",
  "sealed-local-policy",
];

function guidanceOf(
  code: KnowledgePodGuidanceCode,
  scope: KnowledgePodUiGuidance["scope"],
): KnowledgePodUiGuidance {
  const manual = code.startsWith("manual-")
    ? {
        documentCount: 3,
        chunkCount: 8,
        vectorCount: 2,
        readiness: code === "manual-unavailable" ? ("error" as const) : ("stale" as const),
      }
    : undefined;
  return { code, scope, tone: "warning", ...(manual === undefined ? {} : { manual }) };
}

// The English wording is the product's pre-localization copy: pinned exactly, so moving it from the
// producer into the catalog cannot change what an English operator reads.
describe("Knowledge Pod guidance copy", () => {
  it("resolves every code and scope to the pinned English label and description", () => {
    const pinned: ReadonlyArray<
      readonly [KnowledgePodGuidanceCode, "pod" | "pod-set", string, string]
    > = [
      [
        "embedding-mismatch",
        "pod",
        "Needs processing",
        "Semantic retrieval is disabled for this pod until it is processed again locally.",
      ],
      [
        "embedding-mismatch",
        "pod-set",
        "Needs processing",
        "Semantic retrieval is disabled for affected set members until they are processed again locally.",
      ],
      [
        "embedding-unavailable",
        "pod",
        "Embedding unavailable",
        "Semantic retrieval cannot run under the current local policy.",
      ],
      [
        "embedding-unavailable",
        "pod-set",
        "Embedding unavailable",
        "Semantic retrieval cannot run for affected set members under the current local policy.",
      ],
      [
        "reindex-recommended",
        "pod",
        "Processing again recommended",
        "Compatibility is unverified; lexical fallback remains available.",
      ],
      [
        "reindex-recommended",
        "pod-set",
        "Processing again recommended",
        "Compatibility is unverified for affected set members; lexical fallback remains available.",
      ],
      [
        "embedding-opaque",
        "pod",
        "Embedding opaque",
        "Semantic compatibility cannot be verified for this retrieval space.",
      ],
      [
        "embedding-opaque",
        "pod-set",
        "Embedding opaque",
        "Semantic compatibility cannot be verified for this Knowledge Pod Set.",
      ],
      [
        "policy-denied",
        "pod",
        "Policy denied",
        "This Knowledge Pod blocks grounded answer synthesis or raw-content release; Keiko will return a policy-denied state instead of sending excerpts to a model.",
      ],
      [
        "policy-denied",
        "pod-set",
        "Policy denied",
        "This Knowledge Pod Set blocks grounded answer synthesis or raw-content release for affected members; Keiko will return a policy-denied state instead of sending excerpts to a model.",
      ],
      [
        "sealed-local-policy",
        "pod",
        "Sealed local policy",
        "External embedding or reranking calls are disabled for this Knowledge Pod; retrieval may use lexical or local fallback.",
      ],
      [
        "sealed-local-policy",
        "pod-set",
        "Sealed local policy",
        "External embedding or reranking calls are disabled for affected set members; retrieval may use lexical or local fallback.",
      ],
      [
        "future-member-placeholder",
        "pod-set",
        "Future member placeholder",
        "This Knowledge Pod Set includes future remote, federated, or ephemeral placeholders; those members are not active retrieval sources yet.",
      ],
      [
        "members-unavailable",
        "pod-set",
        "Members unavailable",
        "Some set members are missing, failed, or unavailable; retrieval will use only available members.",
      ],
      [
        "members-not-ready",
        "pod-set",
        "Members not ready",
        "Some set members are processing, stale, or draft; refresh or process them before relying on this set.",
      ],
      [
        "retrieval-degraded",
        "pod-set",
        "Retrieval degraded",
        "Some set members have no sources, no vectors, or degraded processing; lexical fallback may be the only available path.",
      ],
      [
        "embedding-readiness-warning",
        "pod-set",
        "Embedding readiness warning",
        "Some set members need embedding review; Keiko does not compare raw vector scores across embedding spaces.",
      ],
      [
        "manual-ready",
        "pod",
        "HTML manual",
        "Ready for chat retrieval through Knowledge Pods. 3 docs · 8 chunks · 2 vectors.",
      ],
      [
        "manual-degraded",
        "pod",
        "Manual degraded",
        "Manual retrieval is degraded; answers may use only available evidence. 3 docs · 8 chunks · 2 vectors.",
      ],
      [
        "manual-indexing",
        "pod",
        "Manual processing",
        "Manual retrieval is stale; it is not yet ready to contribute evidence.",
      ],
      [
        "manual-unavailable",
        "pod",
        "Manual unavailable",
        "Manual retrieval is error; it cannot contribute silently as empty evidence.",
      ],
    ];
    for (const [code, scope, label, description] of pinned) {
      expect(knowledgePodGuidanceText(guidanceOf(code, scope), en)).toEqual({ label, description });
    }
  });

  it("resolves every code and scope to German text without a leftover placeholder", () => {
    for (const code of GUIDANCE_CODES) {
      for (const scope of ["pod", "pod-set"] as const) {
        const guidance = guidanceOf(code, scope);
        const english = knowledgePodGuidanceText(guidance, en);
        const german = knowledgePodGuidanceText(guidance, de);
        expect(german.label.length).toBeGreaterThan(0);
        expect(german.description.length).toBeGreaterThan(0);
        expect(german.label).not.toBe(english.label);
        expect(german.description).not.toBe(english.description);
        expect(`${german.label} ${german.description}`).not.toMatch(/[{}]/u);
        expect(`${german.label} ${german.description}`).not.toContain(code);
      }
    }
  });

  it("names the manual counts and state in German", () => {
    const text = knowledgePodGuidanceText(guidanceOf("manual-indexing", "pod"), de);
    expect(text.description).toBe(
      "Handbuch-Abruf (Status: veraltet); noch nicht bereit, Belege beizusteuern.",
    );
    expect(knowledgePodGuidanceText(guidanceOf("manual-ready", "pod"), de).description).toBe(
      "Bereit für die Chat-Suche über Knowledge Pods. 3 Dok. · 8 Chunks · 2 Vektoren.",
    );
  });
});

// PR #3678 audit O3 — the refresh panel under a manual pod rendered the contract's English sentence
// whatever the UI language. The catalog now owns the wording; its English text is derived from the
// contract's own guidance map rather than restated here, so the two cannot drift apart.
describe("HTML manual refresh reason copy", () => {
  it("keeps the English wording of every contract reason code", () => {
    for (const code of MANUAL_REFRESH_REASON_CODES) {
      expect(manualRefreshReasonText(code, en)).toBe(MANUAL_REFRESH_REASON_GUIDANCE[code]);
    }
  });

  it("gives every contract reason code its own German sentence", () => {
    const german = new Set<string>();
    for (const code of MANUAL_REFRESH_REASON_CODES) {
      const text = manualRefreshReasonText(code, de);
      expect(text).not.toBe(MANUAL_REFRESH_REASON_GUIDANCE[code]);
      expect(text).not.toMatch(/[{}]/u);
      german.add(text);
    }
    expect(german).toHaveLength(MANUAL_REFRESH_REASON_CODES.length);
  });
});

it.each(["en", "de"] as const)(
  "uses plain language for the empty list and details in %s",
  (locale) => {
    const hint = translateLocalKnowledge(locale, "localKnowledge.overview.emptyBody");
    const help = translateLocalKnowledge(locale, "localKnowledge.detail.help.advanced");
    expect(hint).toContain("Knowledge Pod");
    expect(hint + help).not.toMatch(/governed|gesteuerte|embeddings|retrieval/iu);
  },
);

// FU-1218-12.6: a count of one reads "1 page", never "1 pages". Every sentence that puts a count in
// front of a plural noun has a singular sibling in both languages. The broad-folder question is
// asked only for many files.
describe("counted sentences have a singular form", () => {
  const counted =
    /\{(?:count|documentCount|total|chunks)\} (?:Knowledge )?(?:documents?|pods?|Pods?|passages?|sources?|chunks?|pages?)\b/u;
  // Never one: the running summary needs two Pods, the limit is a constant, and the manual pod's
  // line holds three counts in one abbreviated sentence.
  const neverOne = new Set([
    "localKnowledge.migration.summary.running",
    "localKnowledge.set.validation.tooMany",
    "localKnowledge.guidance.manualCounts",
    // The documents bar and count are shown from two documents on.
    "localKnowledge.pod.state.processingCount",
  ]);
  const keys = Object.entries(EN_LOCAL_KNOWLEDGE_MESSAGES)
    .filter(([key, text]) => counted.test(text) && !/\.(?:one|other|many)$/u.test(key))
    .map(([key]) => key)
    .filter((key) => !neverOne.has(key));

  it.each(keys)("%s", (key) => {
    expect(EN_LOCAL_KNOWLEDGE_MESSAGES).toHaveProperty([`${key}.one`]);
    expect(DE_LOCAL_KNOWLEDGE_MESSAGES).toHaveProperty([`${key}.one`]);
  });
});
