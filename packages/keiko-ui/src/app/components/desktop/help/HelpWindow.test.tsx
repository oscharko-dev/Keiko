import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { axe } from "jest-axe";
import { afterEach, describe, expect, it, vi } from "vitest";
import { I18N_STORAGE_KEY, I18nProvider, useSetLocale } from "@/lib/i18n";
import { translateOptionalWidget } from "@/lib/optional-widget-i18n";
import { localizedWindowTitle } from "../windows/WindowsRegistry";
import { helpContent } from "./helpContent";
import { HELP_TOPICS, type HelpTopic } from "./helpTopics";
import { HelpWindow } from "./HelpWindow";

const en = (
  key: Parameters<typeof translateOptionalWidget>[1],
  values?: Record<string, string | number>,
): string => translateOptionalWidget("en", key, values);
const de: typeof en = (key, values) => translateOptionalWidget("de", key, values);
const title = (topic: HelpTopic): string => localizedWindowTitle(en, topic);

afterEach(() => {
  vi.restoreAllMocks();
  window.localStorage.removeItem(I18N_STORAGE_KEY);
});

function LanguageSwitch(): React.ReactNode {
  const setLocale = useSetLocale();
  return (
    <>
      <button type="button" onClick={() => setLocale("de")}>
        Deutsch
      </button>
      <button type="button" onClick={() => setLocale("en")}>
        English
      </button>
    </>
  );
}

function renderGuide(topic: unknown): {
  readonly onTopicChange: ReturnType<typeof vi.fn>;
  readonly onAskChat: ReturnType<typeof vi.fn>;
  readonly container: HTMLElement;
} {
  const onTopicChange = vi.fn();
  const onAskChat = vi.fn();
  const { container } = render(
    <HelpWindow
      topic={topic}
      sourceWindowId={null}
      onTopicChange={onTopicChange}
      onAskChat={onAskChat}
      onOpenModelSettings={vi.fn()}
    />,
  );
  return { onTopicChange, onAskChat, container };
}

