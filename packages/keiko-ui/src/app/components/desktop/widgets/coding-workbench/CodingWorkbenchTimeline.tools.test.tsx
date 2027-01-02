import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useLayoutEffect, type ReactElement } from "react";
import { axe } from "jest-axe";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  AvailableCodingSafeActivityFeed,
  CodingSafeActivityTool,
  CodingSafeActivityToolOutput,
} from "@oscharko-dev/keiko-contracts";
import type { CodingSafeActivityToolPresentation } from "@oscharko-dev/keiko-contracts/runtime/coding-safe-activity";

import { I18nProvider, I18N_STORAGE_KEY, loadLocaleMessages } from "@/lib/i18n";
import type { UseCodingWorkbenchQuestionsResult } from "@/lib/useCodingWorkbenchQuestions";
import { getCodingAppSessionToolDetail } from "@/lib/coding-app-session-channel-api";
import * as toolDetails from "@/lib/useCodingWorkbenchToolDetails";
import { toolDetailKey } from "@/lib/codingWorkbenchToolDetailReader";
import { Timeline } from "./CodingWorkbenchTimeline";
import { toolGroupSummary } from "./CodingWorkbenchToolDetail";
import { TOOL_DETAIL_READ_CONCURRENCY } from "@/lib/codingWorkbenchToolDetailReader";

vi.mock("@/lib/coding-app-session-channel-api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/coding-app-session-channel-api")>();
  return { ...actual, getCodingAppSessionToolDetail: vi.fn() };
});

const detailRequest = vi.mocked(getCodingAppSessionToolDetail);

const AT = "2026-07-19T12:00:00.000Z";

const IDLE_QUESTIONS: UseCodingWorkbenchQuestionsResult = {
  status: "empty",
  questions: [],
  errorCode: null,
  mutationFailure: null,
  answer: vi.fn(() => Promise.resolve(true)),
  reject: vi.fn(() => Promise.resolve(true)),
  retry: vi.fn(),
};

function shell(
  callId: string,
  state: CodingSafeActivityTool["state"],
  presentation: CodingSafeActivityTool["presentation"],
): CodingSafeActivityTool {
  return {
    callId,
    tool: "shell",
    state,
    occurredAt: AT,
    ...(presentation ? { presentation } : {}),
  };
}

function feedOf(tools: readonly CodingSafeActivityTool[]): AvailableCodingSafeActivityFeed {
  return {
    schemaVersion: "1",
    availability: "available",
    runId: "run-1",
    updatedAt: AT,
    turns: [{ turnId: "turn-1", messages: [], tools, truncated: false }],
    truncated: false,
    droppedEventCount: 0,
  };
}

function timelineWithTools(tools: readonly CodingSafeActivityTool[]): ReactElement {
  return (
    <I18nProvider>
      <Timeline
        active={false}
        events={[]}
        activity={{ status: "live", feed: feedOf(tools), errorCode: null, retry: vi.fn() }}
        questions={IDLE_QUESTIONS}
      />
    </I18nProvider>
  );
}

function renderTools(tools: readonly CodingSafeActivityTool[]): HTMLElement {
  return render(timelineWithTools(tools)).container;
}

function row(container: HTMLElement, callIndex: number): HTMLDetailsElement {
  const rows = container.querySelectorAll<HTMLDetailsElement>(
    '[data-timeline-kind="tool"] details',
  );
  const found = rows[callIndex];
  if (found === undefined) throw new TypeError(`missing tool row ${String(callIndex)}`);
  return found;
}

function toggleToolRow(details: HTMLDetailsElement, open: boolean): void {
  details.open = open;
  fireEvent(details, new Event("toggle"));
}

const FAILED_TEST_RUN = shell("call-test", "failed", {
  exitCode: 1,
  failureOrigin: "command-failed",
  failureCount: 3,
  durationMs: 4_200,
  command: { text: "npm test -- --runInBand", truncated: false },
  output: {
    head: "> test\n> vitest run",
    tail: "FAIL src/a.test.ts\nError: expected 2 to be 3",
    lineCount: 140,
    hiddenLineCount: 115,
    truncated: false,
  },
});

afterEach(() => {
  cleanup();
  detailRequest.mockReset();
  window.localStorage.removeItem(I18N_STORAGE_KEY);
});

