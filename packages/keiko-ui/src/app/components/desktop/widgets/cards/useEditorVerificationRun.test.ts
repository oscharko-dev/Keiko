import { act, renderHook, waitFor } from "@testing-library/react";
import { useEffect } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EDITOR_VERIFICATION_SCHEMA_VERSION } from "@oscharko-dev/keiko-contracts/runtime/editor-verification";
import { WORKSPACE_TRUST_SCHEMA_VERSION } from "@oscharko-dev/keiko-contracts/runtime/workspace-trust";
import { loadOptionalWidgetMessages } from "../../../../../lib/optional-widget-i18n";
import { I18nProvider, loadLocaleMessages, useSetLocale } from "../../../../../lib/i18n";
import { WORKSPACE_TRUST_CHANGED_EVENT } from "../../../../../lib/workspace-trust-api";
import { createOriginLocksFixture } from "../../../../../test-utils/origin-locks-fixture";
import {
  admitDirectBrowserStream,
  resetBrowserStreamCapacityForTests,
  type DirectStreamAdmission,
} from "../../../../../lib/browser-stream-capacity";
import {
  resetClientDiagnosticWriter,
  setClientDiagnosticWriter,
} from "../../../../../lib/client-diagnostics";
import {
  resetEditorVerificationRunStateForTests,
  useEditorVerificationRun,
  type EditorVerificationRunControls,
} from "./useEditorVerificationRun";
import {
  getEditorProblems,
  getEditorProblemsSourceHealth,
  resetEditorProblemsStoreForTests,
  setVerificationReport,
  subscribeEditorProblems,
} from "./editorProblemsStore";

// This suite drives the document-local admission path: the stream opens synchronously. Origin-wide
// admission through Web Locks is pinned in browser-stream-capacity.test.ts.
beforeEach(() => {
  Object.defineProperty(navigator, "locks", { configurable: true, value: undefined });
});

const V = EDITOR_VERIFICATION_SCHEMA_VERSION;

class FakeEventSource {
  public static instances: FakeEventSource[] = [];
  public static autoOpen = true;
  public readonly listeners = new Map<string, EventListener>();
  public closed = false;
  public constructor(public readonly url: string) {
    FakeEventSource.instances.push(this);
    queueMicrotask(() => {
      if (FakeEventSource.autoOpen) this.emitOpen();
    });
  }
  public addEventListener(type: string, listener: EventListener): void {
    this.listeners.set(type, listener);
  }
  public close(): void {
    this.closed = true;
  }
  public emitOpen(): void {
    this.listeners.get("open")?.(new Event("open"));
  }
  public emitError(): void {
    this.listeners.get("error")?.(new Event("error"));
  }
  public emit(kind: string, payload: Record<string, unknown>): void {
    this.listeners.get(`verification:${kind}`)?.({
      data: JSON.stringify({ schemaVersion: V, kind, ...payload }),
    } as unknown as Event);
  }
}

// A report whose one check ended as the run did, so its overall status is the one its checks add up to.
function completed(overall: string, detail?: string): Record<string, unknown> {
  return {
    report: {
      workspaceRoot: "/ws",
      results: [
        {
          kind: "test",
          scriptName: "test",
          command: "npm",
          args: ["test"],
          status: overall,
          detail,
          exitCode: null,
          signal: null,
          durationMs: 1,
          truncated: false,
          redacted: true,
          outputSummary: "",
          appliedLimits: [
            { dimension: "wall-time", limit: 1, enforced: true },
            { dimension: "output-size", limit: 1, enforced: true },
            { dimension: "memory", limit: 0, enforced: false },
            { dimension: "network", limit: "none", enforced: true },
          ],
        },
      ],
      overallStatus: overall,
      startedAtMs: 1,
      durationMs: 2,
      counts: {
        passed: overall === "passed" ? 1 : 0,
        failed: overall === "failed" ? 1 : 0,
        skipped: 0,
        denied: 0,
        "timed-out": 0,
        cancelled: 0,
        "resource-exceeded": 0,
        [overall]: 1,
      },
    },
  };
}

function response(body: unknown, ok = true): Response {
  return {
    ok,
    status: ok ? 200 : 500,
    headers: new Headers(),
    json: () => Promise.resolve(body),
  } as Response;
}

function catalog(projectId = "/ws"): Record<string, unknown> {
  return {
    schemaVersion: V,
    projectId,
    workspaceTrust: trustStatus(projectId, "trusted"),
    kinds: ["test", "targeted-test", "typecheck", "lint", "build"].map((kind) => ({
      kind,
      available: true,
      trustState: "trusted",
    })),
  };
}

function trustStatus(projectId: string, trust: "trusted" | "restricted"): Record<string, unknown> {
  return {
    kind: "workspace-trust-status",
    schemaVersion: WORKSPACE_TRUST_SCHEMA_VERSION,
    projectId,
    trust,
    decidedBy: "server",
    reason: trust === "trusted" ? "human-grant" : "human-revocation",
    revision: 1,
  };
}

let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  resetEditorVerificationRunStateForTests();
  resetEditorProblemsStoreForTests();
  FakeEventSource.instances = [];
  FakeEventSource.autoOpen = true;
  fetchMock = vi.fn((url: string, init?: RequestInit) => {
    if (url.startsWith("/api/editor/verification/catalog")) {
      const projectId = decodeURIComponent(url.split("projectId=")[1] ?? "");
      return Promise.resolve(response(catalog(projectId)));
    }
    if (url === "/api/editor/verification/trust") {
      return Promise.resolve(
        response(trustStatus("/ws", init?.method === "POST" ? "trusted" : "restricted")),
      );
    }
    if (init?.method === "DELETE") return Promise.resolve(response({ ok: true }));
    const request = JSON.parse(String(init?.body)) as {
      readonly projectId: string;
      readonly kinds: readonly string[];
      readonly targetPath?: string;
    };
    return Promise.resolve(
      response({
        runId: "run-1",
        projectId: request.projectId,
        kinds: request.kinds,
        ...(request.targetPath === undefined ? {} : { targetPath: request.targetPath }),
        state: "running",
        startedAtMs: 1,
      }),
    );
  });
  vi.stubGlobal("fetch", fetchMock);
  vi.stubGlobal("EventSource", FakeEventSource);
});

afterEach(() => {
  vi.unstubAllGlobals();
  resetEditorVerificationRunStateForTests();
  resetEditorProblemsStoreForTests();
});

function render(activeFile: string | null = "src/a.ts") {
  return renderHook(() => useEditorVerificationRun({ root: "/ws", activeFile }));
}

