import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { axe } from "jest-axe";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  HelpAnswerResponseWire,
  HelpAnswerSourceWire,
} from "@oscharko-dev/keiko-contracts/runtime/bff-wire";
import { ApiError } from "@/lib/api";
import { askHelpQuestion } from "./helpAnswerApi";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import { translateOptionalWidget } from "@/lib/optional-widget-i18n";
import { useOptionalChatSessionCatalog } from "../context/ChatSessionContext";
import { guideSegments, guideText } from "./guideReading";
import { helpContent } from "./helpContent";
import { HelpWindow } from "./HelpWindow";

// jsdom has neither WebGL nor the prebuilt browser module.
vi.mock("./keikoAvatarModule", () => ({
  loadKeikoAvatar: (): Promise<unknown> =>
    Promise.resolve({ mountKeiko: () => (): void => undefined }),
}));

vi.mock("@/lib/client-diagnostics", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/client-diagnostics")>()),
  reportClientDiagnostic: vi.fn(),
}));
vi.mock("./helpAnswerApi", () => ({ askHelpQuestion: vi.fn() }));
vi.mock("../context/ChatSessionContext", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../context/ChatSessionContext")>()),
  useOptionalChatSessionCatalog: vi.fn(),
}));

type Catalog = NonNullable<ReturnType<typeof useOptionalChatSessionCatalog>>;

const askServer = vi.mocked(askHelpQuestion);
const catalog = vi.mocked(useOptionalChatSessionCatalog);
const openModelSettings = vi.fn();
const en = (
  key: Parameters<typeof translateOptionalWidget>[1],
  values?: Record<string, string | number>,
): string => translateOptionalWidget("en", key, values);

const content = helpContent("files");
const segments = guideSegments(content, en);
const step = (number: number): HelpAnswerSourceWire => ({ kind: "step", step: number });

beforeEach(() => {
  vi.useFakeTimers();
  catalog.mockReturnValue({
    selectedModel: "chosen-model",
    noEligibleModels: false,
  } as unknown as Catalog);
});

afterEach(() => {
  vi.useRealTimers();
  vi.resetAllMocks();
});

async function settle(action: () => void): Promise<void> {
  await act(async () => {
    action();
    await vi.advanceTimersByTimeAsync(0);
  });
}

function guideRegion(): HTMLElement {
  return screen.getByRole("region", { name: "files" });
}

function panel(): ReturnType<typeof within> {
  return within(screen.getByRole("dialog"));
}

async function press(name: string, scope = panel()): Promise<void> {
  await settle(() => {
    fireEvent.click(scope.getByRole("button", { name }));
  });
}

const toggleOrb = (): Promise<void> => press(en("help.orb.open"), within(guideRegion()));

async function openOrb(): Promise<HTMLElement> {
  const { container } = render(
    <main>
      <section data-window-id="help-files" aria-label="files">
        <HelpWindow
          topic="files"
          sourceWindowId={null}
          onTopicChange={vi.fn()}
          onAskChat={vi.fn()}
          onOpenModelSettings={openModelSettings}
        />
      </section>
    </main>,
  );
  await toggleOrb();
  return container;
}

async function ask(question: string): Promise<void> {
  const field = panel().getByRole("textbox", { name: en("help.orb.question.label") });
  await settle(() => {
    fireEvent.change(field, { target: { value: question } });
  });
  await press(en("help.orb.question.send"));
}

function answers(source: HelpAnswerSourceWire, answer = "An answer."): void {
  askServer.mockResolvedValueOnce({ source, answer });
}

const said = (): string => panel().getByRole("status").textContent;

const marked = (): readonly string[] =>
  [...guideRegion().querySelectorAll("[data-reading]")].map((node) => node.textContent);

const currentSteps = (): number => guideRegion().querySelectorAll('[aria-current="step"]').length;

