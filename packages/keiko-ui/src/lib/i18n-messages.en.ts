export const EN_MESSAGES = {
  "chat.pendingCancellation.unconfirmed": "Cancellation could not be confirmed. Try Stop again.",
  "chat.pendingObservation.unknown":
    "The status of this review is unknown. Reload the page to check it again.",
  "grounded.uncertainty.memoryKind": "Memory context",
  "grounded.files.capabilityUnattached":
    "This model does not reliably add citations itself. No evidence citations were attached to this answer.",
  "grounded.promptCounters.one":
    "{citations} citation · {inPrompt} files in prompt · {ranking} omitted for relevance or budget · {eligibility} ineligible",
  "grounded.promptCounters.other":
    "{citations} citations · {inPrompt} files in prompt · {ranking} omitted for relevance or budget · {eligibility} ineligible",
  "grounded.promptCounters.unrecorded": "not recorded",
  "grounded.retrieval.semantic": "Semantic retrieval was used.",
  "grounded.retrieval.lexical": "Retrieval used text matching only.",
  "grounded.retrieval.reranker":
    "Relevance refinement was unavailable; the initial ranking was used.",
  "grounded.retrieval.scopeApplied": "Folder context was included.",
  "grounded.retrieval.scopeOverflow": "The folder context exceeded the request capacity.",
  "grounded.retrieval.scopeRefused":
    "Additional whole-folder context was not used for this request.",
  "grounded.retrieval.scopeIncomplete": "The folder could not be fully inspected.",
  "grounded.retrieval.lowConfidence": "No confident evidence match was found.",
  "grounded.files.inspection": "Connected evidence inspection",
  "grounded.files.inspect": "Inspect files",
  "grounded.files.assembled": "Files assembled for this answer",
  "grounded.files.omitted": "Omitted files",
  "grounded.files.path": "Scope-relative file",
  "grounded.files.lines": "Lines",
  "grounded.files.bytes": "Excerpt bytes",
  "grounded.files.reason": "Reason",
  "grounded.files.scope": "Scope: {scope}",
  "grounded.files.root": "Connected root folder",
  "grounded.files.loading": "Loading evidence…",
  "grounded.files.failed": "Unable to load evidence. Close and reopen this section to retry.",
  "grounded.files.manifestBoundary":
    "These are the files recorded by retrieval before prompt fitting. The prompt counter above records how many files actually reached the model.",
  "grounded.files.boundedDetail":
    "The manifest retains a bounded list of omissions. The summary reports the full recorded total.",
  "grounded.files.capability": "This model does not add citations itself; Keiko attaches evidence.",
  "grounded.files.copy": "Copy",
  "grounded.files.copyPath": "Copy path: {path}",
  "grounded.files.copied": "Path copied.",
  "grounded.files.copyFailed": "Copy failed. Select the path and copy it manually.",
  "grounded.uncertainty.warningReference": "See the citation warning above.",
  "grounded.uncertainty.memoryContext": "The answer used memory context without citing it.",
  "grounded.coverage.file":
    "This answer covers the connected file. It could not be fully searched (recorded exclusions: {detail}).",
  "grounded.reference.cited": "Cited evidence",
  "grounded.reference.readUncited": "Read, not cited",
  "grounded.reference.unknown": "Read status unknown",
  "grounded.reference.unread": "Not read",
  "editor.taskWorkspaceAccess.checking": "Connecting to the task workspace…",
  "editor.taskWorkspaceAccess.checkingDescription":
    "Keiko is checking this browser's local workspace access.",
  "editor.taskWorkspaceAccess.unpairedTitle": "Browser session not paired",
  "editor.taskWorkspaceAccess.unpairedDescription":
    "The selected project is available, but this browser has no launcher permission for private task-workspace content. Restart Keiko through its launcher.",
  "editor.taskWorkspaceAccess.title": "Task workspace unavailable in this browser",
  "editor.taskWorkspaceAccess.description":
    "Restart Keiko through the launcher, or choose a folder or repository from the workspace context above.",
  "editor.taskWorkspaceAccess.retry": "Check again",
  "editor.multiRoot.label": "Multi-root editor",
  "editor.multiRoot.switcher": "Editor workspace roots",
  "editor.multiRoot.error": "Unable to update the focused workspace root.",
  "app.skipToContent": "Skip to content",
  "app.workspaceHeading": "Keiko workspace",
  "workspace.zoomOut": "Zoom out",
  "workspace.zoomIn": "Zoom in",
  "workspace.fitToWindows": "Fit workspace to windows",
  "workspace.zoomReset": "{percent}% - reset",
  "workspace.reset": "Reset",
  "header.workspaceZoom": "Workspace zoom",
  "header.tileAll": "Tile all windows",
  "header.lockLayout": "Lock layout",
  "header.unlockLayout": "Unlock layout",
  "header.splitFront": "Split front windows",
  "header.cascade": "Cascade windows",
  "rail.primaryNavigation": "Primary workspace navigation",
  "rail.newChat": "New chat",
  "rail.files": "Files",
  "rail.codingHistory": "Coding History",
  "window.type.codingHistory.title": "Coding History",
  "window.type.codingHistory.desc": "Resume coding tasks",
  "rail.chatHistory": "Chat History",
  "rail.memoria": "MemoriaViva",
  "rail.quality": "Quality Intelligence",
  "rail.promptEnhancer": "Prompt Enhancer",
  "rail.coding": "Coding Workbench",
  "rail.localKnowledge": "Local Knowledge",
  "rail.editor": "Editor",
  "editor.empty.opening": "Opening…",
  "supportReport.globalFailure": "Keiko encountered an error.",
  "supportReport.readinessUnavailable": "Error reports may currently be incomplete.",
  "memory.readiness.withheld": "Memory unavailable",
  "memory.readiness.migrationFailed":
    "Memory is unavailable until its local vault is repaired. Chat remains available. Resolve the cause and restart Keiko.",
  "memory.readiness.unreadable":
    "The saved Memory vault could not be opened. Check the available key and restart Keiko. Chat remains available.",
  "credentialCustody.exposed":
    "The key that protects your stored credentials was readable by another account on this computer. Keiko has now made it private, but the credentials may have been read. Replace them: create a new Jira token and reconnect the Jira Pod, and replace the gateway key in Settings > Models.",
  "credentialCustody.unattested":
    "Keiko could not check whether your stored credentials are protected from other accounts on this computer. They keep working. Ask your administrator to allow Windows PowerShell for your account, then restart Keiko.",
  "supportReport.create": "Create error report",
  "supportReport.creating": "Creating report…",
  "supportReport.download": "Download report",
  "supportReport.expired": "Download link expired. Regenerate this report.",
  "supportReport.regenerate": "Regenerate report",
  "supportReport.limitedReady": "Limited report ready (server diagnostics unavailable).",
  "supportReport.saved": "Report ready. Download it and send it to support.",
  "supportReport.failed": "Report unavailable. Try again.",
  "supportReport.sessionDenied": "Report unavailable in this browser. Try creating it again.",
  "supportReport.serviceUnavailable":
    "Report unavailable. Check that Keiko is running locally, then retry.",
  "supportReport.rateLimited": "Please wait a minute, then retry this report.",
  "editor.projectRestricted": "Workspace scripts are unavailable.",
  "git.error.moduleLoadFailed": "Git could not be loaded. Reload Keiko and try again.",
  "editor.runtime.loadFailed": "File could not be opened.",
  "editor.runtime.retry": "Retry",

  "editor.command.openProblems": "Open Problems",
  "editor.command.openFileHistory": "Open File History",
  "editor.command.runFileTests": "Run Tests for File",
  "editor.command.runTypecheck": "Run Typecheck",
  "editor.command.runLint": "Run Lint",
  "editor.command.runBuild": "Run Build",
  "editor.command.cancelVerification": "Cancel Verification",
  "editor.command.trustWorkspaceScripts": "Trust Workspace Scripts",
  "editor.command.revokeWorkspaceScriptTrust": "Revoke Workspace Script Trust",
  "settings.profiles.reset": "Reset to Default",
  "settings.profiles.portabilityTitle": "Profile portability",
  "settings.profiles.portabilityDescription":
    "Export a server-redacted profile or preview every setting before importing it as a new profile.",
  "settings.profiles.export": "Export selected profile",
  "settings.profiles.importFile": "Import profile file",
  "settings.profiles.switchAfterImport": "Switch after import",
  "settings.profiles.proposedName": "New profile: {name}",
  "settings.profiles.setting": "Setting",
  "settings.profiles.disposition": "Change",
  "settings.profiles.value": "Value or reason",
  "settings.profiles.disposition.add": "Add",
  "settings.profiles.disposition.change": "Change",
  "settings.profiles.disposition.noOp": "No change",
  "settings.profiles.disposition.rejected": "Rejected",
  "settings.profiles.applyImport": "Apply import",
  "settings.profiles.exported": "Profile exported.",
  "settings.profiles.exportedRedacted": "Profile exported with {count} unsafe value(s) removed.",
  "settings.profiles.imported": "Profile imported as a new profile.",
  "settings.profiles.fileTooLarge": "The profile file exceeds the 64 KiB import limit.",
  "settings.profiles.invalid": "The profile import could not be validated or applied.",
  "settings.profiles.stale": "Profiles changed after the preview. Preview the file again.",
  "boundRoot.pickerLabel": "{surface} root",
  "boundRoot.surface.problems": "Problems",
  "boundRoot.surface.debug": "Debug",
  "boundRoot.surface.terminal": "Terminal",
  "boundRoot.surface.commands": "Commands",
  "boundRoot.surface.runtime": "Runtime",
  "boundRoot.surface.governedGit": "Git",
  "boundRoot.surface.governedPullRequest": "Pull request",
  "boundRoot.surface.governedMerge": "Merge",
  "boundRoot.surface.containerStatus": "Containers",
  "boundRoot.denied.title": "Choose a workspace root",
  "boundRoot.denied.rootBindingRequired":
    "This window acts on one workspace root and none was chosen. The focused root is never used automatically, so choose a root above to continue.",
  "boundRoot.denied.placeholder": "No root chosen",
  "workspaceTrust.title": "Workspace Trust",
  "workspaceTrust.restrictedMode": "Restricted Mode",
  "workspaceTrust.trustedMode": "Trusted workspace",
  "workspaceTrust.unavailable": "Workspace Trust unavailable",
  "workspaceTrust.manage": "Manage Workspace Trust",
  "workspaceTrust.loading": "Loading server-owned trust state…",
  "workspaceTrust.retry": "Retry",
  "workspaceTrust.loadFailed":
    "Workspace Trust could not be read safely. Execution capabilities remain unavailable.",
  "workspaceTrust.updateFailed":
    "The server did not confirm the trust change. This workspace remains restricted.",
  "workspaceTrust.updateFailedTrusted":
    "The server did not confirm the trust change. This workspace remains trusted.",
  "workspaceTrust.errorCode": "Error code: {code}",
  "workspaceTrust.supportId": "Support ID: {correlationId}",
  "workspaceTrust.banner.editor":
    "Workspace scripts, language servers, and agent execution remain unavailable for this root.",
  "workspaceTrust.banner.commands":
    "Repository-authored commands remain disabled until this root is trusted.",
  "workspaceTrust.banner.languages":
    "Managed language servers remain disabled until this root is trusted.",
  "workspaceTrust.reason.humanGrant": "Trust was granted explicitly for the current workspace.",
  "workspaceTrust.reason.derivedFromTrustedRoot": "Derived from the trusted repository.",
  "workspaceTrust.reason.humanRevocation": "Trust was revoked explicitly for this workspace.",
  "workspaceTrust.reason.identityChanged": "Trust expired because the workspace identity changed.",
  "workspaceTrust.reason.manifestChanged": "Trust expired because the workspace manifest changed.",
  "workspaceTrust.reason.trustBasisChanged":
    "Trust expired because the workspace manifest changed.",
  "workspaceTrust.reason.policy": "Deployment policy requires this workspace to stay restricted.",
  "workspaceTrust.reason.stateUnavailable":
    "No current server-validated trust grant is available for this workspace.",
  "workspaceTrust.dialog.grantTitle": "Trust this workspace?",
  "workspaceTrust.dialog.grantBody":
    "Trusting allows workspace scripts, language servers, and agent execution for this root. Repository-authored code may run with the authority allowed by policy.",
  "workspaceTrust.dialog.revokeTitle": "Revoke trust for this workspace?",
  "workspaceTrust.dialog.revokeBody":
    "Revoking trust stops or disables workspace scripts, language servers, and agent execution for this root.",
  "workspaceTrust.dialog.cancel": "Cancel",
  "workspaceTrust.dialog.trust": "Trust workspace",
  "workspaceTrust.dialog.revoke": "Revoke trust",
  "workspaceTrust.dialog.waiting": "Waiting for server…",
  "workspaceTrust.action.trust": "Trust",
  "workspaceTrust.action.revoke": "Revoke",
  "workspaceTrust.management.description":
    "Review every registered root and make an explicit trust decision. Trust decisions are stored and enforced by the local server.",
  "workspaceTrust.management.digestHelp":
    "A grant is bound to the current workspace identity and manifest. Keiko returns to Restricted Mode when either changes.",
  "workspaceTrust.management.empty": "No registered workspace roots are available.",
  "workspaceTrust.settings.description":
    "Review or revoke the execution trust assigned to registered workspace roots.",
  "workspaceTrust.settings.open": "Open Workspace Trust",
  "rail.figma": "Figma Snapshot",
  "rail.lightMode": "Light mode",
  "rail.darkMode": "Dark mode",
  "rail.settings": "Settings",
  "common.optional": "optional",
  "common.loading": "Loading...",
  "workspace.restore.failed":
    "Your workspace could not be opened. Check that Keiko is running, then try again. Your saved windows have not been changed.",
  "window.chunkStalled": "This window did not finish loading.",
  "common.cancel": "Cancel",
  "common.retry": "Retry",
  "common.dismissError": "Dismiss error",
  "common.status": "Status",
  "common.save": "Save",
  "common.saving": "Saving…",
  "common.delete": "Delete",
  "common.continue": "Continue",
  "common.browse": "Browse",
  "common.working": "Working…",
  "common.tryAgain": "Try again",
  "common.dismiss": "Dismiss",
  "common.on": "on",
  "common.off": "off",
  "common.close": "Close",
  "common.advanced": "advanced",
  "gatewaySetup.loading.title": "Preparing model gateway setup",
  "gatewaySetup.loading.description":
    "Loading the local setup controls. No provider request has been started.",
  "gatewaySetup.loading.error": "The setup controls could not be loaded.",
  "gatewaySetup.workflowEligibleModels": "Coding-safe workflow models",
  "gatewaySetup.workflowEligibleModelsPlaceholder":
    "Paste explicitly approved coding model names, one per line",
  "gatewaySetup.unusable.unsupported": " Not used (mode declared by the gateway): {models}.",
  "gatewaySetup.unusable.dropped": " Embedding verification failed, not stored: {models}.",
  "gatewaySetup.unusable.unverified": " Kept but unverified as embedding models: {models}.",
  "gatewaySetup.unusable.unverifiedChat":
    " Kept, but not verified as chat models: {models}. Choose one in Chat or the Coding Workbench to check it, or verify it in Settings > Models.",
  // The shell undo stack records panel toggles only — no window move/resize/maximize/close reaches
  // it — so the empty-stack labels name that scope instead of promising window changes.
  "shell.command.undo.target": "Undo: {target}",
  "shell.command.undo.panelOnly": "Undo (panel changes only)",
  "shell.command.redo.target": "Redo: {target}",
  "shell.command.redo.panelOnly": "Redo (panel changes only)",
  "workspace.selection.none": "No workspace windows selected",
  "workspace.binding.restoreVerificationFailed":
    "The active task workspace failed re-verification. Re-bind it before starting a coding run.",
  "workspace.binding.provisionFailed":
    "The task workspace could not be verified and activated. Review the repository and try again.",
  "workspace.binding.repairOperatorRequired":
    "This recovery needs an operator first. Inspect the managed worktree, then retry the repair.",
  "workspace.selection.one": "1 workspace window selected",
  "workspace.selection.many": "{count} workspace windows selected",
  "workspace.clipboard.copied.one": "1 window copied",
  "workspace.clipboard.copied.many": "{count} windows copied",
  "workspace.clipboard.cut.one": "1 window cut",
  "workspace.clipboard.cut.many": "{count} windows cut",
  "workspace.clipboard.pasted.one": "1 window pasted",
  "workspace.clipboard.pasted.many": "{count} windows pasted",
  "workspace.clipboard.skipped.one": "1 selected window skipped (not duplicable)",
  "workspace.clipboard.skipped.many": "{count} selected windows skipped (not duplicable)",
  "workspace.clipboard.overflow.one": "1 more window did not fit this copy",
  "workspace.clipboard.overflow.many": "{count} more windows did not fit this copy",
  "workspace.clipboard.noSelection": "Select one or more windows first",
  "workspace.clipboard.nothingToPaste": "Nothing to paste — copy or cut windows first",
  "workspace.clipboard.workspaceFull": "The workspace has no room for more windows",
  "workspace.clipboard.noneEligible":
    "The selected windows can't be duplicated — chat and single-instance windows are excluded",
  "workspace.window.selectedLabel": "{label} — selected",
  "workspace.surface": "Workspace surface",
  "workspace.connectHint": "Click a highlighted window to connect. Esc cancels.",
  "shell.error.title": "Keiko could not open the workspace",
  "shell.error.body":
    "The desktop failed while rendering, so nothing could be shown. Your projects, chats and files are untouched.",
  "shell.error.hint":
    "A saved keyboard shortcut override is the usual cause, and it is reapplied on every start. Reset the saved shortcuts to clear it, or reload if you think the failure was one-off.",
  "shell.error.resetShortcuts": "Reset saved shortcuts and reload",
  "shell.error.reload": "Reload Keiko",
  "shell.error.resetFailed":
    "The saved shortcuts could not be reset. Reload to try again, or edit the saved settings outside Keiko.",
  "window.error.title": "This window hit an error",
  "window.error.body": "Please try again.",
  "window.error.chunkTitle": "Part of Keiko could not be loaded",
  "window.error.chunkBody":
    "Keiko was probably updated while this page stayed open. Reload Keiko to load the current version; your windows are restored afterwards.",
  "window.tooSmall.title": "Too small to show {label}",
  "window.tooSmall.body": "Enlarge the window or zoom its content out",
  "window.connectPort.title": "Click to connect to another window",
  "window.connectPort.aria": "Connect {title} from {edge} edge",
  "window.edge.top": "top",
  "window.edge.right": "right",
  "window.edge.bottom": "bottom",
  "window.edge.left": "left",
  // Issue: German locale coverage. Window-type display copy lives HERE, not as literals in
  // WindowsRegistry.ts — the launcher grid, the New Window dialog, the workspace command list
  // and the window chrome all resolve it through `localizedWindowTitle`/`localizedWindowDesc`, so
  // one locale switch moves every surface instead of leaving an English name behind.
  "window.type.chat.title": "Chat",
  "window.type.chat.desc": "Talk to Keiko",
  "window.type.chatHistory.title": "Chat History",
  "window.type.chatHistory.desc": "Manage conversations",
  "window.type.memoria.title": "MemoriaViva",
  "window.type.memoria.desc": "Review governed memory",
  "window.type.files.title": "Files",
  "window.type.files.desc": "Browse a folder",
  "window.type.editor.title": "Editor",
  "window.type.editor.desc": "Open a folder or file",
  "window.type.browser.title": "Browser",
  "window.type.browser.desc": "Open a URL",
  "window.type.terminal.title": "Terminal",
  "window.type.terminal.desc": "Run commands",
  "window.type.commands.title": "Tasks",
  "window.type.commands.desc": "Run test/build/run tasks",
  "window.type.runtime.title": "Runtime",
  "window.type.runtime.desc": "Runtime, Git, tasks, and audit",
  "window.type.coding.title": "Coding Workbench",
  "window.type.coding.desc": "Govern coding agents",
  "window.type.containerStatus.title": "Containers",
  "window.type.containerStatus.desc": "Container engine status & diagnostics",
  "window.type.review.title": "Review",
  "window.type.review.desc": "Review a proposed diff",
  "window.type.agents.title": "Agents",
  "window.type.agents.desc": "Choose a coding agent",
  "window.type.integ.title": "Connector Management",
  "window.type.integ.desc": "Manage server-owned connectors, scopes, sync, and approvals",
  "window.type.settings.title": "Settings",
  "window.type.settings.desc": "Preferences",
  "window.type.workspaceTrust.title": "Workspace Trust",
  "window.type.workspaceTrust.desc": "Manage Restricted Mode per workspace",
  "window.type.updates.title": "Updates",
  "window.type.updates.desc": "Review available updates",
  "window.type.project.title": "Project",
  "window.type.project.desc": "Project tree",
  "window.type.search.title": "Search",
  "window.type.search.desc": "Search the workspace",
  "window.type.plugins.title": "Plugins",
  "window.type.plugins.desc": "Plugins & tools",
  "window.type.automations.title": "Automations",
  "window.type.automations.desc": "Workflow automations",
  "window.type.mobile.title": "Keiko Mobile",
  "window.type.mobile.desc": "Mobile companion",
  "mobile.previewNotice": "Preview — no pairing is wired yet",
  "mobile.subtitle": "Mobile companion — not yet available.",

  "window.type.inspector.title": "Inspector",
  "window.type.inspector.desc": "Inspect the workspace",
  "window.type.activity.title": "Activity",
  "window.type.activity.desc": "Activity timeline",
  "activity.timeline.label": "Activity timeline",
  "activity.empty.title": "No activity yet.",
  "activity.empty.description": "Start a code task to see its runtime events here.",
  "activity.actor.workspace": "Workspace",
  "activity.event.unknown": "Runtime activity",
  "activity.event.runtimeStarted": "Runtime started",
  "activity.event.runtimeStopped": "Runtime stopped",
  "activity.event.runtimeHealth": "Runtime health changed",
  "activity.event.taskSubmitted": "Task submitted",
  "activity.event.observationStreamed": "Runtime observation received",
  "activity.event.permissionRequested": "Approval requested",
  "activity.event.diffSummarized": "Diff summary recorded",
  "activity.event.verificationSummarized": "Verification summary recorded",
  "activity.event.artifactProduced": "Delivery artifact produced",
  "activity.event.researchPerformed": "Governed research completed",
  "activity.event.skillInvoked": "Skill invocation completed",
  "activity.event.childRunStarted": "Child run started",
  "activity.event.childRunCompleted": "Child run completed",
  "activity.event.operatorDecision": "Your decision needed",
  "activity.event.operatorDecisionAccepted": "Your decision was applied",
  "activity.event.operatorDecisionDenied": "Your decision declined the request",
  "activity.event.operatorDecisionUnavailable": "The decision could not be taken",
  "activity.event.operatorDecisionExpired": "The decision window closed",
  "activity.event.operatorDecisionStopped": "The decision ended with the run",
  "activity.event.failureRedacted": "Runtime failure recorded",
  "activity.event.modelGatewayRetrying": "Model gateway unavailable, retrying",
  "activity.event.modelGatewayRecovered": "Model gateway answered again",
  "activity.event.modelGatewayRetryStopped": "Model gateway retry stopped",
  "activity.kind.step": "Step",
  "activity.kind.approval": "Approval requested",
  "activity.kind.approved": "Approved",
  "activity.kind.rejected": "Rejected",
  "activity.kind.stopped": "Stopped",
  "activity.kind.open": "Opened",
  "activity.kind.run": "Run",
  "activity.kind.delivery": "Delivery",
  "window.type.notifications.title": "Notifications",
  "window.type.notifications.desc": "Review alerts & updates",
  "notifications.empty": "No notifications yet.",
  "notifications.previewNotice": "Preview — no notification source is wired yet",
  "automations.status.preview": "Preview",
  "plugins.mcp.previewHeader": "Preview — no server wired",
  "plugins.mcp.rowStatusPreview": "Preview",
  "voiceDialog.interrupt.action": "Interrupt",
  "voiceDialog.interrupt.ariaLabel": "Interrupt the assistant",
  "voiceDialog.interrupt.unavailableHint": "Available only while the assistant is speaking",

  // #2906 round 3: terse, title-free labels for the SAME actions' visible button text (the
  // aria-labels above stay title-bearing for KEIKO-0452 per-row uniqueness). Visible text must be
  // localized too, or a German-locale screen-reader user gets a German accessible name with no
  // German text printed anywhere on the button (WCAG 2.5.3 Label in Name).

  "window.type.resources.title": "Resources",
  "window.type.resources.desc": "Shared assets & references — coming soon.",
  "window.type.connector.title": "Knowledge Pod",
  "window.type.connector.desc": "Pick a Knowledge Pod source",
  "window.type.localKnowledge.title": "Local Knowledge",
  "window.type.localKnowledge.desc": "Manage Knowledge Pods",
  "window.type.problems.title": "Problems",
  "window.type.problems.desc": "Diagnostics and verification failures",
  "window.type.debug.title": "Debug",
  "window.type.debug.desc": "Governed debug session state",
  "window.type.quality.title": "Quality Intelligence",
  "window.type.quality.desc": "Design & review test cases",
  "window.type.promptEnhancer.title": "Prompt Enhancer",
  "window.type.promptEnhancer.desc":
    "Turn a raw prompt into a governed, reviewable Enhanced Prompt",
  "window.type.qiRun.title": "QI Run",
  "window.type.qiRun.desc": "Generated test cases",
  "window.type.relationships.title": "Relationships",
  "window.type.relationships.desc": "Inspect the relationship graph",
  "window.type.figma.title": "Figma Snapshot",
  "window.type.figma.desc": "Manage Figma snapshots",
  "window.type.figmaView.title": "Figma View",
  "window.type.figmaView.desc": "Inspect a scoped Figma screen view",
  "window.type.figmaJson.title": "Figma JSON",
  "window.type.figmaJson.desc": "Inspect scoped Figma Screen-IR JSON",
  "window.type.figmaImage.title": "Figma Image",
  "window.type.figmaImage.desc": "Inspect a scoped Figma screen render",
  "window.type.pdfCitationPreview.title": "PDF Preview",
  "window.type.pdfCitationPreview.desc": "Read a verified PDF preview in Keiko",
  "window.type.help.title": "Help",
  "window.type.help.desc": "Guide for a Keiko window",
  "help.window.title": "Help · {label}",
  "help.button.aria": "Help for {label}",
  "help.tooltip.eyebrow": "Help · {label}",
  "help.tooltip.heading": "What can I do here?",
  "help.tooltip.open": "Click for the full guide",
  "help.guide.eyebrow": "Guide · {label}",
  "help.guide.contents": "Steps in this guide",
  "help.guide.figure": "Fig. {number} · {caption}",
  "help.guide.noteLabel": "Good to know.",
  "help.guide.otherTopics": "Other guides",
  "help.guide.askChat": "Ask in a chat",
  "help.guide.chooseTitle": "Choose a guide",
  "help.topic.chat.title": "Chatting with Keiko",
  "help.topic.chat.summary":
    "Talk with a model, optionally grounded in your Knowledge Pods or files.",
  "help.topic.chat.point1": "Ask questions and get answers",
  "help.topic.chat.point2": "Ground answers in pods or connected files",
  "help.topic.chat.point3": "Attach documents and images",
  "help.topic.chat.lead":
    "The Chat window is a conversation with a model you activated. Keiko can ground the answer in Knowledge Pods or in a connected Files window and shows where the answer comes from.",
  "help.topic.chat.step1.title": "Choose a model",
  "help.topic.chat.step1.body":
    "Open the model button in the composer (Change model) and pick one of your activated models. Without an activated model the chat points you to Settings > Models.",
  "help.topic.chat.step1.caption": "A chat with the composer at the bottom",
  "help.topic.chat.step2.title": "Choose the sources",
  "help.topic.chat.step2.body":
    "In the source menu choose Model only, Live Files context or a ready Knowledge Pod or Pod Set. Live Files context is available once a Files window is connected to the chat.",
  "help.topic.chat.step3.title": "Attach files if needed",
  "help.topic.chat.step3.body":
    "Use Attach file or drop files onto the composer. Keiko reads the text of documents for models that cannot read the format themselves; images need a model that reads images.",
  "help.topic.chat.step4.title": "Ask and send",
  "help.topic.chat.step4.body":
    "Type your question into Ask Keiko... and send it. While the answer is being written you can stop it with Cancel response.",
  "help.topic.chat.step4.caption": "The composer with the model button and the send button",
  "help.topic.chat.step5.title": "Work with the answer",
  "help.topic.chat.step5.body":
    "Check the cited sources, ask a follow-up question or use Regenerate response for a new answer.",
  "help.topic.chat.note":
    "Connectors such as MCP servers or Jira and GitHub Pods are switched on in the Connectors menu. Its Access setting decides whether Keiko asks before a connector acts. A switched-off connector is never offered to the model.",
  "help.topic.files.title": "Browsing and opening files",
  "help.topic.files.summary": "Browse a folder, preview files and open them in the editor.",
  "help.topic.files.point1": "Open any folder and browse its tree",
  "help.topic.files.point2": "Preview files read-only",
  "help.topic.files.point3": "Create, rename and delete files",
  "help.topic.files.lead":
    "The Files window shows the tree of a folder on your computer. You preview files read-only, manage files and folders, and hand a file to the Editor when you want to change it.",
  "help.topic.files.step1.title": "Open a folder",
  "help.topic.files.step1.body":
    "Enter the folder path in the path field and choose Open. The tree of that folder appears.",
  "help.topic.files.step1.caption": "The Files window with a folder tree",
  "help.topic.files.step2.title": "Preview a file",
  "help.topic.files.step2.body":
    "Expand folders and click a file. The preview is read-only, so nothing changes by looking.",
  "help.topic.files.step3.title": "Edit in the Editor",
  "help.topic.files.step3.body": "Choose Open in editor to change the file in an Editor window.",
  "help.topic.files.step4.title": "Manage files",
  "help.topic.files.step4.body":
    "Use New file, New folder and Refresh folder in the toolbar. The file actions menu offers Rename, Duplicate and Delete; Keiko asks before it deletes.",
  "help.topic.files.step5.title": "Connect it to a chat",
  "help.topic.files.step5.body":
    "Connect the Files window to a Chat window so the chat can use Live Files context as a source.",
  "help.topic.files.note":
    "Secret and generated paths such as .env files, keys, node_modules or .git are never shown. Large folders show the first entries first, and long files are previewed only up to a size limit.",
  "help.topic.chatHistory.title": "Finding and managing chats",
  "help.topic.chatHistory.summary": "Find, open, rename, delete and restore your chats.",
  "help.topic.chatHistory.point1": "Search all your chats",
  "help.topic.chatHistory.point2": "Open a chat where you left off",
  "help.topic.chatHistory.point3": "Delete and restore chats",
  "help.topic.chatHistory.lead":
    "The Chat history lists your conversations. You find a chat by its title, model or branch, open it again, and tidy up the list.",
  "help.topic.chatHistory.step1.title": "Search",
  "help.topic.chatHistory.step1.body":
    "Type into Search. The list matches the title, the model name and the branch.",
  "help.topic.chatHistory.step1.caption": "The Chat History with the search field above the list",
  "help.topic.chatHistory.step2.title": "Choose a tab",
  "help.topic.chatHistory.step2.body":
    "Active shows your current chats, Deleted the chats you removed. Each tab shows how many chats it holds.",
  "help.topic.chatHistory.step3.title": "Open a chat",
  "help.topic.chatHistory.step3.body":
    "Click a chat to continue it in a Chat window. New starts a new chat.",
  "help.topic.chatHistory.step4.title": "Rename",
  "help.topic.chatHistory.step4.body":
    "Choose Rename, change the title and confirm with Save or Enter. Esc cancels.",
  "help.topic.chatHistory.step5.title": "Delete and restore",
  "help.topic.chatHistory.step5.body":
    "Delete moves a chat to the Deleted tab. Select several chats to delete them together. On the Deleted tab choose Restore, or delete the chat permanently.",
  "help.topic.chatHistory.note":
    "Deleting from the Active tab can be undone. Deleting permanently from the Deleted tab asks first and removes the chat and its stored messages for good.",
  "help.topic.codingHistory.title": "Continuing coding tasks",
  "help.topic.codingHistory.summary":
    "Find a coding task again, continue it, or export and import it.",
  "help.topic.codingHistory.point1": "Search your coding tasks",
  "help.topic.codingHistory.point2": "Continue a task in the Coding Workbench",
  "help.topic.codingHistory.point3": "Export and import tasks",
  "help.topic.codingHistory.lead":
    "The Coding History lists the tasks you gave the coding agent. You open a task again, rename it, or move it between computers as an export.",
  "help.topic.codingHistory.step1.title": "Search and filter",
  "help.topic.codingHistory.step1.body":
    "Type into Search coding tasks; the list matches the title, the project path and the branch. Active and Completed narrow the list.",
  "help.topic.codingHistory.step1.caption":
    "The Coding History with the search field and both tabs",
  "help.topic.codingHistory.step2.title": "Continue a task",
  "help.topic.codingHistory.step2.body":
    "Click a task to open it in the Coding Workbench. New task starts a fresh one.",
  "help.topic.codingHistory.step3.title": "Rename",
  "help.topic.codingHistory.step3.body":
    "Choose Rename and give the task a clear title of up to 100 characters.",
  "help.topic.codingHistory.step4.title": "Export",
  "help.topic.codingHistory.step4.body":
    "Export as JSON or Export as Markdown saves a redacted copy on your computer. Nothing is uploaded.",
  "help.topic.codingHistory.step5.title": "Import",
  "help.topic.codingHistory.step5.body":
    "Import task reads a Keiko JSON export or an OpenCode transcript into the open workspace. Refresh reloads the list.",
  "help.topic.codingHistory.note":
    "An import stays on your computer and needs an open workspace. Keiko refuses files that are too large, invalid or made by a newer Keiko version, and may leave out older messages of a long task.",
  "help.topic.memoria.title": "Checking what Keiko remembers",
  "help.topic.memoria.summary":
    "See, check and correct what Keiko remembers from your conversations.",
  "help.topic.memoria.point1": "Find and filter memories",
  "help.topic.memoria.point2": "Approve, correct or forget a memory",
  "help.topic.memoria.point3": "Decide when Keiko asks before it remembers",
  "help.topic.memoria.lead":
    "MemoriaViva is Keiko's governed memory. It shows the facts and preferences Keiko took from your conversations, and you decide what stays, what changes and what is forgotten.",
  "help.topic.memoria.step1.title": "Find memories",
  "help.topic.memoria.step1.body":
    "Type into Search memories and narrow the list with the Scope, Type, Status and Sensitivity filters.",
  "help.topic.memoria.step1.caption": "MemoriaViva with the filters above the memories",
  "help.topic.memoria.step2.title": "Open a memory",
  "help.topic.memoria.step2.body":
    "Click a memory to see its details: status, confidence, source and sensitivity.",
  "help.topic.memoria.step3.title": "Decide on proposals",
  "help.topic.memoria.step3.body":
    "A memory with the status Proposed waits for you. Approve keeps it, Reject discards it.",
  "help.topic.memoria.step4.title": "Correct and organize",
  "help.topic.memoria.step4.body":
    "Edit or correct a memory, pin it so it stays at the top, or archive it when it is no longer current.",
  "help.topic.memoria.step5.title": "Forget or delete",
  "help.topic.memoria.step5.body":
    "Forget memory removes it from recall and keeps it from coming back. Delete record removes the record itself. Both ask before they act.",
  "help.topic.memoria.step6.title": "Set memory autonomy",
  "help.topic.memoria.step6.body":
    "Under Memory autonomy choose how memories that wait for review are handled: Ask for approval, Supervised workspace or Full access.",
  "help.topic.memoria.note":
    "When you tell Keiko in a chat to remember or forget something, it does so at once in every mode. Routine memories are used right away; your deployment may hold them for review or limit the mode you can choose.",
  "help.topic.quality.title": "Generating and reviewing test cases",
  "help.topic.quality.summary":
    "Generate test cases from requirements, files or Knowledge Pods and review them.",
  "help.topic.quality.point1": "Generate test cases from a source",
  "help.topic.quality.point2": "Review each test case",
  "help.topic.quality.point3": "Export the approved test cases",
  "help.topic.quality.lead":
    "Quality Intelligence turns requirements, files, folders or Knowledge Pods into test cases. Each run opens as a QI run where you review the test cases and export the approved ones.",
  "help.topic.quality.step1.title": "Choose the source",
  "help.topic.quality.step1.body":
    "Under New run pick the Source type: requirements, folder, file, Knowledge Pod or Knowledge Pod Set. Paste the requirements or choose the path with Browse.",
  "help.topic.quality.step1.caption": "A new run with pasted requirements",
  "help.topic.quality.step2.title": "Set the options",
  "help.topic.quality.step2.body":
    "Optionally name the source and choose a Policy profile and a Seed for repeatable results.",
  "help.topic.quality.step3.title": "Generate",
  "help.topic.quality.step3.body":
    "Choose Generate test cases. While the run works the button cancels it; when it is done, the QI run opens.",
  "help.topic.quality.step4.title": "Review",
  "help.topic.quality.step4.body":
    "Enter a display name for audit notes, then approve, reject or request changes for each test case. Reopen undoes a final decision.",
  "help.topic.quality.step5.title": "Export",
  "help.topic.quality.step5.body":
    "Under Export choose a format and Download or Preview. Approved only is selected by default.",
  "help.topic.quality.note":
    "Runs are deleted automatically after a retention period, and only the newest runs are kept; you set this under the retention policy for new runs. Exports to Jira, qTest, Xray, Polarion or Quality Center are previews until a connector is configured.",
  "help.topic.promptEnhancer.title": "Improving a prompt",
  "help.topic.promptEnhancer.summary":
    "Turn a rough prompt into a structured prompt with a safety check.",
  "help.topic.promptEnhancer.point1": "Structure a rough prompt",
  "help.topic.promptEnhancer.point2": "Get clarifying questions or explicit assumptions",
  "help.topic.promptEnhancer.point3": "Copy the result",
  "help.topic.promptEnhancer.lead":
    "The Prompt Enhancer turns a rough task description into a structured prompt and checks it before you use it. It works without a model; a model can improve the result further.",
  "help.topic.promptEnhancer.step1.title": "Describe the task",
  "help.topic.promptEnhancer.step1.body": "Type your rough prompt into Raw prompt.",
  "help.topic.promptEnhancer.step1.caption": "The Prompt Enhancer with a rough prompt",
  "help.topic.promptEnhancer.step2.title": "Choose how it is improved",
  "help.topic.promptEnhancer.step2.body":
    "Optionally choose a Profile and decide whether missing information becomes clarifying questions or explicit assumptions.",
  "help.topic.promptEnhancer.step3.title": "Choose a model if you want one",
  "help.topic.promptEnhancer.step3.body":
    "Under Enhancement model keep Deterministic only, or choose a model. If the model fails, Keiko falls back to the deterministic result.",
  "help.topic.promptEnhancer.step4.title": "Improve and check",
  "help.topic.promptEnhancer.step4.body":
    "Choose Enhance prompt. Read the safety review: a prompt marked for review needs a person to check it, and a rejected prompt must not be used.",
  "help.topic.promptEnhancer.step5.title": "Copy the result",
  "help.topic.promptEnhancer.step5.body":
    "Copy rendered prompt puts the result on the clipboard. Clear starts over.",
  "help.topic.promptEnhancer.note":
    "Nothing in this window is saved; Clear or closing the window discards it. To ground the prompt in files, connect a Files window.",
  "help.topic.coding.title": "Working in the Coding Workbench",
  "help.topic.coding.summary":
    "Give a coding agent a task in a repository and review what it does.",
  "help.topic.coding.point1": "Bind a repository and branch",
  "help.topic.coding.point2": "Choose how much the agent may do",
  "help.topic.coding.point3": "Review approvals and changes",
  "help.topic.coding.lead":
    "The Coding Workbench gives a coding agent a task in a repository or folder you choose. The mode you pick decides what the agent may do without asking; you review its approvals, changes and outcome.",
  "help.topic.coding.step1.title": "Bind the workspace",
  "help.topic.coding.step1.body":
    "Under Code setup choose the repository and the branch, then choose Bind workspace.",
  "help.topic.coding.step1.caption": "The Coding Workbench with a bound repository",
  "help.topic.coding.step2.title": "Choose a model",
  "help.topic.coding.step2.body":
    "Pick the Coding model and, if offered, the reasoning level. The model must have passed the tool-calling check.",
  "help.topic.coding.step3.title": "Choose the run authority",
  "help.topic.coding.step3.body":
    "Under Run authority choose Ask for approval, Supervised workspace or Full access. Modes above your installation's limit are unavailable.",
  "help.topic.coding.step4.title": "Describe the task and start",
  "help.topic.coding.step4.body":
    "Describe what Keiko should do in this project and choose Start coding run.",
  "help.topic.coding.step4.caption": "The task field with the model and the run authority below it",
  "help.topic.coding.step5.title": "Answer approvals",
  "help.topic.coding.step5.body":
    "When the agent needs permission, an approval card appears. Choose Approve once or Deny.",
  "help.topic.coding.step6.title": "Finish",
  "help.topic.coding.step6.body":
    "Follow the run and its Changes. When you are done, complete the task or start a new one; the Coding History keeps it.",
  "help.topic.coding.note":
    "Secret files and files outside the workspace are never accessible in any mode. Keiko, not the agent, commits, pushes and opens pull requests; a merge always needs a separate approval. A folder without Git allows no commits or pushes.",
  "help.topic.governedGit.title": "Committing, pushing and opening pull requests",
  "help.topic.governedGit.summary":
    "Review changes, commit, push and open or merge pull requests under policy.",
  "help.topic.governedGit.point1": "Review and stage changes",
  "help.topic.governedGit.point2": "Commit and push",
  "help.topic.governedGit.point3": "Open and merge pull requests",
  "help.topic.governedGit.lead":
    "The Git window is the control center of a repository. You review changes, commit them, sync with the remote, and open the Pull Request and Merge panels. Each step is checked against policy.",
  "help.topic.governedGit.step1.title": "Connect a repository",
  "help.topic.governedGit.step1.body":
    "If no repository is connected, choose Connect repository or Clone from URL.",
  "help.topic.governedGit.step2.title": "Stage changes",
  "help.topic.governedGit.step2.body":
    "On the Changes tab select the files you want to commit, or choose Stage all.",
  "help.topic.governedGit.step2.caption": "The Git window with one staged and one open change",
  "help.topic.governedGit.step3.title": "Commit",
  "help.topic.governedGit.step3.body":
    "Write a Summary, or let Keiko draft one with Generate with Keiko, then commit to the current branch. On a protected branch, create a branch first.",
  "help.topic.governedGit.step4.title": "Push",
  "help.topic.governedGit.step4.body":
    "Choose Push, or Publish upstream for a new branch. Keiko never force-pushes and checks every push against policy.",
  "help.topic.governedGit.step5.title": "Open a pull request",
  "help.topic.governedGit.step5.body":
    "Choose Create pull request, check the Preview and the Title, and create or update the pull request. Each create or update asks for your approval.",
  "help.topic.governedGit.step6.title": "Merge",
  "help.topic.governedGit.step6.body":
    "Choose Merge, enter the pull request number, check the Preview, pick a Strategy and merge. A high-risk merge needs your explicit confirmation.",
  "help.topic.governedGit.note":
    "Switching branches and pulling ask before they act. Drafting a commit message needs an activated model. Your repository may require signed commits or block pushes to protected branches.",
  "help.topic.editor.title": "Editing files",
  "help.topic.editor.summary":
    "Open a project folder, edit files and go back to an earlier version.",
  "help.topic.editor.point1": "Open a project folder",
  "help.topic.editor.point2": "Edit and save files",
  "help.topic.editor.point3": "Compare and restore earlier versions",
  "help.topic.editor.lead":
    "The Editor is a file editor for one project folder. You edit files yourself, split the view, and keep a local file history with restore points.",
  "help.topic.editor.step1.title": "Open a folder",
  "help.topic.editor.step1.body":
    "Choose Select folder, or enter the project folder path and choose Open.",
  "help.topic.editor.step2.title": "Pick a file",
  "help.topic.editor.step2.body":
    "Choose a file in the project tree. Show or hide project tree toggles the tree.",
  "help.topic.editor.step2.caption": "The Editor with the project tree and an open file",
  "help.topic.editor.step3.title": "Edit and save",
  "help.topic.editor.step3.body":
    "Make your changes and choose Save. More file actions offers Format and Reload.",
  "help.topic.editor.step4.title": "Split the view",
  "help.topic.editor.step4.body":
    "Split a file to the right or down to work on two places at once.",
  "help.topic.editor.step5.title": "Use the file history",
  "help.topic.editor.step5.body":
    "Open file history to compare an earlier version with the current one, or restore it. Before a restore Keiko saves the current file as a restore point.",
  "help.topic.editor.note":
    "Closing a file with unsaved edits asks whether to save, discard or cancel. If a file changes on disk while it is open, you choose which version to keep. Workspace Trust can restrict workspace scripts.",
  "help.topic.localKnowledge.title": "Creating and using Knowledge Pods",
  "help.topic.localKnowledge.summary":
    "Index local folders and documents as Knowledge Pods for Chat and Quality Intelligence.",
  "help.topic.localKnowledge.point1": "Create a Knowledge Pod",
  "help.topic.localKnowledge.point2": "Connect folders or documents and index them",
  "help.topic.localKnowledge.point3": "Use pods as a source",
  "help.topic.localKnowledge.lead":
    "Local Knowledge is where you create and maintain Knowledge Pods: indexed local folders or documents that Chat and Quality Intelligence can use as a source. The Knowledge Pod window picks one ready pod or Pod Set as a source.",
  "help.topic.localKnowledge.step1.title": "Create a pod",
  "help.topic.localKnowledge.step1.body":
    "Choose Create Knowledge Pod, give it a name and confirm. The pod's details open.",
  "help.topic.localKnowledge.step1.caption": "Local Knowledge with a Knowledge Pod",
  "help.topic.localKnowledge.step2.title": "Connect a source",
  "help.topic.localKnowledge.step2.body":
    "Under Connect knowledge source choose a folder or documents and choose Connect.",
  "help.topic.localKnowledge.step3.title": "Index",
  "help.topic.localKnowledge.step3.body":
    "Choose Index now. The state shows Ready once the pod can be used.",
  "help.topic.localKnowledge.step4.title": "Combine pods",
  "help.topic.localKnowledge.step4.body":
    "Create a Knowledge Pod Set to use several pods together, or add a pod to the workspace as a card.",
  "help.topic.localKnowledge.step5.title": "Use it as a source",
  "help.topic.localKnowledge.step5.body":
    "In a Chat choose the pod as a source. In the Knowledge Pod window pick it from the source list.",
  "help.topic.localKnowledge.note":
    "Pods are stored locally. Jira and GitHub Pods are also created here. Removing a source or deleting a set asks first, and deleting a pod asks you to type its name.",
  "help.topic.figma.title": "Capturing Figma screens",
  "help.topic.figma.summary":
    "Capture the screens of a Figma board as a stored snapshot and use them as a source.",
  "help.topic.figma.point1": "Snapshot a Figma frame or section",
  "help.topic.figma.point2": "Inspect a screen as image or structure",
  "help.topic.figma.point3": "Use screens as a Quality Intelligence source",
  "help.topic.figma.lead":
    "The Figma Snapshot window captures the screens of a Figma board section as a stored snapshot that does not change afterwards. You look at single screens and use them as a source for Quality Intelligence.",
  "help.topic.figma.step1.title": "Copy the link in Figma",
  "help.topic.figma.step1.body":
    "In Figma select a frame or section and copy its link with Copy link to selection.",
  "help.topic.figma.step2.title": "Paste the board link",
  "help.topic.figma.step2.body":
    "Paste the link into Board link. Before the first snapshot of a board, confirm that the configured Figma token is read-only.",
  "help.topic.figma.step2.caption": "The Figma window with the board link field",
  "help.topic.figma.step3.title": "Take the snapshot",
  "help.topic.figma.step3.body": "Choose Snapshot. Large boards can take a few minutes.",
  "help.topic.figma.step4.title": "Inspect a screen",
  "help.topic.figma.step4.body":
    "Click a screen to open it in a Figma view. There you can inspect or copy its JSON, or drag it out as a separate JSON or image window.",
  "help.topic.figma.step5.title": "Use it as a source",
  "help.topic.figma.step5.body":
    "Choose Add to workspace to make a screen a Quality Intelligence source. Snapshot again captures the current state of the board.",
  "help.topic.figma.note":
    "Keiko needs a read-only Figma access token, which you enter in the model gateway setup. The token stays on the server and never reaches the page. Generated code is only a proposal and is never applied automatically.",
  "help.topic.settings.title": "Setting up Keiko",
  "help.topic.settings.summary":
    "Connect models and MCP servers and set language, editor and security options.",
  "help.topic.settings.point1": "Connect and activate models",
  "help.topic.settings.point2": "Add MCP servers",
  "help.topic.settings.point3": "Set language, editor and security",
  "help.topic.settings.lead":
    "Settings is where you connect Keiko to your models and tools and adjust how it behaves. Each tab covers one area.",
  "help.topic.settings.step1.title": "Connect models",
  "help.topic.settings.step1.body":
    "On the Models tab connect your model gateway with its address and access token, check readiness and activate the models you want to use. Credentials are stored locally and never sent back to the page.",
  "help.topic.settings.step1.caption": "The Models tab with an activated model",
  "help.topic.settings.step2.title": "Add MCP servers",
  "help.topic.settings.step2.body":
    "On the MCP tab add MCP servers or import them as JSON. Chat and the Coding Workbench can then use them.",
  "help.topic.settings.step3.title": "Adjust general options",
  "help.topic.settings.step3.body":
    "On the General tab choose the language, the assistant voice, the workspace background and how updates are handled.",
  "help.topic.settings.step4.title": "Set up the editor",
  "help.topic.settings.step4.body":
    "The Editor, Languages and Debugging tabs hold editor settings, keyboard shortcuts, snippets, language servers and debugging.",
  "help.topic.settings.step5.title": "Check security",
  "help.topic.settings.step5.body":
    "On the Security tab manage browser approvals, set the autonomy mode under Autonomy and governance and open Workspace Trust. A mode above your deployment's limit cannot be chosen.",
  "help.topic.settings.note":
    "Knowledge Pods and their Jira and GitHub connections are not set up here but in Local Knowledge. An activated model stays activated across restarts as long as its configuration does not change.",
  "window.type.governedGit.title": "Git",
  "window.type.governedGit.desc": "Branch, stage, commit, and publish",
  "window.type.governedPullRequest.title": "Pull Request",
  "window.type.governedPullRequest.desc": "Open a review-ready PR under policy",
  "window.type.governedMerge.title": "Merge",
  "window.type.governedMerge.desc": "Merge a review-ready PR under policy",
  "window.field.title": "Title",
  "window.field.folder": "Folder",
  "window.field.filePath": "File path",
  "window.field.url": "URL",
  "window.field.projectPath": "Project path",
  "window.field.workingDirectory": "Working directory",
  "window.field.previewState": "Preview state",
  "window.field.runId": "Run ID",
  "window.field.headBranch": "Head branch",
  "window.placeholder.chatTitle": "Name this conversation",
  "window.placeholder.folderPath": "/absolute/folder/path",
  "window.placeholder.relativeFilePath": "optional relative file path",
  "window.placeholder.url": "https://…",
  "window.placeholder.runId": "e.g. r-2026-06-01-…",
  "window.default.chatTitle": "New chat",
  "window.zoomOut": "Zoom {label} content out",
  "window.zoomReset": "{percent}% — reset {label} content zoom",
  "window.zoomIn": "Zoom {label} content in",
  "window.controls": "{label} window controls",
  "window.minimize": "Minimize {label} window",
  "window.restore": "Restore {label} window",
  "window.fullscreen": "Full screen {label} window",
  "window.close": "Close {label} window",
  "workspace.connect.fallbackTitle": "window",
  "workspace.connect.start":
    "Connecting from {title}. Tab to a highlighted window and press Enter on it or one of its connection ports to connect. Press Escape to cancel.",
  "workspace.connect.cancelled": "Connection cancelled",
  "workspace.connect.notConnected": "Could not connect.",
  "workspace.connect.connected": "Connected",
  "workspace.connect.connectedWith": "Connected: {label}",
  "newWindow.title": "New {label} window",
  "newWindow.open": "Open {label}",
  "newWindow.empty": "Add a new {label} window to your workspace.",
  "newWindow.unexpectedError": "Something went wrong.",
  "nativeDialog.busy": "A native dialog is already open. Close it first.",
  "nativeDialog.unsupported":
    "Native dialogs are unavailable on this platform. Enter the path manually.",
  "nativeDialog.selectFolder": "Select folder",
  "command.group.create": "Create",
  "command.group.tools": "Tools",
  "command.group.layout": "Layout",
  "command.group.view": "View",
  "command.group.edit": "Edit",
  "command.group.commands": "Commands",
  "command.group.editor": "Editor",
  "command.new": "New {label}",
  "command.open": "Open {label}",
  "command.openEditorSettings": "Open Editor settings",
  "command.toggleTheme": "Toggle light / dark theme",
  "command.undo": "Undo (window and panel changes only)",
  "command.undoLabelled": "Undo: {label}",
  "command.redo": "Redo (window and panel changes only)",

  // #3591: gateway failures on the desktop chat surfaces (format-error.ts). A slow gateway is not a
  // broken gateway, and neither text blames the size of the request.
  "chat.modelSelectionUnavailable":
    "The selected model is temporarily unavailable. Choose another available model or wait for it to recover.",
  "chat.error.modelNotReady.title": "Model verification needed",
  "chat.error.modelNotReady.message":
    "A readiness check is missing, no longer valid, or failed for the selected model.",
  "chat.error.modelNotReady.remediation":
    "Open Settings > Models, run the readiness check for the selected model, then send your message again.",
  "chat.error.modelNotReady.action": "Open model verification",
  "chat.error.capabilityUnavailable.title": "Model capability unavailable",
  "chat.error.capabilityUnavailable.message":
    "The selected model cannot currently run the required Chat capabilities.",
  "chat.error.capabilityUnavailable.remediation":
    "Choose an available Chat model that supports the required capabilities.",
  "chat.error.scopeChanged.title": "Connected sources changed",
  "chat.error.scopeChanged.message":
    "The connected sources changed in the meantime. The request was not run with an outdated source list.",
  "chat.error.scopeChanged.remediation":
    "Check the Chat's current sources, then send your request again.",
  "chat.error.jiraAuthentication.title": "Jira authentication failed",
  "chat.error.jiraAuthentication.message":
    "Jira rejected the token of this connection. It may have expired or been revoked.",
  "chat.error.jiraAuthentication.remediation":
    "Open the Local Knowledge window, replace the token on the Jira Pod and verify the connection. This Chat and its draft stay as they are. Before requesting another change, check its outcome in Jira.",
  "chat.error.knowledgePodUnavailable.title": "Knowledge Pod unavailable",
  "chat.error.knowledgePodUnavailable.message":
    "The selected Knowledge Pod no longer exists or is being deleted. Choose another Knowledge Pod.",
  "chat.error.knowledgePodUnavailable.remediation":
    "The list has been refreshed. Pick a Knowledge Pod from it.",
  "chat.error.knowledgeStoreUnavailable.title": "Knowledge Pods cannot be checked",
  "chat.error.knowledgeStoreUnavailable.message":
    "The Knowledge Pod store is unavailable, so the selection could not be checked. Try again in a moment.",
  "chat.error.knowledgeStoreUnavailable.remediation": "If this keeps happening, restart Keiko.",
  "chat.error.jiraPodUnavailable.title": "Jira Pod no longer available",
  "chat.error.jiraPodUnavailable.message":
    "The Jira Pod bound to this chat is no longer available. Choose a Jira Pod again.",
  "chat.error.jiraPodUnavailable.remediation":
    "Open the Connectors menu above the conversation and switch on a Jira Pod, then send your message again.",
  "chat.error.jiraPodVerification.title": "Jira Pod needs verification",
  "chat.error.jiraPodVerification.message":
    "The Jira Pod must be verified again before this chat can use it. Verify it in the Local Knowledge window.",
  "chat.error.jiraPodVerification.remediation":
    "Open the Local Knowledge window, verify the Jira connection, then send your message again.",
  "chat.error.jiraPodConnectionChanged.title": "Jira connection changed",
  "chat.error.jiraPodConnectionChanged.message":
    "The Jira connection changed after this chat chose its Jira Pod. Choose the Jira Pod again.",
  "chat.error.jiraPodConnectionChanged.remediation":
    "Open the Connectors menu above the conversation and switch the Jira Pod on again, then send your message again.",
  "chat.error.gatewayTimeout.title": "Model gateway did not answer in time",
  "chat.error.gatewayTimeout.message":
    "The model gateway did not complete the request within Keiko's wait limit. Keiko keeps waiting for minutes on a slow gateway, so this usually means the gateway or the model stalled — not that the request was too large.",
  "chat.error.gatewayTimeout.remediation":
    "Retry, or check gateway URL, proxy, and deployment in Settings if it keeps happening.",
  "chat.error.gatewayOutputExhausted.title": "Model ran out of output budget",
  "chat.error.gatewayOutputExhausted.message":
    "The model used its whole output budget before producing an answer, usually on reasoning. Have the gateway declare a larger max_output_tokens for this model, or choose a model with a smaller reasoning share, then retry.",
  "chat.error.gatewayOutputExhausted.remediation":
    "Raise the model's max output tokens in Settings, or switch to a model with a smaller reasoning share, then retry.",
  "chat.error.streamStalled.title": "Connection to the answer interrupted",
  "chat.error.streamStalled.message":
    "The connection to Keiko delivered nothing for a minute. The answer was stopped.",
  "chat.error.streamStalled.remediation":
    "Send the message again. If it keeps happening, check the network, the proxy, or whether Keiko restarted.",
  "chat.error.contextOverflow.title": "Request larger than the context window",
  "chat.error.contextOverflow.message":
    "The request exceeds the model's context window. If the provider reports its window, Keiko adopts it.",
  "chat.error.contextOverflow.remediation":
    "Shorten the message or choose a model with a larger context window.",
  "chat.error.attemptAdmission.title": "Request attempt limit reached",
  "chat.error.attemptAdmission.message":
    "Keiko stopped further model attempts to stay within this request's limits. An earlier attempt may have used tokens even though no answer was received.",
  "chat.error.attemptAdmission.remediation":
    "Check the model gateway before sending a new request.",
  "chat.error.attachmentOversized.message": "Attached content is too large. Shorten or remove it.",
  "chat.error.group.retry.title": "Please try again",
  "chat.error.group.retry.message": "That did not go through just now. This is usually temporary.",
  "chat.error.group.retry.remediation":
    "Send your message again in a moment. If it keeps happening, give the Support ID to whoever runs Keiko.",
  "chat.error.group.stopped.title": "Stopped",
  "chat.error.group.stopped.message": "This answer was stopped.",
  "chat.error.group.stopped.remediation": "Send your message again if you still want an answer.",
  "chat.error.group.inProgress.title": "An answer is still being written",
  "chat.error.group.inProgress.message": "This chat is still working on the previous message.",
  "chat.error.group.inProgress.remediation":
    "Wait for the answer to finish, or stop it, then send your message.",
  "chat.error.group.modelDeclined.title": "The model declined this request",
  "chat.error.group.modelDeclined.message":
    "The model chose not to answer this request. Sending it again unchanged gets the same result.",
  "chat.error.group.modelDeclined.remediation": "Rephrase the request or ask in a different way.",
  "chat.error.group.gatewaySignIn.title": "The model gateway refused the sign-in",
  "chat.error.group.gatewaySignIn.message":
    "Keiko's access key for the model gateway was not accepted.",
  "chat.error.group.gatewaySignIn.remediation":
    "Only the person who runs the model gateway can fix this: the sign-in (API key) has to be renewed in Settings.",
  "chat.error.group.proxyUnreachable.title": "The proxy cannot be reached",
  "chat.error.group.proxyUnreachable.message":
    "Keiko cannot reach the proxy that leads to the model gateway.",
  "chat.error.group.proxyUnreachable.remediation":
    "Ask the person who runs the network to check the proxy address and that the proxy is running.",
  "chat.error.group.proxySignIn.title": "The proxy asks for a sign-in",
  "chat.error.group.proxySignIn.message":
    "The proxy in front of the model gateway rejected Keiko's sign-in or needs one.",
  "chat.error.group.proxySignIn.remediation":
    "Ask the person who runs the network for the proxy credentials and enter them in Settings.",
  "chat.error.group.proxyFailed.title": "The connection through the proxy failed",
  "chat.error.group.proxyFailed.message":
    "The proxy could not set up the connection to the model gateway.",
  "chat.error.group.proxyFailed.remediation":
    "Try again. If it keeps happening, ask the person who runs the network to check the proxy and the gateway address.",
  "chat.error.group.proxyBlocked.title": "The proxy blocks the model gateway",
  "chat.error.group.proxyBlocked.message":
    "A rule of the proxy blocks the connection to the model gateway.",
  "chat.error.group.proxyBlocked.remediation":
    "The network team has to allow this connection; changing Keiko's settings does not help.",
  "chat.error.group.gatewayCertificate.title": "The gateway's certificate is not trusted",
  "chat.error.group.gatewayCertificate.message":
    "The secure connection to the model gateway failed because its certificate is not accepted.",
  "chat.error.group.gatewayCertificate.remediation":
    "Ask the person who runs the model gateway to add the right certificate authority in the gateway settings.",
  "chat.error.group.configChanged.title": "The model settings changed",
  "chat.error.group.configChanged.message":
    "The model gateway settings changed while your message was being sent.",
  "chat.error.group.configChanged.remediation": "Send your message again.",
  "chat.error.group.configInvalid.title": "The model gateway configuration is invalid",
  "chat.error.group.configInvalid.message":
    "Keiko cannot use the configured model gateway settings.",
  "chat.error.group.configInvalid.remediation":
    "Ask the person who runs the model gateway to correct the configuration in Settings > Models.",
  "chat.error.group.modelUnavailable.title": "This model is not available",
  "chat.error.group.modelUnavailable.message": "The model gateway does not know the chosen model.",
  "chat.error.group.modelUnavailable.remediation": "Choose another model in the model picker.",
  "chat.error.group.noModel.title": "No model is set up",
  "chat.error.group.noModel.message": "Keiko has no model to answer with.",
  "chat.error.group.noModel.remediation": "Set one up in Settings > Models.",
  "chat.error.group.tooLarge.title": "The request is too large",
  "chat.error.group.tooLarge.remediation":
    "Reduce the selected scope or remove large attachments, then send it again.",
  "chat.error.group.unsupported.title": "That cannot be used here",
  "chat.error.group.unsupported.remediation":
    "Remove the attachment, or choose another model or option.",
  "chat.error.group.invalidPath.title": "The folder or file cannot be used",
  "chat.error.group.invalidPath.remediation": "Choose another folder or file in Files.",
  "chat.error.group.reload.title": "Something changed — reload",
  "chat.error.group.reload.message":
    "The chat, the project or a selection changed while you were working.",
  "chat.error.group.reload.remediation": "Reload the chat view and send your message again.",
  "chat.error.group.chatClosed.title": "This chat is in the trash",
  "chat.error.group.chatClosed.message": "A chat in the trash cannot receive messages.",
  "chat.error.group.chatClosed.remediation": "Restore the chat or open another one.",
  "chat.error.group.regenerateRefused.title": "This answer cannot be regenerated",
  "chat.error.group.regenerateRefused.message":
    "Regenerating is not possible while a folder, a Knowledge Pod, Jira or Git changes are connected.",
  "chat.error.group.regenerateRefused.remediation": "Send the question again as a new message.",
  "chat.error.group.other.title": "That did not work",
  "chat.error.group.other.remediation":
    "Try again. If it keeps happening, give the Support ID to whoever runs Keiko.",

  // Editor-agent surface messages live in the lazy `editor-agent-i18n.ts` namespace so opening the
  // workspace shell does not preload editor-only translations. Issue #2120 added the localized
  // agent-presence-indicator labels to that lazy namespace (EN/DE) rather than this shell catalog.
  // M7 editor personalization messages likewise live in the lazy `settings-i18n.ts` namespace;
  // this catalog touch records the required English-copy review without preloading editor settings.
  // The Epic #2092 audit follow-up (verification-target scoping in EditorRuntimeWidget.tsx, tab-
  // eviction correctness in ProblemsPanel.tsx) is purely behavioral and introduces no new strings;
  // Problems-panel text lives in the lazy `problems-i18n.ts` namespace, also unaffected.
  // Governed-debug panel, gutter, prompt, command, status, and accessibility text lives in the
  // existing lazy `debugging-i18n.ts` EN/DE catalog so dormant debugging stays out of the shell.
  // The Epic #2096 audit follow-up added the accessible breakpoint-text dialog, the keyboard-
  // reachable breakpoint inventory, the current-execution-line gutter marker, the exception-pause
  // announcement, and the setVariable side-effect disclosure to that same lazy `debugging-i18n.ts`
  // namespace, so no new shell-catalog keys are introduced here either.
  // The Epic #2093 audit follow-up (unavailable-repository contract-shape fix in gitRoutes.ts,
  // wiring the previously-dead EditorAgentSessionSnapshot.gitContextSummary producer in
  // EditorRuntimeWidget.tsx) is likewise purely behavioral and introduces no new strings; the
  // source-control labels it touches live in the lazy `editor-source-control-i18n.ts` namespace.
  // The Epic #2095 audit follow-up added the AI-assist activation confirm dialog's
  // confirmTitle/confirmAccept/confirmDecline keys to the lazy `settings-i18n.ts` namespace
  // (replacing a window.confirm() call) rather than this shell catalog.

  "chat.voice": "Voice",

  "chat.error.supportId": "Support ID: {correlationId}",

  "chat.grounding.sourceLimit":
    "Source limit reached — this chat already has {connectedCount} of {cap} connected sources. Disconnect a source before connecting another.",
  "chat.grounding.readyChatRequired": "Open a ready chat window before connecting a source.",
  "chat.grounding.localFolderRequired": "Choose a local folder before connecting it to chat.",
  "chat.grounding.scopeOwnershipMissing":
    "This source connection cannot be restored uniquely. You can remove the connection while keeping the chat’s sources.",
  "chat.grounding.forgetConnection": "Remove connection only; keep chat sources",
  "chat.grounding.recoveryRequired":
    "Chat grounding recovery failed. Reload the chat before connecting another source.",
  "chat.grounding.timeoutBlocked":
    "Chat grounding is blocked after a timeout. Reload the chat before trying again.",
  "chat.grounding.connectSourceFailed":
    "Keiko could not connect that source. Check that it is still available and try again.",
  "chat.grounding.sourceUpdatePending": "Updating connected sources. Your draft is preserved.",
  "chat.grounding.sourceUpdateFailed":
    "Could not update connected sources. Reconnect the source before sending; your draft is preserved.",
  "chat.grounding.connectKnowledgeFailed":
    "Keiko could not connect that knowledge source. Check that it is still available and try again.",
  "chat.grounding.gitChangeSavedRefreshUnavailable":
    "Git change saved. The chat view could not be fully refreshed.",
  "chat.grounding.connectGitChangeFailed":
    "Keiko could not connect that Git change. Check that the repository and branches are still available and try again.",

  "memoria.settings.mode.hydrateError":
    "The memory autonomy mode could not be loaded. Waiting memories stay proposals.",
  "memoria.settings.mode.persistError":
    "The memory autonomy mode could not be saved. The previous mode remains active.",

  "footer.status": "Workspace status",
  "footer.version": "Keiko version {version}",
  "footer.versionLoading": "version loading",
  "footer.versionUnavailable": "version unavailable",
  "footer.windowSingular": "{count} window",
  "footer.windowPlural": "{count} windows",
  "footer.openWindows": "Open windows",
  "footer.minimized": "Minimized",
  "footer.fullscreen": "Fullscreen",
  "footer.visible": "Visible",
  "footer.restore": "Restore",
  "footer.focus": "Focus",
  "footer.windowAction": "{action} {title} window{suffix}",
  "settings.title": "Settings",
  "updates.notice.loadFailed": "The update notice could not be loaded. Open Updates to check.",
  "updates.versionUnknown": "unknown",

  "updates.status.current": "Keiko is up to date",
  "updates.status.available": "Update available",
  "updates.status.critical": "Critical update available",
  "updates.status.unavailable": "Update status unavailable",
  "updates.status.releaseUnavailable": "Update check unavailable",
  "updates.status.installing": "Installing update",
  "updates.status.restart": "Restart required",
  "updates.status.success": "Update installed",
  "updates.status.failed": "Update failed",

  "updates.remediation.none": "No action required",
  "updates.remediation.restart": "Restart required",
  "updates.remediation.repair": "Local state repair",
  "updates.remediation.reindex": "Local Knowledge Reindex",
  "updates.remediation.migration": "Migration required",
  "updates.remediation.manualReview": "Review required",

  "updates.manual.copySelected": "Text selected. Use your system copy shortcut.",

  "updates.manual.copyFailed": "Copy failed. Select the text and copy it manually.",

  "updates.actionStatus.notNeeded": "Not needed",
  "updates.actionStatus.pending": "Pending",
  "updates.actionStatus.running": "Running",
  "updates.actionStatus.completed": "Completed",
  "updates.actionStatus.failed": "Failed",
  "updates.actionStatus.deferred": "Deferred",
  "updates.actionStatus.manualReview": "Review required",
  "updates.featureState.ready": "Ready",
  "updates.featureState.degraded": "Degraded",
  "updates.featureState.unavailable": "Unavailable",
  "updates.featureState.manualReview": "Review required",
  "updates.phase.preparing": "Preparing update",
  "updates.phase.running": "Installing update",
  "updates.phase.restartRequired": "Restart required",
  "updates.phase.succeeded": "Update installed",
  "updates.phase.failed": "Update failed",
  "updates.phase.cancelled": "Update cancelled",
  "select.placeholder": "Select an option",
  "workspace.empty.newChat": "Start a new chat",
  "workspace.notice.dismiss": "Dismiss workspace notice",
  "workspace.windowLimitReached":
    "The workspace already has {limit} open windows. Close a window and try again.",
  "workspace.empty.description": "Empty workspace. Open a window to start working.",
  "workspace.empty.title": "Empty workspace",
  "workspace.empty.subtitle": "Open a window to start working",
  "scope.pill.connectedFolder": "Connected folder",
  "scope.pill.folder": "Folder: {name}",
  "scope.pill.repositoryScope": "Connected root folder",
  "scope.pill.connectedFile": "Connected file",
  "scope.pill.file": "File: {name}",
  "scope.pill.filesConnected": "{count} files connected",
  "connection.noFolder": "no folder selected",
  "connection.uses": "uses {name}",
  "connection.usesFiles": "uses {count} files",
  "connection.usesKnowledge": "uses knowledge",
  "connection.usesGitChange": "uses Git change",
  "connection.usesJson": "uses JSON",
  "connection.usesImage": "uses image",
  "connection.usesView": "uses view",
  "connection.usesSnapshot": "uses snapshot",
  "connection.runsIn": "runs in",
  "connection.usesTools": "uses tools",
  "connection.reviews": "reviews",
  "connection.browses": "browses",
  "connection.delegates": "delegates",
  "connection.connected": "connected",
  "connection.metadata": "Connection: {label}",
  "connection.root": "Root: {value}",
  "connection.path": "Path: {value}",
  "connection.knowledge": "Knowledge: {value}",
  "connection.confirmAria": "Confirm removal of connection: {label}. Activate again to remove.",
  "connection.activeAria":
    "{label} — {intensity} data exchange in progress. Activate to remove connection.",
  "connection.removeAria": "Remove connection: {label}",
  "connection.light": "light",
  "connection.heavy": "heavy",
  "connection.confirmTitle": "Click again to remove: {label}",
  "connection.armTitle": "Click once to arm removal.",
  "connection.removeQuestion": "Remove?",
  "connection.cancelled": "Removal cancelled — the connection was not removed.",
  "chat.grounding.help":
    "Keiko searches connected sources for source-specific answers and labels general knowledge as its own assessment. The model has no file tools. Open a file in Files or mention it with @ to include it in the scope.",
  "scope.missing.add": "Add file to scope",
  "scope.missing.folder": "Connected folder",
  "scope.missing.chooseFolder": "Choose the connected folder",
  "scope.missing.title": "Missing evidence",
  "scope.missing.count": "Keiko has not read {count} declared file(s).",
  "scope.missing.help": "How connected-file search works",
  "scope.missing.followUp":
    "Please check @{path} and answer the previous question using this file.",
  "scope.missing.failed": "The file could not be added to the scope.",
  "scope.pill.filesInFolder": "{count} files in {name}",
  "scope.pill.accessibleWithPath": "{label} ({path})",
  "scope.disconnect.error": "Unable to disconnect scope.",
  "scope.disconnect.aria": "Disconnect {label} from chat",
  "scope.disconnect.title": "Disconnect {label} from chat",
  "scope.disconnect.titleWithPath": "Disconnect {label} from chat ({path})",
  "scope.announcement.removed": "Connected scope removed.",
  "scope.announcement.updated.one": "Connected scope updated: 1 source.",
  "scope.announcement.updated.many": "Connected scope updated: {count} sources.",
  // Issue #3400 (epic #3384) — git-change scope pill (GitChangeScopePill.tsx).

  "scope.budget.pressure.low": "Low",
  "scope.budget.pressure.moderate": "Moderate",
  "scope.budget.pressure.high": "High",
  "scope.budget.pressure.exceeded": "Exceeded",
  "scope.budget.summary": "Last grounded run: {tokens} tokens, {files} files",
  "scope.connect.update": "Update connected scope",
  "scope.connect.repository": "Connect repository",
  "scope.connect.folder": "Connect folder",
  "scope.connect.chat": "Connect to chat",
  "scope.connect.error": "Unable to connect scope.",
  "scope.connect.limitReached":
    "Source limit reached ({connected}/{cap}). Disconnect a source first.",
  "scope.connect.targetAria": "{label}: {target}",
  "scope.connect.selectFirst": "Select a folder or file first",
  "scope.connect.selectFirstSentence": "Select a folder or file first.",
  "scope.connect.noSelectionAria": "Connect to chat (no selection)",
  "scope.connect.connecting": "Connecting…",

  "taskWorkspace.marker.worktree-missing": "Worktree missing",
  "taskWorkspace.marker.gitdir-mismatch": "Git pointer mismatch",
  "taskWorkspace.marker.pointer-stale": "Git pointer missing",
  "taskWorkspace.marker.identity-schema-retired": "Identity rule retired",
  "taskWorkspace.marker.identity-unsupported": "Creation time unsupported",
  "taskWorkspace.marker.head-moved": "HEAD moved",
  "taskWorkspace.marker.branch-deleted": "Branch deleted",
  "taskWorkspace.marker.uncommitted-changes": "Uncommitted changes",
  "taskWorkspace.marker.lock-stale": "Stale lock",
  "taskWorkspace.marker.path-escape": "Path escapes managed root",

  // Graph health panel (#542). A BOUNDED scan may never certify a clean graph, so the copy
  // separates "healthy" from "partial — inconclusive", and every count that came out of a
  // truncated category is worded as a lower bound.

  // Relationship list recovery (error-and-denial-ux.md §"Bounded-query-exceeded UX": the
  // rejected-query banner offers a reset, so a poisoned view state is never a dead end).

  // Bounded impact walk (#542): a failed walk must say so instead of showing an em dash and a
  // permanent "Loading…", and the impacted set excludes the origin relationship itself.

  // Epic #2093 source-control copy is intentionally feature-local so the editor remains lazy.
  // Issue #2150: Workspace.tsx/WindowFrame.tsx changed but added no new
  // user-facing strings — check:ui-i18n flags any edit to a file that uses
  // useTranslate() regardless of the diff, so this file is touched to
  // satisfy that fail-closed gate with no new keys.

  // Issue #2245 (Epic #2238) — Atlassian connector setup, sync, and write-approval surfaces.

  // The voice-dialogue composer motion update adds no user-facing copy; this
  // catalog touch records the required English-copy review for ChatWindow.tsx.
  // The SonarCloud cognitive-complexity refactor (S3776) reflows JSX in
  // ChatWindow.tsx, GatewaySetupDialog.tsx, UpdateWindow.tsx, EditorDiffSurface.tsx,
  // GitClientWindow.tsx, FigmaSnapshotWindow.tsx, QiRunCard.tsx, RunLauncher.tsx, and
  // HealthScanFindings.tsx without changing any user-facing copy; this catalog touch
  // records the required English-copy review.
  // New i18n keys for the quality-widgets retrofit: AgentRunWidget, FilePreview,
  // FilesWidget, PdfCitationPreviewWindow, ReviewWidget, FigmaSnapshotWindow.

  // Settled fetch/pull and push results. Sentence fragments: they are substituted into
  // "gitClientWindow.sync.operationStatus" as {status}. A failed result is ALSO styled and announced
  // as a failure — see git-client/sync-outcome.ts, which owns the severity of every member.

  // Accessible names for the named <section> landmarks the #2721 wave introduced. They were
  // hardcoded English on the role="region" elements these sections replace; a screen reader
  // announces them, so they belong in the catalog like any other user-facing string.
  "runtimeHubWidget.auditMetadataAria": "Runtime audit metadata",
  "installBanner.regionAria": "Install Keiko",
  "markdown.codeBlock.regionAria": "{language} code block",
  "markdown.codeBlock.languageText": "text",
  "connectorPicker.sets.notReadyNotice":
    "{count} Knowledge Pod Sets are not ready to ground answers and are not listed.",
  // "fetched", not "indexed": this count is what the crawler accepted, which is not what landed in
  // the index — `manualPod.progress.index` owns that (0.3.0 audit).
  "manualPod.progress.crawl": "{accepted} pages fetched, {denied} links skipped",
  "manualPod.progress.index": "{processed} of {total} pages indexed",
  "manualPod.progress.gaps": "{failed} pages failed, {skipped} pages skipped",
  "manualPod.progress.gapsTitle": "What was left out",
  "manualPodRefresh.button": "Refresh manual",
  "manualPodRefresh.confirm.body": "Re-crawl and re-index this HTML manual?",
  "manualPodRefresh.confirm.cancel": "Cancel",
  "manualPodRefresh.confirm.confirm": "Refresh manual",
  "manualPodRefresh.progress.running": "Refreshing manual…",
  "manualPodRefresh.state.succeeded": "Manual refreshed",
  "manualPodRefresh.state.partial": "Manual refreshed with gaps; some pages are missing",
  "manualPodRefresh.state.failed": "Refresh failed; the previous manual is unchanged",
  // GovernedPullRequestCard's Description panel (preview -> approve -> apply, epic #3384 #3399).

  "attachment.notice.readFailed":
    'Couldn\'t read "{name}" — it will be skipped. Your message will be sent without it.',
  "attachment.notice.budgetExhausted":
    '"{name}" won\'t be sent — the {limit} attachment limit was already used by earlier files.',
  "attachment.notice.countExceeded":
    '"{name}" won\'t be sent — only the first {max} documents are included.',
  "attachment.notice.nonTextDocument":
    "Couldn't extract text from \"{name}\" — your message will be sent without document text and the model won't receive the file itself.",
  "attachment.notice.noTextLayer":
    '"{name}" holds no readable text (a scan or a picture, for example) — your message will be sent without it. Attach the picture as an image to a model that takes images.',
  "attachment.notice.protectedDocument":
    '"{name}" is password-protected — your message will be sent without it. Remove the protection and attach it again.',
  "attachment.notice.imageUndeliverable":
    '"{name}" won\'t be sent — the model does not receive image attachments in this conversation. Describe what matters about it in your message instead.',
  "settings.models.retrievalEmbeddingUnavailable":
    "Retrieval embedding: passed (model identity unavailable in this report)",
  "settings.models.retrievalEmbeddingIdentity": "Retrieval embedding model: {modelId}{shape}",
  "settings.models.retrievalEmbeddingDimensions": " ({dimensions} dimensions)",
  "permControl.keikoMode": "Keiko-Mode",
  "permControl.zeroStandingRights": "Zero standing rights · Keiko governs",
  "permControl.legacyAccessMode": "Legacy access mode",
  "permControl.askEveryAction": "Ask every action",
  "permControl.fullAccess": "Full access",
  "permControl.noteKeiko":
    "No rights by default. You approve while manual; Keiko governs per policy when autonomous.",
  "permControl.noteLegacyFull": "Legacy: agent acts without prompts.",
  "permControl.noteLegacyAsk": "Legacy: you approve each privileged action.",
} as const;

export type MessageKey = keyof typeof EN_MESSAGES;
export type MessageCatalog = Readonly<Record<MessageKey, string>>;
