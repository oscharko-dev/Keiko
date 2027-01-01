// Issue #540 (Epic #532) — RelationshipListPanel unit tests
//
// Covers:
//   • Loading state: aria-label="Loading relationships" present while fetching
//   • Empty state: data-testid="list-empty" (class="insp-empty") rendered when no results
//   • Error state: server error message shown verbatim in lk-alert
//   • Density caps: API called with correct limit per density mode
//     — Minimal ≤ 5, Standard ≤ 25, Dense ≤ 512
//   • Density switcher: aria-pressed matches active density
//   • Item selection: clicking a row button calls onSelect with the id
//   • Keyboard: Enter on row button calls onSelect
//   • Filter input change calls onFilterChange (250ms debounce)
//   • Density change calls onFilterChange with relDensity
//   • Truncation footer: "Showing first…" text when truncated=true
//   • aria-live="polite" region present for filter announcements
//   • axe-core PASS on empty state

import { I18N_STORAGE_KEY, I18nProvider, loadLocaleMessages } from "@/lib/i18n";
import { loadOptionalWidgetMessages } from "@/lib/optional-widget-i18n";
import { render, screen, fireEvent, waitFor, within } from "@testing-library/react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { axe, toHaveNoViolations } from "jest-axe";
import { RELATIONSHIP_QUERY_BOUNDS } from "@oscharko-dev/keiko-contracts/runtime/relationships";
import { RelationshipListPanel } from "./RelationshipListPanel";
import type { RelationshipFilters } from "./RelationshipListPanel";

expect.extend(toHaveNoViolations);

// ─── Mock the BFF client ───────────────────────────────────────────────────────

vi.mock("../../../../relationships/api.js", () => ({
  listRelationships: vi.fn(),
  RelationshipApiError: class RelationshipApiError extends Error {
    readonly code: string;
    readonly status: number;
    readonly reasons: readonly unknown[];
    constructor(code: string, message: string, status: number, reasons: readonly unknown[] = []) {
      super(message);
      this.code = code;
      this.status = status;
      this.reasons = reasons;
    }
  },
}));

import { listRelationships, RelationshipApiError } from "../../../../relationships/api";

const mockListRelationships = vi.mocked(listRelationships);

// ─── Helpers ───────────────────────────────────────────────────────────────────

// GEN-UI-A11Y-012 — this pin asserts the ACCESSIBILITY TREE, not the markup. It was written
// against role="list"/role="listitem" divs; #2721 moved the surface to native <ul>/<li>.
// Querying the COMPUTED role keeps the original guarantee (a tag query would pass on an <li>
// that is not exposed as a list item at all), and the tagName assertion adds the native-element
// guarantee on top. Strengthened, never relaxed — AGENTS.md §7.
function listItemsOf(container: HTMLElement): readonly HTMLElement[] {
  const items = within(container).queryAllByRole("listitem");
  for (const item of items) expect(item.tagName).toBe("LI");
  return items;
}

function listOf(container: HTMLElement): HTMLElement {
  const list = within(container).getByRole("list");
  expect(list.tagName).toBe("UL");
  return list;
}

function makeRelationship(id: string) {
  return {
    id,
    schemaVersion: "1",
    workspaceId: "ws-1",
    type: "reads-context" as const,
    source: { kind: "workflow-run" as const, id: `src-${id}` },
    target: { kind: "memory" as const, id: `tgt-${id}` },
    lifecycle: "active" as const,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    etag: 1,
  };
}

const defaultFilters: RelationshipFilters = {};

