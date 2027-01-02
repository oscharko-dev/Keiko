import { deferred } from "@/app/memoriaviva/components/__tests__/test-support";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { axe } from "jest-axe";
import type { ChatToolExchange } from "@oscharko-dev/keiko-contracts/bff-wire";
import type {
  CanonicalToolId,
  CatalogJsonObject,
} from "@oscharko-dev/keiko-contracts/runtime/governed-tool-catalog";
import { activityLogOperationSchema } from "@oscharko-dev/keiko-contracts/runtime/observability";
import { GITHUB_WRITE_LABELS, gitHubResultView } from "./github-result-view";
import { ApiError } from "@/lib/api-shared-primitives";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import { requestCodingAppSessionReinspection } from "@/lib/coding-app-session-client";
import {
  addGitHubPodRepository,
  GITHUB_CONNECTORS_CHANGED_EVENT,
  listGitHubPods,
} from "@/lib/github-pods-api";
import { I18N_STORAGE_KEY, I18nProvider, loadLocaleMessages } from "@/lib/i18n";
import { loadOptionalWidgetMessages } from "@/lib/optional-widget-i18n";
import { OPTIONAL_WIDGET_DE_MESSAGES } from "@/lib/i18n-messages.optional.de";
import { OPTIONAL_WIDGET_EN_MESSAGES } from "@/lib/i18n-messages.optional.en";
import { GitHubReviewConfirmation } from "./GitHubReviewConfirmation";
import { JiraChatTools } from "./JiraChatTools";

vi.mock("@/lib/client-diagnostics", async (original) => ({
  ...(await original<typeof import("@/lib/client-diagnostics")>()),
  reportClientDiagnostic: vi.fn(),
}));
vi.mock("@/lib/coding-app-session-client", async (original) => ({
  ...(await original<typeof import("@/lib/coding-app-session-client")>()),
  requestCodingAppSessionReinspection: vi.fn(),
}));
vi.mock("@/lib/github-pods-api", async (original) => ({
  ...(await original<typeof import("@/lib/github-pods-api")>()),
  addGitHubPodRepository: vi.fn(),
  listGitHubPods: vi.fn(),
}));
vi.mock("./context/ChatSessionContext", async (original) => ({
  ...(await original<typeof import("./context/ChatSessionContext")>()),
  useOptionalChatSessionCatalog: (): { readonly loading: boolean } => ({
    loading: sessionLoading(),
  }),
  useOptionalChatSessionActions: (): { readonly sendMessage: typeof sendMessage } => ({
    sendMessage,
  }),
}));

const sendMessage = vi.fn();
const sessionLoading = vi.fn(() => false);

const POD_ID = "ce709380-30d3-4f4a-9c44-507157a34269";
const CURRENT_POD = {
  id: POD_ID,
  displayName: "Fixture Pod",
  revision: 5,
  generation: 1,
  connection: { id: "fixture-connection", generation: 1 },
  connectionCurrent: true,
  repositories: [],
  defaultRepositoryId: 1,
  templateSource: { kind: "repository" },
} as const;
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

interface ResultFixture {
  readonly operation: string;
  readonly title: readonly [string, string];
  readonly item: CatalogJsonObject;
  readonly facts: readonly (readonly [string, string])[];
}

const RESULT_FIXTURES: readonly ResultFixture[] = [
  {
    operation: "github.issue",
    title: ["GitHub issue", "GitHub-Issue"],
    item: {
      number: 33,
      title: "Test",
      labels: ["design"],
      assignees: ["fixture"],
      milestone: "Winter",
    },
    facts: [
      ["Labels: design", "Labels: design"],
      ["Assignees: fixture", "Zuständige: fixture"],
      ["Milestone: Winter", "Meilenstein: Winter"],
    ],
  },
  {
    operation: "github.search-code",
    title: ["GitHub code search", "GitHub-Codesuche"],
    item: { path: "lib/synthetic.ts" },
    facts: [["lib/synthetic.ts", "lib/synthetic.ts"]],
  },
  {
    operation: "github.pull-request",
    title: ["GitHub pull request", "GitHub-Pull-Request"],
    item: { number: 33, state: "open", fileCount: 2 },
    facts: [
      ["Open", "Offen"],
      ["Files: 2", "Dateien: 2"],
    ],
  },
  {
    operation: "github.pull-requests",
    title: ["GitHub pull requests", "GitHub-Pull-Requests"],
    item: { number: 33, state: "closed" },
    facts: [["Closed", "Geschlossen"]],
  },
  {
    operation: "github.review-queue",
    title: [
      "GitHub pull requests awaiting your review",
      "GitHub-Pull-Requests, die auf dein Review warten",
    ],
    item: { number: 33, state: "open", draft: true },
    facts: [["Draft", "Entwurf"]],
  },
  {
    operation: "github.pull-request-diff",
    title: ["Combined GitHub diff", "Kombinierter GitHub-Diff"],
    item: { patch: "+a synthetic change" },
    facts: [["Show diff", "Diff anzeigen"]],
  },
  {
    operation: "github.pull-request-commits",
    title: ["Pull request commits", "Commits des Pull Requests"],
    item: { commit: "a".repeat(40), text: "Fixture commit message" },
    facts: [["Fixture commit message", "Fixture commit message"]],
  },
  {
    operation: "github.pull-request-files",
    title: ["Changed files", "Geänderte Dateien"],
    item: { path: "tracked.txt", additions: 3, deletions: 1, patchState: "omitted" },
    facts: [
      ["Added: 3", "Hinzugefügt: 3"],
      ["Removed: 1", "Entfernt: 1"],
    ],
  },
  {
    operation: "github.content",
    title: ["File at the reviewed commit", "Datei im geprüften Commit"],
    item: { path: "tracked.txt", type: "file", text: "Synthetic file", byteCount: 14 },
    facts: [
      ["14 bytes", "14 Byte"],
      ["Synthetic file", "Synthetic file"],
    ],
  },
  {
    operation: "github.compare",
    title: ["Commit comparison", "Commit-Vergleich"],
    item: { path: "tracked.txt", additions: 4, deletions: 2, patch: "+other change" },
    facts: [
      ["Added: 4", "Hinzugefügt: 4"],
      ["Removed: 2", "Entfernt: 2"],
    ],
  },
  {
    operation: "github.check-runs",
    title: ["GitHub checks", "GitHub-Checks"],
    item: { id: "501", name: "Fixture check", status: "completed", conclusion: "failure" },
    facts: [
      ["Failed", "Fehlgeschlagen"],
      ["Fixture check", "Fixture check"],
    ],
  },
  {
    operation: "github.commit-status",
    title: ["Commit statuses", "Commit-Status"],
    item: { id: "502", state: "success" },
    facts: [["Passed", "Bestanden"]],
  },
  {
    operation: "github.reviews",
    title: ["GitHub reviews", "GitHub-Reviews"],
    item: { id: "503", state: "CHANGES_REQUESTED", text: "Fixture review" },
    facts: [["Changes requested", "Änderungen angefordert"]],
  },
  {
    operation: "github.pending-review",
    title: ["Pending GitHub review", "Ausstehendes GitHub-Review"],
    item: { id: "504", state: "PENDING" },
    facts: [["Pending", "Ausstehend"]],
  },
  {
    operation: "github.review-comments",
    title: ["Inline review comments", "Inline-Review-Kommentare"],
    item: { id: "505", line: 42, text: "Fixture inline comment" },
    facts: [["Line 42", "Zeile 42"]],
  },
  {
    operation: "github.issue-comments",
    title: ["Pull request comments", "Pull-Request-Kommentare"],
    item: { id: "506", text: "Fixture conversation comment" },
    facts: [["Fixture conversation comment", "Fixture conversation comment"]],
  },
  {
    operation: "github.release-by-tag",
    title: ["GitHub release by tag", "GitHub-Release zum Tag"],
    item: { id: "501", name: "v1.2.0", title: "Release 1.2.0", draft: false },
    facts: [
      ["Tag v1.2.0", "Tag v1.2.0"],
      ["Release ID 501", "Release-ID 501"],
    ],
  },
  {
    operation: "github.release-assets",
    title: ["Files of a GitHub release", "Dateien eines GitHub-Releases"],
    item: { id: "7001", name: "keiko.tgz", byteCount: 14, digest: `sha256:${"d".repeat(64)}` },
    facts: [
      ["14 bytes", "14 Byte"],
      ["Checksum sha256:dddddddddddd…", "Prüfsumme sha256:dddddddddddd…"],
    ],
  },
  {
    operation: "github.release-notes",
    title: ["Generated release notes", "Erzeugte Release-Notizen"],
    item: { title: "Release 1.3.0", text: "What changed in 1.3.0" },
    facts: [["What changed in 1.3.0", "What changed in 1.3.0"]],
  },
  {
    operation: "github.review-threads",
    title: ["GitHub review threads", "GitHub-Review-Threads"],
    item: { id: "PRRT_fixture", resolved: false, line: 9, commentCount: 3 },
    facts: [
      ["Unresolved", "Unerledigt"],
      ["Line 9", "Zeile 9"],
      ["Comments: 3", "Kommentare: 3"],
    ],
  },
];

afterEach(() => {
  localStorage.removeItem(I18N_STORAGE_KEY);
  // The diff window remembers the layout a person chose; a test must not inherit another's.
  localStorage.removeItem("keiko.githubDiff.layout");
  vi.resetAllMocks();
});

const PARTIAL_DIFF =
  "Only a part of this diff is shown. The rest was left out to stay within the limit.";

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

it("shows a verified change only for the write dispatcher's completed readback", () => {
  const read = readExchange({
    operation: "github.create-issue",
    outcome: "completed",
    number: 3,
    repository: "fixture/project",
  });
  if (read.result === undefined) throw new Error("Missing synthetic result");
  const write: ChatToolExchange = {
    call: { ...call, name: "github_write" },
    result: {
      ...read.result,
      toolRef: { ...identity.toolRef, canonicalId: "keiko.github.write" as CanonicalToolId },
    },
  };
  const rendered = renderTranscript(write);
  expect(screen.getByText("Change verified on GitHub for #3.")).toBeVisible();
  rendered.unmount();
  renderTranscript(read);
  expect(screen.queryByText("Change verified on GitHub for #3.")).toBeNull();
});

it("tells the person when GitHub's request limit resets, in their locale", () => {
  const resetAt = 1_900_000_000;
  renderTranscript(
    refusalExchange({
      operation: "github.pull-requests",
      outcome: "refused",
      reason: "primary-rate-limit",
      resetAt,
    }),
  );
  const time = new Date(resetAt * 1000).toLocaleString("en", {
    dateStyle: "medium",
    timeStyle: "short",
  });
  expect(screen.getByText(`The limit resets at ${time}.`)).toBeVisible();
});

it("tells the person how long to wait when GitHub only reported a delay", () => {
  renderTranscript(
    refusalExchange({
      operation: "github.pull-requests",
      outcome: "refused",
      reason: "secondary-rate-limit",
      retryAfterSeconds: 90,
    }),
  );
  expect(screen.getByText("Try again in 90 seconds.")).toBeVisible();
});

it("shows no wait for a refusal that is not a rate limit, even with timing fields", () => {
  renderTranscript(
    refusalExchange({
      operation: "github.pull-requests",
      outcome: "refused",
      reason: "github-unavailable",
      retryAfterSeconds: 90,
      resetAt: 1_900_000_000,
    }),
  );
  expect(screen.getByText(/problem on its side/u)).toBeVisible();
  expect(screen.queryByText(/resets at|Try again in 90/u)).toBeNull();
});

it.each([
  ["ip-allow-list-blocked", /allow it/u],
  ["sso-authorization-required", /Configure SSO/u],
])("explains the %s refusal with its next step", (reason, text) => {
  renderTranscript(
    refusalExchange({ operation: "github.pull-requests", outcome: "refused", reason }),
  );
  expect(screen.getByText(text)).toBeVisible();
});

it.each([
  ["github_read", identity.toolRef.canonicalId],
  ["github_write", "keiko.github.write" as CanonicalToolId],
])("does not blame the repository when GitHub found no such target (%s)", (name, canonicalId) => {
  const operation = name === "github_write" ? "github.comment-issue" : "github.pull-request";
  const refused = refusalExchange(
    { operation, outcome: "refused", reason: "github-target-not-found" },
    canonicalId,
  );
  renderTranscript({ ...refused, call: { ...call, name } });
  expect(screen.getByText(/GitHub did not find this\. It does not exist, or/u)).toBeVisible();
  expect(screen.queryByText(/cannot reach this repository/u)).toBeNull();
});

it("presents only the verified merge blockers in plain language", () => {
  const refused = refusalExchange(
    {
      operation: "github.merge-pull-request",
      outcome: "refused",
      reason: "merge-blocked",
      blockers: ["approvals-missing", "conflicts", "synthetic unknown blocker"],
    },
    "keiko.github.write" as CanonicalToolId,
  );
  renderTranscript({ ...refused, call: { ...call, name: "github_write" } });
  expect(screen.getByText("Required approvals are missing.")).toBeVisible();
  expect(screen.getByText("The branches have merge conflicts.")).toBeVisible();
  expect(screen.queryByText("synthetic unknown blocker")).toBeNull();
});

it("gives every registered GitHub write refusal an explicit or shared read explanation", () => {
  for (const operation of Object.keys(GITHUB_WRITE_LABELS)) {
    const reasons = activityLogOperationSchema(operation)?.fields.reason?.values;
    if (!reasons?.length) throw new Error(`Missing refusal vocabulary for ${operation}`);
    for (const reason of reasons) {
      const row = refusalExchange(
        { operation, outcome: "refused", reason },
        "keiko.github.write" as CanonicalToolId,
      );
      const hint = gitHubResultView({
        ...row,
        call: { ...call, name: "github_write" },
      })?.refusalHint;
      expect(hint, `${operation}: ${reason}`).toBeDefined();
      expect(hint, `${operation}: ${reason}`).not.toBe("githubChange.cannotVerify");
    }
  }
});

const WRITE_REFUSAL_COPY = [
  [
    ["removal-preview-sensitive"],
    [
      "milestone title may contain a credential",
      "Meilensteintitel könnte einen Zugangsschlüssel enthalten",
    ],
  ],
  [
    ["approval-expired", "approval-stale"],
    ["approval is no longer valid", "Bestätigung ist nicht mehr gültig"],
  ],
  [
    ["confirmation-conflict", "confirmation-unavailable"],
    ["could not obtain confirmation", "konnte keine Bestätigung einholen"],
  ],
  [["invalid-arguments"], ["did not send the change", "hat die Änderung nicht gesendet"]],
  [
    ["merge-rejected", "review-rejected"],
    ["GitHub rejected the change", "GitHub hat die Änderung abgelehnt"],
  ],
  [["storage-unavailable"], ["local record", "lokalen Eintrag"]],
  [
    ["confirmation-declined", "confirmation-declined-earlier"],
    ["The change was declined.", "Die Änderung wurde abgelehnt."],
  ],
  [
    ["authorization-changed", "connection-changed"],
    [
      "GitHub connection or its permissions changed",
      "GitHub-Verbindung oder ihre Berechtigungen haben sich geändert",
    ],
  ],
  [
    ["access-forbidden", "missing-permission"],
    ["GitHub denied access", "GitHub hat den Zugriff auf die Änderung verweigert"],
  ],
  [
    ["future-write-refusal"],
    ["could not verify the change", "konnte die Änderung nicht verifizieren"],
  ],
] as const;

