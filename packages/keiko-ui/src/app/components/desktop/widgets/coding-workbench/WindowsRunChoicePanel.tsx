"use client";

import { useContext, useEffect, useId, useRef, type ReactNode, type RefObject } from "react";
import type { WindowsRunChoice } from "@oscharko-dev/keiko-contracts";
import { Icons } from "../../Icons";
import { Button } from "../shared/Button";
import { InlineMessage } from "../shared/InlineMessage";
import { ProtectionLink } from "./CodingWorkbenchProtectionNotice";
import {
  useCodingWorkbenchTranslate,
  type CodingWorkbenchTranslate,
} from "./coding-workbench-i18n";
import { useWindowsRunChoice, type OfferedView } from "./useWindowsRunChoice";
import styles from "./WindowsRunChoicePanel.module.css";
import { WorkbenchInformationContext } from "./workbenchInformation";

// #4931: how the runs of this project work on Windows. The words and states are those of
// design-system/coding-workbench-frame.html#windows-protection.

type ChoiceText = Parameters<CodingWorkbenchTranslate>[0];

const COPY = {
  sandbox: {
    title: "codingWorkbench.windowsRunChoice.sandbox.title",
    body: "codingWorkbench.windowsRunChoice.sandbox.body",
  },
  blockedSandbox: {
    title: "codingWorkbench.windowsRunChoice.sandbox.title",
    body: "codingWorkbench.windowsRunChoice.sandbox.blocked",
  },
  standalone: {
    title: "codingWorkbench.windowsRunChoice.standalone.title",
    body: "codingWorkbench.windowsRunChoice.standalone.body",
  },
} as const;

const FAILED = {
  "not-saved": {
    title: "codingWorkbench.windowsRunChoice.notSaved.title",
    body: "codingWorkbench.windowsRunChoice.notSaved.body",
  },
  unconfirmed: {
    title: "codingWorkbench.windowsRunChoice.unconfirmed.title",
    body: "codingWorkbench.windowsRunChoice.unconfirmed.body",
  },
} as const;

const ErrorIcon = Icons.error;
const InfoIcon = Icons.info;
const SuccessIcon = Icons.success;
const FolderIcon = Icons.folder;

/** The focus follows a person who came from a run's notice, and nobody else. */
function useChoiceFocus(offered: boolean, marked: RefObject<HTMLInputElement | null>): void {
  const link = useContext(WorkbenchInformationContext);
  useEffect(() => {
    if (!offered || link === null) return undefined;
    link.focusChoice.current = (): void => marked.current?.focus();
    // Only while the panel itself still holds the focus: nobody is pulled out of another control.
    const panel = marked.current?.closest("dialog");
    const holder = document.activeElement;
    if (link.choiceWanted.current && (holder === panel || holder === document.body))
      marked.current?.focus();
    link.choiceWanted.current = false;
    return (): void => {
      link.focusChoice.current = null;
    };
  }, [link, marked, offered]);
}

function Applied({ t }: { readonly t: CodingWorkbenchTranslate }): ReactNode {
  return (
    <InlineMessage
      tone="ok"
      compact
      announce
      icon={<SuccessIcon size={18} />}
      title={t("codingWorkbench.windowsRunChoice.applied")}
    />
  );
}

function Outcome({
  outcome,
  t,
}: {
  readonly outcome: OfferedView["outcome"];
  readonly t: CodingWorkbenchTranslate;
}): ReactNode {
  const answer = useRef<HTMLDivElement>(null);
  // The answer stands under the button, in a small window below what the panel shows.
  useEffect(() => {
    if (outcome !== null) answer.current?.scrollIntoView({ block: "nearest" });
  }, [outcome]);
  return (
    <div ref={answer}>
      {outcome === "applied" ? <Applied t={t} /> : null}
      {outcome === "not-saved" || outcome === "unconfirmed" ? (
        <InlineMessage
          tone="danger"
          compact
          announce
          icon={<ErrorIcon size={18} />}
          title={t(FAILED[outcome].title)}
          body={t(FAILED[outcome].body)}
        />
      ) : null}
      {outcome === "changed" ? (
        <InlineMessage
          tone="info"
          compact
          announce
          icon={<InfoIcon size={18} />}
          title={t("codingWorkbench.windowsRunChoice.changed.title")}
          body={t("codingWorkbench.windowsRunChoice.changed.body")}
        />
      ) : null}
      {outcome === "unproven" ? (
        <InlineMessage
          tone="hint"
          compact
          announce
          icon={<FolderIcon size={18} />}
          title={t("codingWorkbench.windowsRunChoice.unproven.title")}
          body={t("codingWorkbench.windowsRunChoice.unproven.body")}
        />
      ) : null}
    </div>
  );
}

