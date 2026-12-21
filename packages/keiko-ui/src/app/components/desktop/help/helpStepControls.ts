import type { WindowType } from "../windows/WindowsRegistry";
import type { HelpTopic } from "./helpTopics";

// The controls each guide text names (#4651), keyed by the text's message key below
// `help.topic.`. An entry is the message key of the control's own label, so two readers share one
// list: the wording test proves the guide spells the control as it reads on screen, and pointing
// (#4710) marks that control in the real window. The same key is the control's `data-help-target`.
export const HELP_NAMED_CONTROLS = {
  "chat.step1.body": ["chat.model.change", "rail.settings", "settings.tabs.models"],
  "chat.step2.body": ["chat.grounding.modelOnly", "chat.grounding.liveFiles"],
  "chat.step3.body": ["attachment.attachFile"],
  "chat.step4.body": ["chat.composer.placeholder", "chat.send.cancel"],
  "chat.step5.body": ["chat.regenerate.action"],
  "chat.note": ["chat.connectors.title", "chat.connectors.access"],
  "files.step1.body": ["filesWidget.rootBar.open"],
  "files.step4.body": [
    "filesWidget.newFile",
    "filesWidget.newFolder",
    "filesWidget.refresh",
    "filesWidget.menu.duplicate",
  ],
  "files.step5.body": ["chat.grounding.liveFiles"],
  "chatHistory.step1.body": ["chatHistoryPanel.ui.search"],
  "chatHistory.step2.body": ["chat.history.tab.active", "chat.history.tab.deleted"],
  "chatHistory.step3.body": ["chatHistoryPanel.ui.new"],
  "chatHistory.step4.body": ["chat.history.action.renameLabel", "common.save"],
  "chatHistory.step5.body": ["chat.history.tab.deleted", "chat.history.action.restoreLabel"],
  "chatHistory.note": ["chat.history.tab.active", "chat.history.tab.deleted"],
  "codingHistory.step1.body": [
    "codingWorkbench.history.search",
    "codingWorkbench.history.active",
    "codingWorkbench.history.completed",
  ],
  "codingHistory.step2.body": ["codingWorkbench.history.new"],
  "codingHistory.step4.body": [
    "codingWorkbench.history.exportJson",
    "codingWorkbench.history.exportMarkdown",
  ],
  "codingHistory.step5.body": ["codingWorkbench.history.import"],
  "memoria.step1.body": ["memoria.profileTitle", "memoria.searchRegion"],
  "memoria.step2.body": ["memoria.evidence.show"],
  "memoria.step3.body": ["memoria.actions.correct", "memoria.dialog.metadata"],
  "memoria.step4.body": ["memoria.actions.pin", "memoria.actions.unpin", "memoria.profileTitle"],
  "memoria.step5.body": ["memoria.deleteRecord", "memoria.deleteAll"],
  "memoria.step6.body": ["memoria.enablement.label", "memoria.journal.open"],
  "memoria.note": ["memoria.notUsed"],
  "quality.step1.body": ["qi.launcher.newRun", "qi.launcher.sourceType", "common.browse"],
  "quality.step2.body": ["qi.launcher.policyProfile", "qi.launcher.seedOptional"],
  "quality.step3.body": ["qi.launcher.generateTestCases"],
  "quality.step4.body": ["qi.review.reopen"],
  "quality.step5.body": [
    "qi.export.title",
    "qi.export.download",
    "qi.export.preview",
    "qi.export.approvedOnly",
  ],
  "promptEnhancer.step1.body": ["promptEnhancer.field.rawPrompt"],
  "promptEnhancer.step2.body": ["promptEnhancer.analysis.profile"],
  "promptEnhancer.step3.body": [
    "promptEnhancer.controls.model",
    "promptEnhancer.model.deterministicOnly",
  ],
  "promptEnhancer.step4.body": ["promptEnhancer.action.enhance"],
  "promptEnhancer.step5.body": ["promptEnhancer.action.copy", "promptEnhancer.action.clear"],
  "promptEnhancer.note": ["promptEnhancer.action.clear"],
  "coding.step1.body": ["codingWorkbench.setup.title", "codingWorkbench.setup.submit"],
  "coding.step2.body": ["codingWorkbench.composer.model.label"],
  "coding.step3.body": [
    "codingWorkbench.composer.authority.label",
    "codingWorkbench.mode.governed-assist.label",
    "codingWorkbench.mode.supervised-coding.label",
    "codingWorkbench.mode.autonomous-delivery.label",
  ],
  "coding.step4.body": ["codingWorkbench.task.start"],
  "coding.step5.body": ["codingWorkbench.approval.approve", "codingWorkbench.approval.deny"],
  "coding.step6.body": ["codingWorkbench.changes.title", "rail.codingHistory"],
  "governedGit.step1.body": ["gitClientWindow.ui.connectRepo", "gitClientWindow.ui.cloneFromUrl"],
  "governedGit.step2.body": ["gitClientWindow.ui.tabChanges", "gitClientWindow.ui.stageAll"],
  "governedGit.step3.body": ["commitComposer.field.summary", "commitComposer.action.generateDraft"],
  "governedGit.step4.body": ["gitClientWindow.sync.push", "gitClientWindow.sync.publishUpstream"],
  "governedGit.step5.body": [
    "commitComposer.action.createPullRequest",
    "gitDelivery.preview.title",
  ],
  "governedGit.step6.body": ["boundRoot.surface.governedMerge", "gitDelivery.preview.title"],
  "editor.step1.body": ["nativeDialog.selectFolder", "editor.empty.open"],
  "editor.step3.body": [
    "editor.ui.save",
    "editor.actions.more",
    "editor.actions.format",
    "editor.actions.reload",
  ],
  "editor.step5.body": ["editor.fileHistory.open"],
  "editor.note": ["window.type.workspaceTrust.title"],
  "localKnowledge.lead": ["rail.localKnowledge", "window.type.connector.title"],
  "localKnowledge.step1.body": ["localKnowledge.create.title"],
  "localKnowledge.step2.body": [
    "localKnowledge.detail.connect.title",
    "localKnowledge.detail.connect.connect",
  ],
  "localKnowledge.step3.body": [
    "localKnowledge.detail.actions.index.button",
    "localKnowledge.state.ready",
  ],
  "localKnowledge.step4.body": ["grounded.knowledge.podSet", "localKnowledge.row.addToWorkspace"],
  "figma.lead": ["rail.figma"],
  "figma.step2.body": ["figmaSnapshotWindow.form.boardLinkLabel"],
  "figma.step3.body": ["figmaSnapshotWindow.form.snapshotButton"],
  "figma.step5.body": [
    "figmaSnapshotWindow.screenCard.addToWorkspace",
    "figmaSnapshotWindow.result.resnapshotButton",
  ],
  "settings.step1.body": ["settings.tabs.models"],
  "settings.step2.body": ["settings.tabs.mcp"],
  "settings.step3.body": ["settings.tabs.general"],
  "settings.step4.body": [
    "settings.tabs.editor",
    "settings.tabs.languages",
    "settings.tabs.debugging",
  ],
  "settings.step5.body": [
    "settings.tabs.security",
    "settings.autonomy.title",
    "window.type.workspaceTrust.title",
  ],
  "settings.note": ["rail.localKnowledge"],
} as const satisfies Partial<
  Readonly<
    Record<
      `${HelpTopic}.${"lead" | "note" | `step${1 | 2 | 3 | 4 | 5 | 6}.body`}`,
      readonly string[]
    >
  >
