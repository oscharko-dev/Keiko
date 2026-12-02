"use client";

import type {
  GitHubConnectionFailure,
  GitHubConnectionView,
} from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import {
  useEffect,
  useEffectEvent,
  useId,
  useRef,
  useState,
  type Dispatch,
  type RefObject,
  type SubmitEvent,
  type ReactNode,
  type SetStateAction,
} from "react";
import {
  listGitHubConnections,
  removeGitHubConnection,
  saveGitHubConnection,
  verifyGitHubConnection,
} from "@/lib/github-connectors-api";
import { ApiError } from "@/lib/api";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import { bffRequestErrorKind } from "@/lib/http";
import { useGitHubPodsCatalog } from "../../useGitHubPodChoices";
import { TextField } from "../connectors/TextField";
import styles from "../connectors/connectors.module.css";
import { useSettingsTranslate, type I18nTranslate } from "./settings-i18n";

function failureMessage(t: I18nTranslate, failure: GitHubConnectionFailure): string {
  const message = t(`settings.github.failure.${failure.reason}`);
  if (failure.reason === "missing-permission" && failure.permissions.length > 0) {
    return `${message} ${t("settings.github.permissions.named", { permissions: failure.permissions.join(", ") })}`;
  }
  if (failure.reason === "secondary-rate-limit" && failure.retryAfterSeconds !== undefined)
    return `${message} ${t("settings.github.retrySeconds", { seconds: failure.retryAfterSeconds })}`;
  if (failure.reason === "primary-rate-limit" && failure.resetAt !== undefined)
    return `${message} ${t("settings.github.resetAt", { time: new Date(failure.resetAt * 1000).toLocaleString() })}`;
  return message;
}

function recordFailure(error: unknown): void {
  reportClientDiagnostic("GitHub connection settings request failed.", {
    kind: "other",
    errorKind: bffRequestErrorKind(error),
    correlationId: error instanceof ApiError ? error.correlationId : undefined,
  });
}

function replaceConnection(
  entries: readonly GitHubConnectionView[],
  connection: GitHubConnectionView,
): readonly GitHubConnectionView[] {
  return entries.some(({ id }) => id === connection.id)
    ? entries.map((entry) => (entry.id === connection.id ? connection : entry))
    : [...entries, connection];
}

interface SettingsController {
  readonly entries: readonly GitHubConnectionView[];
  readonly notice: { readonly type: "error" | "status"; readonly message: string } | undefined;
  readonly busy: boolean;
  readonly edited: GitHubConnectionView | undefined;
  readonly edit: (connection: GitHubConnectionView | undefined) => void;
  readonly submit: (baseUrl: string, token: string) => Promise<void>;
  readonly verify: (connection: GitHubConnectionView) => Promise<void>;
  readonly remove: (connection: GitHubConnectionView) => Promise<void>;
}

type Notice = SettingsController["notice"];

function useSavedConnections(
  t: I18nTranslate,
  setNotice: (notice: Notice) => void,
): {
  readonly entries: readonly GitHubConnectionView[];
  readonly setEntries: Dispatch<SetStateAction<readonly GitHubConnectionView[]>>;
  readonly loading: boolean;
} {
  const [entries, setEntries] = useState<readonly GitHubConnectionView[]>([]);
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    const request = new AbortController();
    setLoading(true);
    void listGitHubConnections(request.signal).then(
      ({ connections }) => {
        if (request.signal.aborted) return;
        setEntries(connections);
        setLoading(false);
      },
      (error: unknown) => {
        if (request.signal.aborted) return;
        recordFailure(error);
        setNotice({ type: "error", message: t("settings.github.failure.storage") });
        setLoading(false);
      },
    );
    return (): void => request.abort();
  }, [setNotice, t]);
  return { entries, setEntries, loading };
}

