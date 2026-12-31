"use client";

import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Icons } from "../Icons";
import { useTranslate, type I18nTranslate } from "@/lib/i18n";
import type { ChatConnectedScope } from "@/lib/types";
import { connectedScopeFullPath } from "../connectedScopePresentation";
import { restoredConnectionScope, resolvedFilesRoot } from "../hooks/workspaceActions";
import { connPath, relLabel, englishConnectionTranslate } from "./connectionUtils";
import type { AppWindow, Connection, ConnectingState } from "./types";
import type { WorkspaceApi } from "../hooks/useWorkspace.types";
import { useChatWindowRuntimes, type ChatWindowRuntimeTarget } from "./chatWindowActivity";
import { clearParticles, emitParticles, samplePath } from "./connectionParticles";
import { useConnectionDeliveries, type DeliveringEdge } from "./useConnectionDeliveries";
import styles from "./ConnectionFlow.module.css";

const FlowIcon = Icons.fwd;

// PascalCase aliases so the JSX tag itself signals "component", not member access (S6770).
const GitIcon = Icons.git;

interface ConnectionsLayerProps {
  readonly wins: readonly AppWindow[];
  readonly conns: readonly Connection[];
  readonly connecting: ConnectingState | null;
  readonly api: WorkspaceApi;
}

type FlowIntensity = "light" | "heavy";

const HEAVY_PASSAGES = 4;

function intensityOf(delivery: DeliveringEdge | undefined): FlowIntensity {
  return (delivery?.at(-1)?.passages ?? 0) >= HEAVY_PASSAGES ? "heavy" : "light";
}

export interface ResolvedConn {
  readonly c: Connection;
  readonly d: string;
  readonly mid: { readonly x: number; readonly y: number };
  readonly label: string;
  readonly scope?: ChatConnectedScope | null;
  // True when this is a chat↔data-source edge (a grounding/data channel), so it can light up while
  // the connected chat is exchanging data with the source. Pure links (e.g. keiko↔agents) do not.
  readonly dataChannel: boolean;
  readonly chatWindowId: string | undefined;
}

function connectionMetadataLabel(item: ResolvedConn, t: I18nTranslate): string {
  const parts = [t("connection.metadata", { label: item.label })];
  const path = item.scope == null ? undefined : connectedScopeFullPath(item.scope);
  if (path !== undefined) parts.push(t("connection.path", { value: path }));
  else if (item.scope === undefined && item.c.boundRoot !== undefined)
    parts.push(t("connection.root", { value: item.c.boundRoot }));
  if (item.c.boundConnectorKind !== undefined && item.c.boundConnectorId !== undefined) {
    parts.push(
      t("connection.knowledge", {
        value: `${item.c.boundConnectorKind} ${item.c.boundConnectorId}`,
      }),
    );
  }
  return parts.join("\n");
}

export interface ConnectionPresentation {
  readonly t?: I18nTranslate;
  readonly runtimes?: ReadonlyMap<string, ChatWindowRuntimeTarget>;
}

function runtimeConnectedScopes(
  a: AppWindow,
  b: AppWindow,
  presentation: ConnectionPresentation,
): readonly ChatConnectedScope[] | undefined {
  const id = chatWindowId(a, b);
  return id === undefined ? undefined : presentation.runtimes?.get(id)?.connectedScopes;
}

function connectionScope(
  c: Connection,
  a: AppWindow,
  b: AppWindow,
  presentation: ConnectionPresentation,
): ChatConnectedScope | null | undefined {
  const scopes = runtimeConnectedScopes(a, b, presentation);
  if (scopes === undefined || (a.type !== "files" && b.type !== "files")) return undefined;
  const restored = restoredConnectionScope(c, scopes);
  if (restored !== null) return restored;
  const root = c.boundRoot ?? resolvedFilesRoot(a.type === "files" ? a : b);
  const matching = scopes.filter((scope) => scope.root === root);
  return matching.length === 1 ? (matching[0] ?? null) : null;
}