async function tick(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

interface DeferredResponse {
  readonly promise: Promise<Response>;
  readonly resolve: (value: Response) => void;
}

// A catalog request that stays in flight until the test releases it, so an "is it settled YET?"
// assertion has a deterministic window instead of racing an already-resolved promise.
function deferredResponse(): DeferredResponse {
  let settle: (value: Response) => void = () => undefined;
  const promise = new Promise<Response>((resolve) => {
    settle = resolve;
  });
  return { promise, resolve: (value: Response): void => settle(value) };
}

function isCatalogRequest(url: string, projectId?: string): boolean {
  const prefix = "/api/editor/verification/catalog";
  return projectId === undefined
    ? url.startsWith(prefix)
    : url.startsWith(`${prefix}?projectId=${encodeURIComponent(projectId)}`);
}

// Records COMMITTED renders only (`${root}:${catalogSettled}`). The render-phase reset in the hook
// discards its first pass, and the DOM an observer polls only ever reflects committed renders — so
// a pin on "what did the commit that bound this root report" must be taken from an effect, never
// from the render body.
function useObservedRun(root: string, observed: string[]): EditorVerificationRunControls {
  const controls = useEditorVerificationRun({ root, activeFile: null });
  useEffect(() => {
    observed.push(`${root}:${String(controls.catalogSettled)}`);
  });
  return controls;
}

interface CommittedCatalogObservation {
  readonly root: string;
  readonly catalogProjectId: string | null;
  readonly settled: boolean;
}

// Same committed-render discipline as `useObservedRun`, but records WHICH catalog each commit paired
// with the bound root. `catalog.workspaceTrust` is what the editor derives its initial trust prompt
// from, so the pairing itself — not just the settled flag — is the thing a root switch must not get
// wrong.
function useObservedCatalog(root: string, observed: CommittedCatalogObservation[]): void {
  const controls = useEditorVerificationRun({ root, activeFile: null });
  useEffect(() => {
    observed.push({
      root,
      catalogProjectId: controls.catalog?.projectId ?? null,
      settled: controls.catalogSettled,
    });
  });
}

describe("useEditorVerificationRun", () => {
  it("resolves the file-targeted verification target from the active file", () => {
    expect(render("src/foo.ts").result.current.verifiableTarget).toBe("src/foo.test.ts");
    expect(render(null).result.current.verifiableTarget).toBeNull();
  });

  it("opens no SSE connection while idle (lazy shared stream)", () => {
    render();
    expect(FakeEventSource.instances).toHaveLength(0);
  });

  it("starts a governed run, opens ONE shared stream, and reflects lifecycle then closes it", async () => {
    const { result } = render();
    await tick();
    await act(async () => {
      result.current.runWorkspaceVerification("typecheck");
    });
    await tick();
    expect(result.current.verificationRunning).toBe(true);
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/editor/verification/runs",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({ "X-Keiko-CSRF": "1" }),
      }),
    );
    expect(FakeEventSource.instances).toHaveLength(1);
    const source = FakeEventSource.instances[0];
    await act(async () => {
      source?.emit("run-started", {
        runId: "run-1",
        projectId: "/ws",
        kinds: ["typecheck"],
        startedAtMs: 1,
      });
      source?.emit("run-completed", { runId: "run-1", ...completed("passed") });
    });
    await tick();
    expect(result.current.verificationRunning).toBe(false);
    expect(result.current.statusBarRun?.label).toContain("passed");
    expect(source?.closed).toBe(true);
  });

  it.each([
    ["skipped", "not fully checked", undefined],
    ["denied", "Keiko blocked the check. The report gives no reason.", undefined],
    [
      "denied",
      "The check does not match the workspace or the supported steps.",
      "verification plan rejected: workspace root mismatch",
    ],
    ["denied", "This computer cannot isolate the check.", "isolation unavailable: private-data"],
    [
      "denied",
      "The approved scripts changed. Review them before retrying.",
      "scripts changed after approval: private-data",
    ],
    [
      "denied",
      "Keiko could not verify the approved scripts.",
      "scripts could not be bound to the approved bytes: private-data",
    ],
    [
      "denied",
      "Keiko cannot enforce the memory limit on this computer.",
      "memory ceiling requires complete process-tree monitoring on this host; refusing to execute without enforcement",
    ],
    [
      "denied",
      "Windows Workbench execution is unavailable or no longer allowed.",
      "Windows Workbench execution is unavailable or no longer authorized.",
    ],
    ["denied", "Keiko blocked the check. The report gives no recognized reason.", "private-data"],
  ] as const)(
    "settles a run whose checks were %s and never says that it passed",
    async (overall, verdict, detail) => {
      const { result } = render();
      await tick();
      await act(async () => {
        result.current.runWorkspaceVerification("test");
        await Promise.resolve();
      });
      await tick();
      const source = FakeEventSource.instances[0];
      await act(async () => {
        source?.emit("run-started", {
          runId: "run-1",
          projectId: "/ws",
          kinds: ["test"],
          startedAtMs: 1,
        });
        source?.emit("run-completed", { runId: "run-1", ...completed(overall, detail) });
      });
      await tick();
      expect(result.current.verificationRunning).toBe(false);
      expect(result.current.statusBarRun?.label).toBe(`Verification: ${verdict}`);
    },
  );

  // A failure and a check that waits on the person stay; only a confirmation goes by itself
  // (design-system/messages.html, "Persistence").
  it.each([
    ["passed", undefined],
    ["cancelled", undefined],
    ["skipped", "warn"],
    ["denied", "warn"],
    ["failed", "error"],
  ])("keeps the outcome of a %s run at level %s", async (overall, tone) => {
    vi.useFakeTimers();
    try {
      const { result } = render();
      await tick();
      await act(async () => {
        result.current.runWorkspaceVerification("test");
        await Promise.resolve();
      });
      await tick();
      const source = FakeEventSource.instances[0];
      await act(async () => {
        source?.emit("run-started", {
          runId: "run-1",
          projectId: "/ws",
          kinds: ["test"],
          startedAtMs: 1,
        });
        source?.emit("run-completed", { runId: "run-1", ...completed(overall) });
        await Promise.resolve();
      });
      expect(result.current.statusBarRun?.tone).toBe(tone);
      await act(async () => {
        vi.advanceTimersByTime(60_000);
        await Promise.resolve();
      });
      expect(result.current.statusBarRun === null).toBe(tone === undefined);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps a failed outcome after the last window of the project closed", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const first = render();
    await tick();
    await act(async () => {
      first.result.current.runWorkspaceVerification("test");
      await Promise.resolve();
    });
    await tick();
    await act(async () => {
      FakeEventSource.instances[0]?.emit("run-started", {
        runId: "run-1",
        projectId: "/ws",
        kinds: ["test"],
        startedAtMs: 1,
      });
      FakeEventSource.instances[0]?.emit("run-failed", { runId: "run-1", reason: "crashed" });
      await Promise.resolve();
    });
    first.unmount();
    // Longer than a confirmation stays: a failed outcome is not forgotten with time.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000);
    });
    vi.useRealTimers();
    const again = render();
    await tick();
    expect(again.result.current.statusBarRun).toEqual({
      label: "Verification: failed",
      busy: false,
      tone: "error",
      announced: true,
    });
    // The next run replaces it.
    await act(async () => {
      again.result.current.runWorkspaceVerification("test");
      await Promise.resolve();
    });
    await tick();
    expect(again.result.current.statusBarRun?.tone).toBeUndefined();
    expect(again.result.current.verificationRunning).toBe(true);
  });

  // Which catalog answer the next fetch gives; every other request keeps the default.
  function catalogAnswers(trustState: () => "trusted" | "approval-required"): void {
    const base = fetchMock.getMockImplementation() as (
      url: string,
      init?: RequestInit,
    ) => Promise<Response>;
    fetchMock.mockImplementation((url: string, init?: RequestInit) => {
      if (!url.startsWith("/api/editor/verification/catalog")) return base(url, init);
      const answer = catalog() as { kinds: { trustState: string }[] };
      for (const kind of answer.kinds) kind.trustState = trustState();
      return Promise.resolve(response(answer));
    });
  }

  it("ends the status that asks for trust once the catalog allows the check", async () => {
    let trustState: "trusted" | "approval-required" = "approval-required";
    catalogAnswers(() => trustState);
    const { result } = render();
    await tick();
    act(() => result.current.runWorkspaceVerification("typecheck"));
    await tick();
    expect(result.current.statusBarRun).toMatchObject({
      label: "Verification: workspace script trust required",
      tone: "warn",
    });
    trustState = "trusted";
    await act(async () => {
      window.dispatchEvent(
        new CustomEvent(WORKSPACE_TRUST_CHANGED_EVENT, { detail: { projectId: "/ws" } }),
      );
      await Promise.resolve();
    });
    await tick();
    expect(result.current.statusBarRun).toBeNull();
  });

  it("warns about a trust change that failed and ends that status when one goes through", async () => {
    const base = fetchMock.getMockImplementation() as (
      url: string,
      init?: RequestInit,
    ) => Promise<Response>;
    let offline = true;
    fetchMock.mockImplementation((url: string, init?: RequestInit) =>
      url === "/api/editor/verification/trust" && offline
        ? Promise.reject(new Error("offline"))
        : base(url, init),
    );
    const { result } = render();
    await tick();
    await act(async () => {
      await result.current.revokeWorkspaceScriptTrust();
    });
    await tick();
    expect(result.current.statusBarRun).toMatchObject({
      label: "Verification: workspace trust update failed",
      tone: "warn",
    });
    offline = false;
    await act(async () => {
      await result.current.revokeWorkspaceScriptTrust();
    });
    await tick();
    expect(result.current.statusBarRun).toBeNull();
  });

  it("does not let an earlier warning's timer overwrite the check that started since", async () => {
    const base = fetchMock.getMockImplementation() as (
      url: string,
      init?: RequestInit,
    ) => Promise<Response>;
    fetchMock.mockImplementation((url: string, init?: RequestInit) =>
      url === "/api/editor/verification/trust"
        ? Promise.reject(new Error("offline"))
        : base(url, init),
    );
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const { result } = render();
      await tick();
      act(() => result.current.runWorkspaceVerification("typecheck"));
      await tick();
      await act(async () => {
        FakeEventSource.instances[0]?.emit("run-started", {
          runId: "run-1",
          projectId: "/ws",
          kinds: ["typecheck"],
          startedAtMs: 1,
        });
        await Promise.resolve();
      });
      await act(async () => {
        await result.current.revokeWorkspaceScriptTrust();
      });
      await tick();
      expect(result.current.statusBarRun).toMatchObject({
        label: "Verification: workspace trust update failed",
        busy: true,
      });
      expect(result.current.verificationRunning).toBe(true);
      await act(async () => {
        FakeEventSource.instances[0]?.emit("step-started", {
          runId: "run-1",
          stepKind: "typecheck",
        });
        await vi.advanceTimersByTimeAsync(5_000);
      });
      expect(result.current.statusBarRun?.label).toBe("Verification: typecheck…");
      expect(result.current.verificationRunning).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("speaks the chosen language, the check's name included, and follows a switch", async () => {
    window.localStorage.setItem("keiko.locale", "en");
    // Both catalogs are there before the switch, so only the status itself can lag behind it.
    await loadLocaleMessages("de");
    await loadOptionalWidgetMessages("de");
    try {
      const { result } = renderHook(
        () => ({
          run: useEditorVerificationRun({ root: "/ws", activeFile: "src/a.test.ts" }),
          setLocale: useSetLocale(),
        }),
        { wrapper: I18nProvider },
      );
      await tick();
      act(() => result.current.run.runWorkspaceVerification("typecheck"));
      await tick();
      act(() => {
        FakeEventSource.instances[0]?.emit("run-started", {
          runId: "run-1",
          projectId: "/ws",
          kinds: ["typecheck"],
          startedAtMs: 1,
        });
        FakeEventSource.instances[0]?.emit("step-started", {
          runId: "run-1",
          stepKind: "typecheck",
        });
      });
      await tick();
      expect(result.current.run.statusBarRun?.label).toBe("Verification: typecheck…");
      act(() => result.current.setLocale("de"));
      await waitFor(() =>
        expect(result.current.run.statusBarRun?.label).toBe("Verifizierung: Typprüfung…"),
      );
    } finally {
      window.localStorage.removeItem("keiko.locale");
    }
  });

  async function trustEvent(projectId: string): Promise<void> {
    await act(async () => {
      window.dispatchEvent(
        new CustomEvent(WORKSPACE_TRUST_CHANGED_EVENT, { detail: { projectId } }),
      );
      await Promise.resolve();
    });
    await tick();
  }

  it.each([
    {
      before: { trustState: "approval-required", available: true },
      after: { trustState: "trusted", available: false },
      then: "Verification: typecheck unavailable",
    },
    {
      before: { trustState: "trusted", available: false },
      after: { trustState: "approval-required", available: true },
      then: "Verification: workspace script trust required",
    },
    {
      before: { trustState: "approval-required", available: true },
      after: { trustState: "approval-required", available: true },
      then: "Verification: workspace script trust required",
    },
  ])("names the reason the catalog gives now: $then", async ({ before, after, then }) => {
    let now = before;
    const base = fetchMock.getMockImplementation() as (
      url: string,
      init?: RequestInit,
    ) => Promise<Response>;
    fetchMock.mockImplementation((url: string, init?: RequestInit) => {
      if (!url.startsWith("/api/editor/verification/catalog")) return base(url, init);
      const answer = catalog() as { kinds: { trustState: string; available: boolean }[] };
      for (const kind of answer.kinds) Object.assign(kind, now);
      return Promise.resolve(response(answer));
    });
    const { result } = render();
    await tick();
    act(() => result.current.runWorkspaceVerification("typecheck"));
    await tick();
    now = after;
    await trustEvent("/ws");
    expect(result.current.statusBarRun).toMatchObject({ label: then, tone: "warn" });
  });

  it("does not announce a status again when the catalog gives the same reason", async () => {
    vi.useFakeTimers();
    try {
      const base = fetchMock.getMockImplementation() as (
        url: string,
        init?: RequestInit,
      ) => Promise<Response>;
      fetchMock.mockImplementation((url: string, init?: RequestInit) => {
        if (!url.startsWith("/api/editor/verification/catalog")) return base(url, init);
        const answer = catalog() as { kinds: { trustState: string }[] };
        for (const kind of answer.kinds) kind.trustState = "approval-required";
        return Promise.resolve(response(answer));
      });
      const { result } = render();
      await tick();
      act(() => result.current.runWorkspaceVerification("typecheck"));
      await tick();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(4_000);
      });
      expect(result.current.statusBarRun?.announced).toBe(true);
      await trustEvent("/ws");
      expect(result.current.statusBarRun?.announced).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("brings the failed check back once the status that covered it is gone", async () => {
    const base = fetchMock.getMockImplementation() as (
      url: string,
      init?: RequestInit,
    ) => Promise<Response>;
    fetchMock.mockImplementation((url: string, init?: RequestInit) =>
      url === "/api/editor/verification/trust"
        ? Promise.reject(new Error("offline"))
        : base(url, init),
    );
    const { result } = render();
    await tick();
    act(() => result.current.runWorkspaceVerification("typecheck"));
    await tick();
    act(() => {
      FakeEventSource.instances[0]?.emit("run-failed", { runId: "run-1", reason: "crashed" });
    });
    await tick();
    for (let attempt = 0; attempt < 2; attempt += 1) {
      await act(async () => {
        await result.current.revokeWorkspaceScriptTrust();
      });
      await tick();
      expect(result.current.statusBarRun?.tone).toBe("warn");
    }
    // Closing the status that covers it brings the failed check back as well.
    act(() => result.current.dismissStatus());
    await tick();
    expect(result.current.statusBarRun?.tone).toBe("error");
    await act(async () => {
      await result.current.revokeWorkspaceScriptTrust();
    });
    await tick();
    expect(result.current.statusBarRun?.tone).toBe("warn");
    await trustEvent("/ws");
    expect(result.current.statusBarRun).toMatchObject({ tone: "error", announced: true });
    act(() => result.current.dismissStatus());
    await tick();
    expect(result.current.statusBarRun).toBeNull();
  });

  it("keeps a failed check through a trust change", async () => {
    const { result } = render();
    await tick();
    act(() => result.current.runWorkspaceVerification("typecheck"));
    await tick();
    act(() => {
      FakeEventSource.instances[0]?.emit("run-failed", {
        runId: "run-1",
        reason: "crashed",
      });
    });
    await tick();
    await trustEvent("/ws");
    expect(result.current.statusBarRun?.tone).toBe("error");
  });

  it("ends a failed trust change for its own project only, also while no editor is open", async () => {
    const base = fetchMock.getMockImplementation() as (
      url: string,
      init?: RequestInit,
    ) => Promise<Response>;
    fetchMock.mockImplementation((url: string, init?: RequestInit) =>
      url === "/api/editor/verification/trust"
        ? Promise.reject(new Error("offline"))
        : base(url, init),
    );
    const first = render();
    await tick();
    await act(async () => {
      await first.result.current.revokeWorkspaceScriptTrust();
    });
    await trustEvent("/other");
    expect(first.result.current.statusBarRun?.label).toBe(
      "Verification: workspace trust update failed",
    );
    first.unmount();
    await trustEvent("/ws");
    const second = render();
    await tick();
    expect(second.result.current.statusBarRun).toBeNull();
  });

  it("waits for the SSE subscriber handshake before starting a run", async () => {
    FakeEventSource.autoOpen = false;
    const { result } = render();
    await tick();
    act(() => result.current.runWorkspaceVerification("typecheck"));

    expect(FakeEventSource.instances).toHaveLength(1);
    expect(
      fetchMock.mock.calls.filter(
        ([url, init]) =>
          url === "/api/editor/verification/runs" &&
          (init as RequestInit | undefined)?.method === "POST",
      ),
    ).toHaveLength(0);

    await act(async () => {
      FakeEventSource.instances[0]?.emitOpen();
      await Promise.resolve();
    });
    expect(
      fetchMock.mock.calls.filter(
        ([url, init]) =>
          url === "/api/editor/verification/runs" &&
          (init as RequestInit | undefined)?.method === "POST",
      ),
    ).toHaveLength(1);
  });

  it("fails closed without posting when the SSE handshake never opens", async () => {
    vi.useFakeTimers();
    FakeEventSource.autoOpen = false;
    try {
      const { result } = render();
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      act(() => result.current.runWorkspaceVerification("typecheck"));

      await act(async () => {
        vi.advanceTimersByTime(10_000);
        await Promise.resolve();
      });

      expect(result.current.verificationRunning).toBe(false);
      expect(result.current.statusBarRun?.label).toBe("Verification: failed to start");
      expect(FakeEventSource.instances[0]?.closed).toBe(true);
      expect(fetchMock.mock.calls.some(([url]) => url === "/api/editor/verification/runs")).toBe(
        false,
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps an active run tracked while another project joins the recovered shared stream", async () => {
    vi.useFakeTimers();
    try {
      const hookA = renderHook(() =>
        useEditorVerificationRun({ root: "/project-a", activeFile: null }),
      );
      const hookB = renderHook(() =>
        useEditorVerificationRun({ root: "/project-b", activeFile: null }),
      );
      await tick();

      act(() => hookA.result.current.runWorkspaceVerification("typecheck"));
      await tick();
      const source = FakeEventSource.instances[0];
      await act(async () => {
        source?.emit("run-started", {
          runId: "run-a",
          projectId: "/project-a",
          kinds: ["typecheck"],
          startedAtMs: 1,
        });
        source?.emitError();
        await Promise.resolve();
      });

      act(() => hookB.result.current.runWorkspaceVerification("lint"));
      await act(async () => {
        vi.advanceTimersByTime(1_000);
        await Promise.resolve();
        await Promise.resolve();
      });

      const recoveredSource = FakeEventSource.instances[1];
      expect(source?.closed).toBe(true);
      expect(recoveredSource?.closed).toBe(false);
      expect(hookA.result.current.verificationRunning).toBe(true);
      expect(hookB.result.current.verificationRunning).toBe(true);

      await act(async () => {
        recoveredSource?.emit("run-completed", { runId: "run-a", ...completed("passed") });
        recoveredSource?.emit("run-completed", { runId: "run-1", ...completed("passed") });
        await Promise.resolve();
      });
      expect(hookA.result.current.statusBarRun?.label).toContain("passed");
      expect(hookB.result.current.statusBarRun?.label).toContain("passed");
      expect(recoveredSource?.closed).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("reopens the one shared stream and restores root health after a fresh terminal event", async () => {
    vi.useFakeTimers();
    const unsubscribe = subscribeEditorProblems("/ws", vi.fn());
    try {
      const { result } = render();
      await tick();
      act(() => result.current.runWorkspaceVerification("typecheck"));
      await tick();
      const first = FakeEventSource.instances[0];
      FakeEventSource.autoOpen = false;

      act(() => first?.emitError());
      expect(first?.closed).toBe(true);
      expect(getEditorProblemsSourceHealth("/ws")).toBe("reconnecting");
      expect(FakeEventSource.instances).toHaveLength(1);

      act(() => vi.advanceTimersByTime(1_000));
      expect(FakeEventSource.instances).toHaveLength(2);
      expect(FakeEventSource.instances.filter((source) => !source.closed)).toHaveLength(1);
      expect(getEditorProblemsSourceHealth("/ws")).toBe("reconnecting");

      act(() => FakeEventSource.instances[1]?.emitOpen());
      expect(getEditorProblemsSourceHealth("/ws")).toBe("failed");

      act(() =>
        FakeEventSource.instances[1]?.emit("run-completed", {
          runId: "run-1",
          ...completed("passed"),
        }),
      );
      expect(getEditorProblemsSourceHealth("/ws")).toBe("healthy");
    } finally {
      unsubscribe();
      vi.useRealTimers();
    }
  });

  it("fails closed when the terminal event is lost during a successful reconnect", async () => {
    vi.useFakeTimers();
    const unsubscribe = subscribeEditorProblems("/ws", vi.fn());
    try {
      const { result } = render();
      await tick();
      act(() => result.current.runWorkspaceVerification("typecheck"));
      await tick();
      const first = FakeEventSource.instances[0];
      FakeEventSource.autoOpen = false;

      act(() => first?.emitError());
      act(() => vi.advanceTimersByTime(1_000));
      const replacement = FakeEventSource.instances[1];
      act(() => replacement?.emitOpen());

      expect(result.current.verificationRunning).toBe(true);
      expect(getEditorProblemsSourceHealth("/ws")).toBe("failed");

      await act(async () => {
        vi.advanceTimersByTime(10_000);
        await Promise.resolve();
      });

      expect(result.current.verificationRunning).toBe(false);
      expect(result.current.statusBarRun?.label).toBe("Verification: status unknown");
      // The unknown outcome stays, amber, until the person closes it.
      expect(result.current.statusBarRun?.tone).toBe("warn");
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_000);
      });
      expect(result.current.statusBarRun?.label).toBe("Verification: status unknown");
      expect(getEditorProblemsSourceHealth("/ws")).toBe("failed");
      expect(replacement?.closed).toBe(true);

      FakeEventSource.autoOpen = true;
      act(() => result.current.runWorkspaceVerification("lint"));
      await tick();
      expect(
        fetchMock.mock.calls.filter(
          ([url, init]) =>
            url === "/api/editor/verification/runs" &&
            (init as RequestInit | undefined)?.method === "POST",
        ),
      ).toHaveLength(2);
      await act(async () => {
        vi.advanceTimersByTime(10_000);
        await Promise.resolve();
      });
      expect(result.current.verificationRunning).toBe(true);
    } finally {
      unsubscribe();
      vi.useRealTimers();
    }
  });

  it("re-arms terminal reconciliation while a recovered stream delivers fresh activity", async () => {
    vi.useFakeTimers();
    const unsubscribe = subscribeEditorProblems("/ws", vi.fn());
    try {
      const { result } = render();
      await tick();
      act(() => result.current.runWorkspaceVerification("typecheck"));
      await tick();
      FakeEventSource.autoOpen = false;

      act(() => FakeEventSource.instances[0]?.emitError());
      act(() => vi.advanceTimersByTime(1_000));
      const replacement = FakeEventSource.instances[1];
      act(() => replacement?.emitOpen());

      await act(async () => {
        vi.advanceTimersByTime(9_000);
        replacement?.emit("step-started", { runId: "run-1", stepKind: "typecheck" });
        await Promise.resolve();
      });
      await act(async () => {
        vi.advanceTimersByTime(9_000);
        await Promise.resolve();
      });

      expect(result.current.verificationRunning).toBe(true);
      expect(result.current.statusBarRun?.label).toBe("Verification: typecheck…");
      expect(getEditorProblemsSourceHealth("/ws")).toBe("failed");

      await act(async () => {
        replacement?.emit("step-completed", {
          runId: "run-1",
          stepKind: "typecheck",
          status: "passed",
          durationMs: 18_000,
        });
        vi.advanceTimersByTime(9_000);
        replacement?.emit("run-completed", { runId: "run-1", ...completed("passed") });
        await Promise.resolve();
      });

      expect(result.current.verificationRunning).toBe(false);
      expect(result.current.statusBarRun?.label).toBe("Verification: passed");
      expect(getEditorProblemsSourceHealth("/ws")).toBe("healthy");
    } finally {
      unsubscribe();
      vi.useRealTimers();
    }
  });

  it("settles a replacement that never opens as failed instead of reconnecting forever", async () => {
    vi.useFakeTimers();
    let unsubscribe = subscribeEditorProblems("/ws", vi.fn());
    try {
      const { result } = render();
      await tick();
      act(() => result.current.runWorkspaceVerification("typecheck"));
      await tick();
      FakeEventSource.autoOpen = false;

      act(() => FakeEventSource.instances[0]?.emitError());
      act(() => vi.advanceTimersByTime(1_000));
      const replacement = FakeEventSource.instances[1];
      expect(getEditorProblemsSourceHealth("/ws")).toBe("reconnecting");

      act(() => vi.advanceTimersByTime(10_000));
      await tick();
      expect(replacement?.closed).toBe(true);
      expect(getEditorProblemsSourceHealth("/ws")).toBe("failed");
      expect(result.current.verificationRunning).toBe(false);
      expect(result.current.statusBarRun?.label).toBe("Verification: status unknown");

      unsubscribe();
      expect(getEditorProblemsSourceHealth("/ws")).toBe("failed");
      unsubscribe = subscribeEditorProblems("/ws", vi.fn());
      FakeEventSource.autoOpen = true;
      act(() => result.current.runWorkspaceVerification("lint"));
      await tick();
      expect(result.current.verificationRunning).toBe(true);
      expect(getEditorProblemsSourceHealth("/ws")).toBe("failed");
      expect(
        fetchMock.mock.calls.filter(
          ([url, init]) =>
            url === "/api/editor/verification/runs" &&
            (init as RequestInit | undefined)?.method === "POST",
        ),
      ).toHaveLength(2);
      act(() =>
        FakeEventSource.instances.at(-1)?.emit("run-completed", {
          runId: "run-1",
          ...completed("passed"),
        }),
      );
      expect(getEditorProblemsSourceHealth("/ws")).toBe("healthy");
    } finally {
      unsubscribe();
      vi.useRealTimers();
    }
  });

  it("marks only affected roots failed after bounded reopen attempts and retains stale rows", async () => {
    vi.useFakeTimers();
    try {
      const hookA = renderHook(() =>
        useEditorVerificationRun({ root: "/project-a", activeFile: null }),
      );
      renderHook(() => useEditorVerificationRun({ root: "/project-b", activeFile: null }));
      await tick();
      setVerificationReport("/project-a", {
        workspaceRoot: "/project-a",
        results: [
          {
            kind: "typecheck",
            scriptName: "typecheck",
            command: "npm",
            args: [],
            status: "failed",
            exitCode: 2,
            signal: null,
            durationMs: 1,
            truncated: false,
            redacted: true,
            outputSummary: "stale",
            appliedLimits: [],
            locations: [{ file: "src/stale.ts", line: 7, message: "stale" }],
          },
        ],
        overallStatus: "failed",
        startedAtMs: 1,
        durationMs: 2,
        counts: {
          passed: 0,
          failed: 1,
          skipped: 0,
          denied: 0,
          "timed-out": 0,
          cancelled: 0,
          "resource-exceeded": 0,
        },
      });
      act(() => hookA.result.current.runWorkspaceVerification("typecheck"));
      await tick();
      FakeEventSource.autoOpen = false;

      for (const delay of [1_000, 2_000, 4_000]) {
        act(() => FakeEventSource.instances.at(-1)?.emitError());
        expect(getEditorProblemsSourceHealth("/project-a")).toBe("reconnecting");
        act(() => vi.advanceTimersByTime(delay));
      }
      act(() => FakeEventSource.instances.at(-1)?.emitError());
      await tick();

      expect(FakeEventSource.instances).toHaveLength(4);
      expect(getEditorProblemsSourceHealth("/project-a")).toBe("failed");
      expect(hookA.result.current.verificationRunning).toBe(false);
      expect(hookA.result.current.statusBarRun?.label).toBe("Verification: status unknown");
      expect(getEditorProblems("/project-a").map((problem) => problem.file)).toEqual([
        "src/stale.ts",
      ]);
      expect(getEditorProblemsSourceHealth("/project-b")).toBe("healthy");

      FakeEventSource.autoOpen = true;
      act(() => hookA.result.current.runWorkspaceVerification("lint"));
      await tick();
      expect(hookA.result.current.verificationRunning).toBe(true);
      expect(getEditorProblemsSourceHealth("/project-a")).toBe("failed");
      expect(getEditorProblems("/project-a").map((problem) => problem.file)).toEqual([
        "src/stale.ts",
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("sends the resolved target path for a file-targeted run", async () => {
    const { result } = render("src/foo.ts");
    await tick();
    await act(async () => {
      result.current.runFileTests();
    });
    const startCall = fetchMock.mock.calls.find(([url]) => url === "/api/editor/verification/runs");
    const init = startCall?.[1] as RequestInit;
    expect(JSON.parse(init.body as string)).toEqual({
      projectId: "/ws",
      kinds: ["targeted-test"],
      targetPath: "src/foo.test.ts",
    });
  });

  it("cancels the active run via DELETE using the adopted run id", async () => {
    const { result } = render();
    await tick();
    await act(async () => {
      result.current.runWorkspaceVerification("lint");
    });
    await tick();
    await act(async () => {
      FakeEventSource.instances[0]?.emit("run-started", {
        runId: "run-1",
        projectId: "/ws",
        kinds: ["lint"],
        startedAtMs: 1,
      });
    });
    await act(async () => {
      result.current.cancelVerification();
    });
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/editor/verification/runs/run-1",
      expect.objectContaining({
        method: "DELETE",
        headers: expect.objectContaining({ "X-Keiko-CSRF": "1" }),
      }),
    );
    await tick();
    expect(result.current.verificationRunning).toBe(false);
    expect(result.current.statusBarRun?.label).toBe("Verification: cancelled");
  });

  it.each([false, true])("scopes a late DELETE to its run (restart: %s)", async (restart) => {
    vi.useFakeTimers();
    let resolveDelete: ((value: Response) => void) | undefined;
    const pendingDelete = new Promise<Response>((resolve) => {
      resolveDelete = resolve;
    });
    fetchMock.mockImplementation((url: string, init?: RequestInit) => {
      if (url.startsWith("/api/editor/verification/catalog")) {
        return Promise.resolve(response(catalog()));
      }
      if (init?.method === "DELETE") return pendingDelete;
      return Promise.resolve(
        response({
          runId: "run-1",
          projectId: "/ws",
          kinds: ["build"],
          state: "running",
          startedAtMs: 1,
        }),
      );
    });
    try {
      const { result } = render();
      await tick();
      act(() => result.current.runWorkspaceVerification("build"));
      await tick();
      const source = FakeEventSource.instances[0];
      await act(async () => {
        source?.emit("run-started", {
          runId: "run-1",
          projectId: "/ws",
          kinds: ["build"],
          startedAtMs: 1,
        });
        source?.emit("step-started", { runId: "run-1", stepKind: "build" });
        await Promise.resolve();
      });
      expect(result.current.statusBarRun?.label).toBe("Verification: build…");

      act(() => result.current.cancelVerification());
      await tick();
      expect(result.current.statusBarRun?.label).toBe("Verification: cancelling…");
      await act(async () => {
        source?.emit("run-cancelled", { runId: "run-1" });
        await Promise.resolve();
      });
      expect(result.current.statusBarRun?.label).toBe("Verification: cancelled");

      await act(async () => {
        vi.advanceTimersByTime(10_000);
        await Promise.resolve();
      });
      expect(result.current.statusBarRun).toBeNull();

      if (restart) {
        fetchMock.mockImplementationOnce(() => deferredResponse().promise);
        act(() => result.current.runWorkspaceVerification("build"));
        await tick();
        expect(result.current.statusBarRun?.label).toBe("Verification: starting…");
      }
      await act(async () => {
        resolveDelete?.(response({ ok: true }));
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(result.current.verificationRunning).toBe(restart);
      expect(result.current.statusBarRun?.label).toBe(
        restart ? "Verification: starting…" : "Verification: cancelled",
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("coalesces a burst of SSE events into a bounded number of renders", async () => {
    let renders = 0;
    const { result } = renderHook(() => {
      renders += 1;
      return useEditorVerificationRun({ root: "/ws", activeFile: "src/a.ts" });
    });
    await tick();
    await act(async () => {
      result.current.runWorkspaceVerification("test");
    });
    await tick();
    const source = FakeEventSource.instances[0];
    const before = renders;
    await act(async () => {
      source?.emit("run-started", {
        runId: "run-1",
        projectId: "/ws",
        kinds: ["test"],
        startedAtMs: 1,
      });
      source?.emit("step-started", { runId: "run-1", stepKind: "test" });
      source?.emit("step-completed", {
        runId: "run-1",
        stepKind: "test",
        status: "failed",
        durationMs: 5,
      });
    });
    await tick();
    expect(renders - before).toBeLessThanOrEqual(1);
    expect(result.current.statusBarRun?.label).toContain("failed");
  });

  it("dismisses a terminal result after a delay instead of masking status forever (Issue #2212 fix-up)", async () => {
    vi.useFakeTimers();
    try {
      const { result } = renderHook(() =>
        useEditorVerificationRun({ root: "/ws", activeFile: null }),
      );
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      act(() => {
        result.current.runWorkspaceVerification("typecheck");
      });
      await act(async () => {
        await Promise.resolve();
      });
      const source = FakeEventSource.instances[0];
      await act(async () => {
        source?.emit("run-started", {
          runId: "run-1",
          projectId: "/ws",
          kinds: ["typecheck"],
          startedAtMs: 1,
        });
        source?.emit("run-completed", { runId: "run-1", ...completed("passed") });
        await Promise.resolve();
      });
      expect(result.current.statusBarRun?.label).toContain("passed");
      await act(async () => {
        vi.advanceTimersByTime(10_000);
        await Promise.resolve();
      });
      expect(result.current.statusBarRun).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not strand a terminal status when cancel is requested after the run already settled", async () => {
    vi.useFakeTimers();
    try {
      const { result } = renderHook(() =>
        useEditorVerificationRun({ root: "/ws", activeFile: null }),
      );
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      act(() => {
        result.current.runWorkspaceVerification("typecheck");
      });
      await act(async () => {
        await Promise.resolve();
      });
      const source = FakeEventSource.instances[0];
      await act(async () => {
        source?.emit("run-started", {
          runId: "run-1",
          projectId: "/ws",
          kinds: ["typecheck"],
          startedAtMs: 1,
        });
        source?.emit("run-completed", { runId: "run-1", ...completed("passed") });
        await Promise.resolve();
      });
      expect(result.current.statusBarRun?.label).toContain("passed");

      act(() => {
        result.current.cancelVerification();
      });
      await act(async () => {
        await Promise.resolve();
      });
      expect(
        fetchMock.mock.calls.some(
          ([url, init]) =>
            String(url).startsWith("/api/editor/verification/runs/") &&
            (init as RequestInit | undefined)?.method === "DELETE",
        ),
      ).toBe(false);
      expect(result.current.statusBarRun?.label).toContain("passed");

      await act(async () => {
        vi.advanceTimersByTime(10_000);
        await Promise.resolve();
      });
      expect(result.current.statusBarRun).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("cancels a pending dismiss when a new run starts before the delay elapses", async () => {
    vi.useFakeTimers();
    try {
      const { result } = renderHook(() =>
        useEditorVerificationRun({ root: "/ws", activeFile: null }),
      );
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      act(() => {
        result.current.runWorkspaceVerification("typecheck");
      });
      await act(async () => {
        await Promise.resolve();
      });
      let source = FakeEventSource.instances[0];
      await act(async () => {
        source?.emit("run-started", {
          runId: "run-1",
          projectId: "/ws",
          kinds: ["typecheck"],
          startedAtMs: 1,
        });
        source?.emit("run-completed", { runId: "run-1", ...completed("passed") });
        await Promise.resolve();
      });
      expect(result.current.statusBarRun?.label).toContain("passed");
      act(() => {
        result.current.runWorkspaceVerification("lint");
      });
      await act(async () => {
        await Promise.resolve();
      });
      source = FakeEventSource.instances.at(-1);
      await act(async () => {
        source?.emit("run-started", {
          runId: "run-2",
          projectId: "/ws",
          kinds: ["lint"],
          startedAtMs: 2,
        });
        await Promise.resolve();
      });
      // The dismiss timer scheduled after run-1's completion must not wipe run-2's live status.
      act(() => {
        vi.advanceTimersByTime(10_000);
      });
      expect(result.current.statusBarRun?.label).toContain("starting");
    } finally {
      vi.useRealTimers();
    }
  });

  it("scopes run state per project root — a run in one project does not appear in another's status bar (Epic #2092 fix-up)", async () => {
    const hookA = renderHook(() =>
      useEditorVerificationRun({ root: "/project-a", activeFile: null }),
    );
    const hookB = renderHook(() =>
      useEditorVerificationRun({ root: "/project-b", activeFile: null }),
    );
    expect(hookA.result.current.statusBarRun).toBeNull();
    expect(hookB.result.current.statusBarRun).toBeNull();
    await tick();

    await act(async () => {
      hookA.result.current.runWorkspaceVerification("typecheck");
      await Promise.resolve();
    });
    const source = FakeEventSource.instances.at(-1);
    // Simulates an AGENT-triggered run (Issue #2214/#2215): the browser never called startRun for it,
    // so run-started's own projectId is the ONLY signal that could route it — there is no POST
    // response client-side to fall back on.
    await act(async () => {
      source?.emit("run-started", {
        runId: "agent-run-1",
        projectId: "/project-a",
        kinds: ["lint"],
        startedAtMs: 1,
      });
      await Promise.resolve();
    });
    expect(hookA.result.current.statusBarRun?.busy).toBe(true);
    expect(hookB.result.current.statusBarRun).toBeNull();

    await act(async () => {
      source?.emit("run-completed", { runId: "agent-run-1", ...completed("passed") });
      await Promise.resolve();
    });
    expect(hookA.result.current.statusBarRun?.label).toContain("passed");
    expect(hookB.result.current.statusBarRun).toBeNull();
  });

  it.each([
    ["non-ok", () => Promise.resolve(response({ code: "DENIED" }, false))],
    ["malformed", () => Promise.resolve(response({ runId: undefined }))],
    ["network", () => Promise.reject(new Error("offline"))],
  ])("settles a %s start failure and keeps it until it is closed", async (_label, failedStart) => {
    vi.useFakeTimers();
    try {
      fetchMock.mockImplementation((url: string, init?: RequestInit) => {
        if (url.startsWith("/api/editor/verification/catalog")) {
          return Promise.resolve(response(catalog()));
        }
        if (url === "/api/editor/verification/runs" && init?.method === "POST") {
          return failedStart();
        }
        return Promise.resolve(response({ ok: true }));
      });
      const { result } = render();
      await tick();
      act(() => result.current.runWorkspaceVerification("typecheck"));
      await tick();
      expect(result.current.verificationRunning).toBe(false);
      expect(result.current.statusBarRun?.label).toBe("Verification: failed to start");
      await act(async () => {
        vi.advanceTimersByTime(10_000);
        await Promise.resolve();
      });
      // It never ran, so it waits on the person and is no failure; announced once, then only shown.
      expect(result.current.statusBarRun?.tone).toBe("warn");
      expect(result.current.statusBarRun?.announced).toBe(true);
      await act(async () => {
        result.current.dismissStatus();
        await Promise.resolve();
      });
      expect(result.current.statusBarRun).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([["start fails"], ["is cancelled before it is sent"]])(
    "brings a failed check back when the next one %s",
    async (how) => {
      const { result } = render();
      await tick();
      act(() => result.current.runWorkspaceVerification("typecheck"));
      await tick();
      await act(async () => {
        FakeEventSource.instances[0]?.emit("run-started", {
          runId: "run-1",
          projectId: "/ws",
          kinds: ["typecheck"],
          startedAtMs: 1,
        });
        FakeEventSource.instances[0]?.emit("step-completed", {
          runId: "run-1",
          stepKind: "typecheck",
          status: "denied",
          durationMs: 5,
        });
        await Promise.resolve();
      });
      expect(result.current.statusBarRun?.label).toBe(
        "Verification: typecheck blocked. Waiting for the report.",
      );
      await act(async () => {
        FakeEventSource.instances[0]?.emit("run-completed", {
          runId: "run-1",
          ...completed("failed"),
        });
        await Promise.resolve();
      });
      expect(result.current.statusBarRun?.label).toBe("Verification: failed");
      if (how === "start fails") {
        fetchMock.mockImplementation(() => Promise.reject(new Error("offline")));
      } else {
        FakeEventSource.autoOpen = false;
      }
      act(() => result.current.runWorkspaceVerification("typecheck"));
      await tick();
      if (how === "start fails") {
        expect(result.current.statusBarRun?.label).toBe("Verification: failed to start");
        await act(async () => {
          result.current.dismissStatus();
          await Promise.resolve();
        });
      } else {
        await act(async () => {
          result.current.cancelVerification();
          await Promise.resolve();
        });
      }
      expect(result.current.statusBarRun?.label).toBe("Verification: failed");
      expect(result.current.verificationRunning).toBe(false);
      // It was announced when it came; it returns without being announced a second time.
      if (how !== "start fails") expect(result.current.statusBarRun?.announced).toBe(true);
    },
  );

  it("has nothing to bring back after starts that failed with no check before them", async () => {
    const { result } = render();
    await tick();
    fetchMock.mockImplementation(() => Promise.reject(new Error("offline")));
    for (let attempt = 0; attempt < 2; attempt += 1) {
      act(() => result.current.runWorkspaceVerification("typecheck"));
      await tick();
    }
    await act(async () => {
      result.current.dismissStatus();
      await Promise.resolve();
    });
    expect(result.current.statusBarRun).toBeNull();
    act(() => result.current.runWorkspaceVerification("typecheck"));
    await tick();
    FakeEventSource.autoOpen = false;
    act(() => result.current.runWorkspaceVerification("typecheck"));
    await tick();
    await act(async () => {
      result.current.cancelVerification();
      await Promise.resolve();
    });
    expect(result.current.statusBarRun?.label).not.toBe("Verification: failed to start");
  });

  it("keeps the failed check through two starts that fail in a row", async () => {
    const { result } = render();
    await tick();
    act(() => result.current.runWorkspaceVerification("typecheck"));
    await tick();
    await act(async () => {
      FakeEventSource.instances[0]?.emit("run-started", {
        runId: "run-1",
        projectId: "/ws",
        kinds: ["typecheck"],
        startedAtMs: 1,
      });
      FakeEventSource.instances[0]?.emit("run-completed", {
        runId: "run-1",
        ...completed("failed"),
      });
      await Promise.resolve();
    });
    fetchMock.mockImplementation(() => Promise.reject(new Error("offline")));
    for (let attempt = 0; attempt < 2; attempt += 1) {
      act(() => result.current.runWorkspaceVerification("typecheck"));
      await tick();
      expect(result.current.statusBarRun?.label).toBe("Verification: failed to start");
    }
    await act(async () => {
      result.current.dismissStatus();
      await Promise.resolve();
    });
    expect(result.current.statusBarRun?.label).toBe("Verification: failed");
  });

  it("coalesces double start and queues one cancel while the POST response is pending", async () => {
    let resolveStart: ((value: Response) => void) | undefined;
    const pendingStart = new Promise<Response>((resolve) => {
      resolveStart = resolve;
    });
    fetchMock.mockImplementation((url: string, init?: RequestInit) => {
      if (url.startsWith("/api/editor/verification/catalog")) {
        return Promise.resolve(response(catalog()));
      }
      if (url === "/api/editor/verification/runs" && init?.method === "POST") return pendingStart;
      return Promise.resolve(response({ ok: true }));
    });
    const { result } = render();
    await tick();
    act(() => {
      result.current.runWorkspaceVerification("lint");
      result.current.runWorkspaceVerification("lint");
    });
    // The cancel races a start POST that is already in flight; a cancel before the POST is sent
    // settles locally instead (see the stream capacity suite).
    await tick();
    act(() => {
      result.current.cancelVerification();
      result.current.cancelVerification();
    });
    await tick();
    expect(
      fetchMock.mock.calls.filter(
        ([url, init]) =>
          url === "/api/editor/verification/runs" &&
          (init as RequestInit | undefined)?.method === "POST",
      ),
    ).toHaveLength(1);

    resolveStart?.(
      response({
        runId: "run-race",
        projectId: "/ws",
        kinds: ["lint"],
        state: "running",
        startedAtMs: 1,
      }),
    );
    await tick();
    expect(
      fetchMock.mock.calls.filter(
        ([url, init]) =>
          url === "/api/editor/verification/runs/run-race" &&
          (init as RequestInit | undefined)?.method === "DELETE",
      ),
    ).toHaveLength(1);
  });

  it("surfaces a rejected cancel and never treats malformed DELETE data as success", async () => {
    fetchMock.mockImplementation((url: string, init?: RequestInit) => {
      if (url.startsWith("/api/editor/verification/catalog")) {
        return Promise.resolve(response(catalog()));
      }
      if (init?.method === "DELETE") return Promise.resolve(response({ ok: false }));
      return Promise.resolve(
        response({
          runId: "run-1",
          projectId: "/ws",
          kinds: ["lint"],
          state: "running",
          startedAtMs: 1,
        }),
      );
    });
    const { result } = render();
    await tick();
    act(() => result.current.runWorkspaceVerification("lint"));
    await tick();
    act(() => result.current.cancelVerification());
    await tick();
    expect(result.current.verificationRunning).toBe(true);
    expect(result.current.statusBarRun?.label).toBe("Verification: cancel failed");
  });

  it("uses exact trust mutation requests and refreshes the guarded catalog", async () => {
    const { result } = render();
    await tick();
    await act(async () => {
      await result.current.trustWorkspaceScripts();
    });
    await act(async () => {
      await result.current.revokeWorkspaceScriptTrust();
    });
    const trustCalls = fetchMock.mock.calls.filter(
      ([url]) => url === "/api/editor/verification/trust",
    );
    expect(trustCalls.map(([, init]) => (init as RequestInit).method)).toEqual(["POST", "DELETE"]);
    for (const [, init] of trustCalls) {
      expect(JSON.parse(String((init as RequestInit).body))).toEqual({ projectId: "/ws" });
      expect((init as RequestInit).headers).toEqual(
        expect.objectContaining({ "X-Keiko-CSRF": "1" }),
      );
    }
    expect(
      fetchMock.mock.calls.filter(([url]) =>
        String(url).startsWith("/api/editor/verification/catalog?projectId="),
      ),
    ).toHaveLength(3);
  });

  // Issue #2696 — `catalogSettled` is the deterministic readiness signal the editor's
  // `data-trust-settled` attribute is derived from. It must latch on BOTH catalog outcomes, stay
  // latched across a trust refetch, and never report a previous root's state for a new root.
  it("reports catalogSettled only once the current root's catalog request has completed", async () => {
    const pending = deferredResponse();
    fetchMock.mockImplementation((url: string) =>
      isCatalogRequest(url) ? pending.promise : Promise.resolve(response({ ok: true })),
    );

    const { result } = render();
    await tick();
    expect(result.current.catalog).toBeNull();
    expect(result.current.catalogSettled).toBe(false);

    await act(async () => {
      pending.resolve(response(catalog()));
    });
    await tick();
    expect(result.current.catalog?.projectId).toBe("/ws");
    expect(result.current.catalogSettled).toBe(true);
  });

  it("settles catalogSettled when the catalog request is rejected (no registered project)", async () => {
    fetchMock.mockImplementation((url: string) =>
      isCatalogRequest(url)
        ? Promise.resolve(response({ error: "unregistered project" }, false))
        : Promise.resolve(response({ ok: true })),
    );

    const { result } = render();
    await tick();

    // A rejected catalog raises no trust prompt, so an observer must not keep waiting on it.
    expect(result.current.catalog).toBeNull();
    expect(result.current.catalogSettled).toBe(true);
  });

  it("settles catalogSettled when the catalog payload is malformed", async () => {
    fetchMock.mockImplementation((url: string) =>
      isCatalogRequest(url)
        ? Promise.resolve(response({ schemaVersion: V, projectId: "/ws" }))
        : Promise.resolve(response({ ok: true })),
    );

    const { result } = render();
    await tick();

    expect(result.current.catalog).toBeNull();
    expect(result.current.catalogSettled).toBe(true);
  });

  it("reports the newly bound root as unsettled in the very render that binds it", async () => {
    const pendingB = deferredResponse();
    fetchMock.mockImplementation((url: string) => {
      if (isCatalogRequest(url, "/project-b")) return pendingB.promise;
      if (isCatalogRequest(url)) return Promise.resolve(response(catalog("/project-a")));
      return Promise.resolve(response({ ok: true }));
    });

    const observed: string[] = [];
    const { rerender } = renderHook(
      ({ root }: { readonly root: string }) => useObservedRun(root, observed),
      { initialProps: { root: "/project-a" } },
    );
    await tick();
    expect(observed).toContain("/project-a:true");

    observed.length = 0;
    rerender({ root: "/project-b" });
    // The switch must report "not settled" in the FIRST commit that already binds /project-b — a
    // reset that lands one commit later would leak /project-a's settled state through exactly the
    // window in which an observer would read a stale-true readiness signal.
    expect(observed.length).toBeGreaterThan(0);
    expect(observed.every((entry) => entry === "/project-b:false")).toBe(true);

    await act(async () => {
      pendingB.resolve(response(catalog("/project-b")));
    });
    await tick();
    expect(observed).toContain("/project-b:true");
  });

  it("never pairs a newly bound root with the PREVIOUS root's catalog", async () => {
    const pendingB = deferredResponse();
    fetchMock.mockImplementation((url: string) => {
      if (isCatalogRequest(url, "/project-b")) return pendingB.promise;
      if (isCatalogRequest(url)) return Promise.resolve(response(catalog("/project-a")));
      return Promise.resolve(response({ ok: true }));
    });

    const observed: CommittedCatalogObservation[] = [];
    const { rerender } = renderHook(
      ({ root }: { readonly root: string }) => {
        useObservedCatalog(root, observed);
      },
      { initialProps: { root: "/project-a" } },
    );
    await tick();
    expect(observed.at(-1)).toEqual({
      root: "/project-a",
      catalogProjectId: "/project-a",
      settled: true,
    });

    observed.length = 0;
    rerender({ root: "/project-b" });
    // Invalidating the catalog in the effect instead of during render lands one commit late, and
    // THAT commit pairs the newly bound root with the previous root's catalog. Since
    // `catalog.workspaceTrust` drives the initial trust prompt, the pairing is enough to raise a
    // prompt for /project-b off /project-a's trust state (#2696) — the settled flag being false in
    // that commit does not prevent it, because the prompt is raised from the catalog, not from
    // readiness. So every commit that binds the new root must already report a null catalog.
    const staleFreeCommit = { root: "/project-b", catalogProjectId: null, settled: false };
    expect(observed.length).toBeGreaterThan(0);
    // Only the LENGTH is borrowed from the actual log: this asserts every committed render equals
    // the stale-free shape, while still producing a per-entry diff when one of them does not.
    expect(observed).toEqual(observed.map(() => staleFreeCommit));

    await act(async () => {
      pendingB.resolve(response(catalog("/project-b")));
    });
    await tick();
    expect(observed.at(-1)).toEqual({
      root: "/project-b",
      catalogProjectId: "/project-b",
      settled: true,
    });
  });

  it("clears catalogSettled when the SAME root is re-bound after an unbound render", async () => {
    const rebound = deferredResponse();
    let catalogRequests = 0;
    fetchMock.mockImplementation((url: string) => {
      if (!isCatalogRequest(url)) return Promise.resolve(response({ ok: true }));
      catalogRequests += 1;
      return catalogRequests === 1
        ? Promise.resolve(response(catalog("/project-a")))
        : rebound.promise;
    });

    const observed: string[] = [];
    const { rerender } = renderHook(
      ({ root }: { readonly root: string }) => useObservedRun(root, observed),
      { initialProps: { root: "/project-a" } },
    );
    await tick();
    expect(observed).toContain("/project-a:true");

    rerender({ root: "" });
    await tick();

    observed.length = 0;
    rerender({ root: "/project-a" });
    // Re-binding a root that ALREADY settled once is a NEW binding: its catalog request is back in
    // flight, so the commit that re-binds it must not report the previous binding's settled state.
    // Keying the marker on the root value alone cannot see this — the root string is unchanged.
    expect(catalogRequests).toBe(2);
    expect(observed.length).toBeGreaterThan(0);
    expect(observed.every((entry) => entry === "/project-a:false")).toBe(true);

    await act(async () => {
      rebound.resolve(response(catalog("/project-a")));
    });
    await tick();
    expect(observed).toContain("/project-a:true");
  });

  it("resets catalogSettled on a root switch and re-latches it for the new root", async () => {
    const pendingB = deferredResponse();
    fetchMock.mockImplementation((url: string) => {
      if (isCatalogRequest(url, "/project-b")) return pendingB.promise;
      if (isCatalogRequest(url)) return Promise.resolve(response(catalog("/project-a")));
      return Promise.resolve(response({ ok: true }));
    });

    const { result, rerender } = renderHook(
      ({ root }: { readonly root: string }) => useEditorVerificationRun({ root, activeFile: null }),
      { initialProps: { root: "/project-a" } },
    );
    await tick();
    expect(result.current.catalogSettled).toBe(true);

    rerender({ root: "/project-b" });
    expect(result.current.catalogSettled).toBe(false);

    await act(async () => {
      pendingB.resolve(response(catalog("/project-b")));
    });
    await tick();
    expect(result.current.catalog?.projectId).toBe("/project-b");
    expect(result.current.catalogSettled).toBe(true);
  });

  it("keeps catalogSettled latched while a workspace-trust change refetches the catalog", async () => {
    const refetch = deferredResponse();
    let catalogRequests = 0;
    fetchMock.mockImplementation((url: string) => {
      if (!isCatalogRequest(url)) return Promise.resolve(response({ ok: true }));
      catalogRequests += 1;
      return catalogRequests === 1 ? Promise.resolve(response(catalog())) : refetch.promise;
    });

    const { result } = render(null);
    await tick();
    expect(result.current.catalogSettled).toBe(true);

    await act(async () => {
      window.dispatchEvent(
        new CustomEvent(WORKSPACE_TRUST_CHANGED_EVENT, { detail: { projectId: "/ws" } }),
      );
    });
    // The refetch is still in flight for the SAME root: the readiness signal must never fall back
    // from true to false while the bound root is unchanged.
    expect(catalogRequests).toBe(2);
    expect(result.current.catalogSettled).toBe(true);

    await act(async () => {
      refetch.resolve(response(catalog()));
    });
    await tick();
    expect(result.current.catalogSettled).toBe(true);
  });
});

// #4491: the verification stream exists only while a run is active and the server keeps no replay,
// so it never yields its connection: a closed stream would lose the run's terminal event.
describe("useEditorVerificationRun under origin stream capacity", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    Object.defineProperty(navigator, "locks", {
      configurable: true,
      value: createOriginLocksFixture(),
    });
    resetBrowserStreamCapacityForTests();
  });

  afterEach(() => {
    Reflect.deleteProperty(document, "visibilityState");
    Reflect.deleteProperty(navigator, "locks");
    resetBrowserStreamCapacityForTests();
    vi.useRealTimers();
  });

  async function advance(ms: number): Promise<void> {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
  }

  it("keeps its stream and its report while its document is hidden and a visible one waits", async () => {
    const unsubscribe = subscribeEditorProblems("/ws", vi.fn());
    const held: DirectStreamAdmission[] = [];
    try {
      const { result } = render();
      await advance(0);
      act(() => result.current.runWorkspaceVerification("typecheck"));
      await advance(0);
      const first = FakeEventSource.instances[0];
      expect(first).toBeDefined();
      for (let index = 0; index < 3; index += 1) {
        held.push(admitDirectBrowserStream(() => undefined));
      }
      held.push(admitDirectBrowserStream(() => undefined));
      await advance(0);
      Object.defineProperty(document, "visibilityState", {
        configurable: true,
        get: () => "hidden",
      });
      await advance(60_000);
      expect(first?.closed).toBe(false);
      expect(FakeEventSource.instances).toHaveLength(1);
      expect(getEditorProblemsSourceHealth("/ws")).toBe("healthy");
      act(() => {
        first?.emit("run-started", {
          runId: "run-1",
          projectId: "/ws",
          kinds: ["typecheck"],
          startedAtMs: 1,
        });
        first?.emit("run-completed", { runId: "run-1", ...completed("passed") });
      });
      await advance(0);
      expect(result.current.statusBarRun?.label).toContain("passed");
      expect(getEditorProblemsSourceHealth("/ws")).toBe("healthy");
    } finally {
      held.forEach((admission) => admission.release());
      unsubscribe();
    }
  });

  it("shows a waiting status instead of failing to start while no slot is free", async () => {
    const held = Array.from({ length: 4 }, () => admitDirectBrowserStream(() => undefined));
    await advance(0);
    const { result } = render();
    await advance(0);
    act(() => result.current.runWorkspaceVerification("typecheck"));
    await advance(60_000);
    expect(FakeEventSource.instances).toHaveLength(0);
    expect(result.current.statusBarRun?.label).toBe("Verification: waiting for a free connection");
    held[0]?.release();
    await advance(2_000);
    expect(FakeEventSource.instances).toHaveLength(1);
    expect(fetchMock.mock.calls.some(([url]) => url === "/api/editor/verification/runs")).toBe(
      true,
    );
    held.forEach((admission) => admission.release());
  });

  const runPosts = (): number =>
    fetchMock.mock.calls.filter(
      ([url, init]) =>
        url === "/api/editor/verification/runs" &&
        (init as RequestInit | undefined)?.method === "POST",
    ).length;

  it("cancels a start that still waits for a slot without ever posting the run", async () => {
    const held = Array.from({ length: 4 }, () => admitDirectBrowserStream(() => undefined));
    await advance(0);
    const { result } = render();
    await advance(0);
    act(() => result.current.runWorkspaceVerification("typecheck"));
    await advance(12_000);
    expect(result.current.statusBarRun?.label).toBe("Verification: waiting for a free connection");
    act(() => result.current.cancelVerification());
    await advance(0);
    expect(result.current.verificationRunning).toBe(false);
    expect(result.current.statusBarRun?.label).toBe("Verification: cancelled");
    held[0]?.release();
    await advance(5_000);
    expect(FakeEventSource.instances).toHaveLength(0);
    expect(runPosts()).toBe(0);
    expect(result.current.verificationRunning).toBe(false);
    held.forEach((admission) => admission.release());
  });

  const deletes = (): number =>
    fetchMock.mock.calls.filter(
      ([, init]) => (init as RequestInit | undefined)?.method === "DELETE",
    ).length;

  it("settles a start and cancel issued in one tick on a free pool without any request", async () => {
    const { result } = render();
    await advance(0);
    act(() => {
      result.current.runWorkspaceVerification("typecheck");
      result.current.cancelVerification();
    });
    await advance(100);
    expect(result.current.verificationRunning).toBe(false);
    expect(result.current.statusBarRun?.label).toBe("Verification: cancelled");
    await advance(5_000);
    expect(runPosts()).toBe(0);
    expect(deletes()).toBe(0);
  });

  it("settles a doubled start and doubled cancel in one tick without any request", async () => {
    const { result } = render();
    await advance(0);
    act(() => {
      result.current.runWorkspaceVerification("typecheck");
      result.current.runWorkspaceVerification("typecheck");
      result.current.cancelVerification();
      result.current.cancelVerification();
    });
    await advance(100);
    expect(result.current.verificationRunning).toBe(false);
    expect(result.current.statusBarRun?.label).toBe("Verification: cancelled");
    await advance(5_000);
    expect(runPosts()).toBe(0);
    expect(deletes()).toBe(0);
  });

  it("still cancels through the run id when the start POST is already in flight", async () => {
    let finishPost: (value: Response) => void = () => undefined;
    const original = fetchMock.getMockImplementation() as (
      url: string,
      init?: RequestInit,
    ) => Promise<Response>;
    fetchMock.mockImplementation((url: string, init?: RequestInit) => {
      if (url === "/api/editor/verification/runs" && init?.method === "POST") {
        return new Promise<Response>((resolve) => {
          finishPost = resolve;
        });
      }
      return original(url, init);
    });
    const { result } = render();
    await advance(0);
    act(() => result.current.runWorkspaceVerification("typecheck"));
    await advance(0);
    expect(runPosts()).toBe(1);
    act(() => result.current.cancelVerification());
    await advance(0);
    expect(result.current.verificationRunning).toBe(true);
    await act(async () => {
      finishPost(
        response({
          runId: "run-1",
          projectId: "/ws",
          kinds: ["typecheck"],
          state: "running",
          startedAtMs: 1,
        }),
      );
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(
      fetchMock.mock.calls.some(
        ([, init]) => (init as RequestInit | undefined)?.method === "DELETE",
      ),
    ).toBe(true);
  });
});

describe("useEditorVerificationRun waiting status", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    Object.defineProperty(navigator, "locks", {
      configurable: true,
      value: createOriginLocksFixture(),
    });
    resetBrowserStreamCapacityForTests();
  });

  afterEach(() => {
    Reflect.deleteProperty(navigator, "locks");
    resetBrowserStreamCapacityForTests();
    vi.useRealTimers();
  });

  async function advance(ms: number): Promise<void> {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
  }

  it.each(["before", "after"])(
    "restores progress when a trust warning closes %s admission",
    async (order) => {
      const held = Array.from({ length: 4 }, () => admitDirectBrowserStream(() => undefined));
      await advance(0);
      const { result } = render();
      await advance(0);
      act(() => result.current.runWorkspaceVerification("typecheck"));
      await advance(60_000);
      expect(result.current.statusBarRun?.label).toBe(
        "Verification: waiting for a free connection",
      );
      fetchMock.mockRejectedValueOnce(new Error("offline"));
      await act(async () => {
        await result.current.revokeWorkspaceScriptTrust();
      });
      expect(result.current.statusBarRun).toMatchObject({ tone: "warn", busy: true });
      const dismiss = async (): Promise<void> => {
        act(() => result.current.dismissStatus());
        await advance(0);
      };
      if (order === "before") await dismiss();
      held[0]?.release();
      await advance(2_000);
      if (order === "after") await dismiss();
      expect(result.current.statusBarRun?.label).toBe("Verification: starting…");
      held.forEach((admission) => admission.release());
    },
  );

  it("shows the wait only for the root that started, and puts its status back when admitted", async () => {
    const held = Array.from({ length: 4 }, () => admitDirectBrowserStream(() => undefined));
    await advance(0);
    const started = render();
    const idle = renderHook(() => useEditorVerificationRun({ root: "/other", activeFile: null }));
    await advance(0);
    act(() => started.result.current.runWorkspaceVerification("typecheck"));
    await advance(60_000);
    expect(started.result.current.statusBarRun?.label).toBe(
      "Verification: waiting for a free connection",
    );
    expect(idle.result.current.statusBarRun).toBeNull();
    held[0]?.release();
    await advance(2_000);
    expect(started.result.current.statusBarRun?.label).toBe("Verification: starting…");
    expect(idle.result.current.statusBarRun).toBeNull();
    held.forEach((admission) => admission.release());
  });

  it("shows the wait for a root whose active run lost its stream and restores its status after", async () => {
    const { result } = render();
    await advance(0);
    act(() => result.current.runWorkspaceVerification("typecheck"));
    await advance(0);
    const first = FakeEventSource.instances[0];
    act(() =>
      first?.emit("run-started", {
        runId: "run-1",
        projectId: "/ws",
        kinds: ["typecheck"],
        startedAtMs: 1,
      }),
    );
    await advance(0);
    const before = result.current.statusBarRun?.label;
    expect(before).toBe("Verification: starting…");
    FakeEventSource.autoOpen = false;
    act(() => first?.emitError());
    const held = Array.from({ length: 4 }, () => admitDirectBrowserStream(() => undefined));
    await advance(30_000);
    expect(result.current.statusBarRun?.label).toBe("Verification: waiting for a free connection");
    held[0]?.release();
    await advance(5_000);
    expect(result.current.statusBarRun?.label).toBe(before);
    held.forEach((admission) => admission.release());
  });

  it("lets a root that starts a run during a wait join it, and restores both afterwards", async () => {
    const held = Array.from({ length: 4 }, () => admitDirectBrowserStream(() => undefined));
    await advance(0);
    const first = render();
    const second = renderHook(() => useEditorVerificationRun({ root: "/other", activeFile: null }));
    await advance(0);
    act(() => first.result.current.runWorkspaceVerification("typecheck"));
    await advance(12_000);
    expect(first.result.current.statusBarRun?.label).toBe(
      "Verification: waiting for a free connection",
    );
    act(() => second.result.current.runWorkspaceVerification("typecheck"));
    await advance(0);
    expect(second.result.current.statusBarRun?.label).toBe(
      "Verification: waiting for a free connection",
    );
    held[0]?.release();
    await advance(2_000);
    expect(first.result.current.statusBarRun?.label).toBe("Verification: starting…");
    expect(second.result.current.statusBarRun?.label).toBe("Verification: starting…");
    held.forEach((admission) => admission.release());
  });
});
