"use client";

import { Button } from "../shared/Button";
import { useEffect, useId, useRef, useState, type ReactNode, type RefObject } from "react";
import type { GitHubPodView } from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import { useOptionalWidgetTranslate } from "@/lib/optional-widget-i18n";
import { useGitHubConnections } from "../../useGitHubConnections";
import { useGitHubPodsCatalog } from "../../useGitHubPodChoices";
import { PodGroupHeading } from "@/app/local-knowledge/pod-row";
import { GitHubPodCard } from "./GitHubPodCard";
import { GitHubPodEditor } from "./GitHubPodEditor";
import { ConnectDialog } from "./ConnectDialog";
import {
  UnreadList,
  useReportedPodCount,
  useUnreadList,
  type PodCount,
  type UnreadListState,
} from "./UnreadList";
import { GitHubMark } from "@/app/local-knowledge/pod-icon";
import styles from "./connectors.module.css";

/** The pod being edited, a new one, or none. */
type GitHubPodEditing = GitHubPodView | "new" | undefined;

/**
 * The GitHub Pods section. In the Knowledge Pods overview (`createRequest` set) it is the GitHub
 * group: it shows while it has a pod or once its lists could not be read, the overview's one Create
 * pod menu opens its editor, and it has no create button of its own.
 */

export function GitHubPodsPanel({
  createRequest,
  onPodCount,
}: {
  readonly createRequest?: number;
  /** Told how many GitHub pods the group shows, or that this is not known yet. */
  readonly onPodCount?: (count: PodCount) => void;
} = {}): ReactNode {
  const state = useGitHubPodsPanel(createRequest, onPodCount);
  const { catalog, connections, lists, editing, setEditing } = state;
  const id = useId();
  const create = useRef<HTMLButtonElement | null>(null);
  const hub = createRequest !== undefined;
  const panel = useRef<HTMLElement>(null);
  if (hub && hiddenInOverview(state)) return null;
  return (
    <section
      ref={panel}
      tabIndex={-1}
      className={`${styles.scope} ${styles.cmpEmbedded} acx-panel`}
      aria-labelledby={id}
    >
      <PanelHeading
        hub={hub}
        id={id}
        showCreate={editing === undefined}
        create={create}
        onCreate={() => setEditing("new")}
      />
      <GitHubPodEditing
        editing={editing}
        connections={connections}
        catalog={catalog}
        onClose={() => setEditing(undefined)}
      />
      <GitHubPodsFeedback
        catalog={catalog}
        silentWhenEmpty={editing === "new" || (hub && (onPodCount !== undefined || !lists.spoke))}
        lists={lists}
        focusPanel={() => panel.current?.focus()}
        onRetry={state.retry}
      />
      <GitHubPodList
        catalog={catalog}
        connections={connections}
        onEdit={setEditing}
        fallback={create}
      />
    </section>
  );
}

/** A new GitHub pod is connected in the shared connect dialog; an existing one is edited in place. */
function GitHubPodEditing({
  editing,
  connections,
  catalog,
  onClose,
}: {
  readonly editing: GitHubPodEditing;
  readonly connections: ReturnType<typeof useGitHubConnections>;
  readonly catalog: ReturnType<typeof useGitHubPodsCatalog>;
  readonly onClose: () => void;
}): ReactNode {
  const t = useOptionalWidgetTranslate();
  if (editing === undefined) return null;
  const { pods } = catalog;
  const podsListed = !catalog.loading && !catalog.failed;
  if (editing !== "new") {
    return (
      <GitHubPodEditor
        key={editing.id}
        pod={editing}
        connections={connections}
        pods={pods}
        podsListed={podsListed}
        onClose={onClose}
      />
    );
  }
  return (
    <ConnectDialog
      mark={<GitHubMark size={18} />}
      title={t("githubPods.connect.title")}
      onClose={onClose}
    >
      <GitHubPodEditor
        key="new"
        pod={undefined}
        connections={connections}
        pods={pods}
        podsListed={podsListed}
        onClose={onClose}
      />
    </ConnectDialog>
  );
}

