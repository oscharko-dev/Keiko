import { EventEmitter } from "node:events";
import { expect, it } from "vitest";
import {
  assertScope,
  assertDirectoryEvidence,
  filesNavigationStartId,
  isChatTurnPath,
  observeChatTurns,
  ownFilesReadRoute,
  trackFilesReadRoutes,
  type ChatTurnRequest,
  type FilesReadRoute,
  type FilesReadRoutePage,
} from "../../../../scripts/testing/release-lab/files/evidence.mjs";

it("keeps background tree reads out of the Return navigation correlation", () => {
  const navigation = {
    kind: "stage",
    stage: "files directory navigation",
    phase: "started",
    correlationId: "return-navigation",
  };
  const request = (report: unknown): ChatTurnRequest => ({
    method: () => "POST",
    url: () => "http://127.0.0.1/api/diagnostics/client",
    postDataJSON: () => report,
  });
  expect(filesNavigationStartId(request(navigation))).toBe("return-navigation");
  expect(
    filesNavigationStartId(request({ ...navigation, stage: "files directory load" })),
  ).toBeUndefined();
  expect(filesNavigationStartId(request({ ...navigation, phase: "settled" }))).toBeUndefined();
  expect(filesNavigationStartId(request({ ...navigation, correlationId: "?" }))).toBeUndefined();
});

it("observes grounded and desktop Chat turns while excluding scope and cancellation requests", () => {
  for (const path of [
    "/api/chats/messages/grounded",
    "/api/desktop/chat",
    "/api/desktop/chat/stream",
    "/api/desktop/chat/regenerate",
  ])
    expect(isChatTurnPath(path)).toBe(true);
  for (const path of ["/api/chats", "/api/desktop/chat/cancel", "/api/chats/messages"])
    expect(isChatTurnPath(path)).toBe(false);
});

it("keeps body-free dispatch evidence scoped to one Chat through response and failure", () => {
  const origin = "http://127.0.0.1:1983";
  const page = Object.assign(new EventEmitter(), { url: (): string => origin });
  const request = (path: string, chatId: string, host = origin): ChatTurnRequest => ({
    url: () => host + path,
    method: () => "POST",
    postDataJSON: () => ({ chatId, content: "synthetic private prompt" }),
  });
  const grounded = request("/api/chats/messages/grounded", "target");
  const stream = request("/api/desktop/chat/stream", "target");
  const malformed = {
    ...request("/api/desktop/chat", "target"),
    postDataJSON: (): never => {
      throw new SyntaxError("Synthetic private parser error.");
    },
  };
  const capture = observeChatTurns(page, "target");
  for (const turn of [
    grounded,
    request("/api/chats/messages/grounded", "peer"),
    request("/api/desktop/chat", "target", "http://127.0.0.1:1984"),
    request("/api/desktop/chat/cancel", "target"),
    stream,
    malformed,
  ])
    page.emit("request", turn);
  expect(capture.has(grounded)).toBe(true);
  expect(capture.has(request("/api/chats/messages/grounded", "target"))).toBe(false);
  expect(capture.has(malformed)).toBe(false);
  page.emit("response", { request: () => grounded, status: () => 502, headers: () => ({}) });
  page.emit("requestfailed", stream);
  page.emit("response", { request: () => malformed, status: () => 400, headers: () => ({}) });
  capture.stop();
  page.emit("request", request("/api/desktop/chat/regenerate", "target"));
  expect(capture.observations()).toEqual([
    { path: "/api/chats/messages/grounded", status: 502 },
    { path: "/api/desktop/chat/stream", status: "failed" },
    { path: "/api/desktop/chat", status: "malformed" },
  ]);
});

function read(decision: string, correlationId: string): object[] {
  const base = { correlationId, completeness: "complete", loss: "none" };
  return [
    ...["started", "settled"].map((phase) => ({
      ...base,
      stage: "files-directory-load",
      op: "client.stage." + phase,
    })),
    { ...base, op: "client.files-scope.decision", decision, mutationSurface: "files" },
  ];
}

it("LAB-0056 rejects a preview of the same relative path under a retired root", () => {
  const now = [{ root: "second", kind: "files", relativePaths: ["docs/index.ts"] }];
  expect(() => {
    assertScope(now, "second", "files", ["docs/index.ts"]);
  }).not.toThrow();
  for (const stale of [
    [{ ...now[0], root: "first" }],
    [{ ...now[0], kind: "directory" }],
    [{ ...now[0], relativePaths: ["other.ts"] }],
    [],
    [...now, ...now],
  ]) {
    expect(() => {
      assertScope(stale, "second", "files", ["docs/index.ts"]);
    }).toThrow();
  }
});
it("requires three complete read timelines, checks all emitted decisions and rejects raw values", () => {
  const changed = [...read("root-normalized", "alias"), ...read("root-replaced", "main")];
  const late = read("request-superseded", "child");
  const inspect = (rows: unknown[]): void => {
    assertDirectoryEvidence(rows, ["canary"]);
  };
  expect(() => {
    inspect([...changed, ...late]);
  }).not.toThrow();
  for (const rows of [
    changed,
    [...changed.slice(3), ...late],
    late,
    [...changed, ...late.slice(1)],
    [...changed, ...read("request-superseded", "main")],
    [...changed, ...late.map((row) => ({ ...row, loss: "unknown" }))],
    [...changed, ...late, { op: "client.files-scope.decision", field: "canary" }],
  ]) {
    expect(() => {
      inspect(rows);
    }).toThrow();
  }
  const event = { op: "client.files-scope.decision", detail: "C:/sample/replacement" };
  expect(() => {
    assertDirectoryEvidence([...changed, ...late, event], ["C:\\sample\\replacement"]);
  }).toThrow("files-content");
  for (const detail of ["docs/nested", "docs\\nested"]) {
    expect(() => {
      assertDirectoryEvidence(
        [...changed, ...late, { op: "client.files-scope.decision", detail }],
        ["docs/nested"],
      );
    }).toThrow("files-content");
  }
});

