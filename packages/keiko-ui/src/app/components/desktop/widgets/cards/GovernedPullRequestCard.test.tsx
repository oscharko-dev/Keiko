// Behavioural tests for the governed GitHub pull request command center (Issue #477, Epic #470).
// Exercises the metadata editor + readiness/recommendation panel + open/update dispatch with a fully
// mocked api client: empty state, synthesized-draft seeding, mutation payloads, the readable outcome
// banner (created PR / blocked / normalized rejection), and readable API errors.

import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  I18N_STORAGE_KEY,
  I18nProvider,
  loadLocaleMessages,
  resetLoadedMessageCatalogs,
} from "@/lib/i18n";
import type { GitPersonPullRequestReview } from "@oscharko-dev/keiko-contracts/runtime/git-person-send";
import { OPTIONAL_WIDGET_EN_MESSAGES } from "@/lib/i18n-messages.optional.en";
import type { PersonSendSteps } from "./git-client/person-send-notice";
import { GovernedPullRequestCard, type GovernedPullRequestClient } from "./GovernedPullRequestCard";
import {
  ApiError,
  type GitDeliveryPrApproveResponse,
  type GitDeliveryPrExecuteResponse,
  type GitDeliveryPrPreviewResponse,
  type GitDeliveryPrDescriptionApproveResponse,
  type PrDescriptionApplicationResultWire,
  type PrDescriptionApplicationStatus,
} from "@/lib/api";

// #3394 review: `headCommitSha` defaults to a well-formed object id so existing tests exercise the
// capture-and-resubmit path (the execute call threads `state.preview.headCommitSha` into
// `verifiedCommitSha`, captured once at preview time — see GovernedPullRequestCard.tsx's
// `usePrFormActionHandlers`). A test proving the no-preview-yet / stale-preview case overrides it.
function makePreview(
  overrides: Partial<GitDeliveryPrPreviewResponse> = {},
): GitDeliveryPrPreviewResponse {
  return {
    schemaVersion: "1",
    actionKind: "pr-create",
    headCommitSha: "a".repeat(40),
    headBranchName: "claude/issue-477-x",
    baseBranchName: "dev",
    riskClass: "protected-or-merge",
    riskSeverity: 3,
    isDraft: false,
    policyOutcome: "allowed",
    composedTitle: "feat(keiko-server): github pr command center",
    composedBody: "## Summary\nfeat: github pr command center",
    riskNarrative: "This change is classified protected-or-merge (severity 3).",
    recommendation: "create-as-ready",
    readiness: { objectExists: false, reviewReady: false, blockerCodes: [] },
    suggestedLabels: ["enhancement"],
    suggestedIssueRefs: ["#477"],
    titleByteLength: 10,
    bodyByteLength: 20,
    review: makeReview(),
    ...overrides,
  };
}

const REVIEW_DIGEST = "d".repeat(64);

function makeReview(
  overrides: Partial<GitPersonPullRequestReview> = {},
): GitPersonPullRequestReview {
  return {
    digest: REVIEW_DIGEST,
    repository: "acme/app",
    server: "git.example.com",
    title: "feat: x",
    headBranch: "claude/issue-477-x",
    baseBranch: "dev",
    ...overrides,
  };
}

/** A code stands under the technical details, never among the words. */
function expectOnlyInDetails(notice: HTMLElement, code: string): void {
  expect(within(notice).getByText(code).closest("details")).not.toHaveAttribute("open");
}

/** The person's way to a new pull request: submit, read the question, confirm. */
async function submitAndConfirm(): Promise<void> {
  fireEvent.click(screen.getByTestId("gpr-submit"));
  const question = await screen.findByRole("alertdialog", { name: "Create this pull request?" });
  fireEvent.click(within(question).getByRole("button", { name: "Create pull request" }));
}

function makeExecute(
  overrides: Partial<GitDeliveryPrExecuteResponse> = {},
): GitDeliveryPrExecuteResponse {
  return {
    schemaVersion: "1",
    status: "succeeded",
    actionKind: "pr-create",
    ...overrides,
  };
}

