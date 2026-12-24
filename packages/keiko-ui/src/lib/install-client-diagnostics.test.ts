// The application's chosen diagnostic transport. Separate from the sink's own tests on purpose: this
// is the only module in keiko-ui production code permitted to write to a console, so the assertion
// that it does — and that it does nothing else — lives where a reviewer looks for it.

import { afterEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";
import {
  isClientDiagnosticIngestRequest,
  isClientStageIngestRequest,
} from "@oscharko-dev/keiko-contracts/runtime/diagnostics";
import { clientErrorEvidence } from "./client-error-evidence";
import { fetchFilesTree } from "./api";
import { CORRELATION_HEADER } from "./bff-correlation";
import * as sessionReadGate from "./session-read-gate";
import {
  observeFilesDirectoryRead,
  resetFilesNavigationEvidenceForTests,
} from "./files-navigation-evidence";
import { useFilesNavigation } from "@/app/components/desktop/widgets/cards/useFilesNavigation";
import {
  CLIENT_DIAGNOSTIC_POST_LIMITS,
  clientDiagnosticPostFailureCount,
  clientDiagnosticPostThrottledCount,
  fanOutClientDiagnostic,
  flushClientDiagnosticLoss,
  resetClientDiagnosticPostStateForTests,
  writeToBrowserConsole,
} from "./install-client-diagnostics";
import {
  recordClientDiagnosticLoss,
  reportClientDiagnostic,
  retainedClientDiagnosticFailure,
  resetClientDiagnosticWriter,
  setClientDiagnosticWriter,
  takeClientDiagnosticLoss,
} from "./client-diagnostics";

function jsonResponse(status = 204): Response {
  return new Response(null, { status });
}

function lastPostedBody(fetchMock: ReturnType<typeof vi.fn>): Record<string, unknown> {
  const calls = fetchMock.mock.calls;
  const lastCall = calls[calls.length - 1] as [string, RequestInit];
  return JSON.parse(lastCall[1].body as string) as Record<string, unknown>;
}

afterEach(() => {
  resetFilesNavigationEvidenceForTests();
  resetClientDiagnosticWriter();
  resetClientDiagnosticPostStateForTests();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it.each([false, true])(
  "persists product navigation and its actual directory request on one causal timeline (failed=%s)",
  async (failed) => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.spyOn(console, "debug").mockImplementation(() => undefined);
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(async (input, init) => {
      if (!String(input).startsWith("/api/files/tree?")) return jsonResponse();
      const correlationId = new Headers(init?.headers).get(CORRELATION_HEADER) ?? "";
      return new Response(
        JSON.stringify(
          failed
            ? { error: { code: "INTERNAL", message: "customer body" } }
            : {
                root: "/private/customer",
                path: "docs",
                entries: [],
                truncated: false,
              },
        ),
        { status: failed ? 500 : 200, headers: { [CORRELATION_HEADER]: correlationId } },
      );
    });
    vi.stubGlobal("fetch", fetchMock);
    setClientDiagnosticWriter(fanOutClientDiagnostic);
    const { result, unmount } = renderHook(() => useFilesNavigation("/private/customer"));
    act(() => result.current.visit("docs"));
    const navigation = result.current.takeRead("docs");
    expect(navigation).toBeDefined();
    await observeFilesDirectoryRead(
      (correlationId) => fetchFilesTree("/private/customer", "docs", correlationId),
      navigation,
    ).catch(() => undefined);
    const stages = fetchMock.mock.calls
      .filter(([input]) => input === "/api/diagnostics/client")
      .map(([, init]) => JSON.parse(String(init?.body)) as unknown)
      .filter(isClientStageIngestRequest);
    expect(stages).toHaveLength(4);
    expect(new Set(stages.map((stage) => stage.correlationId))).toEqual(
      new Set([navigation?.correlationId]),
    );
    const request = fetchMock.mock.calls.find(([input]) =>
      String(input).startsWith("/api/files/tree?"),
    );
    expect(new Headers(request?.[1]?.headers).get(CORRELATION_HEADER)).toBe(
      navigation?.correlationId,
    );
    expect(
      stages.filter((stage) => stage.phase === "settled").map((stage) => stage.navigationOutcome),
    ).toEqual([failed ? "failed" : "applied", failed ? "failed" : "applied"]);
    expect(JSON.stringify(stages)).not.toContain("customer");
    unmount();
  },
);

describe("writeToBrowserConsole", () => {
  it("writes the message verbatim and adds nothing of its own", () => {
    const consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    writeToBrowserConsole("shell-shortcuts: refused persisted keybinding overrides");

    expect(consoleWarn).toHaveBeenCalledTimes(1);
    // Verbatim: the transport must not decorate, prefix, or re-serialise. Redaction happened at the
    // call site and anything added here would be text no reviewer checked.
    expect(consoleWarn).toHaveBeenCalledWith(
      "shell-shortcuts: refused persisted keybinding overrides",
    );
    consoleWarn.mockRestore();
  });

  it("is what importing this module installs, so a boot-time diagnostic reaches the console", () => {
    const consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    // The import side effect already ran; re-install it explicitly so this assertion does not depend
    // on whether another suite in this worker replaced the writer first.
    setClientDiagnosticWriter(writeToBrowserConsole);

    reportClientDiagnostic("boot: gateway probe failed (TypeError)");

    expect(consoleWarn).toHaveBeenCalledWith("boot: gateway probe failed (TypeError)");
    consoleWarn.mockRestore();
  });
});

// The second transport (Wave 5 of epic #3233, g6): a best-effort POST to
// `POST /api/diagnostics/client`, fanned out alongside the console so neither call site regresses
// when the other is added.
describe("fanOutClientDiagnostic", () => {
  it("forwards body-free Coding submission facts through the existing composer transport (#3877)", () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse());
    vi.stubGlobal("fetch", fetchMock);
    const composerSubmission = {
      kind: "start" as const,
      outcome: "attempted" as const,
      normalization: "trim" as const,
      displayedDigest: "a".repeat(64),
      submittedDigest: "b".repeat(64),
      draftMatchesInput: false,
      inputCharacterCount: 42,
      submittedCharacterCount: 40,
    };
    fanOutClientDiagnostic("[keiko] coding task submission attempted", {
      composerActivity: "coding-task-submission",
      composerSubmission,
    });
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(lastPostedBody(fetchMock)).toMatchObject({
      composerActivity: "coding-task-submission",
      composerSubmission,
    });
  });
  it("keeps healthy Composer, workspace and voice lifecycle evidence out of console warnings", () => {
    const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const debug = vi.spyOn(console, "debug").mockImplementation(() => undefined);
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse());
    vi.stubGlobal("fetch", fetchMock);
    fanOutClientDiagnostic("Composer initialized", { composerActivity: "initialized" });
    fanOutClientDiagnostic("Workspace ready", { composerActivity: "workspace-scroll-ready" });
    fanOutClientDiagnostic("Chat loading", {
      stageReport: { stage: "chat bind", phase: "started", ordinal: 1 },
    });
    fanOutClientDiagnostic("Markdown list layout", {
      kind: "markdown-layout",
      markdownLayout: { listStart: 2, listIndex: 0, depth: 0 },
    });
    fanOutClientDiagnostic("Voice started", {
      kind: "voice-dialogue",
      voiceDialogueStage: "started",
    });
    expect(warning).not.toHaveBeenCalled();
    expect(debug).toHaveBeenCalledTimes(5);
    expect(fetchMock).toHaveBeenCalledTimes(5);
    expect(lastPostedBody(fetchMock)).toMatchObject({ voiceDialogueStage: "started" });
  });

  it("retains warning delivery and failure capacity during routine voice reports", () => {
    const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.spyOn(console, "debug").mockImplementation(() => undefined);
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse());
    vi.stubGlobal("fetch", fetchMock);
    for (let index = 0; index < 30; index += 1) {
      fanOutClientDiagnostic("Voice turn submitted", {
        kind: "voice-dialogue",
        voiceDialogueStage: "turn-submitted",
      });
    }
    fanOutClientDiagnostic("Voice failed", {
      kind: "voice-dialogue",
      voiceDialogueStage: "delivery-failed",
    });
    expect(warning).toHaveBeenCalledExactlyOnceWith("Voice failed");
    expect(fetchMock).toHaveBeenCalledTimes(31);
    expect(lastPostedBody(fetchMock)).toMatchObject({ voiceDialogueStage: "delivery-failed" });
    expect(clientDiagnosticPostThrottledCount()).toBe(0);
  });

  it("writes to the console and posts the same message to the server", async () => {
    const consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse());
    vi.stubGlobal("fetch", fetchMock);

    fanOutClientDiagnostic("workspace-state: pull failed (network error)");

    expect(consoleWarn).toHaveBeenCalledWith("workspace-state: pull failed (network error)");
    expect(fetchMock).toHaveBeenCalledOnce();
    const [path, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(path).toBe("/api/diagnostics/client");
    expect(init.method).toBe("POST");
    expect(init.keepalive).toBe(true);
    const body = lastPostedBody(fetchMock);
    expect(body["message"]).toBe("workspace-state: pull failed (network error)");
    expect(typeof body["clientTs"]).toBe("string");
    // A plain diagnostic never invented by this module carries no readyState/kind: only the four
    // SSE call sites' exact convention (below) does.
    expect(body).not.toHaveProperty("readyState");
    expect(body).not.toHaveProperty("kind");
    consoleWarn.mockRestore();
  });

  it("recovers readyState and kind from the shared SSE onerror message convention", () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse());
    vi.stubGlobal("fetch", fetchMock);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);

    fanOutClientDiagnostic(
      "[keiko] shared-event-source sse stream error (kind=sse-error, readyState=0, reason=connecting)",
    );

    const body = lastPostedBody(fetchMock);
    expect(body["readyState"]).toBe(0);
    expect(body["kind"]).toBe("sse-error");
  });

  // Pins the exact convention each of the four SSE-consuming modules independently formats
  // (sharedEventSource.ts, useSSE.ts, coding-workbench-event-retention.ts,
  // useRelationshipActivityStream.ts) — the two ends are not import-linked (see this module's own
  // header), so this is what catches the format drifting apart.
  it.each([
    [
      "[keiko] shared-event-source sse stream error (kind=sse-error, readyState=2, reason=closed)",
      2,
    ],
    ["[keiko] run-events sse stream error (kind=sse-error, readyState=0, reason=connecting)", 0],
    [
      "[keiko] coding-workbench-runtime sse stream error (kind=sse-error, readyState=1, reason=unknown)",
      1,
    ],
    [
      "[keiko] relationship-activity sse stream error (kind=sse-error, readyState=2, reason=closed)",
      2,
    ],
  ])("parses %s", (message, expectedReadyState) => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse());
    vi.stubGlobal("fetch", fetchMock);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);

    fanOutClientDiagnostic(message);

    const body = lastPostedBody(fetchMock);
    expect(body["readyState"]).toBe(expectedReadyState);
    expect(body["kind"]).toBe("sse-error");
  });

  it("counts a rejected POST, surfaces a bounded console notice, and does not throw back into the call site", async () => {
    const consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("network error")));

    expect(() => fanOutClientDiagnostic("boot: gateway probe failed")).not.toThrow();

    await vi.waitFor(() => {
      expect(clientDiagnosticPostFailureCount()).toBe(1);
    });
    // Once for the diagnostic itself (console-first fan-out), once for the delivery-failure
    // notice — a developer watching devtools must be able to tell the server never received it.
    expect(consoleWarn).toHaveBeenCalledTimes(2);
    expect(consoleWarn).toHaveBeenCalledWith("boot: gateway probe failed");
    const lastCall = consoleWarn.mock.calls[consoleWarn.mock.calls.length - 1] as [string];
    expect(lastCall[0]).toMatch(/diagnostic delivery to the server failed/i);
    // Bounded and redacted: the notice never repeats the original message content or any error
    // detail, so it cannot itself become a place that leaks something the sink already redacted.
    expect(lastCall[0]).not.toContain("network error");
    expect(lastCall[0]).not.toContain("boot: gateway probe failed");
  });

  it("drops the 21st POST within a rolling minute and counts it, without dropping the console write", () => {
    const consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse());
    vi.stubGlobal("fetch", fetchMock);

    for (let index = 0; index < 21; index += 1) {
      fanOutClientDiagnostic(`tick ${String(index)}`);
    }

    expect(fetchMock).toHaveBeenCalledTimes(20);
    // 21 diagnostics reach the console, plus ONE throttle notice for the dropped POST — a throttled
    // drop must not be silent (#3376 review).
    expect(consoleWarn).toHaveBeenCalledTimes(22);
    expect(consoleWarn).toHaveBeenLastCalledWith(
      expect.stringContaining("diagnostic delivery to the server is throttled"),
    );
    expect(clientDiagnosticPostThrottledCount()).toBe(1);
  });

  it("writes the throttle notice once per throttled window, not once per process", () => {
    const consoleWarn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jsonResponse()));
    const now = vi.spyOn(Date, "now");
    const throttleNotices = (): number =>
      consoleWarn.mock.calls.filter(([message]) =>
        String(message).includes("diagnostic delivery to the server is throttled"),
      ).length;

    now.mockReturnValue(1_700_000_000_000);
    for (let index = 0; index < 22; index += 1) {
      fanOutClientDiagnostic(`first window ${String(index)}`);
    }
    // Two drops in the first window share ONE notice.
    expect(clientDiagnosticPostThrottledCount()).toBe(2);
    expect(throttleNotices()).toBe(1);

    // The limiter resets after a minute; a burst in the next window must leave its own trace
    // (#3376 review) — a process-lifetime "first drop" check would stay silent here.
    now.mockReturnValue(1_700_000_000_000 + 60_000);
    for (let index = 0; index < 21; index += 1) {
      fanOutClientDiagnostic(`second window ${String(index)}`);
    }
    expect(clientDiagnosticPostThrottledCount()).toBe(3);
    expect(throttleNotices()).toBe(2);
  });
});

