"use client";

import { clientOnlyComponent } from "@/lib/client-only-component";
import type { EditorSurfaceProps } from "./EditorSurface";
import EditorSurfaceLoading from "./EditorSurfaceLoading";

/**
 * The editor's Monaco surface, loaded in the browser only and rendered without Suspense: a
 * surface that is not loaded yet shows its loading state and arrives through a state update, one
 * that is loaded renders at once (D12 B4, #4673).
 */
export const EditorSurfaceHost = clientOnlyComponent<EditorSurfaceProps>(
  () => import("./EditorSurface").then((module) => module.default),
  { loading: EditorSurfaceLoading },
);
EditorSurfaceHost.displayName = "EditorSurfaceHost";

/** Loads the Monaco surface chunk once; a failed load is retried by the next call. */
export const loadEditorSurface = EditorSurfaceHost.preload;