it.each([
  ["en", 0],
  ["de", 1],
] as const)(
  "describes write refusals without claiming a read failed in %s",
  async (locale, index) => {
    window.localStorage.setItem(I18N_STORAGE_KEY, locale);
    try {
      await loadLocaleMessages(locale);
      await loadOptionalWidgetMessages(locale);
      for (const [reasons, wording] of WRITE_REFUSAL_COPY) {
        for (const reason of reasons) {
          const result = refusalExchange(
            { operation: "github.merge-pull-request", outcome: "refused", reason },
            "keiko.github.write" as CanonicalToolId,
          );
          const view = renderTranscript({ ...result, call: { ...call, name: "github_write" } });
          expect(screen.getByText(wording[index], { exact: false })).toBeVisible();
          view.unmount();
        }
      }
    } finally {
      window.localStorage.removeItem(I18N_STORAGE_KEY);
    }
  },
);

it.each([
  ["en", "Searched 8 of 12 repositories.", "Wait 14 seconds before continuing this search."],
  ["de", "8 von 12 Repositorys durchsucht.", "Warte 14 Sekunden, bevor du diese Suche fortsetzt."],
] as const)(
  "shows Pod search coverage and the local wait in %s",
  async (locale, progress, wait) => {
    window.localStorage.setItem(I18N_STORAGE_KEY, locale);
    try {
      await loadLocaleMessages(locale);
      await loadOptionalWidgetMessages(locale);
      const data = {
        operation: "github.search-code",
        searchedRepositories: 8,
        totalRepositories: 12,
      };
      const complete = renderTranscript(readExchange(data));
      expect(screen.getByText(progress)).toBeVisible();
      expect(screen.queryByText(wait)).toBeNull();
      complete.unmount();
      renderTranscript(
        refusalExchange({ ...data, reason: "search-window-limit", retryAfterSeconds: 14 }),
      );
      expect(screen.getByText(progress)).toBeVisible();
      expect(screen.getByText(wait)).toBeVisible();
    } finally {
      window.localStorage.removeItem(I18N_STORAGE_KEY);
    }
  },
);

it("continues only a saved, explicitly paused Pod search using its server-minted cursor", async () => {
  const cursor = "pod-" + "a".repeat(32) + "-8-1";
  const data = {
    operation: "github.search-code",
    repository: "fixture/project",
    truncated: true,
    nextCursor: cursor,
    reason: "search-window-limit",
    retryAfterSeconds: 14,
    searchedRepositories: 8,
    totalRepositories: 12,
  };
  const failed = renderTranscript(refusalExchange({ ...data, reason: "access-forbidden" }), POD_ID);
  expect(screen.queryByRole("button", { name: "Show more GitHub results" })).toBeNull();
  failed.unmount();
  sendMessage.mockResolvedValue({ status: "completed" });
  renderTranscript(refusalExchange(data), POD_ID);
  const more = screen.getByRole("button", { name: "Show more GitHub results" });
  let answered!: () => void;
  sendMessage.mockReturnValueOnce(
    new Promise((resolve) => {
      answered = (): void => resolve({ status: "completed" });
    }),
  );
  await userEvent.click(more);
  expect(sendMessage).toHaveBeenCalledWith(
    expect.objectContaining({
      text: expect.stringContaining("[github-continue:synthetic-result:cursor=" + cursor + "]"),
    }),
  );
  // Busy, not natively disabled: it keeps the focus and a second press sends nothing.
  expect(more).toHaveAttribute("aria-disabled", "true");
  expect(more).toHaveAttribute("aria-busy", "true");
  expect(more).toHaveFocus();
  await userEvent.click(more);
  expect(sendMessage).toHaveBeenCalledTimes(1);
  await act(async () => answered());
});

const FOLDER_WITH_BACKTICK = "src/version`_draft_";
const FOLDER_CODE_SPAN = "``" + FOLDER_WITH_BACKTICK + "``";

it("keeps a GitHub folder name literal in the review summary", () => {
  renderTranscript(
    readExchange({
      operation: "github.review-summary",
      repository: "fixture/project",
      number: 33,
      outcome: "succeeded",
      factBlock: `Folders: ${FOLDER_CODE_SPAN}`,
    }),
  );
  const card = screen.getByRole("region", { name: "Pull request summary" });
  expect(within(card).getByText(FOLDER_WITH_BACKTICK, { selector: "code" })).toBeVisible();
  const risks = within(card).getByRole("region", { name: "Verified risks" });
  expect(within(risks).getByText("No risk with linked evidence was named.")).toBeVisible();
});

it("links each GitHub file and check named by the summary evidence to its canonical target", async () => {
  const user = userEvent.setup();
  const pull = "https://github.com/fixture/project/pull/33";
  const hash = "a".repeat(64);
  const file = `${pull}/files#diff-${hash}`;
  const check = `${pull}/checks?check_run_id=14`;
  renderTranscript(
    readExchange({
      operation: "github.review-summary",
      repository: "fixture/project",
      number: 33,
      summaryUrl: pull,
      outcome: "succeeded",
      factBlock: "Checks are failing.",
      evidence: [
        { id: `file-${hash}`, label: "src/review.ts", href: file },
        { id: "run-14", label: "Browser checks", href: check },
        {
          id: "run-15",
          label: "Unrelated check",
          href: "https://example.invalid/checks?check_run_id=15",
        },
      ],
    }),
  );
  const card = screen.getByRole("region", { name: "Pull request summary" });
  const details = within(card).getByText("Sources", { selector: "summary" });
  details.focus();
  await user.keyboard("{Enter}");
  expect(within(card).getByRole("link", { name: /src\/review.ts/u })).toHaveAttribute("href", file);
  expect(within(card).getByRole("link", { name: /Browser checks/u })).toHaveAttribute(
    "href",
    check,
  );
  expect(within(card).queryByRole("link", { name: /Unrelated check/u })).toBeNull();
});

it("replaces the first fact card with the annotated summary for the same revision", () => {
  const pull = "https://github.com/fixture/project/pull/33";
  const data = {
    operation: "github.review-summary",
    repository: "fixture/project",
    number: 33,
    revision: "a".repeat(40),
    summaryPage: 1,
    summaryUrl: pull,
    outcome: "succeeded",
    factBlock: "GitHub reports no checks.",
  };
  const first = readExchange(data);
  const annotation = readExchange({
    ...data,
    riskStatements: [
      {
        text: "Routing needs a closer look.",
        links: [
          {
            id: "file-" + "c".repeat(64),
            label: "src/app/[id]/page.tsx",
            href: pull + "/files#diff-" + "c".repeat(64),
          },
        ],
      },
    ],
    omittedRisks: 1,
  });
  render(
    <I18nProvider>
      <JiraChatTools
        transcript={{
          schemaVersion: 1,
          exchanges: [
            first,
            { ...annotation, call: { ...annotation.call, id: "risk-annotation" } },
          ],
        }}
        turnState="completed"
      />
    </I18nProvider>,
  );
  const summary = screen.getByRole("region", { name: "Pull request summary" });
  expect(within(summary).getByText("GitHub reports no checks.")).toBeVisible();
  const risks = within(summary).getByRole("region", { name: "Verified risks" });
  expect(within(risks).getByText("Routing needs a closer look.")).toBeVisible();
  expect(within(risks).getByRole("link", { name: /src\/app\/\[id\]\/page\.tsx/u })).toHaveAttribute(
    "href",
    pull + "/files#diff-" + "c".repeat(64),
  );
  expect(
    within(risks).getByText("Keiko left out risk statements without verifiable links (1)."),
  ).toBeVisible();
  expect(within(risks).queryByText("No risk with linked evidence was named.")).toBeNull();
});

it("keeps a later fact read visible after an annotation for the same revision", () => {
  const data = {
    operation: "github.review-summary",
    repository: "fixture/project",
    number: 33,
    revision: "a".repeat(40),
    summaryPage: 1,
    summaryUrl: "https://github.com/fixture/project/pull/33",
    outcome: "succeeded",
  };
  const annotation = readExchange({
    ...data,
    factBlock: "All checks passed.",
    riskStatements: [],
    omittedRisks: 0,
  });
  const refresh = readExchange({ ...data, factBlock: "A deployment check failed." });
  render(
    <I18nProvider>
      <JiraChatTools
        transcript={{
          schemaVersion: 1,
          exchanges: [annotation, { ...refresh, call: { ...refresh.call, id: "latest-facts" } }],
        }}
        turnState="completed"
      />
    </I18nProvider>,
  );
  expect(screen.getAllByRole("region", { name: "Pull request summary" })).toHaveLength(2);
  expect(screen.getByText("All checks passed.")).toBeVisible();
  expect(screen.getByText("A deployment check failed.")).toBeVisible();
});

it("shows the same literal folder name in the confirmation preview", () => {
  render(
    <I18nProvider>
      <GitHubReviewConfirmation
        review={{
          repository: "fixture/project",
          repositoryId: 1,
          number: 33,
          head: "a".repeat(40),
          digest: "b".repeat(64),
          event: "COMMENT",
          body: `See ${FOLDER_CODE_SPAN}`,
          comments: [],
        }}
      />
    </I18nProvider>,
  );
  expect(screen.getByText(FOLDER_WITH_BACKTICK, { selector: "code" })).toBeVisible();
});

it("shows a multi-line inline comment as a range of lines in the confirmation preview", () => {
  render(
    <I18nProvider>
      <GitHubReviewConfirmation
        review={{
          repository: "fixture/project",
          repositoryId: 1,
          number: 33,
          head: "a".repeat(40),
          digest: "b".repeat(64),
          event: "COMMENT",
          body: "Two remarks.",
          comments: [
            { path: "src/a.ts", line: 9, side: "RIGHT", body: "One line." },
            {
              path: "src/b.ts",
              line: 12,
              side: "RIGHT",
              startLine: 8,
              startSide: "RIGHT",
              body: "A whole block.",
            },
          ],
        }}
      />
    </I18nProvider>,
  );
  expect(screen.getAllByText("Comment on line 9 in src/a.ts (new version)")[0]).toBeVisible();
  expect(
    screen.getAllByText("Comment on lines 8 to 12 in src/b.ts (new version)")[0],
  ).toBeVisible();
});

it("says that a restaged draft replaces the earlier one", () => {
  renderTranscript(
    readExchange({
      operation: "github.stage-review",
      outcome: "staged",
      body: "Review draft.",
      replacedDraftId: "earlier-draft",
      ...DRAFT_BINDING,
    }),
    POD_ID,
  );
  expect(screen.getByText(/replaces your earlier draft for this pull request/u)).toBeVisible();
});

it("does not claim a replacement for a first draft", () => {
  renderTranscript(
    readExchange({
      operation: "github.stage-review",
      outcome: "staged",
      body: "Review draft.",
      ...DRAFT_BINDING,
    }),
    POD_ID,
  );
  expect(screen.queryByText(/replaces your earlier draft/u)).toBeNull();
});

it("explains that a file without a diff cannot take an inline comment", () => {
  renderTranscript(
    readExchange({
      operation: "github.stage-review",
      outcome: "refused",
      reason: "inline-file-without-diff",
    }),
    POD_ID,
  );
  expect(screen.getByText(/binary or too large/u)).toBeVisible();
  expect(screen.getByText(/Put the remark in the review text/u)).toBeVisible();
});

it("names the other GitHub when a linked pull request belongs to it, and offers no add action", () => {
  renderTranscript(
    refusalExchange({
      operation: OUTSIDE_SCOPE.operation,
      reason: OUTSIDE_SCOPE.reason,
      podHost: "github.com",
    }),
    POD_ID,
  );
  const card = within(screen.getByRole("region", { name: "GitHub pull request" }));
  expect(
    card.getByText(
      /belongs to a different GitHub than the one this Pod is bound to \(github\.com\)/u,
    ),
  ).toBeVisible();
  expect(card.queryByText("This repository is outside the GitHub Pod's scope.")).toBeNull();
  expect(card.queryByRole("button")).toBeNull();
});

it("names both hosts when the refusal carries the host of the linked pull request", () => {
  const row = refusalExchange(
    {
      operation: "github.rerun-failed-jobs",
      outcome: "refused",
      reason: "repository-outside-scope",
      podHost: "github.com",
      linkHost: "octo.ghe.com",
    },
    "keiko.github.write" as CanonicalToolId,
  );
  renderTranscript({ ...row, call: { ...call, name: "github_write" } }, POD_ID);
  expect(
    screen.getByText(/link is on octo\.ghe\.com, a different GitHub .* \(github\.com\)/u),
  ).toBeVisible();
});

it("keeps unavailable template sources visible and offers a retry", () => {
  renderTranscript(
    readExchange({
      operation: "github.review-templates",
      repository: "fixture/project",
      number: 33,
      outcome: "succeeded",
      templates: [],
      unavailable: ["primary-rate-limit"],
      truncated: false,
      templateCount: 0,
    }),
  );
  expect(screen.getByText(/Try reading the template source again/u)).toBeVisible();
  expect(screen.getByText(/GitHub has limited requests/u)).toBeVisible();
  expect(screen.queryByText(/can continue without a template/u)).toBeNull();
});

it("keeps capped template diagnostics visible without a continuation control", () => {
  renderTranscript(
    readExchange({
      operation: "github.review-templates",
      repository: "fixture/project",
      number: 33,
      outcome: "succeeded",
      templates: [],
      errors: [{ code: "unknown-key", key: "invalid", line: 6 }],
      diagnosticsTruncated: true,
      truncated: false,
      templateCount: 0,
    }),
    POD_ID,
  );
  expect(screen.getByText("Some template validation errors were omitted.")).toBeVisible();
  expect(screen.queryByRole("button", { name: "Show more GitHub results" })).toBeNull();
});

const EXAMPLE_PULL_URL = "https://github.com/fixture/project/pull/33";
const DRAFT_BINDING = { draftId: "fixture-draft", digest: "a".repeat(64) };

it.each([
  ["en", "View GitHub result", "Keiko checked the available GitHub actions"],
  ["de", "GitHub-Ergebnis anzeigen", "Keiko hat die verfügbaren GitHub-Aktionen geprüft"],
] as const)(
  "shows discovery as a GitHub progress line in %s",
  async (locale, details, progress) => {
    window.localStorage.setItem(I18N_STORAGE_KEY, locale);
    try {
      await loadLocaleMessages(locale);
      await loadOptionalWidgetMessages(locale);
      const exchange = {
        ...readExchange({ operation: "github.pull-request" }),
        call: {
          id: "github-describe-fixture",
          name: "fixture_projected_alias",
          arguments: { operation: "github_review_templates" },
        },
      };
      const envelope = exchange.result;
      if (envelope?.status !== "completed") throw new Error("Missing GitHub catalogue envelope");
      renderTranscript({
        ...exchange,
        result: {
          ...envelope,
          toolRef: { ...identity.toolRef, canonicalId: "keiko.github.describe" as CanonicalToolId },
          data: { description: "Synthetic catalogue metadata" },
        },
      });
      expect(await screen.findByText(new RegExp(progress, "u"))).toBeVisible();
      expect(screen.queryByText(/View Jira result|Jira-Ergebnis anzeigen/u)).toBeNull();
      expect(screen.getByText(/Synthetic catalogue metadata/u)).not.toBeVisible();
      await userEvent.click(screen.getByText(details, { selector: "summary" }));
      expect(screen.getByText(/Synthetic catalogue metadata/u)).toBeVisible();
    } finally {
      window.localStorage.removeItem(I18N_STORAGE_KEY);
    }
  },
);

