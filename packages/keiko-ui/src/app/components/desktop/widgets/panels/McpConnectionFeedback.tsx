"use client";

import { createContext, useId, useRef, type RefObject, useState, type ReactNode } from "react";
import { useLocale } from "@/lib/i18n";
import { ApiError } from "@/lib/api-shared-primitives";
import { Icons } from "../../Icons";
import { InlineMessage } from "../shared/InlineMessage";
import { useWindowsCommandsNotice } from "../coding-workbench/protectionNoticeState";
import { useFocusHandover } from "../coding-workbench/CodingWorkbenchProtectionNotice";
import { mcpFeedbackMessages } from "./mcp-feedback.messages";

const { info: InfoIcon, error: ErrorIcon } = Icons;

type Problem = keyof typeof mcpFeedbackMessages.en.problems;
export interface ConnectionProblem {
  readonly reason: Problem;
  readonly saved: boolean;
}

interface Feedback {
  readonly tracked: boolean;
  readonly problem: ConnectionProblem | undefined;
}

export const McpFeedbackContext = createContext<((feedback: Feedback) => void) | undefined>(
  undefined,
);

export function connectionProblem(error: unknown, saved: boolean): ConnectionProblem | undefined {
  if (!(error instanceof ApiError) || !Object.hasOwn(mcpFeedbackMessages.en.problems, error.code))
    return undefined;
  return { reason: error.code as Problem, saved };
}

function TrackingNotice({
  focusAfter,
  target,
  close,
}: {
  readonly target: string;
  readonly focusAfter: RefObject<HTMLElement | null>;
  readonly close: () => void;
}): ReactNode {
  const t = mcpFeedbackMessages[useLocale()];
  const id = useId();
  useFocusHandover(id, focusAfter);
  return (
    <InlineMessage
      id={id}
      compact
      tone="info"
      announce
      icon={<InfoIcon size={18} />}
      title={t.title}
      body={t.body}
      close={{ label: t.close, onClose: close }}
    >
      <a
        href={`#${target}`}
        onClick={() => {
          const summary = focusAfter.current;
          if (summary?.parentElement instanceof HTMLDetailsElement) {
            summary.parentElement.open = true;
            summary.focus();
          }
        }}
      >
        {t.more}
      </a>
    </InlineMessage>
  );
}

export function McpTrackingInformation(): ReactNode {
  const t = mcpFeedbackMessages[useLocale()];
  const next = useRef<HTMLElement>(null);
  const target = useId();
  const notice = useWindowsCommandsNotice(true, "mcp");
  return (
    <>
      {notice.open && <TrackingNotice target={target} focusAfter={next} close={notice.close} />}
      <details>
        <summary ref={next} id={target}>
          {t.more}
        </summary>
        <p>{t.details}</p>
      </details>
    </>
  );
}

export function McpConnectionFeedback({ children }: { readonly children: ReactNode }): ReactNode {
  const [{ tracked, problem }, setFeedback] = useState<Feedback>({
    tracked: false,
    problem: undefined,
  });
  const t = mcpFeedbackMessages[useLocale()];
  return (
    <McpFeedbackContext.Provider value={setFeedback}>
      {tracked && <McpTrackingInformation />}
      {problem && (
        <InlineMessage
          compact
          tone="danger"
          announce="now"
          icon={<ErrorIcon size={18} />}
          title={problem.saved ? t.saved : t.failed}
          body={t.problems[problem.reason]}
        />
      )}
      {children}
    </McpFeedbackContext.Provider>
  );
}
