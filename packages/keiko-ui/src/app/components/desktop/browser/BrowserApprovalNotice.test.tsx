import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { stubFetchWithoutChatPage } from "@/test-utils/chat-page-fixture";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BrowserApprovalManagementResult } from "@oscharko-dev/keiko-contracts/runtime/coding-app-session";
import * as api from "@/lib/browser-approval-api";
import { ApiError, askGrounded, sendDesktopChatStream } from "@/lib/api";
import { readChatDraft, writeChatDraft } from "@/lib/chat-draft-api";
import { bffFetchJson } from "@/lib/http";
import { openLauncherBrowser } from "@/lib/launcher-browser-client";
vi.mock("@/lib/launcher-browser-client", () => ({ openLauncherBrowser: vi.fn() }));
import {
  codingAppSessionPairingSettled,
  ensureLocalCodingAppSession,
  notifyCodingAppSessionEstablished,
  useCodingAppSessionRedemptions,
  type CodingAppSessionPairingSeams,
} from "@/lib/coding-app-session-client";
import { resetClientDiagnosticWriter, setClientDiagnosticWriter } from "@/lib/client-diagnostics";
import { BrowserApprovalNotice } from "./BrowserApprovalNotice";
import { BrowserApprovalSettings } from "./BrowserApprovalSettings";

vi.mock("@/lib/browser-approval-api", () => ({
  inspectBrowserApprovals: vi.fn(),
  approveBrowserRequest: vi.fn(),
  revokeBrowserApproval: vi.fn(),
  requestBrowserApproval: vi.fn(),
  requestBrowserChallenge: vi.fn(),
  proveBrowserApproval: vi.fn(),
}));
vi.mock("@/lib/coding-app-session-client", async (original) => ({
  ...(await original<typeof import("@/lib/coding-app-session-client")>()),
  codingAppSessionPairingSettled: vi.fn(),
}));

let active = true;
let inspectionClock = 0;
function inspection(): BrowserApprovalManagementResult {
  return active
    ? {
        state: "active",
        requests: [],
        approvals: [
          {
            approvalId: `bra_${"a".repeat(32)}`,
            remembered: true,
            approvedAtMs: 1_800_000_000_000,
            expiresAtMs: 1_800_003_600_000,
            lastUsedAtMs: 1_800_000_000_000,
            publicKeyFingerprint: "b".repeat(64),
          },
        ],
      }
    : { state: "unavailable" };
}

function repairSeams(post: () => Promise<unknown>): CodingAppSessionPairingSeams {
  return {
    readFragment: () => "",
    stripFragment: () => undefined,
    postPairing: async () => undefined,
    postLocalSession: post,
  };
}

function RefreshCounter(): ReactNode {
  return <output aria-label="Session refresh revision">{useCodingAppSessionRedemptions()}</output>;
}

