"use client";

import { formatDate } from "@/lib/format";
import { useLocale } from "@/lib/i18n";
import {
  useOptionalWidgetTranslate as useTranslate,
  type OptionalWidgetTranslate as I18nTranslate,
} from "@/lib/optional-widget-i18n";
// Issue #540 (Epic #532) — Relationship inspector panel.
//
// Renders the 10 inspector sections from inspector-spec.md in exact order.
// Docks INSIDE the existing InspectorPanel.tsx:11 — no new panel created.
//
// Section order (inspector-spec.md §"Section order"):
//   1.  Type and display name
//   2.  Source endpoint
//   3.  Target endpoint
//   4.  Lifecycle status chip
//   5.  Activity (current + 5 most recent transitions)
//   6.  Authority status (VERBATIM constant)
//   7.  Audit history (paged, page-size 10)
//   8.  Evidence references (≤5 inline + "View all N" link)
//   9.  Impact summary (forward + reverse counts, View Impact button)
//  10.  Denial reason (conditional: blocked/revoked/failed-transition only)
//
// CSS reuse: rb-section-label (globals.css:4404), rb-rows (globals.css:4428),
//   rb-row (globals.css:4433), insp-title (globals.css:4021), insp-empty (globals.css:4025),
//   chip (globals.css:1416), lk-alert (globals.css:5890), lk-alert-retry (globals.css:5898),
//   arun-btn (globals.css:1972), arun-btn.primary (globals.css:1986).
//
// WCAG 2.2 AA: 24×24 touch targets, focus-visible rings, aria-busy, aria-live regions.

import { useCallback, useEffect, useRef, useState } from "react";
import type { CSSProperties, ReactNode } from "react";
import type {
  RelationshipActivityState,
  RelationshipLifecycleState,
  RelationshipType,
  RelationshipValidationError,
} from "@oscharko-dev/keiko-contracts";
import {
  RELATIONSHIP_QUERY_BOUNDS,
  RELATIONSHIP_TYPE_DEFINITIONS,
} from "@oscharko-dev/keiko-contracts/runtime/relationships";
import {
  getRelationship,
  getExplain,
  getDependencies,
  patchRelationship,
  deleteRelationship,
  RelationshipApiError,
  BACKEND_UNREACHABLE_MESSAGE,
} from "../../../../relationships/api";
import type {
  ApiRelationship,
  ExplainResult,
  DependencyReport,
} from "../../../../relationships/api";
import { deriveImpact, type ImpactOrigin } from "../../../../relationships/impact";
import { RelationshipEdgeBadge } from "./RelationshipEdgeBadge";
import { RelationshipImpactCard } from "./RelationshipImpactCard";
import styles from "./RelationshipValues.module.css";

const ROW = `rb-row ${styles.cmpRow}`;
const VALUE = `rb-row-v mono ${styles.cmpValue}`;

// ─── Authority disclaimer constant (inspector-spec.md §6) ─────────────────────
// Verbatim string — never interpolated, never translated (Wave 3 non-goal).
export const RELATIONSHIP_AUTHORITY_DISCLAIMER =
  "Relationship: governance only. No model/tool/file/workflow authority granted." as const;

// ─── Lifecycle chip styling (inspector-spec.md §4) ────────────────────────────

interface LifecycleChipStyle {
  readonly bg: string;
  readonly fg: string;
}

const LIFECYCLE_CHIP_STYLES: Readonly<Record<RelationshipLifecycleState, LifecycleChipStyle>> = {
  draft: { bg: "var(--inset)", fg: "var(--fg-muted)" },
  active: { bg: "var(--accent-dim)", fg: "var(--accent)" },
  archived: { bg: "var(--inset)", fg: "var(--fg-dim)" },
  superseded: { bg: "var(--inset)", fg: "var(--fg-dim)" },
  revoked: { bg: "color-mix(in oklch, var(--danger) 14%, var(--card))", fg: "var(--danger)" },
  blocked: { bg: "color-mix(in oklch, var(--warn) 12%, var(--card))", fg: "var(--warn)" },
  stale: { bg: "var(--inset)", fg: "var(--fg-faint)" },
};

// Lifecycle descriptions for aria-describedby (inspector-spec.md §4)
const LIFECYCLE_DESCRIPTIONS: Readonly<Record<RelationshipLifecycleState, string>> = {
  draft: "Proposed but not yet validated or awaiting an upstream gate.",
  active: "Validated and committed. Both endpoints are currently live.",
  archived: "Preserved for audit but no longer participates in queries by default.",
  superseded: "Replaced by a newer relationship of the same type.",
  revoked: "Rejected after proposal or retracted after acceptance. Terminal state.",
  blocked: "Cannot transition to active because the validator returned a denial reason.",
  stale: "At least one endpoint is tombstoned, retired, or unavailable.",
};

// ─── Skeleton placeholder (inspector-spec.md §"Loading state") ────────────────

function SkeletonBlock({ lines = 3 }: { readonly lines?: number }): ReactNode {
  return (
    <div className="rb-rows" aria-hidden="true">
      {Array.from({ length: lines }, (_, i) => (
        <div key={i} className={ROW}>
          <span
            className="rb-row-k"
            style={{
              background: "var(--inset)",
              borderRadius: 3,
              width: "40%",
              display: "block",
              height: 12,
            }}
          />
          <span
            className="rb-row-v"
            style={{
              background: "var(--inset)",
              borderRadius: 3,
              width: "55%",
              display: "block",
              height: 12,
            }}
          />
        </div>
      ))}
    </div>
  );
}

