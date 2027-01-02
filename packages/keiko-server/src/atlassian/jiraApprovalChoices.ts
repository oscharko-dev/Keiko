import {
  isJiraApprovalChoices,
  isJiraApprovalProjectName,
  JIRA_APPROVAL_NAMES_MAX,
  type JiraApprovalChoices,
  type JiraFieldMetadata,
  type JiraFieldReference,
} from "@oscharko-dev/keiko-contracts/runtime/atlassian-connectors";

function identity(value: unknown): string[] {
  if (typeof value === "string" || (typeof value === "number" && Number.isSafeInteger(value)))
    return [String(value)];
  return [];
}

function selected(value: unknown): string[] {
  if (typeof value !== "object" || value === null) return identity(value);
  if (Array.isArray(value)) return [];
  if (Object.hasOwn(value, "child")) {
    const child: unknown = Reflect.get(value, "child");
    return [
      ...identity(Reflect.get(value, "id")),
      ...identity(
        typeof child === "object" && child !== null ? Reflect.get(child, "id") : undefined,
      ),
    ];
  }
  if (Object.keys(value).length !== 1) return [];
  return identity(
    Reflect.get(value, "id") ?? Reflect.get(value, "accountId") ?? Reflect.get(value, "name"),
  );
}

function displayName(choices: readonly JiraFieldReference[], id: string, sprint: boolean): string {
  const matches = choices.filter((choice) =>
    sprint
      ? choice.id === id
      : [choice.id, choice.accountId, choice.name, choice.label].includes(id),
  );
  const label = matches[0]?.label ?? matches[0]?.name;
  if (matches.length !== 1 || !isJiraApprovalProjectName(label)) return id;
  return choices.filter((choice) => (choice.label ?? choice.name) === label).length === 1
    ? label
    : id;
}

function choicesOf(
  field: JiraFieldMetadata,
  ids: readonly string[],
): readonly JiraFieldReference[] {
  const values = field.reviewChoices ?? field.allowedValues ?? [];
  const parent = values.find((choice) => choice.id === ids[0]);
  return parent?.children === undefined ? values : [...values, ...parent.children];
}

function references(field: JiraFieldMetadata): boolean {
  return (
    ["option", "options", "user", "users"].includes(field.kind) || field.sprintReference === true
  );
}

/** One call only. Never copy the full directory or Jira's unused options onto a card. */
export function approvalChoices(redact: (text: string) => unknown = (text) => text): {
  readonly collect: (fields: readonly JiraFieldMetadata[], values: unknown) => void;
  readonly snapshot: () => JiraApprovalChoices;
} {
  const rows = new Map<string, readonly [string, string, string]>();
  function keep(field: string, id: string, label: string): void {
    if (!isJiraApprovalProjectName(id) || !isJiraApprovalProjectName(field)) return;
    const key = JSON.stringify([field, id]);
    if (rows.size >= JIRA_APPROVAL_NAMES_MAX && !rows.has(key)) return;

    const prior = rows.get(key);
    const row = [field, id, prior === undefined || prior[2] === label ? label : id] as const;
    if (isJiraApprovalChoices([row]) && redact(id) === id && redact(row[2]) === row[2])
      rows.set(key, row);
  }
  return {
    collect(fields, values): void {
      if (typeof values !== "object" || values === null) return;
      for (const field of fields.filter(references)) {
        const raw: unknown = Reflect.get(values, field.id);
        const ids = Array.isArray(raw) ? raw.flatMap(selected) : selected(raw);
        const choices = choicesOf(field, ids);
        for (const id of ids) {
          keep(field.id, id, displayName(choices, id, field.sprintReference === true));
        }
      }
    },
    snapshot: () => [...rows.values()],
  };
}