interface GitHubPodsPanelState {
  /** The Pods and the connections as one read: a failure of either is answered by the one Retry. */
  readonly lists: UnreadListState;
  readonly retry: () => void;
  readonly catalog: ReturnType<typeof useGitHubPodsCatalog>;
  readonly connections: ReturnType<typeof useGitHubConnections>;
  readonly editing: GitHubPodEditing;
  readonly setEditing: (editing: GitHubPodEditing) => void;
}

/** The pods, the connections and the open editor; the overview's Create request opens a new one. */
function useGitHubPodsPanel(
  createRequest: number | undefined,
  onPodCount: ((count: PodCount) => void) | undefined,
): GitHubPodsPanelState {
  const catalog = useGitHubPodsCatalog(true, undefined, true, "retry-button");
  const [editing, setEditing] = useState<GitHubPodEditing>();
  // An open editor needs to discover connections made elsewhere. In the list a failure
  // already offers Retry, so refocusing the window should leave that alert in place.
  const connections = useGitHubConnections(
    undefined,
    (failed) => editing !== undefined || (!failed && !catalog.failed),
  );
  // A failure is actionable as soon as either read fails. Only an explicit retry
  // keeps the focused button inert until both replacement reads have settled.
  const [retrying, setRetrying] = useState(false);
  const pending = catalog.loading || connections.reading;
  const failed = catalog.failed || connections.failed;
  if (retrying && !pending) setRetrying(false);
  const lists = useUnreadList({
    loading: pending && (retrying || !failed),
    failed,
  });
  useReportedPodCount({
    shown: catalog.pods.length,
    read: { loading: catalog.reading, failed: catalog.failed },
    unread: lists,
    onPodCount,
  });
  useEffect(() => {
    if (createRequest !== undefined && createRequest > 0) setEditing("new");
  }, [createRequest]);
  return {
    catalog,
    connections,
    lists,
    retry: (): void => {
      setRetrying(true);
      catalog.reload();
      connections.reload();
    },
    editing,
    setEditing,
  };
}

/**
 * In the overview an empty or loading GitHub group is not there. Once a failure was shown the group
 * stays, also when the next read finds no Pod: the focus that Retry held stays in the group.
 */
function hiddenInOverview({ catalog, lists, editing }: GitHubPodsPanelState): boolean {
  if (editing !== undefined || lists.failed || lists.spoke) return false;
  return catalog.pods.length === 0;
}

function PanelHeading({
  hub,
  id,
  showCreate,
  create,
  onCreate,
}: {
  readonly hub: boolean;
  readonly id: string;
  readonly showCreate: boolean;
  readonly create: RefObject<HTMLButtonElement | null>;
  readonly onCreate: () => void;
}): ReactNode {
  const t = useOptionalWidgetTranslate();
  if (hub)
    return (
      <PodGroupHeading id={id}>
        {/* i18n-exempt: GitHub is a product trademark. */ "GitHub"}
      </PodGroupHeading>
    );
  return (
    <header className={`lk-header ${styles.cmpEmbeddedToolbar}`}>
      <h2 className={`lk-title ${styles.cmpPodTitle}`} id={id}>
        {t("chat.connectors.github")}
      </h2>
      {showCreate ? <CreateButton button={create} onCreate={onCreate} /> : null}
    </header>
  );
}

function CreateButton({
  button,
  onCreate,
}: {
  readonly button: RefObject<HTMLButtonElement | null>;
  readonly onCreate: () => void;
}): ReactNode {
  const t = useOptionalWidgetTranslate();
  return (
    <Button
      ref={button}
      type="button"
      variant="primary"
      className={styles.cmpCreatePodButton}
      onClick={onCreate}
    >
      {t("githubPods.create")}
    </Button>
  );
}

const ACTIONS_BUTTON = 'button[aria-haspopup="menu"]';

