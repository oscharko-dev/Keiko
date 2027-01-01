// a11y smoke tests for the governed merge command center (Issue #478, AC parity with #477). jest-axe
// scans the empty state, the default flow, the loaded readiness panel (with the high-risk approval gate),
// and an outcome banner; asserts the polite live region exists for async outcome announcements; and
// asserts readiness / outcome are conveyed by TEXT, not colour alone.

import { fireEvent, render, screen, within } from "@testing-library/react";
import { axe } from "jest-axe";
import { describe, expect, it, vi } from "vitest";
import { GovernedMergeCard, type GovernedMergeClient } from "./GovernedMergeCard";
import type {
  GitDeliveryMergeApproveResponse,
  GitDeliveryMergeExecuteResponse,
  GitDeliveryMergePreviewResponse,
} from "@/lib/api";

const PREVIEW: GitDeliveryMergePreviewResponse = {
  schemaVersion: "1",
  actionKind: "merge",
  baseBranchName: "dev",
  headBranchName: "claude/issue-478-x",
  prExternalId: "1500",
  riskClass: "protected-or-merge",
  riskSeverity: 3,
  requestedStrategy: "provider-default",
  eligibleStrategies: ["squash", "rebase"],
  selectedDefaultStrategy: "squash",
  requestedStrategyEligible: true,
  mergeAuthority: "available",
  policyOutcome: "approval-gated",
  requiresApproval: true,
  readiness: {
    mergeable: true,
    blockers: [
      {
        code: "checks-failing",
        severity: "advisory",
        remediation: "user-actionable",
        actionHint: "wait-for-provider",
      },
    ],
  },
  recommendation: "needs-approval",
};

const OUTCOME: GitDeliveryMergeExecuteResponse = {
  schemaVersion: "1",
  status: "blocked",
  actionKind: "merge",
  blockReason: "policy-pack-blocked",
};

const APPROVE_RESULT: GitDeliveryMergeApproveResponse = {
  schemaVersion: "1",
  approval: { schemaVersion: "1", approvalId: "gda_a11y", approvalToken: "token-a11y" },
  expiresAt: "2026-01-01T00:00:00.000Z",
};

function makeClient(): GovernedMergeClient {
  return {
    mergePreview: vi.fn(async () => PREVIEW),
    mergeApprove: vi.fn(async () => APPROVE_RESULT),
    mergeExecute: vi.fn(async () => OUTCOME),
  };
}

const PROJECT = "/home/me/repo";

function fillTarget(): void {
  fireEvent.change(screen.getByLabelText("Repository (owner/repo)"), {
    target: { value: "oscharko-dev/Keiko" },
  });
  fireEvent.change(screen.getByLabelText("Pull Request number"), { target: { value: "1500" } });
  fireEvent.change(screen.getByLabelText("Base branch"), { target: { value: "dev" } });
  fireEvent.change(screen.getByLabelText("Head branch"), {
    target: { value: "claude/issue-478-x" },
  });
}

describe("GovernedMergeCard — a11y (WCAG 2.2 AA)", () => {
  it("has no violations in the empty state", async () => {
    const { container } = render(<GovernedMergeCard client={makeClient()} />);
    expect(await axe(container)).toHaveNoViolations();
  });

  it("has no violations in the default flow state", async () => {
    const { container } = render(<GovernedMergeCard projectId={PROJECT} client={makeClient()} />);
    expect(await axe(container)).toHaveNoViolations();
  });

  it("has no violations once the readiness panel and approval gate are loaded", async () => {
    const { container } = render(<GovernedMergeCard projectId={PROJECT} client={makeClient()} />);
    fillTarget();
    fireEvent.click(screen.getByRole("button", { name: "Preview" }));
    expect(await screen.findByTestId("gm-readiness")).toBeInTheDocument();
    expect(screen.getByTestId("gm-approval")).toBeInTheDocument();
    expect(await axe(container)).toHaveNoViolations();
  });

  it("has no violations with a rendered outcome banner", async () => {
    const { container } = render(<GovernedMergeCard projectId={PROJECT} client={makeClient()} />);
    fillTarget();
    fireEvent.click(screen.getByRole("button", { name: "Preview" }));
    expect(await screen.findByTestId("gm-readiness")).toBeInTheDocument();
    fireEvent.click(screen.getByLabelText("I confirm this high-risk merge"));
    fireEvent.click(screen.getByTestId("gm-submit"));
    expect(await screen.findByTestId("gm-outcome")).toBeInTheDocument();
    expect(await axe(container)).toHaveNoViolations();
  });

  it("exposes a polite live region for async outcome announcements", () => {
    render(<GovernedMergeCard projectId={PROJECT} client={makeClient()} />);
    const live = screen.getByTestId("gm-live");
    expect(live).toHaveAttribute("aria-live", "polite");
    expect(live).toHaveAttribute("role", "status");
  });

  it("conveys readiness and outcome with text labels, not colour alone", async () => {
    render(<GovernedMergeCard projectId={PROJECT} client={makeClient()} />);
    fillTarget();
    fireEvent.click(screen.getByRole("button", { name: "Preview" }));
    expect(await screen.findByTestId("gm-readiness")).toBeInTheDocument();
    const readiness = within(screen.getByTestId("gm-readiness"));
    expect(readiness.getByText("Confirm the merge below to continue.")).toBeVisible();
    expect(readiness.getByText(/Some optional checks failed/u)).toBeVisible();
    expect(readiness.getByText(/recommendation: needs-approval/u)).not.toBeVisible();
    fireEvent.click(screen.getByLabelText("I confirm this high-risk merge"));
    fireEvent.click(screen.getByTestId("gm-submit"));
    const outcome = await screen.findByTestId("gm-outcome");
    expect(within(outcome).getByText(/Keiko’s Git policy blocks this merge/u)).toBeVisible();
    expect(outcome.parentElement).toHaveAttribute("aria-live", "polite");
  });
});
