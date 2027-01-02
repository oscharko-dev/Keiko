import { fireEvent, render, renderHook, screen, within } from "@testing-library/react";
import { axe } from "jest-axe";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi, type Mock } from "vitest";
import type {
  CodingWorkbenchRuntimeGitOutcome,
  CodingWorkbenchRuntimeRevertState,
} from "@oscharko-dev/keiko-contracts/runtime/coding-workbench-runtime-api";
import { I18nProvider, I18N_STORAGE_KEY, loadLocaleMessages } from "@/lib/i18n";
import { turnFileList, useKeptUndo, type TurnChanges } from "./CodingWorkbenchTurnFiles";
import { CodingWorkbenchTurnSummary, type TurnSummaryProps } from "./CodingWorkbenchTurnSummary";
import type { MissedStep, MissedStepCause } from "./codingWorkbenchMissedSteps";
import type { TurnVerification } from "./codingWorkbenchTurnFacts";

const NO_CHANGES: TurnChanges = { status: "ready", files: [], totalFiles: 0 };

const OPEN = { closed: false, kept: false };
const CLOSED = { closed: true, kept: false };

function openChanges(...paths: readonly string[]): TurnChanges {
  return {
    status: "ready",
    totalFiles: paths.length,
    files: paths.map((path) => ({
      path,
      indexStatus: " ",
      worktreeStatus: "M",
      staged: false,
      unstaged: true,
      untracked: false,
      conflicted: false,
    })),
  };
}

function check(facts: Partial<TurnVerification>): TurnVerification {
  return { key: "check", verifierId: "typecheck", passed: 0, failed: 0, unchecked: 0, ...facts };
}

const REVERT: CodingWorkbenchRuntimeRevertState = {
  staged: false,
  fileCount: 2,
  additions: 5,
  deletions: 1,
  files: [
    { path: "src/billing/format.ts", additions: 5, deletions: 0 },
    { path: "README.md", additions: 0, deletions: 1 },
  ],
};

interface Spies {
  readonly onDraft: Mock<(request: string) => void>;
  readonly onOpenGit: Mock<() => void>;
  readonly onReview: Mock<(path?: string) => void>;
}

function spies(): Spies {
  return { onDraft: vi.fn(), onOpenGit: vi.fn(), onReview: vi.fn() };
}

function card(props: Partial<TurnSummaryProps> = {}): ReactNode {
  return (
    <CodingWorkbenchTurnSummary
      facts={{ durationMs: 6_000, checks: [] }}
      missed={[]}
      stopped={false}
      list={{ kind: "none", files: [], count: 0 }}
      revert={null}
      changes={NO_CHANGES}
      onReview={vi.fn()}
      canPrepareCommit={false}
      onDraft={vi.fn()}
      onOpenGit={vi.fn()}
      draftBlocked={false}
      commitOpensGit={false}
      undo={null}
      {...props}
    />
  );
}

function row(text: string | RegExp): HTMLElement {
  const line = screen.getByText(text).closest("li");
  if (line === null) throw new Error("The text stands in no line of the card.");
  return line;
}

function primaryButtons(container: HTMLElement): readonly (string | null)[] {
  return [...container.querySelectorAll("button[class*='_primary']")].map(
    ({ textContent }) => textContent,
  );
}

