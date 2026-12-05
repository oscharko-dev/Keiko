import { isGitObjectId } from "@oscharko-dev/keiko-contracts/runtime/git-repository";
import { foldToolOperationName } from "@oscharko-dev/keiko-contracts/runtime/governed-tool-catalog";
import { JIRA_MUTATION_OPERATIONS } from "@oscharko-dev/keiko-contracts/runtime/atlassian-connectors";
import { canonicalise } from "@oscharko-dev/keiko-security/hashing";
import {
  GITHUB_REVIEW_WORKFLOW,
  githubPullVerificationRequest,
  resolveGitHubRepository,
  type GitHubReviewSubmitPorts,
} from "@oscharko-dev/keiko-connectors/github-provider";
import { jiraPullLinkCallAllowed, type planJiraPullLink } from "./jiraPullLink.js";
type Plan = ReturnType<typeof planJiraPullLink>;
type Links = Extract<NonNullable<Plan>, { kind: "links" }>;
type Call = Parameters<typeof jiraPullLinkCallAllowed>[1];
const MUTATIONS = new Set([
  ...JIRA_MUTATION_OPERATIONS.map(foldToolOperationName),
  ...GITHUB_REVIEW_WORKFLOW.filter(({ risk }) => risk === "write").map(({ name }) =>
    foldToolOperationName(name),
  ),
  "github_write",
]);
function object(value: unknown): Readonly<Record<string, unknown>> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Readonly<Record<string, unknown>>)
    : undefined;
}

function matchesPull(body: unknown, plan: Links): boolean {
  const row = object(body);
  if (
    row?.number !== plan.number ||
    typeof row.id !== "number" ||
    !Number.isSafeInteger(row.id) ||
    row.id <= 0
  )
    return false;
  return (
    object(object(row.base)?.repo)?.id === plan.repositoryId && isGitObjectId(object(row.head)?.sha)
  );
}

/** This private check returns a boolean only. Native GitHub content never enters the Jira tool input. */
export async function verifyJiraLinkPull(
  plan: Links,
  read: GitHubReviewSubmitPorts["read"],
): Promise<boolean> {
  const repository = resolveGitHubRepository(plan.scope, plan.repository);
  if (repository?.id !== plan.repositoryId) return false;
  const response = await read(githubPullVerificationRequest(repository, plan.number));
  if (response.kind !== "response" || response.status !== 200 || response.truncated === true)
    return false;
  return matchesPull(response.body, plan);
}

function matchesRemote(item: unknown, plan: Links): boolean {
  const row = object(item);
  const snapshot = object(row?.reviewSnapshot);
  if (row?.reviewSnapshotAvailable !== true || !snapshot || typeof snapshot.id !== "string")
    return false;
  const { id: _id, ...value } = snapshot;
  return canonicalise(value) === canonicalise(plan.value);
}

interface LinkSequence {
  readonly allows: (call: Call) => Promise<boolean>;
  readonly observeJiraLinks: (issue: unknown, data: unknown) => void;
  readonly jiraSettled: (succeeded: boolean) => void;
}

type JiraState = "unread" | "observed" | "pending" | "published" | "verified" | "stopped";
function observedState(data: unknown, plan: Links, previous: JiraState): JiraState {
  const row = object(data);
  if (
    row?.outcome !== "succeeded" ||
    row.issueKey !== plan.issueKey ||
    typeof row.issueId !== "string" ||
    !/^[1-9]\d*$/u.test(row.issueId)
  )
    return "unread";
  const items = Array.isArray(row.items) ? row.items : [row];
  if (items.some((item) => matchesRemote(item, plan))) return "verified";
  return previous === "published" ? previous : "observed";
}

function expectedMutation(call: Call, jira: JiraState): boolean {
  if (call.name === "jira_upsert_remote_link") return jira === "observed";
  const op = call.arguments.operation;
  return (
    call.name === "github_write" &&
    typeof op === "string" &&
    foldToolOperationName(op) === "github_comment_issue" &&
    jira === "verified"
  );
}

/** This state exists for one accepted turn and advances only on native, catalog-bound responses. */
export function createJiraPullLinkSequence(
  plan: Plan,
  verifyPull: (links: Links) => Promise<boolean>,
): LinkSequence {
  let jira: JiraState = "unread";
  return {
    allows: async (call): Promise<boolean> => {
      if (!plan) return true;
      if (!jiraPullLinkCallAllowed(plan, call)) return false;
      if (!MUTATIONS.has(call.name)) return true;
      if (plan.kind !== "links" || !expectedMutation(call, jira) || !(await verifyPull(plan)))
        return false;
      if (call.name === "jira_upsert_remote_link") jira = "pending";
      return true;
    },
    observeJiraLinks: (issue, data): void => {
      if (
        plan?.kind === "links" &&
        issue === plan.issueKey &&
        jira !== "stopped" &&
        jira !== "pending"
      )
        jira = observedState(data, plan, jira);
    },
    jiraSettled: (succeeded): void => {
      if (jira === "pending") jira = succeeded ? "published" : "stopped";
    },
  };
}
