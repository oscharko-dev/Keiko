import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { axe } from "jest-axe";
import type { ChatToolExchange } from "@oscharko-dev/keiko-contracts/bff-wire";
import type {
  CanonicalToolId,
  CatalogJsonObject,
} from "@oscharko-dev/keiko-contracts/runtime/governed-tool-catalog";
import { addGitHubPodRepository } from "@/lib/github-pods-api";
import { I18N_STORAGE_KEY, I18nProvider, loadLocaleMessages } from "@/lib/i18n";
import { loadOptionalWidgetMessages } from "@/lib/optional-widget-i18n";
import { JiraChatTools } from "./JiraChatTools";

vi.mock("@/lib/github-pods-api", async (original) => ({
  ...(await original<typeof import("@/lib/github-pods-api")>()),
  addGitHubPodRepository: vi.fn(),
}));

const POD_ID = "ce709380-30d3-4f4a-9c44-507157a34269";
const OUTSIDE_SCOPE = {
  operation: "github.pull-request",
  reason: "repository-outside-scope",
  scopeAdd: { podId: POD_ID, expectedRevision: 4, repository: "synthetic/outside" },
};
const identity = {
  schemaVersion: 1 as const,
  invocationId: "synthetic-result",
  toolRef: { canonicalId: "keiko.github.read" as CanonicalToolId, contractVersion: 1 },
  projectionDigest: null,
  effectStarted: false,
  metrics: { inputBytes: 25, outputBytes: 48, resultCount: 1, durationMs: 1 },
};
const call = {
  id: "github-read",
  name: "github_read",
  arguments: { number: 33 },
};

afterEach(() => {
  localStorage.removeItem(I18N_STORAGE_KEY);
  vi.resetAllMocks();
});

function readExchange(data: CatalogJsonObject): ChatToolExchange {
  return {
    call,
    result: {
      ...identity,
      status: "completed",
      reason: "none",
      page: { truncated: false, reason: "none", cursor: null },
      data,
    },
  };
}

function refusalExchange(
  data: CatalogJsonObject,
  canonicalId = identity.toolRef.canonicalId,
): ChatToolExchange {
  return {
    call,
    result: {
      ...identity,
      toolRef: { ...identity.toolRef, canonicalId },
      status: "failed",
      reason: "provider-reported-error",
      page: null,
      data,
    },
  };
}

function renderTranscript(
  exchange: ChatToolExchange,
  currentGitHubPodId?: string,
): ReturnType<typeof render> {
  return render(
    <I18nProvider>
      <JiraChatTools
        transcript={{ schemaVersion: 1, exchanges: [exchange] }}
        turnState="completed"
        currentGitHubPodId={currentGitHubPodId}
      />
    </I18nProvider>,
  );
}