// #3532: every report the page could not deliver is counted, and the counts ride the next report
// that does reach the server, so the Activity Log records how much of a storm never arrived.
describe("fanOutClientDiagnostic delivery-loss accounting", () => {
  it.each([
    [404, "NOT_FOUND"],
    [401, "UNAUTHORIZED"],
    [403, "DENIED"],
    [403, "FORBIDDEN"],
  ] as const)(
    "does not recursively report or repair a refused diagnostic POST: %s %s",
    async (status, code) => {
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
      vi.spyOn(console, "warn").mockImplementation(() => undefined);
      setClientDiagnosticWriter(fanOutClientDiagnostic);
      reportClientDiagnostic("A bounded failure.", { correlationId: "ui_diagnostic-refusal-0001" });
      await vi.waitFor(() => expect(clientDiagnosticPostFailureCount()).toBeGreaterThan(0));
      expect(fetchMock).toHaveBeenCalledOnce();
      expect(fetchMock).toHaveBeenCalledWith("/api/diagnostics/client", expect.any(Object));
      expect(clientDiagnosticPostFailureCount()).toBe(1);
      expect(takeClientDiagnosticLoss()).toEqual({ postsFailed: 1 });
    },
  );

  it("carries the counted loss on the next delivered report and clears it", () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse());
    vi.stubGlobal("fetch", fetchMock);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    recordClientDiagnosticLoss("rejectionsSuppressed", 3);

    fanOutClientDiagnostic("[keiko] app shell crashed: TypeError");
    fanOutClientDiagnostic("[keiko] app shell crashed: RangeError");

    const bodies = fetchMock.mock.calls.map(
      ([, init]) => JSON.parse((init as RequestInit).body as string) as Record<string, unknown>,
    );
    expect(bodies[0]?.["loss"]).toEqual({ rejectionsSuppressed: 3 });
    expect(bodies[1]).not.toHaveProperty("loss");
  });

  it("counts a throttled POST and reports it on the first admitted one", () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse());
    vi.stubGlobal("fetch", fetchMock);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const now = vi.spyOn(Date, "now").mockReturnValue(1_700_000_000_000);

    for (let index = 0; index < 22; index += 1) fanOutClientDiagnostic(`tick ${String(index)}`);
    now.mockReturnValue(1_700_000_000_000 + 60_000);
    fanOutClientDiagnostic("after the window");

    expect(fetchMock).toHaveBeenCalledTimes(21);
    expect(lastPostedBody(fetchMock)["loss"]).toEqual({ postsThrottled: 2 });
  });

  it.each(["network", "server-error", "server-rate-limit", "unclassified-rate-limit"])(
    "restores loss after a %s refusal and delivers it later",
    async (failure) => {
      const fetchMock =
        failure === "network"
          ? vi.fn().mockRejectedValueOnce(new TypeError("network error"))
          : vi
              .fn()
              .mockResolvedValueOnce(
                failure === "server-rate-limit"
                  ? new Response(
                      JSON.stringify({ error: { code: "RATE_LIMITED", message: "rate limited" } }),
                      { status: 429 },
                    )
                  : jsonResponse(failure === "unclassified-rate-limit" ? 429 : 503),
              );
      fetchMock.mockResolvedValue(jsonResponse());
      vi.stubGlobal("fetch", fetchMock);
      vi.spyOn(console, "warn").mockImplementation(() => undefined);
      recordClientDiagnosticLoss("bufferEvicted", 2);

      fanOutClientDiagnostic("boot: gateway probe failed");

      await vi.waitFor(() => {
        expect(clientDiagnosticPostFailureCount()).toBe(1);
      });
      fanOutClientDiagnostic("next admitted report");
      // The server already counts a 429 as client-rate-suppressed. Preserve carried loss
      // without reporting the same dropped event a second time as client-post-failed.
      expect(lastPostedBody(fetchMock)["loss"]).toEqual(
        failure === "server-rate-limit"
          ? { bufferEvicted: 2 }
          : { bufferEvicted: 2, postsFailed: 1 },
      );
      expect(takeClientDiagnosticLoss()).toBeUndefined();
    },
  );

  it("preserves a voice turn parent and rejects an unsafe parent identity", () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse());
    vi.stubGlobal("fetch", fetchMock);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    fanOutClientDiagnostic("voice lifecycle", {
      kind: "voice-dialogue",
      voiceDialogueStage: "turn-submitted",
      correlationId: "turn-0001",
      parentCorrelationId: "session-0001",
    });
    expect(lastPostedBody(fetchMock)).toMatchObject({
      correlationId: "turn-0001",
      parentCorrelationId: "session-0001",
    });
    fanOutClientDiagnostic("voice lifecycle", { parentCorrelationId: "private unsafe parent" });
    expect(lastPostedBody(fetchMock)).not.toHaveProperty("parentCorrelationId");
  });

  it.each([
    ["", false],
    ["a".repeat(7), false],
    ["a".repeat(8), true],
    ["a".repeat(128), true],
    ["a".repeat(129), false],
  ])("bounds parent correlation %s", (parentCorrelationId, accepted) => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse());
    vi.stubGlobal("fetch", fetchMock);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    fanOutClientDiagnostic("voice lifecycle", { parentCorrelationId });
    const posted = lastPostedBody(fetchMock);
    if (accepted) expect(posted).toHaveProperty("parentCorrelationId", parentCorrelationId);
    else expect(posted).not.toHaveProperty("parentCorrelationId");
  });

  it("puts the caller's closed kind on the wire", () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse());
    vi.stubGlobal("fetch", fetchMock);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);

    fanOutClientDiagnostic("[keiko] uncaught window error: TypeError", { kind: "window-error" });

    expect(lastPostedBody(fetchMock)["kind"]).toBe("window-error");
  });

  // #3557 review: a failure the caller classified keeps its closed class on the wire.
  it("puts the caller's classified error kind on the wire", () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse());
    vi.stubGlobal("fetch", fetchMock);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);

    fanOutClientDiagnostic("[keiko] local app session ensure failed: TypeError", {
      correlationId: "ui_session-ensure-0001",
      errorKind: "unavailable",
    });

    expect(lastPostedBody(fetchMock)).toMatchObject({
      correlationId: "ui_session-ensure-0001",
      errorKind: "unavailable",
    });
  });

  it("flushes the remaining loss in one final report when the page is hidden", () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse());
    vi.stubGlobal("fetch", fetchMock);
    recordClientDiagnosticLoss("errorsSuppressed", 7);

    // The module installs this listener on import; the page hiding is what triggers it.
    window.dispatchEvent(new Event("pagehide"));

    expect(fetchMock).toHaveBeenCalledOnce();
    const body = lastPostedBody(fetchMock);
    expect(body["loss"]).toEqual({ errorsSuppressed: 7 });
    expect(body["kind"]).toBe("delivery-loss");
    expect(body["message"]).toBe("[keiko] client diagnostic delivery loss summary");
    expect(takeClientDiagnosticLoss()).toBeUndefined();
  });

  it("sends nothing on page hide when nothing was lost", () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse());
    vi.stubGlobal("fetch", fetchMock);

    flushClientDiagnosticLoss();

    expect(fetchMock).not.toHaveBeenCalled();
  });
});

