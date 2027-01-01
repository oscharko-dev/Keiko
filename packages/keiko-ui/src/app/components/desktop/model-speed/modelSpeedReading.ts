// The composer's speed gauge (owner decision 2026-12-18, design-system/components.html#speed) shows
// what the window's live measurement reports: the turn or run that measures (`scope`), and the last
// reading it produced. The measurement stays where the answer text is (Chat turn row, Workbench
// timeline); this store only carries its result to the composer without re-rendering the window.
import type { ModelSpeedLevel } from "@/lib/model-speed";
import type { ModelSpeedView } from "./useModelSpeed";

/** One reading the gauge can show: the eased rate, its level and the step's first-text time. */
export interface ModelSpeedReading {
  readonly scope: string;
  readonly tokensPerSecond: number;
  readonly level: ModelSpeedLevel;
  readonly firstTokenMs: number | undefined;
}

export interface ModelSpeedGaugeSnapshot {
  /** Includes steps too short or too sparse to yield a sustained rate. */
  readonly outputSeen: boolean;
  /** While sampling, null means the first output predated this observer. */
  readonly measuringFirstMs?: number | null | undefined;
  /** The reading coloured on the dial: the live scope's latest reading, else undefined. */
  readonly live: ModelSpeedReading | undefined;
  /** The last reading this window measured, shown in the details at rest. */
  readonly last: ModelSpeedReading | undefined;
}

/**
 * Between two model steps of one run (a tool call ends one, the next starts at its result) the
 * measurement reports no view for a moment. The gauge keeps the run's colour for this long before
 * it rests, so a step change never flashes grey.
 */
export const MODEL_SPEED_REST_DELAY_MS = 1_500;

export interface ModelSpeedReadingStore {
  readonly mount: () => void;
  readonly report: (scope: string, view: ModelSpeedView | undefined) => void;
  /** Count-only evidence neither starts a meter nor replaces the last measured rate. */
  readonly setOutputSeen: (seen: boolean) => void;
  /** A changed model: its predecessor's reading says nothing about it. */
  readonly reset: () => void;
  readonly subscribe: (listener: () => void) => () => void;
  readonly getSnapshot: () => ModelSpeedGaugeSnapshot;
  readonly dispose: () => void;
}

const EMPTY: ModelSpeedGaugeSnapshot = { outputSeen: false, live: undefined, last: undefined };

function readingOf(scope: string, view: ModelSpeedView): ModelSpeedReading | undefined {
  if (view.tokensPerSecond === undefined || view.level === undefined) return undefined;
  return {
    scope,
    tokensPerSecond: view.tokensPerSecond,
    level: view.level,
    firstTokenMs: view.firstTokenMs,
  };
}

function sameReading(a: ModelSpeedReading | undefined, b: ModelSpeedReading | undefined): boolean {
  if (a === undefined || b === undefined) return a === b;
  return (
    a.scope === b.scope &&
    a.level === b.level &&
    a.tokensPerSecond === b.tokensPerSecond &&
    a.firstTokenMs === b.firstTokenMs
  );
}

interface StoreState {
  disposed: boolean;
  activeScope: string | undefined;
  snapshot: ModelSpeedGaugeSnapshot;
  restTimer: ReturnType<typeof setTimeout> | undefined;
}

function nextSnapshot(
  state: StoreState,
  last: ModelSpeedReading | undefined,
  outputSeen = state.snapshot.outputSeen,
  firstTokenMs?: number | null,
): ModelSpeedGaugeSnapshot {
  const live = last !== undefined && last.scope === state.activeScope ? last : undefined;
  const measuringFirstMs = live === undefined ? firstTokenMs : undefined;
  const current = state.snapshot;
  return current.measuringFirstMs === measuringFirstMs &&
    current.outputSeen === outputSeen &&
    sameReading(current.live, live) &&
    sameReading(current.last, last)
    ? current
    : { outputSeen, live, last, measuringFirstMs };
}

function createStoreCore(): {
  readonly state: StoreState;
  readonly listeners: Set<() => void>;
  readonly publish: (snapshot: ModelSpeedGaugeSnapshot) => void;
  readonly cancelRest: () => void;
  readonly rest: (scope: string) => void;
} {
  const state: StoreState = {
    disposed: false,
    activeScope: undefined,
    snapshot: EMPTY,
    restTimer: undefined,
  };
  const listeners = new Set<() => void>();
  const publish = (snapshot: ModelSpeedGaugeSnapshot): void => {
    if (snapshot === state.snapshot) return;
    state.snapshot = snapshot;
    for (const listener of listeners) listener();
  };
  const cancelRest = (): void => {
    if (state.restTimer !== undefined) clearTimeout(state.restTimer);
    state.restTimer = undefined;
  };
  const rest = (scope: string): void => {
    if (state.activeScope !== scope || state.restTimer !== undefined) return;
    state.restTimer = setTimeout(() => {
      state.restTimer = undefined;
      if (state.activeScope !== scope) return;
      state.activeScope = undefined;
      publish(nextSnapshot(state, state.snapshot.last));
    }, MODEL_SPEED_REST_DELAY_MS);
  };
  return { state, listeners, publish, cancelRest, rest };
}

/** A store per window. */
export function createModelSpeedReadingStore(): ModelSpeedReadingStore {
  const { state, listeners, publish, cancelRest, rest } = createStoreCore();
  return {
    mount: (): void => {
      state.disposed = false;
    },
    report: (scope, view): void => {
      // A child's cleanup reports after the window's own cleanup disposed the store.
      if (state.disposed) return;
      if (view === undefined) {
        rest(scope);
        return;
      }
      cancelRest();
      state.activeScope = scope;
      const outputSeen = state.snapshot.outputSeen || view.phase === "streaming";
      const first = view.phase === "streaming" ? (view.firstTokenMs ?? null) : undefined;
      publish(
        nextSnapshot(state, readingOf(scope, view) ?? state.snapshot.last, outputSeen, first),
      );
    },
    setOutputSeen: (seen): void => {
      if (!state.disposed) {
        publish(nextSnapshot(state, state.snapshot.last, seen, state.snapshot.measuringFirstMs));
      }
    },
    reset: (): void => {
      cancelRest();
      state.activeScope = undefined;
      publish(EMPTY);
    },
    subscribe: (listener): (() => void) => {
      listeners.add(listener);
      return (): void => {
        listeners.delete(listener);
      };
    },
    getSnapshot: (): ModelSpeedGaugeSnapshot => state.snapshot,
    dispose: (): void => {
      state.disposed = true;
      cancelRest();
      listeners.clear();
    },
  };
}