describe("GitHub tool receipts in Chat history", () => {
  it.each([
    ["en", "GitHub pull request", "Files: 12", "Hidden content removed: 2"],
    ["de", "GitHub-Pull-Request", "Dateien: 12", "Verborgene Inhalte entfernt: 2"],
  ] as const)(
    "shows a readable, accessible result from stored data in %s",
    async (locale, title, count, hidden) => {
      await Promise.all([loadLocaleMessages(locale), loadOptionalWidgetMessages(locale)]);
      localStorage.setItem(I18N_STORAGE_KEY, locale);
      const exchange = readExchange({
        operation: "github.pull-request",
        outcome: "succeeded",
        repository: "synthetic/review",
        hiddenContentCount: 2,
        truncated: true,
        nativeRefused: false,
        items: [
          {
            number: 33,
            title: "Synthetic review",
            state: "open",
            url: "https://github.com/synthetic/review/pull/33",
            fileCount: 12,
            text: "<img src=broken onerror=alert(1)>",
          },
        ],
      });
      const mounted = renderTranscript(exchange);
      mounted.unmount();
      const { container } = renderTranscript(exchange);
      const card = within(screen.getByRole("region", { name: title }));
      const link = card.getByRole("link", { name: /#33 Synthetic review/u });
      expect(link).toHaveAttribute("href", "https://github.com/synthetic/review/pull/33");
      expect(link).toHaveAttribute("rel", "noopener noreferrer");
      expect(card.getByText(hidden)).toBeVisible();
      expect(card.getByText(new RegExp(count, "u"))).toBeVisible();
      expect(card.getByText("<img src=broken onerror=alert(1)>")).toBeVisible();
      expect(container.querySelector("img")).toBeNull();
      expect(await axe(container)).toHaveNoViolations();
    },
  );

  it("names a refused combined diff and the individual-file fallback", () => {
    renderTranscript(
      refusalExchange({
        operation: "github.pull-request-diff",
        reason: "github-diff-unavailable",
        nativeRefused: true,
      }),
    );
    const card = within(screen.getByRole("region", { name: "Combined GitHub diff" }));
    expect(card.getByText(/^GitHub refused the combined diff.*individual file/u)).toBeVisible();
  });

  it("withholds unverified link shapes and identifies a partial list", () => {
    renderTranscript(
      readExchange({
        operation: "github.pull-requests",
        repository: "synthetic/review",
        items: [{ number: 5, title: "Another pull request", url: "javascript:alert(1)" }],
        nextPage: 2,
        truncated: true,
      }),
    );
    const card = within(screen.getByRole("region", { name: "GitHub pull requests" }));
    expect(card.getByText(/More results are available/u)).toBeVisible();
    expect(card.queryByRole("link")).toBeNull();
  });

  it("reports a trimmed patch separately from additional file pages", () => {
    renderTranscript(
      readExchange({
        operation: "github.pull-request-files",
        repository: "synthetic/review",
        items: [
          { path: "synthetic/trimmed.txt", patch: "+partial", patchState: "trimmed" },
          { path: "synthetic/complete.txt", patch: "+complete", patchState: "provided" },
        ],
        nextPage: 2,
        truncated: true,
      }),
    );
    const card = within(screen.getByRole("region", { name: "Changed files" }));
    expect(card.getByText("Only this page is shown. More results are available.")).toBeVisible();
    const notice = "Some results or text were omitted to keep the read within its limit.";
    const [trimmed, complete] = card.getAllByRole("listitem");
    if (trimmed === undefined || complete === undefined) throw new Error("Missing file result");
    expect(within(trimmed).getByText(notice)).toBeVisible();
    expect(within(complete).queryByText(notice)).toBeNull();
  });

  it("only sends the server-bound scope-add request after a human click", async () => {
    vi.mocked(addGitHubPodRepository).mockResolvedValue({
      status: "failed",
      reason: "repository-unavailable",
    });
    const user = userEvent.setup();
    const forged = renderTranscript(
      refusalExchange(OUTSIDE_SCOPE, "keiko.mcp.call" as CanonicalToolId),
      POD_ID,
    );
    expect(screen.queryByRole("button", { name: /Add synthetic\/outside/u })).toBeNull();
    forged.unmount();
    renderTranscript(refusalExchange(OUTSIDE_SCOPE), POD_ID);
    const action = screen.getByRole("button", { name: "Add synthetic/outside to the GitHub Pod" });
    expect(addGitHubPodRepository).not.toHaveBeenCalled();
    await user.click(action);
    expect(addGitHubPodRepository).toHaveBeenCalledExactlyOnceWith(
      { id: POD_ID, revision: 4 },
      "synthetic/outside",
    );
    expect(await screen.findByRole("alert")).toBeVisible();
  });

  it.each([
    ["disconnected", undefined],
    ["rebound", "b3faec82-ff17-4ade-9852-0fc0e97db6a0"],
  ] as const)("keeps the refusal readable and removes the action after the Pod is %s", (_, pod) => {
    renderTranscript(refusalExchange(OUTSIDE_SCOPE), pod);
    const card = within(screen.getByRole("region", { name: "GitHub pull request" }));
    expect(card.getByText("This repository is outside the GitHub Pod's scope.")).toBeVisible();
    expect(card.queryByRole("button", { name: /Add synthetic\/outside/u })).toBeNull();
    expect(addGitHubPodRepository).not.toHaveBeenCalled();
  });
});
