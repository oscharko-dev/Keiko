import { describe, expect, it } from "vitest";
import type { JiraFieldMetadata } from "@oscharko-dev/keiko-contracts/runtime/atlassian-connectors";
import {
  arrayOf,
  checkProperty,
  shrinkArray,
  type Random,
} from "../../../tests/support/property-testing.js";
import {
  compareJiraTraceSources,
  declaredJiraTraceSource,
  descriptionWithFooter,
  jiraTraceSource,
  matchesTracedDescription,
  traceCreateFields,
  traceEditArguments,
  type JiraTraceOutcome,
  type JiraTraceRequest,
} from "./jira-requirement-trace.js";
import type { JiraMutationRequest } from "./jira-managed-mutation-metadata.js";
import { parseJiraDraft } from "./jira-draft.js";

const START = "----\nKeiko traceability";
const END = "End of Keiko traceability";
const FOOTER = `${START}\nRequirement: LH-001 · Anmeldung\n${END}`;

function field(id: string, operations: readonly string[]): JiraFieldMetadata {
  return {
    id,
    name: id,
    required: false,
    hasDefaultValue: false,
    kind: "text",
    richText: false,
    operations: operations as JiraFieldMetadata["operations"],
  };
}

function trace(report?: (outcome: JiraTraceOutcome) => void): JiraTraceRequest {
  return {
    labels: [
      "keiko-requirement",
      "keiko-doc-aaaaaaaa",
      "keiko-req-LH-001",
      "keiko-rev-bbbbbbbbbbbb",
    ],
    footer: FOOTER,
    footerStart: START,
    footerEnd: END,
    replaceLabelPrefixes: ["keiko-rev-"],
    ...(report === undefined ? {} : { report }),
  };
}

describe("descriptionWithFooter", () => {
  it("appends the footer, and replaces an earlier footer in place", () => {
    expect(descriptionWithFooter("Ziel", trace())).toBe(`Ziel\n\n${FOOTER}`);
    expect(descriptionWithFooter(undefined, trace())).toBe(FOOTER);
    expect(descriptionWithFooter(`Ziel\n\n${START}\nRequirement: OLD\n${END}`, trace())).toBe(
      `Ziel\n\n${FOOTER}`,
    );
  });

  it("keeps the text on both sides of the earlier footer and is stable on a repeat", () => {
    const once = descriptionWithFooter(
      `Vorher\r\n\r\n${START}\nRequirement: OLD\n${END}\n\nNachher`,
      trace(),
    );

    expect(once).toBe(`Vorher\n\n${FOOTER}\n\nNachher`);
    expect(descriptionWithFooter(once, trace())).toBe(once);
  });

  it("does not treat a footer start without its end line as an owned block", () => {
    const text = `Ziel\n\n${START}\nvon Hand`;

    expect(descriptionWithFooter(text, trace())).toBe(`${text}\n\n${FOOTER}`);
  });

  it.each([
    `Human explanation ${START}\nKeep this paragraph\n${END}`,
    `${START} belongs to an example\nKeep this paragraph\n${END}`,
    `${START}\nKeep this paragraph\nHuman explanation ${END}`,
    `${START}\nKeep this paragraph\n${END} belongs to an example`,
  ])("preserves embedded start or end markers as human text", (text) => {
    const once = descriptionWithFooter(text, trace());
    expect(once).toBe(`${text}\n\n${FOOTER}`);
    expect(descriptionWithFooter(once, trace())).toBe(once);
  });

  it.each([
    `${START}\nFirst block\n${END}\nHuman middle\n${START}\nSecond block\n${END}`,
    `${START}\nOuter text\n${START}\nInner text\n${END}`,
    `${START}\nHuman text\n${END}\nHuman middle\n${END}`,
    `${END}\nHuman text\n${START}`,
  ])("preserves ambiguous multiple or reversed markers without repeated growth", (text) => {
    const once = descriptionWithFooter(text, trace());
    expect(once).toBe(`${text}\n\n${FOOTER}`);
    expect(descriptionWithFooter(once, trace())).toBe(once);
  });

  it("keeps embedded examples before and after a uniquely owned block", () => {
    const before = `Human example ${START}\nNot a marker`;
    const after = `Human example ${END}`;
    const text = `${before}\n\n${START}\nOld source\n${END}\n\n${after}`;
    expect(descriptionWithFooter(text, trace())).toBe(`${before}\n\n${FOOTER}\n\n${after}`);
  });
});

