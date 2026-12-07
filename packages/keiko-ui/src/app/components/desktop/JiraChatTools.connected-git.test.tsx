import { render, screen, within } from "@testing-library/react";
import { axe } from "jest-axe";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ChatToolExchange, ChatToolTranscript } from "@oscharko-dev/keiko-contracts/bff-wire";
import type { CatalogJsonObject } from "@oscharko-dev/keiko-contracts/runtime/governed-tool-catalog";
import { createToolRef } from "@oscharko-dev/keiko-tool-catalog";
import { I18N_STORAGE_KEY, I18nProvider, loadLocaleMessages } from "@/lib/i18n";
import { loadOptionalWidgetMessages } from "@/lib/optional-widget-i18n";
import {
  CONNECTED_GIT_READ_TOOL_ALIAS,
  CONNECTED_GIT_READ_TOOL_ID,
  CONNECTED_GIT_TOOL_CONTRACT_VERSION,
  CONNECTED_GIT_WRITE_TOOL_ALIAS,
  CONNECTED_GIT_WRITE_TOOL_ID,
} from "./connected-git-tool-presentation";
import { JiraChatTools } from "./JiraChatTools";

const IDENTITY = {
  schemaVersion: 1,
  projectionDigest: null,
  effectStarted: false,
  metrics: { inputBytes: 10, outputBytes: 10, resultCount: 1, durationMs: 5 },
} as const;

function exchange(
  id: string,
  tool: "read" | "write",
  args: CatalogJsonObject,
  data: CatalogJsonObject,
): ChatToolExchange {
  const failed = data.outcome !== "completed" && data.outcome !== "observed";
  return {
    call: {
      id,
      name: tool === "read" ? CONNECTED_GIT_READ_TOOL_ALIAS : CONNECTED_GIT_WRITE_TOOL_ALIAS,
      arguments: args,
    },
    result: {
      ...IDENTITY,
      invocationId: `result-${id}`,
      toolRef: createToolRef(
        tool === "read" ? CONNECTED_GIT_READ_TOOL_ID : CONNECTED_GIT_WRITE_TOOL_ID,
        CONNECTED_GIT_TOOL_CONTRACT_VERSION,
      ),
      ...(failed
        ? { status: "failed", reason: "provider-reported-error", page: null }
        : {
            status: "completed",
            reason: "none",
            page: { truncated: false, reason: "none", cursor: null },
          }),
      data,
    } as NonNullable<ChatToolExchange["result"]>,
  };
}

const STATUS = exchange(
  "status",
  "read",
  { view: "status" },
  {
    outcome: "observed",
    content: { branch: "PRIVATE-BRANCH", files: ["PRIVATE-FILE"] },
    contentTrust: "untrusted-document-text",
  },
);
const BLAME_DENIED = exchange(
  "blame",
  "read",
  { view: "blame", path: "secrets/.env" },
  { outcome: "refused", reason: "path-denied" },
);
const COMMITTED = exchange(
  "commit",
  "write",
  { operation: "git.commit", message: "PRIVATE-MESSAGE" },
  { operation: "git.commit", outcome: "completed", pathCount: 2 },
);
const PROTECTED = exchange(
  "commit-main",
  "write",
  { operation: "git.commit", message: "PRIVATE-MESSAGE" },
  { operation: "git.commit", outcome: "blocked", pathCount: 0, reason: "protected-branch" },
);
const PULLED = exchange(
  "pull",
  "write",
  { operation: "git.pull" },
  { operation: "git.pull", outcome: "completed", pathCount: 0, reason: "up-to-date" },
);
const UNKNOWN = exchange(
  "push",
  "write",
  { operation: "git.push" },
  { operation: "git.push", outcome: "failed", pathCount: 0, reason: "a-reason-from-the-future" },
);

const BEHIND = exchange(
  "push-behind",
  "write",
  { operation: "git.push" },
  { operation: "git.push", outcome: "failed", pathCount: 0, reason: "fetch-first" },
);

const TOO_LONG = exchange(
  "push-too-long",
  "write",
  { operation: "git.push" },
  { operation: "git.push", outcome: "blocked", pathCount: 0, reason: "destination-too-long" },
);

const AMBIGUOUS = exchange(
  "push-ambiguous",
  "write",
  { operation: "git.push" },
  { operation: "git.push", outcome: "blocked", pathCount: 0, reason: "destination-ambiguous" },
);

