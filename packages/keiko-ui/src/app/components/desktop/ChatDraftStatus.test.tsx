import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@/lib/api";
import { markAppSessionChanged } from "@/lib/app-session-state";
import { readChatDraft, writeChatDraft } from "@/lib/chat-draft-api";
import { ChatDraftStatus } from "./ChatDraftStatus";
import { useChatDraft, type ChatDraftPersistence } from "./hooks/useChatDraft";

vi.mock("@/lib/chat-draft-api", () => ({ readChatDraft: vi.fn(), writeChatDraft: vi.fn() }));
vi.mock("@/lib/client-diagnostics", () => ({ reportClientDiagnostic: vi.fn() }));

beforeEach(() => {
  vi.mocked(readChatDraft).mockReset().mockResolvedValue({ text: "", revision: 0 });
  vi.mocked(writeChatDraft).mockReset().mockRejectedValue(new TypeError("offline"));
});

function persistence(overrides: Partial<ChatDraftPersistence> = {}): ChatDraftPersistence {
  return {
    phase: "saved",
    pending: false,
    hasUnsavedChanges: false,
    retry: vi.fn(),
    prepareClose: vi.fn(),
    isCloseReady: vi.fn(),
    keepLocal: vi.fn(),
    restoreSaved: vi.fn(),
    ...overrides,
  };
}

function DraftHarness(): React.JSX.Element {
  const state = useChatDraft("chat");
  return (
    <>
      <textarea
        aria-label="Message"
        value={state.text}
        onChange={(event) => state.setText(event.target.value)}
      />
      <ChatDraftStatus persistence={state.persistence} />
      <button type="button" onClick={() => void state.controller.save("chat")}>
        Flush
      </button>
    </>
  );
}

