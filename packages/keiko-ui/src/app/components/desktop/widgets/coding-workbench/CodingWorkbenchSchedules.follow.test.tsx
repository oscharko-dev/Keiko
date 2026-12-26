import { markAppSessionChanged } from "@/lib/app-session-state";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CodingWorkbenchSchedule } from "@oscharko-dev/keiko-contracts";
import { ApiError } from "@/lib/api-shared-primitives";
import { controlCodingSchedule, fetchCodingSchedules } from "@/lib/coding-schedules-api";
import { CodingWorkbenchSchedules, SCHEDULE_REREAD_GRACE_MS } from "./CodingWorkbenchSchedules";

vi.mock("@/lib/coding-schedules-api", () => ({
  controlCodingSchedule: vi.fn(),
  fetchCodingSchedules: vi.fn(),
}));
vi.mock("@/lib/client-diagnostics", () => ({ reportClientDiagnostic: vi.fn() }));

const NOW = Date.parse("2026-11-29T09:00:00.000Z");

function schedule(
  dueInMs: number,
  runCount: number,
  wait?: CodingWorkbenchSchedule["wait"],
): CodingWorkbenchSchedule {
  return {
    id: "aut_follow",
    status: "active",
    cadence: "in",
    name: "Check back",
    runCount,
    dueAt: new Date(NOW + dueInMs).toISOString(),
    ...(wait === undefined ? {} : { wait }),
  };
}

function lists(...answers: readonly (readonly CodingWorkbenchSchedule[])[]): void {
  const queue = [...answers];
  vi.mocked(fetchCodingSchedules).mockImplementation(() =>
    Promise.resolve({
      taskId: "task-9",
      schedules: [...(queue.length > 1 ? queue.shift()! : queue[0]!)],
    }),
  );
}

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
  });
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.useFakeTimers({ now: NOW, toFake: ["setTimeout", "clearTimeout", "Date"] });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

// A wake run is started by the server, not by this window, so the open task used to show the
// pre-wake timeline and status until a reload (2026-11-29 reachability walk, gap 4).
describe("following a scheduled wake run in the open task", () => {
  it("reads the run status again when the wake is due", async () => {
    lists([schedule(5_000, 0)], [schedule(3_600_000, 1)]);
    const follow = vi.fn(() => Promise.resolve(true));
    render(
      <CodingWorkbenchSchedules taskId="task-9" runActive={false} onWakeMayHaveRun={follow} />,
    );
    await flush();
    expect(follow).not.toHaveBeenCalled();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000 + SCHEDULE_REREAD_GRACE_MS);
    });
    // Once for the due wake, once for the run count the next list shows.
    expect(follow).toHaveBeenCalledTimes(2);
  });

  it("reads the run status again when a later list shows the wake ran", async () => {
    lists([schedule(600_000, 0)], [schedule(600_000, 1, "run-active")]);
    const follow = vi.fn(() => Promise.resolve(true));
    const { rerender } = render(
      <CodingWorkbenchSchedules taskId="task-9" runActive={false} onWakeMayHaveRun={follow} />,
    );
    await flush();
    rerender(<CodingWorkbenchSchedules taskId="task-9" runActive onWakeMayHaveRun={follow} />);
    await flush();
    expect(follow).toHaveBeenCalledTimes(1);
  });

  it("does not read the run status for an unchanged list", async () => {
    lists([schedule(600_000, 0)]);
    const follow = vi.fn(() => Promise.resolve(true));
    const { rerender } = render(
      <CodingWorkbenchSchedules taskId="task-9" runActive={false} onWakeMayHaveRun={follow} />,
    );
    await flush();
    rerender(<CodingWorkbenchSchedules taskId="task-9" runActive onWakeMayHaveRun={follow} />);
    await flush();
    expect(follow).not.toHaveBeenCalled();
  });

  // Review 2026-11-29: `run-active` names the global runtime slot, perhaps another task's run, so a
  // due schedule of this task waiting for it keeps this task's controls usable.
  it("keeps the actions usable while a due schedule waits for another task's run", async () => {
    lists([schedule(-1_000, 1, "run-active")]);
    render(<CodingWorkbenchSchedules taskId="task-9" runActive={false} />);
    await flush();
    expect(screen.getByRole("button", { name: /Pause/ })).toBeEnabled();
    expect(screen.getByRole("button", { name: /Delete/ })).toBeEnabled();
  });

  it("holds the actions while this task's own run is shown", async () => {
    lists([schedule(-1_000, 1, "run-active")]);
    render(<CodingWorkbenchSchedules taskId="task-9" runActive />);
    await flush();
    expect(screen.getByRole("button", { name: /Pause/ })).toBeDisabled();
  });
});

