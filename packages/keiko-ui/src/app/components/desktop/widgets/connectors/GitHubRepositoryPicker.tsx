"use client";
import { useEffect, useRef, useState, type ReactNode } from "react";
import {
  MAX_GITHUB_POD_REPOSITORIES,
  type GitHubRepositoryPageFailure,
  type GitHubConnectionIdentity,
  type GitHubRepositoryIdentity,
} from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import { listGitHubRepositories } from "@/lib/github-pods-api";
import { bffRequestErrorKind } from "@/lib/http";
import { useOptionalWidgetTranslate } from "@/lib/optional-widget-i18n";
import { useSettingsTranslate } from "../panels/settings-i18n";
import styles from "./connectors.module.css";

interface RepositoryPage {
  readonly repositories: readonly GitHubRepositoryIdentity[];
  readonly nextPage: number | undefined;
}

interface RepositoryCatalog {
  readonly page: RepositoryPage;
  readonly loading: boolean;
  readonly error: GitHubRepositoryPageFailure | "request" | undefined;
  readonly next: () => void;
  readonly retry: () => void;
}

function mergePage(previous: RepositoryPage, page: RepositoryPage): RepositoryPage {
  const entries = new Map(previous.repositories.map((repo) => [repo.id, repo]));
  for (const repo of page.repositories) entries.set(repo.id, repo);
  return { repositories: [...entries.values()], nextPage: page.nextPage };
}

function useRepositoryCatalog(connection: GitHubConnectionIdentity): RepositoryCatalog {
  const [page, setPage] = useState<RepositoryPage>({ repositories: [], nextPage: undefined });
  const [request, setRequest] = useState({ page: 1 });
  const [settled, setSettled] = useState<typeof request>();
  const [error, setError] = useState<RepositoryCatalog["error"]>();
  const identity = useRef(connection);
  useEffect(() => {
    const controller = new AbortController();
    void listGitHubRepositories(identity.current, request.page, controller.signal)
      .then((response) => {
        if (controller.signal.aborted) return;
        if (response.status === "failed") {
          setError(response);
          return;
        }
        setError(undefined);
        setPage((previous) =>
          mergePage(previous, {
            repositories: response.repositories,
            nextPage: response.nextPage,
          }),
        );
      })
      .catch((cause: unknown) => {
        if (controller.signal.aborted) return;
        reportClientDiagnostic("GitHub repository listing failed.", {
          kind: "other",
          errorKind: bffRequestErrorKind(cause),
        });
        setError("request");
      })
      .finally(() => {
        if (!controller.signal.aborted) setSettled(request);
      });
    return (): void => controller.abort();
  }, [request]);
  const loading = request !== settled;
  return {
    page,
    loading,
    error: loading ? undefined : error,
    next: (): void => {
      if (page.nextPage !== undefined && !loading) setRequest({ page: page.nextPage });
    },
    retry: (): void => setRequest({ page: request.page }),
  };
}

export function repositoryLabel(repository: GitHubRepositoryIdentity): string {
  return `${repository.owner}/${repository.name}`;
}

function GitHubRepositoryFailure({
  problem,
}: {
  readonly problem: RepositoryCatalog["error"];
}): ReactNode {
  const t = useSettingsTranslate();
  const ui = useOptionalWidgetTranslate();
  if (problem === undefined) return null;
  if (problem === "request") return <p role="alert">{ui("githubPods.repositoriesFailed")}</p>;
  return <p role="alert">{t(`settings.github.failure.${problem.reason}`)}</p>;
}

function RepositoryList({
  repositories,
  selected,
  onToggle,
  disabled,
}: {
  readonly repositories: readonly GitHubRepositoryIdentity[];
  readonly selected: readonly GitHubRepositoryIdentity[];
  readonly onToggle: (repo: GitHubRepositoryIdentity) => void;
  readonly disabled: boolean;
}): ReactNode {
  const selection = new Set(selected.map(({ id }) => id));
  const atLimit = selection.size >= MAX_GITHUB_POD_REPOSITORIES;
  const rows = new Map([...selected, ...repositories].map((repo) => [repo.id, repo]));
  return [...rows.values()].map((repo) => (
    <label key={repo.id} className={styles.cmpRepositoryRow}>
      <input
        type="checkbox"
        checked={selection.has(repo.id)}
        disabled={disabled || (atLimit && !selection.has(repo.id))}
        onChange={() => onToggle(repo)}
      />
      <span>{repositoryLabel(repo)}</span>
    </label>
  ));
}

function EmptyRepositories({
  catalog,
  selectedCount,
}: {
  readonly catalog: RepositoryCatalog;
  readonly selectedCount: number;
}): ReactNode {
  const t = useOptionalWidgetTranslate();
  if (catalog.loading || catalog.error !== undefined) return null;
  if (catalog.page.repositories.length + selectedCount > 0) return null;
  return <p className="acx-meta">{t("githubPods.noRepositories")}</p>;
}

/** The parent keys this picker by the verified connection generation. */
export function GitHubRepositoryPicker({
  connection,
  selected,
  onToggle,
  disabled,
}: {
  readonly connection: GitHubConnectionIdentity;
  readonly selected: readonly GitHubRepositoryIdentity[];
  readonly onToggle: (repo: GitHubRepositoryIdentity) => void;
  readonly disabled: boolean;
}): ReactNode {
  const t = useOptionalWidgetTranslate();
  const catalog = useRepositoryCatalog(connection);
  return (
    <fieldset className={styles.cmpRepositoryPicker} aria-busy={catalog.loading}>
      <legend className={`acx-label ${styles.cmpRepositoryLegend}`}>
        {t("githubPods.repositories")}
      </legend>
      <GitHubRepositoryFailure problem={catalog.error} />
      {catalog.loading ? <output>{t("githubPods.loading")}</output> : null}
      <EmptyRepositories catalog={catalog} selectedCount={selected.length} />
      {selected.length >= MAX_GITHUB_POD_REPOSITORIES ? (
        <output className="acx-hint">
          {t("githubPods.repositoryLimit", { limit: MAX_GITHUB_POD_REPOSITORIES })}
        </output>
      ) : null}
      <div className={styles.cmpRepositoryRows}>
        <RepositoryList
          repositories={catalog.page.repositories}
          selected={selected}
          onToggle={onToggle}
          disabled={disabled}
        />
      </div>
      {catalog.error !== undefined || catalog.page.nextPage !== undefined ? (
        <button
          type="button"
          className="lk-btn lk-btn-ghost"
          disabled={disabled || catalog.loading}
          onClick={catalog.error === undefined ? catalog.next : catalog.retry}
        >
          {t(catalog.error === undefined ? "githubPods.loadMore" : "githubPods.retry")}
        </button>
      ) : null}
    </fieldset>
  );
}
