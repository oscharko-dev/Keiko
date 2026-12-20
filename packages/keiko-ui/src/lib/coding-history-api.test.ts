import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fetchCodingHistory, fetchCodingTask, updateCodingTask } from "./coding-history-api";
import { CODING_HISTORY_CHANGED } from "./coding-history-events";
import { codingAppSessionPairingSettled } from "./coding-app-session-client";
import { CORRELATION_HEADER } from "./bff-correlation";

vi.mock("./coding-app-session-client", () => ({ codingAppSessionPairingSettled: vi.fn() }));
vi.mock("./client-diagnostics", () => ({ reportClientDiagnostic: vi.fn() }));

const fetchMock = vi.fn<typeof fetch>();
const changed = vi.fn();

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubGlobal("fetch", fetchMock);
  vi.mocked(codingAppSessionPairingSettled).mockResolvedValue(true);
  window.addEventListener(CODING_HISTORY_CHANGED, changed);
});
afterEach(() => {
  window.removeEventListener(CODING_HISTORY_CHANGED, changed);
  vi.unstubAllGlobals();
});

function response(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("paired history client", () => {
  it("waits for pairing before listing, and bounds read duration", async () => {
    let finish: (ready: boolean) => void = () => {
      throw new Error("pairing not started");
    };
    vi.mocked(codingAppSessionPairingSettled).mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    fetchMock.mockResolvedValue(response({ tasks: [{ id: "task-one" }] }));
    const result = fetchCodingHistory();
    expect(fetchMock).not.toHaveBeenCalled();
    finish(true);
    await expect(result).resolves.toEqual([{ id: "task-one" }]);
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/coding-workbench/history",
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(changed).not.toHaveBeenCalled();
  });

  it("carries the initiating load correlation across the HTTP request", async () => {
    fetchMock.mockResolvedValue(
      response({ task: { id: "task-one" }, messages: [], truncated: false }),
    );
    await fetchCodingTask("task-one", "ui_history-load-0001");
    expect(fetchMock.mock.calls[0]?.[1]?.headers).toMatchObject({
      [CORRELATION_HEADER]: "ui_history-load-0001",
    });
  });

  it("requests an earlier page with an encoded cursor and cancels a retired read", async () => {
    const retired = new AbortController();
    fetchMock.mockResolvedValue(
      response({ task: { id: "task-one" }, messages: [], truncated: false }),
    );
    await fetchCodingTask("task-one", undefined, "row/1?next=no", retired.signal);
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      "/api/coding-workbench/history/task-one?before=row%2F1%3Fnext%3Dno",
    );
    const signal = fetchMock.mock.calls[0]?.[1]?.signal;
    expect(signal?.aborted).toBe(false);
    retired.abort();
    expect(signal?.aborted).toBe(true);
  });

  it("encodes a task id as a single path segment when reading or renaming", async () => {
    fetchMock.mockResolvedValueOnce(
      response({ task: { id: "task/one" }, messages: [], truncated: false }),
    );
    await expect(fetchCodingTask("task/one")).resolves.toMatchObject({ task: { id: "task/one" } });
    expect(fetchMock.mock.calls[0]?.[0]).toBe("/api/coding-workbench/history/task%2Fone");
    fetchMock.mockResolvedValueOnce(response({ task: { id: "task/one", title: "Updated" } }));
    await expect(updateCodingTask("task/one", { title: "Updated" })).resolves.toMatchObject({
      title: "Updated",
    });
    expect(fetchMock).toHaveBeenLastCalledWith(
      "/api/coding-workbench/history/task%2Fone",
      expect.objectContaining({
        method: "PATCH",
        body: JSON.stringify({ title: "Updated" }),
        headers: expect.objectContaining({
          "X-Keiko-CSRF": "1",
          "Content-Type": "application/json",
        }),
      }),
    );
    expect(changed).toHaveBeenCalledOnce();
  });

  it("propagates failed mutations without announcing a successful history change", async () => {
    fetchMock.mockResolvedValue(
      response({ error: { code: "ACTIVE_RUN_CONFLICT", message: "Run active" } }, 409),
    );
    await expect(updateCodingTask("task-one", { status: "completed" })).rejects.toMatchObject({
      code: "ACTIVE_RUN_CONFLICT",
      status: 409,
    });
    expect(changed).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledOnce();
  });
});