const PROTECTED_STAGED = exchange(
  "commit-protected",
  "write",
  { operation: "git.commit" },
  { operation: "git.commit", outcome: "blocked", pathCount: 0, reason: "protected-paths-staged" },
);

const CONFLICTED = exchange(
  "commit-conflicted",
  "write",
  { operation: "git.commit" },
  { operation: "git.commit", outcome: "blocked", pathCount: 0, reason: "unresolved-conflicts" },
);

const INTENT_ONLY = exchange(
  "commit-intent-only",
  "write",
  { operation: "git.commit" },
  { operation: "git.commit", outcome: "blocked", pathCount: 0, reason: "intent-to-add-staged" },
);

const BRANCH_NOT_SWITCHED = exchange(
  "branch-not-switched",
  "write",
  { operation: "git.branch-create" },
  {
    operation: "git.branch-create",
    outcome: "failed",
    pathCount: 0,
    reason: "branch-created-switch-failed",
  },
);

const DECLINED: ChatToolExchange = {
  ...exchange(
    "push-declined",
    "write",
    { operation: "git.push" },
    { operation: "git.push", outcome: "approval-refused", pathCount: 0, reason: "declined" },
  ),
  approval: {
    kind: "mcp-chat-write",
    approvalId: "git-approval",
    chatId: "chat-1",
    configurationDigest: "a".repeat(64),
    invocationId: "push-declined",
    operation: "git.push",
    actionDigest: "b".repeat(64),
    requestedAt: 0,
    expiresAt: 1,
    state: "rejected",
    gitWrite: {
      operation: "git.push",
      paths: [],
      pathCount: 0,
      branch: "topic/plan",
      remote: "origin",
      revision: "c".repeat(40),
      effectDigest: "d".repeat(64),
    },
  },
};

/** The person approved, but Keiko could no longer use that approval when it came to run. */
const UNUSABLE: ChatToolExchange = {
  ...DECLINED,
  ...exchange(
    "push-unusable",
    "write",
    { operation: "git.push" },
    {
      operation: "git.push",
      outcome: "approval-refused",
      pathCount: 0,
      reason: "authority-denied",
    },
  ),
  approval: { ...DECLINED.approval, invocationId: "push-unusable", state: "approved" },
} as ChatToolExchange;

/** A transcript as a reloaded Chat holds it: plain JSON, no frozen tool reference. */
function restored(...exchanges: readonly ChatToolExchange[]): ChatToolTranscript {
  return JSON.parse(JSON.stringify({ schemaVersion: 1, exchanges })) as ChatToolTranscript;
}