// A refusal origin identifies who stopped the step. Only the closed cause names the remedy.
// The expected sentences are independent of the translator used to render the row.
const REFUSED_EDITS = [
  {
    cause: "DIRTY",
    facts: { refusalReason: "DIRTY" },
    en: "The file has unsaved changes. Save it before continuing.",
    de: "Die Datei enthält ungespeicherte Änderungen. Speichere sie, bevor du fortfährst.",
  },
  {
    cause: "VERSION_MISMATCH",
    facts: { refusalReason: "VERSION_MISMATCH" },
    en: "The file changed since the last read. Ask Keiko to read it again.",
    de: "Die Datei hat sich seit dem Lesen geändert. Bitte Keiko, sie erneut zu lesen.",
  },
  {
    cause: "CONTENT_HASH_MISMATCH",
    facts: { refusalReason: "CONTENT_HASH_MISMATCH" },
    en: "The file changed since the last read. Ask Keiko to read it again.",
    de: "Die Datei hat sich seit dem Lesen geändert. Bitte Keiko, sie erneut zu lesen.",
  },
  {
    cause: "NO_ACTIVE_SESSION",
    facts: { refusalReason: "NO_ACTIVE_SESSION" },
    en: "No Workbench is connected for this run. Reopen this task and keep it open.",
    de: "Für diesen Lauf ist keine Workbench verbunden. Öffne diese Aufgabe erneut und lass sie geöffnet.",
  },
  {
    cause: "NO_ACTIVE_BRIDGE",
    facts: { refusalReason: "NO_ACTIVE_BRIDGE" },
    en: "The Workbench disconnected. Reopen this task and keep it open.",
    de: "Die Verbindung zur Workbench wurde getrennt. Öffne diese Aufgabe erneut und lass sie geöffnet.",
  },
  {
    cause: "OUT_OF_SCOPE",
    facts: { refusalReason: "OUT_OF_SCOPE" },
    en: "This task cannot change the file. Check the selected folder and permissions.",
    de: "Diese Aufgabe darf die Datei nicht ändern. Prüfe Ordner und Berechtigungen.",
  },
  {
    cause: "POLICY_DENIED",
    facts: { refusalReason: "POLICY_DENIED" },
    en: "Keiko blocked this edit. Check the task permissions.",
    de: "Keiko hat diese Änderung blockiert. Prüfe die Berechtigungen der Aufgabe.",
  },
  {
    cause: "APPROVAL_REQUIRED",
    facts: { refusalReason: "APPROVAL_REQUIRED" },
    en: "This edit needs approval. Request a new proposal for review.",
    de: "Diese Änderung braucht deine Freigabe. Fordere einen neuen Vorschlag zur Prüfung an.",
  },
  {
    cause: "QUEUE_FULL",
    facts: { refusalReason: "QUEUE_FULL" },
    en: "The review queue is full. Finish the pending reviews first.",
    de: "Die Warteschlange ist voll. Schließe zuerst die offenen Prüfungen ab.",
  },
  {
    cause: "LIMIT_EXCEEDED",
    facts: { refusalReason: "LIMIT_EXCEEDED" },
    en: "The edit was too large. Request smaller changes.",
    de: "Die Änderung war zu groß. Bitte um kleinere Änderungen.",
  },
  {
    cause: "DUPLICATE_ACTION",
    facts: { refusalReason: "DUPLICATE_ACTION" },
    en: "This edit was already requested. Check the earlier result.",
    de: "Diese Änderung wurde bereits angefordert. Prüfe das frühere Ergebnis.",
  },
  {
    cause: "MUTATION_IN_FLIGHT",
    facts: { refusalReason: "MUTATION_IN_FLIGHT" },
    en: "Another edit is pending. Wait for its result.",
    de: "Eine andere Änderung steht noch aus. Warte auf ihr Ergebnis.",
  },
  {
    cause: "REDIRECT_BLOCKED",
    facts: { refusalReason: "REDIRECT_BLOCKED" },
    en: "Keiko blocked a redirect from the editor. Check the files before continuing.",
    de: "Keiko hat eine Umleitung des Editors blockiert. Prüfe die Dateien, bevor du fortfährst.",
  },
  {
    cause: "WORKSPACE_ACCESS_LOST",
    facts: { refusalReason: "WORKSPACE_ACCESS_LOST" },
    en: "Keiko lost access to the folder. Reconnect it to continue.",
    de: "Keiko hat den Zugriff auf den Arbeitsordner verloren. Verbinde ihn erneut.",
  },
  {
    cause: "FILE_NOT_UTF8",
    facts: { refusalReason: "FILE_NOT_UTF8" },
    en: "The file was left unchanged because it is not saved as UTF-8 text. Check its encoding.",
    de: "Die Datei blieb unverändert. Prüfe, ob sie als UTF-8-Text gespeichert ist.",
  },
  {
    cause: "ci-observation-required",
    facts: { refusalReason: "ci-observation-required" },
    en: "This change needs the latest CI result. Check that result first.",
    de: "Diese Änderung erfordert das aktuelle CI-Ergebnis. Prüfe zuerst dieses Ergebnis.",
  },
  {
    cause: "EDIT_IDENTITY_MISMATCH",
    facts: { refusalReason: "EDIT_IDENTITY_MISMATCH" },
    en: "The edit did not match this run or session. Reopen this task.",
    de: "Die Änderung passt nicht zum Lauf oder zur Sitzung. Öffne diese Aufgabe erneut.",
  },
  {
    cause: "EDIT_LEASE_REFUSED",
    facts: { refusalReason: "EDIT_LEASE_REFUSED" },
    en: "Write permission was missing. Check this task's permissions.",
    de: "Die Schreibfreigabe fehlte. Prüfe die Berechtigungen der Aufgabe.",
  },
  {
    cause: "EDIT_WORKSPACE_UNAVAILABLE",
    facts: { refusalReason: "EDIT_WORKSPACE_UNAVAILABLE" },
    en: "The workspace folder is unavailable. Reconnect it to continue.",
    de: "Der Arbeitsordner ist nicht verfügbar. Verbinde ihn erneut.",
  },
  {
    cause: "EDIT_OUTSIDE_WORKSPACE",
    facts: { refusalReason: "EDIT_OUTSIDE_WORKSPACE" },
    en: "The file is outside the workspace. Check the selected folder.",
    de: "Die Datei liegt außerhalb des Arbeitsbereichs. Prüfe den gewählten Ordner.",
  },
  {
    cause: "EDIT_REVIEW_REQUIRED",
    facts: { refusalReason: "EDIT_REVIEW_REQUIRED" },
    en: "The change needs approval and was not queued. Request a new proposal for review.",
    de: "Die Änderung braucht deine Freigabe und liegt noch nicht zur Prüfung vor. Fordere einen neuen Vorschlag an.",
  },
  {
    cause: "EDIT_WRITE_BUSY",
    facts: { refusalReason: "EDIT_WRITE_BUSY" },
    en: "Another change is still being written. Wait for it to finish.",
    de: "Eine andere Änderung wird noch gespeichert. Warte, bis sie fertig ist.",
  },
  {
    cause: "EDIT_VALIDATION_FAILED",
    facts: { refusalReason: "EDIT_VALIDATION_FAILED" },
    en: "The final check rejected the edit. Review the current files.",
    de: "Die letzte Prüfung hat die Änderung abgelehnt. Prüfe die aktuellen Dateien.",
  },
  {
    cause: "EDIT_LEASE_ROLLED_BACK",
    facts: { refusalReason: "EDIT_LEASE_ROLLED_BACK" },
    en: "Write permission ended. Keiko restored the files. Check access.",
    de: "Die Schreibfreigabe endete. Keiko hat die Dateien wiederhergestellt. Prüfe den Zugriff.",
  },
  {
    cause: "workspace-access-lost",
    facts: { refusalReason: "EDIT_PREPARE_FAILED", editPrepareCause: "workspace-access-lost" },
    en: "Keiko lost access to the folder. Reconnect it to continue.",
    de: "Keiko hat den Zugriff auf den Arbeitsordner verloren. Verbinde ihn erneut.",
  },
  {
    cause: "guard-denied",
    facts: { refusalReason: "EDIT_PREPARE_FAILED", editPrepareCause: "guard-denied" },
    en: "This run can no longer edit files. Check its permissions.",
    de: "Dieser Lauf darf keine Dateien mehr ändern. Prüfe seine Berechtigungen.",
  },
  {
    cause: "binding-unavailable",
    facts: { refusalReason: "EDIT_PREPARE_FAILED", editPrepareCause: "binding-unavailable" },
    en: "Keiko could not link the edit to this run and workspace. Reopen this task.",
    de: "Keiko konnte die Änderung diesem Lauf und Arbeitsbereich nicht zuordnen. Öffne diese Aufgabe erneut.",
  },
  {
    cause: "editor-context-unavailable",
    facts: { refusalReason: "EDIT_PREPARE_FAILED", editPrepareCause: "editor-context-unavailable" },
    en: "Keiko could not link the edit to this run and workspace. Reopen this task.",
    de: "Keiko konnte die Änderung diesem Lauf und Arbeitsbereich nicht zuordnen. Öffne diese Aufgabe erneut.",
  },
  {
    cause: "lease-unavailable",
    facts: { refusalReason: "EDIT_PREPARE_FAILED", editPrepareCause: "lease-unavailable" },
    en: "Keiko could not obtain write permission. Check this task's permissions.",
    de: "Keiko erhielt keine Schreibfreigabe. Prüfe die Berechtigungen der Aufgabe.",
  },
  {
    cause: "unsupported-platform",
    facts: {
      refusalReason: "EDIT_PREPARE_FAILED",
      editPrepareCause: "replacement-read-failed",
      editReadReason: "unsupported-platform",
    },
    en: "The file reader does not support this platform. Check the file manually.",
    de: "Der Dateizugriff wird auf diesem System nicht unterstützt. Prüfe die Datei manuell.",
  },
  {
    cause: "workspace-unavailable",
    facts: {
      refusalReason: "EDIT_PREPARE_FAILED",
      editPrepareCause: "replacement-read-failed",
      editReadReason: "workspace-unavailable",
    },
    en: "The folder is unavailable. Reconnect it to continue.",
    de: "Der Arbeitsordner ist nicht verfügbar. Verbinde ihn erneut.",
  },
  {
    cause: "artifact-unverified",
    facts: {
      refusalReason: "EDIT_PREPARE_FAILED",
      editPrepareCause: "replacement-read-failed",
      editReadReason: "artifact-unverified",
    },
    en: "Keiko could not verify the file reader. Check the installation.",
    de: "Keiko konnte das Leseprogramm nicht überprüfen. Prüfe die Installation.",
  },
  {
    cause: "busy",
    facts: {
      refusalReason: "EDIT_PREPARE_FAILED",
      editPrepareCause: "replacement-read-failed",
      editReadReason: "busy",
    },
    en: "The file reader was busy. Wait for the current read to finish.",
    de: "Das Leseprogramm war ausgelastet. Warte, bis der Lesevorgang abgeschlossen ist.",
  },
  {
    cause: "denied",
    facts: {
      refusalReason: "EDIT_PREPARE_FAILED",
      editPrepareCause: "replacement-read-failed",
      editReadReason: "denied",
    },
    en: "Read access to the file was denied. Check its permissions.",
    de: "Der Lesezugriff auf die Datei wurde verweigert. Prüfe ihre Berechtigungen.",
  },
  {
    cause: "not-text",
    facts: {
      refusalReason: "EDIT_PREPARE_FAILED",
      editPrepareCause: "replacement-read-failed",
      editReadReason: "not-text",
    },
    en: "The file is not UTF-8 text. Check its encoding.",
    de: "Die Datei enthält keinen gültigen UTF-8-Text. Prüfe die Zeichenkodierung.",
  },
  {
    cause: "too-large",
    facts: {
      refusalReason: "EDIT_PREPARE_FAILED",
      editPrepareCause: "replacement-read-failed",
      editReadReason: "too-large",
    },
    en: "The file exceeds the read limit. Check it manually.",
    de: "Die Datei überschreitet das Leselimit. Prüfe sie manuell.",
  },
  {
    cause: "unstable",
    facts: {
      refusalReason: "EDIT_PREPARE_FAILED",
      editPrepareCause: "replacement-read-failed",
      editReadReason: "unstable",
    },
    en: "The file changed during the read. Wait until saving finishes.",
    de: "Die Datei hat sich beim Lesen geändert. Warte, bis sie gespeichert ist.",
  },
  {
    cause: "postflight-refused",
    facts: {
      refusalReason: "EDIT_PREPARE_FAILED",
      editPrepareCause: "replacement-read-failed",
      editReadReason: "postflight-refused",
    },
    en: "The check after reading failed. Check the file and permissions.",
    de: "Die Prüfung nach dem Lesen ist fehlgeschlagen. Prüfe die Datei und ihre Berechtigungen.",
  },
  {
    cause: "preflight-refused",
    facts: {
      refusalReason: "EDIT_PREPARE_FAILED",
      editPrepareCause: "replacement-read-failed",
      editReadReason: "preflight-refused",
    },
    en: "The check before reading failed. Check the file and permissions.",
    de: "Die Prüfung vor dem Lesen ist fehlgeschlagen. Prüfe die Datei und ihre Berechtigungen.",
  },
] as const;

describe.each(["en", "de"] as const)("blocked edit guidance in %s", (locale) => {
  it.each(REFUSED_EDITS)(
    "keeps the reason and next action for $cause when folded",
    async ({ facts, en, de }) => {
      await loadLocaleMessages(locale);
      window.localStorage.setItem(I18N_STORAGE_KEY, locale);
      const container = renderTools([
        {
          callId: "refused-edit",
          tool: "keiko_changeset_edit",
          state: "failed",
          occurredAt: AT,
          presentation: { ...facts, failureOrigin: "keiko-refused" },
        },
      ]);
      const entry = row(container, 0);
      const text = locale === "en" ? en : de;
      expect(entry.open).toBe(true);
      expect(entry).toHaveTextContent(text);
      expect(entry).not.toHaveTextContent(facts.refusalReason);
      toggleToolRow(entry, false);
      expect(entry.querySelector("summary")).toHaveTextContent(text);
      toggleToolRow(entry, true);
      expect(entry.querySelector("summary")).not.toHaveTextContent(text);
      expect(entry).toHaveTextContent(text);
    },
  );
});

