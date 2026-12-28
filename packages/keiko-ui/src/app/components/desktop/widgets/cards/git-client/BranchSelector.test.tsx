import { readFileSync } from "node:fs";
import { join } from "node:path";
import { axe } from "jest-axe";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { GitBranchListEntry } from "@/lib/api";
import * as diagnostics from "@/lib/client-diagnostics";
import { I18N_STORAGE_KEY, I18nProvider, loadLocaleMessages } from "@/lib/i18n";
import { loadOptionalWidgetMessages } from "@/lib/optional-widget-i18n";

import { BranchSelector } from "./BranchSelector";

const sharedButtonCss = readFileSync(
  join(import.meta.dirname, "../../shared/Button.module.css"),
  "utf8",
);

const BRANCHES: readonly GitBranchListEntry[] = [
  { name: "codex/fix-model-readiness-startup", headRefHash: "abc123", current: true },
];

describe("BranchSelector", () => {
  it("keeps the branch and new-branch controls on the shared header control height", () => {
    render(
      <BranchSelector
        branches={BRANCHES}
        currentBranch="codex/fix-model-readiness-startup"
        loading={false}
        disabled={false}
        busy={false}
        branchesError={null}
        onSwitchBranch={vi.fn()}
        onCreateBranch={vi.fn()}
        onRetryBranches={vi.fn()}
      />,
    );

    const branchButton = screen.getByRole("button", {
      name: "Branch: codex/fix-model-readiness-startup",
    });
    const newButton = screen.getByRole("button", { name: "New branch" });

    // Both are the shared Button, which owns the control height (Button.module.css). The accent icon
    // rule of the two classes is pinned in GitClient.module.css.test.ts.
    for (const button of [branchButton, newButton]) {
      expect(button.className).toMatch(/cmpButton/u);
      expect(button.querySelector("svg")).not.toBeNull();
    }
    expect(sharedButtonCss).toMatch(/\.cmpButton \{[^}]*height: var\(--control-height\);/u);
    expect(branchButton.className).toMatch(/cmpBranchTrigger/u);
    expect(newButton.className).toMatch(/cmpBranchNew/u);
  });

  // An ordinary opening is no failure: an unclassified client report spends the failure budget.
  it("opens the menu inside a window without filing a diagnostic", async () => {
    const user = userEvent.setup();
    const report = vi.spyOn(diagnostics, "reportClientDiagnostic");
    render(
      <div data-window-body="">
        <BranchSelector
          branches={BRANCHES}
          currentBranch="codex/fix-model-readiness-startup"
          loading={false}
          disabled={false}
          busy={false}
          branchesError={null}
          onSwitchBranch={vi.fn()}
          onCreateBranch={vi.fn()}
          onRetryBranches={vi.fn()}
        />
      </div>,
    );

    await user.click(screen.getByRole("button", { name: /^Branch:/u }));

    expect(report).not.toHaveBeenCalled();
    report.mockRestore();
  });

  // #3651: a failed branch-list read must not disable switching/creation as though the
  // repository simply had no branches — it must explain the failure and offer a retry.
  it("shows the branch-list error and a retry action instead of the switch/New controls", async () => {
    const user = userEvent.setup();
    const onRetryBranches = vi.fn();
    render(
      <BranchSelector
        branches={[]}
        currentBranch=""
        loading={false}
        disabled={false}
        busy={false}
        branchesError={{ message: "Branch list unavailable.", timedOut: false, busy: false }}
        onSwitchBranch={vi.fn()}
        onCreateBranch={vi.fn()}
        onRetryBranches={onRetryBranches}
      />,
    );

    expect(screen.getByRole("alert")).toHaveTextContent("Branch list unavailable.");
    expect(screen.queryByRole("button", { name: /^Branch:/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "New branch" })).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: /^Retry/ }));
    expect(onRetryBranches).toHaveBeenCalledTimes(1);
  });
  it("disables both switching and New branch while an operation is unfinished, naming why", async () => {
    const user = userEvent.setup();
    const onSwitchBranch = vi.fn();
    const onCreateBranch = vi.fn();
    const reason = "A merge is in progress. Finish it or abort it in a terminal.";
    render(
      <BranchSelector
        branches={[...BRANCHES, { name: "main", headRefHash: "def456", current: false }]}
        currentBranch="codex/fix-model-readiness-startup"
        loading={false}
        disabled={false}
        busy={false}
        branchesError={null}
        onSwitchBranch={onSwitchBranch}
        onCreateBranch={onCreateBranch}
        createBlockedReason={reason}
        switchBlockedReason={reason}
        onRetryBranches={vi.fn()}
      />,
    );

    const trigger = screen.getByRole("button", {
      name: "Branch: codex/fix-model-readiness-startup",
    });
    expect(trigger).toBeDisabled();
    expect(trigger).toHaveAttribute("title", reason);
    expect(screen.getByRole("button", { name: "New branch" })).toBeDisabled();
    await user.click(trigger);
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(onSwitchBranch).not.toHaveBeenCalled();
    expect(onCreateBranch).not.toHaveBeenCalled();
  });

  it("keeps switching available when no operation is unfinished", async () => {
    const user = userEvent.setup();
    const onSwitchBranch = vi.fn();
    render(
      <BranchSelector
        branches={[...BRANCHES, { name: "main", headRefHash: "def456", current: false }]}
        currentBranch="codex/fix-model-readiness-startup"
        loading={false}
        disabled={false}
        busy={false}
        branchesError={null}
        onSwitchBranch={onSwitchBranch}
        onCreateBranch={vi.fn()}
        onRetryBranches={vi.fn()}
      />,
    );

    await user.click(screen.getByRole("button", { name: /^Branch:/ }));
    await user.click(screen.getByRole("menuitemradio", { name: "main" }));
    expect(onSwitchBranch).toHaveBeenCalledWith("main", expect.any(HTMLButtonElement));
  });

  // #4659: a `clone --branch <tag>` checkout is detached with no local branch; the banner tells the
  // person to create a branch here, so New branch must stay available.
  it("keeps New branch enabled on a detached HEAD with a commit and no local branch", async () => {
    const user = userEvent.setup();
    const onCreateBranch = vi.fn();
    const props = {
      branches: [],
      currentBranch: "",
      loading: false,
      disabled: false,
      busy: false,
      branchesError: null,
      onSwitchBranch: vi.fn(),
      onCreateBranch,
      onRetryBranches: vi.fn(),
    } as const;
    const { container, rerender } = render(<BranchSelector {...props} />);
    expect(screen.getByRole("button", { name: "New branch" })).toBeDisabled();
    rerender(<BranchSelector {...props} detachedWithCommit />);
    await user.click(screen.getByRole("button", { name: "New branch" }));
    expect(onCreateBranch).toHaveBeenCalledTimes(1);
    expect(await axe(container)).toHaveNoViolations();
  });
  // #4659 walk: the German Git window showed "Branch: No branch" and "Loading branches" in English.
  it("names the branch control in the person's language when no branch is checked out", () => {
    const props = {
      branches: [],
      loading: false,
      disabled: false,
      busy: false,
      branchesError: null,
      onSwitchBranch: vi.fn(),
      onCreateBranch: vi.fn(),
      onRetryBranches: vi.fn(),
    } as const;
    return Promise.all([loadLocaleMessages("de"), loadOptionalWidgetMessages("de")]).then(() => {
      window.localStorage.setItem(I18N_STORAGE_KEY, "de");
      try {
        const { rerender } = render(
          <I18nProvider>
            <BranchSelector {...props} currentBranch="" />
          </I18nProvider>,
        );
        expect(screen.getByRole("button", { name: "Branch: Kein Branch" })).toHaveTextContent(
          "Kein Branch",
        );
        rerender(
          <I18nProvider>
            <BranchSelector {...props} currentBranch="" loading />
          </I18nProvider>,
        );
        expect(
          screen.getByRole("button", { name: "Branch: Branches werden geladen" }),
        ).toHaveTextContent("Branches werden geladen");
        rerender(
          <I18nProvider>
            <BranchSelector {...props} currentBranch="main" />
          </I18nProvider>,
        );
        expect(screen.getByRole("button", { name: "Branch: main" })).toBeInTheDocument();
        expect(screen.getByRole("button", { name: "Neuer Branch" })).toHaveTextContent(
          "Neuer Branch",
        );
      } finally {
        window.localStorage.removeItem(I18N_STORAGE_KEY);
      }
    });
  });
});
