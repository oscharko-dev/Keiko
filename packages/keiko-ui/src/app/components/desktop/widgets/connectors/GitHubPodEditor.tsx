"use client";
import {
  useEffect,
  useEffectEvent,
  useId,
  useRef,
  useState,
  type ReactNode,
  type SubmitEvent,
} from "react";
import {
  GITHUB_REVIEW_TEMPLATE_DIRECTORY,
  isGitHubReviewTemplateDirectory,
  type GitHubPodTemplateSource,
  type GitHubConnectionFailure,
  type GitHubConnectionIdentity,
  type GitHubConnectionView,
  type GitHubPodSelection,
  type GitHubPodView,
} from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import { createGitHubPod, updateGitHubPod } from "@/lib/github-pods-api";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import { bffRequestErrorKind } from "@/lib/http";
import { useLocale } from "@/lib/i18n";
import { useOptionalWidgetTranslate } from "@/lib/optional-widget-i18n";
import type { GitHubConnections as Connections } from "../../useGitHubConnections";
import { ConnectorMessage } from "./ConnectorMessage";
import { Button } from "../shared/Button";
import { githubFailureMessage } from "../panels/githubFailureMessage";
import { useSettingsTranslate } from "../panels/settings-i18n";
import {
  githubSaveFailure,
  NewGitHubConnectionFields,
  UnusedConnectionRemoval,
  useNewGitHubConnection,
  useUnusedConnectionCleanup,
  type GitHubSaveFailure,
  type NewGitHubConnection,
} from "./GitHubPodConnectionFields";
import { TextField } from "./TextField";
import { GitHubRepositoryPicker, repositoryLabel } from "./GitHubRepositoryPicker";
import {
  eligibleTemplate,
  sameRepository,
  scopeAfterAdd,
  scopeAfterToggle,
  type GitHubPodScope,
} from "./githubPodScope";

/** Select value for a connection that the form itself is about to create. */
const NEW_CONNECTION = "new";

type Scope = GitHubPodScope;

function initialScope(pod: GitHubPodView | undefined, connectionId: string): Scope {
  if (pod?.connection.id !== connectionId)
    return { repositories: [], defaultId: undefined, templateId: undefined };
  return {
    repositories: pod.repositories.map(({ id, owner, name }) => ({ id, owner, name })),
    defaultId: pod.defaultRepositoryId,
    templateDirectory: pod.templateSource.directory,
    templateId:
      pod.templateSource.kind === "organization-repository"
        ? pod.templateSource.repositoryId
        : undefined,
  };
}

function templateSelection(scope: Scope): GitHubPodTemplateSource | undefined {
  const directory = scope.templateDirectory?.trim() || GITHUB_REVIEW_TEMPLATE_DIRECTORY;
  if (!isGitHubReviewTemplateDirectory(directory)) return undefined;
  const config = directory === GITHUB_REVIEW_TEMPLATE_DIRECTORY ? {} : { directory };
  return scope.templateId === undefined
    ? { kind: "repository", ...config }
    : { kind: "organization-repository", repositoryId: scope.templateId, ...config };
}

function scopeInput(
  connection: GitHubConnectionIdentity,
  scope: Scope,
): GitHubPodSelection | undefined {
  const templateSource = templateSelection(scope);
  if (scope.defaultId === undefined || templateSource === undefined) return undefined;
  return {
    connection,
    repositories: scope.repositories,
    defaultRepositoryId: scope.defaultId,
    templateSource,
  };
}

function recordFailure(message: string, error: unknown): void {
  reportClientDiagnostic(message, { kind: "other", errorKind: bffRequestErrorKind(error) });
}

