import type { IncomingMessage, ServerResponse } from "node:http";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { NativeFileDialogRequest } from "@oscharko-dev/keiko-contracts";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../../tests/support/activity-log-proof.js";
import { UNKNOWN_CORRELATION_ID } from "../correlation.js";
import type { UiHandlerDeps } from "../deps.js";
import type { ServerDiagnosticRecord } from "../diagnostics-log.js";
import { buildRedactor, createInMemoryUiStore } from "../index.js";
import type { ServerLogEvent } from "../observability/index.js";
import type { RouteContext } from "../routes.js";
import {
  createWindowsNativeFileDialogAdapter,
  NativeFileDialogAdapterError,
  type NativeFileDialogAdapter,
  type NativeFileDialogAdapterResult,
} from "./adapter.js";
import {
  createNativeFileDialogRouteState,
  handleNativeFileDialogCapability,
  handleNativeFileDialogOpen,
  type NativeFileDialogRouteOptions,
} from "./route.js";

const CORRELATION_ID = "native-dialog-test-corr";

function openContext(body: unknown): RouteContext {
  const req = Readable.from([
    Buffer.from(typeof body === "string" ? body : JSON.stringify(body), "utf8"),
  ]) as unknown as IncomingMessage;
  (req as { method?: string }).method = "POST";
  // A real EventEmitter (not `{}`) so tests can drive `ctx.res.emit("close")` -- the route's own
  // disconnect listener (#2906) needs `.on`/`.off` to exist. Nothing else in the route ever reads
  // or writes `ctx.res`, so this is safe for every other test in this file.
  const res = new EventEmitter() as unknown as ServerResponse;
  return {
    req,
    res,
    params: {},
    url: new URL("http://localhost/api/native-file-dialog/open"),
    correlationId: CORRELATION_ID,
  };
}

function fakeAdapter(result: NativeFileDialogAdapterResult): NativeFileDialogAdapter {
  return {
    open: () => Promise.resolve(result),
    // Never exercised by tests using this fixture; the real seam is covered by the dedicated
    // cancel() tests below.
    cancel: (): void => {
      /* no-op — test fake, nothing in flight */
    },
  };
}

interface TestDeps {
  readonly deps: UiHandlerDeps;
  readonly diagnostics: ServerDiagnosticRecord[];
  readonly activity: ServerLogEvent[];
}

function buildDeps(options: NativeFileDialogRouteOptions): TestDeps {
  const diagnostics: ServerDiagnosticRecord[] = [];
  const activity: ServerLogEvent[] = [];
  const deps = {
    store: createInMemoryUiStore(),
    redactor: buildRedactor({}),
    diagnostics: {
      record: (record: ServerDiagnosticRecord) => {
        diagnostics.push(record);
      },
    },
    activityLog: {
      write: (event: ServerLogEvent) => {
        activity.push(event);
      },
    },
    nativeFileDialog: options,
  } as unknown as UiHandlerDeps;
  return { deps, diagnostics, activity };
}

function errorOf(body: unknown): { code: string; message: string; correlationId?: string } {
  return (body as { error: { code: string; message: string; correlationId?: string } }).error;
}

