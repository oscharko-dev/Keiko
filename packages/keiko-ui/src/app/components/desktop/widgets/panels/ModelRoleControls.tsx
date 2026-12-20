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
import { useLocale } from "@/lib/i18n";
import { useDialogTabTrap } from "../../hooks/useDialogTabTrap";
import { Button } from "../shared/Button";
import { notifyGatewayConfigUpdated } from "../shared/gatewaySetupBus";
import dialogStyles from "./EditorSettingsPanel.module.css";
import styles from "./ModelSettings.module.css";
import { OPEN_MODEL_MIGRATION_EVENT } from "./model-retrieval-navigation";
import { useSettingsTranslate, type SettingsMessageKey } from "./settings-i18n";

interface RoleSettingsReader {
  readonly settings: GatewayRetrievalSettings | null;
  readonly failed: boolean;
  readonly publish: (settings: GatewayRetrievalSettings) => void;
}

export function useRoleSettings(generation: number): RoleSettingsReader {
  const [settings, setSettings] = useState<GatewayRetrievalSettings | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const request = new AbortController();
    void getGatewayRetrievalSettings(request.signal).then(
      (value) => {
        if (request.signal.aborted) return;
        setSettings(value);
        setFailed(false);
      },
      () => {
        if (!request.signal.aborted) setFailed(true);
      },
    );
    return (): void => request.abort();
  }, [generation]);
  return {
    settings,
    failed,
    publish(value): void {
      setSettings(value);
      resetModelRequestCache();
      notifyGatewayConfigUpdated();
    },
  };
}

function roleError(error: unknown): SettingsMessageKey {
  if (error instanceof ApiError) {
    if (error.code === "RETRIEVAL_SELECTION_STALE") return "settings.models.roleChangeStale";
    if (error.code === "MIGRATION_RUNNING") return "settings.models.roleMigrationRunning";
    if (error.code === "EMBEDDING_PROBE_FAILED" || error.code === "RERANKER_PROBE_FAILED")
      return "settings.models.roleProbeFailed";
  }
  return "settings.models.roleSaveFailed";
}

interface RoleDialogProps {
  readonly title: string;
  readonly children: ReactNode;
  readonly action: string;
  readonly pending: boolean;
  readonly error: SettingsMessageKey | null;
  readonly onCancel: () => void;
  readonly onConfirm: () => void;
}

function useRoleDialogFocus(
  pending: boolean,
  onCancel: () => void,
): RefObject<HTMLDivElement | null> {
  const ref = useRef<HTMLDivElement>(null);
  const handleEscape = useEffectEvent((event: KeyboardEvent): void => {
    if (event.key === "Escape" && !pending) onCancel();
  });
  useDialogTabTrap(ref);
  useEffect(() => {
    const opener = document.activeElement;
    ref.current?.focus();
    const onKeyDown = (event: KeyboardEvent): void => handleEscape(event);
    document.addEventListener("keydown", onKeyDown);
    return (): void => {
      document.removeEventListener("keydown", onKeyDown);
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus();
    };
  }, []);
  return ref;
}

function RoleDialog({
  title,
  children,
  action,
  pending,
  error,
  onCancel,
  onConfirm,
}: RoleDialogProps): ReactNode {
  const t = useSettingsTranslate();
  const titleId = useId();
  const bodyId = useId();
  const ref = useRoleDialogFocus(pending, onCancel);
  return (
    <div className={dialogStyles.confirmBackdrop}>
      <div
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
        {error === null ? null : <p role="status">{t(error)}</p>}
        <div className={dialogStyles.confirmActions}>
          <Button disabled={pending} onClick={onCancel}>
            {t("settings.models.roleCancel")}
          </Button>
          <Button variant="primary" disabled={pending} onClick={onConfirm}>
            {pending ? t("settings.models.roleCheckPending") : action}
          </Button>
        </div>
      </div>
    </div>
  );
}

function EmbeddingImpact({
  preview,
}: {
  readonly preview: GatewayEmbeddingChangePreview;
}): ReactNode {
  const t = useSettingsTranslate();
  const numbers = new Intl.NumberFormat(useLocale());
  return (
    <>
      <p>
        {t("settings.models.roleChangeSearchCounts", {
          pods: numbers.format(preview.podCount),
          documents: numbers.format(preview.documentCount),
        })}
      </p>
      <p>{t("settings.models.roleChangeSearchModel", { model: preview.toModelId })}</p>
      {preview.podCount === 0 ? null : <p>{t("settings.models.roleChangeSearchNext")}</p>}
    </>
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
  readonly onChange: (value: string) => void;
}

function ModelRoleSelect({
  label,
  fallback,
  choices,
  value,
  pending,
  onChange,
}: ModelRoleSelectProps): ReactNode {
  return (
    <select
      className={styles.cmpRoleSelect}
      aria-label={label}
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
  const t = useSettingsTranslate();
  const { choice, pending, error, preview, cancel, confirm } = useSearchModelSelection(onSaved);
  const fallback = t("settings.models.roleAutomatic", {
    model: settings.automaticEmbeddingModelId ?? t("settings.models.roleNone"),
  });
  return (
    <>
      <ModelRoleSelect
        label={t("settings.models.roleEmbedding")}
        value={settings.selectedEmbeddingModelId ?? ""}
        pending={pending}
        choices={settings.embeddingModelIds}
        fallback={fallback}
        onChange={(value) => void preview(value || null)}
      />
      {choice === null ? (
        error === null ? null : (
          <p role="status">{t(error)}</p>
        )
      ) : (
        <RoleDialog
          title={t("settings.models.roleChangeSearch")}
          action={t("settings.models.roleConfirmSearch")}
          pending={pending}
          error={error}
          onCancel={cancel}
          onConfirm={() => void confirm()}
        >
          <EmbeddingImpact preview={choice.preview} />
        </RoleDialog>
      )}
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
      .then(setOptions, () => {
        setOptions([]);
        setError("settings.models.roleLoadFailed");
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
    choose: setChosen,
    open,
    cancel: () => setOptions(null),
    confirm,
  };
}

export function RerankerControl(props: SelectionProps): ReactNode {
  const { settings } = props;
  const t = useSettingsTranslate();
  const { options, chosen, pending, error, choose, open, cancel, confirm } =
    useRerankerSelection(props);
  const currentLabel = settings.rerankerModelId ?? t("settings.models.roleOff");
  const choices = new Set([
    ...(options ?? []),
    ...(settings.rerankerModelId === null ? [] : [settings.rerankerModelId]),
  ]);
  return (
    <>
      <Button
        size="sm"
        disabled={pending}
        aria-label={t("settings.models.roleChooseReranker")}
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
