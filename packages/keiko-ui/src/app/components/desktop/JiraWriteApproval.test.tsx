import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChatToolWriteApprovalView } from "@oscharko-dev/keiko-contracts";
import type { GitHubReleaseConfirmation } from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import { useRef, type ReactNode } from "react";
import { JiraWriteApproval } from "./JiraWriteApproval";
import { useFollowNewest } from "@/lib/useFollowNewest";
import { I18N_STORAGE_KEY, I18nProvider } from "@/lib/i18n";
import { ApiError } from "@/lib/api";
import * as diagnostics from "@/lib/client-diagnostics";
import { expectDiagnosticWireAccepted } from "@/test-utils/diagnostic-wire";

const call = {
  id: "call-1",
  name: "jira_edit",
  arguments: { issueKey: "LAB-1", fields: { summary: "Reviewed change" } },
};
function approval(id = "approval-1"): ChatToolWriteApprovalView {
  return {
    kind: "jira-chat-write",
    approvalId: id,
    chatId: "chat-1",
    podId: "11111111-1111-4111-8111-111111111111",
    bindingGeneration: 1,
    authenticationGeneration: 1,
    invocationId: "action-1",
    operation: "jira.edit",
    actionDigest: "a".repeat(64),
    requestedAt: Date.now(),
    expiresAt: Date.now() + 60000,
    state: "pending",
  };
}
afterEach(() => {
  vi.useRealTimers();
});
// The chat log around a card: the live region a waiting decision asks to be shown in.
function LiveLog({ children }: { readonly children: ReactNode }): ReactNode {
  const follow = useFollowNewest(useRef<HTMLElement | null>(null), "log");
  return (
    <div ref={follow.regionRef} role="log" data-following={String(!follow.paused)}>
      {children}
    </div>
  );
}
async function ready(): Promise<void> {
  await waitFor(() =>
    expect(screen.getByRole("button", { name: "Approve this action" })).toBeEnabled(),
  );
}
function publishReleaseApproval(
  release: Partial<
    Pick<GitHubReleaseConfirmation, "bodyTruncated" | "assets" | "assetCount" | "prerelease">
  > = {},
): ChatToolWriteApprovalView {
  const prerelease = release.prerelease ?? true;
  return {
    kind: "mcp-chat-write",
    configurationDigest: "c".repeat(64),
    chatId: "chat",
    invocationId: "call-1",
    approvalId: "approval-1",
    operation: "github.publish-release",
    actionDigest: "a".repeat(64),
    state: "pending",
    requestedAt: Date.now(),
    expiresAt: Date.now() + 60_000,
    githubMutation: {
      operation: "github.publish-release",
      repository: "fixture/project",
      repositoryId: 9,
      release: {
        id: 501,
        tag: "v1.2.0",
        target: "main",
        commit: "e".repeat(40),
        tagExists: false,
        title: "Spring release",
        body: "Notes that become public.",
        bodyTruncated: false,
        assets: [],
        assetCount: 0,
        ...release,
        prerelease,
        becomesLatest: !prerelease,
      },
    },
  };
}

