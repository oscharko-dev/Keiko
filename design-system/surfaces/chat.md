# Chat, streaming and history

Streaming and tool examples lack a unified draft, history selection, interrupted answer and handoff lifecycle.

[Usage, cautions and accessibility](../guide.html#chat) · [Shared states](../controls.html#matrix) · [Tokens](../tokens.html) · [Source index](../inventory/chat.txt)

- Transcript and processing pipeline
- Choice and workflow handoff
- History and bulk selection

## Regenerating a question with pictures

Show a quiet, visible description of the original pictures beside Regenerate when a question
carried images. Bind the same description to the action for screen readers. A new answer
needs the originals. If they have expired, the person can attach them to a new question.

## Waiting and retrying

Use the composer's polite status while Chat connects. After a cancelled question, offer
“Retry in composer” beside its text when the draft is empty. Restore just the question for
review. The person chooses the files and sends it. Keep an existing draft and its attachments safe.

- [RetryCancelledQuestion](../../packages/keiko-ui/src/app/components/desktop/ChatWindow.tsx)

## Follow-up searches

The processing pipeline numbers document searches within each turn, including the accessible
step label. Keep each search separate when adjacent steps finish. Use the existing information
icon for a search that found no new evidence or reached its allowance. Show the same reason in
the tool card. A failed connection still has a failure state and retry guidance. Keep the query
and provider instructions out of the step label and its live announcement.

## Migration package 2

- [AskHumanCard.module.css](../../packages/keiko-ui/src/app/components/desktop/ask-human/AskHumanCard.module.css)
- [AskHumanCard.tsx](../../packages/keiko-ui/src/app/components/desktop/ask-human/AskHumanCard.tsx)
- [AskHumanWindow.tsx](../../packages/keiko-ui/src/app/components/desktop/ask-human/AskHumanWindow.tsx)
- [SavedCard.tsx](../../packages/keiko-ui/src/app/components/desktop/ask-human/SavedCard.tsx)
- [ChatProcessingPipeline.module.css](../../packages/keiko-ui/src/app/components/desktop/ChatProcessingPipeline.module.css)
- [ChatProcessingPipeline.tsx](../../packages/keiko-ui/src/app/components/desktop/ChatProcessingPipeline.tsx)
- [ChatWindow.module.css](../../packages/keiko-ui/src/app/components/desktop/ChatWindow.module.css)
- [ChatWindow.tsx](../../packages/keiko-ui/src/app/components/desktop/ChatWindow.tsx)
- [CutAnswerNotice.tsx](../../packages/keiko-ui/src/app/components/desktop/CutAnswerNotice.tsx)
- [EarlierMessages.module.css](../../packages/keiko-ui/src/app/components/desktop/EarlierMessages.module.css)
- [EarlierMessages.tsx](../../packages/keiko-ui/src/app/components/desktop/EarlierMessages.tsx)
- [WorkflowHandoff.tsx](../../packages/keiko-ui/src/app/components/desktop/WorkflowHandoff.tsx)
- [codingTaskHandoff.tsx](../../packages/keiko-ui/src/app/components/desktop/codingTaskHandoff.tsx)
- [ChatSessionContext.tsx](../../packages/keiko-ui/src/app/components/desktop/context/ChatSessionContext.tsx)
- [ChatChoiceNotice.module.css](../../packages/keiko-ui/src/app/components/desktop/widgets/ChatChoiceNotice.module.css)
- [ChatHistoryDeleteConfirm.tsx](../../packages/keiko-ui/src/app/components/desktop/widgets/panels/ChatHistoryDeleteConfirm.tsx)
- [ChatHistoryPanel.tsx](../../packages/keiko-ui/src/app/components/desktop/widgets/panels/ChatHistoryPanel.tsx)
- [ChatHistorySelection.module.css](../../packages/keiko-ui/src/app/components/desktop/widgets/panels/ChatHistorySelection.module.css)
- [ChatHistorySelectionToolbar.tsx](../../packages/keiko-ui/src/app/components/desktop/widgets/panels/ChatHistorySelectionToolbar.tsx)
- [useFollowNewest.ts](../../packages/keiko-ui/src/lib/useFollowNewest.ts)
