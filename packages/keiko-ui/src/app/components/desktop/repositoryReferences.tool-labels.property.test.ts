import { describe, expect, it } from "vitest";
import {
  assertFrequencyFloor,
  checkProperty,
  LINEAR_RATIO_MAX,
  measureScaling,
  propertySettings,
  scalingRatio,
} from "../../../../../../tests/support/property-testing";
import { sanitizeRepositoryEvidenceText } from "./repositoryReferences";

// Prose an answer about a Git result is made of, references and a numeric citation included.
const WORDS = [
  "Staged",
  "notes.md",
  "on",
  "main",
  "is",
  "up",
  "to",
  "date",
  "Grüße",
  "会議",
  "[1]",
];
// A tool label as a local model wrote it in the #4615 lab: a connected-folder tool name, either
// spelling, optionally with a detail, in single or double brackets.
const TOOLS = ["git_write", "git_read", "git-read", "git-write-tool", "folder_files"];
const DETAILS = ["", ":stage", ":history", ":git.unstage", ":1"];

interface LabelCase {
  readonly words: readonly string[];
  readonly labels: readonly string[];
}

function* shrinkLabelCase(value: LabelCase): Iterable<LabelCase> {
  for (let index = 0; index < value.words.length; index += 1) {
    if (value.words.length > 1)
      yield {
        words: value.words.filter((_, at) => at !== index),
        labels: value.labels.filter((_, at) => at !== index),
      };
    if (value.labels[index] !== "")
      yield { ...value, labels: value.labels.map((label, at) => (at === index ? "" : label)) };
  }
}

function withLabels({ words, labels }: LabelCase): string {
  return `${words.map((word, index) => `${word} ${labels[index] ?? ""}`).join(" ")}.`;
}

describe("tool labels in an answer", () => {
  it("read as if the model had never written them", async () => {
    const name = "a tool label never changes the evidence text around it";
    const settings = propertySettings({ name });
    let checked = 0;
    let labelled = 0;
    await checkProperty<LabelCase>({
      name,
      generate: (random) => {
        const count = random.integer(1, 8);
        const words = Array.from({ length: count }, () => random.pick(WORDS));
        const labels = words.map(() => {
          if (!random.chance(0.4)) return "";
          const label = `${random.pick(TOOLS)}${random.pick(DETAILS)}`;
          return random.chance(0.5) ? `[${label}]` : `[[${label}]]`;
        });
        return { words, labels };
      },
      shrink: shrinkLabelCase,
      property: (value) => {
        const shown = sanitizeRepositoryEvidenceText(withLabels(value));
        const plain = sanitizeRepositoryEvidenceText(`${value.words.join(" ")}.`);
        expect(shown).toBe(plain);
        checked += 1;
        if (value.labels.some((label) => label !== "")) labelled += 1;
      },
    });
    expect(checked).toBe(settings.runs);
    // Vacuity, validated at the default 200 runs: most answers carry at least one label.
    const floor = { runs: settings.runs, validatedRuns: 200, share: 1 / 2 };
    assertFrequencyFloor({ ...floor, what: "answers with a tool label", count: labelled });
  });

  it("removes labels in time linear in the answer", () => {
    const scaling = measureScaling({
      size: 512,
      maximumSize: 8192,
      build: (size) => "Staged notes.md [git_write:stage] [[git-read:summary]] [[git_".repeat(size),
      run: (source) => sanitizeRepositoryEvidenceText(source),
    });
    expect(scaling.measurable).toBe(true);
    expect(scalingRatio(scaling)).toBeLessThan(LINEAR_RATIO_MAX);
  });
});
