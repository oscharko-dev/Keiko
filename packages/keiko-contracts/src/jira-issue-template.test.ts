import { describe, expect, it } from "vitest";
import {
  compileJiraTemplatePattern,
  describeJiraTemplateParseErrors,
  editJiraTemplateForm,
  isJiraIssueTemplateDocument,
  isPortableJiraIssueTypeName,
  isPortableJiraTemplateText,
  jiraIssueTemplateLabel,
  jiraTemplatePatternIssue,
  mentionsJiraIssueTemplateMarker,
  normalizeJiraSectionHeading,
  parseJiraIssueTemplate,
  readJiraTemplateForm,
} from "./jira-issue-template.js";

function template(frontMatter: readonly string[], body = "# Story\n\n## Context\nWhy.\n"): string {
  return ["---", ...frontMatter, "---", body].join("\n");
}
const MINIMAL = ["keiko: jira-issue-template", "version: 1", "project: abc", "issueType: Story"];
const VALID = [...MINIMAL, "activateOn: [create]"];

it.each([
  ["intro\n\tMARKER", true],
  ["\n---\nproject: A\n---\n    MARKER", true],
  ["````\ncode\n```\nMARKER\n````", true],
  ["~~~\ncode\n```\nMARKER", true],
  ["```\ncode\n``` js\nMARKER", true],
  ["```x```\nMARKER", false],
  ["\t```\nMARKER", false],
] as const)("preserves Jira's misplaced marker policy for %j", (source, detected) => {
  expect(
    mentionsJiraIssueTemplateMarker(source.replace("MARKER", "keiko: jira-issue-template")),
  ).toBe(detected);
});

