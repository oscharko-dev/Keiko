import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as api from "@/lib/browser-approval-api";
import * as restart from "@/lib/server-restart";
import { codingAppSessionPairingSettled } from "@/lib/coding-app-session-client";
import { resetClientDiagnosticWriter, setClientDiagnosticWriter } from "@/lib/client-diagnostics";
import { openLauncherBrowser } from "@/lib/launcher-browser-client";
import { BrowserSessionWait } from "../BrowserSessionWait";
import { BrowserApprovalNotice } from "./BrowserApprovalNotice";

// The header's notice and a window's card, wired as in the application.
vi.mock("@/lib/launcher-browser-client", () => ({ openLauncherBrowser: vi.fn() }));
vi.mock("@/lib/browser-approval-api", () => ({ inspectBrowserApprovals: vi.fn() }));
vi.mock("@/lib/coding-app-session-client", async (original) => ({
  ...(await original<typeof import("@/lib/coding-app-session-client")>()),
  codingAppSessionPairingSettled: vi.fn(),
}));
vi.mock("@/lib/server-restart", () => ({
  noteConnectedServerInstance: vi.fn(),
  sessionEndedByRestart: vi.fn(),
}));

let state: "active" | "unavailable" | "broken";

beforeEach(() => {
  vi.useFakeTimers();
  vi.resetAllMocks();
  state = "unavailable";
  vi.mocked(codingAppSessionPairingSettled).mockResolvedValue(false);
  vi.mocked(api.inspectBrowserApprovals).mockImplementation(async () => {
    if (state === "broken") throw new Error("down");
    return state === "active" ? { state, requests: [], approvals: [] } : { state };
  });
  vi.mocked(restart.noteConnectedServerInstance).mockResolvedValue(undefined);
  vi.mocked(restart.sessionEndedByRestart).mockResolvedValue(false);
  vi.mocked(openLauncherBrowser).mockResolvedValue("opened");
  setClientDiagnosticWriter(() => undefined);
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  resetClientDiagnosticWriter();
});

const elapse = (milliseconds: number): Promise<void> =>
  act(async () => {
    await vi.advanceTimersByTimeAsync(milliseconds);
  });

async function renderBoth(holds: boolean): Promise<HTMLElement> {
  render(
    <>
      <BrowserApprovalNotice compact />
      <BrowserSessionWait draft holds={holds} />
    </>,
  );
  await elapse(0);
  return screen.getByRole("status");
}

const cardButton = (card: HTMLElement): HTMLElement => {
  const button = card.querySelector("button");
  if (button === null) throw new Error("the card has no button");
  return button;
};

describe("a waiting card and the header's connect flow", () => {
  it("shows the progress, launches once, and offers another try when unconfirmed", async () => {
    const card = await renderBoth(false);

    fireEvent.click(cardButton(card));
    await elapse(0);
    fireEvent.click(cardButton(card));
    expect(cardButton(card)).toBeDisabled();
    expect(openLauncherBrowser).toHaveBeenCalledOnce();

    await elapse(15_000);
    expect(cardButton(card)).toBeEnabled();
    expect(cardButton(card)).toHaveTextContent("Retry");
  });

  it("ends the progress when the header already reads active", async () => {
    state = "active";
    const card = await renderBoth(true);

    fireEvent.click(cardButton(card));
    await elapse(100);

    expect(openLauncherBrowser).toHaveBeenCalledOnce();
    expect(cardButton(card)).toBeEnabled();
    expect(cardButton(card)).toHaveTextContent("Connect browser");
  });

  it("reads a failed check again from the card instead of launching", async () => {
    state = "broken";
    const card = await renderBoth(false);
    const reads = vi.mocked(api.inspectBrowserApprovals).mock.calls.length;

    fireEvent.click(cardButton(card));
    await elapse(0);

    expect(openLauncherBrowser).not.toHaveBeenCalled();
    expect(vi.mocked(api.inspectBrowserApprovals).mock.calls.length).toBeGreaterThan(reads);
  });
});
