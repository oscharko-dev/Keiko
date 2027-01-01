// Behavioural tests for the governed merge command center (Issue #478, Epic #470). Exercises the merge
// target editor + eligible-strategy selector + readiness/recommendation panel + governed merge dispatch
// with a fully mocked api client: empty state, strategy-selector population from the preview (AC2),
// execute gated on mergeable + high-risk confirmation, the readable outcome banner (merged / blocked /
// normalized provider rejection), and readable API errors.

import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { ReactElement } from "react";
import { I18N_STORAGE_KEY, I18nProvider, loadLocaleMessages } from "@/lib/i18n";
import { GovernedMergeCard, type GovernedMergeClient } from "./GovernedMergeCard";
import {
  ApiError,
  type GitDeliveryMergeApproveResponse,
  type GitDeliveryMergeExecuteResponse,
  type GitDeliveryMergePreviewResponse,
} from "@/lib/api";

function makePreview(
  overrides: Partial<GitDeliveryMergePreviewResponse> = {},
): GitDeliveryMergePreviewResponse {
  return {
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
    policyOutcome: "allowed",
    requiresApproval: false,
    readiness: { mergeable: true, blockers: [] },
    recommendation: "merge-allowed",
    ...overrides,
  };
}

function makeExecute(
  overrides: Partial<GitDeliveryMergeExecuteResponse> = {},
): GitDeliveryMergeExecuteResponse {
  return {
    schemaVersion: "1",
    status: "succeeded",
    actionKind: "merge",
    ...overrides,
  };
}