function SectionLabel({
  children,
  style,
}: {
  readonly children: ReactNode;
  readonly style?: CSSProperties;
}): ReactNode {
  return (
    <h3 className="rb-section-label" style={style}>
      {children}
    </h3>
  );
}

// ─── Section 1: Type + display name ───────────────────────────────────────────

function TypeSection({ rel }: { readonly rel: ApiRelationship }): ReactNode {
  const tUi = useTranslate();
  const def = RELATIONSHIP_TYPE_DEFINITIONS[rel.type];
  const displayName = `${rel.source.kind} ${rel.type} ${rel.target.kind}`;
  return (
    <>
      <div className="insp-top">
        {/* chip reuses globals.css:1416 */}
        <span className="chip" style={{ fontSize: 11 }}>
          {rel.type}
        </span>
        <span className="insp-title">{displayName}</span>
      </div>
      <div className="rb-rows">
        <div className={ROW}>
          <span className="rb-row-k">{tUi("relationshipPanel.ui.semantics")}</span>
          <span className="rb-row-v">{def.semantics}</span>
        </div>
        <div className={ROW}>
          <span className="rb-row-k">{tUi("relationshipPanel.ui.cardinality")}</span>
          <span className={VALUE}>{def.cardinality}</span>
        </div>
      </div>
    </>
  );
}

// ─── Section 2 + 3: Endpoint rows ─────────────────────────────────────────────
// Never renders raw id verbatim if redactor flagged it (inspector-spec.md §2 + §3).
// In the UI we render the id as-is from the server response (server redacts at the
// API edge per api-contract.md §8 — the redactor runs once, at the server).

function EndpointSection({
  label,
  kind,
  id,
}: {
  readonly label: string;
  readonly kind: string;
  readonly id: string;
}): ReactNode {
  const tUi = useTranslate();
  return (
    <>
      <SectionLabel>{label}</SectionLabel>
      <div className="rb-rows">
        <div className={ROW}>
          <span className="rb-row-k">{tUi("relationshipPanel.ui.kind")}</span>
          <span className={VALUE}>{kind}</span>
        </div>
        <div className={ROW}>
          <span className="rb-row-k">{tUi("relationshipPanel.ui.reference")}</span>
          {/* id is already server-redacted; no Reveal affordance per inspector-spec.md §2 */}
          <span className={VALUE} aria-label={tUi("relationshipPanel.ui.referenceId", { id })}>
            {id}
          </span>
        </div>
      </div>
    </>
  );
}

// ─── Section 4: Lifecycle chip ─────────────────────────────────────────────────

function LifecycleSection({
  lifecycle,
}: {
  readonly lifecycle: RelationshipLifecycleState;
}): ReactNode {
  const tUi = useTranslate();
  const descId = `lifecycle-desc-${lifecycle}`;
  const style = LIFECYCLE_CHIP_STYLES[lifecycle] ?? LIFECYCLE_CHIP_STYLES.draft;
  return (
    <>
      <SectionLabel>{tUi("relationshipPanel.ui.lifecycleStatus")}</SectionLabel>
      <div className="rb-rows">
        <div className={ROW}>
          <span className="rb-row-k">{tUi("relationshipPanel.ui.state")}</span>
          <span className="rb-row-v">
            <span
              className="chip"
              style={{ background: style.bg, color: style.fg }}
              aria-describedby={descId}
            >
              {lifecycle}
            </span>
          </span>
        </div>
        <div className={ROW}>
          {/* visually-hidden description for screen-readers */}
          <span id={descId} className="rb-row-v" style={{ color: "var(--fg-muted)", fontSize: 12 }}>
            {LIFECYCLE_DESCRIPTIONS[lifecycle]}
          </span>
        </div>
      </div>
    </>
  );
}

// ─── Section 5: Activity ───────────────────────────────────────────────────────

interface TransitionRow {
  readonly from: RelationshipLifecycleState;
  readonly to: RelationshipLifecycleState;
  readonly occurredAt: number;
}

