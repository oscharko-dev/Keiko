"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import { useCodingAppSessionRedemptions } from "@/lib/coding-app-session-client";
import { clientErrorEvidence } from "@/lib/client-error-evidence";
import {
  closeDamagedDataMessage,
  fetchDamagedData,
  type DamagedDataFile,
  type DamagedDataStore,
} from "@/lib/damaged-data-api";
import { formatDate } from "@/lib/format";
import { useLocale, useTranslate } from "@/lib/i18n";
import { useOptionalWidgetTranslate, type WidgetMessageKey } from "@/lib/optional-widget-i18n";
import { CopyButton } from "./copy/CopyButton";
import { useEditorShellActions } from "./EditorShellActionsContext";
import { FileTypeIcon } from "./files/FileTypeIcon";
import { HEALTH_POLL_INTERVAL_MS } from "./hooks/useBackendHealth";
import { useWindowStageEvidence } from "./hooks/useWindowStageEvidence";
import { Icons } from "./Icons";
import { SupportReportButton } from "./SupportReportButton";
import { Button } from "./widgets/shared/Button";
import { InlineMessage } from "./widgets/shared/InlineMessage";

const ErrorIcon = Icons.error;

const TITLES: Readonly<Record<Exclude<DamagedDataStore, "editor">, WidgetMessageKey>> = {
  chats: "damagedData.title.chats",
  knowledge: "damagedData.title.knowledge",
  memory: "damagedData.title.memory",
};

function reportFailure(step: "read" | "close", error: unknown): void {
  reportClientDiagnostic(`[keiko] damaged data message: ${step} failed`, {
    kind: "other",
    errorKind: "unavailable",
    errorEvidence: clientErrorEvidence(error),
  });
}

/** Reads again as often as the health of Keiko: a Knowledge Pod database is opened on first use. */
function useDamagedData(): {
  readonly files: readonly DamagedDataFile[];
  readonly close: (latest: DamagedDataFile) => void;
} {
  const [files, setFiles] = useState<readonly DamagedDataFile[]>([]);
  // Closed in this page at once. One that Keiko could not remember comes back with the next page.
  const [closed, setClosed] = useState<ReadonlySet<string>>(new Set());
  const failed = useRef(false);
  const redemptions = useCodingAppSessionRedemptions();
  useEffect(() => {
    let gone = false;
    const read = async (): Promise<void> => {
      try {
        const answer = await fetchDamagedData();
        failed.current = false;
        if (!gone) setFiles(answer);
      } catch (error) {
        if (!failed.current) reportFailure("read", error);
        failed.current = true;
      }
    };
    void read();
    const timer = globalThis.setInterval(() => void read(), HEALTH_POLL_INTERVAL_MS);
    return (): void => {
      gone = true;
      globalThis.clearInterval(timer);
    };
  }, [redemptions]);
  const close = (latest: DamagedDataFile): void => {
    const shown = files.filter(({ store }) => store === latest.store).map(({ path }) => path);
    setClosed((before) => new Set([...before, ...shown]));
    closeDamagedDataMessage(latest).catch((error: unknown) => {
      reportFailure("close", error);
    });
  };
  return { files: files.filter(({ path }) => !closed.has(path)), close };
}

function useDamageTitle(store: DamagedDataStore): string {
  const t = useOptionalWidgetTranslate();
  const translate = useTranslate();
  return store === "editor"
    ? `${translate("window.type.editor.title")} · ${translate("settings.title")}`
    : t(TITLES[store]);
}

interface DamagedDataMessageProps {
  readonly files: readonly DamagedDataFile[];
  readonly latest: DamagedDataFile;
  readonly onClose: () => void;
}

function DamagedDataMessage({ files, latest, onClose }: DamagedDataMessageProps): ReactNode {
  const t = useOptionalWidgetTranslate();
  const translate = useTranslate();
  const editor = useEditorShellActions();
  const locale = useLocale();
  useWindowStageEvidence("damaged data notice");
  const title = useDamageTitle(latest.store);
  const paths = files.map(({ path }) => path);
  return (
    <InlineMessage
      compact
      tone="danger"
      announce
      icon={<ErrorIcon size={18} />}
      title={title}
      body={
        <>
          {t("damagedData.happened", { date: formatDate(latest.at, locale) })}{" "}
          {t(paths.length === 1 ? "damagedData.original" : "damagedData.originals")}{" "}
          {paths.map((path) => (
            <span key={path}>
              <FileTypeIcon name={path} size={14} inline />
              <code>{path}</code>{" "}
            </span>
          ))}
          {latest.store === "editor" ? null : t("damagedData.next")}
        </>
      }
      close={{ label: t("damagedData.close"), onClose }}
      actions={
        <>
          {latest.store === "editor" && editor !== null && (
            <Button size="sm" onClick={editor.openEditorSettings}>
              {translate("command.openEditorSettings")}
            </Button>
          )}
          <SupportReportButton compact errorKey={`damaged-${latest.store}`} />
          <CopyButton what="location" text={paths.join("\n")} />
        </>
      }
    />
  );
}

/**
 * Says that Keiko could not read a database, put it aside and started with an empty one: what
 * happened, where the original lies and what to do next (design-system/messages.html#damaged-data).
 * One message per kind of data; it stays until the person closes it, also over a restart.
 */
export function DamagedDataNotice(): ReactNode {
  const { files, close } = useDamagedData();
  return files.map((latest, index) => {
    if (files.findIndex(({ store }) => store === latest.store) !== index) return null;
    return (
      <DamagedDataMessage
        key={latest.store}
        latest={latest}
        files={files.filter(({ store }) => store === latest.store)}
        onClose={() => {
          close(latest);
        }}
      />
    );
  });
}
