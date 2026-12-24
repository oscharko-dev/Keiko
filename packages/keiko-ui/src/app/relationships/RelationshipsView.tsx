"use client";

import { useOptionalWidgetTranslate as useTranslate } from "@/lib/optional-widget-i18n";
// Issue #540 (Epic #532) — Relationships workspace surface.
//
// Rendered as the body of the singleton `relationships` Workspace window (registered in
// widgets/index.tsx, mirroring the Quality Intelligence hub from Epic #270). It is NOT a
// page route: the relationship surface lives inside the governed desktop like every other
// window, so it keeps the workspace context instead of navigating away.
//
// Filter / focus / density state is component-local (useState) — a window has no URL of its
// own, so the previous useSearchParams()/useRouter() URL model is replaced by in-memory
// state. Selection and filters survive while the window is open; closing the window resets
// them, which matches the singleton-tool lifecycle of QI, Settings, Inspector, etc.
//
// Layout:
//   • Compact toolbar: "+ New relationship" action (does not stretch — see button style)
//   • Left column: RelationshipListPanel (density-capped, filterable)
//   • Right column: RelationshipInspectorPanel (10 sections + impact/health surfaces)
//
// Keyboard shortcuts (window-scoped, ignored while typing in a field):
//   Escape → clear focus
//
// No new third-party dependency. No new @keyframes. No new CSS variables.

