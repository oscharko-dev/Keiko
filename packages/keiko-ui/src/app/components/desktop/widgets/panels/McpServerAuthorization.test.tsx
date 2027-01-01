import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { I18nProvider } from "@/lib/i18n";
import { ApiError } from "@/lib/api";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import { bffFetchJson } from "@/lib/http";
import { withMcpSettingsChange } from "../../useMcpServerChoices";
import { McpServerAuthorization } from "./McpServerAuthorization";
vi.mock("@/lib/http", async (original) => ({
  ...(await original<typeof import("@/lib/http")>()),
  bffFetchJson: vi.fn(),
}));
vi.mock("@/lib/client-diagnostics", async (original) => ({
  ...(await original<typeof import("@/lib/client-diagnostics")>()),
  reportClientDiagnostic: vi.fn(),
}));
vi.mock("../../useMcpServerChoices", async (original) => {
  const actual = await original<typeof import("../../useMcpServerChoices")>();
  const change = vi.fn(actual.withMcpSettingsChange);
  return {
    ...actual,
    withMcpSettingsChange: change,
    writeMcpSettings: (path: string, init: RequestInit): Promise<unknown> =>
      change(() => bffFetchJson(path, init)),
  };
});
const api = vi.mocked(bffFetchJson);
const listsReadAgain = vi.mocked(withMcpSettingsChange);
afterEach(() => {
  vi.useRealTimers();
});
beforeEach(() => {
  api.mockReset();
  listsReadAgain.mockClear();
  vi.mocked(reportClientDiagnostic).mockClear();
});
function panel(authorized = false): ReturnType<typeof vi.fn> {
  const changed = vi.fn();
  render(
    <I18nProvider>
      <McpServerAuthorization name="synthetic" authorized={authorized} onChange={changed} />
    </I18nProvider>,
  );
  return changed;
}
it("opens the validated sign-in URL and observes completion without repeating the start", async () => {
  let finish!: (answer: unknown) => void;
  const status = new Promise<unknown>((resolve) => {
    finish = resolve;
  });
  api
    .mockResolvedValueOnce({
      outcome: "started",
      attemptId: "con_synthetic",
      authorizationUrl: "https://identity.example.test/authorize",
      expiresAtMs: Date.now() + 300_000,
    })
    .mockReturnValueOnce(status);
  const changed = panel();
  fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
  const link = await screen.findByRole("link", { name: "Open sign-in page" });
  expect(link).toHaveAttribute("href", "https://identity.example.test/authorize");
  expect(link).toHaveAttribute("rel", "noopener noreferrer");
  await act(async () => {
    finish({ state: "complete" });
  });
  await waitFor(() => expect(changed).toHaveBeenCalledTimes(1));
  expect(listsReadAgain).toHaveBeenCalledOnce();
  expect(api.mock.calls.filter(([path]) => path.endsWith("/authorization"))).toHaveLength(1);
  expect(screen.queryByRole("link")).not.toBeInTheDocument();
});
const startedAttempt = (attemptId: string): unknown => ({
  outcome: "started",
  attemptId,
  authorizationUrl: "https://identity.example.test/authorize",
  expiresAtMs: Date.now() + 300_000,
});
it("shows a running sign-in again in a reopened panel and follows it only once", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  api.mockImplementation((path) =>
    Promise.resolve(
      path.endsWith("/status") ? { state: "pending" } : startedAttempt("con_reopened"),
    ),
  );
  const looks = (): number => api.mock.calls.filter(([path]) => path.endsWith("/status")).length;
  panel();
  fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
  await screen.findByRole("link", { name: "Open sign-in page" });
  cleanup();
  panel();
  cleanup();
  panel();
  expect(screen.getByRole("link", { name: "Open sign-in page" })).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Sign in" })).not.toBeInTheDocument();
  const before = looks();
  await act(() => vi.advanceTimersByTimeAsync(2000));
  expect(looks() - before).toBe(1);
  // The attempt ends: no later panel shows it.
  api.mockImplementation(() => Promise.resolve({ state: "complete" }));
  await act(() => vi.advanceTimersByTimeAsync(2000));
  expect(screen.queryByRole("link")).not.toBeInTheDocument();
  cleanup();
  panel();
  expect(screen.getByRole("button", { name: "Sign in" })).toBeInTheDocument();
});
it("keeps a start in flight reserved across panel mounts", async () => {
  let finishStart!: (value: unknown) => void;
  api.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finishStart = resolve;
      }),
  );
  api.mockImplementation((path) =>
    path.endsWith("/status")
      ? Promise.resolve({ state: "complete" })
      : Promise.reject(new TypeError("duplicate start")),
  );
  panel();
  fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
  cleanup();
  const reopened = panel();
  const start = screen.getByRole("button", { name: "Sign in" });
  const wasDisabled = (start as HTMLButtonElement).disabled;
  fireEvent.click(start);
  await act(async () => finishStart(startedAttempt("con_startreserved")));
  expect(wasDisabled).toBe(true);
  expect(api.mock.calls.filter(([path]) => path.endsWith("/authorization"))).toHaveLength(1);
  expect(reopened).toHaveBeenCalledOnce();
});
it("follows a sign-in whose start was answered after the panel was closed", async () => {
  let answer!: (value: unknown) => void;
  api.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        answer = resolve;
      }),
  );
  panel();
  fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
  cleanup();
  api.mockResolvedValue({ state: "complete" });
  await act(async () => answer(startedAttempt("con_late")));
  await waitFor(() => expect(listsReadAgain).toHaveBeenCalledOnce());
  panel();
  expect(screen.getByRole("button", { name: "Sign in" })).toBeInTheDocument();
});
it("offers to sign in again in a panel reopened after a cancel", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  api.mockImplementation((path) =>
    Promise.resolve(
      path.endsWith("/status") ? { state: "pending" } : startedAttempt("con_cancelled"),
    ),
  );
  panel();
  fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
  await screen.findByRole("link", { name: "Open sign-in page" });
  api.mockImplementation(() => Promise.resolve({ state: "cancelled" }));
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  await screen.findByRole("button", { name: "Sign in" });
  cleanup();
  panel();
  expect(screen.getByRole("button", { name: "Sign in" })).toBeInTheDocument();
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  // Let the cancelled attempt's last look happen inside this test.
  await act(() => vi.advanceTimersByTimeAsync(2000));
});
it("keeps a cancel in flight reserved across panel mounts", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  let finishCancel!: (answer: unknown) => void;
  let state = "pending";
  api.mockImplementation((path) => {
    if (path.endsWith("/cancel"))
      return new Promise((resolve) => {
        finishCancel = resolve;
      });
    if (path.endsWith("/status")) return Promise.resolve({ state });
    return Promise.resolve(startedAttempt("con_cancelling"));
  });
  panel();
  fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
  await screen.findByRole("link", { name: "Open sign-in page" });
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  cleanup();
  panel();
  const cancel = screen.getByRole("button", { name: "Cancel" });
  const wasDisabled = (cancel as HTMLButtonElement).disabled;
  const firstCancel = finishCancel;
  fireEvent.click(cancel);
  state = "cancelled";
  await act(async () => {
    firstCancel({ state });
    finishCancel({ state });
    await vi.advanceTimersByTimeAsync(2000);
  });
  expect(wasDisabled).toBe(true);
  expect(api.mock.calls.filter(([path]) => path.endsWith("/cancel"))).toHaveLength(1);
  expect(screen.getByRole("button", { name: "Sign in" })).toBeEnabled();
});
it("keeps a newer attempt when a cancel is answered late", async () => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  let answerCancel!: (value: unknown) => void;
  let attempts = 0;
  let firstState = "pending";
  api.mockImplementation((path, init) => {
    if (path.endsWith("/cancel"))
      return new Promise((resolve) => {
        answerCancel = resolve;
      });
    if (!path.endsWith("/status"))
      return Promise.resolve(startedAttempt(`con_${String((attempts += 1))}`));
    const body = String(init?.body);
    return Promise.resolve({ state: body.includes("con_1") ? firstState : "pending" });
  });
  panel();
  fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
  await screen.findByRole("link", { name: "Open sign-in page" });
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  // The server ended the first attempt before it answered the cancel.
  firstState = "cancelled";
  await act(() => vi.advanceTimersByTimeAsync(2000));
  cleanup();
  panel();
  fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
  await screen.findByRole("link", { name: "Open sign-in page" });
  await act(async () => answerCancel({ state: "cancelled" }));
  expect(screen.getByRole("link", { name: "Open sign-in page" })).toBeInTheDocument();
  // Let the newer attempt end inside this test.
  api.mockImplementation(() => Promise.resolve({ state: "complete" }));
  await act(() => vi.advanceTimersByTimeAsync(2000));
});
it("does not replay a failed authorization POST", async () => {
  api.mockRejectedValueOnce(new Error("synthetic transport failure"));
  const changed = panel();
  fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
  await screen.findByRole("alert");
  expect(api).toHaveBeenCalledTimes(1);
  expect(changed).not.toHaveBeenCalled();
});
it("keeps sign-out busy across panel mounts and refreshes the current panel", async () => {
  let finish!: (answer: unknown) => void;
  api.mockReturnValueOnce(
    new Promise<unknown>((resolve) => {
      finish = resolve;
    }),
  );
  panel(true);
  fireEvent.click(screen.getByRole("button", { name: "Sign out" }));
  cleanup();
  const changed = panel(true);
  const button = screen.getByRole("button", { name: "Sign out" });
  expect(button).toBeDisabled();
  fireEvent.click(button);
  await act(async () => finish({ state: "revoked" }));
  expect(api).toHaveBeenCalledOnce();
  expect(changed).toHaveBeenCalledOnce();
  expect(button).toBeEnabled();
});
it("lets a reopened panel retry a failed sign-out", async () => {
  api.mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce({ state: "revoked" });
  panel(true);
  fireEvent.click(screen.getByRole("button", { name: "Sign out" }));
  cleanup();
  const changed = panel(true);
  await screen.findByRole("alert");
  expect(changed).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Sign out" }));
  await waitFor(() => expect(changed).toHaveBeenCalledOnce());
  expect(api).toHaveBeenCalledTimes(2);
  expect(screen.queryByRole("alert")).toBeNull();
});
it("revokes centrally and requests an authoritative refresh", async () => {
  api.mockResolvedValueOnce({ state: "revoked" });
  const changed = panel(true);
  fireEvent.click(screen.getByRole("button", { name: "Sign out" }));
  await waitFor(() => expect(changed).toHaveBeenCalledTimes(1));
  expect(listsReadAgain).toHaveBeenCalledOnce();
  expect(api).toHaveBeenCalledWith("/api/mcp/servers/synthetic/authorization/revoke", {
    method: "POST",
  });
});
it("lets the connector lists read again when the sign-in ends after the panel was closed", async () => {
  let finish!: (answer: unknown) => void;
  api
    .mockResolvedValueOnce({
      outcome: "started",
      attemptId: "con_synthetic",
      authorizationUrl: "https://identity.example.test/authorize",
      expiresAtMs: Date.now() + 300_000,
    })
    .mockReturnValueOnce(
      new Promise<unknown>((resolve) => {
        finish = resolve;
      }),
    );
  const changed = panel();
  fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
  await screen.findByRole("link", { name: "Open sign-in page" });
  cleanup();
  expect(listsReadAgain).not.toHaveBeenCalled();
  await act(async () => finish({ state: "complete" }));
  expect(listsReadAgain).toHaveBeenCalledOnce();
  expect(changed).not.toHaveBeenCalled();
});
it("follows a sign-in past a lost status read and gives up once it expired", async () => {
  vi.useFakeTimers();
  try {
    const start = {
      outcome: "started",
      attemptId: "con_synthetic",
      authorizationUrl: "https://identity.example.test/authorize",
      expiresAtMs: Date.now() + 5_000,
    };
    api.mockResolvedValueOnce(start).mockRejectedValue(new TypeError("Failed to fetch"));
    const changed = panel();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    });
    await act(async () => vi.advanceTimersByTimeAsync(4_000));
    expect(api).toHaveBeenCalledTimes(4);
    expect(screen.getByRole("link", { name: "Open sign-in page" })).toBeInTheDocument();
    expect(listsReadAgain).not.toHaveBeenCalled();
    // Three reads were lost; the attempt is still open, so the record says only that, once.
    expect(reportClientDiagnostic).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining("mcp authorization status could not be read"),
      expect.objectContaining({ errorKind: "unavailable" }),
    );
    await act(async () => vi.advanceTimersByTimeAsync(4_000));
    expect(screen.getByRole("alert")).toBeInTheDocument();
    expect(changed).toHaveBeenCalledOnce();
    const reads = api.mock.calls.length;
    await act(async () => vi.advanceTimersByTimeAsync(20_000));
    expect(api).toHaveBeenCalledTimes(reads);
  } finally {
    vi.useRealTimers();
  }
});

