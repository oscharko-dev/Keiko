"use client";
import { useId, useState, type ReactNode } from "react";
import type { GitHubPodView } from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import { useOptionalWidgetTranslate } from "@/lib/optional-widget-i18n";
import { useGitHubConnections } from "../../useGitHubConnections";
import { useGitHubPodsCatalog } from "../../useGitHubPodChoices";
import { GitHubPodCard } from "./GitHubPodCard";
import { GitHubPodEditor } from "./GitHubPodEditor";
import styles from "./connectors.module.css";

export function GitHubPodsPanel(): ReactNode {
  const t = useOptionalWidgetTranslate();
  const catalog = useGitHubPodsCatalog(true);
  const connections = useGitHubConnections();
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
          connections={connections}
          pods={catalog.pods}
          onClose={() => setEditing(undefined)}
        />
      )}
      <GitHubPodsFeedback
        catalog={catalog}
        adding={editing === "new"}
        connectionsFailed={connections.failed}
        onRetry={() => {
          catalog.reload();
          connections.reload();
        }}
      />
      <GitHubPodList catalog={catalog} connections={connections} onEdit={setEditing} />
    </section>
  );
}

function GitHubPodList({
  catalog,
  connections,
  onEdit,
}: {
  readonly catalog: ReturnType<typeof useGitHubPodsCatalog>;
  readonly connections: ReturnType<typeof useGitHubConnections>;
  readonly onEdit: (pod: GitHubPodView) => void;
}): ReactNode {
  return (
    <ul className={`acx-list ${styles.cmpPodList}`}>
      {catalog.pods.map((pod) => (
        <GitHubPodCard
          key={pod.id}
          pod={pod}
          pods={catalog.pods}
          connection={connections.entries.find(({ id }) => id === pod.connection.id)}
          connectionsKnown={!connections.loading && !connections.failed}
          onEdit={() => onEdit(pod)}
        />
      ))}
    </ul>
  );
}

function GitHubPodsFeedback({
  catalog,
  adding,
  connectionsFailed,
  onRetry,
}: {
  readonly connectionsFailed: boolean;
  readonly catalog: ReturnType<typeof useGitHubPodsCatalog>;
  readonly adding: boolean;
  readonly onRetry: () => void;
}): ReactNode {
  const t = useOptionalWidgetTranslate();
  if (catalog.loading) return <output>{t("githubPods.loading")}</output>;
  if (catalog.failed || connectionsFailed)
    return (
      <div role="alert" className="acx-actions">
        <p>{t(catalog.failed ? "githubPods.loadFailed" : "githubPods.connectionsFailed")}</p>
        <button type="button" className="lk-btn lk-btn-ghost" onClick={onRetry}>
          {t("githubPods.retry")}
        </button>
      </div>
    );
  if (catalog.pods.length === 0 && !adding)
    return <p className={`acx-empty ${styles.cmpPodEmpty}`}>{t("githubPods.empty")}</p>;
  return null;
}
