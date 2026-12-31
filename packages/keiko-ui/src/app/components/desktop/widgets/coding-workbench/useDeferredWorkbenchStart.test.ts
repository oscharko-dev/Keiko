import { renderHook, act } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  useDeferredWorkbenchStart,
  type StartAdmission,
  type StartArrivals,
} from "./useDeferredWorkbenchStart";

const report = vi.hoisted(() => vi.fn());
vi.mock("@/lib/coding-workbench-interaction", () => ({
  reportCodingWorkbenchInteraction: report,
}));

interface Props {
  readonly selection: string;
  readonly text: string;
  readonly arrivals: StartArrivals;
  readonly admission: StartAdmission;
  readonly draftMatches: boolean;
}

const PRESSED: Props = {
  selection: "pods:none",
  text: "Fix it",
  arrivals: ["/repo", undefined, undefined],
  admission: "waiting",
  draftMatches: true,
};

function pressed(): {
  readonly dispatch: ReturnType<typeof vi.fn>;
  readonly result: () => ReturnType<typeof useDeferredWorkbenchStart>;
  readonly read: (next: Partial<Props>) => void;
  readonly unmount: () => void;
} {
  const dispatch = vi.fn();
  let props = PRESSED;
  const view = renderHook(
    (current: Props) =>
      useDeferredWorkbenchStart(
        { selection: current.selection, text: current.text },
        current.arrivals,
        current.admission,
        () => current.draftMatches,
        dispatch,
        vi.fn(),
      ),
    { initialProps: props },
  );
  act(() => view.result.current.defer(PRESSED, undefined));
  return {
    dispatch,
    unmount: (): void => view.unmount(),
    result: () => view.result.current,
    read: (next): void => {
      props = { ...props, ...next };
      view.rerender(props);
    },
  };
}

function cancelReasons(): unknown[] {
  return report.mock.calls
    .map(([event]) => event as { interaction: string; startCancelReason?: string })
    .filter((event) => event.interaction === "start-cancelled")
    .map((event) => event.startCancelReason);
}

describe("a Start that waits for Keiko's reads", () => {
  beforeEach(() => report.mockClear());

  it("starts when branch, workspace and model only arrive after the press", () => {
    const start = pressed();
    start.read({ arrivals: ["/repo", "main", undefined] });
    start.read({ arrivals: ["/repo", "main", "model-a"] });
    start.read({ admission: "ready" });

    expect(start.dispatch).toHaveBeenCalledOnce();
    expect(cancelReasons()).toEqual([]);
  });

  it("keeps waiting while a value it had is being read again", () => {
    const start = pressed();
    start.read({ arrivals: ["/repo", "main", "ws-1"] });
    start.read({ arrivals: ["/repo", "main", undefined] });
    start.read({ arrivals: ["/repo", "main", "ws-1"], admission: "ready" });

    expect(start.dispatch).toHaveBeenCalledOnce();
  });

  it.each<readonly [string, Partial<Props>]>([
    ["draft-changed", { draftMatches: false, admission: "ready" }],
    ["draft-changed", { text: "Fix it now" }],
    ["selection-changed", { selection: "pods:jira" }],
    ["workspace-changed", { arrivals: ["/other", undefined, undefined] }],
    ["workspace-changed", { arrivals: [undefined, undefined, undefined], admission: "ready" }],
    ["blocked", { admission: "blocked" }],
  ])("gives the press up and records %s", (reason, change) => {
    const start = pressed();
    start.read(change);

    expect(start.dispatch).not.toHaveBeenCalled();
    expect(start.result().cancelled).toBe(reason);
    expect(cancelReasons()).toEqual([reason]);
  });

  it("records a press the person cancelled or started to retype", () => {
    const start = pressed();
    act(() => start.result().cancel());
    act(() => start.result().defer(PRESSED, undefined));
    act(() => start.result().compose());
    expect(cancelReasons()).toEqual(["by-person", "draft-changed"]);
  });

  it("records a press a closed window dropped", () => {
    const start = pressed();
    start.unmount();
    expect(cancelReasons()).toEqual(["window-closed"]);
  });
});
