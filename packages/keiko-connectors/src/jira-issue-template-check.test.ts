import { describe, expect, it } from "vitest";
import {
  JIRA_RESULT_GUIDANCE_MAX_CHARS,
  parseJiraIssueTemplate,
  type JiraIssueTemplate,
} from "@oscharko-dev/keiko-contracts/runtime/atlassian-connectors";
import {
  checkJiraIssueTemplate,
  checkJiraIssueTemplates,
  evaluateJiraTemplateChange,
  jiraTemplateValuePresent,
  jiraTransitionsFullyChecked,
  jiraNoGoverningTemplateGuidance,
  jiraTemplateGuidanceVariants,
  jiraTemplateValueText,
  jiraTemplateViolationGuidance,
  matchingJiraIssueTemplates,
  resolveJiraTemplateFieldIds,
  validateJiraIssueTemplateAgainstInstance,
  type JiraFieldCatalogEntry,
  type JiraTemplateSubject,
} from "./jira-issue-template-check.js";
import { deriveJiraTemplateSections } from "./jira-issue-template-instance.js";

// #4354: a model that passes the refusal text through must pass words a bank clerk can read, not
// `parent-type-mismatch` and `parent: Task`. The structured rule id stays for the card and the log;
// the guidance and the subject carry the allowed and the actual parent type in plain words.
describe("the plain words of a parent refusal (#4354)", () => {
  const withParent = parsed(["parentField: Epic Link", "parentIssueTypes: [Epic]"], "# Story");
  const catalog: readonly JiraFieldCatalogEntry[] = [
    { id: "customfield_10014", name: "Epic Link" },
  ];
  const subject: JiraTemplateSubject = {
    operation: "create",
    projectKey: "ABC",
    issueType: { name: "Story" },
    fields: { customfield_10014: "ABC-5" },
    parentIssueTypes: { customfield_10014: { id: "1", name: "Task" } },
  };

  it("names the allowed and the actual parent type in the violation subject", () => {
    const violations = checkJiraIssueTemplate(withParent, subject, catalog);
    expect(violations).toEqual([
      expect.objectContaining({
        ruleId: "parent-type-mismatch",
        subject: "Epic Link: Epic (found: Task)",
      }),
    ]);
  });

  it("tells the model to explain in plain words, never to quote the rule id or a field id", () => {
    const guidance = jiraTemplateViolationGuidance([
      {
        ruleId: "parent-type-mismatch",
        subject: "Epic Link: Epic (found: Task)",
        template: "ABC/Story",
      },
    ]);
    expect(guidance).toContain("parent");
    expect(guidance).toContain("allowed");
    expect(guidance).toContain("actually");
    expect(guidance).toMatch(/never quote the rule id/iu);
    // The bare rule id is not the explanation the guidance offers.
    expect(guidance?.replaceAll("parent-type-mismatch", "")).toContain("plain words");
  });

  it("says the same for a missing parent: which parent the issue needs, in words", () => {
    const guidance = jiraTemplateViolationGuidance([
      { ruleId: "parent-missing", subject: "Epic Link", template: "ABC/Story" },
    ]);
    expect(guidance).toMatch(/needs a parent/iu);
    expect(guidance).toMatch(/never quote the rule id/iu);
  });
});

describe("the hint when no template governs a write (#4354)", () => {
  it("is fixed words that never carry remote text, and takes one observed sentence", () => {
    const plain = jiraNoGoverningTemplateGuidance({ ruleId: "template-missing" });
    expect(plain).toContain("Nothing was changed");
    expect(plain).toContain("propose templates from an existing project");
    const further = jiraNoGoverningTemplateGuidance(
      { ruleId: "template-missing" },
      "Stored templates exist, but they name another project.",
    );
    expect(further).toContain("Stored templates exist, but they name another project.");
    expect(further.startsWith(plain.slice(0, 60))).toBe(true);
    expect(jiraNoGoverningTemplateGuidance({ ruleId: "template-not-activated" })).toContain(
      "only for entering a status",
    );
  });
});

describe("formal admission guidance", () => {
  it("says that several templates govern a type when a violation carries a place, and only then", () => {
    const several = jiraTemplateViolationGuidance([
      { ruleId: "label-missing", subject: "x", template: "SYN/Task #2" },
    ]);
    expect(several).toContain("several templates govern this type");
    expect(
      jiraTemplateViolationGuidance([
        { ruleId: "label-missing", subject: "x", template: "SYN/Task" },
      ]),
    ).not.toContain("several templates");
  });
  it("tells the person, for an unresolved binding, which template and both ways out, within the guidance bound", () => {
    const guidance = jiraTemplateViolationGuidance([
      { ruleId: "template-binding-unresolved", subject: "SYN/Task", template: "SYN/Task" },
    ]);
    expect(guidance).toContain("an issue type or a status");
    expect(guidance).toContain(
      "write the issue type or status in the template as this Jira shows it",
    );
    expect(guidance).toContain("Check against Jira");
    expect(guidance?.length).toBeLessThanOrEqual(JIRA_RESULT_GUIDANCE_MAX_CHARS);
    expect(jiraTemplateGuidanceVariants()).toContain(guidance);
  });
  it("asks for complete evidence rather than alleging a rule violation when native data is unreadable", () => {
    const guidance = jiraTemplateViolationGuidance([
      { ruleId: "template-unreadable", subject: "labels", template: "SYN/Task" },
    ]);
    expect(guidance).toContain("Refresh the named native fields");
    expect(guidance).toContain("Missing evidence does not establish a rule violation");
    expect(guidance).not.toContain("this breaks the issue template");
  });
  it("keeps correctable known violations on the existing payload correction path", () => {
    expect(
      jiraTemplateViolationGuidance([
        { ruleId: "field-missing", subject: "Story Points", template: "SYN/Task" },
      ]),
    ).toContain("Correct what violations name");
  });
  it("tells the model to write a missing section itself instead of asking the user for its text", () => {
    const section = jiraTemplateViolationGuidance([
      { ruleId: "section-missing", subject: "Testhinweise", template: "SYN/Sub-task" },
    ]);
    expect(section).toContain("Write the section text yourself");
    expect(section).toContain("ask the user only for a fact neither provides");
    expect(
      jiraTemplateViolationGuidance([
        { ruleId: "field-missing", subject: "Story Points", template: "SYN/Task" },
      ]),
    ).not.toContain("Write the section text yourself");
  });
});

