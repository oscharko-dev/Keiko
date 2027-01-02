"use client";

// Why the person's own push or new pull request did not go out, in words and with the next step
// (design-system/git-window.html#send). Every refusal of the server has its row here.

import type { MouseEvent, ReactNode } from "react";
import {
  isGitPersonSendRefusal,
  type GitPersonSendRefusal,
} from "@oscharko-dev/keiko-contracts/runtime/git-person-send";
import { GitHubMark } from "@/app/local-knowledge/pod-icon";
import { useOptionalWidgetTranslate } from "@/lib/optional-widget-i18n";
import { BrowserSessionWait } from "../../../BrowserSessionWait";
import { useConnectorWindows } from "../../../connector-windows-context";
import { Icons } from "../../../Icons";
import { Button } from "../../shared/Button";
import { InlineMessage } from "../../shared/InlineMessage";
import styles from "./person-send-notice.module.css";

type PersonSendOperation = "push" | "pr" | "pr-update";
/** Beside Keiko's own refusals: what the server on the other side said, or that no answer came. */
export type PersonSendReason =
  | GitPersonSendRefusal
  | "branch-differs"
  | "branch-unreadable"
  | "created-unconfirmed"
  | "server-unreachable"
  | "transport-unusable"
  | "sign-in-waiting"
  | "no-answer"
  | "push-refused"
  | "pr-exists"
  | "pr-refused"
  | "server-busy"
  | "keiko-busy"
  | "not-created"
  | "not-updated"
  | "unconfirmed"
  | "no-preview"
  | "repository-unread";
type WordedReason = Exclude<PersonSendReason, "session-ended">;
type PersonSendStep = "checkAgain" | "tryAgain" | "createBranch" | "fetch" | "openPods" | "push";
export type PersonSendSteps = Partial<
  Readonly<Record<PersonSendStep, (trigger: HTMLButtonElement) => void>>
>;

interface ReasonView {
  readonly tone: "hint" | "info" | "warn" | "danger";
  readonly step?: PersonSendStep;
  readonly github?: true;
}

const { success: SuccessIcon } = Icons;

// The level of each state: design-system/messages.html#mapping.
const REASONS: Readonly<Record<WordedReason, ReasonView>> = {
  "switched-off": { tone: "info" },
  "task-workspace": { tone: "info" },
  "checkout-busy": { tone: "info" },
  changed: { tone: "warn", step: "checkAgain" },
  "confirmation-required": { tone: "warn", step: "checkAgain" },
  "no-branch": { tone: "hint", step: "createBranch" },
  "no-remote": { tone: "hint", step: "tryAgain" },
  "several-addresses": { tone: "warn", step: "checkAgain" },
  "address-unclear": { tone: "warn", step: "checkAgain" },
  "fetch-elsewhere": { tone: "warn", step: "checkAgain" },
  "branch-name": { tone: "warn", step: "createBranch" },
  "protected-branch": { tone: "warn", step: "createBranch" },
  "default-branch": { tone: "warn", step: "createBranch" },
  "not-allowed": { tone: "info", step: "createBranch" },
  "server-ahead": { tone: "warn", step: "fetch" },
  "nothing-to-send": { tone: "info" },
  "github-not-connected": { tone: "hint", step: "openPods", github: true },
  "github-not-in-pod": { tone: "hint", step: "openPods", github: true },
  "github-unavailable": { tone: "danger", step: "tryAgain" },
  "not-github": { tone: "hint", step: "openPods", github: true },
  "branch-not-sent": { tone: "warn", step: "push" },
  "base-not-allowed": { tone: "warn" },
  "branch-differs": { tone: "warn", step: "fetch" },
  "branch-unreadable": { tone: "warn", step: "tryAgain" },
  "created-unconfirmed": { tone: "warn" },
  "send-unavailable": { tone: "danger", step: "tryAgain" },
  "server-unreachable": { tone: "danger", step: "tryAgain" },
  "transport-unusable": { tone: "warn", step: "tryAgain" },
  "sign-in-waiting": { tone: "warn", step: "tryAgain" },
  "no-answer": { tone: "warn", step: "fetch" },
  "push-refused": { tone: "warn", step: "createBranch" },
  "pr-exists": { tone: "info" },
  "pr-refused": { tone: "warn", step: "tryAgain" },
  "server-busy": { tone: "warn", step: "tryAgain" },
  "keiko-busy": { tone: "warn", step: "tryAgain" },
  "not-created": { tone: "danger", step: "tryAgain" },
  "not-updated": { tone: "danger", step: "tryAgain" },
  unconfirmed: { tone: "warn" },
  "no-preview": { tone: "danger", step: "tryAgain" },
  "repository-unread": { tone: "warn", step: "tryAgain" },
};

const PUSH_REJECTIONS: Readonly<Record<string, PersonSendReason>> = {
  // The server says so for a protected branch and for any other rule or hook that declined.
  "protected-ref": "push-refused",
  "non-fast-forward": "server-ahead",
  "fetch-first": "server-ahead",
  "remote-unavailable": "server-unreachable",
  "transport-unavailable": "transport-unusable",
  "sign-in-waiting": "sign-in-waiting",
  "no-answer": "no-answer",
  "destination-changed": "changed",
};