function resolveConnection(
  c: Connection,
  a: AppWindow,
  b: AppWindow,
  scope: ChatConnectedScope | null | undefined,
  t: I18nTranslate,
): ResolvedConn {
  // A data channel is drawn from its source to Keiko's end, so whatever moves along it moves
  // towards Keiko, from whichever end the person drew it.
  const [source, sink] = dataSink(a, b) === a ? [b, a] : [a, b];
  const path = connPath(source, sink);
  return {
    c,
    d: path.d,
    mid: path.mid,
    label: relLabel(a, b, { t, ...(scope === undefined ? {} : { scope }) }),
    ...(scope === undefined ? {} : { scope }),
    dataChannel: isDataChannel(a, b),
    chatWindowId: chatWindowId(a, b),
  };
}

// Window kinds a chat reads data FROM. A live exchange on a chat↔source edge is what the data-flow
// visualization animates (Epic #532 — connections are relationships; activity rides the edge).
const DATA_SOURCE_TYPES: ReadonlySet<string> = new Set([
  "files",
  "connector",
  "browser",
  "plugins",
  "agents",
  "quality",
]);

function isDataChannel(a: AppWindow, b: AppWindow): boolean {
  return dataSink(a, b) !== undefined;
}

// Keiko's end of a source edge (the chat), undefined for every other pair.
function dataSink(a: AppWindow, b: AppWindow): AppWindow | undefined {
  if (a.type === "chat" && DATA_SOURCE_TYPES.has(b.type)) return a;
  return b.type === "chat" && DATA_SOURCE_TYPES.has(a.type) ? b : undefined;
}

function chatWindowId(a: AppWindow, b: AppWindow): string | undefined {
  if (a.type === "chat") return a.id;
  return b.type === "chat" ? b.id : undefined;
}

// Exported for tests (the cached variant below must stay result-equivalent).
export function resolveConnections(
  wins: readonly AppWindow[],
  conns: readonly Connection[],
  presentation: ConnectionPresentation = {},
): ResolvedConn[] {
  const byId = new Map<string, AppWindow>(wins.map((w) => [w.id, w]));
  const out: ResolvedConn[] = [];
  for (const c of conns) {
    const a = byId.get(c.a);
    const b = byId.get(c.b);
    if (a === undefined || b === undefined) continue;
    out.push(
      resolveConnection(
        c,
        a,
        b,
        connectionScope(c, a, b, presentation),
        presentation.t ?? englishConnectionTranslate,
      ),
    );
  }
  return out;
}

interface ResolvedConnCacheEntry {
  readonly a: AppWindow;
  readonly b: AppWindow;
  readonly conn: Connection;
  readonly resolved: ResolvedConn;
  readonly scope: ChatConnectedScope | null | undefined;
  readonly t: I18nTranslate;
}

// GEN-PERF-WORKSPACE-006 — an edge's geometry/label depend ONLY on its two endpoint
// windows, yet resolveConnections rebuilt every ResolvedConn (path string, label,
// mid) whenever the `wins` array identity changed — i.e. on every drag/resize rAF
// frame, for ALL connections, even ones untouched by the gesture. This cached
// variant re-resolves an edge only when its Connection or one of its endpoint
// windows actually changed identity (#1580's makeUpdate keeps unchanged windows
// reference-equal), and — critically — preserves the ResolvedConn object identity
// for untouched edges so the memoized ConnectionEdge/ConnectionBadge components
// below skip re-rendering them entirely. Exported for tests.
export function resolveConnectionsCached(
  cache: Map<string, ResolvedConnCacheEntry>,
  wins: readonly AppWindow[],
  conns: readonly Connection[],
  presentation: ConnectionPresentation = {},
): ResolvedConn[] {
  const byId = new Map<string, AppWindow>(wins.map((w) => [w.id, w]));
  const out: ResolvedConn[] = [];
  const seen = new Set<string>();
  for (const c of conns) {
    const a = byId.get(c.a);
    const b = byId.get(c.b);
    if (a === undefined || b === undefined) continue;
    seen.add(c.id);
    const scope = connectionScope(c, a, b, presentation);
    const t = presentation.t ?? englishConnectionTranslate;
    const prev = cache.get(c.id);
    if (prev?.conn === c && prev.a === a && prev.b === b && prev.scope === scope && prev.t === t) {
      out.push(prev.resolved);
      continue;
    }
    const resolved = resolveConnection(c, a, b, scope, t);
    cache.set(c.id, { a, b, conn: c, resolved, scope, t });
    out.push(resolved);
  }
  // Sweep entries for removed/orphaned connections so the cache cannot grow past
  // the live connection set.
  if (cache.size > seen.size) {
    for (const key of Array.from(cache.keys())) {
      if (!seen.has(key)) cache.delete(key);
    }
  }
  return out;
}

