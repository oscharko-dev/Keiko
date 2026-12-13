import { describe, expect, it } from "vitest";
import { renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import {
  WORKBENCH_SLOT_HEADER,
  WORKBENCH_SLOT_QUERY_PARAM,
} from "@oscharko-dev/keiko-contracts/runtime/diagnostics";
import {
  PRIMARY_WORKBENCH_SLOT,
  WorkbenchSlotProvider,
  useWorkbenchSlot,
  withWorkbenchSlot,
  withWorkbenchSlotQuery,
  workbenchSlotHeaders,
} from "./workbench-slot";

describe("workbench slot transport", () => {
  it("leaves every first-Workbench request unchanged", () => {
    const init = { method: "POST", headers: { "X-A": "1" } };
    expect(withWorkbenchSlot(init, PRIMARY_WORKBENCH_SLOT)).toBe(init);
    expect(withWorkbenchSlot(undefined)).toBeUndefined();
    expect(workbenchSlotHeaders(0)).toEqual({});
    expect(withWorkbenchSlotQuery("/api/x", 0)).toBe("/api/x");
  });

  it("adds the slot header and keeps the caller's own headers", () => {
    const result = withWorkbenchSlot({ method: "POST", headers: { "X-A": "1" } }, 2);
    const headers = new Headers(result?.headers);
    expect(headers.get(WORKBENCH_SLOT_HEADER)).toBe("2");
    expect(headers.get("x-a")).toBe("1");
    expect(result?.method).toBe("POST");
    expect(workbenchSlotHeaders(4)).toEqual({ [WORKBENCH_SLOT_HEADER]: "4" });
  });

  it("appends the slot as a query parameter after an existing query", () => {
    expect(withWorkbenchSlotQuery("/api/x", 3)).toBe(`/api/x?${WORKBENCH_SLOT_QUERY_PARAM}=3`);
    expect(withWorkbenchSlotQuery("/api/x?a=1", 3)).toBe(
      `/api/x?a=1&${WORKBENCH_SLOT_QUERY_PARAM}=3`,
    );
  });

  it("reads slot 0 outside a Workbench window and the window's slot inside one", () => {
    expect(renderHook(() => useWorkbenchSlot()).result.current).toBe(0);
    const wrapper = ({ children }: { readonly children: ReactNode }): ReactNode => (
      <WorkbenchSlotProvider slot={2}>{children}</WorkbenchSlotProvider>
    );
    expect(renderHook(() => useWorkbenchSlot(), { wrapper }).result.current).toBe(2);
  });
});
