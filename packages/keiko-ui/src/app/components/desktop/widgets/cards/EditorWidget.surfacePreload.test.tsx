import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

// The runtime card's loader starts the Monaco surface chunk without waiting for it, so a document's
// surface never suspends into React's Suspense reveal throttle (D12 B4, #4673) while a pane without a
// document still renders at once.

const probe = vi.hoisted(() => ({
  loaders: new Map<string, () => Promise<unknown>>(),
  surfaceImports: 0,
  report: vi.fn(),
}));

vi.mock("next/dynamic", () => ({
  __esModule: true,
  default: (loader: () => Promise<unknown>) => {
    probe.loaders.set(loader.name, loader);
    return function DynamicStub(): ReactNode {
      return null;
    };
  },
}));

vi.mock("../../../../../lib/client-diagnostics", () => ({
  reportClientDiagnostic: probe.report,
}));

function RuntimeMarker(): ReactNode {
  return null;
}

vi.mock("./EditorRuntimeWidget", () => ({ __esModule: true, default: RuntimeMarker }));

async function runtimeLoader(): Promise<() => Promise<unknown>> {
  await import("./EditorWidget");
  const loader = probe.loaders.get("loadEditorRuntimeWidget");
  if (loader === undefined) throw new Error("The runtime card loader was not registered.");
  return loader;
}

afterEach(() => {
  probe.loaders.clear();
  probe.surfaceImports = 0;
  probe.report.mockClear();
  vi.doUnmock("./EditorSurface");
  vi.resetModules();
});

describe("editor runtime card loader", () => {
  it("starts the Monaco surface chunk when the runtime card loads", async () => {
    vi.doMock("./EditorSurface", () => {
      probe.surfaceImports += 1;
      return { __esModule: true, default: (): null => null };
    });
    const loader = await runtimeLoader();
    expect(probe.surfaceImports).toBe(0);
    await expect(loader()).resolves.toMatchObject({ default: RuntimeMarker });
    await vi.waitFor(() => {
      expect(probe.surfaceImports).toBe(1);
    });
    expect(probe.report).not.toHaveBeenCalled();
  });

  it("resolves the runtime card while the surface chunk is still loading", async () => {
    vi.doMock("./EditorSurface", () => {
      probe.surfaceImports += 1;
      return new Promise<never>(() => undefined);
    });
    const loader = await runtimeLoader();
    await expect(loader()).resolves.toMatchObject({ default: RuntimeMarker });
    await vi.waitFor(() => {
      expect(probe.surfaceImports).toBe(1);
    });
  });

  it("reports a surface chunk that fails to preload and still resolves the runtime card", async () => {
    vi.doMock("./EditorSurface", () => {
      probe.surfaceImports += 1;
      throw new Error("surface chunk unavailable");
    });
    const loader = await runtimeLoader();
    await expect(loader()).resolves.toMatchObject({ default: RuntimeMarker });
    await vi.waitFor(() => {
      expect(probe.report).toHaveBeenCalledWith(
        "Editor surface could not be preloaded.",
        expect.objectContaining({ kind: "other", errorKind: "unavailable" }),
      );
    });
  });
});
