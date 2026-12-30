import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { I18nProvider } from "@/lib/i18n";
import { AskHumanWindow } from "./AskHumanWindow";

const feature = vi.hoisted(() => ({ enabled: false }));
const read = vi.hoisted(() => vi.fn());
const decision = vi.hoisted(() => vi.fn());
const send = vi.hoisted(() => vi.fn());

vi.mock("@oscharko-dev/keiko-contracts/runtime/ask-human", async (load) => ({
  ...(await load<typeof import("@oscharko-dev/keiko-contracts/runtime/ask-human")>()),
  get ASK_HUMAN_PRODUCT_ENABLED(): boolean {
    return feature.enabled;
  },
}));
vi.mock("./api", () => ({ windowCard: read, sendDecision: send, savedCardAction: decision }));

afterEach(() => {
  cleanup();
  feature.enabled = false;
  read.mockReset();
  send.mockReset();
});

it("with the product switch off, no card is visible and no request is read", () => {
  render(<AskHumanWindow surface="chat" scopeId="chat-1" live />);
  expect(screen.queryByText("Ask Human")).toBeNull();
  expect(read).not.toHaveBeenCalled();
});

it.each(["chat", "workbench"] as const)(
  "shows the scoped %s card when enabled",
  async (surface) => {
    feature.enabled = true;
    read.mockResolvedValue({
      requestId: "request-fixture",
      runId: "run-fixture",
      kind: "needs_source",
      question: "What version is in the guide?",
      why: "The current release is required.",
      state: "open",
    });
    render(
      <I18nProvider>
        <AskHumanWindow surface={surface} scopeId="scope-1" live />
      </I18nProvider>,
    );
    expect(await screen.findByText("What version is in the guide?")).toBeVisible();
    expect(read).toHaveBeenCalledWith(surface, "scope-1", expect.any(AbortSignal));
  },
);

function setupWindow(live: boolean): React.ReactElement {
  return (
    <I18nProvider>
      <AskHumanWindow surface="chat" scopeId="scope-1" live={live} />
    </I18nProvider>
  );
}
const OPEN = {
  requestId: "request-fixture",
  runId: "run-fixture",
  kind: "needs_source",
  question: "What version is in the guide?",
  why: "The current release is required.",
  state: "open",
} as const;

it("keeps an unsent draft when a refresh encounters a transient error", async () => {
  feature.enabled = true;
  read.mockResolvedValueOnce(OPEN).mockRejectedValueOnce(new Error("Fixture transport failure."));
  const { rerender } = render(setupWindow(true));
  const field = await screen.findByRole("textbox");
  fireEvent.change(field, { target: { value: "Draft" } });
  await act(async () => rerender(setupWindow(false)));
  expect(screen.getByRole("textbox")).toHaveValue("Draft");
});

it("shows the committed decision when the reread cannot confirm it immediately", async () => {
  feature.enabled = true;
  read.mockResolvedValueOnce(OPEN).mockRejectedValueOnce(new Error("Fixture transport failure."));
  send.mockResolvedValue("accepted");
  render(setupWindow(true));
  await screen.findByRole("textbox");
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Refuse" }));
  });
  expect(send).toHaveBeenCalledWith("chat", "scope-1", OPEN.requestId, "refuse", "");
  expect(screen.getByRole("button", { name: "Ask Human Information refused" })).toBeVisible();
  expect(screen.queryByRole("button", { name: "Refuse" })).toBeNull();
});

it("keeps the live request draft while Workbench previews a different task", async () => {
  feature.enabled = true;
  read.mockResolvedValue(OPEN);
  const view = (noticeOnly: boolean): React.ReactElement => (
    <I18nProvider>
      <AskHumanWindow
        surface="workbench"
        scopeId="workbench-conversation"
        runId="run-fixture"
        live
        noticeOnly={noticeOnly}
      />
    </I18nProvider>
  );
  const { rerender } = render(view(false));
  const field = await screen.findByRole("textbox");
  fireEvent.change(field, { target: { value: "Draft" } });
  await act(async () => rerender(view(true)));
  expect(screen.queryByRole("textbox")).toBeNull();
  expect(screen.getByRole("status")).toHaveTextContent("Information requested");
  await act(async () => rerender(view(false)));
  expect(screen.getByRole("textbox")).toHaveValue("Draft");
});

it("shows a calm notice when the live run asks after its preview is already open", async () => {
  vi.useFakeTimers();
  feature.enabled = true;
  read.mockResolvedValueOnce(undefined).mockResolvedValueOnce(OPEN);
  try {
    await act(async () => {
      render(
        <I18nProvider>
          <AskHumanWindow
            surface="workbench"
            scopeId="workbench-conversation"
            runId="run-fixture"
            live
            noticeOnly
          />
        </I18nProvider>,
      );
    });
    expect(screen.queryByText("Information requested")).toBeNull();
    await act(() => vi.advanceTimersByTimeAsync(1_500));
    expect(screen.getByRole("status")).toHaveTextContent("Information requested");
    expect(screen.queryByRole("textbox")).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

it("reads the saved private text only on disclosure and removes it when leaving", async () => {
  feature.enabled = true;
  const key = { surface: "chat", scopeId: "scope-1", requestId: OPEN.requestId };
  read.mockResolvedValue({ ...OPEN, state: "sent", restart: "saved" });
  decision.mockResolvedValue("A full reply.\nSecond line.");
  render(setupWindow(false));
  const summary = await screen.findByRole("button", { name: "Ask Human Answer saved" });
  expect(decision).not.toHaveBeenCalled();
  fireEvent.click(summary);
  expect(await screen.findByText("Your answer")).toBeVisible();
  expect(decision).toHaveBeenCalledWith(key, "read");
  expect(screen.getByText("Your answer").nextElementSibling?.textContent).toEqual(
    "A full reply.\nSecond line.",
  );
  expect(send).not.toHaveBeenCalled();
});