// The actions buttons of the cards, the one at `position` first and then the nearest ones. A
// card whose panel is open shows no such button.
function actionsNearest(list: HTMLUListElement | null, position: number): HTMLElement[] {
  const buttons = Array.from(list?.children ?? [], (card, index) => ({
    button: card.querySelector<HTMLElement>(ACTIONS_BUTTON),
    distance: Math.abs(index - position),
  }));
  buttons.sort((left, right) => left.distance - right.distance);
  return buttons.flatMap(({ button }) => (button === null ? [] : [button]));
}

// The first of these that really takes the focus keeps it. A button that is disabled while its
// card works exists and takes none, so the next one is tried.
function focusFirst(candidates: readonly (HTMLElement | null)[]): void {
  for (const candidate of candidates) {
    candidate?.focus();
    if (candidate !== null && document.activeElement === candidate) return;
  }
}

// A removed card takes the keyboard focus it held with it. The list hands that focus to the card
// that took its place, to the last card when it was the last, and to Create when no card is left.
// A focus the person moved out of the list before the card went is left where it is.
function useFocusAfterRemoval(
  list: RefObject<HTMLUListElement | null>,
  pods: readonly GitHubPodView[],
  fallback: RefObject<HTMLButtonElement | null>,
): void {
  const shown = useRef(pods);
  const held = useRef<string | undefined>(undefined);
  useEffect(() => {
    const track = (event: FocusEvent): void => {
      const item = event.target instanceof Element ? event.target.closest("li") : null;
      const index = item === null ? -1 : Array.from(list.current?.children ?? []).indexOf(item);
      held.current = shown.current[index]?.id;
    };
    document.addEventListener("focusin", track);
    return (): void => {
      document.removeEventListener("focusin", track);
    };
  }, [list]);
  useEffect(() => {
    const before = shown.current;
    shown.current = pods;
    const id = held.current;
    if (id === undefined || pods.some((pod) => pod.id === id)) return;
    held.current = undefined;
    const active = document.activeElement;
    if (active !== null && active !== document.body) return;
    const position = Math.min(
      before.findIndex((pod) => pod.id === id),
      pods.length - 1,
    );
    focusFirst([...actionsNearest(list.current, position), fallback.current]);
  }, [pods, list, fallback]);
}

function GitHubPodList({
  catalog,
  connections,
  onEdit,
  fallback,
}: {
  readonly catalog: ReturnType<typeof useGitHubPodsCatalog>;
  readonly connections: ReturnType<typeof useGitHubConnections>;
  readonly onEdit: (pod: GitHubPodView) => void;
  readonly fallback: RefObject<HTMLButtonElement | null>;
}): ReactNode {
  const list = useRef<HTMLUListElement | null>(null);
  useFocusAfterRemoval(list, catalog.pods, fallback);
  return (
    <ul ref={list} className={`acx-list ${styles.cmpPodList}`}>
      {catalog.pods.map((pod) => (
        <GitHubPodCard
          key={pod.id}
          pod={pod}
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
  silentWhenEmpty,
  lists,
  focusPanel,
  onRetry,
}: {
  readonly lists: UnreadListState;
  readonly focusPanel: () => void;
  readonly catalog: ReturnType<typeof useGitHubPodsCatalog>;
  readonly silentWhenEmpty: boolean;
  readonly onRetry: () => void;
}): ReactNode {
  const t = useOptionalWidgetTranslate();
  if (lists.failed || lists.reading)
    return (
      <UnreadList
        failure={t(catalog.failed ? "githubPods.loadFailed" : "githubPods.connectionsFailed")}
        reading={lists.reading}
        focusPanel={focusPanel}
        onRetry={onRetry}
      />
    );
  if (catalog.pods.length > 0) return null;
  // The first read has yet to answer.
  // Once a failure was answered with "no Pod", that line stays while the list is read again.
  if (catalog.failed || (catalog.loading && !lists.spoke))
    return <output>{t("githubPods.loading")}</output>;
  if (!silentWhenEmpty)
    return <p className={`acx-empty ${styles.cmpPodEmpty}`}>{t("githubPods.empty")}</p>;
  return null;
}
