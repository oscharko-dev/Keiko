import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { axe } from "jest-axe";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isClientStageIngestRequest } from "@oscharko-dev/keiko-contracts/runtime/diagnostics";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import { translateOptionalWidget } from "@/lib/optional-widget-i18n";
import { guideSegments } from "./guideReading";
import { helpContent } from "./helpContent";
import type { HelpTopic } from "./helpTopics";
import { HelpWindow } from "./HelpWindow";
import { REST_MS, WORD_MS, wordsOf } from "./PacedText";

// jsdom has neither WebGL nor the prebuilt browser module.
vi.mock("./keikoAvatarModule", () => ({
  loadKeikoAvatar: (): Promise<unknown> =>
    Promise.resolve({ mountKeiko: () => (): void => undefined }),
}));

vi.mock("@/lib/client-diagnostics", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/client-diagnostics")>()),
  reportClientDiagnostic: vi.fn(),
}));

const report = vi.mocked(reportClientDiagnostic);
const en = (
  key: Parameters<typeof translateOptionalWidget>[1],
  values?: Record<string, string | number>,
): string => translateOptionalWidget("en", key, values);

const segmentsOf = (topic: HelpTopic): ReturnType<typeof guideSegments> =>
  guideSegments(helpContent(topic), en);

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  report.mockReset();
});

function Workspace({ topics }: { readonly topics: readonly HelpTopic[] }): React.ReactNode {
  return (
    <main>
      {topics.map((topic) => (
        <section key={topic} data-window-id={`help-${topic}`} aria-label={topic}>
          <HelpWindow
            topic={topic}
            sourceWindowId={null}
            onTopicChange={vi.fn()}
            onAskChat={vi.fn()}
            onOpenModelSettings={vi.fn()}
          />
        </section>
      ))}
      <input aria-label="Other window" />
    </main>
  );
}

function guide(topic: HelpTopic): ReturnType<typeof within> {
  return within(screen.getByRole("region", { name: topic }));
}

function orbButton(topic: HelpTopic): HTMLElement {
  return guide(topic).getByRole("button", { name: en("help.orb.open") });
}

// The flight is skipped without the Web Animations API, so the orb lands in a microtask.
async function settle(action: () => void): Promise<void> {
  await act(async () => {
    action();
    await Promise.resolve();
  });
}

async function openOrb(topic: HelpTopic): Promise<void> {
  await settle(() => {
    fireEvent.click(orbButton(topic));
  });
}

function panel(): ReturnType<typeof within> {
  return within(screen.getByRole("dialog"));
}

async function press(key: Parameters<typeof en>[0]): Promise<void> {
  await settle(() => {
    fireEvent.click(panel().getByRole("button", { name: en(key) }));
  });
}

/** The texts of the guide marked as being read. */
function marked(topic: HelpTopic): readonly string[] {
  const region = screen.getByRole("region", { name: topic });
  return [...region.querySelectorAll("[data-reading]")].map((node) => node.textContent);
}

async function readSegment(topic: HelpTopic, index: number): Promise<void> {
  const segment = segmentsOf(topic)[index];
  if (segment === undefined) throw new Error(`no segment ${String(index)}`);
  const words = wordsOf(segment.title ?? "").length + wordsOf(segment.text).length;
  for (let word = 0; word < wordsOf(segment.text).length; word += 1) {
    await act(() => vi.advanceTimersByTimeAsync(word === 0 ? words * WORD_MS : WORD_MS));
  }
  await act(() => vi.advanceTimersByTimeAsync(REST_MS));
}

interface ReadLine {
  readonly correlationId: string | undefined;
  readonly stage: NonNullable<Parameters<typeof reportClientDiagnostic>[1]>["stageReport"];
}

function helpLines(): readonly ReadLine[] {
  return report.mock.calls.map(([, meta]) => ({
    correlationId: meta?.correlationId,
    stage: meta?.stageReport,
  }));
}

/** The lines of the read sessions. Pointing at a step's controls logs its own pair (#4710). */
function readLines(): readonly ReadLine[] {
  return helpLines().filter((line) => line.stage?.windowHelp?.action === "read");
}

/** The steps a reading pointed at, in order, from the settled pointing lines. */
function pointedSteps(): readonly (number | undefined)[] {
  return helpLines()
    .filter((line) => line.stage?.phase === "settled")
    .map((line) => line.stage?.windowHelp)
    .filter((help) => help?.action === "point" && help.pointing?.mode === "reading")
    .map((help) => help?.pointing?.step);
}