describe("the result card", () => {
  describe("says what changed", () => {
    it("names each file with its lines, and opens one that still has a diff", () => {
      const { onReview } = spies();
      const changes = openChanges("src/billing/format.ts");
      render(
        card({ revert: REVERT, list: turnFileList(REVERT, OPEN, changes), changes, onReview }),
      );
      expect(screen.getByRole("heading", { name: "2 files changed" })).toBeVisible();
      const open = screen.getByRole("button", { name: /format\.ts/u });
      expect(open).toHaveTextContent("src/billing");
      expect(open).toHaveTextContent("Lines added: 5");
      fireEvent.click(open);
      expect(onReview).toHaveBeenCalledExactlyOnceWith("src/billing/format.ts");
      // Committed meanwhile: still listed, and nothing to open.
      expect(screen.getByText("README.md")).toBeVisible();
      expect(screen.queryByRole("button", { name: /README/u })).toBeNull();
    });

    it("shows five files and the rest on request, and says which are not listed", () => {
      const files = Array.from({ length: 7 }, (_, index) => ({
        path: `src/file-${String(index)}.ts`,
        additions: 1,
        deletions: 0,
      }));
      const revert = { ...REVERT, fileCount: 9, files };
      render(card({ revert, list: turnFileList(revert, OPEN, NO_CHANGES) }));
      expect(screen.getAllByRole("listitem")).toHaveLength(5);
      const more = screen.getByRole("button", { name: "Show 2 more" });
      expect(more).toHaveAttribute("aria-expanded", "false");
      fireEvent.click(more);
      expect(screen.getAllByRole("listitem")).toHaveLength(7);
      expect(screen.getByText(/^Not listed here: 2\./u)).toBeVisible();
      fireEvent.click(screen.getByRole("button", { name: "Show fewer" }));
      expect(screen.getAllByRole("listitem")).toHaveLength(5);
    });

    it("says at once which files are not listed when the listed ones fit", () => {
      const revert = { ...REVERT, fileCount: 3 };
      render(card({ revert, list: turnFileList(revert, OPEN, NO_CHANGES) }));
      expect(screen.queryByRole("button", { name: /^Show/u })).toBeNull();
      expect(screen.getByText(/^Not listed here: 1\./u)).toBeVisible();
    });

    it("never announces fewer changed files than the request card lists", () => {
      const revert = { ...REVERT, fileCount: 1 };
      render(card({ revert, list: turnFileList(revert, OPEN, NO_CHANGES) }));
      expect(screen.getAllByRole("listitem")).toHaveLength(2);
      expect(screen.getByRole("heading", { name: "2 files changed" })).toBeVisible();
    });

    it("counts the open changes the folder has, not only those it sent", () => {
      const changes = { ...openChanges("a.ts", "b.ts"), totalFiles: 12 };
      render(card({ list: turnFileList(null, CLOSED, changes), changes }));
      expect(screen.getByRole("heading", { name: "12 open changes" })).toBeVisible();
      expect(screen.getByText(/^Not listed here: 10\./u)).toBeVisible();
    });

    // The server forgets the undo when it can no longer be taken back; the files stay undone.
    it("still says undone once the undo can no longer be taken back", () => {
      const kept = { closed: true, kept: true };
      expect(turnFileList(null, kept, openChanges("a.ts")).kind).toBe("undone");
      expect(turnFileList(REVERT, kept, openChanges("a.ts")).kind).toBe("request");
    });

    it("remembers an undo for its own request only, until it is taken back", () => {
      const { result, rerender } = renderHook(
        ({
          request,
          revert,
        }: {
          request: string;
          revert: CodingWorkbenchRuntimeRevertState | null;
        }) => useKeptUndo(request, revert),
        { initialProps: { request: "run-1:1", revert: null as typeof REVERT | null } },
      );
      const staged = { ...REVERT, staged: true };
      const seen = [staged, null, REVERT, null, staged, null].map((revert) => {
        rerender({ request: "run-1:1", revert });
        return result.current;
      });
      expect(seen).toEqual([true, true, false, false, true, true]);
      rerender({ request: "run-1:2", revert: null });
      expect(result.current).toBe(false);
    });

    it("says that the request is undone instead of counting its changes", () => {
      const revert = { ...REVERT, staged: true };
      render(card({ revert, list: turnFileList(revert, OPEN, NO_CHANGES) }));
      expect(screen.getByRole("heading", { name: "Undone" })).toBeVisible();
      expect(screen.queryByText("+5")).toBeNull();
      expect(screen.queryByRole("listitem")).toBeNull();
    });

    it("vouches for nothing and repairs nothing after an undo", () => {
      const revert = { ...REVERT, staged: true };
      const facts = {
        durationMs: null,
        checks: [
          check({ key: "a", verifierId: "test", passed: 1 }),
          check({ key: "b", verifierId: "lint", failed: 1 }),
        ],
      };
      const changes = openChanges("other.ts");
      const { container } = render(
        card({ facts, revert, list: turnFileList(revert, OPEN, changes), changes }),
      );
      expect(screen.queryByText("Tests passed")).toBeNull();
      expect(row("Lint failed")).toBeVisible();
      expect(screen.queryByRole("button", { name: "Let Keiko fix it" })).toBeNull();
      expect(screen.getByRole("button", { name: "Review changes" })).toBeVisible();
      expect(primaryButtons(container)).toEqual([]);
    });

    it("calls the folder's open changes that, once the request's own files are unknown", () => {
      const changes = openChanges("a.ts", "b.ts");
      render(card({ list: turnFileList(null, CLOSED, changes), changes }));
      expect(screen.getByRole("heading", { name: "2 open changes" })).toBeVisible();
      expect(screen.queryByText(/Lines added/u)).toBeNull();
    });

    it("waits for the request's own files instead of naming all open changes meanwhile", () => {
      expect(turnFileList(null, OPEN, openChanges("a.ts")).kind).toBe("none");
      expect(turnFileList(null, CLOSED, { status: "loading", files: [], totalFiles: 0 }).kind).toBe(
        "none",
      );
      expect(turnFileList({ ...REVERT, fileCount: 0 }, OPEN, openChanges("a.ts")).kind).toBe(
        "none",
      );
    });

    it("is called a result when no file changed, and says how long the request took", () => {
      const { rerender } = render(card());
      expect(screen.getByRole("heading", { name: "Result" })).toBeVisible();
      expect(screen.getByText("6 s")).toBeVisible();
      rerender(card({ stopped: true }));
      expect(screen.getByText("Stopped after 6 s")).toBeVisible();
    });
  });

  describe("says what was checked", () => {
    it.each([
      [
        "en",
        "Tests passed",
        "Tests failed",
        "At check completion, a script definition differed from the start of the run.",
      ],
      [
        "de",
        "Tests bestanden",
        "Tests fehlgeschlagen",
        "Beim Abschluss der Prüfung wich eine Skriptdefinition vom Beginn des Laufs ab.",
      ],
    ] as const)(
      "says in %s when a script of the check changed during the run, and keeps the verdict",
      async (locale, passed, failed, why) => {
        await loadLocaleMessages(locale);
        window.localStorage.setItem(I18N_STORAGE_KEY, locale);
        try {
          const checks = [
            check({ key: "a", verifierId: "test", passed: 1, scriptChanged: true }),
            check({ key: "b", verifierId: "test", failed: 1, scriptChanged: true }),
            check({ key: "c", verifierId: "lint", passed: 1 }),
          ];
          const { container } = render(
            <I18nProvider>{card({ facts: { durationMs: null, checks } })}</I18nProvider>,
          );
          expect(row(passed)).toHaveTextContent(why);
          expect(row(passed)).toHaveAttribute("data-tone", "success");
          expect(row(failed)).toHaveTextContent(why);
          expect(screen.getAllByText(why)).toHaveLength(2);
          expect(await axe(container)).toHaveNoViolations();
        } finally {
          window.localStorage.removeItem(I18N_STORAGE_KEY);
        }
      },
    );

    it("keeps a check with a changed script apart from the same check without one", () => {
      const checks = [
        check({ key: "a", verifierId: "targeted-test", passed: 1 }),
        check({ key: "b", verifierId: "targeted-test", passed: 1, scriptChanged: true }),
      ];
      render(card({ facts: { durationMs: null, checks } }));
      expect(screen.getAllByText("Targeted tests passed")).toHaveLength(2);
      expect(screen.getAllByText(/^At check completion/u)).toHaveLength(1);
    });

    it.each([
      [check({ passed: 3 }), "Type check passed", "success"],
      [check({ passed: 2, failed: 1, unchecked: 4 }), "Type check failed", "failure"],
      [check({ verifierId: undefined, failed: 1 }), "Check failed", "failure"],
      [check({ passed: 1, unchecked: 1 }), "Type check ran only in part", "warning"],
      [check({ unchecked: 1 }), "Type check did not run", "warning"],
      [
        check({ verifierId: undefined, gap: "no-check-run", unchecked: 1 }),
        "Check did not run",
        "warning",
      ],
    ] as const)("one line per check: %#", (result, text, tone) => {
      render(card({ facts: { durationMs: null, checks: [result] } }));
      expect(row(text)).toHaveAttribute("data-tone", tone);
    });

    it("gives the real reason once for all checks it kept from running", () => {
      const reason = "isolation-unavailable" as const;
      const checks = [
        check({ key: "a", unchecked: 1, reason }),
        check({ key: "b", verifierId: "lint", unchecked: 1, reason }),
        check({ key: "c", verifierId: "lint", unchecked: 1, reason }),
        check({ key: "d", verifierId: "build", passed: 1 }),
      ];
      const { onDraft } = spies();
      render(card({ facts: { durationMs: null, checks }, onDraft }));
      expect(screen.getAllByText("Keiko could not start the check on this computer.")).toHaveLength(
        1,
      );
      const line = row(/^These checks did not run: Type check and Lint/u);
      fireEvent.click(within(line).getByRole("button", { name: "Check again" }));
      expect(onDraft).toHaveBeenCalledExactlyOnceWith(
        expect.stringMatching(/Type check and Lint/u),
      );
      expect(row("Build passed")).toHaveAttribute("data-tone", "success");
    });

    it("keeps a check that ran in part apart from one that did not run", () => {
      const reason = "isolation-unavailable" as const;
      const partial = check({ key: "a", passed: 1, unchecked: 1, reason });
      const unrun = check({ key: "b", verifierId: "lint", unchecked: 1, reason });
      const { rerender } = render(card({ facts: { durationMs: null, checks: [partial, unrun] } }));
      for (const checks of [
        [partial, unrun],
        [unrun, partial],
      ]) {
        rerender(card({ facts: { durationMs: null, checks } }));
        expect(row("Type check ran only in part")).toBeVisible();
        expect(row("Lint did not run")).toBeVisible();
      }
    });

    it("says the same verdict of the same check once, and another one beside it", () => {
      const targeted = { verifierId: "targeted-test" } as const;
      const checks = [
        check({ ...targeted, key: "a", passed: 1 }),
        check({ ...targeted, key: "b", passed: 1 }),
        check({ ...targeted, key: "c", failed: 1 }),
      ];
      render(card({ facts: { durationMs: null, checks } }));
      expect(screen.getAllByRole("listitem").map((line) => line.dataset.tone)).toEqual([
        "success",
        "failure",
      ]);
    });

    it("keeps a way out behind one click", () => {
      const checks = [check({ unchecked: 1, reason: "isolation-unavailable" })];
      render(card({ facts: { durationMs: null, checks } }));
      const help = screen.getByText(/^Ask your IT to allow Keiko's helper program/u);
      expect(help).not.toBeVisible();
      const button = screen.getByRole("button", { name: "What to do" });
      expect(button).toHaveAttribute("aria-expanded", "false");
      expect(button).toHaveAttribute("aria-controls", help.id);
      fireEvent.click(button);
      expect(help).toBeVisible();
      expect(button).toHaveAttribute("aria-expanded", "true");
    });

    it("stays calm about a project without any check", () => {
      const checks = [check({ verifierId: undefined, unchecked: 1, reason: "no-runnable-steps" })];
      render(card({ facts: { durationMs: null, checks } }));
      const line = row("No automatic check");
      expect(line).toHaveAttribute("data-tone", "calm");
      expect(line).toHaveTextContent("Keiko found none for this change.");
      expect(line.querySelector("svg")).toBeNull();
      expect(within(line).queryByRole("button")).toBeNull();
    });

    it("names the missing check, still calmly, where another one ran", () => {
      const checks = [
        check({ key: "a", verifierId: "test", passed: 1 }),
        check({ key: "b", unchecked: 1, reason: "no-runnable-steps" }),
      ];
      render(card({ facts: { durationMs: null, checks } }));
      expect(screen.queryByText("No automatic check")).toBeNull();
      expect(row("Type check did not run")).toHaveAttribute("data-tone", "calm");
    });

    it.each([
      ["no-check-run", "Check now"],
      ["budget-exhausted", "Continue"],
      ["check-not-started", "Check again"],
    ] as const)("names the step after %s", (gap, label) => {
      const { onDraft } = spies();
      const checks = [check({ verifierId: undefined, gap, unchecked: 1 })];
      render(card({ facts: { durationMs: null, checks }, onDraft }));
      fireEvent.click(screen.getByRole("button", { name: label }));
      expect(onDraft).toHaveBeenCalledExactlyOnceWith("Run the project's check for these changes.");
    });

    it("never blames a skipped step on a report that ended with a verdict", () => {
      const checks = [check({ unchecked: 1, reason: "failed-check" })];
      render(card({ facts: { durationMs: null, checks } }));
      expect(row("Type check did not run")).toHaveTextContent(
        "A step was skipped, denied or stopped.",
      );
    });
  });

  // Real Windows, 2026-12-22: after a refused push only green lines were in view.
  describe("names a step that did not happen", () => {
    const missedCard = (missed: MissedStep, props: Partial<TurnSummaryProps> = {}): ReactNode =>
      card({ missed: [missed], ...props });

    it("names the missing proof without an action when there is no bound checkout", () => {
      render(
        missedCard({ step: "push", cause: "verified-commit-required" }, { onOpenGit: undefined }),
      );
      expect(row("Not pushed")).toHaveTextContent(/verified commit for this run/u);
      expect(screen.queryByRole("button", { name: "Open Git" })).toBeNull();
      expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    });

    it("opens Git for a personal commit without asking the agent to push it again", () => {
      const { onDraft, onOpenGit } = spies();
      render(
        missedCard({ step: "push", cause: "verified-commit-required" }, { onDraft, onOpenGit }),
      );
      const line = row("Not pushed");
      expect(line).toHaveTextContent(/verified commit for this run/u);
      expect(line).toHaveTextContent(/publish your own commit/u);
      expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
      fireEvent.click(within(line).getByRole("button", { name: "Open Git" }));
      expect(onOpenGit).toHaveBeenCalledOnce();
      expect(onDraft).not.toHaveBeenCalled();
    });

    it.each(["github-origin-required", "github-connection-required"] as const)(
      "names %s directly on the pull request line",
      (cause) => {
        render(missedCard({ step: "pullRequest", cause }, spies()));
        const line = row("Pull request not opened");
        expect(line).toHaveTextContent(
          cause === "github-origin-required" ? /origin.*GitHub/u : /GitHub connection/u,
        );
        expect(line).toHaveAttribute("data-tone", "warning");
        const help = cause === "github-origin-required" ? /origin in Git/u : /Knowledge Pods/u;
        const button = within(line).getByRole("button", { name: "What to do" });
        expect(button).toHaveAttribute("aria-expanded", "false");
        const guidance = within(line).getByText(help);
        expect(guidance).not.toBeVisible();
        fireEvent.click(button);
        expect(button).toHaveAttribute("aria-expanded", "true");
        expect(guidance).toBeVisible();
        expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
      },
    );

    it("with its reason, its help and one way out", () => {
      const { onDraft } = spies();
      render(missedCard({ step: "push", cause: "github-access" }, { onDraft }));
      const line = row("Not pushed");
      expect(line).toHaveAttribute("data-tone", "warning");
      expect(line).toHaveTextContent("Keiko has no access to GitHub for this project.");
      fireEvent.click(within(line).getByRole("button", { name: "What to do" }));
      expect(within(line).getByText(/^Check the GitHub connection/u)).toBeVisible();
      fireEvent.click(within(line).getByRole("button", { name: "Try again" }));
      expect(onDraft).toHaveBeenCalledExactlyOnceWith("The push did not happen. Try it again.");
    });

    it.each(["not-allowed", "git-refused", "not-reviewable", "unconfirmed"] as const)(
      "and leads to Git where asking Keiko again would not help: %s",
      (cause: MissedStepCause) => {
        const { onDraft, onOpenGit } = spies();
        render(missedCard({ step: "commit", cause }, { onDraft, onOpenGit }));
        expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
        fireEvent.click(screen.getByRole("button", { name: "Open Git" }));
        expect(onOpenGit).toHaveBeenCalledOnce();
      },
    );

    it("does not claim that an unconfirmed step failed", () => {
      render(missedCard({ step: "pullRequest", cause: "unconfirmed" }));
      expect(row("Pull request not confirmed")).toHaveAttribute("data-tone", "warning");
    });

    it("is red only when Git itself reported an error", () => {
      render(missedCard({ step: "commit", cause: "failed" }));
      expect(row("Not committed")).toHaveAttribute("data-tone", "failure");
    });
  });

  describe("offers one next step", () => {
    const changes = openChanges("a.ts");
    const ready = { changes, canPrepareCommit: true, undo: <button type="button">Undo</button> };

    it("the review, when nothing went wrong", () => {
      const { onReview, onDraft } = spies();
      const { container } = render(card({ ...ready, onReview, onDraft }));
      expect(primaryButtons(container)).toEqual(["Review changes"]);
      fireEvent.click(screen.getByRole("button", { name: "Review changes" }));
      expect(onReview).toHaveBeenCalledExactlyOnceWith();
      fireEvent.click(screen.getByRole("button", { name: "Prepare commit" }));
      expect(onDraft).toHaveBeenCalledExactlyOnceWith(
        expect.stringMatching(/^Prepare a commit proposal/u),
      );
      expect(screen.getAllByRole("button").at(-1)).toHaveTextContent("Undo");
    });

    it("the repair, when a check failed", () => {
      const { onDraft } = spies();
      const facts = { durationMs: null, checks: [check({ failed: 1 })] };
      const { container } = render(card({ ...ready, facts, onDraft }));
      expect(primaryButtons(container)).toEqual(["Let Keiko fix it"]);
      fireEvent.click(screen.getByRole("button", { name: "Let Keiko fix it" }));
      expect(onDraft).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/^A check failed\./u));
    });

    it("another try, when the run broke off", () => {
      const { onDraft } = spies();
      const facts = {
        durationMs: null,
        checks: [check({ failed: 1 })],
        failure: { runId: "run-1", code: "model-turn-failed", cause: "stream-incomplete" },
      } as const;
      const { container } = render(card({ ...ready, facts, onDraft }));
      expect(row("Run failed")).toHaveTextContent(
        "The connection to the model broke during the answer.",
      );
      // The report that some causes ask for is one step away, never the first thing to do.
      const report = { name: "Create error report" };
      expect(screen.queryByRole("button", report)).toBeNull();
      fireEvent.click(within(row("Run failed")).getByRole("button", { name: "What to do" }));
      // The help begins with the reason in full.
      expect(screen.queryByText("The connection to the model broke during the answer.")).toBeNull();
      expect(within(row("Run failed")).getByRole("button", report)).toBeVisible();
      expect(primaryButtons(container)).toEqual(["Try again"]);
      fireEvent.click(screen.getByRole("button", { name: "Try again" }));
      expect(onDraft).toHaveBeenCalledExactlyOnceWith(
        expect.stringMatching(/^The last run ended before it was done\./u),
      );
    });

    it("the review again, where no request can be written", () => {
      const facts = { durationMs: null, checks: [check({ failed: 1 })] };
      const { container } = render(card({ ...ready, facts, onDraft: undefined }));
      expect(primaryButtons(container)).toEqual(["Review changes"]);
      expect(screen.queryByRole("button", { name: "Prepare commit" })).toBeNull();
    });

    it("no review of nothing", () => {
      render(card());
      expect(screen.queryByRole("button", { name: "Review changes" })).toBeNull();
    });
  });

  // Seen in the running app: the actions vanished at the first key typed into the message field.
  describe("while the message field holds text", () => {
    const reason = "Send or clear the text in the message field first.";
    const facts = { durationMs: null, checks: [check({ unchecked: 1 })] };
    const blocked = { facts, draftBlocked: true, canPrepareCommit: true };

    it("keeps the actions in place and says why they wait", () => {
      const { onDraft } = spies();
      render(card({ ...blocked, onDraft }));
      for (const name of ["Prepare commit", "Check again"]) {
        const button = screen.getByRole("button", { name });
        expect(button).toHaveAttribute("aria-disabled", "true");
        expect(button).toHaveAccessibleDescription(reason);
        fireEvent.click(button);
      }
      expect(onDraft).not.toHaveBeenCalled();
    });

    it("still opens the Git window, which needs no message", () => {
      const { onOpenGit } = spies();
      render(card({ ...blocked, commitOpensGit: true, onOpenGit }));
      fireEvent.click(screen.getByRole("button", { name: "Prepare commit" }));
      expect(onOpenGit).toHaveBeenCalledOnce();
    });

    const failure = { runId: "run-1", code: "runtime-failed", cause: undefined } as const;
    const undone = { ...REVERT, staged: true };
    const nothing = { facts: { durationMs: null, checks: [] } };

    it.each<[string, Partial<TurnSummaryProps>]>([
      ["a failed run", { facts: { durationMs: null, checks: [], failure } }],
      ["a failed check", { facts: { durationMs: null, checks: [check({ failed: 1 })] } }],
      ["a missed step", { ...nothing, missed: [{ step: "push", cause: "changed" }] }],
    ])("says why the action of %s waits", (_name, props) => {
      render(card({ ...props, draftBlocked: true }));
      expect(screen.getByText(reason)).toBeVisible();
    });

    it.each<[string, Partial<TurnSummaryProps>]>([
      ["nothing to do", nothing],
      [
        "a project without a check",
        {
          facts: {
            durationMs: null,
            checks: [check({ unchecked: 1, reason: "no-runnable-steps" })],
          },
        },
      ],
      [
        "a step for the Git window",
        { ...nothing, missed: [{ step: "push", cause: "not-allowed" }] },
      ],
      [
        "a request that is undone",
        {
          facts: { durationMs: null, checks: [check({ failed: 1 })] },
          revert: undone,
          list: turnFileList(undone, OPEN, NO_CHANGES),
        },
      ],
    ])("says nothing about the field for %s", (_name, props) => {
      render(card({ ...props, draftBlocked: true }));
      expect(screen.queryByText(reason)).toBeNull();
    });
  });

  it("has no accessibility violations with every kind of line", async () => {
    const changes = openChanges("src/billing/format.ts");
    const { container } = render(
      card({
        facts: {
          durationMs: 6_000,
          checks: [
            check({ key: "a", passed: 1 }),
            check({ key: "b", verifierId: "lint", failed: 1 }),
            check({ key: "c", verifierId: "build", unchecked: 1, reason: "waiting-for-trust" }),
          ],
          failure: { runId: "run-1", code: "runtime-failed", cause: undefined },
        },
        missed: [{ step: "push", cause: "signing" }],
        revert: REVERT,
        list: turnFileList(REVERT, OPEN, changes),
        changes,
        draftBlocked: true,
      }),
    );
    expect(await axe(container)).toHaveNoViolations();
  });

  describe("in German", () => {
    afterEach(() => {
      window.localStorage.removeItem(I18N_STORAGE_KEY);
    });

    it("shows a single isolation warning with its reason and one retry in German", async () => {
      await loadLocaleMessages("de");
      window.localStorage.setItem(I18N_STORAGE_KEY, "de");
      const { onDraft } = spies();
      const checks = [check({ unchecked: 1, reason: "isolation-unavailable" })];
      render(<I18nProvider>{card({ facts: { durationMs: null, checks }, onDraft })}</I18nProvider>);
      const notice = row("Typprüfung lief nicht");
      expect(notice).toHaveAttribute("data-tone", "warning");
      expect(notice.querySelector("svg")).toBeInTheDocument();
      expect(notice).toHaveTextContent(
        "Keiko konnte die Prüfung auf diesem Computer nicht starten.",
      );
      expect(within(notice).getByRole("button", { name: "Erneut prüfen" })).toBeVisible();
      expect(screen.getByText(/^Bitte deine IT/u)).not.toBeVisible();
    });

    it("bends the verb with the name of the check", async () => {
      await loadLocaleMessages("de");
      window.localStorage.setItem(I18N_STORAGE_KEY, "de");
      const checks = [
        check({ key: "a", unchecked: 1 }),
        check({ key: "b", verifierId: "test", unchecked: 1, reason: "waiting-for-trust" }),
      ];
      render(<I18nProvider>{card({ facts: { durationMs: null, checks } })}</I18nProvider>);
      expect(row("Typprüfung lief nicht")).toBeVisible();
      expect(row("Tests liefen nicht")).toBeVisible();
    });
  });
});