const COPY = {
  en: {
    status: "Check Git status",
    lookUp: "Git look-up",
    failed: "Could not complete",
    pathDenied: "Keiko may not read this file.",
    commit: "Commit staged changes",
    done: "Done",
    files: "Files: 2",
    notChanged: "Nothing changed",
    protectedBranch: "This branch is protected. Create a branch for the change first.",
    pull: "Pull from the remote",
    upToDate: "Already up to date.",
    push: "Push to the remote",
    other: "Keiko cannot tell whether Git made this change. Ask for the Git status.",
    pullFirst: "The remote branch has commits this branch does not have yet. Pull them first.",
    tooLong: "The push address is too long to show for review.",
    ambiguous: "The push address cannot be shown unambiguously for review.",
    protectedStaged: "Some staged files cannot be shown for review.",
    conflicts: "Some files still have unresolved conflicts.",
    intentToAdd: "Some files are only marked to be added. Stage them first.",
    branchCreate: "Create and switch to a branch",
    branchNotSwitched: "The branch was created, but Keiko could not switch to it.",
    confirm: "Confirm Git change",
    declined: "Action declined",
    notApproved: "Not approved, nothing changed",
    notAllowed: "This Chat may not make this change right now.",
  },
  de: {
    status: "Git-Status prüfen",
    lookUp: "Git-Abfrage",
    failed: "Konnte nicht abgeschlossen werden",
    pathDenied: "Keiko darf diese Datei nicht lesen.",
    commit: "Vorgemerkte Änderungen committen",
    done: "Erledigt",
    files: "Dateien: 2",
    notChanged: "Nichts geändert",
    protectedBranch:
      "Dieser Branch ist geschützt. Zuerst einen eigenen Branch für die Änderung anlegen.",
    pull: "Vom Remote übernehmen",
    upToDate: "Bereits auf dem neuesten Stand.",
    push: "Zum Remote pushen",
    other:
      "Keiko kann nicht sagen, ob Git diese Änderung vorgenommen hat. Nach dem Git-Status fragen.",
    pullFirst:
      "Der Remote-Branch hat Commits, die dieser Branch noch nicht hat. Diese zuerst übernehmen.",
    tooLong: "Die Push-Adresse ist zu lang, um sie zur Prüfung anzuzeigen.",
    ambiguous: "Die Push-Adresse lässt sich nicht eindeutig zur Prüfung anzeigen.",
    protectedStaged: "Einige vorgemerkte Dateien lassen sich nicht zur Prüfung anzeigen.",
    conflicts: "Einige Dateien haben noch ungelöste Konflikte.",
    intentToAdd: "Einige Dateien sind nur zum Hinzufügen markiert. Diese zuerst vormerken.",
    branchCreate: "Branch anlegen und wechseln",
    branchNotSwitched: "Der Branch wurde angelegt, aber Keiko konnte nicht zu ihm wechseln.",
    confirm: "Git-Änderung bestätigen",
    declined: "Aktion abgelehnt",
    notApproved: "Nicht freigegeben, nichts geändert",
    notAllowed: "Dieser Chat darf diese Änderung gerade nicht vornehmen.",
  },
} as const;
/** Nothing of the repository, the tool's own vocabulary or another connector's wording shows. */
const LEAKS =
  /PRIVATE|untrusted|contentTrust|outcome|pathCount|protected-branch|up-to-date|fetch-first|a-reason|Jira|MCP|git_read|git_write|readable view|lesbare Ansicht/u;

function show(transcript: ChatToolTranscript): ReturnType<typeof render> {
  return render(
    <I18nProvider>
      <JiraChatTools transcript={transcript} turnState="completed" messageId="private-message" />
    </I18nProvider>,
  );
}

function stepCount(label: string): number {
  return screen.queryAllByText((content) => content.endsWith(`. ${label}`)).length;
}

