"use client";

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import { clientErrorEvidence } from "@/lib/client-error-evidence";
import {
  closeDamagedDataMessage,
  fetchDamagedData,
  type DamagedDataFile,
  type DamagedDataStore,
} from "@/lib/damaged-data-api";
import { formatDate } from "@/lib/format";
import { useLocale } from "@/lib/i18n";
import { useOptionalWidgetTranslate, type WidgetMessageKey } from "@/lib/optional-widget-i18n";
import { CopyButton } from "./copy/CopyButton";
import { HEALTH_POLL_INTERVAL_MS } from "./hooks/useBackendHealth";
import { useWindowStageEvidence } from "./hooks/useWindowStageEvidence";
import { Icons } from "./Icons";
import { SupportReportButton } from "./SupportReportButton";
import { InlineMessage } from "./widgets/shared/InlineMessage";

const ErrorIcon = Icons.error;

const TITLES: Readonly<Record<DamagedDataStore, WidgetMessageKey>> = {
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
  // An answer that was on its way while the person closed a message must not bring it back.
  const turn = useRef(0);
  const failed = useRef(false);
  const read = useCallback(async (): Promise<void> => {
    const mine = ++turn.current;
    try {
      const answer = await fetchDamagedData();
      failed.current = false;
      if (mine === turn.current) setFiles(answer);
    } catch (error) {
      if (!failed.current) reportFailure("read", error);
      failed.current = true;
    }
  }, []);
  useEffect(() => {
    void read();
    const timer = globalThis.setInterval(() => void read(), HEALTH_POLL_INTERVAL_MS);
    return (): void => {
      turn.current += 1;
      globalThis.clearInterval(timer);
    };
  }, [read]);
  const close = useCallback((latest: DamagedDataFile): void => {
    const mine = ++turn.current;
    closeDamagedDataMessage(latest).then(
      (answer) => {
        if (mine === turn.current) setFiles(answer);
      },
      (error: unknown) => {
        reportFailure("close", error);
      },
    );
  }, []);
  return { files, close };
}

function DamagedDataMessage({
  files,
  latest,
  onClose,
}: {
  readonly files: readonly DamagedDataFile[];
  readonly latest: DamagedDataFile;
  readonly onClose: () => void;
}): ReactNode {
  const t = useOptionalWidgetTranslate();
  const locale = useLocale();
  useWindowStageEvidence("damaged data notice");
  const paths = files.map(({ path }) => path);
  return (
    <InlineMessage
      compact
      tone="danger"
      announce
      icon={<ErrorIcon size={18} />}
      title={t(TITLES[latest.store])}
      body={
        <>
          {t("damagedData.happened", { date: formatDate(latest.at, locale) })}{" "}
          {t(paths.length === 1 ? "damagedData.original" : "damagedData.originals")}{" "}
          {paths.map((path) => (
            <span key={path}>
              <code>{path}</code>{" "}
            </span>
          ))}
          {t("damagedData.next")}
        </>
      }
      close={{ label: t("damagedData.close"), onClose }}
      actions={
        <>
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