interface GitHubPodFormProps {
  readonly pod: GitHubPodView | undefined;
  readonly connections: Connections;
  /** Every saved Pod, to tell a connection in use from one that only holds a token. */
  readonly pods: readonly GitHubPodView[];
  /** Whether `pods` is a list Keiko has read, so a Pod missing from it did not exist yet. */
  readonly podsListed?: boolean;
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

export function GitHubPodEditor({
  pod,
  pods,
  podsListed,
  connections,
  onClose,
}: GitHubPodFormProps): ReactNode {
  const t = useOptionalWidgetTranslate();
  if (connections.loading) return <output>{t("githubPods.loading")}</output>;
  const props = { pod, pods, connections, onClose };
  return <LoadedPodEditor {...props} {...(podsListed === undefined ? {} : { podsListed })} />;
}

// A Pod whose connection was removed starts on a connection that still exists. While the list
// could not be read, the Pod keeps the connection it has: its name can then still be changed, and
// nobody is asked for a new token only because a list failed to load.
function initialConnection(
  pod: GitHubPodView | undefined,
  connections: GitHubPodFormProps["connections"],
): string {
  const current = connections.entries.find(({ id }) => id === pod?.connection.id)?.id;
  if (current !== undefined) return current;
  if (pod !== undefined && connections.failed) return pod.connection.id;
  return connections.entries[0]?.id ?? NEW_CONNECTION;
}

// A list without the chosen connection (removed elsewhere, or here with a lost answer) moves the
// form to one that still exists, or to a new one; otherwise it would offer nothing to go on with.
function heldConnection(
  chosen: string,
  pod: GitHubPodView | undefined,
  connections: Connections,
): string {
  const exists = connections.entries.some(({ id }) => id === chosen);
  return exists || chosen === NEW_CONNECTION ? chosen : initialConnection(pod, connections);
}

/** Mounted once the connections are known, so the first selection can default to one of them. */
function LoadedPodEditor(props: GitHubPodFormProps): ReactNode {
  const { pod, pods, podsListed, onClose, connections } = props;
  const [chosen, setChosen] = useState(() => initialConnection(pod, connections));
  const connectionId = heldConnection(chosen, pod, connections);
  // Kept from then on: the next read must not move the form back and drop what was typed since.
  if (connectionId !== chosen) setChosen(connectionId);
  const [displayName, setDisplayName] = useState(pod?.displayName ?? "");
  return (
    <PodEditorForm
      podsListed={podsListed === true}
      pod={pod}
      pods={pods}
      onClose={onClose}
      connections={connections}
      connectionId={connectionId}
      onConnectionChange={setChosen}
      connection={selectConnection(connections.entries, connectionId)}
      displayName={displayName}
      setDisplayName={setDisplayName}
    />
  );
}

interface EditorProps extends GitHubPodFormProps {
  readonly podsListed: boolean;
  readonly displayName: string;
  readonly setDisplayName: (name: string) => void;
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
  readonly problem: GitHubSaveFailure | undefined;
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
    next.repositories.every((repo) =>
      pod.repositories.some((stored) => sameRepository(stored, repo)),
    )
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

/** A save Keiko got no answer for: what was sent, and the Pods listed before it. */
interface UnansweredSave {
  readonly displayName: string;
  readonly selection: GitHubPodSelection | undefined;
  readonly before: readonly GitHubPodView[];
  readonly pod: GitHubPodView | undefined;
  /** A rename sends no selection, so the stored one is not compared. */
  readonly renameOnly: boolean;
  /** The form as it was sent; once the person changes it, closing it would drop the change. */
  readonly draft: string;
}

// A stored save moves the edited Pod to a later revision, or adds the new Pod to the list.
function showsStored(listed: GitHubPodView, sent: UnansweredSave): boolean {
  const changed =
    sent.pod === undefined
      ? !sent.before.some(({ id }) => id === listed.id)
      : listed.id === sent.pod.id && listed.revision > sent.pod.revision;
  return (
    changed &&
    listed.displayName === sent.displayName &&
    (sent.renameOnly || sameScope(listed, sent.selection))
  );
}

/**
 * A lost answer says nothing about what was stored; the list read after every change does. Once it
 * shows what was sent, the save counts as done and the form closes (#5056). The returned function
 * notes a save as it is sent and gives back what to call if its answer is lost.
 */
function useStoredAfterLostAnswer(
  pods: readonly GitHubPodView[],
  podsListed: boolean,
  form: readonly unknown[],
  onStored: () => void,
): (save: Omit<UnansweredSave, "before" | "draft">) => () => void {
  const draft = JSON.stringify(form);
  const [sent, setSent] = useState<UnansweredSave>();
  const confirm = useEffectEvent((lost: UnansweredSave): void => {
    if (lost.draft !== draft || !pods.some((listed) => showsStored(listed, lost))) return;
    reportClientDiagnostic("GitHub Pod save confirmed by the list after a lost answer.", {
      kind: "other",
    });
    setSent(undefined);
    onStored();
  });
  useEffect(() => {
    if (sent !== undefined) confirm(sent);
  }, [sent, pods, draft]);
  return (save) => {
    setSent(undefined);
    const snapshot = { ...save, before: pods, draft };
    return () => {
      // A new Pod is only recognisable against a list Keiko had read when it was sent.
      if (save.pod !== undefined || podsListed) setSent(snapshot);
    };
  };
}

/** What submitting the form would send, and whether it can be submitted. */
function podChange(
  pod: GitHubPodView | undefined,
  connection: EditorProps["connection"],
  connectionId: string,
  name: string,
  scope: Scope,
): {
  readonly selection: GitHubPodSelection | undefined;
  readonly renameOnly: boolean;
  readonly valid: boolean;
} {
  const selection = connection === undefined ? undefined : scopeInput(connection, scope);
  const renameOnly =
    pod?.connection.id === connectionId && (connection === undefined || sameScope(pod, selection));
  return {
    selection,
    renameOnly,
    valid: name.length > 0 && (selection !== undefined || renameOnly),
  };
}

type PodEditorProps = Pick<
  EditorProps,
  | "pod"
  | "pods"
  | "podsListed"
  | "connection"
  | "connectionId"
  | "onClose"
  | "displayName"
  | "setDisplayName"
>;

function usePodEditor(props: PodEditorProps): EditorController {
  const { pod, pods, connection, connectionId, onClose, displayName, setDisplayName } = props;
  const { scope, setScope } = useScopeDraft(pod, connectionId);
  const name = displayName.trim();
  const { selection, renameOnly, valid } = podChange(pod, connection, connectionId, name, scope);
  const noteSave = useStoredAfterLostAnswer(
    pods,
    props.podsListed,
    [connectionId, name, scope],
    onClose,
  );
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<EditorController["problem"]>();
  const locked = useRef(false);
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
      const answerLost = noteSave({ displayName: name, selection, pod, renameOnly });
      void sendPodSave(() => savePod(pod, name, selection, renameOnly), {
        setProblem,
        onClose,
        answerLost,
      }).finally(() => {
        locked.current = false;
        setBusy(false);
      });
    },
  };
}

