"use client";
import { useCallback, useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import type {
  CodingHistoryTask,
  CodingTaskExportFormat,
} from "@oscharko-dev/keiko-contracts/bff-wire";
import { FOLDER_WORKSPACE_BRANCH } from "@oscharko-dev/keiko-contracts/runtime/task-workspace";
import { ApiError } from "@/lib/api";
import { useLocale } from "@/lib/i18n";
import {
  exportCodingTask,
  fetchCodingHistory,
  importCodingTask,
  saveCodingTaskExport,
  updateCodingTask,
} from "@/lib/coding-history-api";
import { CODING_HISTORY_CHANGED } from "@/lib/coding-history-events";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import { clientErrorSummary, correlationIdOf } from "@/lib/client-error-summary";
import { useCodingWorkbenchTranslate } from "./coding-workbench-i18n";
import type { CodingWorkbenchMessageKey } from "./coding-workbench-i18n.en";
import { workbenchNoticeMarks } from "./codingWorkbenchNotice";
import { repositoryName } from "./CodingWorkbenchRepositorySelector";
import styles from "./CodingHistory.module.css";
import noticeStyles from "./CodingWorkbenchNotice.module.css";
import type { WindowRenderContext } from "../../windows/WindowsRegistry";

function historyError(error: unknown): void {
  reportClientDiagnostic(`[keiko] coding history request failed: ${clientErrorSummary(error)}`, {
    correlationId: correlationIdOf(error),
  });
}

function exportError(error: unknown): void {
  reportClientDiagnostic(`[keiko] coding task export failed: ${clientErrorSummary(error)}`, {
    correlationId: correlationIdOf(error),
  });
}

function importError(error: unknown): void {
  reportClientDiagnostic(`[keiko] coding task import failed: ${clientErrorSummary(error)}`, {
    correlationId: correlationIdOf(error),
  });
}

function useHistoryList(): {
  tasks: readonly CodingHistoryTask[];
  error: boolean;
  loading: boolean;
  refresh: () => Promise<void>;
} {
  const [tasks, setTasks] = useState<readonly CodingHistoryTask[]>([]);
  const [error, setError] = useState(false);
  const [loading, setLoading] = useState(true);
  // #3628: only the latest read may set the list. An older read that answers after a newer one
  // (a slow mount read overtaken by a change notification's read) would otherwise overwrite it.
  const latestRead = useRef(0);
  const refresh = useCallback(async (): Promise<void> => {
    const read = ++latestRead.current;
    setLoading(true);
    setError(false);
    try {
      const next = await fetchCodingHistory();
      if (read === latestRead.current) setTasks(next);
    } catch (cause) {
      historyError(cause);
      if (read === latestRead.current) setError(true);
    } finally {
      if (read === latestRead.current) setLoading(false);
    }
  }, []);
  useEffect(() => {
    void refresh();
    const reload = (): void => {
      void refresh();
    };
    window.addEventListener(CODING_HISTORY_CHANGED, reload);
    return (): void => window.removeEventListener(CODING_HISTORY_CHANGED, reload);
  }, [refresh]);
  return { tasks, error, loading, refresh };
}

// Keep task navigation in the history chunk; the desktop shell needs only its window host.
export function CodingHistoryWindowHost({
  context,
}: {
  readonly context: Pick<WindowRenderContext, "openWindow">;
}): ReactNode {
  return (
    <CodingHistoryPanel
      onOpen={(task) =>
        context.openWindow("coding", {
          repositoryPath: task.projectPath,
          repositoryPinned: undefined,
          historySelection: task.id,
        })
      }
      onNew={() => context.openWindow("coding", { historySelection: `new:${Date.now()}` })}
    />
  );
}

export function CodingHistoryPanel({
  onOpen,
  onNew,
}: {
  readonly onOpen: (task: CodingHistoryTask) => void;
  readonly onNew: () => void;
}): ReactNode {
  const t = useCodingWorkbenchTranslate();
  const history = useHistoryList();
  const [query, setQuery] = useState("");
  const [status, setStatus] = useState<"active" | "completed">("active");
  const search = useRef<HTMLInputElement>(null);
  const term = query.trim().toLocaleLowerCase();
  const visible = history.tasks.filter(
    (task) =>
      task.status === status &&
      `${task.title} ${task.projectPath} ${task.branch}`.toLocaleLowerCase().includes(term),
  );
  return (
    <section className={styles.cmpPanel} aria-label={t("codingWorkbench.history.title")}>
      <HistoryHeader onOpen={onOpen} onNew={onNew} />
      <input
        ref={search}
        className={styles.cmpInput}
        type="search"
        value={query}
        onChange={(event) => setQuery(event.target.value)}
        aria-label={t("codingWorkbench.history.search")}
        placeholder={t("codingWorkbench.history.search")}
      />
      <HistoryFilters history={history} status={status} setStatus={setStatus} />
      {visible.length === 0 && !history.loading && !history.error ? (
        <HistoryEmpty
          empty={history.tasks.length === 0}
          searching={term !== ""}
          clearSearch={() => {
            setQuery("");
            search.current?.focus();
          }}
        />
      ) : null}
      <ul className={styles.cmpList}>
        {visible.map((task) => (
          <HistoryItem key={task.id} task={task} onOpen={onOpen} />
        ))}
      </ul>
    </section>
  );
}

function HistoryEmpty({
  empty,
  searching,
  clearSearch,
}: {
  readonly empty: boolean;
  readonly searching: boolean;
  readonly clearSearch: () => void;
}): ReactNode {
  const t = useCodingWorkbenchTranslate();
  if (empty) return <p className={styles.cmpEmpty}>{t("codingWorkbench.history.empty")}</p>;
  if (!searching) {
    return <p className={styles.cmpEmpty}>{t("codingWorkbench.history.emptyView")}</p>;
  }
  return (
    <div className={styles.cmpEmpty}>
      <p>
        <output>{t("codingWorkbench.history.noMatches")}</output>
      </p>
      <button className={styles.cmpSecondary} type="button" onClick={clearSearch}>
        {t("codingWorkbench.history.clearSearch")}
      </button>
    </div>
  );
}

type ImportState =
  | { readonly kind: "idle" }
  | { readonly kind: "busy" }
  | { readonly kind: "partial"; readonly count: number }
  | { readonly kind: "failed"; readonly notice: HistoryNoticeCopy };

interface HistoryNoticeCopy {
  readonly message: CodingWorkbenchMessageKey;
  readonly tone: "error" | "warning" | "hint";
}

const IMPORT_REFUSALS: ReadonlyMap<string, HistoryNoticeCopy> = new Map([
  [
    "CODING_HISTORY_IMPORT_INVALID",
    { message: "codingWorkbench.history.importInvalid", tone: "warning" },
  ],
  [
    "CODING_HISTORY_IMPORT_UNSUPPORTED_VERSION",
    { message: "codingWorkbench.history.importUnsupported", tone: "warning" },
  ],
  [
    "CODING_HISTORY_IMPORT_TOO_LARGE",
    { message: "codingWorkbench.history.importTooLarge", tone: "warning" },
  ],
  [
    "CODING_HISTORY_IMPORT_EMPTY",
    { message: "codingWorkbench.history.importEmpty", tone: "warning" },
  ],
  [
    "CODING_HISTORY_IMPORT_NO_WORKSPACE",
    { message: "codingWorkbench.history.importNoWorkspace", tone: "hint" },
  ],
]);

function importFailure(error: unknown): HistoryNoticeCopy {
  const refusal = error instanceof ApiError ? IMPORT_REFUSALS.get(error.code) : undefined;
  return refusal ?? { message: "codingWorkbench.history.importError", tone: "error" };
}

// The person picks a saved task on their device; the local server stores it as a new task of the
// active workspace, which then opens. Nothing is uploaded anywhere else (#3904 AC4).
function useTaskImport(
  onOpen: (task: CodingHistoryTask) => void,
): readonly [ImportState, (file: File) => Promise<void>] {
  const [state, setState] = useState<ImportState>({ kind: "idle" });
  const run = useCallback(
    async (file: File): Promise<void> => {
      setState({ kind: "busy" });
      try {
        const result = await importCodingTask(file);
        setState(
          result.omittedMessageCount > 0
            ? { kind: "partial", count: result.messageCount }
            : { kind: "idle" },
        );
        onOpen(result.task);
      } catch (cause) {
        importError(cause);
        setState({ kind: "failed", notice: importFailure(cause) });
      }
    },
    [onOpen],
  );
  return [state, run];
}

function HistoryHeader({
  onOpen,
  onNew,
}: {
  readonly onOpen: (task: CodingHistoryTask) => void;
  readonly onNew: () => void;
}): ReactNode {
  const t = useCodingWorkbenchTranslate();
  const picker = useRef<HTMLInputElement>(null);
  const [state, run] = useTaskImport(onOpen);
  return (
    <>
      <header className={styles.cmpHeader}>
        <h2>{t("codingWorkbench.history.title")}</h2>
        <div className={styles.cmpHeaderActions}>
          <button
            className={styles.cmpSecondary}
            type="button"
            title={t("codingWorkbench.history.importHint")}
            disabled={state.kind === "busy"}
            onClick={() => picker.current?.click()}
          >
            {t("codingWorkbench.history.import")}
          </button>
          <button className={styles.cmpPrimary} type="button" onClick={onNew}>
            {t("codingWorkbench.history.new")}
          </button>
        </div>
        <input
          ref={picker}
          type="file"
          accept=".json,application/json"
          hidden
          aria-label={t("codingWorkbench.history.importFile")}
          onChange={(event) => {
            const file = event.target.files?.[0];
            event.target.value = "";
            if (file !== undefined) void run(file);
          }}
        />
      </header>
      <ImportStatus state={state} />
    </>
  );
}

function ImportStatus({ state }: { readonly state: ImportState }): ReactNode {
  const t = useCodingWorkbenchTranslate();
  if (state.kind === "busy") return <output>{t("codingWorkbench.history.importing")}</output>;
  if (state.kind === "partial")
    return <output>{t("codingWorkbench.history.importPartial", { count: state.count })}</output>;
  if (state.kind === "failed") return <HistoryNotice {...state.notice} />;
  return null;
}

function HistoryNotice({ message, tone }: HistoryNoticeCopy): ReactNode {
  const t = useCodingWorkbenchTranslate();
  const Mark = workbenchNoticeMarks[tone];
  return (
    <output
      className={noticeStyles.cmpNotice}
      data-tone={tone}
      role={tone === "error" ? "alert" : undefined}
    >
      <Mark size={16} aria-hidden="true" />
      {t(message)}
    </output>
  );
}

function HistoryFilters({
  history,
  status,
  setStatus,
}: {
  readonly history: ReturnType<typeof useHistoryList>;
  readonly status: "active" | "completed";
  readonly setStatus: (status: "active" | "completed") => void;
}): ReactNode {
  const t = useCodingWorkbenchTranslate();
  return (
    <>
      <fieldset className={styles.cmpTabs} aria-label={t("codingWorkbench.history.filter")}>
        {(["active", "completed"] as const).map((value) => (
          <button
            key={value}
            type="button"
            aria-pressed={status === value}
            onClick={() => setStatus(value)}
          >
            {t(`codingWorkbench.history.${value}`)}{" "}
            {history.tasks.filter((task) => task.status === value).length}
          </button>
        ))}
      </fieldset>
      {history.error ? (
        <HistoryNotice message="codingWorkbench.history.listError" tone="error" />
      ) : null}
      {history.loading ? <output>{t("codingWorkbench.history.listLoading")}</output> : null}
      <button
        className={`${styles.cmpSecondary} ${styles.cmpRefresh}`}
        type="button"
        disabled={history.loading}
        onClick={() => void history.refresh()}
      >
        {t("codingWorkbench.history.refresh")}
      </button>
    </>
  );
}

function HistoryItem({
  task,
  onOpen,
}: {
  readonly task: CodingHistoryTask;
  readonly onOpen: (task: CodingHistoryTask) => void;
}): ReactNode {
  const t = useCodingWorkbenchTranslate();
  const branch =
    task.branch === FOLDER_WORKSPACE_BRANCH ? t("codingWorkbench.history.noBranch") : task.branch;
  return (
    <li className={styles.cmpItem}>
      <button className={styles.cmpOpen} type="button" onClick={() => onOpen(task)}>
        <strong>{task.title}</strong>
        <span>
          {repositoryName(task.projectPath)} · {branch}
        </span>
        <UpdatedAt updatedAt={task.updatedAt} />
        {task.runNotes === undefined ? null : <span>{t("codingWorkbench.history.runNote")}</span>}
      </button>
      <div className={styles.cmpItemActions}>
        <RenameTask task={task} />
        <ExportTask task={task} />
      </div>
    </li>
  );
}

// One formatter per app locale, shared by every row (#4491 audit).
const updatedAtFormats = new Map<string, Intl.DateTimeFormat>();

function updatedAtFormat(locale: string): Intl.DateTimeFormat {
  let format = updatedAtFormats.get(locale);
  if (format === undefined) {
    format = new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" });
    updatedAtFormats.set(locale, format);
  }
  return format;
}

function UpdatedAt({ updatedAt }: { readonly updatedAt: number }): ReactNode {
  const locale = useLocale();
  const date = new Date(updatedAt);
  if (Number.isNaN(date.getTime())) return null;
  return <time dateTime={date.toISOString()}>{updatedAtFormat(locale).format(date)}</time>;
}

const EXPORT_FORMATS = [
  { format: "json", label: "codingWorkbench.history.exportJson" },
  { format: "markdown", label: "codingWorkbench.history.exportMarkdown" },
] as const;

// The human asks for the file; it is built by the local server, redacted, and saved through the
// browser's own download path. Nothing is uploaded (#3904).
function ExportTask({ task }: { readonly task: CodingHistoryTask }): ReactNode {
  const t = useCodingWorkbenchTranslate();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const run = async (format: CodingTaskExportFormat): Promise<void> => {
    setBusy(true);
    setError(false);
    try {
      saveCodingTaskExport(await exportCodingTask(task.id, format));
    } catch (cause) {
      exportError(cause);
      setError(true);
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <div className={styles.cmpExport}>
        {EXPORT_FORMATS.map(({ format, label }) => (
          <button
            key={format}
            className={styles.cmpSecondary}
            type="button"
            title={t("codingWorkbench.history.exportHint")}
            disabled={busy}
            onClick={() => void run(format)}
          >
            {t(label)}
          </button>
        ))}
      </div>
      {busy ? <output>{t("codingWorkbench.history.exporting")}</output> : null}
      {error ? <HistoryNotice message="codingWorkbench.history.exportError" tone="error" /> : null}
    </>
  );
}

// The Rename button is replaced by the form while editing; focus returns to it afterwards.
function useReturnFocus(
  editing: boolean,
): readonly [RefObject<HTMLButtonElement | null>, { current: boolean }] {
  const button = useRef<HTMLButtonElement>(null);
  const pending = useRef(false);
  useEffect(() => {
    if (!editing && pending.current) {
      pending.current = false;
      button.current?.focus();
    }
  }, [editing]);
  return [button, pending];
}

function RenameTask({ task }: { readonly task: CodingHistoryTask }): ReactNode {
  const t = useCodingWorkbenchTranslate();
  const [editing, setEditing] = useState(false);
  const [title, setTitle] = useState(task.title);
  const [error, setError] = useState(false);
  const [renameButton, returnFocus] = useReturnFocus(editing);
  const save = async (): Promise<void> => {
    try {
      await updateCodingTask(task.id, { title: title.trim() });
      returnFocus.current = true;
      setEditing(false);
      setError(false);
    } catch (cause) {
      historyError(cause);
      setError(true);
    }
  };
  return (
    <>
      {editing ? (
        <RenameForm
          title={title}
          onChange={setTitle}
          onSave={() => void save()}
          onCancel={() => {
            returnFocus.current = true;
            setEditing(false);
            setError(false);
          }}
        />
      ) : (
        <button
          ref={renameButton}
          className={styles.cmpSecondary}
          type="button"
          onClick={() => {
            // #3626: each edit starts from the task's current title, never a discarded draft.
            setTitle(task.title);
            setEditing(true);
          }}
        >
          {t("codingWorkbench.history.rename")}
        </button>
      )}
      {error ? <HistoryNotice message="codingWorkbench.history.renameError" tone="error" /> : null}
    </>
  );
}

function RenameForm({
  title,
  onChange,
  onSave,
  onCancel,
}: {
  readonly title: string;
  readonly onChange: (title: string) => void;
  readonly onSave: () => void;
  readonly onCancel: () => void;
}): ReactNode {
  const t = useCodingWorkbenchTranslate();
  const input = useRef<HTMLInputElement>(null);
  // The Rename button that held focus is gone; the title field takes it over, ready to retype.
  useEffect(() => {
    input.current?.focus();
    input.current?.select();
  }, []);
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        onSave();
      }}
      className={styles.cmpRename}
    >
      <input
        ref={input}
        className={styles.cmpInput}
        aria-label={t("codingWorkbench.history.taskTitle")}
        value={title}
        maxLength={100}
        onChange={(event) => onChange(event.target.value)}
      />
      <button type="submit" disabled={title.trim().length === 0}>
        {t("codingWorkbench.history.save")}
      </button>
      <button type="button" onClick={onCancel}>
        {t("codingWorkbench.history.cancel")}
      </button>
    </form>
  );
}
