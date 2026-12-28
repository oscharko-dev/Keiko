"use client";

import { useId, useLayoutEffect, type ReactNode, type RefObject } from "react";
import { Icons } from "../../Icons";
import { InlineMessage } from "../shared/InlineMessage";
import {
  useCodingWorkbenchTranslate,
  type CodingWorkbenchTranslate,
} from "./coding-workbench-i18n";
import styles from "./CodingWorkbenchRunStatus.module.css";
import { useOpenProtectionChoice } from "./workbenchInformation";

// #4931: a run without its process guard works, with less protection than usual. That is worth
// knowing and asks for nothing, so it is the closable notice of design-system/messages.html#notices.
// The run's details explain it in full, also after the person closed it.

const InfoIcon = Icons.info;
const SECURITY_PAGE =
  "https://github.com/oscharko-dev/Keiko/blob/dev/docs/security-and-audit-boundaries.md";

/**
 * "windows-chosen": the person decided for the project that its runs work without the sandbox.
 */
export type RunProtection = "windows" | "windows-chosen" | "windows-unanswered" | "macos";

const COPY = {
  windows: {
    title: "codingWorkbench.protection.windows.title",
    body: "codingWorkbench.protection.windows.body",
    detail: "codingWorkbench.protection.windows.detail",
    href: `${SECURITY_PAGE}#without-the-windows-sandbox`,
  },
  "windows-chosen": {
    title: "codingWorkbench.protection.windows.title",
    body: "codingWorkbench.protection.chosen.body",
    detail: "codingWorkbench.protection.chosen.body",
    href: `${SECURITY_PAGE}#protection-on-windows`,
  },
  "windows-unanswered": {
    title: "codingWorkbench.protection.windows.title",
    body: "codingWorkbench.protection.unanswered.body",
    detail: "codingWorkbench.protection.unanswered.detail",
    href: `${SECURITY_PAGE}#without-the-windows-sandbox`,
  },
  macos: {
    title: "codingWorkbench.protection.macos.title",
    body: "codingWorkbench.protection.macos.body",
    detail: "codingWorkbench.protection.macos.body",
    href: `${SECURITY_PAGE}#coding-run-confinement`,
  },
} as const;

export function ProtectionLink({
  protection,
  t,
}: {
  readonly protection: RunProtection;
  readonly t: CodingWorkbenchTranslate;
}): ReactNode {
  return (
    <a
      className={styles.cmpProtectionLink}
      href={COPY[protection].href}
      target="_blank"
      rel="noopener noreferrer"
    >
      {t("codingWorkbench.protection.link")}{" "}
      <span className="sr-only">{t("codingWorkbench.protection.newTab")}</span>
    </a>
  );
}

/** Where the person made the choice, the notice leads to it; otherwise to the explanation. */
function NoticeLink({
  protection,
  t,
}: {
  readonly protection: RunProtection;
  readonly t: CodingWorkbenchTranslate;
}): ReactNode {
  const openChoice = useOpenProtectionChoice();
  if (protection !== "windows-chosen" || openChoice === undefined)
    return <ProtectionLink protection={protection} t={t} />;
  return (
    <button type="button" className={styles.cmpProtectionLink} onClick={openChoice}>
      {t("codingWorkbench.protection.chosen.change")}
    </button>
  );
}

/** Hands the focus on when the message with this id leaves the page with the focus inside it. */
export function useFocusHandover(id: string, focusAfter: RefObject<HTMLElement | null>): void {
  useLayoutEffect(
    () => (): void => {
      // Runs just before the message is taken off the page, while the focus is still inside it.
      if (document.getElementById(id)?.contains(document.activeElement) === true)
        focusAfter.current?.focus();
    },
    [id, focusAfter],
  );
}

/** The notice itself. The caller decides when it shows. */
export function CodingWorkbenchProtectionNotice({
  protection,
  focusAfter,
  onClose,
}: {
  readonly protection: RunProtection;
  /** Takes the focus over when the notice leaves with it: closed here or in another tab. */
  readonly focusAfter: RefObject<HTMLElement | null>;
  readonly onClose: () => void;
}): ReactNode {
  const t = useCodingWorkbenchTranslate();
  const id = useId();
  useFocusHandover(id, focusAfter);
  return (
    <InlineMessage
      id={id}
      tone="info"
      compact
      announce
      data-testid="coding-runtime-process-guard"
      icon={<InfoIcon size={18} />}
      title={t(COPY[protection].title)}
      body={t(COPY[protection].body)}
      close={{ label: t("codingWorkbench.protection.close"), onClose }}
    >
      <NoticeLink protection={protection} t={t} />
    </InlineMessage>
  );
}

/** The full explanation inside the run's details, where it stays for as long as the run is shown. */
export function RunProtectionFact({
  protection,
}: {
  readonly protection: RunProtection;
}): ReactNode {
  const t = useCodingWorkbenchTranslate();
  return (
    <p data-testid="coding-runtime-protection">
      {`${t(COPY[protection].title)}. ${t(COPY[protection].detail)} `}
      <ProtectionLink protection={protection} t={t} />
    </p>
  );
}