>;

type NamedControls = typeof HELP_NAMED_CONTROLS;
type StepPart = Extract<keyof NamedControls, `${HelpTopic}.step${number}.body`>;

/** A control named by a step of a guide. Leads and notes are read aloud, not pointed at. */
type StepControlKey = NamedControls[StepPart][number];

/** The app's frame around the workspace: the rails and the header. */
type HelpControlHome = "shell" | WindowType;

// An entry of a menu is on screen only while the person has that menu open, so a step that names
// one points at the control that opens the menu. The value is that control's own label key.
const MENU_OPENERS = {
  "chat.grounding.modelOnly": "chat.grounding.label",
  "chat.grounding.liveFiles": "chat.grounding.label",
  "codingWorkbench.mode.governed-assist.label": "codingWorkbench.composer.authority.label",
  "codingWorkbench.mode.supervised-coding.label": "codingWorkbench.composer.authority.label",
  "codingWorkbench.mode.autonomous-delivery.label": "codingWorkbench.composer.authority.label",
  "promptEnhancer.model.deterministicOnly": "promptEnhancer.controls.model",
  "editor.actions.format": "editor.actions.more",
  "editor.fileHistory.open": "editor.actions.more",
} as const satisfies Partial<Readonly<Record<StepControlKey, string>>>;

