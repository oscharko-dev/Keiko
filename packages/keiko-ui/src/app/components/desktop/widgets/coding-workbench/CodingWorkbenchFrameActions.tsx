"use client";

import { useRef, useState, type KeyboardEvent, type ReactNode, type RefObject } from "react";
import { ViewerDialog, VIEWER_SCROLL_REGION } from "../../modals/ViewerDialog";
import type {
  AvailableCodingSafeActivityFeed,
  CodingSafeActivityMessage,
} from "@oscharko-dev/keiko-contracts";
import { Icons } from "../../Icons";
import type { ActionsMenuItem } from "../shared/ActionsMenu";
import { useCodingWorkbenchTranslate } from "./coding-workbench-i18n";
import {
  detectKeyboardShortcutPlatform,
  shortcutLabelForPlatform,
} from "../../keyboardShortcutLabels";
import { isTextInputTarget } from "../../interactionGuards";
import styles from "./CodingWorkbenchTranscriptFind.module.css";

const ActivityIcon = Icons.activity;
const BellIcon = Icons.bell;
const BoltIcon = Icons.bolt;
const ClockIcon = Icons.clock;
const SearchIcon = Icons.search;

export type FramePanel = "review" | "find" | "shortcuts" | "technical" | "schedules" | "inbox";

export function useWorkbenchFrameActions(
  scope: string,
  bound: boolean,
): {
  readonly panel: FramePanel | null;
  readonly search: string;
  readonly searchInput: RefObject<HTMLInputElement | null>;
  readonly setSearch: (value: string) => void;
  readonly open: (panel: FramePanel) => void;
  readonly close: () => void;
  readonly closeFind: () => void;
  readonly onKeyDown: (event: KeyboardEvent<HTMLElement>) => void;
} {
  const [view, setView] = useState<{ scope: string; panel: FramePanel | null; search: string }>({
    scope,
    panel: null,
    search: "",
  });
  const searchInput = useRef<HTMLInputElement>(null);
  const returnFocus = useRef<HTMLElement | null>(null);
  if (view.scope !== scope) setView({ scope, panel: null, search: "" });
  const close = (): void => setView({ scope, panel: null, search: "" });
  const open = (panel: FramePanel): void => {
    if (panel === "find") {
      if (searchInput.current !== null) {
        searchInput.current.focus();
        return;
      }
      const active = document.activeElement;
      returnFocus.current = active instanceof HTMLElement ? active : null;
    }
    setView({ scope, panel, search: "" });
  };
  const closeFind = (): void => {
    close();
    returnFocus.current?.focus({ preventScroll: true });
  };
  return {
    panel: view.panel,
    search: view.search,
    searchInput,
    setSearch: (search) => setView((current) => ({ ...current, search })),
    open,
    close,
    closeFind,
    onKeyDown: frameKeys(bound, open),
  };
}

function frameKeys(
  bound: boolean,
  open: (panel: FramePanel) => void,
): (event: KeyboardEvent<HTMLElement>) => void {
  return (event) => {
    if (!bound || !scopedKey(event) || event.altKey || !(event.ctrlKey || event.metaKey)) return;
    const key = event.key.toLowerCase();
    if (key === "f" && !event.shiftKey) {
      event.preventDefault();
      open("find");
    } else if (key === "d" && event.shiftKey) {
      event.preventDefault();
      open("review");
    }
  };
}

function scopedKey(event: KeyboardEvent<HTMLElement>): boolean {
  return (
    !event.defaultPrevented &&
    !event.repeat &&
    !event.nativeEvent.isComposing &&
    event.target instanceof Node &&
    event.currentTarget.contains(event.target)
  );
}

function unmodifiedDecisionKey(event: KeyboardEvent<HTMLElement>): boolean {
  return (
    scopedKey(event) &&
    !event.altKey &&
    !event.ctrlKey &&
    !event.metaKey &&
    !event.shiftKey &&
    /^[1-4]$/u.test(event.key)
  );
}

/** A locked entry says what has to happen first (ActionsMenu's description). */
function unavailable(
  locked: boolean,
  why: string,
): Pick<ActionsMenuItem, "disabled" | "description"> {
  return locked ? { disabled: true, description: why } : { disabled: false };
}

export function useWorkbenchMenuActions(
  open: (panel: FramePanel) => void,
  available: {
    readonly bound: boolean;
    readonly hasEvents: boolean;
    readonly hasTask: boolean;
    readonly canQueue: boolean;
    readonly planned?: number | undefined;
  },
): readonly ActionsMenuItem[] {
  const t = useCodingWorkbenchTranslate();
  return [
    {
      key: "schedules",
      label: available.planned
        ? t("codingWorkbench.schedules.menuCount", { count: available.planned })
        : t("codingWorkbench.schedules.title"),
      ...unavailable(!available.hasTask, t("codingWorkbench.menuReason.schedules")),
      icon: <ClockIcon size={16} />,
      onSelect: () => open("schedules"),
    },
    {
      key: "inbox",
      label: t("codingWorkbench.inbox.title"),
      ...unavailable(!available.canQueue, t("codingWorkbench.menuReason.inbox")),
      icon: <BellIcon size={16} />,
      onSelect: () => open("inbox"),
    },
    {
      key: "technical",
      label: t("codingWorkbench.timeline.technicalEvents"),
      ...unavailable(!available.hasEvents, t("codingWorkbench.menuReason.technical")),
      icon: <ActivityIcon size={16} />,
      onSelect: () => open("technical"),
    },
    {
      key: "find",
      label: t("codingWorkbench.find.label"),
      ...unavailable(!available.bound, t("codingWorkbench.menuReason.find")),
      icon: <SearchIcon size={16} />,
      onSelect: () => open("find"),
    },
    {
      key: "shortcuts",
      label: t("codingWorkbench.shortcuts.label"),
      icon: <BoltIcon size={16} />,
      onSelect: () => open("shortcuts"),
    },
  ];
}

