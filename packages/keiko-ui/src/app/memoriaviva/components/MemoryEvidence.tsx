"use client";

import { useId, useState, type ReactNode } from "react";
import { useOptionalWidgetTranslate } from "@/lib/optional-widget-i18n";
import { reportMemoryWindowAction } from "@/lib/memory-window-diagnostics";

export function MemoryEvidence({ evidence }: { readonly evidence: string | undefined }): ReactNode {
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