describe("quiet private draft persistence", () => {
  it("keeps a refused draft editable and names the data folder and remedy", async () => {
    vi.mocked(writeChatDraft).mockRejectedValueOnce(
      new ApiError("STORAGE_READ_ONLY", "Denied", 507),
    );
    render(<DraftHarness />);
    const message = screen.getByLabelText("Message");
    await userEvent.type(message, "Keep");
    await userEvent.click(screen.getByRole("button", { name: "Flush" }));
    expect(await screen.findByText(/write.*Keiko data folder.*allow.*retry/iu)).toBeVisible();
    expect(message).toHaveValue("Keep");
  });

  it("names a full disk as the reason a draft was not saved, until a save fails otherwise", async () => {
    vi.mocked(writeChatDraft).mockRejectedValueOnce(new ApiError("STORAGE_FULL", "Full", 507));
    render(<DraftHarness />);
    await userEvent.type(screen.getByLabelText("Message"), "Keep");
    await userEvent.click(screen.getByRole("button", { name: "Flush" }));
    expect(await screen.findByText(/disk of this computer is full/iu)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Retry draft save" }));
    expect(await screen.findByText(/could not be saved/iu)).toBeInTheDocument();
    expect(screen.queryByText(/disk of this computer is full/iu)).not.toBeInTheDocument();
  });

  it.each(["loading", "saved", "unsaved", "saving"] as const)(
    "does not announce routine autosave phase %s, including retained text",
    (phase) => {
      const { container } = render(
        <ChatDraftStatus persistence={persistence({ phase, hasUnsavedChanges: true })} />,
      );
      expect(container).toBeEmptyDOMElement();
      expect(screen.queryByRole("alert")).toBeNull();
      expect(screen.queryByRole("status")).toBeNull();
    },
  );

  it.each([401, 403, 404])(
    "does not claim an empty unconnected draft was lost (%s)",
    async (status) => {
      vi.mocked(readChatDraft).mockRejectedValue(new ApiError("NOT_FOUND", "Unavailable", status));
      render(<DraftHarness />);
      await waitFor(() => expect(readChatDraft).toHaveBeenCalledOnce());
      await act(async () => {});
      expect(screen.getByRole("textbox")).toHaveValue("");
      expect(screen.queryByRole("alert")).toBeNull();
      expect(screen.queryByRole("status")).toBeNull();
      expect(screen.queryByRole("button", { name: "Retry draft save" })).toBeNull();
      expect(writeChatDraft).not.toHaveBeenCalled();
    },
  );

  it("reports an ordinary hydration failure as a read failure and retries the read", async () => {
    vi.mocked(readChatDraft).mockRejectedValueOnce(new TypeError("offline"));
    render(<DraftHarness />);
    expect(await screen.findByRole("alert")).toHaveTextContent("saved draft could not be loaded");
    expect(screen.queryByText(/could not be saved/i)).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Retry loading draft" }));
    await waitFor(() => expect(readChatDraft).toHaveBeenCalledTimes(2));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(writeChatDraft).not.toHaveBeenCalled();
  });

  it("keeps a failed edited draft visible with one persistent retry and no second connect flow", async () => {
    const user = userEvent.setup();
    render(<DraftHarness />);
    await waitFor(() => expect(readChatDraft).toHaveBeenCalledOnce());
    await user.type(screen.getByRole("textbox"), "Keep this private prompt");
    expect(screen.queryByRole("status")).toBeNull();
    await user.click(screen.getByRole("button", { name: "Flush" }));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("could not be saved");
    expect(screen.getByRole("textbox")).toHaveValue("Keep this private prompt");
    expect(screen.getAllByRole("button", { name: "Retry draft save" })).toHaveLength(1);
    expect(screen.queryByText(/connect this browser|launcher/i)).toBeNull();
    expect(writeChatDraft).toHaveBeenCalledOnce();
    await user.type(screen.getByRole("textbox"), " with more detail");
    expect(screen.getByRole("alert")).toBe(alert);
    expect(screen.getAllByRole("button", { name: "Retry draft save" })).toHaveLength(1);
    expect(writeChatDraft).toHaveBeenCalledOnce();
  });

  it("retains the unsaved warning after an unavailable read followed by typing", async () => {
    vi.mocked(readChatDraft).mockRejectedValue(new ApiError("NOT_FOUND", "Unavailable", 404));
    const user = userEvent.setup();
    render(<DraftHarness />);
    await waitFor(() => expect(readChatDraft).toHaveBeenCalledOnce());
    await act(async () => {});
    await user.type(screen.getByRole("textbox"), "Local prompt");
    expect(screen.getByRole("alert")).toHaveTextContent("has not been saved");
    expect(screen.getByRole("textbox")).toHaveValue("Local prompt");
    expect(screen.queryByText(/connect this browser|launcher/i)).toBeNull();
    expect(writeChatDraft).not.toHaveBeenCalled();
  });

  it("still warns when clearing an existing draft could not be saved", async () => {
    vi.mocked(readChatDraft).mockResolvedValue({ text: "Old saved prompt", revision: 4 });
    const user = userEvent.setup();
    render(<DraftHarness />);
    const textbox = screen.getByRole("textbox");
    await waitFor(() => expect(textbox).toHaveValue("Old saved prompt"));
    await user.clear(textbox);
    await user.click(screen.getByRole("button", { name: "Flush" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("could not be saved");
    expect(textbox).toHaveValue("");
    expect(writeChatDraft).toHaveBeenCalledExactlyOnceWith("chat", {
      text: "",
      expectedRevision: 4,
    });
    expect(screen.getByRole("button", { name: "Retry draft save" })).toBeVisible();
  });

  it("keeps a failed save visible until recovery even after reverting the local edit", async () => {
    const user = userEvent.setup();
    render(<DraftHarness />);
    await waitFor(() => expect(readChatDraft).toHaveBeenCalledOnce());
    await user.type(screen.getByRole("textbox"), "Changed prompt");
    await user.click(screen.getByRole("button", { name: "Flush" }));
    const alert = await screen.findByRole("alert");
    await user.clear(screen.getByRole("textbox"));
    expect(screen.getByRole("alert")).toBe(alert);
    expect(screen.getByRole("button", { name: "Retry draft save" })).toBeVisible();
  });
  it.each([401, 403, 404])(
    "does not report an empty admitted composer as an unsaved draft after an unavailable first read (%s)",
    async (status) => {
      vi.mocked(readChatDraft).mockRejectedValue(new ApiError("NOT_FOUND", "Unavailable", status));
      const user = userEvent.setup();
      render(<DraftHarness />);
      await waitFor(() => expect(readChatDraft).toHaveBeenCalledOnce());
      const textbox = screen.getByRole("textbox");
      await user.type(textbox, "Prompt before send admission");
      expect(screen.getByRole("alert")).toHaveTextContent("has not been saved");
      await user.clear(textbox);
      expect(textbox).toHaveValue("");
      expect(screen.queryByRole("alert")).toBeNull();
      expect(writeChatDraft).not.toHaveBeenCalled();
    },
  );

  it("retains the initial read failure after an unsaved local draft is cleared", async () => {
    vi.mocked(readChatDraft).mockRejectedValue(new TypeError("offline"));
    const user = userEvent.setup();
    render(<DraftHarness />);
    expect(await screen.findByRole("alert")).toHaveTextContent("saved draft could not be loaded");
    const textbox = screen.getByRole("textbox");
    await user.type(textbox, "Local prompt");
    expect(screen.getByRole("alert")).toHaveTextContent("changes have not been saved");
    await user.clear(textbox);
    expect(screen.getByRole("alert")).toHaveTextContent("saved draft could not be loaded");
    expect(screen.getByRole("button", { name: "Retry loading draft" })).toBeVisible();
    expect(writeChatDraft).not.toHaveBeenCalled();
  });
});

describe("the Chat composer form of the draft notice", () => {
  it("keeps the text apart from its actions, so a button label never wraps into the sentence", () => {
    render(
      <ChatDraftStatus
        composer
        persistence={persistence({ phase: "failed", hasUnsavedChanges: true })}
      />,
    );
    const card = screen.getByRole("alert");
    const text = within(card).getByText(/could not be saved/u);
    const retry = screen.getByRole("button", { name: "Retry draft save" });
    expect(text.querySelector("button")).toBeNull();
    expect(text).not.toContainElement(retry);
    expect(card).toHaveAccessibleName("Draft not saved");
  });

  // A save or load failure uses Error severity. Two draft versions needing a choice use Warning.
  it.each([
    ["failed", "danger", "Draft not saved"],
    ["unavailable", "danger", "Draft not saved"],
    ["load-failed", "danger", "Saved draft not loaded"],
    ["conflict", "warn", "Choose which draft to keep"],
  ] as const)("shows %s as the shared compact card, level %s", (phase, tone, title) => {
    render(
      <ChatDraftStatus composer persistence={persistence({ phase, hasUnsavedChanges: true })} />,
    );
    const card = screen.getByRole("alert");
    expect(card).toHaveAttribute("data-compact");
    expect(card).toHaveAttribute("data-tone", tone);
    expect(card).toHaveAccessibleName(title);
    expect(within(card).getAllByRole("button")).toHaveLength(phase === "conflict" ? 2 : 1);
    if (phase === "conflict")
      expect(card).toHaveTextContent("Two versions of this draft are available.");
  });

  it.each([
    ["BROWSER_SESSION_REQUIRED", true],
    ["DENIED", false],
  ])("marks a save refused with %s as waiting for the browser: %s", async (code, waiting) => {
    vi.mocked(writeChatDraft).mockRejectedValue(new ApiError(code, "Refused", 401));
    const seen: Array<boolean | undefined> = [];
    function Probe(): React.JSX.Element {
      const state = useChatDraft("chat");
      seen.push(state.persistence.awaitsBrowser);
      return (
        <>
          <button type="button" onClick={() => state.setText(`${state.text} kept`)}>
            Type
          </button>
          <button type="button" onClick={() => void state.controller.save("chat")}>
            Flush
          </button>
        </>
      );
    }
    render(<Probe />);
    await waitFor(() => expect(readChatDraft).toHaveBeenCalled());
    await act(async () => {});
    await userEvent.click(screen.getByRole("button", { name: "Type" }));
    await userEvent.click(screen.getByRole("button", { name: "Flush" }));
    await waitFor(() => expect(writeChatDraft).toHaveBeenCalled());
    await waitFor(() => expect(seen.at(-1)).toBe(waiting));
    // A session received since the refusal ends the wait before the draft is read again.
    const reads = vi.mocked(readChatDraft).mock.calls.length;
    act(() => markAppSessionChanged());
    await userEvent.click(screen.getByRole("button", { name: "Type" }));
    expect(seen).toContain(false);
    // A refused draft is read again then, also when no redemption announced the session.
    if (waiting) {
      await waitFor(() => expect(vi.mocked(readChatDraft).mock.calls).toHaveLength(reads + 1));
    }
  });
});