function ActivitySection({
  type,
  lifecycle,
  activity,
  evicted,
  throughputCount,
  animateBadges,
  highContrast,
  transitions,
  densityMode,
}: {
  readonly type: RelationshipType;
  readonly lifecycle: RelationshipLifecycleState;
  readonly activity: RelationshipActivityState;
  /**
   * True when this id was dropped from live tracking by capacity eviction (KEIKO-0665), not
   * simply never reported — `activity` is still the lifecycle-derived fallback in that case.
   */
  readonly evicted?: boolean;
  readonly throughputCount?: number | undefined;
  readonly animateBadges: boolean;
  readonly highContrast: boolean;
  readonly transitions: readonly TransitionRow[];
  readonly densityMode: DensityMode;
}): ReactNode {
  const tUi = useTranslate();
  const locale = useLocale();
  const t = useTranslate();
  const trackingLabel = t("relationships.tracking.label");
  const trackingEvictedLong = t("relationships.tracking.evicted.long");
  // Per-density cap for inline transition rows (visual-density-rules.md table)
  const transitionCap = densityMode === "minimal" ? 3 : 5;
  const visibleTransitions = transitions.slice(0, transitionCap);

  return (
    <>
      <SectionLabel>{tUi("relationshipPanel.ui.activity")}</SectionLabel>
      <div className="rb-rows">
        <div className={ROW}>
          <span className="rb-row-k">{tUi("relationshipPanel.ui.currentState")}</span>
          <span className="rb-row-v">
            {/* role="status" aria-live="polite" per activity-visualization.md §"Per-state ARIA wiring" */}
            <RelationshipEdgeBadge
              type={type}
              lifecycle={lifecycle}
              activity={activity}
              throughputCount={throughputCount}
              animateOverride={animateBadges}
              highContrast={highContrast}
            />
          </span>
        </div>
        {evicted === true && (
          // Distinguishable from a normal activity state (KEIKO-0665): the badge above is only
          // the lifecycle-derived fallback, not a live SSE report.
          <div className={ROW}>
            <span className="rb-row-k">{trackingLabel}</span>
            {/* Sonar S6819: use <output> so screen readers get live-region semantics without an
                ARIA role override. output is a valid child of a block-level row and defaults to
                `role="status"` under the hood. */}
            <output className="rb-row-v" style={{ color: "var(--warn)" }}>
              {trackingEvictedLong}
            </output>
          </div>
        )}
        {visibleTransitions.length > 0 && (
          <div
            className={ROW}
            style={{ flexDirection: "column", gap: "var(--space-2)", alignItems: "flex-start" }}
          >
            <span className="rb-row-k" style={{ marginBottom: 4 }}>
              {tUi("relationshipPanel.ui.recentTransitions")}
            </span>
            {visibleTransitions.map((t) => (
              <div
                key={`${t.from}-${t.to}-${String(t.occurredAt)}`}
                style={{
                  fontSize: 12,
                  color: "var(--fg-muted)",
                  display: "flex",
                  gap: "var(--space-4)",
                }}
              >
                <span className="mono">
                  {t.from} → {t.to}
                </span>
                <time
                  dateTime={new Date(t.occurredAt).toISOString()}
                  style={{ color: "var(--fg-faint)" }}
                >
                  {formatDate(t.occurredAt, locale)}
                </time>
              </div>
            ))}
          </div>
        )}
      </div>
    </>
  );
}

// ─── Section 6: Authority disclaimer (verbatim) ───────────────────────────────

function AuthoritySection(): ReactNode {
  const tUi = useTranslate();
  return (
    <>
      <SectionLabel>{tUi("relationshipPanel.ui.authorityStatus")}</SectionLabel>
      <div className="rb-rows">
        <div className={ROW} data-testid="authority-disclaimer">
          {/* Verbatim string per inspector-spec.md §6 */}
          <span className="rb-row-v" style={{ color: "var(--fg-muted)", fontStyle: "italic" }}>
            {RELATIONSHIP_AUTHORITY_DISCLAIMER}
          </span>
        </div>
      </div>
    </>
  );
}

// ─── Section 7: Audit history (paged, page-size 10) ───────────────────────────

interface AuditRow {
  readonly from: RelationshipLifecycleState;
  readonly to: RelationshipLifecycleState;
  readonly occurredAt: number;
}

function AuditSection({
  auditRows,
  loading,
  error,
  onRetry,
  onLoadMore,
  hasMore,
}: {
  readonly auditRows: readonly AuditRow[];
  readonly loading: boolean;
  readonly error: string | null;
  readonly onRetry: () => void;
  readonly onLoadMore: () => void;
  readonly hasMore: boolean;
}): ReactNode {
  const tUi = useTranslate();
  const locale = useLocale();
  return (
    <>
      <SectionLabel>{tUi("relationshipPanel.ui.auditHistory")}</SectionLabel>
      {loading && <SkeletonBlock lines={3} />}
      {error !== null && (
        <div className="lk-alert" role="alert" aria-live="assertive">
          <span>{error}</span>
          {/* lk-alert-retry reuses globals.css:5898 */}
          <button type="button" className="lk-alert-retry" onClick={onRetry}>
            {tUi("relationshipPanel.ui.retry")}
          </button>
        </div>
      )}
      {!loading && error === null && auditRows.length === 0 && (
        <div className="rb-rows">
          <div className={ROW}>
            <span className="rb-row-v" style={{ color: "var(--fg-muted)" }}>
              {tUi("relationshipPanel.ui.noAuditEventsForThis")}
            </span>
          </div>
        </div>
      )}
      {!loading && auditRows.length > 0 && (
        <div className="rb-rows">
          {auditRows.map((row) => (
            <div
              className={ROW}
              key={`${row.from}-${row.to}-${String(row.occurredAt)}`}
              style={{ flexDirection: "column", alignItems: "flex-start", gap: "var(--space-1)" }}
            >
              <span className={`rb-row-k mono ${styles.cmpValue}`} style={{ fontSize: 11 }}>
                {row.from} → {row.to}
              </span>
              <time
                dateTime={new Date(row.occurredAt).toISOString()}
                style={{ color: "var(--fg-faint)", fontSize: 11 }}
              >
                {formatDate(row.occurredAt, locale)}
              </time>
            </div>
          ))}
          {hasMore && (
            <div className={ROW}>
              <button
                type="button"
                className="rb-row-v"
                style={{
                  color: "var(--accent)",
                  fontSize: 12,
                  background: "none",
                  border: "none",
                  padding: 0,
                  cursor: "pointer",
                  minHeight: 24,
                  minWidth: 24,
                }}
                onClick={onLoadMore}
                aria-label={tUi("relationshipPanel.ui.loadMoreAuditEvents")}
              >
                {tUi("relationshipPanel.ui.loadMore")}
              </button>
            </div>
          )}
        </div>
      )}
    </>
  );
}

// ─── Section 8: Evidence references (#542) ────────────────────────────────────