it.each(["en", "de"] as const)(
  "names the edit refusal and the state of the files in %s",
  async (locale) => {
    await loadLocaleMessages(locale);
    window.localStorage.setItem(I18N_STORAGE_KEY, locale);
    const cases = [
      [
        {
          refusalReason: "EDIT_PREPARE_FAILED",
          editPrepareCause: "binding-unavailable",
          failureOrigin: "keiko-refused",
        },
        "could not link the edit",
        "diesem Lauf und Arbeitsbereich nicht zuordnen",
      ],
      [
        {
          refusalReason: "EDIT_PREPARE_FAILED",
          editPrepareCause: "replacement-read-failed",
          editReadReason: "denied",
          affectedRelativePath: "src/changes.ts",
          failureOrigin: "keiko-refused",
        },
        "Read access to the file was denied",
        "Lesezugriff auf die Datei wurde verweigert",
      ],
      [
        {
          refusalReason: "EDIT_PREPARE_FAILED",
          editPrepareCause: "editor-context-unavailable",
          failureOrigin: "keiko-refused",
        },
        "could not link the edit",
        "diesem Lauf und Arbeitsbereich nicht zuordnen",
      ],
      [
        { refusalReason: "EDIT_WRITE_BUSY", failureOrigin: "keiko-refused" },
        "Another change is still being written",
        "Eine andere Änderung wird noch gespeichert",
      ],
      [
        { refusalReason: "EDIT_WRITE_NOT_APPLIED", failureOrigin: "tool-error" },
        "Keiko changed no files. Check folder access and whether another app has a file open.",
        "Keiko hat keine Datei geändert. Prüfe den Ordnerzugriff und ob eine andere App eine Datei sperrt.",
      ],
      [
        {
          refusalReason: "EDIT_WRITE_NOT_APPLIED",
          failureOrigin: "tool-error",
          affectedRelativePath: "src/one.ts",
        },
        "Keiko changed no files. The file is open in another program. Close it there before retrying.",
        "Keiko hat keine Datei geändert. Die Datei ist in einem anderen Programm geöffnet. Schließe sie dort vor einem neuen Versuch.",
      ],
      [
        {
          refusalReason: "EDIT_WRITE_ROLLED_BACK",
          failureOrigin: "tool-error",
          affectedRelativePath: "src/two.ts",
        },
        "Keiko restored the files. The file is open in another program. Close it there before retrying.",
        "Keiko hat die Dateien wiederhergestellt. Die Datei ist in einem anderen Programm geöffnet. Schließe sie dort vor einem neuen Versuch.",
      ],
      [
        { refusalReason: "EDIT_LEASE_ROLLED_BACK", failureOrigin: "keiko-refused" },
        "Write permission ended. Keiko restored the files",
        "Die Schreibfreigabe endete. Keiko hat die Dateien wiederhergestellt",
      ],
      [
        { refusalReason: "EDIT_CANCELLED_ROLLED_BACK", failureOrigin: "cancelled" },
        "Edit cancelled. Keiko restored the files",
        "Änderung abgebrochen. Keiko hat die Dateien wiederhergestellt",
      ],
      [
        { refusalReason: "EDIT_WRITE_ROLLED_BACK", failureOrigin: "tool-error" },
        "restored the previous files",
        "die Dateien wiederhergestellt",
      ],
      [
        { refusalReason: "EDIT_RESULT_UNAVAILABLE", failureOrigin: "tool-error" },
        "could not confirm whether the edit took effect",
        "unklar, ob die Änderung angewendet wurde",
      ],
    ] as const;
    const container = renderTools(
      cases.map(([presentation], index) => ({
        callId: `edit-${String(index)}`,
        tool: "keiko_changeset_edit",
        state: "failed",
        occurredAt: AT,
        presentation,
      })),
    );
    cases.forEach(([facts, en, de], index) => {
      const entry = row(container, index);
      expect(entry.dataset.failureOrigin).toBe(facts.failureOrigin);
      expect(entry).toHaveTextContent(locale === "en" ? en : de);
      expect(entry).not.toHaveAttribute("data-held-up");
      expect(entry).not.toHaveTextContent(facts.refusalReason);
      if ("affectedRelativePath" in facts)
        expect(entry).toHaveTextContent(facts.affectedRelativePath);
    });
  },
);

// Nothing holds the file here: Keiko refused the step because an earlier edit left a temporary file.
it.each(["en", "de"] as const)(
  "names a leftover file, its folder and the next step in %s",
  async (locale) => {
    await loadLocaleMessages(locale);
    window.localStorage.setItem(I18N_STORAGE_KEY, locale);
    const name = ".keiko-remove.913dc4e0-e201-4365-ad80-8020c8ccaa1d.tmp";
    const failed = (
      tool: string,
      presentation: NonNullable<CodingSafeActivityTool["presentation"]>,
    ): CodingSafeActivityTool => ({
      callId: tool,
      tool,
      state: "failed",
      occurredAt: AT,
      presentation: { ...presentation, failureOrigin: "keiko-refused" },
    });
    const container = renderTools([
      failed("keiko_changeset_edit", {
        refusalReason: "EDIT_WRITE_NOT_APPLIED",
        affectedRelativePath: `src/deep/${name}`,
      }),
      failed("keiko_workspace_read", { affectedRelativePath: name }),
    ]);
    const words =
      locale === "en"
        ? {
            edit: `Keiko changed no files. An earlier edit left the temporary file ${name} in the folder src/deep,`,
            read: `Keiko didn’t read the file. An earlier edit left the temporary file ${name} in this project,`,
            next: "save a copy of the temporary file elsewhere, then delete the temporary file",
            wrong: /open in another program|did not allow|Affected file/u,
          }
        : {
            edit: `Keiko hat keine Datei geändert. Eine frühere Änderung hat die temporäre Datei ${name} im Ordner src/deep hinterlassen,`,
            read: `Keiko hat die Datei nicht gelesen. Eine frühere Änderung hat die temporäre Datei ${name} in diesem Projekt hinterlassen,`,
            next: "speichere eine Kopie der temporären Datei an einem anderen Ort und lösche dann die temporäre Datei",
            wrong: /anderen Programm geöffnet|nicht zugelassen|Betroffene Datei/u,
          };
    for (const [index, lead] of [words.edit, words.read].entries()) {
      const entry = row(container, index);
      expect(entry).toHaveTextContent(lead);
      expect(entry).toHaveTextContent(words.next);
      expect(entry).toHaveAttribute("data-held-up", "true");
      expect(entry).not.toHaveTextContent(words.wrong);
    }
  },
);

// The file is the person's own content here, so the row must never call it a leftover to delete.
it.each(["en", "de"] as const)(
  "names the original Keiko kept after an incomplete rollback in %s",
  async (locale) => {
    await loadLocaleMessages(locale);
    window.localStorage.setItem(I18N_STORAGE_KEY, locale);
    const name = ".keiko-remove.913dc4e0-e201-4365-ad80-8020c8ccaa1d.tmp";
    const container = renderTools(
      [`src/deep/${name}`, name, undefined].map((affectedRelativePath, index) => ({
        callId: `rollback-${String(index)}`,
        tool: "keiko_changeset_edit",
        state: "failed",
        occurredAt: AT,
        presentation: {
          refusalReason: "EDIT_ROLLBACK_INCOMPLETE",
          failureOrigin: "tool-error",
          ...(affectedRelativePath === undefined ? {} : { affectedRelativePath }),
        },
      })),
    );
    const words =
      locale === "en"
        ? {
            lead: "Some files could not be restored.",
            folder: `Keiko kept your original file as ${name} in the folder src/deep. Copy back what is missing before you delete it. Other files named “.keiko-remove…” can be originals too.`,
            project: `Keiko kept your original file as ${name} in this project.`,
            review: "Review the workspace before continuing.",
            wrong: /Affected file|temporary file/u,
          }
        : {
            lead: "Einige Dateien konnten nicht wiederhergestellt werden.",
            folder: `Keiko hat deine ursprüngliche Datei als ${name} im Ordner src/deep behalten. Übernimm daraus, was fehlt, bevor du sie löschst. Auch andere Dateien mit dem Namen „.keiko-remove…“ können Originale sein.`,
            project: `Keiko hat deine ursprüngliche Datei als ${name} in diesem Projekt behalten.`,
            review: "Prüfe den Arbeitsbereich, bevor du fortfährst.",
            wrong: /Betroffene Datei|temporäre Datei/u,
          };
    for (const [index, rest] of [words.folder, words.project, words.review].entries()) {
      const entry = row(container, index);
      expect(entry).toHaveTextContent(`${words.lead} ${rest}`);
      expect(entry).not.toHaveTextContent(words.wrong);
    }
  },
);