// The fatal-flaw fix (Wave 5 follow-up, epic #3233): `correlationId` is what lets an agent join a
// browser diagnostic to the specific failed server request it describes. These cases pin
// `clientDiagnosticPostBody`'s shape validation (exercised only through the public
// `fanOutClientDiagnostic` entry point, matching every other case in this file).
describe("fanOutClientDiagnostic correlationId handling", () => {
  it("preserves the closed voice stage and originating chat correlation on the wire", () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse());
    vi.stubGlobal("fetch", fetchMock);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);

    fanOutClientDiagnostic("[keiko] batch voice dialogue (stage=delivery-failed)", {
      correlationId: "voice-chat-request-0001",
      kind: "voice-dialogue",
      voiceDialogueStage: "delivery-failed",
    });

    expect(lastPostedBody(fetchMock)).toMatchObject({
      correlationId: "voice-chat-request-0001",
      kind: "voice-dialogue",
      voiceDialogueStage: "delivery-failed",
    });
  });

  it("puts a shape-valid correlationId on the wire body when the caller supplies one", () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse());
    vi.stubGlobal("fetch", fetchMock);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);

    fanOutClientDiagnostic("[keiko] app shell crashed: TypeError", {
      correlationId: "original-request-id-01",
    });

    const body = lastPostedBody(fetchMock);
    expect(body["correlationId"]).toBe("original-request-id-01");
  });

  it("keeps a bounded git-change response identity structured on the diagnostic wire", () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse());
    vi.stubGlobal("fetch", fetchMock);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const gitChangeDescription = {
      action: "apply" as const,
      disposition: "discarded" as const,
      relationshipId: "rel-1",
      snapshotDigest: "a".repeat(64),
      proposalId: "prop-1",
      outcome: "observed" as const,
    };

    fanOutClientDiagnostic("[keiko] git-change description response", {
      correlationId: "original-apply-request-id",
      gitChangeDescription,
    });

    expect(lastPostedBody(fetchMock)).toMatchObject({
      correlationId: "original-apply-request-id",
      gitChangeDescription,
    });
  });

  it.each(["workspace-a", `local:${"a".repeat(64)}`])(
    "keeps workspace trust identity %s accepted on the diagnostic wire",
    (workspaceId) => {
      const fetchMock = vi.fn().mockResolvedValue(jsonResponse());
      vi.stubGlobal("fetch", fetchMock);
      vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const workspaceTrustBinding = {
        repositoryId: "repository-a",
        workspaceId,
      };

      fanOutClientDiagnostic("[keiko] coding workbench repository trust bound", {
        correlationId: "originating-run-correlation",
        workspaceTrustBinding,
      });

      expect(lastPostedBody(fetchMock)).toMatchObject({
        correlationId: "originating-run-correlation",
        workspaceTrustBinding,
      });
      expect(isClientDiagnosticIngestRequest(lastPostedBody(fetchMock))).toBe(true);
    },
  );

  it("omits correlationId from the wire body when the caller supplies none", () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse());
    vi.stubGlobal("fetch", fetchMock);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);

    fanOutClientDiagnostic("[keiko] app shell crashed: TypeError");

    expect(lastPostedBody(fetchMock)).not.toHaveProperty("correlationId");
  });

  // Out-of-shape ids are dropped silently — never thrown, and never sent — rather than trusted
  // as-is: this file is upstream of the server's OWN independent re-validation
  // (client-diagnostics-routes.ts), so a malformed id here would just be redundant, not unsafe: this
  // is defense in depth on the sending side, catching the mistake as close to its source as
  // possible.
  it.each([
    ["too short (7 chars, one under the 8-char floor)", "a".repeat(7)],
    ["too long (129 chars, one over the 128-char ceiling)", "a".repeat(129)],
    ["contains a raw CRLF", "abcdef\r\nghij"],
    ["contains a space", "not a valid id"],
    ["contains a disallowed symbol", "req-id-!!!"],
    ["is empty", ""],
  ])("drops an out-of-shape correlationId: %s", (_label, correlationId) => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse());
    vi.stubGlobal("fetch", fetchMock);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);

    fanOutClientDiagnostic("[keiko] app shell crashed: TypeError", { correlationId });

    expect(lastPostedBody(fetchMock)).not.toHaveProperty("correlationId");
  });

  it("still carries readyState/kind from the SSE convention alongside a valid correlationId", () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse());
    vi.stubGlobal("fetch", fetchMock);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);

    fanOutClientDiagnostic(
      "[keiko] shared-event-source sse stream error (kind=sse-error, readyState=0, reason=connecting)",
      { correlationId: "sse-req-0000001" },
    );

    const body = lastPostedBody(fetchMock);
    expect(body["correlationId"]).toBe("sse-req-0000001");
    expect(body["readyState"]).toBe(0);
    expect(body["kind"]).toBe("sse-error");
  });
});

