import { canonicalise, sha256Hex } from "@oscharko-dev/keiko-security/hashing";
import type { ManagedMcpToolResult } from "@oscharko-dev/keiko-contracts/runtime/managed-mcp";
import type { GitHubMutationConfirmation } from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import {
  parseGitHubPullLink,
  nativeRefusalStatus,
  previewGitHubBranchDeletion,
  type GitHubBranchDeletionPin,
  executeGitHubMutation,
  gitHubCreationReceipt,
  verifyGitHubCreationReceipt,
  executeGitHubMerge,
  previewGitHubMerge,
  previewGitHubIssueRemovals,
  type GitHubEverydayWriteInput,
  type GitHubMergePin,
  type GitHubReviewJournal,
  type GitHubReviewSubmitPorts,
} from "@oscharko-dev/keiko-connectors/github-provider";
import type { ChatToolMutationStore } from "../store/chatToolMutationTypes.js";
import { hasGitHubProhibition } from "./reviewIntent.js";

type Guard = Pick<GitHubReviewSubmitPorts, "current" | "consume">;
type Transport = Pick<GitHubReviewSubmitPorts, "read" | "write" | "current" | "failureLog"> & {
  readonly requireThreadReply?: boolean;
};
interface Prepared {
  readonly confirmation: GitHubMutationConfirmation;
  readonly branch?: GitHubBranchDeletionPin;
  readonly pin?: GitHubMergePin;
}
interface ChatWriteSession {
  readonly requireThreadReply?: boolean;
  readonly failureLog: GitHubReviewSubmitPorts["failureLog"];
  readonly text: string;
  readonly journal: GitHubReviewJournal;
  readonly store: ChatToolMutationStore;
  readonly read: Transport["read"];
  readonly confirm: (
    preview: GitHubMutationConfirmation,
  ) => Promise<Guard | { readonly reason: string }>;
  readonly write: (
    query: Parameters<Transport["write"]>[0],
    current: Guard["current"],
  ) => ReturnType<Transport["write"]>;
}

function refusal(
  input: GitHubEverydayWriteInput,
  reason: string,
  blockers?: readonly string[],
): ManagedMcpToolResult {
  return {
    isError: true,
    data: {
      operation: input.operation,
      outcome: "refused",
      reason,
      ...(blockers === undefined ? {} : { blockers }),
    },
  };
}

const POLITE = /^(?:(?:please|bitte|can you|could you|would you|kannst du|würdest du)\s+){1,2}/iu;
const PULL_NOUN = /^(?:(?:the|den|diesen)\s+)?(?:pull[ -]?request|pr)\s*/iu;

const MERGE_LOCATION = /^(?:in|im|on|of|von|aus)\s+([\w.-]+\/[\w.-]+)(?:\s+|$)/u;
const MERGE_METHOD =
  /^(?:using|with|via|mit|as|als) (?:a |einem )?(squash|rebase|merge(?:[ -]commit)?)(?:[ -]merge)?(?:\s+|$)/u;

function normalizedMergeMethod(method: string | undefined): string | undefined {
  return method?.startsWith("merge") === true ? "merge-commit" : method;
}

function mergeQualifiers(text: string): string {
  const words = text.trim().toLowerCase().split(/\s+/u);
  const last = words.at(-1);
  if (last === "zusammen" || last === "bitte" || last === "please") words.pop();
  return words.join(" ");
}

/** A command can name its repository and strategy in either order. Consume each qualifier once. */
function mergeSuffix(text: string, input: GitHubEverydayWriteInput): boolean {
  let suffix = mergeQualifiers(text);
  const slug = `${input.repository.owner}/${input.repository.name}`.toLowerCase();
  const location = MERGE_LOCATION.exec(suffix);
  if (location !== null) {
    if (location[1] !== slug) return false;
    suffix = suffix.slice(location[0].length);
  }
  const method = MERGE_METHOD.exec(suffix);
  if (method !== null) {
    if (normalizedMergeMethod(method[1]) !== input.arguments.strategy) return false;
    suffix = suffix.slice(method[0].length);
  }
  if (suffix === "") return true;
  if (location !== null || method === null) return false;
  const last = MERGE_LOCATION.exec(suffix);
  return last?.[1] === slug && last[0] === suffix;
}

/** A merge starts with an affirmative human command and its exact numbered PR, in this turn. */
export function requestedMerge(text: string, input: GitHubEverydayWriteInput): boolean {
  const command = text
    .trim()
    .replace(POLITE, "")
    .replace(/[.!?]$/u, "");
  if (hasGitHubProhibition(command.toLowerCase())) return false;
  const verb = /^(?:(squash|rebase)[ -])?(?:merge(?: bitte)?|führe|merg bitte)\s+/iu.exec(command);
  if (
    verb === null ||
    (verb[1] !== undefined && verb[1].toLowerCase() !== input.arguments.strategy)
  )
    return false;
  const target = command.slice(verb[0].length).replace(PULL_NOUN, "");
  const [reference, ...rest] = target.split(/\s+/u);
  return (
    reference !== undefined &&
    matchesMergeTarget(reference, input) &&
    mergeSuffix(rest.join(" "), input)
  );
}