import { useCallback, useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import type {
  DensityMode,
  RelationshipFilters,
} from "../components/desktop/widgets/panels/RelationshipListPanel";
import { RelationshipListPanel } from "../components/desktop/widgets/panels/RelationshipListPanel";
import { RelationshipInspectorPanel } from "../components/desktop/widgets/panels/RelationshipInspectorPanel";
import { useRelationshipActivityStream } from "../components/desktop/widgets/panels/useRelationshipActivityStream";
import { RelationshipHealthPanel } from "../components/desktop/widgets/panels/RelationshipHealthPanel";
import { RelationshipCreateDialog } from "../components/desktop/modals/RelationshipCreateDialog";

import type { ApiRelationship } from "./api";

const EMPTY_FILTERS: RelationshipFilters = {};

// ─── Component ─────────────────────────────────────────────────────────────────

export function RelationshipsView(): ReactNode {
  const t = useTranslate();
  const { activityMap, evictedIds, throughputMap, animate } = useRelationshipActivityStream();
  const [highContrast, setHighContrast] = useState(false);

  // ─── Component-local view state (no URL; this is a Workspace window) ──────
  const [filters, setFilters] = useState<RelationshipFilters>(EMPTY_FILTERS);
  const selectedId = filters.relFocus;
  // Fallback "minimal" matches the list panel's first-load default (visual-density-
  // rules.md: density defaults to minimal) — the inspector used to assume "standard"
  // until the first density click, diverging from the list (uiux-fix F046 C395).
  const densityMode: DensityMode = (filters.relDensity as DensityMode | undefined) ?? "minimal";

  // ─── Create dialog ───────────────────────────────────────────────────────
  const [createDialogOpen, setCreateDialogOpen] = useState(false);
  const createButtonRef = useRef<HTMLButtonElement | null>(null);
  const restoreCreateButtonFocusRef = useRef(false);

  // Root container — Escape is bound here, NOT on window (WCAG 2.1.4: shortcuts
  // active only while focus is inside the Relationships window).
  const rootRef = useRef<HTMLDivElement | null>(null);

  // ─── Graph health view (#542) — replaces the inspector pane while active. ──
  const [showHealth, setShowHealth] = useState(false);

  // ─── State writes ────────────────────────────────────────────────────────

  const applyFilters = useCallback((newParams: Partial<RelationshipFilters>) => {
    setFilters((prev) => {
      // Merge immutably (RelationshipFilters is readonly), then drop empty/undefined keys so the
      // panels treat "no filter" identically to the prior URL-absent state.
      const merged: Record<string, string | undefined> = { ...prev, ...newParams };
      const next: Record<string, string> = {};
      for (const [k, v] of Object.entries(merged)) {
        if (v !== undefined && v !== "") next[k] = v;
      }
      return next as RelationshipFilters;
    });
  }, []);

  const handleSelect = useCallback(
    (id: string) => {
      applyFilters({ relFocus: id });
    },
    [applyFilters],
  );

  const handleClearFocus = useCallback(() => {
    applyFilters({ relFocus: undefined });
  }, [applyFilters]);

  const handleViewImpact = useCallback(
    (id: string) => {
      applyFilters({ relFocus: id });
    },
    [applyFilters],
  );

  const handleCreateClose = useCallback(
    (created: ApiRelationship | null) => {
      restoreCreateButtonFocusRef.current = true;
      setCreateDialogOpen(false);
      if (created !== null) {
        // Select the newly created relationship in the inspector.
        applyFilters({ relFocus: created.id });
      }
    },
    [applyFilters],
  );

  useEffect(() => {
    if (createDialogOpen || !restoreCreateButtonFocusRef.current) return;
    restoreCreateButtonFocusRef.current = false;
    createButtonRef.current?.focus();
  }, [createDialogOpen]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const mediaQuery = window.matchMedia("(prefers-contrast: more)");
    const syncHighContrast = (matches: boolean) => {
      setHighContrast(matches);
    };
    syncHighContrast(mediaQuery.matches);
    const handleChange = (event: MediaQueryListEvent) => {
      syncHighContrast(event.matches);
    };
    mediaQuery.addEventListener("change", handleChange);
    return () => mediaQuery.removeEventListener("change", handleChange);
  }, []);

  // ─── Window-scoped keyboard shortcuts ─────────────────────────────────────
  // Escape clears focus. The filter-input '/' shortcut is handled inside
  // RelationshipListPanel. Shortcuts are suppressed while a field is focused.
  // Bound to the container (not window): a window listener cleared the selection
  // even when Escape was pressed in a completely different desktop window.

  useEffect(() => {
    const el = rootRef.current;
    if (el === null) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement;
      const inInput =
        target.tagName === "INPUT" ||
        target.tagName === "TEXTAREA" ||
        target.tagName === "SELECT" ||
        target.isContentEditable;
      if (inInput) return;
      if (e.key === "Escape") {
        if (createDialogOpen) return; // let the dialog handle it
        // Same modal guard as the list panel — Escape in a modal must not have
        // side effects on the selection behind it.
        if (document.querySelector('[role="dialog"][aria-modal="true"]') !== null) return;
        handleClearFocus();
      }
    };
    el.addEventListener("keydown", handleKeyDown);
    return () => el.removeEventListener("keydown", handleKeyDown);
  }, [createDialogOpen, handleClearFocus]);

  return (
    <>
      {createDialogOpen && <RelationshipCreateDialog onClose={handleCreateClose} />}

      <div
        ref={rootRef}
        style={{
          display: "flex",
          flexDirection: "column",
          height: "100%",
          overflow: "hidden",
          background: "var(--bg)",
        }}
      >
        {/* Compact toolbar — the window frame already shows the "Relationships" title. */}
        <header
          style={{
            display: "flex",
            alignItems: "center",
            gap: 8,
            padding: "6px 12px",
            borderBottom: "1px solid var(--line)",
            flexShrink: 0,
          }}
        >
          <button
            type="button"
            className="arun-btn"
            onClick={() => setShowHealth((v) => !v)}
            aria-pressed={showHealth}
            aria-label={t("relationships.health.toggleAria")}
            style={{ flex: "0 0 auto", minHeight: 24, marginRight: "auto" }}
          >
            {showHealth ? t("relationships.health.hide") : t("relationships.health.show")}
          </button>
          <button
            ref={createButtonRef}
            type="button"
            className="arun-btn primary"
            onClick={() => setCreateDialogOpen(true)}
            aria-label={t("relationships.create.aria")}
            // Override .arun-btn.primary { flex: 1 } so the action stays compact in this toolbar.
            style={{ flex: "0 0 auto", minWidth: 24, minHeight: 24 }}
          >
            {t("relationships.create.button")}
          </button>
        </header>

        {/* Two-column body */}
        <div style={{ display: "flex", flex: 1, overflow: "hidden" }}>
          <div
            style={{
              // Half at most, so a narrow window leaves the inspector room for its text.
              flex: "0 0 min(280px, 50%)",
              borderRight: "1px solid var(--line)",
              overflowY: "auto",
            }}
          >
            <RelationshipListPanel
              filters={filters}
              selectedId={selectedId}
              onSelect={handleSelect}
              onFilterChange={applyFilters}
              activityMap={activityMap}
              evictedIds={evictedIds}
              throughputMap={throughputMap}
              animateBadges={animate}
              highContrast={highContrast}
            />
          </div>

          <div style={{ flex: 1, minWidth: 0, overflowY: "auto", overflowWrap: "anywhere" }}>
            {showHealth ? (
              <RelationshipHealthPanel
                onSelectRelationship={(id) => {
                  setShowHealth(false);
                  handleSelect(id);
                }}
              />
            ) : (
              <RelationshipInspectorPanel
                relationshipId={selectedId ?? null}
                densityMode={densityMode}
                onClearFocus={handleClearFocus}
                onViewImpact={handleViewImpact}
                activityMap={activityMap}
                evictedIds={evictedIds}
                throughputMap={throughputMap}
                animateBadges={animate}
                highContrast={highContrast}
              />
            )}
          </div>
        </div>
      </div>
    </>
  );
}
