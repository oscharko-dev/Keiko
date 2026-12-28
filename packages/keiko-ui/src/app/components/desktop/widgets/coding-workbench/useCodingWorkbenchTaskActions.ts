"use client";

import type {
  CodingWorkbenchConnectorScope,
  CodingWorkbenchKnowledgeScope,
  CodingWorkbenchMode,
} from "@oscharko-dev/keiko-contracts";

import type { CodingWorkbenchFollowUpInputs } from "@/lib/coding-workbench-runtime-mutations";
import type {
  CodingWorkbenchIssueStartIntent,
  CodingWorkbenchRunContextSelection,
  CodingWorkbenchStartOptions,
} from "@/lib/coding-workbench-runtime-actions";
import type { CodingWorkbenchRuntimeActions } from "@/lib/useCodingWorkbenchRuntime";
import type { TaskComposerActions, TaskStartInputs } from "./CodingWorkbenchSections";
import type { CodingTaskForkSource } from "./useCodingTaskSession";
import type { useCodingWorkbenchIssueIntake } from "./useCodingWorkbenchIssueIntake";
import type { CodingWorkbenchRunWorkspaceBinding } from "./useCodingWorkbenchRunWorkspace";
import type { PromptDeliveryNoticeController } from "./usePromptDeliveryNotice";
import type { HoldDraftWhile } from "./useSentDraftHold";

export interface TaskActionsInput {
  readonly actions: CodingWorkbenchRuntimeActions;
  /** Keeps an older saved draft apart from the submitted text, the issue lookup included. */
  readonly holdDraftWhile: HoldDraftWhile;
  readonly issueIntake: ReturnType<typeof useCodingWorkbenchIssueIntake>;
  readonly runWorkspace: CodingWorkbenchRunWorkspaceBinding;
  /**
   * The repository the Workbench shows, which the start states to the server; the server refuses
   * the start when its active workspace is another folder. Null (nothing shown) starts nothing.
   */
  readonly expectedRoot: string | null;
  /**
   * The branch the Workbench shows that repository on, when its binding names one (#4681): the
   * server refuses the start when a shared Local checkout has since been switched elsewhere.
   */
  readonly expectedBranch?: string | null | undefined;
  readonly promptDelivery: PromptDeliveryNoticeController;
  readonly projectMemoryEnabled: boolean;
  /** The Jira Pod picked in the composer for the next start; absent starts without Jira. */
  readonly jiraPodId?: string | undefined;
  readonly githubPodId?: string | undefined;
  /** The Knowledge Pods switched on in the composer; absent reads none. */
  readonly knowledgeScopes?: readonly CodingWorkbenchKnowledgeScope[] | undefined;
  readonly connectorScopes?: readonly CodingWorkbenchConnectorScope[] | undefined;
  /** The MCP servers selected in the composer for the next start; absent offers every one. */
  readonly mcpServers?: readonly string[] | undefined;
  readonly conversationId: string | undefined;
  /**
   * The fork the person asked for (S03): the start begins a new task from it and continues no
   * conversation.
   */
  readonly fork?: CodingTaskForkSource | null | undefined;
  /** The mode a paused run resumes in; none while the operator cannot resume. */
  readonly resumeMode: CodingWorkbenchMode | null;
}

export interface TaskActions {
  readonly composer: TaskComposerActions;
}

/** What the composer selected for the next run: Project Memory, Pods and MCP servers. */
function selectedRunContext(input: TaskActionsInput): CodingWorkbenchRunContextSelection {
  return {
    projectMemoryEnabled: input.projectMemoryEnabled,
    ...(input.jiraPodId === undefined ? {} : { jiraPodId: input.jiraPodId }),
    ...(input.githubPodId === undefined ? {} : { githubPodId: input.githubPodId }),
    ...(input.knowledgeScopes === undefined ? {} : { knowledgeScopes: input.knowledgeScopes }),
    ...(input.connectorScopes === undefined ? {} : { connectorScopes: input.connectorScopes }),
    ...(input.mcpServers === undefined ? {} : { mcpServers: input.mcpServers }),
  };
}