describe("Jira Chat write approvals", () => {
  it("checks current actionability, shows the exact action and requires explicit keyboard approval", async () => {
    const view = approval();
    const observe = vi.fn().mockResolvedValue(view);
    const decide = vi.fn().mockResolvedValue({ ...view, state: "approved" });
    const { container } = render(
      <JiraWriteApproval
        approval={view}
        call={call}
        turnState="pending"
        observe={observe}
        decide={decide}
      />,
    );
    expect(screen.getByRole("button", { name: "Approve this action" })).toBeDisabled();
    await ready();
    const details = screen.getByRole("group", { name: "Proposed action details" });
    expect(details).toHaveTextContent("Issue");
    expect(details).toHaveTextContent("LAB-1");
    expect(details).toHaveTextContent("Summary");
    expect(screen.queryByText("summary", { exact: true })).toBeNull();
    expect(details).toHaveTextContent("Reviewed change");
    expect(observe).toHaveBeenCalledExactlyOnceWith(view.approvalId);
    expect(decide).not.toHaveBeenCalled();
    const user = userEvent.setup();
    await user.tab();
    expect(screen.getByRole("button", { name: "Approve this action" })).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(await screen.findByText("Approved for this action")).toBeVisible();
    expect(decide).toHaveBeenCalledExactlyOnceWith(view, "approve");
    expect(screen.queryByText("Jira change confirmed")).toBeNull();
    expect(await axe(container)).toHaveNoViolations();
  });
  // #4355: what the person can do decides the sentence, in the person's language.
  it.each([
    ["CHAT_WRITE_APPROVAL_UNAVAILABLE", "Diese Anfrage ist nicht mehr verfügbar."],
    ["VALIDATION_FAILED", "Keiko konnte das so nicht annehmen."],
    ["JIRA_AUTHENTICATION_FAILED", "Jira hat das Token dieser Verbindung abgelehnt."],
    ["SOMETHING_UNKNOWN", "Der aktuelle Aktionsstatus konnte nicht bestätigt werden."],
  ])("tells a failed decision with code %s in German as: %s", async (code, expected) => {
    window.localStorage.setItem(I18N_STORAGE_KEY, "de");
    try {
      const view = approval();
      const observe = vi.fn().mockResolvedValue(view);
      const decide = vi.fn().mockRejectedValue(new ApiError(code, "Private English detail", 409));
      render(
        <I18nProvider>
          <JiraWriteApproval
            approval={view}
            call={call}
            turnState="pending"
            observe={observe}
            decide={decide}
          />
        </I18nProvider>,
      );
      const approve = await screen.findByRole("button", { name: /Diese Aktion genehmigen/u });
      await waitFor(() => expect(approve).toBeEnabled());
      await userEvent.click(approve);
      const alert = await screen.findByRole("alert");
      expect(alert).toHaveTextContent(expected);
      expect(alert).not.toHaveTextContent("Private English detail");
    } finally {
      window.localStorage.removeItem(I18N_STORAGE_KEY);
    }
  });

  it("presents the bound GitHub merge strategy, base and head before the person decides", async () => {
    const view: ChatToolWriteApprovalView = {
      kind: "mcp-chat-write",
      configurationDigest: "c".repeat(64),
      chatId: "chat",
      invocationId: "call-1",
      approvalId: "approval-1",
      operation: "github.merge-pull-request",
      actionDigest: "a".repeat(64),
      state: "pending",
      requestedAt: Date.now(),
      expiresAt: Date.now() + 60_000,
      githubMutation: {
        operation: "github.merge-pull-request",
        repository: "fixture/project",
        repositoryId: 9,
        merge: {
          number: 3,
          strategy: "squash",
          baseRef: "dev",
          baseSha: "b".repeat(40),
          headSha: "d".repeat(40),
        },
      },
    };
    const decide = vi.fn().mockResolvedValue({ ...view, state: "approved" });
    render(
      <JiraWriteApproval
        approval={view}
        call={{ id: "call-1", name: "github_write", arguments: { number: 3, strategy: "squash" } }}
        turnState="pending"
        observe={vi.fn().mockResolvedValue(view)}
        decide={decide}
      />,
    );
    await ready();
    const details = screen.getByRole("group", { name: "Proposed action details" });
    for (const value of [
      "Source commit",
      "Target commit",
      "Merge strategy",
      "fixture/project",
      "squash",
      "dev",
      "d".repeat(40),
      "b".repeat(40),
    ])
      expect(details).toHaveTextContent(value);
    expect(screen.getByText("Merge pull request")).toBeVisible();
    expect(decide).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "Approve this action" }));
    expect(decide).toHaveBeenCalledExactlyOnceWith(view, "approve");
  });
  it("presents the draft release a person is asked to publish before they decide", async () => {
    const view = publishReleaseApproval();
    const decide = vi.fn().mockResolvedValue({ ...view, state: "approved" });
    render(
      <JiraWriteApproval
        approval={view}
        call={{ id: "call-1", name: "github_write", arguments: { releaseId: 501 } }}
        turnState="pending"
        observe={vi.fn().mockResolvedValue(view)}
        decide={decide}
      />,
    );
    await ready();
    const details = screen.getByRole("group", { name: "Proposed action details" });
    for (const value of ["Tag", "v1.2.0", "Target branch or commit", "main", "Release ID", "501"])
      expect(details).toHaveTextContent(value);
    // What becomes public, and where its new tag points, before anyone approves it.
    for (const value of [
      "Title",
      "Spring release",
      "Text",
      "Notes that become public.",
      "Pre-release",
      "Commit",
      "e".repeat(40),
      "Tag exists already",
    ])
      expect(details).toHaveTextContent(value);
    // Yes-or-no facts read as words, and a text that was not shortened says nothing about it.
    expect(within(details).getByText("Yes")).toBeVisible();
    // The tag does not exist yet, and a pre-release does not become the latest release.
    expect(within(details).getAllByText("No")).toHaveLength(2);
    expect(details).toHaveTextContent("Becomes the latest release");
    expect(details).toHaveTextContent("Attached files");
    expect(within(details).getByText("None")).toBeVisible();
    expect(details).not.toHaveTextContent(/\b(?:true|false)\b/u);
    expect(details).not.toHaveTextContent("Text shortened on this card");
    expect(screen.getByText("Publish release (public)")).toBeVisible();
    expect(decide).not.toHaveBeenCalled();
  });
  it.each([
    [true, "Notes generated by GitHub, unchanged"],
    [false, undefined],
  ] as const)(
    "says on a draft release card whether its notes are Keiko's generated notes (%s)",
    async (generated, line) => {
      const published = publishReleaseApproval();
      if (published.kind !== "mcp-chat-write") throw new TypeError("Unexpected approval kind");
      const view: ChatToolWriteApprovalView = {
        ...published,
        operation: "github.create-release",
        githubMutation: {
          operation: "github.create-release",
          repository: "fixture/project",
          repositoryId: 9,
          ...(generated ? { notesGenerated: true as const } : {}),
        },
      };
      render(
        <JiraWriteApproval
          approval={view}
          call={{
            id: "call-1",
            name: "github_write",
            arguments: { tag: "v1.3.0", body: "What's Changed" },
          }}
          turnState="pending"
          observe={vi.fn().mockResolvedValue(view)}
          decide={vi.fn()}
        />,
      );
      await ready();
      const details = screen.getByRole("group", { name: "Proposed action details" });
      expect(details).toHaveTextContent("What's Changed");
      if (line === undefined) expect(details).not.toHaveTextContent("generated by GitHub");
      else expect(details).toHaveTextContent(line);
    },
  );
  it("says on the publish card when the release text was shortened for it", async () => {
    const view = publishReleaseApproval({ bodyTruncated: true });
    render(
      <JiraWriteApproval
        approval={view}
        call={{ id: "call-1", name: "github_write", arguments: { releaseId: 501 } }}
        turnState="pending"
        observe={vi.fn().mockResolvedValue(view)}
        decide={vi.fn()}
      />,
    );
    await ready();
    const details = screen.getByRole("group", { name: "Proposed action details" });
    expect(details).toHaveTextContent("Text shortened on this card");
    expect(within(details).getAllByText("Yes")).toHaveLength(2);
  });
  it("names the files publishing makes downloadable and counts the rest", async () => {
    const view = publishReleaseApproval({
      prerelease: false,
      assets: [
        { name: "keiko-1.2.0.tgz", size: 1_048_576 },
        { name: "checksums.txt", size: 512 },
      ],
      assetCount: 25,
    });
    render(
      <JiraWriteApproval
        approval={view}
        call={{ id: "call-1", name: "github_write", arguments: { releaseId: 501 } }}
        turnState="pending"
        observe={vi.fn().mockResolvedValue(view)}
        decide={vi.fn()}
      />,
    );
    await ready();
    const details = screen.getByRole("group", { name: "Proposed action details" });
    expect(details).toHaveTextContent(
      "keiko-1.2.0.tgz (1.0 MB), checksums.txt (512 B) and 23 more",
    );
    // Not a pre-release: publishing makes it the repository's latest release.
    expect(details).toHaveTextContent("Becomes the latest release");
    expect(within(details).getAllByText("Yes")).toHaveLength(1);
  });
  it("writes the file sizes of a publication in the person's language", async () => {
    window.localStorage.setItem(I18N_STORAGE_KEY, "de");
    const view = publishReleaseApproval({
      prerelease: false,
      assets: [{ name: "keiko-1.2.0.tgz", size: 1_048_576 }],
      assetCount: 1,
    });
    try {
      render(
        <I18nProvider>
          <JiraWriteApproval
            approval={view}
            call={{ id: "call-1", name: "github_write", arguments: { releaseId: 501 } }}
            turnState="pending"
            observe={vi.fn().mockResolvedValue(view)}
            decide={vi.fn()}
          />
        </I18nProvider>,
      );
      await waitFor(() =>
        expect(screen.getByLabelText("Details der vorgeschlagenen Aktion")).toHaveTextContent(
          "keiko-1.2.0.tgz (1,0 MB)",
        ),
      );
    } finally {
      window.localStorage.removeItem(I18N_STORAGE_KEY);
    }
  });
  it("shows the files bound by the Git write preview before accepting a decision", async () => {
    const view: ChatToolWriteApprovalView = {
      kind: "mcp-chat-write",
      configurationDigest: "c".repeat(64),
      chatId: "chat",
      invocationId: "call-1",
      approvalId: "approval-1",
      operation: "git.stage",
      actionDigest: "a".repeat(64),
      state: "pending",
      requestedAt: Date.now(),
      expiresAt: Date.now() + 60_000,
      gitWrite: {
        operation: "git.stage",
        paths: ["docs/approved.txt"],
        pathCount: 1,
        effectDigest: "d".repeat(64),
      },
    };
    const decide = vi.fn().mockResolvedValue({ ...view, state: "approved" });
    const { container } = render(
      <JiraWriteApproval
        approval={view}
        call={{ id: "call-1", name: "git_write", arguments: { operation: "git.stage", all: true } }}
        turnState="pending"
        observe={vi.fn().mockResolvedValue(view)}
        decide={decide}
      />,
    );
    await ready();
    // A person confirms a Git change here, not an "MCP action" (#4615 lab walk).
    expect(screen.getByRole("region", { name: "Confirm Git change" })).toBeVisible();
    expect(screen.queryByRole("region", { name: "Approve MCP action" })).toBeNull();
    const files = screen.getByRole("group", { name: "Files (1)" });
    expect(files).toHaveTextContent("docs/approved.txt");
    expect(container.textContent).not.toContain(view.gitWrite?.effectDigest);
    expect(decide).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "Approve this action" }));
    expect(decide).toHaveBeenCalledExactlyOnceWith(view, "approve");
    expect(await axe(container)).toHaveNoViolations();
  });
  it("shows the exact branch, remote, commit and message a Git delivery write binds", async () => {
    const view: ChatToolWriteApprovalView = {
      kind: "mcp-chat-write",
      configurationDigest: "c".repeat(64),
      chatId: "chat",
      invocationId: "call-2",
      approvalId: "approval-2",
      operation: "git.push",
      actionDigest: "a".repeat(64),
      state: "pending",
      requestedAt: Date.now(),
      expiresAt: Date.now() + 60_000,
      gitWrite: {
        operation: "git.push",
        paths: [],
        pathCount: 0,
        branch: "feature/report",
        remote: "upstream",
        destination: "git.example.invalid/team/report.git",
        revision: "b".repeat(40),
        effectDigest: "d".repeat(64),
      },
    };
    const { container } = render(
      <JiraWriteApproval
        approval={view}
        call={{ id: "call-2", name: "git_write", arguments: { operation: "git.push" } }}
        turnState="pending"
        observe={vi.fn().mockResolvedValue(view)}
        decide={vi.fn()}
      />,
    );
    await ready();
    expect(screen.getByText("Push to the remote")).toBeInTheDocument();
    expect(screen.getByText("feature/report")).toBeInTheDocument();
    expect(screen.getByText("upstream")).toBeInTheDocument();
    // The person sees where the push goes, not only the remote's name.
    expect(screen.getByText("Destination")).toBeInTheDocument();
    expect(screen.getByText("git.example.invalid/team/report.git")).toBeInTheDocument();
    // The commit in Git's short form: the full hash wraps over lines and says nothing more.
    expect(screen.getByText("b".repeat(12))).toBeInTheDocument();
    expect(screen.queryByText("b".repeat(40))).toBeNull();
    expect(screen.queryByRole("group")).toBeNull();
    expect(container.textContent).not.toContain("d".repeat(64));
    expect(await axe(container)).toHaveNoViolations();
  });
  it.each([
    [
      "git.pr-checkout",
      "Check out a pull request",
      { branch: "pull/7", pullRequest: 7 },
      ["pull/7", "7"],
    ],
    [
      "git.pull",
      "Pull from the remote",
      { branch: "feature/report", strategy: "rebase", upstream: "origin/report" },
      ["Rebase onto the remote branch", "Upstream branch", "origin/report"],
    ],
    [
      "git.branch-create",
      "Create and switch to a branch",
      { branch: "feature/saved", startPoint: "origin/main", revision: "b".repeat(40) },
      ["origin/main", "Starts at"],
    ],
  ] as const)("shows what a %s card binds", async (operation, title, extra, shown) => {
    const view: ChatToolWriteApprovalView = {
      kind: "mcp-chat-write",
      configurationDigest: "c".repeat(64),
      chatId: "chat",
      invocationId: "call-x",
      approvalId: "approval-x",
      operation,
      actionDigest: "a".repeat(64),
      state: "pending",
      requestedAt: Date.now(),
      expiresAt: Date.now() + 60_000,
      gitWrite: {
        operation,
        paths: [],
        pathCount: 0,
        ...extra,
        ...(operation === "git.branch-create"
          ? {}
          : { remote: "origin", destination: "git.example.invalid/team/report.git" }),
        effectDigest: "d".repeat(64),
      },
    };
    const { container } = render(
      <JiraWriteApproval
        approval={view}
        call={{ id: "call-x", name: "git_write", arguments: { operation } }}
        turnState="pending"
        observe={vi.fn().mockResolvedValue(view)}
        decide={vi.fn()}
      />,
    );
    await ready();
    expect(screen.getByText(title)).toBeInTheDocument();
    for (const text of shown) expect(screen.getByText(text)).toBeInTheDocument();
    expect(await axe(container)).toHaveNoViolations();
  });
  it.each([
    ["git.fetch", "Fetch from the remote", {}],
    ["git.pull", "Pull from the remote", { branch: "feature/report" }],
  ] as const)(
    "shows where a %s reads from, as a push card does",
    async (operation, title, extra) => {
      const view: ChatToolWriteApprovalView = {
        kind: "mcp-chat-write",
        configurationDigest: "c".repeat(64),
        chatId: "chat",
        invocationId: "call-sync",
        approvalId: "approval-sync",
        operation,
        actionDigest: "a".repeat(64),
        state: "pending",
        requestedAt: Date.now(),
        expiresAt: Date.now() + 60_000,
        gitWrite: {
          operation,
          paths: [],
          pathCount: 0,
          ...extra,
          remote: "origin",
          destination: "git.example.invalid/team/report.git",
          effectDigest: "d".repeat(64),
        },
      };
      const { container } = render(
        <JiraWriteApproval
          approval={view}
          call={{ id: "call-sync", name: "git_write", arguments: { operation } }}
          turnState="pending"
          observe={vi.fn().mockResolvedValue(view)}
          decide={vi.fn()}
        />,
      );
      await ready();
      expect(screen.getByText(title)).toBeInTheDocument();
      expect(screen.getByText("origin")).toBeInTheDocument();
      expect(screen.getByText("Destination")).toBeInTheDocument();
      expect(screen.getByText("git.example.invalid/team/report.git")).toBeInTheDocument();
      expect(container.textContent).not.toContain("d".repeat(64));
      expect(await axe(container)).toHaveNoViolations();
    },
  );
  it("shows the staged files, branch and exact message a Git commit write binds", async () => {
    const message = "Update the report\n\nExplain the new totals.";
    const view: ChatToolWriteApprovalView = {
      kind: "mcp-chat-write",
      configurationDigest: "c".repeat(64),
      chatId: "chat",
      invocationId: "call-3",
      approvalId: "approval-3",
      operation: "git.commit",
      actionDigest: "a".repeat(64),
      state: "pending",
      requestedAt: Date.now(),
      expiresAt: Date.now() + 60_000,
      gitWrite: {
        operation: "git.commit",
        paths: ["docs/report.md", "src/totals.ts"],
        pathCount: 3,
        changeKinds: ["deleted", "added"],
        deletedCount: 2,
        branch: "main",
        message,
        effectDigest: "d".repeat(64),
      },
    };
    const { container } = render(
      <JiraWriteApproval
        approval={view}
        call={{ id: "call-3", name: "git_write", arguments: { operation: "git.commit", message } }}
        turnState="pending"
        observe={vi.fn().mockResolvedValue(view)}
        decide={vi.fn()}
      />,
    );
    await ready();
    expect(screen.getByText("Commit staged changes")).toBeInTheDocument();
    expect(container.querySelector("pre")?.textContent).toBe(message);
    expect(screen.getByText("docs/report.md")).toBeInTheDocument();
    expect(screen.getByText("src/totals.ts")).toBeInTheDocument();
    expect(screen.getByText("main")).toBeInTheDocument();
    expect(screen.getByRole("group").textContent).toContain("2");
    // A deletion reads as one, on its row and in the total that counts the unlisted files too.
    expect(screen.getByText("docs/report.md").closest("li")).toHaveTextContent("deleted");
    expect(screen.getByText("src/totals.ts").closest("li")).toHaveTextContent("new");
    expect(screen.getByText("1 added or changed, 2 deleted")).toBeInTheDocument();
    // The list scrolls in its own bound, reachable by keyboard, so the message stays in view.
    const list = screen.getByRole("region", { name: "Files of this change" });
    expect(list).toHaveAttribute("tabindex", "0");
    expect(list).toContainElement(screen.getByText("docs/report.md"));
    expect(await axe(container)).toHaveNoViolations();
  });
  it("shows how deleting the pinned branch affects open pull requests before a decision", async () => {
    const view: ChatToolWriteApprovalView = {
      kind: "mcp-chat-write",
      configurationDigest: "c".repeat(64),
      chatId: "chat",
      invocationId: "call-1",
      approvalId: "approval-1",
      operation: "github.delete-branch",
      actionDigest: "a".repeat(64),
      state: "pending",
      requestedAt: Date.now(),
      expiresAt: Date.now() + 60_000,
      githubMutation: {
        operation: "github.delete-branch",
        repository: "fixture/review",
        repositoryId: 8,
        branchDeletion: { openPullCount: 12, headSha: "a".repeat(40) },
      },
    };
    const decide = vi.fn();
    render(
      <JiraWriteApproval
        approval={view}
        call={{ id: "call-1", name: "github_write", arguments: { branch: "team/work" } }}
        turnState="pending"
        observe={vi.fn().mockResolvedValue(view)}
        decide={decide}
      />,
    );
    await ready();
    const details = screen.getByRole("group", { name: "Proposed action details" });
    for (const value of [
      "Open pull requests using this branch as their source",
      "deleting it can close them",
      "12",
      "team/work",
      "a".repeat(40),
    ])
      expect(details).toHaveTextContent(value);
    expect(decide).not.toHaveBeenCalled();
  });
  it.each([
    [{ state: "kept" }, "keeps every section heading"],
    [{ state: "headings-missing", missingCount: 2 }, "(2 missing)"],
    [{ state: "none" }, "has no pull request template"],
    [{ state: "no-sections" }, "has no section headings to compare"],
    [{ state: "unavailable" }, "could not read the repository's pull request template"],
  ] as const)(
    "says on a pull request creation, without blocking it, that the template is %j",
    async (pullTemplate, sentence) => {
      const view: ChatToolWriteApprovalView = {
        kind: "mcp-chat-write",
        configurationDigest: "c".repeat(64),
        chatId: "chat",
        invocationId: "call-1",
        approvalId: "approval-1",
        operation: "github.create-pull-request",
        actionDigest: "a".repeat(64),
        state: "pending",
        requestedAt: Date.now(),
        expiresAt: Date.now() + 60_000,
        githubMutation: {
          operation: "github.create-pull-request",
          repository: "fixture/project",
          repositoryId: 9,
          pullTemplate,
        },
      };
      const decide = vi.fn();
      render(
        <JiraWriteApproval
          approval={view}
          call={{
            id: "call-1",
            name: "github_write",
            arguments: { head: "feature", base: "main", title: "Change" },
          }}
          turnState="pending"
          observe={vi.fn().mockResolvedValue(view)}
          decide={decide}
        />,
      );
      await ready();
      const details = screen.getByRole("group", { name: "Proposed action details" });
      expect(details).toHaveTextContent("Pull request template");
      expect(details).toHaveTextContent(sentence);
      expect(screen.getByRole("button", { name: "Approve this action" })).toBeEnabled();
      expect(decide).not.toHaveBeenCalled();
    },
  );

  it("labels the run of a re-run and shows the workflow, event, attempt and head it runs again", async () => {
    const view: ChatToolWriteApprovalView = {
      kind: "mcp-chat-write",
      configurationDigest: "c".repeat(64),
      chatId: "chat",
      invocationId: "call-1",
      approvalId: "approval-1",
      operation: "github.rerun-failed-jobs",
      actionDigest: "a".repeat(64),
      state: "pending",
      requestedAt: Date.now(),
      expiresAt: Date.now() + 60_000,
      githubMutation: {
        operation: "github.rerun-failed-jobs",
        repository: "fixture/project",
        repositoryId: 9,
        rerun: { workflow: "Nightly build", event: "schedule", attempt: 2, head: "b".repeat(40) },
      },
    };
    render(
      <JiraWriteApproval
        approval={view}
        call={{ id: "call-1", name: "github_write", arguments: { number: 12, runId: 900 } }}
        turnState="pending"
        observe={vi.fn().mockResolvedValue(view)}
        decide={vi.fn()}
      />,
    );
    await ready();
    const details = screen.getByRole("group", { name: "Proposed action details" });
    for (const text of [
      "Workflow run ID",
      "900",
      "Workflow",
      "Nightly build",
      "Started by event",
      "schedule",
      "Current attempt",
      "2",
      "Source commit",
      "b".repeat(40),
    ])
      expect(details).toHaveTextContent(text);
    expect(details).not.toHaveTextContent("runId");
  });

  it("names the labels, assignees and milestone that a GitHub update removes", async () => {
    const view: ChatToolWriteApprovalView = {
      kind: "mcp-chat-write",
      configurationDigest: "c".repeat(64),
      chatId: "chat",
      invocationId: "call-1",
      approvalId: "approval-1",
      operation: "github.update-issue",
      actionDigest: "a".repeat(64),
      state: "pending",
      requestedAt: Date.now(),
      expiresAt: Date.now() + 60_000,
      githubMutation: {
        operation: "github.update-issue",
        repository: "fixture/project",
        repositoryId: 9,
        issueRemovals: {
          removedLabels: ["needs-triage", "P1"],
          removedAssignees: ["former-assignee"],
          removedMilestone: 27,
          removedMilestoneTitle: "Winter",
        },
      },
    };
    render(
      <JiraWriteApproval
        approval={view}
        call={{
          id: "call-1",
          name: "github_write",
          arguments: { number: 3, labels: ["bug"], assignees: [], milestone: null },
        }}
        turnState="pending"
        observe={vi.fn().mockResolvedValue(view)}
        decide={vi.fn()}
      />,
    );
    await ready();
    const details = screen.getByRole("group", { name: "Proposed action details" });
    for (const text of [
      "Labels to remove",
      "needs-triage",
      "P1",
      "Assignees to remove",
      "former-assignee",
      "Milestone to remove",
      "Winter",
      "27",
      "bug",
    ])
      expect(details).toHaveTextContent(text);
  });

  it("keeps a failed decision unavailable until a state-only refresh and never retries the POST", async () => {
    const diagnostic = vi.spyOn(diagnostics, "reportClientDiagnostic");
    const view = approval();
    const observe = vi
      .fn()
      .mockResolvedValueOnce(view)
      .mockResolvedValue({ ...view, state: "claimed" });
    const failure = new ApiError("INTERNAL", "synthetic-private-decision-token", 503);
    failure.correlationId = "jira-decision-request-1";
    const decide = vi.fn().mockRejectedValue(failure);
    render(
      <JiraWriteApproval
        approval={view}
        call={call}
        turnState="pending"
        observe={observe}
        decide={decide}
      />,
    );
    await ready();
    await userEvent.click(screen.getByRole("button", { name: "Approve this action" }));
    expect(await screen.findByRole("alert")).toBeVisible();
    expect(diagnostic).toHaveBeenCalledWith(
      "Jira Chat decision failed.",
      expect.objectContaining({
        correlationId: failure.correlationId,
        kind: "other",
      }),
    );
    expect(JSON.stringify(diagnostic.mock.calls)).not.toContain(failure.message);
    await expectDiagnosticWireAccepted(
      diagnostic.mock.calls.map(([message, meta]) => ({ message, meta })),
    );
    expect(screen.getByRole("button", { name: "Approve this action" })).toBeDisabled();
    await userEvent.click(screen.getByRole("button", { name: "Approve this action" }));
    await userEvent.click(screen.getByRole("button", { name: "Refresh action state" }));
    expect(await screen.findByText("Approval used for this action")).toBeVisible();
    expect(decide).toHaveBeenCalledOnce();
    expect(observe).toHaveBeenCalledTimes(2);
  });
  it("does not offer a restored approval when the current server record is unavailable", async () => {
    const decide = vi.fn();
    render(
      <JiraWriteApproval
        approval={approval()}
        call={call}
        turnState="pending"
        observe={vi.fn().mockRejectedValue(new Error("synthetic missing registry"))}
        decide={decide}
      />,
    );
    expect(await screen.findByRole("alert")).toBeVisible();
    expect(screen.getByText("Action approval is currently unavailable")).toBeVisible();
    expect(screen.getByRole("button", { name: "Approve this action" })).toBeDisabled();
    expect(decide).not.toHaveBeenCalled();
  });
  it("supports rejection and preserves server revocation over a prior approval", async () => {
    const view = approval();
    const observe = vi.fn().mockResolvedValue(view);
    const decide = vi.fn().mockResolvedValue({ ...view, state: "rejected" });
    const { rerender } = render(
      <JiraWriteApproval
        approval={view}
        call={call}
        turnState="pending"
        observe={observe}
        decide={decide}
      />,
    );
    await ready();
    await userEvent.click(screen.getByRole("button", { name: "Decline this action" }));
    expect(await screen.findByText("Action declined")).toBeVisible();
    expect(decide).toHaveBeenCalledExactlyOnceWith(view, "reject");
    rerender(
      <JiraWriteApproval
        approval={{ ...view, state: "revoked" }}
        call={call}
        turnState="pending"
        observe={observe}
        decide={decide}
      />,
    );
    expect(screen.getByText("Action approval revoked")).toBeVisible();
    expect(screen.queryByRole("button", { name: "Approve this action" })).toBeNull();
  });
  it("expires locally without granting or repeating an action", async () => {
    vi.useFakeTimers();
    const view = approval();
    const decide = vi.fn();
    render(
      <JiraWriteApproval
        approval={view}
        call={call}
        turnState="pending"
        observe={vi.fn().mockResolvedValue(view)}
        decide={decide}
      />,
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60001);
    });
    expect(screen.getByText("Action approval expired")).toBeVisible();
    expect(screen.queryByRole("button", { name: "Approve this action" })).toBeNull();
    expect(decide).not.toHaveBeenCalled();
  });
  it("cannot act on a terminal turn even if a historical approval says pending", async () => {
    const view = approval();
    const observe = vi.fn().mockResolvedValue(view);
    const decide = vi.fn();
    render(
      <JiraWriteApproval
        approval={view}
        call={call}
        turnState="cancelled"
        observe={observe}
        decide={decide}
      />,
    );
    // Nothing is left to decide, so nothing asks the human to refresh a decision either.
    expect(screen.getByText("Action approval expired")).toBeVisible();
    expect(observe).not.toHaveBeenCalled();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByRole("button", { name: "Refresh action state" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Approve this action" })).toBeNull();
    expect(decide).not.toHaveBeenCalled();
  });
  it("says an edit carrying only links links issues, and any other edit updates fields", async () => {
    const view = approval();
    const observe = vi.fn().mockResolvedValue(view);
    const linking = {
      ...call,
      arguments: {
        issueKey: "LAB-1",
        links: [{ type: "Relates", direction: "outward", issueKey: "LAB-2" }],
      },
    };
    const { unmount } = render(
      <JiraWriteApproval
        approval={view}
        call={linking}
        turnState="pending"
        observe={observe}
        decide={vi.fn()}
      />,
    );
    await ready();
    expect(screen.getByText("Link Jira issues")).toBeInTheDocument();
    unmount();
    render(
      <JiraWriteApproval
        approval={view}
        call={call}
        turnState="pending"
        observe={observe}
        decide={vi.fn()}
      />,
    );
    await ready();
    expect(screen.queryByText("Link Jira issues")).not.toBeInTheDocument();
  });

  it("brings a decision the human is waited for into view, and only then", async () => {
    const reveal = vi.spyOn(HTMLElement.prototype, "scrollIntoView");
    try {
      const view = approval();
      const { unmount } = render(
        <JiraWriteApproval
          approval={view}
          call={call}
          turnState="cancelled"
          observe={vi.fn().mockResolvedValue(view)}
          decide={vi.fn()}
        />,
      );
      expect(reveal).not.toHaveBeenCalled();
      unmount();
      render(
        <JiraWriteApproval
          approval={view}
          call={call}
          turnState="pending"
          observe={vi.fn().mockResolvedValue(view)}
          decide={vi.fn()}
        />,
      );
      expect(reveal).toHaveBeenCalledExactlyOnceWith({ block: "start" });
      await ready();
    } finally {
      reveal.mockRestore();
    }
  });

  it("holds the chat log at a waiting decision until the human decided, then follows again", async () => {
    const reveal = vi.spyOn(HTMLElement.prototype, "scrollIntoView");
    try {
      const view = approval();
      render(
        <LiveLog>
          <JiraWriteApproval
            approval={view}
            call={call}
            turnState="pending"
            observe={vi.fn().mockResolvedValue(view)}
            decide={vi.fn().mockResolvedValue({ ...view, state: "approved" })}
          />
        </LiveLog>,
      );
      const log = screen.getByRole("log");
      // The log shows the card from its title and stops following growth below it.
      expect(reveal).not.toHaveBeenCalled();
      expect(log).toHaveAttribute("data-following", "false");
      await ready();
      await userEvent.click(screen.getByRole("button", { name: "Approve this action" }));
      await waitFor(() => {
        expect(log).toHaveAttribute("data-following", "true");
      });
    } finally {
      reveal.mockRestore();
    }
  });
});

