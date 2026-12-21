// MemorySearch: the single search field of the MemoriaViva window. The type, status, scope and
// sensitivity chip groups that used to sit beside it are retired (#4214).

import { act, fireEvent, render, screen } from "@testing-library/react";
import { axe } from "jest-axe";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MemorySearch, MEMORY_QUERY_DEBOUNCE_MS } from "./MemorySearch";
import { I18N_STORAGE_KEY, I18nProvider } from "@/lib/i18n";

describe("MemorySearch", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("offers one search box and no filter chips", () => {
    render(<MemorySearch query="" onChange={vi.fn()} />);
    expect(screen.getByRole("searchbox", { name: "Search" })).toBeInTheDocument();
    // #4710: a guide step that names "Search memories" finds the field itself.
    expect(screen.getByRole("searchbox", { name: "Search" })).toHaveAttribute(
      "data-help-target",
      "memoria.searchRegion",
    );
    expect(screen.queryAllByRole("button")).toHaveLength(0);
    expect(screen.queryAllByRole("group")).toHaveLength(0);
  });

  it("renders its label in German when the locale is German", async () => {
    window.localStorage.setItem(I18N_STORAGE_KEY, "de");
    try {
      render(
        <I18nProvider>
          <MemorySearch query="" onChange={vi.fn()} />
        </I18nProvider>,
      );
      expect(await screen.findByRole("searchbox", { name: "Suchen" })).toBeInTheDocument();
    } finally {
      window.localStorage.removeItem(I18N_STORAGE_KEY);
    }
  });

  // GEN-PERF-WIDGET-003 — a burst of keystrokes fires a single downstream onChange (one fetch).
  it("collapses a burst of keystrokes into a single onChange with the final query", () => {
    vi.useFakeTimers();
    const onChange = vi.fn();
    render(<MemorySearch query="" onChange={onChange} />);
    const input = screen.getByRole("searchbox", { name: "Search" });

    for (const value of ["h", "he", "hel", "hell", "hello"]) {
      fireEvent.change(input, { target: { value } });
    }
    expect(onChange).not.toHaveBeenCalled();

    act(() => {
      vi.advanceTimersByTime(MEMORY_QUERY_DEBOUNCE_MS);
    });
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith("hello");
  });

  it("drops a pending query when it unmounts", () => {
    vi.useFakeTimers();
    const onChange = vi.fn();
    const { unmount } = render(<MemorySearch query="" onChange={onChange} />);
    fireEvent.change(screen.getByRole("searchbox", { name: "Search" }), {
      target: { value: "x" },
    });
    unmount();
    act(() => {
      vi.advanceTimersByTime(MEMORY_QUERY_DEBOUNCE_MS);
    });
    expect(onChange).not.toHaveBeenCalled();
  });

  it("has no accessibility violations", async () => {
    const { container } = render(<MemorySearch query="" onChange={vi.fn()} />);
    expect(await axe(container)).toHaveNoViolations();
  });
});