// Evidence relevance is structural (taxonomy.md): a relationship references evidence when one of
// its endpoints is an evidence-run (e.g. `produces-evidence` targets one). We surface those run ids
// as references. We intentionally do NOT render a navigation link to an evidence page — there is no
// in-workspace evidence viewer route, and navigating away would break the Workspace window model;
// the run id is the durable reference an operator carries into `keiko evidence show <runId>`.
function evidenceReferenceIds(rel: ApiRelationship): readonly string[] {
  const ids: string[] = [];
  if (rel.source.kind === "evidence-run") ids.push(rel.source.id);
  if (rel.target.kind === "evidence-run") ids.push(rel.target.id);
  return ids;
}

function EvidenceSection({ rel }: { readonly rel: ApiRelationship }): ReactNode {
  const tUi = useTranslate();
  const refs = evidenceReferenceIds(rel);
  return (
    <>
      <SectionLabel>{tUi("relationshipPanel.ui.evidenceReferences")}</SectionLabel>
      {refs.length === 0 ? (
        <p
          style={{ fontSize: 12, color: "var(--fg-muted)", margin: "0 0 4px" }}
          data-testid="evidence-empty"
        >
          {tUi("relationshipPanel.ui.noEvidenceReferencesForThis")}
        </p>
      ) : (
        <div className="rb-rows">
          {refs.map((runId) => (
            <div className={ROW} key={runId}>
              <span className="rb-row-k">{tUi("relationshipPanel.ui.evidenceRun")}</span>
              <span
                className={VALUE}
                aria-label={tUi("relationshipPanel.ui.evidenceRunReference", { runId })}
                title={runId}
              >
                {runId}
              </span>
            </div>
          ))}
        </div>
      )}
    </>
  );
}

// ─── Section 9: Impact summary ─────────────────────────────────────────────────

// A dependency figure is one of three states, and they must not be conflated: still loading
// (em dash), failed (named as unavailable — the walk was swallowed before, so a failure was
// indistinguishable from an idle graph), or a real count.
function dependencyFigure(count: number | null, failed: boolean, t: I18nTranslate): string {
  if (failed) return t("relationships.impact.unavailableValue");
  return count === null ? "—" : String(count);
}

function ImpactSection({
  relationshipId,
  forwardCount,
  reverseCount,
  outgoing,
  incoming,
  origin,
  impactError,
  onRetryImpact,
  expanded,
  onToggle,
  onSelectRelationship,
}: {
  readonly relationshipId: string;
  readonly forwardCount: number | null;
  readonly reverseCount: number | null;
  readonly outgoing: DependencyReport | null;
  readonly incoming: DependencyReport | null;
  readonly origin: ImpactOrigin;
  readonly impactError: string | null;
  readonly onRetryImpact: () => void;
  readonly expanded: boolean;
  readonly onToggle: () => void;
  readonly onSelectRelationship: (id: string) => void;
}): ReactNode {
  const tUi = useTranslate();
  const t = useTranslate();
  const failed = impactError !== null;
  return (
    <>
      <SectionLabel>{tUi("relationshipPanel.ui.impactSummary")}</SectionLabel>
      <div className="rb-rows">
        <div className={ROW}>
          <span className="rb-row-k">{tUi("relationshipPanel.ui.forwardDependencies")}</span>
          <span className={VALUE}>{dependencyFigure(forwardCount, failed, t)}</span>
        </div>
        <div className={ROW}>
          <span className="rb-row-k">{tUi("relationshipPanel.ui.reverseDependencies")}</span>
          <span className={VALUE}>{dependencyFigure(reverseCount, failed, t)}</span>
        </div>
        <div className={ROW}>
          {/* arun-btn reuses globals.css:1972 */}
          <button
            type="button"
            className="arun-btn"
            onClick={onToggle}
            aria-expanded={expanded}
            aria-controls="rb-impact-detail"
            aria-label={
              expanded
                ? tUi("relationshipPanel.ui.hideImpactFor", { relationshipId })
                : tUi("relationshipPanel.ui.viewImpactFor", { relationshipId })
            }
            data-testid="view-impact-btn"
          >
            {expanded
              ? tUi("relationshipPanel.ui.hideImpact")
              : tUi("relationshipPanel.ui.viewImpact")}
          </button>
        </div>
      </div>
      {expanded && (
        <div id="rb-impact-detail">
          <RelationshipImpactCard
            outgoing={outgoing}
            incoming={incoming}
            origin={origin}
            error={impactError}
            onRetryImpact={onRetryImpact}
            onSelectRelationship={onSelectRelationship}
          />
        </div>
      )}
    </>
  );
}

// ─── Section 10: Denial reason (conditional) ──────────────────────────────────

function DenialSection({
  codes,
  messages,
  deniedAt,
}: {
  readonly codes: readonly string[];
  readonly messages: readonly string[];
  readonly deniedAt?: string;
}): ReactNode {
  const tUi = useTranslate();
  if (codes.length === 0) return null;
  // role="status" aria-live="polite" per inspector-spec.md §10 (steady-state denial)
  return (
    <>
      <SectionLabel>{tUi("relationshipPanel.ui.denialReason")}</SectionLabel>
      <div className="lk-alert" role="status" aria-live="polite" data-testid="denial-section">
        {codes.map((code, i) => (
          <div key={code} style={{ marginBottom: i < codes.length - 1 ? 8 : 0 }}>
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
            {/* user-facing message verbatim from server — never invented (error-and-denial-ux.md) */}
            <div style={{ fontSize: 13, color: "var(--fg)" }}>{messages[i] ?? code}</div>
          </div>
        ))}
        {deniedAt !== undefined && (
          <div style={{ fontSize: 11, color: "var(--fg-faint)", marginTop: 6 }}>
            {tUi("relationshipPanel.ui.deniedAt")} <time dateTime={deniedAt}>{deniedAt}</time>
          </div>
        )}
      </div>
    </>
  );
}