// KEIKO-3557: `useWindowStageEvidence` reports routine stage evidence through `meta.stageReport`
// rather than the failure-shaped message/kind wire body above. The console still gets the exact
// same human-readable text (nothing here decorates or replaces it) — only the POST body changes.
describe("fanOutClientDiagnostic stage evidence", () => {
  it.each(["started", "settled"] as const)(
    "preserves a validated parent for a %s source preview",
    (phase) => {
      vi.spyOn(console, "debug").mockImplementation(() => undefined);
      const fetchMock = vi.fn().mockResolvedValue(jsonResponse());
      vi.stubGlobal("fetch", fetchMock);
      const stageReport =
        phase === "started"
          ? { stage: "files source preview" as const, phase, ordinal: 1 }
          : { stage: "files source preview" as const, phase, ordinal: 1, durationMs: 3 };
      fanOutClientDiagnostic("private customer source path", {
        correlationId: "source-preview-123",
        parentCorrelationId: "editor-read-123",
        stageReport,
      });
      expect(lastPostedBody(fetchMock)).toMatchObject({
        kind: "stage",
        correlationId: "source-preview-123",
        parentCorrelationId: "editor-read-123",
        phase,
      });
      expect(isClientStageIngestRequest(lastPostedBody(fetchMock))).toBe(true);
      fanOutClientDiagnostic("private customer source path", {
        correlationId: "source-preview-123",
        parentCorrelationId: "/customer/private?token=secret",
        stageReport,
      });
      expect(lastPostedBody(fetchMock)).not.toHaveProperty("parentCorrelationId");
      expect(JSON.stringify(lastPostedBody(fetchMock))).not.toMatch(/customer|token|secret/u);
    },
  );

  it("posts the closed stage wire shape for a started report, never the message body", () => {
    const consoleDebug = vi.spyOn(console, "debug").mockImplementation(() => undefined);
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse());
    vi.stubGlobal("fetch", fetchMock);

    fanOutClientDiagnostic("desktop chat bind #1: started", {
      stageReport: { stage: "chat bind", phase: "started", ordinal: 1 },
    });

    // The console still gets the plain, human-readable text — the transport is the only thing that
    // changes what reaches the server.
    expect(consoleDebug).toHaveBeenCalledWith("desktop chat bind #1: started");
    const body = lastPostedBody(fetchMock);
    expect(body).toEqual({ kind: "stage", stage: "chat bind", phase: "started", ordinal: 1 });
  });

  it.each(["started", "settled"] as const)(
    "posts browser approval %s evidence without key or message contents",
    (phase) => {
      vi.spyOn(console, "debug").mockImplementation(() => undefined);
      const fetchMock = vi.fn().mockResolvedValue(jsonResponse());
      vi.stubGlobal("fetch", fetchMock);
      const common = { stage: "browser approval", ordinal: 1 } as const;
      const stageReport =
        phase === "started"
          ? { ...common, phase, browserApproval: { operation: "key-store" as const } }
          : {
              ...common,
              phase,
              durationMs: 2,
              browserApproval: { operation: "key-store" as const, outcome: "stored" as const },
            };
      fanOutClientDiagnostic("PRIVATE_BROWSER_KEY_CANARY", {
        correlationId: "browser-store-123",
        parentCorrelationId: "browser-approval-123",
        stageReport,
      });
      const body = lastPostedBody(fetchMock);
      expect(isClientStageIngestRequest(body)).toBe(true);
      expect(body).toMatchObject({
        stage: "browser approval",
        phase,
        parentCorrelationId: "browser-approval-123",
        browserApproval: { operation: "key-store" },
      });
      expect(JSON.stringify(body).includes("PRIVATE_BROWSER_KEY_CANARY")).toBe(false);
    },
  );

  it.each(["started", "settled"] as const)(
    "posts a %s Workbench pane resize as closed values only (#4869)",
    (phase) => {
      vi.spyOn(console, "debug").mockImplementation(() => undefined);
      const fetchMock = vi.fn().mockResolvedValue(jsonResponse());
      vi.stubGlobal("fetch", fetchMock);
      const common = { stage: "workbench pane resize", ordinal: 1 } as const;
      const paneResize = { pane: "workbench-changed-files", input: "keyboard" } as const;
      const stageReport =
        phase === "started"
          ? { ...common, phase, paneResize }
          : {
              ...common,
              phase,
              durationMs: 640,
              paneResize: { ...paneResize, widthBucket: "60-69" as const },
            };
      fanOutClientDiagnostic("PRIVATE_CHANGED_FILE_CANARY.ts", {
        correlationId: "ui_pane-resize-0001",
        stageReport,
      });
      const body = lastPostedBody(fetchMock);
      expect(isClientStageIngestRequest(body)).toBe(true);
      expect(body).toMatchObject({
        stage: "workbench pane resize",
        phase,
        correlationId: "ui_pane-resize-0001",
        paneResize: stageReport.paneResize,
      });
      expect(body).not.toHaveProperty("browserApproval");
      expect(JSON.stringify(body).includes("PRIVATE_CHANGED_FILE_CANARY")).toBe(false);
    },
  );

  it("posts the closed stage wire shape for a settled report, with durationMs and no other field", () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse());
    vi.stubGlobal("fetch", fetchMock);

    fanOutClientDiagnostic("desktop chat bind #1: settled after 5ms", {
      stageReport: { stage: "chat bind", phase: "settled", ordinal: 1, durationMs: 5 },
    });

    const body = lastPostedBody(fetchMock);
    expect(body).toEqual({
      kind: "stage",
      stage: "chat bind",
      phase: "settled",
      ordinal: 1,
      durationMs: 5,
    });
  });

  it("preserves the closed navigation outcome without the user message", () => {
    vi.spyOn(console, "debug").mockImplementation(() => undefined);
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse());
    vi.stubGlobal("fetch", fetchMock);
    fanOutClientDiagnostic("customer repository details must not be transported", {
      correlationId: "navigation-123",
      stageReport: {
        stage: "editor project selection",
        phase: "settled",
        ordinal: 1,
        durationMs: 5,
        navigationOutcome: "deferred",
      },
    });
    const body = lastPostedBody(fetchMock);
    expect(body).toEqual({
      kind: "stage",
      stage: "editor project selection",
      phase: "settled",
      ordinal: 1,
      durationMs: 5,
      navigationOutcome: "deferred",
      correlationId: "navigation-123",
    });
    expect(isClientStageIngestRequest(body)).toBe(true);
  });

  it("preserves the closed caught-render marker through the message transport", () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse());
    vi.stubGlobal("fetch", fetchMock);
    fanOutClientDiagnostic("Workspace window render failed", {
      kind: "boundary",
      renderFailure: "window-body",
    });
    const body = lastPostedBody(fetchMock);
    expect(body).toMatchObject({ kind: "boundary", renderFailure: "window-body" });
    expect(isClientDiagnosticIngestRequest(body)).toBe(true);
  });

  it("preserves closed source-preview counts through the existing stage transport", () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse());
    vi.stubGlobal("fetch", fetchMock);
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    fanOutClientDiagnostic("private document body", {
      stageReport: {
        stage: "files source preview",
        phase: "settled",
        ordinal: 1,
        durationMs: 3,
        navigationOutcome: "applied",
        preview: { previewKind: "text", sourceTextBytesRead: 2048, canEdit: false },
      },
    });
    const body = lastPostedBody(fetchMock);
    expect(body.preview).toEqual({
      previewKind: "text",
      sourceTextBytesRead: 2048,
      canEdit: false,
    });
    expect(isClientStageIngestRequest(body)).toBe(true);
    expect(JSON.stringify(body)).not.toContain("private");
  });
  it("preserves correlated body-free bulk-deletion counts through the stage transport", () => {
    const debug = vi.spyOn(console, "debug").mockImplementation(() => undefined);
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse());
    vi.stubGlobal("fetch", fetchMock);
    fanOutClientDiagnostic("chat history deletion: settled", {
      correlationId: "ui_history-delete-0001",
      stageReport: {
        stage: "chat history deletion",
        phase: "settled",
        ordinal: 1,
        durationMs: 12,
        deletion: { requestedCount: 3, deletedCount: 2, failedCount: 1 },
      },
    });
    const body = lastPostedBody(fetchMock);
    expect(isClientStageIngestRequest(body)).toBe(true);
    expect(body).toMatchObject({
      correlationId: "ui_history-delete-0001",
      deletion: { requestedCount: 3, deletedCount: 2, failedCount: 1 },
    });
    expect(body).not.toHaveProperty("message");
    expect(debug).toHaveBeenCalledOnce();
  });

  it("never drains the page's pending delivery loss for a stage report, leaving it for the next report", () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse());
    vi.stubGlobal("fetch", fetchMock);
    recordClientDiagnosticLoss("rejectionsSuppressed", 3);

    fanOutClientDiagnostic("desktop chat bind #1: started", {
      stageReport: { stage: "chat bind", phase: "started", ordinal: 1 },
    });

    expect(lastPostedBody(fetchMock)).not.toHaveProperty("loss");
    // Still pending: a stage report never took it, so the next delivered report still carries it.
    expect(takeClientDiagnosticLoss()).toEqual({ rejectionsSuppressed: 3 });
  });
});

// #3557 review: a restored window's binding outcome posts its closed report with the correlation id
// of the request that decided it, never the message body, and never drains the loss ledger.
describe("fanOutClientDiagnostic binding evidence", () => {
  it("preserves a correlated issue-provenance refusal through transport", () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse());
    vi.stubGlobal("fetch", fetchMock);
    const meta = {
      correlationId: "ui_issue-preview-0001",
      errorKind: "validation-failed" as const,
      codingIssueOutcome: "multiple-issues" as const,
    };
    fanOutClientDiagnostic("[keiko] coding workbench prompt issue refused", meta);
    expect(lastPostedBody(fetchMock)).toMatchObject(meta);
  });

  it("preserves the history load correlation and closed scope evidence through transport", () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse());
    vi.stubGlobal("fetch", fetchMock);
    const codingHistoryScope = {
      reason: "activation-cancelled" as const,
      taskId: "chat-one",
      requestedScopeId: "scope-one",
      currentScopeId: "scope-two",
    };
    fanOutClientDiagnostic("[keiko] coding task history scope outcome", {
      correlationId: "ui_history-load-0001",
      codingHistoryScope,
    });
    expect(lastPostedBody(fetchMock)).toMatchObject({
      correlationId: "ui_history-load-0001",
      codingHistoryScope,
    });
  });

  it("posts the closed binding wire shape with the deciding request's correlation id", () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse());
    vi.stubGlobal("fetch", fetchMock);
    recordClientDiagnosticLoss("rejectionsSuppressed", 2);

    fanOutClientDiagnostic("[keiko] chat window restore target not found (reference=redacted)", {
      correlationId: "ui_chat-list-load-0003",
      bindingReport: {
        surface: "chat-window",
        outcome: "target-missing",
        referenceShape: "redacted",
        heuristicFlagged: false,
        windowRef: "chat-mfr3k2x1-2",
        decidingLoadCount: 17,
        relatedCorrelationIds: ["ui_chat-list-load-0004", "not a safe id"],
      },
    });

    // Only safe related ids travel; the malformed one is dropped, never the whole report.
    expect(lastPostedBody(fetchMock)).toEqual({
      kind: "binding",
      surface: "chat-window",
      outcome: "target-missing",
      referenceShape: "redacted",
      heuristicFlagged: false,
      windowRef: "chat-mfr3k2x1-2",
      correlationId: "ui_chat-list-load-0003",
      relatedCorrelationIds: ["ui_chat-list-load-0004"],
      decidingLoadCount: 17,
    });
    expect(takeClientDiagnosticLoss()).toEqual({ rejectionsSuppressed: 2 });
  });

  // #3557 review: an offer carries its count, zero included, and a binding found again after
  // redaction the fingerprint of the chat it bound to, so two choices from one list stay apart.
  it("posts an offer's count, zero included, and a restored binding's target fingerprint", () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse());
    vi.stubGlobal("fetch", fetchMock);
    const binding = {
      surface: "chat-window",
      windowRef: "chat-mfr3k2x1-3",
      decidingLoadCount: 1,
    } as const;

    fanOutClientDiagnostic("[keiko] chat window offered conversations to choose from", {
      correlationId: "ui_chat-list-load-0005",
      bindingReport: {
        ...binding,
        outcome: "candidates-offered",
        referenceShape: "redacted",
        heuristicFlagged: false,
        candidateCount: 0,
        disambiguatedCount: 0,
      },
    });
    expect(lastPostedBody(fetchMock)).toEqual({
      kind: "binding",
      ...binding,
      outcome: "candidates-offered",
      referenceShape: "redacted",
      heuristicFlagged: false,
      correlationId: "ui_chat-list-load-0005",
      candidateCount: 0,
      disambiguatedCount: 0,
    });

    fanOutClientDiagnostic("[keiko] chat window binding resolved (reference=user-selected)", {
      correlationId: "ui_chat-list-load-0005",
      bindingReport: {
        ...binding,
        outcome: "resolved",
        referenceShape: "user-selected",
        heuristicFlagged: true,
        targetFingerprint: "a1".repeat(32),
      },
    });
    expect(lastPostedBody(fetchMock)).toEqual({
      kind: "binding",
      ...binding,
      outcome: "resolved",
      referenceShape: "user-selected",
      heuristicFlagged: true,
      correlationId: "ui_chat-list-load-0005",
      targetFingerprint: "a1".repeat(32),
    });
  });
});

