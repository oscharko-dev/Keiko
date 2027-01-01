import { fireEvent, render, screen } from "@testing-library/react";
import type { ReactElement } from "react";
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
  options: { readonly busy?: boolean; readonly settled?: boolean } = {},
): ReturnType<typeof vi.fn> & { readonly view: ReturnType<typeof render> } {
  const onRevert = vi.fn();
  const view = render(
    <CodingWorkbenchRevertBar
      revert={revert}
      busy={options.busy ?? false}
      settled={options.settled ?? false}
      onRevert={onRevert}
    />,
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

    expect(screen.getByRole("region", { name: "Last request" })).toBeVisible();
    expect(screen.getByRole("status")).toHaveTextContent(
      "Your last request changed 3 files (+12 / -4).",
    );
    await userEvent.click(screen.getByRole("button", { name: "Undo last request" }));

    expect(onRevert).not.toHaveBeenCalled();
    expect(
      screen.getByRole("group", { name: /3 files return to the state before your last request/u }),
    ).toBeVisible();
    expect(screen.queryByRole("button", { name: "Undo last request" })).toBeNull();
  });

  it("drops an open confirmation when a newer turn takes the place of the one it named", async () => {
    const onRevert = vi.fn();
    const bar = (scope: string): ReturnType<typeof CodingWorkbenchRevertBar> => (
      <CodingWorkbenchRevertBar revert={NEWEST} scope={scope} busy={false} onRevert={onRevert} />
    );
    const { rerender } = render(bar("turn-1"));
    await userEvent.click(screen.getByRole("button", { name: "Undo last request" }));
    expect(
      screen.getByRole("group", { name: /3 files return to the state before your last request/u }),
    ).toBeVisible();

    rerender(bar("turn-2"));

    expect(
      screen.queryByRole("group", {
        name: /3 files return to the state before your last request/u,
      }),
    ).toBeNull();
    expect(screen.getByRole("button", { name: "Undo last request" })).toBeVisible();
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
    await userEvent.click(screen.getByRole("button", { name: "Undo last request" }));
    await userEvent.click(screen.getByRole("textbox", { name: "Draft" }));
    rerender(view("turn-2"));
    expect(screen.getByRole("textbox", { name: "Draft" })).toHaveFocus();
  });

  it("returns focus to Undo when the dropped confirmation held it", async () => {
    const bar = (scope: string): ReturnType<typeof CodingWorkbenchRevertBar> => (
      <CodingWorkbenchRevertBar revert={NEWEST} scope={scope} busy={false} onRevert={vi.fn()} />
    );
    const { rerender } = render(bar("turn-1"));
    await userEvent.click(screen.getByRole("button", { name: "Undo last request" }));
    rerender(bar("turn-2"));
    expect(screen.getByRole("button", { name: "Undo last request" })).toHaveFocus();
  });

  it("keeps focus on Undo through a refresh, and asks nothing meanwhile", async () => {
    const onRevert = vi.fn();
    const bar = (busy: boolean): ReturnType<typeof CodingWorkbenchRevertBar> => (
      <CodingWorkbenchRevertBar revert={NEWEST} busy={busy} applying={false} onRevert={onRevert} />
    );
    const { rerender } = render(bar(false));
    const trigger = screen.getByRole("button", { name: "Undo last request" });
    trigger.focus();
    rerender(bar(true));
    expect(trigger).toHaveFocus();
    await userEvent.click(trigger);
    expect(
      screen.queryByRole("group", {
        name: /3 files return to the state before your last request/u,
      }),
    ).toBeNull();
    expect(onRevert).not.toHaveBeenCalled();
  });

  it("offers Undo for a turn that only changed the Git index, and says no file content changed", () => {
    renderBar({ ...NEWEST, fileCount: 0, additions: 0, deletions: 0, indexPathCount: 2 });

    expect(screen.getByRole("button", { name: "Undo last request" })).toBeVisible();
    expect(screen.getByRole("status")).toHaveTextContent(
      "Your last request changed what is staged for 2 files; no file content changed.",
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
    expect(status).toHaveTextContent("back to the earlier state for 64 files");
    expect(status).toHaveTextContent("Some staged changes were left in place");
    expect(status).not.toHaveTextContent("no file content changed");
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
    ["changed-after-turn", "because the staging changed after the request"],
    ["head-moved", "because a commit was made since"],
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
      "Your last request changed 1 file (+12 / -4).",
    );
  });

  it("puts focus on Cancel, so a stray Enter never rewrites the workspace", async () => {
    const onRevert = renderBar(NEWEST);
    await userEvent.click(screen.getByRole("button", { name: "Undo last request" }));

    const cancel = screen.getByRole("button", { name: "Cancel" });
    expect(cancel).toHaveFocus();
    await userEvent.keyboard("{Enter}");

    expect(onRevert).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Undo last request" })).toHaveFocus();
  });

  it("cancels with Escape from any control of the confirmation and returns focus to Undo", async () => {
    const onRevert = renderBar(NEWEST);
    await userEvent.click(screen.getByRole("button", { name: "Undo last request" }));
    await userEvent.tab();
    expect(screen.getByRole("button", { name: "Undo now" })).toHaveFocus();

    await userEvent.keyboard("{Escape}");

    expect(onRevert).not.toHaveBeenCalled();
    expect(screen.queryByRole("group")).toBeNull();
    expect(screen.getByRole("button", { name: "Undo last request" })).toHaveFocus();
  });

  it("sends exactly one undo once it is confirmed from the keyboard", async () => {
    const onRevert = renderBar(NEWEST);
    await userEvent.click(screen.getByRole("button", { name: "Undo last request" }));
    await userEvent.tab();
    expect(screen.getByRole("button", { name: "Undo now" })).toHaveFocus();

    await userEvent.keyboard("{Enter}");

    expect(onRevert).toHaveBeenCalledExactlyOnceWith("undo");
    expect(screen.queryByRole("group")).toBeNull();
  });

  // FU-1224-09.12: Undo leaves uncertain files alone until explicitly picked.
  describe("with files that may hold somebody else's changes", () => {
    const paths = ["send.ts", "src/b.ts", "src/c.ts", "src/d.ts", "src/e.ts", "src/f.ts"] as const;
    const MIXED = { ...NEWEST, fileCount: 9, unattributed: { count: 8, paths } };

    async function askFor(
      revert: CodingWorkbenchRuntimeRevertState,
      settled = true,
    ): Promise<HTMLElement> {
      render(
        <CodingWorkbenchRevertBar
          revert={revert}
          settled={settled}
          busy={false}
          onRevert={vi.fn()}
        />,
      );
      await userEvent.click(screen.getByRole("button", { name: "Undo last request" }));
      return screen.getByRole("group");
    }

    it("names them in the question, to the ear as well, with Cancel still focused", async () => {
      const group = await askFor(MIXED);

      expect(group).toHaveAccessibleName(
        /^Undo changes made by Keiko.*These files may also contain your changes/u,
      );
      expect(group).toHaveAccessibleDescription(/send\.ts/u);
      expect(screen.getByRole("button", { name: "Cancel" })).toHaveFocus();
      expect(await axe(group)).toHaveNoViolations();
    });

    it("avoids a no-op when every file needs a choice", async () => {
      await askFor({ ...MIXED, fileCount: 8, indexPathCount: 1 });
      const confirm = screen.getByRole("button", { name: "Undo now" });
      expect(confirm).toBeDisabled();
      await userEvent.click(screen.getByRole("checkbox", { name: paths[0] }));
      expect(confirm).toBeEnabled();
    });

    it("starts unchecked and sends only the paths still selected at confirmation", async () => {
      const undo = renderBar(MIXED);
      await userEvent.click(screen.getByRole("button", { name: "Undo last request" }));
      const boxes = screen.getAllByRole("checkbox");
      for (const box of boxes) expect(box).not.toBeChecked();
      await userEvent.click(screen.getByRole("checkbox", { name: "src/b.ts" }));
      await userEvent.click(screen.getByRole("checkbox", { name: "send.ts" }));
      await userEvent.click(screen.getByRole("checkbox", { name: "send.ts" }));
      await userEvent.click(screen.getByRole("button", { name: "Undo now" }));
      expect(undo).toHaveBeenCalledWith("undo", ["src/b.ts"]);
    });

    it("reaches every one by keyboard, and counts those it cannot name", async () => {
      const group = await askFor(MIXED);
      expect(group).not.toHaveTextContent("f.ts");

      await userEvent.tab({ shift: true });
      expect(screen.getByRole("button", { name: "Show 1 more" })).toHaveFocus();
      await userEvent.keyboard("{Enter}");

      expect(group).toHaveTextContent("f.ts");
      expect(group).toHaveTextContent("Not listed here: 2.");
    });

    it("says that there are some even when none can be named", async () => {
      const group = await askFor({ ...NEWEST, unattributed: { count: 1, paths: [] } });
      expect(group).toHaveAccessibleDescription(/^Not listed here: 1\./u);
    });

    it.each([true, false])("promises no Restore (settled: %s)", async (settled) => {
      const group = await askFor(MIXED, settled);
      expect(group).not.toHaveTextContent("You can restore the changes");
      expect(group).toHaveTextContent("you may not be able to restore anything afterwards");
      expect(group.textContent.includes("it stops first")).toBe(!settled);
    });

    it("says it in German", () => {
      expect(DE_CODING_WORKBENCH_MESSAGES["codingWorkbench.revert.undo.unattributed"]).toContain(
        "Wähle jede Datei aus",
      );
    });

    it("asks as before when Keiko's own edits explain every file", async () => {
      const group = await askFor(NEWEST);
      expect(group).toHaveTextContent("You can restore the changes until your next request");
      expect(group).toHaveTextContent(
        "Once you close Keiko, you can no longer undo or restore these changes here. This also applies if you restore a backup of .keiko.",
      );
      expect(group).not.toHaveTextContent("Look at these files first");
      expect(group).not.toHaveAttribute("aria-describedby");
    });
  });

  it("retires the confirmation when a newer revision still offers undo", async () => {
    const onRevert = vi.fn();
    const { rerender } = render(
      <CodingWorkbenchRevertBar revert={NEWEST} scope="run:5" busy={false} onRevert={onRevert} />,
    );
    await userEvent.click(screen.getByRole("button", { name: "Undo last request" }));
    expect(screen.getByRole("button", { name: "Undo now" })).toBeVisible();
    rerender(<CodingWorkbenchRevertBar revert={null} busy={false} onRevert={onRevert} />);
    expect(screen.queryByRole("button", { name: "Undo now" })).toBeNull();
    rerender(
      <CodingWorkbenchRevertBar revert={NEWEST} scope="run:6" busy={false} onRevert={onRevert} />,
    );
    expect(screen.queryByRole("button", { name: "Undo now" })).toBeNull();
    expect(screen.getByRole("button", { name: "Undo last request" })).toHaveFocus();
    expect(onRevert).not.toHaveBeenCalled();
  });

  it("offers Restore, not Undo, while an undo is staged, and warns about the blocked new task", async () => {
    const onRevert = renderBar(STAGED);

    expect(screen.getByRole("status")).toHaveTextContent(
      "3 files are back to the state before your last request.",
    );
    expect(screen.getByRole("status")).toHaveTextContent(
      "Until then no new task starts in this run",
    );
    expect(screen.queryByRole("button", { name: "Undo last request" })).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Restore changes" }));
    expect(
      screen.getByRole("group", { name: /The files get back the content Keiko wrote/u }),
    ).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Restore now" }));

    expect(onRevert).toHaveBeenCalledExactlyOnceWith("restore");
  });

  it.each([false, true])("shows a staged undo without a Restore action (settled %s)", (settled) => {
    const revert = { ...STAGED, restoreUnavailable: true } as const;
    renderBar(revert, { settled });
    expect(screen.getByRole("status")).toHaveTextContent(
      "Undo is staged. Keiko could not verify the file state needed to restore the changes.",
    );
    expect(screen.queryByRole("button", { name: "Restore changes" })).toBeNull();
    expect(screen.getByRole("status").textContent?.includes("Stop the run to keep the undo.")).toBe(
      !settled,
    );
  });

  it("says what the undo did to the staged changes, and never claims more than it did", () => {
    const { unmount } = render(
      <CodingWorkbenchRevertBar
        revert={{ ...STAGED, index: "restored" }}
        busy={false}
        onRevert={vi.fn()}
      />,
    );
    expect(screen.getByRole("status")).toHaveTextContent("is unstaged again");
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
      "If you edited one of them since the undo, nothing is overwritten",
    );
  });

  it("renders no region when the newest turn changed no file and nothing is staged", () => {
    renderBar({ ...NEWEST, fileCount: 0, additions: 0, deletions: 0 });

    expect(screen.queryByRole("region", { name: "Last request" })).toBeNull();
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("keeps the bar while a mutation is in flight, even without changed files", () => {
    renderBar({ ...NEWEST, fileCount: 0 }, { busy: true });

    expect(screen.getByRole("status")).toHaveTextContent("Applying…");
  });

  it("#4586: another mutation in flight waits the Undo but keeps the turn's summary", () => {
    render(<CodingWorkbenchRevertBar revert={NEWEST} busy applying={false} onRevert={vi.fn()} />);

    expect(screen.getByRole("status")).not.toHaveTextContent("Applying…");
    expect(screen.getByRole("button", { name: "Undo last request" })).toHaveAttribute(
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

    expect(screen.queryByRole("region", { name: "Last request" })).toBeNull();
  });

  it("offers an enabled Undo whenever the newest turn changed a file", () => {
    renderBar({ ...NEWEST, fileCount: 1 });

    expect(screen.getByRole("button", { name: "Undo last request" })).toBeEnabled();
  });

  it("still offers Restore for a staged undo without file counts", () => {
    renderBar({ ...STAGED, fileCount: 0 });

    expect(screen.getByRole("button", { name: "Restore changes" })).toBeEnabled();
  });

  it("waits while a runtime mutation is in flight", async () => {
    const onRevert = renderBar(NEWEST, { busy: true });

    expect(screen.getByRole("status")).toHaveTextContent("Applying…");
    expect(screen.getByRole("button", { name: "Undo last request" })).toHaveAttribute(
      "aria-disabled",
      "true",
    );
    await userEvent.click(screen.getByRole("button", { name: "Undo last request" }));
    expect(onRevert).not.toHaveBeenCalled();
  });

  it("disables the confirmation while a mutation is in flight", async () => {
    const onRevert = vi.fn();
    const view = render(
      <CodingWorkbenchRevertBar revert={NEWEST} busy={false} onRevert={onRevert} />,
    );
    await userEvent.click(screen.getByRole("button", { name: "Undo last request" }));

    view.rerender(<CodingWorkbenchRevertBar revert={NEWEST} busy onRevert={onRevert} />);

    expect(screen.getByRole("button", { name: "Undo now" })).toBeDisabled();
  });

  it("drops a confirmation the server's answer has made obsolete instead of confirming another action", async () => {
    const onRevert = vi.fn();
    const view = render(
      <CodingWorkbenchRevertBar revert={NEWEST} busy={false} onRevert={onRevert} />,
    );
    await userEvent.click(screen.getByRole("button", { name: "Undo last request" }));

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
    await userEvent.click(screen.getByRole("button", { name: "Undo last request" }));
    outer.mockClear();

    fireEvent.keyDown(screen.getByRole("button", { name: "Cancel" }), { key: "Escape" });

    expect(outer).not.toHaveBeenCalled();
  });

  it("says for a settled run how long the undo can be taken back, and stops nothing", async () => {
    const bar = (revert: CodingWorkbenchRuntimeRevertState): ReactElement => (
      <CodingWorkbenchRevertBar revert={revert} settled busy={false} onRevert={vi.fn()} />
    );
    const { rerender } = render(bar(NEWEST));
    await userEvent.click(screen.getByRole("button", { name: "Undo last request" }));
    expect(screen.getByRole("group")).toHaveAccessibleName(
      "3 files return to the state before your last request. You can restore the changes until your next request, for at most 30 minutes after the run. Once you close Keiko, you can no longer undo or restore these changes here. This also applies if you restore a backup of .keiko.",
    );
    rerender(bar(STAGED));
    expect(screen.getByRole("status")).toHaveTextContent("until your next request");
    expect(screen.getByRole("status")).not.toHaveTextContent("stop the run");
  });

  it.each([
    [1, "1 file returns to the state before your last request."],
    [0, "What your last request staged returns to the earlier state."],
  ])("asks about %s changed files in fitting words", async (fileCount, lead) => {
    renderBar({ ...NEWEST, fileCount, indexPathCount: 2 });
    await userEvent.click(screen.getByRole("button", { name: "Undo last request" }));
    expect(screen.getByRole("group")).toHaveTextContent(lead);
    expect(screen.getByRole("group")).toHaveTextContent(
      "If Keiko is still working, it stops first",
    );
  });

  describe("inside the result card, which already names the files", () => {
    const inCard = (revert: CodingWorkbenchRuntimeRevertState, busy = false): ReactElement => (
      <CodingWorkbenchRevertBar revert={revert} settled inCard busy={busy} onRevert={vi.fn()} />
    );

    it("is a quiet button that repeats nothing", () => {
      render(inCard(NEWEST));
      expect(screen.getByRole("status")).toBeEmptyDOMElement();
      const undo = screen.getByRole("button", { name: "Undo last request" });
      expect(undo).toHaveTextContent(/^Undo$/u);
      expect(screen.getByRole("region")).toHaveAttribute("data-wide", "false");
    });

    it.each([
      ["an undo in place", STAGED, false, "back to the state before your last request"],
      [
        "a change of the staging alone",
        { ...NEWEST, fileCount: 0, indexPathCount: 1 },
        false,
        "1 file",
      ],
      ["an undo at work", NEWEST, true, "Applying…"],
    ] as const)("still says %s", (_name, revert, busy, text) => {
      render(inCard(revert, busy));
      expect(screen.getByRole("status")).toHaveTextContent(text);
      expect(screen.getByRole("region")).toHaveAttribute("data-wide", "true");
    });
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
    await userEvent.click(screen.getByRole("button", { name: "Undo last request" }));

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
    ).toBe("Deine letzte Anfrage hat 3 Dateien geändert (+12 / -4).");
    expect(
      translateCodingWorkbench("de", "codingWorkbench.revert.summary.one", {
        count: 1,
        additions: 1,
        deletions: 0,
      }),
    ).toBe("Deine letzte Anfrage hat 1 Datei geändert (+1 / -0).");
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
      "Das Rückgängigmachen ist nicht abgeschlossen",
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

    expect(screen.getByRole("button", { name: "Undo last request" })).toBeVisible();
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

describe("CodingWorkbenchRevertBar where the system has no Undo", () => {
  it("says so in one calm line, politely announced, with nothing to press", async () => {
    const view = render(
      <CodingWorkbenchRevertBar
        revert={null}
        unavailable="windows"
        busy={false}
        onRevert={vi.fn()}
      />,
    );

    expect(screen.getByRole("status")).toHaveTextContent("Undo isn't available on Windows.");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByRole("button")).toBeNull();
    expect(await axe(view.container)).toHaveNoViolations();
  });

  it("names a damaged record and only offers dismissal", async () => {
    const onRevert = renderBar(
      {
        staged: false,
        fileCount: 0,
        additions: 0,
        deletions: 0,
        unavailable: "undo-record-damaged",
      },
      { settled: true },
    );
    expect(screen.getByRole("status")).toHaveTextContent("Check your files before continuing");
    await userEvent.click(screen.getByRole("button"));
    expect(onRevert).toHaveBeenCalledExactlyOnceWith("dismiss");
  });

  it("explains that a restart of Keiko ended Undo", async () => {
    const view = render(
      <CodingWorkbenchRevertBar
        revert={null}
        unavailable="keiko-restarted"
        busy={false}
        onRevert={vi.fn()}
      />,
    );

    const notice = screen.getByRole("status");
    expect(notice).toHaveTextContent("You can’t undo the last request because Keiko restarted.");
    expect(screen.queryByRole("button")).toBeNull();
    expect(await axe(view.container)).toHaveNoViolations();
    expect(DE_CODING_WORKBENCH_MESSAGES["codingWorkbench.revert.unavailable.keiko-restarted"]).toBe(
      "Nach dem Neustart von Keiko kannst du die letzte Anfrage nicht mehr rückgängig machen.",
    );
  });

  it("explains an unrecorded turn without offering a destructive action", async () => {
    const { view } = renderBar({
      staged: false,
      fileCount: 0,
      additions: 0,
      deletions: 0,
      unavailable: "state-path-too-long",
    });

    const notice = screen.getByRole("status");
    expect(notice).toHaveTextContent("You can’t undo these changes");
    expect(notice).toHaveTextContent(
      "The path of Keiko’s data folder is too long to save the previous file versions.",
    );
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByRole("button")).toBeNull();
    expect(await axe(view.container)).toHaveNoViolations();
  });

  it("addresses the person directly in the German notice", () => {
    expect(DE_CODING_WORKBENCH_MESSAGES["codingWorkbench.revert.unavailable.title"]).toBe(
      "Du kannst diese Änderungen nicht rückgängig machen",
    );
    expect(DE_CODING_WORKBENCH_MESSAGES["codingWorkbench.revert.sessionOnly"]).toContain(
      "Wenn du Keiko schließt",
    );
  });

  it("explains missing snapshots without assuming the operating system", () => {
    renderBar({
      staged: false,
      fileCount: 0,
      additions: 0,
      deletions: 0,
      unavailable: "turn-not-recorded",
    });

    expect(screen.getByRole("status")).toHaveTextContent(
      "Keiko couldn’t record the changes for this request.",
    );
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("says the same for a run whose own state withholds Undo", () => {
    renderBar({
      staged: false,
      fileCount: 0,
      additions: 0,
      deletions: 0,
      unavailable: "windows",
    });

    expect(screen.getByRole("status")).toHaveTextContent("Undo isn't available on Windows.");
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("says it in German", () => {
    expect(DE_CODING_WORKBENCH_MESSAGES["codingWorkbench.revert.unavailable.windows"]).toBe(
      "Unter Windows gibt es kein Rückgängig.",
    );
  });

  it("says nothing where Undo is offered or the reason is missing", () => {
    const view = render(<CodingWorkbenchRevertBar revert={null} busy={false} onRevert={vi.fn()} />);

    expect(view.container).toBeEmptyDOMElement();
  });
});

describe("CodingWorkbenchRevertBar after Keiko ended inside an undo", () => {
  const left = (
    change: Partial<NonNullable<CodingWorkbenchRuntimeRevertState["interrupted"]>> = {},
  ): CodingWorkbenchRuntimeRevertState => ({
    staged: false,
    fileCount: 0,
    additions: 0,
    deletions: 0,
    interrupted: {
      action: "undo",
      written: { count: 30, paths: ["alt/back.txt"] },
      outstanding: { count: 60, paths: ["alt/open.txt"] },
      byHand: { count: 0, paths: [] },
      unclear: { count: 0, paths: [] },
      ...change,
    },
  });

  it("shows only the interrupted Undo when a restart also ended Undo", () => {
    render(
      <CodingWorkbenchRevertBar
        revert={{ ...left(), unavailable: "turn-not-recorded" }}
        unavailable="keiko-restarted"
        busy={false}
        onRevert={vi.fn()}
      />,
    );
    expect(screen.getByRole("status")).toHaveTextContent("Undo not finished");
    expect(screen.getByRole("button", { name: "Finish undo" })).toBeVisible();
  });

  it("says how far the undo came and finishes it with one button", async () => {
    const onRevert = renderBar(left(), { settled: true });

    expect(screen.getByRole("status")).toHaveTextContent(
      "Undo not finishedThis undo stopped halfway. Files with the state before your last request: 30 of 90.",
    );
    expect(screen.queryByText(/neither state/u)).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Finish undo" }));
    expect(onRevert).toHaveBeenCalledExactlyOnceWith("undo");
  });

  it("folds the files and names them by what they show", async () => {
    const { view } = renderBar(
      left({ unclear: { count: 1, paths: ["alt/half.txt"] }, staged: true }),
    );

    expect(screen.getByRole("status")).toHaveTextContent("Files in neither state: 1.");
    expect(screen.getByRole("status")).toHaveTextContent("may still be staged.");
    expect(screen.getByText("open.txt")).not.toBeVisible();
    await userEvent.click(screen.getByText("Show files"));
    expect(screen.getByText("open.txt")).toBeVisible();
    expect(screen.getByText("Still to write: 60")).toBeVisible();
    expect(screen.getByText("Check yourself: 1")).toBeVisible();
    expect(screen.getByText("Already written: 30")).toBeVisible();
    expect(await axe(view.container)).toHaveNoViolations();
  });

  it.each([
    ["undo", "Undo done, check GitAll files have the state before your last request.", "still be"],
    ["restore", "Restore done, check GitAll files have the changes again.", "no longer be"],
  ] as const)("sends the person to Git when only %s's staging is left", (action, text, staging) => {
    renderBar(left({ action, outstanding: { count: 0, paths: [] }, staged: true }));

    expect(screen.getByRole("status")).toHaveTextContent(text);
    expect(screen.getByRole("status")).toHaveTextContent(`may ${staging} staged.`);
    expect(screen.queryByText(/halfway/u)).toBeNull();
    expect(screen.queryByRole("button", { name: /^Finish/u })).toBeNull();
  });

  it("speaks of no files when the undo only changed Git's staging", () => {
    const none = { count: 0, paths: [] };
    renderBar(left({ written: none, outstanding: none, staged: true }));

    expect(screen.getByRole("status")).toHaveTextContent(
      "Undo done, check GitWhat the request staged in Git may still be staged.",
    );
    expect(screen.queryByText("Show files")).toBeNull();
  });

  it("offers no button for a rest Keiko cannot write, and says what to do", () => {
    renderBar(
      left({
        outstanding: { count: 0, paths: [] },
        byHand: { count: 60, paths: ["alt/open.txt"] },
      }),
    );

    expect(screen.queryByRole("button", { name: "Finish undo" })).toBeNull();
    expect(screen.getByRole("status")).toHaveTextContent(
      "Files Keiko can't write itself: 60. Bring them back with Git or in the Editor.",
    );
  });

  it("goes away when the person closes it", async () => {
    const onRevert = renderBar(left());
    await userEvent.click(screen.getByRole("button", { name: "Close and don't show again" }));
    expect(onRevert).toHaveBeenCalledExactlyOnceWith("dismiss");
  });

  it("names a restore as one and waits while it is finished", async () => {
    const onRevert = renderBar(left({ action: "restore" }), { busy: true });

    expect(screen.getByText("Restore not finished")).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Applying…" }));
    expect(onRevert).not.toHaveBeenCalled();
  });
});