interface DenialDetails {
  readonly codes: readonly string[];
  readonly messages: readonly string[];
}

// Module-scope constant so the default prop value does not allocate a new empty Set on every
// render that omits evictedIds.
const EMPTY_EVICTED_IDS: ReadonlySet<string> = new Set();

// Fallback activity when the live SSE stream has no entry for this relationship. Mirrors the
// server's activityStateFromLifecycle: a durable lifecycle is not a transient activity. Only
// blocked/stale imply a derived activity; everything else (incl. active) is "inactive" until a
// live event arrives. Previously active→active made every committed relationship read as busy.
function lifecycleToActivity(lifecycle: RelationshipLifecycleState): RelationshipActivityState {
  switch (lifecycle) {
    case "blocked":
      return "blocked";
    case "stale":
      return "degraded";
    default:
      return "inactive";
  }
}

function toDenialDetails(
  reasons: readonly RelationshipValidationError[] | null | undefined,
): DenialDetails | null {
  if (reasons === undefined || reasons === null || reasons.length === 0) {
    return null;
  }
  return {
    codes: reasons.map((reason) => reason.code),
    // Preserve the server-provided denial string verbatim.
    messages: reasons.map((reason) => reason.message),
  };
}

// ─── Density mode ─────────────────────────────────────────────────────────────

type DensityMode = "minimal" | "standard" | "dense";

// ─── Action buttons (inspector-spec.md §"Action buttons") ─────────────────────

interface ActionRowProps {
  readonly rel: ApiRelationship;
  readonly onReconnect: () => void;
  readonly onArchive: () => void;
  readonly onRevoke: () => void;
  readonly onViewImpact: () => void;
  readonly onViewEvidence: () => void;
  readonly mutating: boolean;
}

function ActionRow({
  rel,
  onReconnect,
  onArchive,
  onRevoke,
  onViewImpact,
  onViewEvidence,
  mutating,
}: ActionRowProps): ReactNode {
  const tUi = useTranslate();
  const lc = rel.lifecycle;
  const canReconnect = lc === "blocked";
  const canArchive = lc === "active";
  const canRevoke = lc === "active" || lc === "blocked" || lc === "archived";
  const canViewImpact = lc === "active";

  return (
    <div style={{ display: "flex", gap: "var(--space-3)", flexWrap: "wrap", marginTop: 8 }}>
      <button
        type="button"
        className={`arun-btn${canReconnect ? " primary" : ""}`}
        aria-disabled={!canReconnect || mutating}
        aria-label={tUi("relationshipPanel.ui.reconnectOnlyAvailableForBlocked")}
        title={
          canReconnect
            ? "Reconnect this relationship"
            : "Only blocked relationships can be reconnected."
        }
        disabled={!canReconnect || mutating}
        onClick={canReconnect ? onReconnect : undefined}
      >
        {tUi("relationshipPanel.ui.reconnect")}
      </button>
      <button
        type="button"
        className="arun-btn"
        aria-disabled={!canArchive || mutating}
        aria-label={tUi("relationshipPanel.ui.archiveOnlyAvailableForActive")}
        title={
          canArchive ? "Archive this relationship" : "Only active relationships can be archived."
        }
        disabled={!canArchive || mutating}
        onClick={canArchive ? onArchive : undefined}
      >
        {tUi("relationshipPanel.ui.archive")}
      </button>
      <button
        type="button"
        className="arun-btn"
        aria-disabled={!canRevoke || mutating}
        aria-label={tUi("relationshipPanel.ui.revokeRelationship")}
        title={canRevoke ? "Revoke this relationship" : "Already revoked or superseded."}
        disabled={!canRevoke || mutating}
        onClick={canRevoke ? onRevoke : undefined}
        style={{ color: canRevoke ? "var(--danger)" : undefined }}
      >
        {tUi("relationshipPanel.ui.revoke")}
      </button>
      <button
        type="button"
        className="arun-btn"
        aria-disabled={!canViewImpact}
        aria-label={tUi("relationshipPanel.ui.viewImpactAnalysis")}
        title={
          canViewImpact
            ? "Toggle the impact analysis card"
            : "Impact analysis is unavailable in this state."
        }
        disabled={!canViewImpact}
        onClick={canViewImpact ? onViewImpact : undefined}
      >
        {tUi("relationshipPanel.ui.viewImpact")}
      </button>
      <button
        type="button"
        className="arun-btn"
        aria-label={tUi("relationshipPanel.ui.viewEvidenceReferences")}
        title={tUi("relationshipPanel.ui.jumpToTheEvidenceReferences")}
        onClick={onViewEvidence}
      >
        {tUi("relationshipPanel.ui.viewEvidence")}
      </button>
    </div>
  );
}

// ─── Props ─────────────────────────────────────────────────────────────────────

