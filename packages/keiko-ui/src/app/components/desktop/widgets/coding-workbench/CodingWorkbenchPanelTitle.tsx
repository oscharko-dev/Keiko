import type { ComponentPropsWithoutRef, ReactNode, RefObject } from "react";
import { useWorkbenchDomId } from "@/lib/workbench-slot";
import styles from "./CodingWorkbenchWindow.module.css";

export function PanelTitle({
  eyebrow,
  id,
  children,
  headingRef,
  focusable = false,
}: {
  readonly eyebrow: string;
  readonly id: string;
  readonly children: ReactNode;
  readonly headingRef?: RefObject<HTMLHeadingElement | null>;
  readonly focusable?: boolean;
}): ReactNode {
  // Several Workbenches are open at once: the heading id is this Workbench's own (#4681).
  const scopedId = useWorkbenchDomId()(id);
  return (
    <div>
      <p className={styles.label}>{eyebrow}</p>
      <h3
        id={scopedId}
        className={styles.cardTitle}
        ref={headingRef}
        tabIndex={focusable ? -1 : undefined}
      >
        {children}
      </h3>
    </div>
  );
}

/** A Workbench card labelled by one of its own headings, named by its plain id (#4681). */
export function WorkbenchSection({
  labelledBy,
  children,
  ...rest
}: ComponentPropsWithoutRef<"section"> & { readonly labelledBy: string }): ReactNode {
  const labelId = useWorkbenchDomId()(labelledBy);
  return (
    <section {...rest} aria-labelledby={labelId}>
      {children}
    </section>
  );
}