interface Rect {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
}

function windowRect(win: AppWindow): Rect {
  return { left: win.x, top: win.y, right: win.x + win.w, bottom: win.y + win.h };
}

function rectsIntersect(a: Rect, b: Rect): boolean {
  return a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;
}

function estimatedBadgeRect(item: ResolvedConn, active: boolean): Rect {
  const label = item.label;
  const textWidth = Math.min(240, Math.max(40, label.length * 7.2));
  const chromeWidth = 44 + (active ? 18 : 0);
  const width = textWidth + chromeWidth;
  const height = 26;
  return {
    left: item.mid.x - width / 2,
    right: item.mid.x + width / 2,
    top: item.mid.y - height / 2,
    bottom: item.mid.y + height / 2,
  };
}

export function shouldRenderConnectionBadge(
  item: ResolvedConn,
  wins: readonly AppWindow[],
  active = false,
): boolean {
  const badge = estimatedBadgeRect(item, active);
  return !wins.some((win) => win.minimized !== true && rectsIntersect(badge, windowRect(win)));
}

function shouldRenderConnectionBadgeAgainstRects(
  item: ResolvedConn,
  windowRects: readonly Rect[],
  active: boolean,
): boolean {
  const badge = estimatedBadgeRect(item, active);
  return !windowRects.some((rect) => rectsIntersect(badge, rect));
}

// Audit C301 — the badge is the only element describing the relationship, yet a single click on
// it deleted the connection (plus the server-side unbind PATCH) with no confirmation or undo.
// Removal is now two-stage: the first click arms the badge (label flips to "Remove?", danger
// styling), a second click within the window confirms; the arm auto-expires so a hesitant or
// accidental first click never leaves a live destructive trigger behind.
const REMOVE_ARM_TIMEOUT_MS = 3_000;

