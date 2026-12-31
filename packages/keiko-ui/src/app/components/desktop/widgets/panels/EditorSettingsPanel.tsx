"use client";

import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";

import { EDITOR_M11_DEFAULT_PROFILE_REF } from "@oscharko-dev/keiko-contracts/runtime/editor-m11-settings";
import type {
  EditorM7AiActivationStatus,
  EditorM7ReasonCode,
  EditorM7SettingDefinition,
  EditorM7SettingId,
  EditorM7SettingValue,
  EditorM11ResolvedSetting,
} from "@oscharko-dev/keiko-contracts";
import { useEditorSettings, type EditorSettingsEditScope } from "../cards/useEditorSettings";
import { useDialogTabTrap } from "../../hooks/useDialogTabTrap";
import { useModalInteractionLock } from "../../hooks/useModalInteractionLock";
import {
  isSettingsMessageKey,
  useSettingsTranslate as useTranslate,
  type I18nTranslate,
  type SettingsMessageKey,
} from "./settings-i18n";
import { Button } from "../shared/Button";
import { SelectField } from "../shared/SelectField";
import { StatusLabel, type StatusTone } from "../shared/StatusLabel";
import { SettingsIssue } from "./SettingsIssue";
import { KeyboardShortcutsPanel } from "./KeyboardShortcutsPanel";
import { WorkspaceSnippetsPanel } from "./WorkspaceSnippetsPanel";
import { EditorProfilesPanel } from "./EditorProfilesPanel";

import styles from "./EditorSettingsPanel.module.css";

export function EditorSettingsPanel({ root }: { readonly root?: string | undefined }): ReactNode {
  const t = useTranslate();
  const view = useEditorSettings(root);
  const [scope, setScope] = useState<EditorSettingsEditScope>("user");
  const [query, setQuery] = useState("");
  const [modifiedOnly, setModifiedOnly] = useState(false);
  const [pendingAiConfirm, setPendingAiConfirm] = useState<EditorM7SettingId | null>(null);
  const rows = useMemo(
    () =>
      filteredRows(
        view.snapshot?.definitions ?? [],
        view.snapshot?.settings ?? [],
        query,
        modifiedOnly,
        t,
      ),
    [modifiedOnly, query, t, view.snapshot],
  );
  const activeProfile = view.snapshot?.profiles?.activeProfileRef;
  useEffect(() => {
    if (scope === "profile" && activeProfile === EDITOR_M11_DEFAULT_PROFILE_REF) setScope("user");
  }, [activeProfile, scope]);
  const resetVisible = (): void => {
    void view.reset(
      scope,
      rows.map((row) => row.definition.id),
    );
  };
  return (
    <section className={styles.section} aria-labelledby="editor-settings-title">
      <header className={styles.header}>
        <h3 className={styles.title} id="editor-settings-title">
          {t("settings.editor.title")}
        </h3>
        <p className={styles.description}>{t("settings.editor.description")}</p>
      </header>
      <output className={styles.srOnly} aria-live="polite" aria-atomic="true">
        {view.mutating ? t("settings.editor.applying") : ""}
        {view.announcement.length > 0 ? t("settings.editor.applied") : ""}
      </output>
      <div className={styles.toolbar}>
        <label className={styles.field}>
          {t("settings.editor.search")}
          <input
            className={styles.input}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
        </label>
        <SelectField
          label={t("settings.editor.scope")}
          value={scope}
          options={scopeOptions(root, activeProfile, t)}
          onChange={setScope}
        />
        <label className={styles.checkboxField}>
          <input
            className={styles.checkbox}
            type="checkbox"
            checked={modifiedOnly}
            onChange={(event) => setModifiedOnly(event.target.checked)}
          />
          {t("settings.editor.modifiedOnly")}
        </label>
        <Button disabled={view.mutating || rows.length === 0} onClick={resetVisible}>
          {t("settings.editor.resetAll")}
        </Button>
      </div>
      {requiresRoot(scope) && root === undefined ? (
        <p className={styles.empty}>{t("settings.editor.noWorkspace")}</p>
      ) : null}
      {view.issue !== undefined ? (
        <SettingsIssue
          waitsOnPerson={view.issue === "conflict"}
          title={issueCopy(view.issue, t)}
          retryLabel={t("settings.editor.retry")}
          onRetry={() => {
            void view.refresh();
          }}
        />
      ) : null}
      {view.loading && view.snapshot === undefined ? (
        <output className={styles.empty}>{t("settings.editor.loading")}</output>
      ) : null}
      {view.snapshot !== undefined && rows.length === 0 ? (
        <p className={styles.empty}>{t("settings.editor.empty")}</p>
      ) : null}
      <div className={styles.list}>
        {rows.map((row) => (
          <EditorSettingCard
            key={row.definition.id}
            aiStatus={aiStatusForSetting(
              row.definition.id,
              view.snapshot?.aiAssistance?.statuses ?? [],
            )}
            definition={row.definition}
            disabled={view.mutating}
            root={root}
            scope={scope}
            setting={row.setting}
            t={t}
            onReset={(id) => {
              void view.reset(scope, [id]);
            }}
            onSet={(id, value) => {
              if (value === true && requiresAiConfirmation(id)) {
                setPendingAiConfirm(id);
                return;
              }
              void view.setValue(scope, id, value);
            }}
          />
        ))}
      </div>
      <EditorProfilesPanel root={root} view={view} />
      <KeyboardShortcutsPanel root={root} scope={scope} view={view} />
      <WorkspaceSnippetsPanel root={root} />
      {pendingAiConfirm === null ? null : (
        <AiActivationConfirmDialog
          id={pendingAiConfirm}
          t={t}
          onAccept={() => {
            void view.setValue(scope, pendingAiConfirm, true);
            setPendingAiConfirm(null);
          }}
          onDecline={() => {
            setPendingAiConfirm(null);
          }}
        />
      )}
    </section>
  );
}