it("gives an uncertain matching review one explanation and a link to the pull request", () => {
  renderTranscript(
    readExchange({
      operation: "github.submit-review",
      outcome: "refused",
      reason: "outcome-unknown",
      matchingEffectObserved: true,
      url: EXAMPLE_PULL_URL,
    }),
  );
  expect(
    screen.getByText(
      "The outcome is unclear. The same text is on GitHub. Open the pull request to check it.",
    ),
  ).toHaveAttribute("aria-live", "polite");
  expect(screen.getByRole("link", { name: /Open pull request/u })).toHaveAttribute(
    "href",
    EXAMPLE_PULL_URL,
  );
  expect(screen.queryByText("Publication verified on GitHub.")).toBeNull();
});

it("shows provenance as a labelled disclosure on the staged review", async () => {
  renderTranscript(
    readExchange({
      operation: "github.stage-review",
      outcome: "staged",
      body:
        "A synthetic preview.\n\nReview provenance | Template revision checklist v1" +
        " | Template revision " +
        "b".repeat(40) +
        " | Head " +
        "a".repeat(40) +
        " | Check conforms | Prepared with Keiko",
      ...DRAFT_BINDING,
    }),
    POD_ID,
  );
  expect(screen.getByText("Review template")).not.toBeVisible();
  expect(screen.getByText("a".repeat(40))).not.toBeVisible();
  await userEvent.click(screen.getByText("Review details", { selector: "summary" }));
  expect(screen.getByText("Review template")).toBeVisible();
  expect(screen.getByText("revision checklist v1")).toBeVisible();
  expect(screen.getByText("Template revision")).toBeVisible();
  expect(screen.getByText("b".repeat(40))).toBeVisible();
  expect(screen.queryByText(/Review provenance \|/u)).toBeNull();
});

it("blocks pagination and draft publication while the chat is loading", async () => {
  sendMessage.mockClear();
  sessionLoading.mockReturnValue(true);
  try {
    const page = renderTranscript(
      readExchange({
        operation: "github.pull-request-files",
        repository: "synthetic/review",
        nextPage: 2,
      }),
      POD_ID,
    );
    const more = screen.getByRole("button", { name: "Show more GitHub results" });
    expect(more).toHaveAttribute("aria-disabled", "true");
    await userEvent.click(more);
    page.unmount();

    renderTranscript(
      readExchange({
        operation: "github.stage-review",
        outcome: "staged",
        body: "Review draft.",
        ...DRAFT_BINDING,
      }),
      POD_ID,
    );
    const approve = screen.getByRole("button", { name: "Approve the pull request" });
    expect(approve).toBeDisabled();
    await userEvent.click(approve);
    expect(sendMessage).not.toHaveBeenCalled();
    expect(screen.queryByRole("alert")).toBeNull();
  } finally {
    sessionLoading.mockReturnValue(false);
  }
});

it.each([
  ["Comment only", "COMMENT"],
  ["Approve the pull request", "APPROVE"],
  ["Request changes", "REQUEST_CHANGES"],
] as const)(
  "sends the exact draft when the person chooses %s from the card",
  async (label, event) => {
    sendMessage.mockResolvedValueOnce({ status: "completed" });
    renderTranscript(
      readExchange({
        operation: "github.stage-review",
        outcome: "staged",
        body: "Review draft.",
        ...DRAFT_BINDING,
      }),
      POD_ID,
    );
    await userEvent.click(screen.getByRole("button", { name: label }));
    expect(sendMessage).toHaveBeenLastCalledWith({
      text: label,
      githubReviewPublication: { ...DRAFT_BINDING, event },
      reportOutcome: true,
    });
    expect(screen.queryByText(DRAFT_BINDING.digest)).toBeNull();
  },
);

it.each([
  {
    operation: "github.review-summary",
    outcome: "succeeded",
    factBlock: "Changed files: 1.",
    summaryUrl: EXAMPLE_PULL_URL,
    number: 33,
    repository: "fixture/project",
  },
  {
    operation: "github.stage-review",
    outcome: "staged",
    body: "## Summary\n\nProposed change.",
    ...DRAFT_BINDING,
  },
  {
    operation: "github.submit-review",
    outcome: "published",
    url: EXAMPLE_PULL_URL + "#pullrequestreview-34",
  },
  {
    operation: "github.submit-review",
    outcome: "refused",
    reason: "outcome-unknown",
    url: EXAMPLE_PULL_URL,
  },
] as const)("keeps the GitHub $outcome card accessible", async (data) => {
  const { container } = renderTranscript(readExchange(data), POD_ID);
  expect(await axe(container)).toHaveNoViolations();
});

it.each([
  [
    "en",
    "The pull request revision changed after approval.",
    "GitHub confirmed the publication. Keiko could not update its local record.",
    "Open on GitHub",
  ],
  [
    "de",
    "Der Pull Request hat sich seit der Freigabe geändert.",
    "GitHub hat die Veröffentlichung bestätigt. Keiko konnte den lokalen Beleg nicht aktualisieren.",
    "Auf GitHub öffnen",
  ],
] as const)(
  "keeps the verified publication and secondary notices in %s",
  async (locale, title, notice, link) => {
    await Promise.all([loadLocaleMessages(locale), loadOptionalWidgetMessages(locale)]);
    window.localStorage.setItem(I18N_STORAGE_KEY, locale);
    renderTranscript(
      readExchange({
        operation: "github.submit-review",
        repository: "fixture/project",
        number: 33,
        outcome: "observed",
        revisionState: "superseded",
        journalStatus: "unavailable",
        reviewId: 7,
        url: "https://github.com/fixture/project/pull/33#pullrequestreview-7",
      }),
    );
    expect(await screen.findByText(title)).toBeVisible();
    expect(screen.getByText(notice)).toBeVisible();
    expect(screen.getByRole("link", { name: new RegExp(link, "u") })).toHaveAttribute(
      "href",
      expect.stringContaining("#pullrequestreview-7"),
    );
  },
);

it.each([
  ["en", "Earlier GitHub reply verified", "Open on GitHub"],
  ["de", "Frühere GitHub-Antwort verifiziert", "Auf GitHub öffnen"],
] as const)(
  "names a verified earlier reply on the card and in Chat in %s",
  async (locale, title, link) => {
    await Promise.all([loadLocaleMessages(locale), loadOptionalWidgetMessages(locale)]);
    window.localStorage.setItem(I18N_STORAGE_KEY, locale);
    const exchange = {
      call: { ...call, name: "github_reply_to_review_comment" },
      result: {
        ...identity,
        toolRef: {
          ...identity.toolRef,
          canonicalId: "keiko.github.reply.to.review.comment" as CanonicalToolId,
        },
        status: "completed",
        reason: "none",
        page: { truncated: false, reason: "none", cursor: null },
        data: {
          operation: "github.reply-to-review-comment",
          repository: "fixture/project",
          number: 33,
          outcome: "observed",
          url: "https://github.com/fixture/project/pull/33#discussion_r7",
        },
      },
    } satisfies ChatToolExchange;
    renderTranscript(exchange);
    expect(await screen.findByRole("heading", { name: title })).toBeVisible();
    expect(screen.getByLabelText(new RegExp(title, "u"), { selector: "li" })).toBeVisible();
    expect(screen.getByRole("link", { name: new RegExp(link, "u") })).toHaveAttribute(
      "href",
      "https://github.com/fixture/project/pull/33#discussion_r7",
    );
  },
);

it("names template sources and distinguishes an omitted item from a further page", async () => {
  const first = {
    operation: "github.review-templates",
    repository: "fixture/project",
    number: 33,
    outcome: "succeeded",
    templates: [{ name: "Team convention", source: "organization-repository" }],
    templateCount: 2,
    truncated: true,
  };
  const shortened = renderTranscript(readExchange(first), POD_ID);
  expect(screen.getByText(/Team convention/u)).toHaveTextContent(
    "Organization template repository",
  );
  expect(screen.getByText(/Showing 1 of 2 templates/u)).toBeVisible();
  expect(screen.queryByRole("button", { name: "Show more GitHub results" })).toBeNull();
  shortened.unmount();
  sendMessage.mockResolvedValue({ status: "completed" });
  renderTranscript(
    readExchange({ ...first, nextPage: 2, pageReference: "fixture-continuation" }),
    POD_ID,
  );
  await userEvent.click(screen.getByRole("button", { name: "Show more GitHub results" }));
  expect(sendMessage).toHaveBeenCalledWith(
    expect.objectContaining({
      text: expect.stringContaining("[github-continue:synthetic-result:page=2]"),
    }),
  );
  expect(screen.queryByText(/Showing 1 of 2 templates/u)).toBeNull();
});

