"use client";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import {
  MAX_GITHUB_POD_REPOSITORIES,
  type GitHubRepositoryPageFailure,
  type GitHubConnectionIdentity,
  type GitHubRepositoryIdentity,
} from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import { findGitHubRepository, listGitHubRepositories } from "@/lib/github-pods-api";
import { bffRequestErrorKind } from "@/lib/http";
import { useLocale } from "@/lib/i18n";
import { useOptionalWidgetTranslate } from "@/lib/optional-widget-i18n";
import { githubFailureMessage } from "../panels/githubFailureMessage";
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
  const locale = useLocale();
  const ui = useOptionalWidgetTranslate();
  if (problem === undefined) return null;
  if (problem === "request") return <p role="alert">{ui("githubPods.repositoriesFailed")}</p>;
  return <p role="alert">{githubFailureMessage(t, problem, locale)}</p>;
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

// GitHub's own shape of an owner and a repository name; the server decides again.
const REPOSITORY_NAME = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/u;

type LookupProblem = GitHubRepositoryPageFailure | "request" | "invalid";

interface RepositoryLookup {
  readonly busy: boolean;
  readonly problem: LookupProblem | undefined;
  readonly find: (name: string) => Promise<GitHubRepositoryIdentity | undefined>;
}

function useRepositoryLookup(connection: GitHubConnectionIdentity): RepositoryLookup {
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<LookupProblem>();
  const request = useRef<AbortController>(undefined);
  useEffect(() => (): void => request.current?.abort(), []);
  const find = async (name: string): Promise<GitHubRepositoryIdentity | undefined> => {
    if (!REPOSITORY_NAME.test(name)) {
      setProblem("invalid");
      return undefined;
    }
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    setProblem(undefined);
    try {
      const response = await findGitHubRepository(connection, name, controller.signal);
      if (controller.signal.aborted) return undefined;
      if (response.status === "failed") setProblem(response);
      return response.status === "found" ? response.repository : undefined;
    } catch (cause) {
      if (controller.signal.aborted) return undefined;
      reportClientDiagnostic("GitHub repository lookup failed.", {
        kind: "other",
        errorKind: bffRequestErrorKind(cause),
      });
      setProblem("request");
      return undefined;
    } finally {
      if (!controller.signal.aborted) setBusy(false);
    }
  };
  return { busy, problem, find };
}

function LookupFailure({ problem }: { readonly problem: LookupProblem | undefined }): ReactNode {
  const t = useSettingsTranslate();
  const locale = useLocale();
  const ui = useOptionalWidgetTranslate();
  if (problem === undefined) return null;
  if (problem === "invalid") return <p role="alert">{ui("githubPods.repositoryByNameInvalid")}</p>;
  if (problem === "request") return <p role="alert">{ui("githubPods.repositoryByNameFailed")}</p>;
  return <p role="alert">{githubFailureMessage(t, problem, locale)}</p>;
}

function NameField({
  id,
  name,
  blocked,
  onName,
  onAdd,
}: {
  readonly id: string;
  readonly name: string;
  readonly blocked: boolean;
  readonly onName: (name: string) => void;
  readonly onAdd: () => void;
}): ReactNode {
  const t = useOptionalWidgetTranslate();
  return (
    <div className={styles.cmpRepositoryByName}>
      <input
        id={id}
        className="acx-input"
        value={name}
        disabled={blocked}
        autoComplete="off"
        spellCheck={false}
        aria-describedby={`${id}-hint`}
        onChange={(event) => onName(event.currentTarget.value)}
        onKeyDown={(event) => {
          if (event.key !== "Enter") return;
          event.preventDefault();
          onAdd();
        }}
      />
      <button
        type="button"
        className="lk-btn lk-btn-ghost"
        disabled={blocked || name.trim() === ""}
        onClick={onAdd}
      >
        {t("githubPods.repositoryByNameAdd")}
      </button>
    </div>
  );
}

// A repository the person knows is added by its name: no paging through the account, and one
// beyond the catalog's last page can be selected all the same.
function RepositoryByName({
  connection,
  selected,
  onAdd,
  disabled,
}: {
  readonly connection: GitHubConnectionIdentity;
  readonly selected: readonly GitHubRepositoryIdentity[];
  readonly onAdd: (repo: GitHubRepositoryIdentity) => void;
  readonly disabled: boolean;
}): ReactNode {
  const t = useOptionalWidgetTranslate();
  const id = useId();
  const [name, setName] = useState("");
  const lookup = useRepositoryLookup(connection);
  const current = useRef(selected);
  useEffect(() => {
    current.current = selected;
  }, [selected]);
  const blocked = disabled || lookup.busy || selected.length >= MAX_GITHUB_POD_REPOSITORIES;
  const add = async (): Promise<void> => {
    const found = await lookup.find(name.trim());
    if (found === undefined) return;
    // The selection may have changed while GitHub was asked: the add acts on it as it is now. A
    // name the full selection could not take stays in the field next to the limit notice.
    const now = current.current;
    const taken = now.some(({ id }) => id === found.id) || now.length < MAX_GITHUB_POD_REPOSITORIES;
    onAdd(found);
    if (taken) setName("");
  };
  return (
    <div className="acx-field">
      <label className="acx-label" htmlFor={id}>
        {t("githubPods.repositoryByName")}
      </label>
      <NameField id={id} name={name} blocked={blocked} onName={setName} onAdd={() => void add()} />
      <p id={`${id}-hint`} className="acx-hint">
        {t("githubPods.repositoryByNameHint")}
      </p>
      {lookup.busy ? <output>{t("githubPods.repositoryByNameChecking")}</output> : null}
      <LookupFailure problem={lookup.problem} />
    </div>
  );
}

function MoreRepositories({
  catalog,
  disabled,
}: {
  readonly catalog: RepositoryCatalog;
  readonly disabled: boolean;
}): ReactNode {
  const t = useOptionalWidgetTranslate();
  if (catalog.error === undefined && catalog.page.nextPage === undefined) return null;
  return (
    <button
      type="button"
      className="lk-btn lk-btn-ghost"
      disabled={disabled || catalog.loading}
      onClick={catalog.error === undefined ? catalog.next : catalog.retry}
    >
      {t(catalog.error === undefined ? "githubPods.loadMore" : "githubPods.retry")}
    </button>
  );
}

/** The parent keys this picker by the verified connection generation. */
export function GitHubRepositoryPicker({
  connection,
  selected,
  onToggle,
  onAdd,
  disabled,
}: {
  readonly connection: GitHubConnectionIdentity;
  readonly selected: readonly GitHubRepositoryIdentity[];
  /** A checkbox changed: the repository leaves the selection or joins it. */
  readonly onToggle: (repo: GitHubRepositoryIdentity) => void;
  /**
   * A repository found by name joins the selection as it is when GitHub answered: one already
   * selected stays, and a selection at the limit takes no further one.
   */
  readonly onAdd: (repo: GitHubRepositoryIdentity) => void;
  readonly disabled: boolean;
}): ReactNode {
  const t = useOptionalWidgetTranslate();
  const catalog = useRepositoryCatalog(connection);
  return (
    <fieldset className={styles.cmpRepositoryPicker} aria-busy={catalog.loading}>
      <legend className={`acx-label ${styles.cmpRepositoryLegend}`}>
        {t("githubPods.repositories")}
      </legend>
      <RepositoryByName
        connection={connection}
        selected={selected}
        onAdd={onAdd}
        disabled={disabled}
      />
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
      <MoreRepositories catalog={catalog} disabled={disabled} />
    </fieldset>
  );
}