interface Row {
  readonly definition: EditorM7SettingDefinition;
  readonly setting: EditorM11ResolvedSetting;
}

function aiStatusForSetting(
  id: EditorM7SettingId,
  statuses: readonly EditorM7AiActivationStatus[],
): EditorM7AiActivationStatus | undefined {
  if (id === "inlineCompletion") {
    return statuses.find((status) => status.feature === "inlineCompletion");
  }
  if (id === "testGeneration")
    return statuses.find((status) => status.feature === "testGeneration");
  if (id === "patchApply") return statuses.find((status) => status.feature === "patchApply");
  return undefined;
}

function filteredRows(
  definitions: readonly EditorM7SettingDefinition[],
  settings: readonly EditorM11ResolvedSetting[],
  query: string,
  modifiedOnly: boolean,
  t: I18nTranslate,
): readonly Row[] {
  const normalized = query.trim().toLowerCase();
  return definitions.flatMap((definition) => {
    if (definition.id === "keybindingOverrides") return [];
    const setting = settings.find((entry) => entry.id === definition.id);
    if (setting === undefined) return [];
    if (modifiedOnly && setting.source === "builtInDefault") return [];
    const haystack =
      `${settingLabel(definition.id, t)} ${settingHelp(definition.id, t)}`.toLowerCase();
    return normalized.length === 0 || haystack.includes(normalized)
      ? [{ definition, setting }]
      : [];
  });
}

function EditorSettingCard({
  aiStatus,
  definition,
  disabled,
  root,
  scope,
  setting,
  t,
  onReset,
  onSet,
}: {
  readonly aiStatus: EditorM7AiActivationStatus | undefined;
  readonly definition: EditorM7SettingDefinition;
  readonly disabled: boolean;
  readonly root: string | undefined;
  readonly scope: EditorSettingsEditScope;
  readonly setting: EditorM11ResolvedSetting;
  readonly t: I18nTranslate;
  readonly onReset: (id: EditorM7SettingId) => void;
  readonly onSet: (id: EditorM7SettingId, value: EditorM7SettingValue) => void;
}): ReactNode {
  const unavailableReason = unavailable(definition, setting, scope, root, t);
  const controlDisabled = disabled || unavailableReason !== undefined;
  return (
    <article className={styles.card} aria-labelledby={`editor-setting-${definition.id}`}>
      <div className={styles.cardHeader}>
        <div>
          <div className={styles.name} id={`editor-setting-${definition.id}`}>
            {settingLabel(definition.id, t)}
          </div>
          <div className={styles.help}>{settingHelp(definition.id, t)}</div>
        </div>
        <div className={styles.badges}>
          <span className={styles.badge}>{sourceLabel(setting.source, t)}</span>
          <span className={styles.badge}>{effectLabel(setting.effect, t)}</span>
          {aiStatus === undefined ? null : (
            <StatusLabel tone={aiStatusTone(aiStatus)}>{aiStatusLabel(aiStatus, t)}</StatusLabel>
          )}
        </div>
      </div>
      <div className={styles.control}>
        <SettingControl
          definition={definition}
          disabled={controlDisabled}
          setting={setting}
          onSet={onSet}
          t={t}
        />
        <Button
          disabled={disabled || !settingSupportsScope(definition, scope)}
          onClick={() => onReset(definition.id)}
        >
          {t("settings.editor.reset")}
        </Button>
      </div>
      <div className={styles.meta}>
        {t("settings.editor.source", { source: sourceLabel(setting.source, t) })}
      </div>
      {unavailableReason === undefined ? null : (
        <StatusLabel tone={setting.policyLocked ? "info" : "neutral"}>
          {unavailableReason}
        </StatusLabel>
      )}
    </article>
  );
}