describe("guided Jira template metadata", () => {
  it("reads blank draft selections and preserves unrelated block rules and comments during edits", () => {
    const frontMatter = [
      ...VALID.slice(0, 2),
      'project: ""',
      'issueType: ""',
      "activateOn: [create]",
      "requiredFields:",
      "  - description",
      "  # Preserve this comment.",
      "  - summary",
      "requiredLabels: [approved]",
      "parentField: parent",
    ].join("\n");
    expect(readJiraTemplateForm(frontMatter)).toEqual({
      project: "",
      issueType: "",
      activateOn: ["create"],
      requiredFields: ["description", "summary"],
    });
    const edited = editJiraTemplateForm(frontMatter, {
      project: "ABC",
      issueType: 'Aufgabe "Fachlich"',
      requiredFields: ["customfield_10000"],
    });
    expect(edited).toContain("  # Preserve this comment.");
    expect(parseJiraIssueTemplate(template(edited.split("\n")))).toMatchObject({
      ok: true,
      template: {
        project: "ABC",
        issueType: 'Aufgabe "Fachlich"',
        requiredFields: ["customfield_10000"],
        labels: { required: ["approved"] },
        parent: { field: "parent" },
      },
    });
  });

  it("drops every binding line with a project or issue type edit, and keeps it for a rule edit", () => {
    const bound = [
      ...VALID,
      "requiredFields: [Team]",
      'issueTypeId: "10002"',
      'parentIssueTypeIds: ["10000"]',
      'requiredFieldIds: ["customfield_1"]',
      'parentFieldId: "customfield_2"',
      "transitionStatusIds:",
      '  - "3"',
      `jiraBinding: "${"a".repeat(32)}"`,
      "# Keep this comment.",
    ].join("\n");
    const bindingLine =
      /issueTypeId|parentIssueTypeIds|requiredFieldIds|parentFieldId|transitionStatusIds|jiraBinding/u;
    for (const patch of [{ project: "OTHER" }, { issueType: "Bug" }]) {
      const edited = editJiraTemplateForm(bound, patch);
      expect(edited).not.toMatch(bindingLine);
      expect(edited).not.toContain('  - "3"');
      expect(edited).toContain("requiredFields: [Team]");
      expect(edited).toContain("# Keep this comment.");
    }
    const rules = editJiraTemplateForm(bound, { requiredFields: ["Team", "Owner"] });
    expect(rules).toContain('issueTypeId: "10002"');
    expect(rules).toContain(`jiraBinding: "${"a".repeat(32)}"`);
  });

  it("realigns the bound ids with an edited rule list, so an untouched rule keeps its own id (u5a)", () => {
    const bound = [
      ...VALID,
      "requiredFields: [Team, Owner]",
      'issueTypeId: "10002"',
      'requiredFieldIds: ["customfield_1","customfield_2"]',
      "transitionStatusIds:",
      '  - "3"',
      `jiraBinding: "${"a".repeat(32)}"`,
    ].join("\n");
    const added = editJiraTemplateForm(bound, { requiredFields: ["Team", "Owner", "Risk"] });
    expect(added).toContain('requiredFieldIds: ["customfield_1","customfield_2","none"]');
    const removed = editJiraTemplateForm(bound, { requiredFields: ["Owner"] });
    expect(removed).toContain('requiredFieldIds: ["customfield_2"]');
    const reordered = editJiraTemplateForm(bound, { requiredFields: ["Owner", "Team"] });
    expect(reordered).toContain('requiredFieldIds: ["customfield_2","customfield_1"]');
    const emptied = editJiraTemplateForm(bound, { requiredFields: [] });
    expect(emptied).not.toContain("requiredFieldIds");
    expect(emptied).toContain('issueTypeId: "10002"');
  });

  it("keeps the binding when a patch sets the project or type to the value it already has", () => {
    const bound = [...VALID, 'issueTypeId: "10002"', `jiraBinding: "${"a".repeat(32)}"`].join("\n");
    const same = editJiraTemplateForm(bound, { project: "abc", issueType: "Story" });
    expect(same).toContain('issueTypeId: "10002"');
    expect(same).toContain(`jiraBinding: "${"a".repeat(32)}"`);
  });

  it("removes every repeated binding line when the project changes, not only the first (u5j)", () => {
    const doubled = [
      ...VALID,
      'issueTypeId: "10002"',
      'issueTypeId: "10003"',
      "requiredFieldIds:",
      '  - "a"',
      "requiredFieldIds:",
      '  - "b"',
    ].join("\n");
    const edited = editJiraTemplateForm(doubled, { project: "OTHER" });
    expect(edited).not.toContain("issueTypeId");
    expect(edited).not.toContain("requiredFieldIds");
    expect(edited).not.toMatch(/- "[ab]"/u);
    expect(edited.match(/^project:/gmu)).toHaveLength(1);
  });

  it("splits lines like the strict parser: a bare carriage return ends a line (u5T)", () => {
    const bare = VALID.join("\r");
    expect(readJiraTemplateForm(bare)).toMatchObject({ project: "abc", issueType: "Story" });
    const edited = editJiraTemplateForm(bare, { project: "XYZ" });
    expect(edited.match(/project:/gu)).toHaveLength(1);
    expect(readJiraTemplateForm(edited)?.project).toBe("XYZ");
    expect(edited).not.toContain("\n");
  });

  it("keeps the CRLF line endings of every metadata line, edited or not (u56)", () => {
    const crlf = [...VALID, "requiredFields: [Team]", "# Keep me.", "requiredLabels: [a]"].join(
      "\r\n",
    );
    const edited = editJiraTemplateForm(crlf, { requiredFields: ["Team", "Owner"] });
    expect(edited).not.toMatch(/(?<!\r)\n/u);
    expect(edited).toContain(
      'requiredFields: ["Team","Owner"]\r\n# Keep me.\r\nrequiredLabels: [a]',
    );
    const appended = editJiraTemplateForm(crlf, { activateOn: ["create", "edit"] });
    expect(appended).not.toMatch(/(?<!\r)\n/u);
  });

  it("appends new lines directly after a front matter that ends with a line ending", () => {
    for (const ending of ["\n", "\r\n"]) {
      const text = VALID.join(ending) + ending;
      const edited = editJiraTemplateForm(text, { requiredFields: ["Team"] });
      expect(edited).not.toContain(`${ending}${ending}`);
      expect(edited.startsWith(text)).toBe(true);
      expect(edited.endsWith(ending)).toBe(true);
      expect(edited).toContain(`requiredFields: ["Team"]`);
    }
  });

  it("leaves malformed or unrelated metadata to the source editor", () => {
    expect(readJiraTemplateForm("name: Example")).toBeUndefined();
    expect(readJiraTemplateForm([...VALID, 'project: ""'].join("\n"))).toBeUndefined();
    expect(readJiraTemplateForm([...VALID, "malformed"].join("\n"))).toBeUndefined();
  });
});

function failure(markdown: string): readonly { code: string; key?: string; line?: number }[] {
  const result = parseJiraIssueTemplate(markdown);
  if (result.ok) throw new Error("expected a parse failure");
  return result.errors;
}