function renderPanel(
  overrides: Partial<{
    filters: RelationshipFilters;
    selectedId: string;
    onSelect: (id: string) => void;
    onFilterChange: (p: Partial<RelationshipFilters>) => void;
    activityMap: ReadonlyMap<
      string,
      import("@oscharko-dev/keiko-contracts").RelationshipActivityState
    >;
    evictedIds: ReadonlySet<string>;
    throughputMap: ReadonlyMap<string, number>;
    animateBadges: boolean;
    highContrast: boolean;
  }> = {},
) {
  const onSelect = overrides.onSelect ?? vi.fn();
  const onFilterChange = overrides.onFilterChange ?? vi.fn();
  return {
    onSelect,
    onFilterChange,
    ...render(
      <RelationshipListPanel
        filters={overrides.filters ?? defaultFilters}
        selectedId={overrides.selectedId}
        onSelect={onSelect}
        onFilterChange={onFilterChange}
        {...(overrides.activityMap !== undefined ? { activityMap: overrides.activityMap } : {})}
        {...(overrides.evictedIds !== undefined ? { evictedIds: overrides.evictedIds } : {})}
        {...(overrides.throughputMap !== undefined
          ? { throughputMap: overrides.throughputMap }
          : {})}
        {...(overrides.animateBadges !== undefined
          ? { animateBadges: overrides.animateBadges }
          : {})}
        {...(overrides.highContrast !== undefined ? { highContrast: overrides.highContrast } : {})}
      />,
    ),
  };
}

// ─── Tests ─────────────────────────────────────────────────────────────────────

