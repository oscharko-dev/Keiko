"use client";
import { useEffect, useId, useRef, useState, type ReactNode, type SubmitEvent } from "react";
import type {
  GitHubConnectionFailure,
  GitHubConnectionIdentity,
  GitHubConnectionView,
  GitHubPodSelection,
  GitHubPodView,
  GitHubRepositoryIdentity,
} from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import { listGitHubConnections } from "@/lib/github-connectors-api";
import {
  createGitHubPod,
  notifyGitHubConnectorsChanged,
  updateGitHubPod,
} from "@/lib/github-pods-api";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import { bffRequestErrorKind } from "@/lib/http";
import { useOptionalWidgetTranslate } from "@/lib/optional-widget-i18n";
import { useSettingsTranslate } from "../panels/settings-i18n";
import { TextField } from "./TextField";
import { GitHubRepositoryPicker, repositoryLabel } from "./GitHubRepositoryPicker";

interface Scope {
  readonly repositories: readonly GitHubRepositoryIdentity[];
  readonly defaultId: number | undefined;
  readonly templateId: number | undefined;
}

function initialScope(pod: GitHubPodView | undefined, connectionId: string): Scope {
  if (pod?.connection.id !== connectionId)
    return { repositories: [], defaultId: undefined, templateId: undefined };
  return {
    repositories: pod.repositories.map(({ id, owner, name }) => ({ id, owner, name })),
    defaultId: pod.defaultRepositoryId,
    templateId:
      pod.templateSource.kind === "organization-repository"
        ? pod.templateSource.repositoryId
        : undefined,
  };
}

function eligibleTemplate(
  scope: Scope,
  defaultId: number | undefined,
  templateId: number | undefined,
): number | undefined {
  const primary = scope.repositories.find(({ id }) => id === defaultId);
  const template = scope.repositories.find(({ id }) => id === templateId);
  return primary?.owner.toLowerCase() === template?.owner.toLowerCase() ? template?.id : undefined;
}

function scopeAfterToggle(scope: Scope, repo: GitHubRepositoryIdentity): Scope {
  const repositories = scope.repositories.some(({ id }) => repo.id === id)
    ? scope.repositories.filter(({ id }) => repo.id !== id)
    : [...scope.repositories, repo];
  const defaultId = repositories.some(({ id }) => id === scope.defaultId)
    ? scope.defaultId
    : repositories[0]?.id;
  const next = { ...scope, repositories, defaultId };
  return { ...next, templateId: eligibleTemplate(next, defaultId, next.templateId) };
}

function scopeInput(
  connection: GitHubConnectionIdentity,
  scope: Scope,
): GitHubPodSelection | undefined {
  if (scope.defaultId === undefined) return undefined;
  return {
    connection,
    repositories: scope.repositories,
    defaultRepositoryId: scope.defaultId,
    templateSource:
      scope.templateId === undefined
        ? { kind: "repository" }
        : { kind: "organization-repository", repositoryId: scope.templateId },
  };
}

interface Connections {
  readonly entries: readonly GitHubConnectionView[];
  readonly loading: boolean;
  readonly failed: boolean;
}

function useConnections(): Connections {
  const [state, setState] = useState<Connections>({ entries: [], loading: true, failed: false });
  useEffect(() => {
    const controller = new AbortController();
    void listGitHubConnections(controller.signal)
      .then(({ connections }) => {
        if (!controller.signal.aborted)
          setState({ entries: connections, loading: false, failed: false });
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        recordFailure("GitHub connection listing failed.", error);
        setState({ entries: [], loading: false, failed: true });
      });
    return (): void => controller.abort();
  }, []);
  return state;
}

function recordFailure(message: string, error: unknown): void {
  reportClientDiagnostic(message, { kind: "other", errorKind: bffRequestErrorKind(error) });
}

interface GitHubPodFormProps {
  readonly pod: GitHubPodView | undefined;
  readonly onClose: () => void;
}

function selectConnection(
  entries: readonly GitHubConnectionView[],
  id: string,
): GitHubConnectionIdentity | undefined {
  const connection = entries.find((entry) => entry.id === id);
  return connection === undefined
    ? undefined
    : { id: connection.id, generation: connection.generation };
}

export function GitHubPodEditor({ pod, onClose }: GitHubPodFormProps): ReactNode {
  const t = useOptionalWidgetTranslate();
  const connections = useConnections();
  const [connectionId, setConnectionId] = useState(pod?.connection.id ?? "");
  const [displayName, setDisplayName] = useState(pod?.displayName ?? "");
  const connection = selectConnection(connections.entries, connectionId);
  if (connections.loading) return <output>{t("githubPods.loading")}</output>;
  return (
    <PodEditorForm
      pod={pod}
      onClose={onClose}
      connections={connections}
      connectionId={connectionId}
      onConnectionChange={setConnectionId}
      connection={connection}
      displayName={displayName}
      setDisplayName={setDisplayName}
    />
  );
}

