import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";
import { parse } from "yaml";

const templatesDir = join(dirname(fileURLToPath(import.meta.url)), "../../.github/ISSUE_TEMPLATE");

const sharedRequirements = [
  ["target state", "current target branch/code state"],
  ["dependency graph", "current package graph"],
  ["contracts and gates", "relevant contracts, ADRs, and governing gates"],
  ["reusable implementation", "existing implementation"],
  ["concurrent work", "concurrent or in-flight work"],
  ["planning guardrail", "planning guardrail, not an immutable implementation contract"],
  ["authoritative current code", "Working, clean, secure, verified current code is authoritative"],
  ["reconciliation", "reconcile"],
  ["ADR updates", "update affected ADR sections"],
  [
    "non-weakenable gates",
    "must never weaken acceptance criteria, trust boundaries, authority, redaction policy, or gate posture",
  ],
  ["handoff delta", "record a delta note"],
  ["current-head closeout", "current-head"],
];

const contracts = [
  {
    heading: "Implementation Orchestrator Revalidation Contract",
    name: "Epic",
    path: join(templatesDir, "epic.yml"),
    requirements: [
      ["implementation revalidation", "Before planning and implementation, revalidate"],
      ["product and invariant boundaries", "product goals, invariants, constraints"],
      ["acceptance and evidence boundaries", "acceptance boundaries, evidence expectations"],
      ["decomposition", "initial decomposition"],
      ["handoff revalidation", "reassigned, interrupted, or resumed across handoffs"],
    ],
  },
  {
    heading: "Task Orchestrator Revalidation Contract",
    name: "Feature task",
    path: join(templatesDir, "feature_task.yml"),
    requirements: [
      ["task revalidation", "Before sequencing, assigning, or implementing this task"],
      ["product and invariant boundaries", "product goal, invariant and constraint boundary"],
      ["acceptance and evidence boundaries", "acceptance boundary, evidence expectation"],
      ["decomposition", "initial implementation decomposition"],
      ["handoff revalidation", "assigned, paused, or resumed across an agent handoff"],
    ],
  },
];

const ELEMENT_TYPES = new Set(["markdown", "input", "textarea", "dropdown", "checkboxes"]);

function nonEmptyString(value) {
  return typeof value === "string" && value.trim() !== "";
}

function parseForm(text) {
  try {
    const parsed = parse(text, { maxAliasCount: 0 });
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed
      : undefined;
  } catch {
    return undefined;
  }
}

function idFailures(element, where, ids) {
  if (element.id === undefined) return [];
  const valid = /^[a-z][a-z0-9_]*$/u.test(String(element.id)) && !ids.has(element.id);
  ids.add(element.id);
  return valid ? [] : [`malformed form: ${where} id`];
}

function optionFailures(element, where) {
  if (element.type !== "dropdown" && element.type !== "checkboxes") return [];
  const options = element.attributes?.options;
  const optionText = (option) => (element.type === "dropdown" ? option : option?.label);
  const valid =
    Array.isArray(options) &&
    options.length > 0 &&
    options.every((option) => nonEmptyString(optionText(option)));
  return valid ? [] : [`malformed form: ${where} options`];
}

// A prefilled value satisfies GitHub's "required" check without any input, so a required field
// that carries one is a gate that never closes.
function prefilledRequiredFailures(element, where) {
  const attributes = element.attributes ?? {};
  // GitHub preselects a dropdown choice through `default`, including index 0.
  const prefilled = nonEmptyString(attributes.value) || attributes.default !== undefined;
  return prefilled && element.validations?.required === true
    ? [`malformed form: ${where} required with a prefilled value`]
    : [];
}

function elementFailures(element, index, ids) {
  const where = `element ${String(index)}`;
  if (element === null || typeof element !== "object" || !ELEMENT_TYPES.has(element.type)) {
    return [`malformed form: ${where} type`];
  }
  const attributes = element.attributes ?? {};
  if (element.type === "markdown") {
    return nonEmptyString(attributes.value) ? [] : [`malformed form: ${where} value`];
  }
  return [
    ...(nonEmptyString(attributes.label) ? [] : [`malformed form: ${where} label`]),
    ...idFailures(element, where, ids),
    ...optionFailures(element, where),
    ...prefilledRequiredFailures(element, where),
  ];
}

function formFailures(form) {
  if (form === undefined) return ["malformed form"];
  const failures = ["name", "description"]
    .filter((field) => !nonEmptyString(form[field]))
    .map((field) => `malformed form: ${field}`);
  if (
    !Array.isArray(form.labels) ||
    form.labels.length === 0 ||
    !form.labels.every(nonEmptyString)
  ) {
    failures.push("malformed form: labels");
  }
  if (!Array.isArray(form.body) || form.body.length === 0) {
    failures.push("malformed form: body");
    return failures;
  }
  const ids = new Set();
  failures.push(...form.body.flatMap((element, index) => elementFailures(element, index, ids)));
  return failures;
}

