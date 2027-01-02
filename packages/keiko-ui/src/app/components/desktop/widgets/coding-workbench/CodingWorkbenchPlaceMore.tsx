"use client";

import { useId, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Icons } from "../../Icons";
import { useContextDisclosure } from "../../useContextDisclosure";
import { windowBounds, type OverlayBounds } from "../../viewport-overlay";
import { useCodingWorkbenchTranslate } from "./coding-workbench-i18n";
import styles from "./CodingWorkbenchWindow.module.css";

const MoreIcon = Icons.dots;

/** The panel stays within the strip, which is never wider than the composer under it. */
function stripBounds(element: Element): OverlayBounds | undefined {
  const strip = element.closest("[data-place-open]")?.getBoundingClientRect();
  return strip === undefined || strip.width === 0
    ? windowBounds(element)
    : { left: strip.left, right: strip.right };
}

/**
 * The "…" at the end of the strip above the composer (components.html#composer-place): where the
 * branch goes once the strip is too narrow for it. `chosen` names a branch that differs from the checkout, which
 * the button's name and tooltip then say. `onOpenGit` is the way to the Git window while a task fixes the
 * place and the choices only show.
 */
export function PlaceMore({
  chosen,
  onOpenGit,
  children,
}: {
  readonly chosen: string | undefined;
  readonly onOpenGit: (() => void) | undefined;
  readonly children: ReactNode;
}): ReactNode {
  const t = useCodingWorkbenchTranslate();
  const id = useId();
  const disclosure = useContextDisclosure(undefined, false, stripBounds);
  const title = t("codingWorkbench.composer.place.more");
  const label =
    chosen === undefined
      ? title
      : t("codingWorkbench.composer.place.moreBranch", { branch: chosen });
  return (
    <>
      <button
        type="button"
        ref={disclosure.trigger}
        className={`${styles.cmpPlaceMore} ui-tip`}
        aria-label={label}
        aria-controls={disclosure.open ? id : undefined}
        aria-expanded={disclosure.open}
        data-tip={disclosure.open ? undefined : label}
        onClick={disclosure.toggle}
      >
        <MoreIcon size={16} />
      </button>
      {disclosure.open ? <PlacePanel {...{ id, title, disclosure, onOpenGit, children }} /> : null}
    </>
  );
}

function PlacePanel({
  id,
  title,
  disclosure,
  onOpenGit,
  children,
}: {
  readonly id: string;
  readonly title: string;
  readonly disclosure: ReturnType<typeof useContextDisclosure>;
  readonly onOpenGit: (() => void) | undefined;
  readonly children: ReactNode;
}): ReactNode {
  const t = useCodingWorkbenchTranslate();
  return createPortal(
    <section
      ref={disclosure.panel}
      id={id}
      className={styles.cmpPlacePanel}
      style={disclosure.position}
      aria-label={title}
    >
      {children}
      {onOpenGit === undefined ? null : (
        <button type="button" className={styles.cmpRepositorySelectorGit} onClick={onOpenGit}>
          {t("codingWorkbench.repository.manage")}
        </button>
      )}
    </section>,
    document.body,
  );
}
