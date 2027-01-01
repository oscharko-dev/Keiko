// Push from the Git window on the person's own confirmed click. An accepted run's push keeps its own
// way in pushRoutes.ts; the two never share an approval.
import type { GitPushCommand } from "@oscharko-dev/keiko-tools";
import { readPersonPushFacts, type PersonPushFacts } from "./personPushReview.js";
import type { PersonSendKind, PersonSendRequest } from "./personSendFlow.js";
import {
  executeGovernedPublish,
  gitDeliveryPublishExecuteResponse,
  type GitDeliveryPushExecuteResponseBody,
  type GitDeliveryPublishSeams,
} from "./pushExecution.js";

export type PersonPushRequest = PersonSendRequest<GitDeliveryPublishSeams, GitPushCommand>;

export const personPush: PersonSendKind<GitDeliveryPublishSeams, GitPushCommand, PersonPushFacts> =
  {
    operation: "push",
    approval: "push",
    read: (context, { command, seams }, snapshot) =>
      readPersonPushFacts(context, command, snapshot, seams),
    dispatch: async (
      { command, workspace, deps, seams, correlationId },
      facts,
      approval,
      guards,
    ): Promise<GitDeliveryPushExecuteResponseBody> => {
      const { beforeRemoteDispatch, authorityDenialCapture, afterDispatch } = guards;
      const result = await executeGovernedPublish(
        command,
        approval,
        workspace,
        deps,
        {
          ...seams,
          authoritySource: "local-user",
          reviewedPushUrls: facts.urls,
          reviewedConnection: facts.connection,
          beforeRemoteDispatch,
          beforeUpstreamTracking: afterDispatch,
          authorityDenialCapture,
        },
        correlationId,
      );
      return gitDeliveryPublishExecuteResponse(result);
    },
  };