function SettingControl({
  definition,
  disabled,
  setting,
  t,
  onSet,
}: {
  readonly definition: EditorM7SettingDefinition;
  readonly disabled: boolean;
  readonly setting: EditorM11ResolvedSetting;
  readonly t: I18nTranslate;
  readonly onSet: (id: EditorM7SettingId, value: EditorM7SettingValue) => void;
}): ReactNode {
  if (definition.type === "boolean") {
    return (
      <label className={styles.checkboxField}>
        <input
          className={styles.checkbox}
          type="checkbox"
          aria-label={settingLabel(definition.id, t)}
          checked={setting.value === true}
          disabled={disabled}
          onChange={(event) => {
            onSet(definition.id, event.target.checked);
          }}
        />
        {t(setting.value === true ? "settings.editor.valueOn" : "settings.editor.valueOff")}
      </label>
    );
  }
  if (definition.type === "integer") {
    return (
      <input
        aria-label={settingLabel(definition.id, t)}
        className={styles.input}
        type="number"
        min={definition.minimum}
        max={definition.maximum}
        value={typeof setting.value === "number" ? setting.value : ""}
        disabled={disabled}
        onChange={(event) => {
          const next = Number.parseInt(event.target.value, 10);
          if (Number.isSafeInteger(next)) onSet(definition.id, next);
        }}
      />
    );
  }
  if (definition.type === "enum") {
    return (
      <SelectField
        label={settingLabel(definition.id, t)}
        labelHidden
        value={typeof setting.value === "string" ? setting.value : ""}
        disabled={disabled}
        options={(definition.enumValues ?? []).map((value) => ({
          value,
          label: valueLabel(definition.id, value, t),
        }))}
        onChange={(value) => onSet(definition.id, value as EditorM7SettingValue)}
      />
    );
  }
  return (
    <span className={styles.meta}>
      {t("settings.editor.entryCount", {
        count: Array.isArray(setting.value) ? setting.value.length : 0,
      })}
    </span>
  );
}

/** design-system/messages.html#mapping: a ceiling is by design, a failed check is a failure. */
const AI_REASON_TONE: Readonly<Partial<Record<EditorM7ReasonCode, StatusTone>>> = {
  ACTIVE: "ok",
  OPERATOR_CEILING_DENIED: "info",
  SECURITY_PREREQUISITE_MISSING: "info",
  PROVIDER_UNHEALTHY: "danger",
};

function aiStatusTone(status: EditorM7AiActivationStatus): StatusTone {
  return AI_REASON_TONE[status.reasonCode] ?? "neutral";
}

/**
 * F-01: this label is the operator's readout of whether AI assistance is actually live. Every
 * reason is a sentence that says why and who can change it; the raw code never reaches the screen.
 */
function aiStatusLabel(status: EditorM7AiActivationStatus, t: I18nTranslate): string {
  const key = `settings.editor.aiReason.${status.reasonCode}`;
  return t(isSettingsMessageKey(key) ? key : "settings.editor.aiReason.other");
}

function requiresAiConfirmation(id: EditorM7SettingId): boolean {
  return id === "inlineCompletion" || id === "testGeneration" || id === "patchApply";
}

function aiActivationMessage(id: EditorM7SettingId, t: I18nTranslate): string {
  if (id === "inlineCompletion") return t("settings.editor.confirmInlineCompletion");
  if (id === "testGeneration") return t("settings.editor.confirmTestGeneration");
  return t("settings.editor.confirmPatchApply");
}

