import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { axe } from "jest-axe";
import {
  GITHUB_CONNECTION_FAILURE_REASONS,
  type GitHubConnectionVerificationFailure,
  type GitHubConnectionView,
  type GitHubPodView,
} from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import {
  listGitHubConnections,
  removeGitHubConnection,
  saveGitHubConnection,
} from "@/lib/github-connectors-api";
import { listGitHubPods } from "@/lib/github-pods-api";
import { I18N_STORAGE_KEY, I18nProvider, loadLocaleMessages, type Locale } from "@/lib/i18n";
import { loadOptionalWidgetMessages } from "@/lib/optional-widget-i18n";
import { GitHubConnectionsSettings } from "./GitHubConnectionsSettings";
import messages from "./settings-i18n.messages.json";

vi.mock("@/lib/github-connectors-api", () => ({
  listGitHubConnections: vi.fn(),
  removeGitHubConnection: vi.fn(),
  saveGitHubConnection: vi.fn(),
  verifyGitHubConnection: vi.fn(),
}));

vi.mock("@/lib/github-pods-api", async (original) => ({
  ...(await original<typeof import("@/lib/github-pods-api")>()),
  listGitHubPods: vi.fn(),
}));

const ACCOUNT: GitHubConnectionView = {
  id: "github:96924d6e-cd92-43a8-9625-a3d338a30767",
  generation: 1,
  deployment: "github-com",
  baseUrl: "https://github.com",
  accountLogin: "fixture-alex",
  verifiedAt: 1,
  permissions: { state: "not-yet-verified" },
};
const CLASSIC_ACCOUNT: GitHubConnectionView = {
  ...ACCOUNT,
  id: "github:96924d6e-cd92-43a8-9625-a3d338a30768",
  accountLogin: "fixture-jo",
  permissions: { state: "classic-scopes-observed", scopes: [] },
};
const TOKEN = "synthetic-settings-password";
const LABELS = {
  en: { url: "Base URL", token: "API token" },
  de: { url: "Basis-URL", token: "API-Token" },
} as const;

function failure(
  reason: GitHubConnectionVerificationFailure["reason"],
): GitHubConnectionVerificationFailure {
  if (reason === "missing-permission")
    return { status: "failed", reason, permissions: ["pull_requests"] };
  if (reason === "secondary-rate-limit") return { status: "failed", reason, retryAfterSeconds: 30 };
  if (reason === "primary-rate-limit") return { status: "failed", reason, resetAt: 1900000000 };
  return { status: "failed", reason };
}

async function renderLocale(locale: Locale): Promise<ReturnType<typeof render>> {
  await Promise.all([loadLocaleMessages(locale), loadOptionalWidgetMessages(locale)]);
  localStorage.setItem(I18N_STORAGE_KEY, locale);
  return render(
    <I18nProvider>
      <GitHubConnectionsSettings />
    </I18nProvider>,
  );
}

function pod(id: string, connection: GitHubConnectionView): GitHubPodView {
  return {
    id,
    displayName: "Fixture Pod",
    connection: { id: connection.id, generation: connection.generation },
    connectionCurrent: true,
    revision: 1,
    generation: 1,
    repositories: [],
    defaultRepositoryId: 1,
    templateSource: { kind: "repository" },
  };
}

beforeEach(() => {
  vi.mocked(listGitHubConnections).mockResolvedValue({ connections: [ACCOUNT] });
  vi.mocked(listGitHubPods).mockResolvedValue([]);
});

afterEach(() => {
  vi.resetAllMocks();
  localStorage.removeItem(I18N_STORAGE_KEY);
});