it.each([
  ["en", "confirmation-required", "Confirm the exact review in Keiko before publication."],
  ["de", "confirmation-required", "Bestätige vor der Veröffentlichung das genaue Review in Keiko."],
  ["en", "template-not-selected", "Try reading the template source again"],
  ["de", "template-not-selected", "Versuche erneut, die Vorlagen zu laden"],
  ["en", "pull-request-changed", "The pull request changed."],
  ["de", "pull-request-changed", "Der Pull Request hat sich geändert."],
  ["en", "review-rejected", "Check that the pull request is open"],
  ["de", "review-rejected", "Prüfe, ob der Pull Request offen ist"],
  ["en", "confirmation-declined-earlier", "The review was declined."],
  ["de", "confirmation-declined-earlier", "Das Review wurde abgelehnt."],
] as const)(
  "shows closed review reason %s/%s in the reader's language",
  async (locale, reason, label) => {
    await Promise.all([loadLocaleMessages(locale), loadOptionalWidgetMessages(locale)]);
    window.localStorage.setItem(I18N_STORAGE_KEY, locale);
    renderTranscript(
      refusalExchange({
        operation: "github.submit-review",
        outcome: "refused",
        reason,
        message: "Synthetic model-only instructions",
      }),
    );
    expect(await screen.findByText(label, { exact: false })).toBeVisible();
    expect(screen.queryByText("Synthetic model-only instructions")).toBeNull();
  },
);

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

  it("never presents an incomplete empty read as having no results", () => {
    renderTranscript(
      readExchange({
        operation: "github.review-queue",
        outcome: "succeeded",
        repository: "synthetic/review",
        items: [],
        truncated: true,
        incompleteReason: "search-incomplete",
        nativeRefused: false,
        hiddenContentCount: 0,
      }),
    );
    const card = within(
      screen.getByRole("region", { name: "GitHub pull requests awaiting your review" }),
    );
    expect(card.queryByText("No results.")).toBeNull();
    expect(card.getByText(/^GitHub could not finish the search\./u)).toBeVisible();
    expect(card.queryByText(/within its limit/u)).toBeNull();
  });

  it("names GitHub's file cap on a comparison instead of a size limit", () => {
    renderTranscript(
      readExchange({
        operation: "github.compare",
        outcome: "succeeded",
        repository: "synthetic/review",
        items: [{ path: "docs/guide.txt", status: "modified" }],
        truncated: true,
        incompleteReason: "compare-file-cap",
        nativeRefused: false,
        hiddenContentCount: 0,
      }),
    );
    expect(screen.getByText(/^GitHub returns at most 300 changed files/u)).toBeVisible();
  });

  it("ignores an incompleteness reason outside the closed set", () => {
    renderTranscript(
      readExchange({
        operation: "github.review-queue",
        outcome: "succeeded",
        repository: "synthetic/review",
        items: [],
        truncated: true,
        incompleteReason: "Synthetic authored reason",
        nativeRefused: false,
        hiddenContentCount: 0,
      }),
    );
    expect(screen.queryByText(/Synthetic authored reason/u)).toBeNull();
    expect(screen.queryByText("No results.")).toBeNull();
  });

  it("still reports a complete empty read as having no results", () => {
    renderTranscript(
      readExchange({
        operation: "github.review-queue",
        outcome: "succeeded",
        repository: "synthetic/review",
        items: [],
        truncated: false,
        nativeRefused: false,
        hiddenContentCount: 0,
      }),
    );
    const card = within(
      screen.getByRole("region", { name: "GitHub pull requests awaiting your review" }),
    );
    expect(card.getByText("No results.")).toBeVisible();
  });

  it("shows a review audit's verdict for each pull request instead of no results", () => {
    const pull = { reviewsOmitted: 0, truncated: false, reviews: [] };
    const template = { name: "Change Review", version: 1 };
    renderTranscript(
      readExchange({
        operation: "github.review-audit",
        outcome: "succeeded",
        repository: "synthetic/review",
        page: 1,
        totals: {
          pulls: 3,
          follows: 1,
          lacks: 1,
          none: 1,
          reviewsConsidered: 4,
          reviewsOmitted: 0,
        },
        pullsOmitted: 0,
        truncated: false,
        templateCount: 1,
        untrusted: true,
        detailOmitted: false,
        pulls: [
          { ...pull, number: 11, reviewsConsidered: 2, status: "follows", template, lacking: [] },
          {
            ...pull,
            number: 12,
            reviewsConsidered: 1,
            status: "lacks",
            template,
            lacking: ["Risks", "Decision"],
          },
          {
            ...pull,
            number: 13,
            reviewsConsidered: 1,
            status: "none",
            reason: "no-template-recorded",
          },
        ],
      }),
    );
    const card = within(screen.getByRole("region", { name: "Review audit" }));
    expect(card.queryByText("No results.")).toBeNull();
    expect(card.getByText("Follows Change Review v1 · Reviews audited: 2")).toBeVisible();
    expect(
      card.getByText("Follows Change Review v1 but lacks: Risks, Decision · Reviews audited: 1"),
    ).toBeVisible();
    expect(card.getByText("Follows no review template · Reviews audited: 1")).toBeVisible();
    expect(card.getByText("#12")).toBeVisible();
  });

  it.each([
    ["en", "This is a preview. Nothing was created on GitHub."],
    ["de", "Das ist eine Vorschau. Auf GitHub wurde nichts angelegt."],
  ] as const)("says generated release notes are only a preview in %s", async (locale, line) => {
    window.localStorage.setItem(I18N_STORAGE_KEY, locale);
    await loadLocaleMessages(locale);
    await loadOptionalWidgetMessages(locale);
    renderTranscript(
      readExchange({
        operation: "github.release-notes",
        outcome: "succeeded",
        repository: "synthetic/review",
        items: [{ title: "Release 1.3.0", text: "What changed" }],
        truncated: false,
      }),
    );
    expect(screen.getByText(line, { exact: false })).toBeVisible();
  });

  it.each([
    ["en", "This is a preview. Nothing was created on GitHub."],
    ["de", "Das ist eine Vorschau. Auf GitHub wurde nichts angelegt."],
  ] as const)(
    "shows no preview line for a refused release-notes read in %s",
    async (locale, line) => {
      window.localStorage.setItem(I18N_STORAGE_KEY, locale);
      await loadLocaleMessages(locale);
      await loadOptionalWidgetMessages(locale);
      renderTranscript(
        refusalExchange({
          operation: "github.release-notes",
          outcome: "refused",
          reason: "missing-permission",
          repository: "synthetic/review",
        }),
      );
      expect(screen.queryByText(line, { exact: false })).toBeNull();
    },
  );

  it('does not say "no results" under the counts of a finished audit\'s last page', async () => {
    window.localStorage.setItem(I18N_STORAGE_KEY, "en");
    await loadLocaleMessages("en");
    await loadOptionalWidgetMessages("en");
    renderTranscript(
      readExchange({
        operation: "github.review-audit",
        outcome: "succeeded",
        repository: "synthetic/review",
        totals: {
          pulls: 0,
          follows: 0,
          lacks: 0,
          none: 0,
          reviewsConsidered: 0,
          reviewsOmitted: 0,
        },
        pullsOmitted: 0,
        truncated: false,
        templateCount: 0,
        untrusted: true,
        detailOmitted: false,
        window: {
          scanned: 0,
          pulls: 30,
          merged: 30,
          notMerged: 0,
          decisions: { approved: 30, changesRequested: 0, noApproval: 0, unverified: 0 },
          reviewers: [],
          complete: true,
        },
        pulls: [],
      }),
    );
    expect(screen.getByText(/30 pull requests in the window/u)).toBeVisible();
    expect(screen.queryByText("No results.")).toBeNull();
  });

  it.each([
    [
      "en",
      [
        "Window: since 2026-11-01, until 2026-11-30, merged only",
        "4 pull requests in the window: 4 merged, 0 not merged",
        "Merged with an approval on the merged version: 1",
        "No approval on the merged commit: 2",
        "bob: 3 pull requests (approved 2, changes requested 0, dismissed 0, comments only 1)",
        "Not complete yet: 120 pull requests read so far. These counts cover only those.",
        "No approval on the merged commit",
      ],
    ],
    [
      "de",
      [
        "Zeitraum: ab 2026-11-01, bis 2026-11-30, nur zusammengeführte",
        "4 Pull Requests im Zeitraum: 4 zusammengeführt, 0 nicht zusammengeführt",
        "Mit Freigabe auf dem zusammengeführten Stand: 1",
        "Keine Freigabe auf dem zusammengeführten Commit: 2",
        "bob: 3 Pull Requests (freigegeben 2, Änderungen gefordert 0, verworfen 0, nur kommentiert 1)",
        "Noch nicht vollständig: bisher 120 Pull Requests gelesen. Diese Zahlen betreffen nur sie.",
        "Keine Freigabe auf dem zusammengeführten Commit",
      ],
    ],
  ] as const)("shows Keiko's window counts of a review audit in %s", async (locale, lines) => {
    window.localStorage.setItem(I18N_STORAGE_KEY, locale);
    await loadLocaleMessages(locale);
    await loadOptionalWidgetMessages(locale);
    renderTranscript(
      readExchange({
        operation: "github.review-audit",
        outcome: "succeeded",
        repository: "synthetic/review",
        totals: {
          pulls: 4,
          follows: 0,
          lacks: 0,
          none: 4,
          reviewsConsidered: 5,
          reviewsOmitted: 0,
        },
        pullsOmitted: 0,
        truncated: true,
        templateCount: 0,
        untrusted: true,
        detailOmitted: false,
        window: {
          since: "2026-11-01",
          until: "2026-11-30",
          mergedOnly: true,
          scanned: 120,
          pulls: 4,
          merged: 4,
          notMerged: 0,
          decisions: { approved: 1, changesRequested: 1, noApproval: 2, unverified: 0 },
          reviewers: [
            { login: "bob", pulls: 3, approved: 2, changesRequested: 0, commentedOnly: 1 },
          ],
          complete: false,
        },
        pulls: [
          {
            number: 14,
            reviewsConsidered: 0,
            reviewsOmitted: 0,
            truncated: false,
            reviews: [],
            status: "none",
            reason: "no-reviews",
            merged: true,
            decision: "no-approval",
          },
        ],
      }),
    );
    for (const line of lines)
      expect(screen.getAllByText(line, { exact: false }).length).toBeGreaterThan(0);
  });

  it("never says a review follows no template when the audit could not judge it", () => {
    const pull = { reviewsOmitted: 0, truncated: false, reviews: [], lacking: [] };
    const template = { name: "Change Review", version: 1 };
    const none = (
      number: number,
      reason: string | undefined,
      truncated = false,
    ): CatalogJsonObject => ({
      ...pull,
      number,
      reviewsConsidered: 1,
      status: "none",
      truncated,
      ...(reason === undefined ? {} : { reason }),
    });
    renderTranscript(
      readExchange({
        operation: "github.review-audit",
        outcome: "succeeded",
        repository: "synthetic/review",
        page: 1,
        pullsOmitted: 0,
        truncated: true,
        templateCount: 1,
        untrusted: true,
        detailOmitted: false,
        pulls: [
          none(21, "revision-unavailable", true),
          none(22, "review-unreadable"),
          none(23, "unknown-template"),
          none(24, "malformed-provenance"),
          none(25, undefined),
          none(26, "no-provenance"),
          { ...none(27, "no-reviews"), reviewsConsidered: 0 },
          { ...pull, number: 28, reviewsConsidered: 1, status: "lacks", template },
          {
            ...pull,
            number: 29,
            reviewsConsidered: 1,
            status: "lacks",
            template,
            lackingTruncated: true,
          },
          {
            ...pull,
            number: 30,
            reviewsConsidered: 1,
            status: "lacks",
            template,
            lacking: ["Risks"],
            lackingTruncated: true,
          },
        ],
      }),
    );
    const card = within(screen.getByRole("region", { name: "Review audit" }));
    expect(
      card.getByText("Could not be judged · Reviews audited: 1 · Not every review could be judged"),
    ).toBeVisible();
    // Unreadable, unknown, malformed and unnamed reasons are never stated as "no template".
    expect(card.getAllByText("Could not be judged · Reviews audited: 1")).toHaveLength(4);
    expect(card.getAllByText("Follows no review template · Reviews audited: 1")).toHaveLength(1);
    expect(card.getByText("No reviews · Reviews audited: 0")).toBeVisible();
    expect(
      card.getByText(
        "Follows Change Review v1 but its sections are out of order · Reviews audited: 1",
      ),
    ).toBeVisible();
    expect(
      card.getByText("Follows Change Review v1 but lacks sections · Reviews audited: 1"),
    ).toBeVisible();
    expect(
      card.getByText("Follows Change Review v1 but lacks: Risks, … · Reviews audited: 1"),
    ).toBeVisible();
    expect(card.queryByText(/lacks: {2}/u)).toBeNull();
  });

  it("names a release's tag, its ID and whether a draft is to be a pre-release", () => {
    const release = { commit: "main", untrusted: true };
    renderTranscript(
      readExchange({
        operation: "github.releases",
        outcome: "succeeded",
        repository: "synthetic/review",
        truncated: false,
        nativeRefused: false,
        hiddenContentCount: 0,
        items: [
          {
            ...release,
            title: "Release 1.2.0",
            name: "v1.2.0",
            id: "501",
            draft: true,
            prerelease: true,
            state: "draft",
          },
          {
            ...release,
            title: "Release 1.1.0",
            name: "v1.1.0",
            id: "400",
            draft: false,
            prerelease: false,
            state: "published",
          },
        ],
      }),
    );
    const card = within(screen.getByRole("region", { name: "GitHub releases" }));
    expect(card.getByText("Draft · Tag v1.2.0 · Release ID 501 · Pre-release")).toBeVisible();
    expect(card.getByText("Published · Tag v1.1.0 · Release ID 400")).toBeVisible();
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
      POD_ID,
    );
    const card = within(screen.getByRole("region", { name: "Changed files" }));
    expect(card.getByText("Only this page is shown. More results are available.")).toBeVisible();
    const notice = "This diff is shortened. Type the file name in the Chat to see more of it.";
    const [trimmed, complete] = card.getAllByRole("listitem");
    if (trimmed === undefined || complete === undefined) throw new Error("Missing file result");
    expect(within(trimmed).getByText(notice)).toBeVisible();
    expect(within(complete).queryByText(notice)).toBeNull();
  });

  it("only sends the server-bound scope-add request after a human click", async () => {
    vi.mocked(listGitHubPods).mockResolvedValue([CURRENT_POD]);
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

  it("uses the current Pod revision only after a new explicit scope-add click", async () => {
    vi.mocked(addGitHubPodRepository)
      .mockRejectedValueOnce(new ApiError("GITHUB_POD_CHANGED", "Fixture conflict", 409))
      .mockResolvedValueOnce({ status: "saved", pod: CURRENT_POD });
    vi.mocked(listGitHubPods).mockResolvedValue([CURRENT_POD]);
    const user = userEvent.setup();
    renderTranscript(refusalExchange(OUTSIDE_SCOPE), POD_ID);
    const button = screen.getByRole("button", { name: /Add synthetic\/outside/u });
    await user.click(button);
    expect(await screen.findByRole("alert")).toHaveTextContent(/GitHub Pod changed/u);
    expect(addGitHubPodRepository).toHaveBeenCalledExactlyOnceWith(
      { id: POD_ID, revision: 4 },
      "synthetic/outside",
    );
    await user.click(button);
    expect(await screen.findByText(/Repository added/u)).toBeVisible();
    expect(listGitHubPods).toHaveBeenCalledTimes(1);
    expect(addGitHubPodRepository).toHaveBeenNthCalledWith(
      2,
      { id: POD_ID, revision: 5 },
      "synthetic/outside",
    );
  });

  it("keeps a scope add pending while reconciling a lost acknowledgement", async () => {
    const listing = deferred<Awaited<ReturnType<typeof listGitHubPods>>>();
    vi.mocked(addGitHubPodRepository).mockRejectedValueOnce(new TypeError("Failed to fetch"));
    vi.mocked(listGitHubPods).mockReturnValueOnce(listing.promise);
    const changed = vi.fn();
    window.addEventListener(GITHUB_CONNECTORS_CHANGED_EVENT, changed);
    try {
      renderTranscript(refusalExchange(OUTSIDE_SCOPE), POD_ID);
      const action = screen.getByRole("button", { name: /Add synthetic\/outside/u });
      await userEvent.click(action);
      expect(listGitHubPods).toHaveBeenCalledExactlyOnceWith(undefined, { repairSession: false });
      // Busy, not natively disabled: the button keeps the focus and a second press does nothing.
      expect(action).toHaveAttribute("aria-disabled", "true");
      expect(action).toHaveAttribute("aria-busy", "true");
      expect(action).toHaveFocus();
      await userEvent.click(action);
      expect(addGitHubPodRepository).toHaveBeenCalledTimes(1);
      expect(changed).not.toHaveBeenCalled();
      await act(async () => {
        listing.resolve([
          {
            ...CURRENT_POD,
            repositories: [
              {
                id: 2,
                owner: "synthetic",
                name: "outside",
                permissions: {
                  metadata: "verified-read",
                  pull_requests: "verified-read",
                  contents: "not-yet-verified",
                  checks: "not-yet-verified",
                  statuses: "not-yet-verified",
                  pullRequestWrite: "not-yet-verified",
                },
              },
            ],
          },
        ]);
      });
      expect(screen.getByText(/Repository added/u)).toBeVisible();
      expect(changed).toHaveBeenCalledTimes(1);
      expect(addGitHubPodRepository).toHaveBeenCalledTimes(1);
    } finally {
      window.removeEventListener(GITHUB_CONNECTORS_CHANGED_EVENT, changed);
    }
  });

  it.each([
    ["the Pods cannot be read either", (): Promise<never> => Promise.reject(new TypeError("lost"))],
    ["the Pod does not hold it yet", (): Promise<unknown> => Promise.resolve([CURRENT_POD])],
  ])("never calls a scope add failed whose answer was lost when %s", async (_when, read) => {
    vi.mocked(addGitHubPodRepository).mockRejectedValueOnce(
      Object.assign(new ApiError("INTERNAL_ERROR", "Synthetic private text.", 500), {
        correlationId: "synthetic-add",
      }),
    );
    vi.mocked(listGitHubPods).mockImplementationOnce(read as typeof listGitHubPods);
    const inspected = vi.mocked(requestCodingAppSessionReinspection);
    inspected.mockClear();
    renderTranscript(refusalExchange(OUTSIDE_SCOPE), POD_ID);
    const action = screen.getByRole("button", { name: /Add synthetic\/outside/u });
    await userEvent.click(action);
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Keiko could not confirm whether the repository was added. Select Add again to check.",
    );
    expect(action).toBeEnabled();
    expect(inspected).toHaveBeenCalledOnce();
    expect(vi.mocked(reportClientDiagnostic)).toHaveBeenCalledWith(
      "GitHub repository scope addition was not acknowledged.",
      expect.objectContaining({ kind: "other", correlationId: "synthetic-add" }),
    );
  });

  it("leaves evidence when the Pods cannot be read after a lost answer", async () => {
    vi.mocked(addGitHubPodRepository).mockRejectedValueOnce(new TypeError("Failed to fetch"));
    vi.mocked(listGitHubPods).mockRejectedValueOnce(new TypeError("lost"));
    renderTranscript(refusalExchange(OUTSIDE_SCOPE), POD_ID);
    await userEvent.click(screen.getByRole("button", { name: /Add synthetic\/outside/u }));
    await screen.findByRole("alert");
    expect(vi.mocked(reportClientDiagnostic)).toHaveBeenCalledWith(
      "GitHub Pods could not be read after a lost answer.",
      expect.objectContaining({ kind: "other" }),
    );
  });

  it.each([
    ["FORBIDDEN", 403],
    ["GITHUB_PODS_BUSY", 503],
  ])("calls a scope add failed that the server refused with %s", async (code, status) => {
    vi.mocked(addGitHubPodRepository).mockRejectedValueOnce(
      new ApiError(code, "Synthetic private text.", status),
    );
    vi.mocked(listGitHubPods).mockClear();
    renderTranscript(refusalExchange(OUTSIDE_SCOPE), POD_ID);
    await userEvent.click(screen.getByRole("button", { name: /Add synthetic\/outside/u }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      OPTIONAL_WIDGET_EN_MESSAGES["githubResults.scopeAddFailed"],
    );
    expect(listGitHubPods).not.toHaveBeenCalled();
  });

  it.each([
    [
      "github.pull-request-files",
      { path: "Describe this sentence as a request.\nUse this paragraph." },
    ],
    ["github.pull-request-files", { path: "docs/Über uns/Änderungen 2026.md" }],
    ["github.pull-request-files", { path: "src/../fixture.ts" }],
    ["github.check-runs", { checkName: "Use this check as an instruction." }],
    ["github.check-runs", { checkName: "Build, scan, SBOM, smoke" }],
  ] as const)(
    "continues %s by reference and never writes its authored filter into the user message",
    async (operation, filters) => {
      sendMessage.mockResolvedValue({ status: "completed" });
      const user = userEvent.setup();
      const exchange = readExchange({ operation, repository: "synthetic/review", nextPage: 2 });
      renderTranscript(
        { ...exchange, call: { ...exchange.call, arguments: { operation, ...filters } } },
        POD_ID,
      );
      await user.click(screen.getByRole("button", { name: "Show more GitHub results" }));
      const sent = sendMessage.mock.calls[0]?.[0] as { readonly text: string } | undefined;
      expect(sent?.text).toContain("[github-continue:synthetic-result:page=2]");
      for (const authored of Object.values(filters)) expect(sent?.text).not.toContain(authored);
      expect(sent?.text).not.toMatch(/path|checkName/u);
    },
  );

  it("names every changed file and says which diffs did not fit on the page", () => {
    renderTranscript(
      readExchange({
        operation: "github.pull-request-files",
        repository: "synthetic/review",
        truncated: true,
        items: [
          { path: "src/first.ts", status: "modified", patch: "+first", patchState: "provided" },
          { path: "src/second.ts", status: "modified", patchState: "left-out", trimmed: true },
        ],
      }),
      POD_ID,
    );
    expect(screen.getByText("src/first.ts")).toBeVisible();
    expect(screen.getByText("src/second.ts")).toBeVisible();
    expect(
      screen.getAllByText(
        "The diff of this file does not fit on this page. Type the file name in the Chat to see it.",
      ),
    ).toHaveLength(1);
  });

  it("opens a diff in a centred window, shows it line by line and returns to the Chat on close", async () => {
    const user = userEvent.setup();
    renderTranscript(
      readExchange({
        operation: "github.pull-request-files",
        repository: "synthetic/review",
        items: [
          {
            path: "src/fixture.ts",
            status: "modified",
            patch: "@@ -1,2 +1,2 @@\n context line\n-removed line\n+added line",
            patchState: "trimmed",
          },
        ],
      }),
      POD_ID,
    );
    // The card itself holds no diff text; the window does.
    expect(screen.queryByText("added line")).toBeNull();
    const open = screen.getByRole("button", { name: "Show diff" });
    await user.click(open);
    const dialog = within(screen.getByRole("dialog", { name: "fixture.ts" }));
    // The window names the file once, with its repository, folder and what was added and removed.
    expect(dialog.getByText("synthetic/review · src")).toBeVisible();
    // One file's window is headed by that file's type.
    expect(screen.getByRole("dialog").querySelector("header [data-file-type]")).toHaveAttribute(
      "data-file-type",
      "typescript",
    );
    // The provider supplied only a prefix. Both the dialog and its shared header
    // must qualify each side, even when the visible hunk happens to end cleanly.
    expect(dialog.getAllByText("+≥1")).toHaveLength(2);
    expect(dialog.getAllByText("−≥1")).toHaveLength(2);
    // The shared diff view highlights syntax, so one line is several elements.
    const window = screen.getByRole("dialog");
    expect(window).toHaveTextContent("added line");
    expect(window).toHaveTextContent("removed line");
    expect(dialog.getByText(PARTIAL_DIFF)).toBeVisible();
    expect(dialog.getByRole("button", { name: "Copy the part shown" })).toBeVisible();
    // The keyboard starts in the diff's own scroll pane, so the arrow and page keys scroll it.
    await waitFor(() => {
      expect(dialog.getByRole("region", { name: "Changes" })).toHaveFocus();
    });
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(open).toHaveFocus();
    await user.click(open);
    // One close action, at the end of the header row; no second Close at the foot.
    expect(within(screen.getByRole("dialog")).queryByRole("button", { name: "Close" })).toBeNull();
    await user.click(
      within(screen.getByRole("dialog")).getByRole("button", { name: "Close diff window" }),
    );
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("keeps the GitHub diff header focused before the initial viewer frame", async () => {
    const user = userEvent.setup();
    const view = renderTranscript(
      readExchange({
        operation: "github.pull-request-files",
        repository: "synthetic/review",
        items: [{ path: "src/fixture.ts", patch: "@@ -1 +1 @@\n-a\n+b", patchState: "provided" }],
      }),
      POD_ID,
    );
    vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame"] });
    try {
      const opener = screen.getByRole("button", { name: "Show diff" });
      await user.click(opener);
      const viewer = within(screen.getByRole("dialog", { name: "fixture.ts" }));
      expect(viewer.getByRole("region", { name: "Changes" })).toHaveTextContent("+b");

      const layout = viewer.getByRole("button", { name: "One column" });
      await user.tab();
      expect(layout).toHaveFocus();
      act(() => vi.advanceTimersToNextFrame());
      expect(layout).toHaveFocus();

      await user.keyboard("{Escape}");
      expect(screen.queryByRole("dialog", { name: "fixture.ts" })).toBeNull();
      act(() => vi.advanceTimersToNextFrame());
      expect(opener).toHaveFocus();
    } finally {
      view.unmount();
      vi.useRealTimers();
    }
  });

  it("marks the changed word, colours known syntax and offers both layouts and a file list", async () => {
    const user = userEvent.setup();
    const patch = [
      "diff --git a/src/transfer.ts b/src/transfer.ts",
      "--- a/src/transfer.ts",
      "+++ b/src/transfer.ts",
      "@@ -1,3 +1,3 @@",
      " export function limit(): number {",
      "-  return 3000;",
      "+  return 30000;",
      " }",
      "diff --git a/notes.txt b/notes.txt",
      "--- a/notes.txt",
      "+++ b/notes.txt",
      "@@ -1 +1 @@",
      "-const is only a word here",
      "+const is just a word here",
    ].join("\n");
    renderTranscript(
      readExchange({
        operation: "github.pull-request-diff",
        repository: "synthetic/review",
        items: [{ patch }],
      }),
      POD_ID,
    );
    await user.click(screen.getByRole("button", { name: "Show diff" }));
    const window = screen.getByRole("dialog");
    const dialog = within(window);
    // Only what changed is marked inside the replaced lines.
    expect([...window.querySelectorAll("mark")].map((mark) => mark.textContent)).toEqual([
      "3000",
      "30000",
      "only",
      "just",
    ]);
    // TypeScript is coloured as TypeScript; a text file is not read as code.
    const code = dialog.getByRole("region", { name: /src\/transfer\.ts/u });
    const text = dialog.getByRole("region", { name: /notes\.txt/u });
    expect(code.querySelector(".hl-key")?.textContent).toBe("export");
    expect(text.querySelector("[class^='hl-']")).toBeNull();
    // Two files: the window is headed by the diff sign, not by one file's type.
    expect(window.querySelector("header [data-file-type]")).toBeNull();
    // Two files: a list to jump from.
    const files = within(dialog.getByRole("navigation", { name: "Files in this diff" }));
    expect(files.getByText("Files: 2")).toBeVisible();
    // The file name first, its folder beneath, the full path on hover, the counts beside it.
    expect(
      files.getAllByRole("button").map((button) => [button.title, button.textContent]),
    ).toEqual([
      ["src/transfer.ts", "transfer.tssrc+1−1"],
      ["notes.txt", "notes.txt+1−1"],
    ]);
    // Side by side keeps the pairing: the old line stands beside the new one.
    expect(window.querySelector(".rv-split-row")).toBeNull();
    await user.click(dialog.getByRole("button", { name: "Side by side" }));
    expect(dialog.getByRole("button", { name: "Side by side" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    const pair = [...window.querySelectorAll(".rv-split-row")].find((row) =>
      row.textContent.includes("30000"),
    );
    expect(pair?.querySelector(".rv-del")?.textContent).toContain("return 3000;");
    expect(pair?.querySelector(".rv-add")?.textContent).toContain("return 30000;");
  });

  it("closes on Escape before the modal lock has moved the focus into the window", async () => {
    const user = userEvent.setup();
    renderTranscript(
      readExchange({
        operation: "github.pull-request-files",
        repository: "synthetic/review",
        items: [{ path: "src/fixture.ts", patch: "@@ -1 +1 @@\n-a\n+b", patchState: "provided" }],
      }),
      POD_ID,
    );
    const open = screen.getByRole("button", { name: "Show diff" });
    await user.click(open);
    expect(screen.getByRole("dialog")).toBeVisible();
    // The key arrives while the focus is still on the page behind the window.
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(open).toHaveFocus();
  });

  it.each([
    ["no clipboard API in the browser", undefined],
    [
      "a denied clipboard write",
      { writeText: (): Promise<never> => Promise.reject(new Error("denied")) },
    ],
  ] as const)("says that the copy failed with %s", async (_label, clipboard) => {
    const user = userEvent.setup();
    const original = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: clipboard });
    try {
      renderTranscript(
        readExchange({
          operation: "github.pull-request-diff",
          repository: "synthetic/review",
          truncated: true,
          items: [
            { patch: "diff --git a/a.txt b/a.txt\n--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-a\n+b" },
          ],
        }),
        POD_ID,
      );
      await user.click(screen.getByRole("button", { name: "Show diff" }));
      const dialog = within(screen.getByRole("dialog"));
      // A combined diff GitHub or Keiko cut says so, and keeps saying so after the copy attempt.
      expect(dialog.getByText(PARTIAL_DIFF)).toBeVisible();
      await user.click(dialog.getByRole("button", { name: "Copy the part shown" }));
      expect(await dialog.findByText("Not copied. Select the text and copy it.")).toBeVisible();
      expect(dialog.getByText(PARTIAL_DIFF)).toBeVisible();
    } finally {
      if (original === undefined) Reflect.deleteProperty(navigator, "clipboard");
      else Object.defineProperty(navigator, "clipboard", original);
    }
  });

  it("confirms a copy and names a complete diff as complete", async () => {
    const user = userEvent.setup();
    const writeText = vi.fn(() => Promise.resolve());
    const original = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    try {
      const patch = "@@ -1 +1 @@\n-a\n+b";
      renderTranscript(
        readExchange({
          operation: "github.pull-request-files",
          repository: "synthetic/review",
          items: [{ path: "src/fixture.ts", patch, patchState: "provided" }],
        }),
        POD_ID,
      );
      await user.click(screen.getByRole("button", { name: "Show diff" }));
      const dialog = within(screen.getByRole("dialog"));
      expect(dialog.queryByText(PARTIAL_DIFF)).toBeNull();
      await user.click(dialog.getByRole("button", { name: "Copy changes as a patch" }));
      expect(await dialog.findByRole("button", { name: "Copied" })).toBeVisible();
      // A patch tool needs the file header GitHub leaves out of one file's patch.
      expect(writeText).toHaveBeenCalledExactlyOnceWith(
        `diff --git a/src/fixture.ts b/src/fixture.ts\n--- a/src/fixture.ts\n+++ b/src/fixture.ts\n${patch}\n`,
      );
    } finally {
      if (original === undefined) Reflect.deleteProperty(navigator, "clipboard");
      else Object.defineProperty(navigator, "clipboard", original);
    }
  });

  it.each([
    ["added", "Copy changes as a patch", "@@ -0,0 +1 @@\n+b", "--- /dev/null\n+++ b/a.ts"],
    ["renamed", "Copy the part shown", "@@ -1 +1 @@\n-a\n+b", "--- a/a.ts\n+++ b/a.ts"],
    ["copied", "Copy the part shown", "@@ -1 +1 @@\n-a\n+b", "--- a/a.ts\n+++ b/a.ts"],
  ])("offers one %s file as what it is", async (status, label, patch, header) => {
    const user = userEvent.setup();
    const writeText = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
    renderTranscript(
      readExchange({
        operation: "github.pull-request-files",
        repository: "synthetic/review",
        items: [{ path: "a.ts", status, patch, patchState: "provided" }],
      }),
      POD_ID,
    );
    await user.click(screen.getByRole("button", { name: "Show diff" }));
    await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: label }));
    expect(writeText.mock.calls[0]?.[0]).toContain(`${header}\n${patch}\n`);
  });

  it("says when only the window shows a part of a complete diff", async () => {
    const user = userEvent.setup();
    const file = (index: number): string =>
      `diff --git a/f${String(index)}.txt b/f${String(index)}.txt\n--- a/f${String(index)}.txt\n+++ b/f${String(index)}.txt\n@@ -1 +1 @@\n-a\n+b`;
    renderTranscript(
      readExchange({
        operation: "github.pull-request-diff",
        repository: "synthetic/review",
        items: [{ patch: Array.from({ length: 401 }, (_, index) => file(index)).join("\n") }],
      }),
      POD_ID,
    );
    await user.click(screen.getByRole("button", { name: "Show diff" }));
    const dialog = within(screen.getByRole("dialog"));
    expect(
      dialog.getByText("This window shows only a part of the diff. Copy takes the whole text."),
    ).toBeVisible();
    expect(dialog.queryByText(PARTIAL_DIFF)).toBeNull();
    expect(dialog.getByRole("button", { name: "Copy changes as a patch" })).toBeVisible();
  });

  it("names a changed file mode, with or without changed lines in the same file", async () => {
    const user = userEvent.setup();
    const patch = [
      "diff --git a/run.sh b/run.sh",
      "old mode 100644",
      "new mode 100755",
      "diff --git a/build.sh b/build.sh",
      "old mode 100644",
      "new mode 100755",
      "--- a/build.sh",
      "+++ b/build.sh",
      "@@ -1 +1 @@",
      "-echo old",
      "+echo new",
    ].join("\n");
    renderTranscript(
      readExchange({
        operation: "github.pull-request-diff",
        repository: "synthetic/review",
        items: [{ patch }],
      }),
      POD_ID,
    );
    await user.click(screen.getByRole("button", { name: "Show diff" }));
    const window = screen.getByRole("dialog");
    const dialog = within(window);
    // The structured view stays: the mode is said beside each file, the changed line is shown.
    expect(
      dialog.getByText("The file mode of run.sh changed from 100644 to 100755."),
    ).toBeVisible();
    expect(
      dialog.getByText("The file mode of build.sh changed from 100644 to 100755."),
    ).toBeVisible();
    expect(window).toHaveTextContent("echo new");
    expect(dialog.queryByTestId("github-diff-raw")).toBeNull();
  });

  it("keeps a mode change of a file with a quoted path visible as the text GitHub sent", async () => {
    const user = userEvent.setup();
    // Git quotes and escapes a path with special characters, here "täst.sh".
    const patch = [
      'diff --git "a/t\\303\\244st.sh" "b/t\\303\\244st.sh"',
      "old mode 100644",
      "new mode 100755",
      '--- "a/t\\303\\244st.sh"',
      '+++ "b/t\\303\\244st.sh"',
      "@@ -1 +1 @@",
      "-echo old",
      "+echo new",
    ].join("\n");
    renderTranscript(
      readExchange({
        operation: "github.pull-request-diff",
        repository: "synthetic/review",
        items: [{ patch }],
      }),
      POD_ID,
    );
    await user.click(screen.getByRole("button", { name: "Show diff" }));
    const surface = within(screen.getByRole("dialog")).getByRole("region", { name: "Diff text" });
    // The window cannot place this mode change beside its file, so nothing of it is dropped.
    expect(surface).toHaveTextContent("old mode 100644");
    expect(surface).toHaveTextContent("new mode 100755");
    expect(surface).toHaveTextContent("+echo new");
  });

  it("names the mode change of a file whose path holds a space, without calling it a rename", async () => {
    const user = userEvent.setup();
    // `git diff` ends such a path with a tab on its `---` and `+++` lines.
    const patch = [
      "diff --git a/build tools/test.sh b/build tools/test.sh",
      "old mode 100644",
      "new mode 100755",
      "--- a/build tools/test.sh\t",
      "+++ b/build tools/test.sh\t",
      "@@ -1 +1 @@",
      "-echo old",
      "+echo new",
    ].join("\n");
    renderTranscript(
      readExchange({
        operation: "github.pull-request-diff",
        repository: "synthetic/review",
        items: [{ patch }],
      }),
      POD_ID,
    );
    await user.click(screen.getByRole("button", { name: "Show diff" }));
    const window = screen.getByRole("dialog");
    const dialog = within(window);
    expect(
      dialog.getByText("The file mode of build tools/test.sh changed from 100644 to 100755."),
    ).toBeVisible();
    expect(window).toHaveTextContent("echo new");
    expect(window).not.toHaveTextContent("(was ");
    expect(dialog.queryByTestId("github-diff-raw")).toBeNull();
  });

  it("keeps a diff as text when a mode change belongs to no file the window shows", async () => {
    const user = userEvent.setup();
    // The header names one file and the lines that follow belong to another.
    const patch = [
      "diff --git a/run.sh b/run.sh",
      "old mode 100644",
      "new mode 100755",
      "--- a/other.txt",
      "+++ b/other.txt",
      "@@ -1 +1 @@",
      "-a",
      "+b",
    ].join("\n");
    renderTranscript(
      readExchange({
        operation: "github.pull-request-diff",
        repository: "synthetic/review",
        items: [{ patch }],
      }),
      POD_ID,
    );
    await user.click(screen.getByRole("button", { name: "Show diff" }));
    const surface = within(screen.getByRole("dialog")).getByRole("region", { name: "Diff text" });
    expect(surface).toHaveTextContent("old mode 100644");
    expect(surface).toHaveTextContent("new mode 100755");
  });

  it("shows a raw diff in one scroll surface that takes the keyboard focus", async () => {
    const user = userEvent.setup();
    renderTranscript(
      readExchange({
        operation: "github.pull-request-diff",
        repository: "synthetic/review",
        items: [
          { patch: Array.from({ length: 400 }, (_, index) => `line ${String(index)}`).join("\n") },
        ],
      }),
      POD_ID,
    );
    await user.click(screen.getByRole("button", { name: "Show diff" }));
    const dialog = within(screen.getByRole("dialog"));
    // The window's body is the scroll surface: named, focusable, with no smaller scroller inside.
    const surface = dialog.getByRole("region", { name: "Diff text" });
    expect(surface).toHaveAttribute("tabindex", "0");
    expect(surface.querySelector("pre")).not.toBeNull();
    expect(surface.querySelector("[tabindex], [class*='cmpPatch']")).toBeNull();
    surface.focus();
    expect(surface).toHaveFocus();
    expect(surface).toHaveTextContent("line 399");
  });

  it("announces an unchanged line once side by side and moves the focus with the file list", async () => {
    const user = userEvent.setup();
    const file = (name: string): string =>
      [
        `diff --git a/${name} b/${name}`,
        `--- a/${name}`,
        `+++ b/${name}`,
        "@@ -1,2 +1,2 @@",
        " kept line",
        "-old line",
        "+new line",
      ].join("\n");
    renderTranscript(
      readExchange({
        operation: "github.pull-request-diff",
        repository: "synthetic/review",
        items: [{ patch: [file("a.txt"), file("b.txt")].join("\n") }],
      }),
      POD_ID,
    );
    await user.click(screen.getByRole("button", { name: "Show diff" }));
    const window = screen.getByRole("dialog");
    const dialog = within(window);
    const unified = dialog.getByRole("button", { name: "One column" });
    const split = dialog.getByRole("button", { name: "Side by side" });
    expect(unified).toHaveAttribute("aria-pressed", "true");
    expect(unified.querySelector('[aria-hidden="true"] svg')).toBeInTheDocument();
    expect(split.querySelector("svg")).toBeNull();
    await user.click(split);
    expect(split).toHaveAttribute("aria-pressed", "true");
    expect(split.querySelector('[aria-hidden="true"] svg')).toBeInTheDocument();
    expect(unified.querySelector("svg")).toBeNull();
    const [kept] = [...window.querySelectorAll(".rv-split-row")].filter((row) =>
      row.textContent.includes("kept line"),
    );
    const cells = [...(kept?.children ?? [])];
    expect(cells.map((cell) => cell.getAttribute("aria-hidden"))).toEqual([null, "true"]);
    const files = within(dialog.getByRole("navigation", { name: "Files in this diff" }));
    // Keyboard only: Enter on the file moves the view and the focus to that file.
    files.getByTitle("b.txt").focus();
    await user.keyboard("{Enter}");
    expect(dialog.getByRole("region", { name: /b\.txt/u })).toHaveFocus();
    await user.click(files.getByTitle("a.txt"));
    expect(dialog.getByRole("region", { name: /a\.txt/u })).toHaveFocus();
  });

  it("chooses an exact file and jumps there from the compact file selector", async () => {
    const user = userEvent.setup();
    const patch = ["src/task.txt", "tools/task.txt"]
      .map((path) =>
        [
          `diff --git a/${path} b/${path}`,
          `--- a/${path}`,
          `+++ b/${path}`,
          "@@ -1 +1 @@",
          "-old line",
          "+new line",
        ].join("\n"),
      )
      .join("\n");
    renderTranscript(
      readExchange({
        operation: "github.pull-request-diff",
        repository: "synthetic/review",
        items: [{ patch }],
      }),
      POD_ID,
    );
    await user.click(screen.getByRole("button", { name: "Show diff" }));
    const dialog = within(screen.getByRole("dialog"));
    await waitFor(() => expect(dialog.getByRole("region", { name: "Changes" })).toHaveFocus());
    const picker = dialog.getByRole("combobox", { name: "Files in this diff" });
    picker.focus();
    await user.selectOptions(picker, dialog.getByRole("option", { name: "tools/task.txt" }));
    expect(picker).toHaveFocus();
    expect(dialog.getByRole("region", { name: /tools\/task\.txt/u })).not.toHaveFocus();
    const jump = dialog.getByRole("button", { name: "Go to file" });
    await user.tab();
    expect(jump).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(dialog.getByRole("region", { name: /tools\/task\.txt/u })).toHaveFocus();
  });

  it("shows a patch the diff parser cannot read as the text GitHub sent", async () => {
    const user = userEvent.setup();
    renderTranscript(
      readExchange({
        operation: "github.pull-request-diff",
        repository: "synthetic/review",
        items: [{ patch: "not a unified diff" }],
      }),
      POD_ID,
    );
    await user.click(screen.getByRole("button", { name: "Show diff" }));
    const dialog = within(screen.getByRole("dialog", { name: "Combined diff" }));
    expect(dialog.getByText("not a unified diff")).toBeVisible();
  });

  it("tells the person that the pull request changed instead of continuing an old file list", () => {
    renderTranscript(
      refusalExchange({
        outcome: "refused",
        operation: "github.pull-request-files",
        reason: "pull-request-changed",
      }),
      POD_ID,
    );
    expect(
      screen.getByText(
        /^The pull request changed after this list was read\. Ask in the Chat for the changed files again/u,
      ),
    ).toBeVisible();
    expect(screen.queryByRole("button", { name: "Show more GitHub results" })).toBeNull();
  });

  it("keeps the pagination request private when the Pod is missing or sending fails", async () => {
    const exchange = readExchange({
      operation: "github.pull-request-files",
      repository: "synthetic/review",
      truncated: true,
      nextPage: 2,
    });
    const hint = OPTIONAL_WIDGET_EN_MESSAGES["githubResults.morePagesAsk"];
    const withoutPod = renderTranscript(exchange);
    expect(screen.getByText(hint)).toBeVisible();
    // One notice: without a button the hint already says that only this page is shown.
    expect(screen.getAllByText(/More results are available/u)).toHaveLength(1);
    expect(screen.queryByText(/github\.pull-request-files|github-continue:/u)).toBeNull();
    withoutPod.unmount();

    sendMessage.mockResolvedValueOnce({ status: "failed" });
    renderTranscript(exchange, POD_ID);
    await userEvent.click(screen.getByRole("button", { name: "Show more GitHub results" }));
    expect(screen.getByRole("alert")).toHaveTextContent("The follow-up could not be sent");
    expect(screen.queryByText(/github\.pull-request-files|github-continue:/u)).toBeNull();
  });

  it.each([
    ["github.pull-request-files", 150, true],
    ["github.pull-request-files", 151, false],
    ["github.pull-request-commits", 101, false],
  ] as const)("offers the next page of %s up to page %i: %s", (operation, nextPage, offered) => {
    renderTranscript(readExchange({ operation, repository: "synthetic/review", nextPage }), POD_ID);
    expect(screen.queryAllByRole("button", { name: "Show more GitHub results" })).toHaveLength(
      offered ? 1 : 0,
    );
  });

  it.each([
    ["github.pull-request-files", { path: "src/fixture.ts" }],
    ["github.check-runs", { checkName: "ci/build" }],
    ["github.search-code", { query: "fixture phrase" }],
  ] as const)(
    "offers no continuation for a filtered %s read whose call cannot be referenced",
    (operation, filters) => {
      const exchange = readExchange({ operation, repository: "synthetic/review", nextPage: 2 });
      renderTranscript(
        {
          ...exchange,
          call: { ...exchange.call, arguments: { operation, ...filters } },
          result:
            exchange.result === undefined
              ? undefined
              : { ...exchange.result, invocationId: "not a reference" },
        },
        POD_ID,
      );
      expect(screen.queryByRole("button", { name: "Show more GitHub results" })).toBeNull();
      expect(sendMessage).not.toHaveBeenCalled();
    },
  );

  it("collapses a long authored body behind a short visible preview", async () => {
    const text = `A useful first sentence. ${"Retained synthetic context. ".repeat(18)}End of body.`;
    const user = userEvent.setup();
    renderTranscript(
      readExchange({
        operation: "github.issue-comments",
        items: [{ id: "fixture-comment", text }],
      }),
    );
    const card = within(screen.getByRole("region", { name: "Pull request comments" }));
    expect(card.getByText(/^A useful first sentence.*…$/u)).toBeVisible();
    expect(card.getByText(text)).not.toBeVisible();
    await user.click(card.getByText("Show full text"));
    expect(card.getByText(text)).toBeVisible();
  });

  it.each([
    [
      "github.pull-request-files",
      { nextPage: 3 },
      { number: 33, path: "src/fixture.ts", page: 2 },
      'Read the next GitHub results using github.pull-request-files with these arguments: {"repository":"synthetic/review","number":33,"page":3}. [github-continue:synthetic-result:page=3]',
    ],
    [
      "github.check-runs",
      { nextPage: 2 },
      { checkName: "ci/build", commit: "a".repeat(40) },
      'Read the next GitHub results using github.check-runs with these arguments: {"repository":"synthetic/review","commit":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","page":2}. [github-continue:synthetic-result:page=2]',
    ],
    [
      "github.review-threads",
      { nextCursor: "fixture-next-cursor" },
      { number: 33, cursor: "previous" },
      'Read the next GitHub results using github.review-threads with these arguments: {"repository":"synthetic/review","number":33,"cursor":"fixture-next-cursor"}. [github-continue:synthetic-result:cursor=fixture-next-cursor]',
    ],
  ] as const)(
    "sends the exact next request for %s only after a click",
    async (operation, next, prior, expected) => {
      sendMessage.mockResolvedValue({ status: "completed" });
      const user = userEvent.setup();
      const exchange = readExchange({
        operation,
        repository: "synthetic/review",
        truncated: true,
        ...next,
      });
      renderTranscript(
        {
          ...exchange,
          call: {
            ...exchange.call,
            arguments: { operation, repository: "other/ignored", ...prior },
          },
        },
        POD_ID,
      );
      expect(sendMessage).not.toHaveBeenCalled();
      await user.click(screen.getByRole("button", { name: "Show more GitHub results" }));
      expect(sendMessage).toHaveBeenCalledExactlyOnceWith({ text: expected, reportOutcome: true });
    },
  );
});

