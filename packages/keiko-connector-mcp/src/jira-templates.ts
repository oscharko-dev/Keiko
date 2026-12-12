import {
  jiraIssueTemplateLabel,
  jiraTemplateForInstance,
  parseJiraIssueTemplate,
  type JiraIssueTemplate,
} from "@oscharko-dev/keiko-contracts/runtime/atlassian-connectors";
import type { ConnectorTemplate } from "@oscharko-dev/keiko-mcp";
import { canonicalise, sha256Hex } from "@oscharko-dev/keiko-security/hashing";
import { localTemplates } from "./local-templates.js";
import type { JiraConfig } from "./config.js";

interface LoadedTemplates {
  readonly templates: readonly JiraIssueTemplate[];
  readonly unreadable: number;
  readonly unreadableNames: readonly string[];
  readonly prompts: readonly ConnectorTemplate[];
  readonly digest: string;
}

export function jiraTemplates(
  config: JiraConfig,
  protect: (text: string) => void,
  recordRefusal: () => void,
): LoadedTemplates {
  const inputs = localTemplates(config.templateDirectory, protect, recordRefusal);
  const templates: JiraIssueTemplate[] = [];
  const prompts: ConnectorTemplate[] = [];
  const unreadableNames: string[] = [];
  for (const input of inputs) {
    const parsed = "markdown" in input ? parseJiraIssueTemplate(input.markdown) : undefined;
    if (parsed?.ok !== true || !("markdown" in input)) {
      if ("markdown" in input) recordRefusal();
      protect(input.name);
      unreadableNames.push(input.name);
      continue;
    }
    templates.push(jiraTemplateForInstance(parsed.template, config.url));
    prompts.push({
      identity: input.digest,
      title: jiraIssueTemplateLabel(parsed.template),
      markdown: input.markdown,
    });
  }
  return {
    templates,
    unreadable: unreadableNames.length,
    unreadableNames,
    prompts,
    digest: sha256Hex(
      canonicalise(inputs.map((input) => ("digest" in input ? input.digest : input.name))),
    ),
  };
}
