import { cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReactNode } from "react";
import { ChatContextMeter } from "../ChatContextMeter";
import { ConnectorsMenu } from "../ConnectorsMenu";
import type { ChatMarkdownSkill } from "../hooks/useChatMarkdownSkill";
import { MarkdownSkillControl } from "../skills/MarkdownSkillControl";
import { ComposerBar } from "./ComposerBar";

// What the plus opens stands beside the plus. A control hidden behind it once took the plus's own
// ref with its invisible button, and both menus went to the corner of the browser or disappeared.
const PLUS = new DOMRect(400, 600, 34, 34);
const SERVERS = [
  { name: "wiki", state: "connected" as const },
  { name: "build", state: "idle" as const },
];

let rowWidth = 0;

function geometry(this: HTMLElement): DOMRect {
  if (this.closest("[hidden]") !== null) return new DOMRect();
  if (this.hasAttribute("data-composer-plus")) return PLUS;
  return this.tagName === "BUTTON" ? new DOMRect(700, 600, 34, 34) : new DOMRect(0, 0, 200, 120);
}

function Connectors({ on }: { readonly on: readonly string[] | undefined }): ReactNode {
  return (
    <ConnectorsMenu
      servers={on === undefined ? [] : SERVERS}
      selectedServers={on}
      pods={[]}
      boundPodId={undefined}
      loading={false}
      busy={false}
      failed={false}
      podsLoading={false}
      podsFailed={false}
      onServersChange={vi.fn()}
      onPodChange={vi.fn()}
    />
  );
}

const plus = (): HTMLElement => screen.getByRole("button", { name: /^Add and more/u });

async function openPlus(): Promise<HTMLElement> {
  await userEvent.click(plus());
  const menu = screen.getByRole("region", { name: "Add and more" });
  expect(menu).toHaveStyle({ left: "400px" });
  return menu;
}

describe("What the composer's plus opens", () => {
  beforeEach(() => {
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(() => rowWidth);
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(geometry);
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it.each([
    ["connectors arrive after the row", 900, [undefined, ["wiki"]]],
    ["connectors stand behind the plus from the start", 80, [["wiki"]]],
    ["the last connector is switched off", 900, [["wiki"], []]],
    ["the first connector is switched on in a narrow row", 80, [[], ["wiki"]]],
  ] as const)("opens its menu beside itself when %s", async (_case, width, steps) => {
    rowWidth = width;
    const bar = (on: readonly string[] | undefined): ReactNode => (
      <ComposerBar actions={1}>
        <Connectors on={on} />
      </ComposerBar>
    );
    const { rerender } = render(bar(steps[0]));
    for (const on of steps.slice(1)) rerender(bar(on));
    await openPlus();
    await userEvent.keyboard("{Escape}");
    expect(plus()).toHaveFocus();
  });

  it("opens the connectors beside the plus and returns the focus there", async () => {
    rowWidth = 80;
    render(
      <ComposerBar actions={1}>
        <Connectors on={["wiki"]} />
      </ComposerBar>,
    );
    await userEvent.click(within(await openPlus()).getByRole("button", { name: /Connectors/u }));
    expect(screen.getByRole("region", { name: "Connectors" })).toHaveStyle({ left: "400px" });
    await userEvent.keyboard("{Escape}");
    expect(plus()).toHaveFocus();
  });

  it("opens the context details beside the plus and returns the focus there", async () => {
    rowWidth = 80;
    render(
      <ComposerBar actions={1}>
        <ChatContextMeter
          status={undefined}
          busy={false}
          compacting={false}
          error={false}
          onCompact={vi.fn()}
          onRetry={vi.fn()}
        />
      </ComposerBar>,
    );
    await userEvent.click(within(await openPlus()).getByRole("button", { name: "Conversation context" }));
    expect(screen.getByRole("region", { name: "Conversation context" })).toHaveStyle({ left: "400px" });
    await userEvent.keyboard("{Escape}");
    expect(plus()).toHaveFocus();
  });

  it("removes a chosen skill whose chip no longer fits the row", async () => {
    rowWidth = 80;
    const select = vi.fn(() => Promise.resolve());
    const skill = {
      chatId: "chat-a",
      busy: false,
      failed: false,
      select,
      view: {
        availability: "unavailable",
        selection: { revision: 1, skill: { id: "a", revision: 1, digest: "b" } },
      },
    } as unknown as ChatMarkdownSkill;
    render(
      <ComposerBar actions={1}>
        <MarkdownSkillControl skill={skill} disabled={false} />
      </ComposerBar>,
    );
    const menu = within(await openPlus());
    await userEvent.click(menu.getByRole("button", { name: "Remove skill from this chat" }));
    expect(select).toHaveBeenCalledWith(null);
  });
});
