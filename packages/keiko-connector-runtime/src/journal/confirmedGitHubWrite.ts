import { canonicalise, sha256Hex } from "@oscharko-dev/keiko-security/hashing";
import type { ManagedMcpToolResult } from "@oscharko-dev/keiko-contracts/runtime/managed-mcp";
import {
  gitHubReleaseAssetsPreview,
  gitHubReleaseNotesPreview,
  type GitHubMutationConfirmation,
} from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import {
  nativeRefusalStatus,
  previewGitHubBranchDeletion,
  type GitHubBranchDeletionPin,
  executeGitHubMutation,
  gitHubCreationReceipt,
  verifyGitHubCreationReceipt,
  executeGitHubMerge,
  previewGitHubMerge,
  inspectGitHubIssueState,
  previewGitHubIssueRemovals,
  previewGitHubPullTemplate,
  previewGitHubRelease,
  previewGitHubRerun,
  wereReleaseNotesGenerated,
  type GitHubEverydayWriteInput,
  type GitHubReleasePin,
  type GitHubRerunPin,
  type GitHubMergePin,
  type GitHubReviewJournal,
  type GitHubReviewSubmitPorts,
} from "@oscharko-dev/keiko-connectors/github-provider";
import type { ChatToolMutationStore } from "./chatToolMutationTypes.js";
import { confirmedGitHubWriteMessage } from "./confirmedGitHubWriteMessages.js";

type Guard = Pick<GitHubReviewSubmitPorts, "current" | "consume">;
type Transport = Pick<GitHubReviewSubmitPorts, "read" | "write" | "current" | "failureLog"> & {
  readonly requireThreadReply?: boolean;
};
interface Prepared {
  readonly confirmation: GitHubMutationConfirmation;
  readonly branch?: GitHubBranchDeletionPin;
  readonly pin?: GitHubMergePin;
  readonly release?: GitHubReleasePin;
  readonly rerun?: GitHubRerunPin;
}
export interface ConfirmedGitHubWriteSession {
  readonly requireThreadReply?: boolean;
  readonly failureLog: GitHubReviewSubmitPorts["failureLog"];
  /** Supplied by a host that verified an explicit, current human-authored merge command. */
  readonly requestedMerge?: boolean;
  /** Chat supplies a journal scoped to the new human turn and the attempt it observed. */
  readonly issueDecisionJournal?: (decision: {
    readonly priorChatId: string;
    readonly priorTurnRef: string;
    readonly effect: string;
  }) => GitHubReviewJournal | undefined;
  readonly journal: GitHubReviewJournal;
  readonly store: ChatToolMutationStore;
  readonly read: Transport["read"];
  readonly confirm: (
    preview: GitHubMutationConfirmation,
    requireDecision?: boolean,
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
      message: confirmedGitHubWriteMessage(input.operation, reason),
    },
  };
}

