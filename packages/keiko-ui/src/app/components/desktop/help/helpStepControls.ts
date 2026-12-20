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
  "governedGit.step5.body": ["gitDelivery.preview.title"],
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
    "localKnowledge.readiness.ready",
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
/**
 * The guides whose controls carry a `data-help-target` in the product, so Keiko can point at them.
 * The other guides follow window by window (#4710); until then they are read without pointing.
 */
export const HELP_POINTING_TOPICS = [
  "chat",
  "files",
  "coding",
] as const satisfies readonly HelpTopic[];
type PointingTopic = (typeof HELP_POINTING_TOPICS)[number];

/** A control named by a step of a guide that points. */
type PointingControlKey = {
  [Part in keyof NamedControls]: Part extends `${PointingTopic}.step${number}.body`
    ? NamedControls[Part][number]
    : never;
}[keyof NamedControls];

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
} as const satisfies Partial<Readonly<Record<PointingControlKey, string>>>;
type MenuEntryKey = keyof typeof MENU_OPENERS;

/**
 * Why a control that a pointing guide names has nothing to point at. `contextMenuEntry`: it is an
 * entry of a context menu, which opens at the pointer and has no control of its own in the window.
 */
export type HelpUnanchoredReason = "contextMenuEntry";

/** Every control of a pointing guide's steps that Keiko cannot point at, with the reason. */
export const HELP_UNANCHORED_CONTROLS = {
  "filesWidget.menu.duplicate": "contextMenuEntry",
} as const satisfies Partial<Readonly<Record<PointingControlKey, HelpUnanchoredReason>>>;
type UnanchoredKey = keyof typeof HELP_UNANCHORED_CONTROLS;

/** A control with a `data-help-target` in the product: the attribute's value is this key. */
export type HelpTargetId =
  Exclude<PointingControlKey, MenuEntryKey | UnanchoredKey> | (typeof MENU_OPENERS)[MenuEntryKey];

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

function isPointingTopic(topic: HelpTopic): topic is PointingTopic {
  return (HELP_POINTING_TOPICS as readonly HelpTopic[]).includes(topic);
}

function isMenuEntry(control: PointingControlKey): control is MenuEntryKey {
  return Object.hasOwn(MENU_OPENERS, control);
}

function isUnanchored(control: PointingControlKey): control is UnanchoredKey {
  return Object.hasOwn(HELP_UNANCHORED_CONTROLS, control);
}

function targetOf(control: PointingControlKey): HelpTargetId | null {
  if (isUnanchored(control)) return null;
  return isMenuEntry(control) ? MENU_OPENERS[control] : control;
}

type PointingPart = Extract<keyof NamedControls, `${PointingTopic}.step${number}.body`>;

function isNamedPart(part: string): part is PointingPart {
  return Object.hasOwn(HELP_NAMED_CONTROLS, part);
}

/**
 * The targets Keiko can point at for step `step` (counted from 1) of the guide `topic`: none for a
 * guide that does not point yet, and none for a step that names no control.
 */
export function helpStepTargets(topic: HelpTopic, step: number): readonly HelpStepTarget[] {
  if (!isPointingTopic(topic)) return [];
  const part = `${topic}.step${String(step)}.body`;
  const controls: readonly PointingControlKey[] = isNamedPart(part)
    ? HELP_NAMED_CONTROLS[part]
    : [];
  const targets = new Set<HelpTargetId>();
  for (const control of controls) {
    const target = targetOf(control);
    if (target !== null) targets.add(target);
  }
  return [...targets].map((target) => ({ target, home: TARGET_HOMES[target] ?? topic }));
}