export interface RelationshipInspectorPanelProps {
  /** Relationship id to inspect (from URL ?relFocus= param). */
  readonly relationshipId: string | null;
  /** Density mode from URL/localStorage. */
  readonly densityMode?: DensityMode;
  /** Called when the inspector should exit relationship mode. */
  readonly onClearFocus?: () => void;
  /** Called when "View Impact" is triggered — #542 wires this. */
  readonly onViewImpact?: (id: string) => void;
  /** Current transient activity state keyed by relationship id. */
  readonly activityMap?: ReadonlyMap<string, RelationshipActivityState>;
  /**
   * Relationship ids evicted from activityMap by useRelationshipActivityStream's capacity cap
   * (KEIKO-0665) — distinct from an id simply never having been reported.
   */
  readonly evictedIds?: ReadonlySet<string>;
  /** Throughput counts for high-throughput badges. */
  readonly throughputMap?: ReadonlyMap<string, number>;
  /** True when motion is allowed for activity badges. */
  readonly animateBadges?: boolean;
  /** True when prefers-contrast: more is active. */
  readonly highContrast?: boolean;
}

// ─── Component ─────────────────────────────────────────────────────────────────

export function RelationshipInspectorPanel({
  relationshipId,
  densityMode = "minimal",
  onClearFocus,
  onViewImpact,
  activityMap = new Map(),
  evictedIds = EMPTY_EVICTED_IDS,
  throughputMap = new Map(),
  animateBadges = true,
  highContrast = false,
}: RelationshipInspectorPanelProps): ReactNode {
  const tUi = useTranslate();
  const t = useTranslate();
  const [rel, setRel] = useState<ApiRelationship | null>(null);
  const [explain, setExplain] = useState<ExplainResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [mutating, setMutating] = useState(false);
  const [mutationError, setMutationError] = useState<string | null>(null);
  const [mutationDenial, setMutationDenial] = useState<DenialDetails | null>(null);

  // Impact: the full bounded dependency walk in both directions (#542). The forward/reverse counts
  // are the summary; the reports back the expandable RelationshipImpactCard.
  const [outgoingReport, setOutgoingReport] = useState<DependencyReport | null>(null);
  const [incomingReport, setIncomingReport] = useState<DependencyReport | null>(null);
  const [impactError, setImpactError] = useState<string | null>(null);
  const [impactExpanded, setImpactExpanded] = useState(false);
  // Both figures come from the SAME derivation the impact card renders (relationships/impact.ts),
  // so the summary can never disagree with the list — and neither counts the inspected
  // relationship itself, which is what made both figures read one too high.
  const impactOrigin: ImpactOrigin | null =
    rel === null ? null : { relationshipId: rel.id, source: rel.source, target: rel.target };
  const forwardCount =
    outgoingReport === null || impactOrigin === null
      ? null
      : deriveImpact(outgoingReport, impactOrigin).relationships.length;
  const reverseCount =
    incomingReport === null || impactOrigin === null
      ? null
      : deriveImpact(incomingReport, impactOrigin).relationships.length;

  // Skeleton debounce: only show skeleton after 500 ms (inspector-spec.md §"Loading state")
  const [showSkeleton, setShowSkeleton] = useState(false);
  const skeletonTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const fetchGeneration = useRef(0);

  // The bounded dependency walk is advisory for the rest of the inspector but NOT optional: a
  // failure has to be stated. It used to sit in a bare `catch {}`, which left the summary showing
  // an em dash (indistinguishable from "still loading") and the expanded card showing "Loading…"
  // forever. Own generation counter so a retry never resurrects a superseded selection's walk.
  const impactGeneration = useRef(0);
  const fetchImpact = useCallback(
    async (id: string) => {
      const generation = ++impactGeneration.current;
      setImpactError(null);
      setOutgoingReport(null);
      setIncomingReport(null);
      // Depth and budget come from the bounded-query contract, not from restated numbers: the walk
      // must show the full transitive reachable set an operator needs before a delete/revoke, and
      // the request must stay inside the range the server accepts.
      const walkOptions = {
        maxDepth: RELATIONSHIP_QUERY_BOUNDS.impactDepthMax,
        maxRelationships: RELATIONSHIP_QUERY_BOUNDS.impactRelationshipsDefault,
      } as const;
      try {
        const [fwd, rev] = await Promise.all([
          getDependencies(id, { direction: "outgoing", ...walkOptions }),
          getDependencies(id, { direction: "incoming", ...walkOptions }),
        ]);
        if (impactGeneration.current !== generation) return;
        setOutgoingReport(fwd);
        setIncomingReport(rev);
      } catch (err) {
        if (impactGeneration.current !== generation) return;
        setImpactError(
          err instanceof RelationshipApiError ? err.message : t("relationships.impact.failed"),
        );
      }
    },
    [t],
  );

  const fetchRel = useCallback(
    async (id: string) => {
      const generation = ++fetchGeneration.current;
      setError(null);
      setLoading(true);
      setMutationDenial(null);
      // Reset the per-relationship impact view so a new selection never shows the previous graph.
      setImpactExpanded(false);
      // 500 ms skeleton threshold
      const timer = setTimeout(() => {
        if (fetchGeneration.current === generation) {
          setShowSkeleton(true);
        }
      }, 500);
      skeletonTimer.current = timer;
      try {
        const [fetchedRel, fetchedExplain] = await Promise.all([
          getRelationship(id),
          getExplain(id),
        ]);
        if (fetchGeneration.current !== generation) {
          return;
        }
        setRel(fetchedRel);
        setExplain(fetchedExplain);
        await fetchImpact(id);
      } catch (err) {
        if (fetchGeneration.current !== generation) {
          return;
        }
        const msg = err instanceof RelationshipApiError ? err.message : BACKEND_UNREACHABLE_MESSAGE;
        setError(msg);
      } finally {
        if (skeletonTimer.current === timer) {
          clearTimeout(timer);
          skeletonTimer.current = null;
        } else {
          clearTimeout(timer);
        }
        if (fetchGeneration.current === generation) {
          setLoading(false);
          setShowSkeleton(false);
        }
      }
    },
    [fetchImpact],
  );

  useEffect(() => {
    if (relationshipId === null) {
      fetchGeneration.current += 1;
      if (skeletonTimer.current !== null) {
        clearTimeout(skeletonTimer.current);
        skeletonTimer.current = null;
      }
      setRel(null);
      setExplain(null);
      setError(null);
      setMutationDenial(null);
      setShowSkeleton(false);
      setLoading(false);
      return;
    }
    void fetchRel(relationshipId);
    return () => {
      if (skeletonTimer.current !== null) {
        clearTimeout(skeletonTimer.current);
        skeletonTimer.current = null;
      }
    };
  }, [relationshipId, fetchRel]);

  // ─── Mutation handlers ─────────────────────────────────────────────────────

  const doTransition = useCallback(
    async (to: "draft" | "archived" | "revoked") => {
      if (rel === null) return;
      setMutating(true);
      setMutationError(null);
      setMutationDenial(null);
      try {
        const key = crypto.randomUUID();
        const { relationship: updated } = await patchRelationship(
          rel.id,
          { transition: { to } },
          String(rel.etag),
          key,
        );
        setRel(updated);
        setExplain(null);
        await fetchRel(rel.id);
      } catch (err) {
        const msg =
          err instanceof RelationshipApiError ? err.message : "Mutation failed. Please retry.";
        setMutationError(msg);
        setMutationDenial(
          err instanceof RelationshipApiError ? toDenialDetails(err.reasons) : null,
        );
      } finally {
        setMutating(false);
      }
    },
    [rel, fetchRel],
  );

  const handleReconnect = useCallback(() => void doTransition("draft"), [doTransition]);
  const handleArchive = useCallback(() => void doTransition("archived"), [doTransition]);

  const handleRevoke = useCallback(async () => {
    if (rel === null) return;
    // Confirmation handled via window.confirm (PermControl modal wired by #541/#542)
    if (!window.confirm(`Revoke relationship "${rel.type}"? This cannot be undone.`)) return;
    setMutating(true);
    setMutationError(null);
    setMutationDenial(null);
    try {
      const key = crypto.randomUUID();
      const updated = await deleteRelationship(rel.id, String(rel.etag), key);
      setRel(updated);
    } catch (err) {
      const msg =
        err instanceof RelationshipApiError ? err.message : "Revoke failed. Please retry.";
      setMutationError(msg);
      setMutationDenial(err instanceof RelationshipApiError ? toDenialDetails(err.reasons) : null);
    } finally {
      setMutating(false);
    }
  }, [rel]);

  // tUi("relationshipPanel.ui.viewImpact") now expands the bounded dependency walk inline (#542) instead of being a no-op.
  const handleViewImpact = useCallback(() => {
    setImpactExpanded((v) => !v);
  }, []);

  // Retry the walk ALONE: the relationship read succeeded, so re-reading it would be noise.
  const handleRetryImpact = useCallback(() => {
    if (rel === null) return;
    void fetchImpact(rel.id);
  }, [rel, fetchImpact]);

  // Navigate the inspector to another relationship (clicked inside the impact card). Reuses the
  // parent's focus callback — selecting a related relationship is exactly "focus this id".
  const handleSelectRelated = useCallback(
    (id: string) => {
      onViewImpact?.(id);
    },
    [onViewImpact],
  );

  // "View Evidence" scrolls to the in-panel tUi("relationshipPanel.ui.evidenceReferences") section. There is no
  // /evidence route in the app, and navigating away would destroy the Workspace window
  // context (see evidenceReferenceIds above), so the action stays inside the inspector.
  const evidenceSectionRef = useRef<HTMLDivElement | null>(null);
  const handleViewEvidence = useCallback(() => {
    evidenceSectionRef.current?.scrollIntoView?.({ block: "start" });
  }, []);

  // ─── Empty state (inspector-spec.md §"Empty state") ───────────────────────

  if (relationshipId === null) {
    // The Relationships window renders this panel directly (RelationshipsView has no host
    // InspectorPanel with default content), so an explicit empty state is required — otherwise
    // the entire right column is a blank surface on first open.
    return (
      <div className="tw-pad" data-testid="relationship-inspector-panel">
        <SectionLabel style={{ marginTop: 0 }}>
          {tUi("relationshipPanel.ui.relationship")}
        </SectionLabel>
        <div className="insp-empty" data-testid="inspector-empty">
          {tUi("relationshipPanel.ui.selectARelationshipFromThe")}
        </div>
        <div style={{ fontSize: 12, color: "var(--fg-muted)", marginTop: 4 }}>
          {tUi("relationshipPanel.ui.ifTheListIsEmpty")}
        </div>
      </div>
    );
  }

  const explainDenial = toDenialDetails(explain?.decision.reasons);
  const visibleDenial = explainDenial ?? mutationDenial;
  const showDenialSection =
    visibleDenial !== null &&
    (rel?.lifecycle === "blocked" || rel?.lifecycle === "revoked" || mutationDenial !== null);
  // KEIKO-0665: an id absent from activityMap is either "never reported" or "evicted for
  // capacity" (useRelationshipActivityStream.evictedIds) — distinguish them instead of always
  // silently falling back to the lifecycle-derived activity with no indication either way.
  const knownActivity = rel !== null ? activityMap.get(rel.id) : undefined;
  const activity =
    knownActivity ?? (rel !== null ? lifecycleToActivity(rel.lifecycle) : "inactive");
  const activityEvicted = knownActivity === undefined && rel !== null && evictedIds.has(rel.id);
  const throughputCount = rel !== null ? throughputMap.get(rel.id) : undefined;

  // ─── Aria-busy container while loading ────────────────────────────────────

  return (
    <div className="tw-pad" aria-busy={loading} data-testid="relationship-inspector-panel">
      {/* Error banner — shown even when prior state exists (inspector-spec.md §"Error state") */}
      {error !== null && (
        <div className="lk-alert" role="alert" aria-live="assertive">
          <span>{error}</span>
          <button
            type="button"
            className="lk-alert-retry"
            onClick={() => void fetchRel(relationshipId)}
          >
            {tUi("relationshipPanel.ui.retry")}
          </button>
        </div>
      )}

      {mutationError !== null && (
        <div className="lk-alert" role="alert" aria-live="assertive">
          <span>{mutationError}</span>
          <button type="button" className="lk-alert-retry" onClick={() => setMutationError(null)}>
            {tUi("relationshipPanel.ui.dismiss")}
          </button>
        </div>
      )}

      {/* Loading skeleton (500 ms threshold) */}
      {loading && showSkeleton && (
        <>
          <SectionLabel style={{ marginTop: 0 }}>
            {tUi("relationshipPanel.ui.relationship")}
          </SectionLabel>
          <SkeletonBlock lines={4} />
          <SkeletonBlock lines={3} />
        </>
      )}

      {/* Not-found / deleted empty state */}
      {!loading && error === null && rel === null && (
        <>
          <SectionLabel style={{ marginTop: 0 }}>
            {tUi("relationshipPanel.ui.relationship")}
          </SectionLabel>
          <div className="insp-empty" data-testid="inspector-not-found">
            {tUi("relationshipPanel.ui.thisRelationshipIsNoLonger")}
          </div>
          <div style={{ fontSize: 12, color: "var(--fg-muted)", marginTop: 4 }}>
            {tUi("relationshipPanel.ui.itMayHaveBeenDeleted")}
          </div>
          {onClearFocus !== undefined && (
            <button
              type="button"
              className="arun-btn"
              style={{ marginTop: 8 }}
              onClick={onClearFocus}
            >
              {tUi("relationshipPanel.ui.clearFocus")}
            </button>
          )}
        </>
      )}

      {/* Main inspector content — 10 sections in order */}
      {!loading && rel !== null && (
        <>
          {/* Section 1: Type and display name */}
          <SectionLabel style={{ marginTop: 0 }}>
            {tUi("relationshipPanel.ui.relationship")}
          </SectionLabel>
          <TypeSection rel={rel} />

          {/* Section 2: Source endpoint */}
          <EndpointSection
            label={tUi("relationshipPanel.ui.sourceEndpoint")}
            kind={rel.source.kind}
            id={rel.source.id}
          />

          {/* Section 3: Target endpoint */}
          <EndpointSection
            label={tUi("relationshipPanel.ui.targetEndpoint")}
            kind={rel.target.kind}
            id={rel.target.id}
          />

          {/* Section 4: Lifecycle status */}
          <LifecycleSection lifecycle={rel.lifecycle} />

          {/* Section 5: Activity */}
          <ActivitySection
            type={rel.type}
            lifecycle={rel.lifecycle}
            activity={activity}
            evicted={activityEvicted}
            throughputCount={throughputCount}
            animateBadges={animateBadges}
            highContrast={highContrast}
            transitions={explain?.lifecycle ?? []}
            densityMode={densityMode}
          />

          {/* Section 6: Authority status (verbatim) */}
          <AuthoritySection />

          {/* Section 7: Audit history */}
          <AuditSection
            auditRows={explain?.lifecycle ?? []}
            loading={false}
            error={null}
            onRetry={() => void fetchRel(relationshipId)}
            onLoadMore={() => {
              /* cursor pagination — #542 wires */
            }}
            hasMore={false}
          />

          {/* Section 8: Evidence references — scroll target for the "View Evidence" action */}
          <div ref={evidenceSectionRef}>
            <EvidenceSection rel={rel} />
          </div>

          {/* Section 9: Impact summary + bounded dependency walk (#542) */}
          {impactOrigin !== null && (
            <ImpactSection
              relationshipId={rel.id}
              forwardCount={forwardCount}
              reverseCount={reverseCount}
              outgoing={outgoingReport}
              incoming={incomingReport}
              origin={impactOrigin}
              impactError={impactError}
              onRetryImpact={handleRetryImpact}
              expanded={impactExpanded}
              onToggle={handleViewImpact}
              onSelectRelationship={handleSelectRelated}
            />
          )}

          {/* Section 10: Denial reason (conditional) */}
          {showDenialSection && visibleDenial !== null && (
            <DenialSection codes={visibleDenial.codes} messages={visibleDenial.messages} />
          )}

          {/* Action buttons */}
          <ActionRow
            rel={rel}
            onReconnect={handleReconnect}
            onArchive={handleArchive}
            onRevoke={() => void handleRevoke()}
            onViewImpact={handleViewImpact}
            onViewEvidence={handleViewEvidence}
            mutating={mutating}
          />
        </>
      )}
    </div>
  );
}