describe("the Keiko orb", () => {
  it("opens from the guide, takes the focus and reads the introduction first", async () => {
    render(<Workspace topics={["files"]} />);
    expect(orbButton("files")).toHaveAttribute("aria-expanded", "false");
    await openOrb("files");
    expect(orbButton("files")).toHaveAttribute("aria-expanded", "true");
    expect(panel().getByRole("button", { name: en("help.orb.pause") })).toHaveFocus();
    expect(panel().getByText(en("help.orb.state.reading"))).toBeVisible();
    expect(marked("files")).toEqual([
      expect.stringContaining(segmentsOf("files")[0]?.text ?? "missing"),
    ]);
  });

  it("reads the steps one after another at its own pace and marks each one", async () => {
    render(<Workspace topics={["files"]} />);
    await openOrb("files");
    const scroll = vi.spyOn(HTMLElement.prototype, "scrollIntoView");
    const segments = segmentsOf("files");
    for (let index = 0; index < segments.length; index += 1) {
      expect(marked("files")).toEqual([
        expect.stringContaining(segments[index]?.text ?? "missing"),
      ]);
      expect(panel().getByRole("status")).toHaveTextContent(segments[index]?.text ?? "missing");
      await readSegment("files", index);
    }
    expect(scroll).toHaveBeenCalledTimes(segments.length - 1);
    expect(marked("files")).toEqual([]);
    expect(panel().getByRole("status")).toHaveTextContent(en("help.orb.finished"));
    expect(panel().getByRole("button", { name: en("help.orb.start") })).toBeVisible();
    scroll.mockRestore();
  });

  it("follows next and previous, and marks the step for assistive technology", async () => {
    render(<Workspace topics={["files"]} />);
    await openOrb("files");
    const current = (): string | null | undefined =>
      guide("files")
        .getAllByRole("listitem")
        .find((item: HTMLElement) => item.getAttribute("aria-current") === "step")
        ?.querySelector("h2")?.textContent;
    await press("help.orb.next");
    expect(current()).toBe(segmentsOf("files")[1]?.title);
    await press("help.orb.next");
    expect(current()).toBe(segmentsOf("files")[2]?.title);
    await press("help.orb.previous");
    expect(current()).toBe(segmentsOf("files")[1]?.title);
  });

  it("holds its place while paused and goes on from there", async () => {
    render(<Workspace topics={["files"]} />);
    await openOrb("files");
    await act(() => vi.advanceTimersByTimeAsync(WORD_MS));
    const dialog = screen.getByRole("dialog");
    await press("help.orb.pause");
    const held = dialog.innerHTML;
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(dialog.innerHTML).toBe(held);
    await press("help.orb.resume");
    const resumed = dialog.innerHTML;
    await act(() => vi.advanceTimersByTimeAsync(WORD_MS));
    expect(dialog.innerHTML).not.toBe(resumed);
  });

  it("stops without closing, and its step controls rest until the next start", async () => {
    render(<Workspace topics={["files"]} />);
    await openOrb("files");
    await press("help.orb.next");
    await press("help.orb.stop");
    expect(marked("files")).toEqual([]);
    for (const key of ["help.orb.previous", "help.orb.next", "help.orb.stop"] as const)
      expect(panel().getByRole("button", { name: en(key) })).toHaveAttribute(
        "aria-disabled",
        "true",
      );
    await press("help.orb.next");
    expect(marked("files")).toEqual([]);
    await press("help.orb.start");
    expect(marked("files")).toHaveLength(1);
  });

  it("closes with Escape from its panel and gives the focus back to its button", async () => {
    render(<Workspace topics={["files"]} />);
    await openOrb("files");
    const pause = panel().getByRole("button", { name: en("help.orb.pause") });
    await settle(() => {
      fireEvent.keyDown(pause, { key: "Escape" });
    });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(orbButton("files")).toHaveFocus();
    expect(orbButton("files")).toHaveAttribute("aria-expanded", "false");
    expect(marked("files")).toEqual([]);
  });

  it("leaves Escape to another window and to an input method", async () => {
    render(<Workspace topics={["files"]} />);
    await openOrb("files");
    const question = panel().getByRole("textbox");
    await settle(() => {
      fireEvent.keyDown(screen.getByLabelText("Other window"), { key: "Escape" });
      fireEvent.keyDown(question, { key: "Escape", isComposing: true });
    });
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  });

  it("closes from its panel and from the guide's button", async () => {
    render(<Workspace topics={["files"]} />);
    await openOrb("files");
    await press("help.orb.close");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    await openOrb("files");
    await openOrb("files");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("is one orb: another guide takes it over", async () => {
    render(<Workspace topics={["files", "chat"]} />);
    await openOrb("files");
    await press("help.orb.next");
    await openOrb("chat");
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
    expect(marked("files")).toEqual([]);
    expect(marked("chat")).toEqual([
      expect.stringContaining(segmentsOf("chat")[0]?.text ?? "missing"),
    ]);
    expect(orbButton("files")).toHaveAttribute("aria-expanded", "false");
    expect(orbButton("chat")).toHaveAttribute("aria-expanded", "true");
  });

  it("goes away with its guide's window", async () => {
    const { rerender } = render(<Workspace topics={["files", "chat"]} />);
    await openOrb("files");
    rerender(<Workspace topics={["chat"]} />);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    await openOrb("chat");
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
  });

  it("jest-axe: has no violations while it reads", async () => {
    const { container } = render(<Workspace topics={["files"]} />);
    await openOrb("files");
    await press("help.orb.next");
    vi.useRealTimers();
    expect(await axe(container)).toHaveNoViolations();
  });
});

describe("read session evidence", () => {
  it("records the start and the end with topic, mode, steps and duration, never a text", async () => {
    render(<Workspace topics={["memoria"]} />);
    await openOrb("memoria");
    const stepCount = helpContent("memoria").steps.length;
    const reading = { mode: "text", stepCount };
    expect(readLines()).toEqual([
      {
        correlationId: expect.any(String) as string,
        stage: {
          stage: "window help",
          ordinal: 1,
          phase: "started",
          windowHelp: { action: "read", topic: "memoria", reading },
        },
      },
    ]);
    await press("help.orb.next");
    await press("help.orb.next");
    await press("help.orb.previous");
    await act(() => vi.advanceTimersByTimeAsync(250));
    await press("help.orb.pause");
    expect(readLines()).toHaveLength(1);
    await press("help.orb.stop");
    const [started, settled] = readLines();
    expect(settled).toEqual({
      correlationId: started?.correlationId,
      stage: {
        stage: "window help",
        ordinal: 1,
        phase: "settled",
        durationMs: 250,
        windowHelp: { action: "read", topic: "memoria", reading: { ...reading, stepsReached: 2 } },
      },
    });
    // The server drops a line its contract refuses.
    for (const line of readLines())
      expect(
        isClientStageIngestRequest({
          kind: "stage",
          correlationId: line.correlationId,
          ...line.stage,
        }),
      ).toBe(true);
    const logged = JSON.stringify(report.mock.calls);
    for (const segment of segmentsOf("memoria")) expect(logged).not.toContain(segment.text);
  });

  it.each([
    [
      "finishing the guide",
      async (): Promise<void> => {
        for (let index = 0; index < segmentsOf("files").length; index += 1)
          await press("help.orb.next");
      },
      helpContent("files").steps.length,
      // Every step that names a control was pointed at as Keiko read it; steps 2 and 3 name none.
      [1, 4, 5],
    ],
    ["closing the orb", (): Promise<void> => press("help.orb.close"), 0, []],
    ["another guide taking the orb", (): Promise<void> => openOrb("chat"), 0, []],
  ] as const)("ends the session on %s", async (_case, end, reached, pointed) => {
    render(<Workspace topics={["files", "chat"]} />);
    await openOrb("files");
    await end();
    const settled = readLines().filter((line) => line.stage?.phase === "settled");
    expect(settled).toHaveLength(1);
    expect(settled[0]?.stage?.windowHelp).toMatchObject({
      topic: "files",
      reading: { stepsReached: reached },
    });
    expect(settled[0]?.correlationId).toBe(readLines()[0]?.correlationId);
    expect(pointedSteps()).toEqual(pointed);
    // The read session and pointing are the only things a reading logs.
    expect(helpLines().every((line) => line.stage?.windowHelp !== undefined)).toBe(true);
  });

  it("gives every reading its own correlation id", async () => {
    render(<Workspace topics={["files"]} />);
    await openOrb("files");
    await press("help.orb.stop");
    await press("help.orb.start");
    await press("help.orb.stop");
    const ids = readLines().map((line) => line.correlationId);
    expect(ids).toEqual([ids[0], ids[0], ids[2], ids[2]]);
    expect(ids[2]).not.toBe(ids[0]);
  });
});