describe("native file dialog route", () => {
  const tempDirs: string[] = [];

  async function tempDir(prefix: string): Promise<string> {
    const dir = await realpath(await mkdtemp(join(tmpdir(), prefix)));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(async () => {
    await Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true })));
    tempDirs.length = 0;
  });

  it("persists Windows first visibility independently of time spent choosing (#5051)", async () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(100_000);
    try {
      const adapter = createWindowsNativeFileDialogAdapter(
        () => {
          now.mockReturnValue(150_000);
          return Promise.resolve({
            exitCode: 0,
            stdout: JSON.stringify({
              cancelled: true,
              paths: [],
              timing: [100300, 100340, 100400, 100510, 100560, 104500],
            }),
            stderr: "",
            timedOut: false,
            outputExceeded: false,
            windowsTreeKill: "not-attempted",
          });
        },
        {
          processEnv: { SystemRoot: "C:\\Windows" },
          identityCheck: () => true,
          existsAsFile: () => true,
        },
      );
      const { deps, activity } = buildDeps({ adapter });
      const result = await handleNativeFileDialogOpen(
        openContext({ mode: "open-directory", title: "private-title" }),
        deps,
      );
      expect(result.status).toBe(200);
      expect(result.body).toEqual({
        cancelled: true,
        selections: [],
        rejectedSelectionCount: 0,
        partial: false,
      });
      const event = activity.find((entry) => entry.op === "native-file-dialog.selection.projected");
      if (event === undefined) throw new Error("expected a selection-projected event");
      const line = formatActivityLogProofLine(event);
      expect(line).not.toContain("private-title");
      expect(
        expectActivityLogProof("native-file-dialog.selection.projected.counts", line),
      ).toMatchObject({
        correlationId: CORRELATION_ID,
        dialogResult: "cancelled",
        dialogBeforeSpawnMs: 0,
        dialogHostMs: 300,
        dialogConfigMs: 40,
        dialogFormsMs: 60,
        dialogCompileMs: 110,
        dialogSetupMs: 50,
        dialogShowCallMs: 560,
        dialogVisibleMs: 4500,
      });
    } finally {
      now.mockRestore();
    }
  });

  it("accepts a validated native folder selection", async () => {
    const root = await tempDir("keiko-native-dir-");
    const { deps } = buildDeps({ adapter: fakeAdapter({ cancelled: false, paths: [root] }) });

    const result = await handleNativeFileDialogOpen(openContext({ mode: "open-directory" }), deps);

    expect(result.status).toBe(200);
    expect(result.body).toEqual({
      cancelled: false,
      selections: [{ path: root, kind: "directory" }],
      rejectedSelectionCount: 0,
      partial: false,
    });
  });

  // Registry-linked executable proof (#3532): the same projection event above, read back through
  // the real formatter/registry path so `native-file-dialog.selection.projected.counts` resolves
  // against a production-computed event (this task's rule 1: no hand-built event).
  it("persists native-file-dialog.selection.projected as a registered Activity Log proof line", async () => {
    const root = await tempDir("keiko-native-dir-proof-");
    const { deps, activity } = buildDeps({
      adapter: fakeAdapter({ cancelled: false, paths: [root] }),
    });

    const result = await handleNativeFileDialogOpen(openContext({ mode: "open-directory" }), deps);
    expect(result.status).toBe(200);

    const event = activity.find((entry) => entry.op === "native-file-dialog.selection.projected");
    if (event === undefined) throw new Error("expected a selection-projected event");
    const line = formatActivityLogProofLine(event);
    const persisted = expectActivityLogProof("native-file-dialog.selection.projected.counts", line);
    expect(persisted).toMatchObject({
      category: "diagnostic",
      correlationId: CORRELATION_ID,
      outcome: "complete",
      selectionCount: 1,
      rejectedSelectionCount: 0,
      dialogResult: "picked",
      helperActiveAtClose: "unknown",
      helperActivationRequest: "unknown",
      helperLegacyActivation: "unknown",
    });
  });

  it("records each activation call the macOS helper could make before the dialog (#4596)", async () => {
    for (const [
      activationRequest,
      legacyActivation,
      helperActivationRequest,
      helperLegacyActivation,
    ] of [
      ["requested", "returned", "requested", "returned"],
      ["policy-refused", "returned", "policy-refused", "returned"],
      ["failed", "returned", "failed", "returned"],
      ["requested", "failed", "requested", "failed"],
      ["failed", "failed", "failed", "failed"],
      [undefined, undefined, "unknown", "unknown"],
    ] as const) {
      const { deps, activity } = buildDeps({
        adapter: fakeAdapter({
          cancelled: true,
          paths: [],
          ...(activationRequest === undefined ? {} : { activationRequest }),
          ...(legacyActivation === undefined ? {} : { legacyActivation }),
        }),
      });

      await handleNativeFileDialogOpen(openContext({ mode: "open-file" }), deps);

      const event = activity.find((entry) => entry.op === "native-file-dialog.selection.projected");
      if (event === undefined) throw new Error("expected a selection-projected event");
      expect(
        expectActivityLogProof(
          "native-file-dialog.selection.projected.counts",
          formatActivityLogProofLine(event),
        ),
      ).toMatchObject({
        dialogResult: "cancelled",
        helperActivationRequest,
        helperLegacyActivation,
      });
    }
  });

  it("records a cancelled dialog and the helper's post-close activity sample (#4596)", async () => {
    for (const [activeAtClose, helperActiveAtClose] of [
      [false, "inactive"],
      [true, "active"],
      [undefined, "unknown"],
    ] as const) {
      const { deps, activity } = buildDeps({
        adapter: fakeAdapter({
          cancelled: true,
          paths: [],
          ...(activeAtClose === undefined ? {} : { activeAtClose }),
        }),
      });

      const result = await handleNativeFileDialogOpen(openContext({ mode: "open-file" }), deps);

      expect(result.status).toBe(200);
      const event = activity.find((entry) => entry.op === "native-file-dialog.selection.projected");
      if (event === undefined) throw new Error("expected a selection-projected event");
      const persisted = expectActivityLogProof(
        "native-file-dialog.selection.projected.counts",
        formatActivityLogProofLine(event),
      );
      expect(persisted).toMatchObject({
        correlationId: CORRELATION_ID,
        outcome: "complete",
        selectionCount: 0,
        rejectedSelectionCount: 0,
        dialogResult: "cancelled",
        helperActiveAtClose,
      });
    }
  });

  it("records a finished pick whose every selection is refused before the 422 (#4596)", async () => {
    const { deps, activity } = buildDeps({
      adapter: fakeAdapter({ cancelled: false, paths: ["relative/path.txt"], activeAtClose: true }),
    });

    const result = await handleNativeFileDialogOpen(openContext({ mode: "open-file" }), deps);

    expect(result.status).toBe(422);
    expect(activity).toHaveLength(1);
    expect(activity[0]).toMatchObject({
      op: "native-file-dialog.selection.projected",
      correlationId: CORRELATION_ID,
      extra: {
        outcome: "partial",
        selectionCount: 0,
        rejectedSelectionCount: 1,
        dialogResult: "picked",
        helperActiveAtClose: "active",
      },
    });
  });

  it.each([
    ["no path", []],
    ["two paths", ["/tmp/a", "/tmp/b"]],
  ])(
    "records a finished open-file helper that returns %s before its 422 (#4596)",
    async (_label, paths) => {
      const { deps, activity } = buildDeps({
        adapter: fakeAdapter({ cancelled: false, paths, activeAtClose: false }),
      });

      const result = await handleNativeFileDialogOpen(openContext({ mode: "open-file" }), deps);

      expect(result.status).toBe(422);
      expect(activity).toHaveLength(1);
      expect(activity[0]).toMatchObject({
        op: "native-file-dialog.selection.projected",
        correlationId: CORRELATION_ID,
        extra: {
          outcome: "partial",
          selectionCount: 0,
          rejectedSelectionCount: paths.length,
          dialogResult: "malformed",
          helperActiveAtClose: "inactive",
        },
      });
    },
  );

  it("records the activity sample the macOS helper reports for a selection (#4596)", async () => {
    const root = await tempDir("keiko-native-dir-focus-");
    const { deps, activity } = buildDeps({
      adapter: fakeAdapter({ cancelled: false, paths: [root], activeAtClose: true }),
    });

    await handleNativeFileDialogOpen(openContext({ mode: "open-directory" }), deps);

    expect(activity[0]).toMatchObject({
      op: "native-file-dialog.selection.projected",
      extra: { dialogResult: "picked", helperActiveAtClose: "active" },
    });
  });

  it("accepts multiple validated file selections in dialog order", async () => {
    const root = await tempDir("keiko-native-files-");
    const first = join(root, "alpha.txt");
    const second = join(root, "beta.txt");
    await writeFile(first, "a");
    await writeFile(second, "b");
    const { deps } = buildDeps({
      adapter: fakeAdapter({ cancelled: false, paths: [second, first] }),
    });

    const result = await handleNativeFileDialogOpen(openContext({ mode: "open-files" }), deps);

    expect(result.status).toBe(200);
    expect(result.body).toEqual({
      cancelled: false,
      selections: [
        { path: second, kind: "file" },
        { path: first, kind: "file" },
      ],
      rejectedSelectionCount: 0,
      partial: false,
    });
  });

  it("accepts files and folders from one combined pick, each with its own kind", async () => {
    const root = await tempDir("keiko-native-mixed-");
    const folder = join(root, "Richtlinien");
    const file = join(root, "anhang.pdf");
    await mkdir(folder);
    await writeFile(file, "a");
    const { deps, activity } = buildDeps({
      adapter: fakeAdapter({ cancelled: false, paths: [folder, file] }),
    });

    const result = await handleNativeFileDialogOpen(
      openContext({ mode: "open-files-or-directories" }),
      deps,
    );

    expect(result.status).toBe(200);
    expect(result.body).toEqual({
      cancelled: false,
      selections: [
        { path: folder, kind: "directory" },
        { path: file, kind: "file" },
      ],
      rejectedSelectionCount: 0,
      partial: false,
    });
    const event = activity.find((entry) => entry.op === "native-file-dialog.selection.projected");
    if (event === undefined) throw new Error("expected a selection-projected event");
    expect(
      expectActivityLogProof(
        "native-file-dialog.selection.projected.counts",
        formatActivityLogProofLine(event),
      ),
    ).toMatchObject({
      dialogMode: "open-files-or-directories",
      dialogResult: "picked",
      selectionCount: 2,
      directorySelectionCount: 1,
    });
  });

  it("refuses a combined path that no longer exists and keeps the rest", async () => {
    const root = await tempDir("keiko-native-mixed-gone-");
    const { deps } = buildDeps({
      adapter: fakeAdapter({ cancelled: false, paths: [root, join(root, "gone.pdf")] }),
    });

    const result = await handleNativeFileDialogOpen(
      openContext({ mode: "open-files-or-directories" }),
      deps,
    );

    expect(result.body).toEqual({
      cancelled: false,
      selections: [{ path: root, kind: "directory" }],
      rejectedSelectionCount: 1,
      partial: true,
    });
  });

  it("refuses the combined mode on Windows before any dialog opens", async () => {
    const open = vi.fn(() => Promise.resolve({ cancelled: true, paths: [] }));
    const { deps, activity } = buildDeps({
      platform: "win32",
      adapter: { open, cancel: (): void => undefined },
    });

    const result = await handleNativeFileDialogOpen(
      openContext({ mode: "open-files-or-directories" }),
      deps,
    );

    expect(result.status).toBe(501);
    expect(errorOf(result.body).code).toBe("NATIVE_DIALOG_UNSUPPORTED");
    expect(open).not.toHaveBeenCalled();
    expect(activity).toHaveLength(0);
  });

  it("records which dialog a cancellation came from", async () => {
    const { deps, activity } = buildDeps({
      adapter: fakeAdapter({ cancelled: true, paths: [] }),
    });

    await handleNativeFileDialogOpen(openContext({ mode: "open-files-or-directories" }), deps);

    expect(activity[0]).toMatchObject({
      op: "native-file-dialog.selection.projected",
      extra: { dialogMode: "open-files-or-directories", dialogResult: "cancelled" },
    });
  });

  it("returns a typed cancellation and ignores any stray adapter paths", async () => {
    const { deps } = buildDeps({
      adapter: fakeAdapter({ cancelled: true, paths: ["/never/validated"] }),
    });

    const result = await handleNativeFileDialogOpen(openContext({ mode: "open-file" }), deps);

    expect(result.status).toBe(200);
    expect(result.body).toEqual({
      cancelled: true,
      selections: [],
      rejectedSelectionCount: 0,
      partial: false,
    });
  });

  it("rejects malformed requests with the correlation id in the envelope", async () => {
    const { deps } = buildDeps({ adapter: fakeAdapter({ cancelled: true, paths: [] }) });

    const result = await handleNativeFileDialogOpen(openContext({ mode: "save-file" }), deps);

    expect(result.status).toBe(400);
    expect(errorOf(result.body).code).toBe("BAD_REQUEST");
    expect(errorOf(result.body).correlationId).toBe(CORRELATION_ID);
  });

  it("rejects non-JSON bodies", async () => {
    const { deps } = buildDeps({ adapter: fakeAdapter({ cancelled: true, paths: [] }) });
    const result = await handleNativeFileDialogOpen(openContext("{not json"), deps);
    expect(result.status).toBe(400);
  });

  it("rejects oversized bodies with 413", async () => {
    const { deps } = buildDeps({ adapter: fakeAdapter({ cancelled: true, paths: [] }) });
    const result = await handleNativeFileDialogOpen(
      openContext({ mode: "open-file", title: "x".repeat(20_000) }),
      deps,
    );
    expect(result.status).toBe(413);
    expect(errorOf(result.body).code).toBe("PAYLOAD_TOO_LARGE");
  });

  it("answers 501 on platforms without an adapter", async () => {
    const { deps } = buildDeps({ platform: "linux" });

    const result = await handleNativeFileDialogOpen(openContext({ mode: "open-file" }), deps);

    expect(result.status).toBe(501);
    expect(errorOf(result.body).code).toBe("NATIVE_DIALOG_UNSUPPORTED");
  });

  it("serializes concurrent dialogs behind a 409 and releases the slot afterwards", async () => {
    const state = createNativeFileDialogRouteState();
    let releaseFirst: (() => void) | undefined;
    const blocking: NativeFileDialogAdapter = {
      open: () =>
        new Promise((resolve) => {
          releaseFirst = (): void => {
            resolve({ cancelled: true, paths: [] });
          };
        }),
      cancel: (): void => {
        /* no-op — test fake, nothing in flight */
      },
    };
    const { deps } = buildDeps({ adapter: blocking, state });

    const firstCall = handleNativeFileDialogOpen(openContext({ mode: "open-file" }), deps);
    await vi.waitFor(() => {
      expect(state.active).toBe(true);
    });
    const second = await handleNativeFileDialogOpen(openContext({ mode: "open-file" }), deps);
    expect(second.status).toBe(409);
    expect(errorOf(second.body).code).toBe("NATIVE_DIALOG_ALREADY_OPEN");

    releaseFirst?.();
    const first = await firstCall;
    expect(first.status).toBe(200);
    expect(state.active).toBe(false);
  });

  it("cancels the adapter and releases the single-flight lock when the client aborts (KEIKO-0599, #2906)", async () => {
    const state = createNativeFileDialogRouteState();
    let releaseFirst: (() => void) | undefined;
    let cancelCalls = 0;
    const blocking: NativeFileDialogAdapter = {
      open: () =>
        new Promise((resolve) => {
          releaseFirst = (): void => {
            resolve({ cancelled: true, paths: [] });
          };
        }),
      // #2906: a real adapter's cancel() kills the underlying platform process, which settles
      // open() on its own; mirror that here so the route's "release only after the adapter has
      // confirmed cancellation or settled" contract can be observed end-to-end.
      cancel: (): void => {
        cancelCalls += 1;
        releaseFirst?.();
      },
    };
    const { deps } = buildDeps({ adapter: blocking, state });

    const ctx = openContext({ mode: "open-file" });
    const firstCall = handleNativeFileDialogOpen(ctx, deps);
    await vi.waitFor(() => {
      expect(state.active).toBe(true);
    });
    // Simulate a real mid-request client abort — Node's IncomingMessage emits 'aborted' only
    // when the underlying socket is closed by the peer before the request finished.
    ctx.req.emit("aborted");
    expect(cancelCalls).toBe(1);
    // The gate is released only once the adapter's open() promise has actually settled (here,
    // as a direct effect of cancel() above) — never synchronously on the disconnect alone.
    await firstCall;
    expect(state.active).toBe(false);
    // Second concurrent open is admitted (no 409) because the gate is free.
    const secondCtx = openContext({ mode: "open-file" });
    const { deps: freshDeps } = buildDeps({
      adapter: fakeAdapter({ cancelled: true, paths: [] }),
      state,
    });
    const second = await handleNativeFileDialogOpen(secondCtx, freshDeps);
    expect(second.status).toBe(200);
  });

  // Regression: #2906. The KEIKO-0599 listener above was attached AFTER readJsonObject had
  // already consumed the body, and only ever watched IncomingMessage 'aborted' -- which fires
  // solely for a premature BODY termination. A client that disconnects once the body is long
  // since read and the dialog is genuinely open (the realistic case: the interaction is slow,
  // then the tab closes) never emits 'aborted' at all, so that listener could never see it. This
  // drives a REAL completed request (the body stream is actually consumed) followed by a
  // response-level disconnect, and asserts the adapter's cancel() fires and the lock is released.
  it("cancels the adapter and releases the lock on a response disconnect after the body was already fully read (#2906)", async () => {
    const state = createNativeFileDialogRouteState();
    let releaseFirst: (() => void) | undefined;
    let cancelCalls = 0;
    const blocking: NativeFileDialogAdapter = {
      open: () =>
        new Promise((resolve) => {
          releaseFirst = (): void => {
            resolve({ cancelled: true, paths: [] });
          };
        }),
      cancel: (): void => {
        cancelCalls += 1;
        releaseFirst?.();
      },
    };
    const { deps } = buildDeps({ adapter: blocking, state });

    const ctx = openContext({ mode: "open-file" });
    const call = handleNativeFileDialogOpen(ctx, deps);
    // Let the request body finish being read and the dialog reach the single-flight-held,
    // adapter.open()-pending state -- a REAL completed request, not a mid-body abort.
    await vi.waitFor(() => {
      expect(state.active).toBe(true);
    });
    // The client tab closes once the dialog is already open, long after the body was consumed:
    // Node emits this on the response/socket, never as IncomingMessage 'aborted'.
    ctx.res.emit("close");
    expect(cancelCalls).toBe(1);
    await call;
    expect(state.active).toBe(false);
  });

  // Regression: #2906 round 2. `cancelTarget?.cancel()` alone cannot observe a disconnect that
  // lands before `cancelTarget` is even assigned (body still being read) -- the optional call is
  // simply never made, so the signal is dropped and adapter.open() still starts. This drives the
  // reviewer's exact repro: the client disconnects before the request body finishes, and pins that
  // the adapter is never opened at all (not merely cancelled after the fact).
  it("refuses to start the adapter when the client disconnects before the body finishes reading (#2906 round 2)", async () => {
    const state = createNativeFileDialogRouteState();
    let opens = 0;
    const adapter: NativeFileDialogAdapter = {
      open: () => {
        opens += 1;
        return Promise.resolve({ cancelled: false, paths: ["/should/never/be/reached"] });
      },
      cancel: (): void => {
        // Not expected to fire in this window -- cancelTarget is still undefined when the
        // disconnect lands, which is exactly the gap this regression closes.
      },
    };
    const { deps } = buildDeps({ adapter, state });

    const ctx = openContext({ mode: "open-file" });
    const call = handleNativeFileDialogOpen(ctx, deps);
    // The disconnect listeners are registered synchronously before the handler's first `await`, so
    // they are already attached here -- but the request body (a real Readable) has not yet emitted
    // 'data'/'end', so this fires strictly BEFORE cancelTarget is ever assigned.
    ctx.req.emit("aborted");

    const result = await call;

    expect(opens).toBe(0);
    expect(result).toMatchObject({
      status: 200,
      body: { cancelled: true, selections: [], rejectedSelectionCount: 0, partial: false },
    });
    expect(state.active).toBe(false);
  });

  it("releases the single-flight slot when the adapter fails", async () => {
    const state = createNativeFileDialogRouteState();
    const failing: NativeFileDialogAdapter = {
      open: () => Promise.reject(new NativeFileDialogAdapterError("failed", "helper failed")),
      cancel: (): void => {
        /* no-op — test fake, nothing in flight */
      },
    };
    const { deps } = buildDeps({ adapter: failing, state });

    const first = await handleNativeFileDialogOpen(openContext({ mode: "open-file" }), deps);
    expect(first.status).toBe(502);
    expect(state.active).toBe(false);
  });

  it("returns the valid subset of a mixed multi-file pick, with rejectedSelectionCount/partial and a correlated activity-log line (KEIKO-0817, #2906 review comment 3863185762)", async () => {
    const root = await tempDir("keiko-native-partial-");
    const a = join(root, "a.txt");
    const b = join(root, "b.txt");
    await writeFile(a, "a", "utf8");
    await writeFile(b, "b", "utf8");
    const invalid = "relative/nope.txt"; // rejected in validateSelection before the fs chain
    const { deps, activity } = buildDeps({
      adapter: fakeAdapter({ cancelled: false, paths: [a, invalid, b] }),
    });

    const result = await handleNativeFileDialogOpen(openContext({ mode: "open-files" }), deps);

    expect(result.status).toBe(200);
    const body = result.body as {
      selections: readonly { path: string }[];
      rejectedSelectionCount: number;
      partial: boolean;
    };
    expect(body.selections.map((s) => s.path)).toEqual([a, b]);
    // The response now SURFACES that a selection was dropped instead of silently shrinking.
    expect(body.rejectedSelectionCount).toBe(1);
    expect(body.partial).toBe(true);

    // A body-free, correlated activity-log line records the same outcome -- counts only, never
    // the rejected (or accepted) paths.
    expect(activity).toHaveLength(1);
    expect(activity[0]).toMatchObject({
      category: "diagnostic",
      op: "native-file-dialog.selection.projected",
      correlationId: CORRELATION_ID,
      extra: {
        outcome: "partial",
        selectionCount: 2,
        rejectedSelectionCount: 1,
        dialogResult: "picked",
        helperActiveAtClose: "unknown",
      },
    });
    expect(JSON.stringify(activity)).not.toContain(a);
    expect(JSON.stringify(activity)).not.toContain(b);
    expect(JSON.stringify(activity)).not.toContain(invalid);
  });

  it.each([
    ["relative path", "relative/path.txt"],
    ["NUL-bearing path", "/tmp/a\0b"],
    ["empty path", "   "],
  ])("rejects a %s from the adapter with 422", async (_label, path) => {
    const { deps } = buildDeps({ adapter: fakeAdapter({ cancelled: false, paths: [path] }) });

    const result = await handleNativeFileDialogOpen(openContext({ mode: "open-file" }), deps);

    expect(result.status).toBe(422);
    expect(errorOf(result.body).code).toBe("NATIVE_DIALOG_INVALID_SELECTION");
    expect(errorOf(result.body).message).not.toContain("tmp");
  });

  it("rejects selections that do not exist", async () => {
    const root = await tempDir("keiko-native-missing-");
    const { deps } = buildDeps({
      adapter: fakeAdapter({ cancelled: false, paths: [join(root, "missing.txt")] }),
    });

    const result = await handleNativeFileDialogOpen(openContext({ mode: "open-file" }), deps);

    expect(result.status).toBe(422);
  });

  it("rejects a directory returned for a file mode and vice versa", async () => {
    const root = await tempDir("keiko-native-kind-");
    const file = join(root, "plain.txt");
    await writeFile(file, "x");

    const dirForFileMode = buildDeps({
      adapter: fakeAdapter({ cancelled: false, paths: [root] }),
    });
    const wrongKindFile = await handleNativeFileDialogOpen(
      openContext({ mode: "open-file" }),
      dirForFileMode.deps,
    );
    expect(wrongKindFile.status).toBe(422);

    const fileForDirMode = buildDeps({
      adapter: fakeAdapter({ cancelled: false, paths: [file] }),
    });
    const wrongKindDir = await handleNativeFileDialogOpen(
      openContext({ mode: "open-directory" }),
      fileForDirMode.deps,
    );
    expect(wrongKindDir.status).toBe(422);
  });

  it("rejects selection counts outside the mode bounds", async () => {
    const root = await tempDir("keiko-native-count-");
    const first = join(root, "one.txt");
    const second = join(root, "two.txt");
    await writeFile(first, "1");
    await writeFile(second, "2");

    const twoForSingle = buildDeps({
      adapter: fakeAdapter({ cancelled: false, paths: [first, second] }),
    });
    expect(
      (await handleNativeFileDialogOpen(openContext({ mode: "open-file" }), twoForSingle.deps))
        .status,
    ).toBe(422);

    const noneForMulti = buildDeps({ adapter: fakeAdapter({ cancelled: false, paths: [] }) });
    expect(
      (await handleNativeFileDialogOpen(openContext({ mode: "open-files" }), noneForMulti.deps))
        .status,
    ).toBe(422);
  });

  it("rejects deny-listed selections without echoing the path", async () => {
    const root = await tempDir("keiko-native-denied-");
    const sshDir = join(root, ".ssh");
    await mkdir(sshDir);
    const keyFile = join(sshDir, "id_rsa");
    await writeFile(keyFile, "private");

    const deniedDir = buildDeps({ adapter: fakeAdapter({ cancelled: false, paths: [sshDir] }) });
    const dirResult = await handleNativeFileDialogOpen(
      openContext({ mode: "open-directory" }),
      deniedDir.deps,
    );
    expect(dirResult.status).toBe(422);
    expect(errorOf(dirResult.body).code).toBe("NATIVE_DIALOG_SELECTION_DENIED");
    expect(errorOf(dirResult.body).message).not.toContain(".ssh");

    const deniedFile = buildDeps({ adapter: fakeAdapter({ cancelled: false, paths: [keyFile] }) });
    const fileResult = await handleNativeFileDialogOpen(
      openContext({ mode: "open-file" }),
      deniedFile.deps,
    );
    expect(fileResult.status).toBe(422);
    expect(errorOf(fileResult.body).code).toBe("NATIVE_DIALOG_SELECTION_DENIED");
    expect(errorOf(fileResult.body).message).not.toContain("id_rsa");
  });

  it("rejects a symlink whose real target is deny-listed", async () => {
    const root = await tempDir("keiko-native-symlink-");
    const hidden = join(root, ".aws");
    await mkdir(hidden);
    const link = join(root, "harmless");
    await symlink(hidden, link);
    const { deps } = buildDeps({ adapter: fakeAdapter({ cancelled: false, paths: [link] }) });

    const result = await handleNativeFileDialogOpen(openContext({ mode: "open-directory" }), deps);

    expect(result.status).toBe(422);
  });

  it("treats a non-string redactor result as safe, matching files.ts's metadataIsSafe convention", async () => {
    const root = await tempDir("keiko-native-file-redact-");
    const file = join(root, "note.txt");
    await writeFile(file, "hello");
    const { deps } = buildDeps({ adapter: fakeAdapter({ cancelled: false, paths: [file] }) });
    const nonStringRedactor = (value: unknown): unknown => (value === file ? 42 : value);
    const overriddenDeps: UiHandlerDeps = { ...deps, redactor: nonStringRedactor };

    const result = await handleNativeFileDialogOpen(
      openContext({ mode: "open-file" }),
      overriddenDeps,
    );

    expect(result.status).toBe(200);
  });

  it("checks metadata-redaction safety before the filesystem chain, mirroring resolveArbitraryRoot's order", async () => {
    const missingPath = "/tmp/keiko-native-missing-unsafe-path.txt";
    const { deps } = buildDeps({
      adapter: fakeAdapter({ cancelled: false, paths: [missingPath] }),
    });
    const unsafeRedactor = (value: unknown): unknown =>
      value === missingPath ? "[REDACTED]" : value;
    const overriddenDeps: UiHandlerDeps = { ...deps, redactor: unsafeRedactor };

    const result = await handleNativeFileDialogOpen(
      openContext({ mode: "open-file" }),
      overriddenDeps,
    );

    expect(result.status).toBe(422);
    expect(errorOf(result.body).message).toBe(
      "The selected path is excluded from Keiko's read surface.",
    );
  });

  it("accepts a symlinked directory with a safe target and returns the picked path", async () => {
    const root = await tempDir("keiko-native-symlink-ok-");
    const target = join(root, "real-project");
    await mkdir(target);
    const link = join(root, "linked-project");
    await symlink(target, link);
    const { deps } = buildDeps({ adapter: fakeAdapter({ cancelled: false, paths: [link] }) });

    const result = await handleNativeFileDialogOpen(openContext({ mode: "open-directory" }), deps);

    expect(result.status).toBe(200);
    expect(result.body).toEqual({
      cancelled: false,
      selections: [{ path: link, kind: "directory" }],
      rejectedSelectionCount: 0,
      partial: false,
    });
  });

  it("maps adapter timeouts to 504 and records a redacted operator diagnostic", async () => {
    const timingOut: NativeFileDialogAdapter = {
      open: () =>
        Promise.reject(
          new NativeFileDialogAdapterError(
            "timeout",
            "native dialog timed out (exitCode=null stderrBytes=0 outputExceeded=false)",
          ),
        ),
      cancel: (): void => {
        /* no-op — test fake, nothing in flight */
      },
    };
    const { deps, diagnostics } = buildDeps({ adapter: timingOut });

    const result = await handleNativeFileDialogOpen(openContext({ mode: "open-file" }), deps);

    expect(result.status).toBe(504);
    expect(errorOf(result.body).code).toBe("NATIVE_DIALOG_TIMEOUT");
    expect(diagnostics).toHaveLength(1);
    expect(diagnostics[0]?.source).toBe("native-file-dialog");
    expect(diagnostics[0]?.correlationId).toBe(CORRELATION_ID);
  });

  it("maps adapter failures to 502 without leaking detail to the browser", async () => {
    const failing: NativeFileDialogAdapter = {
      open: () =>
        Promise.reject(new NativeFileDialogAdapterError("failed", "exitCode=1 stderrBytes=42")),
      cancel: (): void => {
        /* no-op — test fake, nothing in flight */
      },
    };
    const { deps, diagnostics } = buildDeps({ adapter: failing });

    const result = await handleNativeFileDialogOpen(openContext({ mode: "open-file" }), deps);

    expect(result.status).toBe(502);
    expect(errorOf(result.body).code).toBe("NATIVE_DIALOG_FAILED");
    expect(errorOf(result.body).message).not.toContain("exitCode");
    expect(diagnostics).toHaveLength(1);
  });

  it("uses the canonical unknown correlation id for an adapter failure without request correlation", async () => {
    const failing: NativeFileDialogAdapter = {
      open: () =>
        Promise.reject(new NativeFileDialogAdapterError("failed", "exitCode=1 stderrBytes=42")),
      cancel: (): void => {
        /* no-op — test fake, nothing in flight */
      },
    };
    const { deps, diagnostics } = buildDeps({ adapter: failing });
    const ctx: RouteContext = {
      ...openContext({ mode: "open-file" }),
      correlationId: undefined,
    };

    const result = await handleNativeFileDialogOpen(ctx, deps);

    expect(result.status).toBe(502);
    expect(errorOf(result.body).code).toBe("NATIVE_DIALOG_FAILED");
    expect(errorOf(result.body).correlationId).toBeUndefined();
    expect(diagnostics).toMatchObject([
      { source: "native-file-dialog", correlationId: UNKNOWN_CORRELATION_ID },
    ]);
  });

  it("maps an unavailable platform helper to 501 with a correlated diagnostic", async () => {
    const unavailable: NativeFileDialogAdapter = {
      open: () =>
        Promise.reject(
          new NativeFileDialogAdapterError("unsupported", "system helper is unavailable"),
        ),
      cancel: (): void => {
        /* no-op — test fake, nothing in flight */
      },
    };
    const { deps, diagnostics } = buildDeps({ adapter: unavailable });

    const result = await handleNativeFileDialogOpen(openContext({ mode: "open-file" }), deps);

    expect(result.status).toBe(501);
    expect(errorOf(result.body).code).toBe("NATIVE_DIALOG_UNSUPPORTED");
    expect(diagnostics).toMatchObject([
      { source: "native-file-dialog", correlationId: CORRELATION_ID },
    ]);
  });

  it("normalizes the defaultPath hint before it reaches the adapter", async () => {
    const root = await tempDir("keiko-native-hint-");
    const file = join(root, "seed.txt");
    await writeFile(file, "x");
    const seen: NativeFileDialogRequest[] = [];
    const capturing: NativeFileDialogAdapter = {
      open: (request) => {
        seen.push(request);
        return Promise.resolve({ cancelled: true, paths: [] });
      },
      cancel: (): void => {
        /* no-op — test fake, nothing in flight */
      },
    };
    const { deps } = buildDeps({ adapter: capturing });

    await handleNativeFileDialogOpen(openContext({ mode: "open-file", defaultPath: file }), deps);
    await handleNativeFileDialogOpen(openContext({ mode: "open-file", defaultPath: root }), deps);
    await handleNativeFileDialogOpen(
      openContext({ mode: "open-file", defaultPath: join(root, "missing", "deep") }),
      deps,
    );

    expect(seen[0]?.defaultPath).toBe(dirname(file));
    expect(seen[1]?.defaultPath).toBe(root);
    expect(seen[2]?.defaultPath).toBeUndefined();
  });
});

