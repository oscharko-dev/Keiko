import { render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as memoryApi from "@/lib/memory-api";
import { MemoryAllowedProbe } from "./MemoryAllowedProbe";

// MemoriaViva is hidden from the interface (#4846); the relay is tested as if offered, and the
// hidden case is proven explicitly below.
const interfaceOffer = vi.hoisted(() => ({ memory: true }));
vi.mock("./windows/interfaceOffer", () => ({
  isMemoryInterfaceOffered: (): boolean => interfaceOffer.memory,
}));

const ON = { operator: "on", person: true, effective: true, decidedBy: "none" } as const;

afterEach(() => {
  vi.restoreAllMocks();
  interfaceOffer.memory = true;
});

describe("MemoryAllowedProbe", () => {
  it("reports false first and then the server's answer, and renders nothing", async () => {
    vi.spyOn(memoryApi, "fetchMemoryEnablement").mockResolvedValue(ON);
    const onChange = vi.fn();
    const { container } = render(<MemoryAllowedProbe onChange={onChange} />);
    expect(onChange).toHaveBeenNthCalledWith(1, false);
    await waitFor(() => expect(onChange).toHaveBeenLastCalledWith(true));
    expect(container.childElementCount).toBe(0);
  });

  it("reports only false and asks nothing while the interface does not offer MemoriaViva", async () => {
    interfaceOffer.memory = false;
    const fetchEnablement = vi.spyOn(memoryApi, "fetchMemoryEnablement").mockResolvedValue(ON);
    const onChange = vi.fn();
    render(<MemoryAllowedProbe onChange={onChange} />);
    await Promise.resolve();
    expect(fetchEnablement).not.toHaveBeenCalled();
    expect(onChange.mock.calls).toEqual([[false]]);
  });
});