interface FixtureRoute extends FilesReadRoute {
  continue(): Promise<void>;
}

type RouteCallback = (request: FixtureRoute) => Promise<void>;

function readRoute(trace: string[], name: string): FixtureRoute {
  return {
    request: (): { failure(): null } => ({ failure: (): null => null }),
    continue: (): Promise<void> => {
      trace.push(`${name}:continued`);
      return Promise.resolve();
    },
    abort: (reason: string): Promise<void> => {
      trace.push(`${name}:${reason}`);
      return Promise.resolve();
    },
  };
}

function latch(): { readonly promise: Promise<void>; readonly release: () => void } {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

function routes(trace: string[]): {
  readonly page: FilesReadRoutePage<FixtureRoute>;
  invoke(request: FixtureRoute): Promise<void>;
} {
  let handler: RouteCallback | undefined;
  return {
    page: {
      route: (_match, callback): Promise<void> => {
        handler = callback;
        return Promise.resolve();
      },
      unroute: (_match, callback): Promise<void> => {
        expect(callback).toBe(handler);
        trace.push("unroute");
        return Promise.resolve();
      },
    },
    invoke(request: FixtureRoute): Promise<void> {
      if (handler === undefined) throw new Error("Missing route fixture handler");
      return handler(request);
    },
  };
}

it("keeps a Files read claimed while its terminal command is pending and after a rejection", async () => {
  const trace: string[] = [];
  const route = readRoute(trace, "pending");
  const owner = ownFilesReadRoute(route);
  const result = latch();
  const first = expect(
    owner.settle(async () => {
      await result.promise;
      throw new Error("terminal command failed");
    }),
  ).rejects.toThrow("terminal command failed");
  await expect(owner.settle((request) => request.continue())).rejects.toThrow(
    "files-read-route-double-settlement",
  );
  result.release();
  await first;
  await expect(owner.settle((request) => request.abort("aborted"))).rejects.toThrow(
    "files-read-route-double-settlement",
  );
  expect(trace).toEqual([]);
});

it("accepts a browser cancellation of a Files read and nothing that only looks like one", async () => {
  const cancelled = { value: false };
  const route: FixtureRoute = {
    ...readRoute([], "superseded"),
    request: () => ({
      failure: () => (cancelled.value ? { errorText: "net::ERR_ABORTED" } : null),
    }),
  };
  const settle = (message: string, cancel: boolean): Promise<void> => {
    cancelled.value = false;
    return ownFilesReadRoute(route).settle(() => {
      cancelled.value = cancel;
      return Promise.reject(new Error(message));
    });
  };
  const handled = "route.continue: Route is already handled!";
  await expect(settle(handled, true)).resolves.toBeUndefined();
  await expect(settle(handled, false)).rejects.toThrow(handled);
  await expect(settle("terminal command failed", true)).rejects.toThrow("terminal command failed");
  let commands = 0;
  cancelled.value = true;
  await ownFilesReadRoute(route).settle(() => {
    commands += 1;
    return Promise.resolve();
  });
  expect(commands).toBe(0);
});

it("continues a released Files read and waits for pending cancellations before unregistering", async () => {
  const trace: string[] = [];
  const fixture = routes(trace);
  const release = latch();
  const abortStarted = latch();
  const abort = latch();
  const tracked = await trackFilesReadRoutes(
    fixture.page,
    () => true,
    async (_route, settle, wait) => {
      if (await wait(release.promise)) await settle((request) => request.continue());
    },
  );
  const healthy = fixture.invoke(readRoute(trace, "ordinary"));
  release.release();
  await healthy;

  // Mirror the Playwright removal race by giving the held read a cancellation that takes time.
  const stopping = routes(trace);
  const pending = await trackFilesReadRoutes(
    stopping.page,
    () => true,
    async (_route, _settle, wait) => {
      await wait();
    },
  );
  const held: FixtureRoute = {
    ...readRoute(trace, "held"),
    abort: async (reason: string): Promise<void> => {
      trace.push(`held:${reason}`);
      abortStarted.release();
      await abort.promise;
    },
  };
  const heldRequest = stopping.invoke(held);
  const disposed = pending.dispose();
  expect(pending.dispose()).toBe(disposed);
  await abortStarted.promise;
  expect(trace).toEqual(["ordinary:continued", "held:aborted"]);
  abort.release();
  await Promise.all([heldRequest, disposed]);
  await tracked.dispose();
  expect(trace).toEqual(["ordinary:continued", "held:aborted", "unroute", "unroute"]);
});

it("cancels a Files route after a read failure and reports a closed failure after draining", async () => {
  const trace: string[] = [];
  const fixture = routes(trace);
  const tracked = await trackFilesReadRoutes(
    fixture.page,
    () => true,
    () => Promise.reject(new Error("synthetic private read failure")),
  );
  await fixture.invoke(readRoute(trace, "failed"));
  expect(tracked.failed()).toBe(true);
  await expect(tracked.dispose()).rejects.toThrow(/^files-read-route-handler$/u);
  expect(trace).toEqual(["failed:aborted", "unroute"]);
});