function makeApprove(
  overrides: Partial<GitDeliveryMergeApproveResponse> = {},
): GitDeliveryMergeApproveResponse {
  return {
    schemaVersion: "1",
    approval: { schemaVersion: "1", approvalId: "gda_test", approvalToken: "token-test" },
    expiresAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

function makeClient(overrides: Partial<GovernedMergeClient> = {}): GovernedMergeClient {
  return {
    mergePreview: vi.fn(async () => makePreview()),
    mergeApprove: vi.fn(async () => makeApprove()),
    mergeExecute: vi.fn(async () => makeExecute({ merged: true, branchDeleted: false })),
    ...overrides,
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

describe("GovernedMergeCard", () => {
  it("reports a failed merge preview in German", async () => {
    await loadLocaleMessages("de");
    localStorage.setItem(I18N_STORAGE_KEY, "de");
    try {
      render(
        <I18nProvider>
          <GovernedMergeCard
            projectId={PROJECT}
            ownerAndRepo="acme/app"
            headBranchName="topic"
            baseBranchName="main"
            client={makeClient({
              mergePreview: vi
                .fn()
                .mockRejectedValue(
                  new ApiError(
                    "GIT_DELIVERY_MERGE_UNAVAILABLE",
                    "The provider is unavailable.",
                    503,
                  ),
                ),
            })}
          />
        </I18nProvider>,
      );
      fireEvent.change(await screen.findByLabelText("Pull-Request-Nummer"), {
        target: { value: "1500" },
      });
      expect(screen.getByRole("combobox", { name: "Merge-Strategie" })).toHaveClass("dlg-input");
      fireEvent.click(screen.getByRole("button", { name: "Vorschau" }));
      expect(await screen.findByRole("alert")).toHaveTextContent(
        "Die Merge-Anfrage konnte nicht verarbeitet werden.",
      );
    } finally {
      localStorage.removeItem(I18N_STORAGE_KEY);
    }
  });

  it("renders an empty state when no project root is provided", () => {
    render(<GovernedMergeCard client={makeClient()} />);
    expect(screen.getByTestId("gm-empty")).toBeInTheDocument();
  });

  it("keeps an explicit repository edit while the first remotes read is pending", () => {
    const client = makeClient();
    const { rerender } = render(<GovernedMergeCard projectId={PROJECT} client={client} />);
    const repo = screen.getByLabelText("Repository (owner/repo)");
    fireEvent.change(repo, { target: { value: "my/choice" } });
    fireEvent.change(repo, { target: { value: "" } });
    rerender(<GovernedMergeCard projectId={PROJECT} client={client} ownerAndRepo="other/choice" />);
    expect(repo).toHaveValue("");
    expect(screen.getByRole("button", { name: "Preview" })).toBeDisabled();
  });

  it("discards the previous project's form and confirmation when switching checkouts", async () => {
    const client = makeClient({
      mergePreview: vi.fn(async () => makePreview({ requiresApproval: true })),
    });
    const { rerender } = render(<GovernedMergeCard projectId={PROJECT} client={client} />);
    fillTarget();
    fireEvent.click(screen.getByRole("button", { name: "Preview" }));
    fireEvent.click(await screen.findByLabelText("I confirm this high-risk merge"));
    expect(screen.getByTestId("gm-submit")).toBeEnabled();
    rerender(<GovernedMergeCard projectId="another-project" client={client} />);
    expect(screen.queryByTestId("gm-readiness")).toBeNull();
    expect(screen.getByLabelText("Repository (owner/repo)")).toHaveValue("");
    expect(screen.getByTestId("gm-submit")).toBeDisabled();
    expect(client.mergeApprove).not.toHaveBeenCalled();
    expect(client.mergeExecute).not.toHaveBeenCalled();
  });

  it("accepts late checkout defaults once and preserves every edit through refresh", () => {
    const client = makeClient();
    const form = (ownerAndRepo?: string, headBranchName?: string): ReactElement => (
      <GovernedMergeCard
        projectId={PROJECT}
        client={client}
        ownerAndRepo={ownerAndRepo}
        headBranchName={headBranchName}
      />
    );
    const { rerender } = render(form());
    const preview = screen.getByRole("button", { name: "Preview" });
    const repo = screen.getByLabelText("Repository (owner/repo)");
    const branch = screen.getByLabelText("Head branch");
    fireEvent.change(screen.getByLabelText("Pull Request number"), { target: { value: "1578" } });
    fireEvent.change(screen.getByLabelText("Base branch"), { target: { value: "dev" } });
    expect(preview).toBeDisabled();
    rerender(form("example/app", "topic"));
    expect(repo).toHaveValue("example/app");
    expect(branch).toHaveValue("topic");
    expect(preview).toBeEnabled();
    rerender(form("other/repo", "next"));
    expect(repo).toHaveValue("example/app");
    expect(branch).toHaveValue("topic");
    fireEvent.change(repo, { target: { value: "" } });
    fireEvent.change(branch, { target: { value: "mine" } });
    rerender(form("later/repo", "third"));
    expect(repo).toHaveValue("");
    expect(branch).toHaveValue("mine");
    expect(preview).toBeDisabled();
    expect(client.mergePreview).not.toHaveBeenCalled();
  });

  it("leaves the strategy selector empty/disabled until a preview is loaded", () => {
    render(<GovernedMergeCard projectId={PROJECT} client={makeClient()} />);
    const select = screen.getByTestId("gm-strategy") as HTMLSelectElement;
    expect(select).toBeDisabled();
    expect(select.value).toBe("");
  });

  it("uses shared form controls for a governed merge", async () => {
    const mergePreview = vi.fn(async () => makePreview({ requiresApproval: true }));
    render(<GovernedMergeCard projectId={PROJECT} client={makeClient({ mergePreview })} />);

    for (const field of screen.getAllByRole("textbox")) expect(field).toHaveClass("dlg-input");
    expect(screen.getByRole("combobox", { name: "Merge strategy" })).toHaveClass("dlg-input");
    const preview = screen.getByRole("button", { name: "Preview" });
    const merge = screen.getByTestId("gm-submit");
    expect(preview).toHaveAttribute("data-variant", "default");
    expect(merge).toHaveAttribute("data-variant", "primary");
    expect(preview).toHaveAttribute("data-size", "md");
    expect(merge).toHaveAttribute("data-size", "md");
    const deleteBranch = screen.getByRole("checkbox", { name: "Delete head branch after merge" });
    expect(deleteBranch.closest("label")).toHaveClass("c-check");
    expect(deleteBranch).not.toBeChecked();
    fireEvent.click(deleteBranch);
    expect(deleteBranch).toBeChecked();

    fillTarget();
    fireEvent.click(screen.getByRole("button", { name: "Preview" }));
    const confirm = await screen.findByRole("checkbox", { name: "I confirm this high-risk merge" });
    expect(confirm.closest("label")).toHaveClass("c-check");
    expect(screen.getByTestId("gm-submit")).toBeDisabled();
    fireEvent.click(confirm);
    expect(screen.getByTestId("gm-submit")).toBeEnabled();
  });

  it("populates the strategy selector from the preview and defaults to the selected default (AC2)", async () => {
    render(<GovernedMergeCard projectId={PROJECT} client={makeClient()} />);
    fillTarget();
    fireEvent.click(screen.getByRole("button", { name: "Preview" }));
    expect(await screen.findByTestId("gm-readiness")).toBeInTheDocument();
    const select = screen.getByTestId("gm-strategy") as HTMLSelectElement;
    expect(select).not.toBeDisabled();
    const optionValues = Array.from(select.options).map((o) => o.value);
    expect(optionValues).toEqual(["squash", "rebase"]);
    expect(select.value).toBe("squash");
  });

  it("distinguishes an unreadable strategy list from a strategy that is not allowed", async () => {
    const mergePreview = vi.fn(async () =>
      makePreview({
        requestedStrategyEligible: null,
        eligibleStrategies: [],
        recommendation: "blocked",
        readiness: {
          mergeable: false,
          blockers: [{ code: "provider-error", severity: "blocking", remediation: "internal" }],
        },
      }),
    );
    render(<GovernedMergeCard projectId={PROJECT} client={makeClient({ mergePreview })} />);
    fillTarget();
    expect(
      screen.getByText("Run Preview to check which merge strategies are allowed."),
    ).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "Preview" }));
    expect(
      await screen.findByText(
        "Keiko could not verify the allowed merge strategies. Run Preview again.",
      ),
    ).toBeVisible();
    expect(screen.queryByText(/can’t use .* for this merge/u)).not.toBeInTheDocument();
    expect(screen.getByTestId("gm-strategy")).toBeDisabled();
    expect(screen.getByTestId("gm-submit")).toBeDisabled();
  });

  it("explains a verified empty strategy list", async () => {
    const mergePreview = vi.fn(async () =>
      makePreview({
        requestedStrategyEligible: false,
        eligibleStrategies: [],
        recommendation: "blocked",
        readiness: {
          mergeable: false,
          blockers: [
            { code: "strategy-unavailable", severity: "blocking", remediation: "user-actionable" },
          ],
        },
      }),
    );
    render(<GovernedMergeCard projectId={PROJECT} client={makeClient({ mergePreview })} />);
    fillTarget();
    fireEvent.click(screen.getByRole("button", { name: "Preview" }));

    expect(
      await screen.findByText(
        "Keiko has no merge strategy it can use for this pull request. Check the repository’s merge settings on GitHub.",
      ),
    ).toBeVisible();
    expect(screen.getByTestId("gm-strategy")).toBeDisabled();
    expect(screen.getByTestId("gm-submit")).toBeDisabled();
  });

  it("does not ask for Preview while a Preview request is already in progress", () => {
    const mergePreview = vi.fn<GovernedMergeClient["mergePreview"]>(
      () => new Promise<GitDeliveryMergePreviewResponse>(() => undefined),
    );
    render(<GovernedMergeCard projectId={PROJECT} client={makeClient({ mergePreview })} />);
    fillTarget();
    const preview = screen.getByRole("button", { name: "Preview" });
    fireEvent.click(preview);

    expect(preview).toBeDisabled();
    expect(
      screen.queryByText("Run Preview to check which merge strategies are allowed."),
    ).not.toBeInTheDocument();
  });

  it("does not announce a ready Preview after the merge request throws", async () => {
    const mergeExecute = vi.fn<GovernedMergeClient["mergeExecute"]>(() =>
      Promise.reject(new Error("network unavailable")),
    );
    render(<GovernedMergeCard projectId={PROJECT} client={makeClient({ mergeExecute })} />);
    fillTarget();
    fireEvent.click(screen.getByRole("button", { name: "Preview" }));
    expect(await screen.findByTestId("gm-readiness")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("gm-submit"));

    expect(await screen.findByRole("alert")).toBeVisible();
    expect(screen.getByTestId("gm-live")).not.toHaveTextContent("Merge preview is ready.");
    expect(screen.queryByTestId("gm-readiness")).not.toBeInTheDocument();
  });

  it("discards old strategies when a new Preview fails", async () => {
    const mergePreview = vi
      .fn<GovernedMergeClient["mergePreview"]>()
      .mockResolvedValueOnce(makePreview())
      .mockRejectedValueOnce(new Error("network unavailable"));
    render(<GovernedMergeCard projectId={PROJECT} client={makeClient({ mergePreview })} />);
    fillTarget();
    const preview = screen.getByRole("button", { name: "Preview" });
    fireEvent.click(preview);
    expect(await screen.findByText("The pull request is ready to merge.")).toBeVisible();
    expect(screen.getByTestId("gm-submit")).toBeEnabled();

    fireEvent.click(preview);
    expect(await screen.findByRole("alert")).toBeInTheDocument();
    expect(screen.getByTestId("gm-live")).not.toHaveTextContent("Merge preview is ready.");
    expect(
      await screen.findByText(
        "Keiko could not verify the allowed merge strategies. Run Preview again.",
      ),
    ).toBeVisible();
    expect(screen.getByTestId("gm-strategy")).toBeDisabled();
    expect(screen.getByTestId("gm-submit")).toBeDisabled();
  });

  it("flags an ineligible requested strategy", async () => {
    const mergePreview = vi.fn(async () =>
      makePreview({
        requestedStrategy: "rebase",
        requestedStrategyEligible: false,
        eligibleStrategies: ["squash"],
        selectedDefaultStrategy: "squash",
      }),
    );
    render(<GovernedMergeCard projectId={PROJECT} client={makeClient({ mergePreview })} />);
    fillTarget();
    fireEvent.click(screen.getByRole("button", { name: "Preview" }));
    expect(await screen.findByTestId("gm-readiness")).toBeInTheDocument();
    expect(screen.getByRole("note")).toHaveTextContent(
      "You can’t use “Rebase and merge” for this merge. Choose one of the offered strategies and run Preview again.",
    );
    expect(screen.getByRole("option", { name: "Squash and merge" })).toBeInTheDocument();
  });

  it("dispatches a governed merge with the right payload and surfaces merged + branch flags", async () => {
    const mergeExecute = vi.fn(async () => makeExecute({ merged: true, branchDeleted: true }));
    render(<GovernedMergeCard projectId={PROJECT} client={makeClient({ mergeExecute })} />);
    fillTarget();
    fireEvent.click(screen.getByRole("button", { name: "Preview" }));
    expect(await screen.findByTestId("gm-readiness")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("gm-submit"));
    expect(await screen.findByTestId("gm-outcome")).toBeInTheDocument();
    expect(mergeExecute).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: PROJECT,
        ownerAndRepo: "oscharko-dev/Keiko",
        prExternalId: "1500",
        baseBranchName: "dev",
        headBranchName: "claude/issue-478-x",
        mergeStrategy: "squash",
      }),
    );
    expect(screen.getByText("GitHub merged the pull request.")).toBeVisible();
    expect(screen.getByTestId("gm-submit")).toBeDisabled();
    expect(screen.queryByTestId("gm-readiness")).not.toBeInTheDocument();
    expect(screen.getByText("Keiko deleted the head branch on GitHub.")).toBeVisible();
    expect(screen.getByText("merged: true").closest("details")).not.toHaveAttribute("open");
    expect(screen.getByText("merged: true")).not.toBeVisible();
  });

  it("names the failed GitHub read in German and keeps technical codes closed", async () => {
    await loadLocaleMessages("de");
    localStorage.setItem(I18N_STORAGE_KEY, "de");
    try {
      const mergePreview = vi.fn(async () =>
        makePreview({
          readiness: {
            mergeable: false,
            blockers: [
              {
                code: "provider-error",
                severity: "blocking",
                remediation: "internal",
                actionHint: "wait-for-provider",
              },
            ],
          },
          recommendation: "blocked",
          policyOutcome: "approval-gated",
        }),
      );
      render(
        <I18nProvider>
          <GovernedMergeCard
            projectId={PROJECT}
            ownerAndRepo="acme/app"
            headBranchName="topic"
            baseBranchName="main"
            prExternalId="1500"
            client={makeClient({ mergePreview })}
          />
        </I18nProvider>,
      );

      fireEvent.click(await screen.findByRole("button", { name: "Vorschau" }));
      const explanation = await screen.findByText(
        "Keiko konnte den Pull Request auf GitHub nicht prüfen. Prüfe die Angaben und die GitHub-Verbindung und öffne dann die Vorschau erneut.",
      );
      expect(explanation).toBeVisible();
      expect(explanation.closest("[data-tone]")).toHaveAttribute("data-tone", "danger");
      const details = screen.getByText("Technische Details").closest("details");
      expect(details).not.toHaveAttribute("open");
      expect(details).toHaveTextContent("approval-gated");
      expect(details).toHaveTextContent("risk: protected-or-merge (severity 3)");
      expect(details).toHaveTextContent("provider-error (blocking, internal) → wait-for-provider");
      expect(screen.getByText(/blocker: provider-error/u)).not.toBeVisible();
    } finally {
      localStorage.removeItem(I18N_STORAGE_KEY);
    }
  });

  it("gives a next step for a new server code without showing it in the notice", async () => {
    const mergePreview = vi.fn(async () =>
      makePreview({
        recommendation: "blocked",
        readiness: {
          mergeable: false,
          blockers: [{ code: "future-blocker", severity: "blocking", remediation: "internal" }],
        },
      }),
    );
    render(<GovernedMergeCard projectId={PROJECT} client={makeClient({ mergePreview })} />);
    fillTarget();
    fireEvent.click(screen.getByRole("button", { name: "Preview" }));

    expect(
      await screen.findByText(
        "Keiko could not tell whether this pull request is ready to merge. Check it on GitHub, then run Preview again.",
      ),
    ).toBeVisible();
    expect(screen.getByText(/blocker: future-blocker/u)).not.toBeVisible();
  });

  it("keeps execute disabled until the PR is mergeable", async () => {
    const mergePreview = vi.fn(async () =>
      makePreview({
        readiness: {
          mergeable: false,
          blockers: [
            {
              code: "conflicts",
              severity: "blocking",
              remediation: "user-actionable",
              actionHint: "resolve-conflicts",
            },
          ],
        },
      }),
    );
    render(<GovernedMergeCard projectId={PROJECT} client={makeClient({ mergePreview })} />);
    fillTarget();
    fireEvent.click(screen.getByRole("button", { name: "Preview" }));
    expect(await screen.findByTestId("gm-readiness")).toBeInTheDocument();
    const explanation = screen.getByText(
      "The branches have merge conflicts. Resolve them on GitHub or in Git, then run Preview again.",
    );
    expect(explanation).toBeVisible();
    expect(explanation.closest("[data-tone]")).toHaveAttribute("data-tone", "warn");
    const detail = screen.getByText(/blocker: conflicts.*resolve-conflicts/u);
    expect(detail.closest("details")).not.toHaveAttribute("open");
    expect(detail).not.toBeVisible();
    expect(screen.getByTestId("gm-submit")).toBeDisabled();
  });

  it.each(["https://github.com", "https://git.example.test/company"])(
    "explains why a pull request cannot merge here and links to its server at %s",
    async (server) => {
      const mergePreview = vi.fn(async () =>
        makePreview({
          server,
          mergeAuthority: "no-code-task",
          requiresApproval: true,
          policyOutcome: "approval-gated",
          recommendation: "needs-approval",
        }),
      );
      const client = makeClient({ mergePreview });
      render(<GovernedMergeCard projectId={PROJECT} client={client} />);
      fillTarget();
      fireEvent.click(screen.getByRole("button", { name: "Preview" }));

      expect(
        await screen.findByText(
          "Keiko needs an authorized Code task to merge this version of the pull request here.",
        ),
      ).toBeVisible();
      const link = screen.getByRole("link", { name: "Open pull request on GitHub" });
      expect(link).toHaveAttribute("href", server + "/oscharko-dev/Keiko/pull/1500");
      expect(link).toHaveAttribute("rel", "noopener noreferrer");
      expect(screen.queryByTestId("gm-approval")).not.toBeInTheDocument();
      expect(screen.getByTestId("gm-submit")).toBeDisabled();
      expect(client.mergeApprove).not.toHaveBeenCalled();
      expect(client.mergeExecute).not.toHaveBeenCalled();
    },
  );

  it("keeps Merge off when provider readiness passes but Keiko policy blocks the request", async () => {
    const mergePreview = vi.fn(async () =>
      makePreview({
        mergeAuthority: "available",
        policyOutcome: "blocked",
        policyBlockReason: "policy-pack-blocked",
      }),
    );
    render(<GovernedMergeCard projectId={PROJECT} client={makeClient({ mergePreview })} />);
    fillTarget();
    fireEvent.click(screen.getByRole("button", { name: "Preview" }));

    expect(await screen.findByText(/Keiko’s Git policy blocks this merge/u)).toBeVisible();
    expect(screen.getByTestId("gm-submit")).toBeDisabled();
  });

  it("gates execute on the high-risk confirmation when approval is required", async () => {
    const mergePreview = vi.fn(async () => makePreview({ requiresApproval: true }));
    render(<GovernedMergeCard projectId={PROJECT} client={makeClient({ mergePreview })} />);
    fillTarget();
    fireEvent.click(screen.getByRole("button", { name: "Preview" }));
    expect(await screen.findByTestId("gm-readiness")).toBeInTheDocument();
    // Mergeable but unconfirmed → still disabled.
    expect(screen.getByTestId("gm-submit")).toBeDisabled();
    fireEvent.click(screen.getByLabelText("I confirm this high-risk merge"));
    expect(screen.getByTestId("gm-submit")).not.toBeDisabled();
  });

  it("mints an approval claim and attaches it to execute when approval is required (closes the previously-unreachable merge gate)", async () => {
    const mergePreview = vi.fn(async () => makePreview({ requiresApproval: true }));
    const mergeApprove = vi.fn(async () => makeApprove());
    const mergeExecute = vi.fn(async () => makeExecute({ merged: true }));
    render(
      <GovernedMergeCard
        projectId={PROJECT}
        client={makeClient({ mergePreview, mergeApprove, mergeExecute })}
      />,
    );
    fillTarget();
    fireEvent.click(screen.getByRole("button", { name: "Preview" }));
    expect(await screen.findByTestId("gm-readiness")).toBeInTheDocument();
    fireEvent.click(screen.getByLabelText("I confirm this high-risk merge"));
    fireEvent.click(screen.getByTestId("gm-submit"));
    expect(await screen.findByTestId("gm-outcome")).toBeInTheDocument();
    // Before this route/wiring existed, no path anywhere could mint a claim execute would accept, so
    // this mergeExecute call would have been reached only with `approval` absent, and the server would
    // return "approval-required" forever. Proves the mint happens and its claim reaches execute.
    expect(mergeApprove).toHaveBeenCalledTimes(1);
    expect(mergeExecute).toHaveBeenCalledWith(
      expect.objectContaining({ approval: makeApprove().approval }),
    );
  });

  it("pins execute to the preview's reported head SHA (fixes an unpinned merge)", async () => {
    const mergePreview = vi.fn(async () => makePreview({ headRefHash: "abc1234" }));
    const mergeExecute = vi.fn(async () => makeExecute({ merged: true }));
    render(
      <GovernedMergeCard projectId={PROJECT} client={makeClient({ mergePreview, mergeExecute })} />,
    );
    fillTarget();
    fireEvent.click(screen.getByRole("button", { name: "Preview" }));
    expect(await screen.findByTestId("gm-readiness")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("gm-submit"));
    expect(await screen.findByTestId("gm-outcome")).toBeInTheDocument();
    expect(mergeExecute).toHaveBeenCalledWith(
      expect.objectContaining({ expectedHeadRefHash: "abc1234" }),
    );
  });

  it("re-gates the merge when a target field changes after a preview (AC1 — no stale gate)", async () => {
    render(<GovernedMergeCard projectId={PROJECT} client={makeClient()} />);
    fillTarget();
    fireEvent.click(screen.getByRole("button", { name: "Preview" }));
    expect(await screen.findByTestId("gm-readiness")).toBeInTheDocument();
    // Mergeable, no approval required → enabled for the previewed target.
    expect(screen.getByTestId("gm-submit")).not.toBeDisabled();
    // Editing the target invalidates the stale preview gate until a fresh preview is run.
    fireEvent.change(screen.getByLabelText("Pull Request number"), { target: { value: "2001" } });
    expect(screen.getByTestId("gm-submit")).toBeDisabled();
  });

  it.each([
    [
      "en",
      "Pull Request number",
      "Preview",
      "Run Preview again to see which merge strategies are still available.",
    ],
    [
      "de",
      "Pull-Request-Nummer",
      "Vorschau",
      "Öffne die Vorschau erneut, um die noch verfügbaren Merge-Strategien zu sehen.",
    ],
  ] as const)(
    "offers Preview before strategy selection after a late refusal in %s",
    async (locale, field, action, step) => {
      await loadLocaleMessages(locale);
      localStorage.setItem(I18N_STORAGE_KEY, locale);
      try {
        const mergeExecute = vi.fn(async () =>
          makeExecute({
            status: "failed",
            executionErrorCode: "provider-rejected",
            mergeRejectionReason: "strategy-unavailable",
          }),
        );
        render(
          <I18nProvider>
            <GovernedMergeCard
              projectId={PROJECT}
              ownerAndRepo="acme/app"
              headBranchName="topic"
              baseBranchName="main"
              client={makeClient({ mergeExecute })}
            />
          </I18nProvider>,
        );
        fireEvent.change(await screen.findByLabelText(field), { target: { value: "1500" } });
        const preview = screen.getByRole("button", { name: action });
        fireEvent.click(preview);
        await screen.findByTestId("gm-readiness");
        fireEvent.click(screen.getByTestId("gm-submit"));
        const outcome = await screen.findByTestId("gm-outcome");
        expect(screen.getByTestId("gm-strategy")).toBeDisabled();
        expect(screen.getByTestId("gm-submit")).toBeDisabled();
        expect(preview).toBeEnabled();
        expect(within(outcome).getByText(step)).toBeVisible();
        fireEvent.click(preview);
        await screen.findByTestId("gm-readiness");
        expect(screen.getByTestId("gm-strategy")).toBeEnabled();
        expect(screen.queryByTestId("gm-outcome")).not.toBeInTheDocument();
        expect(screen.queryByText(step)).not.toBeInTheDocument();
        expect(mergeExecute).toHaveBeenCalledTimes(1);
      } finally {
        localStorage.removeItem(I18N_STORAGE_KEY);
      }
    },
  );

  it("surfaces a policy-blocked outcome with its reason", async () => {
    const mergeExecute = vi.fn(async () =>
      makeExecute({
        status: "blocked",
        blockReason: "policy-pack-blocked",
        mergeable: false,
        readinessBlockers: [
          { code: "base-protected", severity: "blocking", remediation: "internal" },
        ],
      }),
    );
    render(<GovernedMergeCard projectId={PROJECT} client={makeClient({ mergeExecute })} />);
    fillTarget();
    fireEvent.click(screen.getByRole("button", { name: "Preview" }));
    expect(await screen.findByTestId("gm-readiness")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("gm-submit"));
    expect(await screen.findByTestId("gm-outcome")).toBeInTheDocument();
    expect(
      screen.getByText(
        "Keiko’s Git policy blocks this merge. Ask your administrator about the rule.",
      ),
    ).toBeVisible();
    expect(screen.getByText("reason: policy-pack-blocked")).not.toBeVisible();
    expect(screen.getByTestId("gm-submit")).toBeDisabled();
    expect(screen.queryByTestId("gm-readiness")).not.toBeInTheDocument();
    expect(screen.getByText(/blocker: base-protected/u)).not.toBeVisible();
  });

  it("normalizes a provider rejection into a typed reason + recovery disposition + hint", async () => {
    const mergeExecute = vi.fn(async () =>
      makeExecute({
        status: "failed",
        executionErrorCode: "provider-rejected",
        mergeRejectionReason: "not-mergeable",
        recoveryDisposition: "user-fixable",
        recoveryActionHint: "resolve-conflicts",
      }),
    );
    render(<GovernedMergeCard projectId={PROJECT} client={makeClient({ mergeExecute })} />);
    fillTarget();
    fireEvent.click(screen.getByRole("button", { name: "Preview" }));
    expect(await screen.findByTestId("gm-readiness")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("gm-submit"));
    expect(await screen.findByTestId("gm-outcome")).toBeInTheDocument();
    expect(
      screen.getByText(
        "GitHub could not merge this pull request. Check it on GitHub, then run Preview again.",
      ),
    ).toBeVisible();
    for (const code of [
      "rejected: not-mergeable",
      "recover: user-fixable",
      "hint: resolve-conflicts",
    ]) {
      const detail = screen.getByText(code);
      expect(detail.closest("details")).not.toHaveAttribute("open");
      expect(detail).not.toBeVisible();
    }
  });

  it("renders API failures as a readable alert", async () => {
    const mergePreview = vi.fn(() =>
      Promise.reject(
        new ApiError("GIT_DELIVERY_MERGE_WORKTREE_UNAVAILABLE", "worktree unavailable", 409),
      ),
    );
    render(<GovernedMergeCard projectId={PROJECT} client={makeClient({ mergePreview })} />);
    fillTarget();
    fireEvent.click(screen.getByRole("button", { name: "Preview" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "The merge request could not be processed.",
    );
    expect(
      screen
        .getByText("worktree unavailable (GIT_DELIVERY_MERGE_WORKTREE_UNAVAILABLE)")
        .closest("details"),
    ).not.toHaveAttribute("open");
  });

  it.each([
    [
      "unconfirmed",
      "GitHub accepted the merge. Refresh the pull request with Preview to confirm its state.",
    ],
    [
      "unknown",
      "Keiko could not confirm whether GitHub merged the pull request. Refresh it with Preview to check its state.",
    ],
  ] as const)(
    "requires a fresh Preview after a merge result is %s",
    async (mergeConfirmation, message) => {
      const mergePreview = vi.fn<GovernedMergeClient["mergePreview"]>();
      mergePreview
        .mockResolvedValueOnce(makePreview())
        .mockResolvedValueOnce(
          makePreview({
            recommendation: "needs-approval",
            policyOutcome: "approval-gated",
            requiresApproval: true,
          }),
        )
        .mockResolvedValueOnce(
          makePreview({
            recommendation: "already-merged",
            readiness: {
              mergeable: false,
              blockers: [
                { code: "pr-already-merged", severity: "blocking", remediation: "internal" },
              ],
            },
          }),
        );
      const mergeExecute = vi.fn(() =>
        Promise.resolve(makeExecute({ status: "recovery-required", mergeConfirmation })),
      );
      render(
        <GovernedMergeCard
          projectId={PROJECT}
          client={makeClient({ mergePreview, mergeExecute })}
        />,
      );
      fillTarget();
      const preview = screen.getByRole("button", { name: "Preview" });
      const submit = screen.getByTestId("gm-submit");
      fireEvent.click(preview);
      expect(await screen.findByTestId("gm-readiness")).toBeInTheDocument();
      fireEvent.click(submit);
      await waitFor(() => {
        expect(screen.getByTestId("gm-outcome")).toHaveTextContent(message);
      });
      expect(submit).toBeDisabled();
      fireEvent.click(preview);
      const readiness = within(await screen.findByTestId("gm-readiness"));
      expect(await readiness.findByText("recommendation: needs-approval")).not.toBeVisible();
      expect(readiness.queryByText("Confirm the merge below to continue.")).not.toBeInTheDocument();
      expect(screen.queryByTestId("gm-approval")).not.toBeInTheDocument();
      expect(screen.getByTestId("gm-outcome")).toHaveTextContent(message);
      expect(submit).toBeDisabled();
      fireEvent.click(preview);
      expect(await screen.findByText("GitHub already merged this pull request.")).toBeVisible();
      expect(screen.queryByTestId("gm-outcome")).not.toBeInTheDocument();
      expect(submit).toBeDisabled();
      expect(mergeExecute).toHaveBeenCalledTimes(1);
    },
  );

  it("hides a finished outcome and stale readiness once a target field changes", async () => {
    const mergePreview = vi
      .fn<GovernedMergeClient["mergePreview"]>()
      .mockResolvedValueOnce(makePreview())
      .mockRejectedValueOnce(new Error("network unavailable"))
      .mockResolvedValueOnce(makePreview({ prExternalId: "1501" }));
    const client = makeClient({ mergePreview });
    render(<GovernedMergeCard projectId={PROJECT} client={client} />);
    fillTarget();
    fireEvent.click(screen.getByRole("button", { name: "Preview" }));
    expect(await screen.findByTestId("gm-readiness")).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("gm-submit"));
    expect(await screen.findByTestId("gm-outcome")).toBeInTheDocument();
    // Retargeting the form must hide the old target's outcome banner AND readiness panel — a
    // stale "merged" banner over a different PR number misreports what actually happened.
    fireEvent.change(screen.getByLabelText("Pull Request number"), { target: { value: "1501" } });
    expect(screen.queryByTestId("gm-outcome")).not.toBeInTheDocument();
    expect(screen.queryByTestId("gm-readiness")).not.toBeInTheDocument();
    expect(screen.getByTestId("gm-live")).toHaveTextContent("");
    // Restoring the executed target brings the still-valid outcome back.
    fireEvent.change(screen.getByLabelText("Pull Request number"), { target: { value: "1500" } });
    expect(screen.getByTestId("gm-outcome")).toBeInTheDocument();

    // A Preview owns its own errors, but cannot take ownership of an earlier execution.
    fireEvent.change(screen.getByLabelText("Pull Request number"), { target: { value: "1501" } });
    const preview = screen.getByRole("button", { name: "Preview" });
    fireEvent.click(preview);
    expect(await screen.findByRole("alert")).toBeVisible();
    expect(screen.queryByTestId("gm-outcome")).not.toBeInTheDocument();
    fireEvent.click(preview);
    expect(screen.queryByTestId("gm-outcome")).not.toBeInTheDocument();
    expect(await screen.findByTestId("gm-readiness")).toBeInTheDocument();
    expect(screen.queryByTestId("gm-outcome")).not.toBeInTheDocument();
    expect(screen.getByTestId("gm-live")).toHaveTextContent("Merge preview is ready.");
    expect(client.mergeExecute).toHaveBeenCalledTimes(1);
  });

  it("rejects a non-numeric PR number before any request and explains the format", () => {
    const client = makeClient();
    render(<GovernedMergeCard projectId={PROJECT} client={client} />);
    fillTarget();
    fireEvent.change(screen.getByLabelText("Pull Request number"), {
      target: { value: "PR#15" },
    });
    expect(screen.getByTestId("gm-pr-number-hint")).toHaveTextContent(
      "numeric Pull Request number",
    );
    expect(screen.getByLabelText("Pull Request number")).toHaveAttribute("aria-invalid", "true");
    fireEvent.click(screen.getByRole("button", { name: "Preview" }));
    expect(client.mergePreview).not.toHaveBeenCalled();
  });
});