it.each(["en", "de"] as const)(
  "tells the person what to do for uncertain edits and missing reviews in %s",
  async (locale) => {
    await loadLocaleMessages(locale);
    window.localStorage.setItem(I18N_STORAGE_KEY, locale);
    const cases = [
      ["TIMED_OUT", "timed-out", "Check the files", "Prüfe die Dateien"],
      ["RESPONSE_TOO_LARGE", "tool-error", "Check the files", "Prüfe die Dateien"],
      ["TRANSPORT_FAILURE", "tool-error", "Check the files", "Prüfe die Dateien"],
      ["REDIRECT_BLOCKED", "keiko-refused", "Check the files", "Prüfe die Dateien"],
      ["EDIT_TRANSPORT_ERROR", "tool-error", "Check the files", "Prüfe die Dateien"],
      [
        "EDIT_SESSION_LOOKUP_FAILED",
        "tool-error",
        "No edit was submitted. Reopen this task",
        "Keine Änderung wurde gesendet. Öffne diese Aufgabe erneut",
      ],
      ["NO_ACTIVE_SESSION", "keiko-refused", "Reopen this task", "Öffne diese Aufgabe erneut"],
      ["NO_ACTIVE_BRIDGE", "keiko-refused", "Reopen this task", "Öffne diese Aufgabe erneut"],
      ["EDIT_REVIEW_REQUIRED", "keiko-refused", "new proposal", "neuen Vorschlag"],
    ] as const;
    const container = renderTools(
      cases.map(([refusalReason, failureOrigin], index) => ({
        callId: "transport-" + String(index),
        tool: "keiko_changeset_edit",
        state: "failed",
        occurredAt: AT,
        presentation: { refusalReason, failureOrigin },
      })),
    );
    cases.forEach(([code, origin, en, de], index) => {
      const entry = row(container, index);
      expect(entry.dataset.failureOrigin).toBe(origin);
      expect(entry).toHaveTextContent(locale === "en" ? en : de);
      expect(entry).not.toHaveTextContent(code);
      expect(entry).not.toHaveTextContent(/was stopped|wurde beendet|succeeded|erfolgreich/iu);
    });
  },
);

describe.each(["en", "de"] as const)("native edit guidance in %s", (locale) => {
  it.each([
    ["Unable to edit example.txt: EBUSY: resource busy or locked, open", "busy"],
    [
      "Unable to edit example.txt: The process cannot access the file because it is being used by another process.",
      "busy",
    ],
    ["Unable to edit example.txt", "unknown"],
    ["Unable to edit EBUSY.txt: oldString not found", "other"],
  ])("explains %s without guessing a lock", async (message, kind) => {
    await loadLocaleMessages(locale);
    window.localStorage.setItem(I18N_STORAGE_KEY, locale);
    const entry = row(
      renderTools([
        {
          callId: "native-edit",
          tool: "edit",
          state: "failed",
          occurredAt: AT,
          presentation: {
            failureOrigin: "tool-error",
            errorText: { text: message, truncated: false },
          },
        },
      ]),
      0,
    );
    expect(entry).toHaveTextContent(message);
    const advice =
      locale === "en"
        ? "Close any other program using the file"
        : "Schließe andere Programme, die die Datei verwenden";
    const busy = locale === "en" ? "The file is busy" : "Die Datei ist belegt";
    if (kind === "other") {
      expect(entry).not.toHaveTextContent(advice);
      return;
    }
    expect(entry).toHaveTextContent(advice);
    if (kind === "busy") expect(entry).toHaveTextContent(busy);
    else expect(entry).not.toHaveTextContent(busy);
    toggleToolRow(entry, false);
    expect(entry.querySelector("summary")).toHaveTextContent(advice);
  });
});