describe("sections sampled from native Jira descriptions", () => {
  it("does not invent Markdown headings from native lists, underlines or fence text", () => {
    const native = "# First item\nParagraph\n---\n```\nh2. Goal\nBody\n```";
    expect(deriveJiraTemplateSections([native, native])).toEqual(["Goal"]);
  });
});

const CATALOG: readonly JiraFieldCatalogEntry[] = [
  { id: "summary", name: "Summary" },
  { id: "description", name: "Description" },
  { id: "labels", name: "Labels" },
  { id: "customfield_10016", name: "Story Points" },
  { id: "customfield_10014", name: "Epic Link" },
  { id: "customfield_20001", name: "Team" },
  { id: "customfield_20002", name: "Team" },
];

function parsed(rules: readonly string[], body: string): JiraIssueTemplate {
  const result = parseJiraIssueTemplate(
    [
      "---",
      "keiko: jira-issue-template",
      "version: 1",
      "project: ABC",
      "issueType: Story",
      "activateOn: [create, edit, transition:Ready]",
      ...rules,
      "---",
      body,
    ].join("\n"),
  );
  if (!result.ok) throw new Error("fixture template must parse");
  return result.template;
}

function subject(
  fields: Record<string, unknown>,
  overrides: Partial<JiraTemplateSubject> = {},
): JiraTemplateSubject {
  return {
    operation: "create",
    projectKey: "ABC",
    issueType: { id: "10001", name: "Story" },
    fields,
    ...overrides,
  };
}

function ids(template: JiraIssueTemplate, value: JiraTemplateSubject): string[] {
  return checkJiraIssueTemplate(template, value, CATALOG).map(
    (violation) => `${violation.ruleId}:${violation.subject}`,
  );
}

describe("summary rules", () => {
  const template = parsed(
    ["summaryMinLength: 8", "summaryMaxLength: 20", "summaryPattern: ^[A-Z]"],
    "# T",
  );

  it("accepts a conforming summary", () => {
    expect(ids(template, subject({ summary: "Add login flow" }))).toEqual([]);
  });

  it("reports length and pattern violations with closed ids", () => {
    expect(ids(template, subject({ summary: "fix" }))).toEqual([
      "summary-too-short:at least 8 characters",
      "summary-pattern:^[A-Z]",
    ]);
    expect(ids(template, subject({ summary: `A${"x".repeat(30)}` }))).toEqual([
      "summary-too-long:at most 20 characters",
    ]);
  });

  it("treats a missing summary as empty", () => {
    expect(ids(template, subject({}))).toContain("summary-too-short:at least 8 characters");
  });

  it("throws, rather than guessing, on a hand-built unsafe pattern", () => {
    const broken: JiraIssueTemplate = {
      ...template,
      summary: { pattern: "(a+)+$" },
    };
    expect(() => ids(broken, subject({ summary: "aaaa" }))).toThrow("pattern structure");
  });
});

