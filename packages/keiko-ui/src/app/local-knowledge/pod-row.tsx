"use client";

// The one row shape of the Knowledge Pods overview (design-system/knowledge-pods.html#overview):
// identity (mark, name, one meta line), the state as glyph and word, ONE next step, a visible
// delete, and a menu for everything else. Kinds differ only by mark, meta and their actions.

import { Button } from "@/app/components/desktop/widgets/shared/Button";
import { markKnowledgeCatalogStale } from "@/app/components/desktop/knowledge-catalog";
import type { ReactNode } from "react";
import { Icons } from "@/app/components/desktop/Icons";
import {
  ActionsMenu,
  type ActionsMenuItem,
} from "@/app/components/desktop/widgets/shared/ActionsMenu";
import { newClientCorrelationId } from "@/lib/bff-correlation";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import {
  dispatchConnectorDrop,
  getWorkspaceCenter,
  type LocalKnowledgeConnectorDragPayload,
} from "./connector-drag";
import { dispatchUseInChat } from "./use-in-chat-request";
import { PodGlyphs } from "./pod-glyphs";
import type { PodRowGlyph, PodRowTone } from "./pod-row-state";
import styles from "./pod-row.module.css";

// PascalCase names for the shared glyphs used as JSX components here.
const { trash: TrashIcon } = Icons;

const GLYPHS: Readonly<Record<PodRowGlyph, (props: { size: number }) => ReactNode>> = {
  success: Icons.success,
  clock: Icons.clock,
  alert: PodGlyphs.alert,
  error: Icons.error,
  folder: Icons.folder,
  key: PodGlyphs.key,
  pause: Icons.pause,
};

/** The state in words, with its glyph; never colour alone. */
export function PodStateLabel({
  tone,
  glyph,
  label,
  testId = "pod-row-state",
}: {
  readonly tone: PodRowTone;
  readonly glyph: PodRowGlyph;
  readonly label: string;
  readonly testId?: string;
}): ReactNode {
  const Glyph = GLYPHS[glyph];
  return (
    <span className={styles.cmpState} data-tone={tone} data-testid={testId}>
      <Glyph size={15} />
      <span>{label}</span>
    </span>
  );
}

export interface PodNextAction {
  readonly label: string;
  /** The accessible name; it carries the pod's name, the visible label does not. */
  readonly ariaLabel: string;
  /** This step's own request is under way: the button is inert, stays and keeps the focus. */
  readonly working?: boolean;
  /** The step cannot be taken now, for example while another action of the row runs. */
  readonly disabled?: boolean;
  readonly onClick: () => void;
}

function PodNextButton({ action }: { readonly action: PodNextAction }): ReactNode {
  return (
    <Button
      type="button"
      size="sm"
      className={styles.cmpNext}
      aria-label={action.ariaLabel}
      disabled={action.disabled}
      working={action.working ?? false}
      onClick={action.onClick}
    >
      {action.label}
    </Button>
  );
}

export function PodTrashButton({
  label,
  title,
  disabled,
  onClick,
}: {
  /** "Delete <name>": the accessible name includes the pod's name. */
  readonly label: string;
  readonly title: string;
  readonly disabled: boolean;
  readonly onClick: () => void;
}): ReactNode {
  return (
    <Button
      type="button"
      variant="ghost"
      size="sm"
      iconOnly
      className={styles.cmpTrash}
      aria-label={label}
      title={title}
      disabled={disabled}
      onClick={onClick}
    >
      <TrashIcon size={15} />
    </Button>
  );
}

export interface PodRowProps {
  /** Mark, name and meta; a drag handle where the kind can be placed on the canvas. */
  readonly identity: ReactNode;
  readonly state: ReactNode;
  readonly next: PodNextAction | undefined;
  readonly trash: ReactNode;
  readonly menuLabel: string;
  readonly menuItems: readonly ActionsMenuItem[];
  readonly busy: boolean;
}

/** The actions column: next step, delete, more. Shared by the Jira and GitHub rows too. */
export function PodRowActions({
  next,
  trash,
  menuLabel,
  menuItems,
  busy,
}: Omit<PodRowProps, "identity" | "state">): ReactNode {
  return (
    <div className={styles.cmpPodActions}>
      {next === undefined ? null : <PodNextButton action={next} />}
      {trash}
      <ActionsMenu label={menuLabel} items={menuItems} disabled={busy} />
    </div>
  );
}

export function PodRow(props: PodRowProps): ReactNode {
  return (
    <div className={styles.cmpPodRow}>
      {props.identity}
      {props.state}
      <PodRowActions
        next={props.next}
        trash={props.trash}
        menuLabel={props.menuLabel}
        menuItems={props.menuItems}
        busy={props.busy}
      />
    </div>
  );
}

/** A group label above the rows of one kind; a group shows only when it has a pod. */
export function PodGroupHeading({
  id,
  children,
}: {
  readonly id?: string;
  readonly children: ReactNode;
}): ReactNode {
  return (
    <h2 id={id} className={styles.cmpGroup}>
      {children}
    </h2>
  );
}

export const podRowStyles = styles;

/** Place on canvas: the keyboard path of dragging the row's mark onto the workspace. */
export function placeOnCanvas(payload: LocalKnowledgeConnectorDragPayload): void {
  const center = getWorkspaceCenter();
  if (center !== null) dispatchConnectorDrop(payload, center);
}

/** The menu's Place on canvas item; none for a pod that cannot be placed. */
export function placeOnCanvasItems(
  payload: LocalKnowledgeConnectorDragPayload | undefined,
  label: string,
): ActionsMenuItem[] {
  if (payload === undefined) return [];
  return [
    {
      key: "place",
      label,
      onSelect: (): void => placeOnCanvas(payload),
    },
  ];
}

// "Use in chat" asks the workspace for a new chat with this pod as its source. The standalone page
// has no workspace to answer; that is recorded rather than lost silently.
export function openInChat(payload: LocalKnowledgeConnectorDragPayload): void {
  // The chat about to open must read the pod's state now, not a catalog answer from before a run.
  markKnowledgeCatalogStale();
  if (dispatchUseInChat(payload)) return;
  reportClientDiagnostic("Knowledge Pod use in chat had no workspace to open a chat in.", {
    correlationId: newClientCorrelationId(),
  });
}