describe("a failed command's row", () => {
  // #4586: the row is the command line itself, verbatim and wrapped, never cut to one line.
  it("shows every command whole in its row, a multi-line one with its line breaks", () => {
    const container = renderTools([
      FAILED_TEST_RUN,
      shell("call-long", "failed", {
        exitCode: 2,
        failureOrigin: "command-failed",
        command: { text: `npm run build &&\n  npm test -- ${"x".repeat(120)}`, truncated: false },
      }),
    ]);
    const short = row(container, 0).querySelector("summary");
    expect(short).toHaveTextContent("$ npm test -- --runInBand");
    const long = row(container, 1).querySelector("summary code");
    expect(long?.textContent).toBe(`npm run build &&\n  npm test -- ${"x".repeat(120)}`);
    expect(within(row(container, 1)).queryByRole("figure", { name: "Command" })).toBeNull();
  });

  // #4586: a failed command opens to what it printed, its exit code beside the command, instead of a
  // sentence about the failure.
  it("opens to the exit code, the command and the ends of its output", async () => {
    const container = renderTools([FAILED_TEST_RUN]);
    const failed = row(container, 0);
    expect(failed.open).toBe(true);
    expect(failed.dataset.failureOrigin).toBe("command-failed");
    const summary = failed.querySelector("summary");
    expect(summary).toHaveTextContent("$ npm test -- --runInBand");
    expect(summary).toHaveTextContent("exit 1");
    expect(summary).toHaveTextContent("140 lines");
    expect(summary).toHaveTextContent("Took 4.2 s");
    // The origin stays named for a screen reader.
    expect(summary?.querySelector(".sr-only")).toHaveTextContent("Command failed");
    expect(failed).toHaveTextContent("Failed 3 times in this run");
    expect(failed).toHaveTextContent("> vitest run");
    expect(failed).toHaveTextContent("115 lines hidden");
    expect(failed).toHaveTextContent("Error: expected 2 to be 3");
    expect(within(failed).getByRole("figure", { name: "Output" })).toBeInTheDocument();
    // No prose about the failure where the output says it, and never the old blaming wording.
    expect(failed).not.toHaveTextContent("did not finish successfully");
    expect(failed).not.toHaveTextContent("reported an error");
    expect(await axe(container)).toHaveNoViolations();
  });

  it("sets a failed command's error message apart from its output", () => {
    const container = renderTools([
      shell("call-err", "failed", {
        exitCode: 127,
        failureOrigin: "command-failed",
        command: { text: "nonexistent-tool --version", truncated: false },
        errorText: { text: "nonexistent-tool: command not found", truncated: false },
      }),
    ]);
    const failed = row(container, 0);
    expect(within(failed).getByRole("figure", { name: "Error message" })).toHaveTextContent(
      "nonexistent-tool: command not found",
    );
    expect(failed).toHaveTextContent("No output");
  });

  it("names the person's decision, not Keiko's policy, on a step the person declined (U-36)", () => {
    const container = renderTools([
      shell("call-push", "denied", {
        failureOrigin: "keiko-refused",
        refusalCause: "approval-declined",
        command: { text: "git push origin HEAD", truncated: false },
      }),
      shell("call-late", "denied", {
        failureOrigin: "keiko-refused",
        refusalCause: "approval-expired",
        command: { text: "git push origin HEAD", truncated: false },
      }),
    ]);
    const declined = row(container, 0);
    expect(declined.dataset.failureOrigin).toBe("keiko-refused");
    expect(declined).toHaveTextContent("Declined by you");
    expect(declined).toHaveTextContent("Keiko did not run this step. You declined it.");
    // Never the contradiction of blaming Keiko's policy for the person's own decision.
    expect(declined).not.toHaveTextContent("Blocked by Keiko");
    expect(declined).not.toHaveTextContent("Keiko did not allow this step");
    const expired = row(container, 1);
    expect(expired).toHaveTextContent("Not decided in time");
    expect(expired).toHaveTextContent("Keiko did not run this step. Nobody decided in time.");
    // A refusal is not something the agent retries around.
    expect(declined).not.toHaveTextContent("can continue from it");
    expect(expired).not.toHaveTextContent("can continue from it");
  });

  it("keeps naming Keiko when its policy refused a step without asking anyone", () => {
    const container = renderTools([
      shell("call-push", "denied", {
        failureOrigin: "keiko-refused",
        command: { text: "git push --force", truncated: false },
      }),
    ]);
    const refused = row(container, 0);
    expect(refused).toHaveTextContent("Blocked by Keiko");
    expect(refused).toHaveTextContent("Keiko did not allow this step.");
    expect(refused).not.toHaveTextContent("Declined by you");
  });

  it("shows the message a tool handed the agent and a timeout as its own origin", () => {
    const container = renderTools([
      {
        callId: "call-read",
        tool: "read",
        state: "failed",
        occurredAt: AT,
        presentation: {
          failureOrigin: "tool-error",
          errorText: { text: "File not found: src/missing.ts", truncated: false },
        },
      },
      shell("call-slow", "failed", {
        failureOrigin: "timed-out",
        command: { text: "npm run e2e", truncated: false },
      }),
    ]);
    expect(row(container, 0)).toHaveTextContent("Tool error");
    expect(row(container, 0)).toHaveTextContent("Message to Keiko");
    expect(row(container, 0)).toHaveTextContent("File not found: src/missing.ts");
    expect(row(container, 1)).toHaveTextContent("Timed out");
    expect(row(container, 1)).toHaveTextContent("The command ran out of time.");
  });

  it("says plainly when the call's arguments could not be read, without blaming anyone", () => {
    const container = renderTools([
      {
        callId: "call-args",
        tool: "edit",
        state: "failed",
        occurredAt: AT,
        presentation: {
          failureOrigin: "invalid-arguments",
          errorText: { text: "Expected a JSON object", truncated: false },
        },
      },
    ]);
    const invalid = row(container, 0);
    expect(invalid.open).toBe(true);
    expect(invalid.dataset.failureOrigin).toBe("invalid-arguments");
    expect(invalid).toHaveTextContent("Invalid arguments");
    expect(invalid).toHaveTextContent(
      "The call's arguments could not be read, so the tool did not run.",
    );
    expect(invalid).toHaveTextContent("Expected a JSON object");
    expect(invalid).toHaveTextContent("Keiko sees this result and can continue from it.");
  });

  it("keeps a stopped call closed and says it was stopped", () => {
    const container = renderTools([
      shell("call-stop", "cancelled", { failureOrigin: "cancelled" }),
    ]);
    const stopped = row(container, 0);
    expect(stopped.open).toBe(false);
    expect(stopped).toHaveTextContent("Stopped");
  });

  // #4586: a row whose texts the feed shed reads them by its call id and then shows them whole.
  it("reads a shed command and its output and shows them in the row", async () => {
    detailRequest.mockResolvedValue({
      schemaVersion: "1",
      detail: {
        schemaVersion: "1",
        runId: "run-1",
        callId: "call-old",
        command: { text: "npm run lint", truncated: false },
        output: { head: "lint ok", tail: "", lineCount: 1, hiddenLineCount: 0, truncated: false },
      },
    });
    const container = renderTools([
      shell("call-old", "failed", {
        exitCode: 2,
        failureOrigin: "command-failed",
        detailOmitted: true,
      }),
    ]);
    expect(row(container, 0).querySelector("summary")).toHaveTextContent("Loading command …");
    await waitFor(() => {
      expect(row(container, 0).querySelector("summary")).toHaveTextContent("$ npm run lint");
    });
    expect(row(container, 0)).toHaveTextContent("lint ok");
    expect(detailRequest).toHaveBeenCalledWith(
      { runId: "run-1", callId: "call-old" },
      expect.anything(),
    );
    expect(row(container, 0)).not.toHaveTextContent("no longer");
  });

  // #4698 review: an earlier run's row of a continued task read its text under the shown run, and
  // took that run's text when the call id recurred.
  it("reads an earlier run's shed command under that run, even when the call id recurs", async () => {
    detailRequest.mockImplementation(({ runId, callId }) =>
      Promise.resolve({
        schemaVersion: "1",
        detail: {
          schemaVersion: "1",
          runId,
          callId,
          command: { text: `npm run ${runId}`, truncated: false },
        },
      }),
    );
    const omitted = shell("call-1", "succeeded", { exitCode: 0, detailOmitted: true });
    const container = render(
      <I18nProvider>
        <Timeline
          active={false}
          events={[]}
          activity={{
            status: "ended",
            feed: {
              ...feedOf([{ ...omitted, occurredAt: "2026-07-19T12:05:00.000Z" }]),
              runId: "run-2",
            },
            earlierFeeds: [feedOf([{ ...omitted, occurredAt: "2026-07-19T12:00:00.000Z" }])],
            errorCode: null,
            retry: vi.fn(),
          }}
          questions={IDLE_QUESTIONS}
        />
      </I18nProvider>,
    ).container;
    await waitFor(() => {
      expect(row(container, 0).querySelector("summary")).toHaveTextContent("$ npm run run-1");
    });
    expect(row(container, 1).querySelector("summary")).toHaveTextContent("$ npm run run-2");
    expect(detailRequest.mock.calls.map(([call]) => call)).toEqual(
      expect.arrayContaining([
        { runId: "run-1", callId: "call-1" },
        { runId: "run-2", callId: "call-1" },
      ]),
    );
  });

  it("offers a fresh read when the held-call limit drops an open failure", () => {
    const readToolDetail = vi.fn();
    const cache = {
      details: new Map([[toolDetailKey("run-1", "call-held"), { status: "failed" } as const]]),
      readToolDetail,
      cancelQueuedToolDetail: vi.fn(),
      retryToolDetail: vi.fn(),
    };
    const hook = vi.spyOn(toolDetails, "useCodingWorkbenchToolDetails").mockReturnValue(cache);
    try {
      const feed = [shell("call-held", "failed", { detailOmitted: true, exitCode: 1 })];
      const view = render(timelineWithTools(feed));
      expect(screen.getByRole("button", { name: "Load again" })).toBeVisible();
      hook.mockReturnValue({ ...cache, details: new Map() });
      view.rerender(timelineWithTools(feed));
      expect(readToolDetail).toHaveBeenCalledOnce();
      fireEvent.click(screen.getByRole("button", { name: "Load again" }));
      expect(readToolDetail).toHaveBeenLastCalledWith("run-1", "call-held", "failed");
      expect(readToolDetail).toHaveBeenCalledTimes(2);
    } finally {
      hook.mockRestore();
    }
  });

  it("says a shed command is gone, and offers a retry when reading it failed", async () => {
    detailRequest.mockResolvedValueOnce({ schemaVersion: "1", detail: null });
    detailRequest.mockRejectedValueOnce(new Error("offline"));
    const container = renderTools([
      shell("call-gone", "succeeded", { exitCode: 0, detailOmitted: true }),
      shell("call-broken", "failed", {
        exitCode: 1,
        failureOrigin: "command-failed",
        detailOmitted: true,
      }),
    ]);
    await waitFor(() => {
      expect(row(container, 0)).toHaveTextContent(
        "This call\u2019s command and output are no longer available.",
      );
    });
    expect(row(container, 0).querySelector("summary")).toHaveTextContent("Shell command");
    await waitFor(() => {
      expect(row(container, 1)).toHaveTextContent(
        "The command and its output could not be loaded.",
      );
    });
    detailRequest.mockResolvedValueOnce({
      schemaVersion: "1",
      detail: {
        schemaVersion: "1",
        runId: "run-1",
        callId: "call-broken",
        command: { text: "make test", truncated: false },
      },
    });
    screen.getByRole("button", { name: "Load again" }).click();
    await waitFor(() => {
      expect(row(container, 1).querySelector("summary")).toHaveTextContent("$ make test");
    });
  });

  // PERF-2: a result the runtime shortened for the model says so on the row, and the opened row
  // says how much of it the model saw.
  it("marks a result the runtime shortened for the model, with the lines the model saw", () => {
    const container = renderTools([
      shell("call-long", "succeeded", {
        exitCode: 0,
        command: { text: "npm test", truncated: false },
        outputShortened: { keptBytes: 51_200, keptLines: 380, totalLines: 200_000 },
      }),
    ]);
    // Attached to the output it describes, never a label of its own on the row's summary.
    expect(row(container, 0).querySelector("summary")).not.toHaveTextContent("shortened");
    expect(row(container, 0)).toHaveTextContent(
      "The model saw the first 380 of 200000 lines of this result",
    );
    const withOutput = renderTools([
      shell("call-out", "succeeded", {
        exitCode: 0,
        command: { text: "npm test", truncated: false },
        output: { head: "ok", tail: "", lineCount: 1, hiddenLineCount: 0, truncated: true },
        outputShortened: { keptBytes: 51_200, keptLines: 380, totalLines: 200_000 },
      }),
    ]);
    expect(within(row(withOutput, 0)).getByRole("figure", { name: "Output" })).toHaveTextContent(
      "Model received 380 of 200000 lines",
    );
    expect(row(withOutput, 0)).toHaveTextContent("Long lines were shortened.");
    const unshortened = renderTools([
      shell("call-short", "succeeded", {
        exitCode: 0,
        command: { text: "npm run build", truncated: false },
      }),
    ]);
    expect(row(unshortened, 0)).not.toHaveTextContent("shortened for the model");
  });

  it("marks a shortened result whose line counts are unknown", () => {
    const container = renderTools([
      shell("call-long", "succeeded", {
        exitCode: 0,
        command: { text: "npm test", truncated: false },
        outputShortened: { keptBytes: 51_200 },
      }),
    ]);
    expect(row(container, 0)).toHaveTextContent("The model saw only the start of this result");
  });

  it("speaks German", async () => {
    await loadLocaleMessages("de");
    window.localStorage.setItem(I18N_STORAGE_KEY, "de");
    const container = renderTools([
      FAILED_TEST_RUN,
      shell("call-push", "denied", { failureOrigin: "keiko-refused" }),
      shell("call-args", "failed", { failureOrigin: "invalid-arguments" }),
    ]);
    expect(row(container, 0)).toHaveTextContent("Befehl fehlgeschlagen");
    expect(row(container, 0)).toHaveTextContent("Exit 1");
    expect(row(container, 0)).toHaveTextContent("140 Zeilen");
    expect(row(container, 0)).toHaveTextContent("115 Zeilen ausgeblendet");
    expect(row(container, 1)).toHaveTextContent("Keiko hat blockiert");
    expect(row(container, 2)).toHaveTextContent("Ungültige Argumente");
    expect(row(container, 0)).not.toHaveTextContent("dem Modell gemeldet");
  });
});