/** The reason for a push the server on the other side turned down, where Keiko has a next step. */
export function pushRejectionReason(rejection: string | undefined): PersonSendReason | undefined {
  return rejection === undefined ? undefined : PUSH_REJECTIONS[rejection];
}

/** A refusal this window does not know still says that nothing was sent. */
export function knownRefusal(refusal: string): GitPersonSendRefusal {
  return isGitPersonSendRefusal(refusal) ? refusal : "not-allowed";
}

function ReasonIcon({ tone, github }: Pick<ReasonView, "tone" | "github">): ReactNode {
  if (github === true) return <GitHubMark size={16} />;
  const Glyph = { hint: Icons.plug, info: Icons.info, warn: Icons.alert, danger: Icons.error }[
    tone
  ];
  return <Glyph size={16} />;
}

const OWN_WORDS = {
  push: {},
  pr: {
    "switched-off": "switched-off-pr",
    "not-allowed": "not-allowed-pr",
    "no-answer": "no-answer-pr",
    "server-ahead": "branch-differs",
  },
  "pr-update": {
    "no-answer": "no-answer-update",
    "branch-differs": "branch-differs-update",
    "branch-unreadable": "branch-unreadable-update",
    "server-busy": "server-busy-update",
  },
} as const satisfies Record<PersonSendOperation, Partial<Record<WordedReason, string>>>;
type OwnWords =
  | (typeof OWN_WORDS)["pr"][keyof (typeof OWN_WORDS)["pr"]]
  | (typeof OWN_WORDS)["pr-update"][keyof (typeof OWN_WORDS)["pr-update"]];

function wordsOf(reason: WordedReason, operation: PersonSendOperation): WordedReason | OwnWords {
  const own: Partial<Record<WordedReason, OwnWords>> = OWN_WORDS[operation];
  return own[reason] ?? reason;
}

/** A pull request has no step where a push has one: another branch or a fetch would not help it. */
const PUSH_ONLY_STEPS: ReadonlySet<WordedReason> = new Set(["not-allowed", "no-answer"]);

function stepOf(reason: WordedReason, operation: PersonSendOperation): PersonSendStep | undefined {
  return operation !== "push" && PUSH_ONLY_STEPS.has(reason) ? undefined : REASONS[reason].step;
}

/** Codes help whoever runs the server; they never stand among the words. */
export function TechnicalDetails({ codes }: { readonly codes: readonly string[] }): ReactNode {
  const t = useOptionalWidgetTranslate();
  if (codes.length === 0) return null;
  return (
    <details className={styles.cmpDetails}>
      <summary>{t("sourceNotice.details")}</summary>
      <ul>
        {codes.map((code) => (
          <li key={code}>{code}</li>
        ))}
      </ul>
    </details>
  );
}

/** `steps` holds what this surface can do; a step it can't do is not offered. */
export function PersonSendNotice({
  reason,
  operation,
  branch,
  number = "",
  steps,
  codes = [],
}: {
  readonly reason: PersonSendReason;
  readonly operation: PersonSendOperation;
  /** The branch the title names. */
  readonly branch: string;
  readonly number?: string | undefined;
  readonly steps: PersonSendSteps;
  /** What the server or Keiko reported, for the technical details. */
  readonly codes?: readonly string[] | undefined;
}): ReactNode {
  const t = useOptionalWidgetTranslate();
  const windows = useConnectorWindows();
  if (reason === "session-ended") return <BrowserSessionWait />;
  const view = REASONS[reason];
  const words = wordsOf(reason, operation);
  const openPods = windows === undefined ? {} : { openPods: (): void => windows.managePods(true) };
  const step = stepOf(reason, operation);
  const run = step === undefined ? undefined : { ...openPods, ...steps }[step];
  return (
    <InlineMessage
      compact
      announce={view.tone === "danger" ? "now" : true}
      data-testid="git-send-notice"
      data-reason={reason}
      tone={view.tone}
      icon={<ReasonIcon tone={view.tone} {...(view.github === true ? { github: true } : {})} />}
      title={t(`gitClientWindow.send.${words}.title`, { branch, number })}
      body={t(`gitClientWindow.send.${words}.body`)}
      actions={
        step === undefined || run === undefined ? undefined : (
          <Button
            size="sm"
            onClick={(event: MouseEvent<HTMLButtonElement>) => run(event.currentTarget)}
          >
            {t(`gitClientWindow.send.step.${step}`)}
          </Button>
        )
      }
    >
      <TechnicalDetails codes={codes} />
    </InlineMessage>
  );
}

/** The new or changed pull request, by its number on the server. */
export function PullRequestSentNotice({
  number,
  kind,
}: {
  readonly number: string;
  readonly kind: "created" | "updated";
}): ReactNode {
  const t = useOptionalWidgetTranslate();
  return (
    <InlineMessage
      compact
      announce
      data-testid={`gpr-${kind}`}
      tone="ok"
      icon={<SuccessIcon size={16} />}
      title={t(`gitClientWindow.send.${kind}.title`, { number })}
      body={t(`gitClientWindow.send.${kind}.body`)}
    />
  );
}