// #3557 review: a stage's two phases share one id, and a session repair joins the denied request.
describe("fanOutClientDiagnostic correlated closed reports", () => {
  it("posts a stage report under the stage's own correlation id", () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse());
    vi.stubGlobal("fetch", fetchMock);

    fanOutClientDiagnostic("desktop chat bind #2: started", {
      correlationId: "ui_stage-0002",
      stageReport: { stage: "chat bind", phase: "started", ordinal: 2 },
    });

    expect(lastPostedBody(fetchMock)).toEqual({
      kind: "stage",
      stage: "chat bind",
      phase: "started",
      ordinal: 2,
      correlationId: "ui_stage-0002",
    });
  });

  it("posts a session repair report on the denied request's timeline without draining loss", () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse());
    vi.stubGlobal("fetch", fetchMock);
    recordClientDiagnosticLoss("rejectionsSuppressed", 1);

    fanOutClientDiagnostic("[keiko] stale session repair: replayed", {
      correlationId: "ui_denied-read-0001",
      sessionRepairReport: {
        outcome: "replay-failed",
        repairCorrelationId: "ui_session-repair-0001",
        errorKind: "unavailable",
      },
    });

    expect(lastPostedBody(fetchMock)).toEqual({
      kind: "session-repair",
      outcome: "replay-failed",
      correlationId: "ui_denied-read-0001",
      repairCorrelationId: "ui_session-repair-0001",
      errorKind: "unavailable",
      documentRef: expect.stringMatching(/^[A-Za-z0-9._-]{8,128}$/u) as unknown,
    });
    expect(takeClientDiagnosticLoss()).toEqual({ rejectionsSuppressed: 1 });
  });

  it("posts how many reads a lost session withheld", () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse());
    vi.stubGlobal("fetch", fetchMock);
    fanOutClientDiagnostic("[keiko] lost session recovery: reads-resumed", {
      correlationId: "ui_denied-read-0002",
      sessionRepairReport: {
        outcome: "reads-resumed",
        repairCorrelationId: "ui_session-repair-0002",
        withheldReads: 41,
      },
    });
    expect(lastPostedBody(fetchMock)).toMatchObject({
      outcome: "reads-resumed",
      withheldReads: 41,
    });
  });

  it("counts a report instead of sending it while the server refuses this window", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse());
    vi.stubGlobal("fetch", fetchMock);
    const refused = vi.spyOn(sessionReadGate, "appSessionRefused").mockReturnValue(true);
    fanOutClientDiagnostic("[keiko] app shell crashed: TypeError");
    await Promise.resolve();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(clientDiagnosticPostFailureCount()).toBe(1);
    refused.mockReturnValue(false);
    fanOutClientDiagnostic("[keiko] app shell crashed: RangeError");
    expect(lastPostedBody(fetchMock)["loss"]).toEqual({ postsFailed: 1 });
  });

  // #4068: tabs of one origin share the session cookie; each page load's reports carry its own
  // reference, the same on a failure report and on a repair report.
  it("stamps every report of this page load with one document reference", () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse());
    vi.stubGlobal("fetch", fetchMock);

    fanOutClientDiagnostic("[keiko] shared-event-source sse stream error", {
      correlationId: "ui_stream-streak-0009",
      kind: "sse-error",
    });
    const failure = lastPostedBody(fetchMock);
    fanOutClientDiagnostic("[keiko] shared-event-source stream session repair", {
      correlationId: "ui_stream-streak-0009",
      sessionRepairReport: {
        outcome: "repair-acknowledged",
        repairCorrelationId: "ui_session-repair-0009",
        stream: "shared-event-source",
      },
    });
    const repair = lastPostedBody(fetchMock);

    expect(failure.documentRef).toMatch(/^[A-Za-z0-9._-]{8,128}$/u);
    expect(repair.documentRef).toBe(failure.documentRef);
  });

  // #3557 review: a stream repair travels under its failure streak, naming its stream.
  it("posts a stream repair report with its stream under the failure streak's id", () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse());
    vi.stubGlobal("fetch", fetchMock);

    fanOutClientDiagnostic("[keiko] run-events stream session repair: stream-repaired", {
      correlationId: "ui_stream-streak-0001",
      sessionRepairReport: {
        outcome: "stream-repaired",
        repairCorrelationId: "ui_session-repair-0002",
        stream: "run-events",
      },
    });

    expect(lastPostedBody(fetchMock)).toEqual({
      kind: "session-repair",
      outcome: "stream-repaired",
      correlationId: "ui_stream-streak-0001",
      repairCorrelationId: "ui_session-repair-0002",
      stream: "run-events",
      documentRef: expect.stringMatching(/^[A-Za-z0-9._-]{8,128}$/u) as unknown,
    });
  });

  it("falls back to a plain message report when a session repair has no safe denied-request id", () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse());
    vi.stubGlobal("fetch", fetchMock);

    fanOutClientDiagnostic("[keiko] stale session repair: replayed", {
      correlationId: "not a safe id",
      sessionRepairReport: { outcome: "replayed", repairCorrelationId: "ui_repair-0001" },
    });

    expect(lastPostedBody(fetchMock)).toMatchObject({
      message: "[keiko] stale session repair: replayed",
    });
  });

  // #3557 review: the ingest contract requires the repair request's id, so a report whose repair id
  // is not safe is never posted as a repair report the server would refuse.
  it("falls back to a plain message report when a session repair has no safe repair id", () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse());
    vi.stubGlobal("fetch", fetchMock);

    fanOutClientDiagnostic("[keiko] stale session repair: replayed", {
      correlationId: "ui_denied-0001",
      sessionRepairReport: { outcome: "replayed", repairCorrelationId: "not a safe id" },
    });

    expect(lastPostedBody(fetchMock)).toMatchObject({
      message: "[keiko] stale session repair: replayed",
    });
    expect(lastPostedBody(fetchMock)).not.toHaveProperty("kind", "session-repair");
  });

  // PR #3625 review: the attempt line is sent the moment a manual Retry starts, minting its OWN
  // correlation id — before any settlement exists — so a later supersession is still joinable to it.
  it("posts a git retry attempt report under its own client-minted correlation id", () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse());
    vi.stubGlobal("fetch", fetchMock);

    fanOutClientDiagnostic("git-client: manual status-read attempted", {
      gitRetryAttemptReport: { operation: "status-read", correlationId: "ui_git-retry-0001" },
    });

    expect(lastPostedBody(fetchMock)).toEqual({
      kind: "git-retry-attempt",
      operation: "status-read",
      correlationId: "ui_git-retry-0001",
    });
  });

  // Mirrors the session-repair fallback above: an attempt whose own id is not shape-valid can never
  // join a settlement anyway, so it is refused rather than posted as an unjoinable report the server
  // would reject on its own correlation-id check.
  it("falls back to a plain message report when a git retry attempt has no safe correlation id", () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse());
    vi.stubGlobal("fetch", fetchMock);

    fanOutClientDiagnostic("git-client: manual status-read attempted", {
      gitRetryAttemptReport: { operation: "status-read", correlationId: "not a safe id" },
    });

    expect(lastPostedBody(fetchMock)).toMatchObject({
      message: "git-client: manual status-read attempted",
    });
    expect(lastPostedBody(fetchMock)).not.toHaveProperty("kind", "git-retry-attempt");
  });
});

