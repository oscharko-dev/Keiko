// #4673: a slow launcher pairing has its own bound, apart from the ownership read that follows, so
// a pairing that succeeds late still mounts the desktop by itself; and an unpaired browser whose
// connection notice cannot load still gets a recovery control instead of an empty surface.
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WorkspacePersistenceBoundary, type BrowserBoot } from "./WorkspacePersistenceBoundary";
// The boundary loads its restoration notices on demand; loading the module first keeps that
// on-demand import from racing the fake clock these tests drive.
import "./WorkspaceRestorationNotice";

vi.mock("./browser/BrowserApprovalNotice", () => {
  throw new Error("Loading chunk failed.");
});

const STORAGE_ID = "b".repeat(64);

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("workspace boot with a launcher pairing (#4673)", () => {
  it("mounts the desktop when a pending pairing succeeds after the ownership bound", async () => {
    vi.useFakeTimers();
    let paired = false;
    const boot: BrowserBoot = {
      pairingPending: () => true,
      // Like the shared boot, the wait ends early when its signal aborts.
      settled: (signal) =>
        new Promise((resolve, reject) => {
          const timer = setTimeout(() => {
            paired = true;
            resolve(undefined);
          }, 12_000);
          signal.addEventListener("abort", () => {
            clearTimeout(timer);
            reject(new DOMException("Aborted", "AbortError"));
          });
        }),
    };
    const read = vi.fn(() =>
      Promise.resolve(
        paired
          ? new Response(JSON.stringify({ workspace: { storageId: STORAGE_ID } }))
          : new Response("{}", { status: 401 }),
      ),
    );
    vi.stubGlobal("fetch", read);
    render(
      <WorkspacePersistenceBoundary browserBoot={boot}>
        <main>Owned workspace</main>
      </WorkspacePersistenceBoundary>,
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(12_000);
    });
    expect(screen.getByRole("main")).toHaveTextContent("Owned workspace");
    expect(read).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("offers a recovery control when the connection notice cannot be loaded", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve(new Response("{}", { status: 401 }))),
    );
    const reload = vi.fn();
    vi.stubGlobal("location", { ...window.location, reload });
    render(
      <WorkspacePersistenceBoundary>
        <main>Owned workspace</main>
      </WorkspacePersistenceBoundary>,
    );
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Your workspace could not be opened");
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(reload).toHaveBeenCalledOnce();
  });
});
