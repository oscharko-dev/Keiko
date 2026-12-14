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
      onTopicChange={onTopicChange}
      onAskChat={onAskChat}
      onOpenModelSettings={vi.fn()}
    />,
  );
  return { onTopicChange, onAskChat, container };
}

describe("HelpWindow", () => {
  it("shows the German screenshots to a person who reads Keiko in German", async () => {
    window.localStorage.setItem(I18N_STORAGE_KEY, "de");
    render(
      <I18nProvider>
        <HelpWindow
          topic="chat"
          onTopicChange={vi.fn()}
          onAskChat={vi.fn()}
          onOpenModelSettings={vi.fn()}
        />
      </I18nProvider>,
    );
    await waitFor(() => {
      const sources = screen.getAllByRole("img").map((image) => image.getAttribute("src"));
      expect(sources).toEqual(["/help/de/chat-step1.png", "/help/de/chat-step4.png"]);
    });
  });

  // Switching the language reaches an open guide, also one Keiko is reading from (#4651).
  it("changes texts and screenshots of an open guide with the language", async () => {
    window.localStorage.setItem(I18N_STORAGE_KEY, "en");
    render(
      <I18nProvider>
        <LanguageSwitch />
        <HelpWindow
          topic="chat"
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
    const sources = (): readonly (string | null)[] =>
      screen.getAllByRole("img").map((image) => image.getAttribute("src"));
    expect(sources()).toEqual(["/help/en/chat-step1.png", "/help/en/chat-step4.png"]);

    fireEvent.click(screen.getByRole("button", { name: "Deutsch" }));
    await waitFor(() => {
      expect(heading).toHaveTextContent(de(titleKey));
    });
    expect(sources()).toEqual(["/help/de/chat-step1.png", "/help/de/chat-step4.png"]);
    expect(panel).toHaveAccessibleName(de("help.orb.panel", { title: de(titleKey) }));

    fireEvent.click(screen.getByRole("button", { name: "English" }));
    await waitFor(() => {
      expect(heading).toHaveTextContent(en(titleKey));
    });
    expect(sources()).toEqual(["/help/en/chat-step1.png", "/help/en/chat-step4.png"]);
    // The window and the reading stayed open all along.
    expect(heading).toBeInTheDocument();
    expect(panel).toBeInTheDocument();
  });

  it.each(HELP_TOPICS)("renders the %s guide with its steps and screenshots", (topic) => {
    renderGuide(topic);
    const content = helpContent(topic);
    expect(screen.getByRole("heading", { level: 1, name: en(content.titleKey) })).toBeVisible();
    expect(screen.getByText(en("help.guide.eyebrow", { label: title(topic) }))).toBeVisible();
    // A figure carries the number of the step it illustrates.
    const figures = content.steps.flatMap((step, index) =>
      step.figure === undefined ? [] : [{ ...step.figure, number: index + 1 }],
    );
    const images = screen.queryAllByRole("img");
    expect(images.map((image) => image.getAttribute("src"))).toEqual(figures.map((f) => f.src.en));
    figures.forEach((figure, index) => {
      expect(images[index]).toHaveAttribute("width", String(figure.width));
      expect(images[index]).toHaveAttribute("height", String(figure.height));
      expect(
        screen.getByText(
          en("help.guide.figure", { number: figure.number, caption: en(figure.captionKey) }),
        ),
      ).toBeVisible();
    });
    expect(screen.getAllByRole("heading", { level: 2 })).toHaveLength(content.steps.length);
  });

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

  it("jest-axe: has no violations", async () => {
    const { container } = renderGuide("files");
    const results = await axe(container);
    expect(results).toHaveNoViolations();
  });
});