// One control that a step names by a second label: its label changes with its state, or the guide
// uses the wording of another message key. The step points at the control under the key it carries.
const OTHER_LABELS = {
  "memoria.actions.unpin": "memoria.actions.pin",
  "qi.export.preview": "qi.export.download",
  "gitClientWindow.sync.publishUpstream": "gitClientWindow.sync.push",
  "boundRoot.surface.governedMerge": "commitComposer.action.merge",
  "gitDelivery.preview.title": "governedDelivery.ui.preview",
  "nativeDialog.selectFolder": "editor.empty.selectFolder",
  "localKnowledge.create.title": "localKnowledge.create.submit",
  "grounded.knowledge.podSet": "localKnowledge.set.submit",
} as const satisfies Partial<Readonly<Record<StepControlKey, string>>>;

const STAND_INS = { ...MENU_OPENERS, ...OTHER_LABELS } as const;
type StandInKey = keyof typeof STAND_INS;

/**
 * Why a control that a step names has nothing to point at. `contextMenuEntry`: it is an entry of a
 * context menu, which opens at the pointer and has no control of its own in the window.
 * `modalDialog`: it sits in a modal dialog, which blocks the rest of the app while it is open, the
 * guide included.
 */
export type HelpUnanchoredReason = "contextMenuEntry" | "modalDialog";

/** Every control of a guide's steps that Keiko cannot point at, with the reason. */
export const HELP_UNANCHORED_CONTROLS = {
  "filesWidget.menu.duplicate": "contextMenuEntry",
  "memoria.dialog.metadata": "modalDialog",
} as const satisfies Partial<Readonly<Record<StepControlKey, HelpUnanchoredReason>>>;
type UnanchoredKey = keyof typeof HELP_UNANCHORED_CONTROLS;

/** A control with a `data-help-target` in the product: the attribute's value is this key. */
export type HelpTargetId =
  Exclude<StepControlKey, StandInKey | UnanchoredKey> | (typeof STAND_INS)[StandInKey];

// A target outside the window its guide explains: in the app's frame, or in another window.
const TARGET_HOMES: Partial<Readonly<Record<HelpTargetId, HelpControlHome>>> = {
  "rail.settings": "shell",
  "rail.codingHistory": "shell",
  "settings.tabs.models": "settings",
  "chat.grounding.label": "chat",
};

export interface HelpStepTarget {
  readonly target: HelpTargetId;
  /** Where the control lives: the app's frame, or a window of this type. */
  readonly home: HelpControlHome;
}

function isStandIn(control: StepControlKey): control is StandInKey {
  return Object.hasOwn(STAND_INS, control);
}

function isUnanchored(control: StepControlKey): control is UnanchoredKey {
  return Object.hasOwn(HELP_UNANCHORED_CONTROLS, control);
}

function targetOf(control: StepControlKey): HelpTargetId | null {
  if (isUnanchored(control)) return null;
  return isStandIn(control) ? STAND_INS[control] : control;
}

function isNamedPart(part: string): part is StepPart {
  return Object.hasOwn(HELP_NAMED_CONTROLS, part);
}

/**
 * The targets Keiko can point at for step `step` (counted from 1) of the guide `topic`: none for a
 * step that names no control.
 */
export function helpStepTargets(topic: HelpTopic, step: number): readonly HelpStepTarget[] {
  const part = `${topic}.step${String(step)}.body`;
  const controls: readonly StepControlKey[] = isNamedPart(part) ? HELP_NAMED_CONTROLS[part] : [];
  const targets = new Set<HelpTargetId>();
  for (const control of controls) {
    const target = targetOf(control);
    if (target !== null) targets.add(target);
  }
  return [...targets].map((target) => ({ target, home: TARGET_HOMES[target] ?? topic }));
}