function useConnectionSettings(t: I18nTranslate): SettingsController {
  const [notice, setNotice] = useState<Notice>();
  const { entries, setEntries, loading } = useSavedConnections(t, setNotice);
  const [busy, setBusy] = useState(false);
  const [edited, setEdited] = useState<GitHubConnectionView>();
  const active = useRef(false);
  const run = async (work: () => void | Promise<void>): Promise<void> => {
    if (active.current || loading) return;
    active.current = true;
    setBusy(true);
    setNotice(undefined);
    try {
      await work();
    } catch (error) {
      recordFailure(error);
      setNotice({ type: "error", message: t("settings.github.failure.storage") });
    } finally {
      active.current = false;
      setBusy(false);
    }
  };
  const apply = (result: Awaited<ReturnType<typeof saveGitHubConnection>>): void => {
    if (result.status === "failed") {
      setNotice({ type: "error", message: failureMessage(t, result) });
      return;
    }
    setEntries((current) => replaceConnection(current, result.connection));
    window.dispatchEvent(new Event("keiko:github-connectors-changed"));
    setNotice({ type: "status", message: t("settings.github.verified") });
    setEdited(undefined);
  };
  return {
    entries,
    notice,
    busy: busy || loading,
    edited,
    edit: setEdited,
    submit: (baseUrl, token) =>
      run(async () => apply(await saveGitHubConnection(baseUrl, token, edited))),
    verify: (connection) => run(async () => apply(await verifyGitHubConnection(connection))),
    remove: (connection) =>
      run(async () => {
        await removeGitHubConnection(connection);
        window.dispatchEvent(new Event("keiko:github-connectors-changed"));
        setEntries((current) => current.filter(({ id }) => id !== connection.id));
        setEdited(undefined);
        setNotice({ type: "status", message: t("settings.github.removed") });
      }),
  };
}

function GitHubConnectionForm({
  controller,
  t,
}: {
  readonly controller: SettingsController;
  readonly t: I18nTranslate;
}): ReactNode {
  const id = useId();
  const [baseUrl, setBaseUrl] = useState(controller.edited?.baseUrl ?? "");
  const [token, setToken] = useState("");
  function submit(event: SubmitEvent<HTMLFormElement>): void {
    event.preventDefault();
    if (controller.busy || baseUrl.trim().length === 0 || token.length === 0) return;
    const submitted = token;
    setToken("");
    void controller.submit(baseUrl.trim(), submitted);
  }
  return (
    <form className="acx-add" onSubmit={submit}>
      <TextField
        id={`${id}-url`}
        labelKey="atlassianConnectors.add.baseUrl"
        value={baseUrl}
        onChange={setBaseUrl}
        disabled={controller.busy}
      />
      <TextField
        id={`${id}-token`}
        labelKey="atlassianConnectors.add.token"
        type="password"
        autoComplete="new-password"
        value={token}
        onChange={setToken}
        disabled={controller.busy}
      />
      <GitHubFormActions
        controller={controller}
        disabled={controller.busy || baseUrl.trim().length === 0 || token.length === 0}
        t={t}
      />
    </form>
  );
}

function GitHubFormActions({
  controller,
  disabled,
  t,
}: {
  readonly controller: SettingsController;
  readonly disabled: boolean;
  readonly t: I18nTranslate;
}): ReactNode {
  return (
    <div className="acx-actions">
      <button type="submit" className="lk-btn lk-btn-primary" disabled={disabled}>
        {t("settings.github.save")}
      </button>
      {controller.edited === undefined ? null : (
        <button
          type="button"
          className="lk-btn lk-btn-ghost"
          disabled={controller.busy}
          onClick={() => controller.edit(undefined)}
        >
          {t("settings.github.cancel")}
        </button>
      )}
    </div>
  );
}

function GitHubSavedConnection({
  connection,
  controller,
  t,
}: {
  readonly connection: GitHubConnectionView;
  readonly controller: SettingsController;
  readonly t: I18nTranslate;
}): ReactNode {
  const permissions = connectionPermissions(t, connection.permissions);
  return (
    <article className="acx-card">
      <h3>{connection.accountLogin}</h3>
      <p>{connection.baseUrl}</p>
      <p>{t(`settings.github.deployment.${connection.deployment}`)}</p>
      {connection.serverVersion === undefined ? null : (
        <p>{t("settings.github.serverVersion", { version: connection.serverVersion })}</p>
      )}
      <p>{permissions}</p>
      {connection.expiresAt === undefined ? null : (
        <p>
          {t("settings.github.expiration", {
            time: new Date(connection.expiresAt).toLocaleString(),
          })}
        </p>
      )}
      <GitHubConnectionActions connection={connection} controller={controller} t={t} />
    </article>
  );
}

function connectionPermissions(
  t: I18nTranslate,
  permissions: GitHubConnectionView["permissions"],
): string {
  if (permissions.state === "not-yet-verified") return t("settings.github.permissions.unknown");
  if (permissions.scopes.length === 0) return t("settings.github.permissions.classicEmpty");
  return t("settings.github.permissions.classic", { scopes: permissions.scopes.join(", ") });
}

interface ConnectionActionsProps {
  readonly connection: GitHubConnectionView;
  readonly controller: SettingsController;
  readonly t: I18nTranslate;
}

