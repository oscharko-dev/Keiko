import { createSupportReport } from "./support-report-api";
import { bffFetchJson } from "./http";
import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CodingAppSessionPairingAttestation } from "@oscharko-dev/keiko-contracts";
import {
  CODING_APP_SESSION_PAIRING_FRAGMENT_PREFIX,
  CODING_APP_SESSION_PAIRING_REQUEST_ID_MAX_CHARS,
  encodeCodingAppSessionPairingFragment,
} from "@oscharko-dev/keiko-contracts/runtime/coding-app-session";

import {
  codingAppSessionPairingSettled,
  LOCAL_SESSION_TIMEOUT_MS,
  ensureLocalCodingAppSession,
  redeemCodingAppSessionPairingFragment,
  redeemCodingAppSessionPairingNavigation,
  redeemCodingAppSessionPairingOnBoot,
  repairLocalCodingAppSession,
  repairLocalCodingAppSessionForStream,
  repairLocalCodingAppSessionWithEvidence,
  reportStreamSessionRecovered,
  useCodingAppSessionRedemptions,
  type CodingAppSessionPairingSeams,
} from "./coding-app-session-client";
import {
  resetClientDiagnosticWriter,
  setClientDiagnosticWriter,
  type ClientDiagnosticMeta,
} from "./client-diagnostics";

// The existing repair tests own local-session transport and single-flight behavior. The separate
// browser client suite verifies cryptographic renewal and protected post-proof inspection.
const rememberedRestore = vi.hoisted(() => vi.fn().mockResolvedValue(false));
vi.mock("./browser-approval-client", () => ({
  createLocalBrowserApprovalClient: vi.fn(() => ({ restore: rememberedRestore })),
}));

const attestation = {
  requestId: "req_launcher-1",
  issuedAtMs: 1_720_000_000_000,
  claim: "c".repeat(64),
};

describe("remembered browser restoration after local-session confirmation", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("orders remembered restoration after acknowledgement without treating it as authentication", async () => {
    const ordered: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (): Promise<Response> => {
        ordered.push("acknowledged");
        return new Response(JSON.stringify({ schemaVersion: "1" }));
      }),
    );
    rememberedRestore.mockImplementationOnce(async (): Promise<boolean> => {
      ordered.push("restore");
      return false;
    });
    await expect(ensureLocalCodingAppSession()).resolves.toBe(true);
    expect(ordered).toEqual(["acknowledged", "restore"]);
  });

  it("preserves acknowledged confirmation when the optional restoration module fails", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(new Response(JSON.stringify({ schemaVersion: "1" }))),
    );
    rememberedRestore.mockRejectedValueOnce(new DOMException("Unavailable", "NotSupportedError"));
    await expect(ensureLocalCodingAppSession()).resolves.toBe(true);
  });
});

function seams(fragment: string): {
  seams: CodingAppSessionPairingSeams;
  stripped: () => number;
  posted: () => readonly unknown[];
} {
  const strip = vi.fn();
  const post = vi.fn((_attestation: CodingAppSessionPairingAttestation) =>
    Promise.resolve<unknown>({ schemaVersion: "1" }),
  );
  return {
    seams: { readFragment: () => fragment, stripFragment: strip, postPairing: post },
    stripped: () => strip.mock.calls.length,
    posted: () => post.mock.calls.map((call) => call[0]),
  };
}

