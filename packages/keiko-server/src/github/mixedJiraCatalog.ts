import type { ToolDefinition } from "@oscharko-dev/keiko-contracts";
import { jiraToolsForIdentities } from "../atlassian/jiraDiscoveryComposition.js";
import type { CatalogConsumer } from "../tool-catalog/catalogToolPorts.js";
import type { ManagedProviderCatalog } from "../tool-catalog/managedProviderCatalog.js";

const DISCOVER_WHEN_MIXED = [
  "jira.draft",
  "jira.draft-stage",
  "jira.draft-batch",
  "jira.report",
  "jira.create",
  "jira.edit",
  "jira.create-fields",
  "jira.edit-fields",
  "jira.issue-types",
  "jira.assignable-users",
];

const MIXED_HIDDEN_ALIASES = new Set(
  DISCOVER_WHEN_MIXED.map((name) => name.replace(/[.-]/gu, "_")),
);

/** Leave these larger schemas behind Jira's existing discovery for a mixed turn. */
export function mixedJiraCatalog<Consumer extends CatalogConsumer>(
  catalog: ManagedProviderCatalog<Consumer>,
  isMixed: boolean,
  selected?: readonly string[],
): ManagedProviderCatalog<Consumer> {
  if (!isMixed || catalog.omitting === undefined) return catalog;
  const retained = selected === undefined ? [] : jiraToolsForIdentities(selected);
  return catalog.omitting(DISCOVER_WHEN_MIXED.filter((name) => !retained.includes(name)));
}

export function mixedJiraDefinitions(
  definitions: readonly ToolDefinition[],
): readonly ToolDefinition[] {
  return definitions.filter(({ name }) => !MIXED_HIDDEN_ALIASES.has(name));
}
