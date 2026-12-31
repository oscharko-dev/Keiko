"use client";

import {
  useEffect,
  useEffectEvent,
  useId,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import type {
  GatewayEmbeddingChangePreview,
  GatewayRetrievalSettings,
} from "@oscharko-dev/keiko-contracts/runtime/local-knowledge-embedding-migration";
import { ApiError, resetModelRequestCache } from "@/lib/api";
import {
  cancelGatewayEmbeddingModel,
  confirmGatewayEmbeddingModel,
  getGatewayRerankerChoices,
  getGatewayRetrievalSettings,
  previewGatewayEmbeddingModel,
  selectGatewayReranker,
} from "@/lib/gateway-retrieval-settings-api";
import { useDialogTabTrap } from "../../hooks/useDialogTabTrap";
import { restoreModalTriggerFocus } from "../../hooks/useModalInteractionLock";
import { Icons } from "../../Icons";
import { Button } from "../shared/Button";
import { InlineMessage } from "../shared/InlineMessage";
import { notifyGatewayConfigUpdated } from "../shared/gatewaySetupBus";
import dialogStyles from "./EditorSettingsPanel.module.css";
import styles from "./ModelSettings.module.css";
import { OPEN_MODEL_MIGRATION_EVENT } from "./model-retrieval-navigation";
import { SearchModelChangeImpact, searchModelChangeAction } from "./SearchModelChangeImpact";
import { useSettingsTranslate as useTranslate, type SettingsMessageKey } from "./settings-i18n";

interface RoleSettingsReader {
  readonly settings: GatewayRetrievalSettings | null;
  readonly failed: boolean;
  /** A repeated load is under way; the earlier failure stays until it is answered. */
  readonly checking: boolean;
  readonly retry: () => void;
  readonly publish: (settings: GatewayRetrievalSettings) => void;
}

export function useRoleSettings(generation: number): RoleSettingsReader {
  const [settings, setSettings] = useState<GatewayRetrievalSettings | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [checking, setChecking] = useState(false);
  useEffect(() => {
    const request = new AbortController();
    void getGatewayRetrievalSettings(request.signal).then(
      (value) => {
        if (request.signal.aborted) return;
        setSettings(value);
        setFailed(false);
        setChecking(false);
      },
      () => {
        if (request.signal.aborted) return;
        // The selection of an earlier configuration must not stand as the current one.
        setSettings(null);
        setFailed(true);
        setChecking(false);
      },
    );
    return (): void => request.abort();
  }, [generation, attempt]);
  return {
    settings,
    failed,
    checking,
    retry(): void {
      setChecking(true);
      setAttempt((count) => count + 1);
    },
    publish(value): void {
      setSettings(value);
      resetModelRequestCache();
      notifyGatewayConfigUpdated();
    },
  };
}

function roleError(
  error: unknown,
  fallback: SettingsMessageKey = "settings.models.roleSaveFailed",
): SettingsMessageKey {
  if (error instanceof ApiError) {
    if (
      error.code === "EMBEDDING_CONNECTION_UNAVAILABLE" ||
      error.code === "RERANKER_CONNECTION_UNAVAILABLE"
    )
      return "settings.models.roleConnectionRequired";
    if (error.code === "GATEWAY_CONFIG_STALE") return "settings.models.roleRestartRequired";
    if (error.code === "RETRIEVAL_SELECTION_STALE") return "settings.models.roleChangeStale";
    if (error.code === "MIGRATION_RUNNING") return "settings.models.roleMigrationRunning";
    if (error.code === "EMBEDDING_PROBE_FAILED" || error.code === "RERANKER_PROBE_FAILED")
      return "settings.models.roleProbeFailed";
  }
  return fallback;
}

function RoleNotice({ error }: { readonly error: SettingsMessageKey }): ReactNode {
  const t = useTranslate();
  const failure =
    error === "settings.models.roleLoadFailed" ||
    error === "settings.models.roleSaveFailed" ||
    error === "settings.models.roleProbeFailed";
  const Mark = failure ? Icons.error : Icons.alert;
  return (
    <InlineMessage
      compact
      tone={failure ? "danger" : "warn"}
      announce={failure ? "now" : true}
      title={t(error)}
      icon={<Mark size={16} />}
    />
  );
}

interface RoleDialogProps {
  readonly title: string;
  readonly children: ReactNode;
  readonly action: string;
  readonly pending: boolean;
  readonly error: SettingsMessageKey | null;
  readonly openerRef: RefObject<HTMLElement | null>;
  readonly onCancel: () => void;
  readonly onConfirm: () => void;
}

function useRoleDialogFocus(
  pending: boolean,
  onCancel: () => void,
  openerRef: RoleDialogProps["openerRef"],
): RefObject<HTMLDivElement | null> {
  const ref = useRef<HTMLDivElement>(null);
  const handleEscape = useEffectEvent((event: KeyboardEvent): void => {
    if (event.key === "Escape" && !pending) onCancel();
  });
  useDialogTabTrap(ref);
  useEffect(() => {
    const opener = openerRef.current;
    const modal = ref.current;
    modal?.focus();
    const onKeyDown = (event: KeyboardEvent): void => handleEscape(event);
    document.addEventListener("keydown", onKeyDown);
    return (): void => {
      document.removeEventListener("keydown", onKeyDown);
      restoreModalTriggerFocus(opener, undefined, { modalScope: modal });
    };
  }, [openerRef]);
  return ref;
}

function RoleDialog({
  title,
  children,
  action,
  pending,
  error,
  openerRef,
  onCancel,
  onConfirm,
}: RoleDialogProps): ReactNode {
  const t = useTranslate();
  const titleId = useId();
  const bodyId = useId();
  const ref = useRoleDialogFocus(pending, onCancel, openerRef);
  const cannotConfirm =
    error === "settings.models.roleConnectionRequired" ||
    error === "settings.models.roleRestartRequired" ||
    error === "settings.models.roleChangeStale";
  return (
    <div className={dialogStyles.confirmBackdrop}>
      <div // NOSONAR typescript:S6819 — a native <dialog> would replace the managed focus trap and its backdrop styling.
        ref={ref}
        className={dialogStyles.confirmDialog}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={bodyId}
        tabIndex={-1}
      >
        <h4 id={titleId} className={dialogStyles.confirmTitle}>
          {title}
        </h4>
        <div id={bodyId} className={dialogStyles.confirmBody}>
          {children}
        </div>
        {error === null ? null : <RoleNotice error={error} />}
        <div className={dialogStyles.confirmActions}>
          <Button disabled={pending} onClick={onCancel}>
            {t("settings.models.roleCancel")}
          </Button>
          <Button variant="primary" disabled={pending || cannotConfirm} onClick={onConfirm}>
            {pending ? t("settings.models.roleCheckPending") : action}
          </Button>
        </div>
      </div>
    </div>
  );
}

interface SelectionProps {
  readonly settings: GatewayRetrievalSettings;
  readonly onSaved: (settings: GatewayRetrievalSettings) => void;
}

interface SearchModelChoice {
  readonly modelId: string | null;
  readonly preview: GatewayEmbeddingChangePreview;
}

interface SearchModelSelection {
  readonly choice: SearchModelChoice | null;
  readonly pending: boolean;
  readonly error: SettingsMessageKey | null;
  readonly preview: (modelId: string | null) => Promise<void>;
  readonly cancel: () => void;
  readonly confirm: () => Promise<void>;
}

function useSearchModelSelection(onSaved: SelectionProps["onSaved"]): SearchModelSelection {
  const [choice, setChoice] = useState<SearchModelChoice | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<SettingsMessageKey | null>(null);
  async function preview(modelId: string | null): Promise<void> {
    setError(null);
    setPending(true);
    try {
      setChoice({ modelId, preview: await previewGatewayEmbeddingModel(modelId) });
    } catch (cause) {
      setError(roleError(cause));
    } finally {
      setPending(false);
    }
  }
  function cancel(): void {
    if (choice === null) return;
    setChoice(null);
    setError(null);
    void cancelGatewayEmbeddingModel(choice.preview.revision).catch((cause) =>
      setError(roleError(cause)),
    );
  }
  async function confirm(): Promise<void> {
    if (choice === null) return;
    setError(null);
    setPending(true);
    try {
      const saved = await confirmGatewayEmbeddingModel(choice.modelId, choice.preview.revision);
      setChoice(null);
      onSaved(saved);
      if (choice.preview.podCount > 0)
        window.dispatchEvent(new CustomEvent(OPEN_MODEL_MIGRATION_EVENT));
    } catch (cause) {
      setError(roleError(cause));
    } finally {
      setPending(false);
    }
  }
  return { choice, pending, error, preview, cancel, confirm };
}

interface ModelRoleSelectProps {
  readonly label: string;
  readonly fallback: string;
  readonly choices: readonly string[];
  readonly value: string;
  readonly pending: boolean;
  readonly controlRef?: RefObject<HTMLSelectElement | null> | undefined;
  readonly onChange: (value: string) => void;
}

function ModelRoleSelect({
  label,
  fallback,
  choices,
  value,
  pending,
  controlRef,
  onChange,
}: ModelRoleSelectProps): ReactNode {
  return (
    <select
      ref={controlRef}
      className={styles.cmpRoleSelect}
      aria-label={label}
      title={value === "" ? fallback : value}
      value={value}
      disabled={pending}
      onChange={(event) => onChange(event.currentTarget.value)}
    >
      <option value="">{fallback}</option>
      {choices.map((id) => (
        <option key={id} value={id}>
          {id}
        </option>
      ))}
    </select>
  );
}

export function SearchModelControl({ settings, onSaved }: SelectionProps): ReactNode {
  const t = useTranslate();
  const openerRef = useRef<HTMLSelectElement>(null);
  const { choice, pending, error, preview, cancel, confirm } = useSearchModelSelection(onSaved);
  const fallback = t("settings.models.roleAutomatic", {
    model: settings.automaticEmbeddingModelId ?? t("settings.models.roleNone"),
  });
  return (
    <>
      <ModelRoleSelect
        controlRef={openerRef}
        label={t("settings.models.roleEmbedding")}
        value={settings.selectedEmbeddingModelId ?? ""}
        pending={pending}
        choices={settings.embeddingModelIds}
        fallback={fallback}
        onChange={(value) => void preview(value || null)}
      />
      {choice === null && error !== null ? <RoleNotice error={error} /> : null}
      {choice !== null ? (
        <RoleDialog
          title={t("settings.models.roleChangeSearch")}
          action={t(searchModelChangeAction(choice.preview))}
          pending={pending}
          error={error}
          openerRef={openerRef}
          onCancel={cancel}
          onConfirm={() => void confirm()}
        >
          <SearchModelChangeImpact preview={choice.preview} />
        </RoleDialog>
      ) : null}
    </>
  );
}

interface RerankerSelection {
  readonly options: readonly string[] | null;
  readonly chosen: string;
  readonly pending: boolean;
  readonly error: SettingsMessageKey | null;
  readonly choose: (value: string) => void;
  readonly open: () => void;
  readonly cancel: () => void;
  readonly confirm: () => Promise<void>;
}

function useRerankerSelection({ settings, onSaved }: SelectionProps): RerankerSelection {
  const [options, setOptions] = useState<readonly string[] | null>(null);
  const [chosen, setChosen] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<SettingsMessageKey | null>(null);
  function open(): void {
    setPending(true);
    setError(null);
    setChosen(settings.rerankerModelId ?? "");
    void getGatewayRerankerChoices()
      .then(setOptions, (cause) => {
        setOptions([]);
        setError(roleError(cause, "settings.models.roleLoadFailed"));
      })
      .finally(() => setPending(false));
  }
  async function confirm(): Promise<void> {
    setPending(true);
    setError(null);
    try {
      onSaved(await selectGatewayReranker(chosen || null));
      setOptions(null);
    } catch (cause) {
      setError(roleError(cause));
    } finally {
      setPending(false);
    }
  }
  return {
    options,
    chosen,
    pending,
    error,
    choose(value): void {
      setChosen(value);
      if (error === "settings.models.roleConnectionRequired") setError(null);
    },
    open,
    cancel: () => setOptions(null),
    confirm,
  };
}

export function RerankerControl({ settings, onSaved }: SelectionProps): ReactNode {
  const t = useTranslate();
  const openerRef = useRef<HTMLButtonElement>(null);
  const { options, chosen, pending, error, choose, open, cancel, confirm } = useRerankerSelection({
    settings,
    onSaved,
  });
  const currentLabel = settings.rerankerModelId ?? t("settings.models.roleOff");
  const choices = new Set([
    ...(options ?? []),
    ...(settings.rerankerModelId === null ? [] : [settings.rerankerModelId]),
  ]);
  return (
    <>
      <Button
        ref={openerRef}
        size="sm"
        disabled={pending}
        // The name starts with the role and contains the shown value (WCAG 2.5.3).
        aria-label={`${t("settings.models.roleReranker")}: ${currentLabel}`}
        onClick={open}
      >
        {currentLabel}
      </Button>
      {options === null ? null : (
        <RoleDialog
          title={t("settings.models.roleChooseReranker")}
          action={t("settings.models.roleSaveReranker")}
          pending={pending}
          error={error}
          openerRef={openerRef}
          onCancel={cancel}
          onConfirm={() => void confirm()}
        >
          <ModelRoleSelect
            label={t("settings.models.roleReranker")}
            value={chosen}
            pending={pending}
            choices={[...choices]}
            fallback={t("settings.models.roleOff")}
            onChange={choose}
          />
        </RoleDialog>
      )}
    </>
  );
}