describe("matchesTracedDescription", () => {
  const traced = { footer: FOOTER, footerStart: START, footerEnd: END };

  it("accepts the submitted text whose identical trailing footer the writer did not repeat", () => {
    const submitted = `Example\n${START}\nliteral\n\n${FOOTER}\n`;
    const stored = descriptionWithFooter(submitted, traced);
    expect(stored).toBe(submitted.trimEnd());
    expect(matchesTracedDescription(stored, submitted)).toBe(true);
    expect(matchesTracedDescription(stored.replace("literal", "changed"), submitted)).toBe(false);
  });

  it("recognises every output of the writer, and no changed text (property)", async () => {
    const pieces = ["Text", "", " ", START, END, FOOTER, FOOTER.replace("001", "002"), "* one"];
    await checkProperty<string[]>({
      name: "jira traced description replay",
      generate: arrayOf((random: Random) => random.pick(pieces), 0, 7),
      shrink: (lines) => shrinkArray(lines),
      property: (lines) => {
        const submitted = lines.join("\n");
        const stored = descriptionWithFooter(submitted, traced);
        expect(matchesTracedDescription(stored, submitted)).toBe(true);
        expect(matchesTracedDescription(`Edited ${stored}`, submitted)).toBe(false);
      },
    });
  });
});