describe("redeemCodingAppSessionPairingFragment (#2478)", () => {
  it("logs an unexpected decoder fault and refuses pairing without exposing fragment contents", async () => {
    const target = seams(encodeCodingAppSessionPairingFragment(attestation));
    const diagnostic = vi.fn();
    setClientDiagnosticWriter(diagnostic);
    const parse = vi.spyOn(JSON, "parse").mockImplementationOnce(() => {
      throw new TypeError("private fragment decoder fault");
    });
    try {
      await expect(redeemCodingAppSessionPairingFragment(target.seams)).resolves.toBe(false);
      expect(target.stripped()).toBe(1);
      expect(target.posted()).toEqual([]);
      expect(
        parse.mock.calls.filter(([input]) => input === JSON.stringify(attestation)),
      ).toHaveLength(1);
      expect(diagnostic).toHaveBeenCalledExactlyOnceWith(
        "[keiko] local app session pairing failed: TypeError",
        expect.objectContaining({
          correlationId: expect.any(String),
          errorEvidence: expect.objectContaining({ errorClass: "TypeError" }),
        }),
      );
      expect(JSON.stringify(diagnostic.mock.calls)).not.toMatch(/private|req_launcher|c{64}/u);
    } finally {
      parse.mockRestore();
      resetClientDiagnosticWriter();
    }
  });

  it("redeems a launcher fragment and strips it before the attestation is posted onward", async () => {
    const fragment = encodeCodingAppSessionPairingFragment(attestation);
    const target = seams(fragment);
    await expect(redeemCodingAppSessionPairingFragment(target.seams)).resolves.toBe(true);
    expect(target.stripped()).toBe(1);
    expect(target.posted()).toEqual([attestation]);
  });

  it("ignores locations without the pairing fragment", async () => {
    for (const fragment of ["", "#", "#section-2", "#keiko-app-sessio=x"]) {
      const target = seams(fragment);
      await expect(redeemCodingAppSessionPairingFragment(target.seams)).resolves.toBe(false);
      expect(target.stripped()).toBe(0);
      expect(target.posted()).toEqual([]);
    }
  });

  it("strips a malformed pairing fragment without posting anything", async () => {
    const target = seams("#keiko-app-session=%7B%22requestId%22%3A1%7D");
    await expect(redeemCodingAppSessionPairingFragment(target.seams)).resolves.toBe(false);
    expect(target.stripped()).toBe(1);
    expect(target.posted()).toEqual([]);
  });

  it("fails closed when the pair endpoint is unreachable", async () => {
    const fragment = encodeCodingAppSessionPairingFragment(attestation);
    const strip = vi.fn();
    const post = vi.fn(() => Promise.reject(new TypeError("offline")));
    await expect(
      redeemCodingAppSessionPairingFragment({
        readFragment: () => fragment,
        stripFragment: strip,
        postPairing: post,
      }),
    ).resolves.toBe(false);
    expect(strip).toHaveBeenCalledTimes(1);
  });

  it("delivers a failed first pairing's kind through the bounded route under its own correlation", async () => {
    const fragment = encodeCodingAppSessionPairingFragment(attestation);
    const reported = vi.fn((_kind: string, _correlationId: string) =>
      Promise.resolve<unknown>(undefined),
    );
    const post = vi.fn((_attestation: CodingAppSessionPairingAttestation, _correlationId: string) =>
      Promise.reject(new DOMException("Timed out", "TimeoutError")),
    );
    await expect(
      redeemCodingAppSessionPairingFragment({
        readFragment: () => fragment,
        stripFragment: vi.fn(),
        postPairing: post,
        postPairingFailure: reported,
      }),
    ).resolves.toBe(false);
    expect(reported).toHaveBeenCalledExactlyOnceWith("timeout", post.mock.calls[0]?.[1]);
  });

  it("reports an undelivered pairing failure report without retrying it", async () => {
    const fragment = encodeCodingAppSessionPairingFragment(attestation);
    const diagnostic = vi.fn();
    setClientDiagnosticWriter(diagnostic);
    const reported = vi.fn(() => Promise.reject(new TypeError("offline")));
    try {
      await expect(
        redeemCodingAppSessionPairingFragment({
          readFragment: () => fragment,
          stripFragment: vi.fn(),
          postPairing: () => Promise.reject(new TypeError("offline")),
          postPairingFailure: reported,
        }),
      ).resolves.toBe(false);
      expect(reported).toHaveBeenCalledTimes(1);
      await vi.waitFor(() =>
        expect(diagnostic).toHaveBeenCalledWith(
          "[keiko] local app session pairing failure report not delivered",
          expect.objectContaining({ errorKind: "unavailable" }),
        ),
      );
    } finally {
      resetClientDiagnosticWriter();
    }
  });

  it("settles a failed pairing without waiting for its stalled failure report", async () => {
    const fragment = encodeCodingAppSessionPairingFragment(attestation);
    const reported = vi.fn(() => new Promise<unknown>(() => undefined));
    await expect(
      redeemCodingAppSessionPairingFragment({
        readFragment: () => fragment,
        stripFragment: vi.fn(),
        postPairing: () => Promise.reject(new TypeError("offline")),
        postPairingFailure: reported,
      }),
    ).resolves.toBe(false);
    expect(reported).toHaveBeenCalledTimes(1);
  });

  it("is a no-op outside a browser context", async () => {
    await expect(redeemCodingAppSessionPairingFragment(undefined)).resolves.toBe(false);
  });

  it("wires the default browser seams: reads the hash, posts the pairing, strips the fragment", async () => {
    const fetchMock = vi.fn(() =>
      Promise.resolve(new Response(JSON.stringify({ schemaVersion: "1" }), { status: 200 })),
    );
    vi.stubGlobal("fetch", fetchMock);
    const replaceState = vi.spyOn(window.history, "replaceState");
    try {
      window.location.hash = encodeCodingAppSessionPairingFragment(attestation);
      await expect(redeemCodingAppSessionPairingFragment()).resolves.toBe(true);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const [path, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
      expect(path).toBe("/api/coding-workbench/app-session/pair");
      expect(JSON.parse(String(init.body))).toEqual(attestation);
      expect(replaceState).toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
      replaceState.mockRestore();
      window.location.hash = "";
    }
  });

  it("ensures a local app-session through the injected browser seam", async () => {
    const target = seams("");
    const postLocalSession = vi.fn(() => Promise.resolve<unknown>({ schemaVersion: "1" }));

    await expect(ensureLocalCodingAppSession({ ...target.seams, postLocalSession })).resolves.toBe(
      true,
    );

    expect(postLocalSession).toHaveBeenCalledOnce();
    // The ensure request carries an id minted before it is sent.
    expect(postLocalSession).toHaveBeenCalledWith(expect.stringMatching(/^[A-Za-z0-9._-]{8,128}$/));
  });

  it("fails closed when local app-session ensure cannot reach the BFF", async () => {
    const target = seams("");
    const postLocalSession = vi.fn(() => Promise.reject(new TypeError("offline")));

    await expect(ensureLocalCodingAppSession({ ...target.seams, postLocalSession })).resolves.toBe(
      false,
    );
  });
});

describe("boot pairing ordering (#2478, Qodo #2514 finding 3)", () => {
  it("starts the boot redemption from settled() and keeps it single-flight", async () => {
    // jsdom location carries no pairing fragment, so the boot attempt resolves false without
    // posting — the point here is identity (single flight) and settled() joining that promise.
    const settled = codingAppSessionPairingSettled();
    const first = redeemCodingAppSessionPairingOnBoot();
    const second = redeemCodingAppSessionPairingOnBoot();
    expect(settled).toBe(first);
    expect(second).toBe(first);
    expect(codingAppSessionPairingSettled()).toBe(first);
    await expect(first).resolves.toBe(false);
  });
});

describe("pairing redeemed without a page load (F65)", () => {
  it("counts a posted redemption and re-renders every reader of the count", async () => {
    const view = renderHook(() => useCodingAppSessionRedemptions());
    const before = view.result.current;
    const arrival = seams(encodeCodingAppSessionPairingFragment(attestation));

    await act(async () => {
      await expect(redeemCodingAppSessionPairingNavigation(arrival.seams)).resolves.toBe(true);
    });

    expect(arrival.posted()).toHaveLength(1);
    expect(arrival.stripped()).toBe(1);
    expect(view.result.current).toBe(before + 1);
  });

  it("counts neither a navigation without a fragment nor one whose post failed", async () => {
    const view = renderHook(() => useCodingAppSessionRedemptions());
    const before = view.result.current;
    const failing: CodingAppSessionPairingSeams = {
      readFragment: () => encodeCodingAppSessionPairingFragment(attestation),
      stripFragment: vi.fn(),
      postPairing: () => Promise.reject(new TypeError("pair endpoint unreachable")),
    };

    await act(async () => {
      await expect(redeemCodingAppSessionPairingNavigation(seams("").seams)).resolves.toBe(false);
      await expect(redeemCodingAppSessionPairingNavigation(failing)).resolves.toBe(false);
    });

    expect(view.result.current).toBe(before);
  });

  // PR #3452 review: a navigation whose pairing fragment the decoder refuses posts nothing, strips
  // the fragment and changes no reader, whatever makes it invalid.
  const fragmentOf = (value: unknown): string =>
    `${CODING_APP_SESSION_PAIRING_FRAGMENT_PREFIX}${encodeURIComponent(JSON.stringify(value))}`;
  const longestRequestId = "r".repeat(CODING_APP_SESSION_PAIRING_REQUEST_ID_MAX_CHARS);

  it.each([
    ["an empty payload", CODING_APP_SESSION_PAIRING_FRAGMENT_PREFIX],
    ["broken percent-encoding", `${CODING_APP_SESSION_PAIRING_FRAGMENT_PREFIX}%E0%A4%A`],
    ["a payload that is not JSON", `${CODING_APP_SESSION_PAIRING_FRAGMENT_PREFIX}%7BrequestId`],
    ["an array", fragmentOf([attestation])],
    ["a missing key", fragmentOf({ requestId: attestation.requestId, claim: attestation.claim })],
    ["an extra key", fragmentOf({ ...attestation, principalLabel: "operator" })],
    ["a mistyped issuedAtMs", fragmentOf({ ...attestation, issuedAtMs: "1720000000000" })],
    ["a negative issuedAtMs", fragmentOf({ ...attestation, issuedAtMs: -1 })],
    [
      "an unsafe issuedAtMs",
      fragmentOf({ ...attestation, issuedAtMs: Number.MAX_SAFE_INTEGER + 2 }),
    ],
    [
      "a request id one past its maximum",
      fragmentOf({ ...attestation, requestId: `${longestRequestId}r` }),
    ],
    [
      "a request id outside its alphabet",
      fragmentOf({ ...attestation, requestId: "req launcher" }),
    ],
    ["an empty claim", fragmentOf({ ...attestation, claim: "" })],
    ["a claim one past its length", fragmentOf({ ...attestation, claim: "c".repeat(65) })],
    ["a claim outside lowercase hex", fragmentOf({ ...attestation, claim: "C".repeat(64) })],
  ])("counts no navigation whose fragment carries %s", async (_label, fragment) => {
    const view = renderHook(() => useCodingAppSessionRedemptions());
    const before = view.result.current;
    const arrival = seams(fragment);

    await act(async () => {
      await expect(redeemCodingAppSessionPairingNavigation(arrival.seams)).resolves.toBe(false);
    });

    expect(arrival.posted()).toEqual([]);
    expect(arrival.stripped()).toBe(1);
    expect(view.result.current).toBe(before);
  });

  // The valid boundaries the decoder accepts, kept apart from the refusals above.
  it.each([
    ["the longest request id", { ...attestation, requestId: longestRequestId }],
    ["a one-character request id", { ...attestation, requestId: "r" }],
    ["issuedAtMs zero", { ...attestation, issuedAtMs: 0 }],
    ["the largest safe issuedAtMs", { ...attestation, issuedAtMs: Number.MAX_SAFE_INTEGER }],
  ])("counts a navigation at the boundary: %s", async (_label, boundary) => {
    const view = renderHook(() => useCodingAppSessionRedemptions());
    const before = view.result.current;
    const arrival = seams(encodeCodingAppSessionPairingFragment(boundary));

    await act(async () => {
      await expect(redeemCodingAppSessionPairingNavigation(arrival.seams)).resolves.toBe(true);
    });

    expect(arrival.posted()).toEqual([boundary]);
    expect(view.result.current).toBe(before + 1);
  });

  it("does not count the boot redemption, which every read already waits for", async () => {
    const view = renderHook(() => useCodingAppSessionRedemptions());
    const before = view.result.current;

    await act(async () => {
      await redeemCodingAppSessionPairingOnBoot();
    });

    expect(view.result.current).toBe(before);
  });
});

describe("repairLocalCodingAppSession (ADR-0141 D5)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  // A restarted BFF denies every open surface at once; each of them asking for its own session
  // would post one local-session request per surface.
  it("shares one local-session request among concurrent repairs", async () => {
    let acknowledge: (response: Response) => void = () => undefined;
    const fetchMock = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          acknowledge = resolve;
        }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const first = repairLocalCodingAppSession();
    const second = repairLocalCodingAppSession();
    await vi.waitFor(() => {
      expect(fetchMock).toHaveBeenCalledOnce();
    });
    acknowledge(new Response(JSON.stringify({ schemaVersion: "1" }), { status: 200 }));

    await expect(Promise.all([first, second])).resolves.toEqual([true, true]);
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it.each([401, 403])(
    "never treats a denied local-session request (%s) as repaired or re-enters it",
    async (status) => {
      // The BFF answers the ensure request itself with the same 403 DENIED as a stale-session read.
      // Routed through the self-heal, the repair would join its own attempt in flight and never
      // settle; it must instead fail closed after exactly one request.
      const fetchMock = vi.fn(() =>
        Promise.resolve(
          new Response(JSON.stringify({ error: { code: "DENIED", message: "no" } }), {
            status,
            headers: { "Content-Type": "application/json" },
          }),
        ),
      );
      vi.stubGlobal("fetch", fetchMock);

      await expect(repairLocalCodingAppSession()).resolves.toBe(false);
      expect(fetchMock).toHaveBeenCalledOnce();
    },
  );

  it("starts a fresh repair once the previous one settled", async () => {
    const fetchMock = vi.fn(() =>
      Promise.resolve(new Response(JSON.stringify({ schemaVersion: "1" }), { status: 200 })),
    );
    vi.stubGlobal("fetch", fetchMock);

    await expect(repairLocalCodingAppSession()).resolves.toBe(true);
    await expect(repairLocalCodingAppSession()).resolves.toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

// #3557 review: the repair's own request carries the id its evidence names.
describe("repairLocalCodingAppSessionWithEvidence", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("sends the local-session request under the correlation id it returns", async () => {
    const fetchMock = vi.fn((_path: string, _init: RequestInit) =>
      Promise.resolve(new Response(JSON.stringify({ schemaVersion: "1" }), { status: 200 })),
    );
    vi.stubGlobal("fetch", fetchMock);

    const repair = await repairLocalCodingAppSessionWithEvidence();

    expect(repair.repaired).toBe(true);
    const headers = fetchMock.mock.calls[0]?.[1].headers as Record<string, string>;
    expect(headers["X-Keiko-Correlation-Id"]).toBe(repair.correlationId);
  });

  it("gives every joiner of one repair the same correlation id", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() =>
        Promise.resolve(new Response(JSON.stringify({ schemaVersion: "1" }), { status: 200 })),
      ),
    );

    const [first, second] = await Promise.all([
      repairLocalCodingAppSessionWithEvidence(),
      repairLocalCodingAppSessionWithEvidence(),
    ]);

    expect(second.correlationId).toBe(first.correlationId);
  });
});

describe("shared session repair cancellation", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    resetClientDiagnosticWriter();
  });

  it("returns a cancelled joiner promptly while another consumer finishes the same repair", async () => {
    let acknowledge: ((response: Response) => void) | undefined;
    const fetchMock = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          acknowledge = resolve;
        }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const caller = new AbortController();
    const remove = vi.spyOn(caller.signal, "removeEventListener");
    const cancelled = repairLocalCodingAppSessionWithEvidence(caller.signal);
    let rejection: unknown;
    const observed = cancelled.catch((error: unknown) => {
      rejection = error;
    });
    const surviving = repairLocalCodingAppSessionWithEvidence();
    await vi.waitFor(() => {
      expect(fetchMock).toHaveBeenCalledOnce();
    });
    try {
      caller.abort();
      await vi.waitFor(() => {
        expect(rejection).toBe(caller.signal.reason);
      });
      expect(remove).toHaveBeenCalledWith("abort", expect.any(Function));
      expect(fetchMock).toHaveBeenCalledOnce();
    } finally {
      acknowledge?.(new Response(JSON.stringify({ schemaVersion: "1" }), { status: 200 }));
      await observed;
      await expect(surviving).resolves.toMatchObject({ repaired: true });
    }
  });

  it("returns an aborted report request before its shared confirmation finishes and never posts a report", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() =>
        Promise.resolve(new Response(JSON.stringify({ schemaVersion: "1" }), { status: 200 })),
      ),
    );
    await codingAppSessionPairingSettled();
    let acknowledge: ((response: Response) => void) | undefined;
    const fetchMock = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          acknowledge = resolve;
        }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const caller = new AbortController();
    let rejection: unknown;
    const request = createSupportReport("aborted-shared-report", caller.signal).catch(
      (error: unknown) => {
        rejection = error;
      },
    );
    await vi.waitFor(() => {
      expect(fetchMock).toHaveBeenCalledOnce();
    });
    const surviving = repairLocalCodingAppSessionWithEvidence();
    try {
      caller.abort();
      await vi.waitFor(() => {
        expect(rejection).toBe(caller.signal.reason);
      });
    } finally {
      acknowledge?.(new Response(JSON.stringify({ schemaVersion: "1" }), { status: 200 }));
      await request;
      await expect(surviving).resolves.toMatchObject({ repaired: true });
    }
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("does not replay a cancelled GET after its still-shared repair is acknowledged", async () => {
    let acknowledge: ((response: Response) => void) | undefined;
    const fetchMock = vi.fn((path: string) => {
      if (path.endsWith("/local-session"))
        return new Promise<Response>((resolve) => {
          acknowledge = resolve;
        });
      return Promise.resolve(
        new Response(JSON.stringify({ error: { code: "DENIED", message: "Denied" } }), {
          status: 403,
        }),
      );
    });
    vi.stubGlobal("fetch", fetchMock);
    const caller = new AbortController();
    let rejection: unknown;
    const request = bffFetchJson("/api/session-protected-read", { signal: caller.signal }).catch(
      (error: unknown) => {
        rejection = error;
      },
    );
    await vi.waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });
    const surviving = repairLocalCodingAppSessionWithEvidence();
    try {
      caller.abort();
      await vi.waitFor(() => {
        expect(rejection).toBe(caller.signal.reason);
      });
    } finally {
      acknowledge?.(new Response(JSON.stringify({ schemaVersion: "1" }), { status: 200 }));
      await request;
      await expect(surviving).resolves.toMatchObject({ repaired: true });
    }
    expect(
      fetchMock.mock.calls.filter(([path]) => path === "/api/session-protected-read"),
    ).toHaveLength(1);
  });

  it("bounds a stalled shared transport, records its closed timeout, then permits a fresh repair", async () => {
    const deadline = new AbortController();
    vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
    const reports: { message: string; meta: ClientDiagnosticMeta | undefined }[] = [];
    setClientDiagnosticWriter((message, meta) => {
      reports.push({ message, meta });
    });
    const fetchMock = vi.fn(
      (_path: string, init: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener(
            "abort",
            () => {
              reject(init.signal?.reason);
            },
            { once: true },
          );
        }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const first = repairLocalCodingAppSessionWithEvidence();
    const second = repairLocalCodingAppSessionWithEvidence();
    await vi.waitFor(() => {
      expect(fetchMock).toHaveBeenCalledOnce();
    });
    deadline.abort(new DOMException("private transport detail", "TimeoutError"));
    expect(AbortSignal.timeout).toHaveBeenCalledExactlyOnceWith(LOCAL_SESSION_TIMEOUT_MS);
    const result = await first;
    expect(await second).toEqual(result);
    expect(result).toMatchObject({ repaired: false, errorKind: "timeout" });
    expect(reports).toEqual([
      {
        message: "[keiko] local app session ensure failed: TimeoutError",
        meta: { correlationId: result.correlationId, errorKind: "timeout" },
      },
    ]);
    fetchMock.mockImplementationOnce(() =>
      Promise.resolve(new Response(JSON.stringify({ schemaVersion: "1" }), { status: 200 })),
    );
    await expect(repairLocalCodingAppSessionWithEvidence()).resolves.toMatchObject({
      repaired: true,
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("does not start a shared repair for an already cancelled caller", async () => {
    const fetchMock = vi.fn(() =>
      Promise.resolve(new Response(JSON.stringify({ schemaVersion: "1" }), { status: 200 })),
    );
    vi.stubGlobal("fetch", fetchMock);
    const caller = new AbortController();
    caller.abort();
    const result = repairLocalCodingAppSessionWithEvidence(caller.signal);
    const observed = result.then(
      () => "resolved",
      () => "rejected",
    );
    expect(await observed).toBe("rejected");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("removes the joiner's abort listener when its shared repair finishes", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() =>
        Promise.resolve(new Response(JSON.stringify({ schemaVersion: "1" }), { status: 200 })),
      ),
    );
    const caller = new AbortController();
    const add = vi.spyOn(caller.signal, "addEventListener");
    const remove = vi.spyOn(caller.signal, "removeEventListener");
    await expect(repairLocalCodingAppSessionWithEvidence(caller.signal)).resolves.toMatchObject({
      repaired: true,
    });
    expect(add).toHaveBeenCalledWith("abort", expect.any(Function), { once: true });
    expect(remove).toHaveBeenCalledWith("abort", expect.any(Function));
  });
});

// #3557 review: a failed repair carries the class of its own failed request.
describe("repairLocalCodingAppSessionWithEvidence failure class", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each([
    [
      "an unavailable BFF",
      (): Promise<Response> => Promise.resolve(new Response("{}", { status: 503 })),
      "unavailable",
    ],
    [
      "a transport failure",
      (): Promise<Response> => Promise.reject(new TypeError("Failed to fetch")),
      "unavailable",
    ],
  ] as const)("classifies %s", async (_label, respond, errorKind) => {
    vi.stubGlobal("fetch", vi.fn(respond));

    const repair = await repairLocalCodingAppSessionWithEvidence();

    expect(repair).toMatchObject({ repaired: false, errorKind });
  });
});

// A failed ensure is recorded, not swallowed: the class of the error, never its message.
describe("ensureLocalCodingAppSession failure evidence", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    resetClientDiagnosticWriter();
  });

  // #3557 review: a fetch that rejects before any response still names the request it sent and
  // its closed failure class, so the ensure attempt joins and explains itself in the log.
  it("reports a failed ensure request under its own id, with its closed failure class", async () => {
    const reports: { readonly message: string; readonly meta: ClientDiagnosticMeta | undefined }[] =
      [];
    setClientDiagnosticWriter((message, meta) => {
      reports.push({ message, meta });
    });
    const fetchMock = vi.fn((_path: string, _init: RequestInit): Promise<Response> =>
      Promise.reject(new TypeError("Failed to fetch: secret-host")),
    );
    vi.stubGlobal("fetch", fetchMock);

    await expect(ensureLocalCodingAppSession()).resolves.toBe(false);

    const headers = fetchMock.mock.calls[0]?.[1].headers as Record<string, string>;
    const sentId = headers["X-Keiko-Correlation-Id"];
    expect(sentId).toMatch(/^[A-Za-z0-9._-]{8,128}$/);
    expect(reports).toEqual([
      {
        message: "[keiko] local app session ensure failed: TypeError",
        meta: { correlationId: sentId, errorKind: "unavailable" },
      },
    ]);
  });
});

