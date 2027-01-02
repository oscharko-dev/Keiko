import { act, fireEvent, render, screen } from "@testing-library/react";
import { useLayoutEffect, type ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { reportCodingWorkbenchInteraction } from "@/lib/coding-workbench-interaction";
import {
  DecisionAnswers,
  DecisionCardScope,
  useReportDiffShown,
} from "./CodingWorkbenchDecisionAnswers";
import { ChangesetReviewPanel } from "./CodingWorkbenchWindow";

vi.mock("@/lib/coding-workbench-interaction", () => ({
  reportCodingWorkbenchInteraction: vi.fn(),
}));

// jsdom lays nothing out: the dock, the end of the card and the pinned row get their places here.
const DOCK_HEIGHT = 100;
const ROW_TOP = 60;

function layOut(
  cardHeight: number,
  releasedRowTop = ROW_TOP,
): { readonly dock: () => HTMLElement } {
  let scrolled = 0;
  const dock = (): HTMLElement => screen.getByTestId("dock");
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
    this: HTMLElement,
  ) {
    if (this.dataset.decisionEnd !== undefined)
      return DOMRect.fromRect({ y: cardHeight - scrolled, height: 0 });
    if (this.tagName === "FIELDSET") {
      const held = document.querySelector("[data-read-on]") !== null;
      return DOMRect.fromRect({ y: held ? ROW_TOP : releasedRowTop, height: 40 });
    }
    if (this.tagName === "SECTION") return DOMRect.fromRect({ y: -scrolled, height: cardHeight });
    return DOMRect.fromRect({ y: 0, height: DOCK_HEIGHT });
  });
  vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(cardHeight + 40);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockReturnValue(DOCK_HEIGHT);
  vi.spyOn(HTMLElement.prototype, "scrollTop", "get").mockImplementation(() => scrolled);
  vi.spyOn(HTMLElement.prototype, "scrollTop", "set").mockImplementation((value: number) => {
    // A row that gets shorter leaves the dock that much more to scroll.
    scrolled = Math.max(
      0,
      Math.min(value, cardHeight + 40 - DOCK_HEIGHT + ROW_TOP - releasedRowTop),
    );
    act(() => {
      fireEvent.scroll(dock());
    });
  });
  return { dock };
}

function card(onApprove: () => void, id = "first"): ReactNode {
  return (
    <div data-testid="dock" data-decision="true" style={{ overflowY: "auto" }}>
      <section>
        <DecisionAnswers key={id} gated>
          {(allow) => (
            <button type="button" {...allow(onApprove)}>
              Allow once
            </button>
          )}
        </DecisionAnswers>
      </section>
    </div>
  );
}

const reported = (): string[] =>
  vi.mocked(reportCodingWorkbenchInteraction).mock.calls.map(([event]) => event.interaction);

afterEach(() => {
  vi.restoreAllMocks();
  vi.mocked(reportCodingWorkbenchInteraction).mockClear();
});

it("holds the yes until the end of a long card was in view, page by page", () => {
  layOut(200);
  const approve = vi.fn();
  render(card(approve));
  const allow = screen.getByRole("button", { name: "Allow once" });
  expect(allow).toHaveAttribute("aria-disabled", "true");
  expect(allow).toHaveAccessibleDescription(
    "Allowing waits until you have seen the end of this card.",
  );
  fireEvent.click(allow);
  expect(approve).not.toHaveBeenCalled();

  const readOn = screen.getByRole("button", { name: "Read on" });
  readOn.focus();
  for (let step = 0; step < 10 && screen.queryByRole("button", { name: "Read on" }); step += 1)
    fireEvent.click(readOn);

  expect(allow).not.toHaveAttribute("aria-disabled");
  expect(screen.getByRole("group", { name: "Answers" })).toHaveFocus();
  fireEvent.click(allow);
  expect(approve).toHaveBeenCalledOnce();
  expect(reported().filter((name) => name === "decision-awaits-read")).toHaveLength(1);
  expect(reported().filter((name) => name === "decision-read-on").length).toBeGreaterThan(1);
});

// In a low window the row shrinks without "Read on", and the dock with it: the pinned answers moved
// up over the lines that were read last, and the card's end stayed hidden behind them.
it("keeps the end of the card in view when the row gets shorter without Read on", () => {
  layOut(200, ROW_TOP - 8);
  render(card(vi.fn()));
  const readOn = screen.getByRole("button", { name: "Read on" });
  for (let step = 0; step < 10 && screen.queryByRole("button", { name: "Read on" }); step += 1)
    fireEvent.click(readOn);
  expect(screen.getByRole("button", { name: "Allow once" })).not.toHaveAttribute("aria-disabled");
  const end = document.querySelector<HTMLElement>("[data-decision-end]");
  expect(end?.getBoundingClientRect().bottom).toBeLessThanOrEqual(
    screen.getByRole("group", { name: "Answers" }).getBoundingClientRect().top,
  );
});

it("offers the yes at once and reports nothing when the whole card is in view", () => {
  layOut(40);
  render(card(vi.fn()));
  expect(screen.getByRole("button", { name: "Allow once" })).not.toHaveAttribute("aria-disabled");
  expect(screen.queryByRole("button", { name: "Read on" })).toBeNull();
  expect(reported()).toEqual([]);
});

// The dock of the window puts a new card back to its start in its own layout effect, and the bridge
// can replace one review with the next without a render in between.
function Dock({ actionId }: { readonly actionId: string }): ReactNode {
  useLayoutEffect(() => {
    screen.getByTestId("dock").scrollTop = 0;
  }, [actionId]);
  return (
    <div data-testid="dock" data-decision="true" style={{ overflowY: "auto" }}>
      <ChangesetReviewPanel
        review={{
          actionId,
          diff: { files: [], truncated: false, totalBytes: 0 },
          deciding: false,
          deliveryFailed: false,
          deliveryFailure: null,
        }}
        onApprove={vi.fn()}
        onDeny={vi.fn()}
        onRetry={vi.fn()}
      />
    </div>
  );
}

it("does not carry what was read of one change over to the next", () => {
  const { dock } = layOut(200);
  const view = render(<Dock actionId="first" />);
  const apply = (): HTMLElement => screen.getByRole("button", { name: "Apply change" });
  act(() => {
    dock().scrollTop = 160;
  });
  expect(apply()).not.toHaveAttribute("aria-disabled");
  view.rerender(<Dock actionId="second" />);
  expect(apply()).toHaveAttribute("aria-disabled", "true");
});

function PagedChange({ showPages }: { readonly showPages: () => void }): ReactNode {
  useReportDiffShown(1, 4, 12, showPages);
  return <p>First page</p>;
}

it("says beside the yes that only one page of the change is shown, and leads to the others", () => {
  layOut(40);
  const showPages = vi.fn();
  render(
    <DecisionCardScope>
      <div data-testid="dock" data-decision="true">
        <section>
          <PagedChange showPages={showPages} />
          <DecisionAnswers gated>
            {(allow) => (
              <button type="button" {...allow(vi.fn())}>
                Allow once
              </button>
            )}
          </DecisionAnswers>
        </section>
      </div>
    </DecisionCardScope>,
  );
  expect(screen.getByRole("group", { name: "Answers" })).toHaveTextContent(
    "Part 1 of 4 shown. Files affected: 12.",
  );
  expect(screen.getByRole("button", { name: "Allow once" })).toHaveAccessibleDescription(
    "Part 1 of 4 shown. Files affected: 12.",
  );
  fireEvent.click(screen.getByRole("button", { name: "Other pages" }));
  expect(showPages).toHaveBeenCalledOnce();
});
