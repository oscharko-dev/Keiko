"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import { clientErrorEvidence } from "@/lib/client-error-evidence";
import { bffFetchJson } from "@/lib/http";
import { useOptionalWidgetTranslate } from "@/lib/optional-widget-i18n";
import { useOptionalAnnouncer } from "./context/AnnouncerContext";
import { HEALTH_POLL_INTERVAL_MS } from "./hooks/useBackendHealth";
import { Icons } from "./Icons";
import { InlineMessage } from "./widgets/shared/InlineMessage";

type NoticeKind = "internal-http" | "https-required";

interface Notice {
  readonly kind: NoticeKind;
  readonly id: string;
}

interface NoticeRequest {
  readonly shown?: string;
  readonly refused?: true;
}

async function noticeRequest(data: NoticeRequest = {}): Promise<Notice | null> {
  const { notice } = await bffFetchJson<{ readonly notice?: Notice | null }>(
    "/api/workspace/registry-login-notice",
    { method: "PUT", body: JSON.stringify(data), signal: AbortSignal.timeout(15_000) },
  );
  if (notice == null || typeof notice.id !== "string") return null;
  return notice.kind === "internal-http" || notice.kind === "https-required" ? notice : null;
}

function reportFailure(error: unknown): void {
  reportClientDiagnostic("[keiko] registry notice unavailable", {
    kind: "other",
    errorKind: "unavailable",
    errorEvidence: clientErrorEvidence(error),
  });
}

// Keep confirmations alive after the user closes a card. A reply can be lost before
// the installation remembers it, and confirmation by an already used receipt is harmless.
function useDisplayedNotice(notice: Notice | undefined): void {
  const timers = useRef(new Set<number>());
  useEffect(() => {
    const outstanding = timers.current;
    return (): void => {
      for (const handle of outstanding) window.clearTimeout(handle);
      outstanding.clear();
    };
  }, []);
  useEffect(() => {
    if (notice === undefined) return;
    const pending = timers.current;
    const confirm = async (retry: boolean): Promise<void> => {
      try {
        await noticeRequest({ shown: notice.id });
      } catch (error) {
        reportFailure(error);
        if (!retry) return;
        const handle = window.setTimeout(() => {
          pending.delete(handle);
          void confirm(false);
        }, 5_000);
        pending.add(handle);
      }
    };
    void confirm(true);
  }, [notice]);
}

function useLoginNotices(): readonly [Notice | undefined, () => void] {
  const [info, setInfo] = useState<Notice>();
  const [hint, setHint] = useState<Notice>();
  useDisplayedNotice(info);
  useDisplayedNotice(hint);
  useEffect(() => {
    if (hint !== undefined) return;
    let active = true;
    let timer: number;
    const poll = async (): Promise<void> => {
      try {
        const query: NoticeRequest = info === undefined ? {} : { refused: true };
        const next = document.hidden ? null : await noticeRequest(query);
        if (!active) return;
        if (next?.kind === "https-required") setHint(next);
        else if (next !== null && info === undefined) setInfo(next);
      } catch (error) {
        reportFailure(error);
      }
      if (active) timer = window.setTimeout(() => void poll(), HEALTH_POLL_INTERVAL_MS);
    };
    timer = window.setTimeout(() => void poll(), info === undefined ? 0 : HEALTH_POLL_INTERVAL_MS);
    return (): void => {
      active = false;
      window.clearTimeout(timer);
    };
  }, [info, hint]);
  const close = (): void => {
    if (hint === undefined) setInfo(undefined);
    else setHint(undefined);
  };
  return [hint ?? info, close];
}

/** One visible workspace claims each installation notice, including logins after startup. */
export function RegistryLoginNotice(): ReactNode {
  const InfoIcon = Icons.info;
  const t = useOptionalWidgetTranslate();
  const { announce } = useOptionalAnnouncer();
  const [notice, dismiss] = useLoginNotices();
  const kind = notice?.kind;
  const refused = kind === "https-required";
  const title = t(refused ? "registryLogin.refused" : "registryLogin.title");
  const body = t(refused ? "registryLogin.next" : "registryLogin.body");
  useEffect(() => {
    if (kind !== undefined) announce([title, body].join(" "));
  }, [announce, body, kind, notice?.id, title]);
  if (notice === undefined) return null;
  return (
    <InlineMessage
      key={notice.id}
      compact
      tone={refused ? "hint" : "info"}
      icon={<InfoIcon size={16} />}
      title={title}
      body={body}
      close={{ label: t("registryLogin.close"), onClose: dismiss }}
    />
  );
}