function useRemoveConfirmationKeyboard(
  busy: boolean,
  onCancel: () => void,
): {
  readonly dialog: RefObject<HTMLDivElement | null>;
  readonly cancel: RefObject<HTMLButtonElement | null>;
} {
  const dialog = useRef<HTMLDivElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const dismiss = useEffectEvent((event: KeyboardEvent): void => {
    if (event.key !== "Escape" || busy) return;
    event.stopPropagation();
    onCancel();
  });
  useEffect(() => {
    cancel.current?.focus();
    const element = dialog.current;
    element?.addEventListener("keydown", dismiss);
    return (): void => element?.removeEventListener("keydown", dismiss);
  }, []);
  return { dialog, cancel };
}

function GitHubRemoveConfirmation({
  connection,
  controller,
  t,
  onCancel,
}: ConnectionActionsProps & { readonly onCancel: () => void }): ReactNode {
  const id = useId();
  const { dialog, cancel } = useRemoveConfirmationKeyboard(controller.busy, onCancel);
  const catalog = useGitHubPodsCatalog(true);
  const count = catalog.pods.filter((pod) => pod.connection.id === connection.id).length;
  return (
    <div
      ref={dialog}
      role="alertdialog"
      aria-labelledby={id}
      className="acx-notice"
      data-tone="danger"
    >
      <p id={id}>{t("settings.github.removeConfirm", { account: connection.accountLogin })}</p>
      <GitHubRemoveImpact catalog={catalog} count={count} t={t} />
      <div className="acx-actions">
        <button
          ref={cancel}
          type="button"
          className="lk-btn lk-btn-ghost"
          onClick={onCancel}
          disabled={controller.busy}
        >
          {t("settings.github.cancel")}
        </button>
        <button
          type="button"
          className="lk-btn lk-btn-danger"
          disabled={controller.busy}
          onClick={() => {
            void controller.remove(connection);
          }}
        >
          {t("settings.github.remove")}
        </button>
      </div>
    </div>
  );
}

function GitHubRemoveImpact({
  catalog,
  count,
  t,
}: {
  readonly catalog: ReturnType<typeof useGitHubPodsCatalog>;
  readonly count: number;
  readonly t: I18nTranslate;
}): ReactNode {
  if (catalog.loading) return <output>{t("settings.github.loadingPods")}</output>;
  if (catalog.failed)
    return (
      <div role="alert" className="acx-actions">
        <p>{t("settings.github.podCountFailed")}</p>
        <button type="button" className="lk-btn lk-btn-ghost" onClick={catalog.reload}>
          {t("settings.github.retry")}
        </button>
      </div>
    );
  return (
    <p>
      {count === 0
        ? t("settings.github.removeImpactZero")
        : t("settings.github.removeImpact", { count })}
    </p>
  );
}

function GitHubConnectionActions(props: ConnectionActionsProps): ReactNode {
  const { connection, controller, t } = props;
  const [confirm, setConfirm] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const account = connection.accountLogin;
  if (confirm)
    return (
      <GitHubRemoveConfirmation
        {...props}
        onCancel={() => {
          setConfirm(false);
          requestAnimationFrame(() => trigger.current?.focus());
        }}
      />
    );
  return (
    <div className="acx-actions">
      <button
        type="button"
        className="lk-btn"
        aria-label={t("settings.github.checkAccount", { account })}
        disabled={controller.busy}
        onClick={() => {
          void controller.verify(connection);
        }}
      >
        {t("settings.github.check")}
      </button>
      <button
        type="button"
        className="lk-btn"
        aria-label={t("settings.github.editAccount", { account })}
        disabled={controller.busy}
        onClick={() => controller.edit(connection)}
      >
        {t("settings.github.edit")}
      </button>
      <button
        ref={trigger}
        type="button"
        className="lk-btn lk-btn-danger"
        aria-label={t("settings.github.removeAccount", { account })}
        disabled={controller.busy}
        onClick={() => setConfirm(true)}
      >
        {t("settings.github.remove")}
      </button>
    </div>
  );
}

export function GitHubConnectionsSettings(): ReactNode {
  const t = useSettingsTranslate();
  const controller = useConnectionSettings(t);
  const title = t("settings.github.title");
  return (
    <section className={`${styles.scope} ${styles.cmpEmbedded} acx-panel`} aria-label={title}>
      <h2>{title}</h2>
      {controller.notice?.type === "error" ? (
        <p role="alert">{controller.notice.message}</p>
      ) : (
        <output>{controller.notice?.message}</output>
      )}
      <GitHubConnectionForm key={controller.edited?.id ?? "new"} controller={controller} t={t} />
      {controller.entries.map((entry) => (
        <GitHubSavedConnection key={entry.id} connection={entry} controller={controller} t={t} />
      ))}
    </section>
  );
}