// #3557: a page load posts about a dozen routine stage reports. With one shared budget, a failure
// raised during boot (the one most likely to hold a real stall) was dropped console-only.
describe("fanOutClientDiagnostic budgets", () => {
  it("reserves failure capacity after routine Composer and scroll events", () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse());
    vi.stubGlobal("fetch", fetchMock);
    for (let index = 0; index < 30; index += 1) {
      fanOutClientDiagnostic("Composer ready", { composerActivity: "initialized" });
    }
    fanOutClientDiagnostic("Code unavailable", {
      kind: "other",
      composerCodeStage: "editor-mount",
    });
    expect(fetchMock).toHaveBeenCalledTimes(31);
    expect(lastPostedBody(fetchMock)).toMatchObject({
      kind: "other",
      composerCodeStage: "editor-mount",
    });
    expect(clientDiagnosticPostThrottledCount()).toBe(0);
    expect(isClientDiagnosticIngestRequest(lastPostedBody(fetchMock))).toBe(true);
  });
  it("never lets routine evidence use up the budget of a failure report", () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse());
    vi.stubGlobal("fetch", fetchMock);

    for (let ordinal = 1; ordinal <= 30; ordinal += 1) {
      fanOutClientDiagnostic(`desktop window chunk #${String(ordinal)}: started`, {
        stageReport: { stage: "window chunk", phase: "started", ordinal },
      });
    }
    fanOutClientDiagnostic("boundary caught TypeError", { kind: "boundary" });

    expect(fetchMock).toHaveBeenCalledTimes(31);
    expect(lastPostedBody(fetchMock)).toMatchObject({ message: "boundary caught TypeError" });
    expect(clientDiagnosticPostThrottledCount()).toBe(0);
  });

  it("still bounds routine evidence on its own budget", () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse());
    vi.stubGlobal("fetch", fetchMock);

    const limit = CLIENT_DIAGNOSTIC_POST_LIMITS.routine;
    for (let ordinal = 1; ordinal <= limit + 1; ordinal += 1) {
      fanOutClientDiagnostic(`desktop window chunk #${String(ordinal)}: started`, {
        stageReport: { stage: "window chunk", phase: "started", ordinal },
      });
    }

    expect(fetchMock).toHaveBeenCalledTimes(limit);
    expect(clientDiagnosticPostThrottledCount()).toBe(1);
  });

  // #3557 review: a recovered stream is routine evidence, like a replayed read.
  it("spends a stream repair from the routine budget, never the failure budget", () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse());
    vi.stubGlobal("fetch", fetchMock);

    for (let index = 1; index <= 25; index += 1) {
      fanOutClientDiagnostic("[keiko] run-events stream session repair: stream-repaired", {
        correlationId: `ui_stream-streak-${String(index).padStart(4, "0")}`,
        sessionRepairReport: {
          outcome: "stream-repaired",
          repairCorrelationId: `ui_repair-${String(index).padStart(4, "0")}`,
          stream: "run-events",
        },
      });
    }
    fanOutClientDiagnostic("boundary caught TypeError", { kind: "boundary" });

    expect(fetchMock).toHaveBeenCalledTimes(26);
    expect(clientDiagnosticPostThrottledCount()).toBe(0);
  });

  // #3557 review: an offer and a person's decisions are routine binding evidence. Only a missing
  // target is a failure, so twenty-odd offers and withdrawals never crowd out the binding failure
  // another window reports next.
  it("spends binding offers and decisions from the routine budget, never the failure budget", () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse());
    vi.stubGlobal("fetch", fetchMock);
    const binding = { surface: "chat-window", heuristicFlagged: false } as const;

    for (let index = 1; index <= 12; index += 1) {
      fanOutClientDiagnostic("[keiko] chat window offered conversations to choose from", {
        bindingReport: {
          ...binding,
          outcome: "candidates-offered",
          referenceShape: "redacted",
          windowRef: `chat-offer-${String(index)}`,
          candidateCount: 2,
          disambiguatedCount: 0,
        },
      });
      fanOutClientDiagnostic("[keiko] chat window withdrew the conversation the person chose", {
        bindingReport: {
          ...binding,
          outcome: "choice-withdrawn",
          referenceShape: "user-selected",
          heuristicFlagged: true,
          windowRef: `chat-offer-${String(index)}`,
          targetFingerprint: "a1".repeat(32),
        },
      });
    }
    fanOutClientDiagnostic("[keiko] chat window restore target not found (reference=redacted)", {
      bindingReport: {
        ...binding,
        outcome: "target-missing",
        referenceShape: "redacted",
        windowRef: "chat-missing-1",
      },
    });

    expect(fetchMock).toHaveBeenCalledTimes(25);
    expect(lastPostedBody(fetchMock)).toMatchObject({ outcome: "target-missing" });
    expect(clientDiagnosticPostThrottledCount()).toBe(0);
  });

  // PR #3625 review: a burst of manual retry attempts is routine, exactly like a burst of stage
  // reports — it must never crowd out a genuine failure report's own budget.
  it("never lets a burst of git retry attempts use up the budget of a failure report", () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse());
    vi.stubGlobal("fetch", fetchMock);

    for (let index = 1; index <= 30; index += 1) {
      fanOutClientDiagnostic("git-client: manual status-read attempted", {
        gitRetryAttemptReport: {
          operation: "status-read",
          correlationId: `ui_git-retry-${String(index).padStart(4, "0")}`,
        },
      });
    }
    fanOutClientDiagnostic("boundary caught TypeError", { kind: "boundary" });

    expect(fetchMock).toHaveBeenCalledTimes(31);
    expect(lastPostedBody(fetchMock)).toMatchObject({ message: "boundary caught TypeError" });
    expect(clientDiagnosticPostThrottledCount()).toBe(0);
  });

  // PR #3625 review: a discarded add-repository result that actually succeeded is routine evidence
  // — never the failure budget a genuine crash report needs.
  it("spends a discarded-succeeded git-client operation from the routine budget, never the failure budget", () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse());
    vi.stubGlobal("fetch", fetchMock);

    for (let index = 1; index <= 25; index += 1) {
      fanOutClientDiagnostic("git-client: add-repository discarded: repository-clone succeeded", {
        gitClientOperation: { operation: "repository-clone", outcome: "discarded-succeeded" },
      });
    }
    fanOutClientDiagnostic("boundary caught TypeError", { kind: "boundary" });

    expect(fetchMock).toHaveBeenCalledTimes(26);
    expect(lastPostedBody(fetchMock)).toMatchObject({ message: "boundary caught TypeError" });
    expect(clientDiagnosticPostThrottledCount()).toBe(0);
  });

  it("keeps genuine failure capacity after superseded Workbench selections", () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse());
    vi.stubGlobal("fetch", fetchMock);

    for (let index = 1; index <= 25; index += 1) {
      fanOutClientDiagnostic("[keiko] coding workbench checkout selection superseded", {
        correlationId: `checkout-${index.toString().padStart(8, "0")}`,
        gitClientOperation: { operation: "checkout-selection", outcome: "discarded-succeeded" },
      });
    }
    fanOutClientDiagnostic("boundary caught TypeError", { kind: "boundary" });

    expect(fetchMock).toHaveBeenCalledTimes(26);
    expect(lastPostedBody(fetchMock)).toMatchObject({ message: "boundary caught TypeError" });
    expect(clientDiagnosticPostThrottledCount()).toBe(0);
  });

  // The failed counterpart spends the failure budget like any other genuine failure report, and is
  // bounded by it exactly like the pre-existing failure reports above.
  it("spends a discarded-failed git-client operation from the failure budget and bounds it there", () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse());
    vi.stubGlobal("fetch", fetchMock);

    for (let index = 1; index <= 21; index += 1) {
      fanOutClientDiagnostic("git-client: add-repository discarded: repository-register failed", {
        gitClientOperation: { operation: "repository-register", outcome: "discarded-failed" },
      });
    }

    expect(fetchMock).toHaveBeenCalledTimes(20);
    expect(clientDiagnosticPostThrottledCount()).toBe(1);
  });

  // PR #3625 review (KeikoSelect.tsx finding): an open menu's Escape dismissal has no failure
  // variant at all, so it always spends the routine budget — never the one a genuine failure report
  // needs — exactly like the discarded-succeeded git-client settlement above.
  it("posts a select dismissal on the wire and spends the routine budget", () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse());
    vi.stubGlobal("fetch", fetchMock);

    fanOutClientDiagnostic("[keiko] select menu dismissed by Escape (focus=trigger)", {
      kind: "other",
      selectDismissal: { reason: "escape", focus: "trigger" },
    });
    expect(lastPostedBody(fetchMock)).toMatchObject({
      kind: "other",
      selectDismissal: { reason: "escape", focus: "trigger" },
    });

    for (let index = 1; index <= 25; index += 1) {
      fanOutClientDiagnostic("[keiko] select menu dismissed by Escape (focus=option)", {
        kind: "other",
        selectDismissal: { reason: "escape", focus: "option" },
      });
    }
    fanOutClientDiagnostic("boundary caught TypeError", { kind: "boundary" });

    expect(lastPostedBody(fetchMock)).toMatchObject({ message: "boundary caught TypeError" });
    expect(clientDiagnosticPostThrottledCount()).toBe(0);
  });
});

// PR #3678 review: the catalog counts reach the wire as structured evidence and spend the routine
// budget, like every other closed, non-failure report.
it("posts Jira result counts on the existing wire without spending the failure budget", () => {
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  const fetchMock = vi.fn().mockResolvedValue(jsonResponse());
  vi.stubGlobal("fetch", fetchMock);
  const jiraResultPresentation = {
    messageDigest: "a".repeat(64),
    exchangeCount: 2,
    itemCount: 7,
    shownCount: 5,
    returnedCount: 8,
    unreadableCount: 1,
    problemCount: 0,
    ruleCount: 0,
    failure: "none" as const,
    restored: true,
  };
  for (let index = 0; index < 25; index += 1)
    fanOutClientDiagnostic("Jira results presented.", { jiraResultPresentation });
  expect(lastPostedBody(fetchMock)).toMatchObject({ jiraResultPresentation });
  fanOutClientDiagnostic("boundary caught TypeError", { kind: "boundary" });
  expect(lastPostedBody(fetchMock)).toMatchObject({ message: "boundary caught TypeError" });
});