function Unread({
  reading,
  retry,
  t,
}: {
  readonly reading: boolean;
  readonly retry: () => void;
  readonly t: CodingWorkbenchTranslate;
}): ReactNode {
  return (
    <div className={styles.cmpChoice}>
      <InlineMessage
        tone="hint"
        compact
        announce
        icon={<InfoIcon size={18} />}
        title={t("codingWorkbench.windowsRunChoice.unread.title")}
        actions={
          <Button size="sm" aria-disabled={reading} onClick={reading ? undefined : retry}>
            {t("codingWorkbench.windowsRunChoice.unread.retry")}
          </Button>
        }
      />
    </div>
  );
}

function ChoiceOption({
  choice,
  copy,
  name,
  view,
  mark,
  markedRef,
  t,
}: {
  readonly choice: WindowsRunChoice;
  readonly copy: { readonly title: ChoiceText; readonly body: ChoiceText };
  readonly name: string;
  readonly view: OfferedView;
  readonly mark: (choice: WindowsRunChoice) => void;
  readonly markedRef: RefObject<HTMLInputElement | null>;
  readonly t: CodingWorkbenchTranslate;
}): ReactNode {
  const id = `${name}-${choice}`;
  const marked = view.marked === choice;
  return (
    <label className={`c-radio ${styles.cmpOption ?? ""}`}>
      <input
        ref={marked ? markedRef : undefined}
        type="radio"
        name={name}
        value={choice}
        checked={marked}
        aria-labelledby={id}
        aria-describedby={`${id}-body`}
        aria-disabled={view.saving}
        onChange={() => mark(choice)}
      />
      <span className="rb" />
      <span className={styles.cmpOptionText}>
        <strong id={id}>{t(copy.title)}</strong>
        <span id={`${id}-body`} className={styles.cmpMeta}>
          {t(copy.body)}
        </span>
      </span>
    </label>
  );
}

function ChoiceOptions({
  view,
  mark,
  helperBlocked,
  markedRef,
  t,
}: {
  readonly view: OfferedView;
  readonly mark: (choice: WindowsRunChoice) => void;
  readonly helperBlocked: boolean;
  readonly markedRef: RefObject<HTMLInputElement | null>;
  readonly t: CodingWorkbenchTranslate;
}): ReactNode {
  const name = useId();
  const option = { name, view, mark, markedRef, t };
  return (
    <fieldset className={styles.cmpChoices} aria-describedby={`${name}-scope`}>
      <legend>{t("codingWorkbench.windowsRunChoice.title")}</legend>
      <p id={`${name}-scope`} className={styles.cmpMeta}>
        {t("codingWorkbench.windowsRunChoice.scope")}
      </p>
      <ChoiceOption
        {...option}
        choice="sandbox"
        copy={helperBlocked ? COPY.blockedSandbox : COPY.sandbox}
      />
      <ChoiceOption {...option} choice="standalone" copy={COPY.standalone} />
    </fieldset>
  );
}

interface WindowsRunChoicePanelProps {
  readonly repositoryPath: string;
  /** The displayed run records the person's earlier choice to work without the Windows sandbox. */
  readonly windowsSandboxDeclined: boolean;
  /** The displayed run had to work without Keiko's sandbox helper. */
  readonly helperBlocked: boolean;
}

/** Every project has its own choice, so nothing marked or answered for one shows in another. */
export function WindowsRunChoicePanel(props: WindowsRunChoicePanelProps): ReactNode {
  return <ProjectChoice key={props.repositoryPath} {...props} />;
}

function ProjectChoice({
  repositoryPath,
  windowsSandboxDeclined,
  helperBlocked,
}: WindowsRunChoicePanelProps): ReactNode {
  const t = useCodingWorkbenchTranslate();
  const link = useContext(WorkbenchInformationContext);
  const { view, mark, apply, retry } = useWindowsRunChoice(repositoryPath);
  const marked = useRef<HTMLInputElement>(null);
  const offered = view.phase === "offered";
  useChoiceFocus(offered, marked);
  if (view.phase === "unread" && (windowsSandboxDeclined || view.previousOffer)) {
    const readAgain = (): void => {
      // The button leaves with the message, so its focus goes to the option that takes its place.
      if (link !== null) link.choiceWanted.current = true;
      retry();
    };
    return <Unread reading={view.reading} retry={readAgain} t={t} />;
  }
  if (!offered) return null;
  return (
    <div className={styles.cmpChoice} data-testid="windows-run-choice">
      <ChoiceOptions {...{ view, mark, helperBlocked, markedRef: marked, t }} />
      <div className={styles.cmpActions}>
        <Button aria-disabled={view.saving} onClick={apply}>
          {t("codingWorkbench.windowsRunChoice.apply")}
        </Button>
        <ProtectionLink protection="windows-chosen" t={t} />
      </div>
      <Outcome outcome={view.outcome} t={t} />
    </div>
  );
}
