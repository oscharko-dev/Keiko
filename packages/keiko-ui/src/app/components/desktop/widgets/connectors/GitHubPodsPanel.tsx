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
import { GitHubMark } from "@/app/local-knowledge/pod-icon";
import styles from "./connectors.module.css";

/** The pod being edited, a new one, or none. */
type GitHubPodEditing = GitHubPodView | "new" | undefined;

/**
 * The GitHub Pods section. In the Knowledge Pods overview (`createRequest` set) it is the GitHub
 * group: it shows only while it has a pod, the overview's one Create pod menu opens its editor, and
 * it has no create button of its own.
 */

export function GitHubPodsPanel({
  createRequest,
  onPodCount,
}: {
  readonly createRequest?: number;
  /** Told how many GitHub pods the overview group shows, so the overview knows it is not empty. */
  readonly onPodCount?: (count: number) => void;
} = {}): ReactNode {
  const { catalog, connections, editing, setEditing } = useGitHubPodsPanel(
    createRequest,
    onPodCount,
  );
  const id = useId();
  const create = useRef<HTMLButtonElement | null>(null);
  const hub = createRequest !== undefined;
  if (hub && hiddenInOverview(catalog, connections, editing)) return null;
  return (
    <section className={`${styles.scope} ${styles.cmpEmbedded} acx-panel`} aria-labelledby={id}>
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
        pods={catalog.pods}
        onClose={() => setEditing(undefined)}
      />
      <GitHubPodsFeedback
        catalog={catalog}
        adding={editing === "new" || hub}
        connectionsFailed={connections.failed}
        onRetry={() => retryBoth(catalog, connections)}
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
  pods,
  onClose,
}: {
  readonly editing: GitHubPodEditing;
  readonly connections: ReturnType<typeof useGitHubConnections>;
  readonly pods: readonly GitHubPodView[];
  readonly onClose: () => void;
}): ReactNode {
  const t = useOptionalWidgetTranslate();
  if (editing === undefined) return null;
  if (editing !== "new") {
    return (
      <GitHubPodEditor
        key={editing.id}
        pod={editing}
        connections={connections}
        pods={pods}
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
        onClose={onClose}
      />
    </ConnectDialog>
  );
}

function retryBoth(
  catalog: ReturnType<typeof useGitHubPodsCatalog>,
  connections: ReturnType<typeof useGitHubConnections>,
): void {
  catalog.reload();
  connections.reload();
}

interface GitHubPodsPanelState {
  readonly catalog: ReturnType<typeof useGitHubPodsCatalog>;
  readonly connections: ReturnType<typeof useGitHubConnections>;
  readonly editing: GitHubPodEditing;
  readonly setEditing: (editing: GitHubPodEditing) => void;
}

/** The pods, the connections and the open editor; the overview's Create request opens a new one. */
function useGitHubPodsPanel(
  createRequest: number | undefined,
  onPodCount: ((count: number) => void) | undefined,
): GitHubPodsPanelState {
  const catalog = useGitHubPodsCatalog(true);
  useEffect(() => {
    onPodCount?.(catalog.pods.length);
  }, [catalog.pods.length, onPodCount]);
  const connections = useGitHubConnections();
  const [editing, setEditing] = useState<GitHubPodEditing>();
  useEffect(() => {
    if (createRequest !== undefined && createRequest > 0) setEditing("new");
  }, [createRequest]);
  return { catalog, connections, editing, setEditing };
}

/** In the overview an empty or loading GitHub group is not there; a failure still speaks. */
function hiddenInOverview(
  catalog: ReturnType<typeof useGitHubPodsCatalog>,
  connections: ReturnType<typeof useGitHubConnections>,
  editing: GitHubPodEditing,
): boolean {
  if (editing !== undefined || catalog.failed || connections.failed) return false;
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
        <Button type="button" variant="ghost" onClick={onRetry}>
          {t("githubPods.retry")}
        </Button>
      </div>
    );
  if (catalog.pods.length === 0 && !adding)
    return <p className={`acx-empty ${styles.cmpPodEmpty}`}>{t("githubPods.empty")}</p>;
  return null;
}