it("posts the knowledge catalog counts on the wire and spends the routine budget", () => {
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  const fetchMock = vi.fn().mockResolvedValue(jsonResponse());
  vi.stubGlobal("fetch", fetchMock);
  const knowledgeCatalog = {
    podCount: 1,
    readyPodCount: 0,
    setCount: 0,
    boundCount: 1,
    missingCount: 0,
    notReadyCount: 1,
  };
  for (let index = 1; index <= 25; index += 1) {
    fanOutClientDiagnostic("Keiko knowledge catalog offers no usable pod.", { knowledgeCatalog });
  }
  expect(lastPostedBody(fetchMock)).toMatchObject({ knowledgeCatalog });
  fanOutClientDiagnostic("boundary caught TypeError", { kind: "boundary" });
  expect(lastPostedBody(fetchMock)).toMatchObject({ message: "boundary caught TypeError" });
});

it("posts a catalog refresh report on the wire and spends the routine budget (#4371)", () => {
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  const fetchMock = vi.fn().mockResolvedValue(jsonResponse());
  vi.stubGlobal("fetch", fetchMock);
  const knowledgeCatalogRefresh = { outcome: "ok", duration: "5s-10s" } as const;
  for (let index = 1; index <= 25; index += 1) {
    fanOutClientDiagnostic("Keiko knowledge catalog refresh settled.", {
      correlationId: "ui_catalog-refresh-0001",
      knowledgeCatalogRefresh,
    });
  }
  expect(lastPostedBody(fetchMock)).toMatchObject({ knowledgeCatalogRefresh });
  fanOutClientDiagnostic("boundary caught TypeError", { kind: "boundary" });
  expect(lastPostedBody(fetchMock)).toMatchObject({ message: "boundary caught TypeError" });
});

// #3876 review: a restored coding run reports where its messages went as counts. It is routine
// evidence: it reaches the wire as its own closed report and never spends the failure budget.
it("posts a restored coding run's counts on the wire and spends the routine budget", () => {
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  const fetchMock = vi.fn().mockResolvedValue(jsonResponse());
  vi.stubGlobal("fetch", fetchMock);
  const codingRunRestore = {
    timelineCount: 4,
    transcriptCount: 2,
    cutCount: 1,
    turnCount: 2,
    feedBytes: 50_000,
    transcriptChars: 24_000,
    historyTruncated: false,
  };
  for (let index = 1; index <= 25; index += 1) {
    fanOutClientDiagnostic("Keiko Coding Workbench restored a settled run's conversation.", {
      correlationId: "run-340282366920938463463374607431768211455",
      codingRunRestore,
    });
  }
  expect(lastPostedBody(fetchMock)).toMatchObject({
    correlationId: "run-340282366920938463463374607431768211455",
    codingRunRestore,
  });
  fanOutClientDiagnostic("boundary caught TypeError", { kind: "boundary" });
  expect(lastPostedBody(fetchMock)).toMatchObject({ message: "boundary caught TypeError" });
});

// #3897: what the human did on the Coding Workbench page is routine evidence. A burst of opened
// details reaches the wire as closed reports and never spends the failure budget.
it("posts Coding Workbench interactions on the wire and spends the routine budget", () => {
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  const fetchMock = vi.fn().mockResolvedValue(jsonResponse());
  vi.stubGlobal("fetch", fetchMock);
  const codingWorkbenchInteraction = {
    interaction: "details-toggled",
    section: "tool",
    expanded: true,
  } as const;
  for (let index = 1; index <= 25; index += 1) {
    fanOutClientDiagnostic("[keiko] coding workbench interaction: details-toggled", {
      codingWorkbenchInteraction,
    });
  }
  expect(lastPostedBody(fetchMock)).toMatchObject({ codingWorkbenchInteraction });
  fanOutClientDiagnostic("boundary caught TypeError", { kind: "boundary" });
  expect(lastPostedBody(fetchMock)).toMatchObject({ message: "boundary caught TypeError" });
});

// #4109: a runtime request that hit its own deadline is a genuine failure report. It reaches the
// wire as its closed report and spends the failure budget, bounded there like any other failure.
it("posts a coding request timeout on the wire and spends the failure budget", () => {
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  const fetchMock = vi.fn().mockResolvedValue(jsonResponse());
  vi.stubGlobal("fetch", fetchMock);
  const codingRequestTimeout = { call: "stop", deadlineMs: 15_000 } as const;
  for (let index = 1; index <= 21; index += 1) {
    fanOutClientDiagnostic("[keiko] coding workbench request timed out", {
      correlationId: "ui_request-timeout-0001",
      codingRequestTimeout,
    });
  }
  expect(lastPostedBody(fetchMock)).toMatchObject({
    correlationId: "ui_request-timeout-0001",
    codingRequestTimeout,
  });
  expect(fetchMock).toHaveBeenCalledTimes(20);
  expect(clientDiagnosticPostThrottledCount()).toBe(1);
});

it("posts reduced production frames and closed causes through the existing transport", () => {
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  const fetchMock = vi.fn().mockResolvedValue(jsonResponse());
  vi.stubGlobal("fetch", fetchMock);
  const cause = new TypeError("private browser detail");
  cause.stack = `TypeError: private browser detail\n    at start (${location.origin}/_next/static/chunks/1wntg-7ptuw73.js:12:345)`;
  fanOutClientDiagnostic("recorder:failure", {
    correlationId: "capture-session",
    kind: "voice-dialogue",
    errorEvidence: clientErrorEvidence(new Error("private wrapper", { cause })),
  });
  expect(lastPostedBody(fetchMock)).toMatchObject({
    correlationId: "capture-session",
    errorEvidence: {
      errorClass: "Error",
      causeChain: ["TypeError"],
      frames: ["dist/ui/static/_next/static/chunks/1wntg-7ptuw73.js:12:345"],
    },
  });
  expect(JSON.stringify(fetchMock.mock.calls)).not.toMatch(
    /private browser detail|private wrapper|https?:/,
  );
});

it("posts report download initiation through the routine budget and preserves failure capacity", () => {
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  vi.spyOn(console, "debug").mockImplementation(() => undefined);
  const fetchMock = vi.fn().mockResolvedValue(jsonResponse());
  vi.stubGlobal("fetch", fetchMock);
  for (let index = 0; index < 25; index += 1) {
    fanOutClientDiagnostic("Keiko support report download initiated.", {
      correlationId: "ui_support-download-0001",
      supportReportDelivery: "manual",
    });
  }
  expect(lastPostedBody(fetchMock)).toMatchObject({
    correlationId: "ui_support-download-0001",
    supportReportDelivery: "manual",
  });
  expect(lastPostedBody(fetchMock)).not.toHaveProperty("errorKind");
  fanOutClientDiagnostic("boundary caught TypeError", { kind: "boundary" });
  expect(lastPostedBody(fetchMock)).toMatchObject({ message: "boundary caught TypeError" });
  expect(clientDiagnosticPostThrottledCount()).toBe(0);
});

it("reuses the existing retained original failure while exposing no diagnostic message", () => {
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  vi.stubGlobal("fetch", vi.fn<typeof fetch>().mockResolvedValue(jsonResponse()));
  fanOutClientDiagnostic("registered static diagnostic", {
    correlationId: "retained-original-failure-123",
    kind: "window-error",
    errorKind: "internal",
    errorEvidence: { errorClass: "TypeError", frames: [], causeChain: [] },
  });
  expect(retainedClientDiagnosticFailure("retained-original-failure-123")).toEqual({
    errorKind: "internal",
    errorEvidence: { errorClass: "TypeError", frames: [], causeChain: [] },
    context: ["kind:window-error"],
  });
  expect(retainedClientDiagnosticFailure("unrelated-request-123")).toBeUndefined();
});

it("posts fallback report preparation through routine capacity without raw artifact bytes", () => {
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  vi.spyOn(console, "debug").mockImplementation(() => undefined);
  const fetchMock = vi.fn().mockResolvedValue(jsonResponse());
  vi.stubGlobal("fetch", fetchMock);
  const supportReportPreparation = {
    reportBytes: 1024,
    evidenceScope: "client-only" as const,
    completeness: "complete" as const,
    loss: "none" as const,
    availabilityReason: "service-unavailable" as const,
  };
  for (let index = 0; index < 25; index += 1)
    fanOutClientDiagnostic("Keiko support report prepared locally.", {
      correlationId: "ui_support-preparation-0001",
      supportReportPreparation,
    });
  expect(lastPostedBody(fetchMock)).toMatchObject({
    correlationId: "ui_support-preparation-0001",
    supportReportPreparation,
  });
  expect(lastPostedBody(fetchMock)).not.toHaveProperty("errorKind");
  expect(lastPostedBody(fetchMock)).not.toHaveProperty("reportJson");
  fanOutClientDiagnostic("boundary caught TypeError", { kind: "boundary" });
  expect(lastPostedBody(fetchMock)).toMatchObject({ message: "boundary caught TypeError" });
  expect(clientDiagnosticPostThrottledCount()).toBe(0);
});

