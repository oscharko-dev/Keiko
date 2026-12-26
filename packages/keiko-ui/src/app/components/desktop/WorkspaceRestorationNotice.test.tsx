// #4673: an unpaired start is never an empty, silent panel. The localized loading status is
// announced while the connection notice loads and while its first connection check is pending,
// and the Connect control replaces it once the check answers.
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BrowserApprovalInventory } from "./browser/useBrowserApprovalInventory";
import { WorkspaceRestorationNotice } from "./WorkspaceRestorationNotice";

const inventory: { current: BrowserApprovalInventory } = {
  current: {
    result: undefined,
    failed: false,
    refresh: (): void => undefined,
    missingAt: { current: 0 },
  },
};

vi.mock("./browser/useBrowserApprovalInventory", () => ({
  useBrowserApprovalInventory: (): BrowserApprovalInventory => inventory.current,
}));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("WorkspaceRestorationNotice for an unpaired browser", () => {
  it("announces the pending connection check and then offers Connect", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve(new Response("{}", { status: 404 }))),
    );
    const view = render(<WorkspaceRestorationNotice kind="unpaired" retry={vi.fn()} />);
    expect(await screen.findByRole("status")).toHaveTextContent("Loading");
    expect(screen.queryByRole("button", { name: "Connect browser" })).not.toBeInTheDocument();

    inventory.current = {
      result: { state: "unavailable" } as BrowserApprovalInventory["result"],
      failed: false,
      refresh: (): void => undefined,
      missingAt: { current: 0 },
    };
    view.rerender(<WorkspaceRestorationNotice kind="unpaired" retry={vi.fn()} />);

    expect(await screen.findByRole("button", { name: "Connect browser" })).toBeInTheDocument();
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });
});