function makeApprove(
  overrides: Partial<GitDeliveryPrApproveResponse> = {},
): GitDeliveryPrApproveResponse {
  return {
    schemaVersion: "1",
    approval: { schemaVersion: "1", approvalId: "gda_test", approvalToken: "token-test" },
    expiresAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

function makeClient(overrides: Partial<GovernedPullRequestClient> = {}): GovernedPullRequestClient {
  return {
    prPreview: vi.fn(async () => makePreview()),
    prApprove: vi.fn(async () => makeApprove()),
    prExecute: vi.fn(async () => makeExecute({ createdPrExternalId: "1499" })),
    ...overrides,
  };
}

// ─── PR-description fixtures (#3399) ───────────────────────────────────────────────────────────────

function descriptionStatusFixture(
  overrides: Partial<PrDescriptionApplicationStatus> = {},
): PrDescriptionApplicationStatus {
  return {
    schemaVersion: "1",
    state: "current",
    reason: "applied",
    binding: {
      repositoryId: "repo-1",
      remoteDigest: "a".repeat(64),
      repository: "oscharko-dev/Keiko",
      prNumber: 1499,
      prExternalId: "1499",
      baseRef: "dev",
      baseSha: "b".repeat(40),
      headRepository: "oscharko-dev/Keiko",
      headRef: "feature/x",
      headSha: "c".repeat(40),
      isDraft: false,
      snapshotDigest: "d".repeat(64),
      draftDigest: "e".repeat(64),
      renderingVersion: "1",
      expectedBodyDigest: "f".repeat(64),
      outsideRegionDigest: "0".repeat(64),
      finalBodyDigest: "1".repeat(64),
      providerUpdatedAt: "2026-01-01T00:00:00.000Z",
    },
    observedAt: "2026-01-01T00:00:00.000Z",
    expiresAt: "2026-01-01T00:00:30.000Z",
    completeness: "complete",
    effect: "confirmed",
    concurrency: "read-check-write-verify",
    ...overrides,
  } as PrDescriptionApplicationStatus;
}

function descriptionPreviewResult(
  statusOverrides: Partial<PrDescriptionApplicationStatus> = {},
): PrDescriptionApplicationResultWire {
  return {
    outcome: "preview",
    preview: {
      proposalId: "prop-1",
      expiresAt: "2026-01-01T00:00:30.000Z",
      status: descriptionStatusFixture(statusOverrides),
      finalBody: "<!-- keiko:managed:v1:start -->generated by Keiko<!-- keiko:managed:v1:end -->",
      managedRegion: "generated by Keiko",
      concurrencyLimitation: "GitHub cannot lock the PR body during this update.",
    },
  };
}

function descriptionObservedResult(
  statusOverrides: Partial<PrDescriptionApplicationStatus> = {},
): PrDescriptionApplicationResultWire {
  return { outcome: "observed", status: descriptionStatusFixture(statusOverrides) };
}

function descriptionBlockedResult(
  reason: PrDescriptionApplicationStatus["reason"],
): PrDescriptionApplicationResultWire {
  return { outcome: "blocked", reason };
}

function makeDescriptionApprove(): GitDeliveryPrDescriptionApproveResponse {
  return { schemaVersion: "1", proposalId: "prop-1", expiresAt: "2026-01-01T00:00:30.000Z" };
}

function makeDescriptionClient(
  overrides: Partial<GovernedPullRequestClient> = {},
): GovernedPullRequestClient {
  return {
    ...makeClient(),
    prDescriptionPreview: vi.fn(async () => descriptionPreviewResult()),
    prDescriptionApprove: vi.fn(async () => makeDescriptionApprove()),
    prDescriptionApply: vi.fn(async () => descriptionObservedResult()),
    ...overrides,
  };
}

function fillDescriptionForm(prNumber = "1499"): void {
  fireEvent.change(screen.getByLabelText("Description repository (owner/repo)"), {
    target: { value: "oscharko-dev/Keiko" },
  });
  fireEvent.change(screen.getByLabelText("Description pull request number"), {
    target: { value: prNumber },
  });
}

const PROJECT = "/home/me/repo";

function fillForm(): void {
  fireEvent.change(screen.getByLabelText("Repository (owner/repo)"), {
    target: { value: "oscharko-dev/Keiko" },
  });
  fireEvent.change(screen.getByLabelText("Into"), { target: { value: "dev" } });
  fireEvent.change(screen.getByLabelText("Pull Request title"), {
    target: { value: "feat: x" },
  });
}

describe("GovernedPullRequestCard", () => {
  it("renders an empty state when no project root is provided", () => {
    render(<GovernedPullRequestCard client={makeClient()} />);
    expect(screen.getByTestId("gpr-empty")).toBeInTheDocument();
  });

  it("previews and renders the readiness panel distinguishing object-exists from review-ready", async () => {
    render(
      <GovernedPullRequestCard
        projectId={PROJECT}
        headBranchName="claude/issue-477-x"
        client={makeClient()}
      />,
    );
    fillForm();
    fireEvent.click(screen.getByRole("button", { name: "Preview" }));
    expect(await screen.findByTestId("gpr-readiness")).toBeInTheDocument();
    const panel = screen.getByTestId("gpr-readiness");
    expect(panel).toHaveTextContent("Remote PR object: not created yet");
    expect(panel).toHaveTextContent("Ready for review: no");
    expect(panel).toHaveTextContent("Recommendation: create a pull request ready for review");
    expect(panel).toHaveTextContent("Policy: allowed");
    expect(panel).toHaveTextContent("Linked issues: #477");
  });

  it.each([
    ["approval-gated", "Approval required"],
    ["future-provider-decision", "unavailable"],
  ])("renders the policy decision %s as %s", async (policyOutcome, label) => {
    renderCreate({ prPreview: vi.fn(async () => makePreview({ policyOutcome })) });
    fireEvent.click(screen.getByRole("button", { name: "Preview" }));
    const panel = await screen.findByTestId("gpr-readiness");
    expect(within(panel).getByText(`Policy: ${label}`)).toBeInTheDocument();
  });

  it("describes readiness in words and keeps raw codes in Details", async () => {
    renderCreate({
      prPreview: vi.fn(async () =>
        makePreview({
          policyOutcome: "blocked",
          policyBlockReason: "policy-pack-blocked",
          readiness: {
            objectExists: false,
            reviewReady: false,
            blockerCodes: ["required-checks-failing"],
          },
        }),
      ),
    });
    fireEvent.click(screen.getByRole("button", { name: "Preview" }));
    const panel = await screen.findByTestId("gpr-readiness");
    expect(panel).toHaveTextContent("A required check failed.");
    expect(panel).toHaveTextContent("Policy: blocked");
    expectOnlyInDetails(panel, "Blocker: required-checks-failing");
    expectOnlyInDetails(panel, "Policy reason: policy-pack-blocked");
  });

  it("seeds the editable title/body from the synthesized draft when empty", async () => {
    render(<GovernedPullRequestCard projectId={PROJECT} client={makeClient()} />);
    fillForm();
    // Clear the title so the draft seeds it.
    fireEvent.change(screen.getByLabelText("Pull Request title"), { target: { value: "" } });
    fireEvent.change(screen.getByLabelText("Repository (owner/repo)"), {
      target: { value: "oscharko-dev/Keiko" },
    });
    fireEvent.change(screen.getByLabelText("From"), {
      target: { value: "claude/issue-477-x" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Preview" }));
    await waitFor(() =>
      expect(screen.getByLabelText("Pull Request title")).toHaveValue(
        "feat(keiko-server): github pr command center",
      ),
    );
  });

  it("dispatches a governed create with the right payload and surfaces the provider PR number", async () => {
    const prExecute = vi.fn<GovernedPullRequestClient["prExecute"]>(async () =>
      makeExecute({ createdPrExternalId: "1499" }),
    );
    render(<GovernedPullRequestCard projectId={PROJECT} client={makeClient({ prExecute })} />);
    fillForm();
    fireEvent.change(screen.getByLabelText("From"), {
      target: { value: "claude/issue-477-x" },
    });
    await submitAndConfirm();
    expect(await screen.findByTestId("gpr-created")).toBeInTheDocument();
    expect(prExecute).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: PROJECT,
        kind: "pr-create",
        ownerAndRepo: "oscharko-dev/Keiko",
        baseBranchName: "dev",
      }),
    );
    // The commit, the digest and the person's own standing come from the review they confirmed.
    expect(prExecute.mock.calls[0]?.[0]).toMatchObject({
      verifiedCommitSha: "a".repeat(40),
      reviewDigest: REVIEW_DIGEST,
      userInitiated: true,
    });
    expect(screen.getByTestId("gpr-created")).toHaveTextContent("Pull request #1499 created");
    expect(document.body).not.toHaveTextContent("pr-create");
  });

  it("dispatches a governed update with the selected PR number and draft transition", async () => {
    const prExecute = vi.fn(async () => makeExecute({ actionKind: "pr-update" }));
    render(<GovernedPullRequestCard projectId={PROJECT} client={makeClient({ prExecute })} />);
    fillForm();
    fireEvent.click(screen.getByLabelText("Update"));
    fireEvent.change(screen.getByLabelText("From"), {
      target: { value: "claude/issue-477-x" },
    });
    fireEvent.change(screen.getByLabelText("Pull Request number"), { target: { value: "1499" } });
    fireEvent.change(screen.getByLabelText("Draft state"), { target: { value: "to-draft" } });

    fireEvent.click(screen.getByTestId("gpr-submit"));

    expect(await screen.findByTestId("gpr-updated")).toHaveTextContent(
      "Pull request #1499 updated",
    );
    expect(prExecute).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: PROJECT,
        kind: "pr-update",
        prExternalId: "1499",
        convertFromDraft: false,
        convertToDraft: true,
      }),
    );
    expect(document.body).not.toHaveTextContent("pr-update");
  });

  // #3394 review: the value threaded into execute is the SPECIFIC commit the confirmed review
  // reported, and each confirmation reads its own: none is carried over from an earlier one.
  it("pins each confirmed pull request to the commit its own review named (#3394 review)", async () => {
    const heads = ["c".repeat(40), "e".repeat(40)];
    const prPreview = vi.fn<GovernedPullRequestClient["prPreview"]>(async () =>
      makePreview({ headCommitSha: heads.shift() ?? "" }),
    );
    const prExecute = vi.fn<GovernedPullRequestClient["prExecute"]>(async () => makeExecute());
    render(
      <GovernedPullRequestCard projectId={PROJECT} client={makeClient({ prPreview, prExecute })} />,
    );
    fillForm();
    for (const [index, head] of ["claude/issue-477-x", "claude/issue-477-y"].entries()) {
      fireEvent.change(screen.getByLabelText("From"), { target: { value: head } });
      await submitAndConfirm();
      await waitFor(() => expect(prExecute).toHaveBeenCalledTimes(index + 1));
    }
    expect(prExecute.mock.calls.map(([input]) => input.verifiedCommitSha)).toEqual([
      "c".repeat(40),
      "e".repeat(40),
    ]);
  });

  function renderCreate(
    overrides: Partial<GovernedPullRequestClient>,
    steps?: PersonSendSteps,
  ): GovernedPullRequestClient {
    const client = makeClient(overrides);
    render(<GovernedPullRequestCard projectId={PROJECT} client={client} steps={steps} />);
    fillForm();
    fireEvent.change(screen.getByLabelText("From"), {
      target: { value: "claude/issue-477-x" },
    });
    return client;
  }

  it("asks with the server's own facts, and Cancel sends nothing", async () => {
    const client = renderCreate({});
    fireEvent.click(screen.getByTestId("gpr-submit"));
    const question = await screen.findByRole("alertdialog", { name: "Create this pull request?" });
    for (const fact of ["acme/app", "git.example.com", "feat: x", "claude/issue-477-x", "dev"])
      expect(within(question).getByText(fact)).toBeInTheDocument();
    // The dialog takes focus in an effect, so it can be on screen a moment before Cancel has it.
    await waitFor(() =>
      expect(within(question).getByRole("button", { name: "Cancel" })).toHaveFocus(),
    );
    fireEvent.click(within(question).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    expect(client.prApprove).not.toHaveBeenCalled();
    expect(client.prExecute).not.toHaveBeenCalled();
  });

  it("offers the push when the branch is not on the server, and asks nothing", async () => {
    const push = vi.fn();
    const refusal = "branch-not-sent" as const;
    const client = renderCreate(
      { prPreview: vi.fn(async () => makePreview({ review: makeReview({ refusal }) })) },
      { push },
    );
    fireEvent.click(screen.getByTestId("gpr-submit"));
    const notice = await screen.findByTestId("git-send-notice");
    expect(notice).toHaveTextContent("claude/issue-477-x isn't fully on the server yet");
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    fireEvent.click(within(notice).getByRole("button", { name: "Push" }));
    expect(push).toHaveBeenCalledTimes(1);
    expect(client.prApprove).not.toHaveBeenCalled();
  });

  it.each(["prApprove", "prExecute"] as const)(
    "says why when %s refuses, and Check again asks anew",
    async (step) => {
      const refused = { schemaVersion: "1", status: "refused", refusal: "changed" } as const;
      const client = renderCreate({ [step]: vi.fn(async () => refused) });
      await submitAndConfirm();
      const notice = await screen.findByTestId("git-send-notice");
      expect(notice).toHaveTextContent("This has changed since you looked");
      if (step === "prApprove") expect(client.prExecute).not.toHaveBeenCalled();
      expect(screen.queryByTestId("gpr-created")).not.toBeInTheDocument();
      fireEvent.click(within(notice).getByRole("button", { name: "Check again" }));
      expect(await screen.findByRole("alertdialog")).toBeInTheDocument();
      expect(client.prPreview).toHaveBeenCalledTimes(2);
    },
  );

  it("never sends again by itself when the answer is missing", async () => {
    const client = renderCreate({
      prExecute: vi.fn(() => Promise.reject(new TypeError("Failed to fetch"))),
    });
    await submitAndConfirm();
    const notice = await screen.findByTestId("git-send-notice");
    expect(notice).toHaveTextContent("The pull request may already exist.");
    expect(within(notice).queryByRole("button")).not.toBeInTheDocument();
    expect(client.prExecute).toHaveBeenCalledTimes(1);
  });

  it("keeps the number when the new pull request could not be verified", async () => {
    renderCreate({
      prExecute: vi.fn(async () =>
        makeExecute({
          status: "failed",
          createdPrExternalId: "7",
          executionErrorCode: "precondition-failed",
        }),
      ),
    });
    await submitAndConfirm();
    const notice = await screen.findByTestId("git-send-notice");
    expect(notice).toHaveTextContent("Pull request #7 couldn't be verified");
    expectOnlyInDetails(notice, "error: precondition-failed");
    expect(screen.queryByTestId("gpr-created")).not.toBeInTheDocument();
  });

  it("confirms a verified creation with its number", async () => {
    renderCreate({ prExecute: vi.fn(async () => makeExecute({ createdPrExternalId: "7" })) });
    await submitAndConfirm();
    expect(await screen.findByTestId("gpr-created")).toHaveTextContent("Pull request #7 created");
  });

  it.each([
    [
      "precondition-failed",
      "on the server doesn't match your branch hereNo pull request was created. Fetch the latest state",
    ],
    ["timeout", "The pull request may already exist."],
    ["internal-error", "The pull request may already exist."],
    ["conflict", "The pull request was not created"],
    ["provider-rejected", "The server refused this pull request"],
  ])("has words for the bare error %s", async (executionErrorCode, words) => {
    // As the server answers it: a failure without a reason from GitHub is reported as "unknown".
    const bare = { status: "recovery-required", prRejectionReason: "unknown" } as const;
    renderCreate({ prExecute: vi.fn(async () => makeExecute({ ...bare, executionErrorCode })) });
    await submitAndConfirm();
    expect(await screen.findByTestId("git-send-notice")).toHaveTextContent(words);
  });

  it.each([
    [{ status: "recovery-required", prRejectionReason: "not-found" }, "was not updated"],
    [{ status: "recovery-required", executionErrorCode: "timeout" }, "may already have changed"],
    [{ status: "failed" }, "may already have changed"],
    [
      {
        status: "recovery-required",
        prRejectionReason: "unknown",
        executionErrorCode: "precondition-failed",
      },
      "doesn't match your branch hereThe pull request was not changed. Fetch the latest state",
    ],
    [
      {
        status: "recovery-required",
        prRejectionReason: "unknown",
        executionErrorCode: "precondition-failed",
        createdPrExternalId: "7",
      },
      "The change couldn't be confirmed",
    ],
    [{ status: "failed", prRejectionReason: "rate-limited" }, "was not changed. Wait a few"],
    [
      {
        status: "recovery-required",
        prRejectionReason: "provider-unavailable",
        executionErrorCode: "precondition-failed",
      },
      "The server could not be reached",
    ],
    [{ status: "approval-required" }, "was not updated"],
    [{ status: "blocked", blockReason: "policy-pack-blocked" }, "was not updated"],
  ] as const)("says what became of an update: %o", async (outcome, words) => {
    renderCreate({ prExecute: vi.fn(async () => makeExecute(outcome)) });
    fireEvent.click(screen.getByRole("radio", { name: "Update" }));
    fireEvent.change(screen.getByLabelText("Pull Request number"), { target: { value: "7" } });
    fireEvent.click(screen.getByTestId("gpr-submit"));
    expect(await screen.findByTestId("git-send-notice")).toHaveTextContent(words);
  });

  it("takes the step's notice away and leaves the focus on the submit button", async () => {
    const refusal = "branch-not-sent" as const;
    renderCreate(
      { prPreview: vi.fn(async () => makePreview({ review: makeReview({ refusal }) })) },
      { push: vi.fn() },
    );
    fireEvent.click(screen.getByTestId("gpr-submit"));
    fireEvent.click(await screen.findByRole("button", { name: "Push" }));
    expect(screen.queryByTestId("git-send-notice")).not.toBeInTheDocument();
    expect(screen.getByTestId("gpr-submit")).toHaveFocus();
  });

  it("offers no second try while the form can't be sent", async () => {
    renderCreate({
      prExecute: vi.fn(async () =>
        makeExecute({ status: "failed", executionErrorCode: "conflict" }),
      ),
    });
    await submitAndConfirm();
    const notice = await screen.findByTestId("git-send-notice");
    expect(within(notice).getByRole("button", { name: "Try again" })).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Pull Request title"), { target: { value: "" } });
    expect(within(notice).queryByRole("button", { name: "Try again" })).not.toBeInTheDocument();
  });

  it("says that the server could not be reached before anything was sent", async () => {
    renderCreate({
      prExecute: vi.fn(async () =>
        makeExecute({
          status: "recovery-required",
          prRejectionReason: "provider-unavailable",
          executionErrorCode: "precondition-failed",
        }),
      ),
    });
    await submitAndConfirm();
    expect(await screen.findByTestId("git-send-notice")).toHaveTextContent(
      "The server could not be reached",
    );
  });

  it("previews again after a failed preview, and never sends instead", async () => {
    const prPreview = vi
      .fn<GovernedPullRequestClient["prPreview"]>()
      .mockResolvedValueOnce(makePreview())
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValue(makePreview());
    const client = renderCreate({ prPreview });
    fireEvent.click(screen.getByRole("radio", { name: "Update" }));
    fireEvent.change(screen.getByLabelText("Pull Request number"), { target: { value: "7" } });
    fireEvent.click(screen.getByRole("button", { name: "Preview" }));
    await screen.findByTestId("gpr-readiness");
    fireEvent.click(screen.getByRole("button", { name: "Preview" }));
    const notice = await screen.findByTestId("git-send-notice");
    expect(notice).toHaveAttribute("data-reason", "no-preview");
    fireEvent.click(within(notice).getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(prPreview).toHaveBeenCalledTimes(3));
    expect(client.prApprove).not.toHaveBeenCalled();
    expect(client.prExecute).not.toHaveBeenCalled();
  });

  it("offers a second preview although the first one never filled in a title", async () => {
    const prPreview = vi.fn<GovernedPullRequestClient["prPreview"]>(() =>
      Promise.reject(new Error("offline")),
    );
    renderCreate({ prPreview });
    fireEvent.change(screen.getByLabelText("Pull Request title"), { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "Preview" }));
    fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
    await waitFor(() => expect(prPreview).toHaveBeenCalledTimes(2));
    expect(screen.getByRole("button", { name: "Preview" })).toHaveFocus();
  });

  it("says when what it asked about could not be read", async () => {
    const client = renderCreate({ prPreview: vi.fn(() => Promise.reject(new Error("offline"))) });
    fireEvent.click(screen.getByTestId("gpr-submit"));
    expect(await screen.findByTestId("git-send-notice")).toHaveAttribute(
      "data-reason",
      "not-created",
    );
    expect(client.prApprove).not.toHaveBeenCalled();
  });

  it.each(["Preview", "Create pull request"])(
    "says that the browser connection is gone after %s",
    async (button) => {
      const lost = new ApiError("BROWSER_SESSION_REQUIRED", "refused", 401);
      renderCreate({ prPreview: vi.fn(() => Promise.reject(lost)) });
      fireEvent.click(screen.getByRole("button", { name: button }));
      expect(
        await screen.findByText(OPTIONAL_WIDGET_EN_MESSAGES["browserApproval.connectToContinue"]),
      ).toBeInTheDocument();
      expect(document.body).not.toHaveTextContent("BROWSER_SESSION_REQUIRED");
    },
  );

  it("sends once however often the button is pressed, and gives it the focus back", async () => {
    let settle: (outcome: GitDeliveryPrExecuteResponse) => void = () => undefined;
    const prExecute = vi.fn(
      () => new Promise<GitDeliveryPrExecuteResponse>((resolve) => (settle = resolve)),
    );
    const client = renderCreate({ prExecute });
    screen.getByTestId("gpr-submit").focus();
    await submitAndConfirm();
    await waitFor(() => expect(prExecute).toHaveBeenCalledTimes(1));
    const submit = screen.getByTestId("gpr-submit");
    await waitFor(() => expect(submit).toHaveFocus());
    fireEvent.click(submit);
    fireEvent.click(submit);
    await act(async () => settle(makeExecute({ createdPrExternalId: "7" })));
    expect(await screen.findByTestId("gpr-created")).toBeInTheDocument();
    expect(client.prPreview).toHaveBeenCalledTimes(1);
    expect(prExecute).toHaveBeenCalledTimes(1);
  });

  it("starts over for another repository", async () => {
    const client = makeClient();
    const at = (projectId: string): ReactNode => (
      <GovernedPullRequestCard projectId={projectId} headBranchName="topic" client={client} />
    );
    const { rerender } = render(at(PROJECT));
    fillForm();
    await submitAndConfirm();
    await screen.findByTestId("gpr-created");
    rerender(at("/home/me/other"));
    expect(screen.queryByTestId("gpr-created")).not.toBeInTheDocument();
    expect(screen.getByLabelText("Pull Request title")).toHaveValue("");
  });

  it("keeps the answer, the text and the steps with the branch they belong to", async () => {
    const client = makeClient({
      prExecute: vi.fn(async () =>
        makeExecute({ status: "failed", executionErrorCode: "conflict" }),
      ),
    });
    const at = (headBranchName: string): ReactNode => (
      <GovernedPullRequestCard
        projectId={PROJECT}
        headBranchName={headBranchName}
        ownerAndRepo="acme/app"
        baseBranchName="dev"
        client={client}
      />
    );
    const { rerender } = render(at("first"));
    fireEvent.change(screen.getByLabelText("Pull Request title"), { target: { value: "Mine" } });
    await submitAndConfirm();
    expect(await screen.findByRole("button", { name: "Try again" })).toBeInTheDocument();
    rerender(at("second"));
    expect(screen.getByTestId("gpr-facts")).toHaveTextContent("Fromsecond");
    // What became of the first branch is still told; trying again would act on the second.
    expect(screen.getByTestId("git-send-notice")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Try again" })).not.toBeInTheDocument();
    expect(screen.getByLabelText("Pull Request title")).toHaveValue("");
    fireEvent.change(screen.getByLabelText("Pull Request title"), { target: { value: "Other" } });
    fireEvent.click(screen.getByTestId("gpr-submit"));
    await screen.findByRole("alertdialog");
    expect(client.prPreview).toHaveBeenLastCalledWith(
      expect.objectContaining({ headBranchName: "second", title: "Other" }),
    );
    rerender(at("first"));
    expect(screen.getByLabelText("Pull Request title")).toHaveValue("Mine");
  });

  // #3394 review: an update has no question of its own, so its commit is the one the preview the
  // person looked at reported, and only while that preview is still for this very target.
  it("pins an update to the commit its preview named, never to one of another target", async () => {
    const prExecute = vi.fn<GovernedPullRequestClient["prExecute"]>(async () => makeExecute());
    render(<GovernedPullRequestCard projectId={PROJECT} client={makeClient({ prExecute })} />);
    fillForm();
    fireEvent.click(screen.getByRole("radio", { name: "Update" }));
    fireEvent.change(screen.getByLabelText("From"), { target: { value: "topic" } });
    fireEvent.change(screen.getByLabelText("Pull Request number"), { target: { value: "7" } });
    fireEvent.click(screen.getByRole("button", { name: "Preview" }));
    await screen.findByTestId("gpr-readiness");
    fireEvent.click(screen.getByTestId("gpr-submit"));
    await screen.findByTestId("gpr-updated");
    fireEvent.change(screen.getByLabelText("Pull Request number"), { target: { value: "8" } });
    fireEvent.click(screen.getByTestId("gpr-submit"));
    await waitFor(() => expect(prExecute).toHaveBeenCalledTimes(2));
    expect(prExecute.mock.calls.map(([input]) => input.verifiedCommitSha)).toEqual([
      "a".repeat(40),
      undefined,
    ]);
  });

  it("keeps the text of an update when another branch is checked out", () => {
    const at = (headBranchName: string): ReactNode => (
      <GovernedPullRequestCard
        projectId={PROJECT}
        headBranchName={headBranchName}
        client={makeClient()}
      />
    );
    const { rerender } = render(at("first"));
    fireEvent.change(screen.getByLabelText("Pull Request title"), { target: { value: "Mine" } });
    fireEvent.click(screen.getByRole("radio", { name: "Update" }));
    rerender(at("second"));
    expect(screen.getByLabelText("Pull Request title")).toHaveValue("Mine");
  });

  it("goes on showing an update what is typed after its preview", async () => {
    const client = renderCreate({});
    const title = (): HTMLElement => screen.getByLabelText("Pull Request title");
    const choose = (name: string): void => {
      fireEvent.click(screen.getByRole("radio", { name }));
    };
    choose("Update");
    fireEvent.change(screen.getByLabelText("Pull Request number"), { target: { value: "7" } });
    fireEvent.click(screen.getByRole("button", { name: "Preview" }));
    await waitFor(() => expect(client.prPreview).toHaveBeenCalled());
    await waitFor(() => expect(screen.getByRole("radio", { name: "Create" })).toBeEnabled());
    choose("Create");
    fireEvent.change(title(), { target: { value: "New" } });
    choose("Update");
    expect(title()).toHaveValue("New");
  });

  it("fills the empty field of an edited update and leaves the branch's own text alone", async () => {
    renderCreate({});
    fireEvent.change(screen.getByLabelText("Pull Request body"), { target: { value: "" } });
    fireEvent.click(screen.getByRole("radio", { name: "Update" }));
    fireEvent.change(screen.getByLabelText("Pull Request number"), { target: { value: "7" } });
    fireEvent.change(screen.getByLabelText("Pull Request title"), { target: { value: "Own" } });
    fireEvent.click(screen.getByRole("button", { name: "Preview" }));
    await waitFor(() => expect(screen.getByLabelText("Pull Request body")).not.toHaveValue(""));
    expect(screen.getByLabelText("Pull Request title")).toHaveValue("Own");
    fireEvent.click(screen.getByRole("radio", { name: "Create" }));
    expect(screen.getByLabelText("Pull Request body")).toHaveValue("");
  });

  it("keeps what a preview of another branch composed out of the first branch's text", async () => {
    const client = makeClient();
    const at = (headBranchName: string): ReactNode => (
      <GovernedPullRequestCard
        projectId={PROJECT}
        headBranchName={headBranchName}
        ownerAndRepo="oscharko-dev/Keiko"
        baseBranchName="dev"
        client={client}
      />
    );
    const { rerender } = render(at("first"));
    fireEvent.click(screen.getByRole("radio", { name: "Update" }));
    fireEvent.change(screen.getByLabelText("Pull Request number"), { target: { value: "7" } });
    rerender(at("second"));
    fireEvent.click(screen.getByRole("button", { name: "Preview" }));
    await waitFor(() => expect(screen.getByLabelText("Pull Request title")).not.toHaveValue(""));
    rerender(at("first"));
    fireEvent.click(screen.getByRole("radio", { name: "Create" }));
    expect(screen.getByLabelText("Pull Request title")).toHaveValue("");
  });

  it("keeps an update's preview of a typed branch out of the text of the branch in use", async () => {
    render(
      <GovernedPullRequestCard
        projectId={PROJECT}
        headBranchName="first"
        ownerAndRepo="oscharko-dev/Keiko"
        baseBranchName="dev"
        client={makeClient()}
      />,
    );
    const title = (): HTMLElement => screen.getByLabelText("Pull Request title");
    fireEvent.change(title(), { target: { value: "For first" } });
    fireEvent.click(screen.getByRole("radio", { name: "Update" }));
    fireEvent.change(screen.getByLabelText("Pull Request number"), { target: { value: "7" } });
    fireEvent.change(screen.getByLabelText("From"), { target: { value: "topic" } });
    fireEvent.click(screen.getByRole("button", { name: "Preview" }));
    await waitFor(() => expect(screen.getByLabelText("Pull Request body")).not.toHaveValue(""));
    expect(title()).toHaveValue("For first");
    fireEvent.click(screen.getByRole("radio", { name: "Create" }));
    expect(title()).toHaveValue("For first");
    expect(screen.getByLabelText("Pull Request body")).toHaveValue("");
  });

  it("offers a fetch where the branch on the server differs, and none where no answer came", async () => {
    const fetchState = vi.fn();
    const prExecute = vi
      .fn<GovernedPullRequestClient["prExecute"]>()
      .mockResolvedValueOnce(
        makeExecute({ status: "recovery-required", executionErrorCode: "precondition-failed" }),
      )
      .mockResolvedValue(
        makeExecute({ status: "recovery-required", executionErrorCode: "timeout" }),
      );
    renderCreate({ prExecute }, { fetch: fetchState });
    await submitAndConfirm();
    const differs = await screen.findByTestId("git-send-notice");
    fireEvent.click(within(differs).getByRole("button", { name: "Fetch" }));
    expect(fetchState).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId("git-send-notice")).not.toBeInTheDocument();
    await submitAndConfirm();
    const unanswered = await screen.findByTestId("git-send-notice");
    expect(within(unanswered).queryByRole("button")).not.toBeInTheDocument();
  });

  it("starts an update with the text of the branch it is chosen on", () => {
    const at = (headBranchName: string): ReactNode => (
      <GovernedPullRequestCard
        projectId={PROJECT}
        headBranchName={headBranchName}
        client={makeClient()}
      />
    );
    const { rerender } = render(at("first"));
    const title = (): HTMLElement => screen.getByLabelText("Pull Request title");
    fireEvent.change(title(), { target: { value: "For first" } });
    rerender(at("second"));
    fireEvent.change(title(), { target: { value: "For second" } });
    fireEvent.click(screen.getByRole("radio", { name: "Update" }));
    expect(title()).toHaveValue("For second");
  });

  it("shows an update what was last typed until its own text is edited", () => {
    renderCreate({});
    const title = (): HTMLElement => screen.getByLabelText("Pull Request title");
    const choose = (name: string): void => {
      fireEvent.click(screen.getByRole("radio", { name }));
    };
    choose("Update");
    choose("Create");
    fireEvent.change(title(), { target: { value: "New" } });
    choose("Update");
    expect(title()).toHaveValue("New");
    fireEvent.change(title(), { target: { value: "For the update" } });
    choose("Create");
    expect(title()).toHaveValue("New");
    choose("Update");
    expect(title()).toHaveValue("For the update");
  });

  it("names the target branch when it is not allowed", async () => {
    renderCreate({
      prPreview: vi.fn(async () =>
        makePreview({ review: makeReview({ refusal: "base-not-allowed" }) }),
      ),
    });
    fireEvent.click(screen.getByTestId("gpr-submit"));
    expect(await screen.findByTestId("git-send-notice")).toHaveTextContent(
      "The pull request can't go into dev",
    );
  });

  // #3389 (epic #3384 correction 1): the approval-less draft->ready transition through this generic
  // command center is closed. "Mark ready" is no longer an option in the Draft state select — the
  // failing-before-fix case is exactly the removed test above, which selected "to-ready" and
  // asserted `convertFromDraft: true` reached the generic pr-update execute call.
  it("does not offer Mark ready — the draft->ready transition moved to the dedicated pr-mark-ready intent", () => {
    render(<GovernedPullRequestCard projectId={PROJECT} client={makeClient({})} />);
    fireEvent.click(screen.getByLabelText("Update"));
    const select = screen.getByLabelText("Draft state");
    const optionValues = [...select.querySelectorAll("option")].map((option) => option.value);
    expect(optionValues).toEqual(["none", "to-draft"]);
    expect(screen.getByTestId("gpr-mark-ready-hint")).toHaveTextContent("Propose ready");
  });

  it("surfaces a policy-blocked outcome with its reason", async () => {
    const prExecute = vi.fn(async () =>
      makeExecute({
        status: "blocked",
        blockReason: "policy-pack-blocked",
      }),
    );
    render(<GovernedPullRequestCard projectId={PROJECT} client={makeClient({ prExecute })} />);
    fillForm();
    fireEvent.change(screen.getByLabelText("From"), {
      target: { value: "claude/issue-477-x" },
    });
    await submitAndConfirm();
    const notice = await screen.findByTestId("git-send-notice");
    expect(notice).toHaveTextContent("The rules here don't allow this pull request");
    expectOnlyInDetails(notice, "reason: policy-pack-blocked");
  });

  it.each([
    ["already-exists", "claude/issue-477-x already has a pull request"],
    ["base-missing", "The pull request can't go into dev"],
    ["head-unpublished", "claude/issue-477-x isn't fully on the server yet"],
    ["validation-error", "The server refused this pull request"],
    ["permission-denied", "The server refused this pull request"],
    ["rate-limited", "The server takes no more requests right now"],
    ["provider-unavailable", "The server's answer didn't arrive"],
  ])("says a server's %s in words", async (prRejectionReason, title) => {
    const prExecute = vi.fn(async () =>
      makeExecute({
        // What the server really says beside a rejection it knows a way out of.
        status: "recovery-required",
        executionErrorCode: "provider-rejected",
        prRejectionReason,
        recoveryDisposition: "user-fixable",
      }),
    );
    render(<GovernedPullRequestCard projectId={PROJECT} client={makeClient({ prExecute })} />);
    fillForm();
    fireEvent.change(screen.getByLabelText("From"), {
      target: { value: "claude/issue-477-x" },
    });
    await submitAndConfirm();
    const notice = await screen.findByTestId("git-send-notice");
    expect(notice).toHaveTextContent(title);
    expectOnlyInDetails(notice, `rejected: ${prRejectionReason}`);
  });

  it("scrolls the card so that the answer is in sight", async () => {
    vi.spyOn(HTMLElement.prototype, "offsetTop", "get").mockReturnValue(700);
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(80);
    vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(500);
    const prExecute = vi.fn(async () => makeExecute({ createdPrExternalId: "7" }));
    render(<GovernedPullRequestCard projectId={PROJECT} client={makeClient({ prExecute })} />);
    fillForm();
    fireEvent.change(screen.getByLabelText("From"), { target: { value: "topic" } });
    await submitAndConfirm();
    const answer = (await screen.findByTestId("gpr-created")).parentElement;
    // The card scrolls in an effect, so the answer is on screen a moment before it is in sight.
    await waitFor(() => expect(answer?.parentElement?.scrollTop).toBe(280));
    vi.restoreAllMocks();
  });

  it("surfaces provider-auth failures without raw provider details", async () => {
    const prExecute = vi.fn(async () =>
      makeExecute({
        status: "failed",
        executionErrorCode: "provider-rejected",
        prRejectionReason: "provider-auth",
        recoveryDisposition: "user-fixable",
        recoveryActionHint: "Reconnect provider access.",
      }),
    );
    render(<GovernedPullRequestCard projectId={PROJECT} client={makeClient({ prExecute })} />);
    fillForm();
    fireEvent.change(screen.getByLabelText("From"), {
      target: { value: "claude/issue-477-x" },
    });
    await submitAndConfirm();
    const notice = await screen.findByTestId("git-send-notice");
    expect(notice).toHaveTextContent("The pull request was not created");
    expectOnlyInDetails(notice, "rejected: provider-auth");
    expectOnlyInDetails(notice, "hint: Reconnect provider access.");
    expect(notice).not.toHaveTextContent(/token|secret|authorization/i);
  });

  it("renders API failures as a readable alert", async () => {
    const prExecute = vi.fn(() =>
      Promise.reject(
        new ApiError("GIT_DELIVERY_PR_WORKTREE_UNAVAILABLE", "worktree unavailable", 409),
      ),
    );
    render(<GovernedPullRequestCard projectId={PROJECT} client={makeClient({ prExecute })} />);
    fillForm();
    fireEvent.change(screen.getByLabelText("From"), {
      target: { value: "claude/issue-477-x" },
    });
    await submitAndConfirm();
    expect(await screen.findByRole("alert")).toHaveTextContent("The pull request was not created");
    expectOnlyInDetails(
      screen.getByTestId("git-send-notice"),
      "worktree unavailable (GIT_DELIVERY_PR_WORKTREE_UNAVAILABLE)",
    );
  });

  it("hides a finished outcome when the action kind or target changes", async () => {
    render(
      <GovernedPullRequestCard
        projectId={PROJECT}
        headBranchName="claude/issue-477-x"
        client={makeClient()}
      />,
    );
    fillForm();
    await submitAndConfirm();
    expect(await screen.findByTestId("gpr-created")).toBeInTheDocument();
    // Switching Create → Update retargets the form: the old "created" banner must disappear —
    // it describes a different action than the one the form now names.
    fireEvent.click(screen.getByRole("radio", { name: "Update" }));
    expect(screen.queryByTestId("gpr-created")).not.toBeInTheDocument();
    expect(screen.getByTestId("gpr-live")).toHaveTextContent("");
    // Returning to the executed target restores the still-valid outcome.
    fireEvent.click(screen.getByRole("radio", { name: "Create" }));
    expect(screen.getByTestId("gpr-created")).toBeInTheDocument();
  });

  it("hides a stale readiness panel when a target field changes after a preview", async () => {
    render(
      <GovernedPullRequestCard
        projectId={PROJECT}
        headBranchName="claude/issue-477-x"
        client={makeClient()}
      />,
    );
    fillForm();
    fireEvent.click(screen.getByRole("button", { name: "Preview" }));
    expect(await screen.findByTestId("gpr-readiness")).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Into"), { target: { value: "main" } });
    expect(screen.queryByTestId("gpr-readiness")).not.toBeInTheDocument();
  });

  it("gates the update flow on a numeric PR number and explains the format", () => {
    const client = makeClient();
    render(
      <GovernedPullRequestCard
        projectId={PROJECT}
        headBranchName="claude/issue-477-x"
        client={client}
      />,
    );
    fillForm();
    fireEvent.click(screen.getByRole("radio", { name: "Update" }));
    fireEvent.change(screen.getByLabelText("Pull Request number"), {
      target: { value: "PR#12" },
    });
    expect(screen.getByTestId("gpr-pr-number-hint")).toHaveTextContent(
      "numeric Pull Request number",
    );
    expect(screen.getByLabelText("Pull Request number")).toHaveAttribute("aria-invalid", "true");
    fireEvent.click(screen.getByRole("button", { name: "Preview" }));
    fireEvent.click(screen.getByTestId("gpr-submit"));
    expect(client.prPreview).not.toHaveBeenCalled();
    expect(client.prExecute).not.toHaveBeenCalled();
  });

  // #3387: the create/update mutation now requires an actually consumed, server-issued approval
  // claim unconditionally. Before `prApprove` existed on this client and `runExecute` minted it,
  // `prExecute` was called directly with no `approval` field, and the real BFF route
  // (`createHandlePrExecute`) would have returned `approval-required` forever — this test's second
  // assertion (`approval` present on the execute call) would have failed against that prior code.
  it("mints a pull-request approval claim and attaches it to execute (#3387)", async () => {
    const prApprove = vi.fn(async () => makeApprove());
    const prExecute = vi.fn(async () => makeExecute({ createdPrExternalId: "1499" }));
    render(
      <GovernedPullRequestCard
        projectId={PROJECT}
        headBranchName="claude/issue-477-x"
        client={makeClient({ prApprove, prExecute })}
      />,
    );
    fillForm();
    await submitAndConfirm();
    expect(await screen.findByTestId("gpr-created")).toBeInTheDocument();
    expect(prApprove).toHaveBeenCalledTimes(1);
    expect(prExecute).toHaveBeenCalledWith(
      expect.objectContaining({ approval: makeApprove().approval }),
    );
  });

  it("fails closed before execute when the injected client has no approval capability", async () => {
    const prExecute = vi.fn(async () => makeExecute());
    const client = makeClient({ prApprove: undefined, prExecute });
    render(
      <GovernedPullRequestCard
        projectId={PROJECT}
        headBranchName="claude/issue-477-x"
        client={client}
      />,
    );
    fillForm();
    await submitAndConfirm();
    expectOnlyInDetails(
      await screen.findByTestId("git-send-notice"),
      "pr-approval-client-unavailable",
    );
    expect(prExecute).not.toHaveBeenCalled();
  });
});