async function prepareBranchDeletion(
  input: GitHubEverydayWriteInput,
  session: ConfirmedGitHubWriteSession,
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

/**
 * Publishing is public: the card shows the draft as it becomes public (title, pre-release flag, notes,
 * the commit its tag names, the files it makes downloadable and whether it becomes the latest
 * release), and the exact draft, files included, is read again before dispatch.
 */
async function prepareRelease(
  input: GitHubEverydayWriteInput,
  session: ConfirmedGitHubWriteSession,
  confirmation: GitHubMutationConfirmation,
): Promise<Prepared | ManagedMcpToolResult> {
  const release = await previewGitHubRelease(input.binding, input.arguments, session.read);
  if ("reason" in release) return refusal(input, release.reason);
  const { id, tag, target, commit, tagExists, title, prerelease, body, assets } = release;
  const shown = {
    id,
    tag,
    target,
    commit,
    tagExists,
    title,
    prerelease,
    ...gitHubReleaseNotesPreview(body),
    ...gitHubReleaseAssetsPreview(assets),
    becomesLatest: !prerelease,
  };
  return { release, confirmation: { ...confirmation, release: shown } };
}

/**
 * The card names the workflow, event, attempt and head of the run it will run again, read from
 * GitHub now. The same attempt and head must still hold at dispatch, and the attempt is part of the
 * journal key: an earlier unknown outcome of an older attempt never blocks a later one.
 */
async function prepareRerun(
  input: GitHubEverydayWriteInput,
  session: ConfirmedGitHubWriteSession,
  confirmation: GitHubMutationConfirmation,
): Promise<Prepared | ManagedMcpToolResult> {
  const preview = await previewGitHubRerun(session.read, input.repository.id, input.arguments);
  if ("reason" in preview) return refusal(input, preview.reason);
  return { rerun: preview.pin, confirmation: { ...confirmation, rerun: preview.rerun } };
}

/** Advisory only: a read that fails says "unavailable" on the card and never stops the creation. */
async function pullTemplateAdvisory(
  input: GitHubEverydayWriteInput,
  session: ConfirmedGitHubWriteSession,
): ReturnType<typeof previewGitHubPullTemplate> {
  try {
    return await previewGitHubPullTemplate(input, session.read);
  } catch (error) {
    session.failureLog.record(error);
    return { pullTemplate: { state: "unavailable" } };
  }
}

/** A draft whose notes are generated notes Keiko showed says so; the fact is computed, never claimed. */
function draftConfirmation(
  input: GitHubEverydayWriteInput,
  confirmation: GitHubMutationConfirmation,
): GitHubMutationConfirmation {
  const { body } = input.arguments;
  return typeof body === "string" && wereReleaseNotesGenerated(input.repository.id, body)
    ? { ...confirmation, notesGenerated: true }
    : confirmation;
}

async function prepare(
  input: GitHubEverydayWriteInput,
  session: ConfirmedGitHubWriteSession,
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
  // Advisory only: the card says whether the body keeps the repository template's headings.
  if (operation === "github.create-pull-request")
    return { confirmation: { ...confirmation, ...(await pullTemplateAdvisory(input, session)) } };
  if (operation === "github.delete-branch")
    return prepareBranchDeletion(input, session, confirmation);
  if (operation === "github.publish-release") return prepareRelease(input, session, confirmation);
  if (operation === "github.rerun-failed-jobs") return prepareRerun(input, session, confirmation);
  if (operation === "github.create-release")
    return { confirmation: draftConfirmation(input, confirmation) };
  if (operation !== "github.merge-pull-request") return { confirmation };
  return prepareMerge(input, session, confirmation);
}

async function prepareMerge(
  input: GitHubEverydayWriteInput,
  session: ConfirmedGitHubWriteSession,
  confirmation: GitHubMutationConfirmation,
): Promise<Prepared | ManagedMcpToolResult> {
  if (session.requestedMerge !== true) return refusal(input, "confirmation-required");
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
  session: ConfirmedGitHubWriteSession,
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
    approvedRelease: prepared.release,
    approvedRerun: prepared.rerun,
    signal: input.signal,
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
  session: ConfirmedGitHubWriteSession,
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
  session: ConfirmedGitHubWriteSession,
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

function previousEffect(session: ConfirmedGitHubWriteSession, key: string): string | undefined {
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
  session: ConfirmedGitHubWriteSession,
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

function recoveryJournal(
  session: ConfirmedGitHubWriteSession,
  key: string,
): GitHubReviewJournal | undefined {
  const prior = session.store.find(key);
  if (prior === undefined || !session.journal.owns(key)) return undefined;
  return session.issueDecisionJournal?.({
    priorChatId: prior.chatId,
    priorTurnRef: prior.turnRef,
    effect: key,
  });
}

async function confirmIssueState(
  input: GitHubEverydayWriteInput,
  prepared: Prepared,
  session: ConfirmedGitHubWriteSession,
  issueId: number,
): Promise<Guard | { readonly reason: string }> {
  const guard = await session.confirm(prepared.confirmation, true);
  if ("reason" in guard) return guard;
  if (!guard.current()) return { reason: "approval-stale" };
  const current = await inspectGitHubIssueState(input, session.read);
  if (!("id" in current) || current.id !== issueId || current.matches)
    return { reason: "approval-stale" };
  return guard;
}

/** Chat can offer a new issue state assignment after a lost response. Preserve the uncertain
 * outcome in history. Read before presenting the card and once more after approval. */
async function resolveIssueState(
  input: GitHubEverydayWriteInput,
  prepared: Prepared,
  session: ConfirmedGitHubWriteSession,
  key: string,
): Promise<ManagedMcpToolResult> {
  const journal = recoveryJournal(session, key);
  if (!onlyIssueState(input) || journal === undefined || journal.check(key) !== undefined)
    return refusal(input, "outcome-unknown");
  try {
    const observed = await inspectGitHubIssueState(input, session.read);
    if ("reason" in observed) return refusal(input, observed.reason);
    if (observed.matches) return refusal(input, "issue-state-present");
    const guard = await confirmIssueState(input, prepared, session, observed.id);
    if ("reason" in guard) return refusal(input, guard.reason);
    return await dispatchConfirmed(input, prepared, { ...session, journal }, key, guard);
  } catch (error) {
    session.failureLog.record(error);
    return refusal(input, "outcome-unknown");
  }
}

function onlyIssueState(input: GitHubEverydayWriteInput): boolean {
  return (
    input.operation === "github.update-issue" &&
    (input.arguments.state === "open" || input.arguments.state === "closed") &&
    Object.keys(input.arguments).every((field) => ["repository", "number", "state"].includes(field))
  );
}

export async function executeConfirmedGitHubWrite(
  input: GitHubEverydayWriteInput,
  session: ConfirmedGitHubWriteSession,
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
      ...(prepared.release ? { release: prepared.release.digest } : {}),
      ...(prepared.rerun ? { rerun: prepared.rerun } : {}),
    }),
  );
  const conflict = previousEffect(session, key);
  if (
    (conflict === "outcome-unknown" || conflict === "identity-conflict") &&
    input.operation === "github.update-issue"
  )
    return resolveIssueState(input, prepared, session, key);
  if (conflict !== undefined) return reconcileCreation(input, session, key, conflict);
  const guard = await session.confirm(prepared.confirmation);
  if ("reason" in guard) return refusal(input, guard.reason);
  return dispatchConfirmed(input, prepared, session, key, guard);
}