describe("native file dialog capability", () => {
  it("reports support from the server platform, not the client", () => {
    const supported = buildDeps({ platform: "darwin" });
    const unsupported = buildDeps({ platform: "linux" });
    const ctx = openContext({});

    expect(handleNativeFileDialogCapability(ctx, supported.deps).body).toEqual({
      supported: true,
      modes: ["open-file", "open-files", "open-directory"],
    });
    expect(handleNativeFileDialogCapability(ctx, unsupported.deps).body).toEqual({
      supported: false,
      modes: [],
    });
  });

  // On macOS 27 the combined NSOpenPanel never became the key window: files could not be selected
  // and Open returned the folder it showed. Neither platform offers it; the UI opens its menu.
  it("offers no combined files-and-folders dialog on macOS or Windows", () => {
    for (const platform of ["darwin", "win32"] as const) {
      const { deps } = buildDeps({ platform });
      expect(handleNativeFileDialogCapability(openContext({}), deps).body).toEqual({
        supported: true,
        modes: ["open-file", "open-files", "open-directory"],
      });
    }
  });

  it("treats an injected adapter as supported regardless of platform", () => {
    const { deps } = buildDeps({
      platform: "linux",
      adapter: fakeAdapter({ cancelled: true, paths: [] }),
    });
    expect(handleNativeFileDialogCapability(openContext({}), deps).body).toEqual({
      supported: true,
      modes: ["open-file", "open-files", "open-directory", "open-files-or-directories"],
    });
  });
});
