import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { useState, type ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import type { AskHumanWindowCard } from "@oscharko-dev/keiko-contracts/runtime/ask-human";
import { I18nProvider, I18N_STORAGE_KEY, loadLocaleMessages } from "@/lib/i18n";
import { AskHumanCard, type CardDecision, type DecisionReceipt } from "./AskHumanCard";

const CARD: AskHumanWindowCard = {
  requestId: "request-fixture",
  runId: "run-fixture",
  kind: "needs_source",
  question: "What version is in the private guide?",
  why: "The compatibility review needs it.",
  reference: "https://docs.example.test/<tag>",
  state: "open",
};

afterEach(() => {
  cleanup();
  localStorage.removeItem(I18N_STORAGE_KEY);
});

function Fixture({
  choose,
}: {
  readonly choose: (decision: CardDecision, text: string) => DecisionReceipt;
}): ReactNode {
  const [state, setState] = useState<AskHumanWindowCard["state"]>("open");
  const decide = (decision: CardDecision, text: string): Promise<DecisionReceipt> => {
    const receipt = choose(decision, text);
    if (receipt === "accepted") {
      const states = { send: "sent", refuse: "refused", "stop-asking": "stopped" } as const;
      setState(states[decision]);
    }
    return Promise.resolve(receipt);
  };
  return (
    <I18nProvider>
      <main>
        <AskHumanCard card={{ ...CARD, state }} decide={decide} />
      </main>
    </I18nProvider>
  );
}

it("keeps the visible summary words together in the keyboard control's name", () => {
  render(<Fixture choose={() => "accepted"} />);
  const button = screen.getByRole("button", { name: "Ask Human Information requested" });
  expect(button).toHaveTextContent("Ask Human Information requested");
});

it("copies a reference as plain text and collects the person's information with the keyboard", async () => {
  const user = userEvent.setup();
  const copy = vi.spyOn(navigator.clipboard, "writeText");
  const decide = vi.fn(() => "accepted" as const);
  const { container } = render(<Fixture choose={decide} />);
  expect(screen.queryByRole("link")).toBeNull();
  expect(screen.getByText(CARD.reference ?? "")).toBeVisible();
  expect((await axe(container)).violations).toEqual([]);

  await user.click(screen.getByRole("button", { name: "Copy source" }));
  expect(copy.mock.calls).toEqual([[CARD.reference]]);
  await user.tab();
  expect(screen.getByRole("textbox", { name: "Paste the information" })).toHaveFocus();
  await user.keyboard("Version 8.");
  await user.tab();
  await user.keyboard("{Enter}");
  const disclosure = screen.getByRole("button", { name: "Ask Human Information sent" });
  expect(disclosure).toHaveFocus();
  expect(disclosure).toHaveAttribute("aria-expanded", "false");
  expect(screen.getAllByRole("button")).toHaveLength(1);
  expect(decide).toHaveBeenCalledExactlyOnceWith("send", "Version 8.");
  copy.mockRestore();
});

it("clears a rejected draft and lets the person refuse in German", async () => {
  localStorage.setItem(I18N_STORAGE_KEY, "de");
  await loadLocaleMessages("de");
  const user = userEvent.setup();
  const decide = vi.fn((action: CardDecision) => (action === "send" ? "rejected" : "accepted"));
  render(<Fixture choose={decide} />);

  const draft = screen.getByRole("textbox", { name: "Information einfügen" });
  await user.type(draft, "Version 8.");
  await user.click(screen.getByRole("button", { name: "Information senden" }));
  expect(draft).toHaveValue("");
  expect(screen.getByText(/Prüfe den Text/u)).toBeVisible();
  await user.click(screen.getByRole("button", { name: "Verweigern" }));
  expect(screen.getByRole("button", { name: "Ask Human Information verweigert" })).toBeVisible();
  expect(decide).toHaveBeenLastCalledWith("refuse", "");
});

it("stops future questions in the run without sending the draft", async () => {
  const user = userEvent.setup();
  const decide = vi.fn(() => "accepted" as const);
  render(<Fixture choose={decide} />);
  await user.type(screen.getByRole("textbox"), "Draft");
  await user.click(screen.getByRole("button", { name: "Stop asking in this run" }));
  expect(decide).toHaveBeenCalledExactlyOnceWith("stop-asking", "");
  expect(screen.getByRole("button", { name: "Ask Human Asking stopped" })).toBeVisible();
});

it("says that a late answer belongs only to the person's next draft", async () => {
  const choose = vi.fn();
  const person = userEvent.setup();
  const { container } = render(
    <I18nProvider>
      <AskHumanCard card={{ ...CARD, state: "ended", restart: "manual" }} decide={choose} />
    </I18nProvider>,
  );
  const summary = await screen.findByRole("button", {
    name: "Ask Human Run ended. Save your answer locally",
  });
  await person.click(summary);
  expect(screen.getByText(/Permission for this run has expired/u)).toBeVisible();
  expect(screen.getByRole("button", { name: "Save for a new run" })).toBeVisible();
  expect(screen.queryByRole("button", { name: "Send information" })).toBeNull();
  const field = screen.getByRole("textbox");
  await person.type(field, "Edition 8.");
  expect(choose).not.toHaveBeenCalled();
  expect((await axe(container)).violations).toEqual([]);
});

it("after restart keeps a saved answer closed until the person reads its exact plain text", async () => {
  const information = "Line 1\n<em>Edition eight</em>\nLine 3";
  const user = userEvent.setup();
  const view = render(
    <I18nProvider>
      <AskHumanCard
        card={{ ...CARD, state: "sent", restart: "saved", information }}
        decide={vi.fn()}
      />
    </I18nProvider>,
  );
  const summary = await screen.findByRole("button", { name: "Ask Human Answer saved" });
  await user.click(summary);
  expect(screen.getByText("Your answer").nextElementSibling?.textContent).toBe(information);
  expect(view.container.querySelector("em")).toBeNull();
  expect(screen.queryByRole("textbox")).toBeNull();
  expect((await axe(view.container)).violations).toEqual([]);
});

it("after restart explains the ended unanswered request without a response form", async () => {
  const user = userEvent.setup();
  render(
    <I18nProvider>
      <AskHumanCard card={{ ...CARD, state: "ended", restart: "closed" }} decide={vi.fn()} />
    </I18nProvider>,
  );
  await user.click(await screen.findByRole("button", { name: "Ask Human Run ended" }));
  expect(screen.getByText("This run ended. You can no longer answer this question.")).toBeVisible();
  expect(screen.queryByRole("textbox")).toBeNull();
});
