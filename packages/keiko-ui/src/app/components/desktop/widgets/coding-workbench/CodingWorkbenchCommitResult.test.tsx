import { render, screen, within } from "@testing-library/react";
import { axe } from "jest-axe";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { VerifiedCommitResult } from "@oscharko-dev/keiko-contracts";
import { CodingWorkbenchCommitResult } from "./CodingWorkbenchCommitResult";
import { resetClientDiagnosticWriter, setClientDiagnosticWriter } from "@/lib/client-diagnostics";
import type { ClientDiagnosticCodingWorkbenchInteraction } from "@oscharko-dev/keiko-contracts/runtime/diagnostics";

function receipt(overrides: Partial<VerifiedCommitResult> = {}): VerifiedCommitResult {
  return {
    schemaVersion: "1",
    status: "succeeded",
    reason: "completed",
    recordedAt: "2026-09-04T10:00:00.000Z",
    proposalId: "proposal-1",
    runId: "run-1",
    envelopeDigest: "a".repeat(64),
    runtimeAuthorityDigest: "b".repeat(64),
    workspaceDigest: "c".repeat(64),
    repositoryDigest: "d".repeat(64),
    baseSha: "1".repeat(40),
    parentSha: "2".repeat(40),
    stagedTreeDigest: "3".repeat(64),
    messageDigest: "4".repeat(64),
    verificationEvidenceId: "verification-3386",
    headSha: "5".repeat(40),
    committedTreeDigest: "3".repeat(64),
    ...overrides,
  };
}

function blocked(): VerifiedCommitResult {
  const value = receipt({
    status: "blocked",
    reason: "policy-block",
    blockReason: "protected-branch",
  });
  Reflect.deleteProperty(value, "headSha");
  Reflect.deleteProperty(value, "committedTreeDigest");
  return value;
}

// #4271: what the card showed is a closed delivery-step interaction, not a warn sentence.
const shown: ClientDiagnosticCodingWorkbenchInteraction[] = [];
const step = (deliveryState: string): Record<string, string> => ({
  interaction: "delivery-step-shown",
  deliveryStep: "commit-result",
  deliveryState,
});

