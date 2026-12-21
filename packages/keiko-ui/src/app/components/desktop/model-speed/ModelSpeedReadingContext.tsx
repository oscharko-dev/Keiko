"use client";

import {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import {
  createModelSpeedReadingStore,
  type ModelSpeedGaugeSnapshot,
  type ModelSpeedReadingStore,
} from "./modelSpeedReading";
import type { ModelSpeedView } from "./useModelSpeed";

interface ReadingWindow {
  readonly store: ModelSpeedReadingStore;
  readonly modelKey: string | null | undefined;
}

const ModelSpeedReadingContext = createContext<ReadingWindow | undefined>(undefined);

const NO_READING: ModelSpeedGaugeSnapshot = { outputSeen: false, live: undefined, last: undefined };
const noSubscription = (): (() => void) => (): void => undefined;
const noReading = (): ModelSpeedGaugeSnapshot => NO_READING;

/**
 * One reading store per Chat or Coding Workbench window. A changed `modelKey` clears the last
 * reading: a different model's speed says nothing about the one now selected.
 */
export function ModelSpeedReadingProvider({
  modelKey,
  children,
}: {
  readonly modelKey: string | null | undefined;
  readonly children: ReactNode;
}): ReactNode {
  const [store] = useState(createModelSpeedReadingStore);
  const reading = useMemo(() => ({ store, modelKey }), [store, modelKey]);
  // React can replay effects with the same store. Restore it before the children report again.
  useLayoutEffect(() => {
    store.mount();
    return store.dispose;
  }, [store]);
  // Only a change resets: on mount a child's first report already ran (child effects run first).
  const shownModel = useRef(modelKey);
  useEffect(() => {
    if (shownModel.current === modelKey) return;
    shownModel.current = modelKey;
    store.reset();
  }, [store, modelKey]);
  return (
    <ModelSpeedReadingContext.Provider value={reading}>
      {children}
    </ModelSpeedReadingContext.Provider>
  );
}

/** A replaced model, slot or run cannot inherit a short step's count-only evidence. */
export function useWorkbenchOutputScope(
  runId: string | undefined,
  slot: number,
): {
  readonly runId: string | undefined;
  readonly slot: number;
  readonly reading: ReadingWindow | undefined;
} {
  const reading = useContext(ModelSpeedReadingContext);
  const scope = useMemo(() => ({ runId, slot, reading }), [runId, slot, reading]);
  useLayoutEffect(() => {
    scope.reading?.store.setOutputSeen(false);
  }, [scope]);
  return scope;
}

/**
 * Hands the live measurement of `scope` (a Chat turn, a Workbench run) to the window's gauge. An
 * undefined view says the measurement ended; `resting` says what is measured is no speed now (a
 * retried service's failed attempt). Outside a provider nothing happens.
 */
export function useReportModelSpeed(
  scope: string | undefined,
  view: ModelSpeedView | undefined,
  options: { readonly resting?: boolean } = {},
): void {
  const store = useContext(ModelSpeedReadingContext)?.store;
  const reported = options.resting === true ? undefined : view;
  useEffect(() => {
    if (store === undefined || scope === undefined) return;
    store.report(scope, reported);
  }, [store, scope, reported]);
  useEffect(() => {
    if (store === undefined || scope === undefined) return undefined;
    return (): void => {
      store.report(scope, undefined);
    };
  }, [store, scope]);
}

/** What the window's gauge shows; nothing outside a provider. */
export function useModelSpeedGaugeSnapshot(): ModelSpeedGaugeSnapshot {
  const store = useContext(ModelSpeedReadingContext)?.store;
  return useSyncExternalStore(
    store?.subscribe ?? noSubscription,
    store?.getSnapshot ?? noReading,
    store?.getSnapshot ?? noReading,
  );
}
