import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { readEditorThemeVariant, useEditorThemeVariant } from "./useEditorThemeVariant";

function setMedia(...active: readonly string[]): EventTarget {
  const changes = new EventTarget();
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    configurable: true,
    value: (query: string) => ({
      matches: active.some((feature) => query.includes(feature)),
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: changes.addEventListener.bind(changes),
      removeEventListener: changes.removeEventListener.bind(changes),
      dispatchEvent: () => false,
    }),
  });
  return changes;
}

beforeEach(() => {
  delete document.documentElement.dataset.theme;
  setMedia();
});

afterEach(() => {
  delete document.documentElement.dataset.theme;
  setMedia();
});

describe("readEditorThemeVariant", () => {
  it("defaults to dark when no theme is set", () => {
    expect(readEditorThemeVariant()).toBe("dark");
  });

  it("returns light when the app theme is light", () => {
    document.documentElement.dataset.theme = "light";
    expect(readEditorThemeVariant()).toBe("light");
  });

  it("escalates to high-contrast in dark mode when more contrast is preferred", () => {
    document.documentElement.dataset.theme = "dark";
    setMedia("prefers-contrast");
    expect(readEditorThemeVariant()).toBe("high-contrast");
  });

  it("keeps the light variant when more contrast is preferred", () => {
    document.documentElement.dataset.theme = "light";
    setMedia("prefers-contrast");
    expect(readEditorThemeVariant()).toBe("light");
  });

  it.each(["dark", "light"])("follows a dark contrast theme in the %s app theme", (theme) => {
    document.documentElement.dataset.theme = theme;
    setMedia("forced-colors");
    expect(readEditorThemeVariant()).toBe("high-contrast-dark");
  });

  it.each(["dark", "light"])("follows a light contrast theme in the %s app theme", (theme) => {
    document.documentElement.dataset.theme = theme;
    setMedia("forced-colors", "prefers-color-scheme: light");
    expect(readEditorThemeVariant()).toBe("high-contrast-light");
  });
});

describe("useEditorThemeVariant", () => {
  it("refreshes the palette when forced dark replaces preferred contrast", () => {
    const changes = setMedia("prefers-contrast");
    const { result } = renderHook(() => useEditorThemeVariant());
    expect(result.current).toBe("high-contrast");
    act(() => {
      setMedia("prefers-contrast", "forced-colors");
      changes.dispatchEvent(new Event("change"));
    });
    expect(result.current).toBe("high-contrast-dark");
  });

  it("adopts the current theme on mount and follows live data-theme changes", async () => {
    document.documentElement.dataset.theme = "light";
    const { result } = renderHook(() => useEditorThemeVariant());
    await waitFor(() => {
      expect(result.current).toBe("light");
    });
    act(() => {
      document.documentElement.dataset.theme = "dark";
    });
    await waitFor(() => {
      expect(result.current).toBe("dark");
    });
  });
});