// Review of #4923: a shortened log whose first line opens with a bracket was taken for JSON and went
// behind "Technical details".
describe("a shortened output that opens with a bracket", () => {
  const structured = (head: string): boolean => {
    const container = renderTools([
      shell("call-bracket", "failed", {
        exitCode: 1,
        command: { text: "npm run build", truncated: false },
        output: { head, tail: "", lineCount: 400, hiddenLineCount: 380, truncated: true },
      }),
    ]);
    const output = within(row(container, 0)).getByRole("figure", { name: "Output", hidden: true });
    const inDetails = output.closest("details") !== row(container, 0);
    cleanup();
    return inDetails;
  };

  it.each(["[12:00:01] Building", "[1/3] Compiling", "[2026-12-22] start", "[7] done"])(
    "shows %s as the log it is",
    (head) => expect(structured(head)).toBe(false),
  );

  it.each(['[{"id": 1', '{"items": [', "[1, 2, 3", "[true, false", "[", '["a"'])(
    "keeps %s with the technical details",
    (head) => expect(structured(head)).toBe(true),
  );
});

describe("a successful command's row", () => {
  it("stays one quiet line: the command, a duration and no exit code or state word", () => {
    const container = renderTools([
      shell("call-ok", "succeeded", {
        exitCode: 0,
        durationMs: 1_500,
        command: { text: "npm run build", truncated: false },
        output: { head: "built", tail: "", lineCount: 1, hiddenLineCount: 0, truncated: false },
      }),
    ]);
    const ok = row(container, 0);
    expect(ok.open).toBe(false);
    expect(ok).not.toHaveAttribute("data-failure-origin");
    const summary = ok.querySelector("summary");
    expect(summary).toHaveTextContent("$ npm run build");
    expect(summary).toHaveTextContent("Took 1.5 s");
    expect(summary).not.toHaveTextContent("exit");
    // The state word is there for a screen reader only.
    expect(summary?.querySelector(".sr-only")).toHaveTextContent("Succeeded");
  });

  it("names no duration under a second", () => {
    const container = renderTools([
      shell("call-fast", "succeeded", {
        durationMs: 400,
        command: { text: "ls", truncated: false },
      }),
    ]);
    expect(row(container, 0)).not.toHaveTextContent("Took");
  });
});

// #4586: a step opens to what the model sent it and what came back, never to nothing.
describe("a step's row", () => {
  const EDIT: CodingSafeActivityTool = {
    callId: "call-edit",
    tool: "edit",
    state: "succeeded",
    occurredAt: AT,
    presentation: {
      input: {
        text: '{\n  "filePath": "src/ledger.js",\n  "oldString": "i = 1"\n}',
        truncated: false,
      },
      output: {
        head: "--- a/src/ledger.js\n+++ b/src/ledger.js\n-let i = 1\n+let i = 0",
        tail: "",
        lineCount: 4,
        hiddenLineCount: 0,
        truncated: false,
      },
    },
  };

  it("opens to the arguments it was sent and the diff it made", () => {
    const found = row(renderTools([EDIT]), 0);
    expect(found.open).toBe(false);
    toggleToolRow(found, true);
    expect(within(found).getByRole("figure", { name: "Input" })).toHaveTextContent(
      '"filePath": "src/ledger.js"',
    );
    expect(within(found).getByRole("figure", { name: "Output" })).toHaveTextContent("+let i = 0");
    expect(found.open).toBe(true);
  });

  it("opens a failed step by itself to its arguments, the error and its result", () => {
    const failed: CodingSafeActivityTool = {
      ...EDIT,
      state: "failed",
      presentation: {
        failureOrigin: "tool-error",
        input: { text: '{\n  "filePath": "missing.js"\n}', truncated: false },
        errorText: { text: "File not found: missing.js", truncated: false },
      },
    };
    const found = row(renderTools([failed]), 0);
    expect(found.open).toBe(true);
    expect(within(found).getByRole("figure", { name: "Input" })).toHaveTextContent("missing.js");
    expect(found).toHaveTextContent("File not found: missing.js");
  });
});

describe("a subagent's row (U-52)", () => {
  const SUBAGENT: CodingSafeActivityTool = {
    callId: "call-sub",
    tool: "subagent",
    state: "succeeded",
    occurredAt: AT,
    presentation: {
      agentName: { text: "explore", truncated: false },
      taskDescription: { text: "Count test files", truncated: false },
      taskPrompt: {
        text: "Count every *.test.ts file under src and report the total.",
        truncated: false,
      },
    },
  };

  it("names the agent and the task in the row and shows the prompt when opened", () => {
    const container = renderTools([SUBAGENT]);
    const found = row(container, 0);
    expect(found.querySelector("summary")).toHaveTextContent("Subagent");
    expect(found.querySelector("summary")).toHaveTextContent("explore — Count test files");
    expect(within(found).getByRole("figure", { name: "Prompt" })).toHaveTextContent(
      "Count every *.test.ts file under src",
    );
  });

  it("shows the child's report, labelled as the report, below the prompt", () => {
    const container = renderTools([
      {
        ...SUBAGENT,
        presentation: {
          ...SUBAGENT.presentation,
          output: {
            head: "There are 42 test files.",
            tail: "",
            lineCount: 1,
            hiddenLineCount: 0,
            truncated: false,
          },
        },
      },
    ]);
    const found = row(container, 0);
    expect(within(found).getByRole("figure", { name: "Report" })).toHaveTextContent(
      "There are 42 test files.",
    );
    expect(within(found).queryByRole("figure", { name: "Output" })).toBeNull();
  });

  it("says the prompt left the live view when the feed shed it", () => {
    const { taskPrompt: _prompt, ...facts } = SUBAGENT.presentation ?? {};
    const container = renderTools([
      { ...SUBAGENT, presentation: { ...facts, detailOmitted: true } },
    ]);
    expect(row(container, 0)).toHaveTextContent("explore — Count test files");
    expect(within(row(container, 0)).queryByRole("figure", { name: "Prompt" })).toBeNull();
  });
});

// #4586: every command a run executed keeps its own row; only quiet steps fold into a group.
describe("finished commands beside folded steps", () => {
  it("never folds a command into the group of finished steps", () => {
    const read = (callId: string): CodingSafeActivityTool => ({
      callId,
      tool: "read",
      state: "succeeded",
      occurredAt: AT,
      presentation: { relativePath: `src/${callId}.ts` },
    });
    const ok = (callId: string, text: string): CodingSafeActivityTool =>
      shell(callId, "succeeded", { exitCode: 0, command: { text, truncated: false } });
    const container = renderTools([
      read("a"),
      read("b"),
      ok("call-1", "npm ci"),
      ok("call-2", "npm test"),
      read("c"),
    ]);
    const summaries = [...container.querySelectorAll("li > details > summary")].map(
      (node) => node.textContent ?? "",
    );
    expect(summaries.filter((text) => text.includes("$ npm ci"))).toHaveLength(1);
    expect(summaries.filter((text) => text.includes("$ npm test"))).toHaveLength(1);
    expect(container.querySelectorAll('[data-timeline-kind="group"]')).toHaveLength(1);
  });
});

describe("a group of finished steps", () => {
  it("names task-list updates in their own verb instead of other steps", () => {
    const t = (key: string, values?: { readonly count?: number }): string =>
      values?.count === undefined ? key : `${key}:${String(values.count)}`;
    const summary = toolGroupSummary(
      [
        { tool: shell("call-1", "succeeded", { exitCode: 0 }), count: 1 },
        { tool: { ...shell("call-2", "succeeded", undefined), tool: "todowrite" }, count: 2 },
        { tool: { ...shell("call-3", "succeeded", undefined), tool: "todo" }, count: 1 },
        { tool: { ...shell("call-4", "succeeded", undefined), tool: "question" }, count: 1 },
      ],
      t,
    );
    expect(summary).toBe(
      [
        "codingWorkbench.activity.group.command.one",
        "codingWorkbench.activity.group.plan:3",
        "codingWorkbench.activity.group.other.one",
      ].join(" · "),
    );
  });
});