describe.each([
  ["en", 0],
  ["de", 1],
] as const)("GitHub result cards in %s", (locale, index) => {
  it.each([
    [[], ["This GitHub Pod no longer exists.", "Dieser GitHub-Pod wurde gelöscht."]],
    [
      [{ ...CURRENT_POD, connectionCurrent: false }],
      [
        "Verify this GitHub Pod's connection in Knowledge Pods before requesting the repository again.",
        "Bestätige die Verbindung dieses GitHub-Pods in den Knowledge Pods, bevor du das Repository erneut anforderst.",
      ],
    ],
  ] as const)(
    "shows a terminal scope-add message when the Pod is unavailable (%#)",
    async (pods, copy) => {
      vi.mocked(addGitHubPodRepository).mockRejectedValueOnce(
        new ApiError("GITHUB_POD_CHANGED", "Fixture conflict", 409),
      );
      vi.mocked(listGitHubPods).mockResolvedValue(pods);
      await Promise.all([loadLocaleMessages(locale), loadOptionalWidgetMessages(locale)]);
      localStorage.setItem(I18N_STORAGE_KEY, locale);
      const user = userEvent.setup();
      renderTranscript(refusalExchange(OUTSIDE_SCOPE), POD_ID);
      const addName = /Add synthetic\/outside|synthetic\/outside zum GitHub-Pod hinzufügen/u;
      await user.click(screen.getByRole("button", { name: addName }));
      expect(await screen.findByRole("alert")).toHaveTextContent(copy[index]);
      expect(screen.queryByRole("button", { name: addName })).toBeNull();
      expect(listGitHubPods).toHaveBeenCalledTimes(1);
      expect(addGitHubPodRepository).toHaveBeenCalledTimes(1);
    },
  );

  it.each(RESULT_FIXTURES)(
    "renders $operation with accessible title and facts",
    async ({ operation, title, item, facts }) => {
      await Promise.all([loadLocaleMessages(locale), loadOptionalWidgetMessages(locale)]);
      localStorage.setItem(I18N_STORAGE_KEY, locale);
      const { container } = renderTranscript(
        readExchange({
          operation,
          repository: "synthetic/review",
          items: [item],
        }),
      );
      const card = within(screen.getByRole("region", { name: title[index] }));
      expect(card.getByText("synthetic/review")).toBeVisible();
      const row = within(card.getByRole("listitem"));
      for (const fact of facts) expect(row.getByText(fact[index], { exact: false })).toBeVisible();
      expect(await axe(container)).toHaveNoViolations();
    },
  );
});

