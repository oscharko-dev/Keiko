import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { axe } from "jest-axe";
import { describe, expect, it, vi } from "vitest";
import type { CodingWorkbenchRuntimeRevertState } from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime-api";

import { translateCodingWorkbench } from "./coding-workbench-i18n";
import { DE_CODING_WORKBENCH_MESSAGES } from "./coding-workbench-i18n.de";
import { EN_CODING_WORKBENCH_MESSAGES } from "./coding-workbench-i18n.en";
import { CodingWorkbenchRevertBar } from "./CodingWorkbenchRevert";

const NEWEST: CodingWorkbenchRuntimeRevertState = {
  staged: false,
  fileCount: 3,
  additions: 12,
  deletions: 4,
};
const STAGED: CodingWorkbenchRuntimeRevertState = { ...NEWEST, staged: true };

function renderBar(
  revert: CodingWorkbenchRuntimeRevertState | null,
  options: { readonly busy?: boolean } = {},
): ReturnType<typeof vi.fn> & { readonly view: ReturnType<typeof render> } {
  const onRevert = vi.fn();
  const view = render(
    <CodingWorkbenchRevertBar revert={revert} busy={options.busy ?? false} onRevert={onRevert} />,
  );
  return Object.assign(onRevert, { view });
}

describe("CodingWorkbenchRevertBar", () => {
  it("renders nothing for a run that offers no undo", () => {
    const { view } = renderBar(null);

    expect(view.container).toBeEmptyDOMElement();
  });

  it("offers Undo with the counts of the newest turn, and nothing is sent before a confirmation", async () => {
    const onRevert = renderBar(NEWEST);

    expect(screen.getByRole("region", { name: "Last turn" })).toBeVisible();
    expect(screen.getByRole("status")).toHaveTextContent(
      "The last turn changed 3 files (+12 / -4).",
    );
    await userEvent.click(screen.getByRole("button", { name: "Undo last turn" }));

    expect(onRevert).not.toHaveBeenCalled();
    expect(screen.getByRole("group", { name: /Undo the last turn\?/u })).toBeVisible();
    expect(screen.queryByRole("button", { name: "Undo last turn" })).toBeNull();
  });

  it("drops an open confirmation when a newer turn takes the place of the one it named", async () => {
    const onRevert = vi.fn();
    const bar = (scope: string): ReturnType<typeof CodingWorkbenchRevertBar> => (
      <CodingWorkbenchRevertBar revert={NEWEST} scope={scope} busy={false} onRevert={onRevert} />
    );
    const { rerender } = render(bar("turn-1"));
    await userEvent.click(screen.getByRole("button", { name: "Undo last turn" }));
    expect(screen.getByRole("group", { name: /Undo the last turn\?/u })).toBeVisible();

    rerender(bar("turn-2"));

    expect(screen.queryByRole("group", { name: /Undo the last turn\?/u })).toBeNull();
    expect(screen.getByRole("button", { name: "Undo last turn" })).toBeVisible();
    expect(onRevert).not.toHaveBeenCalled();
  });

  // Review of #4923: a turn that settled meanwhile took the caret out of the composer.
  it("leaves focus where the person is typing when it drops the confirmation by itself", async () => {
    const view = (scope: string): ReturnType<typeof CodingWorkbenchRevertBar> => (
      <>
        <CodingWorkbenchRevertBar revert={NEWEST} scope={scope} busy={false} onRevert={vi.fn()} />
        <input aria-label="Draft" />
      </>
    );
    const { rerender } = render(view("turn-1"));
    await userEvent.click(screen.getByRole("button", { name: "Undo last turn" }));
    await userEvent.click(screen.getByRole("textbox", { name: "Draft" }));
    rerender(view("turn-2"));
    expect(screen.getByRole("textbox", { name: "Draft" })).toHaveFocus();
  });

  it("returns focus to Undo when the dropped confirmation held it", async () => {
    const bar = (scope: string): ReturnType<typeof CodingWorkbenchRevertBar> => (
      <CodingWorkbenchRevertBar revert={NEWEST} scope={scope} busy={false} onRevert={vi.fn()} />
    );
    const { rerender } = render(bar("turn-1"));
    await userEvent.click(screen.getByRole("button", { name: "Undo last turn" }));
    rerender(bar("turn-2"));
    expect(screen.getByRole("button", { name: "Undo last turn" })).toHaveFocus();
  });

  it("keeps focus on Undo through a refresh, and asks nothing meanwhile", async () => {
    const onRevert = vi.fn();
    const bar = (busy: boolean): ReturnType<typeof CodingWorkbenchRevertBar> => (
      <CodingWorkbenchRevertBar revert={NEWEST} busy={busy} applying={false} onRevert={onRevert} />
    );
    const { rerender } = render(bar(false));
    const trigger = screen.getByRole("button", { name: "Undo last turn" });
    trigger.focus();
    rerender(bar(true));
    expect(trigger).toHaveFocus();
    await userEvent.click(trigger);
    expect(screen.queryByRole("group", { name: /Undo the last turn\?/u })).toBeNull();
    expect(onRevert).not.toHaveBeenCalled();
  });

  it("offers Undo for a turn that only changed the Git index, and says no file content changed", () => {
    renderBar({ ...NEWEST, fileCount: 0, additions: 0, deletions: 0, indexPathCount: 2 });

    expect(screen.getByRole("button", { name: "Undo last turn" })).toBeVisible();
    expect(screen.getByRole("status")).toHaveTextContent(
      "The last turn changed what is staged for 2 files; no file content changed.",
    );
  });

  it("keeps a staged undo of an index-only turn on screen without counting zero files", () => {
    renderBar({ staged: true, fileCount: 0, additions: 0, deletions: 0, index: "restored" });

    expect(screen.getByRole("status")).toHaveTextContent("no file content changed");
    expect(screen.getByRole("status")).not.toHaveTextContent("0 files");
  });

  it("says how many staged paths a partial index-only undo took back, and that the rest stay", () => {
    const { unmount } = render(
      <CodingWorkbenchRevertBar
        revert={{
          staged: true,
          fileCount: 0,
          additions: 0,
          deletions: 0,
          index: "partial",
          indexPathCount: 64,
        }}
        busy={false}
        onRevert={vi.fn()}
      />,
    );
    const status = screen.getByRole("status");
    expect(status).toHaveTextContent("undone for 64 files");
    expect(status).toHaveTextContent("Some staged changes were left in place");
    expect(status).not.toHaveTextContent("back to the earlier state and no file content changed");
    unmount();
    render(
      <CodingWorkbenchRevertBar
        revert={{ staged: true, fileCount: 0, additions: 0, deletions: 0, index: "unavailable" }}
        busy={false}
        onRevert={vi.fn()}
      />,
    );
    expect(screen.getByRole("status")).toHaveTextContent("no staged change was taken back");
    expect(screen.getByRole("status")).toHaveTextContent("files may still be staged");
  });

  it.each([
    ["changed-after-turn", "because the Git index changed after the turn"],
    ["head-moved", "because the turn committed"],
  ] as const)(
    "says an index-only undo took nothing back when the outcome is %s",
    (index, reason) => {
      renderBar({ staged: true, fileCount: 0, additions: 0, deletions: 0, index });

      const status = screen.getByRole("status");
      expect(status).toHaveTextContent("no staged change was taken back");
      expect(status).toHaveTextContent(reason);
      expect(status).not.toHaveTextContent("0 files");
    },
  );

  it("names a single file in the singular", () => {
    renderBar({ ...NEWEST, fileCount: 1 });

    expect(screen.getByRole("status")).toHaveTextContent(
      "The last turn changed 1 file (+12 / -4).",
    );
  });

  it("puts focus on Cancel, so a stray Enter never rewrites the workspace", async () => {
    const onRevert = renderBar(NEWEST);
    await userEvent.click(screen.getByRole("button", { name: "Undo last turn" }));

    const cancel = screen.getByRole("button", { name: "Cancel" });
    expect(cancel).toHaveFocus();
    await userEvent.keyboard("{Enter}");

    expect(onRevert).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Undo last turn" })).toHaveFocus();
  });

  it("cancels with Escape from any control of the confirmation and returns focus to Undo", async () => {
    const onRevert = renderBar(NEWEST);
    await userEvent.click(screen.getByRole("button", { name: "Undo last turn" }));
    await userEvent.tab();
    expect(screen.getByRole("button", { name: "Confirm undo" })).toHaveFocus();

    await userEvent.keyboard("{Escape}");

    expect(onRevert).not.toHaveBeenCalled();
    expect(screen.queryByRole("group")).toBeNull();
    expect(screen.getByRole("button", { name: "Undo last turn" })).toHaveFocus();
  });

  it("sends exactly one undo once it is confirmed from the keyboard", async () => {
    const onRevert = renderBar(NEWEST);
    await userEvent.click(screen.getByRole("button", { name: "Undo last turn" }));
    await userEvent.tab();
    expect(screen.getByRole("button", { name: "Confirm undo" })).toHaveFocus();

    await userEvent.keyboard("{Enter}");

    expect(onRevert).toHaveBeenCalledExactlyOnceWith("undo");
    expect(screen.queryByRole("group")).toBeNull();
  });

  it("retires the confirmation when a newer revision still offers undo", async () => {
    const onRevert = vi.fn();
    const { rerender } = render(
      <CodingWorkbenchRevertBar revert={NEWEST} scope="run:5" busy={false} onRevert={onRevert} />,
    );
    await userEvent.click(screen.getByRole("button", { name: "Undo last turn" }));
    expect(screen.getByRole("button", { name: "Confirm undo" })).toBeVisible();
    rerender(<CodingWorkbenchRevertBar revert={null} busy={false} onRevert={onRevert} />);
    expect(screen.queryByRole("button", { name: "Confirm undo" })).toBeNull();
    rerender(
      <CodingWorkbenchRevertBar revert={NEWEST} scope="run:6" busy={false} onRevert={onRevert} />,
    );
    expect(screen.queryByRole("button", { name: "Confirm undo" })).toBeNull();
    expect(screen.getByRole("button", { name: "Undo last turn" })).toHaveFocus();
    expect(onRevert).not.toHaveBeenCalled();
  });

  it("offers Restore, not Undo, while an undo is staged, and warns about the blocked new task", async () => {
    const onRevert = renderBar(STAGED);

    expect(screen.getByRole("status")).toHaveTextContent(
      "The last turn is undone: 3 files are back to their earlier content.",
    );
    expect(screen.getByRole("status")).toHaveTextContent("No new task starts in this run");
    expect(screen.queryByRole("button", { name: "Undo last turn" })).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Restore changes" }));
    expect(screen.getByRole("group", { name: /Restore the undone changes\?/u })).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Confirm restore" }));

    expect(onRevert).toHaveBeenCalledExactlyOnceWith("restore");
  });

  it("says what the undo did to the staged changes, and never claims more than it did", () => {
    const { unmount } = render(
      <CodingWorkbenchRevertBar
        revert={{ ...STAGED, index: "restored" }}
        busy={false}
        onRevert={vi.fn()}
      />,
    );
    expect(screen.getByRole("status")).toHaveTextContent("are unstaged again");
    unmount();
    render(
      <CodingWorkbenchRevertBar
        revert={{ ...STAGED, index: "changed-after-turn" }}
        busy={false}
        onRevert={vi.fn()}
      />,
    );
    expect(screen.getByRole("status")).toHaveTextContent("files may still be staged");
  });

  it("explains that a file edited since the undo is never overwritten", async () => {
    renderBar(STAGED);
    await userEvent.click(screen.getByRole("button", { name: "Restore changes" }));

    expect(screen.getByRole("group")).toHaveTextContent(
      "If you edited one of these files since the undo, nothing is overwritten",
    );
  });

  it("renders no region when the newest turn changed no file and nothing is staged", () => {
    renderBar({ ...NEWEST, fileCount: 0, additions: 0, deletions: 0 });

    expect(screen.queryByRole("region", { name: "Last turn" })).toBeNull();
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("keeps the bar while a mutation is in flight, even without changed files", () => {
    renderBar({ ...NEWEST, fileCount: 0 }, { busy: true });

    expect(screen.getByRole("status")).toHaveTextContent("Applying…");
  });

  it("#4586: another mutation in flight waits the Undo but keeps the turn's summary", () => {
    render(<CodingWorkbenchRevertBar revert={NEWEST} busy applying={false} onRevert={vi.fn()} />);

    expect(screen.getByRole("status")).not.toHaveTextContent("Applying…");
    expect(screen.getByRole("button", { name: "Undo last turn" })).toHaveAttribute(
      "aria-disabled",
      "true",
    );
  });

  it("#4586: another mutation in flight shows no bar for a turn without changed files", () => {
    render(
      <CodingWorkbenchRevertBar
        revert={{ ...NEWEST, fileCount: 0, additions: 0, deletions: 0 }}
        busy
        applying={false}
        onRevert={vi.fn()}
      />,
    );

    expect(screen.queryByRole("region", { name: "Last turn" })).toBeNull();
  });

  it("offers an enabled Undo whenever the newest turn changed a file", () => {
    renderBar({ ...NEWEST, fileCount: 1 });

    expect(screen.getByRole("button", { name: "Undo last turn" })).toBeEnabled();
  });

  it("still offers Restore for a staged undo without file counts", () => {
    renderBar({ ...STAGED, fileCount: 0 });

    expect(screen.getByRole("button", { name: "Restore changes" })).toBeEnabled();
  });

  it("waits while a runtime mutation is in flight", async () => {
    const onRevert = renderBar(NEWEST, { busy: true });

    expect(screen.getByRole("status")).toHaveTextContent("Applying…");
    expect(screen.getByRole("button", { name: "Undo last turn" })).toHaveAttribute(
      "aria-disabled",
      "true",
    );
    await userEvent.click(screen.getByRole("button", { name: "Undo last turn" }));
    expect(onRevert).not.toHaveBeenCalled();
  });

  it("disables the confirmation while a mutation is in flight", async () => {
    const onRevert = vi.fn();
    const view = render(
      <CodingWorkbenchRevertBar revert={NEWEST} busy={false} onRevert={onRevert} />,
    );
    await userEvent.click(screen.getByRole("button", { name: "Undo last turn" }));

    view.rerender(<CodingWorkbenchRevertBar revert={NEWEST} busy onRevert={onRevert} />);

    expect(screen.getByRole("button", { name: "Confirm undo" })).toBeDisabled();
  });

  it("drops a confirmation the server's answer has made obsolete instead of confirming another action", async () => {
    const onRevert = vi.fn();
    const view = render(
      <CodingWorkbenchRevertBar revert={NEWEST} busy={false} onRevert={onRevert} />,
    );
    await userEvent.click(screen.getByRole("button", { name: "Undo last turn" }));

    view.rerender(<CodingWorkbenchRevertBar revert={STAGED} busy={false} onRevert={onRevert} />);

    expect(screen.queryByRole("group")).toBeNull();
    expect(screen.getByRole("button", { name: "Restore changes" })).toBeVisible();
    expect(onRevert).not.toHaveBeenCalled();
  });

  it("keeps Escape inside the confirmation, so it cannot close an enclosing surface", async () => {
    const outer = vi.fn();
    render(
      // eslint-disable-next-line jsx-a11y/no-static-element-interactions -- the wrapper only observes whether Escape escaped.
      <div onKeyDown={outer}>
        <CodingWorkbenchRevertBar revert={NEWEST} busy={false} onRevert={vi.fn()} />
      </div>,
    );
    await userEvent.click(screen.getByRole("button", { name: "Undo last turn" }));
    outer.mockClear();

    fireEvent.keyDown(screen.getByRole("button", { name: "Cancel" }), { key: "Escape" });

    expect(outer).not.toHaveBeenCalled();
  });

  it.each([
    ["an undo that can be made", NEWEST],
    ["a staged undo", STAGED],
  ])("has no accessibility violations for %s", async (_name, revert) => {
    const { view } = renderBar(revert);
    expect(await axe(view.container)).toHaveNoViolations();
  });

  it("has no accessibility violations while a confirmation is open", async () => {
    const { view } = renderBar(NEWEST);
    await userEvent.click(screen.getByRole("button", { name: "Undo last turn" }));

    expect(await axe(view.container)).toHaveNoViolations();
  });
});

describe("revert strings", () => {
  const KEYS = Object.keys(EN_CODING_WORKBENCH_MESSAGES).filter((key) =>
    key.startsWith("codingWorkbench.revert."),
  ) as (keyof typeof EN_CODING_WORKBENCH_MESSAGES)[];

  it("are defined in German beside English, with the same placeholders", () => {
    expect(KEYS.length).toBeGreaterThan(10);
    for (const key of KEYS) {
      const english = EN_CODING_WORKBENCH_MESSAGES[key];
      const german = DE_CODING_WORKBENCH_MESSAGES[key];
      expect(german, key).not.toBe(english);
      expect(german.match(/\{\w+\}/gu)?.toSorted(), key).toEqual(
        english.match(/\{\w+\}/gu)?.toSorted(),
      );
    }
  });

  it("render the counts into the German sentence, singular and plural", () => {
    expect(
      translateCodingWorkbench("de", "codingWorkbench.revert.summary", {
        count: 3,
        additions: 12,
        deletions: 4,
      }),
    ).toBe("Der letzte Durchgang hat 3 Dateien geändert (+12 / -4).");
    expect(
      translateCodingWorkbench("de", "codingWorkbench.revert.summary.one", {
        count: 1,
        additions: 1,
        deletions: 0,
      }),
    ).toBe("Der letzte Durchgang hat 1 Datei geändert (+1 / -0).");
  });
});

describe("CodingWorkbenchRevertBar unsettled undo", () => {
  const UNSETTLED: CodingWorkbenchRuntimeRevertState = {
    staged: false,
    fileCount: 0,
    additions: 0,
    deletions: 0,
    unsettled: true,
  };

  it("names why messages are held and both ways out, and offers no undo or restore", () => {
    renderBar(UNSETTLED);

    expect(screen.getByRole("alert")).toHaveTextContent(
      EN_CODING_WORKBENCH_MESSAGES["codingWorkbench.revert.unsettled"],
    );
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("says it in German", () => {
    expect(DE_CODING_WORKBENCH_MESSAGES["codingWorkbench.revert.unsettled"]).toContain(
      "Rückgängig ist ungeklärt",
    );
  });

  it("is gone once the server reports the revert settled", () => {
    const { view } = renderBar(UNSETTLED);
    view.rerender(<CodingWorkbenchRevertBar revert={null} busy={false} onRevert={vi.fn()} />);

    expect(screen.queryByRole("alert")).toBeNull();
  });
});

describe("CodingWorkbenchRevertBar incomplete index record and flagged entries", () => {
  it("keeps Undo offered, claiming no path, when the index record is incomplete", () => {
    renderBar({
      staged: false,
      fileCount: 0,
      additions: 0,
      deletions: 0,
      indexIncomplete: true,
    });

    expect(screen.getByRole("button", { name: "Undo last turn" })).toBeVisible();
    expect(screen.getByRole("status")).toHaveTextContent("could not record every path");
  });

  it("says a flagged index entry was left alone", () => {
    renderBar({ ...STAGED, fileCount: 0, index: "index-flags-changed" });

    expect(screen.getByRole("status")).toHaveTextContent("skip-worktree");
    expect(
      DE_CODING_WORKBENCH_MESSAGES["codingWorkbench.revert.index.index-flags-changed"],
    ).toContain("skip-worktree");
  });
});

describe("CodingWorkbenchRevertBar refused send while unsettled", () => {
  const UNSETTLED: CodingWorkbenchRuntimeRevertState = {
    staged: false,
    fileCount: 0,
    additions: 0,
    deletions: 0,
    unsettled: true,
  };

  it("says sending is blocked when the send was refused as an invalid intent", () => {
    render(
      <CodingWorkbenchRevertBar revert={UNSETTLED} busy={false} sendRefused onRevert={vi.fn()} />,
    );

    expect(screen.getByRole("alert")).toHaveTextContent(
      EN_CODING_WORKBENCH_MESSAGES["codingWorkbench.revert.unsettled.sendRefused"],
    );
    expect(DE_CODING_WORKBENCH_MESSAGES["codingWorkbench.revert.unsettled.sendRefused"]).toContain(
      "Senden ist gesperrt",
    );
  });

  it("keeps the plain notice for any other state, and shows nothing when nothing is unsettled", () => {
    const { view } = renderBar(UNSETTLED);

    expect(screen.getByRole("alert")).not.toHaveTextContent("Sending is blocked");
    view.rerender(
      <CodingWorkbenchRevertBar revert={NEWEST} busy={false} sendRefused onRevert={vi.fn()} />,
    );
    expect(screen.queryByText(/Sending is blocked/u)).toBeNull();
  });
});

describe("CodingWorkbenchRevertBar where the sandbox offers no Undo", () => {
  const WITHHELD: CodingWorkbenchRuntimeRevertState = {
    staged: false,
    fileCount: 0,
    additions: 0,
    deletions: 0,
    unavailable: "windows-sandbox",
  };

  it("says so calmly, politely announced, with no action and no accessibility violation", async () => {
    const { view } = renderBar(WITHHELD);

    expect(screen.getByRole("status")).toHaveTextContent("Undo isn't available in the sandbox.");
    expect(screen.getByRole("region")).toHaveAttribute("data-tone", "info");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByRole("button")).toBeNull();
    expect(await axe(view.container)).toHaveNoViolations();
  });

  it("says it in German with one sentence", () => {
    expect(DE_CODING_WORKBENCH_MESSAGES["codingWorkbench.revert.unavailable.sandbox"]).toBe(
      "In der Sandbox gibt es kein Rückgängig.",
    );
  });

  it("says nothing for a state without the reason", () => {
    const { view } = renderBar({ staged: false, fileCount: 0, additions: 0, deletions: 0 });

    expect(view.container).toBeEmptyDOMElement();
  });
});
