import { act, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PodDockToast } from "./PodDockToast";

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