describe("a question to the Keiko orb", () => {
  it("is asked with the guide as read, the Chat's model and no history", async () => {
    answers(step(2));
    await openOrb();
    await ask("  Where are my files?  ");
    expect(askServer).toHaveBeenCalledTimes(1);
    expect(askServer).toHaveBeenCalledWith(
      {
        topic: "files",
        uiLanguage: "en",
        guide: guideText(content, en),
        modelId: "chosen-model",
        question: "Where are my files?",
        history: [],
      },
      expect.any(AbortSignal),
      // Only a spoken question brings the correlation of its turn.
      undefined,
    );
    expect(panel().getByRole("textbox")).toHaveValue("");
  });

  it("is not asked while the field is empty", async () => {
    await openOrb();
    await ask("   ");
    expect(askServer).not.toHaveBeenCalled();
    expect(panel().getByText(en("help.orb.state.reading"))).toBeVisible();
  });

  it("pauses the reading and shows that Keiko is thinking", async () => {
    askServer.mockReturnValueOnce(new Promise(() => undefined));
    await openOrb();
    await ask("Why?");
    expect(panel().getByText(en("help.orb.state.thinking"))).toBeVisible();
    expect(document.querySelector("[data-orb-state]")).toHaveAttribute(
      "data-orb-state",
      "thinking",
    );
    expect(said()).toContain(en("help.orb.question.thinking"));
  });

  it.each([
    [
      step(2),
      [segments[2]?.text],
      1,
      `${String(segments[2]?.label)} · ${String(segments[2]?.title)}`,
    ],
    [{ kind: "note" }, [segments.at(-1)?.text], 0, String(segments.at(-1)?.label)],
    [{ kind: "guide" }, segments.map(({ text }) => text), 0, en("help.orb.question.wholeGuide")],
  ] as const)("marks and names its source: %j", async (source, texts, current, part) => {
    answers(source);
    await openOrb();
    await ask("Why?");
    expect(said()).toBe(
      `${en("help.orb.question.asked", { question: "Why?" })} An answer. ${en("help.orb.question.source", { part })}`,
    );
    expect(marked()).toEqual(texts.map((text) => expect.stringContaining(text ?? "missing")));
    expect(currentSteps()).toBe(current);
  });

  it("says when the guide does not cover it, and marks nothing", async () => {
    answers({ kind: "none" }, "");
    await openOrb();
    await ask("What is the weather?");
    expect(said()).toContain(en("help.orb.question.notCovered"));
    expect(marked()).toEqual([]);
  });

  it("carries the last three answers of this orb session and forgets them when it closes", async () => {
    await openOrb();
    for (const [index, question] of ["One?", "Two?", "Three?", "Four?"].entries()) {
      answers(step(1), `Answer ${String(index + 1)}.`);
      await ask(question);
    }
    answers(step(1));
    await ask("Five?");
    expect(askServer.mock.lastCall?.[0].history).toEqual([
      { question: "Two?", source: step(1), answer: "Answer 2." },
      { question: "Three?", source: step(1), answer: "Answer 3." },
      { question: "Four?", source: step(1), answer: "Answer 4." },
    ]);
    await press(en("help.orb.close"));
    await toggleOrb();
    answers(step(1));
    await ask("Again?");
    expect(askServer.mock.lastCall?.[0].history).toEqual([]);
  });

  it("goes back to the reading where it was paused", async () => {
    answers(step(3));
    await openOrb();
    await press(en("help.orb.next"));
    await ask("Why?");
    await press(en("help.orb.resume"));
    expect(said()).toContain(segments[1]?.text);
    expect(marked()).toEqual([expect.stringContaining(segments[1]?.text ?? "missing")]);
  });

  it.each([
    ["closing the orb", (): Promise<void> => press(en("help.orb.close"))],
    ["reading on", (): Promise<void> => press(en("help.orb.resume"))],
    [
      "another question",
      (): Promise<void> => {
        answers(step(1), "The second answer.");
        return ask("Second?");
      },
    ],
  ])("is cancelled by %s, and a late answer is ignored", async (_case, end) => {
    let late: (response: HelpAnswerResponseWire) => void = () => undefined;
    askServer.mockReturnValueOnce(
      new Promise((resolve) => {
        late = resolve;
      }),
    );
    await openOrb();
    await ask("First?");
    await end();
    expect(askServer.mock.calls[0]?.[1].aborted).toBe(true);
    await settle(() => {
      late({ source: step(1), answer: "The late answer." });
    });
    expect(document.body.textContent).not.toContain("The late answer.");
  });

  it("explains that answers need a chat model and leads to the model settings", async () => {
    catalog.mockReturnValue({
      selectedModel: undefined,
      noEligibleModels: true,
    } as unknown as Catalog);
    await openOrb();
    expect(panel().getByText(en("help.orb.question.noModel"))).toBeVisible();
    expect(panel().queryByRole("textbox")).not.toBeInTheDocument();
    expect(panel().getByText(en("help.orb.state.reading"))).toBeVisible();
    await press(en("help.orb.question.openModels"));
    expect(openModelSettings).toHaveBeenCalledTimes(1);
  });

  it("explains the same when the server finds no active model", async () => {
    askServer.mockRejectedValueOnce(
      new ApiError("CONVERSATION_MODEL_NOT_READY", "Not ready.", 400),
    );
    await openOrb();
    await ask("Why?");
    expect(said()).toContain(en("help.orb.question.noModel"));
    await press(en("help.orb.question.openModels"));
    expect(openModelSettings).toHaveBeenCalledTimes(1);
  });

  it.each([
    [new ApiError("HELP_ANSWER_UNUSABLE", "No source.", 502), en("help.orb.question.unusable")],
    [new ApiError("GATEWAY_AUTHENTICATION", "Refused.", 401), "GATEWAY_AUTHENTICATION"],
    [new TypeError("Failed to fetch"), en("help.orb.question.failed")],
  ])("says why it stayed unanswered: %s", async (error, text) => {
    askServer.mockRejectedValueOnce(error);
    await openOrb();
    await ask("Why?");
    expect(said()).toContain(text);
    expect(said()).not.toContain("Failed to fetch");
    expect(panel().getByRole("textbox")).toBeEnabled();
  });

  it("never reaches the diagnostics", async () => {
    answers(step(1), "A private answer.");
    await openOrb();
    await ask("A private question?");
    const reported = JSON.stringify(vi.mocked(reportClientDiagnostic).mock.calls);
    expect(reported).not.toContain("A private");
  });

  it("jest-axe: has no violations with an answer", async () => {
    answers({ kind: "guide" });
    const container = await openOrb();
    await ask("Why?");
    vi.useRealTimers();
    expect(await axe(container)).toHaveNoViolations();
  });

  it("jest-axe: has no violations without a model", async () => {
    catalog.mockReturnValue({ noEligibleModels: true } as unknown as Catalog);
    const container = await openOrb();
    vi.useRealTimers();
    expect(await axe(container)).toHaveNoViolations();
  });
});
