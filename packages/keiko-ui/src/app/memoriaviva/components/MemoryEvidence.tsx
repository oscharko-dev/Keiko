"use client";

import { useId, useState, type ReactNode } from "react";
import { useOptionalWidgetTranslate } from "@/lib/optional-widget-i18n";
import { reportMemoryWindowAction } from "@/lib/memory-window-diagnostics";
import { helpTarget } from "../../components/desktop/help/helpTarget";

interface MemoryEvidenceProps {
  readonly evidence: string | undefined;
  // In a list of several entries the button names the entry it belongs to.
  readonly preview?: string | undefined;
}

export function MemoryEvidence({ evidence, preview }: MemoryEvidenceProps): ReactNode {
  const t = useOptionalWidgetTranslate();
  const [open, setOpen] = useState(false);
  const id = useId();
  if (evidence === undefined) return null;
  return (
    <div>
      <button
        type="button"
        className="lk-btn lk-btn-ghost"
        aria-expanded={open}
        aria-controls={id}
        {...helpTarget("memoria.evidence.show")}
        {...(preview === undefined
          ? {}
          : {
              "aria-label": t(open ? "memoria.evidence.hideEntry" : "memoria.evidence.showEntry", {
                preview,
              }),
            })}
        onClick={() => {
          if (!open) reportMemoryWindowAction("evidence shown");
          setOpen(!open);
        }}
      >
        {t(open ? "memoria.evidence.hide" : "memoria.evidence.show")}
      </button>
      <blockquote id={id} className="mc-evidence" hidden={!open}>
        {evidence}
      </blockquote>
    </div>
  );
}