// #3399: the governed PR-description preview -> approve -> apply lifecycle rendered by
// GovernedPullRequestCard's Description panel.
describe("GovernedPullRequestCard — PR description application (#3399)", () => {
  it("renders no description panel when the injected client omits any of the three methods", () => {
    render(<GovernedPullRequestCard projectId={PROJECT} client={makeClient()} />);
    expect(screen.queryByTestId("gpr-description")).not.toBeInTheDocument();
  });

  it("previews, approves, and applies, rendering the confirmed 'current' state", async () => {
    const client = makeDescriptionClient();
    render(<GovernedPullRequestCard projectId={PROJECT} client={client} />);
    fillDescriptionForm();

    fireEvent.click(screen.getByTestId("gpr-description-preview-button"));
    expect(await screen.findByTestId("gpr-description-preview")).toHaveTextContent(
      "generated by Keiko",
    );
    // The server-rendered final body — including the trusted "by Keiko" attribution and the
    // managed-region markers — is shown byte-for-byte, never recomposed here.
    expect(screen.getByTestId("gpr-description-preview")).toHaveTextContent(
      "<!-- keiko:managed:v1:start -->",
    );

    const approveButton = screen.getByTestId("gpr-description-approve-button");
    const applyButton = screen.getByTestId("gpr-description-apply-button");
    expect(approveButton).not.toBeDisabled();
    expect(applyButton).toBeDisabled();

    fireEvent.click(approveButton);
    await waitFor(() => expect(client.prDescriptionApprove).toHaveBeenCalledTimes(1));
    expect(client.prDescriptionApprove).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: PROJECT,
        ownerAndRepo: "oscharko-dev/Keiko",
        prNumber: 1499,
        proposalId: "prop-1",
      }),
    );
    // The button is there all along; the approval enables it.
    await waitFor(() =>
      expect(screen.getByTestId("gpr-description-apply-button")).not.toBeDisabled(),
    );

    fireEvent.click(screen.getByTestId("gpr-description-apply-button"));
    await waitFor(() =>
      expect(screen.getByTestId("gpr-description-state")).toHaveAttribute("data-state", "current"),
    );
    expect(screen.getByTestId("gpr-description-state")).toHaveTextContent("Applied and confirmed");
  });

  it("reviews the exact Workbench proposal without generating a second preview", async () => {
    const review = vi.fn(async () => descriptionPreviewResult());
    const client = makeDescriptionClient({ prDescriptionReview: review });
    const descriptionProposal = {
      projectId: PROJECT,
      ownerAndRepo: "oscharko-dev/Keiko",
      prNumber: 1499,
      proposalId: "prop-1",
      snapshotDigest: "d".repeat(64),
    };
    render(
      <GovernedPullRequestCard
        projectId={PROJECT}
        client={client}
        descriptionProposal={descriptionProposal}
      />,
    );

    expect(await screen.findByTestId("gpr-description-preview")).toHaveTextContent(
      "generated by Keiko",
    );
    expect(review).toHaveBeenCalledExactlyOnceWith(descriptionProposal);
    expect(client.prDescriptionPreview).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId("gpr-description-approve-button"));
    await waitFor(() => expect(client.prDescriptionApprove).toHaveBeenCalledOnce());
    expect(client.prDescriptionApprove).toHaveBeenCalledWith(descriptionProposal);
  });

  // #3390 — a retained proposal lives minutes, the pull request it describes lives as long as the
  // change does. When the proposal has lapsed the Workbench still knows WHICH pull request the
  // description belongs to and hands that target over alone, so the panel must open ON that pull
  // request, ready to preview, instead of an empty form the operator has to retype from memory.
  it("prefills the description form from a known pull request that has no retained proposal", async () => {
    const review = vi.fn(async () => descriptionPreviewResult());
    const client = makeDescriptionClient({ prDescriptionReview: review });
    render(
      <GovernedPullRequestCard
        projectId={PROJECT}
        client={client}
        ownerAndRepo="oscharko-dev/Keiko"
        descriptionPrNumber={1499}
      />,
    );

    expect(screen.getByLabelText("Description repository (owner/repo)")).toHaveValue(
      "oscharko-dev/Keiko",
    );
    expect(screen.getByLabelText("Description pull request number")).toHaveValue("1499");
    // Nothing is reviewed on mount: there is no proposal to review, only a target to preview.
    expect(review).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId("gpr-description-preview-button"));
    await screen.findByTestId("gpr-description-preview");
    expect(client.prDescriptionPreview).toHaveBeenCalledWith(
      expect.objectContaining({ ownerAndRepo: "oscharko-dev/Keiko", prNumber: 1499 }),
    );
  });

  it("one-use approval: applying clears the approval, so a second Apply click is disabled again", async () => {
    const client = makeDescriptionClient();
    render(<GovernedPullRequestCard projectId={PROJECT} client={client} />);
    fillDescriptionForm();
    fireEvent.click(screen.getByTestId("gpr-description-preview-button"));
    await screen.findByTestId("gpr-description-preview");
    fireEvent.click(screen.getByTestId("gpr-description-approve-button"));
    await waitFor(() =>
      expect(screen.getByTestId("gpr-description-apply-button")).not.toBeDisabled(),
    );

    fireEvent.click(screen.getByTestId("gpr-description-apply-button"));
    await screen.findByTestId("gpr-description-state");

    expect(client.prDescriptionApply).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("gpr-description-apply-button")).toBeDisabled();
    expect(screen.getByTestId("gpr-description-approve-button")).toBeDisabled();
  });

  it.each([
    ["stale", "Stale — refresh the preview"],
    ["partial", "Applied — partially generated"],
    ["fallback", "Applied — generated without the model"],
    ["failed", "Failed — not applied"],
  ] as const)("renders the distinct '%s' status after apply", async (state, label) => {
    const client = makeDescriptionClient({
      prDescriptionApply: vi.fn(async () =>
        descriptionObservedResult({
          state,
          reason:
            state === "stale"
              ? "stale-pr"
              : state === "partial"
                ? "partial-applied"
                : state === "fallback"
                  ? "fallback-applied"
                  : "provider-failed",
          completeness: state === "partial" || state === "fallback" ? state : "complete",
          effect: state === "partial" || state === "fallback" ? "confirmed" : "none",
        }),
      ),
    });
    render(<GovernedPullRequestCard projectId={PROJECT} client={client} />);
    fillDescriptionForm();
    fireEvent.click(screen.getByTestId("gpr-description-preview-button"));
    await screen.findByTestId("gpr-description-preview");
    fireEvent.click(screen.getByTestId("gpr-description-approve-button"));
    await waitFor(() =>
      expect(screen.getByTestId("gpr-description-apply-button")).not.toBeDisabled(),
    );
    fireEvent.click(screen.getByTestId("gpr-description-apply-button"));

    // The status line exists since the preview: wait for its state, not for the line.
    await waitFor(() =>
      expect(screen.getByTestId("gpr-description-state")).toHaveAttribute("data-state", state),
    );
    expect(screen.getByTestId("gpr-description-state")).toHaveTextContent(label);
  });

  it("renders a blocked outcome by reason without ever calling apply", async () => {
    const client = makeDescriptionClient({
      prDescriptionPreview: vi.fn(async () => descriptionBlockedResult("approval-required")),
    });
    render(<GovernedPullRequestCard projectId={PROJECT} client={client} />);
    fillDescriptionForm();
    fireEvent.click(screen.getByTestId("gpr-description-preview-button"));
    expect(await screen.findByTestId("gpr-description-state")).toHaveAttribute(
      "data-state",
      "blocked",
    );
    expect(screen.getByTestId("gpr-description-approve-button")).toBeDisabled();
    expect(client.prDescriptionApply).not.toHaveBeenCalled();
  });

  it("disables approve/apply and shows refresh guidance on a stale preview", async () => {
    const client = makeDescriptionClient({
      prDescriptionPreview: vi.fn(async () =>
        descriptionPreviewResult({ state: "stale", reason: "stale-pr" }),
      ),
    });
    render(<GovernedPullRequestCard projectId={PROJECT} client={client} />);
    fillDescriptionForm();
    fireEvent.click(screen.getByTestId("gpr-description-preview-button"));
    expect(await screen.findByTestId("gpr-description-refresh-hint")).toHaveTextContent(
      "Preview again",
    );
    expect(screen.getByTestId("gpr-description-approve-button")).toBeDisabled();
    expect(screen.getByTestId("gpr-description-apply-button")).toBeDisabled();
  });

  it("hides the stale preview/approval and shows refresh guidance when the target changes after preview", async () => {
    const client = makeDescriptionClient();
    render(<GovernedPullRequestCard projectId={PROJECT} client={client} />);
    fillDescriptionForm();
    fireEvent.click(screen.getByTestId("gpr-description-preview-button"));
    await screen.findByTestId("gpr-description-preview");

    fireEvent.change(screen.getByLabelText("Description pull request number"), {
      target: { value: "1500" },
    });

    expect(screen.queryByTestId("gpr-description-preview")).not.toBeInTheDocument();
    expect(screen.queryByTestId("gpr-description-state")).not.toBeInTheDocument();
    expect(screen.getByTestId("gpr-description-refresh-hint")).toHaveTextContent(
      "changed since the last preview",
    );
    expect(screen.getByTestId("gpr-description-approve-button")).toBeDisabled();
  });

  it("surfaces a readable API error without touching apply", async () => {
    const client = makeDescriptionClient({
      prDescriptionPreview: vi.fn(() =>
        Promise.reject(new ApiError("GIT_DELIVERY_PR_DESCRIPTION_UNAVAILABLE", "unavailable", 503)),
      ),
    });
    render(<GovernedPullRequestCard projectId={PROJECT} client={client} />);
    fillDescriptionForm();
    fireEvent.click(screen.getByTestId("gpr-description-preview-button"));
    await waitFor(() =>
      expect(
        screen.getByText("unavailable (GIT_DELIVERY_PR_DESCRIPTION_UNAVAILABLE)"),
      ).toBeInTheDocument(),
    );
    expect(client.prDescriptionApply).not.toHaveBeenCalled();
  });

  // Owner audit b1-15 — the previewedKey/targetKey comparison compared the raw form string against
  // `String(async.target.prNumber)` (the server-issued number, which never has leading zeros), so a
  // PR number typed with leading zeros never matched its own just-completed preview. Failing-before:
  // `gpr-description-preview` was absent and the approve button stayed disabled after this exact
  // click sequence.
  it("keeps a successful preview visible when the PR number was typed with leading zeros", async () => {
    const client = makeDescriptionClient({
      prDescriptionPreview: vi.fn(async (input) => {
        expect(input.prNumber).toBe(42);
        return descriptionPreviewResult();
      }),
    });
    render(<GovernedPullRequestCard projectId={PROJECT} client={client} />);
    fillDescriptionForm("0042");
    fireEvent.click(screen.getByTestId("gpr-description-preview-button"));

    expect(await screen.findByTestId("gpr-description-preview")).toHaveTextContent(
      "generated by Keiko",
    );
    expect(screen.getByTestId("gpr-description-approve-button")).not.toBeDisabled();
    expect(screen.queryByTestId("gpr-description-refresh-hint")).not.toBeInTheDocument();
  });

  // #3390 (five-flow qualification, epic #3384): the governed draft-to-ready transition changes the
  // pull request's own `isDraft` identity, so an already-applied description's confirmed status is
  // bound to an identity that no longer exists. Before this control the panel could CHANGE the
  // description but never OBSERVE it: the only path to a fresh status was "Preview description",
  // which regenerates the artifact through the Model Gateway -- a paid model call to answer a
  // read-only question -- so the qualification flow had to reach past the UI and POST
  // `/api/git-delivery/pr-description/status` itself. `prDescriptionStatus` was already declared on
  // the git-client seam (git-client-seam.ts) for exactly this and left wired to no control; this
  // completes that seam rather than introducing a second status concept (AGENTS.md §5).
  it("refreshes the applied description status against the current pull-request identity", async () => {
    const prDescriptionStatus = vi.fn(async () =>
      descriptionObservedResult({ effect: "reconciled" }),
    );
    const client = makeDescriptionClient({ prDescriptionStatus });
    render(<GovernedPullRequestCard projectId={PROJECT} client={client} />);
    fillDescriptionForm();

    fireEvent.click(screen.getByTestId("gpr-description-status-button"));
    await waitFor(() => expect(prDescriptionStatus).toHaveBeenCalledTimes(1));
    expect(prDescriptionStatus).toHaveBeenCalledWith({
      projectId: PROJECT,
      ownerAndRepo: "oscharko-dev/Keiko",
      prNumber: 1499,
    });
    await waitFor(() =>
      expect(screen.getByTestId("gpr-description-state")).toHaveAttribute("data-state", "current"),
    );
    // Observing is not generating: a status read never reaches the Model Gateway and never applies.
    expect(client.prDescriptionPreview).not.toHaveBeenCalled();
    expect(client.prDescriptionApply).not.toHaveBeenCalled();
  });

  it("never discards a pending proposal: the status control is unavailable while one is live", async () => {
    const prDescriptionStatus = vi.fn(async () => descriptionObservedResult());
    const client = makeDescriptionClient({ prDescriptionStatus });
    render(<GovernedPullRequestCard projectId={PROJECT} client={client} />);
    fillDescriptionForm();
    expect(screen.getByTestId("gpr-description-status-button")).not.toBeDisabled();

    fireEvent.click(screen.getByTestId("gpr-description-preview-button"));
    await screen.findByTestId("gpr-description-preview");
    expect(screen.getByTestId("gpr-description-status-button")).toBeDisabled();

    fireEvent.click(screen.getByTestId("gpr-description-approve-button"));
    await waitFor(() =>
      expect(screen.getByTestId("gpr-description-apply-button")).not.toBeDisabled(),
    );
    expect(screen.getByTestId("gpr-description-status-button")).toBeDisabled();

    // Apply spends the one-use proposal, so observing the result becomes available again.
    fireEvent.click(screen.getByTestId("gpr-description-apply-button"));
    await screen.findByTestId("gpr-description-state");
    await waitFor(() =>
      expect(screen.getByTestId("gpr-description-status-button")).not.toBeDisabled(),
    );
    expect(prDescriptionStatus).not.toHaveBeenCalled();
  });

  it("renders no status control when the injected client omits the status reader", () => {
    render(<GovernedPullRequestCard projectId={PROJECT} client={makeDescriptionClient()} />);
    expect(screen.getByTestId("gpr-description")).toBeInTheDocument();
    expect(screen.queryByTestId("gpr-description-status-button")).not.toBeInTheDocument();
  });

  it("surfaces a readable API error from the status read without touching apply", async () => {
    const client = makeDescriptionClient({
      prDescriptionStatus: vi.fn(() =>
        Promise.reject(new ApiError("GIT_DELIVERY_PR_DESCRIPTION_UNAVAILABLE", "unavailable", 503)),
      ),
    });
    render(<GovernedPullRequestCard projectId={PROJECT} client={client} />);
    fillDescriptionForm();
    fireEvent.click(screen.getByTestId("gpr-description-status-button"));
    await waitFor(() =>
      expect(
        screen.getByText("unavailable (GIT_DELIVERY_PR_DESCRIPTION_UNAVAILABLE)"),
      ).toBeInTheDocument(),
    );
    expect(client.prDescriptionApply).not.toHaveBeenCalled();
  });
});

