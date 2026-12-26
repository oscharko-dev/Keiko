import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ClientDiagnosticMeta } from "./client-diagnostics";

// The whole path is real: both transports, the shared repair and its requests. Only the network is a
// double of the BFF: it refuses every session-bound request until `paired` is set, acknowledges a
// repair with 200 either way (ADR-0141 D5), and names the session only in the approval inventory.

const LOCAL_SESSION = "/api/coding-workbench/app-session/local-session";
const INVENTORY = "/api/coding-workbench/app-session/browser";
const REFUSAL = { error: { code: "BROWSER_SESSION_REQUIRED", message: "Pair this browser." } };

interface Sent {
  readonly path: string;
  readonly method: string;
  readonly correlationId: string | null;
}

let paired: boolean;
let sessionRenewable: boolean;
let sent: Sent[];
let reports: ClientDiagnosticMeta[];
let repairAnswered: Promise<void>;
/** Reads the network never answers once the session is live. */
let hanging: ReadonlySet<string>;
/** A server that acknowledges a repair without confirming the session it has. */
let confirming: boolean;

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function answer(path: string): Response {
  if (path === LOCAL_SESSION) {
    if (sessionRenewable) paired = true;
    return json({ schemaVersion: "1" });
  }
  if (path === "/api/health") return json({ status: "ok" });
  if (path === INVENTORY)
    return json(
      paired && confirming
        ? { state: "active", requests: [], approvals: [] }
        : { state: "unavailable" },
    );
  return paired ? json({ path }) : json(REFUSAL, 401);
}

const requestsTo = (path: string): Sent[] => sent.filter((request) => request.path === path);
const refusedReads = (): Sent[] =>
  sent.filter((request) => /^\/api\/(?:read|chats)\//u.test(request.path));
const repairReports = (): ClientDiagnosticMeta["sessionRepairReport"][] =>
  reports.flatMap((meta) => (meta.sessionRepairReport ? [meta.sessionRepairReport] : []));

async function transports(): Promise<{
  readonly read: (index: number) => Promise<unknown>;
  readonly write: () => Promise<unknown>;
  readonly client: typeof import("./coding-app-session-client");
}> {
  const api = await import("./api");
  const http = await import("./http");
  const diagnostics = await import("./client-diagnostics");
  diagnostics.setClientDiagnosticWriter((_message, meta) => {
    if (meta !== undefined) reports.push(meta);
  });
  return {
    // Every second read goes through the other transport.
    read: (index) =>
      index % 2 === 0
        ? http.bffFetchJson(`/api/read/${String(index)}`)
        : api.fetchChatMessages(`read-${String(index)}`, "/project"),
    write: () => http.bffFetchJson("/api/write", { method: "POST", body: "{}" }),
    client: await import("./coding-app-session-client"),
  };
}

// Each test loads fresh modules; an earlier one's window listeners must not act in a later one.
let listeners: Parameters<typeof window.addEventListener>[] = [];

beforeEach(() => {
  const add = window.addEventListener.bind(window);
  vi.spyOn(window, "addEventListener").mockImplementation((...listener) => {
    listeners.push(listener);
    add(...listener);
  });
  vi.resetModules();
  vi.useFakeTimers({ toFake: ["performance", "Date"] });
  paired = false;
  sessionRenewable = false;
  sent = [];
  reports = [];
  repairAnswered = Promise.resolve();
  hanging = new Set();
  confirming = true;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (path: string, init?: RequestInit) => {
      sent.push({
        path,
        method: init?.method ?? "GET",
        correlationId: new Headers(init?.headers).get("X-Keiko-Correlation-Id"),
      });
      if (path === LOCAL_SESSION) await repairAnswered;
      if (paired && hanging.has(path)) return new Promise<Response>(() => undefined);
      return answer(path);
    }),
  );
});

