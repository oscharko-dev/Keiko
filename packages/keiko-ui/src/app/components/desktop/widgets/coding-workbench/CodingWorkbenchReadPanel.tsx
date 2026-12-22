"use client";

import type { ComponentProps, ReactNode } from "react";
import { ViewerDialog, VIEWER_SCROLL_REGION } from "../../modals/ViewerDialog";
import styles from "./CodingWorkbenchWindow.module.css";

export function CodingWorkbenchReadPanel({
  children,
  log = false,
  ...props
}: ComponentProps<typeof ViewerDialog> & { readonly log?: boolean }): ReactNode {
  return (
    <ViewerDialog compact={!log} {...props}>
      <div
        {...VIEWER_SCROLL_REGION}
        className={log ? styles.cmpDiffViewerBody : styles.cmpReadPanelBody}
        role={log ? "log" : "region"}
        aria-label={props.title}
        // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- The viewer focuses its scrollport for navigation keys.
        tabIndex={0}
      >
        {children}
      </div>
    </ViewerDialog>
  );
}
