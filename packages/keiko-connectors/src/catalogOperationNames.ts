/**
 * The form two names of one operation share: the dotted registry name and its underscore form
 * (`jira.issue-types`, `jira_issue_types`) name the same operation.
 */
export function operationNameKey(tool: string): string {
  return tool.replace(/[.-]/gu, "_");
}

/** Exact spellings win. An ambiguous normalized spelling never chooses an operation. */
export function resolveNamedOperation<
  T extends { readonly identity: string; readonly tool: string },
>(listed: readonly T[], entry: string): T | undefined {
  const exact = listed.filter((definition) => definition.tool === entry);
  if (exact.length > 0) return exact.length === 1 ? exact[0] : undefined;
  const named = listed.filter((definition) => operationNameKey(definition.tool) === entry);
  return named.length === 1 ? named[0] : undefined;
}