describe("compareJiraTraceSources", () => {
  const footer = (...references: readonly string[]): string =>
    `${START}\n${references.map((line) => `Requirement: x\n${line}`).join("\n\n")}\n${END}`;
  const labels = (...values: readonly string[]): readonly string[] => [
    "keiko-requirement",
    ...values,
  ];

  it("requires review when reindexing changes both document and derived ids", () => {
    const old = "DRV-ABCDEFGH";
    const fresh = "DRV-IJKLMNOP";
    const before = jiraTraceSource(footer(`Reference: a:${old}`), []);
    const after = jiraTraceSource(footer(`Reference: b:${fresh}`), []);
    expect(compareJiraTraceSources(before, after)).toBe("overlapping");
    expect(compareJiraTraceSources(after, before)).toBe("overlapping");
    const previous = jiraTraceSource(null, labels("keiko-doc-a", `keiko-req-${old}`));
    const current = jiraTraceSource(null, labels("keiko-doc-b", `keiko-req-${fresh}`));
    expect(compareJiraTraceSources(previous, current)).toBe("overlapping");
    expect(compareJiraTraceSources(before, current)).toBe("overlapping");
    const distinct = jiraTraceSource(footer(`Reference: a:${fresh}`), []);
    expect(compareJiraTraceSources(before, distinct)).toBe("different");
  });

  it("checks derived ids against their own document in a multi-document draft", () => {
    const old = "DRV-ABCDEFGH";
    const fresh = "DRV-IJKLMNOP";
    const before = jiraTraceSource(footer("Reference: a:R1", `Reference: b:${old}`), [
      "keiko-req-R1",
    ]);
    const after = jiraTraceSource(footer("Reference: a:R2", `Reference: c:${fresh}`), []);
    expect(compareJiraTraceSources(before, after)).toBe("overlapping");
  });

  it.each([
    ["the same reference", footer("Reference: a:R1"), footer("Reference: a:R1"), "same"],
    ["other documents", footer("Reference: a:R1"), footer("Reference: b:R1"), "different"],
    [
      "other criteria",
      footer("Reference: a:R1\nAcceptance criterion: R1/AC1"),
      footer("Reference: a:R1\nAcceptance criterion: R1/AC2"),
      "different",
    ],
    [
      "a shared part",
      footer("Reference: a:R1", "Reference: a:R2"),
      footer("Reference: a:R2"),
      "overlapping",
    ],
    [
      "a requirement and one criterion of it",
      footer("Reference: a:R1"),
      footer("Reference: a:R1\nAcceptance criterion: R1/AC1"),
      "overlapping",
    ],
    [
      "a requirement and one that only starts alike",
      footer("Reference: a:R1"),
      footer("Reference: a:R10\nAcceptance criterion: R10/AC1"),
      "different",
    ],
    [
      "one text in two documents",
      footer("Reference: a:R1\nRequirement digest: 0a"),
      footer("Reference: b:R1\nRequirement digest: 0a"),
      "overlapping",
    ],
    [
      "one criterion of a text in another document",
      footer("Reference: a:R1\nRequirement digest: 0a"),
      footer("Reference: b:R1\nAcceptance criterion: R1/AC1\nRequirement digest: 0a"),
      "overlapping",
    ],
    [
      "other criteria of one text",
      footer("Reference: a:R1\nAcceptance criterion: R1/AC1\nRequirement digest: 0a"),
      footer("Reference: a:R1\nAcceptance criterion: R1/AC2\nRequirement digest: 0a"),
      "different",
    ],
    [
      "a footer Jira stored with its own line ends",
      footer("Reference: a:R1").replaceAll("\n", "\r\n"),
      footer("Reference: a:R1"),
      "same",
    ],
    ["a footer without references", footer("Source: x"), footer("Reference: a:R1"), "unknown"],
  ])("reads %s from the footers", (_name, left, right, expected) => {
    expect(compareJiraTraceSources(jiraTraceSource(left, []), jiraTraceSource(right, []))).toBe(
      expected,
    );
  });

  it.each([
    [
      labels("keiko-doc-a", "keiko-req-R1"),
      labels("keiko-doc-a", "keiko-req-R1", "keiko-rev-1"),
      "same",
    ],
    [labels("keiko-doc-a", "keiko-req-R1"), labels("keiko-doc-b", "keiko-req-R1"), "different"],
    [labels("keiko-doc-a", "keiko-req-R1"), labels("keiko-doc-a", "keiko-req-R2"), "different"],
    [
      labels("keiko-doc-a", "keiko-req-R1", "keiko-rev-1"),
      labels("keiko-doc-b", "keiko-req-R1", "keiko-rev-1"),
      "overlapping",
    ],
    [
      labels("keiko-doc-a", "keiko-req-R1"),
      labels("keiko-doc-a", "keiko-req-R1", "keiko-req-R2"),
      "overlapping",
    ],
    [
      labels("keiko-doc-a", "keiko-req-R1", "keiko-ac-R1-AC1"),
      labels("keiko-doc-a", "keiko-req-R1", "keiko-ac-R1-AC2"),
      "different",
    ],
    [
      labels("keiko-doc-a", "keiko-req-R1"),
      labels("keiko-doc-a", "keiko-req-R1", "keiko-ac-R1-AC1"),
      "overlapping",
    ],
    // A shared requirement stays shared, whatever criteria the others name.
    [
      labels("keiko-req-R1", "keiko-req-R2", "keiko-ac-R1-AC1"),
      labels("keiko-req-R3", "keiko-req-R2", "keiko-ac-R3-AC1"),
      "overlapping",
    ],
    [
      labels("keiko-req-R1", "keiko-req-R2", "keiko-ac-R1-AC1"),
      labels("keiko-req-R1", "keiko-req-R2", "keiko-ac-R1-AC2"),
      "overlapping",
    ],
    [
      labels("keiko-req-R1", "keiko-req-R2", "keiko-ac-R1-AC1"),
      labels("keiko-req-R1", "keiko-req-R2", "keiko-ac-R2-AC1"),
      "overlapping",
    ],
    [
      labels("keiko-req-R1", "keiko-req-R2", "keiko-ac-R1-AC1"),
      labels("keiko-req-R1", "keiko-req-R2", "keiko-ac-R1-AC1"),
      "same",
    ],
    [
      labels("keiko-req-R1", "keiko-ac-LOST-AC1"),
      labels("keiko-req-R1", "keiko-ac-LOST-AC2"),
      "overlapping",
    ],
    [labels(), labels("keiko-doc-a", "keiko-req-R1"), "unknown"],
    ["malformed", labels("keiko-doc-a", "keiko-req-R1"), "unknown"],
  ])("falls back to labels %j against %j", (left, right, expected) => {
    expect(compareJiraTraceSources(jiraTraceSource(null, left), jiraTraceSource("x", right))).toBe(
      expected,
    );
  });
});