describe("parseJiraIssueTemplate", () => {
  it("stores an explicit parent-type clause and leaves historical presence-only rules unchanged", () => {
    const parsed = parseJiraIssueTemplate(
      template([...VALID, "parentField: parent", "parentIssueTypes: [Task, 10002]"]),
    );
    expect(parsed.ok && parsed.template.parent).toEqual({
      field: "parent",
      issueTypes: ["Task", "10002"],
    });
    const legacy = parseJiraIssueTemplate(template([...VALID, "parentField: parent"]));
    expect(legacy.ok && legacy.template.parent).toEqual({ field: "parent" });
  });
  it.each([
    ["parentIssueTypes: [Task]"],
    ["parentLink: Blocks", "parentIssueTypes: [Task]"],
    ["parentField: parent", "parentIssueTypes: []"],
    ["parentField: parent", "parentIssueTypes: Task"],
    ["parentField: parent", 'parentIssueTypes: [" "]'],
    [
      "parentField: parent",
      `parentIssueTypes: [${Array.from({ length: 51 }, (_, index) => `Type${String(index)}`).join(", ")}]`,
    ],
  ])("refuses an unbound, empty, malformed or over-bound parent-type clause: %j", (...lines) => {
    expect(failure(template([...VALID, ...lines]))).toEqual(
      expect.arrayContaining([expect.objectContaining({ key: "parentIssueTypes" })]),
    );
  });
  it("parses a full template with every rule type", () => {
    const result = parseJiraIssueTemplate(
      template(
        [
          ...MINIMAL,
          "# a comment line",
          'activateOn: [create, edit, transition:In Progress, "transition:Ready for dev"]',
          "summaryMinLength: 10",
          "summaryMaxLength: 120",
          "summaryPattern: ^[A-Z].*",
          "requiredFields:",
          "  - Story Points",
          '  - "Epic Link"',
          "requiredLabels: [backend, reviewed]",
          "labelPattern: ^[a-z-]+$",
          "minLabels: 2",
          "parentField: Epic Link",
          "parentLink: is child of",
          "optionalSections: [Notes]",
        ],
        "# Story template\n\n## Context\ntext\n## Acceptance criteria\n- x\n## Notes\n",
      ),
    );
    expect(result).toEqual({
      ok: true,
      template: {
        project: "ABC",
        issueType: "Story",
        activations: [
          { kind: "create" },
          { kind: "edit" },
          { kind: "transition", target: "In Progress" },
          { kind: "transition", target: "Ready for dev" },
        ],
        summary: { minLength: 10, maxLength: 120, pattern: "^[A-Z].*" },
        requiredFields: ["Story Points", "Epic Link"],
        requiredSections: ["Context", "Acceptance criteria"],
        labels: {
          required: ["backend", "reviewed"],
          pattern: "^[a-z-]+$",
          minCount: 2,
        },
        parent: { field: "Epic Link", link: "is child of" },
      },
    });
  });

  it("derives sections from H2 headings and ignores fenced code and other levels", () => {
    const result = parseJiraIssueTemplate(
      template(VALID, "# Title\n### Deep\n## One\n```\n## Not a section\n```\n## ONE\n## Two ##\n"),
    );
    expect(result.ok && result.template.requiredSections).toEqual(["One", "Two"]);
  });

  it("accepts a template whose only rule is a description section", () => {
    expect(parseJiraIssueTemplate(template(VALID, "## Goal\n")).ok).toBe(true);
  });

  it("normalises Windows line endings", () => {
    expect(parseJiraIssueTemplate(template(VALID).replace(/\n/gu, "\r\n")).ok).toBe(true);
  });

  it("reports a document without front matter as not a template", () => {
    expect(failure("# Plain skill\n\ntext")).toEqual([{ code: "not-a-template" }]);
    expect(failure("---\nname: other\n---\nbody")).toEqual([{ code: "not-a-template" }]);
  });

  it("rejects an unterminated front matter", () => {
    expect(failure("---\nkeiko: jira-issue-template\nproject: ABC")).toEqual([
      { code: "front-matter-unterminated" },
    ]);
  });

  it("rejects unknown and duplicate keys", () => {
    const errors = failure(template([...VALID, "colour: red", "project: XYZ"]));
    expect(errors).toContainEqual({ code: "unknown-key", key: "colour", line: 7 });
    expect(errors).toContainEqual({ code: "duplicate-key", key: "project", line: 8 });
  });

  it("rejects malformed lines", () => {
    const errors = failure(
      template([...VALID, "just words", "summaryMinLength: 5", "- orphan item"]),
    );
    expect(errors.map((error) => error.code)).toEqual(["malformed-line", "malformed-line"]);
  });

  it("requires the identifying keys", () => {
    const errors = failure(template(["keiko: jira-issue-template"], "## Goal\n"));
    expect(
      errors.filter((error) => error.code === "missing-key").map((error) => error.key),
    ).toEqual(["version", "project", "issueType", "activateOn"]);
  });

  it.each([
    ["version: 2", "version"],
    ["project: 12", "project"],
    ["project: A-B", "project"],
    ["summaryMinLength: 0", "summaryMinLength"],
    ["summaryMinLength: 999", "summaryMinLength"],
    ["summaryMinLength: ten", "summaryMinLength"],
    ["minLabels: 51", "minLabels"],
    ["activateOn: [launch]", "activateOn"],
    ["activateOn: []", "activateOn"],
    ["activateOn: [transition:]", "activateOn"],
    ["requiredFields: Story Points", "requiredFields"],
    ["requiredFields: [a, b", "requiredFields"],
    ['requiredFields: ["a, b]', "requiredFields"],
    ["parentField:", "parentField"],
    ['issueType: "unterminated', "issueType"],
  ])("rejects an invalid value: %s", (line, key) => {
    const base = VALID.filter((entry) => !entry.startsWith(`${key}:`));
    const errors = failure(template([...base, line]));
    expect(errors.some((error) => error.key === key)).toBe(true);
  });

  it("rejects a minimum above the maximum", () => {
    const errors = failure(template([...VALID, "summaryMinLength: 20", "summaryMaxLength: 10"]));
    expect(errors).toContainEqual(expect.objectContaining({ key: "summaryMaxLength" }));
  });

  it("rejects an unsafe or invalid pattern", () => {
    expect(failure(template([...VALID, "summaryPattern: ^(a+)+$"]))).toContainEqual(
      expect.objectContaining({ code: "unsafe-pattern", key: "summaryPattern" }),
    );
    expect(failure(template([...VALID, `labelPattern: ${"a".repeat(201)}`]))).toContainEqual(
      expect.objectContaining({ code: "invalid-value", key: "labelPattern" }),
    );
  });

  it("bounds list sizes", () => {
    const items = Array.from({ length: 51 }, (_, index) => `f${String(index)}`).join(", ");
    expect(failure(template([...VALID, `requiredFields: [${items}]`]))).toContainEqual(
      expect.objectContaining({ code: "limit-exceeded", key: "requiredFields" }),
    );
    const sections = Array.from({ length: 51 }, (_, index) => `## S${String(index)}`).join("\n");
    expect(failure(template(VALID, sections))).toContainEqual({ code: "limit-exceeded" });
  });

  it("rejects a template that states no rule", () => {
    expect(failure(template(VALID, "# Only a title\n"))).toEqual([{ code: "no-rules" }]);
  });

  it("bounds the number of reported errors", () => {
    const lines = Array.from({ length: 60 }, (_, index) => `k${String(index)}: x`);
    expect(failure(template(lines)).length).toBeLessThanOrEqual(20);
  });

  it("describes errors with closed codes only", () => {
    expect(
      describeJiraTemplateParseErrors([
        { code: "unknown-key", key: "colour", line: 6 },
        { code: "no-rules" },
      ]),
    ).toBe("unknown-key (colour) at line 6; no-rules");
  });
});