it("discards a late GET from a previously displayed approval", async () => {
  const first = approval();
  const second = { ...approval("approval-2"), actionDigest: "b".repeat(64) };
  const releases: Array<(view: ChatToolWriteApprovalView) => void> = [];
  const observe = vi.fn(
    () => new Promise<ChatToolWriteApprovalView>((resolve) => releases.push(resolve)),
  );
  const decide = vi.fn();
  const { rerender } = render(
    <JiraWriteApproval
      approval={first}
      call={call}
      turnState="pending"
      observe={observe}
      decide={decide}
    />,
  );
  rerender(
    <JiraWriteApproval
      approval={second}
      call={call}
      turnState="pending"
      observe={observe}
      decide={decide}
    />,
  );
  expect(observe).toHaveBeenCalledTimes(2);
  await act(async () => {
    releases[0]?.({ ...first, state: "approved" });
  });
  expect(screen.getByRole("button", { name: "Approve this action" })).toBeDisabled();
  await act(async () => {
    releases[1]?.(second);
  });
  await ready();
  expect(screen.queryByText("Approved for this action")).toBeNull();
  expect(decide).not.toHaveBeenCalled();
});

it("blocks duplicate submissions and ignores a late POST result from the previous action", async () => {
  const first = approval();
  const second = approval("approval-2");
  const observe = vi.fn((id: string) => Promise.resolve(approval(id)));
  const releases: Array<(view: ChatToolWriteApprovalView) => void> = [];
  const decide = vi.fn(
    () => new Promise<ChatToolWriteApprovalView>((resolve) => releases.push(resolve)),
  );
  const { rerender } = render(
    <JiraWriteApproval
      approval={first}
      call={call}
      turnState="pending"
      observe={observe}
      decide={decide}
    />,
  );
  await ready();
  await userEvent.click(screen.getByRole("button", { name: "Approve this action" }));
  await userEvent.click(screen.getByRole("button", { name: "Approve this action" }));
  expect(decide).toHaveBeenCalledOnce();
  rerender(
    <JiraWriteApproval
      approval={second}
      call={call}
      turnState="pending"
      observe={observe}
      decide={decide}
    />,
  );
  await ready();
  await act(async () => {
    releases[0]?.({ ...first, state: "approved" });
  });
  expect(screen.getByRole("button", { name: "Approve this action" })).toBeEnabled();
  expect(screen.queryByText("Approved for this action")).toBeNull();
});

