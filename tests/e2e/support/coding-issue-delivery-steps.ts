// The verified commit, push and PR creation steps shared by the #3388 CI and #3389 handoff lanes.
// Each lane passes its own control and snapshot port, since each coordinates onto its own state
// directory.

import { expect, type Page } from "@playwright/test";
import type { CodingWorkbenchRuntimeSnapshot } from "@oscharko-dev/keiko-contracts";
import type { CodingToolResult } from "../../../packages/keiko-server/src/coding-runtime/codingToolIpc.js";
import type { CommitFixtureOperation } from "./coding-issue-commit.js";
import type { DeliveryFixtureOperation } from "./coding-issue-delivery.js";

export interface DeliveryStepPort {
  readonly lane: string;
  readonly control: (
    operation: CommitFixtureOperation | DeliveryFixtureOperation,
    proposalId?: string,
  ) => Promise<CodingToolResult | undefined>;
  readonly snapshot: (page: Page) => Promise<CodingWorkbenchRuntimeSnapshot>;
}

function requireCommitProposalId(lane: string, result: CodingToolResult | undefined): string {
  if (result === undefined || !("verifiedCommit" in result))
    throw new Error(`Expected ready ${lane} commit proposal`);
  return result.verifiedCommit.proposalId;
}
function requireDeliveryProposalId(
  lane: string,
  result: CodingToolResult | undefined,
  intent: string,
): string {
  if (
    result === undefined ||
    !("draftDelivery" in result) ||
    result.draftDelivery.status !== "recorded"
  )
    throw new Error(`Expected ready ${lane} ${intent} proposal`);
  return result.draftDelivery.record.proposalId;
}
/** Full access proposes each step ready to run: no permission prompt and no approval button. */
async function expectReadyWithoutPrompt(
  page: Page,
  port: DeliveryStepPort,
  proposal: CodingToolResult | undefined,
): Promise<void> {
  expect(proposal).toHaveProperty("approvalDisposition", "ready");
  expect(await port.snapshot(page)).not.toHaveProperty("pendingPermission");
  await expect(page.getByRole("button", { name: "Approve once", exact: true })).toHaveCount(0);
}

export async function commitDeliveryCandidate(page: Page, port: DeliveryStepPort): Promise<void> {
  const proposal = await port.control("propose");
  expect(proposal).toHaveProperty("verifiedCommit.status", "approval-required");
  await expectReadyWithoutPrompt(page, port, proposal);
  const proposalId = requireCommitProposalId(port.lane, proposal);
  expect(await port.control("execute", proposalId)).toHaveProperty(
    "verifiedCommit.status",
    "succeeded",
  );
}
export async function pushDeliveryCandidate(page: Page, port: DeliveryStepPort): Promise<void> {
  const proposal = await port.control("push-propose");
  expect(proposal).toHaveProperty("draftDelivery.record.phase", "push-proposed");
  await expectReadyWithoutPrompt(page, port, proposal);
  const proposalId = requireDeliveryProposalId(port.lane, proposal, "push");
  const pushed = await port.control("push-execute", proposalId);
  expect(pushed).toHaveProperty("draftDelivery.status", "recorded");
  // A recorded outcome includes recovery; report a failed first push at its source.
  expect(pushed).toHaveProperty("draftDelivery.record.phase", "pushed");
}
export async function createDeliveryPullRequest(page: Page, port: DeliveryStepPort): Promise<void> {
  const proposal = await port.control("pr-propose");
  expect(proposal).toHaveProperty("draftDelivery.record.phase", "pr-proposed");
  await expectReadyWithoutPrompt(page, port, proposal);
  const proposalId = requireDeliveryProposalId(port.lane, proposal, "pull-request");
  expect(await port.control("pr-execute", proposalId)).toHaveProperty(
    "draftDelivery.record.phase",
    "draft-created",
  );
}