describe("description sections", () => {
  const template = parsed([], "# T\n## Context\n## Acceptance criteria\n");

  it("accepts native wiki headings with content, in any level", () => {
    const description = "h2. Context\nWhy it matters\n\nh3. Acceptance Criteria:\n* works\n";
    expect(ids(template, subject({ description }))).toEqual([]);
  });

  it("checks explicit Markdown using the same canonical text as the write and preview", () => {
    const description = {
      format: "markdown",
      text: "## Context\nWhy\n\nAcceptance criteria\n---\n* works",
    };
    const before = JSON.stringify(description);
    expect(ids(template, subject({ description }))).toEqual([]);
    expect(JSON.stringify(description)).toBe(before);
    const required = parsed(["requiredFields: [Description]"], "# T");
    expect(ids(required, subject({ description: { format: "markdown", text: "  " } }))).toEqual([
      "field-missing:Description",
    ]);
  });

  it("reports a missing section and an empty or placeholder section", () => {
    expect(ids(template, subject({ description: "h2. Context\nWhy" }))).toEqual([
      "section-missing:Acceptance criteria",
    ]);
    expect(
      ids(template, subject({ description: "h2. Context\nTBD\nh2. Acceptance criteria\n\n  \n" })),
    ).toEqual(["section-empty:Context", "section-empty:Acceptance criteria"]);
  });

  it("counts every placeholder the empty-section hint names as no content (#4357 AC3)", () => {
    for (const placeholder of ["TBD", "TODO", "...", "-", "<text>"])
      expect(
        ids(
          template,
          subject({ description: `h2. Context\n${placeholder}\nh2. Acceptance criteria\nOK` }),
        ),
      ).toEqual(["section-empty:Context"]);
  });

  it("does not take a heading from inside another section's text", () => {
    expect(
      ids(template, subject({ description: "Context and Acceptance criteria prose" })),
    ).toEqual(["section-missing:Context", "section-missing:Acceptance criteria"]);
  });

  it("reads an absent description as no sections", () => {
    expect(ids(template, subject({}))).toHaveLength(2);
  });

  it("judges native backticks as text and excludes native wiki code blocks", () => {
    const fenced = "h2. Context\nWhy\n```\nh2. Acceptance criteria\nfake\n```\n";
    // ADR-0128's native-wire section contract: backticks are not Jira wiki code macros.
    expect(ids(template, subject({ description: fenced }))).toEqual([]);
    const wiki = "h2. Context\nWhy\n{code}\nh2. Acceptance criteria\nfake\n{code}\n";
    expect(ids(template, subject({ description: wiki }))).toEqual([
      "section-missing:Acceptance criteria",
    ]);
  });

  it("counts subsections as part of the section that holds them", () => {
    const description =
      "h2. Context\nh3. Background\nWhy\nh3. Impact\nWho\nh2. Acceptance criteria\n* ok";
    expect(ids(template, subject({ description }))).toEqual([]);
  });

  it("still ends a section at the next heading of the same level", () => {
    const description = "h2. Context\nh2. Acceptance criteria\n* ok";
    expect(ids(template, subject({ description }))).toEqual(["section-empty:Context"]);
  });

  it("reads explicitly tagged setext Markdown with the template's required section", () => {
    const setext = parsed(
      [],
      "Context\n=======\nIgnored H1\n\nAcceptance criteria\n-------------------\n",
    );
    expect(setext.requiredSections).toEqual(["Acceptance criteria"]);
    const description = {
      format: "markdown",
      text: "Acceptance criteria\n-------------------\n* ok\n",
    };
    expect(ids(setext, subject({ description }))).toEqual([]);
    expect(
      ids(
        setext,
        subject({ description: { format: "markdown", text: "Acceptance criteria\n---\n" } }),
      ),
    ).toEqual(["section-empty:Acceptance criteria"]);
  });

  it("reads an adversarial 100k character description in bounded time", () => {
    const description = `# a${" ".repeat(100_000)}b\n## Context\nWhy`;
    const started = performance.now();
    ids(template, subject({ description }));
    expect(performance.now() - started).toBeLessThan(500);
  });
});

describe("pattern rules cannot be made slow", () => {
  it("evaluates a catastrophic pattern on a maximum-length summary in milliseconds", () => {
    const hostile = parsed(["summaryPattern: ^.*.*.*.*!"], "# T");
    const started = performance.now();
    expect(ids(hostile, subject({ summary: "a".repeat(255) }))).toEqual([
      "summary-pattern:^.*.*.*.*!",
    ]);
    expect(performance.now() - started).toBeLessThan(500);
  });
});

describe("required fields and the parent relation", () => {
  const template = parsed(
    ["requiredFields: [Story Points, Unknown thing, Team]", "parentField: Epic Link"],
    "# T",
  );

  it("resolves names and ids against the catalog", () => {
    expect(resolveJiraTemplateFieldIds("Story Points", CATALOG)).toEqual(["customfield_10016"]);
    expect(resolveJiraTemplateFieldIds("customfield_10016", CATALOG)).toEqual([
      "customfield_10016",
    ]);
    expect(resolveJiraTemplateFieldIds("story points", CATALOG)).toEqual(["customfield_10016"]);
    expect(resolveJiraTemplateFieldIds("Nope", CATALOG)).toEqual([]);
  });

  it("reports missing, unavailable and parent violations", () => {
    expect(ids(template, subject({ customfield_20002: { value: "Core" } }))).toEqual([
      "field-missing:Story Points",
      "field-unavailable:Unknown thing",
      "parent-missing:Epic Link",
    ]);
  });

  it("accepts values of every wire shape and a duplicate field name satisfied by either id", () => {
    expect(
      ids(
        template,
        subject({
          customfield_10016: 0,
          customfield_20001: [{ name: "core" }],
          customfield_10014: "ABC-1",
        }),
      ),
    ).toEqual(["field-unavailable:Unknown thing"]);
  });

  it("treats blank, null and empty values as missing", () => {
    const blank = subject({
      customfield_10016: null,
      customfield_20001: "  ",
      customfield_10014: [],
    });
    expect(ids(template, blank)).toContain("field-missing:Story Points");
    expect(ids(template, blank)).toContain("parent-missing:Epic Link");
  });

  it("checks a parent link on every write, counting links the write adds", () => {
    const linked = parsed(["parentLink: is child of"], "# T");
    expect(ids(linked, subject({}))).toEqual(["parent-missing:is child of"]);
    expect(ids(linked, subject({}, { linkTypes: ["Is Child Of"] }))).toEqual([]);
    expect(ids(linked, subject({}, { operation: "edit", linkTypes: [] }))).toEqual([
      "parent-missing:is child of",
    ]);
    expect(
      ids(linked, subject({}, { operation: "edit", linkTypes: ["Is Child Of", "blocks"] })),
    ).toEqual([]);
  });
});

describe("label rules", () => {
  const template = parsed(
    ["requiredLabels: [backend]", "labelPattern: ^[a-z-]+$", "minLabels: 2"],
    "# T",
  );

  it("accepts conforming labels and matches required names case-insensitively", () => {
    expect(ids(template, subject({ labels: ["backend", "team-a"] }))).toEqual([]);
    const loose = parsed(["requiredLabels: [backend]"], "# T");
    expect(ids(loose, subject({ labels: ["Backend"] }))).toEqual([]);
  });

  it("reports missing, count and pattern violations", () => {
    expect(ids(template, subject({ labels: ["BAD LABEL"] }))).toEqual([
      "label-missing:backend",
      "label-count:at least 2 labels",
      "label-pattern:BAD LABEL",
    ]);
    expect(ids(template, subject({}))).toEqual([
      "label-missing:backend",
      "label-count:at least 2 labels",
    ]);
  });
});

