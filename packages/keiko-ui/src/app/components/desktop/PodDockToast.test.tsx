import { act, render, screen } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PodDockToast } from "./PodDockToast";
import { readStylesheet } from "../../../../read-stylesheet.mjs";

const TEXT = /Pods dock to a chat/u;

afterEach(() => {
  vi.useRealTimers();
});

describe("PodDockToast", () => {
  it("says why nothing docked, goes by itself and says it again for the next drop", () => {
    vi.useFakeTimers();
    const view = render(<PodDockToast refusals={0} />);
    const region = view.container.querySelector('[aria-live="polite"]');
    expect(region).not.toBeNull();
    expect(screen.queryByText(TEXT)).toBeNull();
    view.rerender(<PodDockToast refusals={1} />);
    expect(screen.getByText(TEXT)).toBeInTheDocument();
    act(() => {
      vi.advanceTimersByTime(5_000);
    });
    expect(screen.queryByText(TEXT)).toBeNull();
    view.rerender(<PodDockToast refusals={2} />);
    expect(screen.getByText(TEXT)).toBeInTheDocument();
  });
});

// jsdom resolves no custom property, and design-system/components.css is not shipped: a token the
// app does not define leaves the toast without its border or surface.
describe("PodDockToast styles", () => {
  it("uses only custom properties the app ships", () => {
    const here = dirname(fileURLToPath(import.meta.url));
    const styles = readFileSync(resolve(here, "PodDockToast.module.css"), "utf8");
    const shipped = readStylesheet(resolve(here, "../../globals.css"));
    const missing = [...styles.matchAll(/var\((--[\w-]+)/gu)]
      .map((match) => match[1] ?? "")
      .filter((name) => !new RegExp(`${name}\\s*:`, "u").test(shipped));
    expect(missing).toEqual([]);
  });
});