afterEach(() => localStorage.removeItem(I18N_STORAGE_KEY));
describe.each(["en", "de"] as const)("Git look-ups and changes in a Chat, in %s", (locale) => {
  const copy = COPY[locale];
  beforeEach(async () => {
    await Promise.all([loadLocaleMessages(locale), loadOptionalWidgetMessages(locale)]);
    localStorage.setItem(I18N_STORAGE_KEY, locale);
  });

  it("names a look-up as a step and adds no card when it succeeded", async () => {
    const { container } = show(restored(STATUS));
    expect(stepCount(copy.status)).toBe(1);
    expect(screen.queryByRole("region", { name: copy.lookUp })).toBeNull();
    expect(container.textContent).not.toMatch(LEAKS);
    expect(await axe(container)).toHaveNoViolations();
  });

  it("says in one sentence why a look-up was refused", async () => {
    const { container } = show(restored(BLAME_DENIED));
    const card = within(screen.getByRole("region", { name: copy.lookUp }));
    expect(card.getByText(copy.failed)).toBeTruthy();
    expect(card.getByText(copy.pathDenied)).toBeTruthy();
    expect(container.textContent).not.toMatch(LEAKS);
    expect(await axe(container)).toHaveNoViolations();
  });

  it("titles a change by what it did and says it is done", async () => {
    const { container } = show(restored(COMMITTED, PULLED));
    const commit = within(screen.getByRole("region", { name: copy.commit }));
    expect(commit.getByText(copy.done)).toBeTruthy();
    expect(commit.getByText(copy.files)).toBeTruthy();
    const pull = within(screen.getByRole("region", { name: copy.pull }));
    expect(pull.getByText(copy.upToDate)).toBeTruthy();
    expect(container.textContent).not.toMatch(LEAKS);
    expect(await axe(container)).toHaveNoViolations();
  });

  it("says that nothing changed and why, for a refused or failed change", async () => {
    const { container } = show(restored(PROTECTED, UNKNOWN));
    const commit = within(screen.getByRole("region", { name: copy.commit }));
    expect(commit.getByText(copy.notChanged)).toBeTruthy();
    expect(commit.getByText(copy.protectedBranch)).toBeTruthy();
    const push = within(screen.getByRole("region", { name: copy.push }));
    expect(push.getByText(copy.failed)).toBeTruthy();
    expect(push.getByText(copy.other)).toBeTruthy();
    expect(container.textContent).not.toMatch(LEAKS);
    expect(await axe(container)).toHaveNoViolations();
  });

  it("says a declined change once, on its decision card", async () => {
    const { container } = show(restored(DECLINED));
    const decision = within(screen.getByRole("region", { name: copy.confirm }));
    expect(decision.getByText(copy.declined)).toBeTruthy();
    expect(screen.queryByRole("region", { name: copy.push })).toBeNull();
    expect(screen.queryByText(copy.notApproved)).toBeNull();
    expect(stepCount(copy.push)).toBe(1);
    expect(container.textContent).not.toMatch(LEAKS);
    expect(await axe(container)).toHaveNoViolations();
  });

  it("says why an approved change was not made", async () => {
    const { container } = show(restored(UNUSABLE));
    const card = screen.getByRole("region", { name: copy.push });
    const push = within(card);
    expect(push.getByText(copy.notChanged)).toBeTruthy();
    expect(push.getByText(copy.notAllowed)).toBeTruthy();
    expect(screen.queryByText(copy.notApproved)).toBeNull();
    // The decision card's own hint says "outcome" in plain English; the change's card leaks nothing.
    expect(card.textContent).not.toMatch(LEAKS);
    expect(await axe(container)).toHaveNoViolations();
  });

  it("names the files once when the decision card already lists them", async () => {
    const approved: ChatToolExchange = {
      ...COMMITTED,
      approval: {
        ...DECLINED.approval,
        invocationId: "commit",
        operation: "git.commit",
        state: "claimed",
        gitWrite: {
          operation: "git.commit",
          paths: ["docs/april.md", "docs/may.md"],
          pathCount: 2,
          branch: "topic/plan",
          message: "Record the plan",
          effectDigest: "d".repeat(64),
        },
      },
    } as ChatToolExchange;
    show(restored(approved));
    const commit = within(screen.getByRole("region", { name: copy.commit }));
    expect(commit.getByText(copy.done)).toBeTruthy();
    expect(commit.queryByText(copy.files)).toBeNull();
    expect(screen.getByText("docs/april.md")).toBeTruthy();
  });

  it.each([
    ["too long for its card", TOO_LONG, "tooLong"],
    ["that could be misread", AMBIGUOUS, "ambiguous"],
  ] as const)("says why a push to an address %s was not offered", async (_, write, sentence) => {
    const { container } = show(restored(write));
    const push = within(screen.getByRole("region", { name: copy.push }));
    expect(push.getByText(copy.notChanged)).toBeTruthy();
    expect(push.getByText(copy[sentence])).toBeTruthy();
    expect(await axe(container)).toHaveNoViolations();
  });

  it.each([
    ["staged files it may not show", PROTECTED_STAGED, "protectedStaged"],
    ["unresolved conflicts", CONFLICTED, "conflicts"],
    ["files only marked to be added", INTENT_ONLY, "intentToAdd"],
  ] as const)("says why a commit with %s was not offered", async (_, write, sentence) => {
    const { container } = show(restored(write));
    const commit = within(screen.getByRole("region", { name: copy.commit }));
    expect(commit.getByText(copy.notChanged)).toBeTruthy();
    expect(commit.getByText(copy[sentence])).toBeTruthy();
    expect(await axe(container)).toHaveNoViolations();
  });

  it("says that a branch exists when Keiko could not switch to it", async () => {
    const { container } = show(restored(BRANCH_NOT_SWITCHED));
    const branch = within(screen.getByRole("region", { name: copy.branchCreate }));
    expect(branch.getByText(copy.failed)).toBeTruthy();
    expect(branch.getByText(copy.branchNotSwitched)).toBeTruthy();
    expect(container.textContent).not.toMatch(LEAKS);
    expect(await axe(container)).toHaveNoViolations();
  });

  it("tells the person to pull first when the remote has newer commits", async () => {
    const { container } = show(restored(BEHIND));
    const push = within(screen.getByRole("region", { name: copy.push }));
    expect(push.getByText(copy.pullFirst)).toBeTruthy();
    expect(container.textContent).not.toMatch(LEAKS);
    expect(await axe(container)).toHaveNoViolations();
  });
});