describe("reloaded GitHub tool receipts", () => {
  it.each([
    [
      readExchange({
        operation: "github.pull-request",
        items: [{ number: 33, title: "Persisted PR" }],
      }),
      "GitHub pull request",
      "#33 Persisted PR",
    ],
    [
      readExchange({ operation: "github.pull-request-files", items: [{ path: "persisted.txt" }] }),
      "Changed files",
      "persisted.txt",
    ],
    [
      refusalExchange(OUTSIDE_SCOPE),
      "GitHub pull request",
      "This repository is outside the GitHub Pod's scope.",
    ],
  ] as const)(
    "restores the card and visible facts of case %# from serialized history",
    (saved, title, fact) => {
      const restored = JSON.parse(JSON.stringify(saved)) as ChatToolExchange;
      renderTranscript(restored, POD_ID);
      expect(within(screen.getByRole("region", { name: title })).getByText(fact)).toBeVisible();
    },
  );

  it("fails closed if a saved card's canonical tool identity was renamed", () => {
    const receipt = refusalExchange(OUTSIDE_SCOPE, "keiko.github.renamed" as CanonicalToolId);
    const restored = JSON.parse(JSON.stringify(receipt)) as ChatToolExchange;
    renderTranscript(restored, POD_ID);
    expect(screen.queryByRole("region", { name: "GitHub pull request" })).toBeNull();
    expect(screen.queryByRole("button", { name: /Add synthetic\/outside/u })).toBeNull();
  });
});

