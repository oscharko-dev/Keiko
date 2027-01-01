// Issue #3400 (epic #3384) — unit tests for the Git window's "Connect to Chat" dialog.
//
// Frozen Decision 5: the Git window only CONNECTS a comparison to a Chat; it never composes or
// refines a description itself. These tests pin that boundary as well as the happy/blocked/error
// paths of the connect flow.

import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { describe, expect, it, vi } from "vitest";
import type { ConnectGitChangeInput, GitChangeConnectResponse } from "@/lib/api";
import { I18N_STORAGE_KEY, I18nProvider, loadLocaleMessages } from "@/lib/i18n";
import { loadOptionalWidgetMessages } from "@/lib/optional-widget-i18n";
import type { Chat, ChatsResponse } from "@/lib/types";
import { ConnectToChatDialog, type ConnectToChatDialogProps } from "./ConnectToChatDialog";
import styles from "./GitClient.module.css";

function makeChat(id: string, title: string): Chat {
  return {
    id,
    projectPath: "/repos/alpha",
    title,
    selectedModel: "example-chat-model",
    branchLabel: undefined,
    status: undefined,
    connectedScope: undefined,
    localKnowledgeScope: undefined,
    createdAt: 1,
    updatedAt: 2,
  };
}

function oneChat(): ChatsResponse {
  return { chats: [makeChat("chat-1", "Release notes")] };
}

function baseProps(): Omit<ConnectToChatDialogProps, "listChats" | "connect"> {
  return {
    projectId: "/repos/alpha",
    currentBranch: "feature/x",
    baseBranchName: "main",
    baseBranchChoices: ["main", "dev"],
    onClose: vi.fn(),
  };
}

async function selectFirstChat(user: ReturnType<typeof userEvent.setup>): Promise<void> {
  await user.click(screen.getByRole("combobox", { name: "Chat" }));
  await user.click(await screen.findByRole("option", { name: "Release notes" }));
}

function connectedScope(): import("@/lib/types").ChatGitChangeScope {
  return {
    kind: "git-change",
    relationshipId: "relationship-1",
    remoteDigest: "d".repeat(64),
    comparisonLabel: "main...feature/x",
    baseRef: "main",
    headRef: "feature/x",
    baseSha: "a".repeat(40),
    headSha: "b".repeat(40),
    mergeBaseSha: "a".repeat(40),
    snapshotDigest: "c".repeat(64),
    fileCount: 1,
    totalFiles: 1,
    omittedFiles: 0,
    truncatedFiles: 0,
    descriptionStatus: "current",
    connectedAtMs: 3,
  } as const;
}

