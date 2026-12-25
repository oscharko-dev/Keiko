"use client";

import { useId, useState, type ReactNode, type RefObject } from "react";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import { clientErrorEvidence } from "@/lib/client-error-evidence";
import { correlationIdOf } from "@/lib/client-error-summary";
import { bffRequestErrorKind } from "@/lib/http";
import { answerUnprotectedQuestion, type UnprotectedQuestion } from "@/lib/unprotected-choice";
import type { UnprotectedDecision } from "@/lib/unprotected-choice-api";
import { Icons } from "../../Icons";
import { Button } from "../shared/Button";
import { InlineMessage } from "../shared/InlineMessage";
import { useCodingWorkbenchTranslate } from "./coding-workbench-i18n";
import { useFocusHandover } from "./CodingWorkbenchProtectionNotice";

// Nothing works without the Windows sandbox before the person has said so. It waits on them, so it
// is the warning with two buttons of design-system/messages.html#in-product, and it has no close: it
// leaves with the answer, or with the start or the check that waits for it.

const WarningIcon = Icons.warning;

/**
 * Sends one answer at a time. A taken answer is final: the buttons stay off until the question leaves
 * with it. An answer that got lost leaves the question open and says so.
 */
function useAnswer(question: UnprotectedQuestion): {
  readonly sending: boolean;
  readonly lost: boolean;
  readonly answer: (decision: UnprotectedDecision) => void;
} {
  const [phase, setPhase] = useState<"open" | "sending" | "lost">("open");
  const answer = (decision: UnprotectedDecision): void => {
    if (phase === "sending") return;
    setPhase("sending");
    answerUnprotectedQuestion(question, decision).then(
      (taken) => setPhase(taken ? "sending" : "open"),
      (error: unknown) => {
        const correlationId = correlationIdOf(error);
        reportClientDiagnostic("[keiko] coding workbench unprotected choice not received", {
          kind: "other",
          errorKind: bffRequestErrorKind(error),
          errorEvidence: clientErrorEvidence(error),
          ...(correlationId === undefined ? {} : { correlationId }),
        });
        setPhase("lost");
      },
    );
  };
  return { sending: phase === "sending", lost: phase === "lost", answer };
}

export function CodingWorkbenchUnprotectedChoice({
  question,
  focusAfter,
}: {
  readonly question: UnprotectedQuestion;
  /** Takes the focus over when the question leaves with it. */
  readonly focusAfter: RefObject<HTMLElement | null>;
}): ReactNode {
  const t = useCodingWorkbenchTranslate();
  const id = useId();
  const { sending, lost, answer } = useAnswer(question);
  useFocusHandover(id, focusAfter);
  const { subject, reason } = question;
  return (
    <InlineMessage
      id={id}
      tone="warn"
      compact
      announce
      data-testid="coding-runtime-unprotected-choice"
      icon={<WarningIcon size={18} />}
      title={t(`codingWorkbench.unprotectedChoice.${subject}.title`)}
      body={
        <>
          {t(`codingWorkbench.unprotectedChoice.${subject}.${reason}`)}
          {lost ? ` ${t("codingWorkbench.unprotectedChoice.lost")}` : null}
        </>
      }
      actions={
        <>
          <Button
            size="sm"
            variant="primary"
            aria-disabled={sending}
            onClick={() => answer("allow")}
          >
            {t("codingWorkbench.unprotectedChoice.allow")}
          </Button>
          <Button size="sm" aria-disabled={sending} onClick={() => answer("decline")}>
            {t(`codingWorkbench.unprotectedChoice.${subject}.decline`)}
          </Button>
        </>
      }
    />
  );
}