function useArmedRemove(): {
  readonly armedId: string | null;
  readonly arm: (id: string) => void;
  readonly disarm: () => void;
  // GEN-UI-A11Y-015 — monotonic counter bumped ONLY when the arm auto-expires (the silent timeout
  // revert). A user-initiated disarm (confirm/blur) does not bump it, so we announce the cancellation
  // exactly for the case a sighted user would have seen the "Remove?" badge quietly revert.
  readonly autoCancelledNonce: number;
} {
  const [armedId, setArmedId] = useState<string | null>(null);
  const [autoCancelledNonce, setAutoCancelledNonce] = useState(0);
  useEffect(() => {
    if (armedId === null) return;
    const timer = setTimeout(() => {
      setArmedId(null);
      setAutoCancelledNonce((n) => n + 1);
    }, REMOVE_ARM_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [armedId]);
  // Stable identities (GEN-PERF-WORKSPACE-006): these flow into the memoized
  // ConnectionBadge props, so fresh closures per render would defeat that memo.
  const arm = useCallback((id: string) => setArmedId(id), []);
  const disarm = useCallback(() => setArmedId(null), []);
  return { armedId, arm, disarm, autoCancelledNonce };
}

function usePrefersReducedMotion(): boolean {
  const [reduced, setReduced] = useState(false);
  useEffect(() => {
    if (typeof window === "undefined") return;
    const mq = window.matchMedia("(prefers-reduced-motion: reduce)");
    const update = (matches: boolean): void => setReduced(matches);
    update(mq.matches);
    const handler = (e: MediaQueryListEvent): void => update(e.matches);
    mq.addEventListener("change", handler);
    return () => mq.removeEventListener("change", handler);
  }, []);
  return reduced;
}

interface TempPath {
  readonly d: string;
  readonly ex: number;
  readonly ey: number;
}

function tempPath(connecting: ConnectingState, wins: readonly AppWindow[]): TempPath | null {
  const a = wins.find((w) => w.id === connecting.from);
  if (a === undefined) return null;
  const ca = { x: a.x + a.w / 2, y: a.y + a.h / 2 };
  const dx = connecting.x - ca.x;
  const dy = connecting.y - ca.y;
  const horiz = Math.abs(dx) >= Math.abs(dy);
  const s = horiz
    ? { x: dx >= 0 ? a.x + a.w : a.x, y: ca.y }
    : { x: ca.x, y: dy >= 0 ? a.y + a.h : a.y };
  const k = Math.max(40, Math.abs(horiz ? dx : dy) / 2);
  const c1 = horiz
    ? { x: s.x + (dx >= 0 ? k : -k), y: s.y }
    : { x: s.x, y: s.y + (dy >= 0 ? k : -k) };
  const ex = connecting.x;
  const ey = connecting.y;
  return {
    d: `M${String(s.x)},${String(s.y)} C${String(c1.x)},${String(c1.y)} ${String(ex)},${String(ey)} ${String(ex)},${String(ey)}`,
    ex,
    ey,
  };
}

// The points of the deliveries on one connection. A moved window clears them: they would travel a
// line that is no longer there.
const FlowStream = memo(function FlowStream({
  d,
  delivery,
}: {
  readonly d: string;
  readonly delivery: DeliveringEdge | undefined;
}): ReactNode {
  const layer = useRef<HTMLDivElement>(null);
  const sent = useRef(0);
  useEffect(() => {
    const element = layer.current;
    return (): void => {
      if (element !== null) clearParticles(element);
    };
  }, [d]);
  useEffect(() => {
    if (layer.current === null || delivery === undefined) return;
    for (const { sequence, passages } of delivery) {
      if (sequence <= sent.current) continue;
      sent.current = sequence;
      emitParticles(layer.current, styles["cmpFlowPoint"] ?? "", d, passages);
    }
  }, [d, delivery]);
  return <div ref={layer} className={styles["cmpFlowStream"]} aria-hidden="true" />;
});

// With reduced motion the direction is shown standing still: chevrons towards Keiko, near the
// ends, where the label in the middle leaves the line free.
function StillDirection({ d }: { readonly d: string }): ReactNode {
  const points = samplePath(d);
  return [0.08, 0.17, 0.9].map((part) => {
    const point = points[Math.round(part * (points.length - 1))];
    if (point === undefined) return null;
    return (
      <path
        key={part}
        className="conn-path"
        data-chevron="true"
        d="M-5,-7 L4,0 L-5,7"
        transform={`translate(${String(point.x)} ${String(point.y)}) rotate(${String((point.angle * 180) / Math.PI)})`}
      />
    );
  });
}

interface ConnectionEdgeProps {
  readonly item: ResolvedConn;
  readonly active: boolean;
  readonly intensity: FlowIntensity;
  readonly reducedMotion: boolean;
}

// GEN-PERF-WORKSPACE-006 — memoized per-edge SVG. `item` keeps its identity while
// both endpoint windows are untouched (resolveConnectionsCached), so dragging one
// window re-renders only the edges attached to it instead of every edge per frame.
const ConnectionEdge = memo(function ConnectionEdge({
  item,
  active,
  intensity,
  reducedMotion,
}: ConnectionEdgeProps): ReactNode {
  return (
    <g>
      <path
        id={`conn-path-${item.c.id}`}
        className={active ? `conn-path ${styles["cmpDelivering"] ?? ""}` : "conn-path"}
        d={item.d}
        data-delivering={active ? "true" : undefined}
        data-intensity={active ? intensity : undefined}
        data-reduced-motion={active && reducedMotion ? "true" : undefined}
      />
      {active && reducedMotion ? <StillDirection d={item.d} /> : null}
    </g>
  );
});

interface ConnectionBadgeProps {
  readonly item: ResolvedConn;
  readonly active: boolean;
  readonly intensity: FlowIntensity;
  readonly armed: boolean;
  readonly onArm: (id: string) => void;
  readonly onDisarm: () => void;
  readonly onConfirmRemove: (id: string) => void;
}

export function connectionBadgeAriaLabel(
  item: ResolvedConn,
  active: boolean,
  armed: boolean,
  intensity: FlowIntensity,
  t: I18nTranslate = englishConnectionTranslate,
): string {
  let label: string;
  if (armed) {
    label = t("connection.confirmAria", { label: item.label });
  } else if (active) {
    label = t("connection.activeAria", {
      label: item.label,
      intensity: t(intensity === "heavy" ? "connection.heavy" : "connection.light"),
    });
  } else {
    label = t("connection.removeAria", { label: item.label });
  }
  return label;
}

function badgeClass(active: boolean): string {
  return active ? `conn-badge ${styles["cmpBadgeDelivering"] ?? ""}` : "conn-badge";
}

// GEN-PERF-WORKSPACE-006 — memoized badge; same identity contract as ConnectionEdge
// (the arm/disarm/remove callbacks are referentially stable in the parent).
const ConnectionBadge = memo(function ConnectionBadge({
  item,
  active,
  intensity,
  armed,
  onArm,
  onDisarm,
  onConfirmRemove,
}: ConnectionBadgeProps): ReactNode {
  const t = useTranslate();
  const metadataLabel = connectionMetadataLabel(item, t);
  return (
    <button
      type="button"
      className={badgeClass(active)}
      data-active={active ? "true" : undefined}
      data-intensity={active ? intensity : undefined}
      data-armed={armed ? "true" : undefined}
      style={{ left: item.mid.x, top: item.mid.y }}
      onClick={() => {
        // Audit C301 — two-stage removal: first click arms, second confirms.
        if (armed) onConfirmRemove(item.c.id);
        else onArm(item.c.id);
      }}
      onBlur={() => {
        if (armed) onDisarm();
      }}
      title={
        armed
          ? `${t("connection.confirmTitle", { label: item.label })}\n\n${metadataLabel}`
          : `${metadataLabel}\n\n${t("connection.armTitle")}`
      }
      aria-label={connectionBadgeAriaLabel(item, active, armed, intensity, t)}
    >
      <GitIcon size={11} /> <span>{armed ? t("connection.removeQuestion") : item.label}</span>
      {active && !armed ? (
        <span className="conn-flow-tag" aria-hidden="true">
          <FlowIcon size={11} />
          {intensity === "heavy" ? <FlowIcon size={11} /> : null}
        </span>
      ) : null}
    </button>
  );
});

function ConnectionsLayerImpl({ wins, conns, connecting, api }: ConnectionsLayerProps): ReactNode {
  const t = useTranslate();
  const runtimes = useChatWindowRuntimes();
  const reducedMotion = usePrefersReducedMotion();
  const { armedId, arm, disarm, autoCancelledNonce } = useArmedRemove();
  // GEN-UI-A11Y-015 — one shared polite live region for the badge layer. It announces the silent
  // auto-disarm ("Removal cancelled …") that a screen-reader user would otherwise miss entirely,
  // since the badge quietly reverts from "Remove?" back to its label with no other signal. Driven
  // only by the auto-expiry nonce, never by a user-initiated confirm/blur disarm.
  const [removalAnnouncement, setRemovalAnnouncement] = useState("");
  const prevAutoCancelledNonce = useRef(autoCancelledNonce);
  useEffect(() => {
    if (autoCancelledNonce === prevAutoCancelledNonce.current) return;
    prevAutoCancelledNonce.current = autoCancelledNonce;
    setRemovalAnnouncement(t("connection.cancelled"));
  }, [autoCancelledNonce, t]);
  // Issue #1580 — edge geometry depends only on window rects + the connection set,
  // never on the pan/zoom view (the SVG lives inside the CSS-transformed .ws-scene),
  // so recompute only when those actually change. Combined with the memo wrapper
  // below this keeps the connections layer idle during pan/zoom.
  // GEN-PERF-WORKSPACE-006 — the cached resolve additionally preserves ResolvedConn
  // identity for edges whose endpoints did not change, so a drag frame re-resolves
  // and re-renders ONLY the dragged window's edges.
  const resolveCacheRef = useRef<Map<string, ResolvedConnCacheEntry>>(new Map());
  const items = useMemo(
    () => resolveConnectionsCached(resolveCacheRef.current, wins, conns, { runtimes, t }),
    [wins, conns, runtimes, t],
  );
  const delivering = useConnectionDeliveries(items, runtimes);
  const onConfirmRemove = useCallback(
    (id: string): void => {
      disarm();
      api.removeConn(id);
    },
    [disarm, api],
  );
  const visibleBadgeIds = useMemo(() => {
    const windowRects = wins.filter((win) => win.minimized !== true).map(windowRect);
    const ids = new Set<string>();
    for (const item of items) {
      if (shouldRenderConnectionBadgeAgainstRects(item, windowRects, delivering.has(item.c.id))) {
        ids.add(item.c.id);
      }
    }
    return ids;
  }, [delivering, items, wins]);
  const temp = connecting !== null ? tempPath(connecting, wins) : null;
  return (
    <>
      <div className="conn-layer">
        {/* viewBox + matching .conn-svg CSS gives a real ±10000 viewport with
          1:1 world↔pixel mapping. No <marker>: links are symmetric, not flows. */}
        <svg
          className="conn-svg"
          aria-hidden="true"
          viewBox="-10000 -10000 20000 20000"
          preserveAspectRatio="xMidYMid meet"
        >
          {items.map((it) => (
            <ConnectionEdge
              key={it.c.id}
              item={it}
              active={delivering.has(it.c.id)}
              intensity={intensityOf(delivering.get(it.c.id))}
              reducedMotion={reducedMotion}
            />
          ))}
          {temp !== null ? <path className="conn-path conn-temp" d={temp.d} /> : null}
          {temp !== null ? <circle className="conn-dot" cx={temp.ex} cy={temp.ey} r="5" /> : null}
        </svg>
        {reducedMotion
          ? null
          : items.map((it) => (
              <FlowStream key={it.c.id} d={it.d} delivery={delivering.get(it.c.id)} />
            ))}
      </div>
      {/* Audit C123 (workspace--visual) — the remove badge is the ONLY affordance to detach a
          connection, but .conn-layer sits at z-index 0 below every window: a badge whose edge
          midpoint lands under a window was invisible AND unclickable. Badges therefore live in
          their own layer above the windows; the lines stay below (unchanged look). */}
      <div className="conn-badge-layer">
        {/* GEN-UI-A11Y-015 — one shared status region for the whole badge layer. Announces the silent
            auto-disarm so a screen-reader user learns the connection was NOT removed. */}
        <div className="visually-hidden" role="status" aria-live="polite">
          {removalAnnouncement}
        </div>
        {items.map((it) => {
          if (!visibleBadgeIds.has(it.c.id)) return null;
          return (
            <ConnectionBadge
              key={it.c.id}
              item={it}
              active={delivering.has(it.c.id)}
              intensity={intensityOf(delivering.get(it.c.id))}
              armed={armedId === it.c.id}
              onArm={arm}
              onDisarm={disarm}
              onConfirmRemove={onConfirmRemove}
            />
          );
        })}
      </div>
    </>
  );
}

// Issue #1580 — memoized so the connections layer is skipped on pan/zoom frames
// (its props — visibleWins, conns, connecting, the now-stable api — are all
// referentially stable unless windows/edges actually change). A window drag
// changes `wins` and correctly re-renders it so edges track the moved window.
export const ConnectionsLayer = memo(ConnectionsLayerImpl);