describe("labels against footers", () => {
  type Named = readonly [requirement: string, criterion: number];
  const reference = ([id, ac]: Named): string => (ac === 0 ? id : `${id}/AC${String(ac)}`);
  const footerOf = (named: readonly Named[]): string => {
    const groups = named.map(([id, ac]) =>
      ac === 0
        ? `Reference: a:${id}`
        : `Reference: a:${id}\nAcceptance criterion: ${reference([id, ac])}`,
    );
    return `${START}\n${groups.join("\n\n")}\n${END}`;
  };
  const labelsOf = (named: readonly Named[]): readonly string[] =>
    named.flatMap(([id, ac]) => {
      const both = ac === 0 && named.some(([other, part]) => other === id && part > 0);
      const labels = [`keiko-req-${id}`];
      if (both) labels.push(`keiko-ac-${id.replace("/", "-")}-all`);
      if (ac > 0) labels.push(`keiko-ac-${reference([id, ac]).replace("/", "-")}`);
      return labels;
    });

  it("distinguishes a mixed trace from a legacy criterion-only trace", () => {
    const mixed = jiraTraceSource(null, ["keiko-req-R1", "keiko-ac-R1-all", "keiko-ac-R1-AC1"]);
    const legacy = jiraTraceSource(null, ["keiko-req-R1", "keiko-ac-R1-AC1"]);
    expect(compareJiraTraceSources(mixed, legacy)).toBe("overlapping");
    expect(compareJiraTraceSources(mixed, declaredJiraTraceSource(["R1/AC1", "R1"]))).toBe("same");
  });

  it("retains a whole reference in a legacy mixed footer when the other issue has labels alone", () => {
    const pair = [
      ["R1", 0],
      ["R1", 1],
    ] as const;
    const legacy = labelsOf([["R1", 1]]);
    const issue = jiraTraceSource(footerOf(pair), legacy);
    const criterion = jiraTraceSource(undefined, legacy);
    const mixed = jiraTraceSource(undefined, labelsOf(pair));
    expect(compareJiraTraceSources(issue, criterion)).toBe("overlapping");
    expect(compareJiraTraceSources(criterion, issue)).toBe("overlapping");
    expect(compareJiraTraceSources(issue, mixed)).toBe("same");
    expect(compareJiraTraceSources(mixed, issue)).toBe("same");
  });

  it("say the same about two items (property)", async () => {
    const named = arrayOf(
      (random: Random): Named => [
        random.pick(["R1", "R10", "R-1", "R_1"]),
        random.pick([0, 0, 1, 2, 10, 12, 123]),
      ],
      1,
      3,
    );
    const outcomes = new Set<string>();
    await checkProperty<readonly [Named[], Named[]]>({
      name: "jira labels compare as footers",
      generate: (random) => [named(random), named(random)],
      property: ([left, right]) => {
        const byFooter = compareJiraTraceSources(
          jiraTraceSource(footerOf(left), []),
          jiraTraceSource(footerOf(right), []),
        );
        outcomes.add(byFooter);
        expect(
          compareJiraTraceSources(
            declaredJiraTraceSource(left.map(reference)),
            jiraTraceSource(footerOf(right), []),
          ),
        ).toBe(byFooter);
        expect(
          compareJiraTraceSources(
            jiraTraceSource(null, labelsOf(left)),
            jiraTraceSource(null, labelsOf(right)),
          ),
        ).toBe(byFooter);
      },
    });
    expect([...outcomes].sort()).toEqual(["different", "overlapping", "same"]);
  });
});