describe("activation and matching", () => {
  const template = parsed(["summaryMinLength: 3"], "# T");
  const transition = { id: "31", name: "Start", targetStatusName: "Ready" };

  it("matches project, issue type name or id, and activation point", () => {
    expect(matchingJiraIssueTemplates([template], subject({}))).toHaveLength(1);
    expect(matchingJiraIssueTemplates([template], subject({}, { projectKey: "abc" }))).toHaveLength(
      1,
    );
    expect(
      matchingJiraIssueTemplates([template], subject({}, { projectKey: "OTHER" })),
    ).toHaveLength(0);
    expect(
      matchingJiraIssueTemplates([template], subject({}, { issueType: { name: "Bug" } })),
    ).toHaveLength(0);
    const byId = { ...template, issueType: "10001" };
    expect(matchingJiraIssueTemplates([byId], subject({}))).toHaveLength(1);
  });

  it("activates a transition template by target status, transition name or id only", () => {
    const at = (value: JiraTemplateSubject): number =>
      matchingJiraIssueTemplates([template], value).length;
    const base = subject({}, { operation: "transition" });
    expect(at({ ...base, transition })).toBe(1);
    expect(at({ ...base, transition: { id: "31", name: "Ready" } })).toBe(1);
    expect(at({ ...base, transition: { id: "Ready" } })).toBe(1);
    expect(
      at({ ...base, transition: { id: "99", name: "Block", targetStatusName: "Blocked" } }),
    ).toBe(0);
    expect(at(base)).toBe(0);
  });

  it("activates a bare transition for every transition and not for other operations", () => {
    const every = { ...template, activations: [{ kind: "transition" as const }] };
    expect(
      matchingJiraIssueTemplates([every], subject({}, { operation: "transition", transition })),
    ).toHaveLength(1);
    expect(matchingJiraIssueTemplates([every], subject({}))).toHaveLength(0);
    expect(matchingJiraIssueTemplates([every], subject({}, { operation: "edit" }))).toHaveLength(0);
  });
});

describe("a plain activation governs creating and editing, never a transition (#4354)", () => {
  const withActivation = (activateOn: string): JiraIssueTemplate => {
    const result = parseJiraIssueTemplate(
      [
        "---",
        "keiko: jira-issue-template",
        "version: 1",
        "project: ABC",
        "issueType: Story",
        `activateOn: [${activateOn}]`,
        "summaryMinLength: 3",
        "---",
        "# T",
      ].join("\n"),
    );
    if (!result.ok) throw new Error("fixture template must parse");
    return result.template;
  };
  const governed = (activateOn: string, operation: JiraTemplateSubject["operation"]): number =>
    matchingJiraIssueTemplates(
      [withActivation(activateOn)],
      subject(
        {},
        { operation, transition: { id: "31", name: "Start", targetStatusName: "Ready" } },
      ),
    ).length;

  it.each(["create", "edit"])("lets %s govern creating and editing, not a transition", (word) => {
    expect(governed(word, "create")).toBe(1);
    expect(governed(word, "edit")).toBe(1);
    expect(governed(word, "transition")).toBe(0);
  });
  it("lets a transition activation govern only the transition it names", () => {
    expect(governed("transition:Ready", "transition")).toBe(1);
    expect(governed("transition:Done", "transition")).toBe(0);
    expect(governed("transition:Ready", "create")).toBe(0);
    expect(governed("transition:Ready", "edit")).toBe(0);
  });
});

describe("evaluating a change against its before-state and after-state (#4354)", () => {
  const template = parsed(["summaryMinLength: 10", "requiredLabels: [reviewed]"], "# T");
  const evaluate = (
    before: Record<string, unknown> | undefined,
    after: Record<string, unknown>,
    touched: readonly string[],
  ): ReturnType<typeof evaluateJiraTemplateChange> =>
    evaluateJiraTemplateChange({
      templates: [template],
      before: before === undefined ? undefined : subject(before, { operation: "edit" }),
      after: subject(after, { operation: before === undefined ? "create" : "edit" }),
      touched: new Set(touched),
      catalog: CATALOG,
    });
  const ids = (list: readonly { ruleId: string }[]): string[] =>
    list.map((violation) => violation.ruleId);

  it("judges a creation on its after-state alone: everything blocks", () => {
    const verdict = evaluate(undefined, { summary: "short", labels: [] }, ["summary"]);
    expect(ids(verdict.blocking)).toEqual(["summary-too-short", "label-missing"]);
    expect(verdict.notices).toEqual([]);
  });
  it("blocks an edit that breaks a field it touches and notices what was already broken elsewhere", () => {
    const before = { summary: "A long enough summary", labels: [] };
    const verdict = evaluate(before, { ...before, summary: "short" }, ["summary"]);
    expect(ids(verdict.blocking)).toEqual(["summary-too-short"]);
    expect(ids(verdict.notices)).toEqual(["label-missing"]);
  });
  it("lets an edit through when every rule it fails already failed in an untouched field", () => {
    const before = { summary: "short", labels: [] };
    const verdict = evaluate(before, { ...before, description: "x" }, ["description"]);
    expect(verdict.blocking).toEqual([]);
    expect(ids(verdict.notices)).toEqual(["summary-too-short", "label-missing"]);
  });
  it("blocks an edit that touches a field that was already broken and stays broken", () => {
    const before = { summary: "short", labels: ["reviewed"] };
    const verdict = evaluate(before, { ...before, summary: "tiny" }, ["summary"]);
    expect(ids(verdict.blocking)).toEqual(["summary-too-short"]);
  });
  it("blocks a violation the edit introduces even in a field it did not list as touched", () => {
    const verdict = evaluate(
      { summary: "A long enough summary", labels: ["reviewed"] },
      { summary: "A long enough summary", labels: [] },
      [],
    );
    expect(ids(verdict.blocking)).toEqual(["label-missing"]);
  });
  it("counts labels and links as touched fields", () => {
    const before = { summary: "A long enough summary", labels: [] };
    const verdict = evaluate(before, before, ["labels"]);
    expect(ids(verdict.blocking)).toEqual(["label-missing"]);
  });
  it("keeps a rule about a field the instance lacks a notice when the edit does not set it", () => {
    const unreadable = parsed(["requiredFields: [Story Points]"], "# T");
    const verdict = evaluateJiraTemplateChange({
      templates: [unreadable],
      before: subject({}, { operation: "edit" }),
      after: subject({}, { operation: "edit" }),
      touched: new Set(),
      catalog: [],
    });
    expect(verdict.blocking.map((violation) => violation.ruleId)).toEqual([]);
    expect(verdict.notices.map((violation) => violation.ruleId)).toEqual(["field-unavailable"]);
  });
});