it("offers the action preview and decision in German without accessibility violations", async () => {
  window.localStorage.setItem(I18N_STORAGE_KEY, "de");
  const view = approval();
  try {
    const { container } = render(
      <I18nProvider>
        <JiraWriteApproval
          approval={view}
          call={call}
          turnState="pending"
          observe={vi.fn().mockResolvedValue(view)}
          decide={vi.fn()}
        />
      </I18nProvider>,
    );
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Diese Aktion genehmigen" })).toBeEnabled(),
    );
    expect(screen.getByLabelText("Details der vorgeschlagenen Aktion")).toHaveTextContent(
      "Reviewed change",
    );
    expect(screen.getByRole("button", { name: "Diese Aktion ablehnen" })).toBeVisible();
    expect(await axe(container)).toHaveNoViolations();
  } finally {
    window.localStorage.removeItem(I18N_STORAGE_KEY);
  }
});

it.each([
  ["de", "Früherer Versuch unbestätigt", "Diese Aktion genehmigen"],
  ["en", "Earlier attempt not confirmed", "Approve this action"],
])(
  "warns before a repeat of an unconfirmed write is approved, in %s (#4905)",
  async (locale, title, approve) => {
    window.localStorage.setItem(I18N_STORAGE_KEY, locale);
    const view = { ...approval(), sentBefore: true } as ChatToolWriteApprovalView;
    try {
      const { container } = render(
        <I18nProvider>
          <JiraWriteApproval
            approval={view}
            call={call}
            turnState="pending"
            observe={vi.fn().mockResolvedValue(view)}
            decide={vi.fn()}
          />
        </I18nProvider>,
      );
      await waitFor(() => expect(screen.getByRole("button", { name: approve })).toBeEnabled());
      expect(screen.getByText(title)).toBeVisible();
      expect(await axe(container)).toHaveNoViolations();
    } finally {
      window.localStorage.removeItem(I18N_STORAGE_KEY);
    }
  },
);