describe("the source an item names before it is resolved", () => {
  const issue = jiraTraceSource(
    `${START}\nReference: 0123abcd:R/1\nAcceptance criterion: R/1/AC2\n${END}`,
    [],
  );

  it.each([7, 8, 9, 15, 16, 24, 31, 32, 33, 40])("reads a %i-digit document prefix", (width) => {
    const prefix = "a".repeat(width);
    const source = declaredJiraTraceSource([`${prefix}:R1/AC2`]);
    const scoped = [8, 16, 24, 32].includes(width);
    expect([...source.documents]).toEqual(scoped ? [`keiko-doc-${prefix}`] : []);
    expect([...source.requirements]).toEqual([scoped ? "keiko-req-R1" : `keiko-req-${prefix}:R1`]);
  });

  it.each([
    [["R/1/AC2"], "same"],
    [["0123abcd:R/1/AC2"], "same"],
    [["R/1"], "overlapping"],
    [["R/1/AC3"], "different"],
    [["feedbeef:R/1/AC2"], "different"],
    // One id without its document leaves the document unknown.
    [["feedbeef:R/1/AC2", "R2"], "overlapping"],
    [["R/1/AC2", "R2"], "overlapping"],
    [["R2"], "different"],
    [[], "unknown"],
  ])("%j", (ids, expected) => {
    expect(compareJiraTraceSources(declaredJiraTraceSource(ids), issue)).toBe(expected);
  });
});

describe("traceCreateFields (#4179 review, defect 9)", () => {
  it("applies the labels and footer the create screen offers and reports it", () => {
    const outcomes: JiraTraceOutcome[] = [];

    const fields = traceCreateFields(
      { summary: "s", description: "Ziel", labels: ["x"] },
      [field("labels", ["set"]), field("description", ["set"])],
      trace((outcome) => outcomes.push(outcome)),
    );

    expect(fields.labels).toEqual(["x", ...trace().labels]);
    expect(fields.description).toBe(`Ziel\n\n${FOOTER}`);
    expect(outcomes).toEqual([{ labelsApplied: true, footerApplied: true, droppedLabels: [] }]);
  });

  it("names the dropped labels instead of counting them as traced", () => {
    const outcomes: JiraTraceOutcome[] = [];

    const fields = traceCreateFields(
      { summary: "s" },
      [field("description", ["set"])],
      trace((outcome) => outcomes.push(outcome)),
    );

    expect(fields).not.toHaveProperty("labels");
    expect(outcomes).toEqual([
      { labelsApplied: false, footerApplied: true, droppedLabels: trace().labels },
    ]);
  });

  it("reports a skipped footer when the screen has no description or it is not plain text", () => {
    const outcomes: JiraTraceOutcome[] = [];
    const report = (outcome: JiraTraceOutcome): void => {
      outcomes.push(outcome);
    };

    traceCreateFields({ summary: "s" }, [field("labels", ["set"])], trace(report));
    const kept = traceCreateFields(
      { summary: "s", description: { type: "doc" } },
      [field("labels", ["set"]), field("description", ["set"])],
      trace(report),
    );

    expect(outcomes.map((outcome) => outcome.footerApplied)).toEqual([false, false]);
    expect(kept.description).toEqual({ type: "doc" });
  });

  it("changes nothing on a repeated run", () => {
    const metadata = [field("labels", ["set"]), field("description", ["set"])];
    const once = traceCreateFields({ summary: "s", description: "Ziel" }, metadata, trace());

    expect(traceCreateFields(once, metadata, trace())).toEqual(once);
  });
});

