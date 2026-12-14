import { describe, expect, it } from "vitest";
import { DE_LOCAL_KNOWLEDGE_MESSAGES } from "@/app/local-knowledge/local-knowledge-i18n.de";
import { EN_LOCAL_KNOWLEDGE_MESSAGES } from "@/app/local-knowledge/local-knowledge-i18n.en";
import { DE_MESSAGES } from "@/lib/i18n-messages.de";
import { EN_MESSAGES } from "@/lib/i18n-messages.en";
import { OPTIONAL_WIDGET_DE_MESSAGES } from "@/lib/i18n-messages.optional.de";
import { OPTIONAL_WIDGET_EN_MESSAGES } from "@/lib/i18n-messages.optional.en";
import { DE_CODING_WORKBENCH_MESSAGES } from "../widgets/coding-workbench/coding-workbench-i18n.de";
import { EN_CODING_WORKBENCH_MESSAGES } from "../widgets/coding-workbench/coding-workbench-i18n.en";
import settingsMessages from "../widgets/panels/settings-i18n.messages.json";
import { translateQi, type QiMessageKey } from "../widgets/quality-intelligence/qi-i18n";

type Locale = "en" | "de";
type Catalog = Readonly<Record<string, string>>;

const LOCALES: readonly Locale[] = ["en", "de"];
const SETTINGS = settingsMessages as Readonly<Record<string, Readonly<Record<Locale, string>>>>;
const CATALOGS: Record<Locale, readonly Catalog[]> = {
  en: [
    EN_MESSAGES,
    OPTIONAL_WIDGET_EN_MESSAGES,
    EN_LOCAL_KNOWLEDGE_MESSAGES,
    EN_CODING_WORKBENCH_MESSAGES,
  ],
  de: [
    DE_MESSAGES,
    OPTIONAL_WIDGET_DE_MESSAGES,
    DE_LOCAL_KNOWLEDGE_MESSAGES,
    DE_CODING_WORKBENCH_MESSAGES,
  ],
};

// A guide sends the person to windows, tabs, fields and buttons by name. Every name must read as
// that control does in the same language (#4651). The rows hold only the control's message key: the
// expected name comes from the control's own catalog, so renaming a control fails the guide that
// still uses the old name.
const NAMED_CONTROLS: Readonly<Record<string, readonly string[]>> = {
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
};

function message(locale: Locale, key: string): string {
  const text =
    CATALOGS[locale].map((catalog) => catalog[key]).find((value) => value !== undefined) ??
    SETTINGS[key]?.[locale] ??
    (key.startsWith("qi.") ? translateQi(locale, key as QiMessageKey) : undefined);
  if (text === undefined) throw new TypeError(`Missing ${locale} text ${key}`);
  return text;
}

/** A control's name without the remark some labels carry, as in "Seed (optional)". */
function controlName(locale: Locale, key: string): string {
  const label = message(locale, key);
  const remark = label.indexOf(" (");
  return remark === -1 ? label : label.slice(0, remark);
}

/** Finds `name` as whole words: "Unpin" does not name "Pin". */
function namesControl(text: string, name: string): boolean {
  const literal = name.replaceAll(/[.*+?^${}()|[\]\\]/gu, String.raw`\$&`);
  return new RegExp(String.raw`(?<!\p{L})${literal}(?!\p{L})`, "u").test(text);
}

const ROWS = LOCALES.flatMap((locale) =>
  Object.entries(NAMED_CONTROLS).flatMap(([part, controls]) =>
    controls.map((control) => [locale, part, control] as const),
  ),
);

describe("controls named in the help guides (#4651)", () => {
  it.each(ROWS)("the %s text %s names %s as its label reads", (locale, part, control) => {
    const text = message(locale, `help.topic.${part}`);
    const name = controlName(locale, control);
    expect(namesControl(text, name), `"${text}" must name "${name}"`).toBe(true);
  });

  it.each([
    ["Unpin takes it out.", "Pin", false],
    ["Pin keeps it.", "Pin", true],
    ["Type into Ask Keiko... and send it.", "Ask Keiko...", true],
    ["Type into Ask Keiko and send it.", "Ask Keiko...", false],
  ])("reads %j as naming %j: %s", (text, name, expected) => {
    expect(namesControl(text, name)).toBe(expected);
  });
});
