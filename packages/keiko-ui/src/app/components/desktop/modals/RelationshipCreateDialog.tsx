// Issue #540 (Epic #532) — Validation-preview creation dialog.
//
// Validation-preview dialog for creating a new relationship. Uses the pure
// `validateRelationship` from @oscharko-dev/keiko-contracts for instant client-side
// hints. On submit POSTs /api/relationships via the BFF client.
//
// Server is authoritative — denial code + message are surfaced verbatim from the server
// (error-and-denial-ux.md "Per-denial-code UI treatment"). The UI never invents copy.
//
// Idempotency-Key: crypto.randomUUID() per call (api-contract.md §5).
// No new third-party dependency.
//
// WCAG: role="dialog" aria-modal aria-labelledby; focus trap; aria-live denial banner.

"use client";

import { useOptionalWidgetTranslate } from "@/lib/optional-widget-i18n";
import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { ReactNode, KeyboardEvent } from "react";
import type { RelationshipObjectKind, RelationshipType } from "@oscharko-dev/keiko-contracts";
import {
  RELATIONSHIP_SCHEMA_VERSION,
  RELATIONSHIP_TYPES,
  RELATIONSHIP_SUPPORTED_OBJECT_KINDS,
  RELATIONSHIP_TYPE_DEFINITIONS,
} from "@oscharko-dev/keiko-contracts/runtime/relationships";
import { validateRelationship } from "@oscharko-dev/keiko-contracts/runtime/relationships-validation";
import {
  createRelationship,
  validateRelationshipProposal,
  RelationshipApiError,
  BACKEND_UNREACHABLE_MESSAGE,
} from "../../../relationships/api";
import type { ApiRelationship } from "../../../relationships/api";
import { Icons } from "../Icons";
import KeikoSelect from "../KeikoSelect";
import { useDialogTabTrap } from "../hooks/useDialogTabTrap";
import { useModalInteractionLock } from "../hooks/useModalInteractionLock";
import { NATIVE_DIALOG_STYLE } from "../native-element-styles";

// PascalCase aliases so the JSX tag itself signals "component", not member access (S6770).
const CloseIcon = Icons.close;

// ─── Per-denial-code UI messages (verbatim from denial-reasons.md) ─────────────
// These are displayed only when the server returns a denial — never invented by the UI.
// Stored here for display completeness; server message is always canonical.

// ─── Form state ────────────────────────────────────────────────────────────────

interface FormState {
  type: RelationshipType;
  sourceKind: RelationshipObjectKind;
  sourceId: string;
  targetKind: RelationshipObjectKind;
  targetId: string;
  summary: string;
}

function initialForm(): FormState {
  return {
    type: "reads-context",
    sourceKind: "workflow-run",
    sourceId: "",
    targetKind: "memory",
    targetId: "",
    summary: "",
  };
}

const SECURITY_DENIAL_CODES = new Set([
  "denied/path-not-contained",
  "denied/cross-workspace",
  "denied/payload-content-not-permitted",
]);

function isSecurityDenial(denial: { codes: readonly string[] } | null): boolean {
  return denial?.codes.some((code) => SECURITY_DENIAL_CODES.has(code)) === true;
}

// ─── Props ─────────────────────────────────────────────────────────────────────

export interface RelationshipCreateDialogProps {
  /** Called when dialog closes (with created relationship on success, null on cancel). */
  readonly onClose: (created: ApiRelationship | null) => void;
}

// ─── Component ─────────────────────────────────────────────────────────────────