describe("GitHub connections in Settings", () => {
  it("uses the established primary, ghost and danger button styles", async () => {
    render(<GitHubConnectionsSettings />);
    const row = (await screen.findByRole("heading", { name: ACCOUNT.accountLogin })).closest(
      "article",
    );
    if (row === null) throw new Error("Missing GitHub connection");
    const edit = within(row).getByRole("button", { name: /Edit connection/u });
    expect(within(row).getByRole("button", { name: /Remove connection/u })).toHaveClass(
      "lk-btn-danger",
    );
    fireEvent.click(edit);
    expect(screen.getByRole("button", { name: "Verify and save" })).toHaveClass("lk-btn-primary");
    expect(screen.getByRole("button", { name: "Cancel" })).toHaveClass("lk-btn-ghost");
  });

  it("only removes a connection after showing its account and affected Pod count", async () => {
    vi.mocked(listGitHubPods).mockResolvedValue([
      pod("pod-a", ACCOUNT),
      pod("pod-b", ACCOUNT),
      pod("other-pod", CLASSIC_ACCOUNT),
    ]);
    render(<GitHubConnectionsSettings />);
    fireEvent.click(await screen.findByRole("button", { name: /Remove connection/u }));
    expect(removeGitHubConnection).not.toHaveBeenCalled();
    const dialog = await screen.findByRole("alertdialog", { name: /fixture-alex/u });
    expect(
      await within(dialog).findByText(/Linked GitHub Pods will lose access \(2\)/u),
    ).toBeVisible();
    fireEvent.click(within(dialog).getByRole("button", { name: /Remove connection/u }));
    expect(removeGitHubConnection).toHaveBeenCalledExactlyOnceWith(ACCOUNT);
  });

  it("reports an unavailable Pod count while keeping confirmed removal available", async () => {
    vi.mocked(listGitHubPods).mockRejectedValueOnce(new Error("Synthetic Pod catalog failure"));
    vi.mocked(removeGitHubConnection).mockResolvedValue({ ok: true });
    const user = userEvent.setup();
    await renderLocale("en");
    await user.click(
      await screen.findByRole("button", { name: /Remove connection for fixture-alex/u }),
    );
    const dialog = screen.getByRole("alertdialog", { name: /fixture-alex/u });
    expect(await within(dialog).findByText(/Could not determine which GitHub Pods/u)).toBeVisible();
    const remove = within(dialog).getByRole("button", { name: "Remove connection" });
    expect(remove).toBeEnabled();
    expect(removeGitHubConnection).not.toHaveBeenCalled();
    await user.click(remove);
    expect(removeGitHubConnection).toHaveBeenCalledExactlyOnceWith(ACCOUNT);
  });

  it("names zero linked Pods and restores trigger focus after Escape without removing", async () => {
    const user = userEvent.setup();
    await renderLocale("en");
    const triggerName = /Remove connection for fixture-alex/u;
    const trigger = await screen.findByRole("button", { name: triggerName });
    await user.click(trigger);
    const dialog = screen.getByRole("alertdialog", { name: /fixture-alex/u });
    expect(await within(dialog).findByText("No GitHub Pods use this connection.")).toBeVisible();
    expect(within(dialog).getByRole("button", { name: "Cancel" })).toHaveFocus();
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole("button", { name: triggerName })).toHaveFocus());
    expect(removeGitHubConnection).not.toHaveBeenCalled();
  });

  describe.each(["en", "de"] as const)("in %s", (locale) => {
    it.each(
      GITHUB_CONNECTION_FAILURE_REASONS.filter((reason) => reason !== "repository-unavailable"),
    )("clears the token and localizes %s", async (reason) => {
      vi.mocked(saveGitHubConnection).mockResolvedValue(failure(reason));
      const { container } = await renderLocale(locale);
      await screen.findByRole("heading", { name: ACCOUNT.accountLogin });
      const input = screen.getByLabelText(LABELS[locale].token);
      fireEvent.change(screen.getByLabelText(LABELS[locale].url), {
        target: { value: ACCOUNT.baseUrl },
      });
      fireEvent.change(input, { target: { value: TOKEN } });
      fireEvent.click(
        screen.getByRole("button", { name: messages["settings.github.save"][locale] }),
      );
      const alert = await screen.findByRole("alert");
      expect(alert).toHaveTextContent(messages[`settings.github.failure.${reason}`][locale]);
      expect(input).toHaveValue("");
      expect(container).not.toHaveTextContent(TOKEN);
      expect(container).not.toHaveTextContent("secretRef");
      if (reason === "missing-permission") expect(alert).toHaveTextContent("pull_requests");
      if (reason === "secondary-rate-limit") expect(alert).toHaveTextContent("30");
      expect(saveGitHubConnection).toHaveBeenCalledExactlyOnceWith(
        ACCOUNT.baseUrl,
        TOKEN,
        undefined,
      );
    });

    it("names row actions, unknown permissions, a scope-free classic token and a reported expiry", async () => {
      const expiry = "2034-05-04T12:00:00Z";
      vi.mocked(listGitHubConnections).mockResolvedValue({
        connections: [{ ...ACCOUNT, expiresAt: expiry }, CLASSIC_ACCOUNT],
      });
      const { container } = await renderLocale(locale);
      await screen.findByRole("heading", { name: ACCOUNT.accountLogin });
      for (const account of [ACCOUNT, CLASSIC_ACCOUNT]) {
        const row = screen.getByRole("heading", { name: account.accountLogin }).closest("article");
        if (row === null) throw new Error("Missing GitHub connection");
        expect(
          within(row).getAllByRole("button", { name: new RegExp(account.accountLogin, "u") }),
        ).toHaveLength(3);
      }
      expect(
        screen.getByText(messages["settings.github.permissions.unknown"][locale]),
      ).toBeVisible();
      expect(
        screen.getByText(
          locale === "en"
            ? "GitHub reported no classic token scopes."
            : "GitHub hat keine Berechtigungsbereiche für das klassische Token gemeldet.",
        ),
      ).toBeVisible();
      expect(screen.getAllByText(/2034/u)).toHaveLength(1);
      expect(await axe(container)).toHaveNoViolations();
    });
  });
});