it("says nothing about an earlier attempt on a first write (#4905)", async () => {
  const view = approval();
  render(
    <JiraWriteApproval
      approval={view}
      call={call}
      turnState="pending"
      observe={vi.fn().mockResolvedValue(view)}
      decide={vi.fn()}
    />,
  );
  await waitFor(() =>
    expect(screen.getByRole("button", { name: "Approve this action" })).toBeEnabled(),
  );
  expect(screen.queryByText("Earlier attempt not confirmed")).toBeNull();
});

it("reviews a configured MCP action and its arguments through the existing approval controls", async () => {
  const view: ChatToolWriteApprovalView = {
    kind: "mcp-chat-write",
    approvalId: "mcp-approval",
    chatId: "chat-1",
    configurationDigest: "a".repeat(64),
    invocationId: "mcp-call",
    operation: "mcp_fixture_create_note",
    actionDigest: "b".repeat(64),
    requestedAt: Date.now(),
    expiresAt: Date.now() + 60000,
    state: "pending",
  };
  const observe = vi.fn().mockResolvedValue(view);
  const decide = vi.fn().mockResolvedValue({ ...view, state: "approved" });
  const { container } = render(
    <JiraWriteApproval
      approval={view}
      call={{
        id: "mcp-call",
        name: "mcp_fixture_create_note",
        arguments: { text: "Synthetic note" },
      }}
      turnState="pending"
      observe={observe}
      decide={decide}
    />,
  );
  await ready();
  expect(screen.getByRole("region", { name: "Approve MCP action" })).toBeVisible();
  expect(screen.getByText("mcp_fixture_create_note")).toBeVisible();
  const details = screen.getByRole("group", { name: "Proposed action details" });
  expect(details).toHaveTextContent("text");
  expect(details).toHaveTextContent("Synthetic note");
  expect(details.textContent).not.toMatch(/[{}"]/u);
  await userEvent.click(screen.getByRole("button", { name: "Approve this action" }));
  expect(decide).toHaveBeenCalledExactlyOnceWith(view, "approve");
  expect(await screen.findByText("Approved for this action")).toBeVisible();
  expect(await axe(container)).toHaveNoViolations();
});

const gitHubApproval = {
  kind: "mcp-chat-write",
  approvalId: "github-approval",
  chatId: "chat-1",
  configurationDigest: "a".repeat(64),
  invocationId: "github-call",
  operation: "github.submit-review",
  actionDigest: "b".repeat(64),
  requestedAt: 0,
  expiresAt: 1,
  state: "pending",
  githubReview: {
    repository: "fixture/project",
    repositoryId: 7,
    number: 33,
    head: "a".repeat(40),
    digest: "b".repeat(64),
    event: "COMMENT",
    body: "Synthetic review",
    comments: [],
  },
} as const satisfies ChatToolWriteApprovalView;

it.each([
  ["pending", "The approval expired before a decision. Keiko did not publish anything on GitHub."],
  [
    "revoked",
    "Keiko could not verify the outcome. Check the pull request on GitHub before trying again.",
  ],
] as const)("shows GitHub safety copy for a terminal %s approval", (state, hint) => {
  render(
    <JiraWriteApproval approval={{ ...gitHubApproval, state }} call={call} turnState="cancelled" />,
  );
  expect(screen.getByText(hint)).toBeVisible();
  expect(screen.queryByText(/changed in Jira/u)).toBeNull();
});

const gitApproval = {
  kind: "mcp-chat-write",
  approvalId: "git-approval",
  chatId: "chat-1",
  configurationDigest: "a".repeat(64),
  invocationId: "git-call",
  operation: "git.commit",
  actionDigest: "b".repeat(64),
  requestedAt: 0,
  expiresAt: 1,
  state: "pending",
  gitWrite: {
    operation: "git.commit",
    paths: ["docs/plan.md"],
    pathCount: 1,
    branch: "topic/plan",
    message: "Plan April",
    effectDigest: "d".repeat(64),
  },
} as const satisfies ChatToolWriteApprovalView;

it.each([
  [
    "pending",
    "The approval expired before anyone decided, so nothing was changed in the repository. Ask again and approve while the card is open.",
  ],
  [
    "revoked",
    "This card cannot show whether the change ran. Its result shows the outcome; if there is none, ask for the Git status.",
  ],
] as const)("names the repository, never Jira, for a terminal %s Git approval", (state, hint) => {
  render(
    <JiraWriteApproval
      approval={{ ...gitApproval, state }}
      call={{ id: "git-call", name: "git_write", arguments: { operation: "git.commit" } }}
      turnState="cancelled"
    />,
  );
  expect(screen.getByText(hint)).toBeVisible();
  expect(screen.queryByText(/Jira/u)).toBeNull();
});

it("shows a verified pre-claim revocation with a way to retry from the GitHub draft", () => {
  render(
    <JiraWriteApproval
      approval={{ ...gitHubApproval, state: "revoked", revokedBeforeClaim: true as const }}
      call={{ ...call, name: "github_submit_review" }}
      turnState="cancelled"
    />,
  );
  expect(
    screen.getByText(
      "Keiko did not publish anything on GitHub. To try again, choose a verdict on the draft card.",
    ),
  ).toBeVisible();
  expect(screen.queryByText(/could not verify the outcome/u)).toBeNull();
});

it("labels exact confirmation text and exposes hidden characters without changing the approval", async () => {
  const review = {
    ...gitHubApproval.githubReview,
    base: { sha: "c".repeat(40), ref: "release" },
    body: "Read \u202e this",
    comments: [{ path: "README.md", side: "RIGHT" as const, line: 5, body: "Here\u200b" }],
  };
  const { container } = render(
    <JiraWriteApproval
      approval={{ ...gitHubApproval, githubReview: review }}
      call={call}
      turnState="cancelled"
    />,
  );
  expect(screen.queryByText("a".repeat(7))).toBeNull();
  expect(screen.getByText("a".repeat(40))).not.toBeVisible();
  expect(screen.getByText("Base branch")).not.toBeVisible();
  const user = userEvent.setup();
  await user.click(screen.getByText("Review details", { selector: "summary" }));
  expect(screen.getByText("Base branch")).toBeVisible();
  expect(screen.getByText("c".repeat(40)).parentElement).toHaveTextContent("release");
  await user.click(screen.getByText("Exact text", { selector: "summary" }));
  expect(screen.getByLabelText("Review text")).toHaveTextContent("Read ‹U+202E› this");
  expect(screen.getByLabelText("Comment on line 5 in README.md (new version)")).toHaveTextContent(
    "Here‹U+200B›",
  );
  expect(
    screen.getAllByText(/The text contains 1 hidden character\. It is marked below/u),
  ).toHaveLength(2);
  expect(screen.queryByText(/1 hidden characters/u)).toBeNull();
  expect(container).not.toHaveTextContent(/[\u202e\u200b]/u);
  expect(review.body).toContain("\u202e");
  expect(await axe(container)).toHaveNoViolations();
});

it.each([
  ["Review veröffentlichen", "{Enter}", "approve"],
  ["Nicht veröffentlichen", " ", "reject"],
] as const)(
  "allows the German GitHub confirmation decision %s by keyboard",
  async (label, key, decision) => {
    window.localStorage.setItem(I18N_STORAGE_KEY, "de");
    const now = Date.now();
    const approval = { ...gitHubApproval, requestedAt: now, expiresAt: now + 60000 };
    const observe = vi.fn().mockResolvedValue(approval);
    const decide = vi
      .fn()
      .mockResolvedValue({ ...approval, state: decision === "approve" ? "approved" : "rejected" });
    const user = userEvent.setup();
    try {
      const { container } = render(
        <I18nProvider>
          <JiraWriteApproval
            approval={approval}
            call={call}
            turnState="pending"
            observe={observe}
            decide={decide}
          />
        </I18nProvider>,
      );
      const button = await screen.findByRole("button", { name: label });
      await waitFor(() => expect(button).toBeEnabled());
      expect(screen.getByRole("heading", { name: "Review veröffentlichen?" })).toBeVisible();
      expect(screen.getByText("Nur kommentieren (keine Freigabe)")).toBeVisible();
      expect(
        screen.getByText(
          "Nach der Bestätigung erscheint das Review auf GitHub unter deinem Konto.",
        ),
      ).toBeVisible();
      for (let step = 0; step < 12 && document.activeElement !== button; step += 1)
        await user.tab();
      expect(button).toHaveFocus();
      await user.keyboard(key);
      expect(decide).toHaveBeenCalledExactlyOnceWith(approval, decision);
      expect(await axe(container)).toHaveNoViolations();
    } finally {
      window.localStorage.removeItem(I18N_STORAGE_KEY);
    }
  },
);

it("shows a long review first and expands only the first three of ten file comments", () => {
  const review = {
    ...gitHubApproval.githubReview,
    body: Array.from({ length: 60 }, (_, index) => `Review paragraph ${String(index + 1)}.`).join(
      "\n\n",
    ),
    comments: Array.from({ length: 10 }, (_, index) => ({
      path: "src/fixture.ts",
      side: "RIGHT" as const,
      line: index + 1,
      body: `Comment ${String(index + 1)}.`,
    })),
  };
  const { container } = render(
    <JiraWriteApproval
      approval={{ ...gitHubApproval, githubReview: review }}
      call={call}
      turnState="cancelled"
    />,
  );
  expect(screen.getByText("Review paragraph 60.")).toBeVisible();
  expect(screen.getByText("File comments: 10")).toBeVisible();
  expect(container.querySelectorAll("details[open]")).toHaveLength(3);
  expect(
    screen.getByText("Comment on line 10 in src/fixture.ts (new version)", { selector: "summary" }),
  ).toBeVisible();
  expect(screen.getByLabelText("Review text")).not.toBeVisible();
});

describe("Jira backlog draft approval (#4178)", () => {
  const draftCall = {
    id: "draft-call",
    name: "jira_draft",
    arguments: {
      items: [
        { ref: "epic", projectId: "10000", issueTypeId: "10001", fields: { summary: "Epic A" } },
        {
          ref: "story",
          projectId: "10000",
          issueTypeId: "10002",
          fields: { summary: "Story B", description: "Synthetic" },
          parent: { fieldId: "customfield_10100", ref: "epic" },
        },
        {
          ref: "bug",
          projectId: "10000",
          issueTypeId: "10003",
          fields: { summary: "Bug C" },
          links: [{ type: "Blocks", direction: "outward", ref: "story" }],
        },
        { ref: "loose", projectId: "10000", issueTypeId: "10002", fields: { summary: "Task D" } },
      ],
    },
  };
  function draftApproval(): ChatToolWriteApprovalView {
    return { ...approval("draft-approval"), operation: "jira.draft" };
  }

  it("shows the draft as a tree, carries a deselection with its dependents, and sends only the choice", async () => {
    const view = draftApproval();
    const decide = vi.fn().mockResolvedValue({
      ...view,
      state: "approved",
      excludedItemRefs: ["story"],
    });
    const { container } = render(
      <JiraWriteApproval
        approval={view}
        call={draftCall}
        turnState="pending"
        observe={vi.fn().mockResolvedValue(view)}
        decide={decide}
      />,
    );
    await ready();
    expect(screen.getByRole("group", { name: "Issues to create (4 of 4 selected)" })).toBeVisible();
    expect(screen.getByRole("checkbox", { name: /Story B/u })).toBeChecked();
    // An untraced item names its missing source trace beside its link (#4321).
    expect(
      screen.getByText(
        "No requirement references: approval creates this issue without a source trace. · Blocks → story",
      ),
    ).toBeVisible();
    expect(screen.queryByText("description")).toBeNull();
    expect(screen.getByText("Description")).toBeVisible();
    expect(screen.getByText("Synthetic")).toBeVisible();
    await userEvent.click(screen.getByRole("checkbox", { name: /Story B/u }));
    expect(screen.getByRole("group", { name: "Issues to create (2 of 4 selected)" })).toBeVisible();
    const bug = screen.getByRole("checkbox", { name: /Bug C/u });
    expect(bug).not.toBeChecked();
    expect(bug).toBeDisabled();
    expect(screen.getByText("Left out because an issue it depends on is left out")).toBeVisible();
    expect(await axe(container)).toHaveNoViolations();
    await userEvent.click(screen.getByRole("button", { name: "Approve this action" }));
    expect(decide).toHaveBeenCalledExactlyOnceWith(view, "approve", ["story"]);
    expect(await screen.findByText("Approved for this action")).toBeVisible();
    expect(screen.getByRole("checkbox", { name: /Epic A/u })).toBeDisabled();
    expect(screen.getByRole("checkbox", { name: /Bug C/u })).not.toBeChecked();
  });

  it("cannot approve a draft with every item left out, but can still decline it", async () => {
    const view = draftApproval();
    render(
      <JiraWriteApproval
        approval={view}
        call={draftCall}
        turnState="pending"
        observe={vi.fn().mockResolvedValue(view)}
        decide={vi.fn()}
      />,
    );
    await ready();
    await userEvent.click(screen.getByRole("checkbox", { name: /Epic A/u }));
    await userEvent.click(screen.getByRole("checkbox", { name: /Task D/u }));
    await userEvent.click(screen.getByRole("checkbox", { name: /Bug C/u }));
    expect(screen.getByRole("button", { name: "Approve this action" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Decline this action" })).toBeEnabled();
  });

  describe("shows what the exact request would create", () => {
    const base = {
      ref: "task",
      projectId: "10000",
      issueTypeId: "10002",
      fields: { summary: "Same summary", description: "Same description" },
      parent: { fieldId: "parent", issueKey: "SYN-7" },
    };
    function review(item: Record<string, unknown>): string {
      const view = draftApproval();
      const { container, unmount } = render(
        <JiraWriteApproval
          approval={view}
          call={{ ...draftCall, arguments: { items: [item] } }}
          turnState="pending"
          observe={vi.fn().mockResolvedValue(view)}
          decide={vi.fn()}
        />,
      );
      const shown = container.querySelector("fieldset")?.textContent ?? "";
      unmount();
      return shown;
    }

    it.each([
      ["target project", { projectId: "10001" }, "Project 10001"],
      ["issue type", { issueTypeId: "10003" }, "Issue type ID 10003"],
      [
        "relation field",
        { parent: { fieldId: "customfield_10100", issueKey: "SYN-7" } },
        "customfield_10100",
      ],
      ["relation target", { parent: { fieldId: "parent", issueKey: "SYN-8" } }, "SYN-8"],
      [
        "field value",
        { fields: { summary: "Same summary", description: "Another description" } },
        "Another description",
      ],
      [
        "assignee",
        {
          fields: {
            summary: "Same summary",
            description: "Same description",
            assignee: { name: "jdoe" },
          },
        },
        "jdoe",
      ],
    ])("renders drafts that differ only in the %s differently", (_name, change, shown) => {
      const original = review(base);
      const changed = review({ ...base, ...change });
      expect(original).toContain("Project 10000 · Issue type ID 10002");
      expect(original).toContain("Parent (parent): SYN-7");
      expect(original).toContain("Same description");
      expect(changed).not.toBe(original);
      expect(changed).toContain(shown);
    });

    // The approval carries Jira's own names; an Epic Link must not read as customfield_10101.
    it("names the field that carries the parent as Jira names it", async () => {
      const view = {
        ...draftApproval(),
        fields: [{ id: "customfield_10101", name: "Epic Link" }],
      } as ChatToolWriteApprovalView;
      const item = { ...base, parent: { fieldId: "customfield_10101", issueKey: "SYN-7" } };
      const { container } = render(
        <JiraWriteApproval
          approval={view}
          call={{ ...draftCall, arguments: { items: [item] } }}
          turnState="pending"
          observe={vi.fn().mockResolvedValue(view)}
          decide={vi.fn()}
        />,
      );
      await waitFor(() =>
        expect(container.querySelector("fieldset")).toHaveTextContent("Parent (Epic Link): SYN-7"),
      );
      expect(container.querySelector("fieldset")).not.toHaveTextContent("customfield_10101");
    });

    it("lists arrays, reads users and options by name and expands long text in place", async () => {
      const long = `${"Long description. ".repeat(20)}End of text`;
      const view = draftApproval();
      const { container } = render(
        <JiraWriteApproval
          approval={view}
          call={{
            ...draftCall,
            arguments: {
              items: [
                {
                  ...base,
                  fields: {
                    summary: "Same summary",
                    description: long,
                    labels: ["alpha", "beta"],
                    assignee: { name: "jdoe" },
                    priority: { value: "High" },
                    custom: { a: 1, b: 2 },
                  },
                },
              ],
            },
          }}
          turnState="pending"
          observe={vi.fn().mockResolvedValue(view)}
          decide={vi.fn()}
        />,
      );
      await ready();
      expect(screen.getByText("alpha")).toBeVisible();
      expect(screen.getByText("beta")).toBeVisible();
      expect(screen.getByText("jdoe")).toBeVisible();
      expect(screen.getByText("High")).toBeVisible();
      expect(screen.getByText("custom")).toBeVisible();
      expect(screen.getByText("a")).toBeVisible();
      expect(screen.getByText("2")).toBeVisible();
      expect(
        within(screen.getByRole("group", { name: /Issues to create/u })).queryByText(
          /End of text/u,
        ),
      ).toBeNull();
      const more = screen.getByRole("button", { name: "Show more" });
      expect(more).toHaveAttribute("aria-expanded", "false");
      await userEvent.click(more);
      expect(
        within(screen.getByRole("group", { name: /Issues to create/u })).getByText(/End of text/u),
      ).toBeVisible();
      expect(screen.getByRole("button", { name: "Show less" })).toHaveAttribute(
        "aria-expanded",
        "true",
      );
      expect(await axe(container)).toHaveNoViolations();
    });
  });
});

it("shows an attachment approval's file once, by name and size, never its content (#4176)", async () => {
  const view: ChatToolWriteApprovalView = {
    kind: "jira-chat-write",
    approvalId: "approval-attach",
    chatId: "chat-1",
    podId: "11111111-1111-4111-8111-111111111111",
    bindingGeneration: 1,
    authenticationGeneration: 1,
    invocationId: "action-attach",
    actionDigest: "a".repeat(64),
    requestedAt: Date.now(),
    expiresAt: Date.now() + 60000,
    state: "pending",
    operation: "jira.attach",
    attachment: { name: "report.txt", sizeBytes: 12345, sha256: "b".repeat(64) },
  };
  const observe = vi.fn().mockResolvedValue(view);
  const { container } = render(
    <JiraWriteApproval
      approval={view}
      call={{
        id: "call-2",
        name: "jira_attach",
        arguments: {
          issueKey: "LAB-1",
          source: { kind: "connected-file", path: "docs/report.txt" },
        },
      }}
      turnState="pending"
      observe={observe}
      decide={vi.fn()}
    />,
  );
  await ready();
  const facts = screen.getByRole("list", { name: "Proposed action details" });
  expect(facts).toHaveTextContent("report.txt");
  expect(facts).toHaveTextContent(`${new Intl.NumberFormat().format(12345)} B`);
  expect(facts).not.toHaveTextContent("sha256");
  expect(screen.getAllByText("report.txt")).toHaveLength(1);
  expect(screen.getByText("Attach a file to a Jira issue")).toBeInTheDocument();
  expect(await axe(container)).toHaveNoViolations();
});
it("renders no file facts for an approval that carries no attachment", async () => {
  render(
    <JiraWriteApproval
      approval={approval()}
      call={call}
      turnState="pending"
      observe={vi.fn().mockResolvedValue(approval())}
      decide={vi.fn()}
    />,
  );
  await ready();
  expect(screen.queryByRole("list")).toBeNull();
});

it("shows an MCP server's own question as plain text on its write card", async () => {
  const view: ChatToolWriteApprovalView = {
    kind: "mcp-chat-write",
    configurationDigest: "c".repeat(64),
    chatId: "chat",
    invocationId: "call-1",
    approvalId: "approval-1",
    operation: "mcp_notes_save_note",
    actionDigest: "a".repeat(64),
    state: "pending",
    requestedAt: Date.now(),
    expiresAt: Date.now() + 60_000,
    serverConfirmation: { message: 'Save "<b>note</b>"?\nIt goes to the shared store.' },
  };
  const { container } = render(
    <JiraWriteApproval
      approval={view}
      call={{ id: "call-1", name: "mcp_notes_save_note", arguments: { text: "note" } }}
      turnState="pending"
      observe={vi.fn().mockResolvedValue(view)}
      decide={vi.fn().mockResolvedValue({ ...view, state: "approved" })}
    />,
  );
  await ready();
  expect(screen.getByText("The MCP server asks before it writes")).toBeVisible();
  const question = screen.getByRole("region", { name: "Question from the server" });
  expect(question).toHaveTextContent('Save "<b>note</b>"?');
  expect(question.querySelector("b")).toBeNull();
  // A short question names no length; the region is reachable by keyboard to scroll it.
  expect(question).toHaveAttribute("tabindex", "0");
  expect(screen.queryByText(/characters/u)).toBeNull();
  expect(await axe(container)).toHaveNoViolations();
});

it("names a long server question's length and keeps it in one bounded, focusable region", async () => {
  const message = `${"Line of the server's question.\n".repeat(400)}Save?`;
  const view: ChatToolWriteApprovalView = {
    kind: "mcp-chat-write",
    configurationDigest: "c".repeat(64),
    chatId: "chat",
    invocationId: "call-1",
    approvalId: "approval-1",
    operation: "mcp_notes_save_note",
    actionDigest: "a".repeat(64),
    state: "pending",
    requestedAt: Date.now(),
    expiresAt: Date.now() + 60_000,
    serverConfirmation: { message },
  };
  const { container } = render(
    <JiraWriteApproval
      approval={view}
      call={{ id: "call-1", name: "mcp_notes_save_note", arguments: { text: "note" } }}
      turnState="pending"
      observe={vi.fn().mockResolvedValue(view)}
      decide={vi.fn().mockResolvedValue({ ...view, state: "approved" })}
    />,
  );
  await ready();
  expect(
    screen.getByText(`Question from the server · ${message.length.toLocaleString()} characters`),
  ).toBeVisible();
  const question = screen.getByRole("region", { name: "Question from the server" });
  expect(question).toHaveAttribute("tabindex", "0");
  expect(question.textContent).toBe(message);
  expect(screen.getByRole("button", { name: /approve/iu })).toBeVisible();
  expect(await axe(container)).toHaveNoViolations();
});