// Part 2 (#4354): the required field a template typed in its author's language is judged by the id it
// is bound to; without the binding the typed name finds no field of this Jira.
describe("a required field typed in another language", () => {
  const catalog: readonly JiraFieldCatalogEntry[] = [
    { id: "customfield_10016", name: "Story Points" },
  ];
  const typed = parsed(["requiredFields: [Story Punkte]"], "# T");
  const boundTo = (id: string): JiraIssueTemplate => ({
    ...typed,
    binding: { digest: "0".repeat(32), issueTypeId: "10001", requiredFieldIds: [id] },
  });
  const ruleIds = (template: JiraIssueTemplate, fields: Record<string, unknown>): string[] =>
    checkJiraIssueTemplate(template, subject(fields), catalog).map((violation) => violation.ruleId);

  it("is judged by its bound id: missing when empty, met when set", () => {
    expect(ruleIds(boundTo("customfield_10016"), {})).toEqual(["field-missing"]);
    expect(ruleIds(boundTo("customfield_10016"), { customfield_10016: 3 })).toEqual([]);
  });

  it("is unavailable where the name is not bound and no field carries it", () => {
    expect(ruleIds(typed, {})).toEqual(["field-unavailable"]);
  });

  it("is unavailable, never satisfied, where the bound id is no field of this Jira", () => {
    expect(ruleIds(boundTo("customfield_99999"), {})).toEqual(["field-unavailable"]);
  });

  it("falls back to the typed name for an entry nothing resolved ('none')", () => {
    const byName = parsed(["requiredFields: [Story Points]"], "# T");
    const none: JiraIssueTemplate = {
      ...byName,
      binding: { digest: "0".repeat(32), issueTypeId: "10001", requiredFieldIds: ["none"] },
    };
    expect(ruleIds(none, {})).toEqual(["field-missing"]);
  });
});

// A draft leaves the type of a parent that does not exist yet to the create gate, and finds that
// one violation by the field's native id, because the subject repeats the template's own spelling.
describe("the native field of a parent whose type could not be read", () => {
  const catalog: readonly JiraFieldCatalogEntry[] = [
    { id: "customfield_10014", name: "Epic Link" },
    { id: "customfield_1", name: "Team" },
    { id: "customfield_2", name: "Team" },
  ];
  const under = (reference: string, parentFieldId?: string): JiraIssueTemplate => ({
    ...parsed([`parentField: ${reference}`, "parentIssueTypes: [Epic]"], "# T"),
    ...(parentFieldId === undefined
      ? {}
      : { binding: { digest: "0".repeat(32), issueTypeId: "10001", parentFieldId } }),
  });
  const unread = (reference: string, fieldId?: string): Record<string, unknown> => ({
    ruleId: "template-unreadable",
    subject: reference,
    template: "ABC/Story",
    ...(fieldId === undefined ? {} : { fieldId }),
  });

  it.each([
    ["the name", under("Epic Link"), "Epic Link"],
    ["the name in another case", under("epic link"), "epic link"],
    ["the id", under("customfield_10014"), "customfield_10014"],
    ["a former name bound to the id", under("Epos", "customfield_10014"), "Epos"],
  ])("is on the violation when the template writes %s", (_spelling, template, written) => {
    const issue = subject({ customfield_10014: "ABC-1" });
    expect(checkJiraIssueTemplate(template, issue, catalog)).toEqual([
      unread(written, "customfield_10014"),
    ]);
  });

  it("is absent when several fields share the name, so no field is taken for the parent", () => {
    const issue = subject({ customfield_1: "ABC-1" });
    expect(checkJiraIssueTemplate(under("Team"), issue, catalog)).toEqual([unread("Team")]);
  });

  it("keeps two templates apart that bind the same name to different fields", () => {
    const issue = subject({ customfield_1: "ABC-1", customfield_2: "ABC-2" });
    const templates = [under("Team", "customfield_1"), under("Team", "customfield_2")];
    expect(
      checkJiraIssueTemplates(templates, issue, catalog).map((violation) => violation.fieldId),
    ).toEqual(["customfield_1", "customfield_2"]);
  });
});

