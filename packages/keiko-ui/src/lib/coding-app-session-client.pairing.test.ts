import { afterEach, describe, expect, it, vi } from "vitest";
import { encodeCodingAppSessionPairingFragment } from "@oscharko-dev/keiko-contracts/runtime/coding-app-session";
import { setClientDiagnosticWriter, resetClientDiagnosticWriter } from "./client-diagnostics";
import { CORRELATION_HEADER } from "./bff-correlation";
import {
  LOCAL_SESSION_TIMEOUT_MS,
  codingAppSessionPairingSettled,
  redeemCodingAppSessionPairingFragment,
  redeemCodingAppSessionPairingOnBoot,
} from "./coding-app-session-client";

// Isolate the pairing timeout owner; browser restoration has its own actual-client integration suite.
vi.mock("./browser-approval-client", () => ({
  createLocalBrowserApprovalClient: vi
    .fn()
    .mockReturnValue({ restore: vi.fn().mockResolvedValue(false) }),
}));

// The window's own key has its own suite; here only the pairing path that attaches it runs.
const windowKeys = vi.hoisted(() => ({ prepare: vi.fn() }));
vi.mock("./window-renewal-key", () => ({ preparePairingWindowKey: windowKeys.prepare }));

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  resetClientDiagnosticWriter();
  window.location.hash = "";
});

it("bounds one shared boot pairing request and settles all waiting readers after a logged timeout", async () => {
  const deadline = new AbortController();
  const timeout = vi
    .spyOn(AbortSignal, "timeout")
    .mockImplementation(() => new AbortController().signal);
  timeout.mockReturnValueOnce(deadline.signal);
  const diagnostic = vi.fn();
  setClientDiagnosticWriter(diagnostic);
  let release: ((error: unknown) => void) | undefined;
  const fetchMock = vi.fn((path: string, init: RequestInit) => {
    // The failure report stalls: the boot attempt and its readers must not wait for it.
    if (path.endsWith("/pairing-failure")) return new Promise<Response>(() => undefined);
    if (!path.endsWith("/pair")) return Promise.resolve(new Response('{"schemaVersion":"1"}'));
    return new Promise<Response>((_resolve, reject) => {
      release = reject;
      init.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
    });
  });
  vi.stubGlobal("fetch", fetchMock);
  window.location.hash = encodeCodingAppSessionPairingFragment({
    requestId: "private-launcher-request",
    issuedAtMs: 1_720_000_000_000,
    claim: "c".repeat(64),
  });
  const first = redeemCodingAppSessionPairingOnBoot();
  const reader = codingAppSessionPairingSettled();
  try {
    expect(reader).toBe(first);
    expect(window.location.hash).toBe("");
    expect(timeout).toHaveBeenCalledExactlyOnceWith(LOCAL_SESSION_TIMEOUT_MS);
    expect(fetchMock.mock.calls[0]?.[1].signal).toBe(deadline.signal);
    deadline.abort(new DOMException("private timeout detail", "TimeoutError"));
    await expect(first).resolves.toBe(true);
    const requestId = new Headers(fetchMock.mock.calls[0]?.[1].headers).get(CORRELATION_HEADER);
    expect(diagnostic).toHaveBeenCalledExactlyOnceWith(
      "[keiko] local app session pairing failed: TimeoutError",
      {
        correlationId: requestId,
        errorKind: "timeout",
        errorEvidence: { errorClass: "TimeoutError", frames: [], causeChain: [] },
      },
    );
    await expect(reader).resolves.toBe(true);
    const paths = fetchMock.mock.calls.map(([path]) => path);
    expect(paths[0]).toBe("/api/coding-workbench/app-session/pair");
    expect([...paths.slice(1)].sort()).toEqual([
      "/api/coding-workbench/app-session/local-session",
      "/api/coding-workbench/app-session/pairing-failure",
    ]);
    expect(JSON.stringify(diagnostic.mock.calls)).not.toMatch(/private|c{64}/u);
  } finally {
    release?.(new DOMException("cleanup", "AbortError"));
    await first;
  }
});

describe("the window key of a pairing request", () => {
  const attestation = {
    requestId: "launcher-request",
    issuedAtMs: 1_720_000_000_000,
    claim: "c".repeat(64),
  };

  /** Redeems one link and answers the body and correlation id of its pairing request. */
  async function pairedWith(
    answer: () => Promise<Response> = () => Promise.resolve(new Response('{"schemaVersion":"1"}')),
  ): Promise<{ readonly body: unknown; readonly correlationId: string }> {
    const fetchMock = vi.fn((_path: string, _init: RequestInit) => answer());
    vi.stubGlobal("fetch", fetchMock);
    window.location.hash = encodeCodingAppSessionPairingFragment(attestation);
    await expect(redeemCodingAppSessionPairingFragment()).resolves.toBe(true);
    expect(fetchMock).toHaveBeenCalledOnce();
    const init = fetchMock.mock.calls[0]?.[1];
    return {
      body: JSON.parse(String(init?.body)),
      correlationId: new Headers(init?.headers).get(CORRELATION_HEADER) ?? "",
    };
  }

  it("sends the public key beside the attestation and keeps the key after the answer", async () => {
    vi.stubGlobal("indexedDB", {});
    const publicKey = { x: "x", y: "y" };
    const keep = vi.fn(() => Promise.resolve());
    windowKeys.prepare.mockResolvedValueOnce({ publicKey, keep });
    let answerPairing = (_answer: Response): void => undefined;

    const paired = pairedWith(
      () =>
        new Promise((resolve) => {
          answerPairing = resolve;
        }),
    );
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
    await new Promise((resolve) => setImmediate(resolve));
    // The server has not answered yet: a refused key must not be kept.
    expect(keep).not.toHaveBeenCalled();
    answerPairing(new Response('{"schemaVersion":"1"}'));
    const { body, correlationId } = await paired;

    expect(body).toEqual({ ...attestation, windowKey: publicKey });
    expect(windowKeys.prepare).toHaveBeenCalledExactlyOnceWith(correlationId);
    expect(keep).toHaveBeenCalledOnce();
  });

  it("still pairs, without a key, when the key cannot be prepared", async () => {
    vi.stubGlobal("indexedDB", {});
    const diagnostic = vi.fn();
    setClientDiagnosticWriter(diagnostic);
    windowKeys.prepare.mockRejectedValueOnce(new TypeError("private loading detail"));

    const { body, correlationId } = await pairedWith();

    expect(body).toEqual(attestation);
    expect(diagnostic).toHaveBeenCalledExactlyOnceWith(
      "Window renewal key is unavailable.",
      expect.objectContaining({ correlationId }),
    );
    expect(JSON.stringify(diagnostic.mock.calls)).not.toContain("private");
  });
});