export function RelationshipCreateDialog({ onClose }: RelationshipCreateDialogProps): ReactNode {
  const tUi = useOptionalWidgetTranslate();
  const [form, setForm] = useState<FormState>(initialForm);
  const [clientHints, setClientHints] = useState<readonly string[]>([]);
  const [serverDenial, setServerDenial] = useState<{
    source: "preview" | "submit";
    codes: readonly string[];
    messages: readonly string[];
  } | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [previewLoading, setPreviewLoading] = useState(false);

  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const titleId = "rel-create-dialog-title";
  const descId = "rel-create-dialog-desc";

  const handleEscape = useCallback(
    (e: globalThis.KeyboardEvent) => {
      if (e.key === "Escape") onClose(null);
    },
    [onClose],
  );

  useDialogTabTrap(dialogRef);
  useModalInteractionLock();

  // MD-01: bind Escape to the dialog element (not window) so a concurrent
  // overlay's Escape does not double-fire this handler. Tab containment is the
  // shared useDialogTabTrap contract, including recovery after focus drops to
  // document.body while a disabled form is submitting.
  // Pattern: GatewaySetupDialog lines 73-98.
  useEffect(() => {
    const dialog = dialogRef.current;
    if (dialog === null) return;
    dialog.addEventListener("keydown", handleEscape);
    return () => {
      dialog.removeEventListener("keydown", handleEscape);
    };
  }, [handleEscape]);

  // ─── Client-side instant validation preview ───────────────────────────────
  // Uses pure validateRelationship from @oscharko-dev/keiko-contracts (Issue #538).
  // This is advisory only — server is authoritative.

  useEffect(() => {
    if (form.sourceId.length === 0 || form.targetId.length === 0) {
      setClientHints([]);
      return;
    }
    const candidate = {
      id: "candidate",
      schemaVersion: RELATIONSHIP_SCHEMA_VERSION,
      workspaceId: "preview",
      source: { kind: form.sourceKind, id: form.sourceId, workspaceId: "preview" },
      target: { kind: form.targetKind, id: form.targetId, workspaceId: "preview" },
      type: form.type,
      lifecycleState: "active" as const,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      etag: 0,
    };
    const result = validateRelationship(candidate);
    if (!result.ok) {
      setClientHints(result.errors.map((e) => e.message));
    } else {
      setClientHints([]);
    }
  }, [form]);

  // ─── Debounced server-side preview (at most one call per 250 ms) ──────────
  const serverPreviewTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const latestPreviewRequestId = useRef(0);

  useEffect(() => {
    latestPreviewRequestId.current += 1;
    const previewRequestId = latestPreviewRequestId.current;

    if (serverPreviewTimer.current !== null) clearTimeout(serverPreviewTimer.current);

    if (form.sourceId.length === 0 || form.targetId.length === 0) {
      setPreviewLoading(false);
      return;
    }
    // Only run server preview when client hints are empty
    if (clientHints.length > 0) {
      setPreviewLoading(false);
      return;
    }

    serverPreviewTimer.current = setTimeout(async () => {
      setPreviewLoading(true);
      try {
        await validateRelationshipProposal({
          type: form.type,
          source: { kind: form.sourceKind, id: form.sourceId },
          target: { kind: form.targetKind, id: form.targetId },
          summary: form.summary.length > 0 ? form.summary : undefined,
        });
        if (previewRequestId !== latestPreviewRequestId.current) return;
        // A green preview clears any non-security denial (including stale submit
        // denials) so the dialog cannot dead-end. Security denials persist until
        // explicit dismissal (error-and-denial-ux.md §"Forbidden patterns").
        setServerDenial((current) => (isSecurityDenial(current) ? current : null));
      } catch (err) {
        if (previewRequestId !== latestPreviewRequestId.current) return;
        if (err instanceof RelationshipApiError && err.reasons.length > 0) {
          setServerDenial({
            source: "preview",
            codes: err.reasons.map((r) => r.code),
            messages: err.reasons.map((r) => r.message),
          });
        } else {
          setServerDenial(null);
        }
      } finally {
        if (previewRequestId === latestPreviewRequestId.current) {
          setPreviewLoading(false);
        }
      }
    }, 250);

    return () => {
      if (serverPreviewTimer.current !== null) clearTimeout(serverPreviewTimer.current);
    };
  }, [form, clientHints]);

  // Non-security submit denials are stale once the user edits the form — clear
  // them so the Create button cannot dead-end on an outdated rejection.
  // Security denials persist until explicit dismissal
  // (error-and-denial-ux.md §"Forbidden patterns").
  useEffect(() => {
    setServerDenial((current) =>
      current?.source === "submit" && !isSecurityDenial(current) ? null : current,
    );
  }, [form]);

  // ─── Derived state ────────────────────────────────────────────────────────

  const canSubmit =
    form.sourceId.trim().length > 0 &&
    form.targetId.trim().length > 0 &&
    clientHints.length === 0 &&
    serverDenial === null &&
    !submitting;

  // Dirty when the user has typed into any free-text field. A backdrop click
  // must not silently discard that work (mirrors the canSubmit non-empty
  // tracking; the kind/type selects have defaults and are not user data).
  const isDirty =
    form.sourceId.trim().length > 0 ||
    form.targetId.trim().length > 0 ||
    form.summary.trim().length > 0;

  // ─── Submit ───────────────────────────────────────────────────────────────

  const handleSubmit = useCallback(async () => {
    // Same gate as the Create button — keyboard submit (Ctrl/Cmd+Enter) must not
    // bypass client hints, open denials, or empty required fields.
    if (!canSubmit) return;
    setSubmitting(true);
    setServerDenial(null);
    try {
      const idempotencyKey = crypto.randomUUID();
      const { relationship } = await createRelationship(
        {
          type: form.type,
          source: { kind: form.sourceKind, id: form.sourceId },
          target: { kind: form.targetKind, id: form.targetId },
          summary: form.summary.length > 0 ? form.summary : undefined,
        },
        idempotencyKey,
      );
      onClose(relationship);
    } catch (err) {
      if (err instanceof RelationshipApiError) {
        if (err.reasons.length > 0) {
          setServerDenial({
            source: "submit",
            codes: err.reasons.map((r) => r.code),
            // Verbatim server messages per error-and-denial-ux.md
            messages: err.reasons.map((r) => r.message),
          });
        } else {
          setServerDenial({
            source: "submit",
            codes: [err.code],
            messages: [err.message],
          });
        }
      } else {
        setServerDenial({
          source: "submit",
          codes: ["relationship/network-error"],
          messages: [BACKEND_UNREACHABLE_MESSAGE],
        });
      }
    } finally {
      setSubmitting(false);
    }
  }, [canSubmit, form, onClose]);

  const onDialogKeyDown = useCallback(
    (e: KeyboardEvent<HTMLDialogElement>) => {
      if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
        void handleSubmit();
      }
    },
    [handleSubmit],
  );

  const def = RELATIONSHIP_TYPE_DEFINITIONS[form.type];

  // Security-class denials must not be auto-dismissed (error-and-denial-ux.md §"Forbidden patterns")
  const hasSecurityDenial = isSecurityDenial(serverDenial);

  // While blocked, the Create button stays focusable (aria-disabled) and points
  // at the visible blockers so screen-reader users can discover why.
  const submitBlockerIds = [
    clientHints.length > 0 ? "rel-create-client-hints" : null,
    serverDenial !== null ? "rel-create-server-denial" : null,
  ].filter((id): id is string => id !== null);

  const dialogTree = (
    <div
      className="cmdk-overlay"
      onPointerDown={() => {
        // Only dismiss on a backdrop click when there is nothing to lose. A
        // dirty form keeps the dialog open so typed data is not discarded by an
        // accidental outside click (GEN-UI-INTERACTION-005). Escape and the
        // explicit Cancel/Close controls still close unconditionally.
        if (!isDirty) onClose(null);
      }}
      data-testid="rel-create-overlay"
    >
      {/* eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions -- native dialog owns the modal semantics and receives the established focus trap. */}
      <dialog
        ref={dialogRef}
        open
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={descId}
        className="cmdk"
        style={{ ...NATIVE_DIALOG_STYLE, maxWidth: 480, width: "100%" }}
        onPointerDown={(e) => e.stopPropagation()}
        onKeyDown={onDialogKeyDown}
        data-testid="rel-create-dialog"
      >
        {/* Title */}
        <div className="cmdk-input" style={{ borderBottom: "1px solid var(--line)" }}>
          <span id={titleId} style={{ fontWeight: 600, fontSize: 14, color: "var(--fg)" }}>
            {tUi("relationshipDialog.ui.createRelationship")}
          </span>
          <span id={descId} className="visually-hidden">
            {tUi("relationshipDialog.ui.createANewRelationshipBetween")}
          </span>
          {/* Same close-control identity as Palette/NewWindowDialog: square
              .dlg-x with the Icons.close glyph, aria-label === title (audit C037). */}
          <button
            type="button"
            className="dlg-x"
            onClick={() => onClose(null)}
            aria-label={tUi("relationshipDialog.ui.close")}
            title={tUi("relationshipDialog.ui.close")}
            style={{ marginLeft: "auto" }}
          >
            <CloseIcon size={16} />
          </button>
        </div>

        <div style={{ padding: "12px 16px", display: "flex", flexDirection: "column", gap: 10 }}>
          {/* Relationship type */}
          <div>
            <label
              htmlFor="rel-type"
              style={{ fontSize: 12, color: "var(--fg-muted)", display: "block", marginBottom: 3 }}
            >
              {tUi("relationshipDialog.ui.type")}
            </label>
            <KeikoSelect
              value={form.type}
              ariaLabel={tUi("relationshipDialog.ui.relationshipType")}
              /* eslint-disable-next-line jsx-a11y/no-autofocus -- relationship dialog intentionally starts on type selection. */
              autoFocus
              menuTitle={tUi("relationshipDialog.ui.relationshipType")}
              triggerStyle={{
                width: "100%",
                background: "var(--inset)",
                border: "1px solid var(--line)",
                borderRadius: 4,
                padding: "4px 8px",
                minHeight: 24,
                color: "var(--fg)",
                fontSize: 13,
              }}
              sections={[
                {
                  options: RELATIONSHIP_TYPES.map((type) => ({
                    value: type,
                    label: RELATIONSHIP_TYPE_DEFINITIONS[type].displayName,
                  })),
                },
              ]}
              onValueChange={(next) =>
                setForm((current) => ({ ...current, type: next as RelationshipType }))
              }
            />
            <div style={{ fontSize: 11, color: "var(--fg-muted)", marginTop: 3 }}>
              {def.semantics}
            </div>
          </div>

          {/* Source endpoint */}
          <div style={{ display: "flex", gap: "var(--space-3)" }}>
            <div style={{ flex: "0 0 140px" }}>
              <label
                htmlFor="rel-src-kind"
                style={{
                  fontSize: 12,
                  color: "var(--fg-muted)",
                  display: "block",
                  marginBottom: 3,
                }}
              >
                {tUi("relationshipDialog.ui.sourceKind")}
              </label>
              <select
                id="rel-src-kind"
                value={form.sourceKind}
                onChange={(e) =>
                  setForm((f) => ({ ...f, sourceKind: e.target.value as RelationshipObjectKind }))
                }
                style={{
                  width: "100%",
                  background: "var(--inset)",
                  border: "1px solid var(--line)",
                  borderRadius: 4,
                  padding: "4px 8px",
                  minHeight: 24,
                  color: "var(--fg)",
                  fontSize: 12,
                }}
                aria-label={tUi("relationshipDialog.ui.sourceEndpointKind")}
              >
                {RELATIONSHIP_SUPPORTED_OBJECT_KINDS.map((k) => (
                  <option key={k} value={k}>
                    {k}
                  </option>
                ))}
              </select>
            </div>
            <div style={{ flex: 1 }}>
              <label
                htmlFor="rel-src-id"
                style={{
                  fontSize: 12,
                  color: "var(--fg-muted)",
                  display: "block",
                  marginBottom: 3,
                }}
              >
                {tUi("relationshipDialog.ui.sourceId")}
              </label>
              <input
                id="rel-src-id"
                type="text"
                value={form.sourceId}
                onChange={(e) => setForm((f) => ({ ...f, sourceId: e.target.value }))}
                placeholder={tUi("relationships.create.endpointExample")}
                style={{
                  width: "100%",
                  background: "var(--inset)",
                  border: "1px solid var(--line)",
                  borderRadius: 4,
                  padding: "4px 8px",
                  minHeight: 24,
                  color: "var(--fg)",
                  fontSize: 12,
                }}
                aria-label={tUi("relationshipDialog.ui.sourceEndpointId")}
              />
            </div>
          </div>

          {/* Target endpoint */}
          <div style={{ display: "flex", gap: "var(--space-3)" }}>
            <div style={{ flex: "0 0 140px" }}>
              <label
                htmlFor="rel-tgt-kind"
                style={{
                  fontSize: 12,
                  color: "var(--fg-muted)",
                  display: "block",
                  marginBottom: 3,
                }}
              >
                {tUi("relationshipDialog.ui.targetKind")}
              </label>
              <select
                id="rel-tgt-kind"
                value={form.targetKind}
                onChange={(e) =>
                  setForm((f) => ({ ...f, targetKind: e.target.value as RelationshipObjectKind }))
                }
                style={{
                  width: "100%",
                  background: "var(--inset)",
                  border: "1px solid var(--line)",
                  borderRadius: 4,
                  padding: "4px 8px",
                  minHeight: 24,
                  color: "var(--fg)",
                  fontSize: 12,
                }}
                aria-label={tUi("relationshipDialog.ui.targetEndpointKind")}
              >
                {RELATIONSHIP_SUPPORTED_OBJECT_KINDS.map((k) => (
                  <option key={k} value={k}>
                    {k}
                  </option>
                ))}
              </select>
            </div>
            <div style={{ flex: 1 }}>
              <label
                htmlFor="rel-tgt-id"
                style={{
                  fontSize: 12,
                  color: "var(--fg-muted)",
                  display: "block",
                  marginBottom: 3,
                }}
              >
                {tUi("relationshipDialog.ui.targetId")}
              </label>
              <input
                id="rel-tgt-id"
                type="text"
                value={form.targetId}
                onChange={(e) => setForm((f) => ({ ...f, targetId: e.target.value }))}
                placeholder={tUi("relationships.create.endpointExample")}
                style={{
                  width: "100%",
                  background: "var(--inset)",
                  border: "1px solid var(--line)",
                  borderRadius: 4,
                  padding: "4px 8px",
                  minHeight: 24,
                  color: "var(--fg)",
                  fontSize: 12,
                }}
                aria-label={tUi("relationshipDialog.ui.targetEndpointId")}
              />
            </div>
          </div>

          {/* Summary (optional) */}
          <div>
            <label
              htmlFor="rel-summary"
              style={{ fontSize: 12, color: "var(--fg-muted)", display: "block", marginBottom: 3 }}
            >
              {tUi("relationshipDialog.ui.summaryOptional")}
            </label>
            <textarea
              id="rel-summary"
              value={form.summary}
              maxLength={240}
              rows={2}
              onChange={(e) => setForm((f) => ({ ...f, summary: e.target.value }))}
              style={{
                width: "100%",
                background: "var(--inset)",
                border: "1px solid var(--line)",
                borderRadius: 4,
                padding: "4px 8px",
                minHeight: 24,
                color: "var(--fg)",
                fontSize: 12,
                resize: "vertical",
              }}
              aria-label={tUi("relationshipDialog.ui.relationshipSummary")}
            />
          </div>

          {/* Client-side instant validation hints */}
          {clientHints.length > 0 && (
            <div
              id="rel-create-client-hints"
              className="lk-alert"
              role="status"
              aria-live="polite"
              data-testid="client-validation-hints"
            >
              {clientHints.map((hint) => (
                <div key={hint} style={{ fontSize: 12 }}>
                  {hint}
                </div>
              ))}
            </div>
          )}

          {/* Server-side preview loading */}
          {previewLoading && (
            <div style={{ fontSize: 12, color: "var(--fg-muted)" }} aria-live="polite">
              {tUi("relationshipDialog.ui.validating")}
            </div>
          )}

          {/* Server denial banner — verbatim codes + messages (error-and-denial-ux.md) */}
          {serverDenial !== null && (
            <div
              id="rel-create-server-denial"
              className="lk-alert"
              // assertive during creation (error-and-denial-ux.md §"Three-layer error model")
              role="alert"
              aria-live="assertive"
              data-testid="server-denial-banner"
            >
              {serverDenial.codes.map((code, i) => (
                <div key={code} style={{ marginBottom: i < serverDenial.codes.length - 1 ? 6 : 0 }}>
                  <div
                    style={{
                      fontFamily: "var(--font-mono)",
                      fontSize: 11,
                      color: "var(--fg-muted)",
                      marginBottom: 2,
                    }}
                  >
                    {code}
                  </div>
                  {/* User-facing message verbatim from server */}
                  <div style={{ fontSize: 13, color: "var(--fg)" }}>
                    {serverDenial.messages[i] ?? code}
                  </div>
                </div>
              ))}
              {/* Security-class denials require explicit dismissal (error-and-denial-ux.md §"Forbidden patterns") */}
              {hasSecurityDenial && (
                <button
                  type="button"
                  className="lk-alert-retry"
                  onClick={() => setServerDenial(null)}
                  style={{ marginTop: 6 }}
                >
                  {tUi("relationshipDialog.ui.dismiss")}
                </button>
              )}
            </div>
          )}

          {/* Action row */}
          <div
            style={{
              display: "flex",
              gap: "var(--space-4)",
              justifyContent: "flex-end",
              marginTop: 4,
            }}
          >
            <button
              type="button"
              className="arun-btn"
              onClick={() => onClose(null)}
              style={{ minWidth: 24, minHeight: 24 }}
            >
              {tUi("relationshipDialog.ui.cancel")}
            </button>
            <button
              type="button"
              className={`arun-btn${canSubmit ? " primary" : ""}`}
              aria-disabled={!canSubmit}
              aria-describedby={
                submitBlockerIds.length > 0 ? submitBlockerIds.join(" ") : undefined
              }
              onClick={() => void handleSubmit()}
              aria-busy={submitting}
              style={{ minWidth: 24, minHeight: 24 }}
            >
              {tUi(submitting ? "relationshipDialog.ui.creating" : "relationshipDialog.ui.create")}
            </button>
          </div>
        </div>
      </dialog>
    </div>
  );

  // Render to document.body — inside the transformed workspace canvas (.ws-scene)
  // `position: fixed` resolves against the scene's 0x0 box and the overlay
  // collapses; the portal restores viewport-relative positioning
  // (pattern: GatewaySetupDialog).
  if (typeof document === "undefined") return dialogTree;
  return createPortal(dialogTree, document.body);
}
