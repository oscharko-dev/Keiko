// The outcome card of a stage, unstage, commit or branch action: its ring, its words in both
// languages, and the typed codes behind it (#4967).

import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { I18nProvider, I18N_STORAGE_KEY } from "@/lib/i18n";
import { MutationOutcome } from "./git-client-ui";
import type { GitMutationOutcome } from "./git-client-seam";

function outcome(overrides: Partial<GitMutationOutcome>): GitMutationOutcome {
  return { schemaVersion: "1", actionKind: "commit", status: "succeeded", ...overrides };
}

function show(value: GitMutationOutcome): void {
  render(
    <I18nProvider>
      <MutationOutcome outcome={value} error={null} />
    </I18nProvider>,
  );
}

afterEach(() => {
  window.localStorage.removeItem(I18N_STORAGE_KEY);
});

describe("Git mutation outcome", () => {
  it.each([
    ["succeeded", "success", "Succeeded", "Erfolgreich"],
    ["blocked", "warning", "Blocked", "Blockiert"],
    ["failed", "danger", "Failed", "Fehlgeschlagen"],
    ["approval-required", "warning", "Approval required", "Freigabe erforderlich"],
    ["recovery-required", "warning", "Recovery required", "Wiederherstellung erforderlich"],
  ] as const)("rings and names %s", async (status, tone, english, german) => {
    show(outcome({ status }));
    expect(screen.getByTestId("git-outcome")).toHaveAttribute("data-outcome", tone);
    expect(screen.getByTestId("git-outcome-headline")).toHaveTextContent(`commit: ${english}`);

    window.localStorage.setItem(I18N_STORAGE_KEY, "de");
    cleanup();
    show(outcome({ status }));
    expect(await screen.findByText(`Commit: ${german}`)).toBeInTheDocument();
  });

  it("warns visually and announces a blocked action immediately", () => {
    show(outcome({ status: "blocked", blockReason: "checkout-busy" }));
    expect(screen.getByTestId("git-outcome")).toHaveAttribute("data-outcome", "warning");
    expect(screen.getByTestId("git-outcome-headline")).toHaveRole("alert");
  });

  it("says how to end a lock a crashed Git left, only where a lock can be the reason", async () => {
    const locked = outcome({ status: "recovery-required", executionErrorCode: "conflict" });
    show(locked);
    expect(screen.getByTestId("git-outcome-headline")).toHaveTextContent(
      /Wait until it has finished.*no Git is running any more.*delete its lock file.*index\.lock/u,
    );
    cleanup();
    show(outcome({ status: "blocked", blockReason: "checkout-busy" }));
    expect(screen.getByTestId("git-outcome-headline")).not.toHaveTextContent("index.lock");

    cleanup();
    window.localStorage.setItem(I18N_STORAGE_KEY, "de");
    show(locked);
    expect(await screen.findByText(/Lösche dann die Sperrdatei.*index\.lock/u)).toBeInTheDocument();
  });

  it("explains what blocks the switch in both languages", async () => {
    const refused = outcome({
      actionKind: "branch-switch",
      status: "recovery-required",
      executionErrorCode: "switch-overwrite",
    });
    show(refused);
    expect(screen.getByTestId("git-outcome-headline")).toHaveTextContent(
      /overwrite local changes or untracked files.*Commit.*move/u,
    );
    cleanup();
    window.localStorage.setItem(I18N_STORAGE_KEY, "de");
    show(refused);
    expect(
      await screen.findByText(/lokale Änderungen oder unversionierte Dateien überschreiben/u),
    ).toBeVisible();
  });

  it("announces an approval requirement politely", () => {
    show(outcome({ status: "approval-required" }));
    expect(screen.getByTestId("git-outcome-headline")).toHaveRole("status");
  });

  it("says in English which rule a commit message breaks", () => {
    show(
      outcome({
        status: "blocked",
        messageViolations: ["empty-subject", "message-too-large", "missing-signoff"],
      }),
    );
    expect(screen.getAllByRole("listitem").map((item) => item.textContent)).toStrictEqual([
      "The subject line is empty",
      "The commit message is too large (more than 64 KiB)",
      "Missing the Signed-off-by trailer",
    ]);
  });

  it("says in German what stands behind an outcome", async () => {
    window.localStorage.setItem(I18N_STORAGE_KEY, "de");
    show(
      outcome({
        status: "failed",
        executionErrorCode: "git-error",
        requiredApprovers: ["code-owner"],
        messageViolations: ["subject-too-long"],
      }),
    );
    expect(await screen.findByText("Die Betreffzeile ist zu lang")).toBeInTheDocument();
    const card = within(screen.getByTestId("git-outcome"));
    expect(card.getAllByRole("listitem").map((item) => item.textContent)).toStrictEqual([
      "Freigabe nötig durch: code-owner",
      "Fehler: git-error",
      "Die Betreffzeile ist zu lang",
    ]);
  });
});

describe("a branch step an offered Undo holds", () => {
  it("names the Undo and the next step instead of another Git operation", () => {
    render(
      <MutationOutcome
        outcome={{
          schemaVersion: "1",
          status: "blocked",
          actionKind: "branch-switch",
          blockReason: "checkout-busy",
          heldBy: "offered-undo",
        }}
        error={null}
      />,
    );

    const headline = screen.getByTestId("git-outcome-headline");
    expect(headline.textContent).toContain("still offers Undo");
    expect(headline.textContent).not.toContain("Another Git operation");
    expect(screen.queryByRole("list")).toBeNull();
  });
});