describe("template identification", () => {
  it("detects the marker with or without quotes and while malformed", () => {
    expect(isJiraIssueTemplateDocument(template(VALID))).toBe(true);
    expect(isJiraIssueTemplateDocument(template(['keiko: "jira-issue-template"']))).toBe(true);
    expect(isJiraIssueTemplateDocument("---\nkeiko: jira-issue-template\nno end")).toBe(true);
  });

  it("does not detect it in ordinary skills or in the body", () => {
    expect(isJiraIssueTemplateDocument("# Skill\nkeiko: jira-issue-template")).toBe(false);
    expect(isJiraIssueTemplateDocument("---\nname: x\n---\nkeiko: jira-issue-template")).toBe(
      false,
    );
  });

  it("decides by one predicate whatever spacing or quoting surrounds the value", () => {
    for (const line of [
      "keiko:   jira-issue-template",
      "keiko : jira-issue-template",
      'keiko:\t"jira-issue-template"',
      "keiko: jira-issue-template   ",
    ]) {
      const document = template([line, ...MINIMAL.slice(1), "activateOn: [create]"]);
      expect(isJiraIssueTemplateDocument(document)).toBe(true);
      expect(parseJiraIssueTemplate(document).ok).toBe(true);
    }
  });

  it("finds a marker line that is not in a front matter, outside fenced code", () => {
    const orphan = `\n---\n${MINIMAL.join("\n")}\nactivateOn: [create]\n---\n# Body`;
    expect(isJiraIssueTemplateDocument(orphan)).toBe(false);
    expect(mentionsJiraIssueTemplateMarker(orphan)).toBe(true);
    expect(mentionsJiraIssueTemplateMarker(template(VALID))).toBe(true);
    expect(mentionsJiraIssueTemplateMarker("# Skill\nkeiko: jira-issue-template")).toBe(true);
    expect(mentionsJiraIssueTemplateMarker("# Skill\n```\nkeiko: jira-issue-template\n```\n")).toBe(
      false,
    );
    expect(mentionsJiraIssueTemplateMarker("# Skill\nUse the jira-issue-template marker.")).toBe(
      false,
    );
  });

  it("labels a template and normalises headings", () => {
    expect(jiraIssueTemplateLabel({ project: "ABC", issueType: "Bug" })).toBe("ABC/Bug");
    expect(normalizeJiraSectionHeading("  **Acceptance   Criteria**: ")).toBe(
      "acceptance criteria",
    );
    expect(normalizeJiraSectionHeading("Literal \\[42\\] and file\\_a")).toBe(
      normalizeJiraSectionHeading("Literal [42] and file_a"),
    );
  });
});