afterEach(() => {
  for (const [type, listener, options] of listeners) {
    window.removeEventListener(type, listener, options);
  }
  listeners = [];
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const reads = (read: (index: number) => Promise<unknown>, count: number): Promise<unknown>[] =>
  Array.from({ length: count }, (_, index) => read(index));

describe("session-bound reads of a window whose session is gone", () => {
  it("repairs the session once for every read and answers all of them", async () => {
    sessionRenewable = true;
    const { read } = await transports();

    const values = await Promise.all(reads(read, 40));

    expect(values).toHaveLength(40);
    expect(requestsTo(LOCAL_SESSION)).toHaveLength(1);
    expect(refusedReads()).toHaveLength(80);
    expect(repairReports()).toEqual([
      expect.objectContaining({ outcome: "replayed", withheldReads: 0 }),
    ]);
  });

  it.each([
    [0, "/api/read/0"],
    [1, "/api/chats/messages?chatId=read-1&projectPath=%2Fproject"],
  ])(
    "sends a refused read again under the correlation id of its refusal (transport %i)",
    async (index, path) => {
      sessionRenewable = true;
      const { read } = await transports();
      const network = fetch;
      vi.stubGlobal("fetch", async (target: string, init?: RequestInit) => {
        const response = await network(target, init);
        if (response.status === 401) response.headers.set("X-Keiko-Correlation-Id", "refused-1");
        return response;
      });

      await read(index);

      const [, second] = sent.filter((request) => request.path === path);
      expect(second?.correlationId).toBe("refused-1");
    },
  );

  it("stops asking once the session cannot be repaired, and stays honest to each caller", async () => {
    const { read } = await transports();
    await Promise.allSettled(reads(read, 5));
    const before = sent.length;

    // Ten minutes of forty panels polling every five seconds.
    for (let tick = 0; tick < 120; tick += 1) {
      vi.advanceTimersByTime(5_000);
      const settled = await Promise.allSettled(reads(read, 40));
      for (const result of settled)
        expect(result).toMatchObject({
          status: "rejected",
          reason: { status: 401, code: "BROWSER_SESSION_REQUIRED" },
        });
    }

    // Only the shared attempt itself, on its growing pause, with the one read that proves it.
    const attempts = requestsTo(LOCAL_SESSION).length;
    expect(attempts).toBeLessThanOrEqual(14);
    // The pause stops growing at a minute, so a session that returns is noticed.
    expect(attempts).toBeGreaterThanOrEqual(11);
    expect(refusedReads()).toHaveLength(5 + attempts);
    expect(sent.length - before).toBeLessThanOrEqual(14 * 3);
  });

  it("lets reads through again as soon as this window receives a session", async () => {
    const { read, client } = await transports();
    await Promise.allSettled(reads(read, 5));
    await Promise.allSettled(reads(read, 7));

    paired = true;
    vi.advanceTimersByTime(1);
    client.notifyCodingAppSessionEstablished();

    await expect(read(0)).resolves.toEqual({ path: "/api/read/0" });
    expect(repairReports().at(-1)).toMatchObject({ outcome: "reads-resumed", withheldReads: 8 });
  });

  it("counts the withheld reads of one loss only, and says when the read sent again failed", async () => {
    const { read, client } = await transports();
    await Promise.allSettled(reads(read, 3));
    await Promise.allSettled(reads(read, 4));
    const recover = async (): Promise<void> => {
      paired = true;
      vi.advanceTimersByTime(1);
      client.notifyCodingAppSessionEstablished();
      await read(0);
    };
    await recover();
    paired = false;
    await Promise.allSettled([read(0)]);
    await recover();
    expect(repairReports().map((report) => [report?.outcome, report?.withheldReads])).toEqual([
      ["repair-failed", 0],
      ["reads-resumed", 5],
      ["repair-failed", 0],
      ["reads-resumed", 1],
    ]);

    paired = false;
    sessionRenewable = true;
    const network = fetch;
    vi.stubGlobal("fetch", (path: string, init?: RequestInit) =>
      path === "/api/read/0" && paired
        ? Promise.reject(new TypeError("network"))
        : network(path, init),
    );
    await expect(read(0)).rejects.toBeInstanceOf(Error);
    expect(repairReports().at(-1)).toMatchObject({
      outcome: "replay-failed",
      errorKind: "unavailable",
    });
  });

  it("waits for the session this page is still establishing before it repairs", async () => {
    const { read } = await transports();
    const state = await import("./app-session-state");
    let booted: () => void = () => undefined;
    state.trackAppSessionBoot(
      new Promise<void>((resolve) => {
        booted = resolve;
      }),
    );
    const early = read(0);
    await vi.waitFor(() => {
      expect(requestsTo("/api/read/0")).toHaveLength(1);
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(requestsTo(LOCAL_SESSION)).toHaveLength(0);
    sessionRenewable = true;
    booted();
    await expect(early).resolves.toEqual({ path: "/api/read/0" });
  });

  it("tries again when the person comes back to the window", async () => {
    const { read } = await transports();
    await Promise.allSettled(reads(read, 2));
    // Signed in from another tab: this window hears nothing, but shares the cookie.
    sessionRenewable = true;
    await expect(read(0)).rejects.toMatchObject({ status: 401 });

    window.dispatchEvent(new Event("focus"));

    await expect(read(0)).resolves.toEqual({ path: "/api/read/0" });
  });

  it("holds a read issued during the repair instead of having it refused", async () => {
    sessionRenewable = true;
    const { read } = await transports();
    let answerRepair: () => void = () => undefined;
    repairAnswered = new Promise((resolve) => {
      answerRepair = resolve;
    });
    const refused = read(0);
    await vi.waitFor(() => {
      expect(requestsTo(LOCAL_SESSION)).toHaveLength(1);
    });

    const held = read(2);
    await Promise.resolve();
    expect(requestsTo("/api/read/2")).toHaveLength(0);
    answerRepair();

    await expect(held).resolves.toEqual({ path: "/api/read/2" });
    expect(requestsTo("/api/read/2")).toHaveLength(1);
    await refused;
  });

  it.each([true, false])(
    "never lets a hanging first read hold the others (session confirmed: %s)",
    async (confirmed) => {
      vi.useRealTimers();
      vi.useFakeTimers({ toFake: ["performance", "Date", "setTimeout", "clearTimeout"] });
      sessionRenewable = true;
      confirming = confirmed;
      hanging = new Set(["/api/read/0"]);
      const { read } = await transports();
      void read(0);
      const second = read(2);
      await vi.advanceTimersByTimeAsync(confirmed ? 0 : 2_000);
      await expect(second).resolves.toEqual({ path: "/api/read/2" });
      await expect(read(4)).resolves.toEqual({ path: "/api/read/4" });
    },
  );

  it("takes a first read's own data for what it is, whatever text it carries", async () => {
    sessionRenewable = true;
    confirming = false;
    const { read } = await transports();
    const network = fetch;
    vi.stubGlobal("fetch", async (path: string, init?: RequestInit) => {
      const response = await network(path, init);
      return path === "/api/read/0" && response.ok
        ? json({ content: "BROWSER_SESSION_REQUIRED" })
        : response;
    });

    await expect(read(0)).resolves.toEqual({ content: "BROWSER_SESSION_REQUIRED" });
    await expect(read(2)).resolves.toEqual({ path: "/api/read/2" });
    expect(repairReports()).toMatchObject([{ outcome: "replayed" }]);
  });

  it("never lets a refusal whose body does not arrive hold the others", async () => {
    vi.useRealTimers();
    vi.useFakeTimers({ toFake: ["performance", "Date", "setTimeout", "clearTimeout"] });
    sessionRenewable = true;
    confirming = false;
    const { read } = await transports();
    const network = fetch;
    vi.stubGlobal("fetch", (path: string, init?: RequestInit) =>
      path === "/api/read/0" && paired
        ? Promise.resolve(new Response(new ReadableStream(), { status: 401 }))
        : network(path, init),
    );
    void read(0).catch(() => undefined);
    const second = read(2);
    await vi.advanceTimersByTimeAsync(2_000);
    await expect(second).resolves.toEqual({ path: "/api/read/2" });
  });

  it.each(["repair fails", "probe is refused"])(
    "keeps a session received while the attempt's %s",
    async (cause) => {
      confirming = false;
      const { read, client } = await transports();
      const network = fetch;
      vi.stubGlobal("fetch", async (path: string, init?: RequestInit) => {
        const response = await network(path, init);
        const probed = path === "/api/read/0" && requestsTo(path).length === 2;
        if ((cause === "repair fails" ? path === LOCAL_SESSION : probed) && !paired) {
          // The launcher link is opened while this answer is on its way.
          paired = true;
          vi.advanceTimersByTime(1);
          client.notifyCodingAppSessionEstablished();
          return cause === "repair fails" ? json({}, 500) : response;
        }
        return response;
      });

      await expect(read(0)).resolves.toEqual({ path: "/api/read/0" });
      await expect(read(2)).resolves.toEqual({ path: "/api/read/2" });
      expect(repairReports().map((report) => report?.outcome)).toEqual(["replayed"]);
    },
  );

  it("passes an attempt whose first read failed on its own to the next waiting read", async () => {
    sessionRenewable = true;
    confirming = false;
    const { read } = await transports();
    const network = fetch;
    let failures = 0;
    vi.stubGlobal("fetch", (path: string, init?: RequestInit) => {
      if (path === "/api/read/0" && paired && failures === 0) {
        failures += 1;
        // The session is lost again before anyone proved it.
        paired = false;
        return Promise.reject(new TypeError("network"));
      }
      return network(path, init);
    });

    const [first, ...others] = await Promise.allSettled(reads(read, 5));

    expect(first).toMatchObject({ status: "rejected" });
    expect(others.map(({ status }) => status)).toEqual(Array(4).fill("fulfilled"));
    // Each read was refused once and each waiting one answered once: no wave of refusals. The lost
    // request of the first never reached the server.
    expect(refusedReads()).toHaveLength(5 + 4);
    expect(requestsTo(LOCAL_SESSION)).toHaveLength(2);
  });

  it("lets a held read that takes over prove the session with a plain request", async () => {
    vi.useRealTimers();
    vi.useFakeTimers({ toFake: ["performance", "Date", "setTimeout", "clearTimeout"] });
    const { read } = await transports();
    const { sessionBoundRead } = await import("./session-read-gate");
    let answerRepair: () => void = () => undefined;
    repairAnswered = new Promise((resolve) => {
      answerRepair = resolve;
    });
    let asked = 0;
    // The first read is refused, and its panel closes before it is sent once more.
    const first = sessionBoundRead(
      "/api/read/first",
      () => {
        asked += 1;
        return asked === 1
          ? Promise.resolve(json(REFUSAL, 401))
          : Promise.reject(new DOMException("gone", "AbortError"));
      },
      undefined,
    );
    void first.catch(() => undefined);
    await vi.waitFor(() => {
      expect(requestsTo(LOCAL_SESSION)).toHaveLength(1);
    });
    const held = reads(read, 6);
    answerRepair();
    // No clock is moved: the refusal of the read that took over answers all of them at once.
    const answers = await Promise.allSettled(held);
    await expect(first).rejects.toMatchObject({ name: "AbortError" });
    expect(answers.map(({ status }) => status)).toEqual(Array(6).fill("rejected"));
    expect(refusedReads()).toHaveLength(1);
    expect(requestsTo(LOCAL_SESSION)).toHaveLength(2);
    expect(repairReports().map((report) => report?.outcome)).toEqual([
      "replay-failed",
      "repair-failed",
    ]);
  });

  it("does not leave a failed read unhandled when its caller left and a session arrives", async () => {
    const { read, client } = await transports();
    const { sessionBoundRead } = await import("./session-read-gate");
    await Promise.allSettled([read(0)]);
    vi.advanceTimersByTime(5_000);
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    const network = fetch;
    let repairsAsked = 0;
    vi.stubGlobal("fetch", (path: string, init?: RequestInit) => {
      if (path !== LOCAL_SESSION) return network(path, init);
      repairsAsked += 1;
      return repairAnswered.then(() => json({}, 503));
    });
    let answerRepair: () => void = () => undefined;
    repairAnswered = new Promise((resolve) => {
      answerRepair = resolve;
    });
    try {
      const caller = new AbortController();
      // Not a mock function: that would handle the rejection itself.
      let asked = 0;
      const send = (): Promise<Response> => {
        asked += 1;
        return Promise.reject(new DOMException("gone", "AbortError"));
      };
      const left = sessionBoundRead("/api/read/1", send, caller.signal);
      void left.catch(() => undefined);
      await vi.waitFor(() => {
        expect(repairsAsked).toBe(1);
      });
      caller.abort(new DOMException("gone", "AbortError"));
      vi.advanceTimersByTime(1);
      client.notifyCodingAppSessionEstablished();
      answerRepair();
      await expect(left).rejects.toMatchObject({ name: "AbortError" });
      await vi.waitFor(() => {
        expect(asked).toBe(1);
      });
      await new Promise((resolve) => setImmediate(resolve));
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off("unhandledRejection", unhandled);
    }
  });

  it("does not take a reported loss for a session it received", async () => {
    const { read, client } = await transports();
    await Promise.allSettled(reads(read, 3));
    const before = sent.length;
    vi.advanceTimersByTime(1);

    client.notifyCodingAppSessionChanged();
    await Promise.allSettled(reads(read, 3));
    expect(sent).toHaveLength(before);

    client.notifyCodingAppSessionActive();
    paired = true;
    await expect(read(0)).resolves.toEqual({ path: "/api/read/0" });
  });

  it("reports a recovery that cannot be loaded and leaves the refusal to its caller", async () => {
    vi.doMock("./session-read-recovery", () => {
      throw new Error("chunk is gone");
    });
    try {
      const { read } = await transports();
      await expect(read(0)).rejects.toMatchObject({ status: 401 });
      expect(reports).toMatchObject([{ errorKind: "unavailable" }]);
    } finally {
      vi.doUnmock("./session-read-recovery");
    }
  });

  it("asks again at once when the person presses a control", async () => {
    const { read } = await transports();
    await Promise.allSettled([read(0)]);
    sessionRenewable = true;
    await expect(read(0)).rejects.toMatchObject({ status: 401 });
    const retry = document.createElement("button");
    let retried: Promise<unknown> | undefined;
    retry.addEventListener("click", () => {
      retried = read(0);
    });
    document.body.append(retry);
    retry.click();
    retry.remove();
    await expect(retried).resolves.toEqual({ path: "/api/read/0" });
  });

  it("ends only the wait of a read whose caller gives up", async () => {
    const { read } = await transports();
    const { sessionBoundRead } = await import("./session-read-gate");
    await Promise.allSettled([read(0)]);
    const caller = new AbortController();
    caller.abort(new DOMException("gone", "AbortError"));
    vi.advanceTimersByTime(5_000);

    await expect(
      sessionBoundRead("/api/read/1", () => Promise.resolve(json({})), caller.signal),
    ).rejects.toMatchObject({ name: "AbortError" });
  });

  it("never withholds the reads that need no session or establish it", async () => {
    const { read } = await transports();
    const http = await import("./http");
    await Promise.allSettled([read(0)]);

    await expect(http.bffFetchJson("/api/health")).resolves.toEqual({ status: "ok" });
    await http.bffFetchJson(INVENTORY, undefined, {
      repairSession: false,
    });
    expect(requestsTo(INVENTORY)).toHaveLength(2);
  });

  it("keeps reading when one route alone refuses a confirmed session", async () => {
    sessionRenewable = true;
    const { read } = await transports();
    const network = fetch;
    vi.stubGlobal("fetch", (path: string, init?: RequestInit) =>
      path === "/api/read/0" ? Promise.resolve(json(REFUSAL, 401)) : network(path, init),
    );

    await expect(read(0)).rejects.toMatchObject({ status: 401 });

    await expect(read(2)).resolves.toEqual({ path: "/api/read/2" });
    expect(repairReports()).toEqual([expect.objectContaining({ outcome: "replay-failed" })]);
  });

  it("tells the window when the person returns after signing in elsewhere", async () => {
    const { read, client } = await transports();
    // Loaded with the client's own React, after the module reset.
    const { renderHook } = await import("@testing-library/react");
    const { result } = renderHook(() => client.useCodingAppSessionRedemptions());
    const { appSessionChangedAt } = await import("./app-session-state");
    await Promise.allSettled([read(0)]);
    const before = appSessionChangedAt();
    const told = result.current;

    paired = true;
    vi.advanceTimersByTime(10);
    window.dispatchEvent(new Event("focus"));

    await vi.waitFor(() => {
      expect(repairReports().at(-1)?.outcome).toBe("reads-resumed");
    });
    expect(appSessionChangedAt()).toBeGreaterThan(before);
    await vi.waitFor(() => {
      expect(result.current).toBeGreaterThan(told);
    });
  });

  it("does not tell the window twice of a session it received by sign-in", async () => {
    const { read, client } = await transports();
    const { act, renderHook } = await import("@testing-library/react");
    const { result } = renderHook(() => client.useCodingAppSessionRedemptions());
    await Promise.allSettled([read(0)]);

    paired = true;
    vi.advanceTimersByTime(10);
    act(() => {
      client.notifyCodingAppSessionEstablished();
    });
    const told = result.current;
    await act(async () => {
      await read(2);
    });

    expect(repairReports().at(-1)?.outcome).toBe("reads-resumed");
    await vi.advanceTimersByTimeAsync(10);
    expect(result.current).toBe(told);
  });

  it("does not tell the window again when a sign-in arrives during a retry", async () => {
    const { read, client } = await transports();
    const { act, renderHook } = await import("@testing-library/react");
    const { result } = renderHook(() => client.useCodingAppSessionRedemptions());
    await Promise.allSettled([read(0)]);
    const told = result.current;

    // The retry the person asks for is confirmed, and the launcher link lands while it runs.
    paired = true;
    const network = fetch;
    vi.stubGlobal("fetch", async (path: string, init?: RequestInit) => {
      const response = await network(path, init);
      if (path === LOCAL_SESSION) {
        vi.advanceTimersByTime(1);
        act(() => {
          client.notifyCodingAppSessionEstablished();
        });
      }
      return response;
    });
    window.dispatchEvent(new Event("click"));
    await act(async () => {
      await read(2);
    });
    await vi.advanceTimersByTimeAsync(10);

    expect(result.current).toBe(told + 1);
  });

  it("does not tell the window of a session only one read has shown", async () => {
    confirming = false;
    const { read } = await transports();
    const { appSessionChangedAt } = await import("./app-session-state");
    await Promise.allSettled([read(0)]);
    const before = appSessionChangedAt();

    paired = true;
    window.dispatchEvent(new Event("click"));
    await read(2);

    expect(repairReports().at(-1)?.outcome).toBe("reads-resumed");
    expect(appSessionChangedAt()).toBe(before);
  });

  it("tells the readers once when two returns share one repair", async () => {
    const { read, client } = await transports();
    const { act, renderHook } = await import("@testing-library/react");
    const { result } = renderHook(() => client.useCodingAppSessionRedemptions());
    await Promise.allSettled([read(0)]);
    const told = result.current;

    paired = true;
    let release = (): void => undefined;
    repairAnswered = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.advanceTimersByTime(10);
    window.dispatchEvent(new Event("focus"));
    window.dispatchEvent(new Event("focus"));
    await act(async () => {
      release();
      await vi.advanceTimersByTimeAsync(10);
    });

    await vi.waitFor(() => {
      expect(result.current).toBeGreaterThan(told);
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10);
    });
    expect(result.current).toBe(told + 1);
  });

  it.each(["fails", "confirms no session"])(
    "keeps the refusal when the repair on return %s",
    async (cause) => {
      const { read, client } = await transports();
      const { renderHook } = await import("@testing-library/react");
      const { result } = renderHook(() => client.useCodingAppSessionRedemptions());
      await Promise.allSettled([read(0)]);
      const told = result.current;
      if (cause === "fails") {
        const network = fetch;
        vi.stubGlobal("fetch", async (path: string, init?: RequestInit) => {
          const response = await network(path, init);
          return path === LOCAL_SESSION ? json({}, 503) : response;
        });
      }

      vi.advanceTimersByTime(10);
      window.dispatchEvent(new Event("focus"));
      await vi.waitFor(() => {
        expect(requestsTo(LOCAL_SESSION)).toHaveLength(2);
      });
      await new Promise((resolve) => setImmediate(resolve));

      expect(repairReports().map((report) => report?.outcome)).toEqual(["repair-failed"]);
      expect(result.current).toBe(told);
    },
  );

  it.each(["is confirmed", "fails after a session was confirmed elsewhere"])(
    "tells the window when a later retry %s",
    async (cause) => {
      const { read, client } = await transports();
      const { act, renderHook } = await import("@testing-library/react");
      const { result } = renderHook(() => client.useCodingAppSessionRedemptions());
      const state = await import("./app-session-state");
      await Promise.allSettled([read(0)]);
      const told = result.current;

      paired = true;
      vi.advanceTimersByTime(10);
      if (cause !== "is confirmed") {
        const network = fetch;
        vi.stubGlobal("fetch", async (path: string, init?: RequestInit) => {
          const response = await network(path, init);
          if (path !== LOCAL_SESSION) return response;
          vi.advanceTimersByTime(1);
          state.markAppSessionChanged();
          return json({}, 503);
        });
      }
      window.dispatchEvent(new Event("click"));
      await act(async () => {
        await read(2);
        await vi.advanceTimersByTimeAsync(10);
      });

      expect(result.current).toBe(told + 1);
    },
  );

  it("tells the window when a read finds a session confirmed without an announcement", async () => {
    const { read, client } = await transports();
    const { act, renderHook } = await import("@testing-library/react");
    const { result } = renderHook(() => client.useCodingAppSessionRedemptions());
    const state = await import("./app-session-state");
    await Promise.allSettled([read(0)]);
    const told = result.current;

    paired = true;
    vi.advanceTimersByTime(10);
    state.markAppSessionChanged();
    await act(async () => {
      await read(2);
      await vi.advanceTimersByTimeAsync(10);
    });

    expect(result.current).toBe(told + 1);
  });

  it("asks for no second session on a return while an attempt is under way", async () => {
    const { read } = await transports();
    const state = await import("./app-session-state");
    await Promise.allSettled([read(0)]);
    let booted: () => void = () => undefined;
    state.trackAppSessionBoot(
      new Promise<void>((resolve) => {
        booted = resolve;
      }),
    );
    window.dispatchEvent(new Event("click"));
    const retried = read(2);
    window.dispatchEvent(new Event("focus"));
    await new Promise((resolve) => setImmediate(resolve));

    expect(requestsTo(LOCAL_SESSION)).toHaveLength(1);
    booted();
    await Promise.allSettled([retried]);
  });

  it.each(["succeeds", "is refused"])(
    "tells the window once when the person returns during an attempt that %s",
    async (outcome) => {
      sessionRenewable = true;
      const { read, client } = await transports();
      const { act, renderHook } = await import("@testing-library/react");
      const { result } = renderHook(() => client.useCodingAppSessionRedemptions());
      const network = fetch;
      let signedInElsewhere = false;
      vi.stubGlobal("fetch", (path: string, init?: RequestInit) => {
        // Signed in from another tab: the repair of the return is the first to find it.
        if (path === LOCAL_SESSION && signedInElsewhere) paired = true;
        return path === "/api/read/0" ? Promise.resolve(json(REFUSAL, 401)) : network(path, init);
      });
      // One panel shows the refusal, and the next read's attempt is still under way.
      await expect(read(0)).rejects.toMatchObject({ status: 401 });
      const told = result.current;
      const attempts = requestsTo(LOCAL_SESSION).length;
      paired = false;
      sessionRenewable = outcome === "succeeds";
      let answerRepair: () => void = () => undefined;
      repairAnswered = new Promise((resolve) => {
        answerRepair = resolve;
      });
      const next = read(2);
      await vi.waitFor(() => {
        expect(requestsTo(LOCAL_SESSION)).toHaveLength(attempts + 1);
      });

      vi.advanceTimersByTime(10);
      window.dispatchEvent(new Event("focus"));
      window.dispatchEvent(new Event("focus"));
      await act(async () => {
        signedInElsewhere = true;
        answerRepair();
        await Promise.allSettled([next]);
        await vi.advanceTimersByTimeAsync(10);
      });

      await vi.waitFor(() => {
        expect(result.current).toBe(told + 1);
      });
      await act(async () => {
        await new Promise((resolve) => setImmediate(resolve));
      });
      expect(result.current).toBe(told + 1);
      expect(repairReports().at(-1)?.outcome).toBe("reads-resumed");
    },
  );

  it.each(["was under way when a session arrived", "waited for another read's repair"])(
    "tells the window on return when a read that %s is refused again",
    async (cause) => {
      sessionRenewable = true;
      const { read, client } = await transports();
      const { renderHook } = await import("@testing-library/react");
      const { result } = renderHook(() => client.useCodingAppSessionRedemptions());
      const network = fetch;
      let arrived = cause === "waited for another read's repair";
      vi.stubGlobal("fetch", (path: string, init?: RequestInit) => {
        if (path !== "/api/read/0") return network(path, init);
        if (!arrived) {
          arrived = true;
          vi.advanceTimersByTime(1);
          client.notifyCodingAppSessionEstablished();
        }
        return Promise.resolve(json(REFUSAL, 401));
      });
      // The other read is answered, so nothing else notes a refusal.
      const [, refused] = await Promise.allSettled(
        cause === "waited for another read's repair" ? [read(2), read(0)] : [undefined, read(0)],
      );
      expect(refused).toMatchObject({ status: "rejected", reason: { status: 401 } });
      const told = result.current;

      vi.advanceTimersByTime(10);
      window.dispatchEvent(new Event("focus"));

      await vi.waitFor(() => {
        expect(result.current).toBeGreaterThan(told);
      });
      // The return stands in the log, on the timeline of the refusal it ends.
      expect(repairReports().at(-1)).toMatchObject({ outcome: "reads-resumed", withheldReads: 0 });
    },
  );

  it("holds a return until the attempt that a waiting read took over has ended", async () => {
    sessionRenewable = true;
    confirming = false;
    const { read, client } = await transports();
    const { act, renderHook } = await import("@testing-library/react");
    const { result } = renderHook(() => client.useCodingAppSessionRedemptions());
    let answerRepair: () => void = () => undefined;
    repairAnswered = new Promise((resolve) => {
      answerRepair = resolve;
    });
    const network = fetch;
    vi.stubGlobal("fetch", (path: string, init?: RequestInit) => {
      if (path === "/api/read/0" && paired) {
        // The first read fails on its own, so the second starts the next attempt, which is refused.
        paired = false;
        sessionRenewable = false;
        repairAnswered = new Promise((resolve) => {
          answerRepair = resolve;
        });
        return Promise.reject(new TypeError("network"));
      }
      // Signed in from another tab: the repair of the return is the first to find it.
      if (path === LOCAL_SESSION && requestsTo(LOCAL_SESSION).length === 2) {
        confirming = true;
        paired = true;
      }
      return network(path, init);
    });
    const told = result.current;
    const waiting = Promise.allSettled(reads(read, 3));
    await vi.waitFor(() => {
      expect(requestsTo(LOCAL_SESSION)).toHaveLength(1);
      expect(refusedReads()).toHaveLength(3);
    });
    window.dispatchEvent(new Event("focus"));
    answerRepair();
    await vi.waitFor(() => {
      expect(requestsTo(LOCAL_SESSION)).toHaveLength(2);
    });
    // The second attempt is still under way: the return asks for nothing of its own yet.
    await new Promise((resolve) => setTimeout(resolve));
    await act(async () => {
      answerRepair();
      await waiting;
    });

    await vi.waitFor(() => {
      expect(result.current).toBe(told + 1);
    });
    expect(requestsTo(LOCAL_SESSION)).toHaveLength(3);
  });

  it("tells the window when a return falls into the very first attempt, and into a later one", async () => {
    const { read, client } = await transports();
    const { act, renderHook } = await import("@testing-library/react");
    const { result } = renderHook(() => client.useCodingAppSessionRedemptions());
    const network = fetch;
    let signedInElsewhere = false;
    vi.stubGlobal("fetch", (path: string, init?: RequestInit) => {
      if (path === LOCAL_SESSION && signedInElsewhere) paired = true;
      return network(path, init);
    });
    const returnDuringAttempt = async (): Promise<void> => {
      paired = false;
      signedInElsewhere = false;
      let answerRepair: () => void = () => undefined;
      repairAnswered = new Promise((resolve) => {
        answerRepair = resolve;
      });
      const told = result.current;
      const attempts = requestsTo(LOCAL_SESSION).length;
      const refused = read(0);
      await vi.waitFor(() => {
        expect(requestsTo(LOCAL_SESSION)).toHaveLength(attempts + 1);
      });
      vi.advanceTimersByTime(10);
      window.dispatchEvent(new Event("focus"));
      await act(async () => {
        signedInElsewhere = true;
        answerRepair();
        await Promise.allSettled([refused]);
        await vi.advanceTimersByTimeAsync(10);
      });
      await vi.waitFor(() => {
        expect(result.current).toBe(told + 1);
      });
    };
    await returnDuringAttempt();
    await returnDuringAttempt();
  });

  it("tells the window on return although only one route was refused", async () => {
    sessionRenewable = true;
    const { read, client } = await transports();
    const { renderHook } = await import("@testing-library/react");
    const { result } = renderHook(() => client.useCodingAppSessionRedemptions());
    const network = fetch;
    vi.stubGlobal("fetch", (path: string, init?: RequestInit) =>
      path === "/api/read/0" ? Promise.resolve(json(REFUSAL, 401)) : network(path, init),
    );
    await expect(read(0)).rejects.toMatchObject({ status: 401 });
    await vi.waitFor(() => {
      expect(repairReports()).toHaveLength(1);
    });
    const told = result.current;

    vi.advanceTimersByTime(10);
    window.dispatchEvent(new Event("focus"));

    await vi.waitFor(() => {
      expect(result.current).toBeGreaterThan(told);
    });
  });

  it("asks nothing on a return to a window that was never refused", async () => {
    paired = true;
    const { read } = await transports();
    await read(0);
    // The recovery loads with the first refusal; here it stands ready without one.
    await import("./session-read-recovery");

    window.dispatchEvent(new Event("focus"));
    await Promise.resolve();

    expect(requestsTo(LOCAL_SESSION)).toHaveLength(0);
  });

  it("leaves any other 401 to its caller", async () => {
    const { read } = await transports();
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve(json({ error: { code: "UNAUTHORIZED", message: "no" } }, 401))),
    );

    await expect(read(0)).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    expect(repairReports()).toEqual([]);
  });

  it("still sends a person's own change, and never sends it twice", async () => {
    const { read, write } = await transports();
    await Promise.allSettled([read(0)]);

    await expect(write()).rejects.toMatchObject({ status: 401 });

    expect(requestsTo("/api/write")).toHaveLength(1);
  });
});
