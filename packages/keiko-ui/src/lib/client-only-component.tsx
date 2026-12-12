"use client";

import { createElement, useEffect, useState, type ComponentType, type ReactNode } from "react";

/**
 * A component whose code loads in the browser only, rendered without Suspense.
 *
 * `next/dynamic` renders through `React.lazy`: a first render that finds the chunk not yet
 * evaluated suspends, commits the loading fallback and then waits out React's ~300 ms Suspense
 * reveal throttle, even when the chunk arrives a few milliseconds later (D12 B4, #4673). Here a
 * component that is not loaded yet renders its loading state and arrives through an ordinary state
 * update, and one that is already loaded renders at once. The loader never runs during the static
 * export prerender: it starts from an effect or an explicit `preload`.
 */
export interface ClientOnlyComponent<P extends object> {
  (props: P): ReactNode;
  /** Loads the component once; a failed load is retried by the next call. */
  readonly preload: () => Promise<ComponentType<P>>;
  displayName?: string;
}

export interface ClientOnlyComponentOptions {
  /** Rendered until the component is loaded; nothing when omitted. */
  readonly loading?: () => ReactNode;
}

type LoadState<P extends object> =
  | { readonly kind: "loading" }
  | { readonly kind: "loaded"; readonly component: ComponentType<P> }
  | { readonly kind: "failed"; readonly error: Error };

const LOADING = { kind: "loading" } as const;

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error("A client component could not be loaded.");
}

interface ModuleCache<P extends object> {
  readonly loaded: () => ComponentType<P> | undefined;
  readonly preload: () => Promise<ComponentType<P>>;
}

function moduleCache<P extends object>(load: () => Promise<ComponentType<P>>): ModuleCache<P> {
  let loaded: ComponentType<P> | undefined;
  let pending: Promise<ComponentType<P>> | undefined;
  const preload = (): Promise<ComponentType<P>> => {
    // A loader that throws synchronously fails like a rejected chunk, through the same path.
    pending ??= Promise.resolve()
      .then(load)
      .then(
        (component) => {
          loaded = component;
          return component;
        },
        (error: unknown) => {
          pending = undefined;
          throw error;
        },
      );
    return pending;
  };
  return { loaded: () => loaded, preload };
}

function useLoadedComponent<P extends object>(cache: ModuleCache<P>): LoadState<P> {
  const [state, setState] = useState<LoadState<P>>(() => {
    const component = cache.loaded();
    return component === undefined ? LOADING : { kind: "loaded", component };
  });
  const loading = state.kind === "loading";
  useEffect(() => {
    if (!loading) return undefined;
    let live = true;
    cache.preload().then(
      (component) => {
        if (live) setState({ kind: "loaded", component });
      },
      (error: unknown) => {
        if (live) setState({ kind: "failed", error: asError(error) });
      },
    );
    return (): void => {
      live = false;
    };
  }, [cache, loading]);
  return state;
}

export function clientOnlyComponent<P extends object>(
  load: () => Promise<ComponentType<P>>,
  options: ClientOnlyComponentOptions = {},
): ClientOnlyComponent<P> {
  const cache = moduleCache(load);
  const Loading = options.loading;
  function ClientOnly(props: P): ReactNode {
    const state = useLoadedComponent(cache);
    // A failed chunk reaches the nearest error boundary, as a failed lazy component does; the
    // boundary's reset remounts this instance, which loads again.
    if (state.kind === "failed") throw state.error;
    if (state.kind === "loading") return Loading === undefined ? null : <Loading />;
    return createElement(state.component, props);
  }
  return Object.assign(ClientOnly, { preload: cache.preload });
}