describe("RelationshipListPanel", () => {
  beforeEach(() => {
    mockListRelationships.mockReset();
    window.localStorage.clear();
  });

  afterEach(() => {
    localStorage.removeItem(I18N_STORAGE_KEY);
    vi.clearAllMocks();
  });

  describe("loading state", () => {
    it("shows 'Loading…' as a role=status live region while fetching", async () => {
      // uiux-fix F046 C392: aria-label on a generic div is prohibited ARIA and was
      // ignored by screen readers — the visible text must live in a role="status" region.
      mockListRelationships.mockReturnValue(new Promise(() => undefined));
      renderPanel();
      await waitFor(() => {
        expect(screen.getByRole("status").textContent).toMatch(/loading/i);
      });
    });

    it("keeps the stale list mounted (aria-busy) during a refetch instead of swapping to 'Loading…'", async () => {
      // uiux-fix F046 C289: fetchItems re-runs on every density click and debounced filter
      // keystroke; unmounting the list for a full-panel "Loading…" row jumped the layout
      // and lost the scroll position. Stale-while-revalidate: rows stay, aria-busy signals.
      const rel = makeRelationship("rel-swr");
      mockListRelationships.mockResolvedValue({
        entries: [rel],
        truncated: false,
        nextCursor: null,
      });
      const { container } = renderPanel({ filters: { relDensity: "standard" } });
      await waitFor(() => {
        expect(listItemsOf(container).length).toBeGreaterThan(0);
      });
      // Second fetch (density click) never resolves — the panel is mid-refetch.
      mockListRelationships.mockReturnValue(new Promise(() => undefined));
      fireEvent.click(screen.getByRole("button", { name: /dense/i }));
      await waitFor(() => {
        expect(listOf(container).getAttribute("aria-busy")).toBe("true");
      });
      expect(listItemsOf(container).length).toBeGreaterThan(0);
      // No full-panel "Loading…" swap (the edge badge has its own role=status, so query by text).
      expect(screen.queryByText(/^loading…$/i)).toBeNull();
    });
  });

  it("offers a localized next action in German on an empty graph", async () => {
    mockListRelationships.mockResolvedValue({ entries: [], truncated: false, nextCursor: null });
    await Promise.all([loadLocaleMessages("de"), loadOptionalWidgetMessages("de")]);
    localStorage.setItem(I18N_STORAGE_KEY, "de");
    render(
      <I18nProvider>
        <RelationshipListPanel
          filters={defaultFilters}
          selectedId={undefined}
          onSelect={vi.fn()}
          onFilterChange={vi.fn()}
        />
      </I18nProvider>,
    );
    expect(await screen.findByTestId("list-empty")).toHaveTextContent("Keine aktiven Beziehungen");
    await waitFor(() =>
      expect(screen.getByTestId("list-empty")).not.toHaveTextContent(/No active relationships/iu),
    );
  });

  describe("empty state", () => {
    it("renders data-testid=list-empty when no results", async () => {
      mockListRelationships.mockResolvedValue({
        entries: [],
        truncated: false,
        nextCursor: null,
      });
      const { container } = renderPanel();
      await waitFor(() => {
        expect(container.querySelector("[data-testid='list-empty']")).not.toBeNull();
      });
    });
  });

  describe("error state", () => {
    // #543 hardening: the list panel surfaces a RelationshipApiError message verbatim; a plain Error
    // maps to generic copy. Assert the verbatim path with a role-based query (robust to the alert's
    // internal span/button layout).
    it("surfaces server error message verbatim in lk-alert", async () => {
      mockListRelationships.mockRejectedValue(
        new RelationshipApiError("relationship/upstream", "Server error: upstream timeout", 504),
      );
      renderPanel();
      await waitFor(() => {
        expect(screen.getByRole("alert").textContent).toContain("upstream timeout");
      });
    });
  });

  describe("density caps", () => {
    it.each([
      { title: "Minimal density: API called with limit ≤ 5", density: "minimal", limit: 5 },
      { title: "Standard density: API called with limit ≤ 25", density: "standard", limit: 25 },
      {
        title: "Dense density: API called with limit ≤ the server's accepted maximum",
        density: "dense",
        limit: RELATIONSHIP_QUERY_BOUNDS.listLimitMax,
      },
    ] as const)("$title", async ({ density, limit }) => {
      mockListRelationships.mockResolvedValue({
        entries: [],
        truncated: false,
        nextCursor: null,
      });
      renderPanel({ filters: { relDensity: density } });
      await waitFor(() => expect(mockListRelationships).toHaveBeenCalled());
      const call = mockListRelationships.mock.calls[0];
      expect(call?.[0]?.limit ?? 0).toBeLessThanOrEqual(limit);
    });

    // P0 pin: `dense` shipped the blueprint's 512-edge cap as the REQUEST limit against a
    // 256-entry server cap, so every Dense fetch came back 400
    // relationship/bounded-query-exceeded — and because the choice is persisted, the window
    // stayed broken across reopens. The bound is read from the contract, never restated here.
    it.each(["minimal", "standard", "dense"] as const)(
      "%s density requests a limit inside the range the server accepts",
      async (density) => {
        mockListRelationships.mockResolvedValue({
          entries: [],
          truncated: false,
          nextCursor: null,
        });
        renderPanel({ filters: { relDensity: density } });
        await waitFor(() => expect(mockListRelationships).toHaveBeenCalled());
        const limit = mockListRelationships.mock.calls[0]?.[0]?.limit ?? 0;
        expect(limit).toBeGreaterThan(0);
        expect(limit).toBeLessThanOrEqual(RELATIONSHIP_QUERY_BOUNDS.listLimitMax);
      },
    );
  });

  describe("recovery from a rejected query", () => {
    it("offers a reset that clears the persisted density and the filters", async () => {
      window.localStorage.setItem("keiko.relationships.density", "dense");
      mockListRelationships.mockRejectedValue(
        new RelationshipApiError(
          "relationship/bounded-query-exceeded",
          'Query "limit" exceeds the hard cap.',
          400,
        ),
      );
      const { onFilterChange } = renderPanel({
        filters: { relDensity: "dense", relType: "reads-context" },
      });
      const alert = await screen.findByRole("alert");
      fireEvent.click(within(alert).getByRole("button", { name: /reset to defaults/i }));
      // The persisted override is what made the broken state survive a reopen.
      expect(window.localStorage.getItem("keiko.relationships.density")).toBeNull();
      expect(onFilterChange).toHaveBeenCalledWith({
        relDensity: undefined,
        relType: undefined,
        relActivity: undefined,
        relLifecycle: undefined,
        relSrcKind: undefined,
        relTgtKind: undefined,
      });
      await waitFor(() => {
        expect(screen.getByRole("button", { name: /minimal/i }).getAttribute("aria-pressed")).toBe(
          "true",
        );
      });
    });
  });

  describe("density switcher aria-pressed", () => {
    it("minimal button has aria-pressed=true when density is minimal", async () => {
      mockListRelationships.mockResolvedValue({
        entries: [],
        truncated: false,
        nextCursor: null,
      });
      renderPanel({ filters: { relDensity: "minimal" } });
      await waitFor(() => {
        const btn = screen.getByRole("button", { name: /minimal/i });
        expect(btn.getAttribute("aria-pressed")).toBe("true");
      });
    });

    it("standard button has aria-pressed=false when density is minimal", async () => {
      mockListRelationships.mockResolvedValue({
        entries: [],
        truncated: false,
        nextCursor: null,
      });
      renderPanel({ filters: { relDensity: "minimal" } });
      await waitFor(() => {
        const btn = screen.getByRole("button", { name: /^standard$/i });
        expect(btn.getAttribute("aria-pressed")).toBe("false");
      });
    });
  });

  describe("item selection", () => {
    it("calls onSelect when a list item button is clicked", async () => {
      const rel = makeRelationship("rel-001");
      mockListRelationships.mockResolvedValue({
        entries: [rel],
        truncated: false,
        nextCursor: null,
      });
      const { onSelect, container } = renderPanel();
      // Row buttons are inside the <li> elements of the relationship list
      await waitFor(() => {
        const listItems = listItemsOf(container);
        expect(listItems.length).toBeGreaterThan(0);
      });
      const listItems = listItemsOf(container);
      const rowBtn = listItems[0]?.querySelector("button");
      expect(rowBtn).not.toBeNull();
      fireEvent.click(rowBtn as HTMLElement);
      expect(onSelect).toHaveBeenCalledWith("rel-001");
    });

    it("Enter key on list row button calls onSelect", async () => {
      const rel = makeRelationship("rel-002");
      mockListRelationships.mockResolvedValue({
        entries: [rel],
        truncated: false,
        nextCursor: null,
      });
      const { onSelect, container } = renderPanel();
      await waitFor(() => {
        expect(listItemsOf(container).length).toBeGreaterThan(0);
      });
      const listItems = listItemsOf(container);
      const rowBtn = listItems[0]?.querySelector("button");
      expect(rowBtn).not.toBeNull();
      fireEvent.keyDown(rowBtn as HTMLElement, { key: "Enter" });
      expect(onSelect).toHaveBeenCalledWith("rel-002");
    });
  });

  describe("row badge is presentational (GEN-UI-A11Y-012)", () => {
    it("does not nest a role=status / aria-live region inside the interactive row button", async () => {
      const rel = makeRelationship("rel-status");
      mockListRelationships.mockResolvedValue({
        entries: [rel],
        truncated: false,
        nextCursor: null,
      });
      const { container } = renderPanel({
        activityMap: new Map([["rel-status", "processing"]]),
      });
      await waitFor(() => {
        expect(listItemsOf(container).length).toBeGreaterThan(0);
      });
      const rowBtn = listItemsOf(container)[0]?.querySelector("button.rel-row") ?? null;
      expect(rowBtn).not.toBeNull();
      // The nested badge must NOT be a live region inside the button. <output> is covered
      // explicitly: it carries role=status and aria-live=polite implicitly, so neither
      // attribute selector alone would catch one (#2721).
      expect(rowBtn?.querySelector('[role="status"], output')).toBeNull();
      expect(rowBtn?.querySelector('[aria-live="polite"], output')).toBeNull();
      // The badge wrapper is hidden from the accessibility tree instead.
      expect(rowBtn?.querySelector(".rb-edge-badge")?.getAttribute("aria-hidden")).toBe("true");
    });

    it("folds the current activity label into the row button aria-label", async () => {
      const rel = makeRelationship("rel-activity-label");
      mockListRelationships.mockResolvedValue({
        entries: [rel],
        truncated: false,
        nextCursor: null,
      });
      const { container } = renderPanel({
        activityMap: new Map([["rel-activity-label", "processing"]]),
      });
      await waitFor(() => {
        expect(listItemsOf(container).length).toBeGreaterThan(0);
      });
      const rowBtn = listItemsOf(container)[0]?.querySelector("button.rel-row") ?? null;
      expect(rowBtn?.getAttribute("aria-label")).toContain("activity: Processing");
    });

    // KEIKO-0665: an id absent from activityMap used to always resolve through
    // lifecycleToActivity with no way to tell "never reported" apart from "evicted for
    // capacity" — this pins the visible, distinguishable "tracking limit reached" state.
    it("renders a distinguishable tracking-limit-reached state for an evicted id", async () => {
      const rel = makeRelationship("rel-evicted");
      mockListRelationships.mockResolvedValue({
        entries: [rel],
        truncated: false,
        nextCursor: null,
      });
      const { container } = renderPanel({
        // Not present in activityMap — resolveRelationshipActivity must fall back through
        // lifecycleToActivity, but since the id IS in evictedIds it must render distinguishably.
        evictedIds: new Set(["rel-evicted"]),
      });
      await waitFor(() => {
        expect(listItemsOf(container).length).toBeGreaterThan(0);
      });
      expect(screen.getByText("tracking limit reached")).toBeInTheDocument();
      const rowBtn = listItemsOf(container)[0]?.querySelector("button.rel-row") ?? null;
      expect(rowBtn?.getAttribute("aria-label")).toContain("tracking limit reached");
    });

    it("does not render the tracking-limit-reached state for an id simply never reported", async () => {
      const rel = makeRelationship("rel-never-reported");
      mockListRelationships.mockResolvedValue({
        entries: [rel],
        truncated: false,
        nextCursor: null,
      });
      const { container } = renderPanel({ evictedIds: new Set() });
      await waitFor(() => {
        expect(listItemsOf(container).length).toBeGreaterThan(0);
      });
      expect(screen.queryByText("tracking limit reached")).not.toBeInTheDocument();
    });
  });

  describe("activity stream wiring", () => {
    it("uses live activity and throughput state for rendered badges", async () => {
      const rel = makeRelationship("rel-live");
      mockListRelationships.mockResolvedValue({
        entries: [rel],
        truncated: false,
        nextCursor: null,
      });
      const { container } = renderPanel({
        activityMap: new Map([["rel-live", "high-throughput"]]),
        throughputMap: new Map([["rel-live", 73]]),
        animateBadges: false,
        highContrast: true,
      });
      await waitFor(() => {
        expect(container.querySelector('[data-activity-state="high-throughput"]')).not.toBeNull();
      });
      expect(screen.getByText("High throughput (73)")).toBeDefined();
    });

    it("renders a stateful overflow aggregate instead of generic text", async () => {
      const entries = Array.from({ length: 27 }, (_, i) => makeRelationship(`rel-${i}`));
      mockListRelationships.mockResolvedValue({
        entries,
        truncated: false,
        nextCursor: null,
      });
      renderPanel({
        filters: { relDensity: "dense" },
        activityMap: new Map([
          ["rel-25", "processing"],
          ["rel-26", "blocked"],
        ]),
      });
      await waitFor(() => {
        expect(screen.getByTestId("animation-cap-aggregate")).toBeDefined();
      });
      expect(screen.getByTestId("animation-cap-aggregate").textContent).toContain(
        "+2 more: 1 processing relationship, 1 blocked relationship",
      );
      expect(screen.getByTestId("animation-cap-aggregate").textContent).not.toContain(
        "+2 more relationships",
      );
    });

    // #2723 (S1301): formatActivityLabel's "high-throughput" branch — the default fallback
    // branch is already exercised above by "processing"/"blocked" overflow activities.
    it("labels a high-throughput overflow relationship in the aggregate", async () => {
      const entries = Array.from({ length: 26 }, (_, i) => makeRelationship(`rel-${i}`));
      mockListRelationships.mockResolvedValue({
        entries,
        truncated: false,
        nextCursor: null,
      });
      renderPanel({
        filters: { relDensity: "dense" },
        activityMap: new Map([["rel-25", "high-throughput"]]),
      });
      await waitFor(() => {
        expect(screen.getByTestId("animation-cap-aggregate")).toBeDefined();
      });
      expect(screen.getByTestId("animation-cap-aggregate").textContent).toContain(
        "+1 more: 1 high-throughput relationship",
      );
    });
  });

  describe("filter → URL params", () => {
    it("typing in filter input calls onFilterChange after debounce", async () => {
      mockListRelationships.mockResolvedValue({
        entries: [],
        truncated: false,
        nextCursor: null,
      });
      const onFilterChange = vi.fn();
      renderPanel({ onFilterChange });
      // The type filter is a combobox: input + datalist of valid relationship types (F026 C071)
      const input = screen.getByRole("combobox", { name: /filter by type/i });
      fireEvent.change(input, { target: { value: "reads" } });
      // 250ms debounce
      await waitFor(
        () => {
          expect(onFilterChange).toHaveBeenCalled();
        },
        { timeout: 500 },
      );
    });

    it("clicking a density button changes active density and propagates relDensity", async () => {
      // uiux-fix F046 C395: changeDensity must also call onFilterChange({ relDensity }) so the
      // parent view (and through it the inspector's transitionCap) follows the same mode — the
      // switch previously changed only the list half of the surface.
      mockListRelationships.mockResolvedValue({
        entries: [],
        truncated: false,
        nextCursor: null,
      });
      const { onFilterChange } = renderPanel({ filters: { relDensity: "standard" } });
      await waitFor(() => {
        expect(screen.getByRole("button", { name: /minimal/i })).toBeDefined();
      });
      // Before click: standard is aria-pressed=true
      expect(screen.getByRole("button", { name: /^standard$/i }).getAttribute("aria-pressed")).toBe(
        "true",
      );
      fireEvent.click(screen.getByRole("button", { name: /minimal/i }));
      // After click: minimal should become aria-pressed=true
      await waitFor(() => {
        expect(screen.getByRole("button", { name: /minimal/i }).getAttribute("aria-pressed")).toBe(
          "true",
        );
      });
      expect(onFilterChange).toHaveBeenCalledWith({ relDensity: "minimal" });
    });

    it("resyncs density and type filter when URL-backed props change", async () => {
      mockListRelationships.mockResolvedValue({
        entries: [],
        truncated: false,
        nextCursor: null,
      });
      const onFilterChange = vi.fn();
      const view = render(
        <RelationshipListPanel
          filters={{ relDensity: "minimal", relType: "reads-context" }}
          onFilterChange={onFilterChange}
          onSelect={vi.fn()}
        />,
      );
      await waitFor(() => expect(mockListRelationships).toHaveBeenCalled());
      expect(screen.getByRole("button", { name: /minimal/i }).getAttribute("aria-pressed")).toBe(
        "true",
      );
      expect(screen.getByRole("combobox", { name: /filter by type/i })).toHaveValue(
        "reads-context",
      );

      view.rerender(
        <RelationshipListPanel
          filters={{ relDensity: "dense", relType: "produces-evidence" }}
          onFilterChange={onFilterChange}
          onSelect={vi.fn()}
        />,
      );

      await waitFor(() => {
        expect(screen.getByRole("button", { name: /dense/i }).getAttribute("aria-pressed")).toBe(
          "true",
        );
      });
      expect(screen.getByRole("combobox", { name: /filter by type/i })).toHaveValue(
        "produces-evidence",
      );
      const lastCall = mockListRelationships.mock.calls.at(-1);
      // The resynced density must change the REQUESTED limit — expressed as the contract's
      // accepted maximum, not as the blueprint's 512 render cap, which the server rejects.
      expect(lastCall?.[0]?.limit).toBe(RELATIONSHIP_QUERY_BOUNDS.listLimitMax);
    });
  });

  describe("truncation footer", () => {
    it("shows 'Showing first' text in footer when truncated=true", async () => {
      const entries = Array.from({ length: 5 }, (_, i) => makeRelationship(`trunc-${i}`));
      mockListRelationships.mockResolvedValue({
        entries,
        truncated: true,
        nextCursor: null,
      });
      const { container } = renderPanel();
      await waitFor(() => {
        // The visible truncation note renders the filterAnnouncement text. It must NOT
        // reuse class="footer" (the 46px app-shell footer bar — uiux-fix F026 C041) and
        // must not fabricate a total the API never reported (C115).
        const note = container.querySelector("[data-testid='list-truncation-note']");
        expect(note).not.toBeNull();
        expect(note?.textContent).toMatch(/showing first/i);
        expect(note?.textContent).toMatch(/more available/i);
        expect(note?.textContent).not.toMatch(/of \d+/i);
        expect(note?.classList.contains("footer")).toBe(false);
      });
    });
  });

  describe("aria-live filter announcement", () => {
    it("visually-hidden aria-live=polite region is present", async () => {
      mockListRelationships.mockResolvedValue({
        entries: [],
        truncated: false,
        nextCursor: null,
      });
      const { container } = renderPanel();
      await waitFor(() => {
        const live = container.querySelector("[aria-live='polite']");
        expect(live).not.toBeNull();
      });
    });
  });

  describe("modal keyboard containment", () => {
    it("does not let the slash shortcut focus the list filter while an aria-modal dialog is open", async () => {
      mockListRelationships.mockResolvedValue({
        entries: [],
        truncated: false,
        nextCursor: null,
      });
      renderPanel();
      await waitFor(() => {
        expect(screen.getByRole("combobox", { name: /filter by type/i })).toBeDefined();
      });

      const modal = document.createElement("div");
      modal.setAttribute("role", "dialog");
      modal.setAttribute("aria-modal", "true");
      document.body.appendChild(modal);

      try {
        // Shortcuts are panel-scoped (F026 C039): fire from inside the panel container —
        // the modal guard must still suppress the slash shortcut.
        fireEvent.keyDown(screen.getByTestId("relationship-list-panel"), { key: "/" });
        expect(document.activeElement).not.toBe(
          screen.getByRole("combobox", { name: /filter by type/i }),
        );
      } finally {
        modal.remove();
      }
    });
  });

  describe("panel-scoped shortcuts (WCAG 2.1.4)", () => {
    it("slash focuses the filter from inside the panel but NOT from a window keydown", async () => {
      mockListRelationships.mockResolvedValue({
        entries: [],
        truncated: false,
        nextCursor: null,
      });
      renderPanel();
      const filterInput = await screen.findByRole("combobox", {
        name: /filter by type/i,
      });

      // Single-character shortcuts must not fire app-wide while the window is merely
      // open in the background (uiux-fix F026 C039).
      fireEvent.keyDown(window, { key: "/" });
      await waitFor(() => expect(document.activeElement).not.toBe(filterInput));

      fireEvent.keyDown(screen.getByTestId("relationship-list-panel"), { key: "/" });
      await waitFor(() => expect(document.activeElement).toBe(filterInput));
    });
  });

  describe("accessibility (axe-core)", () => {
    it("passes axe on empty state", async () => {
      mockListRelationships.mockResolvedValue({
        entries: [],
        truncated: false,
        nextCursor: null,
      });
      const { container } = renderPanel();
      await waitFor(() =>
        expect(container.querySelector("[data-testid='list-empty']")).not.toBeNull(),
      );
      const results = await axe(container);
      expect(results).toHaveNoViolations();
    });
  });
});
