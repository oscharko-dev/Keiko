"use client";
import { useId, useRef, useState, type ReactNode } from "react";
import type { GitHubPodView } from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import { PodDragHandle } from "@/app/local-knowledge/pod-drag-handle";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import { notifyGitHubConnectorsChanged, removeGitHubPod } from "@/lib/github-pods-api";
import { bffRequestErrorKind } from "@/lib/http";
import { useOptionalWidgetTranslate } from "@/lib/optional-widget-i18n";
import { useGitHubPodsCatalog } from "../../useGitHubPodChoices";
import { LivePodWorkspaceAction } from "../cards/JiraPodWorkspaceAction";
import { GitHubPodConnectAction } from "./GitHubPodConnectAction";
import { GitHubPodEditor } from "./GitHubPodEditor";
import { repositoryLabel } from "./GitHubRepositoryPicker";
import styles from "./connectors.module.css";

function useGitHubPodDelete(pod: GitHubPodView): {
  readonly busy: boolean;
  readonly failed: boolean;
  readonly remove: () => void;
} {
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const locked = useRef(false);
  const remove = (): void => {
    if (locked.current) return;
    locked.current = true;
    setBusy(true);
    setFailed(false);
    void removeGitHubPod(pod)
      .then(() => notifyGitHubConnectorsChanged())
      .catch((error: unknown) => {
        reportClientDiagnostic("GitHub Pod removal failed.", {
          kind: "other",
          errorKind: bffRequestErrorKind(error),
        });
        setFailed(true);
      })
      .finally(() => {
        locked.current = false;
        setBusy(false);
      });
  };
  return { busy, failed, remove };
}

function GitHubPodDelete({ pod }: { readonly pod: GitHubPodView }): ReactNode {
  const t = useOptionalWidgetTranslate();
  const [confirm, setConfirm] = useState(false);
  const { busy, failed, remove } = useGitHubPodDelete(pod);
  const actionLabel = t("githubPods.deleteNamed", { name: pod.displayName });
  if (!confirm)
    return (
      <button
        type="button"
        className="lk-btn lk-btn-ghost"
        aria-label={actionLabel}
        onClick={() => setConfirm(true)}
      >
        {t("githubPods.delete")}
      </button>
    );
  return (
    <div className="acx-actions">
      <p>{t("githubPods.deleteConfirm", { name: pod.displayName })}</p>
      <button
        type="button"
        className="lk-btn lk-btn-danger"
        aria-label={actionLabel}
        disabled={busy}
        onClick={remove}
      >
        {t("githubPods.delete")}
      </button>
      <button
        type="button"
        className="lk-btn lk-btn-ghost"
        disabled={busy}
        onClick={() => setConfirm(false)}
      >
        {t("atlassianConnectors.add.cancel")}
      </button>
      {failed ? <p role="alert">{t("githubPods.deleteFailed")}</p> : null}
    </div>
  );
}

function GitHubPodCard({
  pod,
  onEdit,
}: {
  readonly pod: GitHubPodView;
  readonly onEdit: () => void;
}): ReactNode {
  const t = useOptionalWidgetTranslate();
  const payload = { kind: "github-live", id: pod.id, label: pod.displayName } as const;
  const repositories = pod.repositories.map(repositoryLabel).join(", ");
  return (
    <li className={`acx-card ${styles.cmpPodCard}`} data-testid="github-pod">
      <div className="acx-card-head">
        <PodDragHandle
          payload={payload}
          name={pod.displayName}
          label={t("githubPods.drag", { name: pod.displayName })}
        />
        <div className="acx-actions">
          <LivePodWorkspaceAction
            payload={payload}
            disabled={!pod.connectionCurrent}
            ariaLabel={t("githubPods.workspaceNamed", { name: pod.displayName })}
          />
          <GitHubPodConnectAction
            podId={pod.id}
            podName={pod.displayName}
            disabled={!pod.connectionCurrent}
          />
          <button
            type="button"
            className="lk-btn lk-btn-ghost"
            aria-label={t("githubPods.editNamed", { name: pod.displayName })}
            onClick={onEdit}
          >
            {t("githubPods.edit")}
          </button>
          <GitHubPodDelete pod={pod} />
        </div>
      </div>
      <p className="acx-meta">{repositories}</p>
      <p className="acx-meta">
        {t(pod.connectionCurrent ? "githubPods.repoPermissions" : "chat.connectors.githubVerify")}
      </p>
    </li>
  );
}

export function GitHubPodsPanel(): ReactNode {
  const t = useOptionalWidgetTranslate();
  const catalog = useGitHubPodsCatalog(true);
  const id = useId();
  const [editing, setEditing] = useState<GitHubPodView | "new">();
  return (
    <section className={`${styles.scope} ${styles.cmpEmbedded} acx-panel`} aria-labelledby={id}>
      <header className={`lk-header ${styles.cmpEmbeddedToolbar}`}>
        <h2 className={`lk-title ${styles.cmpPodTitle}`} id={id}>
          {t("chat.connectors.github")}
        </h2>
        {editing === undefined ? (
          <button
            type="button"
            className={`lk-btn lk-btn-primary lk-btn-lg ${styles.cmpCreatePodButton}`}
            onClick={() => setEditing("new")}
          >
            {t("githubPods.create")}
          </button>
        ) : null}
      </header>
      {editing === undefined ? null : (
        <GitHubPodEditor
          key={editing === "new" ? "new" : editing.id}
          pod={editing === "new" ? undefined : editing}
          onClose={() => setEditing(undefined)}
        />
      )}
      <GitHubPodsFeedback catalog={catalog} />
      <ul className={`acx-list ${styles.cmpPodList}`}>
        {catalog.pods.map((pod) => (
          <GitHubPodCard key={pod.id} pod={pod} onEdit={() => setEditing(pod)} />
        ))}
      </ul>
    </section>
  );
}

function GitHubPodsFeedback({
  catalog,
}: {
  readonly catalog: ReturnType<typeof useGitHubPodsCatalog>;
}): ReactNode {
  const t = useOptionalWidgetTranslate();
  if (catalog.loading) return <output>{t("githubPods.loading")}</output>;
  if (catalog.failed)
    return (
      <div role="alert" className="acx-actions">
        <p>{t("githubPods.loadFailed")}</p>
        <button type="button" className="lk-btn lk-btn-ghost" onClick={catalog.reload}>
          {t("githubPods.retry")}
        </button>
      </div>
    );
  if (catalog.pods.length === 0)
    return <p className={`acx-meta ${styles.cmpPodEmpty}`}>{t("githubPods.empty")}</p>;
  return null;
}