// G1 (PR #4464): the system parent is shown as `Übergeordnet` while a custom field is called `Parent`;
// the template names both clauses `Parent`, each bound to its own id. Each clause is read by its role.
describe("a parent clause and a required clause that share one name", () => {
  const catalog: readonly JiraFieldCatalogEntry[] = [
    { id: "parent", name: "Übergeordnet" },
    { id: "customfield_10200", name: "Parent" },
  ];
  const shared: JiraIssueTemplate = {
    ...parsed(
      ["requiredFields: [Parent]", "parentField: Parent", "parentIssueTypes: [Epic]"],
      "# T",
    ),
    binding: {
      digest: "0".repeat(32),
      issueTypeId: "10001",
      requiredFieldIds: ["customfield_10200"],
      parentFieldId: "parent",
    },
  };

  it("is valid for the custom required value and an allowed native parent, never template-unreadable", () => {
    const issue = subject(
      { customfield_10200: "value", parent: { key: "ABC-1" } },
      { parentIssueTypes: { parent: { id: "1", name: "Epic" } } },
    );
    expect(checkJiraIssueTemplate(shared, issue, catalog)).toEqual([]);
  });

  it("still asks for the custom required value and for the parent separately", () => {
    const issue = subject({ parent: { key: "ABC-1" } });
    expect(
      checkJiraIssueTemplate(shared, issue, catalog).map((violation) => violation.ruleId),
    ).toContain("field-missing");
  });
});

describe("checkJiraIssueTemplates", () => {
  it("merges the violations of every governing template once and in a stable order", () => {
    const first = parsed(["summaryMinLength: 5"], "# T");
    const second = parsed(["summaryMinLength: 5", "requiredLabels: [x]"], "# T");
    const result = checkJiraIssueTemplates([first, second], subject({ summary: "ab" }), CATALOG);
    expect(result.map((violation) => violation.ruleId)).toEqual([
      "summary-too-short",
      "label-missing",
    ]);
  });

  // F07a (#4354): two templates of one type are told apart by their place, so the refusal can say that
  // more than one template governs it; a rule both of them state is named once, by the first.
  it("labels every template by its place when several govern, and not when one does", () => {
    const first = parsed(["summaryMinLength: 5"], "# T");
    const second = parsed(["summaryMinLength: 5", "requiredLabels: [x]"], "# T");
    const result = checkJiraIssueTemplates([first, second], subject({ summary: "ab" }), CATALOG);
    expect(result.map((violation) => violation.template)).toEqual(["ABC/Story #1", "ABC/Story #2"]);
    expect(
      jiraTemplateViolationGuidance([
        { ruleId: "summary-too-short", subject: "x", template: "ABC/Story #1" },
      ]),
    ).toContain("a rule both require is named once");
    const alone = checkJiraIssueTemplates([second], subject({ summary: "ab" }), CATALOG);
    expect(alone.map((violation) => violation.template)).toEqual(["ABC/Story", "ABC/Story"]);
  });

  // The landing collision (#4354 x #4355): a second template that finds nothing wrong is nothing to
  // tell apart, so the one that does keeps its plain label.
  it("leaves the label alone when several templates govern but only one states a violation", () => {
    const permissive = parsed(["summaryMinLength: 1"], "# T");
    const strict = parsed(["requiredLabels: [x]"], "# T");
    for (const order of [
      [permissive, strict],
      [strict, permissive],
    ]) {
      const result = checkJiraIssueTemplates(
        order,
        subject({ summary: "a long enough summary" }),
        CATALOG,
      );
      expect(result.map((violation) => violation.template)).toEqual(["ABC/Story"]);
    }
  });

  it("bounds the output", () => {
    const sections = Array.from({ length: 40 }, (_, index) => `## S${String(index)}`).join("\n");
    const big = parsed([], sections);
    expect(checkJiraIssueTemplates([big], subject({}), CATALOG)).toHaveLength(25);
  });

  it("is deterministic", () => {
    const template = parsed(["requiredFields: [Story Points]", "requiredLabels: [x]"], "## A\n");
    const value = subject({ summary: "s" });
    expect(checkJiraIssueTemplates([template], value, CATALOG)).toEqual(
      checkJiraIssueTemplates([template], value, CATALOG),
    );
  });

  it("returns nothing when no template governs the write", () => {
    const template = parsed(["summaryMinLength: 5"], "# T");
    expect(
      checkJiraIssueTemplates([template], subject({}, { projectKey: "ZZZ" }), CATALOG),
    ).toEqual([]);
  });
});