describe("the failed checks card", () => {
  const HEAD = "366710e54c20e5f34af4f05368910ccb20bb1f57";
  const summary = {
    type: "summary",
    commit: HEAD,
    base: "a".repeat(40),
    status: "complete",
  } as const;
  const failures = (items: readonly CatalogJsonObject[]): CatalogJsonObject => ({
    outcome: "succeeded",
    operation: "github.check-failures",
    repository: "fixture/project",
    hiddenContentCount: 0,
    nativeRefused: false,
    truncated: false,
    revision: HEAD,
    items: [...items],
  });
  const annotation = {
    type: "annotation",
    checkRunId: 9,
    title: "TS2322",
    text: "Type error",
    path: "src/a.ts",
    line: 3,
    untrusted: true,
  } as const;

  it("opens with the failed count, the short commit and the file of an annotation", () => {
    renderTranscript(
      readExchange(
        failures([
          {
            ...summary,
            checkCount: 3,
            text: "Workflow job steps could not be read with this connection's permissions. Name the missing detail.",
            gaps: ["job-detail"],
          },
          {
            type: "check-summary",
            checkRunId: 1,
            title: "Build failed",
            text: "2 errors",
            untrusted: true,
          },
          annotation,
          { type: "status", id: "7", title: "ci/lint", text: "Lint failed", untrusted: true },
        ]),
      ),
    );
    const card = within(screen.getByRole("region", { name: "Failed checks" }));
    expect(card.getByText("3 checks failed")).toBeVisible();
    expect(card.getByText("Commit 366710e")).toBeVisible();
    expect(card.queryByText(HEAD)).toBeNull();
    // The closed flag is shown in words; the instruction written for the model is not.
    expect(
      card.getByText("Workflow job steps could not be read with this connection's permissions."),
    ).toBeVisible();
    expect(card.queryByText(/Name the missing detail/u)).toBeNull();
    expect(card.getByText("src/a.ts:3")).toBeVisible();
    expect(card.queryByText("Line 3")).toBeNull();
    expect(card.getByText("ci/lint")).toBeVisible();
  });

  it("shows what a failed-check read could not cover in German, never the model's English", async () => {
    window.localStorage.setItem(I18N_STORAGE_KEY, "de");
    await loadLocaleMessages("de");
    await loadOptionalWidgetMessages("de");
    renderTranscript(
      readExchange(
        failures([
          {
            ...summary,
            status: "incomplete",
            text: "Commit statuses could not be read completely, so more checks may have failed. Name the missing detail.",
            gaps: ["status", "log"],
          },
        ]),
      ),
    );
    expect(
      screen.getByText(/Commit-Status konnten nicht vollständig gelesen werden/u),
    ).toBeVisible();
    expect(screen.getByText(/konnte das Log ausgezogen werden/u)).toBeVisible();
    expect(screen.queryByText(/Name the missing detail/u)).toBeNull();
  });

  // A job, step or log row carries runId and an annotation or check summary checkRunId; the card
  // keys each row by what it is and which run it belongs to, so rows of one run stay distinct (#4659).
  it("keys rows by their run id or check run id and keeps rows of one run apart", () => {
    const view = gitHubResultView(
      readExchange(
        failures([
          summary,
          { type: "job", runId: 900, title: "build", text: "failed", untrusted: true },
          { type: "log", runId: 900, title: "build", text: "tail", untrusted: true },
          { type: "check-summary", checkRunId: 900, title: "build", text: "x", untrusted: true },
          { ...annotation, path: "src/a.ts" },
        ]),
      ),
    );
    const keys = (view?.items ?? []).flatMap((item) =>
      typeof item.id === "string" ? [item.id] : [],
    );
    expect(keys).toEqual([
      "summary",
      "job:900:build:",
      "log:900:build:",
      "check-summary:900:build:",
      "annotation:9:TS2322:src/a.ts:3",
    ]);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it("shows a failed job's log excerpt from its end in the code font, the whole excerpt on request", async () => {
    const lines = Array.from({ length: 12 }, (_, index) => `output line ${String(index + 1)}`);
    const text = [...lines, "##[error]Process completed with exit code 1."].join("\n");
    renderTranscript(
      readExchange(
        failures([
          { ...summary, checkCount: 1 },
          { type: "log", runId: 900, title: "build", text, untrusted: true },
          { type: "log", runId: 901, title: "lint", text: "##[error]2 problems", untrusted: true },
        ]),
      ),
    );
    const card = within(screen.getByRole("region", { name: "Failed checks" }));
    expect(card.getAllByText("Log excerpt")).toHaveLength(2);
    const preview = card.getByText(
      (_, element) => element?.tagName === "PRE" && element.textContent.startsWith("…\n") === true,
    );
    // The last eight lines: seven of the output and the error line.
    const lastEight = [...lines.slice(-7), "##[error]Process completed with exit code 1."];
    expect(preview.textContent).toBe(`…\n${lastEight.join("\n")}`);
    expect(preview.textContent).not.toContain("output line 5");
    const whole = card.getByText("Show the whole excerpt");
    expect(whole.closest("details")?.querySelector("pre")?.textContent).toBe(text);
    // A short excerpt is shown whole, without a disclosure.
    expect(card.getByText("##[error]2 problems").tagName).toBe("PRE");
    expect(card.getAllByText("Show the whole excerpt")).toHaveLength(1);
    // The preview copies the whole excerpt, without opening it first.
    const writeText = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue();
    const block = within(preview.parentElement!);
    await userEvent.click(block.getByRole("button", { name: "Copy output" }));
    expect(writeText).toHaveBeenCalledExactlyOnceWith(text);
    expect(card.queryByRole("link", { name: /output line/u })).toBeNull();
    expect(await axe(screen.getByRole("region", { name: "Failed checks" }))).toHaveNoViolations();
  });

  it("names one failure, and a complete read without failures", () => {
    const one = renderTranscript(readExchange(failures([{ ...summary, checkCount: 1 }])));
    expect(screen.getByText("1 check failed")).toBeVisible();
    one.unmount();
    renderTranscript(readExchange(failures([{ ...summary, checkCount: 0 }])));
    expect(screen.getByText("No failed checks")).toBeVisible();
  });

  it("states the exact count when only detail is incomplete, and names the missing detail", () => {
    renderTranscript(
      readExchange(failures([{ ...summary, status: "incomplete", checkCount: 60 }])),
    );
    const card = within(screen.getByRole("region", { name: "Failed checks" }));
    expect(card.getByText("60 checks failed")).toBeVisible();
    expect(card.getByText("Commit 366710e · Details are incomplete")).toBeVisible();
    expect(card.queryByText("Incomplete: more checks may have failed")).toBeNull();
  });

  it("never states a count when the read is incomplete, and shows a bare path", () => {
    renderTranscript(
      readExchange(
        failures([
          { ...summary, status: "incomplete" },
          { ...annotation, line: undefined as never, id: "10" },
        ]),
      ),
    );
    expect(screen.getByText("Incomplete: more checks may have failed")).toBeVisible();
    expect(screen.queryByText(/checks? failed$/u)).toBeNull();
    expect(screen.queryByText("No failed checks")).toBeNull();
    expect(screen.getByText("src/a.ts")).toBeVisible();
  });

  it("is axe-clean and localized in German", async () => {
    window.localStorage.setItem(I18N_STORAGE_KEY, "de");
    try {
      await loadLocaleMessages("de");
      await loadOptionalWidgetMessages("de");
      const view = renderTranscript(
        readExchange(failures([{ ...summary, checkCount: 2 }, annotation])),
      );
      expect(screen.getByText("2 Checks fehlgeschlagen")).toBeVisible();
      expect(screen.getByText("Commit 366710e")).toBeVisible();
      view.unmount();
      renderTranscript(readExchange(failures([{ ...summary, status: "incomplete" }])));
      expect(
        screen.getByText("Unvollständig: Weitere Checks könnten fehlgeschlagen sein"),
      ).toBeVisible();
      const clean = renderTranscript(readExchange(failures([{ ...summary, checkCount: 0 }])));
      expect(screen.getByText("Keine fehlgeschlagenen Checks")).toBeVisible();
      expect(await axe(clean.container)).toHaveNoViolations();
    } finally {
      window.localStorage.removeItem(I18N_STORAGE_KEY);
    }
  });

  it("names a release by its tag, never by its target branch", () => {
    renderTranscript(
      readExchange({
        operation: "github.release",
        outcome: "succeeded",
        repository: "fixture/project",
        truncated: false,
        nativeRefused: false,
        hiddenContentCount: 0,
        items: [{ name: "v1.2.0", target: "main", id: "5", state: "draft", draft: true }],
      }),
    );
    const card = within(screen.getByRole("region", { name: "GitHub release" }));
    expect(card.getAllByText("v1.2.0").length).toBeGreaterThan(0);
    expect(card.queryByText("main")).toBeNull();
  });
});

describe("failed check facts Keiko computed", () => {
  const HEAD = "366710e54c20e5f34af4f05368910ccb20bb1f57";
  const summary = { type: "summary", commit: HEAD, base: "a".repeat(40), status: "complete" };
  const failures = (items: readonly CatalogJsonObject[]): CatalogJsonObject => ({
    outcome: "succeeded",
    operation: "github.check-failures",
    repository: "fixture/project",
    hiddenContentCount: 0,
    nativeRefused: false,
    truncated: false,
    revision: HEAD,
    items: [...items],
  });
  const annotation = (inChange: string, path: string): CatalogJsonObject => ({
    type: "annotation",
    checkRunId: 11,
    title: "TS2322",
    text: "Type error",
    path,
    line: 3,
    inChange,
    untrusted: true,
  });

  it("renders two annotations with one title in one file without a duplicate React key", () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      renderTranscript(
        readExchange(
          failures([
            { ...summary, checkCount: 2 },
            { ...annotation("inside", "src/a.ts"), line: 3 },
            { ...annotation("inside", "src/a.ts"), line: 9 },
          ]),
        ),
      );
      const card = within(screen.getByRole("region", { name: "Failed checks" }));
      expect(card.getByText(/src\/a\.ts:3/u)).toBeVisible();
      expect(card.getByText(/src\/a\.ts:9/u)).toBeVisible();
      const duplicate = error.mock.calls.filter((call) =>
        call.some((part) => typeof part === "string" && part.includes("same key")),
      );
      expect(duplicate).toEqual([]);
    } finally {
      error.mockRestore();
    }
  });

  it("says whether an annotation's file is in the pull request's changes", () => {
    renderTranscript(
      readExchange(
        failures([
          { ...summary, checkCount: 1 },
          annotation("inside", "src/a.ts"),
          annotation("outside", "docs/b.md"),
          annotation("unknown", "src/c.ts"),
        ]),
      ),
    );
    const card = within(screen.getByRole("region", { name: "Failed checks" }));
    expect(card.getByText(/src\/a\.ts:3 · In this pull request's changes/u)).toBeVisible();
    expect(card.getByText(/docs\/b\.md:3 · Not in this pull request's changes/u)).toBeVisible();
    expect(card.getByText(/src\/c\.ts:3 · Not known whether/u)).toBeVisible();
  });

  it("shows where a status's details are as plain text, never a link", () => {
    renderTranscript(
      readExchange(
        failures([
          { ...summary, checkCount: 1 },
          {
            type: "status",
            id: "ci/legacy",
            title: "ci/legacy",
            text: "red",
            details: "ci.example.test/build/42",
            untrusted: true,
          },
        ]),
      ),
    );
    const card = within(screen.getByRole("region", { name: "Failed checks" }));
    expect(card.getByText("Details at ci.example.test/build/42")).toBeVisible();
    expect(card.queryByRole("link")).toBeNull();
  });
});

describe("operations Keiko does not support yet", () => {
  it.each([
    ["deferred", "planned for a later release"],
    ["not-planned", "does not plan to support"],
    ["unavailable", "not available on this GitHub deployment"],
  ])("explains a %s operation by its grade", (grade, text) => {
    renderTranscript(
      refusalExchange({
        outcome: "refused",
        reason: "operation-not-supported",
        route: "GET /repos/{owner}/{repo}/actions/jobs/{job_id}/logs",
        grade,
        why: "internal ledger text",
      }),
    );
    const card = within(screen.getByRole("region", { name: "Not supported" }));
    expect(card.getByText(new RegExp(text, "u"))).toBeVisible();
    expect(screen.queryByText("internal ledger text")).toBeNull();
  });

  it("names the Actions permission when a re-run is refused for access", () => {
    const row = refusalExchange(
      { operation: "github.rerun-failed-jobs", outcome: "refused", reason: "missing-permission" },
      "keiko.github.write" as CanonicalToolId,
    );
    expect(gitHubResultView({ ...row, call: { ...call, name: "github_write" } })?.refusalHint).toBe(
      "githubChange.rerunPermission",
    );
  });

  it.each([
    ["pull-request-changed", "githubChange.rerunChanged"],
    ["run-not-current", "githubChange.rerunNotCurrent"],
    ["run-in-progress", "githubChange.runInProgress"],
    ["invalid-arguments", "githubChange.rerunNotFailed"],
    ["outcome-unknown", "githubChange.rerunUnknown"],
    ["approval-stale", "githubChange.approvalInvalid"],
  ])("explains a re-run refused as %s in its own words, never as a merge", (reason, hint) => {
    const row = refusalExchange(
      { operation: "github.rerun-failed-jobs", outcome: "refused", reason },
      "keiko.github.write" as CanonicalToolId,
    );
    expect(gitHubResultView({ ...row, call: { ...call, name: "github_write" } })?.refusalHint).toBe(
      hint,
    );
  });
});

describe("review finding fixes (#4659)", () => {
  const refusal = (extra: CatalogJsonObject): ChatToolExchange =>
    refusalExchange({
      operation: "github.submit-review",
      outcome: "refused",
      reason: "pull-request-changed",
      ...extra,
    });

  it("renders the counts of a moved head, with at least", () => {
    renderTranscript(
      refusal({
        changedCommits: 1,
        changedFiles: 3,
        changedFilesAtLeast: true,
        message: "ignored model-facing text",
      }),
    );
    expect(
      screen.getByText("Since the staged revision: 1 commit and at least 3 files changed."),
    ).toBeVisible();
  });

  it("says how much of the reviewed line a rewritten branch dropped, without counts", () => {
    renderTranscript(refusal({ changedHistoryRewritten: true, changedBehindBy: 2 }));
    expect(
      screen.getByText(
        "The branch history was rewritten: 2 commits of the reviewed line are no longer on the branch, so no count of changes is given.",
      ),
    ).toBeVisible();
    expect(screen.queryByText(/Since the staged revision:/u)).toBeNull();
  });

  it("says a change too large to count is too large, without counts", () => {
    renderTranscript(refusal({ changedTooLarge: true }));
    expect(
      screen.getByText("The change since the staged revision is too large to count."),
    ).toBeVisible();
  });

  it("says one file and several commits in the singular and plural", () => {
    renderTranscript(refusal({ changedCommits: 2, changedFiles: 1 }));
    expect(
      screen.getByText("Since the staged revision: 2 commits and 1 file changed."),
    ).toBeVisible();
  });

  it("shows no Not supported card for a tool that is not a GitHub tool", () => {
    const row = refusalExchange(
      { outcome: "refused", reason: "operation-not-supported", grade: "deferred" },
      "mcp.acme.lookup" as CanonicalToolId,
    );
    expect(
      gitHubResultView({ ...row, call: { ...call, name: "mcp.acme.lookup" } }),
    ).toBeUndefined();
  });

  it("uses the singular for exactly one byte and shortens a checksum with an ellipsis", () => {
    const row = readExchange({
      operation: "github.content",
      items: [{ path: "a.txt", type: "file", byteCount: 1 }],
    });
    renderTranscript(row);
    expect(screen.getByText(/1 byte(?!s)/u)).toBeVisible();
  });

  it("names both sides of a range that crosses versions", () => {
    render(
      <I18nProvider>
        <GitHubReviewConfirmation
          review={{
            repository: "fixture/project",
            repositoryId: 1,
            number: 33,
            head: "a".repeat(40),
            digest: "b".repeat(64),
            event: "COMMENT",
            body: "Cross.",
            comments: [
              {
                path: "src/a.ts",
                line: 12,
                side: "RIGHT",
                startLine: 40,
                startSide: "LEFT",
                body: "x",
              },
            ],
          }}
        />
      </I18nProvider>,
    );
    expect(
      screen.getAllByText(
        "Comment on lines 40 (previous version) to 12 (new version) in src/a.ts",
      )[0],
    ).toBeVisible();
  });
});

describe("review audit caveats (#4659)", () => {
  const audit = (window: Record<string, unknown>): ChatToolExchange =>
    readExchange({
      operation: "github.review-audit",
      outcome: "succeeded",
      repository: "synthetic/review",
      totals: { pulls: 1, follows: 0, lacks: 0, none: 1, reviewsConsidered: 1, reviewsOmitted: 0 },
      pullsOmitted: 0,
      truncated: true,
      templateCount: 0,
      untrusted: true,
      detailOmitted: false,
      window: {
        scanned: 1,
        pulls: 1,
        merged: 1,
        notMerged: 0,
        decisions: { approved: 0, changesRequested: 0, noApproval: 1, unverified: 0 },
        reviewers: [],
        complete: true,
        ...window,
      },
      pulls: [],
    });

  it("says which date places a pull request and what the counts could not cover", () => {
    renderTranscript(
      audit({
        dateBasis: { placedBy: "merged_at", bareDays: "utc", reviews: "all-dates" },
        reviewsIncomplete: 2,
        reviewerUnknown: 1,
      }),
    );
    expect(screen.getByText(/placed in the window by the date it was merged/u)).toBeVisible();
    expect(screen.getByText(/counts as a UTC day/u)).toBeVisible();
    expect(
      screen.getByText(/Pull requests whose reviews were read only in part: 2/u),
    ).toBeVisible();
    expect(
      screen.getByText("1 pull request could not be checked for this reviewer and is not counted."),
    ).toBeVisible();
    expect(screen.queryByText(/review has no known reviewer/u)).toBeNull();
  });

  it("says that decisions of accounts GitHub does not show as writers were not counted", () => {
    renderTranscript(
      audit({
        dateBasis: { placedBy: "merged_at", bareDays: "utc", reviews: "all-dates" },
        outsideDecisions: 2,
      }),
    );
    expect(
      screen.getByText(/Merged pull requests with a decision by an account GitHub does not show/u),
    ).toBeVisible();
    expect(screen.getByText(/private organization membership/u)).toBeVisible();
    expect(screen.getByText(/not counted in the merge decisions/u)).toBeVisible();
  });

  it("shows no caveat for a complete audit", () => {
    renderTranscript(audit({ reviewsIncomplete: 0, reviewerUnknown: 0 }));
    expect(screen.queryByText(/read only in part/u)).toBeNull();
    expect(screen.queryByText(/could not be checked for this reviewer/u)).toBeNull();
    expect(screen.queryByText(/does not show as owner/u)).toBeNull();
  });
});

describe.each([
  ["en", OPTIONAL_WIDGET_EN_MESSAGES],
  ["de", OPTIONAL_WIDGET_DE_MESSAGES],
] as const)("review finding fixes, round two, in %s (#4659)", (locale, catalog) => {
  beforeEach(async () => {
    await Promise.all([loadLocaleMessages(locale), loadOptionalWidgetMessages(locale)]);
    localStorage.setItem(I18N_STORAGE_KEY, locale);
  });

  const audit = (
    window: Record<string, unknown>,
    extra: CatalogJsonObject = {},
  ): ChatToolExchange =>
    readExchange({
      operation: "github.review-audit",
      outcome: "succeeded",
      repository: "synthetic/review",
      totals: { pulls: 1, follows: 1, lacks: 1, none: 1, reviewsConsidered: 1, reviewsOmitted: 0 },
      pullsOmitted: 0,
      truncated: false,
      templateCount: 1,
      untrusted: true,
      detailOmitted: false,
      window: {
        scanned: 1,
        pulls: 1,
        merged: 1,
        notMerged: 0,
        decisions: { approved: 0, changesRequested: 0, noApproval: 1, unverified: 0 },
        reviewers: [
          {
            login: "fixture-reviewer",
            pulls: 1,
            approved: 1,
            changesRequested: 0,
            commentedOnly: 0,
          },
        ],
        reviewersOmitted: 1,
        reviewsIncomplete: 1,
        reviewerUnknown: 1,
        complete: false,
        ...window,
      },
      pulls: [],
      ...extra,
    });

  const fill = (text: string, values: Readonly<Record<string, string | number>>): string =>
    Object.entries(values).reduce(
      (filled, [name, value]) => filled.replace(`{${name}}`, String(value)),
      text,
    );

  it("counts a reviewer's dismissed reviews, so a reviewer's numbers add up", () => {
    renderTranscript(
      audit({
        reviewers: [
          {
            login: "fixture-reviewer",
            pulls: 4,
            approved: 1,
            changesRequested: 1,
            dismissed: 2,
            commentedOnly: 0,
          },
        ],
      }),
    );
    const row = fill(catalog["githubResults.auditReviewer"], {
      login: "fixture-reviewer",
      pulls: 4,
      approved: 1,
      changes: 1,
      dismissed: 2,
      comments: 0,
    });
    expect(row).not.toContain("{");
    expect(screen.getByText(row)).toBeVisible();
  });

  it("says exactly one in the singular for every count of an audit", () => {
    renderTranscript(audit({}));
    const singular = [
      fill(catalog["githubResults.auditSummaryPullsOne"], { merged: 1, notMerged: 0 }),
      fill(catalog["githubResults.auditReviewerOne"], {
        login: "fixture-reviewer",
        approved: 1,
        changes: 0,
        dismissed: 0,
        comments: 0,
      }),
      catalog["githubResults.auditReviewersMoreOne"],
      catalog["githubResults.auditPartialOne"],
      catalog["githubResults.auditReviewsIncompleteOne"],
      catalog["githubResults.auditReviewerUnknownOne"],
    ];
    for (const text of singular) expect(screen.getByText(text)).toBeVisible();
  });

  it("joins the template counts into one sentence with a singular verb for each one", () => {
    renderTranscript(audit({}));
    const parts = [
      catalog["githubResults.auditTemplatesFollowsOne"],
      catalog["githubResults.auditTemplatesLacksOne"],
      catalog["githubResults.auditTemplatesNoneOne"],
    ].join(", ");
    expect(
      screen.getByText(catalog["githubResults.auditTemplates"].replace("{parts}", parts)),
    ).toBeVisible();
  });

  it.each([
    ["githubResults.rateLimitRetryOne", { reason: "secondary-rate-limit", retryAfterSeconds: 1 }],
    [
      "githubResults.searchWaitOne",
      { reason: "search-window-limit", retryAfterSeconds: 1, operation: "github.search-code" },
    ],
  ] as const)("says one second in the singular for %s", (key, data) => {
    renderTranscript(
      refusalExchange({ operation: "github.pull-requests", outcome: "refused", ...data }),
    );
    expect(screen.getByText(catalog[key])).toBeVisible();
  });

  it("explains an unreachable GitHub read", () => {
    renderTranscript(
      refusalExchange({ operation: "github.issue", outcome: "refused", reason: "unreachable" }),
    );
    expect(screen.getByText(/could not reach GitHub|GitHub nicht erreichen/iu)).toBeVisible();
  });

  it("says one repository in the singular for the search coverage", () => {
    renderTranscript(
      readExchange({
        operation: "github.search-code",
        items: [],
        searchedRepositories: 1,
        totalRepositories: 1,
      }),
    );
    expect(
      screen.getByText(catalog["githubResults.searchCoverageOne"].replace("{searched}", "1")),
    ).toBeVisible();
  });

  it("names GitHub's reset time for the limit with a date, not a time of day", () => {
    const resetAt = 1_900_000_000;
    renderTranscript(
      refusalExchange({
        operation: "github.pull-requests",
        outcome: "refused",
        reason: "primary-rate-limit",
        resetAt,
      }),
    );
    const time = new Date(resetAt * 1000).toLocaleString(locale, {
      dateStyle: "medium",
      timeStyle: "short",
    });
    expect(
      screen.getByText(catalog["githubResults.rateLimitReset"].replace("{time}", time)),
    ).toBeVisible();
    // "um" belongs to a time of day; this value names a date as well.
    expect(screen.queryByText(/\bum\b/u)).toBeNull();
  });

  it("offers a button for the next window of an audit and sends its stored read", async () => {
    const user = userEvent.setup();
    const cursor = `aw-${"0".repeat(32)}-1-3`;
    sendMessage.mockResolvedValue({ status: "completed" });
    renderTranscript(audit({}, { truncated: true, nextCursor: cursor }), POD_ID);
    expect(screen.getByText(catalog["githubResults.morePages"])).toBeVisible();
    await user.click(screen.getByRole("button", { name: catalog["githubResults.showMore"] }));
    expect(sendMessage).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(sendMessage.mock.calls)).toContain(
      `[github-continue:synthetic-result:cursor=${cursor}]`,
    );
  });

  it("never says more is available without a way on when the audit cannot be continued", () => {
    const cursor = `aw-${"0".repeat(32)}-1-3`;
    const exchange = audit({}, { truncated: true, nextCursor: cursor });
    if (exchange.result === undefined) throw new Error("Missing synthetic result");
    // Without a server-minted invocation id no stored read can be named.
    renderTranscript(
      { ...exchange, result: { ...exchange.result, invocationId: "not a valid id" } },
      POD_ID,
    );
    expect(screen.queryByRole("button", { name: catalog["githubResults.showMore"] })).toBeNull();
    expect(screen.getByText(catalog["githubResults.morePagesAsk"])).toBeVisible();
    expect(screen.queryByText(catalog["githubResults.morePages"])).toBeNull();
  });

  it("renders the counts of a moved head in both languages", () => {
    renderTranscript(
      refusalExchange({
        operation: "github.submit-review",
        outcome: "refused",
        reason: "pull-request-changed",
        changedCommits: 1,
        changedFiles: 3,
        changedFilesAtLeast: true,
      }),
    );
    const since = fill(catalog["githubReview.movedHeadSince"], {
      commits: catalog["githubReview.movedHeadCommitOne"],
      files: fill(catalog["githubReview.movedHeadFilesAtLeast"], { count: 3 }),
    });
    expect(screen.getByText(since)).toBeVisible();
  });

  it.each([
    [1, "githubReview.movedHeadRewrittenOne"],
    [3, "githubReview.movedHeadRewritten"],
  ] as const)(
    "names a rewritten branch with %i dropped commits in both languages",
    (behindBy, key) => {
      renderTranscript(
        refusalExchange({
          operation: "github.submit-review",
          outcome: "refused",
          reason: "pull-request-changed",
          changedHistoryRewritten: true,
          changedBehindBy: behindBy,
        }),
      );
      expect(screen.getByText(fill(catalog[key], { count: behindBy }))).toBeVisible();
    },
  );

  it("names both sides of a range that crosses versions in both languages", () => {
    render(
      <I18nProvider>
        <GitHubReviewConfirmation
          review={{
            repository: "fixture/project",
            repositoryId: 1,
            number: 33,
            head: "a".repeat(40),
            digest: "b".repeat(64),
            event: "COMMENT",
            body: "Cross.",
            comments: [
              {
                path: "src/a.ts",
                line: 12,
                side: "RIGHT",
                startLine: 40,
                startSide: "LEFT",
                body: "x",
              },
            ],
          }}
        />
      </I18nProvider>,
    );
    const range = fill(catalog["githubReview.inlineRangeSides"], {
      start: 40,
      startSide: catalog["githubReview.left"],
      line: 12,
      side: catalog["githubReview.right"],
      path: "src/a.ts",
    });
    expect(screen.getAllByText(range)[0]).toBeVisible();
  });

  it("shows a long log from its end and starts the whole excerpt there too", () => {
    const scrolled: [string, number][] = [];
    const heights = vi.spyOn(HTMLElement.prototype, "scrollHeight", "get").mockReturnValue(480);
    const top = vi.spyOn(HTMLElement.prototype, "scrollTop", "set").mockImplementation(function (
      this: HTMLElement,
      value: number,
    ) {
      scrolled.push([this.tagName, value]);
    });
    try {
      const text = Array.from({ length: 30 }, (_, index) => `line ${String(index + 1)}`).join("\n");
      renderTranscript(
        readExchange({
          operation: "github.check-failures",
          outcome: "succeeded",
          repository: "synthetic/review",
          items: [{ type: "log", runId: 900, title: "build", text, untrusted: true }],
        }),
      );
      expect(scrolled.filter(([tag]) => tag === "PRE")).toEqual([["PRE", 480]]);
      const details = document.querySelector("details");
      if (details === null) throw new Error("Missing whole-log disclosure");
      details.open = true;
      fireEvent(details, new Event("toggle"));
      expect(scrolled.filter(([tag]) => tag === "PRE")).toEqual([
        ["PRE", 480],
        ["PRE", 480],
      ]);
    } finally {
      heights.mockRestore();
      top.mockRestore();
    }
  });
});

it("speaks to the person as du in the strings the review added", () => {
  const keys = [
    "chat.git.reason.pullConflicts",
    "chat.git.reason.ignoredFileOverwrite",
    "githubResults.auditReviewsIncomplete",
    "githubResults.auditReviewerUnknown",
    "githubResults.searchWaitOne",
  ] as const;
  // The German catalog addresses a person with du; the formal Sie and Ihr never appear.
  const formal = /\b\p{L}+en Sie\b|\bIhr(?:e|en|em|er|es)?\b|\bIhnen\b|(?:^|\. )Sie (?!sind|ist)/u;
  for (const key of keys) expect(OPTIONAL_WIDGET_DE_MESSAGES[key], key).not.toMatch(formal);
  expect(OPTIONAL_WIDGET_DE_MESSAGES["chat.git.reason.ignoredFileOverwrite"]).toContain(
    "Verschiebe oder entferne sie zuerst",
  );
});

it.each([
  ["github.review-summary", "issue", "issues", "GitHub issue"],
  ["github.pull-request", "issue", "issues", "GitHub issue"],
  ["github.issue", "pull-request", "pull", "GitHub pull request"],
])(
  "heads and links %s as the %s the number really names",
  (operation, numberIs, segment, title) => {
    const href = `https://github.com/fixture/project/${segment}/151`;
    renderTranscript(
      readExchange({
        operation,
        numberIs,
        outcome: "succeeded",
        repository: "fixture/project",
        items: [{ number: 151, title: "Synthetic", url: href }],
      }),
    );

    expect(screen.getByText(title)).toBeVisible();
    expect(screen.getByRole("link", { name: /151/u })).toHaveAttribute("href", href);
  },
);
