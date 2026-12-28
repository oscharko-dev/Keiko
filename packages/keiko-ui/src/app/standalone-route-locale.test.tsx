// FU-1223-04.45 — a page outside the desktop shell gets no locale from it: without a provider of its
// own, `useLocale` answers English whatever language the person chose. Next nests a route segment as
// layout > error > page, so only the segment's layout covers the page AND its error surface. This
// test finds every such route on disk and mounts it the way Next does, so a new one cannot miss it.

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import type { ComponentType, ReactNode } from "react";
import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { I18N_STORAGE_KEY, useLocale } from "@/lib/i18n";

const APP_ROOT = dirname(fileURLToPath(import.meta.url));

type LayoutComponent = ComponentType<{ readonly children: ReactNode }>;
type ErrorComponent = ComponentType<{ readonly error: Error; readonly reset: () => void }>;

/** Route directories below the root whose page is not the desktop, which brings its own provider. */
function standaloneRoutes(): readonly string[] {
  return readdirSync(APP_ROOT, { recursive: true, encoding: "utf8" })
    .filter((path) => /[\\/]page\.tsx$/u.test(path))
    .filter(
      (path) => !readFileSync(join(APP_ROOT, path), "utf8").includes("KeikoDesktop as default"),
    )
    .map((path) => dirname(path).replaceAll("\\", "/"));
}

async function importDefault<T>(path: string): Promise<T> {
  const loaded = (await import(/* @vite-ignore */ path)) as { readonly default: T };
  return loaded.default;
}

/** Wraps `content` in the route's layouts, innermost last; the root layout holds no provider. */
async function insideRouteLayouts(route: string, content: ReactNode): Promise<ReactNode> {
  let tree = content;
  for (let dir = join(APP_ROOT, route); relative(APP_ROOT, dir) !== ""; dir = dirname(dir)) {
    const path = join(dir, "layout.tsx");
    if (!existsSync(path)) continue;
    const Layout = await importDefault<LayoutComponent>(path);
    tree = <Layout>{tree}</Layout>;
  }
  return tree;
}

function LocaleProbe(): ReactNode {
  return <output>{useLocale()}</output>;
}

beforeEach(() => {
  window.localStorage.setItem(I18N_STORAGE_KEY, "de");
});

describe("standalone routes follow the chosen language", () => {
  it("finds the routes that live outside the desktop shell", () => {
    expect(standaloneRoutes()).toEqual(
      expect.arrayContaining(["atlassian-connectors", "local-knowledge/capsule"]),
    );
  });

  it.each(standaloneRoutes())("gives the page of /%s the chosen language", async (route) => {
    render(await insideRouteLayouts(route, <LocaleProbe />));
    expect(await screen.findByText("de")).toBeInTheDocument();
  });

  it.each(standaloneRoutes())("shows the error surface of /%s in German", async (route) => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const RouteError = await importDefault<ErrorComponent>(join(APP_ROOT, route, "error.tsx"));
    render(
      await insideRouteLayouts(
        route,
        <RouteError error={new Error("forced route defect")} reset={vi.fn()} />,
      ),
    );
    expect(await screen.findByRole("button", { name: "Erneut versuchen" })).toBeInTheDocument();
  });
});