describe("value helpers", () => {
  it("reads text from every wire shape", () => {
    expect(jiraTemplateValueText("a")).toBe("a");
    expect(jiraTemplateValueText(5)).toBe("5");
    expect(jiraTemplateValueText(Number.NaN)).toBe("");
    expect(jiraTemplateValueText([{ name: "a" }, { value: "b" }, 3])).toBe("a b 3");
    expect(jiraTemplateValueText({ key: "ABC-1" })).toBe("ABC-1");
    expect(jiraTemplateValueText({ id: 12 })).toBe("12");
    expect(jiraTemplateValueText(null)).toBe("");
    expect(jiraTemplateValueText(true)).toBe("");
    expect(jiraTemplateValueText({ other: "x" })).toBe("");
  });

  it("decides presence", () => {
    expect(jiraTemplateValuePresent(0)).toBe(true);
    expect(jiraTemplateValuePresent(Number.POSITIVE_INFINITY)).toBe(false);
    expect(jiraTemplateValuePresent(" ")).toBe(false);
    expect(jiraTemplateValuePresent(undefined)).toBe(false);
    expect(jiraTemplateValuePresent([{ name: "a" }])).toBe(true);
  });

  it("decides presence of composite and opaque values by content, not by a displayable identity", () => {
    expect(jiraTemplateValuePresent({ originalEstimate: "1h" })).toBe(true);
    expect(jiraTemplateValuePresent({ remainingEstimateSeconds: 0 })).toBe(true);
    expect(jiraTemplateValuePresent({ originalEstimate: "", remainingEstimate: " " })).toBe(false);
    expect(jiraTemplateValuePresent({})).toBe(false);
    expect(jiraTemplateValuePresent([])).toBe(false);
    expect(jiraTemplateValuePresent([{}, null, ""])).toBe(false);
    expect(jiraTemplateValuePresent(null)).toBe(false);
    expect(jiraTemplateValuePresent({ name: "core" })).toBe(true);
    expect(jiraTemplateValuePresent("x")).toBe(true);
    expect(jiraTemplateValuePresent(false)).toBe(true);
  });

  it("does not refuse an issue whose required time tracking holds a value", () => {
    const tracked = parsed(["requiredFields: [Time Tracking]"], "## Context");
    const catalog = [{ id: "timetracking", name: "Time Tracking" }];
    const present = checkJiraIssueTemplate(
      tracked,
      subject({ timetracking: { originalEstimate: "1h" } }, { operation: "edit" }),
      catalog,
    );
    expect(present.map((violation) => violation.ruleId)).not.toContain("field-missing");
    for (const empty of [null, {}, { originalEstimate: "" }]) {
      const missing = checkJiraIssueTemplate(
        tracked,
        subject({ timetracking: empty }, { operation: "edit" }),
        catalog,
      );
      expect(missing.map((violation) => violation.ruleId)).toContain("field-missing");
    }
  });
});

describe("validateJiraIssueTemplateAgainstInstance", () => {
  const template = parsed(
    [
      "requiredFields: [Story Points, Team, Nope]",
      "parentField: Epic Link",
      "parentLink: relates to",
    ],
    "# T",
  );
  const instance = {
    fields: CATALOG,
    linkTypes: [{ name: "Blocks", inward: "is blocked by", outward: "blocks" }],
    project: { key: "ABC", issueTypes: [{ id: "10001", name: "Story" }] },
    statuses: ["To Do", "Ready"],
  };

  it("reports unknown and ambiguous fields and unknown link types", () => {
    expect(
      validateJiraIssueTemplateAgainstInstance(template, instance).map(
        (finding) => `${finding.code}:${finding.subject}`,
      ),
    ).toEqual(["ambiguous-field:Team", "unknown-field:Nope", "unknown-link-type:relates to"]);
  });

  it("reports an unknown project, issue type and transition target", () => {
    expect(
      validateJiraIssueTemplateAgainstInstance(template, { fields: CATALOG }).map(
        (finding) => finding.code,
      ),
    ).toContain("unknown-project");
    const other = { ...template, issueType: "Epic" };
    expect(
      validateJiraIssueTemplateAgainstInstance(other, instance).map((finding) => finding.code),
    ).toContain("unknown-issue-type");
    const target = parsed(["summaryMinLength: 3"], "# T");
    const missing = { ...target, activations: [{ kind: "transition" as const, target: "Done" }] };
    expect(
      validateJiraIssueTemplateAgainstInstance(missing, instance).map(
        (finding) => `${finding.code}:${finding.subject}`,
      ),
    ).toEqual([]);
    // A project-level status list cannot disprove a transition id or action name (see the
    // attribution tests): the unlisted target is unverified, not unknown.
    expect(jiraTransitionsFullyChecked(missing, instance)).toBe(false);
  });

  it("judges a transition target bound to a status id by that id, not by the typed name", () => {
    const base = parsed(["summaryMinLength: 3"], "# T");
    const bound = {
      ...base,
      activations: [{ kind: "transition" as const, target: "Erledigt" }],
      binding: { issueTypeId: "10001", digest: "d", transitionStatusIds: ["3"] },
    };
    const french = {
      ...instance,
      statuses: ["Terminé"],
      statusRefs: [{ id: "3", name: "Terminé" }],
    };
    expect(validateJiraIssueTemplateAgainstInstance(bound, french)).toEqual([]);
    const gone = {
      ...instance,
      statuses: ["Erledigt"],
      statusRefs: [{ id: "9", name: "Erledigt" }],
    };
    expect(
      validateJiraIssueTemplateAgainstInstance(bound, gone).map((finding) => finding.code),
    ).toEqual(["unknown-transition-target"]);
  });

  it("is clean for a template that matches the instance", () => {
    const clean = parsed(["requiredFields: [Story Points]", "parentField: Epic Link"], "# T");
    expect(validateJiraIssueTemplateAgainstInstance(clean, instance)).toEqual([]);
  });
});