/** What the first prompt carries beside its text; both fields are absent for the ordinary start. */

// A start states the branch the window shows (#4681) only when its binding names one.
function shownBranch(branch: string | null | undefined): {
  readonly expectedWorkspaceBranch?: string;
} {
  return branch === null || branch === undefined ? {} : { expectedWorkspaceBranch: branch };
}
function startPromptInputs(
  inputs: TaskStartInputs | undefined,
): Pick<CodingWorkbenchStartOptions, "references" | "command" | "mentions"> {
  const references = inputs?.references ?? [];
  return {
    ...(references.length === 0 ? {} : { references }),
    ...(inputs?.command === undefined ? {} : { command: inputs.command }),
    ...(inputs?.mentions === undefined ? {} : { mentions: inputs.mentions }),
  };
}

/** The task a start continues, or the one it forks: never both. */
function startedFrom(
  input: TaskActionsInput,
): Pick<CodingWorkbenchStartOptions, "conversationId" | "fork"> {
  const { fork } = input;
  if (fork === null || fork === undefined) return { conversationId: input.conversationId };
  return {
    fork: {
      taskId: fork.taskId,
      ...(fork.beforeMessageId === undefined ? {} : { beforeMessageId: fork.beforeMessageId }),
    },
  };
}

// Resolves an issue reference in the prompt, then starts the run on the workspace the person is
// looking at. A command turn carries none of an issue's context, so its arguments are never read for
// an issue reference: an empty prompt resets the intake and starts the command as it is.
function beginStart(
  input: TaskActionsInput,
  draft: string,
  inputs: TaskStartInputs | undefined,
): void {
  const { actions, expectedRoot, issueIntake, runWorkspace } = input;
  if (expectedRoot === null) return;
  const submitted = draft.trim();
  const intakeText = inputs?.command === undefined ? submitted : "";
  const start = async (issue: CodingWorkbenchIssueStartIntent | undefined): Promise<void> => {
    runWorkspace.captureSubmission();
    await actions.start(submitted, {
      ...selectedRunContext(input),
      expectedWorkspaceRoot: expectedRoot,
      ...shownBranch(input.expectedBranch),
      ...startedFrom(input),
      issue,
      ...startPromptInputs(inputs),
    });
  };
  void input.holdDraftWhile(() =>
    issueIntake.submit(intakeText, start, input.githubPodId !== undefined),
  );
}

/** The historical single-argument call when the follow-up carries neither files nor a command. */
function sendFollowUp(
  actions: CodingWorkbenchRuntimeActions,
  draft: string,
  inputs: CodingWorkbenchFollowUpInputs,
): void {
  const text = draft.trim();
  void (Object.keys(inputs).length === 0
    ? actions.submitFollowUp(text)
    : actions.submitFollowUp(text, inputs));
}

/**
 * What the Workbench's composer does with a submitted prompt: starts a task, sends a follow-up to a
 * paused run, delivers a message to a running turn, or pauses, stops and resumes. The prompt's `@`
 * files and slash command ride along on the start and the follow-up (ADR-0137 D10).
 */
export function useTaskComposerActions(input: TaskActionsInput): TaskActions {
  const { actions, promptDelivery, resumeMode } = input;
  const composer: TaskComposerActions = {
    onStart: (draft, inputs): void => beginStart(input, draft, inputs),
    onPause: () => void actions.pause(),
    onStop: () => void actions.stop(),
    onCancelStart: actions.cancelStart,
    onResume: () => {
      if (resumeMode !== null) void actions.resume(resumeMode);
    },
    onSend: (draft, references, command, mentions): void =>
      sendFollowUp(actions, draft, {
        ...(references === undefined ? {} : { references }),
        ...(command === undefined ? {} : { command }),
        ...(mentions === undefined ? {} : { mentions }),
      }),
    onDeliver: (draft, delivery, references, mentions): void => {
      promptDelivery.begin(delivery);
      void actions.submitFollowUp(draft.trim(), {
        delivery,
        references,
        ...(mentions === undefined ? {} : { mentions }),
      });
    },
  };
  return { composer };
}
