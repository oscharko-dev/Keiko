"use client";

import { createContext, useId, useRef, type RefObject, useState, type ReactNode } from "react";
import { useLocale } from "@/lib/i18n";
import { ApiError } from "@/lib/api-shared-primitives";
import { Icons } from "../../Icons";
import { InlineMessage } from "../shared/InlineMessage";
import { useWindowsCommandsNotice } from "../coding-workbench/protectionNoticeState";
import { useFocusHandover } from "../coding-workbench/CodingWorkbenchProtectionNotice";
import { mcpFeedbackMessages } from "./mcp-feedback.messages";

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
  close,
}: {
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
      icon={<Icons.info size={18} />}
      title={t.title}
      body={t.body}
      close={{ label: t.close, onClose: close }}
    />
  );
}

export function McpConnectionFeedback({ children }: { readonly children: ReactNode }): ReactNode {
  const [{ tracked, problem }, setFeedback] = useState<Feedback>({
    tracked: false,
    problem: undefined,
  });
  const t = mcpFeedbackMessages[useLocale()];
  const notice = useWindowsCommandsNotice(tracked, "mcp");
  const next = useRef<HTMLDivElement>(null);
  return (
    <McpFeedbackContext.Provider value={setFeedback}>
      {notice.open && <TrackingNotice focusAfter={next} close={notice.close} />}
      {problem && (
        <InlineMessage
          compact
          tone="danger"
          announce="now"
          icon={<Icons.error size={18} />}
          title={problem.saved ? t.saved : t.failed}
          body={t.problems[problem.reason]}
        />
      )}
      <div ref={next} tabIndex={-1}>
        {children}
      </div>
    </McpFeedbackContext.Provider>
  );
}