interface EditorProps extends GitHubPodFormProps {
  readonly displayName: string;
  readonly setDisplayName: (name: string) => void;
  readonly connections: Connections;
  readonly connectionId: string;
  readonly connection: GitHubConnectionIdentity | undefined;
  readonly onConnectionChange: (id: string) => void;
}

interface EditorController {
  readonly displayName: string;
  readonly setDisplayName: (name: string) => void;
  readonly scope: Scope;
  readonly setScope: (next: (previous: Scope) => Scope) => void;
  readonly busy: boolean;
  readonly valid: boolean;
  readonly problem: GitHubConnectionFailure | "request" | undefined;
  readonly submit: (event: SubmitEvent<HTMLFormElement>) => void;
}

function sameScope(pod: GitHubPodView, next: GitHubPodSelection | undefined): boolean {
  if (next === undefined) return false;
  return (
    next.connection.id === pod.connection.id &&
    next.connection.generation === pod.connection.generation &&
    next.defaultRepositoryId === pod.defaultRepositoryId &&
    JSON.stringify(next.templateSource) === JSON.stringify(pod.templateSource) &&
    next.repositories.length === pod.repositories.length &&
    next.repositories.every((repo) => pod.repositories.some(({ id }) => id === repo.id))
  );
}

function useScopeDraft(
  pod: GitHubPodView | undefined,
  connectionId: string,
): Pick<EditorController, "scope" | "setScope"> {
  const [draft, setDraft] = useState(() => ({
    connectionId,
    value: initialScope(pod, connectionId),
  }));
  const scope = draft.connectionId === connectionId ? draft.value : initialScope(pod, connectionId);
  return {
    scope,
    setScope: (update): void => {
      setDraft((current) => ({
        connectionId,
        value: update(
          current.connectionId === connectionId ? current.value : initialScope(pod, connectionId),
        ),
      }));
    },
  };
}

function usePodEditor(
  props: Pick<
    EditorProps,
    "pod" | "connection" | "connectionId" | "onClose" | "displayName" | "setDisplayName"
  >,
): EditorController {
  const { pod, connection, connectionId, onClose, displayName, setDisplayName } = props;
  const { scope, setScope } = useScopeDraft(pod, connectionId);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<EditorController["problem"]>();
  const locked = useRef(false);
  const selection = connection === undefined ? undefined : scopeInput(connection, scope);
  const renameOnly =
    pod !== undefined &&
    pod.connection.id === connectionId &&
    (connection === undefined || sameScope(pod, selection));
  const name = displayName.trim();
  const valid = name.length > 0 && (selection !== undefined || renameOnly);
  return {
    displayName,
    setDisplayName,
    scope,
    setScope,
    busy,
    valid,
    problem,
    submit(event): void {
      event.preventDefault();
      if (locked.current || !valid) return;
      locked.current = true;
      setBusy(true);
      setProblem(undefined);
      void savePod(pod, name, selection, renameOnly)
        .then((result) => finishPodSave(result, setProblem, onClose))
        .catch((error: unknown) => {
          recordFailure("GitHub Pod save failed.", error);
          setProblem("request");
        })
        .finally(() => {
          locked.current = false;
          setBusy(false);
        });
    },
  };
}

function finishPodSave(
  result: Awaited<ReturnType<typeof createGitHubPod>>,
  setProblem: (problem: GitHubConnectionFailure) => void,
  onClose: () => void,
): void {
  if (result.status === "failed") {
    setProblem(result);
    return;
  }
  notifyGitHubConnectorsChanged();
  onClose();
}

function savePod(
  pod: GitHubPodView | undefined,
  displayName: string,
  selection: GitHubPodSelection | undefined,
  renameOnly: boolean,
): ReturnType<typeof createGitHubPod> {
  if (pod === undefined && selection !== undefined)
    return createGitHubPod({ ...selection, displayName });
  if (pod !== undefined && renameOnly)
    return updateGitHubPod(pod.id, { displayName, expectedRevision: pod.revision });
  if (pod !== undefined && selection !== undefined)
    return updateGitHubPod(pod.id, { ...selection, displayName, expectedRevision: pod.revision });
  return Promise.reject(new TypeError("GitHub Pod selection missing."));
}

function ConnectionField({
  connections,
  connectionId,
  onConnectionChange,
  busy,
}: Pick<EditorProps, "connections" | "connectionId" | "onConnectionChange"> & {
  readonly busy: boolean;
}): ReactNode {
  const t = useOptionalWidgetTranslate();
  const id = useId();
  return (
    <div className="acx-field">
      <label className="acx-label" htmlFor={id}>
        {t("githubPods.connection")}
      </label>
      <select
        className="acx-input"
        id={id}
        value={connectionId}
        disabled={busy}
        onChange={(event) => onConnectionChange(event.currentTarget.value)}
      >
        <option value="">{t("githubPods.chooseConnection")}</option>
        {connections.entries.map((entry) => (
          <option key={entry.id} value={entry.id}>
            {entry.accountLogin} · {entry.baseUrl}
          </option>
        ))}
      </select>
      {connections.failed ? <p role="alert">{t("githubPods.connectionsFailed")}</p> : null}
      {!connections.failed && connections.entries.length === 0 ? (
        <p className="acx-meta">{t("githubPods.noConnections")}</p>
      ) : null}
    </div>
  );
}