// Gap 5: a change refused because a wake run holds the task is a wait, not a failure.
describe("a schedule change while a run holds the task", () => {
  it("shows a wait notice, follows the run and never the error", async () => {
    lists([schedule(600_000, 0)]);
    vi.mocked(controlCodingSchedule).mockRejectedValue(
      new ApiError("CODING_SCHEDULE_RUN_ACTIVE", "run active", 409),
    );
    // The run read is still on its way: until it answers, the change waits.
    const follow = vi.fn(() => new Promise<boolean>(() => undefined));
    render(
      <CodingWorkbenchSchedules taskId="task-9" runActive={false} onWakeMayHaveRun={follow} />,
    );
    await flush();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /Pause/ }));
      await Promise.resolve();
    });
    await flush();
    expect(screen.getByRole("status")).toHaveTextContent("Waits until the current run finishes.");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(follow).toHaveBeenCalledTimes(1);
  });

  // Audit 2026-11-29: a run that ended before this window saw it never lifts the notice through a
  // run start, so the notice must not hold the actions; a retry that succeeds lifts it.
  it("keeps the actions usable while it waits, and a successful retry lifts the notice", async () => {
    lists([schedule(600_000, 0)]);
    vi.mocked(controlCodingSchedule).mockRejectedValueOnce(
      new ApiError("CODING_SCHEDULE_RUN_ACTIVE", "run active", 409),
    );
    render(<CodingWorkbenchSchedules taskId="task-9" runActive={false} />);
    await flush();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /Pause/ }));
      await Promise.resolve();
    });
    await flush();
    expect(screen.getByRole("status")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Pause/ })).toBeEnabled();
    vi.mocked(controlCodingSchedule).mockResolvedValueOnce({ status: "paused" });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /Pause/ }));
      await Promise.resolve();
    });
    await flush();
    expect(screen.queryByRole("status")).toBeNull();
  });

  // C09 lab walk: a scheduled run that changed files is held for undo, so a Delete right after it
  // was refused and the notice vanished at once, because a run read showed no run.
  it("keeps an undo hold's notice past a run read that shows no run, until the next run", async () => {
    lists([schedule(600_000, 0)]);
    vi.mocked(controlCodingSchedule).mockRejectedValue(
      new ApiError("CODING_SCHEDULE_UNDO_WINDOW", "undo window", 409),
    );
    const follow = vi.fn(() => Promise.resolve(true));
    const view = render(
      <CodingWorkbenchSchedules taskId="task-9" runActive={false} onWakeMayHaveRun={follow} />,
    );
    await flush();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /Pause/ }));
      await Promise.resolve();
    });
    await flush();
    expect(screen.getByRole("status")).toHaveTextContent(
      "The change was held back while the last request could still be undone. Try again once Undo is no longer offered",
    );
    expect(screen.queryByRole("alert")).toBeNull();
    // The undo hold ends with no run to follow: nothing reads the run for it.
    expect(follow).not.toHaveBeenCalled();

    view.rerender(<CodingWorkbenchSchedules taskId="task-9" runActive onWakeMayHaveRun={follow} />);
    await flush();
    expect(screen.queryByText(/could still be undone/u)).toBeNull();
  });

  it("still reports any other refusal as an error", async () => {
    lists([schedule(600_000, 0)]);
    vi.mocked(controlCodingSchedule).mockRejectedValue(new ApiError("INTERNAL", "boom", 500));
    render(<CodingWorkbenchSchedules taskId="task-9" runActive={false} />);
    await flush();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /Pause/ }));
      await Promise.resolve();
    });
    await flush();
    expect(screen.getByRole("alert")).toHaveTextContent("could not be read or changed");
    expect(screen.queryByRole("status")).toBeNull();
  });

  // Review 2026-11-29: an earlier failed change kept its alert and hid the wait notice that followed.
  it("replaces an earlier error with the wait notice", async () => {
    lists([schedule(600_000, 0)]);
    vi.mocked(controlCodingSchedule)
      .mockRejectedValueOnce(new ApiError("INTERNAL", "boom", 500))
      .mockRejectedValueOnce(new ApiError("CODING_SCHEDULE_RUN_ACTIVE", "run active", 409));
    render(<CodingWorkbenchSchedules taskId="task-9" runActive={false} />);
    await flush();
    for (const expected of ["alert", "status"] as const) {
      await act(async () => {
        fireEvent.click(screen.getByRole("button", { name: /Pause/ }));
        await Promise.resolve();
      });
      await flush();
      expect(screen.getByRole(expected)).toBeInTheDocument();
    }
    expect(screen.queryByRole("alert")).toBeNull();
  });

  // Review 2026-11-29: a wake run that ended before the run read never shows as active, so the
  // fresh read itself settles the wait.
  it("lifts the wait notice when the fresh run read shows no run", async () => {
    lists([schedule(600_000, 0)]);
    vi.mocked(controlCodingSchedule).mockRejectedValue(
      new ApiError("CODING_SCHEDULE_RUN_ACTIVE", "run active", 409),
    );
    let answer = (): void => undefined;
    const follow = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          answer = (): void => {
            resolve(true);
          };
        }),
    );
    render(
      <CodingWorkbenchSchedules taskId="task-9" runActive={false} onWakeMayHaveRun={follow} />,
    );
    await flush();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /Pause/ }));
      await Promise.resolve();
    });
    await flush();
    expect(screen.getByRole("status")).toBeInTheDocument();
    await act(async () => {
      answer();
      await Promise.resolve();
    });
    await flush();
    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.getByRole("button", { name: /Pause/ })).toBeEnabled();
  });

  // Review 2026-11-29: the quiet run read swallows its failure, so only a read that put the run
  // state on screen may settle the wait; a failed one leaves it, and the next good read lifts it.
  it("keeps the wait notice through a failed run read and lifts it on the next good one", async () => {
    lists([schedule(600_000, 0)]);
    vi.mocked(controlCodingSchedule).mockRejectedValue(
      new ApiError("CODING_SCHEDULE_RUN_ACTIVE", "run active", 409),
    );
    const follow = vi.fn<() => Promise<boolean>>().mockResolvedValueOnce(false);
    render(
      <CodingWorkbenchSchedules taskId="task-9" runActive={false} onWakeMayHaveRun={follow} />,
    );
    await flush();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /Pause/ }));
      await Promise.resolve();
    });
    await flush();
    expect(follow).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("status")).toHaveTextContent("Waits until the current run finishes.");
    follow.mockResolvedValueOnce(true);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /Pause/ }));
      await Promise.resolve();
    });
    await flush();
    expect(follow).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("lifts the wait notice on a later background run read, with no second change", async () => {
    // The list read after the held change shows the wake ran: that background read recovers.
    lists([schedule(600_000, 0)], [schedule(600_000, 1)]);
    vi.mocked(controlCodingSchedule).mockRejectedValue(
      new ApiError("CODING_SCHEDULE_RUN_ACTIVE", "run active", 409),
    );
    let admit: (shown: boolean) => void = () => undefined;
    const follow = vi
      .fn<() => Promise<boolean>>()
      .mockResolvedValueOnce(false)
      .mockImplementationOnce(
        () =>
          new Promise<boolean>((resolve) => {
            admit = resolve;
          }),
      );
    render(
      <CodingWorkbenchSchedules taskId="task-9" runActive={false} onWakeMayHaveRun={follow} />,
    );
    await flush();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /Pause/ }));
      await Promise.resolve();
    });
    await flush();
    expect(follow).toHaveBeenCalledTimes(2);
    expect(screen.getByRole("status")).toHaveTextContent("Waits until the current run finishes.");
    await act(async () => {
      admit(true);
      await Promise.resolve();
    });
    expect(screen.queryByRole("status")).toBeNull();
    expect(controlCodingSchedule).toHaveBeenCalledTimes(1);
  });

  it("lifts the wait notice once a run is shown and settles", async () => {
    lists([schedule(600_000, 0)]);
    vi.mocked(controlCodingSchedule).mockRejectedValue(
      new ApiError("CODING_SCHEDULE_RUN_ACTIVE", "run active", 409),
    );
    const { rerender } = render(<CodingWorkbenchSchedules taskId="task-9" runActive={false} />);
    await flush();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /Pause/ }));
      await Promise.resolve();
    });
    await flush();
    expect(screen.getByRole("status")).toBeInTheDocument();
    rerender(<CodingWorkbenchSchedules taskId="task-9" runActive />);
    await flush();
    rerender(<CodingWorkbenchSchedules taskId="task-9" runActive={false} />);
    await flush();
    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.getByRole("button", { name: /Pause/ })).toBeEnabled();
  });
});

