import { approvalChoices } from "../atlassian/jiraApprovalChoices.js";
import type {
  CodingWorkbenchNativeJiraNames,
  CodingWorkbenchNativeJiraWriteReview,
} from "@oscharko-dev/keiko-contracts";
import type { CatalogJsonObject } from "@oscharko-dev/keiko-contracts/runtime/governed-tool-catalog";
import { jiraOperationNameKey } from "../atlassian/jiraDiscoveryComposition.js";

const MAX_NAMES = 64;
const MAX_NAME_CHARS = 256;

type Family = "projects" | "issueTypes" | "fields";

/** The reads whose result names the ids a write later uses, as Chat's card reads them. */
const FAMILY_OF_READ: Readonly<Record<string, Family>> = {
  [jiraOperationNameKey("jira.projects")]: "projects",
  [jiraOperationNameKey("jira.issue-types")]: "issueTypes",
  [jiraOperationNameKey("jira.create-fields")]: "fields",
};

const SINGLE_PROJECT_READ = jiraOperationNameKey("jira.project");

/** One project read answers with the project's own id, key and name at the top. */
function projectEntry(data: CatalogJsonObject): readonly (readonly [string, string])[] {
  const { projectId, projectKey, projectName } = data;
  if (typeof projectId !== "string" || typeof projectName !== "string") return [];
  const shown = typeof projectKey === "string" ? `${projectName} (${projectKey})` : projectName;
  return [[projectId, shown.slice(0, MAX_NAME_CHARS)]];
}

/**
 * What Jira called the ids this run has read so far, per family: the same facts Chat's approval
 * card takes from the conversation's completed reads. Bounded; a later read of an id wins.
 */
export interface CodingJiraRunNames {
  readonly startReview?: (request: object) => ReturnType<typeof approvalChoices>["collect"];
  readonly note: (tool: string, data: CatalogJsonObject) => void;
  readonly review: (call: {
    readonly request?: object;
    readonly tool: string;
    readonly arguments: CatalogJsonObject;
  }) => CodingWorkbenchNativeJiraWriteReview;
}

function entriesOf(
  family: Family,
  data: CatalogJsonObject,
): readonly (readonly [string, string])[] {
  const items = data.items;
  if (!Array.isArray(items)) return [];
  return items.flatMap((item): readonly (readonly [string, string])[] => {
    if (typeof item !== "object" || item === null || Array.isArray(item)) return [];
    const { id, name, key } = item as Record<string, unknown>;
    if (typeof id !== "string" || typeof name !== "string") return [];
    const shown = family === "projects" && typeof key === "string" ? `${name} (${key})` : name;
    return [[id, shown.slice(0, MAX_NAME_CHARS)]];
  });
}

function bounded(map: ReadonlyMap<string, string>): CodingWorkbenchNativeJiraNames {
  return [...map].slice(-MAX_NAMES);
}

export function createCodingJiraRunNames(): Required<CodingJiraRunNames> {
  const known: Record<Family, Map<string, string>> = {
    projects: new Map(),
    issueTypes: new Map(),
    fields: new Map(),
  };
  const previews = new WeakMap<object, ReturnType<typeof approvalChoices>>();
  return {
    startReview(request): ReturnType<typeof approvalChoices>["collect"] {
      const preview = approvalChoices();
      previews.set(request, preview);
      return preview.collect;
    },
    note: (tool, data): void => {
      const key = jiraOperationNameKey(tool);
      const family = key === SINGLE_PROJECT_READ ? "projects" : FAMILY_OF_READ[key];
      if (family === undefined) return;
      const entries = key === SINGLE_PROJECT_READ ? projectEntry(data) : entriesOf(family, data);
      for (const [id, name] of entries) {
        known[family].delete(id);
        known[family].set(id, name);
      }
    },
    review: (call) => ({
      tool: call.tool,
      input: call.arguments,
      names: {
        projects: bounded(known.projects),
        issueTypes: bounded(known.issueTypes),
        fields: bounded(known.fields),
        ...(call.request === undefined
          ? {}
          : { choices: previews.get(call.request)?.snapshot() ?? [] }),
      },
    }),
  };
}
