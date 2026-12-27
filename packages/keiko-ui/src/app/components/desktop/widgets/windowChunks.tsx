import dynamic from "next/dynamic";
import type { ComponentType } from "react";
import { createWindowChunkFallback } from "./WindowChunkFallback";

export const windowChunkFallback = createWindowChunkFallback("window chunk"); // i18n-exempt: diagnostic stage id, never rendered
type WindowLoaders = Readonly<Record<string, () => Promise<object>>>;

type WindowSources<Loaders extends WindowLoaders> = {
  readonly [Name in keyof Loaders]: () => Promise<Record<Name, ComponentType<never>>>;
};

type LazyWindows<Loaders extends WindowLoaders> = {
  readonly [Name in keyof Loaders]: Awaited<ReturnType<Loaders[Name]>> extends Record<
    Name,
    infer Window
  >
    ? Window
    : never;
};

// Literal imports keep the individual windows in their own on-demand chunks.
export function windowChunks<const Loaders extends WindowLoaders>(
  sources: Loaders & WindowSources<Loaders>,
): LazyWindows<Loaders> {
  const validatedSources: WindowSources<Loaders> = sources;
  const names = Object.keys(sources) as (keyof Loaders)[];
  const entries = names.map((name) => {
    const component = dynamic<never>(
      () => validatedSources[name]().then((module) => module[name]),
      { ssr: false, loading: windowChunkFallback },
    );
    return [name, component] as const;
  });
  // Each loader is checked against its own key, which Object.fromEntries cannot express.
  return Object.fromEntries(entries) as LazyWindows<Loaders>;
}