describe("a schedule change while the browser is not connected", () => {
  it("waits for the connection instead of reporting a failure", async () => {
    lists([schedule(600_000, 0)]);
    const lost = new ApiError("BROWSER_SESSION_REQUIRED", "connect again", 401);
    vi.mocked(controlCodingSchedule).mockRejectedValue(lost);
    render(<CodingWorkbenchSchedules taskId="task-9" runActive={false} />);
    await flush();
    vi.mocked(fetchCodingSchedules).mockRejectedValue(lost);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: /Pause/ }));
      await Promise.resolve();
    });
    await flush();
    expect(screen.getByRole("status")).toHaveTextContent("This browser is not connected.");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("goes on saying so while the list is still refused although the session was confirmed", async () => {
    vi.mocked(fetchCodingSchedules).mockRejectedValue(
      new ApiError("BROWSER_SESSION_REQUIRED", "connect again", 401),
    );
    const panel = { open: true, onClose: (): void => undefined };
    const { rerender } = render(
      <CodingWorkbenchSchedules taskId="task-9" runActive={false} panel={panel} />,
    );
    await flush();
    expect(screen.getByText(/not connected/u)).toBeInTheDocument();
    // Another read's repair confirms the session and tells nobody; the window draws itself again.
    act(() => markAppSessionChanged());
    rerender(<CodingWorkbenchSchedules taskId="task-9" runActive={false} panel={{ ...panel }} />);

    expect(screen.getByText(/not connected/u)).toBeInTheDocument();
  });
});
