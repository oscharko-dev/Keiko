import { act, renderHook, waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { useWorkspaceConnectorWindows } from "./connector-windows-context";
import { makeMutations } from "./hooks/workspaceActions";
import { MAX_WORKSPACE_WINDOWS } from "./hooks/workspace-persistence";
import type { AppWindow } from "./windows/types";

const POD_PAGE = { openPodId: "3f0c9a52-7f0b-4f7e-9d5b-0d6f2f4b8a11" };

/** Opens the pods window through the real workspace mutation while its view is not mounted. */
function podsWindowAfter(showOverview: boolean | undefined): AppWindow | undefined {
  let wins: AppWindow[] | null = [
    {
      id: "localKnowledge",
      type: "localKnowledge",
      x: 0,
      y: 0,
      w: 800,
      h: 600,
      z: 1,
      max: false,
      zoom: 1,
      cfg: POD_PAGE,
    },
  ];
  const { add } = makeMutations({
    windowCapacity: () => MAX_WORKSPACE_WINDOWS,
    setWins: (update) => {
      wins = typeof update === "function" ? update(wins) : update;
    },
    zc: { current: 1 },
    worldVP: () => ({ x: 0, y: 0, w: 1000, h: 800 }),
  });
  const { result } = renderHook(() => useWorkspaceConnectorWindows(add));
  act(() => result.current?.managePods(showOverview));
  return wins.find((window) => window.type === "localKnowledge");
}

describe("the Knowledge Pods window opened from another surface (FU-1219-66.20)", () => {
  it("shows the overview when asked for it, even before the window's view has loaded", () => {
    expect(podsWindowAfter(true)?.cfg).toEqual({});
  });

  it("hands the keyboard to the raised Pods frame while the view is loading", async () => {
    const trigger = document.createElement("button");
    const frame = document.createElement("div");
    frame.className = "window";
    frame.tabIndex = 0;
    frame.dataset.windowId = "pods";
    frame.dataset.top = "true";
    document.body.append(trigger, frame);
    try {
      trigger.focus();
      const { result } = renderHook(() => useWorkspaceConnectorWindows(() => "pods"));
      act(() => result.current?.managePods(true));
      await waitFor(() => expect(frame).toHaveFocus());
    } finally {
      trigger.remove();
      frame.remove();
    }
  });

  it("keeps the pod page when no view is asked for", () => {
    expect(podsWindowAfter(undefined)?.cfg).toEqual(POD_PAGE);
  });
});