// GitHub omits markdown elements from the submitted issue and renders every other element as a
// level-3 heading followed by its content, so only that text can carry a contract clause.
function renderedIssueBody(form) {
  return (form.body ?? [])
    .filter((element) => element?.type !== "markdown")
    .map((element) => {
      const attributes = element?.attributes ?? {};
      const content =
        element?.type === "checkboxes"
          ? (attributes.options ?? []).map((option) => `- [ ] ${String(option?.label)}`).join("\n")
          : String(attributes.value ?? "");
      return `### ${String(attributes.label)}\n\n${content}`;
    })
    .join("\n\n");
}

function occurrenceCount(text, value) {
  let count = 0;
  let offset = 0;
  while (true) {
    const index = text.indexOf(value, offset);
    if (index < 0) return count;
    count += 1;
    offset = index + value.length;
  }
}

function stripHtmlComments(text) {
  let sanitized = "";
  let offset = 0;
  while (offset < text.length) {
    const start = text.indexOf("<!--", offset);
    if (start < 0) return sanitized + text.slice(offset);
    sanitized += text.slice(offset, start);
    const end = text.indexOf("-->", start + 4);
    if (end < 0) return sanitized;
    offset = end + 3;
  }
  return sanitized;
}

function contractSection(body, heading) {
  const marker = `### ${heading}\n`;
  if (occurrenceCount(body, marker) !== 1) return undefined;
  const remainder = body.slice(body.indexOf(marker) + marker.length);
  const nextSection = remainder.search(/\n### /u);
  return nextSection < 0 ? remainder : remainder.slice(0, nextSection);
}

function contractFailures(contract, text) {
  const form = parseForm(text);
  const failures = formFailures(form);
  if (form === undefined) return failures;
  const body = stripHtmlComments(renderedIssueBody(form));
  const section = contractSection(body, contract.heading);
  if (section === undefined) failures.push("missing contract heading");
  const required = [...sharedRequirements, ...contract.requirements];
  failures.push(
    ...required.flatMap(([label, clause]) =>
      occurrenceCount(body, clause) === 1 && occurrenceCount(section ?? "", clause) === 1
        ? []
        : [`missing or misplaced ${label}`],
    ),
  );
  return failures;
}

function withTextarea(text, label, value) {
  const indented = value
    .split("\n")
    .map((line) => `        ${line}`)
    .join("\n");
  return `${text.trimEnd()}\n\n  - type: textarea\n    attributes:\n      label: ${label}\n      value: |\n${indented}\n`;
}

describe.each(contracts)("$name issue form contract", (contract) => {
  const text = readFileSync(contract.path, "utf8");
  const requirements = [...sharedRequirements, ...contract.requirements];
  const decoyClause = requirements[0][1];

  it("accepts the canonical form", () => {
    expect(contractFailures(contract, text)).toEqual([]);
  });

  it.each(requirements)("rejects removal of the %s clause", (_label, clause) => {
    expect(contractFailures(contract, text.replace(clause, ""))).not.toEqual([]);
  });

  it.each([
    ["empty form", ""],
    ["malformed form", text.replace(/^name: .*$/mu, 'name: "unterminated')],
    ["form without labels", text.replace(/^labels: .*$/mu, "labels: []")],
    ["malformed contract", text.replace(`label: ${contract.heading}`, "label: Revalidation Notes")],
    ["commented-out contract clause", text.replace(decoyClause, `<!-- ${decoyClause} -->`)],
    ["unclosed commented-out contract clause", text.replace(decoyClause, `<!-- ${decoyClause}`)],
    [
      "contract clause outside its section",
      withTextarea(text.replace(decoyClause, ""), "Notes", decoyClause),
    ],
    ["contract clause in a markdown element only", markdownOnly(text, decoyClause)],
    ["duplicate contract clause", withTextarea(text, "Notes", decoyClause)],
    ["duplicate contract heading", withTextarea(text, contract.heading, "- Placeholder.")],
    [
      "weakened gates",
      text.replace(
        "must never weaken acceptance criteria, trust boundaries, authority, redaction policy, or gate posture",
        "may weaken acceptance criteria or gate posture",
      ),
    ],
    ["stale closeout evidence", text.replace("current-head", "previous-head")],
  ])("rejects a %s", (_label, candidate) => {
    expect(contractFailures(contract, candidate)).not.toEqual([]);
  });
});

function markdownOnly(text, clause) {
  const withoutClause = text.replace(clause, "");
  return withoutClause.replace(
    "  - type: markdown\n    attributes:\n      value: |\n",
    `  - type: markdown\n    attributes:\n      value: |\n        ${clause}\n`,
  );
}

describe("every issue form", () => {
  const files = readdirSync(templatesDir).filter(
    (file) => file.endsWith(".yml") && file !== "config.yml",
  );

  it("has no remaining Markdown issue template", () => {
    expect(readdirSync(templatesDir).filter((file) => file.endsWith(".md"))).toEqual([]);
  });

  it.each(files)("%s is a well-formed issue form", (file) => {
    expect(formFailures(parseForm(readFileSync(join(templatesDir, file), "utf8")))).toEqual([]);
  });

  it.each([
    ["missing body", "name: X\ndescription: Y\nlabels: [a]\n"],
    [
      "unknown element type",
      "name: X\ndescription: Y\nlabels: [a]\nbody:\n  - type: select\n    attributes:\n      label: Z\n",
    ],
    [
      "duplicate id",
      "name: X\ndescription: Y\nlabels: [a]\nbody:\n  - type: input\n    id: a\n    attributes:\n      label: A\n  - type: input\n    id: a\n    attributes:\n      label: B\n",
    ],
    [
      "dropdown without options",
      "name: X\ndescription: Y\nlabels: [a]\nbody:\n  - type: dropdown\n    id: a\n    attributes:\n      label: A\n      options: []\n",
    ],
    [
      "required field with a prefilled value",
      "name: X\ndescription: Y\nlabels: [a]\nbody:\n  - type: textarea\n    id: a\n    attributes:\n      label: A\n      value: filled\n    validations:\n      required: true\n",
    ],
    [
      "required dropdown with a preselected first option",
      "name: X\ndescription: Y\nlabels: [a]\nbody:\n  - type: dropdown\n    id: a\n    attributes:\n      label: A\n      options: [one, two]\n      default: 0\n    validations:\n      required: true\n",
    ],
  ])("rejects a form with a %s", (_label, candidate) => {
    expect(formFailures(parseForm(candidate))).not.toEqual([]);
  });

  it("keeps blank issues disabled and the private security route first", () => {
    const config = parse(readFileSync(join(templatesDir, "config.yml"), "utf8"));
    expect(config.blank_issues_enabled).toBe(false);
    expect(config.contact_links[0].url).toBe(
      "https://github.com/oscharko-dev/Keiko/security/advisories/new",
    );
  });
});

// docs/user-finding-report.md promises the account-free form has the GitHub form's fields, in the
// same order, with the same labels and the same dropdown and checkbox values, so a maintainer can
// transfer a report field for field. Both sides are read from their files; neither restates the
// other.
const accountFreeFormPath = join(templatesDir, "../../docs/user-finding-report.md");

function formFields(form) {
  return form.body
    .filter((element) => element.type !== "markdown")
    .map((element) => ({
      label: element.attributes.label,
      values:
        element.type === "dropdown"
          ? element.attributes.options
          : element.type === "checkboxes"
            ? element.attributes.options.map((option) => option.label)
            : [],
    }));
}

function accountFreeFields(markdown) {
  const block = /```markdown\n([\s\S]*?)\n```/.exec(markdown)?.[1] ?? "";
  return block
    .split(/^## /m)
    .slice(1)
    .map((section) => {
      const [label = "", ...rest] = section.split("\n");
      const body = rest.join("\n");
      const oneOf = /<!-- (?:[^<]*?\. )?One of: ([\s\S]*?)\. -->/.exec(body)?.[1];
      const checked = [...body.matchAll(/^- \[ \] (.+)$/gm)].map((match) => match[1]);
      return {
        label: label.trim(),
        values: oneOf === undefined ? checked : oneOf.split(/;\s*/),
      };
    });
}

describe("account-free user-finding form", () => {
  const form = parseForm(readFileSync(join(templatesDir, "user_finding.yml"), "utf8"));
  const markdown = readFileSync(accountFreeFormPath, "utf8");

  it("matches the GitHub form field for field, with the same values", () => {
    expect(accountFreeFields(markdown)).toEqual(formFields(form));
  });

  it.each([
    ["a renamed field", (text) => text.replace("## Expected result", "## Expected outcome")],
    ["a dropped option", (text) => text.replace("Voice; ", "")],
    ["a reworded checkbox", (text) => text.replace("- [ ] This report", "- [ ] The report")],
  ])("detects %s", (_label, mutate) => {
    const mutated = mutate(markdown);
    expect(mutated).not.toBe(markdown);
    expect(accountFreeFields(mutated)).not.toEqual(formFields(form));
  });
});