function sendPodSave(
  save: () => ReturnType<typeof createGitHubPod>,
  handlers: {
    readonly setProblem: (problem: EditorController["problem"]) => void;
    readonly onClose: () => void;
    readonly answerLost: () => void;
  },
): Promise<void> {
  const { setProblem, onClose, answerLost } = handlers;
  return save()
    .then((result) => finishPodSave(result, setProblem, onClose))
    .catch((error: unknown) => {
      recordFailure("GitHub Pod save failed.", error);
      const failure = githubSaveFailure(error);
      setProblem(failure);
      if (failure === "unanswered") answerLost();
    });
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
        className="acx-select"
        id={id}
        value={connectionId}
        disabled={busy}
        onChange={(event) => onConnectionChange(event.currentTarget.value)}
      >
        {connections.entries.map((entry) => (
          <option key={entry.id} value={entry.id}>
            {entry.accountLogin} · {entry.baseUrl}
          </option>
        ))}
        <option value={NEW_CONNECTION}>{t("githubPods.newConnection")}</option>
      </select>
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
        className="acx-select"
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
        className="acx-select"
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

function TemplateDirectoryField({ scope, setScope, busy }: ScopeEditor): ReactNode {
  const id = useId();
  if (scope.defaultId === undefined) return null;
  return (
    <TextField
      id={id}
      labelKey="githubPods.templateDirectory"
      hintKey="githubPods.templateDirectoryHint"
      errorKey={
        templateSelection(scope) === undefined ? "githubPods.templateDirectoryInvalid" : undefined
      }
      value={scope.templateDirectory ?? ""}
      onChange={(templateDirectory) => setScope((prev) => ({ ...prev, templateDirectory }))}
      disabled={busy}
    />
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
        onAdd={(repo) => editor.setScope((scope) => scopeAfterAdd(scope, repo))}
        disabled={editor.busy}
      />
      {editor.scope.defaultId === undefined ? null : <DefaultRepositoryField {...editor} />}
      <TemplateSourceField {...editor} />
      <TemplateDirectoryField {...editor} />
    </>
  );
}

// A save of the connection and a save of the Pod fail apart: the message names the one that was sent.
const SAVE_FAILURE_KEYS = {
  pod: { refused: "githubPods.saveFailed", unanswered: "githubPods.saveUnanswered" },
  connection: {
    refused: "githubPods.connectionSaveFailed",
    unanswered: "githubPods.connectionSaveUnanswered",
  },
} as const;

// The form empties the token before it is sent. The other failures already say what to do next.
function asksForTokenAgain(problem: GitHubSaveFailure): boolean {
  return typeof problem !== "string" && problem.reason !== "invalid-or-expired-token";
}

function PodSaveProblem({
  problem,
  saving,
}: Pick<EditorController, "problem"> & {
  readonly saving: keyof typeof SAVE_FAILURE_KEYS;
}): ReactNode {
  const t = useOptionalWidgetTranslate();
  const settings = useSettingsTranslate();
  const locale = useLocale();
  if (problem === undefined) return null;
  const reason =
    typeof problem === "string"
      ? t(SAVE_FAILURE_KEYS[saving][problem])
      : githubFailureMessage(settings, problem, locale);
  return (
    <ConnectorMessage tone="danger">
      {saving === "connection" && asksForTokenAgain(problem)
        ? `${reason} ${t("githubPods.tokenAgain")}`
        : reason}
    </ConnectorMessage>
  );
}

function submitLabel(
  pod: GitHubPodView | undefined,
  draft: NewGitHubConnection | undefined,
):
  "githubPods.create" | "githubPods.save" | "githubPods.verifyConnection" | "githubPods.verifying" {
  if (draft?.busy === true) return "githubPods.verifying";
  if (draft !== undefined) return "githubPods.verifyConnection";
  return pod === undefined ? "githubPods.create" : "githubPods.save";
}

function PodEditorActions({
  pod,
  editor,
  draft,
  onClose,
}: {
  readonly pod: GitHubPodView | undefined;
  readonly editor: EditorController;
  readonly draft: NewGitHubConnection | undefined;
  readonly onClose: () => void;
}): ReactNode {
  const t = useOptionalWidgetTranslate();
  const busy = editor.busy || draft?.busy === true;
  const blocked = draft === undefined ? !editor.valid : !draft.ready;
  return (
    <div className="acx-actions">
      <Button type="submit" variant="primary" disabled={busy || blocked}>
        {t(submitLabel(pod, draft))}
      </Button>
      <Button type="button" variant="default" onClick={onClose} disabled={busy}>
        {t("atlassianConnectors.add.cancel")}
      </Button>
    </div>
  );
}

function ConnectionChoice({
  props,
  pods,
  busy,
  onRemoved,
}: {
  readonly props: EditorProps;
  readonly pods: readonly GitHubPodView[];
  readonly busy: boolean;
  readonly onRemoved: (connectionId: string) => void;
}): ReactNode {
  const t = useOptionalWidgetTranslate();
  const { connections, connection } = props;
  const unused =
    connection !== undefined && !pods.some((pod) => pod.connection.id === connection.id);
  return (
    <>
      {connections.entries.length === 0 ? null : (
        <ConnectionField
          connections={connections}
          connectionId={props.connectionId}
          onConnectionChange={props.onConnectionChange}
          busy={busy}
        />
      )}
      {unused ? (
        <UnusedConnectionRemoval
          key={connection.id}
          connection={connection}
          disabled={busy}
          onRemoved={() => onRemoved(connection.id)}
        />
      ) : null}
      {connections.failed && !connections.reading ? (
        <ConnectorMessage tone="danger">{t("githubPods.connectionsFailed")}</ConnectorMessage>
      ) : null}
    </>
  );
}

/** The Pod draft, the connection draft and the cleanup of a connection the form saved in vain. */
function usePodForm(props: EditorProps): {
  readonly cleanup: ReturnType<typeof useUnusedConnectionCleanup>;
  readonly editor: EditorController;
  readonly account: NewGitHubConnection;
} {
  const { onClose, connections } = props;
  const cleanup = useUnusedConnectionCleanup();
  const editor = usePodEditor({
    ...props,
    onClose: (): void => {
      cleanup.keep(props.connectionId);
      onClose();
    },
  });
  const account = useNewGitHubConnection((saved) => {
    cleanup.track(saved);
    connections.add(saved);
    props.onConnectionChange(saved.id);
  });
  // A token typed for a new connection is not kept once the person chooses an existing one: the
  // fields are hidden then, and a hidden field must hold no secret.
  const { setToken } = account;
  const choosesNew = props.connectionId === NEW_CONNECTION;
  useEffect(() => {
    if (!choosesNew) setToken("");
  }, [choosesNew, setToken]);
  return { cleanup, editor, account };
}

function PodEditorForm(props: EditorProps): ReactNode {
  const { pod, pods, podsListed, onClose, connection, connections } = props;
  const t = useOptionalWidgetTranslate();
  const id = useId();
  const { cleanup, editor, account } = usePodForm({ ...props, podsListed });
  // Label, base URL and token come first, as for a Jira Pod. The repositories follow once GitHub
  // has accepted the token, because only then can they be listed.
  const draft = props.connectionId === NEW_CONNECTION ? account : undefined;
  const submit = (event: SubmitEvent<HTMLFormElement>): void => {
    if (draft === undefined) return editor.submit(event);
    event.preventDefault();
    draft.connect();
  };
  return (
    <form
      className="acx-form"
      aria-label={t(pod === undefined ? "githubPods.create" : "githubPods.edit")}
      aria-busy={editor.busy || draft?.busy === true}
      onSubmit={submit}
    >
      <TextField
        id={id}
        labelKey="atlassianConnectors.add.displayName"
        placeholderKey="githubPods.namePlaceholder"
        value={editor.displayName}
        onChange={editor.setDisplayName}
        disabled={editor.busy || account.busy}
      />
      <ConnectionChoice
        props={props}
        pods={pods}
        busy={editor.busy || account.busy}
        onRemoved={(removed) => {
          cleanup.forget(removed);
          const next = connections.entries.find((entry) => entry.id !== removed);
          props.onConnectionChange(next?.id ?? NEW_CONNECTION);
        }}
      />
      {draft === undefined ? (
        <ScopeFields connection={connection} editor={editor} />
      ) : (
        <NewGitHubConnectionFields draft={draft} disabled={draft.busy} />
      )}
      <PodSaveProblem
        problem={(draft ?? editor).problem}
        saving={draft === undefined ? "pod" : "connection"}
      />
      <PodEditorActions pod={pod} editor={editor} draft={draft} onClose={onClose} />
    </form>
  );
}