describe("ConnectToChatDialog", () => {
  it("adopts a committed response without requiring a second chat read", async () => {
    const scope = connectedScope();
    const canonical = {
      ...makeChat("chat-1", "Server title"),
      gitChangeScopes: [scope],
      updatedAt: 4,
    };
    const listChats = vi
      .fn()
      .mockResolvedValueOnce(oneChat())
      .mockRejectedValue(new TypeError("unavailable"));
    const connect = vi.fn().mockResolvedValue({ status: "connected", scope, chat: canonical });
    const onConnected = vi.fn();
    const onClose = vi.fn();
    const user = userEvent.setup();
    render(
      <ConnectToChatDialog
        {...baseProps()}
        listChats={listChats}
        connect={connect}
        onConnected={onConnected}
        onClose={onClose}
      />,
    );
    await selectFirstChat(user);
    await user.click(screen.getByRole("button", { name: "Connect" }));
    await waitFor(() => expect(onConnected).toHaveBeenCalledWith(canonical));
    expect(listChats).toHaveBeenCalledOnce();
    expect(onClose).toHaveBeenCalledOnce();
  });

  it("does not offer a duplicate POST after a committed legacy connection and a failed read", async () => {
    const scope = connectedScope();
    const listChats = vi
      .fn()
      .mockResolvedValueOnce(oneChat())
      .mockRejectedValue(new TypeError("private read failure"));
    const connect = vi.fn().mockResolvedValue({ status: "connected", scope });
    const onConnected = vi.fn();
    const onClose = vi.fn();
    const user = userEvent.setup();
    render(
      <ConnectToChatDialog
        {...baseProps()}
        listChats={listChats}
        connect={connect}
        onConnected={onConnected}
        onClose={onClose}
      />,
    );
    await selectFirstChat(user);
    await user.click(screen.getByRole("button", { name: "Connect" }));
    expect(
      await screen.findByText("Git change saved. The chat view could not be fully refreshed."),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Connect" })).toBeDisabled();
    expect(onConnected).toHaveBeenCalledWith(
      expect.objectContaining({ id: "chat-1", gitChangeScopes: [scope] }),
    );
    expect(onClose).not.toHaveBeenCalled();
    const correlation = connect.mock.calls[0]?.[2];
    expect(correlation).toEqual(expect.any(String));
    expect(listChats).toHaveBeenLastCalledWith("/repos/alpha", correlation, "chat-1");
  });

  it("explains a committed connection with an unavailable read in German without exposing the exception", async () => {
    await Promise.all([loadLocaleMessages("de"), loadOptionalWidgetMessages("de")]);
    window.localStorage.setItem(I18N_STORAGE_KEY, "de");
    try {
      const listChats = vi
        .fn()
        .mockResolvedValueOnce(oneChat())
        .mockRejectedValue(new TypeError("private-path-token"));
      const connect = vi.fn().mockResolvedValue({ status: "connected", scope: connectedScope() });
      const user = userEvent.setup();
      render(
        <I18nProvider>
          <ConnectToChatDialog
            {...baseProps()}
            listChats={listChats}
            connect={connect}
            onConnected={vi.fn()}
          />
        </I18nProvider>,
      );
      await selectFirstChat(user);
      await user.click(screen.getByRole("button", { name: "Verbinden" }));
      expect(
        await screen.findByText(
          "Git-Änderung gespeichert. Die Chat-Ansicht konnte nicht vollständig aktualisiert werden.",
        ),
      ).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Verbinden" })).toBeDisabled();
      expect(screen.queryByText(/private-path-token/u)).not.toBeInTheDocument();
    } finally {
      window.localStorage.removeItem(I18N_STORAGE_KEY);
    }
  });

  it("loads chats for the repository and lists them in the picker", async () => {
    const listChats = vi.fn(async (): Promise<ChatsResponse> => ({
      chats: [makeChat("chat-1", "Release notes"), makeChat("chat-2", "Bug triage")],
    }));
    const user = userEvent.setup();
    render(<ConnectToChatDialog {...baseProps()} listChats={listChats} connect={vi.fn()} />);
    await waitFor(() => expect(listChats).toHaveBeenCalledWith("/repos/alpha"));
    await user.click(await screen.findByRole("combobox", { name: "Chat" }));
    expect(await screen.findByRole("option", { name: "Release notes" })).toBeInTheDocument();
    expect(screen.getByRole("option", { name: "Bug triage" })).toBeInTheDocument();
  });

  // #4967: the longer label left the dialog. jsdom has no layout, so the declared width and the class
  // whose wrap GitClient.module.css.test.ts pins are the evidence.
  it("has room for both comparison labels and wraps them instead of letting one leave", () => {
    render(<ConnectToChatDialog {...baseProps()} />);
    const modes = screen.getByRole("group", { name: "Comparison" });
    expect(modes).toHaveClass(styles.cmpModes ?? "missing");
    expect(within(modes).getAllByRole("button")).toHaveLength(2);
    expect(modes.closest("form")?.style.width).toContain("600px");
    for (const label of ["Exact base…head comparison", "Open pull request for this branch"]) {
      expect(screen.getByRole("button", { name: label })).toBeVisible();
    }
  });

  // A chat started elsewhere belongs to another repository, so a repository added later in this
  // window had no chat to offer, and the button led nowhere.
  it("starts and connects a chat of its own for a repository without one", async () => {
    const started = makeChat("chat-new", "feature/x");
    const scope = connectedScope();
    const createChat = vi.fn().mockResolvedValue({ chat: started });
    const connect = vi.fn().mockResolvedValue({
      status: "connected",
      scope,
      chat: { ...started, gitChangeScopes: [scope] },
    });
    const onConnected = vi.fn();
    const onClose = vi.fn();
    const user = userEvent.setup();
    render(
      <ConnectToChatDialog
        {...baseProps()}
        listChats={vi.fn(async (): Promise<ChatsResponse> => ({ chats: [] }))}
        connect={connect}
        createChat={createChat}
        onConnected={onConnected}
        onClose={onClose}
      />,
    );
    expect(await screen.findByText(/^No chat was started in this repository yet\./u)).toBeVisible();
    expect(screen.getByRole("button", { name: "Connect" })).toBeDisabled();
    await user.click(screen.getByRole("combobox", { name: "Chat" }));
    await user.click(await screen.findByRole("option", { name: "New chat for this repository" }));
    expect(screen.getByText(/You find it in the chat history\./u)).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Connect" }));
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    expect(createChat).toHaveBeenCalledExactlyOnceWith({
      projectPath: "/repos/alpha",
      title: "feature/x",
      creationRequestId: expect.any(String) as string,
    });
    expect(connect).toHaveBeenCalledWith(
      expect.objectContaining({ chatId: "chat-new" }),
      undefined,
      expect.any(String),
    );
    expect(onConnected).toHaveBeenCalledWith(expect.objectContaining({ gitChangeScopes: [scope] }));
  });

  it("keeps the started chat when connecting is refused, and starts no second one", async () => {
    const createChat = vi.fn().mockResolvedValue({ chat: makeChat("chat-new", "feature/x") });
    const connect = vi.fn().mockRejectedValue(new TypeError("unavailable"));
    const user = userEvent.setup();
    render(
      <ConnectToChatDialog
        {...baseProps()}
        listChats={vi.fn(async (): Promise<ChatsResponse> => ({ chats: [] }))}
        connect={connect}
        createChat={createChat}
      />,
    );
    await user.click(await screen.findByRole("combobox", { name: "Chat" }));
    await user.click(await screen.findByRole("option", { name: "New chat for this repository" }));
    await user.click(screen.getByRole("button", { name: "Connect" }));
    expect(await screen.findByRole("alert")).toBeVisible();
    expect(screen.getByRole("combobox", { name: "Chat" })).toHaveTextContent("feature/x");
    await user.click(screen.getByRole("button", { name: "Connect" }));
    await waitFor(() => expect(connect).toHaveBeenCalledTimes(2));
    expect(createChat).toHaveBeenCalledOnce();
    await user.click(screen.getByRole("combobox", { name: "Chat" }));
    expect(await screen.findAllByRole("option")).toHaveLength(1);
  });

  // The chat history leaves out chats of managed task folders, so one started there would be lost.
  it("starts no chat in a managed task folder", async () => {
    render(
      <ConnectToChatDialog
        {...baseProps()}
        canStartChat={false}
        listChats={vi.fn(async (): Promise<ChatsResponse> => ({ chats: [] }))}
      />,
    );
    expect(await screen.findByText("No chat was started in this repository yet.")).toBeVisible();
    expect(screen.getByRole("combobox", { name: "Chat" })).toBeDisabled();
  });

  it("keeps Connect disabled while there is no current branch to compare from", async () => {
    const listChats = vi.fn(async (): Promise<ChatsResponse> => oneChat());
    const user = userEvent.setup();
    render(
      <ConnectToChatDialog
        {...baseProps()}
        currentBranch={undefined}
        listChats={listChats}
        connect={vi.fn()}
      />,
    );
    await selectFirstChat(user);
    expect(screen.getByRole("button", { name: "Connect" })).toBeDisabled();
  });

  it("does not allow the current branch to be selected as its own comparison base", async () => {
    const connect = vi.fn();
    const listChats = vi.fn(async (): Promise<ChatsResponse> => oneChat());
    const user = userEvent.setup();
    render(
      <ConnectToChatDialog
        {...baseProps()}
        currentBranch="feature/x"
        baseBranchName="feature/x"
        baseBranchChoices={["feature/x"]}
        listChats={listChats}
        connect={connect}
      />,
    );
    await selectFirstChat(user);
    expect(
      screen.getByText("Choose a different base branch before connecting this Git change."),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Connect" })).toBeDisabled();
    expect(connect).not.toHaveBeenCalled();
  });

  it("connects an exact comparison using the default base branch", async () => {
    const onConnected = vi.fn();
    const scope = connectedScope();
    const connect = vi.fn(async (): Promise<GitChangeConnectResponse> => ({
      status: "connected",
      scope,
    }));
    const onClose = vi.fn();
    const selected = oneChat().chats[0];
    if (selected === undefined) throw new Error("Missing fixture chat.");
    const original = {
      ...selected,
      groundingScopeIdentity: `gsi-v1:${"a".repeat(64)}`,
    };
    const canonical = {
      ...original,
      title: "Renamed on the server",
      groundingScopeIdentity: `gsi-v1:${"b".repeat(64)}`,
      gitChangeScopes: [scope],
      updatedAt: 4,
    };
    const listChats = vi
      .fn()
      .mockResolvedValueOnce({ chats: [original] })
      .mockResolvedValue({ chats: [canonical] });
    const user = userEvent.setup();
    render(
      <ConnectToChatDialog
        {...baseProps()}
        onClose={onClose}
        onConnected={onConnected}
        listChats={listChats}
        connect={connect}
      />,
    );
    await selectFirstChat(user);
    await user.click(screen.getByRole("button", { name: "Connect" }));

    await waitFor(() => {
      expect(connect).toHaveBeenCalledWith(
        {
          chatId: "chat-1",
          mode: "comparison",
          headRef: "feature/x",
          baseRef: "main",
        } satisfies ConnectGitChangeInput,
        undefined,
        expect.any(String),
      );
    });
    await waitFor(() => expect(onConnected).toHaveBeenCalledWith(canonical));
    expect(listChats).toHaveBeenLastCalledWith("/repos/alpha", expect.any(String), "chat-1");
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("connects to the one open pull request for the branch when Open pull request is selected", async () => {
    const connect = vi.fn(async (): Promise<GitChangeConnectResponse> => ({
      status: "connected",
      scope: {} as never,
    }));
    const listChats = vi.fn(async (): Promise<ChatsResponse> => oneChat());
    const user = userEvent.setup();
    render(<ConnectToChatDialog {...baseProps()} listChats={listChats} connect={connect} />);
    await selectFirstChat(user);
    await user.click(screen.getByRole("button", { name: "Open pull request for this branch" }));
    expect(screen.queryByRole("combobox", { name: "Base branch" })).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Connect" }));

    await waitFor(() => {
      expect(connect).toHaveBeenCalledWith(
        {
          chatId: "chat-1",
          mode: "pull-request",
          headRef: "feature/x",
        } satisfies ConnectGitChangeInput,
        undefined,
        expect.any(String),
      );
    });
  });

  it("renders a blocked reason as a body-free localized message and keeps the dialog open", async () => {
    const connect = vi.fn(async (): Promise<GitChangeConnectResponse> => ({
      status: "blocked",
      reason: "detached-head",
    }));
    const onClose = vi.fn();
    const listChats = vi.fn(async (): Promise<ChatsResponse> => oneChat());
    const user = userEvent.setup();
    render(
      <ConnectToChatDialog
        {...baseProps()}
        onClose={onClose}
        listChats={listChats}
        connect={connect}
      />,
    );
    await selectFirstChat(user);
    await user.click(screen.getByRole("button", { name: "Connect" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Blocked: the repository HEAD is detached.",
    );
    expect(screen.queryByText(/detached-head/)).not.toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
  });

  it("surfaces a transport failure via role=alert without closing the dialog", async () => {
    const connect = vi.fn().mockRejectedValue(new Error("offline"));
    const onClose = vi.fn();
    const listChats = vi.fn(async (): Promise<ChatsResponse> => oneChat());
    const user = userEvent.setup();
    render(
      <ConnectToChatDialog
        {...baseProps()}
        onClose={onClose}
        listChats={listChats}
        connect={connect}
      />,
    );
    await selectFirstChat(user);
    await user.click(screen.getByRole("button", { name: "Connect" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("offline");
    expect(onClose).not.toHaveBeenCalled();
  });

  it("closes on Escape", async () => {
    const onClose = vi.fn();
    const listChats = vi.fn(async (): Promise<ChatsResponse> => oneChat());
    render(
      <ConnectToChatDialog
        {...baseProps()}
        onClose={onClose}
        listChats={listChats}
        connect={vi.fn()}
      />,
    );
    const dialog = await screen.findByRole("dialog");
    await userEvent.type(dialog, "{Escape}");
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  // Frozen Decision 5 / AC "no second composer... no generic Git UI is introduced": the Git
  // window's only Chat-reachable surface is this connect dialog, and it must expose nothing a
  // branch, push, PR-create, or merge control would — those stay on the window's existing
  // Changes/Sync/Pull-Request/Merge surfaces, untouched by this dialog.
  it("exposes no branch, push, PR-create, or merge control", async () => {
    const listChats = vi.fn(async (): Promise<ChatsResponse> => oneChat());
    render(<ConnectToChatDialog {...baseProps()} listChats={listChats} connect={vi.fn()} />);
    const dialog = await screen.findByRole("dialog");
    const forbidden = [
      /create branch/i,
      /switch branch/i,
      /push/i,
      /create pull request/i,
      /merge/i,
      /publish/i,
      /commit/i,
    ];
    for (const pattern of forbidden) {
      expect(dialog.textContent ?? "").not.toMatch(pattern);
    }
  });

  // `inferBaseBranch` can hand us an upstream ref that is not among the local branch choices; the
  // server accepts a safe resolvable ref regardless. The field must show that inferred value so
  // the user can see (and confirm) what will be submitted — a placeholder-only trigger would let
  // Connect fire with an invisible baseRef.
  it("shows the inferred base branch in the field when it is not one of the local choices", async () => {
    const connect = vi.fn(async (): Promise<GitChangeConnectResponse> => ({
      status: "connected",
      scope: {} as never,
    }));
    const listChats = vi.fn(async (): Promise<ChatsResponse> => oneChat());
    const user = userEvent.setup();
    render(
      <ConnectToChatDialog
        {...baseProps()}
        baseBranchName="upstream/main"
        baseBranchChoices={[]}
        listChats={listChats}
        connect={connect}
      />,
    );
    await selectFirstChat(user);

    // The trigger renders the resolved baseRef label rather than the empty-state placeholder.
    const baseField = screen.getByRole("combobox", { name: "Base branch" });
    expect(baseField.textContent).toContain("upstream/main");

    await user.click(screen.getByRole("button", { name: "Connect" }));
    await waitFor(() => {
      expect(connect).toHaveBeenCalledWith(
        {
          chatId: "chat-1",
          mode: "comparison",
          headRef: "feature/x",
          baseRef: "upstream/main",
        } satisfies ConnectGitChangeInput,
        undefined,
        expect.any(String),
      );
    });
  });

  it("jest-axe: no violations with chats loaded", async () => {
    const listChats = vi.fn(async (): Promise<ChatsResponse> => oneChat());
    const { container } = render(
      <ConnectToChatDialog {...baseProps()} listChats={listChats} connect={vi.fn()} />,
    );
    await waitFor(() => expect(listChats).toHaveBeenCalled());
    const results = await axe(container);
    expect(results).toHaveNoViolations();
  });
});