// #3557 review: a stream's session repair is typed evidence under the stream's failure streak.
describe("repairLocalCodingAppSessionForStream", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    resetClientDiagnosticWriter();
  });

  function captureReports(): {
    readonly message: string;
    readonly meta: ClientDiagnosticMeta | undefined;
  }[] {
    const reports: { readonly message: string; readonly meta: ClientDiagnosticMeta | undefined }[] =
      [];
    setClientDiagnosticWriter((message, meta) => {
      reports.push({ message, meta });
    });
    return reports;
  }

  // #3557 review: the endpoint acknowledges whether or not it issued a cookie, so an acknowledged
  // repair reports nothing yet; the stream reports its recovery once it opens again.
  // #3557 review: an acknowledged repair is reported at once as its own state, so a stream that
  // stays denied still links its streak to the repair request; the recovery waits for the reopen.
  it("reports an acknowledged repair at once, and the recovery only once the stream opens", async () => {
    const reports = captureReports();
    const fetchMock = vi.fn((_path: string, _init: RequestInit) =>
      Promise.resolve(new Response(JSON.stringify({ schemaVersion: "1" }), { status: 200 })),
    );
    vi.stubGlobal("fetch", fetchMock);

    const repair = await repairLocalCodingAppSessionForStream(
      "run-events",
      "ui_stream-streak-0001",
    );

    const headers = fetchMock.mock.calls[0]?.[1].headers as Record<string, string>;
    expect(repair).toEqual({
      acknowledged: true,
      repairCorrelationId: headers["X-Keiko-Correlation-Id"],
    });
    const acknowledged = {
      message: "[keiko] run-events stream session repair: repair-acknowledged",
      meta: {
        correlationId: "ui_stream-streak-0001",
        sessionRepairReport: {
          outcome: "repair-acknowledged",
          repairCorrelationId: repair.repairCorrelationId,
          stream: "run-events",
        },
      },
    };
    expect(reports).toEqual([acknowledged]);

    reportStreamSessionRecovered("run-events", "ui_stream-streak-0001", repair.repairCorrelationId);
    expect(reports).toEqual([
      acknowledged,
      {
        message: "[keiko] run-events stream session repair: stream-repaired",
        meta: {
          correlationId: "ui_stream-streak-0001",
          sessionRepairReport: {
            outcome: "stream-repaired",
            repairCorrelationId: repair.repairCorrelationId,
            stream: "run-events",
          },
        },
      },
    ]);
  });

  it("reports a failed repair with its closed failure class, and the ensure failure itself", async () => {
    const reports = captureReports();
    vi.stubGlobal(
      "fetch",
      vi.fn((): Promise<Response> => Promise.reject(new TypeError("Failed to fetch"))),
    );

    await expect(
      repairLocalCodingAppSessionForStream("shared-event-source", "ui_stream-streak-0002"),
    ).resolves.toMatchObject({ acknowledged: false });

    const [ensure, repair] = reports;
    expect(ensure?.meta).toMatchObject({ errorKind: "unavailable" });
    expect(repair).toEqual({
      message: "[keiko] shared-event-source stream session repair: repair-failed",
      meta: {
        correlationId: "ui_stream-streak-0002",
        sessionRepairReport: {
          outcome: "repair-failed",
          repairCorrelationId: ensure?.meta?.correlationId,
          stream: "shared-event-source",
          errorKind: "unavailable",
        },
      },
    });
  });
});

describe("shared session bootstrap cancellation", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.resetModules();
  });

  it("returns a cancelled first reader while the same bootstrap finishes for another reader", async () => {
    vi.resetModules();
    const owner = await import("./coding-app-session-client");
    let acknowledge: ((response: Response) => void) | undefined;
    const fetchMock = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          acknowledge = resolve;
        }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const caller = new AbortController();
    let rejection: unknown;
    const cancelled = owner
      .codingAppSessionPairingSettled(caller.signal)
      .catch((error: unknown) => {
        rejection = error;
      });
    const surviving = owner.codingAppSessionPairingSettled();
    await vi.waitFor(() => {
      expect(fetchMock).toHaveBeenCalledOnce();
    });
    try {
      caller.abort();
      await vi.waitFor(() => {
        expect(rejection).toBe(caller.signal.reason);
      });
    } finally {
      acknowledge?.(new Response(JSON.stringify({ schemaVersion: "1" }), { status: 200 }));
      await cancelled;
      await expect(surviving).resolves.toBe(true);
    }
    expect(fetchMock).toHaveBeenCalledOnce();
  });
});