type ScopeEditor = Pick<EditorController, "scope" | "setScope" | "busy">;

function DefaultRepositoryField({ scope, setScope, busy }: ScopeEditor): ReactNode {
  const t = useOptionalWidgetTranslate();
  const id = useId();
  return (
    <div className="acx-field">
      <label className="acx-label" htmlFor={id}>
        {t("githubPods.defaultRepository")}
      </label>
      <select
        className="acx-input"
        id={id}
        value={scope.defaultId}
        disabled={busy}
        onChange={(event) => {
          const defaultId = Number(event.currentTarget.value);
          setScope((prev) => ({
            ...prev,
            defaultId,
            templateId: eligibleTemplate(prev, defaultId, prev.templateId),
          }));
        }}
      >
        {scope.repositories.map((repo) => (
          <option value={repo.id} key={repo.id}>
            {repositoryLabel(repo)}
          </option>
        ))}
      </select>
    </div>
  );
}

function TemplateSourceField({ scope, setScope, busy }: ScopeEditor): ReactNode {
  const t = useOptionalWidgetTranslate();
  const id = useId();
  const primary = scope.repositories.find((repo) => repo.id === scope.defaultId);
  if (primary === undefined) return null;
  const templates = scope.repositories.filter(
    ({ owner }) => owner.toLowerCase() === primary.owner.toLowerCase(),
  );
  return (
    <div className="acx-field">
      <label className="acx-label" htmlFor={id}>
        {t("githubPods.templateSource")}
      </label>
      <select
        className="acx-input"
        id={id}
        value={scope.templateId ?? ""}
        disabled={busy}
        onChange={(event) => {
          const value = event.currentTarget.value;
          setScope((prev) => ({ ...prev, templateId: value === "" ? undefined : Number(value) }));
        }}
      >
        <option value="">{t("githubPods.defaultTemplate")}</option>
        {templates.map((repo) => (
          <option value={repo.id} key={repo.id}>
            {repositoryLabel(repo)}
          </option>
        ))}
      </select>
    </div>
  );
}

function ScopeFields({
  connection,
  editor,
}: {
  readonly connection: GitHubConnectionIdentity | undefined;
  readonly editor: ScopeEditor;
}): ReactNode {
  if (connection === undefined) return null;
  return (
    <>
      <GitHubRepositoryPicker
        key={`${connection.id}:${String(connection.generation)}`}
        connection={connection}
        selected={editor.scope.repositories}
        onToggle={(repo) => editor.setScope((scope) => scopeAfterToggle(scope, repo))}
        disabled={editor.busy}
      />
      {editor.scope.defaultId === undefined ? null : <DefaultRepositoryField {...editor} />}
      <TemplateSourceField {...editor} />
    </>
  );
}

function PodSaveProblem({ problem }: Pick<EditorController, "problem">): ReactNode {
  const t = useOptionalWidgetTranslate();
  const settings = useSettingsTranslate();
  if (problem === undefined) return null;
  return (
    <p role="alert">
      {problem === "request"
        ? t("githubPods.saveFailed")
        : settings(`settings.github.failure.${problem.reason}`)}
    </p>
  );
}

function PodEditorForm(props: EditorProps): ReactNode {
  const { pod, onClose, connection } = props;
  const t = useOptionalWidgetTranslate();
  const id = useId();
  const editor = usePodEditor(props);
  return (
    <form
      className="acx-add"
      aria-label={t(pod === undefined ? "githubPods.create" : "githubPods.edit")}
      onSubmit={editor.submit}
    >
      <TextField
        id={id}
        labelKey="githubPods.name"
        value={editor.displayName}
        onChange={editor.setDisplayName}
        disabled={editor.busy}
      />
      <ConnectionField
        connections={props.connections}
        connectionId={props.connectionId}
        onConnectionChange={props.onConnectionChange}
        busy={editor.busy}
      />
      <ScopeFields connection={connection} editor={editor} />
      <PodSaveProblem problem={editor.problem} />
      <div className="acx-actions">
        <button
          type="submit"
          className="lk-btn lk-btn-primary"
          disabled={editor.busy || !editor.valid}
        >
          {t("githubPods.save")}
        </button>
        <button
          type="button"
          className="lk-btn lk-btn-ghost"
          onClick={onClose}
          disabled={editor.busy}
        >
          {t("atlassianConnectors.add.cancel")}
        </button>
      </div>
    </form>
  );
}