describe("tool rows name what they worked on", () => {
  const diff = [
    "Index: src/a.ts",
    "===================================================================",
    "--- src/a.ts",
    "+++ src/a.ts",
    "@@ -1,3 +1,4 @@",
    " keep",
    "-old",
    "+new",
    "+added",
    " keep",
  ].join("\n");
  const native = (
    callId: string,
    tool: string,
    presentation: CodingSafeActivityToolPresentation,
  ): CodingSafeActivityTool => ({ callId, tool, state: "succeeded", occurredAt: AT, presentation });
  const args = (input: Record<string, unknown>): { text: string; truncated: boolean } => ({
    text: JSON.stringify(input, null, 2),
    truncated: false,
  });
  const whole = (head: string): CodingSafeActivityToolOutput => ({
    head,
    tail: "",
    lineCount: head.split("\n").length,
    hiddenLineCount: 0,
    truncated: false,
  });

  it("keeps a file change in view with its file, its line counts and its diff", async () => {
    const container = renderTools([
      native("c1", "read", { input: args({ filePath: "src/a.ts" }) }),
      native("c2", "grep", { input: args({ pattern: "formatDuration" }) }),
      native("c3", "edit", {
        input: args({ filePath: "src/a.ts" }),
        output: whole(diff),
        addedLineCount: 2,
        removedLineCount: 1,
      }),
    ]);
    // The read and the search fold into one group; the edit stays its own row (it did not before).
    const group = container.querySelector('[data-timeline-kind="group"]');
    expect(group).toHaveTextContent("Read 1 file · Ran 1 search");
    expect(group).not.toHaveTextContent("Edited");
    const edit = row(container, 0);
    const summary = within(edit.querySelector("summary") ?? edit);
    expect(summary.getByText("src/a.ts")).toHaveAttribute("title", "src/a.ts");
    expect(summary.getByText("Lines added: 2, removed: 1")).toHaveClass("sr-only");
    expect(edit.querySelector('[aria-label="Diff of this file change"]')).toBeNull();
    // Opened, the result is the Changes panel's diff view, not a plain text dump.
    toggleToolRow(edit, true);
    const region = within(edit).getByRole("region", { name: "Diff of this file change" });
    expect(within(region).getByText("added")).toBeInTheDocument();
    expect(await axe(container)).toHaveNoViolations();
  });

  it("keeps the complete projected subject available on a focusable row", () => {
    const relative = "src/server/features/memory/assistant/prompt/long-workspace-relative.ts";
    const brief = "Review the complete governed test report and count affected source files";
    const container = renderTools([
      native("governed-path", "edit", { relativePath: relative }),
      native("governed-brief", "subagent", {
        agentName: { text: "explore", truncated: false },
        taskDescription: { text: brief, truncated: false },
      }),
      native("argument-path", "edit", { input: args({ filePath: relative }) }),
    ]);
    const names = [relative, `explore — ${brief}`, relative];
    for (const [index, name] of names.entries()) {
      const summary = row(container, index).querySelector("summary");
      if (summary === null) throw new Error("Missing tool summary");
      summary.focus();
      expect(summary).toHaveFocus();
      expect.soft(within(summary).getByText(name)).toHaveAttribute("title", name);
    }
  });

  it("distinguishes equal path tails in the title and focus text of each summary", () => {
    const paths = ["/one/project/src/ui/Row.tsx", "C:\\two\\project\\src\\ui\\Row.tsx"];
    const container = renderTools(
      paths.map((filePath) =>
        native(filePath.startsWith("/") ? "first" : "second", "edit", {
          input: args({ filePath }),
        }),
      ),
    );
    for (const [index, path] of paths.entries()) {
      const summary = row(container, index).querySelector("summary");
      if (summary === null) throw new Error("Missing tool summary");
      summary.focus();
      expect(summary).toHaveFocus();
      const subject = within(summary).getByTitle(path);
      expect(within(subject).getByText("…/src/ui/Row.tsx")).toBeInTheDocument();
      expect(within(subject).getByText(path)).toBeInTheDocument();
    }
  });

  it("names the subject of folded rows too, and nothing for an unknown tool", () => {
    const container = renderTools([
      native("c1", "read", { input: args({ filePath: "/home/dev/repo/src/ui/Row.tsx" }) }),
      native("c2", "glob", { input: args({ pattern: "**/*.ts" }) }),
      native("c3", "mcp_lookup", { input: args({ path: "secret/area" }) }),
    ]);
    const group = container.querySelector<HTMLDetailsElement>(
      '[data-timeline-kind="group"] details',
    );
    if (group === null) throw new TypeError("missing group");
    const summary = group.querySelector("summary");
    if (summary === null) throw new TypeError("missing group summary");
    fireEvent.click(summary);
    expect(within(group).getByText("…/src/ui/Row.tsx")).toBeInTheDocument();
    expect(within(group).getByText("**/*.ts")).toBeInTheDocument();
    expect(within(group).queryByText("secret/area")).toBeNull();
  });

  it("shows a long diff as text, with the counts the server took from the whole diff", () => {
    const container = renderTools([
      native("c1", "edit", {
        input: args({ filePath: "src/a.ts" }),
        output: { head: diff, tail: " keep", lineCount: 40, hiddenLineCount: 29, truncated: false },
        addedLineCount: 30,
        removedLineCount: 4,
      }),
    ]);
    const edit = row(container, 0);
    expect(edit.querySelector("summary")).toHaveTextContent("Lines added: 30, removed: 4");
    toggleToolRow(edit, true);
    expect(within(edit).queryByRole("region", { name: "Diff of this file change" })).toBeNull();
    expect(within(edit).getByText("29 lines hidden")).toBeInTheDocument();
  });

  it("reads a shed file change only after its disclosure opens", async () => {
    detailRequest.mockResolvedValue({
      schemaVersion: "1",
      detail: { schemaVersion: "1", runId: "run-1", callId: "retained-edit", output: whole(diff) },
    });
    const container = renderTools([
      native("retained-edit", "edit", {
        relativePath: "src/a.ts",
        addedLineCount: 2,
        removedLineCount: 1,
        detailOmitted: true,
      }),
    ]);
    const edit = row(container, 0);
    expect(edit.querySelector("summary")).toHaveTextContent("src/a.ts");
    expect(edit.open).toBe(false);
    expect(detailRequest).not.toHaveBeenCalled();
    toggleToolRow(edit, true);
    const region = await within(edit).findByRole("region", { name: "Diff of this file change" });
    expect(within(region).getByText("added")).toBeInTheDocument();
    expect(detailRequest).toHaveBeenCalledExactlyOnceWith(
      { runId: "run-1", callId: "retained-edit" },
      expect.anything(),
    );

    toggleToolRow(edit, false);
    expect(edit.querySelector('[aria-label="Diff of this file change"]')).toBeNull();
    toggleToolRow(edit, true);
    expect(
      within(edit).getByRole("region", { name: "Diff of this file change" }),
    ).toBeInTheDocument();
    expect(detailRequest).toHaveBeenCalledOnce();
  });

  it("reads the complete original diff when a shortened file change is opened", async () => {
    detailRequest.mockResolvedValueOnce({
      schemaVersion: "1",
      detail: { schemaVersion: "1", runId: "run-1", callId: "clipped-edit", fullDiff: diff },
    });
    const clippedEdit = (fullDiffRevision: number): CodingSafeActivityTool =>
      native("clipped-edit", "edit", {
        output: {
          head: "--- a/src/a.ts\n+++ b/src/a.ts",
          tail: "+added",
          lineCount: 6,
          hiddenLineCount: 3,
          truncated: false,
        },
        addedLineCount: 2,
        removedLineCount: 1,
        fullDiffRevision,
      });
    const shownAtRevision = vi.fn<(text: string | null | undefined) => void>();
    function ObservedTimeline({ revision }: { readonly revision: number }): ReactElement {
      useLayoutEffect(() => {
        shownAtRevision(
          document.querySelector('[aria-label="Diff of this file change"]')?.textContent,
        );
      }, [revision]);
      return timelineWithTools([clippedEdit(revision)]);
    }
    const { container, rerender } = render(<ObservedTimeline revision={1} />);
    const edit = row(container, 0);
    expect(detailRequest).not.toHaveBeenCalled();
    toggleToolRow(edit, true);
    const region = await within(edit).findByRole("region", { name: "Diff of this file change" });
    expect(within(region).getByText("added")).toBeInTheDocument();
    expect(detailRequest).toHaveBeenCalledExactlyOnceWith(
      { runId: "run-1", callId: "clipped-edit" },
      expect.anything(),
    );
    expect(within(edit).queryByText("3 lines hidden")).not.toBeInTheDocument();

    detailRequest.mockResolvedValue({
      schemaVersion: "1",
      detail: {
        schemaVersion: "1",
        runId: "run-1",
        callId: "clipped-edit",
        fullDiff: diff.replace("+added", "+corrected"),
      },
    });
    rerender(<ObservedTimeline revision={2} />);
    expect(shownAtRevision).toHaveBeenLastCalledWith(undefined);
    expect(await within(edit).findByText("corrected")).toBeInTheDocument();
    expect(detailRequest).toHaveBeenCalledTimes(2);
  });

  it("keeps busy-file advice when a failed edit with omitted details is folded", async () => {
    const text = "Unable to edit example.txt: EBUSY: resource busy or locked, open";
    detailRequest.mockResolvedValueOnce({
      schemaVersion: "1",
      detail: {
        schemaVersion: "1",
        runId: "run-1",
        callId: "busy-edit",
        errorText: { text, truncated: false },
      },
    });
    const edit = native("busy-edit", "edit", {
      relativePath: "example.txt",
      failureOrigin: "tool-error",
      detailOmitted: true,
    });
    const entry = row(renderTools([{ ...edit, state: "failed" }]), 0);
    expect(await within(entry).findByText(text)).toBeInTheDocument();
    expect(entry).toHaveTextContent("The file is busy");
    toggleToolRow(entry, false);
    expect(entry.querySelector("summary")).toHaveTextContent("The file is busy");
    expect(entry).not.toHaveTextContent(text);
    expect(detailRequest).toHaveBeenCalledOnce();
  });

  it("does not refresh an in-flight older preview after the file row closes", async () => {
    let finishOldRead: (() => void) | undefined;
    detailRequest.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishOldRead = (): void =>
            resolve({
              schemaVersion: "1",
              detail: {
                schemaVersion: "1",
                runId: "run-1",
                callId: "changed-edit",
                output: whole("Old preview"),
              },
            });
        }),
    );
    detailRequest.mockResolvedValue({
      schemaVersion: "1",
      detail: { schemaVersion: "1", runId: "run-1", callId: "changed-edit", output: whole(diff) },
    });
    const edit = native("changed-edit", "edit", { relativePath: "src/a.ts", detailOmitted: true });
    const { container, rerender } = render(timelineWithTools([{ ...edit, state: "running" }]));
    toggleToolRow(row(container, 0), true);
    expect(detailRequest).toHaveBeenCalledOnce();
    rerender(timelineWithTools([edit]));
    toggleToolRow(row(container, 0), false);
    await act(async () => finishOldRead?.());
    expect(detailRequest).toHaveBeenCalledOnce();
    toggleToolRow(row(container, 0), true);
    expect(within(row(container, 0)).queryByText("Old preview")).toBeNull();
    expect(await screen.findByText("added")).toBeInTheDocument();
    expect(detailRequest).toHaveBeenCalledTimes(2);
  });

  it("says when a step's details could not be read or are gone, and reads them again (FU-1216-01.3)", async () => {
    detailRequest.mockResolvedValueOnce({ schemaVersion: "1", detail: null });
    detailRequest.mockRejectedValueOnce(new Error("offline"));
    const container = renderTools([
      native("edit-gone", "edit", { relativePath: "src/gone.ts", detailOmitted: true }),
      native("edit-broken", "edit", { relativePath: "src/broken.ts", detailOmitted: true }),
    ]);
    toggleToolRow(row(container, 0), true);
    await waitFor(() => {
      expect(row(container, 0)).toHaveTextContent(
        "This step\u2019s details are no longer available.",
      );
    });
    toggleToolRow(row(container, 1), true);
    await waitFor(() => {
      expect(row(container, 1)).toHaveTextContent("This step\u2019s details could not be loaded.");
    });
    // One notice per row: the feed's own "no longer available" would contradict the retry.
    expect(container).not.toHaveTextContent("This call\u2019s details are no longer available.");
    detailRequest.mockResolvedValueOnce({
      schemaVersion: "1",
      detail: {
        schemaVersion: "1",
        runId: "run-1",
        callId: "edit-broken",
        errorText: { text: "Cannot apply this patch", truncated: false },
      },
    });
    within(row(container, 1)).getByRole("button", { name: "Load again" }).click();
    expect(await screen.findByText("Cannot apply this patch")).toBeInTheDocument();
  });

  it("automatically reads the withheld details of a failed file change", async () => {
    detailRequest.mockResolvedValue({
      schemaVersion: "1",
      detail: {
        schemaVersion: "1",
        runId: "run-1",
        callId: "failed-edit",
        errorText: { text: "Cannot apply this patch", truncated: false },
      },
    });
    const container = renderTools([
      {
        ...native("failed-edit", "edit", {
          relativePath: "src/a.ts",
          failureOrigin: "tool-error",
          detailOmitted: true,
        }),
        state: "failed",
      },
    ]);
    expect(row(container, 0).open).toBe(true);
    expect(await screen.findByText("Cannot apply this patch")).toBeInTheDocument();
    expect(detailRequest).toHaveBeenCalledOnce();
  });

  it.each(["closes", "leaves the list"] as const)(
    "retires queued file-change detail when the row %s",
    async (action) => {
      const complete: Array<() => void> = [];
      detailRequest.mockImplementation(
        () =>
          new Promise((resolve) => {
            complete.push(() => resolve({ schemaVersion: "1", detail: null }));
          }),
      );
      const callIds = Array.from(
        { length: TOOL_DETAIL_READ_CONCURRENCY + 1 },
        (_, idx) => `edit-${String(idx)}`,
      );
      const tools = callIds.map((id) =>
        native(id, "edit", { relativePath: `src/${id}.ts`, detailOmitted: true }),
      );
      const { container, rerender } = render(timelineWithTools(tools));
      try {
        expect(detailRequest).not.toHaveBeenCalled();
        for (const [index] of callIds.entries()) toggleToolRow(row(container, index), true);
        expect(detailRequest).toHaveBeenCalledTimes(TOOL_DETAIL_READ_CONCURRENCY);
        if (action === "closes") toggleToolRow(row(container, TOOL_DETAIL_READ_CONCURRENCY), false);
        else rerender(timelineWithTools(tools.slice(0, -1)));
        await act(async () => complete[0]?.());
        expect(detailRequest).toHaveBeenCalledTimes(TOOL_DETAIL_READ_CONCURRENCY);
        expect(detailRequest).not.toHaveBeenCalledWith(
          { runId: "run-1", callId: callIds.at(-1) },
          expect.anything(),
        );
      } finally {
        await act(async () => {
          for (const done of complete) done();
        });
      }
    },
  );

  it("keeps every native file change out of the group, and a failed one shows no counts", () => {
    const container = renderTools([
      native("c1", "read", { input: args({ filePath: "src/a.ts" }) }),
      native("c2", "write", { input: args({ filePath: "src/b.ts" }) }),
      native("c3", "read", { input: args({ filePath: "src/c.ts" }) }),
      native("c4", "patch", { input: args({ filePath: "src/d.ts" }) }),
      {
        ...native("c5", "edit", { input: args({ filePath: "src/e.ts" }) }),
        state: "failed",
        presentation: { input: args({ filePath: "src/e.ts" }), failureOrigin: "tool-error" },
      },
    ]);
    const kinds = [...container.querySelectorAll("[data-timeline-kind]")].map(
      (item) => (item as HTMLElement).dataset.timelineKind,
    );
    expect(kinds).toEqual(["tool", "tool", "tool", "tool", "tool"]);
    expect(row(container, 4).querySelector("summary")).not.toHaveTextContent("Lines added");
  });
});