describe("verified commit outcome in the Code task", () => {
  beforeEach(() => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    shown.length = 0;
    setClientDiagnosticWriter((message, meta) => {
      const interaction = meta?.codingWorkbenchInteraction;
      if (interaction?.interaction === "delivery-step-shown") shown.push(interaction);
      else console.warn(message);
    });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    resetClientDiagnosticWriter();
  });

  // #3390: same reason as the sibling status cards — the receipt's status, reason and binding facts
  // were addressable only through their translated text, so no machine could read "did this commit
  // succeed" or "which verification evidence backs it" without knowing the locale.
  it("exposes the receipt status, reason and binding facts by stable key", () => {
    render(<CodingWorkbenchCommitResult result={receipt()} runId="run-1" />);
    const region = screen.getByRole("region", { name: "Commit result" });
    const state = screen.getByTestId("cwb-commit-result");
    expect(state).toHaveAttribute("data-state", "succeeded");
    expect(state).toHaveAttribute("data-reason", "completed");
    expect(region.querySelector('[data-fact="headSha"] dd')).toHaveTextContent("5".repeat(40));
    expect(region.querySelector('[data-fact="verificationEvidenceId"] dd')).toHaveTextContent(
      "verification-3386",
    );
    expect(region.querySelector('[data-fact="proposalId"] dd')).toHaveTextContent("proposal-1");
  });

  it("shows the exact successful receipt with no new approval controls", async () => {
    render(<CodingWorkbenchCommitResult result={receipt()} runId="run-1" />);
    expect(screen.getByRole("region", { name: "Commit result" })).toHaveTextContent(
      "Commit created",
    );
    expect(screen.getByText("5".repeat(40))).toBeInTheDocument();
    expect(screen.getByText("verification-3386")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /approve/iu })).not.toBeInTheDocument();
    expect(shown).toEqual([step("succeeded")]);
    expect(await axe(document.body)).toHaveNoViolations();
  });

  it("names which checks of which packages the commit's change passed", () => {
    const coveredChecks = [
      { kind: "test" as const, packageDir: "packages/web" },
      { kind: "lint" as const, packageDir: "." },
    ];
    render(<CodingWorkbenchCommitResult result={receipt({ coveredChecks })} runId="run-1" />);
    const list = screen.getByRole("region", { name: "Checks that passed on this commit's change" });
    expect(
      within(list)
        .getAllByRole("listitem")
        .map((item) => item.textContent),
    ).toEqual(["Tests (packages/web)", "Lint (project root)"]);
  });

  it("claims no checks for a commit it cannot say was made", () => {
    const { headSha, committedTreeDigest, ...made } = receipt({
      coveredChecks: [{ kind: "lint", packageDir: "." }],
    });
    expect([headSha, committedTreeDigest]).not.toContain(undefined);
    const uncertain: VerifiedCommitResult = {
      ...made,
      status: "recovery-required",
      reason: "execution-uncertain",
    };
    render(<CodingWorkbenchCommitResult result={uncertain} runId="run-1" />);
    expect(screen.queryByRole("listitem")).not.toBeInTheDocument();
  });

  it("shows the closed kernel policy reason as a finding, never as an approval", () => {
    render(<CodingWorkbenchCommitResult result={blocked()} runId="run-1" />);
    expect(screen.getByText("Commit blocked")).toBeInTheDocument();
    expect(screen.getByText("Target is a protected branch")).toBeInTheDocument();
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
  });

  it.each([
    ["failed", "execution-failed", "Commit failed"],
    ["failed", "signing-failed", "Commit failed"],
    ["recovery-required", "execution-uncertain", "Commit needs recovery"],
    ["verification-failed", "verification-missing", "Commit verification failed"],
    ["drift", "candidate-drift", "Commit proposal changed"],
  ] as const)("shows the closed %s outcome without offering approval", (status, reason, label) => {
    const base = blocked();
    Reflect.deleteProperty(base, "blockReason");
    render(<CodingWorkbenchCommitResult result={{ ...base, status, reason }} runId="run-1" />);
    expect(screen.getByText(label)).toBeInTheDocument();
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
  });

  // #4546 (lab T17): the person reads why the commit failed and what to repair.
  it("names a commit Git could not sign and the setup to check", () => {
    const base = blocked();
    Reflect.deleteProperty(base, "blockReason");
    render(
      <CodingWorkbenchCommitResult
        result={{ ...base, status: "failed", reason: "signing-failed" }}
        runId="run-1"
      />,
    );
    expect(
      screen.getByText(
        "Git could not sign this commit. Check your Git signing setup, then commit again.",
      ),
    ).toBeInTheDocument();
  });

  // One place says it: the result card has the reason and the way on.
  it("gives way to the result card that states a commit that did not happen", () => {
    const refused = { ...blocked(), reason: "buffers-dirty" } as const;
    Reflect.deleteProperty(refused, "blockReason");
    const { rerender } = render(
      <CodingWorkbenchCommitResult result={refused} runId="run-1" statedInCard />,
    );
    expect(screen.queryByTestId("cwb-commit-result")).toBeNull();
    // What was not shown is not reported as shown.
    expect(shown).toEqual([]);
    rerender(<CodingWorkbenchCommitResult result={refused} runId="run-1" />);
    expect(screen.getByTestId("cwb-commit-result")).toBeVisible();
  });

  it("keeps the receipt of a commit that happened beside a later one that did not", () => {
    render(<CodingWorkbenchCommitResult result={receipt()} runId="run-1" statedInCard />);
    expect(screen.getByTestId("cwb-commit-result")).toHaveAttribute("data-state", "succeeded");
  });

  it("stays beside the result card for what the project's rules found", () => {
    render(<CodingWorkbenchCommitResult result={blocked()} runId="run-1" statedInCard />);
    expect(screen.getByTestId("cwb-commit-result")).toHaveAttribute("data-state", "blocked");
  });

  it("names the red check that holds the commit and the next step", async () => {
    const base = blocked();
    Reflect.deleteProperty(base, "blockReason");
    render(
      <CodingWorkbenchCommitResult
        result={{
          ...base,
          status: "verification-failed",
          reason: "earlier-check-failed",
          failedChecks: ["test", "lint"],
        }}
        runId="run-1"
      />,
    );
    const message = screen.getByTestId("cwb-commit-red-check");
    expect(message).toHaveAttribute("data-tone", "warn");
    expect(message).toHaveTextContent("Failed and not passed since: Tests, Lint");
    expect(message).toHaveTextContent("Once it passes, ask Keiko to commit again.");
    expect(screen.queryByRole("button", { name: /approve/iu })).not.toBeInTheDocument();
    expect(await axe(document.body)).toHaveNoViolations();
  });

  it("names the package of each red check that was run in one", () => {
    const base = blocked();
    Reflect.deleteProperty(base, "blockReason");
    render(
      <CodingWorkbenchCommitResult
        result={{
          ...base,
          status: "verification-failed",
          reason: "earlier-check-failed",
          failedChecks: ["test", "lint"],
          failedCheckPackages: [
            { kind: "test", packageDir: "." },
            { kind: "test", packageDir: "packages/web" },
          ],
        }}
        runId="run-1"
      />,
    );
    expect(screen.getByTestId("cwb-commit-red-check")).toHaveTextContent(
      "Failed and not passed since: Tests (project root), Tests (packages/web), Lint",
    );
  });

  it("removes an old receipt on a run switch and does not repeat its diagnostic on a reread", () => {
    const { rerender } = render(<CodingWorkbenchCommitResult result={receipt()} runId="run-1" />);
    rerender(<CodingWorkbenchCommitResult result={receipt()} runId="run-1" />);
    expect(shown).toHaveLength(1);
    rerender(<CodingWorkbenchCommitResult result={receipt()} runId="run-2" />);
    expect(screen.queryByRole("region", { name: "Commit result" })).not.toBeInTheDocument();
    expect(shown).toHaveLength(1);
  });

  it("shows preflight severity and remediation without raw kernel prose", () => {
    const value = blocked();
    Reflect.deleteProperty(value, "blockReason");
    const result = {
      ...value,
      reason: "preflight-block" as const,
      preflightFindings: [
        {
          code: "nothing-staged-to-commit" as const,
          phase: "preflight" as const,
          severity: "blocking" as const,
          remediation: "user-actionable" as const,
        },
      ],
    };
    render(<CodingWorkbenchCommitResult result={result} runId="run-1" />);
    expect(screen.getByText("No changes are staged for this commit")).toBeInTheDocument();
    expect(screen.getByText(/Blocking.*You can fix this/u)).toBeInTheDocument();
  });

  it("shows the closed message-policy violation codes instead of the rejected message (#3390)", () => {
    const value = blocked();
    Reflect.deleteProperty(value, "blockReason");
    const result = {
      ...value,
      reason: "message-policy" as const,
      violations: ["missing-conventional-prefix" as const, "subject-too-long" as const],
    };
    render(<CodingWorkbenchCommitResult result={result} runId="run-1" />);
    expect(
      screen.getByText(
        'The subject is missing a conventional-commit prefix (for example "feat: ")',
      ),
    ).toBeInTheDocument();
    expect(screen.getByText("The subject line exceeds the maximum length")).toBeInTheDocument();
  });

  it.each(["foreign-run", "unknown-field", "unknown-finding", "pending"])(
    "refuses %s without rendering or logging its content",
    (shape) => {
      const result = blocked();
      if (shape === "foreign-run") Reflect.set(result, "runId", "run-2");
      if (shape === "unknown-field") Reflect.set(result, "message", "private message");
      if (shape === "unknown-finding") Reflect.set(result, "blockReason", "private message");
      if (shape === "pending") {
        Reflect.deleteProperty(result, "blockReason");
        Reflect.set(result, "status", "approval-required");
        Reflect.set(result, "reason", "approval-required");
      }
      const { container } = render(<CodingWorkbenchCommitResult result={result} runId="run-1" />);
      expect(container).toBeEmptyDOMElement();
      expect(console.warn).not.toHaveBeenCalled();
      expect(shown).toEqual([]);
    },
  );
});
