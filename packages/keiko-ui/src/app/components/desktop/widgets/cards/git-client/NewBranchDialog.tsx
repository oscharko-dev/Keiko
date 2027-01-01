"use client";

import { isSafeGitRefName } from "@oscharko-dev/keiko-contracts/runtime/git-repository";
import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { createPortal } from "react-dom";
import { useOptionalWidgetTranslate } from "@/lib/optional-widget-i18n";
import type { GitBranchListEntry } from "@/lib/api";
import KeikoSelect from "../../../KeikoSelect";
import { Icons } from "../../../Icons";
import { useDialogTabTrap } from "../../../hooks/useDialogTabTrap";
import { useModalInteractionLock } from "../../../hooks/useModalInteractionLock";
import type { GitMutationOutcome } from "./git-client-seam";
import { MutationOutcome } from "./git-client-ui";
import { Button } from "../../shared/Button";
import { INPUT_STYLE, SUBTLE_TEXT_STYLE } from "./git-client-styles";

// PascalCase aliases so the JSX tag itself signals "component", not member access (S6770).
const BranchIcon = Icons.branch;

/** Git forbids a branch named HEAD, so this value can only mean a detached HEAD's own commit. */
export const DETACHED_HEAD_START = "HEAD";

interface NewBranchDialogProps {
  readonly branches: readonly GitBranchListEntry[];
  readonly currentBranch: string;
  /** The complete commit id of a detached HEAD: the branch can start right there and keep its work. */
  readonly detachedCommit?: string | undefined;
  /** Why no branch can be created right now (an unfinished Git operation); Create stays off. */
  readonly blockedReason?: string | undefined;
  readonly busy: boolean;
  // The create-then-switch chain runs through the same mutation flow as a direct branch switch
  // (GitClientWindow#createBranch): a rejected create OR a rejected switch of the newly created
  // branch must be classified and shown here, not just a transport-level error.
  readonly outcome: GitMutationOutcome | null;
  readonly error: string | null;
  readonly onCreate: (input: {
    readonly branchName: string;
    readonly baseBranchName: string;
  }) => void;
  readonly onClose: () => void;
}

function detachedStartOptions(
  detachedCommit: string | undefined,
  t: ReturnType<typeof useOptionalWidgetTranslate>,
): readonly { readonly value: string; readonly label: string; readonly badge: string }[] {
  if (detachedCommit === undefined) return [];
  return [
    {
      value: DETACHED_HEAD_START,
      label: t("gitClientWindow.ui.currentCommit", { commit: detachedCommit.slice(0, 7) }),
      badge: t("gitClientWindow.ui.current"),
    },
  ];
}

function needsBranchNameHint(trimmed: string): boolean {
  return (
    trimmed.length > 0 &&
    (!isSafeGitRefName(trimmed) || trimmed.startsWith("-") || trimmed === DETACHED_HEAD_START)
  );
}

function BranchHint({
  name,
  outcome,
  error,
}: {
  readonly name: string;
  readonly outcome: GitMutationOutcome | null;
  readonly error: string | null;
}): ReactNode {
  const t = useOptionalWidgetTranslate();
  return needsBranchNameHint(name) && outcome === null && error === null ? (
    <p style={SUBTLE_TEXT_STYLE}>{t("gitClientWindow.ui.checkBranchName")}</p>
  ) : null;
}