describe("HelpWindow", () => {
  // Switching the language reaches an open guide, also one Keiko is reading from (#4651).
  it("changes the texts of an open guide with the language", async () => {
    window.localStorage.setItem(I18N_STORAGE_KEY, "en");
    render(
      <I18nProvider>
        <LanguageSwitch />
        <HelpWindow
          topic="chat"
          sourceWindowId={null}
          onTopicChange={vi.fn()}
          onAskChat={vi.fn()}
          onOpenModelSettings={vi.fn()}
        />
      </I18nProvider>,
    );
    const { titleKey } = helpContent("chat");
    const heading = screen.getByRole("heading", { level: 1, name: en(titleKey) });
    fireEvent.click(screen.getByRole("button", { name: en("help.orb.open") }));
    const panel = screen.getByRole("dialog", { name: /^Keiko reads: / });
    fireEvent.click(screen.getByRole("button", { name: "Deutsch" }));
    await waitFor(() => {
      expect(heading).toHaveTextContent(de(titleKey));
    });
    expect(panel).toHaveAccessibleName(de("help.orb.panel", { title: de(titleKey) }));

    fireEvent.click(screen.getByRole("button", { name: "English" }));
    await waitFor(() => {
      expect(heading).toHaveTextContent(en(titleKey));
    });
    // The window and the reading stayed open all along.
    expect(heading).toBeInTheDocument();
    expect(panel).toBeInTheDocument();
  });

  it.each(HELP_TOPICS)(
    "renders the %s guide as text, without a picture or an empty place for one",
    (topic) => {
      renderGuide(topic);
      const content = helpContent(topic);
      expect(screen.getByRole("heading", { level: 1, name: en(content.titleKey) })).toBeVisible();
      expect(screen.getByText(en("help.guide.eyebrow", { label: title(topic) }))).toBeVisible();
      const list = screen.getByRole("list");
      const steps = within(list).getAllByRole("listitem");
      // Number, title and body, in that order; a step may also offer to show its controls (#4710).
      expect(
        steps.map((step) =>
          [...step.querySelectorAll("[aria-hidden], h2, p")].map((part) => part.textContent),
        ),
      ).toEqual(
        content.steps.map((step, index) => [
          String(index + 1),
          en(step.titleKey),
          en(step.bodyKey),
        ]),
      );
      expect(list.querySelector("img, figure, figcaption, picture")).toBeNull();
      expect(screen.getAllByRole("heading", { level: 2 })).toHaveLength(content.steps.length);
    },
  );

  it("offers every other guide and switches to the one picked", () => {
    const { onTopicChange } = renderGuide("localKnowledge");
    const others = screen.getByRole("navigation", { name: en("help.guide.otherTopics") });
    const labels = within(others)
      .getAllByRole("button")
      .map((button) => button.textContent);
    expect(labels).toEqual(HELP_TOPICS.filter((t) => t !== "localKnowledge").map(title));
    fireEvent.click(within(others).getByRole("button", { name: title("files") }));
    expect(onTopicChange).toHaveBeenCalledWith("files");
  });

  it("opens a chat for follow-up questions", () => {
    const { onAskChat } = renderGuide("chat");
    fireEvent.click(screen.getByRole("button", { name: en("help.guide.askChat") }));
    expect(onAskChat).toHaveBeenCalledTimes(1);
  });

  it("jumps to a step from the contents", () => {
    const scrollIntoView = vi.spyOn(HTMLElement.prototype, "scrollIntoView");
    renderGuide("coding");
    const contents = screen.getByRole("navigation", { name: en("help.guide.contents") });
    const chips = within(contents).getAllByRole("button");
    expect(chips).toHaveLength(helpContent("coding").steps.length);
    const last = chips.at(-1);
    if (last === undefined) throw new Error("no contents entry");
    fireEvent.click(last);
    expect(scrollIntoView).toHaveBeenCalledWith({ block: "start", behavior: "smooth" });
  });

  it.each([undefined, "", "terminal", "../chat", 42])(
    "asks to choose a guide for an unknown topic (%s)",
    (topic) => {
      const { onTopicChange } = renderGuide(topic);
      expect(
        screen.getByRole("heading", { level: 1, name: en("help.guide.chooseTitle") }),
      ).toBeInTheDocument();
      expect(screen.queryByRole("img")).not.toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: title("chat") }));
      expect(onTopicChange).toHaveBeenCalledWith("chat");
    },
  );

  describe("pointing at the real controls (#4710)", () => {
    function openChatWindow(): HTMLElement {
      const frame = document.createElement("section");
      frame.className = "window";
      frame.dataset.windowId = "chat-1";
      frame.dataset.windowType = "chat";
      const source = document.createElement("button");
      source.dataset.helpTarget = "chat.grounding.label";
      frame.append(source);
      document.body.append(frame);
      return source;
    }

    function showButtons(): readonly HTMLElement[] {
      return within(screen.getByRole("list")).queryAllByRole("button", {
        name: en("help.point.show"),
      });
    }

    it("offers to show a step only where the step names a control Keiko can point at", () => {
      renderGuide("files");
      const steps = within(screen.getByRole("list")).getAllByRole("listitem");
      const offering = steps.map(
        (step) => within(step).queryByRole("button", { name: en("help.point.show") }) !== null,
      );
      // Steps 2 and 3 name no control; the others do.
      expect(offering).toEqual([true, false, false, true, true]);
    });

    it.each(["settings", "memoria", "localKnowledge"] as const)(
      "offers nothing in the %s guide, whose controls carry no target yet",
      (topic) => {
        renderGuide(topic);
        expect(showButtons()).toEqual([]);
      },
    );

    it("marks the control, says what became of it, and takes the mark back", () => {
      const source = openChatWindow();
      try {
        vi.spyOn(Element.prototype, "getClientRects").mockReturnValue([
          {},
        ] as unknown as DOMRectList);
        Object.defineProperty(document, "elementFromPoint", {
          configurable: true,
          value: (): null => null,
        });
        renderGuide("chat");
        const second = within(screen.getByRole("list")).getAllByRole("listitem")[1];
        if (second === undefined) throw new Error("no second step");
        const show = within(second).getByRole("button", { name: en("help.point.show") });
        expect(show).toHaveAttribute("aria-pressed", "false");
        expect(within(second).getByRole("status")).toBeEmptyDOMElement();

        fireEvent.click(show);
        expect(show).toHaveAttribute("aria-pressed", "true");
        expect(source).toHaveAttribute("data-help-pointing", "true");
        expect(within(second).getByRole("status")).toHaveTextContent(en("help.point.shown"));
        // Showing is all it does: the control was not clicked or focused.
        expect(document.activeElement).not.toBe(source);

        fireEvent.click(show);
        expect(show).toHaveAttribute("aria-pressed", "false");
        expect(source).not.toHaveAttribute("data-help-pointing");
        expect(within(second).getByRole("status")).toBeEmptyDOMElement();
      } finally {
        Reflect.deleteProperty(document, "elementFromPoint");
        source.closest("section")?.remove();
      }
    });

    it("stops showing a step with Escape and tells a screen reader which step a button shows", () => {
      renderGuide("chat");
      const second = within(screen.getByRole("list")).getAllByRole("listitem")[1];
      if (second === undefined) throw new Error("no second step");
      const show = within(second).getByRole("button", { name: en("help.point.show") });
      expect(show).toHaveAccessibleDescription(within(second).getByRole("heading").textContent);
      fireEvent.click(show);
      // In another window the key belongs to that window.
      const elsewhere = document.body.appendChild(document.createElement("button"));
      fireEvent.keyDown(elsewhere, { key: "Escape" });
      expect(show).toHaveAttribute("aria-pressed", "true");
      elsewhere.remove();
      fireEvent.keyDown(show, { key: "Escape" });
      expect(show).toHaveAttribute("aria-pressed", "false");
      expect(within(second).getByRole("status")).toBeEmptyDOMElement();
      // The same guide open twice (never the case, one window per topic) would repeat ids; one does not.
      const ids = [...document.querySelectorAll("h2[id]")].map((heading) => heading.id);
      expect(new Set(ids).size).toBe(ids.length);
    });

    it("says which window to open when none that carries the control is open", () => {
      renderGuide("chat");
      const second = within(screen.getByRole("list")).getAllByRole("listitem")[1];
      if (second === undefined) throw new Error("no second step");
      fireEvent.click(within(second).getByRole("button", { name: en("help.point.show") }));
      expect(within(second).getByRole("status")).toHaveTextContent(
        en("help.point.noWindow", { label: title("chat") }),
      );
    });

    it("names the window the control lives in, not the guide's own", () => {
      renderGuide("files");
      const last = within(screen.getByRole("list")).getAllByRole("listitem").at(-1);
      if (last === undefined) throw new Error("no last step");
      fireEvent.click(within(last).getByRole("button", { name: en("help.point.show") }));
      // The Files guide's last step points at the chat's source switch.
      expect(within(last).getByRole("status")).toHaveTextContent(
        en("help.point.noWindow", { label: title("chat") }),
      );
    });
  });

  it("jest-axe: has no violations", async () => {
    const { container } = renderGuide("files");
    const results = await axe(container);
    expect(results).toHaveNoViolations();
  });
});
