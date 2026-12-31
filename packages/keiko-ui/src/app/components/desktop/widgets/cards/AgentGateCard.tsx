"use client";

import { useOptionalWidgetTranslate } from "@/lib/optional-widget-i18n";

import type { KeyboardEvent, ReactNode } from "react";
import { useEffect, useId, useRef } from "react";
import { Icons } from "../../Icons";

const CheckIcon = Icons.check;
const CloseIcon = Icons.close;

// PascalCase aliases so the JSX tag itself signals "component", not member access (S6770).
const BellIcon = Icons.bell;

type GateKind = "write" | "command" | "git" | "mail" | "network";
type Risk = "low" | "high";

interface GateInfo {
  readonly title: string;
  readonly detail: string;
  readonly kind: GateKind;
  readonly risk?: Risk;
}

interface AgentGateCardProps {
  readonly gate: GateInfo;
  readonly escalated: boolean;
  readonly onApprove: () => void;
  readonly onReject: () => void;
}

export function AgentGateCard({
  gate,
  escalated,
  onApprove,
  onReject,
}: AgentGateCardProps): ReactNode {
  const tUi = useOptionalWidgetTranslate();
  const titleId = useId();
  const detailId = useId();
  const rejectRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    rejectRef.current?.focus();
  }, []);

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.key === "Escape") {
      event.stopPropagation();
      onReject();
    }
  };

  return (
    // eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions -- Escape-to-reject on the alertdialog container mirrors the Reject button for keyboard users
    <div
      className="arun-gate ai-permit"
      data-esc={escalated}
      role="alertdialog"
      aria-labelledby={titleId}
      aria-describedby={detailId}
      onKeyDown={handleKeyDown}
    >
      <div className="arun-gate-h ai-permit-h">
        <span className="ic">
          <BellIcon size={13} />
        </span>
        <div>
          <div className="tt">{escalated ? "Keiko escalated to you" : "Approval required"}</div>
          <div className="ts">{tUi("agentGate.ui.grantAppliesOnlyToThis")}</div>
        </div>
      </div>
      <div className="arun-gate-t" id={titleId}>
        {gate.title}
      </div>
      <div className="arun-gate-d mono" id={detailId}>
        {gate.detail}
      </div>
      <div className="ai-permit-scope" aria-label={tUi("agentGate.ui.permissionScope")}>
        <div className="row">
          <span className="gr" aria-hidden="true">
            <CheckIcon size={14} />
          </span>
          {tUi("agentGate.ui.allowAfterReview", { kind: gate.kind })}
        </div>
        <div className="row">
          <span aria-hidden="true">
            <CloseIcon size={14} />
          </span>
          {tUi("agentGate.ui.noExtraAuthority")}
        </div>
      </div>
      <div className="arun-gate-btns ai-permit-act">
        <button type="button" className="arun-btn ghost" onClick={onReject} ref={rejectRef}>
          {tUi("agentGate.ui.reject")}
        </button>
        <button type="button" className="arun-btn primary" onClick={onApprove}>
          {tUi("agentGate.ui.approve")}
        </button>
      </div>
    </div>
  );
}