export function NewBranchDialog({
  branches,
  currentBranch,
  detachedCommit,
  blockedReason,
  busy,
  outcome,
  error,
  onCreate,
  onClose,
}: NewBranchDialogProps): ReactNode {
  const t = useOptionalWidgetTranslate();
  const initialBase =
    detachedCommit === undefined
      ? (branches.find((branch) => branch.name === currentBranch)?.name ?? branches[0]?.name ?? "")
      : DETACHED_HEAD_START;
  const [branchName, setBranchName] = useState("");
  const [selectedBase, setSelectedBase] = useState(initialBase);
  // The dialog can outlive the state it opened on: a detached HEAD that attached again no longer
  // offers its own commit. A start that is no longer offered falls back to the current one.
  const offered = [
    ...(detachedCommit === undefined ? [] : [DETACHED_HEAD_START]),
    ...branches.map((branch) => branch.name),
  ];
  const baseBranchName = offered.includes(selectedBase) ? selectedBase : initialBase;
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  useDialogTabTrap(dialogRef);
  useModalInteractionLock({ initialFocusRef: inputRef });

  // Disabling a focused submit button moves focus to the document body in
  // Chromium. Restore the dialog's keyboard target when a retry becomes possible.
  useEffect(() => {
    if (!busy && (error !== null || outcome !== null)) inputRef.current?.focus();
  }, [busy, error, outcome]);

  const trimmed = branchName.trim();
  const invalidName = needsBranchNameHint(trimmed);
  const canSubmit =
    trimmed.length > 0 && baseBranchName.length > 0 && !busy && blockedReason === undefined;

  const dialog = (
    // eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions -- the native dialog owns Escape handling while the shared hook owns Tab containment.
    <dialog
      open
      ref={dialogRef}
      aria-modal="true"
      aria-label={t("gitClientWindow.ui.newBranch")}
      tabIndex={-1}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          onClose();
          event.preventDefault();
        }
      }}
      style={{
        position: "fixed",
        inset: 0,
        width: "auto",
        maxWidth: "none",
        height: "auto",
        maxHeight: "none",
        margin: 0,
        padding: 0,
        border: 0,
        zIndex: 100,
        display: "grid",
        placeItems: "center",
        background: "color-mix(in oklch, var(--surface-primary) 45%, transparent)",
      }}
    >
      <form
        style={{
          display: "flex",
          flexDirection: "column",
          gap: "var(--space-4)",
          width: "min(420px, calc(100vw - 48px))",
          padding: "var(--space-5)",
          border: "1px solid var(--border-subtle)",
          borderRadius: "var(--radius-lg)",
          background: "var(--surface-primary)",
          boxShadow: "var(--shadow-pop)",
        }}
        onSubmit={(event) => {
          event.preventDefault();
          if (canSubmit) onCreate({ branchName: trimmed, baseBranchName });
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: "var(--space-3)" }}>
          <BranchIcon size={16} />
          <h2 style={{ margin: 0, font: "var(--weight-semibold) var(--text-body) var(--font-ui)" }}>
            {t("gitClientWindow.ui.newBranch")}
          </h2>
        </div>
        <label style={{ display: "flex", flexDirection: "column", gap: "var(--space-2)" }}>
          <span
            style={{
              font: "var(--weight-semibold) var(--text-caption) var(--font-ui)",
              color: "var(--text-faint)",
              textTransform: "uppercase",
            }}
          >
            {t("gitClientWindow.ui.branchName")}
          </span>
          <input
            ref={inputRef}
            value={branchName}
            style={INPUT_STYLE}
            aria-invalid={invalidName}
            aria-label={t("gitClientWindow.ui.branchName")}
            onChange={(event) => setBranchName(event.currentTarget.value)}
          />
        </label>
        <div style={{ display: "flex", flexDirection: "column", gap: "var(--space-2)" }}>
          <span
            style={{
              font: "var(--weight-semibold) var(--text-caption) var(--font-ui)",
              color: "var(--text-faint)",
              textTransform: "uppercase",
            }}
          >
            {t("gitClientWindow.ui.baseBranch")}
          </span>
          <KeikoSelect
            value={baseBranchName}
            ariaLabel={t("gitClientWindow.ui.baseBranch")}
            menuTitle={t("gitClientWindow.ui.baseBranch")}
            leadingVisual={<BranchIcon size={12} />}
            mono
            sections={[
              {
                options: [
                  ...detachedStartOptions(detachedCommit, t),
                  ...branches.map((branch) => ({
                    value: branch.name,
                    label: branch.name,
                    ...(branch.name === currentBranch
                      ? { badge: t("gitClientWindow.ui.current") }
                      : {}),
                  })),
                ],
              },
            ]}
            onValueChange={setSelectedBase}
          />
        </div>
        <p style={SUBTLE_TEXT_STYLE}>
          {t(
            baseBranchName === DETACHED_HEAD_START
              ? "gitClientWindow.ui.branchHintCommit"
              : "gitClientWindow.ui.branchHint",
          )}
        </p>
        <BranchHint name={trimmed} outcome={outcome} error={error} />
        {blockedReason === undefined ? null : <p role="alert">{blockedReason}</p>}
        {error !== null || (outcome !== null && outcome.status !== "succeeded") ? (
          <MutationOutcome outcome={outcome} error={error} testid="git-branch-outcome" />
        ) : null}
        <div
          style={{
            display: "flex",
            flexWrap: "wrap",
            justifyContent: "flex-end",
            gap: "var(--space-3)",
          }}
        >
          <Button onClick={onClose}>{t("common.cancel")}</Button>
          <Button type="submit" disabled={!canSubmit} variant="primary">
            {t("gitClientWindow.ui.createBranch")}
          </Button>
        </div>
      </form>
    </dialog>
  );

  return typeof document === "undefined" ? dialog : createPortal(dialog, document.body);
}
