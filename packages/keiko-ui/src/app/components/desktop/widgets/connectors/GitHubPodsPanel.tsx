"use client";
import { useEffect, useId, useRef, useState, type ReactNode, type RefObject } from "react";
import type { GitHubPodView } from "@oscharko-dev/keiko-contracts/runtime/github-connectors";
import { useOptionalWidgetTranslate } from "@/lib/optional-widget-i18n";
import { useGitHubConnections } from "../../useGitHubConnections";
import { useGitHubPodsCatalog } from "../../useGitHubPodChoices";
import { GitHubPodCard } from "./GitHubPodCard";
import type { GitHubTokenAttempts } from "./useGitHubPodCard";
import { GitHubPodEditor } from "./GitHubPodEditor";
import styles from "./connectors.module.css";

export function GitHubPodsPanel(): ReactNode {
  const t = useOptionalWidgetTranslate();
  const catalog = useGitHubPodsCatalog(true);
  const connections = useGitHubConnections();
  const id = useId();
  const [editing, setEditing] = useState<GitHubPodView | "new">();
  const create = useRef<HTMLButtonElement | null>(null);
  return (
    <section className={`${styles.scope} ${styles.cmpEmbedded} acx-panel`} aria-labelledby={id}>
      <header className={`lk-header ${styles.cmpEmbeddedToolbar}`}>
        <h2 className={`lk-title ${styles.cmpPodTitle}`} id={id}>
          {t("chat.connectors.github")}
        </h2>
        {editing === undefined ? (
          <CreateButton button={create} onCreate={() => setEditing("new")} />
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
      <GitHubPodList
        catalog={catalog}
        connections={connections}
        onEdit={setEditing}
        fallback={create}
      />
    </section>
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
    <button
      ref={button}
      type="button"
      className={`lk-btn lk-btn-primary lk-btn-lg ${styles.cmpCreatePodButton}`}
      onClick={onCreate}
    >
      {t("githubPods.create")}
    </button>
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
  // One store of replacement attempts for the list, so every card of a group can go on with one.
  const [attempts] = useState<GitHubTokenAttempts>(() => new Map());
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
          attempts={attempts}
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