describe("the Git line of a turn", () => {
  const read = {
    state: "read",
    changed: true,
    uncommittedCount: 3,
    uncommittedBeforeCount: 1,
  } as const;
  const show = (git: CodingWorkbenchRuntimeGitOutcome): ReturnType<typeof render> =>
    render(card({ git }));

  it("states that there is no commit and how many files were already uncommitted", () => {
    show(read);
    expect(
      screen.getByText("No commit from this turn · 3 files not committed, 1 of them from before"),
    ).toBeVisible();
  });

  it("names the commit and its branch", () => {
    show({
      ...read,
      commit: { sha: "04ba63e1c2a9", branch: "keiko/task/demo" },
      uncommittedCount: 0,
      uncommittedBeforeCount: 0,
    });
    expect(screen.getByText("Commit 04ba63e1c2a9 on keiko/task/demo")).toBeVisible();
  });

  it("names a commit on no branch by its id alone", () => {
    show({
      ...read,
      commit: { sha: "04ba63e1c2a9" },
      uncommittedCount: 0,
      uncommittedBeforeCount: 0,
    });
    expect(screen.getByText("Commit 04ba63e1c2a9")).toBeVisible();
  });

  it("counts a single uncommitted file in the singular", () => {
    show({ ...read, uncommittedCount: 1, uncommittedBeforeCount: 0 });
    expect(screen.getByText("No commit from this turn · 1 file not committed")).toBeVisible();
  });

  it("keeps the commit state open when the repository check fails", () => {
    show({ state: "unreadable" });
    expect(
      screen.getByText(
        "Keiko could not check the commit state. Open Git to check the current branch.",
      ),
    ).toBeVisible();
  });

  it("names the commit also when the files could not be counted", () => {
    show({ state: "uncounted", commit: { sha: "04ba63e1c2a9" } });
    expect(
      screen.getByText("Commit 04ba63e1c2a9 · uncommitted files could not be counted"),
    ).toBeVisible();
  });

  it("adds no line to a turn that changed nothing", () => {
    show({ state: "read", changed: false, uncommittedCount: 1, uncommittedBeforeCount: 1 });
    expect(screen.queryByText(/not committed|No commit/u)).toBeNull();
  });

  it("leaves the missing commit to the line that gives its reason", () => {
    render(card({ git: read, missed: [{ step: "commit", cause: "unconfirmed" }] }));
    expect(screen.queryByText(/No commit from this turn/u)).toBeNull();
    expect(screen.getByText("3 files not committed, 1 of them from before")).toBeVisible();
  });

  it("keeps the commit line of a turn that also missed a later commit step", () => {
    render(
      card({
        git: { ...read, commit: { sha: "04ba63e1c2a9" } },
        missed: [{ step: "commit", cause: "unconfirmed" }],
      }),
    );
    expect(screen.getByText(/^Commit 04ba63e1c2a9 · 3 files not committed/u)).toBeVisible();
  });

  it("does not count the open changes a second time", () => {
    render(card({ git: read, list: { kind: "open", files: [], count: 3 } }));
    expect(screen.getByText("No commit from this turn")).toBeVisible();
  });
});
