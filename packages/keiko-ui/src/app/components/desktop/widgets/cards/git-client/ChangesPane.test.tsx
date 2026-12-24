// What a changed file's row says in German (#4967). Its English words are pinned by
// GitClientWindow.test.tsx.

import { render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { I18N_STORAGE_KEY, I18nProvider } from "@/lib/i18n";
import type { GitChangedFile } from "@/lib/types";
import { ChangesPane } from "./ChangesPane";

function change(path: string, flags: Partial<GitChangedFile>): GitChangedFile {
  return {
    path,
    indexStatus: " ",
    worktreeStatus: " ",
    staged: false,
    unstaged: false,
    untracked: false,
    conflicted: false,
    ...flags,
  };
}

function renderInGerman(changes: readonly GitChangedFile[], truncated: boolean): void {
  window.localStorage.setItem(I18N_STORAGE_KEY, "de");
  render(
    <I18nProvider>
      <ChangesPane
        tab="changes"
        onTabChange={vi.fn()}
        status={{
          schemaVersion: "1",
          root: "/repos/alpha",
          state: "available",
          available: true,
          detached: false,
          clean: false,
          branch: "main",
          stagedCount: 1,
          unstagedCount: 1,
          untrackedCount: 1,
          conflictedCount: 0,
          changes,
          truncated,
          maxChanges: 50,
        }}
        statusLoading={false}
        statusFailure={null}
        onRetryStatus={vi.fn()}
        initializeAction={null}
        selectedChangePath={null}
        onSelectChange={vi.fn()}
        onStageFile={vi.fn()}
        onUnstageFile={vi.fn()}
        onStageAll={vi.fn()}
        onUnstageAll={vi.fn()}
        stagingBusy={false}
        stagingOutcome={null}
        stagingError={null}
        history={{ response: null, retry: vi.fn() }}
        historyLoading={false}
        historyError={null}
        historyLoadingMore={false}
        historyLoadMoreError={null}
        historyLimitReached={false}
        onLoadMoreHistory={vi.fn()}
        selectedCommitSha={null}
        onSelectCommit={vi.fn()}
        commitComposer={null}
      />
    </I18nProvider>,
  );
}

afterEach(() => {
  window.localStorage.removeItem(I18N_STORAGE_KEY);
});

describe("Changed files in German", () => {
  it("names the stage switch and the state of every file", async () => {
    renderInGerman(
      [
        change("src/a.ts", { worktreeStatus: "M", unstaged: true }),
        change("src/b.ts", { indexStatus: "R", staged: true }),
        change("src/c.ts", { indexStatus: "A", worktreeStatus: "M", staged: true, unstaged: true }),
        change("src/d.ts", { untracked: true }),
        change("src/e.ts", { conflicted: true }),
      ],
      false,
    );
    expect(await screen.findByRole("checkbox", { name: "src/a.ts vormerken" })).not.toBeChecked();
    expect(
      screen.getByRole("checkbox", { name: "Vormerkung von src/b.ts zurücknehmen" }),
    ).toBeChecked();
    for (const name of [
      "src/a.ts, geändert",
      "src/b.ts, vorgemerkt: umbenannt",
      "src/c.ts, vorgemerkt: hinzugefügt; Arbeitsverzeichnis: geändert",
      "src/d.ts, nicht verfolgt",
      "src/e.ts, mit Konflikt",
    ]) {
      expect(screen.getByRole("button", { name })).toBeInTheDocument();
    }
  });

  it("says that the list is cut short", async () => {
    renderInGerman([change("src/a.ts", { worktreeStatus: "M", unstaged: true })], true);
    expect(
      await screen.findByText(
        "Es werden die ersten 50 Änderungen angezeigt; die Liste ist gekürzt.",
      ),
    ).toBeInTheDocument();
  });
});