// Replaces window.confirm() (WCAG 2.2 AA: a native browser confirm is not keyboard/screen-reader
// operable, unstylable, and traps focus outside the app's control). Extends the accessible-dialog
// pattern already established by EditorWidget's dirty-close dialog (capture/restore focus, move
// focus into the dialog on mount, close on Escape) with real Tab/Shift+Tab containment, since
// aria-modal="true" on an alertdialog requires focus to stay inside it while open.
function AiActivationConfirmDialog({
  id,
  t,
  onAccept,
  onDecline,
}: {
  readonly id: EditorM7SettingId;
  readonly t: I18nTranslate;
  readonly onAccept: () => void;
  readonly onDecline: () => void;
}): ReactNode {
  const titleId = "editor-settings-ai-confirm-title";
  const descriptionId = "editor-settings-ai-confirm-description";
  const dialogRef = useRef<HTMLDivElement>(null);
  useDialogTabTrap(dialogRef);
  useModalInteractionLock({ initialFocusRef: dialogRef });
  useEffect(() => {
    const handleKeyDown = (event: globalThis.KeyboardEvent): void => {
      if (event.key === "Escape") onDecline();
    };
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [onDecline]);
  const dialog = (
    <div className={styles.confirmBackdrop}>
      <div
        className={styles.confirmDialog}
        ref={dialogRef}
        role="alertdialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={descriptionId}
        tabIndex={-1}
      >
        <h4 className={styles.confirmTitle} id={titleId}>
          {t("settings.editor.confirmTitle")}
        </h4>
        <p className={styles.confirmBody} id={descriptionId}>
          {aiActivationMessage(id, t)}
        </p>
        <div className={styles.confirmActions}>
          <Button onClick={onDecline}>{t("settings.editor.confirmDecline")}</Button>
          <Button onClick={onAccept}>{t("settings.editor.confirmAccept")}</Button>
        </div>
      </div>
    </div>
  );
  return typeof document === "undefined" ? dialog : createPortal(dialog, document.body);
}

function unavailable(
  definition: EditorM7SettingDefinition,
  setting: EditorM11ResolvedSetting,
  scope: EditorSettingsEditScope,
  root: string | undefined,
  t: I18nTranslate,
): string | undefined {
  if (requiresRoot(scope) && root === undefined) return t("settings.editor.noWorkspace");
  if (!settingSupportsScope(definition, scope)) return t("settings.editor.scopeUnavailable");
  if (setting.policyLocked) {
    return t("settings.editor.policyLocked");
  }
  if (definition.id === "externalReload") return t("settings.editor.followupExternalReload");
  return undefined;
}

function issueCopy(issue: "load" | "mutation" | "conflict", t: I18nTranslate): string {
  if (issue === "load") return t("settings.editor.loadError");
  if (issue === "conflict") return t("settings.editor.conflict");
  return t("settings.editor.mutationError");
}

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

function settingLabel(id: EditorM7SettingId, t: I18nTranslate): string {
  return t(SETTING_LABEL_KEYS[id]);
}

function settingHelp(id: EditorM7SettingId, t: I18nTranslate): string {
  return t(`settings.editor.help.${id}`);
}

/** The closed values of a setting in words; a value a newer server adds still shows as it is. */
function valueLabel(id: EditorM7SettingId, value: string, t: I18nTranslate): string {
  const key = `settings.editor.value.${id}.${value}`;
  return isSettingsMessageKey(key) ? t(key) : value;
}

function scopeOptions(
  root: string | undefined,
  activeProfile: string | undefined,
  t: I18nTranslate,
): readonly { value: EditorSettingsEditScope; label: string; disabled: boolean }[] {
  const noRoot = root === undefined;
  const noProfile = activeProfile === undefined || activeProfile === EDITOR_M11_DEFAULT_PROFILE_REF;
  return [
    { value: "user", label: t("settings.editor.scopeUser"), disabled: false },
    { value: "workspace", label: t("settings.editor.scopeWorkspace"), disabled: noRoot },
    { value: "root", label: t("settings.editor.scopeRoot"), disabled: noRoot },
    { value: "profile", label: t("settings.editor.scopeProfile"), disabled: noProfile },
  ];
}

function settingSupportsScope(
  definition: EditorM7SettingDefinition,
  scope: EditorSettingsEditScope,
): boolean {
  if (scope === "root") return definition.scopes.includes("workspace");
  if (scope === "profile") return definition.scopes.includes("user");
  return definition.scopes.includes(scope);
}

function requiresRoot(scope: EditorSettingsEditScope): boolean {
  return scope === "workspace" || scope === "root";
}

function sourceLabel(source: EditorM11ResolvedSetting["source"], t: I18nTranslate): string {
  if (source === "root") return t("settings.editor.sourceRoot");
  if (source === "workspace") return t("settings.editor.sourceWorkspace");
  if (source === "user") return t("settings.editor.sourceUser");
  if (source === "profile") return t("settings.editor.sourceProfile");
  return t("settings.editor.sourceBuiltInDefault");
}

function effectLabel(effect: EditorM11ResolvedSetting["effect"], t: I18nTranslate): string {
  return effect === "restart"
    ? t("settings.editor.effectRestart")
    : t("settings.editor.effectLive");
}
