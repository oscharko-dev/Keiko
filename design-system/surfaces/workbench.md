# Coding Workbench and agent runs

The transcript study leaves frame, long-session navigation, disclosures, interrupts and end states underspecified.

[Usage, cautions and accessibility](../guide.html#workbench) · [Shared states](../controls.html#matrix) · [Tokens](../tokens.html) · [Source index](../inventory/workbench.txt)

- Frame and dock. The task menu counts active scheduled continuations. While it is closed, the
  scrollable notice above the transcript gives each distinct reason for waiting once. A failed
  list read takes precedence. Opening the panel puts the explanation beside each continuation.
- When the Git command to list branches fails, show a failure with Retry in setup and in the task.
  Keep the folder selected. A failed read cannot establish a new workspace binding.
- If a custom answer still contains text, closing that Workbench asks whether to discard the
  unsent answers. Cancel returns focus to the first unsent answer and explains beside Send how
  to finish or clear it. Browser navigation uses the draft
  warning. Clearing an answer releases its hold.
- When a verification process survives a restart, the blocked commit explains that the check
  still runs in this checkout. The person can retry the same commit once the check finishes.
- Thinking, agent and tool rows
- Progress, retry and trust
- Review. Selecting a changed line opens a comment field beside the diff. Keiko keeps the words with
  that line in the task's private draft, saved like the composer's text: closing the review or the
  Workbench, a reload, a restart, the task's next run or another task does not cost them. A draft
  that cannot be saved is said in the review and, once it is closed, above the transcript. When
  another run may have changed the marked lines, a calm note asks the person to check them; Lines
  checked dismisses it. Closing the Workbench waits for the save, and leaving the page before it
  asks first. Add to draft inserts all the marked lines and comments once. Cancel restores the
  previous comment or removes a new selection. Remove this line drops just that selection. If the
  combined draft is too long, the reviewer can shorten the comments or select fewer lines. The
  person checks the composer and chooses Send there.
- Completion and handover. After a cancelled edit or a blocked run, explain that cleanup
  removes only newly created folders that are still empty and identifiable. Anyone who saved a
  file there during the edit keeps that file. Ask the person to review the workspace before retrying.

## Migration package 3

- [LiveCodingSessionWarning.tsx](../../packages/keiko-ui/src/app/components/desktop/LiveCodingSessionWarning.tsx)
- [AgentConflictBanner.tsx](../../packages/keiko-ui/src/app/components/desktop/widgets/cards/AgentConflictBanner.tsx)
- [AgentGateCard.tsx](../../packages/keiko-ui/src/app/components/desktop/widgets/cards/AgentGateCard.tsx)
- [AgentRunWidget.tsx](../../packages/keiko-ui/src/app/components/desktop/widgets/cards/AgentRunWidget.tsx)
- [CodingRunContextNotice.tsx](../../packages/keiko-ui/src/app/components/desktop/widgets/coding-workbench/CodingRunContextNotice.tsx)
- [CodingRunAgentModelsNotice.tsx](../../packages/keiko-ui/src/app/components/desktop/widgets/coding-workbench/CodingRunAgentModelsNotice.tsx)
- [CodingRunAgentNotice.tsx](../../packages/keiko-ui/src/app/components/desktop/widgets/coding-workbench/CodingRunAgentNotice.tsx)
- [CodingRunProjectAgentsNotice.tsx](../../packages/keiko-ui/src/app/components/desktop/widgets/coding-workbench/CodingRunProjectAgentsNotice.tsx)
- [CodingWorkbenchAgentToggle.module.css](../../packages/keiko-ui/src/app/components/desktop/widgets/coding-workbench/CodingWorkbenchAgentToggle.module.css)
- [CodingWorkbenchAgentToggle.tsx](../../packages/keiko-ui/src/app/components/desktop/widgets/coding-workbench/CodingWorkbenchAgentToggle.tsx)
- [CodingWorkbenchComposerMenu.tsx](../../packages/keiko-ui/src/app/components/desktop/widgets/coding-workbench/CodingWorkbenchComposerMenu.tsx)
- [CodingWorkbenchDisclosureChevron.tsx](../../packages/keiko-ui/src/app/components/desktop/widgets/coding-workbench/CodingWorkbenchDisclosureChevron.tsx)
- [CodingWorkbenchFrameActions.tsx](../../packages/keiko-ui/src/app/components/desktop/widgets/coding-workbench/CodingWorkbenchFrameActions.tsx)
- [CodingWorkbenchNotice.module.css](../../packages/keiko-ui/src/app/components/desktop/widgets/coding-workbench/CodingWorkbenchNotice.module.css)
- [CodingWorkbenchProtectionNotice.tsx](../../packages/keiko-ui/src/app/components/desktop/widgets/coding-workbench/CodingWorkbenchProtectionNotice.tsx)
- [CodingWorkbenchRunNote.module.css](../../packages/keiko-ui/src/app/components/desktop/widgets/coding-workbench/CodingWorkbenchRunNote.module.css)
- [CodingWorkbenchRunNote.tsx](../../packages/keiko-ui/src/app/components/desktop/widgets/coding-workbench/CodingWorkbenchRunNote.tsx)
- [CodingWorkbenchRunReport.tsx](../../packages/keiko-ui/src/app/components/desktop/widgets/coding-workbench/CodingWorkbenchRunReport.tsx)
- [codingWorkbenchHeadNotices.tsx](../../packages/keiko-ui/src/app/components/desktop/widgets/coding-workbench/codingWorkbenchHeadNotices.tsx)
- [CodingWorkbenchReadPanel.tsx](../../packages/keiko-ui/src/app/components/desktop/widgets/coding-workbench/CodingWorkbenchReadPanel.tsx)
- [CodingWorkbenchTranscriptFind.module.css](../../packages/keiko-ui/src/app/components/desktop/widgets/coding-workbench/CodingWorkbenchTranscriptFind.module.css)
- [CodingWorkbenchTranscriptFind.tsx](../../packages/keiko-ui/src/app/components/desktop/widgets/coding-workbench/CodingWorkbenchTranscriptFind.tsx)
- [CodingWorkbenchTurnSummary.tsx](../../packages/keiko-ui/src/app/components/desktop/widgets/coding-workbench/CodingWorkbenchTurnSummary.tsx)
- [CodingWorkbenchTurnFiles.tsx](../../packages/keiko-ui/src/app/components/desktop/widgets/coding-workbench/CodingWorkbenchTurnFiles.tsx)
- [CodingWorkbenchTurnGit.tsx](../../packages/keiko-ui/src/app/components/desktop/widgets/coding-workbench/CodingWorkbenchTurnGit.tsx)
- [CodingWorkbenchTurnLines.tsx](../../packages/keiko-ui/src/app/components/desktop/widgets/coding-workbench/CodingWorkbenchTurnLines.tsx)
- [CodingWorkbenchTurnSummary.module.css](../../packages/keiko-ui/src/app/components/desktop/widgets/coding-workbench/CodingWorkbenchTurnSummary.module.css)
- [useWorkbenchStopShortcut.tsx](../../packages/keiko-ui/src/app/components/desktop/widgets/coding-workbench/useWorkbenchStopShortcut.tsx)
- [CodingWorkbenchJiraRead.module.css](../../packages/keiko-ui/src/app/components/desktop/widgets/coding-workbench/CodingWorkbenchJiraRead.module.css)
- [CodingWorkbenchJourneyOutcome.module.css](../../packages/keiko-ui/src/app/components/desktop/widgets/coding-workbench/CodingWorkbenchJourneyOutcome.module.css)
- [CodingWorkbenchJourneyOutcome.tsx](../../packages/keiko-ui/src/app/components/desktop/widgets/coding-workbench/CodingWorkbenchJourneyOutcome.tsx)
- [CodingWorkbenchDraftLine.tsx](../../packages/keiko-ui/src/app/components/desktop/widgets/coding-workbench/CodingWorkbenchDraftLine.tsx)
- [CodingWorkbenchJumpToLatest.tsx](../../packages/keiko-ui/src/app/components/desktop/widgets/coding-workbench/CodingWorkbenchJumpToLatest.tsx)
- [CodingWorkbenchNativeActionReview.tsx](../../packages/keiko-ui/src/app/components/desktop/widgets/coding-workbench/CodingWorkbenchNativeActionReview.tsx)
- [CodingWorkbenchPanelTitle.tsx](../../packages/keiko-ui/src/app/components/desktop/widgets/coding-workbench/CodingWorkbenchPanelTitle.tsx)
- [CodingWorkbenchProgress.module.css](../../packages/keiko-ui/src/app/components/desktop/widgets/coding-workbench/CodingWorkbenchProgress.module.css)
- [CodingWorkbenchProgress.tsx](../../packages/keiko-ui/src/app/components/desktop/widgets/coding-workbench/CodingWorkbenchProgress.tsx)
- [CodingWorkbenchRichContent.module.css](../../packages/keiko-ui/src/app/components/desktop/widgets/coding-workbench/CodingWorkbenchRichContent.module.css)
- [CodingWorkbenchRichContent.tsx](../../packages/keiko-ui/src/app/components/desktop/widgets/coding-workbench/CodingWorkbenchRichContent.tsx)
- [CodingWorkbenchRunStatus.module.css](../../packages/keiko-ui/src/app/components/desktop/widgets/coding-workbench/CodingWorkbenchRunStatus.module.css)
- [CodingWorkbenchRunStatus.tsx](../../packages/keiko-ui/src/app/components/desktop/widgets/coding-workbench/CodingWorkbenchRunStatus.tsx)
- [CodingWorkbenchSections.tsx](../../packages/keiko-ui/src/app/components/desktop/widgets/coding-workbench/CodingWorkbenchSections.tsx)
- [CodingWorkbenchSlotScope.tsx](../../packages/keiko-ui/src/app/components/desktop/widgets/coding-workbench/CodingWorkbenchSlotScope.tsx)
- [CodingWorkbenchTimeline.tsx](../../packages/keiko-ui/src/app/components/desktop/widgets/coding-workbench/CodingWorkbenchTimeline.tsx)
- [CodingWorkbenchToolCheck.tsx](../../packages/keiko-ui/src/app/components/desktop/widgets/coding-workbench/CodingWorkbenchToolCheck.tsx)
- [CodingWorkbenchToolDetail.tsx](../../packages/keiko-ui/src/app/components/desktop/widgets/coding-workbench/CodingWorkbenchToolDetail.tsx)
- [CodingWorkbenchVerificationPreview.tsx](../../packages/keiko-ui/src/app/components/desktop/widgets/coding-workbench/CodingWorkbenchVerificationPreview.tsx)
- [CodingWorkbenchWindow.module.css](../../packages/keiko-ui/src/app/components/desktop/widgets/coding-workbench/CodingWorkbenchWindow.module.css)
- [CodingWorkbenchWindow.tsx](../../packages/keiko-ui/src/app/components/desktop/widgets/coding-workbench/CodingWorkbenchWindow.tsx)
- [CodingWorkbenchWindowHost.tsx](../../packages/keiko-ui/src/app/components/desktop/widgets/coding-workbench/CodingWorkbenchWindowHost.tsx)
- [_JourneyDetails.tsx](../../packages/keiko-ui/src/app/components/desktop/widgets/coding-workbench/_JourneyDetails.tsx)
- [codingWorkbenchMath.ts](../../packages/keiko-ui/src/app/components/desktop/widgets/coding-workbench/codingWorkbenchMath.ts)
- [codingWorkbenchPairingHold.tsx](../../packages/keiko-ui/src/app/components/desktop/widgets/coding-workbench/codingWorkbenchPairingHold.tsx)
- [workbench-slot.tsx](../../packages/keiko-ui/src/lib/workbench-slot.tsx)
- [codingWorkbenchDiagram.ts](../../packages/keiko-ui/src/app/components/desktop/widgets/coding-workbench/codingWorkbenchDiagram.ts)