// #4354 AC2: a Task or Sub-task template names the field that links it to its parent; the instance
// decides which field that is. A Parent Link on a Task (customfield_10101 in the customer's Jira)
// matched "Jira" although the Task-to-Epic relation is the Epic Link (customfield_10109).
describe("the parent relation of a template's issue type (#4354)", () => {
  const RELATIONS: readonly JiraFieldCatalogEntry[] = [
    { id: "summary", name: "Summary" },
    { id: "parent", name: "Parent" },
    {
      id: "customfield_10109",
      name: "Epic Link",
      schemaCustom: "com.pyxis.greenhopper.jira:gh-epic-link",
    },
    {
      id: "customfield_10101",
      name: "Parent Link",
      schemaCustom: "com.atlassian.jpo:jpo-custom-field-parent",
    },
  ];
  const instance = {
    fields: RELATIONS,
    project: {
      key: "ABC",
      issueTypes: [
        { id: "1", name: "Task", subtask: false },
        { id: "2", name: "Sub-task", subtask: true },
        { id: "3", name: "Epic", subtask: false },
      ],
    },
  };
  const findings = (issueType: string, field: string): readonly string[] =>
    validateJiraIssueTemplateAgainstInstance(
      { ...parsed([`parentField: ${field}`], "# T"), issueType },
      instance,
    ).map((finding) => `${finding.code}:${finding.subject}`);

  it("flags a Task template whose parent field is the Parent Link, naming the Epic Link", () => {
    expect(findings("Task", "customfield_10101")).toEqual([
      "wrong-parent-field:customfield_10101 instead of Epic Link (customfield_10109)",
    ]);
  });
  it("accepts the Epic Link on a Task and the system parent on a Sub-task", () => {
    expect(findings("Task", "customfield_10109")).toEqual([]);
    expect(findings("Task", "Epic Link")).toEqual([]);
    expect(findings("Sub-task", "parent")).toEqual([]);
  });
  it("flags an Epic Link or a Parent Link on a Sub-task, naming the system parent", () => {
    expect(findings("Sub-task", "customfield_10109")).toEqual([
      "wrong-parent-field:customfield_10109 instead of Parent (parent)",
    ]);
    expect(findings("Sub-task", "customfield_10101")).toEqual([
      "wrong-parent-field:customfield_10101 instead of Parent (parent)",
    ]);
  });
  it("leaves an Epic alone: it is linked to an initiative by the Parent Link", () => {
    expect(findings("Epic", "customfield_10101")).toEqual([]);
  });
  it("says nothing about the relation when the project or the field kinds are not known", () => {
    const codes = (
      template: JiraIssueTemplate,
      facts: Parameters<typeof validateJiraIssueTemplateAgainstInstance>[1],
    ): readonly string[] =>
      validateJiraIssueTemplateAgainstInstance(template, facts).map((finding) => finding.code);
    const bare = { ...parsed(["parentField: customfield_10101"], "# T"), issueType: "Task" };
    expect(codes(bare, { fields: RELATIONS })).not.toContain("wrong-parent-field");
    expect(
      codes(bare, {
        fields: [{ id: "customfield_10101", name: "Parent Link" }],
        project: instance.project,
      }),
    ).not.toContain("wrong-parent-field");
  });
});

describe("native description rendering contract", () => {
  const required = parsed([], "## Criteria\n## Source\n");

  it("refuses Markdown section credit for a native Jira description without rewriting it", () => {
    const description = "## Criteria\n# first\n## nested\n## Source\nReference";
    const issue = subject({ description });
    const before = structuredClone(issue);
    expect(ids(required, issue)).toEqual(["section-missing:Criteria", "section-missing:Source"]);
    expect(issue).toEqual(before);
  });

  it("accepts native wiki headings and explicit Markdown using the same section contract", () => {
    const native = "h2. Criteria\n# first\n## nested\nh2. Source\nReference";
    expect(ids(required, subject({ description: native }))).toEqual([]);
    expect(
      ids(
        required,
        subject({
          description: { format: "markdown", text: "## Criteria\n* exact\n## Source\nReference" },
        }),
      ),
    ).toEqual([]);
  });
});

// #4357 AC3: three rules whose subject alone does not say what to change get one short sentence each.
describe("the hints of rules a subject does not explain (#4357 AC3)", () => {
  const HINTS = {
    "section-empty":
      " A section that holds only a placeholder (TBD, TODO, ..., -, or <text>) counts as empty: write real content.",
    "label-pattern":
      " A label rule has a pattern: the subject is the label that does not match it; use a label the template's labels rule allows.",
    "field-unavailable":
      " A field-unavailable subject is a field this project's screen does not offer, so it cannot be set: do not retry with it, tell the person.",
  } as const;
  const guidanceFor = (ruleId: keyof typeof HINTS): string =>
    jiraTemplateViolationGuidance([{ ruleId, subject: "x", template: "SYN/Story" }]) ?? "";
  it.each(Object.keys(HINTS) as (keyof typeof HINTS)[])(
    "adds the sentence for %s, and only for it",
    (ruleId) => {
      expect(guidanceFor(ruleId)).toContain(HINTS[ruleId]);
      for (const other of Object.keys(HINTS) as (keyof typeof HINTS)[])
        if (other !== ruleId) expect(guidanceFor(ruleId)).not.toContain(HINTS[other]);
    },
  );
});

describe("a bulk or schema change a formal rule refers to (#4357 AC3)", () => {
  const IMPACT =
    "Nothing was changed: a formal template rule of this project refers to a field this change would alter on issues that Keiko cannot check one by one. Do not retry it. Change the affected issues one at a time with the edit tool, or tell the person it has to be done in Jira.";
  it.each([
    "Bulk issue-field impact: Fix versions",
    "Schema changes require complete governed issue migration",
  ])("says the rule exists and what to do, not that evidence is missing: %s", (subject) => {
    const guidance = jiraTemplateViolationGuidance([
      { ruleId: "template-unreadable", subject, template: "SYN/Story" },
    ]);
    expect(guidance).toBe(IMPACT);
    expect(guidance).not.toMatch(/could not be read|Missing evidence/u);
  });
  it("keeps the evidence wording for an unreadable library", () => {
    expect(
      jiraTemplateViolationGuidance([
        { ruleId: "template-unreadable", subject: "template library", template: "*" },
      ]),
    ).toMatch(/could not be read completely/u);
  });
});
