"use client";

import { useEffect, useState } from "react";

import type { EditorThemeVariant } from "@oscharko-dev/keiko-editor";

/**
 * Track the active app appearance as a Keiko Editor theme variant, live (Issue #1196 follow-up).
 *
 * The app's light/dark choice is published on `<html data-theme>` by {@link
 * import("./useTheme.js").useTheme} (the single source of truth the CSS cascade reacts to). Because
 * that hook holds per-instance state rather than a shared context, this hook reads the DOM attribute
 * directly and observes it, so the editor follows a theme toggle made anywhere in the app. The
 * high-contrast variant is opted into from `prefers-contrast`. Under `forced-colors` the person's
 * contrast theme decides, light or dark, not the app theme.
 *
 * SSR-safe: the static export prerenders this client component, where there is no DOM, so it starts
 * from the same `"dark"` default `useTheme` uses (keeping the prerender and first client render in
 * agreement) and adopts the real value after mount.
 */
export function useEditorThemeVariant(): EditorThemeVariant {
  const [variant, setVariant] = useState<EditorThemeVariant>("dark");

  useEffect(() => {
    const update = (): void => {
      setVariant(readEditorThemeVariant());
    };
    update();
    return watchEditorThemeInputs(update);
  }, []);

  return variant;
}

const THEME_MEDIA = [
  "(prefers-contrast: more)",
  "(forced-colors: active)",
  "(prefers-color-scheme: light)",
];

/**
 * Calls back whenever an input of the editor theme changes: the app theme on `<html data-theme>` or
 * the system's contrast settings. Returns the unsubscribe.
 */
export function watchEditorThemeInputs(onChange: () => void): () => void {
  const observer = new MutationObserver(onChange);
  observer.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ["data-theme"],
  });
  const queries =
    typeof window.matchMedia === "function"
      ? THEME_MEDIA.map((query) => window.matchMedia(query))
      : [];
  for (const query of queries) query.addEventListener("change", onChange);
  return () => {
    observer.disconnect();
    for (const query of queries) query.removeEventListener("change", onChange);
  };
}

/** Resolve the current editor theme variant from the live DOM appearance state. */
export function readEditorThemeVariant(): EditorThemeVariant {
  if (typeof document === "undefined") return "dark";
  const appTheme: "light" | "dark" =
    document.documentElement.dataset.theme === "light" ? "light" : "dark";
  if (matches("(forced-colors: active)")) {
    return matches("(prefers-color-scheme: light)") ? "high-contrast-light" : "high-contrast-dark";
  }
  // Outside forced colours the light variant stays correct: its high-contrast `--ed-*` step-ups
  // apply through the live design tokens.
  if (matches("(prefers-contrast: more)") && appTheme === "dark") return "high-contrast";
  return appTheme;
}

function matches(query: string): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia(query).matches
  );
}