export function WorkbenchShortcuts({ onClose }: { readonly onClose: () => void }): ReactNode {
  const t = useCodingWorkbenchTranslate();
  const platform = detectKeyboardShortcutPlatform();
  const keys = (binding: string): string => shortcutLabelForPlatform(binding, platform);
  const bindings = [
    ["Enter", t("codingWorkbench.shortcuts.send")],
    [keys("CtrlOrMeta+Enter"), t("codingWorkbench.shortcuts.queue")],
    [keys("Shift+Enter"), t("codingWorkbench.shortcuts.line")],
    ["Esc", t("codingWorkbench.controls.stop")],
    ["1–4", t("codingWorkbench.shortcuts.answer")],
    ["1 / 2", t("codingWorkbench.shortcuts.decide")],
    [keys("CtrlOrMeta+Shift+D"), t("codingWorkbench.shortcuts.review")],
    [keys("CtrlOrMeta+F"), t("codingWorkbench.find.label")],
  ];
  return (
    <ViewerDialog
      title={t("codingWorkbench.shortcuts.label")}
      closeLabel={t("codingWorkbench.shortcuts.close")}
      compact
      onClose={onClose}
    >
      <dl {...VIEWER_SCROLL_REGION} tabIndex={-1} className={styles.cmpShortcutList}>
        {bindings.map(([binding, action]) => (
          <div key={binding}>
            <dt>
              <kbd>{binding}</kbd>
            </dt>
            <dd>{action}</dd>
          </div>
        ))}
      </dl>
    </ViewerDialog>
  );
}

export function WorkbenchCurrentRequest({
  feed,
}: {
  readonly feed: AvailableCodingSafeActivityFeed | null;
}): ReactNode {
  const t = useCodingWorkbenchTranslate();
  const request = newestPersonRequest(feed);
  const text = request?.segments
    .map((segment) => segment.text)
    .join("")
    .trim();
  if (request === undefined || !text) return null;
  const shortened = request.truncated || request.segments.some((segment) => segment.truncated);
  return (
    <details key={request.messageId} className={styles.cmpCurrentRequest}>
      <summary>
        <span className="sr-only">{t("codingWorkbench.currentRequest")}</span>
        <span className={styles.cmpRequestPreview}>{text}</span>
      </summary>
      <p>
        {text}
        {shortened ? <span>… {t("codingWorkbench.activity.truncationMark")}</span> : null}
      </p>
    </details>
  );
}

// Keiko continues an accepted request in turns of its own; the request stays the person's last one.
function newestPersonRequest(
  feed: AvailableCodingSafeActivityFeed | null,
): CodingSafeActivityMessage | undefined {
  return feed?.turns
    .flatMap((turn) => turn.messages)
    .findLast((message) => message.role === "user" && message.origin === undefined);
}

export function activateDecisionKey(event: KeyboardEvent<HTMLElement>): void {
  pressDecisionKey(event, event.currentTarget);
}

/**
 * The number keys answer the open question from anywhere in the session, not only once focus is in
 * its card. Text fields and open dialogs keep their keys. An approval grants authority, so it never
 * takes a key from outside its own card, and next to one a number is ambiguous and answers nothing.
 */
export function withQuestionKeys<E extends HTMLElement>(
  onKeyDown: (event: KeyboardEvent<E>) => void,
): (event: KeyboardEvent<E>) => void {
  return (event): void => {
    onKeyDown(event);
    const forms = event.currentTarget.querySelectorAll<HTMLElement>(QUESTION_FORM);
    const [form] = forms;
    if (forms.length !== 1 || form === undefined) return;
    const choices = [...event.currentTarget.querySelectorAll("button[data-decision-key]")];
    if (!choices.every((choice) => form.contains(choice))) return;
    if (event.target instanceof Element && event.target.closest("dialog, [role=menu]") !== null)
      return;
    pressDecisionKey(event, form);
  };
}

const QUESTION_FORM = "form[data-question-request-id]";

function pressDecisionKey(event: KeyboardEvent<HTMLElement>, card: HTMLElement): void {
  if (!unmodifiedDecisionKey(event) || isTextInputTarget(event.target)) return;
  const button = card.querySelector<HTMLButtonElement>(
    `button[data-decision-key="${event.key}"]:enabled`,
  );
  if (button === null || button.getAttribute("aria-disabled") === "true") return;
  event.preventDefault();
  button.click();
}