const STARTED = (): object => ({
  outcome: "started",
  attemptId: "con_synthetic",
  authorizationUrl: "https://identity.example.test/authorize",
  expiresAtMs: Date.now() + 300_000,
});
async function startSignIn(...answers: readonly unknown[]): Promise<ReturnType<typeof vi.fn>> {
  api.mockResolvedValueOnce(STARTED());
  for (const answer of answers) api.mockResolvedValueOnce(answer);
  const changed = panel();
  await act(async () => {
    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
  });
  return changed;
}
it.each(["failed", "expired", "unavailable", "cancelled"])(
  "says that a sign-in did not work once the server answers %s, and asks no further",
  async (state) => {
    vi.useFakeTimers();
    try {
      const changed = await startSignIn({ state });
      expect(screen.getByRole("alert")).toBeInTheDocument();
      expect(changed).toHaveBeenCalledOnce();
      await act(async () => vi.advanceTimersByTimeAsync(20_000));
      expect(api).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  },
);
it("shows no failure once the server answers that the sign-in is complete", async () => {
  const changed = await startSignIn({ state: "complete" });
  await waitFor(() => expect(changed).toHaveBeenCalledOnce());
  expect(screen.queryByRole("alert")).toBeNull();
});
it("bounds each status read, so that one nobody answers cannot hold the attempt open", async () => {
  const bound = vi.spyOn(AbortSignal, "timeout");
  await startSignIn({ state: "complete" });
  await waitFor(() => expect(api).toHaveBeenCalledTimes(2));
  expect(bound).toHaveBeenCalledExactlyOnceWith(10_000);
  expect(api.mock.calls[1]?.[1]?.signal).toBe(bound.mock.results[0]?.value);
  bound.mockRestore();
});
it.each([401, 403, 404])("ends the attempt on a refused status read (%i)", async (status) => {
  vi.useFakeTimers();
  try {
    api.mockResolvedValueOnce(STARTED()).mockRejectedValue(new ApiError("DENIED", "No.", status));
    const changed = panel();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Sign in" }));
    });
    expect(screen.getByRole("alert")).toBeInTheDocument();
    expect(screen.queryByRole("link")).toBeNull();
    expect(changed).toHaveBeenCalledOnce();
    await act(async () => vi.advanceTimersByTimeAsync(20_000));
    expect(api).toHaveBeenCalledTimes(2);
  } finally {
    vi.useRealTimers();
  }
});
it("ends quietly once the person cancels, and lets the lists read again only once", async () => {
  vi.useFakeTimers();
  try {
    const changed = await startSignIn({ state: "pending" });
    api.mockResolvedValueOnce({ state: "cancelled" }).mockResolvedValue({ state: "cancelled" });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    });
    await act(async () => vi.advanceTimersByTimeAsync(20_000));
    expect(screen.getByRole("button", { name: "Sign in" })).toBeEnabled();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(changed).toHaveBeenCalledOnce();
    expect(listsReadAgain).toHaveBeenCalledOnce();
    // Start, first look, cancel, and the one look that found the attempt cancelled.
    expect(api).toHaveBeenCalledTimes(4);
  } finally {
    vi.useRealTimers();
  }
});
it("shows no failure when a look finds the attempt cancelled before the cancel is answered", async () => {
  vi.useFakeTimers();
  try {
    const changed = await startSignIn({ state: "pending" });
    api
      .mockReturnValueOnce(new Promise<never>(() => undefined))
      .mockResolvedValue({ state: "cancelled" });
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    });
    await act(async () => vi.advanceTimersByTimeAsync(2_000));
    expect(screen.getByRole("button", { name: "Sign in" })).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(changed).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
  }
});
