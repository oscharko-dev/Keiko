import dynamic from "next/dynamic";
import { createElement, type ComponentType, type ReactNode } from "react";
import { vi } from "vitest";
import type * as ClientOnlyModule from "@/lib/client-only-component";

const actual = await vi.importActual<typeof ClientOnlyModule>("@/lib/client-only-component");

/**
 * Routes `clientOnlyComponent` through `next/dynamic` for suites that stand in for lazily loaded
 * components by mocking `next/dynamic` in declaration order. Opt in per suite with
 * `vi.mock("@/lib/client-only-component", () => import("@/test-utils/client-only-component-via-dynamic"))`.
 * `preload` stays the real module cache; the primitive itself is covered by its own suite.
 */
export function clientOnlyComponent<P extends object>(
  load: () => Promise<ComponentType<P>>,
  options: ClientOnlyModule.ClientOnlyComponentOptions = {},
): ClientOnlyModule.ClientOnlyComponent<P> {
  const real = actual.clientOnlyComponent(load, options);
  const viaDynamic = dynamic<P>(() => real.preload(), {
    ssr: false,
    ...(options.loading === undefined ? {} : { loading: options.loading }),
  });
  function ViaDynamic(props: P): ReactNode {
    return createElement(viaDynamic, props);
  }
  return Object.assign(ViaDynamic, { preload: real.preload });
}
