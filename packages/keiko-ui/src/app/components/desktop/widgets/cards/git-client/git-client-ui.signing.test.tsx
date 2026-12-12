import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { I18N_STORAGE_KEY, I18nProvider, loadLocaleMessages } from "@/lib/i18n";
import type { GitMutationOutcome } from "./git-client-seam";
import { MutationOutcome } from "./git-client-ui";

const SIGNING_FAILURE: GitMutationOutcome = {
  schemaVersion: "1",
  actionKind: "commit",
  status: "recovery-required",
  executionErrorCode: "signature-failed",
};

describe("Git commit signing recovery (#4444)", () => {
  it.each([
    [
      "en",
      "recovery-required",
      /Git could not sign this commit.*user\.signingKey.*gpg\.format.*gpg for OpenPGP or ssh-keygen for SSH.*click Commit again/u,
    ],
    [
      "de",
      "recovery-required",
      /Git konnte diesen Commit nicht signieren\. Prüfe den Signaturschlüssel \(user\.signingKey\) und das Signaturformat \(gpg\.format\).*Stelle sicher, .*gpg für OpenPGP oder ssh-keygen für SSH.*Klicke danach erneut auf Commit/u,
    ],
    [
      "en",
      "failed",
      /Git could not sign this commit.*user\.signingKey.*gpg\.format.*gpg for OpenPGP or ssh-keygen for SSH.*click Commit again/u,
    ],
    [
      "de",
      "failed",
      /Git konnte diesen Commit nicht signieren\. Prüfe den Signaturschlüssel \(user\.signingKey\) und das Signaturformat \(gpg\.format\).*Stelle sicher, .*gpg für OpenPGP oder ssh-keygen für SSH.*Klicke danach erneut auf Commit/u,
    ],
  ] as const)(
    "announces signing setup and retry guidance in %s for %s",
    async (locale, status, copy) => {
      await loadLocaleMessages(locale);
      window.localStorage.setItem(I18N_STORAGE_KEY, locale);
      render(
        <I18nProvider>
          <MutationOutcome outcome={{ ...SIGNING_FAILURE, status }} error={null} />
        </I18nProvider>,
      );
      const guidance = await screen.findByText(copy);
      expect(guidance).toBeVisible();
      expect(guidance).toBe(screen.getByTestId("git-outcome-headline"));
      expect(guidance).toHaveRole(status === "failed" ? "alert" : "status");
      expect(screen.getByTestId("git-outcome")).not.toHaveTextContent("error: signature-failed");
    },
  );

  it.each([
    { actionKind: "push", status: "recovery-required", executionErrorCode: "signature-failed" },
    { actionKind: "commit", status: "succeeded", executionErrorCode: "signature-failed" },
    { actionKind: "commit", status: "approval-required", executionErrorCode: "signature-failed" },
    { actionKind: "commit", status: "blocked", executionErrorCode: "signature-failed" },
    { actionKind: "commit", status: "failed", executionErrorCode: "network-failure" },
  ] satisfies readonly Omit<GitMutationOutcome, "schemaVersion">[])(
    "preserves other mutation outcomes: $actionKind / $status / $executionErrorCode",
    (outcome) => {
      render(<MutationOutcome outcome={{ schemaVersion: "1", ...outcome }} error={null} />);
      expect(screen.getByTestId("git-outcome")).toHaveTextContent(
        `error: ${outcome.executionErrorCode}`,
      );
      expect(screen.getByTestId("git-outcome")).not.toHaveTextContent("signing key");
    },
  );

  it("keeps a transport error authoritative over a stale signing result", () => {
    render(<MutationOutcome outcome={SIGNING_FAILURE} error="Synthetic transport error" />);
    expect(screen.getByRole("alert")).toHaveTextContent("Synthetic transport error");
    expect(screen.queryByText(/signing key/u)).toBeNull();
  });
});

describe("Git operation running elsewhere (parallel Workbenches, 2026-12-12)", () => {
  it.each([
    [
      "en",
      "stage",
      /Another Git operation has this repository locked.*another Workbench.*try again/u,
    ],
    ["de", "commit", /Ein anderer Git-Vorgang hat dieses Repository.*anderen Workbench.*erneut/u],
  ] as const)("says in %s what to do after a %s conflict", async (locale, actionKind, copy) => {
    await loadLocaleMessages(locale);
    window.localStorage.setItem(I18N_STORAGE_KEY, locale);
    render(
      <I18nProvider>
        <MutationOutcome
          outcome={{
            schemaVersion: "1",
            actionKind,
            status: "failed",
            executionErrorCode: "conflict",
          }}
          error={null}
        />
      </I18nProvider>,
    );
    const guidance = await screen.findByText(copy);
    expect(guidance).toBe(screen.getByTestId("git-outcome-headline"));
    expect(guidance).toHaveRole("alert");
  });

  it.each(["merge", "push", "pr-update"] as const)(
    "keeps a %s conflict its own cause, never a busy repository",
    async (actionKind) => {
      await loadLocaleMessages("en");
      window.localStorage.setItem(I18N_STORAGE_KEY, "en");
      render(
        <I18nProvider>
          <MutationOutcome
            outcome={{
              schemaVersion: "1",
              actionKind,
              status: "failed",
              executionErrorCode: "conflict",
            }}
            error={null}
          />
        </I18nProvider>,
      );
      expect(await screen.findByTestId("git-outcome-headline")).not.toHaveTextContent(
        "Another Git operation",
      );
    },
  );

  it("adds no guidance to a conflict-free outcome", async () => {
    await loadLocaleMessages("en");
    window.localStorage.setItem(I18N_STORAGE_KEY, "en");
    render(
      <I18nProvider>
        <MutationOutcome
          outcome={{ schemaVersion: "1", actionKind: "stage", status: "succeeded" }}
          error={null}
        />
      </I18nProvider>,
    );
    expect(await screen.findByTestId("git-outcome-headline")).not.toHaveTextContent(
      "Another Git operation",
    );
  });
});
