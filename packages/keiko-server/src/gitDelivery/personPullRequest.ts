// A new pull request from the Git window on the person's own confirmed click, created through the
// same gateway and GitHub Pod connection as an accepted run's. An existing one is not changed here.
import type { GitPrCreateCommand } from "@oscharko-dev/keiko-tools";
import {
  executeGovernedPullRequest,
  gitDeliveryPrExecuteResponse,
  KEIKO_DEFAULT_PR_POLICY_PACK,
  type GitDeliveryPrExecuteResponseBody,
  type GitDeliveryPullRequestSeams,
} from "./prExecution.js";
import {
  readPersonPullRequestFacts,
  type PersonPullRequestFacts,
} from "./personPullRequestReview.js";
import type { PersonSendKind, PersonSendRequest } from "./personSendFlow.js";

export type PersonPullRequestRequest = PersonSendRequest<
  GitDeliveryPullRequestSeams,
  GitPrCreateCommand
>;

export const personPullRequest: PersonSendKind<
  GitDeliveryPullRequestSeams,
  GitPrCreateCommand,
  PersonPullRequestFacts
> = {
  operation: "pull-request",
  approval: "pr",
  read: (context, { command, seams }, snapshot) =>
    readPersonPullRequestFacts(context, command, snapshot, {
      configured: seams.policyPacks,
      fallback: KEIKO_DEFAULT_PR_POLICY_PACK,
    }),
  dispatch: async (
    { command, workspace, deps, seams, correlationId },
    facts,
    approval,
    { beforeRemoteDispatch, authorityDenialCapture, refuseDispatch },
  ): Promise<GitDeliveryPrExecuteResponseBody> => {
    const result = await executeGovernedPullRequest(
      command,
      approval,
      workspace,
      deps,
      {
        ...seams,
        policyPacks: facts.packs,
        authoritySource: "local-user",
        repositoryDigest: facts.repositoryDigest,
        reviewedConnection: {
          identity: facts.connection,
          onReplaced: () => {
            refuseDispatch("changed");
          },
        },
        beforeRemoteDispatch,
        authorityDenialCapture,
        onUnsentWrite: () => {
          refuseDispatch("send-unavailable");
        },
      },
      correlationId,
    );
    return gitDeliveryPrExecuteResponse(result);
  },
};