function matchesMergeTarget(reference: string, input: GitHubEverydayWriteInput): boolean {
  const slug = `${input.repository.owner}/${input.repository.name}`.toLowerCase();
  const link = parseGitHubPullLink(reference, input.binding.endpoints);
  if (link !== undefined) return link.repository === slug && link.number === input.arguments.number;
  const target = /^(?:([\w.-]+\/[\w.-]+)#|#?)([1-9]\d{0,14})$/u.exec(reference);
  return (
    target !== null &&
    Number(target[2]) === input.arguments.number &&
    (target[1] === undefined || target[1].toLowerCase() === slug)
  );
}

async function prepareBranchDeletion(
  input: GitHubEverydayWriteInput,
  session: ChatWriteSession,
  confirmation: GitHubMutationConfirmation,
): Promise<Prepared | ManagedMcpToolResult> {
  const branch = await previewGitHubBranchDeletion(input.binding, input.arguments, session.read);
  if ("reason" in branch) return refusal(input, branch.reason);
  return {
    branch,
    confirmation: {
      ...confirmation,
      branchDeletion: { headSha: branch.headSha, openPullCount: branch.openPullCount },
    },
  };
}

async function prepare(
  input: GitHubEverydayWriteInput,
  session: ChatWriteSession,
): Promise<Prepared | ManagedMcpToolResult> {
  const { operation, repository } = input;
  const confirmation = {
    operation,
    repository: `${repository.owner}/${repository.name}`,
    repositoryId: repository.id,
  };
  if (operation === "github.update-issue") {
    const changes = await previewGitHubIssueRemovals(input, session.read);
    return "reason" in changes
      ? refusal(input, changes.reason)
      : { confirmation: { ...confirmation, ...changes } };
  }
  if (operation === "github.delete-branch")
    return prepareBranchDeletion(input, session, confirmation);
  if (operation !== "github.merge-pull-request") return { confirmation };
  if (!requestedMerge(session.text, input)) return refusal(input, "confirmation-required");
  const ready = await previewGitHubMerge(input.binding, input.arguments, session.read);
  if ("reason" in ready) return refusal(input, ready.reason);
  if (!ready.readiness.mergeable)
    return refusal(
      input,
      "merge-blocked",
      ready.readiness.blockers.map(({ code }) => code),
    );
  const { pin } = ready;
  return {
    pin,
    confirmation: {
      ...confirmation,
      merge: {
        number: pin.number,
        headSha: pin.head,
        baseSha: pin.base,
        baseRef: pin.baseRef,
        strategy: pin.strategy,
      },
    },
  };
}

function transport(
  session: ChatWriteSession,
  guard: Guard,
  key: string,
  onDispatch: GitHubEverydayWriteInput["onDispatch"],
): {
  readonly ports: Transport;
  readonly started: () => boolean;
  readonly notDispatched: () => boolean;
  readonly rejectedStatus: () => number | undefined;
} {
  let started = false;
  let notDispatched = false;
  let rejectedStatus: number | undefined;
  return {
    started: () => started,
    notDispatched: () => notDispatched,
    rejectedStatus: () => rejectedStatus,
    ports: {
      current: guard.current,
      failureLog: session.failureLog,
      read: session.read,
      requireThreadReply: session.requireThreadReply === true,
      write: async (request): ReturnType<Transport["write"]> => {
        if (started || session.journal.begin(key, guard.consume) !== undefined)
          return { kind: "cancelled", notDispatched: true };
        started = true;
        onDispatch?.(true);
        const response = await session.write(request, guard.current);
        const creation = gitHubCreationReceipt(request, response);
        if (creation) session.store.acknowledgeMcp(key, true, creation.id, creation.number);
        notDispatched = "notDispatched" in response && response.notDispatched;
        if (response.kind === "response") rejectedStatus = nativeRefusalStatus(response);
        if (notDispatched || rejectedStatus !== undefined) onDispatch?.(false);
        return response;
      },
    },
  };
}

async function execute(
  input: GitHubEverydayWriteInput,
  prepared: Prepared,
  ports: Transport,
): Promise<ManagedMcpToolResult> {
  if (input.operation === "github.merge-pull-request") {
    if (prepared.pin === undefined) return refusal(input, "confirmation-required");
    const result = await executeGitHubMerge(input.binding, input.arguments, prepared.pin, ports);
    if (result.outcome === "unknown") return refusal(input, result.reason);
    if (result.outcome === "refused")
      return refusal(
        input,
        result.reason,
        result.readiness?.blockers.map(({ code }) => code),
      );
    return {
      data: {
        operation: input.operation,
        repository: prepared.confirmation.repository,
        outcome: "completed",
        sha: result.mergeCommit,
        number: prepared.pin.number,
      },
    };
  }
  // GitHub has no compare-and-set precondition for PATCH /issues/{number}. This read narrows
  // the window, but a change made after it returns can still be replaced by the PATCH.
  if (input.operation === "github.update-issue") {
    const changes = await previewGitHubIssueRemovals(input, ports.read);
    if ("reason" in changes) return refusal(input, changes.reason);
    if (canonicalise(changes.issueRemovals) !== canonicalise(prepared.confirmation.issueRemovals))
      return refusal(input, "approval-stale");
  }
  const result = await executeGitHubMutation(input.operation, input.arguments, input.binding, {
    ...ports,
    approvedBranch: prepared.branch,
  });
  return result.outcome === "refused"
    ? refusal(input, result.reason)
    : {
        data: {
          ...result,
          operation: input.operation,
          repository: prepared.confirmation.repository,
        },
      };
}

function settle(
  session: ChatWriteSession,
  key: string,
  dispatch: ReturnType<typeof transport>,
  result: ManagedMcpToolResult,
): void {
  if (!dispatch.started()) return;
  const rejected = dispatch.rejectedStatus();
  if (dispatch.notDispatched())
    session.store.settleManagedNonEffect(key, { kind: "not-dispatched" });
  else if (rejected !== undefined)
    session.store.settleManagedNonEffect(key, { kind: "rejected", status: rejected });
  else if (result.isError === true)
    session.store.settle(
      key,
      session.store.gitHubCreationReceipt(key) ? "succeeded-unconfirmed" : "unknown",
    );
  else {
    session.store.acknowledgeMcp(key, true);
    session.store.settle(key, "succeeded");
  }
}

async function dispatchConfirmed(
  input: GitHubEverydayWriteInput,
  prepared: Prepared,
  session: ChatWriteSession,
  key: string,
  guard: Guard,
): Promise<ManagedMcpToolResult> {
  const dispatch = transport(session, guard, key, input.onDispatch);
  let result: ManagedMcpToolResult;
  try {
    result = await execute(input, prepared, dispatch.ports);
  } catch (error) {
    session.failureLog.record(error);
    result = refusal(input, dispatch.started() ? "outcome-unknown" : "storage-unavailable");
  }
  try {
    settle(session, key, dispatch, result);
    return result;
  } catch (error) {
    session.failureLog.record(error);
    return refusal(input, "outcome-unknown");
  }
}

function previousEffect(session: ChatWriteSession, key: string): string | undefined {
  const conflict = session.journal.check(key);
  if (conflict !== undefined) {
    const prior = session.store.find(key);
    const uncertain =
      prior?.phase === "dispatched" ||
      prior?.phase === "acknowledged" ||
      prior?.outcome === "unknown" ||
      prior?.outcome === "succeeded-unconfirmed";
    return uncertain ? "outcome-unknown" : conflict;
  }
  return undefined;
}

async function reconcileCreation(
  input: GitHubEverydayWriteInput,
  session: ChatWriteSession,
  key: string,
  conflict: string,
): Promise<ManagedMcpToolResult> {
  if (conflict !== "outcome-unknown" || !session.journal.owns(key)) return refusal(input, conflict);
  const receipt = session.store.gitHubCreationReceipt(key);
  if (!receipt) return refusal(input, conflict);
  try {
    if (await verifyGitHubCreationReceipt(input, receipt, session.read)) {
      session.store.acknowledgeManagedReadback(key, receipt);
      return {
        data: {
          operation: input.operation,
          outcome: "completed",
          ...receipt,
          repository: input.repository.owner + "/" + input.repository.name,
        },
      };
    }
  } catch (error) {
    session.failureLog.record(error);
  }
  return refusal(input, "outcome-unknown");
}

export async function executeChatGitHubWrite(
  input: GitHubEverydayWriteInput,
  session: ChatWriteSession,
): Promise<ManagedMcpToolResult> {
  const prepared = await prepare(input, session);
  if ("data" in prepared) return prepared;
  // Authorization is checked on the current Pod. A rename or rebind cannot erase a possible native effect.
  const { repository: _selector, ...fields } = input.arguments;
  const key = sha256Hex(
    canonicalise({
      instance: input.binding.endpoints.restUrl,
      account: input.binding.accountId,
      repositoryId: input.repository.id,
      operation: input.operation,
      fields,
      ...(prepared.pin ? { merge: prepared.confirmation.merge } : {}),
    }),
  );
  const conflict = previousEffect(session, key);
  if (conflict !== undefined) return reconcileCreation(input, session, key, conflict);
  const guard = await session.confirm(prepared.confirmation);
  if ("reason" in guard) return refusal(input, guard.reason);
  return dispatchConfirmed(input, prepared, session, key, guard);
}