it("posts scope ownership decisions through routine capacity and preserves failure capacity", () => {
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  vi.spyOn(console, "debug").mockImplementation(() => undefined);
  const fetchMock = vi.fn().mockResolvedValue(jsonResponse());
  vi.stubGlobal("fetch", fetchMock);
  const filesScopeDecision = {
    decision: "automatic-suppressed" as const,
    sourceCount: 1,
    candidateCount: 2,
    bindingFingerprint: "a".repeat(64),
  };
  for (let index = 0; index < 25; index += 1)
    fanOutClientDiagnostic("Keiko Files scope ownership decision.", {
      correlationId: "ui_scope-decision-0001",
      filesScopeDecision,
    });
  expect(lastPostedBody(fetchMock)).toMatchObject({
    correlationId: "ui_scope-decision-0001",
    filesScopeDecision,
  });
  expect(lastPostedBody(fetchMock)).not.toHaveProperty("errorKind");
  expect(retainedClientDiagnosticFailure("ui_scope-decision-0001")).toBeUndefined();
  fanOutClientDiagnostic("boundary caught TypeError", { kind: "boundary" });
  expect(lastPostedBody(fetchMock)).toMatchObject({ message: "boundary caught TypeError" });
  expect(clientDiagnosticPostThrottledCount()).toBe(0);
});

it("preserves queue refusal parent and recovery count on the existing routine transport", () => {
  const fetchMock = vi.fn().mockResolvedValue(jsonResponse());
  vi.stubGlobal("fetch", fetchMock);
  const refusal = {
    correlationId: "ui_refused-action-0001",
    parentCorrelationId: "ui_blocking-action-0001",
    filesScopeDecision: {
      decision: "timeout-rejected" as const,
      mutationSurface: "git-change" as const,
    },
  };
  fanOutClientDiagnostic("Keiko Files scope ownership decision.", refusal);
  expect(lastPostedBody(fetchMock)).toMatchObject(refusal);
  const recovery = {
    correlationId: "ui_blocking-action-0001",
    filesScopeDecision: {
      decision: "timeout-recovered" as const,
      mutationSurface: "files" as const,
      rejectionCount: 2,
    },
  };
  fanOutClientDiagnostic("Keiko Files scope ownership decision.", recovery);
  expect(lastPostedBody(fetchMock)).toMatchObject(recovery);
  expect(lastPostedBody(fetchMock)).not.toHaveProperty("parentCorrelationId");
  expect(retainedClientDiagnosticFailure("ui_refused-action-0001")).toBeUndefined();
});

it("posts failed local preparation through routine capacity without replacing failure evidence", () => {
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  vi.spyOn(console, "debug").mockImplementation(() => undefined);
  const fetchMock = vi.fn().mockResolvedValue(jsonResponse());
  vi.stubGlobal("fetch", fetchMock);
  const supportReportPreparation = {
    outcome: "failed" as const,
    errorKind: "unavailable" as const,
    durationMs: 5,
  };
  for (let index = 0; index < 25; index += 1)
    fanOutClientDiagnostic("Keiko local support report preparation failed.", {
      correlationId: "ui_local-preparation-failure",
      supportReportPreparation,
    });
  expect(lastPostedBody(fetchMock)).toMatchObject({ supportReportPreparation });
  expect(isClientDiagnosticIngestRequest(lastPostedBody(fetchMock))).toBe(true);
  expect(lastPostedBody(fetchMock)).not.toHaveProperty("errorKind");
  expect(lastPostedBody(fetchMock)).not.toHaveProperty("reportJson");
  fanOutClientDiagnostic("boundary caught TypeError", { kind: "boundary" });
  expect(lastPostedBody(fetchMock)).toMatchObject({ message: "boundary caught TypeError" });
  expect(clientDiagnosticPostThrottledCount()).toBe(0);
});

it("delivers citation activation as routine closed evidence without consuming failure capacity", async () => {
  vi.spyOn(console, "debug").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(jsonResponse());
  vi.stubGlobal("fetch", fetchMock);
  setClientDiagnosticWriter(fanOutClientDiagnostic);
  for (let index = 0; index < 8; index++) {
    reportClientDiagnostic("[keiko] citation activation settled", {
      correlationId: `ui_citation-${String(index)}`,
      citationActivation: {
        reason: "absent",
        outcome: "picker-opened",
        rootCount: 2,
        matchCount: 0,
      },
    });
  }
  reportClientDiagnostic("[keiko] error boundary caught Error", {
    kind: "window-error",
    errorKind: "unavailable",
  });
  await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(9));
  const body = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body)) as unknown;
  expect(isClientDiagnosticIngestRequest(body)).toBe(true);
  expect(body).toMatchObject({
    citationActivation: { reason: "absent", outcome: "picker-opened", rootCount: 2, matchCount: 0 },
    correlationId: "ui_citation-0",
  });
  expect(lastPostedBody(fetchMock)).toMatchObject({
    kind: "window-error",
    errorKind: "unavailable",
  });
  expect(clientDiagnosticPostThrottledCount()).toBe(0);
});

it("transports model selection facts through the existing routine stage owner", () => {
  vi.spyOn(console, "debug").mockImplementation(() => undefined);
  const fetchMock = vi.fn().mockResolvedValue(jsonResponse());
  vi.stubGlobal("fetch", fetchMock);
  const modelCatalog = {
    surface: "chat" as const,
    source: "background" as const,
    outcome: "held" as const,
    configuredModelCount: 2,
    usableModelCount: 1,
    selectionProvenance: "human" as const,
    selectionDigest: "a".repeat(64),
  };
  fanOutClientDiagnostic("Model selection stage", {
    correlationId: "model-decision-123",
    parentCorrelationId: "catalog-read-123",
    stageReport: {
      stage: "model selection availability",
      phase: "settled",
      ordinal: 1,
      durationMs: 0,
      modelCatalog,
    },
  });
  const body = lastPostedBody(fetchMock);
  expect(body).toMatchObject({
    kind: "stage",
    correlationId: "model-decision-123",
    parentCorrelationId: "catalog-read-123",
    modelCatalog,
  });
  expect(isClientStageIngestRequest(body)).toBe(true);
});

it("transports the closed profile outcome without inventing catalog counts", async () => {
  vi.spyOn(console, "debug").mockImplementation(() => undefined);
  const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(jsonResponse());
  vi.stubGlobal("fetch", fetchMock);
  fanOutClientDiagnostic("Profile read settled.", {
    correlationId: "profile-read-123",
    parentCorrelationId: "catalog-read-123",
    stageReport: {
      stage: "gateway profile refresh",
      phase: "settled",
      ordinal: 1,
      durationMs: 5,
      gatewayProfile: { outcome: "adopted", catalogReread: "skipped" },
    },
  });
  expect(lastPostedBody(fetchMock)).toMatchObject({
    gatewayProfile: { outcome: "adopted", catalogReread: "skipped" },
  });
  expect(lastPostedBody(fetchMock)).not.toHaveProperty("modelCatalog");
});

it("retains closed scope and inspection reports without spending failure capacity", async () => {
  vi.spyOn(console, "debug").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(jsonResponse());
  vi.stubGlobal("fetch", fetchMock);
  setClientDiagnosticWriter(fanOutClientDiagnostic);
  for (let index = 0; index < 8; index++) {
    reportClientDiagnostic("client.scope.notice", {
      correlationId: `ui_scope-${String(index)}`,
      scopeNotice: { reason: "narrowed-to-file", scopeKind: "files", pathCount: 1 },
    });
  }
  reportClientDiagnostic("client.evidence.inspected", {
    correlationId: "ui_inspect-0001",
    evidenceInspection: { reason: "file-table-opened", readFileCount: 3, omittedFileCount: 1 },
  });
  reportClientDiagnostic("boundary caught TypeError", {
    kind: "window-error",
    errorKind: "unavailable",
  });
  await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(10));
  const bodies = fetchMock.mock.calls.map((call) => JSON.parse(String(call[1]?.body)) as unknown);
  expect(bodies[0]).toMatchObject({
    scopeNotice: { reason: "narrowed-to-file", scopeKind: "files", pathCount: 1 },
  });
  expect(bodies[8]).toMatchObject({
    evidenceInspection: { reason: "file-table-opened", readFileCount: 3, omittedFileCount: 1 },
  });
  expect(bodies.every(isClientDiagnosticIngestRequest)).toBe(true);
  expect(clientDiagnosticPostThrottledCount()).toBe(0);
});

it("posts localized Jira field counts with the routine budget and no failure evidence", () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  const debug = vi.spyOn(console, "debug").mockImplementation(() => undefined);
  const fetchMock = vi.fn().mockResolvedValue(jsonResponse());
  vi.stubGlobal("fetch", fetchMock);
  const jiraFieldPresentation = { fieldCount: 5, localizedCount: 3 };
  for (let index = 0; index < 25; index += 1)
    fanOutClientDiagnostic("Jira built-in field labels presented.", { jiraFieldPresentation });
  expect(lastPostedBody(fetchMock)).toMatchObject({ jiraFieldPresentation });
  expect(lastPostedBody(fetchMock)).not.toHaveProperty("errorKind");
  expect(debug).toHaveBeenCalledTimes(25);
  expect(warn).not.toHaveBeenCalled();
  fanOutClientDiagnostic("boundary caught TypeError", { kind: "boundary" });
  expect(lastPostedBody(fetchMock)).toMatchObject({ message: "boundary caught TypeError" });
});
