import type { EditorM7SettingId } from "@oscharko-dev/keiko-contracts";
import { isSettingsMessageKey, type I18nTranslate, type SettingsMessageKey } from "./settings-i18n";

const SETTING_LABEL_KEYS: Readonly<Record<EditorM7SettingId, SettingsMessageKey>> = {
  fontSize: "settings.editor.setting.fontSize",
  tabSize: "settings.editor.setting.tabSize",
  insertSpaces: "settings.editor.setting.insertSpaces",
  wordWrap: "settings.editor.setting.wordWrap",
  renderWhitespace: "settings.editor.setting.renderWhitespace",
  minimap: "settings.editor.setting.minimap",
  formatOnSave: "settings.editor.setting.formatOnSave",
  externalReload: "settings.editor.setting.externalReload",
  inlineCompletion: "settings.editor.setting.inlineCompletion",
  testGeneration: "settings.editor.setting.testGeneration",
  patchApply: "settings.editor.setting.patchApply",
  watcherExclusions: "settings.editor.setting.watcherExclusions",
  largeFileMode: "settings.editor.setting.largeFileMode",
  modelRetentionCount: "settings.editor.setting.modelRetentionCount",
  modelRetentionBytes: "settings.editor.setting.modelRetentionBytes",
  gitCommitMessagePolicy: "settings.editor.setting.gitCommitMessagePolicy",
  keybindingOverrides: "settings.editor.setting.keybindingOverrides",
  debuggingEnabled: "settings.editor.setting.debuggingEnabled",
};

export function settingLabel(id: EditorM7SettingId, t: I18nTranslate): string {
  return t(SETTING_LABEL_KEYS[id]);
}

/** The name of a setting that a file names; an unknown one shows as it stands in the file. */
export function importedSettingLabel(id: string, t: I18nTranslate): string {
  return Object.hasOwn(SETTING_LABEL_KEYS, id) ? settingLabel(id as EditorM7SettingId, t) : id;
}

/** The closed values of a setting in words; a value a newer server adds still shows as it is. */
export function valueLabel(id: string, value: string, t: I18nTranslate): string {
  const key = `settings.editor.value.${id}.${value}`;
  return isSettingsMessageKey(key) ? t(key) : value;
}