describe("the template pattern grammar", () => {
  it.each([
    "^[A-Z].*",
    "^[a-z-]+$",
    "(ab)+",
    "a{1,3}b",
    "a+?b",
    "^(?:foo|bar)$",
    String.raw`\d{3}-\w+`,
    "[a-z0-9_]+",
    String.raw`\[x\]`,
    "a|b",
    "{literal}",
  ])("accepts %s and a pattern it accepts always compiles", (pattern) => {
    expect(jiraTemplatePatternIssue(pattern)).toBeUndefined();
    expect(() => compileJiraTemplatePattern(pattern)).not.toThrow();
  });

  it.each([
    "",
    "*a",
    "a**",
    "^*",
    "|*",
    "a+?+",
    "(a+)+",
    "(a|b)*",
    "((a+)b)+",
    "(?=a)",
    "(?<name>a)",
    String.raw`(a)\1`,
    "[z-a]",
    "a{3,1}",
    "(",
    ")",
    "[abc",
    "a\\",
    "a".repeat(201),
  ])("refuses %j", (pattern) => {
    expect(jiraTemplatePatternIssue(pattern)).toBeDefined();
    expect(() => compileJiraTemplatePattern(pattern)).toThrow(TypeError);
  });

  it("matches the way the lead wrote it", () => {
    expect(compileJiraTemplatePattern("^[A-Z][a-z ]+$").test("Add login")).toBe(true);
    expect(compileJiraTemplatePattern("^[A-Z][a-z ]+$").test("add login")).toBe(false);
  });
});

// PRRT_kwDOSqilAM65BHdB / PRRT_kwDOSqilAM65BHeJ: what a pick writes must survive the strict reader and
// must not be taken for a native id on another Jira.
describe("portable template text", () => {
  it("refuses an issue type name another Jira would read as a native id", () => {
    expect(isPortableJiraIssueTypeName("Bug")).toBe(true);
    expect(isPortableJiraIssueTypeName("31")).toBe(false);
    expect(isPortableJiraIssueTypeName(" 31 ")).toBe(false);
    // Not a native id (leading zero, beyond int64): the matcher keeps it as a name.
    expect(isPortableJiraIssueTypeName("031")).toBe(true);
    expect(isPortableJiraIssueTypeName("9223372036854775808")).toBe(true);
  });

  it("admits only text the writer round-trips through the strict reader", () => {
    const tabbed = "Bug\tfix";
    expect(isPortableJiraIssueTypeName(tabbed)).toBe(false);
    expect(
      parseJiraIssueTemplate(
        template([...VALID.slice(0, 3), `issueType: ${tabbed}`, VALID[4] ?? ""]),
      ),
    ).toMatchObject({
      ok: false,
    });
    expect(isPortableJiraTemplateText("   ")).toBe(false);
    expect(isPortableJiraTemplateText("")).toBe(false);
    expect(isPortableJiraTemplateText("x".repeat(121))).toBe(false);
    expect(isPortableJiraTemplateText("Done")).toBe(true);
  });
});
