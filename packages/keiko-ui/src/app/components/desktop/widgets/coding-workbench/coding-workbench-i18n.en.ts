import { EN_AUTONOMY_MODE_LABELS } from "@/lib/autonomy-mode-labels";

const FOLDER_CLEANUP =
  "Keiko removes only empty folders it created for this edit and can still identify. Keep any files added in the meantime.";

const EDITS_BLOCKED = `Keiko stopped this run because it could not safely apply an edit. If a rollback was incomplete, review the workspace before trying again. Edits may be refused several times in a row when no Coding Workbench is connected for this workspace, access was lost or a policy protects the path. Fix the cause before you start the task again. ${FOLDER_CLEANUP}`;

export const EN_CODING_WORKBENCH_MESSAGES = {
  ...EN_AUTONOMY_MODE_LABELS,
  "codingWorkbench.progress.review": "Review now",
  "codingWorkbench.progress.refresh": "Refresh status",
  "codingWorkbench.progress.answer": "Answer question",
  "codingWorkbench.attach.preparing":
    "Your files are still being prepared. Send again in a moment.",
  "codingWorkbench.attach.rejected.empty": "Empty file. Add a file with content to attach.",
  "codingWorkbench.attach.rejected.unsupported":
    "No text could be read from this file. Attach it in another format, or reference a workspace file with @.",
  "codingWorkbench.attach.rejected.model":
    "The selected model cannot see images. Choose a model that takes images, or describe the picture in your prompt.",
  "codingWorkbench.attach.rejected.model-changed":
    "The selected model does not accept a file you added. Remove that file, or choose a model that takes it, then send again.",
  "codingWorkbench.attach.rejected.dimensions":
    "This picture has more than 8192 × 8192 pixels. Attach a smaller picture.",
  "codingWorkbench.attach.rejected.too-large":
    "This file is too large to attach and could not be made smaller. Attach a smaller file.",
  "codingWorkbench.attach.rejected.text-budget":
    "The text of these files adds up to more than 192 KiB for one prompt. Remove a file, or send it with the next prompt.",
  "codingWorkbench.attach.rejected.no-text":
    "This file holds no readable text (a scan or a picture, for example). Attach the picture as an image to a model that takes images.",
  "codingWorkbench.attach.rejected.protected":
    "This file is protected (password or certificate) or stored in an old Office format. Save it without protection or in a current format and attach it again.",
  "codingWorkbench.attach.rejected.run-budget":
    "These files add up to more than 1 MiB for this task. Remove a file or attach a smaller one.",
  "codingWorkbench.attach.rejected.too-many":
    "A prompt carries at most 16 files. Remove a file to add another.",
  "codingWorkbench.attach.rejected.damaged":
    "This file is damaged, so no text could be read from it. Repair or export it again, then attach it.",
  "codingWorkbench.attach.rejected.off": "This input takes no files at the moment.",
  "codingWorkbench.attach.rejected.unreadable": "The file could not be read. Add it again.",
  "codingWorkbench.schedules.title": "Scheduled continuations",
  "codingWorkbench.schedules.loading": "Reading scheduled continuations…",
  "codingWorkbench.schedules.empty": "No continuations are scheduled for this task.",
  "codingWorkbench.schedules.retry": "Retry",
  "codingWorkbench.schedules.menuCount": "Scheduled continuations · {count}",
  "codingWorkbench.schedules.planned.one": "1 scheduled continuation",
  "codingWorkbench.schedules.planned": "{count} scheduled continuations",
  "codingWorkbench.schedules.close": "Close scheduled continuations",
  "codingWorkbench.schedules.unnamed": "Scheduled continuation",
  "codingWorkbench.schedules.next": "{label} · next {time}",
  "codingWorkbench.schedules.dueNow": "{label} · due now",
  "codingWorkbench.schedules.paused": "{label} · paused",
  "codingWorkbench.schedules.done": "{label} · done",
  "codingWorkbench.schedules.removed": "{label} · removed by the runtime update",
  "codingWorkbench.schedules.hold.run-active": "Waiting until a start is possible.",
  "codingWorkbench.schedules.hold.workspace-inactive": "Waiting for this task’s workspace.",
  "codingWorkbench.schedules.hold.retrying": "Keiko will try again shortly.",
  "codingWorkbench.schedules.hold.new-message": "Waiting for your next message in this task.",
  "codingWorkbench.schedules.hold.unprotected-choice":
    "Waiting for the sandbox. Start a run to decide whether to continue without it.",
  "codingWorkbench.schedules.wait.run-active": "{label} · due, waits until it can start",
  "codingWorkbench.schedules.wait.workspace-inactive":
    "{label} · due, waits for this task's workspace",
  "codingWorkbench.schedules.wait.retrying": "{label} · due, tries again shortly",
  "codingWorkbench.schedules.wait.new-message":
    "{label} · due, waits for your next message in this task",
  "codingWorkbench.schedules.wait.unprotected-choice":
    "{label} · due, waits for the sandbox. Start a run, and Keiko asks whether to go on without it.",
  "codingWorkbench.schedules.pause": "Pause",
  "codingWorkbench.schedules.resume": "Resume",
  "codingWorkbench.schedules.delete": "Delete",
  "codingWorkbench.schedules.actionFor": "{action}: {label}",
  "codingWorkbench.schedules.waitsFor.run": "Waits until the current run finishes.",
  "codingWorkbench.schedules.waitsFor.undo":
    "The change was held back while the last request could still be undone. Try again once Undo is no longer offered, for example when the next run starts.",
  "codingWorkbench.schedules.error":
    "The scheduled continuations could not be read or changed. Try again.",
  "codingWorkbench.history.scheduled": "Scheduled continuation",
  "codingWorkbench.history.runNote": "Note about a run",
  "codingWorkbench.history.title": "Coding History",
  "codingWorkbench.history.action": "History",
  "codingWorkbench.history.taskMenu": "Task actions",
  "codingWorkbench.attention": "A Workbench needs your attention",
  "codingWorkbench.find.label": "Find in transcript",
  "codingWorkbench.menuReason.schedules": "Available once a task and its history are loaded.",
  "codingWorkbench.menuReason.inbox": "Only while a task is running and can take new messages.",
  "codingWorkbench.menuReason.technical": "No technical events to show yet.",
  "codingWorkbench.menuReason.find": "Choose a repository first.",
  "codingWorkbench.menuReason.busy": "Available once the current run or action has finished.",
  "codingWorkbench.menuReason.forkOpen": "Your next message already starts a fork.",
  "codingWorkbench.find.close": "Close transcript search",
  "codingWorkbench.find.scope":
    "Search loaded messages. Load earlier messages to search farther back.",
  "codingWorkbench.find.noMatches": "No matching messages.",
  "codingWorkbench.currentRequest": "Current request",
  "codingWorkbench.shortcuts.label": "Keyboard shortcuts",
  "codingWorkbench.shortcuts.close": "Close keyboard shortcuts",
  "codingWorkbench.shortcuts.review": "Review changes",
  "codingWorkbench.shortcuts.send": "Send the message or start the run",
  "codingWorkbench.shortcuts.queue": "Queue the message while a run is working",
  "codingWorkbench.shortcuts.answer": "Answer a single-choice question, outside text fields",
  "codingWorkbench.shortcuts.decide": "Allow or deny, while the approval has focus",
  "codingWorkbench.shortcuts.line": "Insert a line break",
  "codingWorkbench.shortcuts.confirmStop": "File changes may be in progress. Stop this run?",
  "codingWorkbench.shortcuts.cancelStop": "Keep running",
  "codingWorkbench.history.actionLabel": "Coding History",
  "codingWorkbench.turnSummary.title": "Result",
  "codingWorkbench.turnSummary.files.one": "1 file changed",
  "codingWorkbench.turnSummary.files": "{count} files changed",
  "codingWorkbench.turnSummary.open.one": "1 open change",
  "codingWorkbench.turnSummary.open": "{count} open changes",
  "codingWorkbench.turnSummary.undone": "Undone",
  "codingWorkbench.turnSummary.stoppedAfter": "Stopped after {duration}",
  "codingWorkbench.turnSummary.lines.added": "Lines added: {count}",
  "codingWorkbench.turnSummary.lines.removed": "Lines removed: {count}",
  "codingWorkbench.turnSummary.files.more": "Show {count} more",
  "codingWorkbench.turnSummary.files.fewer": "Show fewer",
  "codingWorkbench.turnSummary.files.unlisted":
    "Not listed here: {count}. The review shows every open change.",
  "codingWorkbench.turnSummary.review": "Review changes",
  "codingWorkbench.turnSummary.prepareCommit": "Prepare commit",
  "codingWorkbench.turnSummary.prepareCommitPrompt":
    "Prepare a commit proposal for these changes. Stop for my review before committing.",
  "codingWorkbench.turnSummary.savedTask": "Saved task draft",
  "codingWorkbench.turnSummary.request": "Summary request",
  "codingWorkbench.turnSummary.temporaryDraft":
    "This request belongs to this repository and branch. Clear it to return to your saved draft.",
  "codingWorkbench.turnSummary.earlierDraftPending":
    "An earlier summary draft still needs to be saved.",
  "codingWorkbench.turnSummary.earlierDraftReview": "Review earlier summary draft",
  "codingWorkbench.turnSummary.earlierDraftText": "Earlier summary draft",
  "codingWorkbench.turnSummary.draftBlocked": "Send or clear the text in the message field first.",
  "codingWorkbench.turnSummary.draftTitle": "Puts the request into the message field",
  "codingWorkbench.turnSummary.help": "What to do",
  "codingWorkbench.turnSummary.retry": "Try again",
  "codingWorkbench.turnSummary.fix": "Let Keiko fix it",
  "codingWorkbench.turnSummary.openGit": "Open Git",
  "codingWorkbench.turnSummary.retryPrompt.run":
    "The last run ended before it was done. Continue my last request from the current state of the files.",
  "codingWorkbench.turnSummary.retryPrompt.commit": "The commit did not happen. Try it again.",
  "codingWorkbench.turnSummary.retryPrompt.push": "The push did not happen. Try it again.",
  "codingWorkbench.turnSummary.retryPrompt.pullRequest":
    "The pull request was not opened. Try it again.",
  "codingWorkbench.turnSummary.fixPrompt":
    "A check failed. Find the cause, fix it and run the check again.",
  "codingWorkbench.turnSummary.git.commitOnBranch": "Commit {sha} on {branch}",
  "codingWorkbench.turnSummary.git.commit": "Commit {sha}",
  "codingWorkbench.turnSummary.git.noCommit": "No commit from this turn",
  "codingWorkbench.turnSummary.git.uncommitted.one": "1 file not committed",
  "codingWorkbench.turnSummary.git.uncommitted": "{count} files not committed",
  "codingWorkbench.turnSummary.git.uncommittedBefore": "{count} of them from before",
  "codingWorkbench.turnSummary.git.uncounted": "uncommitted files could not be counted",
  "codingWorkbench.turnSummary.git.unreadable":
    "Keiko could not check the commit state. Open Git to check the current branch.",
  "codingWorkbench.turnSummary.check": "Check",
  "codingWorkbench.turnSummary.checkPassed": "{verifier} passed",
  "codingWorkbench.turnSummary.checkFailed": "{verifier} failed",
  "codingWorkbench.turnSummary.checkScriptChanged":
    "At check completion, a script definition differed from the start of the run.",
  "codingWorkbench.turnSummary.checkPartial": "{verifier} ran only in part",
  "codingWorkbench.turnSummary.checkNotRun": "{verifier} did not run",
  "codingWorkbench.turnSummary.checkNotRun.plural": "{verifier} did not run",
  "codingWorkbench.turnSummary.checksNotRun": "These checks did not run: {verifiers}",
  "codingWorkbench.turnSummary.noCheck": "No automatic check",
  "codingWorkbench.turnSummary.checkWhy.waiting-for-trust":
    "You have not allowed this project's build files yet.",
  "codingWorkbench.turnSummary.checkWhy.no-runnable-steps": "Keiko found none for this change.",
  "codingWorkbench.turnSummary.checkWhy.not-run": "A step was skipped, denied or stopped.",
  "codingWorkbench.turnSummary.checkWhy.isolation-unavailable":
    "Keiko could not start the check on this computer.",
  "codingWorkbench.turnSummary.checkWhy.runner-unavailable":
    "Keiko could not start the check runner.",
  "codingWorkbench.turnSummary.checkWhy.runner-refused": "Keiko refused the check before it ran.",
  "codingWorkbench.turnSummary.checkWhy.scripts-refused":
    "Windows did not run a script file this check needs.",
  "codingWorkbench.turnSummary.checkWhy.dependencies-unavailable":
    "The project's dependencies could not be installed.",
  "codingWorkbench.turnSummary.checkWhy.check-not-started": "The check could not be carried out.",
  "codingWorkbench.turnSummary.checkWhy.no-check-run": "Keiko ran no check after the last change.",
  "codingWorkbench.turnSummary.checkWhy.budget-exhausted":
    "The run used up its budget before the check.",
  "codingWorkbench.turnSummary.checkHelp.waiting-for-trust":
    "Check again. Keiko asks once more when the check starts; allow the build files there.",
  "codingWorkbench.turnSummary.checkHelp.isolation-unavailable":
    "Ask your IT to allow Keiko's helper program. Then check again.",
  "codingWorkbench.turnSummary.checkHelp.scripts-refused":
    "Usually a rule of your organization prevents that. Run the check where script files are allowed, for example in your build pipeline.",
  "codingWorkbench.turnSummary.checkHelp.dependencies-unavailable":
    "Check the package source in Settings. On macOS outside Docker or Podman, Keiko keeps your existing node_modules, even from another platform. Without them, it skips Yarn or pnpm projects and projects that need install scripts or binding.gyp.",
  "codingWorkbench.turnSummary.missed.commit": "Not committed",
  "codingWorkbench.turnSummary.missed.push": "Not pushed",
  "codingWorkbench.turnSummary.missed.pullRequest": "Pull request not opened",
  "codingWorkbench.turnSummary.unconfirmed.commit": "Commit not confirmed",
  "codingWorkbench.turnSummary.unconfirmed.push": "Push not confirmed",
  "codingWorkbench.turnSummary.unconfirmed.pullRequest": "Pull request not confirmed",
  "codingWorkbench.turnSummary.missedWhy.approval-lapsed": "The approval no longer applied.",
  "codingWorkbench.turnSummary.missedWhy.changed":
    "The files or the branch changed in the meantime.",
  "codingWorkbench.turnSummary.missedWhy.check-failed": "A check failed.",
  "codingWorkbench.turnSummary.missedWhy.conflicts": "Files still hold merge conflicts.",
  "codingWorkbench.turnSummary.missedWhy.failed": "Git reported an error.",
  "codingWorkbench.turnSummary.missedWhy.verification-unconfirmed":
    "Keiko could not confirm that all processes of an earlier check have ended. The commit waits until it can. Try it again. If that does not help, restart the computer.",
  "codingWorkbench.turnSummary.missedWhy.verification-unreadable":
    "An earlier check was interrupted, and this computer does not tell Keiko whether it has ended, because the list of running programs is not available. Try the commit again. If that does not help, choose Restart on the computer, not Shut down.",
  "codingWorkbench.turnSummary.missedWhy.verification-running":
    "An earlier check is still running in this folder. Wait for it to finish, then try the commit again.",
  "codingWorkbench.turnSummary.missedWhy.git-busy":
    "Another run or Git step was using this folder.",
  "codingWorkbench.turnSummary.missedWhy.git-refused":
    "Git or a rule of this project did not allow it.",
  "codingWorkbench.turnSummary.missedWhy.verified-commit-required":
    "Keiko has no verified commit for this run. To publish your own commit, open Git.",
  "codingWorkbench.turnSummary.missedWhy.remote-required":
    "This repository has no origin remote. Check the remotes in Git.",
  "codingWorkbench.turnSummary.missedWhy.github-origin-required":
    "The origin remote must point to a repository on GitHub or a connected GitHub server.",
  "codingWorkbench.turnSummary.missedWhy.github-connection-required":
    "Keiko needs a GitHub connection for this repository.",
  "codingWorkbench.turnSummary.missedWhy.github-access":
    "Keiko has no access to GitHub for this project.",
  "codingWorkbench.turnSummary.missedWhy.message-rules":
    "The commit message does not follow the rules of this project.",
  "codingWorkbench.turnSummary.missedWhy.not-allowed": "This run was not allowed to do it.",
  "codingWorkbench.turnSummary.missedWhy.not-approved": "It was not approved.",
  "codingWorkbench.turnSummary.missedWhy.not-reviewable":
    "The change could not be shown in full for approval.",
  "codingWorkbench.turnSummary.missedWhy.prepared": "Keiko prepared it but did not carry it out.",
  "codingWorkbench.turnSummary.missedWhy.protected-branch":
    "Keiko does not commit to a protected branch.",
  "codingWorkbench.turnSummary.missedWhy.signing": "Git could not sign the commit.",
  "codingWorkbench.turnSummary.missedWhy.unchecked": "No passed check covers the change yet.",
  "codingWorkbench.turnSummary.missedWhy.unconfirmed": "There is no confirmation that it happened.",
  "codingWorkbench.turnSummary.missedWhy.unknown": "Keiko could not carry it out.",
  "codingWorkbench.turnSummary.missedWhy.unsaved": "The editor holds unsaved changes.",
  "codingWorkbench.turnSummary.missedHelp.git-refused": "Look at the branch in the Git window.",
  "codingWorkbench.turnSummary.missedHelp.not-allowed": "Do it yourself in the Git window.",
  "codingWorkbench.turnSummary.missedHelp.not-reviewable":
    "Review and commit it in the Git window.",
  "codingWorkbench.turnSummary.missedHelp.unsaved": "Save the files in the editor. Then try again.",
  "codingWorkbench.turnSummary.missedHelp.protected-branch":
    "Use a branch of its own for the task.",
  "codingWorkbench.turnSummary.missedHelp.signing":
    "Check the signing setup of Git. Then try again.",
  "codingWorkbench.turnSummary.missedHelp.github-origin-required":
    "Check origin in Git. A local push can succeed even when the remote has no pull request service.",
  "codingWorkbench.turnSummary.missedHelp.github-connection-required":
    "Check the GitHub connection in Knowledge Pods. It must include this repository.",
  "codingWorkbench.turnSummary.missedHelp.github-access":
    "Check the GitHub connection in Knowledge Pods and in Settings. Then try again.",
  "codingWorkbench.turnSummary.missedHelp.unconfirmed":
    "Look in the Git window before you try again.",
  "codingWorkbench.turnSummary.runFailed": "Run failed",
  "codingWorkbench.turnSummary.failureWhy.provider-failed":
    "The model service did not complete the answer.",
  "codingWorkbench.turnSummary.failureWhy.stream-incomplete":
    "The connection to the model broke during the answer.",
  "codingWorkbench.turnSummary.failureWhy.turn-rejected": "The model did not accept the request.",
  "codingWorkbench.turnSummary.failureWhy.context-overflow":
    "The conversation was too long for the model.",
  "codingWorkbench.turnSummary.failureWhy.output-exhausted":
    "The model used up its answer length before it was done.",
  "codingWorkbench.turnSummary.failureWhy.empty-answer": "The model sent an empty answer.",
  "codingWorkbench.turnSummary.failureWhy.invalid-tool-call":
    "The model sent a step Keiko cannot carry out.",
  "codingWorkbench.turnSummary.failureWhy.provider-unavailable": "The model could not be reached.",
  "codingWorkbench.turnSummary.failureWhy.time-limit": "The run reached its time limit.",
  "codingWorkbench.turnSummary.failureWhy.budget-used":
    "The run used up its budget of tool calls or changes.",
  "codingWorkbench.turnSummary.failureWhy.edits-refused":
    "The model's changes did not fit the files.",
  "codingWorkbench.verification.incomplete": "Done, not fully checked",
  "codingWorkbench.verification.recheckPrompt":
    "Run this check again for these changes: {verifier}.",
  "codingWorkbench.verification.recheckAllPrompt": "Run the project's check for these changes.",
  "codingWorkbench.verification.recheck": "Check again",
  "codingWorkbench.verification.checkNow": "Check now",
  "codingWorkbench.verification.continue": "Continue",
  "codingWorkbench.activity.technicalDetails": "Technical details",
  "codingWorkbench.activity.expandAnswer": "Show all ({count} lines)",
  "codingWorkbench.activity.foldAnswer": "Show fewer lines",
  "codingWorkbench.history.new": "New task",
  "codingWorkbench.history.newWaiting": "Opening a new task when the checks finish…",
  "codingWorkbench.newWorkbench": "Open another Workbench",
  "codingWorkbench.slotUnavailable.title": "Coding Workbench {number} is not available",
  "codingWorkbench.slotUnavailable.body":
    "Keiko currently allows fewer Coding Workbenches at once than this layout holds. Close this window and continue in another Workbench.",
  "codingWorkbench.history.retry": "Try again",
  "codingWorkbench.history.draftHeld":
    "Open the original task from History to continue its saved draft, or choose New task.",
  "codingWorkbench.history.noBranch": "Folder",
  "codingWorkbench.history.search": "Search coding tasks",
  "codingWorkbench.history.filter": "Task status",
  "codingWorkbench.history.active": "Active",
  "codingWorkbench.history.completed": "Completed",
  "codingWorkbench.history.error":
    "The coding task could not be loaded or updated. Retry from Coding History.",
  "codingWorkbench.history.preview":
    "This workspace could not open. The conversation is read-only. Try again to continue the task.",
  "codingWorkbench.history.back": "Back to Workbench",
  "codingWorkbench.history.previewEmpty": "This task has no saved messages.",
  "codingWorkbench.history.previewTools": "Open the task’s workspace to see tool details.",
  "codingWorkbench.history.loading": "Loading task…",
  "codingWorkbench.history.listError": "The task list could not be loaded. Try Refresh.",
  "codingWorkbench.history.renameError": "The task could not be renamed. Try again.",
  "codingWorkbench.history.listLoading": "Loading tasks…",
  "codingWorkbench.history.refresh": "Refresh",
  "codingWorkbench.history.empty": "No saved tasks yet. Start a new task or import one.",
  "codingWorkbench.history.emptyView": "No tasks in this view. Switch tabs to see other tasks.",
  "codingWorkbench.history.noMatches": "No tasks match your search in this view.",
  "codingWorkbench.history.clearSearch": "Clear search",
  "codingWorkbench.history.taskTitle": "Task title",
  "codingWorkbench.history.save": "Save",
  "codingWorkbench.history.cancel": "Cancel",
  "codingWorkbench.history.rename": "Rename",
  "codingWorkbench.history.exportJson": "Export JSON",
  "codingWorkbench.history.exportMarkdown": "Export Markdown",
  "codingWorkbench.history.exportHint":
    "Saves a redacted copy of this task to your device. Nothing is uploaded.",
  "codingWorkbench.history.exporting": "Preparing export…",
  "codingWorkbench.history.exportError": "The task could not be exported. Try again.",
  "codingWorkbench.history.import": "Import task",
  "codingWorkbench.history.importFile": "Coding task file",
  "codingWorkbench.history.importHint":
    "Imports a task saved with Export JSON, or an OpenCode session transcript, from your device into this workspace. The file stays on this computer.",
  "codingWorkbench.history.importing": "Importing task…",
  "codingWorkbench.history.importPartial":
    "Older messages were left out. The {count} most recent messages were imported.",
  "codingWorkbench.history.importInvalid":
    "This file is not a coding task export or an OpenCode session transcript.",
  "codingWorkbench.history.importUnsupported": "This file was exported by a newer Keiko version.",
  "codingWorkbench.history.importTooLarge": "This file is too large to import.",
  "codingWorkbench.history.importEmpty": "This file holds no conversation to import.",
  "codingWorkbench.history.importNoWorkspace":
    "Open a workspace first. The task is imported into the active workspace.",
  "codingWorkbench.history.importError": "The task could not be imported. Try again.",
  "codingWorkbench.history.completedNotice":
    "This task is completed. Your next message reopens it and continues this conversation.",
  "codingWorkbench.runContext.freshSession.previous-session-not-kept":
    "This run started a fresh session because the previous run's session was not kept.",
  "codingWorkbench.runContext.freshSession.wake-predecessor-fenced":
    "This run started a fresh session because a scheduled continuation may already have started. Keiko keeps the previous session closed and will not replay the scheduled continuation automatically.",
  "codingWorkbench.runContext.freshSession.runtime-changed":
    "This run started a fresh session because the coding runtime or model changed since the previous run.",
  "codingWorkbench.runContext.freshSession.workspace-changed":
    "This run started a fresh session because the workspace changed since the previous run.",
  "codingWorkbench.runContext.freshSession.previous-session-unusable":
    "This run started a fresh session because the previous run's session could not be reopened.",
  "codingWorkbench.runContext.freshSession.memory-changed":
    "This run started a fresh session because a memory the previous session used was forgotten, changed or is not used in this run.",
  "codingWorkbench.runContext.freshSession.model-keeps-no-history":
    "This run started a fresh session because the selected model's reasoning cannot be carried into a continued session.",
  "codingWorkbench.runContext.freshSession.historyAvailable":
    "Your earlier conversation is available in Coding History.",
  "codingWorkbench.runContext.freshSession.historyDispatched":
    "The new session received an excerpt of your earlier conversation.",
  "codingWorkbench.runContext.freshSession.workspaceKept": "Every change in the workspace stays.",
  "codingWorkbench.runContext.freshSessionShort.previous-session-not-kept":
    "New session because the previous one was not kept",
  "codingWorkbench.runContext.freshSessionShort.wake-predecessor-fenced":
    "New session after a possible scheduled start",
  "codingWorkbench.runContext.freshSessionShort.runtime-changed":
    "New session after a runtime or model change",
  "codingWorkbench.runContext.freshSessionShort.workspace-changed":
    "New session after a workspace change",
  "codingWorkbench.runContext.freshSessionShort.previous-session-unusable":
    "New session because the previous one could not reopen",
  "codingWorkbench.runContext.freshSessionShort.memory-changed":
    "New session after a Memory change",
  "codingWorkbench.runContext.freshSessionShort.model-keeps-no-history":
    "New session because the model cannot resume",
  "codingWorkbench.history.importedNotice":
    "“{title}” was imported from a file. Your next message continues it as a new task that keeps this conversation and does not change “{title}”.",
  "codingWorkbench.history.finish": "Complete task",
  "codingWorkbench.history.fork": "Fork task",
  "codingWorkbench.history.showEarlier": "Show earlier messages ({count} hidden)",
  "codingWorkbench.history.loadEarlier": "Load earlier messages",
  "codingWorkbench.history.earlierFailed": "Earlier messages could not be loaded. Try again.",
  "codingWorkbench.history.forkFrom": "Fork from here",
  "codingWorkbench.history.forkNotice":
    "Your next message starts a new task forked from “{title}”. The new task keeps this conversation up to the fork point and does not change “{title}”.",
  "codingWorkbench.history.forkNoticeBefore":
    "Your next message starts a new task forked from “{title}”, just before the message you picked. The new task keeps the conversation up to that point and does not change “{title}”.",
  "codingWorkbench.history.forkNoticeWorkspace":
    "Your next message starts a new task in the workspace “{workspace}”, continued from “{title}”. The new task keeps this conversation and does not change “{title}”.",
  "codingWorkbench.history.continueIn": "Continue in “{workspace}”",
  "codingWorkbench.history.forkCancel": "Cancel fork",
  "codingWorkbench.history.location": "Task workspace location",
  "codingWorkbench.history.transcript": "Previous conversation",
  "codingWorkbench.history.truncated": "Only the most recent saved messages are shown.",
  "codingWorkbench.history.you": "You",
  "codingWorkbench.history.agent": "Coding agent",
  "codingWorkbench.history.keiko": "Keiko",
  "codingWorkbench.journey.title": "Issue handoff",
  "codingWorkbench.journey.state.awaiting-ready-approval": "Ready-for-review approval required",
  "codingWorkbench.journey.state.keiko-technical-ready": "Keiko technical work ready",
  "codingWorkbench.journey.state.ready-for-human-review": "Ready for human review",
  "codingWorkbench.journey.state.awaiting-human-requirements": "Human review requirements remain",
  "codingWorkbench.journey.state.merged-awaiting-issue-closure": "Merged; issue closure pending",
  "codingWorkbench.journey.state.completed": "Issue journey completed",
  "codingWorkbench.journey.state.blocked": "Handoff blocked",
  "codingWorkbench.journey.state.cancelled": "Handoff cancelled",
  "codingWorkbench.journey.state.recovery-required": "Handoff reconciliation required",
  "codingWorkbench.journey.state.stale": "Handoff observation is stale",
  "codingWorkbench.journey.staleHelp":
    "These are dated observations. Refresh the status before relying on current readiness or issue closure.",
  "codingWorkbench.journey.refresh": "Refresh observed status",
  "codingWorkbench.journey.unavailable":
    "The handoff status of this pull request has not been observed yet.",
  "codingWorkbench.journey.proposeReady": "Review ready-for-review request",
  "codingWorkbench.journey.readyHelp":
    "Review the change from draft to ready for review before approving it once.",
  "codingWorkbench.journey.proposeReadyPending":
    "The ready-for-review approval path is not available yet.",
  "codingWorkbench.journey.changedFiles": "{count} changed files",
  "codingWorkbench.journey.changedFiles.one": "1 changed file",
  "codingWorkbench.journey.changedFilesTruncated": "(more files changed than can be listed)",
  "codingWorkbench.journey.busy": "Updating handoff status…",
  "codingWorkbench.journey.actionError.refresh":
    "Status refresh failed ({reason}). The saved observations remain visible.",
  "codingWorkbench.journey.actionError.propose-ready":
    "The ready-for-review request failed ({reason}). Refresh the observed status before trying again.",
  "codingWorkbench.journey.issueLink": "Issue #{number}",
  "codingWorkbench.journey.prLink": "Pull request #{number}",
  "codingWorkbench.journey.ci": "Technical checks",
  "codingWorkbench.journey.checkCounts":
    "{passed} of {total} required checks passed · {failed} advisory failures",
  "codingWorkbench.journey.description": "Keiko PR description",
  "codingWorkbench.journey.description.current": "Description is current",
  "codingWorkbench.journey.description.partial": "Partial description applied",
  "codingWorkbench.journey.description.fallback": "Fallback description applied",
  "codingWorkbench.journey.description.stale": "Description confirmation is stale",
  "codingWorkbench.journey.description.blocked": "Description application blocked",
  "codingWorkbench.journey.description.failed": "Description application failed",
  "codingWorkbench.journey.description.unavailable": "Description status unavailable",
  "codingWorkbench.journey.descriptionApplied": "Description applied to the observed PR",
  "codingWorkbench.journey.descriptionUnconfirmed":
    "Current description application is not confirmed",
  "codingWorkbench.journey.completeness.complete": "Completeness: complete",
  "codingWorkbench.journey.completeness.partial":
    "Completeness: partial. Some change details could not be described.",
  "codingWorkbench.journey.completeness.fallback":
    "Completeness: fallback. The description uses a limited fallback summary.",
  "codingWorkbench.journey.remoteUnknown":
    "Current PR, review and issue facts could not be observed.",
  "codingWorkbench.journey.review.approved": "Human review approved",
  "codingWorkbench.journey.review.changes-requested": "Reviewers requested changes",
  "codingWorkbench.journey.review.review-required": "Human review required",
  "codingWorkbench.journey.review.unknown": "Human review status unknown",
  "codingWorkbench.journey.conversations": "Review conversations",
  "codingWorkbench.journey.conversationCounts":
    "{unresolved} unresolved · {resolved} resolved · {total} total",
  "codingWorkbench.journey.merge": "Observed merge time",
  "codingWorkbench.journey.notMerged": "Merge not observed",
  "codingWorkbench.journey.issueState": "Observed issue state",
  "codingWorkbench.journey.issue.open": "Issue open",
  "codingWorkbench.journey.issue.closed": "Issue closed",
  "codingWorkbench.journey.closedAt": "Observed issue closure time",
  "codingWorkbench.journey.reason.ready-approval-required":
    "The observed revision can be proposed for a one-time ready-for-review approval.",
  "codingWorkbench.journey.reason.technical-ready":
    "Technical work is ready; review and merge requirements remain separate.",
  "codingWorkbench.journey.reason.human-review-ready": "The observed PR is ready for human review.",
  "codingWorkbench.journey.reason.required-reviews-missing":
    "Required human approvals are still missing.",
  "codingWorkbench.journey.reason.changes-requested":
    "Requested review changes remain outstanding.",
  "codingWorkbench.journey.reason.unresolved-conversations":
    "Resolve the remaining review conversations.",
  "codingWorkbench.journey.reason.review-visibility-unknown":
    "Review visibility is incomplete, so review readiness is unknown.",
  "codingWorkbench.journey.reason.issue-closure-pending":
    "The merge was observed, but the bound issue remains open.",
  "codingWorkbench.journey.reason.merge-and-closure-observed":
    "Both the PR merge and the bound issue closure were observed.",
  "codingWorkbench.journey.reason.closed-unmerged": "The PR was closed without an observed merge.",
  "codingWorkbench.journey.reason.issue-closed-without-merge":
    "The issue was closed without an observed PR merge.",
  "codingWorkbench.journey.reason.retargeted":
    "The PR target no longer matches the accepted default branch.",
  "codingWorkbench.journey.reason.head-changed": "The PR head changed since the accepted delivery.",
  "codingWorkbench.journey.reason.readiness-unavailable": "CI readiness has not been confirmed.",
  "codingWorkbench.journey.reason.readiness-stale": "Refresh the dated CI observation.",
  "codingWorkbench.journey.reason.checks-not-ready": "Required technical checks are not ready.",
  "codingWorkbench.journey.reason.description-unavailable":
    "The applied PR description has not been observed.",
  "codingWorkbench.journey.reason.description-stale":
    "The description no longer has a current revision confirmation.",
  "codingWorkbench.journey.reason.description-not-applied":
    "The selected description has not been confirmed in the PR body.",
  "codingWorkbench.journey.reason.provider-unavailable": "Provider facts could not be confirmed.",
  "codingWorkbench.journey.reason.authority-denied":
    "The current authority does not permit this handoff operation.",
  "codingWorkbench.journey.reason.observation-superseded":
    "A newer observation replaced this status read.",
  "codingWorkbench.journey.reason.cancelled": "The handoff operation was cancelled.",
  "codingWorkbench.journey.reason.ready-effect-uncertain":
    "The ready transition could not be confirmed. Refresh to reconcile the actual PR state.",
  "codingWorkbench.ci.title": "CI readiness",
  "codingWorkbench.ci.state.technical-ready": "Technical checks ready",
  "codingWorkbench.ci.state.pending": "CI checks pending",
  "codingWorkbench.ci.state.failed": "CI checks failed",
  "codingWorkbench.ci.state.blocked": "CI observation blocked",
  "codingWorkbench.ci.state.unknown": "CI readiness unknown",
  "codingWorkbench.ci.state.stale": "CI observation is stale",
  "codingWorkbench.ci.state.unobserved": "No CI observation yet",
  "codingWorkbench.ci.help":
    "Technical checks, draft status and human review are separate. This observation does not authorize a merge.",
  "codingWorkbench.ci.staleHelp":
    "Historical observation. A fresh observation in an active run is needed to confirm the current checks.",
  "codingWorkbench.ci.required": "Required checks",
  "codingWorkbench.ci.advisory": "Advisory checks",
  "codingWorkbench.ci.count.total": "Total",
  "codingWorkbench.ci.count.passed": "Passed",
  "codingWorkbench.ci.count.failed": "Failed",
  "codingWorkbench.ci.count.pending": "Pending",
  "codingWorkbench.ci.count.blocked": "Blocked",
  "codingWorkbench.ci.count.unknown": "Unknown",
  "codingWorkbench.ci.head": "Observed commit",
  "codingWorkbench.ci.observedAt": "Observed at",
  "codingWorkbench.ci.expiresAt": "Valid until",
  "codingWorkbench.ci.completeness": "Observation coverage",
  "codingWorkbench.ci.complete": "Complete",
  "codingWorkbench.ci.incomplete": "Incomplete — readiness cannot be confirmed",
  "codingWorkbench.ci.pullRequest": "Pull request",
  "codingWorkbench.ci.draft": "Draft status",
  "codingWorkbench.ci.isDraft": "Draft pull request",
  "codingWorkbench.ci.notDraft": "Not a draft",
  "codingWorkbench.ci.humanReview": "Human review",
  "codingWorkbench.ci.reviewUnknown": "Review visibility is unknown",
  "codingWorkbench.ci.reviewCounts":
    "{approved} approved · {required} required · {changes} changes requested",
  "codingWorkbench.ci.pr.open": "Open",
  "codingWorkbench.ci.pr.closed": "Closed",
  "codingWorkbench.ci.pr.merged": "Merged",
  "codingWorkbench.ci.conflict": "Merge conflicts",
  "codingWorkbench.ci.conflict.clear": "No observed conflict",
  "codingWorkbench.ci.conflict.conflicting": "Conflicts require resolution",
  "codingWorkbench.ci.conflict.unknown": "Conflict state unknown",
  "codingWorkbench.ci.baseCurrency": "Base revision",
  "codingWorkbench.ci.base.current": "Current",
  "codingWorkbench.ci.base.behind": "Behind the base branch",
  "codingWorkbench.ci.base.unknown": "Base currency unknown",
  "codingWorkbench.ci.reason.required-checks-passed": "The observed required checks passed.",
  "codingWorkbench.ci.reason.required-checks-pending": "Required checks have not finished.",
  "codingWorkbench.ci.reason.required-checks-failed": "Required checks reported failures.",
  "codingWorkbench.ci.reason.required-checks-blocked": "Required checks cannot proceed.",
  "codingWorkbench.ci.reason.required-checks-unknown":
    "Required check results are incomplete or unknown.",
  "codingWorkbench.ci.reason.pull-request-closed": "The pull request is no longer open.",
  "codingWorkbench.ci.reason.merge-conflict": "The observed revision has merge conflicts.",
  "codingWorkbench.ci.reason.base-outdated": "The base branch has changed.",
  "codingWorkbench.ci.reason.merge-context-unknown":
    "The current merge context could not be confirmed.",
  "codingWorkbench.ci.reason.repair-budget-exhausted": "The CI repair budget is exhausted.",
  "codingWorkbench.ci.reason.authority-denied":
    "The current authority does not permit this observation.",
  "codingWorkbench.ci.reason.auth-required": "GitHub authentication is required.",
  "codingWorkbench.ci.reason.invalid-binding":
    "The accepted pull request binding could not be confirmed.",
  "codingWorkbench.ci.reason.cancelled": "The observation was cancelled.",
  "codingWorkbench.ci.reason.provider-forbidden":
    "The provider did not allow these checks to be read.",
  "codingWorkbench.ci.reason.provider-not-found":
    "The provider could not expose the requested check context.",
  "codingWorkbench.ci.reason.rate-limited": "The provider has temporarily limited requests.",
  "codingWorkbench.ci.reason.provider-unavailable": "The provider is temporarily unavailable.",
  "codingWorkbench.ci.reason.timeout": "The observation timed out.",
  "codingWorkbench.ci.reason.pagination-exhausted": "The observation reached its page limit.",
  "codingWorkbench.ci.reason.output-truncated": "The observation reached its output limit.",
  "codingWorkbench.ci.reason.malformed-response": "The provider response could not be validated.",
  "codingWorkbench.ci.reason.visibility-unknown":
    "Required check visibility could not be confirmed.",
  "codingWorkbench.ci.reason.requirements-ambiguous":
    "The required checks could not be determined unambiguously.",
  "codingWorkbench.ci.reason.revision-changed":
    "The pull request revision changed during observation.",

  "codingWorkbench.status.checking": "Checking",
  "codingWorkbench.header.eyebrow": "Coding",
  "codingWorkbench.header.summary":
    "Start and supervise one governed coding run. Authority and outcomes remain server-owned.",
  "codingWorkbench.info.open": "Open Coding Workbench information",
  "codingWorkbench.info.details": "Details",
  "codingWorkbench.info.label": "Information",
  "codingWorkbench.info.title": "Coding Workbench information",
  "codingWorkbench.info.issue": "GitHub issue",
  "codingWorkbench.info.failure": "Run failure",
  "codingWorkbench.info.project": "Project",
  "codingWorkbench.info.repositoryStatus": "Repository status",
  "codingWorkbench.info.repository.git": "Git repository",
  "codingWorkbench.info.repository.notGit": "Not a Git repository",
  "codingWorkbench.info.repository.unavailable": "Not reported",
  "codingWorkbench.info.repositoryBranch": "Repository branch",
  "codingWorkbench.info.targetBranch": "Target branch",
  "codingWorkbench.info.taskBranch": "Task branch",
  "codingWorkbench.info.runState": "Run state",
  "codingWorkbench.info.model": "Model",
  "codingWorkbench.info.agent": "Agent",
  "codingWorkbench.info.toolProfile": "Tool profile",
  "codingWorkbench.info.toolProfile.native": "OpenCode native tools",
  "codingWorkbench.info.toolProfile.mappedPlan":
    "Plan reads the project. In Build, Keiko can edit files and request project checks within the selected mode. Checks may run with your account’s file and network access.",
  "codingWorkbench.info.toolProfile.mapped":
    "Keiko can edit files when the selected mode allows it. Available project checks depend on the runner. Plan is unavailable.",
  "codingWorkbench.info.modelReadiness": "Model readiness",
  "codingWorkbench.info.modelReadiness.verified": "Verified",
  "codingWorkbench.info.modelReadiness.partial": "Partly verified",
  "codingWorkbench.info.modelReadiness.failed": "Check failed",
  "codingWorkbench.info.modelReadiness.unverified": "Not verified",
  "codingWorkbench.info.runtime": "Runtime verification",
  "codingWorkbench.info.runtimeVersion": "OpenCode runtime",
  "codingWorkbench.info.runtimeVersion.value": "{version} · {origin}",
  "codingWorkbench.info.runtimeVersion.pinned":
    "{version} · {origin} · this Keiko version expects {pinned}",
  "codingWorkbench.info.runtimeOrigin.portable-release": "Keiko release",
  "codingWorkbench.info.runtimeOrigin.npm-runtime-package": "npm runtime package",
  "codingWorkbench.info.runtimeOrigin.dev-checkout": "development checkout",
  "codingWorkbench.info.latestRelease": "Latest Keiko release",
  "codingWorkbench.info.latestRelease.checking": "Checking…",
  "codingWorkbench.info.latestRelease.current": "{version} is installed and current",
  "codingWorkbench.info.latestRelease.available":
    "{version} is available. Install it from Updates; it brings its own OpenCode runtime.",
  "codingWorkbench.info.latestRelease.unknown":
    "Unknown: the update check could not reach the release source",
  "codingWorkbench.info.contextWindow": "Context window",
  "codingWorkbench.info.context.meter": "Context window {percent}% used",
  "codingWorkbench.info.context.used": "Used input",
  "codingWorkbench.info.context.messages": "Conversation messages",
  "codingWorkbench.info.context.system": "System and developer context",
  "codingWorkbench.info.context.tools": "Tool definitions",
  "codingWorkbench.info.context.adjustment": "Provider accounting adjustment",
  "codingWorkbench.info.context.reserve": "Output reserve",
  "codingWorkbench.info.context.free": "Free input space",
  "codingWorkbench.info.context.current": "Current context input",
  "codingWorkbench.info.context.cumulative": "Cumulative run input",
  "codingWorkbench.info.context.runBudget": "Run input budget",
  "codingWorkbench.info.context.compactions": "Reported compactions",
  "codingWorkbench.info.notReported": "Not reported by runtime",
  "codingWorkbench.info.health.healthy": "healthy",
  "codingWorkbench.info.health.degraded": "degraded",
  "codingWorkbench.info.health.drifted": "changed outside Keiko",
  "codingWorkbench.info.health.locked-out": "locked",
  "codingWorkbench.info.health.missing": "missing",
  "codingWorkbench.info.health.unknown": "not checked",
  "codingWorkbench.info.none": "None",
  "codingWorkbench.mode.eyebrow": "Autonomy",
  "codingWorkbench.mode.unconfirmed": "Awaiting server confirmation",
  "codingWorkbench.mode.governed-assist.short":
    "Reads and searches. Edits and project checks need approval.",
  "codingWorkbench.mode.governed-assist.description":
    "Keiko reads and searches within the task’s authority and asks before file edits and project checks. Commit, push, and pull request each require separate approval. .env and private keys stay protected from Keiko’s direct file access.",
  "codingWorkbench.mode.supervised-coding.short":
    "Routine edits and vetted project checks can run.",
  "codingWorkbench.mode.supervised-coding.description":
    "Keiko can make routine edits and request vetted project checks within the task’s authority. Keiko may ask for approval for other actions. Commit, push, and pull request each require separate approval. .env and private keys stay protected from Keiko’s direct file access.",
  "codingWorkbench.mode.autonomous-delivery.short":
    "Works without asking within the task’s authority.",
  "codingWorkbench.mode.autonomous-delivery.description":
    "Keiko can act without asking within the task’s validated authority, including any network access that authority allows. For an accepted coding task, Keiko can commit, push, and open a draft pull request within that authority. Merge requires separate approval. .env and private keys stay protected from Keiko’s direct file access.",
  "codingWorkbench.task.eyebrow": "Task",
  "codingWorkbench.task.title": "Describe the bounded coding task",
  "codingWorkbench.task.instructions": "Task instructions",
  "codingWorkbench.task.placeholder": "What should Keiko do here?",
  "codingWorkbench.task.placeholder.followUp": "Reply or ask for a change…",
  "codingWorkbench.task.help":
    "Task text is transient intent. Start unlocks only after every readiness check is confirmed.",
  "codingWorkbench.task.starting": "Starting…",
  "codingWorkbench.task.deferred": "Starting when the checks finish",
  "codingWorkbench.task.cancelStart": "Cancel start",
  "codingWorkbench.task.startCancelled.by-person": "Start cancelled",
  "codingWorkbench.task.startCancelled.draft-changed":
    "Start cancelled: the task text changed. Press Start again.",
  "codingWorkbench.task.startCancelled.selection-changed":
    "Start cancelled: the mode or another choice for this run changed. Check it, then press Start again.",
  "codingWorkbench.task.startCancelled.workspace-changed":
    "Start cancelled: the folder, branch, model or effort changed. Press Start again.",
  "codingWorkbench.task.startCancelled.blocked": "Start cancelled: it cannot start yet.",
  "codingWorkbench.task.startCancelled.window-closed": "Start cancelled",
  "codingWorkbench.task.start": "Start coding run",
  "codingWorkbench.composer.pause": "Pause run",
  "codingWorkbench.composer.taskBranchMoved":
    "This task was on {taskBranch}. The checkout is now on {nextBranch}. Confirm the current branch or choose the task’s branch before continuing.",
  "codingWorkbench.composer.taskBranchDetached":
    "This task was on {taskBranch}. The checkout has no current local branch. Choose a branch before continuing.",
  "codingWorkbench.composer.taskBranchContinue": "Continue on {branch}",
  "codingWorkbench.composer.taskBranchConfirmFailed":
    "The branch could not be confirmed. Refresh the checkout and try again.",
  "codingWorkbench.composer.taskBranchActiveSchedules":
    "Pause this task’s active scheduled continuations before continuing on another branch.",
  "codingWorkbench.composer.resume": "Resume run",
  "codingWorkbench.composer.send": "Send follow-up",
  "codingWorkbench.composer.sendNow": "Send now",
  "codingWorkbench.composer.sendNow.help":
    "Send now: the message joins the running task at its next step (Enter)",
  "codingWorkbench.composer.queue": "Queue message",
  "codingWorkbench.composer.queue.help":
    "Queue: the message is delivered after the running task's current work (Ctrl or Cmd+Enter)",
  "codingWorkbench.composer.blocked.emptyMessage": "Write a message first.",
  "codingWorkbench.composer.delivery.steer":
    "Message sent. It joins the running task at its next step.",
  "codingWorkbench.composer.delivery.queue":
    "Message queued. It is delivered after the running task's current work.",
  "codingWorkbench.composer.delivery.failed":
    "The message was not sent and your text is kept. The task may have just finished, a referenced file may no longer be available, or this runtime cannot take messages while it works.",
  "codingWorkbench.composer.references.label": "Referenced files",
  "codingWorkbench.composer.references.remove": "Remove reference to {path}",
  "codingWorkbench.composer.references.picker.title": "Reference a task file",
  "codingWorkbench.composer.references.picker.results": "Matching task files",
  "codingWorkbench.composer.references.picker.option": "Reference {path}",
  "codingWorkbench.composer.references.picker.agent": "Mention agent {name}",
  "codingWorkbench.composer.references.picker.agentKind": "Agent",
  "codingWorkbench.composer.skills.title": "Use a skill",
  "codingWorkbench.composer.skills.results": "Skills of this task",
  "codingWorkbench.composer.skills.option": "Use skill {name}",
  "codingWorkbench.composer.skills.found":
    "Skills available: {count}. Use the arrow keys to choose and Enter to select one.",
  "codingWorkbench.composer.skills.loading": "Loading skills...",
  "codingWorkbench.composer.skills.empty": "No matching skills.",
  "codingWorkbench.composer.skills.none": "This task offers no skills.",
  "codingWorkbench.composer.skills.error": "Skills could not be loaded.",
  "codingWorkbench.composer.skills.retry": "Try again",
  "codingWorkbench.composer.references.picker.active": "{name}, {position} of {total}",
  "codingWorkbench.composer.references.picker.hint": "Type to search the task's files.",
  "codingWorkbench.composer.references.picker.searching": "Searching files...",
  "codingWorkbench.composer.references.picker.found":
    "{count} files found. Use the arrow keys to choose and Enter to reference one.",
  "codingWorkbench.composer.references.picker.empty": "No matching files.",
  "codingWorkbench.composer.references.picker.error":
    "The file search failed. Type again to retry.",
  "codingWorkbench.composer.references.picker.limit":
    "At most {count} files can be referenced in one message.",
  "codingWorkbench.composer.commands.title": "Run a slash command",
  "codingWorkbench.composer.commands.results": "Matching commands",
  "codingWorkbench.composer.commands.option": "Run command /{name}",
  "codingWorkbench.composer.commands.active": "/{name}, {position} of {total}",
  "codingWorkbench.composer.commands.loading": "Loading commands...",
  "codingWorkbench.composer.commands.found":
    "Commands available: {count}. Use the arrow keys to choose and Enter to select one.",
  "codingWorkbench.composer.commands.empty": "No matching commands.",
  "codingWorkbench.composer.commands.none": "This task offers no slash commands.",
  "codingWorkbench.composer.commands.error": "The commands could not be loaded.",
  "codingWorkbench.composer.commands.retry": "Try again",
  "codingWorkbench.composer.commands.init.description":
    "Guided AGENTS.md setup for this repository",
  "codingWorkbench.composer.commands.review.description":
    "Review changes [commit|branch|pr]; reviews the uncommitted changes by default",
  "codingWorkbench.composer.model.label": "Coding model",
  "codingWorkbench.composer.model.selected": "Coding model: {model}",
  "codingWorkbench.composer.model.menu": "Choose coding model",
  "codingWorkbench.composer.model.none": "No coding model available",
  "codingWorkbench.composer.source.label": "Model source",
  "codingWorkbench.composer.source.menu": "Choose model source",
  "codingWorkbench.composer.effort.label": "Reasoning effort",
  "codingWorkbench.composer.effort.minimal": "Minimal",
  "codingWorkbench.composer.effort.low": "Low",
  "codingWorkbench.composer.effort.medium": "Medium",
  "codingWorkbench.composer.effort.high": "High",
  "codingWorkbench.composer.effort.xhigh": "Extra high",
  "codingWorkbench.composer.authority.label": "Run authority",
  "codingWorkbench.composer.authority.ceiling":
    "{requested} is above this installation's authority limit, so runs start with {ceiling}.",
  "codingWorkbench.composer.authority.error.hydrate":
    "Run authority could not be loaded. Ask for approval remains selected.",
  "codingWorkbench.composer.authority.error.persist":
    "Run authority could not be saved. The previous authority remains active.",
  "codingWorkbench.composer.place.fromBranch": "from {branch}",
  "codingWorkbench.composer.place.show": "Show project, location and branch",
  "codingWorkbench.composer.place.hide": "Hide project, location and branch",
  "codingWorkbench.composer.agent.label": "What Keiko does",
  "codingWorkbench.composer.agent.build": "Build",
  "codingWorkbench.composer.agent.plan": "Plan",
  "codingWorkbench.composer.agent.build.description":
    "Keiko changes files and runs commands within the selected mode.",
  "codingWorkbench.composer.agent.plan.description":
    "Keiko is instructed to analyze the project and propose a plan. The selected permissions still apply.",
  "codingWorkbench.composer.agent.custom.description":
    "A primary agent this repository defines; it works within the selected mode.",
  "codingWorkbench.composer.enterIgnored":
    "The question you were answering is no longer open, so Enter did nothing here. To use Enter again, click into this field, or leave it and come back.",
  "codingWorkbench.composer.draft": "Draft",
  "codingWorkbench.composer.draftClear": "Clear",
  "codingWorkbench.composer.draftCleared": "Draft cleared",
  "codingWorkbench.composer.draftUndo": "Undo",
  "codingWorkbench.composer.help":
    "Pause the run to send this follow-up. Queuing is unavailable for this run.",
  "codingWorkbench.composer.taskSeedWaiting":
    "A task from Chat is waiting for this window. This window still shows a run; press New task to put the task into the composer.",
  "codingWorkbench.composer.taskSeedUnread":
    "A task from Chat is waiting because this Workbench could not read its coding run.",
  "codingWorkbench.composer.taskSeedStatusRetry": "Retry status check",
  "codingWorkbench.composer.taskSeedTooLong":
    "This Chat handoff exceeds the Workbench’s task limit. Shorten it or choose the text to add.",
  "codingWorkbench.composer.taskSeedWouldOverflow":
    "The Chat handoff and your draft exceed the Workbench’s task limit together. Shorten either one, then choose what to add.",
  "codingWorkbench.composer.taskSeedReviewReady":
    "The Chat handoff is waiting. Review the text and add it to your draft when you’re ready.",
  "codingWorkbench.composer.taskSeedEdit": "Review Chat handoff",
  "codingWorkbench.composer.taskSeedText": "Text to add from Chat",
  "codingWorkbench.composer.taskSeedSpace":
    "Space available in your task draft: {count} characters.",
  "codingWorkbench.composer.taskSeedAdd": "Add to draft",
  "codingWorkbench.composer.taskSeedSourceLoading": "Restoring the Chat handoff…",
  "codingWorkbench.composer.taskSeedSaveFailed":
    "Keiko could not save your choice. The handoff is still pending.",
  "codingWorkbench.composer.taskSeedSourceUnavailable":
    "Keiko could not restore this Chat handoff.",
  "codingWorkbench.composer.taskSeedSlotUnavailable":
    "This Workbench could not reopen the Chat handoff for review. You can try again or create a new handoff from Chat.",
  "codingWorkbench.composer.taskSeedSourceRetry": "Retry Chat handoff",
  "codingWorkbench.composer.taskSeedDismiss": "Dismiss Chat handoff",
  "codingWorkbench.composer.workspaceMismatch":
    "This run keeps the authority of the workspace it started in, which is no longer the active one. The information panel and run status keep describing that run; switch back through the header workspace selector to review or edit its files.",
  "codingWorkbench.composer.blocked.busy": "Keiko is already processing a runtime action.",
  "codingWorkbench.composer.blocked.emptyStart": "Describe what Keiko should do first.",
  "codingWorkbench.composer.blocked.undoOpen":
    "An undo or restore is not finished. Finish it, or close its notice.",
  "codingWorkbench.composer.blocked.emptyFollowUp": "Write a follow-up first.",
  "codingWorkbench.composer.blocked.commandsLoading":
    "Keiko is still loading this task's commands. Send again in a moment.",
  "codingWorkbench.composer.blocked.pauseDecision":
    "This paused run is waiting for a required decision. Use the decision action shown above.",
  "codingWorkbench.composer.blocked.notReady":
    "Keiko is not ready to start this coding run yet. Check the Workbench information above.",
  "codingWorkbench.composer.blocked.pairingFailed": "Keiko could not check this browser session.",
  "codingWorkbench.pairing.recheck": "Check browser session again",
  "codingWorkbench.composer.blocked.pairing":
    "Keiko is still checking whether this browser session is paired.",
  "codingWorkbench.composer.blocked.unpaired":
    "This browser is not connected, so Keiko cannot start a coding run here. Choose Connect browser, then try again.",
  "codingWorkbench.composer.blocked.modelSource": "Keiko is still checking the model source.",
  "codingWorkbench.composer.blocked.workspace": "Keiko is still checking the task workspace.",
  "codingWorkbench.composer.blocked.runtime": "Keiko is still checking the coding runtime.",
  "codingWorkbench.composer.blocked.run": "Keiko is still checking the current run state.",
  "codingWorkbench.composer.blocked.modelSourceUnavailable":
    "The model source cannot be used right now. Check it under Settings > Models.",
  "codingWorkbench.composer.blocked.modelSourceUnreachable":
    "Keiko could not reach the model gateway at its last check. Check the connection under Settings > Models.",
  "codingWorkbench.composer.blocked.workspaceUnbound":
    "Pick the repository or folder Keiko should work in.",
  "codingWorkbench.composer.blocked.workspaceUnhealthy":
    "The task workspace cannot take a run right now (state: {health}). Check the folder, or choose another repository or folder.",
  "codingWorkbench.composer.blocked.runActive":
    "A Coding run is still active. Wait until it ends, or stop it first.",
  "codingWorkbench.composer.blocked.runDecision":
    "The current Coding run waits for your decision. Answer its request first.",
  "codingWorkbench.composer.blocked.modelSelection":
    "No coding model is selected yet. Keiko picks one as soon as a model is ready. If none appears, pick one with Choose coding model or activate a model under Settings > Models first.",
  "codingWorkbench.editorBridge.reconnecting": "Edits are paused: reconnecting the editor bridge.",
  "codingWorkbench.questions.sectionLabel": "Runtime questions",
  "codingWorkbench.questions.eyebrow": "Input needed",
  "codingWorkbench.questions.title": "Runtime questions",
  "codingWorkbench.questions.help":
    "The run stays paused until you answer or reject. Question text is transient and never stored.",
  "codingWorkbench.questions.ready": "{count} question set awaiting your input.",
  "codingWorkbench.questions.loading": "Checking for runtime questions…",
  "codingWorkbench.questions.empty": "No pending runtime questions.",
  "codingWorkbench.questions.offline": "Question service is offline.",
  "codingWorkbench.questions.error": "Questions could not be refreshed.",
  "codingWorkbench.questions.unchecked":
    "Keiko could not check whether this run has a question for you.",
  "codingWorkbench.questions.stale": "Question state changed. Check again to continue.",
  "codingWorkbench.questions.submitting": "Submitting your response…",
  "codingWorkbench.questions.terminal": "The coding run has ended.",
  "codingWorkbench.questions.unpaired":
    "This browser is not connected, so the question cannot be shown. Choose Connect browser to continue.",
  "codingWorkbench.pairing.unpaired":
    "This browser is not connected. Choose Connect browser to continue.",
  "codingWorkbench.questions.answerFailed":
    "Your answer was not accepted ({code}). The question is still open — send it again.",
  "codingWorkbench.questions.answerRejected":
    "Choose from the listed options for every question. Enter free text only when a Custom option is available. The question is still open ({code}).",
  "codingWorkbench.questions.rejectFailed":
    "Rejecting the question was not accepted ({code}). The question is still open — try again.",
  "codingWorkbench.questions.retry": "Check again",
  "codingWorkbench.questions.requestTitle": "Runtime needs your input",
  "codingWorkbench.changes.linesMayHaveChanged":
    "These lines may have changed since you marked them. Check them before you add them to the draft.",
  "codingWorkbench.changes.linesChecked": "Lines checked",
  "codingWorkbench.questions.closeUnsent": "Close this Workbench and discard your unsent answers?",
  "codingWorkbench.questions.required": "Answer every question before sending.",
  "codingWorkbench.questions.answer": "Send answer",
  "codingWorkbench.questions.reject": "Reject question",
  "codingWorkbench.questions.multipleHint": "Select all that apply.",
  "codingWorkbench.questions.customLabel": "Custom answer for {header}",
  "codingWorkbench.setup.eyebrow": "Workspace",
  "codingWorkbench.repository.choose": "Choose coding repository",
  "codingWorkbench.repository.chooseBranch": "Choose coding branch",
  "codingWorkbench.repository.label": "Repository",
  "codingWorkbench.repository.branchLabel": "Branch",
  "codingWorkbench.repository.locationLabel": "Work in",
  "codingWorkbench.repository.locationLocal": "Local",
  "codingWorkbench.repository.locationWorktree": "New local worktree",
  "codingWorkbench.repository.locationBinding": "Preparing the selected checkout…",
  "codingWorkbench.repository.holdStarting":
    "The workspace is read-only while a Coding run starts.",
  "codingWorkbench.repository.holdUndo":
    "The workspace is read-only while Undo is available for a Coding run.",
  "codingWorkbench.repository.holdOther":
    "The workspace is read-only while another Coding operation uses it.",
  "codingWorkbench.repository.holdRecheck": "Check again",
  "codingWorkbench.repository.locationError":
    "The selected checkout could not be opened. Choose a branch in Git, then try again.",
  "codingWorkbench.repository.worktreeLostTitle": "This worktree is no longer available",
  "codingWorkbench.repository.worktreeLostBody":
    "This Coding Workbench no longer has the worktree it worked in. Choose where the next run works. Local is your own folder.",
  "codingWorkbench.repository.worktreeLostBodyWorktreeOnly":
    "This Coding Workbench no longer has the worktree it worked in. The next run needs a new one.",
  "codingWorkbench.repository.startPlaceTitle": "Where should the next run work?",
  "codingWorkbench.repository.startPlaceWorktreeOnly":
    "Keiko could not identify this window’s previous worktree. Start with a new worktree.",
  "codingWorkbench.repository.startPlaceBody":
    "Keiko works in your own folder here only after you choose it. Local is your own folder.",
  "codingWorkbench.repository.startFolderTitle": "Work directly in this folder?",
  "codingWorkbench.repository.startFolderBody":
    "Keiko found no Git repository here, so there is no worktree. Local is your own folder. You can also choose a repository.",
  "codingWorkbench.repository.startFolderBodyNoGit":
    "Git is not installed, so there is no worktree. Local is your own folder.",
  "codingWorkbench.repository.newPlaceTitle": "The new worktree is not ready yet",
  "codingWorkbench.repository.newPlaceBody":
    "Keiko has not switched to the new worktree yet, so nothing starts.",
  "codingWorkbench.repository.newPlaceKeepPrevious": "Use the previous one",
  "codingWorkbench.repository.worktreeLostNew": "New worktree",
  "codingWorkbench.repository.worktreeLostLocal": "Work in Local",
  "codingWorkbench.repository.locationUnregistered":
    "Keiko no longer finds this folder among the added folders. Add it again, then try again.",
  "codingWorkbench.repository.locationRunActive":
    "A Coding run is still active, in this or in another repository. Open that run in the Coding Workbench and choose “Stop run”, then choose Retry.",
  "codingWorkbench.repository.locationUnbound":
    "Reconnect this repository in Git, then choose Retry.",
  "codingWorkbench.repository.gitCommandFailed":
    "The Git command to read branches failed. Try again.",
  "codingWorkbench.repository.locationGitUnreadable":
    "Git could not open this checkout. Check that Git is installed and that you chose the repository's top folder, then try again.",
  "codingWorkbench.repository.locationUnsafe":
    "Git does not open this repository because its folder belongs to another account. Choose a repository in a folder of your own.",
  "codingWorkbench.repository.cloneAction": "Clone repository…",
  "codingWorkbench.repository.openFolderAction": "Open folder…",
  "codingWorkbench.repository.removeAction": "Remove repository…",
  "codingWorkbench.repository.removeTitle": "Remove {name} from Keiko?",
  "codingWorkbench.repository.removeBody":
    "Keiko takes this repository off its list and permanently deletes its chats. This cannot be undone. The folder and its files stay on your disk.",
  "codingWorkbench.repository.removeWithTasksBody":
    "This repository still has Coding tasks. Removing it also permanently deletes them from Coding History, together with its chats. This cannot be undone. The folder and its files stay on your disk.",
  "codingWorkbench.repository.removeUnavailableNote":
    "Keiko cannot find this folder right now. If it is on a drive that is not connected, connect it first. If you moved the folder, add it from its new place with “Open folder…”: its chats stay with this entry, and removing the entry deletes them for good.",
  "codingWorkbench.repository.removeMemoryNote":
    "What Keiko remembers about this repository stays stored. Add the folder again from the same place, and Keiko uses it again.",
  "codingWorkbench.repository.removeConfirm": "Remove",
  "codingWorkbench.repository.removeWithTasksConfirm": "Remove with Coding tasks",
  "codingWorkbench.repository.removeWithTasksCheck": "Also delete its Coding tasks for good",
  "codingWorkbench.repository.removeCancel": "Cancel",
  "codingWorkbench.repository.removeClose": "Close",
  "codingWorkbench.repository.removed": "Removed {name} from Keiko.",
  "codingWorkbench.repository.removing": "Removing…",
  "codingWorkbench.repository.removeFailed": "Keiko could not remove this repository. Try again.",
  "codingWorkbench.repository.removeTimeout":
    "Keiko did not get an answer in time. The repository may still be removed in the background; check the repository list, or try again.",
  "codingWorkbench.repository.removeMultiRoot":
    "This repository is one folder of a workspace with several folders, so it cannot be removed here. Remove it from that workspace in Files first.",
  "codingWorkbench.repository.removeNotPaired":
    "Deleting Coding History needs a connected browser, so nothing was removed. Close this dialog, choose Connect browser, then remove the repository again.",
  "codingWorkbench.repository.removeRunActive":
    "A Coding run of this repository is still active. Open that run in the Coding Workbench and choose “Stop run”, then remove the repository. If no run is shown, restart Keiko.",
  "codingWorkbench.repository.removeOptionHint": "{path} · choose to remove it from Keiko",
  "codingWorkbench.repository.search": "Search repositories",
  "codingWorkbench.repository.searchBranch": "Search branches",
  "codingWorkbench.repository.noMatches": "No matching repositories.",
  "codingWorkbench.repository.noBranchMatches": "No matching branches.",
  "codingWorkbench.repository.noBranch": "No branch",
  "codingWorkbench.repository.loading": "Loading repositories…",
  "codingWorkbench.repository.none": "Select a repository",
  "codingWorkbench.repository.noProject": "No project chosen yet: choose a folder.",
  "codingWorkbench.repository.chooseFolder": "Choose folder",
  "codingWorkbench.repository.unavailable": "unavailable",
  "codingWorkbench.repository.unavailableHelp":
    "Keiko cannot find this repository's folder. If it moved, choose Open folder… and select the new location. To forget this repository, choose it in the repository list and confirm.",
  "codingWorkbench.repository.changedHelp":
    "The folder behind this repository changed since Keiko connected it, for example because it was deleted and cloned again. Choose Reconnect repository to use it again.",
  "codingWorkbench.repository.unregisteredHelp":
    "This folder is no longer one of Keiko's repositories. Choose another repository, or choose Open folder… to add it again.",
  "codingWorkbench.repository.reconnect": "Reconnect repository",
  "codingWorkbench.repository.reconnectFailed":
    "Keiko could not reconnect this repository. Open Git and reconnect it there, then choose it again.",
  "codingWorkbench.repository.reconnecting": "Reconnecting…",
  "codingWorkbench.repository.reconnectChoiceFailed":
    "This folder could not be reconnected. It may have changed again; check it in Git.",
  "codingWorkbench.repository.changedReason":
    "Changed since it was added. Choosing it reconnects it.",
  "codingWorkbench.repository.gitUnavailableHelp":
    "This folder's Git status could not be read, so it may not be a Git repository. Open Git to check it.",
  "codingWorkbench.repository.folderModeHint":
    "Not a Git repository: Keiko edits, runs and verifies here, without commits or pushes.",
  "codingWorkbench.repository.folderModeHintNoGit":
    "Git is not installed: Keiko edits, runs and verifies here, without commits or pushes.",
  "codingWorkbench.repository.folderModeUnsupported":
    "On this installation, Keiko runs a coding task only in a new worktree of a Git repository, so it cannot work in this folder. Choose a Git repository.",
  "codingWorkbench.repository.folderModeUnsupportedNoGit":
    "Git is not installed. On this installation, Keiko runs a coding task only in a new worktree, and that needs Git. Install Git, then restart Keiko.",
  "codingWorkbench.repository.deniedHelp":
    "Keiko may not read this folder: its location is excluded from the read surface for safety, for example because it lies inside a tool's own state directory, or access to it was denied. This is a policy decision, not a missing Git repository. Choose a repository outside that location, or open Git to see the refusal.",
  "codingWorkbench.repository.deniedBlocker":
    "Keiko may not read this folder. Choose a repository in another location.",
  "codingWorkbench.repository.loadError":
    "Repositories could not be loaded. Refresh the list and try again.",
  "codingWorkbench.repository.retryLoad": "Retry",
  "codingWorkbench.repository.manage": "Open Git",
  "codingWorkbench.setup.title": "Code setup",
  "codingWorkbench.setup.help": "Prepare a governed task workspace for the selected repository.",
  "codingWorkbench.setup.folderHelp":
    "Open the selected folder for Keiko. Keiko works directly in this folder without a branch.",
  "codingWorkbench.setup.folderBindFailed":
    "The folder could not be opened for the Workbench. Check that it is still available, then try again.",
  "codingWorkbench.setup.repositoryNotConnected":
    "This repository is not available in Git. Reconnect it there, then choose it again.",
  "codingWorkbench.setup.repositoryCatalogUnavailable":
    "Keiko could not verify this repository in Git. Try again.",
  "codingWorkbench.setup.submit": "Bind workspace",
  "codingWorkbench.setup.binding": "Binding…",
  "codingWorkbench.setup.verifying": "Verifying…",
  "codingWorkbench.setup.reconcileFailed":
    "The workspace could not be verified. Reconciliation did not confirm a clean, matching checkout, so the run stays unavailable. Review the repository and try again.",
  "codingWorkbench.setup.branchConflict":
    "The task branch for this coding run already exists. Remove the previous branch or its managed workspace. Alternatively, choose a different target branch.",
  "codingWorkbench.setup.invalidBaseBranch":
    "The target branch does not exist in this repository. Enter a branch that resolves locally, for example the checked-out branch.",
  "codingWorkbench.setup.invalidRequest":
    "Keiko cannot use this repository path or target branch as entered. Branch names may contain letters, digits and the characters . _ - / ( ) + @ = , only. Choose another branch or rename it, then bind again.",
  "codingWorkbench.setup.missingRepository":
    "The repository path is not inside a local Git repository. Enter the path of an existing checkout.",
  "codingWorkbench.setup.unsafePath":
    "Keiko cannot work in this folder: it lies outside the allowed folders or holds Keiko's own program or data. Choose another folder.",
  "codingWorkbench.setup.lockContention":
    "Another action currently holds this task workspace. Wait a moment, then try again.",
  "codingWorkbench.setup.provisioningFailed":
    "Keiko could not create the managed task workspace for this repository. The repository path and target branch were accepted; the activity log records the cause.",
  "codingWorkbench.setup.provisioningUnavailable":
    "Managed task workspaces are not configured on this installation, so no workspace can be bound.",
  "codingWorkbench.setup.repairRequired":
    "A managed workspace for this repository and branch already exists, but Keiko could not re-verify it: {finding}. Repairing {effect}. Keiko cannot tell the original worktree from a replacement at the same path, so approving re-registers whatever is on disk there — inspect the tree in Task workspaces first if its provenance is in doubt.",
  "codingWorkbench.setup.repairEffect.reconcilePointer":
    "re-registers the existing worktree in place; nothing is deleted",
  "codingWorkbench.setup.repairEffect.recreateWorktree":
    "prunes the stale worktree registration and rebuilds the worktree from its task branch; committed work on the branch is kept",
  "codingWorkbench.setup.repairEffect.releaseStaleLock":
    "releases the stale lock an interrupted action left behind; the worktree is not touched",
  "codingWorkbench.setup.repairEffect.acceptMovedHead":
    "accepts the worktree's current commit as its verified head; HEAD moved outside Keiko, and nothing in the repository or on disk is changed",
  "codingWorkbench.setup.repairEffect.generic":
    "applies the recovery strategy Keiko recommended for this finding",
  "codingWorkbench.setup.boundRefreshFailed":
    "The workspace was bound, but this view could not refresh. Open Task workspaces and use Refresh.",
  "codingWorkbench.setup.operatorRequired":
    "A managed workspace for this repository and branch already exists, but Keiko cannot repair it automatically: {finding}. Inspect it in the Task workspaces panel, then try again.",
  "codingWorkbench.setup.repairFailed":
    "The repair did not complete. Refresh the task workspaces, then try again.",
  "codingWorkbench.setup.findingUnknown": "its state could not be re-verified",
  "codingWorkbench.gatewayService.unqualified":
    "This Keiko build cannot start coding runs on Windows. They need the Windows runtime gateway, which only a release-qualified Keiko package can use. Selecting another repository does not change this.",
  "codingWorkbench.installVolume.notLocal":
    "Coding runs cannot start because Keiko is installed in a network or redirected folder. Install Keiko on a local drive of this computer.",
  "codingWorkbench.installVolume.unverified":
    "Keiko could not check its installation folder just now because Windows gave no answer. Try again in a moment; if it keeps happening, restart Keiko.",
  "codingWorkbench.runtime.outdated":
    "Coding runs cannot start because the coding engine installed with this Keiko is an older version that Keiko no longer approves. Update Keiko to the latest version.",
  "codingWorkbench.runtime.disabled":
    "Coding runs are disabled in this installation's configuration. Ask the operator to enable the coding runtime and restart Keiko.",
  "codingWorkbench.runtime.platformUnqualified":
    "Keiko found no coding runtime for this installation. The Coding Workbench runs on Windows (x64) and macOS, with a Keiko package that includes the coding runtime. Chat and the other windows work as usual.",
  "codingWorkbench.runtime.npmRuntimePackageMissing":
    "This Keiko was installed with npm, and the coding runtime package for this computer is not installed. Install the Keiko desktop package for this computer instead (on Windows: keiko-windows-x64-setup.exe from the Keiko release page); it brings the coding runtime with it.",
  "codingWorkbench.runtime.managedRuntimePackageMissing":
    "This Keiko folder brings no coding runtime for this computer, so the Coding Workbench cannot run here. Chat and the other windows work as usual. Your administrator can provide a Keiko package that includes the coding runtime.",
  "codingWorkbench.runtime.portableRuntimeUnverified":
    "This Keiko desktop installation could not verify its bundled coding runtime. Update Keiko with Review updates, or download keiko-windows-x64-setup.exe again from the Keiko release page.",
  "codingWorkbench.runtime.managedRuntimeUnverified":
    "This Keiko could not verify its bundled coding runtime, so the Coding Workbench cannot run here. A file may be missing or changed, for example by security software. Chat and the other windows work as usual. Your administrator can provide a fresh Keiko package.",
  "codingWorkbench.runtime.developmentRefused":
    "The development runtime could not be activated for this checkout. Check the development setup and its refusal reason in the Activity Log, then restart Keiko.",
  "codingWorkbench.runtime.payloadMissing":
    "Files required by the coding runtime are missing from this installation. Repair or reinstall Keiko with its matching runtime package, then restart Keiko.",
  "codingWorkbench.runtime.payloadUnapproved":
    "The installed coding runtime is not approved for this Keiko version. Update or reinstall Keiko with the runtime supplied for that version, then restart Keiko.",
  "codingWorkbench.runtime.payloadUnverified":
    "Keiko could not verify the integrity of its coding runtime files. Repair or reinstall Keiko from a trusted package, then restart Keiko.",
  "codingWorkbench.runtime.secureReadUnavailable":
    "The protected workspace reader required by the coding runtime is unavailable. Repair or reinstall Keiko with its matching runtime package, then restart Keiko.",
  "codingWorkbench.runtime.loopbackUnavailable":
    "The coding runtime's local connection is not configured correctly. Ask the operator to check Keiko's local server port and restart Keiko.",
  "codingWorkbench.setup.repairAndBind": "Repair and bind",
  "codingWorkbench.setup.repairing": "Repairing…",
  "codingWorkbench.setup.runtimeUnavailable":
    "Starting a coding run is unavailable on this installation until the coding runtime is active. You can still bind a workspace. Check startup diagnostics in the Activity Log before changing this installation.",
  "codingWorkbench.setup.runtimeEvaluation":
    "This installation uses an unverified evaluation runtime. No Apple or Microsoft code signature has been confirmed. Keiko checks the runtime files against the expected hashes.",
  "codingWorkbench.readiness.modelSource.label": "Model source",
  "codingWorkbench.readiness.modelSource.select": "Select an available source",
  "codingWorkbench.readiness.workspace.label": "Task workspace",
  "codingWorkbench.readiness.workspace.none": "No active task workspace",
  "codingWorkbench.readiness.eventStream.label": "Event stream",
  "codingWorkbench.readiness.runtime.label": "Coding runtime",
  "codingWorkbench.readiness.runtime.pending": "Checking coding runtime…",
  "codingWorkbench.readiness.runtime.verified": "Platform-verified — signed runtime",
  "codingWorkbench.readiness.runtime.evaluation":
    "Unverified evaluation runtime — platform signature unconfirmed",
  "codingWorkbench.readiness.runtime.unavailable": "Coding runtime unavailable",
  "codingWorkbench.timeline.details": "Run details",
  "codingWorkbench.timeline.technicalEvents": "Technical events",
  "codingWorkbench.timeline.closeTechnicalEvents": "Close technical events",
  "codingWorkbench.activity.group.read": "Read {count} files",
  "codingWorkbench.activity.group.read.one": "Read 1 file",
  "codingWorkbench.activity.group.search": "Ran {count} searches",
  "codingWorkbench.activity.group.search.one": "Ran 1 search",
  "codingWorkbench.activity.group.edit": "Edited {count} files",
  "codingWorkbench.activity.group.edit.one": "Edited 1 file",
  "codingWorkbench.activity.group.command": "Ran {count} commands",
  "codingWorkbench.activity.group.command.one": "Ran 1 command",
  "codingWorkbench.activity.group.git": "Ran {count} Git steps",
  "codingWorkbench.activity.group.git.one": "Ran 1 Git step",
  "codingWorkbench.activity.group.web": "Fetched {count} pages",
  "codingWorkbench.activity.group.web.one": "Fetched 1 page",
  "codingWorkbench.activity.group.plan": "Updated the task list {count} times",
  "codingWorkbench.activity.group.plan.one": "Updated the task list",
  "codingWorkbench.activity.group.other": "{count} other steps",
  "codingWorkbench.activity.group.other.one": "1 other step",
  "codingWorkbench.timeline.title": "Activity",
  "codingWorkbench.timeline.listLabel": "Coding run event timeline",
  "codingWorkbench.timeline.tool.git_status": "Git status",
  "codingWorkbench.timeline.tool.repository_search": "Repository search",
  "codingWorkbench.timeline.tool.workspace_discover": "Workspace discovery",
  "codingWorkbench.timeline.tool.workspace_read": "Read file",
  "codingWorkbench.timeline.tool.read": "Read file",
  "codingWorkbench.timeline.tool.glob": "Find files",
  "codingWorkbench.timeline.tool.grep": "Search in files",
  "codingWorkbench.timeline.tool.list": "List folder",
  "codingWorkbench.timeline.tool.edit": "Edit file",
  "codingWorkbench.timeline.tool.write": "Write file",
  "codingWorkbench.timeline.tool.patch": "Apply patch",
  "codingWorkbench.timeline.tool.execute": "Ran a tool",
  "codingWorkbench.timeline.tool.execute_command": "Ran a command",
  "codingWorkbench.timeline.tool.execute_schedule": "Scheduled task",
  "codingWorkbench.timeline.tool.mcp": "MCP action",
  "codingWorkbench.timeline.tool.unknown": "Tool",
  "codingWorkbench.timeline.tool.shell": "Shell command",
  "codingWorkbench.timeline.tool.webfetch": "Web fetch",
  "codingWorkbench.timeline.tool.websearch": "Web search",
  "codingWorkbench.timeline.tool.skill": "Skill",
  "codingWorkbench.timeline.tool.subagent": "Subagent",
  "codingWorkbench.timeline.tool.todo": "Task list",
  "codingWorkbench.timeline.tool.question": "Question",
  "codingWorkbench.timeline.tool.changeset_edit": "Edit file",
  "codingWorkbench.timeline.tool.changeset_edit.many": "Edit {count} files",
  "codingWorkbench.timeline.tool.verification": "Run check",
  "codingWorkbench.timeline.tool.research_fetch": "Research fetch",
  "codingWorkbench.timeline.tool.skill_discover": "Skill discovery",
  "codingWorkbench.timeline.tool.keiko_skill": "Skill",
  "codingWorkbench.timeline.tool.child_agent": "Child agent",
  "codingWorkbench.timeline.tool.git_diff": "Git diff",
  "codingWorkbench.timeline.tool.git_stage": "Git stage",
  "codingWorkbench.timeline.tool.git_unstage": "Git unstage",
  "codingWorkbench.timeline.tool.git_commit": "Git commit",
  "codingWorkbench.timeline.tool.git_push": "Git push",
  "codingWorkbench.timeline.tool.pull_request": "Pull request",
  "codingWorkbench.timeline.tool.git_execute": "Git operation",
  "codingWorkbench.timeline.tool.git_sync": "Git sync",
  "codingWorkbench.timeline.tool.git_branch": "Create task branch",
  "codingWorkbench.timeline.tool.ci_status": "CI status",
  "codingWorkbench.changes.title": "Changes",
  "codingWorkbench.changes.filePicker": "Changed files",
  "codingWorkbench.changes.goToFile": "Go to file",
  "codingWorkbench.changes.viewed": "Viewed",
  "codingWorkbench.changes.addReferences": "Add to draft ({count})",
  "codingWorkbench.changes.selected": "Selected lines",
  "codingWorkbench.changes.editComment": "Edit a comment",
  "codingWorkbench.changes.notesTooLong": "Shorten the comments or add fewer lines to the draft.",
  "codingWorkbench.changes.commentOn": "Comment on {reference}",
  "codingWorkbench.changes.keepComment": "Add comment",
  "codingWorkbench.changes.removeLine": "Remove this line",
  "codingWorkbench.changes.cancelComment": "Cancel",
  "codingWorkbench.changes.commentHint":
    "Saved comments stay in this review until you add them to the task draft.",
  "codingWorkbench.changes.discardPrompt": "Discard comments and selections?",
  "codingWorkbench.changes.discardAll": "Discard all",
  "codingWorkbench.changes.keepEditing": "Keep editing",
  "codingWorkbench.changes.clearReferences": "Clear selections",
  "codingWorkbench.changes.diff.fileRegion": "Diff for {path}",
  "codingWorkbench.changes.idle": "Start a run to inspect its workspace changes.",
  "codingWorkbench.changes.loading": "Loading the latest bounded changes…",
  "codingWorkbench.changes.bindingLost":
    "The run's task-workspace binding is no longer available. No diff is shown.",
  "codingWorkbench.changes.noRepositoryTitle": "No list of changed files",
  "codingWorkbench.changes.noRepositoryBody": "This folder is not a Git repository.",
  "codingWorkbench.changes.unavailable": "Changes are unavailable",
  "codingWorkbench.changes.unavailableLine":
    "This browser may not be connected; no stale diff is shown.",
  "codingWorkbench.changes.unpaired":
    "This browser is not connected, so no diff is shown. Choose Connect browser to read this run's task workspace.",
  "codingWorkbench.changes.error": "Changes could not be refreshed",
  "codingWorkbench.changes.asOf": "As of {head}",
  "codingWorkbench.changes.empty": "This run has no workspace changes at this revision.",
  "codingWorkbench.changes.changedFiles": "{count} changed files",
  "codingWorkbench.changes.changedFiles.one": "1 changed file",
  "codingWorkbench.changes.changedFilesShowing": "Showing {count} of {total} changed files",
  "codingWorkbench.changes.virtualInstructions":
    "Focus the changed-file list, then use Arrow or Page Up and Page Down keys to scroll.",
  "codingWorkbench.changes.filesTruncated":
    "More files changed than can be listed here. Only the first ones are shown.",
  "codingWorkbench.changes.fileState.conflicted": "Conflicted",
  "codingWorkbench.changes.fileState.untracked": "Untracked",
  "codingWorkbench.changes.fileState.stagedAndUnstaged": "Staged and unstaged",
  "codingWorkbench.changes.fileState.staged": "Staged",
  "codingWorkbench.changes.fileState.unstaged": "Unstaged",
  "codingWorkbench.changes.resize": "Resize the changed files list",
  "codingWorkbench.changes.diff.title": "Selected file diff",
  "codingWorkbench.changes.diff.open": "Open file diff",
  "codingWorkbench.changes.diff.close": "Close changes",
  "codingWorkbench.changes.diff.region": "Run-scoped file diff",
  "codingWorkbench.changes.diff.loading": "Loading the selected file diff…",
  "codingWorkbench.changes.diff.empty": "No text diff is available for this changed file.",
  "codingWorkbench.changes.diff.gitError": "Git could not compare this file.",
  "codingWorkbench.changes.diff.error": "The selected file diff is unavailable",
  "codingWorkbench.changes.diff.truncated":
    "This diff is incomplete. The preview reached its size limit.",
  "codingWorkbench.diffWindow.preview":
    "Preview: {rows} lines · {size} · Files: {files}. Choose a file or page to view up to {page} lines at a time.",
  "codingWorkbench.diffWindow.notice":
    "This diff is large: {rows} lines in {files} files, {size} in total. Only one file and up to {page} of its lines are shown at a time, and nothing is left out. Choose a file or a page to read the rest.",
  "codingWorkbench.diffWindow.files": "Files in this diff",
  "codingWorkbench.diff.openInEditor": "Open {path} in the Editor",
  "codingWorkbench.diffWindow.previewMeta": "{added} {removed} · Preview: {size} · {rows} lines",
  "codingWorkbench.diffWindow.fileMeta": "{added} {removed} · {size} · {rows} lines",
  "codingWorkbench.diffWindow.fileMetaBinary": "Binary file",
  "codingWorkbench.diffWindow.position": "File {file} of {files}, lines {from} to {to} of {rows}",
  "codingWorkbench.diffWindow.positionEmpty": "File {file} of {files}, no text lines",
  "codingWorkbench.diffWindow.pages": "Pages of this file",
  "codingWorkbench.diffWindow.previous": "Previous lines",
  "codingWorkbench.diffWindow.next": "Next lines",
  "codingWorkbench.diffWindow.pageOf": "Page {page} of {pages}",
  "codingWorkbench.changes.diff.addedLine": "Added line",
  "codingWorkbench.changes.diff.deletedLine": "Deleted line",
  "codingWorkbench.changes.diff.contextLine": "Context line",
  "codingWorkbench.changes.diff.metadataLine": "Diff metadata",
  "codingWorkbench.changes.diff.hunkHeader": "Hunk header",
  "codingWorkbench.changes.diff.hunkTruncated":
    "This hunk is incomplete because the bounded diff was truncated.",
  "codingWorkbench.changes.diff.fileTruncated":
    "This file diff is incomplete because the bounded diff was truncated.",
  "codingWorkbench.changes.diff.binaryFile": "Binary file — no text diff to display.",
  "codingWorkbench.changes.diff.previousPath": " (previously {path})",
  "codingWorkbench.changes.diff.elevatedReview": "Elevated review",
  "codingWorkbench.richContent.math.region": "Formula",
  "codingWorkbench.richContent.diff.region": "Diff shown in the model answer",
  "codingWorkbench.richContent.diff.unnamedFile": "Diff",
  "codingWorkbench.richContent.diagram.title": "Diagram source",
  "codingWorkbench.richContent.diagram.region": "Diagram",
  "codingWorkbench.richContent.diagram.note":
    "The diagram could not be drawn, so its source is shown as written.",
  "codingWorkbench.activity.reasoningBoundary":
    "This timeline shows the conversation, the work activity and, when the model provides it, the model's own reasoning, which is unverified and never kept in history or evidence.",
  "codingWorkbench.activity.reasoning.title": "Thought",
  "codingWorkbench.activity.reasoning.thinking": "Thinking…",
  "codingWorkbench.activity.status.idle": "No run yet.",
  "codingWorkbench.activity.status.loading": "Connecting activity…",
  "codingWorkbench.activity.status.live": "Live.",
  "codingWorkbench.activity.status.paused": "Paused.",
  "codingWorkbench.activity.status.recovery": "Needs attention.",
  "codingWorkbench.activity.status.ended": "Run ended.",
  "codingWorkbench.activity.status.unavailable": "Activity not connected.",
  "codingWorkbench.activity.status.disconnected": "Disconnected.",
  "codingWorkbench.activity.status.offline": "Activity offline.",
  "codingWorkbench.activity.status.error": "Activity unavailable.",
  "codingWorkbench.activity.retry": "Reconnect activity",
  "codingWorkbench.activity.truncated": "Activity truncated.",
  "codingWorkbench.activity.dropped": "{count} update(s) omitted.",
  "codingWorkbench.activity.truncationMark": "Text shortened",
  "codingWorkbench.activity.messageShed": "This message\u2019s text is no longer shown.",
  "codingWorkbench.activity.outputLimitReached":
    "This answer reached the model's output limit and was cut off.",
  "codingWorkbench.activity.answerLoading": "Loading the rest…",
  "codingWorkbench.activity.textReadFailed": "The rest could not be loaded.",
  "codingWorkbench.activity.textRetry": "Retry",
  "codingWorkbench.activity.role.user": "You",
  "codingWorkbench.activity.role.assistant": "Coding agent",
  "codingWorkbench.activity.role.keiko": "Keiko",
  "codingWorkbench.activity.tool": "Tool activity: {tool}",
  "codingWorkbench.activity.toolCount": "{count} calls",
  "codingWorkbench.activity.toolState.pending": "Pending",
  "codingWorkbench.activity.toolState.running": "Running",
  "codingWorkbench.activity.toolState.succeeded": "Succeeded",
  "codingWorkbench.activity.toolState.failed": "Failed",
  "codingWorkbench.activity.toolState.exited": "Exit code {code}",
  "codingWorkbench.activity.toolState.waiting-for-trust": "Waiting for approval",
  "codingWorkbench.activity.toolState.no-runnable-steps": "Nothing to run",
  "codingWorkbench.activity.toolState.not-run": "Not run",
  "codingWorkbench.activity.toolState.isolation-unavailable": "Cannot run here",
  "codingWorkbench.activity.toolState.runner-unavailable": "Check runner unavailable",
  "codingWorkbench.activity.toolState.runner-refused": "Check refused",
  "codingWorkbench.activity.toolState.scripts-refused": "Cannot run here",
  "codingWorkbench.activity.toolState.dependencies-unavailable": "Dependencies missing",
  "codingWorkbench.activity.toolState.not-done": "Not done",
  "codingWorkbench.activity.toolState.prepared": "Prepared",
  "codingWorkbench.activity.toolState.committed": "Committed",
  "codingWorkbench.activity.toolState.carried-out": "Done",
  "codingWorkbench.activity.toolState.waiting-for-approval": "Waiting for approval",
  "codingWorkbench.activity.toolState.denied": "Denied",
  "codingWorkbench.activity.toolState.cancelled": "Cancelled",
  "codingWorkbench.activity.plan.title": "Current plan",
  "codingWorkbench.activity.plan.truncated": "Part of this plan was omitted.",
  "codingWorkbench.activity.plan.progress": "{completed}/{total} completed",
  "codingWorkbench.activity.planState.pending": "Pending",
  "codingWorkbench.activity.planState.active": "In progress",
  "codingWorkbench.activity.planState.completed": "Completed",
  "codingWorkbench.activity.planState.cancelled": "Cancelled",
  "codingWorkbench.source.gateway.label": "Keiko Gateway",
  "codingWorkbench.source.codex.label": "ChatGPT/Codex subscription",
  "codingWorkbench.source.unavailableReason.missing-config":
    "No gateway is configured. Configure the Keiko Gateway in Settings → Models.",
  "codingWorkbench.source.unavailableReason.missing-provider":
    "The gateway configuration names no model provider. Add one in Settings → Models.",
  "codingWorkbench.source.unavailableReason.missing-credentials":
    "The configured provider has no credentials. Update them in Settings → Models.",
  "codingWorkbench.source.unavailableReason.non-chat":
    "No configured model is a chat model. Add a chat-capable model in Settings → Models.",
  "codingWorkbench.source.unavailableReason.no-tool-calling":
    "The tool-calling check found no tool calling, which coding needs. Choose or add another model, or review the latest result in Settings → Models.",
  "codingWorkbench.source.unavailableReason.non-workflow-eligible":
    "The tool-calling chat model is not workflow-eligible. Enable workflow eligibility in Settings → Models.",
  "codingWorkbench.source.unavailableReason.non-coding-capable":
    "The configured chat model is not coding-capable.",
  "codingWorkbench.source.unavailableReason.deployment-policy-disabled":
    "The deployment policy disables the coding runtime's gateway source.",
  "codingWorkbench.source.unavailableReason.subscription-source":
    "The subscription source is selected; the gateway is not in use.",
  "codingWorkbench.source.unavailableReason.model-context-window-insufficient":
    "The configured model's context window is too small for a coding run (minimum 32,000 tokens). Keiko checked it automatically and could not confirm 32,000 tokens. Choose a larger model, or have the gateway declare this model's max_input_tokens.",
  "codingWorkbench.source.unavailableReason.model-verification-pending":
    "Keiko is still checking this model with the gateway. The Workbench updates by itself when the check is done.",
  "codingWorkbench.source.unavailableReason.conversation-not-ready":
    "This model is not activated or did not pass its readiness check. Activate it in Settings > Models, or choose another activated model.",
  "codingWorkbench.source.unavailableReason.tool-calling-unverified":
    "The gateway has not confirmed yet that this model can call tools. Choose Check tool calling to check it now, or choose another ready model.",
  "codingWorkbench.source.unavailableReason.tool-calling-unverified-unselected":
    "The gateway has not confirmed yet that a model can call tools. Choose a model for this task, and Keiko checks it.",
  "codingWorkbench.source.unavailableReason.conversation-not-activated":
    "{model} is not activated yet in this session.",
  "codingWorkbench.source.unavailableReason.conversation-check-failed":
    "{model} did not pass its readiness check.",
  "codingWorkbench.source.unavailableReason.conversation-request-failed":
    "Keiko could not reach the gateway to activate {model}.",
  "codingWorkbench.modelActivation.action": "Activate {model}",
  "codingWorkbench.setupHint.memory-refused.title": "Saved model settings not used",
  "codingWorkbench.setupHint.memory-refused.body":
    "Keiko cannot use the saved file: it does not belong to your account, others can change it, or Keiko cannot open it. This can happen after Keiko was started as administrator. Keiko left it unchanged. Activate a model again; Keiko keeps the old file beside the new one.",
  "codingWorkbench.setupHint.choose-model.title": "Set up a model to get started",
  "codingWorkbench.setupHint.choose-model.body":
    "Keiko needs a model from your gateway before it can work on code.",
  "codingWorkbench.setupHint.choose-model.bodyWithPath":
    "Keiko needs a model from your gateway before it can work on code. Add one in Settings > Models.",
  "codingWorkbench.setupHint.activate-model.title": "Activate a model to get started",
  "codingWorkbench.setupHint.activate-model.body":
    "Your models are set up. Activate one, then Keiko can start.",
  "codingWorkbench.setupHint.activate-model.bodyWithPath":
    "Your models are set up. Activate one in Settings > Models, then Keiko can start.",
  "codingWorkbench.setupHint.choose-another-model.title": "Choose another model to continue",
  "codingWorkbench.setupHint.choose-another-model.body":
    "The model you chose is no longer available. Pick another one for the next task.",
  "codingWorkbench.setupHint.action.choose-model": "Set up a model",
  "codingWorkbench.setupHint.action.activate-model": "Activate a model",
  "codingWorkbench.setupHint.action.choose-another-model": "Choose a model",
  "codingWorkbench.setupHint.action.choose-repository": "Choose a repository",
  "codingWorkbench.composer.model.setup.choose-model": "Choose a model",
  "codingWorkbench.composer.model.setup.choose-another-model": "Choose a model",
  "codingWorkbench.composer.model.setup.activate-model": "Activate a model",
  "codingWorkbench.modelActivation.settings": "Details in Settings > Models",
  "codingWorkbench.toolCheck.wait":
    "The last check was inconclusive. Keiko pauses briefly before you can check again.",
  "codingWorkbench.toolCheck.retry": "Check tool calling in {seconds} s",
  "codingWorkbench.toolCheck.action": "Check tool calling",
  "codingWorkbench.toolCheck.pending":
    "Checking tool calling for {model}… You can keep editing your draft.",
  "codingWorkbench.modelSource.gateway": "Keiko Gateway",
  "codingWorkbench.modelSource.openaiGateway": "OpenAI through Gateway",
  "codingWorkbench.modelSource.codexSubscription": "ChatGPT/Codex subscription",
  "codingWorkbench.auth.label": "Subscription authentication",
  "codingWorkbench.auth.cardTitle": "Sign in to the Codex subscription",
  "codingWorkbench.auth.cardHelp":
    "A coding run over the ChatGPT/Codex subscription can start only once this installation is signed in. Refresh the status after signing in, or prepare a server-approved setup method below.",
  "codingWorkbench.auth.refresh": "Refresh authentication",
  "codingWorkbench.auth.setupMethods": "Server-approved setup methods",
  "codingWorkbench.auth.setupMethodsGroup": "Codex authentication setup methods",
  "codingWorkbench.auth.preparing": "Preparing…",
  "codingWorkbench.auth.prepare": "Prepare {method}",
  "codingWorkbench.auth.noMethod": "No setup method is approved for this environment.",
  "codingWorkbench.auth.setupUnavailable":
    "The setup plan is unavailable. Choose an approved method to retry.",
  "codingWorkbench.auth.planReady": "Setup plan ready",
  "codingWorkbench.auth.planDetail": "{method} · Command: {command} · Secret input: {secretInput}.",
  "codingWorkbench.auth.secretRequired": "required through managed stdin",
  "codingWorkbench.auth.secretNotRequired": "not required",
  "codingWorkbench.auth.planHelp":
    "Managed runtime login capability is not available in this build. This browser only prepares the content-free setup plan and never starts the command.",
  "codingWorkbench.auth.method.browser": "browser login",
  "codingWorkbench.auth.method.deviceCode": "device-code login",
  "codingWorkbench.auth.method.accessToken": "access-token login",
  "codingWorkbench.auth.status.connected": "Connected",
  "codingWorkbench.auth.status.required": "Sign-in required",
  "codingWorkbench.auth.status.expired": "Session expired",
  "codingWorkbench.auth.status.revoked": "Session revoked",
  "codingWorkbench.auth.status.failedLogin": "Previous login failed",
  "codingWorkbench.auth.status.disabledDeployment": "Disabled by deployment",
  "codingWorkbench.auth.status.unavailableEnvironment": "Unavailable in this environment",
  "codingWorkbench.auth.status.unavailableRelease": "Unavailable in this release",
  "codingWorkbench.auth.status.unavailable": "Authentication unavailable",
  "codingWorkbench.controls.eyebrow": "Operator control",
  "codingWorkbench.controls.help":
    "Delivery follows the server-confirmed mode and validated Authority Envelope. Merge remains separately approval-gated.",
  "codingWorkbench.controls.stop": "Stop run",
  "codingWorkbench.controls.resumeMode.label": "Resume autonomy",
  "codingWorkbench.controls.resumeMode.help":
    "Resume with the server-confirmed current mode or a stricter mode. Widening is unavailable.",
  "codingWorkbench.approval.readOn": "Read on",
  "codingWorkbench.approval.readOnHint": "Allowing waits until you have seen the end of this card.",
  "codingWorkbench.approval.partShown": "Part {page} of {pages} shown. Files affected: {files}.",
  "codingWorkbench.approval.otherPages": "Other pages",
  "codingWorkbench.approval.answers": "Answers",
  "codingWorkbench.approval.expired": "This approval request has expired.",
  "codingWorkbench.approval.editUnconfirmedTitle": "This review is closed.",
  "codingWorkbench.approval.editUnconfirmed":
    "Keiko could not confirm the result. Check the files before asking Keiko to try again.",
  "codingWorkbench.approval.editExpiredTitle": "This file change request has expired.",
  "codingWorkbench.approval.editExpired": "Check the files before asking Keiko to try again.",
  "codingWorkbench.trust.expired": "The request to trust build files for this run has expired.",
  "codingWorkbench.approval.eyebrow": "Approval required",
  "codingWorkbench.approval.details": "Details",
  "codingWorkbench.approval.facts": "Approval facts",
  "codingWorkbench.approval.permissionKind": "Permission kind",
  "codingWorkbench.approval.actionClass": "Action class",
  "codingWorkbench.approval.action": "Action",
  "codingWorkbench.approval.scope": "Scope",
  "codingWorkbench.approval.commandClass": "Command class",
  "codingWorkbench.approval.connectorScopes": "Connector scopes",
  "codingWorkbench.approval.risk": "Risk",
  "codingWorkbench.approval.policyReason": "Policy reason",
  "codingWorkbench.approval.reasonCode": "Reason code",
  "codingWorkbench.approval.expires": "Expires",
  "codingWorkbench.approval.notSpecified": "Not specified",
  "codingWorkbench.approval.notApplicable": "Not applicable",
  "codingWorkbench.approval.noneRequested": "None requested",
  "codingWorkbench.approval.unspecified": "Unspecified",
  "codingWorkbench.approval.kind.workspace-write": "Workspace write",
  "codingWorkbench.approval.kind.command-execution": "Command execution",
  "codingWorkbench.approval.kind.network-egress": "Network egress",
  "codingWorkbench.approval.kind.connector-access": "Connector access",
  "codingWorkbench.approval.kind.delivery-substrate": "Delivery",
  "codingWorkbench.approval.actionClass.workspace-read": "Workspace read",
  "codingWorkbench.approval.actionClass.workspace-write": "Workspace write",
  "codingWorkbench.approval.actionClass.command-execution": "Command execution",
  "codingWorkbench.approval.actionClass.verification": "Verification",
  "codingWorkbench.approval.actionClass.connector-access": "Connector access",
  "codingWorkbench.approval.actionClass.network-egress": "Network egress",
  "codingWorkbench.approval.actionClass.delivery-substrate": "Delivery",
  "codingWorkbench.approval.risk.low": "Low",
  "codingWorkbench.approval.risk.medium": "Medium",
  "codingWorkbench.approval.risk.high": "High",
  "codingWorkbench.approval.risk.critical": "Critical",
  "codingWorkbench.approval.actionKind.file-edit": "File edit",
  "codingWorkbench.approval.actionKind.git-stage": "Stage changes",
  "codingWorkbench.approval.actionKind.git-unstage": "Unstage changes",
  "codingWorkbench.approval.actionKind.git-fetch": "Fetch from the remote",
  "codingWorkbench.approval.actionKind.git-pull": "Fast-forward from the remote",
  "codingWorkbench.approval.actionKind.git-branch": "Create a task branch and switch to it",
  "codingWorkbench.approval.actionKind.verification-command": "Verification command",
  "codingWorkbench.approval.actionKind.ci-observe": "CI status check",
  "codingWorkbench.approval.actionKind.connector-read": "Connector read",
  "codingWorkbench.approval.actionKind.research": "Research",
  "codingWorkbench.approval.actionKind.commit": "Commit",
  "codingWorkbench.approval.actionKind.push": "Push",
  "codingWorkbench.approval.actionKind.pull-request": "Pull request",
  "codingWorkbench.approval.actionKind.merge": "Merge",
  "codingWorkbench.approval.actionKind.connector-write": "Connector write",
  "codingWorkbench.approval.actionKind.external-write": "External write",
  "codingWorkbench.approval.actionKind.system-mutation": "System mutation",
  "codingWorkbench.approval.policyReason.scoped-file-edit": "File edit inside the task scope",
  "codingWorkbench.approval.policyReason.out-of-scope-file-edit":
    "File edit outside the task scope",
  "codingWorkbench.approval.policyReason.allowlisted-verification-command":
    "Allowlisted verification command",
  "codingWorkbench.approval.policyReason.unknown-command-denied": "Unknown command denied",
  "codingWorkbench.approval.policyReason.mutating-command-denied": "Mutating command denied",
  "codingWorkbench.approval.policyReason.approval-required": "Approval required",
  "codingWorkbench.approval.policyReason.approval-proof-missing": "Approval proof missing",
  "codingWorkbench.approval.policyReason.approval-proof-stale": "Approval proof stale",
  "codingWorkbench.approval.policyReason.approval-proof-accepted": "Approval proof accepted",
  "codingWorkbench.approval.policyReason.operator-denied": "Denied by the operator",
  "codingWorkbench.approval.policyReason.operator-stopped": "Stopped by the operator",
  "codingWorkbench.approval.policyReason.redacted-failure": "Failure (details redacted)",
  "codingWorkbench.approval.connectorScope.source-control.read": "Source control (read)",
  "codingWorkbench.approval.connectorScope.source-control.write": "Source control (write)",
  "codingWorkbench.approval.connectorScope.issue-tracker.read": "Issue tracker (read)",
  "codingWorkbench.approval.connectorScope.issue-tracker.write": "Issue tracker (write)",
  "codingWorkbench.approval.connectorScope.issue-tracker.admin": "Jira instance administration",
  "codingWorkbench.approval.connectorScope.knowledge-base.read": "Knowledge base (read)",
  "codingWorkbench.approval.connectorScope.knowledge-base.write": "Knowledge base (write)",
  "codingWorkbench.approval.research.title": "Research destination",
  "codingWorkbench.approval.research.host": "Public domain",
  "codingWorkbench.approval.research.requestLine": "Requested path and query",
  "codingWorkbench.approval.research.loading": "Loading the destination…",
  "codingWorkbench.approval.research.unavailable":
    "Destination unavailable. If this browser is not connected, choose Connect browser to see it before deciding.",
  "codingWorkbench.approval.research.retry": "Retry loading the destination",
  "codingWorkbench.draftDelivery.title": "Repository delivery",
  "codingWorkbench.draftDelivery.phase.push-proposed": "Push awaits approval",
  "codingWorkbench.draftDelivery.phase.pushing": "Push in progress",
  "codingWorkbench.draftDelivery.phase.pushed": "Commit pushed",
  "codingWorkbench.draftDelivery.phase.pr-proposed": "Draft pull request awaits approval",
  "codingWorkbench.draftDelivery.phase.creating-pr": "Creating draft pull request",
  "codingWorkbench.draftDelivery.phase.draft-created": "Draft pull request created",
  "codingWorkbench.draftDelivery.phase.recovery-required": "Delivery needs reconciliation",
  "codingWorkbench.draftDelivery.reason.approval-required":
    "The saved proposal requires its matching approval before delivery.",
  "codingWorkbench.draftDelivery.reason.in-flight":
    "The operation was started. Its remote outcome is not yet confirmed.",
  "codingWorkbench.draftDelivery.reason.completed":
    "The remote result was confirmed for this saved delivery step.",
  "codingWorkbench.draftDelivery.reason.authority-denied":
    "The accepted authority no longer permits this delivery.",
  "codingWorkbench.draftDelivery.reason.remote-drift":
    "The remote state differs from the approved target and must be checked.",
  "codingWorkbench.draftDelivery.reason.issue-drift":
    "The accepted issue binding changed. Delivery needs review.",
  "codingWorkbench.draftDelivery.reason.provider-failed":
    "The provider did not confirm the operation. Check remote state before retrying.",
  "codingWorkbench.draftDelivery.reason.github-connection-required":
    "Check in Knowledge Pods that exactly one current GitHub connection holds this repository, then try again.",
  "codingWorkbench.draftDelivery.reason.github-access-required":
    "Opening a pull request needs GitHub issue access. Turn it on for this repository in Settings before trying again.",
  "codingWorkbench.draftDelivery.reason.ambiguous-remote":
    "The remote result could not be matched unambiguously to this task.",
  "codingWorkbench.draftDelivery.reason.approval-invalid":
    "The approval is missing, expired or does not match this proposal.",
  "codingWorkbench.draftDelivery.reason.payload-changed":
    "The proposed delivery changed after review.",
  "codingWorkbench.draftDelivery.reason.restart-reconciliation":
    "Delivery was interrupted. Remote state must be checked before continuing.",
  "codingWorkbench.draftDelivery.reason.preflight-failed":
    "Delivery prerequisites were not satisfied.",
  "codingWorkbench.draftDelivery.pendingApprovalHint":
    "Respond to the pending permission request to allow or deny this delivery.",
  "codingWorkbench.draftDelivery.pullRequest": "Pull request #{number}",
  "codingWorkbench.draftDelivery.remoteState": "Last observed PR state",
  "codingWorkbench.draftDelivery.remoteHead": "Last observed PR commit",
  "codingWorkbench.draftDelivery.remoteBase": "Last observed PR base commit",
  "codingWorkbench.draftDelivery.remote.open": "Open",
  "codingWorkbench.draftDelivery.remote.closed": "Closed",
  "codingWorkbench.draftDelivery.remote.draft": "Draft",
  "codingWorkbench.draftDelivery.remote.notDraft": "Not a draft",
  "codingWorkbench.draftDelivery.details": "Saved delivery target",
  "codingWorkbench.draftDelivery.repository": "Repository",
  "codingWorkbench.draftDelivery.server": "GitHub server",
  "codingWorkbench.draftDelivery.remoteName": "Remote",
  "codingWorkbench.draftDelivery.issue": "Accepted issue",
  "codingWorkbench.draftDelivery.headRef": "Feature branch",
  "codingWorkbench.draftDelivery.headSha": "Approved commit",
  "codingWorkbench.draftDelivery.baseRef": "Target branch",
  "codingWorkbench.draftDelivery.baseSha": "Approved base commit",
  "codingWorkbench.draftDelivery.proposal": "Proposal",
  "codingWorkbench.draftDelivery.recordedAt": "Recorded at",
  "codingWorkbench.descriptionStatus.title": "Pull request description draft",
  "codingWorkbench.descriptionStatus.state.current": "Draft ready",
  "codingWorkbench.descriptionStatus.state.stale": "Draft is stale",
  "codingWorkbench.descriptionStatus.state.partial": "Draft partially generated",
  "codingWorkbench.descriptionStatus.state.fallback": "Draft generated without the model",
  "codingWorkbench.descriptionStatus.state.blocked": "Draft blocked",
  "codingWorkbench.descriptionStatus.state.failed": "Draft generation failed",
  "codingWorkbench.descriptionStatus.reason.generated":
    "Generated from the latest verified commit.",
  "codingWorkbench.descriptionStatus.reason.partial-generated":
    "Generated with some evidence omitted.",
  "codingWorkbench.descriptionStatus.reason.fallback-generated":
    "Generated deterministically; the model was unavailable.",
  "codingWorkbench.descriptionStatus.reason.fallback-output-refused":
    "Generated deterministically; the model's answer was refused as unsafe or invalid.",
  "codingWorkbench.descriptionStatus.reason.stale-snapshot":
    "The change moved since this draft was generated.",
  "codingWorkbench.descriptionStatus.reason.expired":
    "The generated draft is no longer held. The change itself has not moved.",
  "codingWorkbench.descriptionStatus.reason.authority-expired":
    "Authority expired before generation could start.",
  "codingWorkbench.descriptionStatus.reason.model-egress-denied":
    "The model was not authorized for this attempt.",
  "codingWorkbench.descriptionStatus.reason.budget-exhausted":
    "Too many description drafts are in progress right now.",
  "codingWorkbench.descriptionStatus.reason.github-connection-required":
    "Keiko has no usable GitHub connection for this repository. Check it in Knowledge Pods; Keiko writes the description with the next change.",
  "codingWorkbench.descriptionStatus.reason.interrupted":
    "Generation was interrupted and must be retried on the next change.",
  "codingWorkbench.descriptionStatus.reason.provider-failed":
    "The description provider failed while generating this draft.",
  "codingWorkbench.descriptionStatus.head": "Head commit",
  "codingWorkbench.descriptionStatus.generation": "Generation",
  "codingWorkbench.descriptionStatus.review": "Review exact draft",
  "codingWorkbench.descriptionStatus.write": "Write the description",
  "codingWorkbench.descriptionStatus.unavailable":
    "This retained draft is no longer available. Refresh the run status to continue.",
  "codingWorkbench.commitResult.title": "Commit result",
  "codingWorkbench.commitResult.head": "Created commit",
  "codingWorkbench.commitResult.findings": "Git checks",
  "codingWorkbench.commitResult.redCheck.projectRoot": "project root",
  "codingWorkbench.commitResult.redCheck.title": "Failed and not passed since: {checks}",
  "codingWorkbench.commitResult.status.succeeded": "Commit created",
  "codingWorkbench.commitResult.status.approval-required": "Commit awaits approval",
  "codingWorkbench.commitResult.status.blocked": "Commit blocked",
  "codingWorkbench.commitResult.status.failed": "Commit failed",
  "codingWorkbench.commitResult.status.recovery-required": "Commit needs recovery",
  "codingWorkbench.commitResult.status.verification-failed": "Commit verification failed",
  "codingWorkbench.commitResult.status.drift": "Commit proposal changed",
  "codingWorkbench.commitResult.reason.approval-required":
    "Review the proposed commit before deciding.",
  "codingWorkbench.commitResult.reason.approval-invalid":
    "The approval no longer matches this proposal. Request a fresh review.",
  "codingWorkbench.commitResult.reason.authority-denied":
    "Current authority does not permit this commit.",
  "codingWorkbench.commitResult.reason.verification-unconfirmed":
    "Keiko could not confirm that all processes of an earlier check have ended. The commit waits until it can. Try it again. If that does not help, restart the computer.",
  "codingWorkbench.commitResult.reason.verification-unreadable":
    "An earlier check was interrupted, and this computer does not tell Keiko whether it has ended, because the list of running programs is not available. Try the commit again. If that does not help, choose Restart on the computer, not Shut down.",
  "codingWorkbench.commitResult.reason.verification-running":
    "An earlier check is still running in this folder. Wait for it to finish, then try the commit again.",
  "codingWorkbench.commitResult.reason.checkout-busy":
    "Another Coding run or Git operation is using this checkout. Wait until it is finished, then try the same commit again.",
  "codingWorkbench.commitResult.reason.verification-missing":
    "Run the required verification before proposing this commit.",
  "codingWorkbench.commitResult.reason.buffers-dirty":
    "Open files have unsaved editor changes, which staging cannot include. Save them, verify the staged change, then propose the commit again.",
  "codingWorkbench.commitResult.reason.candidate-not-staged":
    "Part of the change is not staged yet. Stage it, verify the staged change, then propose the commit again.",
  "codingWorkbench.commitResult.reason.verification-failed":
    "The required verification did not pass.",
  "codingWorkbench.commitResult.reason.earlier-check-failed":
    "Ask Keiko to fix what failed and check it again. Once it passes, ask Keiko to commit again.",
  "codingWorkbench.commitResult.reason.verification-stale":
    "The verification no longer matches the staged change. Verify it again.",
  "codingWorkbench.commitResult.reason.candidate-drift":
    "The staged change no longer matches this proposal. Request a fresh review.",
  "codingWorkbench.commitResult.reason.repository-drift":
    "The repository changed after review. Check its current state.",
  "codingWorkbench.commitResult.reason.message-policy":
    "The commit message does not satisfy the message policy.",
  "codingWorkbench.commitResult.reason.review-incomplete":
    "The staged change could not be reviewed completely.",
  "codingWorkbench.commitResult.reason.issue-directive":
    "The commit message contains an unsupported issue-closing directive.",
  "codingWorkbench.commitResult.reason.conflict-markers":
    "The staged change contains unresolved conflict markers.",
  "codingWorkbench.commitResult.reason.policy-block":
    "Git policy prevented this commit. Review the finding below.",
  "codingWorkbench.commitResult.reason.preflight-block":
    "A Git check prevented this commit. Review the findings below.",
  "codingWorkbench.commitResult.reason.execution-failed": "Git could not create this commit.",
  "codingWorkbench.commitResult.reason.signing-failed":
    "Git could not sign this commit. Check your Git signing setup, then commit again.",
  "codingWorkbench.commitResult.reason.execution-uncertain":
    "The commit outcome is uncertain. Reconcile repository state before another attempt.",
  "codingWorkbench.commitResult.reason.restart-reconciliation":
    "This commit needs reconciliation after a restart.",
  "codingWorkbench.commitResult.reason.completed":
    "The created commit matches the reviewed staged tree.",
  "codingWorkbench.commitResult.preflight.detached-head": "No branch is checked out",
  "codingWorkbench.commitResult.preflight.branch-already-exists": "The branch already exists",
  "codingWorkbench.commitResult.preflight.base-branch-missing": "The base branch is missing",
  "codingWorkbench.commitResult.preflight.switch-target-missing": "The target branch is missing",
  "codingWorkbench.commitResult.preflight.no-changes-to-stage": "No changes are available to stage",
  "codingWorkbench.commitResult.preflight.nothing-staged-to-unstage":
    "No staged changes are available to unstage",
  "codingWorkbench.commitResult.preflight.nothing-staged-to-commit":
    "No changes are staged for this commit",
  "codingWorkbench.commitResult.preflight.untracked-files-impacted":
    "Untracked files would be affected",
  "codingWorkbench.commitResult.preflight.no-upstream-configured":
    "No upstream branch is configured",
  "codingWorkbench.commitResult.preflight.nothing-to-push": "No commits are available to push",
  "codingWorkbench.commitResult.preflight.non-fast-forward": "The remote history has diverged",
  "codingWorkbench.commitResult.preflight.remote-alias-missing": "The remote alias is missing",
  "codingWorkbench.commitResult.preflight.remote-unreachable": "The remote is unreachable",
  "codingWorkbench.commitResult.preflight.operation-in-progress":
    "A Git operation is already in progress",
  "codingWorkbench.commitResult.preflight.no-operation-to-abort": "No Git operation can be aborted",
  "codingWorkbench.commitResult.preflight.recovery-target-unset": "No recovery target is set",
  "codingWorkbench.commitResult.preflight.dirty-worktree-impacts-recovery":
    "Workspace changes prevent safe recovery",
  "codingWorkbench.commitResult.preflight.verified-commit-drifted":
    "The reviewed commit no longer matches the branch's current head",
  "codingWorkbench.commitResult.preflight.source-branch-not-checked-out":
    "The branch named for this push is not the checked-out branch",
  "codingWorkbench.commitResult.messageViolation.empty-subject": "The commit subject is empty",
  "codingWorkbench.commitResult.messageViolation.missing-conventional-prefix":
    'The subject is missing a conventional-commit prefix (for example "feat: ")',
  "codingWorkbench.commitResult.messageViolation.disallowed-type":
    "The conventional-commit type is not one of the allowed types",
  "codingWorkbench.commitResult.messageViolation.subject-too-long":
    "The subject line exceeds the maximum length",
  "codingWorkbench.commitResult.messageViolation.missing-issue-key":
    "The message is missing a required issue key",
  "codingWorkbench.commitResult.messageViolation.missing-signoff":
    "The message is missing a required Signed-off-by trailer",
  "codingWorkbench.commitResult.messageViolation.message-too-large":
    "The commit message is too large (more than 64 KiB)",
  "codingWorkbench.approval.commit.message": "Reviewed commit message",
  "codingWorkbench.approval.commit.binding": "Exact commit binding",
  "codingWorkbench.approval.commit.proposal": "Proposal",
  "codingWorkbench.approval.commit.checks": "Checks that passed on this staged change",
  "codingWorkbench.commitResult.checks": "Checks that passed on this commit's change",
  "codingWorkbench.approval.commit.verification": "Verification evidence",
  "codingWorkbench.approval.commit.base": "Base commit",
  "codingWorkbench.approval.commit.parent": "Parent commit",
  "codingWorkbench.approval.commit.tree": "Staged tree digest",
  "codingWorkbench.approval.commit.messageDigest": "Message digest",
  "codingWorkbench.approval.commit.files": "Staged files for this commit",
  "codingWorkbench.approval.delivery.target": "Reviewed delivery target",
  "codingWorkbench.approval.delivery.loading": "Loading delivery review…",
  "codingWorkbench.approval.delivery.unavailable":
    "The delivery review is unavailable. Retry or deny this request.",
  "codingWorkbench.approval.delivery.retry": "Retry delivery review",
  "codingWorkbench.approval.delivery.title": "Reviewed pull request title",
  "codingWorkbench.approval.delivery.body": "Reviewed pull request description",
  "codingWorkbench.approval.delivery.pushHelp":
    "Approve this exact commit and branch for one push to the displayed repository. Creating a pull request requires a separate approval.",
  "codingWorkbench.approval.delivery.prHelp":
    "Approve creation of one draft pull request with this exact title, description and target. This does not merge the pull request.",
  "codingWorkbench.approval.commit.help":
    "Approval applies once to this reviewed message and staged change. A changed proposal requires a new review.",
  "codingWorkbench.approval.gitBranch.title": "Create task branch {branch} and switch to it",
  "codingWorkbench.approval.gitBranch.branch": "Branch to create",
  "codingWorkbench.approval.changes.title": "Files this change would write",
  "codingWorkbench.approval.changes.files": "Files",
  "codingWorkbench.approval.changes.lines": "Lines",
  "codingWorkbench.approval.changes.lineCounts": "+{added} / -{deleted}",
  "codingWorkbench.approval.changes.truncated":
    "Only the first {shown} of {total} files are listed.",
  "codingWorkbench.approval.changes.scope": "Scope: {scope}",
  "codingWorkbench.approval.changes.scopeWorkspace": "Scope: entire workspace (.)",
  "codingWorkbench.approval.changes.countsUnavailable":
    "Exact line counts are not available for this change.",
  "codingWorkbench.approval.changes.loading": "Loading the changed files…",
  "codingWorkbench.approval.changes.unavailable":
    "Changed files unavailable. If this browser is not connected, choose Connect browser to see them before deciding.",
  "codingWorkbench.approval.changes.retry": "Retry loading the changed files",
  "codingWorkbench.approval.help": "Raw commands, prompts, diffs, and file contents remain hidden.",
  "codingWorkbench.approval.verification.title": "What Allow once runs",
  "codingWorkbench.approval.verification.commands": "Commands Keiko runs",
  "codingWorkbench.approval.verification.help":
    "The command is shown as Keiko will run it; credentials are masked.",
  "codingWorkbench.approval.verification.truncated": "A very long command is cut and ends in …",
  "codingWorkbench.approval.verification.loading": "Looking up the command…",
  "codingWorkbench.approval.verification.deferred.targeted-test":
    "Keiko runs the tests for the changed file after you approve.",
  "codingWorkbench.approval.verification.deferred.package-selection":
    "Keiko picks the package's test command after you approve.",
  "codingWorkbench.approval.verification.deferred.host-setup":
    "What this runs depends on how this computer is set up; Keiko decides after you approve.",
  "codingWorkbench.approval.verification.unavailable":
    "Keiko could not look up the command, so only the kind of check is shown.",
  "codingWorkbench.approval.native.title": "What Keiko wants to do",
  "codingWorkbench.approval.native.help": "Allows exactly this action once.",
  "codingWorkbench.approval.native.help.shell": "Runs this command once in the task workspace.",
  "codingWorkbench.approval.native.help.worktreeRemove":
    "Deletes this worktree folder once, including changes that were never committed.",
  "codingWorkbench.approval.native.help.internet":
    "Allows this one internet request. Internet access exists only in Full access.",
  "codingWorkbench.approval.native.help.execute":
    "Runs this Code Mode program once in OpenCode's script sandbox.",
  "codingWorkbench.approval.native.help.worktree":
    "Creates a new task workspace on its own branch; this run keeps working here.",
  "codingWorkbench.approval.native.help.jira": "Makes exactly this change in Jira, once.",
  "codingWorkbench.approval.native.help.mcp": "Calls this MCP tool once.",
  "codingWorkbench.approval.native.help.githubThread":
    "Marks exactly this review thread as resolved on GitHub, once. Nothing else changes, and the thread can be reopened on GitHub.",
  "codingWorkbench.approval.native.githubThread.repository": "Repository",
  "codingWorkbench.approval.native.githubThread.pullRequest": "Pull request",
  "codingWorkbench.approval.native.githubThread.thread": "Review thread",
  "codingWorkbench.approval.native.githubThread.file": "File",
  "codingWorkbench.approval.native.githubThread.line": "Line",
  "codingWorkbench.approval.native.githubThread.author": "Author",
  "codingWorkbench.approval.native.githubThread.excerpt": "Start of the first comment",
  "codingWorkbench.approval.native.githubThread.excerptShortened": "The comment is shortened here.",
  "codingWorkbench.approval.native.help.schedule":
    "Changes when Keiko continues this task on its own, in the mode you chose for it.",
  "codingWorkbench.approval.native.resources": "Requested command, paths, or addresses",
  "codingWorkbench.approval.native.mcpTool": "Requested MCP tool",
  "codingWorkbench.approval.native.noResources": "No command, path, or address was named.",
  "codingWorkbench.approval.native.nothingNamed":
    "Approval is unavailable because this request names no command, path, or address. Deny it so Keiko can continue.",
  "codingWorkbench.approval.native.loading": "Loading the requested action…",
  "codingWorkbench.approval.native.unavailable":
    "The requested action is unavailable. If this browser is not connected, choose Connect browser to see it before deciding.",
  "codingWorkbench.approval.native.retry": "Retry loading the requested action",
  "codingWorkbench.approval.native.edit.titleOne": "May Keiko change this file?",
  "codingWorkbench.approval.native.edit.title": "May Keiko change these {count} files?",
  "codingWorkbench.approval.native.edit.region": "The change Keiko would write",
  "codingWorkbench.approval.native.edit.help":
    "Keiko writes exactly this change, once. If somebody else saves one of the files first, Keiko writes nothing.",
  "codingWorkbench.approval.native.edit.helpOne":
    "Keiko writes exactly this change, once. If somebody else saves the file first, Keiko writes nothing.",
  "codingWorkbench.approval.native.edit.masked":
    "Passwords and keys are hidden here. Keiko makes the change unaltered, also at the hidden places.",
  "codingWorkbench.approval.native.edit.open": "Open large",
  "codingWorkbench.approval.native.edit.close": "Close the change",
  "codingWorkbench.approval.native.edit.added": "new file",
  "codingWorkbench.approval.native.edit.deleted": "will be deleted",
  "codingWorkbench.approval.native.edit.noLines": "No line changes.",
  "codingWorkbench.approval.native.edit.notShown":
    "This change cannot be shown, so it cannot be approved. Deny it so Keiko can continue.",
  "codingWorkbench.approval.native.permission.shell": "Shell command",
  "codingWorkbench.approval.native.permission.edit": "File change",
  "codingWorkbench.approval.native.permission.write": "File change",
  "codingWorkbench.approval.native.permission.patch": "File change",
  "codingWorkbench.approval.native.permission.webfetch": "Web fetch",
  "codingWorkbench.approval.native.permission.websearch": "Web search",
  "codingWorkbench.approval.native.permission.execute": "Code Mode script",
  "codingWorkbench.approval.native.permission.worktree": "New task workspace",
  "codingWorkbench.approval.native.permission.worktreeRemove": "Delete a worktree folder",
  "codingWorkbench.approval.native.permission.jira": "Jira change",
  "codingWorkbench.approval.native.permission.githubReview": "Publish this review?",
  "codingWorkbench.approval.native.permission.githubReply": "Publish this reply?",
  "codingWorkbench.approval.native.permission.githubThread": "Resolve review thread",
  "codingWorkbench.approval.native.permission.schedule": "Scheduled continuation",
  "codingWorkbench.approval.native.permission.mcp": "MCP action",
  "codingWorkbench.approval.native.permission.other": "Native action",
  "codingWorkbench.approval.native.label.native-shell": "Native shell command",
  "codingWorkbench.approval.native.label.native-edit": "Native file change",
  "codingWorkbench.approval.native.label.native-egress": "Native internet access",
  "codingWorkbench.approval.native.label.native-execute": "Native Code Mode script",
  "codingWorkbench.approval.native.label.native-read": "Native read",
  "codingWorkbench.approval.native.label.native-mcp": "Native MCP action",
  "codingWorkbench.approval.native.label.native-schedule": "Native schedule",
  "codingWorkbench.approval.evidenceRequired":
    "Approval stays unavailable until what this request would touch has loaded. Retry that read, or deny the request.",
  "codingWorkbench.approval.approve": "Allow once",
  "codingWorkbench.approval.deny": "Deny",
  "codingWorkbench.changesetReview.eyebrow": "Change review",
  "codingWorkbench.changesetReview.title": "Review the proposed file change",
  "codingWorkbench.changesetReview.help":
    "The task paused so you can confirm this exact change before it is written.",
  "codingWorkbench.changesetReview.empty": "No reviewable change was produced.",
  "codingWorkbench.changesetReview.approve": "Apply change",
  "codingWorkbench.changesetReview.deny": "Reject change",
  "codingWorkbench.changesetReview.retry": "Try again",
  "codingWorkbench.changesetReview.deliveryFailed":
    "Could not confirm this decision with the run. Try again.",
  "codingWorkbench.changesetReview.deliveryFailedCode":
    "Could not confirm this decision with the run ({code}). The change was not written — try again.",
  "codingWorkbench.recovery.openAction":
    "This action was still open when the run ended: {action}. Check its result first. Keiko never sends it again by itself.",
  "codingWorkbench.recovery.settled": "All actions of this run had finished.",
  "codingWorkbench.recovery.goOn":
    "Your changes so far stay in the folder. You can go on right away: your next message starts a new run.",
  "codingWorkbench.recovery.programsTitle": "A program of this run may still be running",
  "codingWorkbench.recovery.resultStands":
    "The result of the run stands and you can go on right away.",
  "codingWorkbench.recovery.programsOpen":
    "Keiko could not confirm that all programs of this run have ended, so one of them may still change files in this folder. A new worktree keeps your next task apart.",
  "codingWorkbench.recovery.close": "Close note",
  "codingWorkbench.recovery.title": "The run was interrupted",
  "codingWorkbench.recovery.summary":
    "Keiko does not know whether the last action went through, for example a change in Jira or an edit to files. Check the result there first. Keiko never sends it again by itself.",
  "codingWorkbench.recovery.retry": "Retry as a fresh run",
  "codingWorkbench.recovery.retryPending": "Starting a fresh run…",
  "codingWorkbench.recovery.cancelRetry": "Cancel retry",
  "codingWorkbench.recovery.newTask": "Start a new task",
  "codingWorkbench.recovery.retryUnavailable":
    "Keiko can no longer read the settings this run started with, so it cannot be repeated from here.",
  "codingWorkbench.recovery.observedNoAction":
    "Keiko’s activity record shows no action had started.",
  "codingWorkbench.recovery.retryMode": "Retry uses the mode {mode}.",
  "codingWorkbench.recovery.retryConnectors": "Access from the previous run includes {access}.",
  "codingWorkbench.recovery.retryJiraPod": "the selected Jira Pod",
  "codingWorkbench.recovery.retryGitHubPod": "the selected GitHub Pod",
  "codingWorkbench.recovery.retryKnowledgePods": "the selected Knowledge scopes",
  "codingWorkbench.recovery.retryMcpAll": "all enabled MCP servers",
  "codingWorkbench.recovery.retryMcpSelected": "selected MCP servers ({count})",
  "codingWorkbench.recovery.retryMemoryOn": "Project Memory is enabled.",
  "codingWorkbench.recovery.retryMemoryOff": "Project Memory is disabled.",
  "codingWorkbench.recovery.retryChangeSelection": "Start a new task to change the selection.",
  "codingWorkbench.recovery.retryHint":
    "To try the task again as a fresh run, describe it in the box below. A retry uses the connectors and Memory choice this run started with; to choose others, start a new task.",
  "codingWorkbench.header.notReady": "Not ready to start",
  "codingWorkbench.header.readyEvaluation": "Start — unverified evaluation runtime",
  "codingWorkbench.runState.idle": "Ready to start",
  "codingWorkbench.runState.unavailable": "Runtime unavailable",
  "codingWorkbench.runState.starting": "Starting",
  "codingWorkbench.runState.ready": "Runtime ready",
  "codingWorkbench.runState.running": "Running",
  "codingWorkbench.runState.paused": "Paused",
  "codingWorkbench.runState.awaiting-approval": "Approval required",
  "codingWorkbench.runState.stopping": "Stopping",
  "codingWorkbench.runState.succeeded": "Succeeded",
  "codingWorkbench.runStatus.finished": "Run finished",
  "codingWorkbench.runStatus.missedStep": "Done, one step is still open",
  "codingWorkbench.runStatus.missedSteps": "Done, {count} steps are still open",
  "codingWorkbench.runState.failed": "Failed",
  "codingWorkbench.runState.cancelled": "Stopped",
  "codingWorkbench.runState.taken-over": "Taken over",
  "codingWorkbench.runState.recovery-required": "Interrupted",
  "codingWorkbench.runStatus.memoryWait.memory-pressure":
    "Little memory is free. The run starts as soon as there is enough, after one minute at the latest. Closing other apps helps, or cancel.",
  "codingWorkbench.runStatus.memoryWait.os-memory-pressure":
    "The operating system reports memory pressure. Keiko will keep checking. Closing other apps can help.",
  "codingWorkbench.runStatus.memoryWait.in-flight-starts":
    "Waiting for other runs to finish starting.",
  "codingWorkbench.runStatus.memoryWait.observation-unavailable":
    "Available memory could not be measured. Keiko tries again and starts the run after one minute at the latest.",
  "codingWorkbench.runStatus.elapsed": "Elapsed {duration}",
  "codingWorkbench.runStatus.duration": "Took {duration}",
  "codingWorkbench.runStatus.duration.seconds": "{seconds} s",
  "codingWorkbench.runStatus.duration.minutes": "{minutes} min {seconds} s",
  "codingWorkbench.runStatus.duration.hours": "{hours} h {minutes} min",
  "codingWorkbench.runStatus.phase.model": "Waiting for the model",
  "codingWorkbench.runStatus.nativeRetry": "OpenCode attempt {attempt} scheduled for {scheduledAt}",
  "codingWorkbench.runStatus.phase.subagents": "Waiting for {count} subagents",
  "codingWorkbench.runStatus.phase.subagents.one": "Waiting for 1 subagent",
  "codingWorkbench.runStatus.phase.mcp": "Waiting for {count} MCP servers to start",
  "codingWorkbench.runStatus.phase.mcp.one": "Waiting for 1 MCP server to start",
  "codingWorkbench.runStatus.phase.gateway": "Model gateway unavailable, retrying",
  "codingWorkbench.runStatus.phase.verifier": "Running a verifier",
  "codingWorkbench.runStatus.phase.tool": "Running a tool",
  "codingWorkbench.runStatus.phase.decision": "Waiting for your decision",
  "codingWorkbench.runStatus.readiness": "Readiness details",
  "codingWorkbench.runStatus.agent.plan": "Plan agent",
  "codingWorkbench.unprotectedChoice.run.title": "Run without the Windows sandbox?",
  "codingWorkbench.unprotectedChoice.run.blocked":
    "keiko-runtime-supervisor.exe doesn’t start on this computer, so the run would have your account’s file and network access. Your mode still applies. A yes holds for every run in every window until Keiko is started again. If the file is blocked, your IT team can allow it.",
  "codingWorkbench.unprotectedChoice.run.unanswered":
    "The check of keiko-runtime-supervisor.exe got no answer within a minute, so the run would have your account’s file and network access. Your mode still applies. A yes holds for every run in every window until Keiko is started again. If the program still answers correctly, later starts use the sandbox.",
  "codingWorkbench.unprotectedChoice.check.title":
    "Run project checks without the Windows sandbox?",
  "codingWorkbench.unprotectedChoice.check.blocked":
    "This computer doesn’t start the program that isolates project checks, so they would have your account’s file and network access. A yes holds for all project checks in every window until Keiko is started again. The run waits for your answer.",
  "codingWorkbench.unprotectedChoice.check.unanswered":
    "The start check of the program that isolates project checks got no answer within a minute, so they would have your account’s file and network access. A yes holds for all project checks in every window until Keiko is started again. The run waits for your answer.",
  "codingWorkbench.unprotectedChoice.lost": "Your answer didn’t reach Keiko. Please answer again.",
  "codingWorkbench.unprotectedChoice.late.title": "A project check had already started",
  "codingWorkbench.unprotectedChoice.late.body":
    "Another window allowed it before your answer, so your no didn’t stop it. It started with your account’s file and network access. No further project check of this run starts without the Windows sandbox.",
  "codingWorkbench.unprotectedChoice.lostNo.title": "Your no didn’t reach Keiko",
  "codingWorkbench.unprotectedChoice.lostNo.body":
    "If another window allowed it, project checks of this run work without the Windows sandbox and have your account’s file and network access. Send your no again to stop further ones.",
  "codingWorkbench.unprotectedChoice.lostNo.lost": "Your no didn’t get through this time either.",
  "codingWorkbench.unprotectedChoice.lostNo.again": "Send no again",
  "codingWorkbench.unprotectedChoice.allow": "Run without sandbox",
  "codingWorkbench.unprotectedChoice.run.decline": "Don’t start",
  "codingWorkbench.unprotectedChoice.check.decline": "Don’t run",
  "codingWorkbench.protection.windows.title": "This run works without the Windows sandbox",
  "codingWorkbench.protection.windows.body":
    "It has your account’s file and network access, and the mode you chose still applies. If keiko-runtime-supervisor.exe is blocked, your IT team can allow it.",
  "codingWorkbench.protection.windows.detail": String.raw`Keiko’s sandbox helper, keiko-runtime-supervisor.exe, wasn’t available for this run, so the run has the file and network access of your account. Your mode, approvals and the audit trail still apply. You don’t need to do anything. If your organization blocks the helper, your IT team can allow it by the hash of the file, which can change with an update. The file is in the runtime\native folder of the Keiko installation. Keiko starts a checked copy of it from a temporary folder, so a rule for the path isn’t enough.`,
  "codingWorkbench.protection.commands.title": "Commands run without a sandbox on Windows",
  "codingWorkbench.protection.commands.body":
    "The model runs commands with your Windows account’s permissions. The mode you choose still decides when Keiko asks for approval.",
  "codingWorkbench.protection.unanswered.body":
    "The check before starting the sandbox helper got no answer within a minute. The run has your account’s file and network access, and the mode you chose still applies.",
  "codingWorkbench.protection.unanswered.detail": String.raw`Keiko’s check before starting its sandbox helper got no answer within a minute, so the run has the file and network access of your account. Your mode, approvals and the audit trail still apply. You don’t need to do anything: once the helper answers the check correctly, the next run uses the sandbox again. If this stays, ask your IT team whether application control holds back keiko-runtime-supervisor.exe in the runtime\native folder of the Keiko installation, or Windows PowerShell.`,
  "codingWorkbench.protection.macos.title": "The macOS sandbox confines this run",
  "codingWorkbench.protection.macos.body":
    "Keiko can’t independently confirm when the run’s processes end. You don’t need to do anything.",
  "codingWorkbench.protection.link": "How Keiko protects runs",
  "codingWorkbench.protection.newTab": "(opens in a new tab)",
  "codingWorkbench.protection.close": "Close notice",
  "codingWorkbench.runStatus.answeredWithoutTools":
    "The model answered without using any tools. No files were changed and no commands were run.",
  "codingWorkbench.runStatus.stopCause.server-shutdown-waiting":
    "Keiko was closed while this run was waiting for your approval. Check the workspace before you start the task again.",
  "codingWorkbench.runStatus.stopCause.server-shutdown-working":
    "Keiko was closed while this run was working. Changes it had already started may be incomplete. Start the task again to continue.",
  "codingWorkbench.runStatus.verificationGapDetail.unchanged-after-continuation":
    "The check is still failing, and this run did not change it after Keiko asked. It may have been failing before this run started.",
  "codingWorkbench.resourceStatus.unavailable": "Unavailable",
  "codingWorkbench.announcement.runChecking": "Checking the run status.",
  "codingWorkbench.announcement.answerNeeded": "Your answer is needed",
  "codingWorkbench.announcement.noActiveRun": "No active coding run.",
  "codingWorkbench.announcement.setupReady": "Authentication setup plan ready.",
  "codingWorkbench.announcement.setupChecking": "Authentication setup plan checking.",
  "codingWorkbench.announcement.setupUnavailable": "Authentication setup plan unavailable.",
  "codingWorkbench.announcement.modelSource.checking": "Model source checking.",
  "codingWorkbench.announcement.modelSource.refreshFailed": "Model source refresh failed.",
  "codingWorkbench.announcement.modelSource.unavailable": "Model source unavailable.",
  "codingWorkbench.announcement.modelSource.ready": "Model source ready.",
  "codingWorkbench.announcement.modelSource.notSelected": "Model source not selected.",
  "codingWorkbench.announcement.modelSource.notChecked": "Model source not checked.",
  "codingWorkbench.announcement.workspace.checking": "Workspace checking.",
  "codingWorkbench.announcement.workspace.refreshFailed": "Workspace refresh failed.",
  "codingWorkbench.announcement.workspace.unavailable": "Workspace unavailable.",
  "codingWorkbench.announcement.workspace.ready": "Workspace ready.",
  "codingWorkbench.announcement.workspace.notSelected": "Workspace not selected.",
  "codingWorkbench.announcement.workspace.notChecked": "Workspace not checked.",
  "codingWorkbench.announcement.runtime.checking": "Runtime checking.",
  "codingWorkbench.announcement.runtime.refreshFailed": "Runtime refresh failed.",
  "codingWorkbench.announcement.runtime.unavailable": "Runtime unavailable.",
  "codingWorkbench.announcement.runtime.ready": "Runtime ready.",
  "codingWorkbench.announcement.runtime.notSelected": "Runtime not selected.",
  "codingWorkbench.announcement.runtime.notChecked": "Runtime not checked.",
  "codingWorkbench.announcement.runtime.evaluation":
    "Runtime available as an unverified evaluation runtime. Platform signature unconfirmed.",
  "codingWorkbench.announcement.authenticationNotSelected":
    "Subscription authentication not selected.",
  "codingWorkbench.announcement.authenticationChecking": "Authentication checking.",
  "codingWorkbench.announcement.authenticationUnavailable": "Authentication unavailable.",
  "codingWorkbench.announcement.authenticationReady": "Authentication ready.",
  "codingWorkbench.announcement.authenticationRequired": "Authentication required.",
  "codingWorkbench.announcement.authenticationNotChecked": "Authentication not checked.",
  "codingWorkbench.event.runtime-started": "Runtime started",
  "codingWorkbench.event.runtime-stopped": "Runtime stopped",
  "codingWorkbench.event.runtime-health": "Runtime health changed",
  "codingWorkbench.event.task-submitted": "Task submitted",
  "codingWorkbench.event.observation-streamed": "Runtime observation",
  "codingWorkbench.event.permission-requested": "Permission requested",
  "codingWorkbench.event.diff-summarized": "Diff summarized",
  "codingWorkbench.event.verification-summarized": "Verification summarized",
  "codingWorkbench.event.artifact-produced": "Artifact produced",
  "codingWorkbench.event.research-performed": "Research performed",
  "codingWorkbench.event.skill-invoked": "Skill invoked",
  "codingWorkbench.event.child-run-started": "Child agent started",
  "codingWorkbench.event.child-run-completed": "Child agent completed",
  "codingWorkbench.event.operator-decision": "Your decision needed",
  "codingWorkbench.event.failure-redacted": "Failure reported",
  "codingWorkbench.event.native-retry-changed": "OpenCode retry state updated",
  "codingWorkbench.event.native-subagents-changed": "Subagent activity updated",
  "codingWorkbench.event.native-mcp-starting-changed": "MCP server start updated",
  "codingWorkbench.event.native-agent-models-refused": "Agent model settings not used",
  "codingWorkbench.event.native-project-agents-refused":
    "Not everything from the project is offered",
  "codingWorkbench.projectItems.unsupported":
    "Not offered in this run. {items} You can include the instructions you need in the task.",
  "codingWorkbench.projectItems.agent": "Agents: {names}.",
  "codingWorkbench.projectItems.command": "Commands: {names}.",
  "codingWorkbench.projectItems.skill": "Skills: {names}.",
  "codingWorkbench.projectAgents.restriction":
    "Not offered in this run: {names}. The project's agent sets its own permission or tool rules, which Keiko cannot apply. To use it, remove those settings from the agent; the run's mode then decides what it may do.",
  "codingWorkbench.projectAgents.reserved-name":
    "Not used in this run: {names}. The name is reserved. To use your agent, give it another name in the project.",
  "codingWorkbench.projectAgents.invalid-name":
    "Not offered in this run: {names}. An agent's name starts with a letter and can use lowercase letters, digits and single hyphens, up to 48 characters. Rename it in the project.",
  "codingWorkbench.projectAgents.limit":
    "Not offered in this run: {names}. A run takes only a limited number and size of project agents. Remove ones you do not need.",
  "codingWorkbench.projectAgents.unreadable":
    "Not offered in this run: {names}. Keiko could not read the agent's definition or the project's OpenCode configuration (opencode.json or opencode.jsonc). Check them in the project, then start a new task.",
  "codingWorkbench.agentModels.replaced":
    "These agents run on another model because Keiko has no active coding model of the name they ask for: {agents}. Activate the model in Settings, or give the agent one that Keiko has, then start a new task.",
  "codingWorkbench.agentModels.item": "{agent} (asks for {wanted}, runs on {used})",
  "codingWorkbench.agentModels.unreadableModel": "an unreadable model name",
  "codingWorkbench.agentModels.unusualModel": "another model",
  "codingWorkbench.event.agentModelsRefused":
    "{count} agent model settings in the configuration were not used: either an agent name is invalid, or this run does not have the agent.",
  "codingWorkbench.event.agentModelsRefused.one":
    "1 agent model setting in the configuration was not used: either the agent name is invalid, or this run does not have the agent.",
  "codingWorkbench.event.model-gateway-retrying": "Model gateway unavailable, retrying",
  "codingWorkbench.event.model-gateway-recovered": "Model gateway answered again",
  "codingWorkbench.event.model-gateway-retry-stopped": "Model gateway retry stopped",
  "codingWorkbench.event.detail": "Seq. {sequence} · Rev. {revision}",
  "codingWorkbench.event.detailFailure": "Seq. {sequence} · Rev. {revision} · Failure: {failure}",
  "codingWorkbench.event.failure.edits-blocked": EDITS_BLOCKED,
  "codingWorkbench.event.failure.edit-retries-exhausted":
    "Keiko stopped the run because the model's edits were refused several times in a row, for example because they no longer matched the file. Start the task again, rephrase or split it, or choose another model; your changes so far stay in the task workspace.",
  "codingWorkbench.event.failure.authority-budget-exceeded":
    "Keiko ended the run because its budget of tool calls or changed bytes was used up and the model kept asking for more. This is a limit, not an error. Your changes so far stay in the task workspace: start the task again as a new run, which gets a fresh budget, or split it into smaller tasks.",
  "codingWorkbench.event.failure.runtime":
    "The run ended unexpectedly after the actions shown above. Your changes so far are still there. Send your next message to continue. If it happens again, create an error report below and pass it to your support.",
  "codingWorkbench.event.failure.invalid-intent":
    "Keiko refused the task before it ran, for example because a file you referenced with @ is missing, outside the workspace or protected, because an attached file is not an image or PDF the selected model accepts, or because the slash command is not available. Check the referenced and attached files and the command, then start the task again.",
  "codingWorkbench.event.failure.workspace-unqualified":
    "Keiko blocks work in this folder to protect its own installation. Choose a project folder outside the Keiko installation, then start the task again.",
  "codingWorkbench.event.failure.runtime-supervisor-grants-acl":
    "Keiko could not start the coding run on this Windows computer because Windows did not allow Keiko to use its own folder. Move or copy the Keiko folder into a folder that belongs to you, for example inside your own user folder, then start the task again. If that is not possible, ask your administrator.",
  "codingWorkbench.event.failure.runtime-supervisor-grants-directory":
    "Keiko could not start the coding run on this Windows computer because it could not open a folder it needs. Make sure the Keiko folder still exists and sits in a folder that belongs to you, for example inside your own user folder, then start the task again. If that does not help, ask your administrator.",
  "codingWorkbench.event.failure.runtime-supervisor-grants-capability":
    "Keiko could not start the coding run on this Windows computer because Windows did not let the run read the task folder. Check that the folder still exists on a drive of this computer and that you may open it, then start the task again. If that does not help, ask your administrator.",
  "codingWorkbench.event.failure.runtime-supervisor-gateway-connect":
    "Keiko could not start the coding run on this Windows computer because the Windows service it needs for coding runs did not answer. Select Repair at the top of the Coding Workbench if it is offered, then start the task again. If that does not help, ask your administrator.",
  "codingWorkbench.event.failure.runtime-supervisor-gateway-admit":
    "Keiko could not start the coding run on this Windows computer because the Windows service it needs for coding runs did not accept it. Select Repair at the top of the Coding Workbench if it is offered, then start the task again. If that does not help, ask your administrator.",
  "codingWorkbench.event.failure.runtime-supervisor-no-desktop":
    "Keiko could not start the coding run on this Windows computer because Keiko was not started in a signed-in desktop session, for example over a remote shell or as a service. Start Keiko on the desktop of a signed-in Windows user, then start the task again.",
  "codingWorkbench.event.failure.runtime-supervisor-image-path":
    "Keiko could not start the coding run on this Windows computer because the path of Keiko's folder is too long. Move the Keiko folder to a shorter path, for example directly below your user folder, then start Keiko and the task again.",
  "codingWorkbench.event.failure.runtime-supervisor-refused":
    "Keiko couldn’t start the coding task on this Windows computer. Ask your IT team to check whether application control allows Keiko to start OpenCode, then try again.",
  "codingWorkbench.event.failure.runtime-path-lookup-denied":
    "Windows denied a folder lookup needed to start the coding run on this Windows computer. Create an error report below and share it with your support team.",
  "codingWorkbench.event.failure.generic":
    "This step could not be completed. Try again. If the error recurs, create an error report below and pass it to your support.",
  "codingWorkbench.event.failure.envelope-duration-exhausted":
    "The run used up its time limit, how long one run may work, so it ended before the task was done. This is a limit, not an error. Your changes so far stay in the task workspace: start the task again as a new run, which gets a fresh time limit, or split the task into smaller ones. The limit is set with KEIKO_CODING_RUNTIME_MAX_DURATION_MINUTES, up to 480 minutes, which is also the default. Keiko reads the setting only when it starts: restart Keiko after changing it.",
  "codingWorkbench.event.failure.native-memory-bound":
    "Keiko ended the run because its processes reached the memory limit.",
  "codingWorkbench.event.failure.native-process-bound":
    "Keiko ended the run because it reached the maximum number of running processes.",
  "codingWorkbench.event.failure.native-resource-monitor-unavailable":
    "Keiko could not verify resource monitoring for this run.",
  "codingWorkbench.event.failure.session-read-unavailable":
    "The saved session was unavailable. Try the task again.",
  "codingWorkbench.event.failure.session-read-timeout":
    "Loading the saved session took too long. Try the task again.",
  "codingWorkbench.event.failure.session-read-incomplete":
    "Keiko received an incomplete response while loading the saved session. Try the task again.",
  "codingWorkbench.event.failure.session-read-invalid":
    "Keiko received an invalid response while loading the saved session. Try the task again.",
  "codingWorkbench.event.failure.session-read-oversized":
    "The response for the saved session was too large to load. Start a new task.",
  "codingWorkbench.event.failure.output-limit-reached":
    "The model used up the output allowance of one step, usually by thinking at length, before it answered or used a tool, so Keiko ended the run. Your changes so far stay in the task workspace. Start the task again or split it into smaller steps. If it happens again, choose another model or ask your administrator to raise the model's output limit.",
  "codingWorkbench.event.failure.output-exhausted-repeated":
    "The run ended because the model used its whole output budget again without calling a tool or answering, even after a repair attempt. The model usually spends that budget on reasoning. Have the gateway declare a larger max_output_tokens for this model, or choose a model with a smaller reasoning share, then start the task again; your changes so far stay in the task workspace.",
  "codingWorkbench.event.stopped":
    "This run was stopped. Nothing failed, and your changes so far stay in the task workspace.",
  "codingWorkbench.event.failure.provider-unavailable":
    "The model could not be reached, even after several tries. Check that the model gateway is running, then start the task again. Your changes are kept. An administrator can lengthen the wait with the gateway setting codingOutageWindowMs.",
  "codingWorkbench.event.failure.model-turn-failed":
    "The run ended because its last model step failed. Start the task again; your changes so far stay in the task workspace.",
  "codingWorkbench.event.failure.verification-not-evidenced":
    "The change is not fully checked: a check failed, did not run, or ran before the last change. Look at the latest check, then check again.",
  "codingWorkbench.event.failure.verificationGap.no-check-run":
    "No check ran after the last change. Let Keiko check it, or say in the message field which check to run.",
  "codingWorkbench.event.failure.verificationGap.check-failed":
    "A check failed after the last change. Let Keiko fix the cause, or describe the fix in the message field.",
  "codingWorkbench.event.failure.verificationGap.check-not-started":
    "The check could not be carried out. The step above names the reason. Once it is solved, check again.",
  "codingWorkbench.event.failure.verificationGap.budget-exhausted":
    "The run used up its budget before the check. Start again to check the change.",
  "codingWorkbench.event.runFailed": "Coding run failed",
  "codingWorkbench.event.turnFailure.provider-failed":
    "The model provider rejected this turn. Check the selected model's gateway configuration and readiness, then retry.",
  "codingWorkbench.event.turnFailure.stream-incomplete":
    "The model response stream stopped before the turn completed. Check provider connectivity and retry.",
  "codingWorkbench.event.turnFailure.turn-rejected":
    "The model or a Workbench guard rejected this turn. Check the run's gateway and authority diagnostics for the cause, then adjust the model, task, or permissions before retrying.",
  "codingWorkbench.event.turnFailure.output-exhausted":
    "The model used its whole output budget before producing an answer, usually on reasoning. Have the gateway declare a larger max_output_tokens for this model, or choose a model with a smaller reasoning share, then retry.",
  "codingWorkbench.event.turnFailure.empty-answer":
    "The model finished this turn without any text or tool call. The provider answered, so this is not a connection problem. Retry the turn; if it repeats, rephrase the task or choose another model.",
  "codingWorkbench.event.turnFailure.invalid-tool-call":
    "The model made no valid tool call on any attempt: it either sent arguments that do not match the tool or wrote the call as plain text. The provider answered, so this is not a connection problem. Retry the turn; if it repeats, rephrase the task or choose another model.",
  "codingWorkbench.event.turnFailure.context-overflow":
    "The conversation was too long for this model. Start a new coding task, shorten the task or its attachments, or choose a model with a larger context window.",
  "codingWorkbench.event.turnCause.context-overflow":
    "The conversation is too long for this model.",
  "codingWorkbench.event.turnCause.provider-failed":
    "The model gateway did not complete this step.",
  "codingWorkbench.event.turnCause.stream-incomplete":
    "The model response stream ended before this step completed.",
  "codingWorkbench.event.turnCause.turn-rejected":
    "The model or a Workbench guard did not accept this step.",
  "codingWorkbench.event.turnCause.output-exhausted":
    "The model used its output budget before completing this step.",
  "codingWorkbench.event.turnCause.empty-answer":
    "The model ended this step without an answer or tool call.",
  "codingWorkbench.event.turnCause.invalid-tool-call":
    "The model did not produce a valid tool call for this step.",
  "codingWorkbench.event.turnProgress.active": "The run is still active.",
  "codingWorkbench.event.turnProgress.gateway-retrying":
    "Keiko is retrying the model gateway automatically.",
  "codingWorkbench.verification.result": "{verifier}: {status}",
  "codingWorkbench.verification.resultScriptChanged":
    "{verifier}: {status} (script definition differed from run start)",
  "codingWorkbench.verification.verifier.test": "Tests",
  "codingWorkbench.verification.verifier.targeted-test": "Targeted tests",
  "codingWorkbench.verification.verifier.typecheck": "Type check",
  "codingWorkbench.verification.verifier.lint": "Lint",
  "codingWorkbench.verification.verifier.build": "Build",
  "codingWorkbench.verification.status.passed": "Passed",
  "codingWorkbench.verification.status.failed": "Failed",
  "codingWorkbench.verification.status.partial": "Partial",
  "codingWorkbench.verification.status.notRun": "Not run",
  "codingWorkbench.verification.status.incomplete": "Incomplete",
  "codingWorkbench.verification.checks":
    "Checks: {passed} passed, {failed} unsuccessful, {skipped} skipped",
  "codingWorkbench.verification.checksWithBlocked":
    "Checks: {passed} passed, {failed} unsuccessful, {blocked} blocked, {skipped} skipped",
  "codingWorkbench.verification.duration": "Duration: {duration}",
  "codingWorkbench.activity.readBytes": "Read: {bytes} bytes",
  "codingWorkbench.activity.readFacts": "Read: {bytes} bytes · Whole file: {lines} lines",
  "codingWorkbench.activity.returnedPaths": "Returned paths: {count}",
  "codingWorkbench.activity.memoryRecallCount": "Memories returned: {count}.",
  "codingWorkbench.activity.memoryRecallNone": "No memory was returned.",
  "codingWorkbench.activity.editBusy":
    "The file is busy. Close any other program using the file, then try again.",
  "codingWorkbench.activity.editUnknown":
    "The edit failed. Close any other program using the file, check write access and try again.",
  "codingWorkbench.activity.editRefusalNotUtf8":
    "The file was left unchanged because it is not saved as UTF-8 text. Check its encoding.",
  "codingWorkbench.activity.editRefusal.DIRTY":
    "The file has unsaved changes. Save it before continuing.",
  "codingWorkbench.activity.editRefusal.VERSION_MISMATCH":
    "The file changed since the last read. Ask Keiko to read it again.",
  "codingWorkbench.activity.editRefusal.CONTENT_HASH_MISMATCH":
    "The file changed since the last read. Ask Keiko to read it again.",
  "codingWorkbench.activity.editRefusal.NO_ACTIVE_SESSION":
    "No Workbench is connected for this run. Reopen this task and keep it open.",
  "codingWorkbench.activity.editRefusal.NO_ACTIVE_BRIDGE":
    "The Workbench disconnected. Reopen this task and keep it open.",
  "codingWorkbench.activity.editRefusal.INVALID_EDITS":
    "The change did not fit the file. Request a revised proposal.",
  "codingWorkbench.activity.editRefusal.OUT_OF_SCOPE":
    "This task cannot change the file. Check the selected folder and permissions.",
  "codingWorkbench.activity.editRefusal.DECOMPOSE_PER_ROOT":
    "The change spans folders. Request a separate edit for each folder.",
  "codingWorkbench.activity.editRefusal.PRECONDITION_REQUIRED":
    "The file version was missing. Ask Keiko to read the file first.",
  "codingWorkbench.activity.editRefusal.POLICY_DENIED":
    "Keiko blocked this edit. Check the task permissions.",
  "codingWorkbench.activity.editRefusal.APPROVAL_REQUIRED":
    "This edit needs approval. Request a new proposal for review.",
  "codingWorkbench.activity.editRefusal.TIMED_OUT":
    "The editor did not respond in time. Check the files before continuing.",
  "codingWorkbench.activity.editRefusal.QUEUE_FULL":
    "The review queue is full. Finish the pending reviews first.",
  "codingWorkbench.activity.editRefusal.CANCELLED": `The edit was cancelled. Check the files before continuing. ${FOLDER_CLEANUP}`,
  "codingWorkbench.activity.editRefusal.PROVIDER_UNAVAILABLE":
    "The editor is unavailable. Reopen this task and check the files.",
  "codingWorkbench.activity.editRefusal.UNSUPPORTED_OPERATION":
    "The editor cannot make this change. Check the requested operation.",
  "codingWorkbench.activity.editRefusal.LIMIT_EXCEEDED":
    "The edit was too large. Request smaller changes.",
  "codingWorkbench.activity.editRefusal.DUPLICATE_ACTION":
    "This edit was already requested. Check the earlier result.",
  "codingWorkbench.activity.editRefusal.MUTATION_IN_FLIGHT":
    "Another edit is pending. Wait for its result.",
  "codingWorkbench.activity.editRefusal.RESPONSE_TOO_LARGE":
    "The editor response was too large. Check the files before continuing.",
  "codingWorkbench.activity.editRefusal.TRANSPORT_FAILURE":
    "The connection to the editor failed. Check the files before continuing.",
  "codingWorkbench.activity.editRefusal.REDIRECT_BLOCKED":
    "Keiko blocked a redirect from the editor. Check the files before continuing.",
  "codingWorkbench.activity.editRefusal.EDIT_SESSION_LOOKUP_FAILED":
    "Keiko could not check the editor session. No edit was submitted. Reopen this task.",
  "codingWorkbench.activity.editRefusal.EDIT_TRANSPORT_ERROR":
    "Keiko could not reach the editor. Check the files before continuing.",
  "codingWorkbench.activity.editRefusal.EDIT_PREPARE_FAILED":
    "The edit could not be prepared. Check the proposed changes.",
  "codingWorkbench.activity.editRefusal.WORKSPACE_ACCESS_LOST":
    "Keiko lost access to the folder. Reconnect it to continue.",
  "codingWorkbench.activity.editRefusal.EDIT_ROLLBACK_INCOMPLETE":
    "Some files could not be restored. Review the workspace before continuing.",
  "codingWorkbench.activity.editRefusal.EDIT_IDENTITY_MISMATCH":
    "The edit did not match this run or session. Reopen this task.",
  "codingWorkbench.activity.editRefusal.EDIT_LEASE_REFUSED":
    "Write permission was missing. Check this task's permissions.",
  "codingWorkbench.activity.editRefusal.EDIT_WORKSPACE_UNAVAILABLE":
    "The workspace folder is unavailable. Reconnect it to continue.",
  "codingWorkbench.activity.editRefusal.EDIT_OUTSIDE_WORKSPACE":
    "The file is outside the workspace. Check the selected folder.",
  "codingWorkbench.activity.editRefusal.EDIT_REVIEW_REQUIRED":
    "The change needs approval and was not queued. Request a new proposal for review.",
  "codingWorkbench.activity.editRefusal.EDIT_WRITE_BUSY":
    "Another change is still being written. Wait for it to finish.",
  "codingWorkbench.activity.editRefusal.EDIT_VALIDATION_FAILED":
    "The final check rejected the edit. Review the current files.",
  "codingWorkbench.activity.editOpenFile":
    "Keiko changed no files. The file is open in another program. Close it there before retrying.",
  "codingWorkbench.activity.retained.inFolder":
    "Some files could not be restored. Keiko kept your original file as {name} in the folder {folder}. Copy back what is missing before you delete it. Other files named “.keiko-remove…” can be originals too.",
  "codingWorkbench.activity.retained.inProject":
    "Some files could not be restored. Keiko kept your original file as {name} in this project. Copy back what is missing before you delete it. Other files named “.keiko-remove…” can be originals too.",
  "codingWorkbench.activity.leftover.edit": "Keiko changed no files.",
  "codingWorkbench.activity.leftover.read": "Keiko didn’t read the file.",
  "codingWorkbench.activity.leftover.inFolder":
    "An earlier edit left the temporary file {name} in the folder {folder}, and Keiko can’t remove it yet.",
  "codingWorkbench.activity.leftover.inProject":
    "An earlier edit left the temporary file {name} in this project, and Keiko can’t remove it yet.",
  "codingWorkbench.activity.leftover.next":
    "Close other programs that use its folder, then ask Keiko to try again. If this comes back, save a copy of the temporary file elsewhere, then delete the temporary file.",
  "codingWorkbench.activity.editOpenFileRestored":
    "Keiko restored the files. The file is open in another program. Close it there before retrying.",
  "codingWorkbench.activity.editRefusal.EDIT_WRITE_NOT_APPLIED":
    "Keiko changed no files. Check folder access and whether another app has a file open.",
  "codingWorkbench.activity.editRefusal.EDIT_LEASE_ROLLED_BACK":
    "Write permission ended. Keiko restored the files. Check access.",
  "codingWorkbench.activity.editRefusal.EDIT_CANCELLED_ROLLED_BACK": `Edit cancelled. Keiko restored the files. Check them before continuing. ${FOLDER_CLEANUP}`,
  "codingWorkbench.activity.editRefusal.EDIT_WRITE_ROLLED_BACK":
    "Writing failed. Keiko restored the previous files. Review them before continuing.",
  "codingWorkbench.activity.editRefusal.EDIT_COMMIT_FAILED":
    "Keiko could not save the changes together. Check the files.",
  "codingWorkbench.activity.editRefusal.EDIT_RESULT_UNAVAILABLE":
    "Keiko could not confirm whether the edit took effect. Check the files.",
  "codingWorkbench.activity.editRefusal.EDIT_REVIEW_FAILED":
    "The review failed without a clear result. Check the files.",
  "codingWorkbench.activity.editPrepare.workspace-access-lost":
    "Keiko lost access to the folder. Reconnect it to continue.",
  "codingWorkbench.activity.editPrepare.cancelled":
    "Edit preparation was cancelled. Check the task before continuing.",
  "codingWorkbench.activity.editPrepare.guard-denied":
    "This run can no longer edit files. Check its permissions.",
  "codingWorkbench.activity.editPrepare.changeset-invalid":
    "The proposed changes were invalid. Request a revised proposal.",
  "codingWorkbench.activity.editPrepare.binding-unavailable":
    "Keiko could not link the edit to this run and workspace. Reopen this task.",
  "codingWorkbench.activity.editPrepare.editor-context-unavailable":
    "Keiko could not link the edit to this run and workspace. Reopen this task.",
  "codingWorkbench.activity.editPrepare.lease-unavailable":
    "Keiko could not obtain write permission. Check this task's permissions.",
  "codingWorkbench.activity.editPrepare.replacement-read-failed":
    "Keiko could not read the file. Check the file and permissions.",
  "codingWorkbench.activity.editRead.unsupported-platform":
    "The file reader does not support this platform. Check the file manually.",
  "codingWorkbench.activity.editRead.workspace-unavailable":
    "The folder is unavailable. Reconnect it to continue.",
  "codingWorkbench.activity.editRead.artifact-unverified":
    "Keiko could not verify the file reader. Check the installation.",
  "codingWorkbench.activity.editRead.busy":
    "The file reader was busy. Wait for the current read to finish.",
  "codingWorkbench.activity.editRead.cancelled":
    "The read was cancelled. Check the task before continuing.",
  "codingWorkbench.activity.editRead.timeout":
    "The file read timed out. Check that the file is accessible.",
  "codingWorkbench.activity.editRead.process-failed":
    "The file reader stopped unexpectedly. Check the installation.",
  "codingWorkbench.activity.editRead.protocol-invalid":
    "The file reader returned an invalid response. Check the installation.",
  "codingWorkbench.activity.editRead.denied":
    "Read access to the file was denied. Check its permissions.",
  "codingWorkbench.activity.editRead.not-found":
    "The file was not found. Check the selected folder and filename.",
  "codingWorkbench.activity.editRead.not-text": "The file is not UTF-8 text. Check its encoding.",
  "codingWorkbench.activity.editRead.too-large":
    "The file exceeds the read limit. Check it manually.",
  "codingWorkbench.activity.editRead.unstable":
    "The file changed during the read. Wait until saving finishes.",
  "codingWorkbench.activity.editRead.exception":
    "A read error interrupted the edit. Check the file manually.",
  "codingWorkbench.activity.editRead.postflight-refused":
    "The check after reading failed. Check the file and permissions.",
  "codingWorkbench.activity.editRead.preflight-refused":
    "The check before reading failed. Check the file and permissions.",
  "codingWorkbench.activity.editRead.response-too-large":
    "The file reader returned too much data. Check the file manually.",
  "codingWorkbench.activity.editRefusal.EDIT_MUTATION_FAILED":
    "The edit failed. Check the files before continuing.",
  "codingWorkbench.activity.editRefusal.ci-observation-required":
    "This change needs the latest CI result. Check that result first.",
  "codingWorkbench.activity.affectedFile": "Affected file: {path}",
  "codingWorkbench.activity.failureOrigin.keiko-refused": "Blocked by Keiko",
  "codingWorkbench.activity.failureOrigin.approval-declined": "Declined by you",
  "codingWorkbench.activity.failureOrigin.approval-expired": "Not decided in time",
  "codingWorkbench.activity.failure.not-run": "Keiko did not run this step.",
  "codingWorkbench.activity.failureOrigin.command-failed": "Command failed",
  "codingWorkbench.activity.failureOrigin.tool-error": "Tool error",
  "codingWorkbench.activity.failureOrigin.timed-out": "Timed out",
  "codingWorkbench.activity.failureOrigin.invalid-arguments": "Invalid arguments",
  "codingWorkbench.activity.failureOrigin.cancelled": "Stopped",
  "codingWorkbench.activity.failure.command-failed":
    "The command did not finish successfully (exit code {code}).",
  "codingWorkbench.activity.failure.command-failed-unknown":
    "The command did not finish successfully.",
  "codingWorkbench.activity.failure.tool-error": "The tool could not complete this step.",
  "codingWorkbench.activity.failure.keiko-refused": "Keiko did not allow this step.",
  "codingWorkbench.activity.failure.timed-out": "The command ran out of time.",
  "codingWorkbench.activity.failure.invalid-arguments":
    "The call's arguments could not be read, so the tool did not run.",
  "codingWorkbench.activity.failure.cancelled": "This step was stopped.",
  "codingWorkbench.activity.failure.agentRetries":
    "Keiko sees this result and can continue from it.",
  "codingWorkbench.activity.refusalCause.approval-declined": "You declined it.",
  "codingWorkbench.activity.refusalCause.approval-expired": "Nobody decided in time.",
  "codingWorkbench.runStatus.failedCommands": "{count} commands failed",
  "codingWorkbench.runStatus.failedCommands.one": "1 command failed",
  "codingWorkbench.stream.jumpToLatest": "Jump to latest",
  "codingWorkbench.stream.jumpToLatestNew": "{count} new steps · Jump to latest",
  "codingWorkbench.stream.jumpToLatestNew.one": "1 new step · Jump to latest",
  "codingWorkbench.activity.firstStep.waiting": "Waiting for the model's first step…",
  "codingWorkbench.activity.firstStep.slow": "Still working — the model is slow to answer.",
  "codingWorkbench.activity.failedTimes": "Failed {count} times in this run",
  "codingWorkbench.activity.took": "Took {duration}",
  "codingWorkbench.activity.commandRow.exit": "exit {code}",
  "codingWorkbench.activity.commandRow.lines": "{count} lines",
  "codingWorkbench.activity.commandRow.lines.one": "1 line",
  "codingWorkbench.activity.commandRow.loading": "Loading command …",
  "codingWorkbench.activity.commandRow.unavailable":
    "This call\u2019s command and output are no longer available.",
  "codingWorkbench.activity.commandRow.readFailed":
    "The command and its output could not be loaded.",
  "codingWorkbench.activity.commandRow.retry": "Load again",
  "codingWorkbench.activity.toolDetailReleased": "This window released the tool details.",
  "codingWorkbench.activity.stepRow.unavailable":
    "This step\u2019s details are no longer available.",
  "codingWorkbench.activity.stepRow.readFailed": "This step\u2019s details could not be loaded.",
  "codingWorkbench.activity.commandRow.noOutput": "No output",
  "codingWorkbench.activity.commandRow.error": "Error message",
  "codingWorkbench.activity.commandRow.modelSaw": "Model received {kept} of {total} lines",
  "codingWorkbench.activity.commandRow.modelSawStart": "Model received only the start",
  "codingWorkbench.activity.prompt": "Prompt",
  "codingWorkbench.activity.input": "Input",
  "codingWorkbench.activity.agentMessage": "Message to Keiko",
  "codingWorkbench.activity.subagentReport": "Report",
  "codingWorkbench.activity.output": "Output",
  "codingWorkbench.activity.changeStat": "Lines added: {added}, removed: {removed}",
  "codingWorkbench.activity.diffRegion": "Diff of this file change",
  "codingWorkbench.activity.hiddenLines": "{count} lines hidden",
  "codingWorkbench.activity.hiddenLines.one": "1 line hidden",
  "codingWorkbench.activity.linesShortened": "Long lines were shortened.",
  "codingWorkbench.activity.textShortened": "The text was shortened.",
  "codingWorkbench.activity.detailOmitted": "This call\u2019s details are no longer available.",
  "codingWorkbench.activity.outputShortened.hint":
    "The model saw only the start of this result; the rest was kept out of its context.",
  "codingWorkbench.activity.outputShortened.hintLines":
    "The model saw the first {kept} of {total} lines of this result; the rest was kept out of its context.",
  "codingWorkbench.activity.verification.passed": "The check passed.",
  "codingWorkbench.activity.verification.failed-check": "The check failed.",
  "codingWorkbench.activity.git.prepared": "Prepared here; no further decision is needed.",
  "codingWorkbench.activity.git.waiting-for-approval":
    "Waiting for a decision before this step is carried out.",
  "codingWorkbench.activity.git.verification-failed":
    "Not committed: the verification of the staged change failed. Fix the failing check, verify again, then commit.",
  "codingWorkbench.activity.git.verification-missing":
    "Not committed: no passing verification covers the staged change yet. Verify the staged change, then commit.",
  "codingWorkbench.activity.git.not-staged":
    "Not committed: part of the change is not staged yet. Stage the whole change, verify the staged change, then commit.",
  "codingWorkbench.activity.git.unsaved-changes":
    "Not committed: files open in the editor hold unsaved changes. Save them, verify the staged change, then commit.",
  "codingWorkbench.activity.git.blocked":
    "Not done: Keiko's policy or authority checks refused this step.",
  "codingWorkbench.activity.git.commit-protected-branch":
    "Not done: this run is on a protected branch such as main or dev, and Keiko does not commit there. Use a task branch.",
  "codingWorkbench.activity.git.branch-invalid-name":
    "Not done: that is not a branch name Keiko will create. Use letters, digits, '-', '_', '.' and '/'.",
  "codingWorkbench.activity.git.branch-protected-name":
    "Not done: Keiko never creates a task branch with a protected name such as main or dev.",
  "codingWorkbench.activity.git.branch-exists":
    "Not done: a branch with that name already exists. Keiko never moves, resets or deletes an existing branch.",
  "codingWorkbench.activity.git.branch-not-on-base":
    "Not done: this run is already on a task branch. Keiko only creates a task branch from the base branch.",
  "codingWorkbench.activity.git.branch-not-local-checkout":
    "Not done: Keiko creates a task branch only in a Local checkout, and this workspace is not one.",
  "codingWorkbench.activity.git.branch-executable-filters":
    "Not done: this checkout has executable Git filters, so Keiko will not switch its branch.",
  "codingWorkbench.activity.git.branch-preflight":
    "Not done: Git reports a repository condition that blocks the branch, for example a merge in progress.",
  "codingWorkbench.activity.git.verified-commit-required":
    "Keiko has no verified commit for this run. To publish your own commit, open Git.",
  "codingWorkbench.activity.git.remote-required":
    "This repository has no origin remote. Check the remotes in Git.",
  "codingWorkbench.activity.git.github-origin-required":
    "The origin remote must point to a repository on GitHub or a connected GitHub server.",
  "codingWorkbench.activity.git.github-connection-required":
    "Keiko needs a GitHub connection for this repository.",
  "codingWorkbench.activity.git.changed":
    "Not done: the change or the repository changed after this step was proposed.",
  "codingWorkbench.activity.git.not-done": "Not done: the step failed or its result is uncertain.",
  "codingWorkbench.event.detailOutcome": "Outcome: {outcome}.",
  "codingWorkbench.event.detailUntrustedContent":
    "Untrusted content: the fetched page was quarantined as data, not instructions.",
  "codingWorkbench.outcomeLabel.accepted": "Accepted",
  "codingWorkbench.outcomeLabel.denied": "Denied",
  "codingWorkbench.outcomeLabel.unavailable": "Unavailable",
  "codingWorkbench.outcomeLabel.limit-reached": "Limit reached",
  "codingWorkbench.outcomeLabel.stopped": "Stopped",
  "codingWorkbench.research.chipLabel": "Internet · Research only",
  "codingWorkbench.research.facts": "Research grant facts",
  "codingWorkbench.research.scope": "Scope",
  "codingWorkbench.research.scopeValue": "Public research only",
  "codingWorkbench.research.domains": "Allowed domains",
  "codingWorkbench.research.expiry": "Expires",
  "codingWorkbench.research.revoke": "Revoke",
  "codingWorkbench.research.revoking": "Revoking…",
  "codingWorkbench.research.revokeLabel":
    "Revoke the internet research grant for this run and its child agents",
  "codingWorkbench.skills.summary": "Approved skills ({count})",
  "codingWorkbench.skills.ready": "Ready",
  "codingWorkbench.skills.category.repositoryAnalysis": "Repository analysis",
  "codingWorkbench.skills.category.publicResearch": "Public research",
  "codingWorkbench.skills.category.documentationLookup": "Documentation lookup",
  "codingWorkbench.skills.reason.disabled": "Disabled",
  "codingWorkbench.skills.reason.incompatible": "Incompatible",
  "codingWorkbench.skills.reason.handlerUnavailable": "No handler",
  "codingWorkbench.skills.reason.authorityDenied": "Authority denied",
  "codingWorkbench.skills.unavailable": "The approved skills could not be read.",
  "codingWorkbench.skills.retry": "Try again",
  "codingWorkbench.skills.reason.budgetExhausted": "Budget exhausted",
  "codingWorkbench.mcp.summary": "MCP servers ({count})",
  "codingWorkbench.mcp.selectionHelp": "The next task uses only the servers switched on here.",
  "codingWorkbench.memories.summary": "Memories used ({count})",
  "codingWorkbench.memories.help":
    "This run used these MemoriaViva memories. Change or forget one in MemoriaViva.",
  "codingWorkbench.memories.summaryPartial": "Memories used ({count}+)",
  "codingWorkbench.memories.partial": "{count} confirmed. The list may be incomplete.",
  "codingWorkbench.memories.unavailable": "Keiko cannot tell whether this run used memories.",
  "codingWorkbench.memories.unlisted":
    "This run may have used memories that this list cannot show.",
  "codingWorkbench.memories.noneListed": "No memory used by this run is listed now.",
  "codingWorkbench.memories.summaryChecking": "Memories used",
  "codingWorkbench.memories.checking": "Checking which memories this run used…",
  "codingWorkbench.memories.unpaired":
    "Memories are unavailable until this browser session is paired.",
  "codingWorkbench.memories.withdrawn":
    "A memory this run used is no longer listed. It was forgotten or changed, or Memory was switched off.",
  "codingWorkbench.memories.viaStart": "At the start",
  "codingWorkbench.memories.viaRecall": "Asked during the run",
  "codingWorkbench.mcp.status.connected": "Connected",
  "codingWorkbench.mcp.status.needsAuthorization": "Needs authorization",
  "codingWorkbench.mcp.status.failed": "Not connected",
  "codingWorkbench.mcp.status.disabled": "Disabled",
  "codingWorkbench.mcp.status.pending": "Connecting",
  "codingWorkbench.mcp.authorize": "Authorize",
  "codingWorkbench.mcp.authorizeLabel": "Authorize the MCP server {server}",
  "codingWorkbench.mcp.openAuthorization": "Open the authorization page",
  "codingWorkbench.mcp.authorizing": "Waiting for the authorization in your browser…",
  "codingWorkbench.mcp.cancel": "Cancel",
  "codingWorkbench.mcp.authorized": "Authorized. The server connects now.",
  "codingWorkbench.mcp.authorizationFailed": "The authorization did not complete. Try again.",
  "codingWorkbench.mcp.authorizationExpired": "The authorization expired. Try again.",
  "codingWorkbench.mcp.refused.urlRefused":
    "Keiko withheld an authorization page that does not belong to the expected issuer.",
  "codingWorkbench.mcp.refused.unavailable":
    "The server cannot be authorized right now. Try again in a moment.",
  "codingWorkbench.mcp.refused.connected": "The server is already connected.",
  "codingWorkbench.mcp.refused.notOauth": "This server does not authorize through OAuth.",
  "codingWorkbench.mcp.refused.failed": "The authorization could not be started.",
  "codingWorkbench.mcp.unavailable": "The MCP servers could not be read.",
  "codingWorkbench.mcp.retry": "Try again",
  "codingWorkbench.announcement.researchActive": "Internet research grant active.",
  "codingWorkbench.alert.actionFailedCode":
    "The requested runtime action failed ({code}). Review the live state and retry.",
  "codingWorkbench.alert.startRefusedModelUnavailable":
    "The selected model is not admitted for a coding run right now ({code}). Run the readiness check for it under Settings → Models, or choose a model that passed its check today, then start again.",
  "codingWorkbench.alert.startRefusedModelWindow":
    "The selected model's context window is too small for a coding run (minimum 32,000 tokens; {code}). Keiko could not confirm 32,000 tokens for it. Choose a larger model, or have the gateway declare this model's max_input_tokens, then start again.",
  "codingWorkbench.alert.startRefusedModelVerificationPending":
    "Keiko is still verifying the selected model's context window with the gateway ({code}). On a busy gateway this can take a few minutes; start again once the check has settled.",
  "codingWorkbench.alert.startFailedTaskHistory":
    "Keiko could not record this task, so the run ended before it began and nothing was changed ({code}). Your message is still in the composer: press Start again. If this recurs, create an error report and pass it to your support.",
  "codingWorkbench.alert.startEndedModelChanged":
    "The model changed while it was being checked, so no run was started ({code}). Choose the model you want and press Start again.",
  "codingWorkbench.alert.startRefusedWorkspaceLocation":
    "On Windows, Keiko does not run a coding task in a drive, your user folder itself or a folder of Keiko's own data, because the task could read everything below it ({code}). Choose a project folder inside them, or New local worktree, then start again.",
  "codingWorkbench.alert.startHeldUnprotected":
    "Without the Windows sandbox, Keiko needs your answer before it starts ({code}). Start again and choose.",
  "codingWorkbench.alert.startRefusedWorkspaceVolume":
    "Keiko keeps its worktrees on another drive than Windows, where the Windows sandbox cannot run a coding task ({code}). An operator must set KEIKO_STATE_DIR to a folder inside your user folder on the Windows drive, usually C:, and restart Keiko. Existing data is not moved there.",
  "codingWorkbench.alert.startRefusedWorkspaceUnqualified":
    "The bound repository could not be qualified for a coding run ({code}). Choose the repository again with Browse… so its real path is bound, then start again.",
  "codingWorkbench.alert.startRefusedSelectionMismatch":
    "The repository you see is not the one Keiko had open for this start, so nothing was started and nothing was changed ({code}). Keiko will try to open the repository shown now. Check its name, and press Start again once it is open.",
  "codingWorkbench.alert.startRefusedKnowledgePodUnavailable":
    "Nothing was started ({code}). A selected Knowledge Pod is no longer available. Open the Pods menu to refresh it or remove it from this task, then start again.",
  "codingWorkbench.alert.startRefusedJiraPodUnavailable":
    "Nothing was started ({code}). The selected Jira Pod is not ready or no longer available. Open the Pods menu to check it or remove it from this task, then start again.",
  "codingWorkbench.alert.startRefusedGitHubPodUnavailable":
    "Nothing was started ({code}). The selected GitHub Pod is not ready or no longer available. Open the Pods menu to check it or remove it from this task, then start again.",
  "codingWorkbench.alert.startRefusedPodRuntime":
    "Nothing was started ({code}). This coding runtime cannot use Pods. Switch the Pods off for this task, then start again.",
  "codingWorkbench.alert.startRefusedRetryWidened":
    "Nothing was started ({code}). This Retry asks for a broader access mode than the interrupted run was last allowed. Retry in that mode or a narrower one, or start a new task.",
  "codingWorkbench.alert.startRefusedRetryPredecessorUnreadable":
    "Nothing was started ({code}). Keiko can no longer read what the interrupted run was started with, so it cannot be retried. Start a new task instead.",
  "codingWorkbench.alert.startRefusedRetryBindingUnavailable":
    "Nothing was started ({code}). A Pod or MCP server this run started with is not available as it was. Restore it (Pods in Knowledge Pods, MCP servers in Settings) and retry, or start a new task to choose others.",
  "codingWorkbench.alert.startRefusedRetryBindingChanged":
    "Nothing was started ({code}). A Pod or MCP server this run started with has changed or can no longer be used as it was, so this run cannot be retried. Start a new task to choose again.",
  "codingWorkbench.alert.startRefusedMcpRuntime":
    "Nothing was started ({code}). This coding runtime cannot use configured MCP servers. Start again without an MCP server selection.",
  "codingWorkbench.alert.startRefusedMcpServerUnavailable":
    "Nothing was started ({code}). An MCP server selected for this task is not available as it was chosen: it was turned off, removed or changed in Settings. Open Connectors, remove it or choose it again, then start again.",
  "codingWorkbench.alert.startRefusedMcpServerNameReserved":
    "Nothing was started ({code}). An MCP server selected for this task uses a name Keiko keeps for its own tools (keiko-memory, keiko-knowledge, keiko-github). Rename that server in Settings, then start again.",
  "codingWorkbench.alert.startRefusedExpectedWorkspaceMissing":
    "This window is out of date and did not say which repository it shows, so nothing was started and nothing was changed ({code}). Reload this window, then press Start again.",
  "codingWorkbench.alert.startRefusedBranchChanged":
    "The branch of this repository changed to {branch} outside Keiko after the window last read it, so nothing was started and nothing was changed ({code}). Keiko has read the checkout again and shows {branch} now. Check the branch, and press Start again.",
  "codingWorkbench.alert.startRefusedActiveRun": "Check the current run and try again ({code}).",
  "codingWorkbench.hold.runtime-slot-held":
    "Keiko cannot confirm cleanup of the last run yet. Try again later ({code}).",
  "codingWorkbench.hold.action-finishing":
    "The previous task has ended, but one of its actions is still finishing in this folder. The folder becomes free by itself. Try again in a moment, or choose another branch or worktree ({code}).",
  "codingWorkbench.hold.run-executing":
    "A Coding run is still active. Wait for it to finish or stop it ({code}).",
  "codingWorkbench.hold.run-starting": "A Coding run is starting. Wait for its status ({code}).",
  "codingWorkbench.hold.undo-open":
    "An Undo or Restore in this folder needs your attention. Open the earlier task and finish it or close its notice ({code}).",
  "codingWorkbench.hold.task-held-elsewhere":
    "This task is in use elsewhere. Try again later ({code}).",
  "codingWorkbench.hold.checkout-switching":
    "Wait for the checkout switch to finish, then try again ({code}).",
  "codingWorkbench.alert.startRefusedIssueContext":
    "Keiko could not read the issue this task is bound to ({code}). Check that you are still signed in to the issue tracker and that the issue still exists, then start again.",
  "codingWorkbench.alert.startRefusedDrift":
    "What you approved no longer matches the task, folder, branch or limits as they are now ({code}). Check the task and press Start again, so that it is approved afresh.",
  "codingWorkbench.alert.startRefusedGitUnavailable":
    "Git did not answer Keiko's check of this repository, so no task was started ({code}). Check that “git status” works in this repository in a terminal on this computer, then start again. If it does, create an error report and pass it to your support.",
  "codingWorkbench.alert.startRefusedAuthorityExpired":
    "Your approval for this task has expired ({code}). Press Start again to approve it afresh.",
  "codingWorkbench.alert.startRefusedAuthorityReplayed":
    "This approval was already used for another start and cannot be used twice ({code}). Press Start again to approve it afresh.",
  "codingWorkbench.alert.startRefusedAuthorityBudget":
    "The task asks for more than the approved limits allow ({code}). Make the task smaller or choose another mode, then start again.",
  "codingWorkbench.alert.startRefusedApprovalActivation":
    "Keiko could not activate your approval ({code}). Press Start again. If it happens again, create an error report and pass it to your support.",
  "codingWorkbench.alert.startRefusedReplayCap":
    "Too many repeated requests were sent for this run ({code}). Wait a moment, then start the task again.",
  "codingWorkbench.alert.startRefusedEditsBlocked": `${EDITS_BLOCKED} ({code})`,
  "codingWorkbench.alert.actionFailedSupportId": "Support id: {correlationId}.",
  "codingWorkbench.alert.authenticationRefreshFailed": "Authentication could not be refreshed.",
  "codingWorkbench.alert.authenticationSetupRefreshFailed":
    "Authentication setup could not be refreshed.",
  "codingWorkbench.alert.modelSourceRefreshFailed": "Model source could not be refreshed.",
  "codingWorkbench.alert.refreshModels": "Refresh models",
  "codingWorkbench.alert.runtimeRefreshFailed": "Runtime could not be refreshed.",
  "codingWorkbench.alert.runtimeUnqualified":
    "Starting a coding run stays unavailable until this installation's coding runtime is confirmed active. Check startup diagnostics in the Activity Log before changing this installation.",
  "codingWorkbench.alert.workspaceRefreshFailed": "Workspace could not be refreshed.",
  "codingWorkbench.alert.workspaceBindFailed":
    "The workspace could not be bound. Review the repository path and target branch.",
  "codingWorkbench.alert.runRefreshFailed": "Run could not be refreshed.",
  "codingWorkbench.alert.eventStreamRefreshFailed": "Event stream could not be refreshed.",
  "codingWorkbench.status.eventStreamWaitingForConnection": "Waiting for a free connection.",
  "codingWorkbench.status.eventStreamWaitingForConnectionElsewhere":
    "Waiting for a free connection. Another Keiko window is holding connections.",
  "codingWorkbench.status.eventStreamReconnecting":
    "Live updates were interrupted. Reconnecting to the event stream…",
  "codingWorkbench.issue.resolving": "Reading linked issue…",
  "codingWorkbench.issue.error.multiple-issues":
    "This prompt names several issues. Choose one primary issue for this task and send it again.",
  "codingWorkbench.issue.retry": "Try again",
  "codingWorkbench.diff.commentOnLine.added": "Comment on line {line} of {path}",
  "codingWorkbench.diff.commentOnLine.removed": "Comment on removed line {line} of {path}",
  "codingWorkbench.diff.lineReference.added": "{code}",
  "codingWorkbench.diff.lineReference.removed": "{code} (removed line {line})",
  "codingWorkbench.diff.lineReference.toolAdded": "{code} (from a tool call's change)",
  "codingWorkbench.diff.lineReference.toolRemoved":
    "{code} (removed line {line}, from a tool call's change)",
  "codingWorkbench.jiraIssue.hint":
    "This task names Jira issue {key}. The Jira Pod “{pod}” can let Keiko read it.",
  "codingWorkbench.jiraIssue.use": "Use this Jira Pod",
  "codingWorkbench.issue.cancel": "Cancel",
  "codingWorkbench.issue.accepted": "Issue {issue} · base {baseRef}",
  "codingWorkbench.issue.error.invalid-reference":
    "That is not a GitHub issue reference. Enter an issue URL or #number from this repository; pull request URLs and other hosts are rejected.",
  "codingWorkbench.issue.error.repository-mismatch":
    "The issue belongs to a different repository than the one at this path. Change the repository path, or open the Git client to switch to or clone that repository. Keiko never redirects silently.",
  "codingWorkbench.issue.error.auth-required":
    "GitHub issue access is not enabled for this repository. Enable it here, then send your prompt again.",
  "codingWorkbench.issue.enableAccess": "Enable GitHub issue access",
  "codingWorkbench.issue.error.issue-unavailable":
    "The issue could not be read. It may be closed, transferred, deleted, a pull request, or outside the access this installation has.",
  "codingWorkbench.issue.error.read-transient-failure":
    "GitHub could not be reached just now (a rate limit or a temporary error). This is not about the issue itself — try again in a moment.",
  "codingWorkbench.issue.error.clone-failed":
    "The repository could not be cloned. No run was started and no destination was overwritten. Review the Git client and try again.",
  "codingWorkbench.issue.error.authority-denied":
    "The current authority does not allow binding a run to this issue. Review the autonomy mode and try again.",
  "codingWorkbench.issue.error.cancelled": "The issue intake was cancelled. No run was started.",
  "codingWorkbench.issue.error.repository-not-connected":
    "Keiko found no connected GitHub repository at this path. If it is on your company's GitHub server, check in Knowledge Pods that exactly one current connection to it holds the repository in a GitHub Pod, then send your prompt again.",
  "codingWorkbench.issue.error.unknown-repository":
    "Open this repository in the workbench first, then send your prompt again.",
  "codingWorkbench.issue.error.unknown":
    "The linked issue could not be read. Review the live state and try again.",
  "codingWorkbench.issue.supportId": "Support id: {correlationId}.",
  "codingWorkbench.githubAccess.title": "GitHub issue access",
  "codingWorkbench.githubAccess.description":
    "Lets Keiko read this repository's GitHub issues, pull requests and CI checks, and open pull requests for it, through the GitHub connection in Knowledge Pods. The setting applies to this local checkout.",
  "codingWorkbench.githubAccess.toggle": "Allow reading GitHub issues for this repository",
  "codingWorkbench.githubAccess.repositoryId": "Repository id",
  "codingWorkbench.githubAccess.noRepository":
    "Open a repository as a project to manage its GitHub issue access.",
  "codingWorkbench.githubAccess.loading": "Loading GitHub issue access…",
  "codingWorkbench.githubAccess.enabled": "Enabled",
  "codingWorkbench.githubAccess.disabled": "Disabled",
  "codingWorkbench.githubAccess.error.hydrate":
    "GitHub issue access could not be loaded. Reading stays disabled until it is confirmed.",
  "codingWorkbench.githubAccess.error.persist":
    "GitHub issue access could not be saved. The previous server-confirmed setting remains active.",
  "codingWorkbench.githubAccess.error.conflict":
    "GitHub issue access changed elsewhere. The current server state was reloaded; review it and try again.",
  "codingWorkbench.githubAccess.error.unknown-repository":
    "This path is not an opened project. Open the repository as a project before changing its GitHub issue access.",
  "codingWorkbench.trust.restrictedNotice":
    "To check its work, Keiko needs to run this repository's build files (for example pom.xml or package.json). Allow this when you trust this repository.",
  "codingWorkbench.trust.runWaitingNotice":
    "This run is waiting for you. To check its work, Keiko needs to run this repository's build files (for example pom.xml or package.json). Allow this when you trust this repository; only you can decide. The run continues by itself as soon as you do.",
  "codingWorkbench.trust.driftNotice":
    "You already trusted this repository, but this task has changed the package.json in its top folder. Allow this once you have looked at the change; only you can decide.",
  "codingWorkbench.trust.allow": "Trust this repository's build files",
  "codingWorkbench.trust.allowing": "Allowing…",
  "codingWorkbench.revert.region": "Last request",
  "codingWorkbench.revert.summary":
    "Your last request changed {count} files (+{additions} / -{deletions}).",
  "codingWorkbench.revert.summary.one":
    "Your last request changed 1 file (+{additions} / -{deletions}).",
  "codingWorkbench.revert.summary.index":
    "Your last request changed what is staged for {count} files; no file content changed.",
  "codingWorkbench.revert.summary.index.one":
    "Your last request changed what is staged for 1 file; no file content changed.",
  "codingWorkbench.revert.summary.index.incomplete":
    "Your last request changed what is staged, but Keiko could not record every path. An undo leaves everything staged as it is; check the Git window afterwards.",
  "codingWorkbench.revert.staged": "{count} files are back to the state before your last request.",
  "codingWorkbench.revert.staged.one": "1 file is back to the state before your last request.",
  "codingWorkbench.revert.staged.index":
    "What your last request staged is back to the earlier state; no file content changed.",
  "codingWorkbench.revert.staged.index.partial":
    "What your last request staged is back to the earlier state for {count} files.",
  "codingWorkbench.revert.staged.index.partial.one":
    "What your last request staged is back to the earlier state for 1 file.",
  "codingWorkbench.revert.staged.index.none":
    "Your last request is undone, but no staged change was taken back and no file content changed.",
  "codingWorkbench.revert.staged.live":
    "Restore the changes, or stop the run to keep the undo. Until then no new task starts in this run.",
  "codingWorkbench.revert.staged.settled":
    "You can restore the changes until your next request, for at most 30 minutes after the run.",
  "codingWorkbench.revert.sessionOnly":
    "Once you close Keiko, you can no longer undo or restore these changes here. This also applies if you restore a backup of .keiko.",
  "codingWorkbench.revert.staged.restoreUnavailable":
    "Undo is staged. Keiko could not verify the file state needed to restore the changes.",
  "codingWorkbench.revert.staged.keepUndo": "Stop the run to keep the undo.",
  "codingWorkbench.revert.unavailable.windows": "Undo isn't available on Windows.",
  "codingWorkbench.revert.unavailable.title": "You can’t undo these changes",
  "codingWorkbench.revert.unavailable.state-path-too-long":
    "The path of Keiko’s data folder is too long to save the previous file versions.",
  "codingWorkbench.revert.damaged.title": "Check your files before continuing",
  "codingWorkbench.revert.unavailable.undo-record-damaged":
    "The Undo or Restore record is damaged. Keiko can’t tell which files changed. Check them in Git, then close this notice.",
  "codingWorkbench.revert.unavailable.turn-not-recorded":
    "Keiko couldn’t record the changes for this request.",
  "codingWorkbench.revert.unavailable.keiko-restarted":
    "You can’t undo the last request because Keiko restarted.",
  "codingWorkbench.revert.unavailable.run-stopped":
    "You can’t undo the last request because the run was stopped.",
  "codingWorkbench.revert.undo": "Undo last request",
  "codingWorkbench.revert.undo.short": "Undo",
  "codingWorkbench.revert.undo.confirm":
    "{count} files return to the state before your last request.",
  "codingWorkbench.revert.undo.confirm.one":
    "1 file returns to the state before your last request.",
  "codingWorkbench.revert.undo.confirm.index":
    "What your last request staged returns to the earlier state.",
  "codingWorkbench.revert.undo.confirm.live":
    "If Keiko is still working, it stops first. You can restore the changes while the run stays open.",
  "codingWorkbench.revert.undo.confirm.settled":
    "You can restore the changes until your next request, for at most 30 minutes after the run.",
  "codingWorkbench.revert.undo.confirm.stops": "If Keiko is still working, it stops first.",
  "codingWorkbench.revert.undo.selection": "Undo changes made by Keiko.",
  "codingWorkbench.revert.undo.unattributed":
    "These files may also contain your changes. Select each file you want to undo. Unchecked and unlisted files stay as they are. If you select a file, you may not be able to restore anything afterwards.",
  "codingWorkbench.revert.undo.confirmAction": "Undo now",
  "codingWorkbench.revert.restore": "Restore changes",
  "codingWorkbench.revert.restore.confirm":
    "The files get back the content Keiko wrote. If you edited one of them since the undo, nothing is overwritten and everything stays as it is.",
  "codingWorkbench.revert.restore.confirmAction": "Restore now",
  "codingWorkbench.revert.cancel": "Cancel",
  "codingWorkbench.revert.refused.checkout-busy":
    "Another Git step is running in this folder right now, for example your commit or push. Nothing was changed. Try again in a moment.",
  "codingWorkbench.revert.refused.files-changed":
    "Keiko changed no file, because it can't be sure that none of them has changed since, for example by you, a command or another run. Review the changes and adjust by hand what you need.",
  "codingWorkbench.revert.refused.index-changed":
    "Keiko changed no file: the Git index has changed since. Review the changes in Git and adjust by hand what you need.",
  "codingWorkbench.revert.refused.nothing-left":
    "This undo or restore no longer applies, because the state has moved on. No file was changed. Check which action is offered now.",
  "codingWorkbench.revert.refused.not-possible":
    "Keiko can't undo the changes of this run. No file was changed; take them back with Git or in the Editor.",
  "codingWorkbench.revert.refused.other":
    "Keiko could not undo or restore because the run has changed in the meantime. No file was changed. Check the current state and try again.",
  "codingWorkbench.revert.busy": "Applying…",
  "codingWorkbench.revert.unsettled.sendRefused": "Sending is blocked until this undo is settled.",
  "codingWorkbench.revert.unsettled":
    "The undo is not finished: the files show neither the state before nor after your last request, so Keiko holds new messages back. Restore one of the two states and send again, or stop the run to continue.",
  "codingWorkbench.revert.interrupted.undo.title": "Undo not finished",
  "codingWorkbench.revert.interrupted.restore.title": "Restore not finished",
  "codingWorkbench.revert.interrupted.undo.text":
    "This undo stopped halfway. Files with the state before your last request: {written} of {total}.",
  "codingWorkbench.revert.interrupted.restore.text":
    "Restoring the changes stopped halfway. Files that have them again: {written} of {total}.",
  "codingWorkbench.revert.interrupted.unclear":
    "Files in neither state: {count}. They may be half written or changed since. Keiko leaves them as they are; check them in Git or in the Editor.",
  "codingWorkbench.revert.interrupted.byHand":
    "Files Keiko can't write itself: {count}. Bring them back with Git or in the Editor.",
  "codingWorkbench.revert.interrupted.close": "Close and don't show again",
  "codingWorkbench.revert.interrupted.undo.staged":
    "What the request staged in Git may still be staged. Check it in the Git window.",
  "codingWorkbench.revert.interrupted.restore.staged":
    "What the request had staged in Git may no longer be staged. Check it in the Git window.",
  "codingWorkbench.revert.interrupted.undo.filesDone.title": "Undo done, check Git",
  "codingWorkbench.revert.interrupted.restore.filesDone.title": "Restore done, check Git",
  "codingWorkbench.revert.interrupted.undo.filesDone.text":
    "All files have the state before your last request.",
  "codingWorkbench.revert.interrupted.restore.filesDone.text": "All files have the changes again.",
  "codingWorkbench.revert.interrupted.undo.finish": "Finish undo",
  "codingWorkbench.revert.interrupted.restore.finish": "Finish restoring",
  "codingWorkbench.revert.interrupted.files": "Show files",
  "codingWorkbench.revert.interrupted.files.outstanding": "Still to write: {count}",
  "codingWorkbench.revert.interrupted.files.byHand": "Bring back yourself: {count}",
  "codingWorkbench.revert.interrupted.files.unclear": "Check yourself: {count}",
  "codingWorkbench.revert.interrupted.files.written": "Already written: {count}",
  "codingWorkbench.revert.index.restored": "What it staged is unstaged again, as before.",
  "codingWorkbench.revert.index.partial":
    "Some staged changes were left in place: they may be yours or Keiko's, and Keiko could not tell which. Check the Git window before you commit.",
  "codingWorkbench.revert.index.changed-after-turn":
    "The staged changes were left as they are because the staging changed after the request. Check the Git window before you commit: files may still be staged.",
  "codingWorkbench.revert.index.head-moved":
    "The staged changes were left as they are because a commit was made since. Check the Git window before you push.",
  "codingWorkbench.revert.index.index-flags-changed":
    "Git settings of a file (for example skip-worktree) changed after the request, so Keiko left its staging as it is. Check the Git window before you commit.",
  "codingWorkbench.revert.index.unavailable":
    "Keiko could not read or change what is staged, so files may still be staged. Check the Git window before you commit.",
  "codingWorkbench.inbox.region": "Messages waiting for this task",
  "codingWorkbench.inbox.title": "Inbox",
  "codingWorkbench.inbox.empty": "No messages are waiting for this task.",
  "codingWorkbench.inbox.loading": "Reading waiting messages…",
  "codingWorkbench.inbox.inactive": "Waiting messages are available during a running turn.",
  "codingWorkbench.inbox.close": "Close inbox",
  "codingWorkbench.inbox.summary": "{count} messages are waiting for the running task.",
  "codingWorkbench.inbox.summary.one": "1 message is waiting for the running task.",
  "codingWorkbench.inbox.delivery.steer": "Send now",
  "codingWorkbench.inbox.delivery.steer.help": "It joins the running task at its next step.",
  "codingWorkbench.inbox.delivery.queue": "Queued",
  "codingWorkbench.inbox.delivery.queue.help":
    "It is delivered after the running task's current work.",
  "codingWorkbench.inbox.emptyPreview": "Message without text",
  "codingWorkbench.inbox.sendNow": "Send now",
  "codingWorkbench.inbox.sendNow.item": "Send now: {text}",
  "codingWorkbench.inbox.cancel": "Cancel",
  "codingWorkbench.inbox.cancel.item": "Cancel message: {text}",
  "codingWorkbench.inbox.busy": "Applying…",
  "codingWorkbench.inbox.error":
    "The waiting messages could not be read. They may still reach the running task.",
  "codingWorkbench.inbox.retry": "Retry",
} as const;

export type CodingWorkbenchMessageKey = keyof typeof EN_CODING_WORKBENCH_MESSAGES;
export type CodingWorkbenchMessageCatalog = Readonly<Record<CodingWorkbenchMessageKey, string>>;
