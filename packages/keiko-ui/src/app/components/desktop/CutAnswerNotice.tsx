"use client";

import { createContext, useContext, useMemo, type ReactNode, type RefObject } from "react";
import { chatCutAnswerReason, type ChatCutAnswer } from "@oscharko-dev/keiko-contracts/bff-wire";
import { useOptionalWidgetTranslate } from "@/lib/optional-widget-i18n";
import { Icons } from "./Icons";
import { Button } from "./widgets/shared/Button";
import { InlineMessage } from "./widgets/shared/InlineMessage";

const InfoIcon = Icons.info;

/** How the window asks the model to go on; provided once around the conversation. */
const ContinueAnswerContext = createContext<((prompt: string) => void) | undefined>(undefined);

/**
 * Continue answer is Keiko's own message: the composer's staged files stay for the person's. Without
 * `send` the action is not offered. The pressed button leaves the page with the send, so the focus
 * goes to the composer.
 */
export function ContinueAnswerProvider({
  send,
  composerRef,
  children,
}: {
  readonly send:
    | ((message: { readonly text: string; readonly withoutAttachments: true }) => unknown)
    | undefined;
  readonly composerRef?: RefObject<{ focus: () => void } | null>;
  readonly children: ReactNode;
}): ReactNode {
  const onContinue = useMemo(
    () =>
      send === undefined
        ? undefined
        : (text: string): void => {
            void send({ text, withoutAttachments: true });
            composerRef?.current?.focus();
          },
    [send, composerRef],
  );
  return (
    <ContinueAnswerContext.Provider value={onContinue}>{children}</ContinueAnswerContext.Provider>
  );
}

export interface CutAnswerNoticeText {
  readonly title: string;
  readonly body: string;
  /** Title and body as one string: a copy of the answer carries it. */
  readonly note: string;
}

/** The words for this exact answer text, when the turn's records say the model did not finish it. */
export function useCutAnswerText(
  cutAnswers: readonly ChatCutAnswer[] | undefined,
  answer: string,
): CutAnswerNoticeText | undefined {
  const translate = useOptionalWidgetTranslate();
  const reason = useMemo(() => chatCutAnswerReason(cutAnswers, answer), [cutAnswers, answer]);
  if (reason === undefined) return undefined;
  const title = translate("chat.answerCut.length.title");
  const body = translate("chat.answerCut.length.body");
  return { title, body, note: `${translate("chat.claimNotice.label")}: ${title}. ${body}` };
}

/** The notes under one answer as the text that travels with a copy of it. */
export function joinAnswerNotes(...notes: readonly (string | undefined)[]): string | undefined {
  const stated = notes.filter((note): note is string => note !== undefined);
  return stated.length === 0 ? undefined : stated.join("\n\n");
}

/**
 * The calm notice under an unfinished answer (design-system/messages.html#mapping, "ended without a
 * clear end"): the text stays, and the next step is to ask the model to go on.
 */
export function CutAnswerNotice({
  text,
  canContinue,
}: {
  readonly text: CutAnswerNoticeText | undefined;
  /** Only the latest answer of a resting conversation can be continued. */
  readonly canContinue: boolean;
}): ReactNode {
  const translate = useOptionalWidgetTranslate();
  const onContinue = useContext(ContinueAnswerContext);
  if (text === undefined) return null;
  return (
    <InlineMessage
      tone="info"
      compact
      data-cut-answer
      icon={<InfoIcon size={18} />}
      title={text.title}
      body={text.body}
      actions={
        !canContinue || onContinue === undefined ? undefined : (
          <Button
            size="sm"
            onClick={() => {
              onContinue(translate("chat.answerCut.continuePrompt"));
            }}
          >
            {translate("chat.answerCut.continue")}
          </Button>
        )
      }
    />
  );
}