// Locale review residual: the Description panel was 100% hardcoded English (no i18n hook at all)
// even though the task brief for this surface lists EN/DE strings as a deliverable. Every string is
// now routed through the site-wide i18n mechanism (@/lib/i18n + i18n-messages.en/de.ts) that this
// card's siblings in the git-client widget family already use (GitChangeScopePill.tsx,
// GitClientWindow.tsx) — asserting the DE rendering for the state labels and the action buttons.
describe("GovernedPullRequestCard — Description panel localization (DE)", () => {
  afterEach(() => {
    window.localStorage.clear();
    resetLoadedMessageCatalogs();
  });

  function renderDescriptionPanelInGerman(
    client: GovernedPullRequestClient,
  ): ReturnType<typeof render> {
    window.localStorage.setItem(I18N_STORAGE_KEY, "de");
    return render(
      <I18nProvider>
        <GovernedPullRequestCard projectId={PROJECT} client={client} />
      </I18nProvider>,
    );
  }

  it("renders the action buttons in German", async () => {
    await loadLocaleMessages("de");
    renderDescriptionPanelInGerman(
      makeDescriptionClient({
        prDescriptionStatus: vi.fn(async () => descriptionObservedResult()),
      }),
    );

    expect(
      await screen.findByRole("button", { name: "Beschreibung als Vorschau anzeigen" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Genehmigen" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Übernehmen" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Status aktualisieren" })).toBeInTheDocument();
    // The EN wording must not leak through once German is selected.
    expect(screen.queryByRole("button", { name: "Preview description" })).not.toBeInTheDocument();
  });

  it("renders the 'current' state label in German after preview -> approve -> apply", async () => {
    await loadLocaleMessages("de");
    const client = makeDescriptionClient();
    renderDescriptionPanelInGerman(client);

    fireEvent.change(await screen.findByLabelText("Beschreibung Repository (Besitzer/Repo)"), {
      target: { value: "oscharko-dev/Keiko" },
    });
    fireEvent.change(screen.getByLabelText("Beschreibung Pull-Request-Nummer"), {
      target: { value: "1499" },
    });

    fireEvent.click(screen.getByTestId("gpr-description-preview-button"));
    await screen.findByTestId("gpr-description-preview");
    fireEvent.click(screen.getByTestId("gpr-description-approve-button"));
    await waitFor(() =>
      expect(screen.getByTestId("gpr-description-apply-button")).not.toBeDisabled(),
    );
    fireEvent.click(screen.getByTestId("gpr-description-apply-button"));

    await waitFor(() =>
      expect(screen.getByTestId("gpr-description-state")).toHaveTextContent(
        "Übernommen und bestätigt",
      ),
    );
  });

  it.each([
    ["stale", "Veraltet — Vorschau aktualisieren"],
    ["partial", "Übernommen — teilweise generiert"],
    ["fallback", "Übernommen — ohne Modell generiert"],
    ["failed", "Fehlgeschlagen — nicht übernommen"],
  ] as const)("renders the distinct '%s' status label in German", async (state, label) => {
    await loadLocaleMessages("de");
    const client = makeDescriptionClient({
      prDescriptionApply: vi.fn(async () =>
        descriptionObservedResult({
          state,
          reason:
            state === "stale"
              ? "stale-pr"
              : state === "partial"
                ? "partial-applied"
                : state === "fallback"
                  ? "fallback-applied"
                  : "provider-failed",
          completeness: state === "partial" || state === "fallback" ? state : "complete",
          effect: state === "partial" || state === "fallback" ? "confirmed" : "none",
        }),
      ),
    });
    renderDescriptionPanelInGerman(client);

    fireEvent.change(await screen.findByLabelText("Beschreibung Repository (Besitzer/Repo)"), {
      target: { value: "oscharko-dev/Keiko" },
    });
    fireEvent.change(screen.getByLabelText("Beschreibung Pull-Request-Nummer"), {
      target: { value: "1499" },
    });
    fireEvent.click(screen.getByTestId("gpr-description-preview-button"));
    await screen.findByTestId("gpr-description-preview");
    fireEvent.click(screen.getByTestId("gpr-description-approve-button"));
    await waitFor(() =>
      expect(screen.getByTestId("gpr-description-apply-button")).not.toBeDisabled(),
    );
    fireEvent.click(screen.getByTestId("gpr-description-apply-button"));

    // The status line exists since the preview: wait for its label, not for the line.
    await waitFor(() =>
      expect(screen.getByTestId("gpr-description-state")).toHaveTextContent(label),
    );
  });
});
