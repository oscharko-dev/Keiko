import { render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as memoryApi from "@/lib/memory-api";
import { MemoryAllowedProbe } from "./MemoryAllowedProbe";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("MemoryAllowedProbe", () => {
  it("reports false first and then the server's answer, and renders nothing", async () => {
    vi.spyOn(memoryApi, "fetchMemoryEnablement").mockResolvedValue({
      operator: "on",
      person: true,
      effective: true,
      decidedBy: "none",
    });
    const onChange = vi.fn();
    const { container } = render(<MemoryAllowedProbe onChange={onChange} />);
    expect(onChange).toHaveBeenNthCalledWith(1, false);
    await waitFor(() => expect(onChange).toHaveBeenLastCalledWith(true));
    expect(container.childElementCount).toBe(0);
  });
});