beforeEach(() => {
  vi.resetAllMocks();
  // Independent cases are separate denial bursts, beyond the production five-second cooldown.
  inspectionClock += 10_000;
  vi.spyOn(performance, "now").mockReturnValue(inspectionClock);
  active = true;
  vi.mocked(codingAppSessionPairingSettled).mockResolvedValue(false);
  vi.mocked(api.inspectBrowserApprovals).mockImplementation(async () => inspection());
  vi.mocked(api.revokeBrowserApproval).mockImplementation(async () => {
    active = false;
    return { state: "accepted" };
  });
  setClientDiagnosticWriter(() => undefined);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  resetClientDiagnosticWriter();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("browser notice authentication lifecycle", () => {
  it.each(["grounded", "streamed", "draft"] as const)(
    "reinspects only session-concealing %s mutation refusals",
    async (surface) => {
      render(<BrowserApprovalNotice compact />);
      await waitFor(() => expect(api.inspectBrowserApprovals).toHaveBeenCalledOnce());
      expect(screen.queryByRole("button", { name: "Connect browser" })).toBeNull();
      active = false;
      const fetchMock = vi.fn().mockImplementation(
        async () =>
          new Response(
            JSON.stringify({
              error: { code: "NOT_FOUND", message: "Private resource not found." },
            }),
            { status: 404, headers: { "Content-Type": "application/json" } },
          ),
      );
      stubFetchWithoutChatPage(fetchMock);
      await act(async () => {
        const pending =
          surface === "grounded"
            ? askGrounded({
                chatId: "a",
                content: "Retain this prompt.",
                expectedSkillSelectionRevision: 1,
              })
            : surface === "streamed"
              ? sendDesktopChatStream(
                  { chatId: "a", projectPath: "/workspace", content: "Retain this prompt." },
                  new AbortController().signal,
                  {
                    onToken: () => undefined,
                    onDone: () => undefined,
                    onError: () => undefined,
                    onCancelled: () => undefined,
                  },
                )
              : writeChatDraft("a", { text: "Retain this prompt.", expectedRevision: 1 });
        await expect(pending).rejects.toMatchObject({ code: "NOT_FOUND", status: 404 });
      });
      // ADR-0141 D6: only private drafts conceal missing session authority here.
      // Ordinary missing Chat responses stay final and do not invalidate the held inspection.
      if (surface === "draft") await screen.findByRole("button", { name: "Connect browser" });
      else expect(screen.queryByRole("button", { name: "Connect browser" })).toBeNull();
      expect(fetchMock).toHaveBeenCalledOnce();
      expect(api.inspectBrowserApprovals).toHaveBeenCalledTimes(surface === "draft" ? 3 : 1);
      expect(api.requestBrowserApproval).not.toHaveBeenCalled();
      expect(openLauncherBrowser).not.toHaveBeenCalled();
    },
  );

  it.each([
    [401, "UNAUTHORIZED", true],
    [403, "FORBIDDEN", true],
    [403, "PATH_ESCAPE", false],
    [409, "SKILL_SELECTION_CHANGED", false],
    [404, "OTHER_NOT_FOUND", false],
  ] as const)(
    "reinspects only session-relevant mutation refusals: %s %s",
    async (status, code, expected) => {
      render(<BrowserApprovalNotice compact />);
      await waitFor(() => expect(api.inspectBrowserApprovals).toHaveBeenCalledOnce());
      active = false;
      const fetchMock = vi.fn().mockImplementation(
        async () =>
          new Response(
            JSON.stringify({
              error: { code, message: "Refused." },
            }),
            { status },
          ),
      );
      vi.stubGlobal("fetch", fetchMock);
      await act(async () => {
        await expect(
          bffFetchJson("/api/chats/a/draft", { method: "PUT", body: "{}" }),
        ).rejects.toMatchObject({ status, code });
      });
      if (expected) await screen.findByRole("button", { name: "Connect browser" });
      else expect(screen.queryByRole("button", { name: "Connect browser" })).toBeNull();
      expect(api.inspectBrowserApprovals).toHaveBeenCalledTimes(expected ? 3 : 1);
      expect(fetchMock).toHaveBeenCalledOnce();
    },
  );

  it("does not recurse when session-dependent follow-up reads are also concealed", async () => {
    render(<BrowserApprovalNotice compact />);
    await waitFor(() => expect(api.inspectBrowserApprovals).toHaveBeenCalledOnce());
    const fetchMock = vi.fn().mockImplementation(
      async () =>
        new Response(
          JSON.stringify({
            error: { code: "NOT_FOUND", message: "Private resource not found." },
          }),
          { status: 404, headers: { "Content-Type": "application/json" } },
        ),
    );
    vi.stubGlobal("fetch", fetchMock);
    await expect(readChatDraft("a")).rejects.toMatchObject({ status: 404 });
    await expect(bffFetchJson("/api/chats/a/skill")).rejects.toMatchObject({ status: 404 });
    expect(api.inspectBrowserApprovals).toHaveBeenCalledOnce();
    expect(screen.queryByRole("button", { name: "Connect browser" })).toBeNull();
  });

  it("preserves genuine missing-resource errors when the authoritative session is still active", async () => {
    render(<BrowserApprovalNotice compact />);
    await waitFor(() => expect(api.inspectBrowserApprovals).toHaveBeenCalledOnce());
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            error: { code: "NOT_FOUND", message: "Chat not found." },
          }),
          { status: 404 },
        ),
      ),
    );
    await act(async () => {
      await expect(
        askGrounded({ chatId: "removed", content: "Keep this prompt." }),
      ).rejects.toMatchObject(new ApiError("NOT_FOUND", "Chat not found.", 404));
    });
    // ADR-0141 D6 preserves ordinary missing-resource errors without a global refresh.
    expect(api.inspectBrowserApprovals).toHaveBeenCalledOnce();
    expect(screen.queryByRole("button", { name: "Connect browser" })).toBeNull();
  });

  it("connects in one click through the native launcher without a code dialog", async () => {
    active = false;
    vi.mocked(openLauncherBrowser).mockImplementation(async () => {
      active = true;
      return "opened";
    });
    render(<BrowserApprovalNotice compact />);
    fireEvent.click(await screen.findByRole("button", { name: "Connect browser" }));
    await waitFor(() => expect(openLauncherBrowser).toHaveBeenCalledOnce());
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "Connect browser" })).toBeNull(),
    );
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(api.requestBrowserApproval).not.toHaveBeenCalled();
    expect(api.approveBrowserRequest).not.toHaveBeenCalled();
  });

  it("reports an opener failure without starting the code flow or changing saved work", async () => {
    active = false;
    vi.mocked(openLauncherBrowser).mockRejectedValueOnce(new TypeError("unavailable"));
    render(<BrowserApprovalNotice compact />);
    fireEvent.click(await screen.findByRole("button", { name: "Connect browser" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("reopen Keiko from its launcher");
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(api.requestBrowserApproval).not.toHaveBeenCalled();
  });

  it("does not treat a launcher acknowledgement as authenticated access and offers a retry", async () => {
    active = false;
    vi.mocked(openLauncherBrowser).mockResolvedValue("opened");
    render(<BrowserApprovalNotice compact />);
    const button = await screen.findByRole("button", { name: "Connect browser" });
    vi.useFakeTimers();
    fireEvent.click(button);
    // The answer "opened" arrives first; the wait for the connection starts with it.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
    });
    // The opener said "opened": the person is told what happened, not that Keiko failed (#4370).
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Keiko opened the connection in a new browser window or tab. If it opened in another browser or profile, continue there.",
    );
    expect(screen.getByRole("alert")).not.toHaveTextContent("reopen Keiko from its launcher");
    // It claims nothing about which browser the server chose, and gives no advice on the default.
    expect(screen.getByRole("alert")).not.toHaveTextContent(/default browser|your default/u);
    expect(screen.getByRole("alert").textContent).not.toMatch(/Chrome|Safari|Firefox|Edge|Arc/u);
    expect(screen.getByRole("button", { name: "Retry" })).toBeEnabled();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("keeps waiting while a slow opener has not answered yet", async () => {
    active = false;
    let answer: () => void = () => undefined;
    vi.mocked(openLauncherBrowser).mockReturnValueOnce(
      new Promise((resolve) => {
        answer = (): void => resolve("opened");
      }),
    );
    render(<BrowserApprovalNotice compact />);
    const button = await screen.findByRole("button", { name: "Connect browser" });
    vi.useFakeTimers();
    fireEvent.click(button);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000);
    });
    // A cold script host on a managed computer is slow, not failed.
    expect(screen.queryByRole("alert")).toBeNull();
    await act(async () => {
      answer();
      await vi.advanceTimersByTimeAsync(0);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(15_000);
    });
    expect(screen.getByRole("alert")).toHaveTextContent("opened the connection in a new browser");
  });

  it("forgets an opener failure that arrives after the browser was connected", async () => {
    active = false;
    let fail: (error: Error) => void = () => undefined;
    vi.mocked(openLauncherBrowser).mockReturnValueOnce(
      new Promise((_resolve, reject) => {
        fail = reject;
      }),
    );
    render(<BrowserApprovalNotice compact />);
    fireEvent.click(await screen.findByRole("button", { name: "Connect browser" }));
    active = true;
    fireEvent.focus(window);
    await waitFor(() => expect(screen.queryByRole("button")).toBeNull());
    await act(async () => fail(new TypeError("late")));
    // A later, unrelated loss of the session offers the connection, not the old failure.
    active = false;
    fireEvent.focus(window);
    expect(await screen.findByRole("button", { name: "Connect browser" })).toBeEnabled();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("forgets an opener failure that arrives after the connection came and was lost", async () => {
    active = false;
    let fail: (error: Error) => void = () => undefined;
    vi.mocked(openLauncherBrowser).mockReturnValueOnce(
      new Promise((_resolve, reject) => {
        fail = reject;
      }),
    );
    render(<BrowserApprovalNotice compact />);
    fireEvent.click(await screen.findByRole("button", { name: "Connect browser" }));
    active = true;
    fireEvent.focus(window);
    await waitFor(() => expect(screen.queryByRole("button")).toBeNull());
    active = false;
    fireEvent.focus(window);
    await screen.findByRole("button", { name: "Connect browser" });
    await act(async () => fail(new TypeError("late")));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.getByRole("button", { name: "Connect browser" })).toBeEnabled();
  });

  it("waits calmly while an earlier request is still opening the browser", async () => {
    active = false;
    vi.mocked(openLauncherBrowser).mockResolvedValueOnce("busy");
    render(<BrowserApprovalNotice compact />);
    const button = await screen.findByRole("button", { name: "Connect browser" });
    vi.useFakeTimers();
    fireEvent.click(button);
    // The wait for the connection starts with the answer.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(14_000);
    });
    expect(screen.getByRole("button", { name: "Connecting…" })).toBeDisabled();
    expect(screen.queryByRole("alert")).toBeNull();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });
    // Nothing failed: the button is offered again, without a claim about the other window.
    expect(screen.getByRole("button", { name: "Connect browser" })).toBeEnabled();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it.each([
    [false, /After restarting, wait up to a minute and try again/u],
    [true, "New browsers can't connect yet."],
  ])("says calmly that new browsers have to wait (compact: %s)", async (compact, text) => {
    active = false;
    vi.mocked(openLauncherBrowser).mockResolvedValueOnce("held");
    render(<BrowserApprovalNotice compact={compact} />);
    fireEvent.click(await screen.findByRole("button", { name: "Connect browser" }));
    const status = await screen.findByRole("status");
    expect(status).toHaveTextContent(text);
    if (compact) {
      const narrowText = status.closest("aside")?.querySelector('[aria-hidden="true"] span[title]');
      expect(narrowText).toHaveTextContent("New browsers can't connect yet.");
    }
    expect(screen.getByRole("button", { name: "Connect browser" })).toBeEnabled();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("forgets a failure on screen once the browser was connected", async () => {
    active = false;
    vi.mocked(openLauncherBrowser).mockRejectedValueOnce(new TypeError("unavailable"));
    render(<BrowserApprovalNotice compact />);
    fireEvent.click(await screen.findByRole("button", { name: "Connect browser" }));
    await screen.findByRole("alert");
    active = true;
    fireEvent.focus(window);
    await waitFor(() => expect(screen.queryByRole("button")).toBeNull());
    active = false;
    fireEvent.focus(window);
    expect(await screen.findByRole("button", { name: "Connect browser" })).toBeEnabled();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("still says that the window opened elsewhere when a retry finds the server busy", async () => {
    active = false;
    vi.mocked(openLauncherBrowser).mockResolvedValueOnce("opened").mockResolvedValueOnce("busy");
    render(<BrowserApprovalNotice compact />);
    const button = await screen.findByRole("button", { name: "Connect browser" });
    vi.useFakeTimers();
    const settle = (ms: number): Promise<void> =>
      act(async () => {
        await vi.advanceTimersByTimeAsync(ms);
      });
    fireEvent.click(button);
    await settle(0);
    await settle(15_000);
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await settle(0);
    expect(openLauncherBrowser).toHaveBeenCalledTimes(2);
    expect(screen.getByRole("alert")).toHaveTextContent("opened the connection in a new browser");
  });

  it("keeps a failure on screen when the retry comes too early", async () => {
    active = false;
    vi.mocked(openLauncherBrowser)
      .mockRejectedValueOnce(new TypeError("unavailable"))
      .mockResolvedValueOnce("busy");
    render(<BrowserApprovalNotice compact />);
    fireEvent.click(await screen.findByRole("button", { name: "Connect browser" }));
    await screen.findByRole("alert");
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(openLauncherBrowser).toHaveBeenCalledTimes(2));
    expect(await screen.findByRole("alert")).toHaveTextContent("reopen Keiko from its launcher");
    expect(screen.getByRole("button", { name: "Retry" })).toBeEnabled();
  });

  it.each(["fails", "opens"] as const)(
    "does not apply the late answer of an earlier attempt that %s to the running one",
    async (late) => {
      active = false;
      const answers: { resolve: () => void; reject: (error: Error) => void }[] = [];
      vi.mocked(openLauncherBrowser).mockImplementation(
        () =>
          new Promise((resolve, reject) => {
            answers.push({ resolve: (): void => resolve("opened"), reject });
          }),
      );
      render(<BrowserApprovalNotice compact />);
      fireEvent.click(await screen.findByRole("button", { name: "Connect browser" }));
      // Connected another way, then lost again, then a second attempt.
      active = true;
      fireEvent.focus(window);
      await waitFor(() => expect(screen.queryByRole("button")).toBeNull());
      active = false;
      fireEvent.focus(window);
      fireEvent.click(await screen.findByRole("button", { name: "Connect browser" }));
      await waitFor(() => expect(answers).toHaveLength(2));
      vi.useFakeTimers();
      await act(async () => {
        if (late === "fails") answers[0]?.reject(new TypeError("late"));
        else answers[0]?.resolve();
        await vi.advanceTimersByTimeAsync(15_000);
      });
      expect(screen.queryByRole("alert")).toBeNull();
      // The second attempt's own answer still counts.
      await act(async () => {
        answers[1]?.reject(new TypeError("unavailable"));
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(screen.getByRole("alert")).toHaveTextContent("reopen Keiko from its launcher");
    },
  );

  it("keeps the launcher text when the opener itself failed, and names no browser", async () => {
    active = false;
    vi.mocked(openLauncherBrowser).mockRejectedValueOnce(new TypeError("unavailable"));
    render(<BrowserApprovalNotice compact />);
    fireEvent.click(await screen.findByRole("button", { name: "Connect browser" }));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("reopen Keiko from its launcher");
    expect(alert).not.toHaveTextContent("new browser window");
    expect(alert.textContent).not.toMatch(/Chrome|Safari|Firefox|Edge|Arc/u);
  });

  it("keeps compact inventory retry read-only", async () => {
    active = false;
    vi.mocked(api.inspectBrowserApprovals).mockRejectedValueOnce(new TypeError("offline"));
    render(<BrowserApprovalNotice compact />);
    fireEvent.click(await screen.findByRole("button", { name: "Retry" }));
    await screen.findByRole("button", { name: "Connect browser" });
    expect(api.requestBrowserApproval).not.toHaveBeenCalled();
    expect(api.approveBrowserRequest).not.toHaveBeenCalled();
  });

  it("rechecks a local self-revocation without waiting for focus", async () => {
    render(
      <>
        <BrowserApprovalNotice />
        <BrowserApprovalSettings />
      </>,
    );
    const revoke = await screen.findByRole("button", { name: "Revoke approval" });
    expect(screen.queryByRole("button", { name: "Connect browser" })).toBeNull();
    fireEvent.click(revoke);
    await screen.findByRole("button", { name: "Connect browser" });
    expect(api.revokeBrowserApproval).toHaveBeenCalledOnce();
    expect(vi.mocked(api.inspectBrowserApprovals).mock.calls.length).toBeLessThanOrEqual(8);
  });

  it("inspects after a repair acknowledgement and never treats that acknowledgement as authority", async () => {
    render(<BrowserApprovalNotice />);
    await waitFor(() => expect(api.inspectBrowserApprovals).toHaveBeenCalledOnce());
    active = false;
    const post = vi.fn().mockResolvedValue({ schemaVersion: "1" });
    await act(async () => {
      expect(await ensureLocalCodingAppSession(repairSeams(post))).toBe(true);
    });
    await screen.findByRole("button", { name: "Connect browser" });
    expect(post).toHaveBeenCalledOnce();
  });

  it("also rechecks protected availability after a failed repair", async () => {
    render(<BrowserApprovalNotice />);
    await waitFor(() => expect(api.inspectBrowserApprovals).toHaveBeenCalledOnce());
    active = false;
    await act(async () => {
      expect(
        await ensureLocalCodingAppSession(
          repairSeams(async () => {
            throw new TypeError("offline");
          }),
        ),
      ).toBe(false);
    });
    await screen.findByRole("button", { name: "Connect browser" });
  });

  it("refreshes dependent readers after focus verifies a newly usable cookie, without a notification loop", async () => {
    active = false;
    render(
      <>
        <BrowserApprovalNotice />
        <RefreshCounter />
      </>,
    );
    await screen.findByRole("button", { name: "Connect browser" });
    const before = Number(screen.getByLabelText("Session refresh revision").textContent);
    active = true;
    fireEvent.focus(window);
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "Connect browser" })).toBeNull(),
    );
    await waitFor(() =>
      expect(Number(screen.getByLabelText("Session refresh revision").textContent)).toBeGreaterThan(
        before,
      ),
    );
    const after = screen.getByLabelText("Session refresh revision").textContent;
    const reads = vi.mocked(api.inspectBrowserApprovals).mock.calls.length;
    fireEvent.focus(window);
    await waitFor(() =>
      expect(vi.mocked(api.inspectBrowserApprovals).mock.calls.length).toBeGreaterThan(reads),
    );
    expect(screen.getByLabelText("Session refresh revision").textContent).toBe(after);
  });

  it("tells dependent readers of one session once, and of the next one again", async () => {
    let clock = inspectionClock;
    vi.spyOn(performance, "now").mockImplementation(() => (clock += 1));
    active = false;
    render(
      <>
        <BrowserApprovalNotice />
        <BrowserApprovalNotice compact />
        <RefreshCounter />
      </>,
    );
    const revision = (): number =>
      Number(screen.getByLabelText("Session refresh revision").textContent);
    const connected = (): Promise<void> =>
      waitFor(() => expect(screen.queryByRole("button", { name: "Connect browser" })).toBeNull());
    expect(await screen.findAllByRole("button", { name: "Connect browser" })).toHaveLength(2);
    const before = revision();

    // The pairing announces its session; the notices then find it active on their own read.
    active = true;
    act(() => notifyCodingAppSessionEstablished());
    await connected();
    expect(revision()).toBe(before + 1);

    // The next session comes from another tab: only the notices' read finds it.
    active = false;
    fireEvent.focus(window);
    await screen.findAllByRole("button", { name: "Connect browser" });
    // Both notices say that the session changed, after they are drawn.
    await waitFor(() => expect(revision()).toBe(before + 3));
    const lost = revision();
    active = true;
    fireEvent.focus(window);
    await connected();
    await waitFor(() => expect(revision()).toBe(lost + 1));
  });

  // The windows' own reads can be lost in the same gap, so what was announced before it is void.
  it.each(["failed", "found no session"])(
    "tells dependent readers again when a read after the announcement %s",
    async (outcome) => {
      let clock = inspectionClock;
      vi.spyOn(performance, "now").mockImplementation(() => (clock += 1));
      active = false;
      render(
        <>
          <BrowserApprovalNotice />
          <RefreshCounter />
        </>,
      );
      const revision = (): number =>
        Number(screen.getByLabelText("Session refresh revision").textContent);
      const inspect = vi.mocked(api.inspectBrowserApprovals);
      const readAgain = async (act_: () => void): Promise<void> => {
        const reads = inspect.mock.calls.length;
        act(act_);
        await waitFor(() => expect(inspect.mock.calls.length).toBeGreaterThan(reads));
        await act(async () => Promise.resolve());
      };
      await screen.findByRole("button", { name: "Connect browser" });
      if (outcome === "failed") {
        inspect.mockRejectedValue(new TypeError("offline"));
        // Already failing before the announcement: the next failure changes no state.
        await readAgain(() => fireEvent.focus(window));
      }
      await readAgain(() => notifyCodingAppSessionEstablished());
      const announced = revision();

      active = true;
      inspect.mockImplementation(async () => inspection());
      fireEvent.focus(window);
      await waitFor(() => expect(revision()).toBe(announced + 1));
    },
  );

  it("ignores an obsolete active response delivered after a newer unavailable inspection", async () => {
    let deliver: ((value: BrowserApprovalManagementResult) => void) | undefined;
    const old = inspection();
    vi.mocked(api.inspectBrowserApprovals).mockImplementationOnce(
      () =>
        new Promise((resolve): void => {
          deliver = resolve;
        }),
    );
    active = false;
    render(<BrowserApprovalNotice />);
    await waitFor(() => expect(deliver).toBeDefined());
    fireEvent.focus(window);
    await screen.findByRole("button", { name: "Connect browser" });
    expect(vi.mocked(api.inspectBrowserApprovals).mock.calls[0]?.[0]?.aborted).toBe(true);
    await act(async () => {
      deliver?.(old);
    });
    expect(screen.getByRole("button", { name: "Connect browser" })).toBeInTheDocument();
  });
});