describe("traceEditArguments", () => {
  function request(labels: readonly string[], description: unknown): JiraMutationRequest {
    return (() =>
      Promise.resolve({
        ok: true,
        status: 200,
        body: { key: "SYN-1", id: "10001", fields: { labels, description } },
      })) as unknown as JiraMutationRequest;
  }
  const METADATA = [field("labels", ["add", "remove"]), field("description", ["set"])];

  it("replaces the outdated revision label and rewrites the footer in place", async () => {
    const outcomes: JiraTraceOutcome[] = [];
    const prior = ["keiko-requirement", "keiko-req-LH-001", "keiko-rev-oldoldoldold", "mine"];

    const traced = await traceEditArguments(
      request(prior, `Ziel\n\n${START}\nRequirement: OLD\n${END}`),
      "SYN-1",
      { issueKey: "SYN-1", fields: { summary: "neu" } },
      METADATA,
      trace((outcome) => outcomes.push(outcome)),
    );

    if (!traced.ok) throw new Error("expected traced arguments");
    expect(traced.args.updates).toEqual([
      { fieldId: "labels", operation: "remove", value: "keiko-rev-oldoldoldold" },
      { fieldId: "labels", operation: "add", value: "keiko-doc-aaaaaaaa" },
      { fieldId: "labels", operation: "add", value: "keiko-rev-bbbbbbbbbbbb" },
    ]);
    expect(traced.args.fields).toEqual({ summary: "neu", description: `Ziel\n\n${FOOTER}` });
    expect(outcomes).toEqual([{ labelsApplied: true, footerApplied: true, droppedLabels: [] }]);
  });

  it("reports labels the edit screen cannot take", async () => {
    const outcomes: JiraTraceOutcome[] = [];

    const traced = await traceEditArguments(
      request([], null),
      "SYN-1",
      { issueKey: "SYN-1", fields: { summary: "neu" } },
      [field("description", ["set"])],
      trace((outcome) => outcomes.push(outcome)),
    );

    expect(traced.ok && traced.args.updates).toBeUndefined();
    expect(outcomes[0]).toMatchObject({ labelsApplied: false, droppedLabels: trace().labels });
  });

  it("surfaces a failed read of the issue instead of editing blind", async () => {
    const failing = (() =>
      Promise.resolve({ ok: false, reason: "not-found" })) as unknown as JiraMutationRequest;

    const traced = await traceEditArguments(
      failing,
      "SYN-1",
      { issueKey: "SYN-1" },
      METADATA,
      trace(),
    );

    expect(traced).toMatchObject({ ok: false, attempt: { ok: false } });
  });
});

describe("draft items name their requirements explicitly", () => {
  const item = (extra: Record<string, unknown>): Record<string, unknown> => ({
    ref: "epic",
    projectId: "10000",
    issueTypeId: "10001",
    fields: { summary: "[LH-001] Anmeldung" },
    ...extra,
  });

  it("accepts a bounded list of reference strings", () => {
    const parsed = parseJiraDraft({
      items: [item({ requirementIds: ["a1b2c3d4:LH-001", "LH-002/AC1"] })],
    });

    expect(parsed?.items[0]?.requirementIds).toEqual(["a1b2c3d4:LH-001", "LH-002/AC1"]);
  });

  it.each([
    ["an empty list", []],
    ["a non-string", [1]],
    ["a hostile string", ["LH-001; DROP"]],
    ["too many", Array.from({ length: 9 }, () => "LH-001")],
    ["a non-array", "LH-001"],
  ])("refuses %s", (_name, requirementIds) => {
    expect(parseJiraDraft({ items: [item({ requirementIds })] })).toBeUndefined();
  });
});