describe("copying what a tool row shows", () => {
  const writeText = vi.fn((_text: string) => Promise.resolve());

  async function copied(tool: CodingSafeActivityTool, name: string): Promise<string> {
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    try {
      const details = row(renderTools([tool]), 0);
      toggleToolRow(details, true);
      fireEvent.click(within(details).getByRole("button", { name }));
      await within(details).findByRole("button", { name: "Copied" });
      return writeText.mock.calls.at(-1)?.[0] ?? "";
    } finally {
      vi.unstubAllGlobals();
    }
  }

  it("copies a command with its output and names the lines it leaves out", async () => {
    expect(await copied(FAILED_TEST_RUN, "Copy command and output")).toBe(
      "$ npm test -- --runInBand\n> test\n> vitest run\n[115 lines hidden]\n" +
        "FAIL src/a.test.ts\nError: expected 2 to be 3",
    );
  });

  it("marks a command that was cut, so that nobody runs the part as the whole", async () => {
    const cut = shell("call-cut", "failed", {
      ...FAILED_TEST_RUN.presentation,
      command: { text: "rm -r build/", truncated: true },
    });
    expect(await copied(cut, "Copy command and output")).toMatch(/^\$ rm -r build\/…\n/u);
  });

  it.each([
    ["the whole message", false, "boom"],
    ["that a message was cut", true, "boom\n[The text was shortened.]"],
  ])("copies a command's error with %s", async (_label, truncated, text) => {
    const failed = shell("call-error", "failed", {
      ...FAILED_TEST_RUN.presentation,
      errorText: { text: "boom", truncated },
    });
    expect(await copied(failed, "Copy error text")).toBe(text);
  });

  it.each([
    ["Copy input", '{ "path": "a.ts" }'],
    ["Copy output", "first line"],
  ])("offers to %s of any other tool", async (name, text) => {
    const tool: CodingSafeActivityTool = {
      callId: "call-other",
      tool: "webfetch",
      state: "succeeded",
      occurredAt: AT,
      presentation: {
        input: { text: '{ "path": "a.ts" }', truncated: false },
        output: {
          head: "first line",
          tail: "",
          lineCount: 1,
          hiddenLineCount: 0,
          truncated: false,
        },
      },
    };
    expect(await copied(tool, name)).toBe(text);
  });

  it("says in a copied output that long lines were cut", async () => {
    const tool: CodingSafeActivityTool = {
      callId: "call-long",
      tool: "webfetch",
      state: "succeeded",
      occurredAt: AT,
      presentation: {
        input: { text: "{", truncated: true },
        output: { head: "a", tail: "", lineCount: 1, hiddenLineCount: 0, truncated: true },
      },
    };
    expect(await copied(tool, "Copy output")).toBe("a\n[Long lines were shortened.]");
    cleanup();
    expect(await copied(tool, "Copy input")).toBe("{\n[The text was shortened.]");
  });

  it("offers a subagent's prompt and its report", async () => {
    const tool: CodingSafeActivityTool = {
      callId: "call-agent",
      tool: "subagent",
      state: "succeeded",
      occurredAt: AT,
      presentation: {
        taskPrompt: { text: "Find the bug", truncated: false },
        output: { head: "Found it", tail: "", lineCount: 1, hiddenLineCount: 0, truncated: false },
      },
    };
    expect(await copied(tool, "Copy prompt")).toBe("Find the bug");
    cleanup();
    expect(await copied(tool, "Copy report")).toBe("Found it");
  });
});
