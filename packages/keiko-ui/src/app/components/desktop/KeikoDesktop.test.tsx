import type { ReactNode } from "react";
import { render, renderHook, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { encodeCodingAppSessionPairingFragment } from "@oscharko-dev/keiko-contracts/runtime/coding-app-session";
import {
  redeemCodingAppSessionPairingOnBoot,
  useCodingAppSessionRedemptions,
} from "@/lib/coding-app-session-client";
import { reloadIfServerVersionChanged } from "@/lib/server-version-reload";
import { KeikoDesktop } from "./KeikoDesktop";

const replace = vi.fn();

// Navigation retains its real pairing/confirmation path; the browser boot suite owns key renewal.
vi.mock("@/lib/browser-approval-client", () => ({
  createLocalBrowserApprovalClient: vi
    .fn()
    .mockReturnValue({ restore: vi.fn().mockResolvedValue(false) }),
}));

vi.mock("next/navigation", () => ({
  useRouter: (): { replace: typeof replace } => ({ replace }),
}));

vi.mock("./AppShell", () => ({
  AppShell: (): ReactNode => <section aria-label="Mock app shell" />,
}));

// Only the boot entry is mocked; `redeemCodingAppSessionPairingFragment` stays the real
// implementation so the same-document arrival tests below exercise its actual address-bar and
// network effects instead of a recorded mock call (#3390 review).
vi.mock("@/lib/server-version-reload", () => ({
  reloadIfServerVersionChanged: vi.fn(() => Promise.resolve(false)),
}));

vi.mock("@/lib/coding-app-session-client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/coding-app-session-client")>();
  return {
    ...actual,
    redeemCodingAppSessionPairingOnBoot: vi.fn(() => Promise.resolve(false)),
  };
});

const PAIR_PATH = "/api/coding-workbench/app-session/pair";
const LOCAL_SESSION_PATH = "/api/coding-workbench/app-session/local-session";

const PAIRING_FRAGMENT = encodeCodingAppSessionPairingFragment({
  requestId: "desktop-arrival",
  issuedAtMs: 2,
  claim: "d".repeat(64),
});

/** A fragment navigation inside the open tab: the URL changes and `hashchange` fires, but the
 * document is never reloaded, so no boot effect runs again. */
function navigateSameDocument(hash: string): void {
  window.history.replaceState(null, "", `/${hash}`);
  window.dispatchEvent(new HashChangeEvent("hashchange"));
}

describe("KeikoDesktop", () => {
  beforeEach(() => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValue(
          new Response(JSON.stringify({ workspace: { storageId: "a".repeat(64) } })),
        ),
    );
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    replace.mockClear();
    window.history.replaceState(null, "", "/");
  });

  it("mounts the workspace app shell after resolving its data store", async () => {
    render(<KeikoDesktop />);

    expect(await screen.findByRole("region", { name: "Mock app shell" })).toBeInTheDocument();
  });

  function holdBoot(): (paired: boolean) => void {
    let resolvePairing: (paired: boolean) => void = () => undefined;
    vi.mocked(redeemCodingAppSessionPairingOnBoot).mockReturnValue(
      new Promise<boolean>((resolve) => {
        resolvePairing = resolve;
      }),
    );
    return resolvePairing;
  }

  it("waits for a launcher pairing before requesting workspace ownership", async () => {
    window.location.hash = PAIRING_FRAGMENT;
    const resolvePairing = holdBoot();
    try {
      render(<KeikoDesktop />);
      await Promise.resolve();
      expect(globalThis.fetch).not.toHaveBeenCalled();
      expect(screen.queryByRole("region", { name: "Mock app shell" })).not.toBeInTheDocument();

      resolvePairing(true);
      expect(await screen.findByRole("region", { name: "Mock app shell" })).toBeInTheDocument();
      expect(globalThis.fetch).toHaveBeenCalledWith(
        "/api/workspace/state",
        expect.objectContaining({ credentials: "same-origin" }),
      );
    } finally {
      vi.mocked(redeemCodingAppSessionPairingOnBoot).mockResolvedValue(false);
    }
  });

  // A paired browser's shell never waits for the boot's browser inventory, however slow it is.
  it("reads workspace ownership at once when no launcher pairing is pending", async () => {
    holdBoot();
    try {
      render(<KeikoDesktop />);
      expect(await screen.findByRole("region", { name: "Mock app shell" })).toBeInTheDocument();
    } finally {
      vi.mocked(redeemCodingAppSessionPairingOnBoot).mockResolvedValue(false);
    }
  });

  it("reads workspace ownership again after the boot settles a refused first read", async () => {
    const fetchMock = vi.mocked(globalThis.fetch);
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 401 }));
    const resolvePairing = holdBoot();
    try {
      render(<KeikoDesktop />);
      await waitFor(() => {
        expect(fetchMock).toHaveBeenCalledTimes(1);
      });
      expect(screen.queryByRole("region", { name: "Mock app shell" })).not.toBeInTheDocument();

      resolvePairing(true);
      expect(await screen.findByRole("region", { name: "Mock app shell" })).toBeInTheDocument();
      expect(fetchMock).toHaveBeenCalledTimes(2);
    } finally {
      vi.mocked(redeemCodingAppSessionPairingOnBoot).mockResolvedValue(false);
    }
  });

  it("redeems a launcher pairing fragment on boot (#2478)", () => {
    render(<KeikoDesktop />);

    expect(redeemCodingAppSessionPairingOnBoot).toHaveBeenCalled();
  });

  // #3390, rehearsal run-30: the raw history strip does not survive Next's history updater, which
  // re-applies the canonical URL it captured at hydration -- fragment included -- on the next router
  // state change. Only a replace through the router itself moves that canonical URL.
  it("moves the router's canonical URL to the clean location after redeeming a fragment", async () => {
    window.location.hash = encodeCodingAppSessionPairingFragment({
      requestId: "desktop-boot",
      issuedAtMs: 1,
      claim: "c".repeat(64),
    });
    render(<KeikoDesktop />);

    await waitFor(() => {
      expect(replace).toHaveBeenCalledWith("/", { scroll: false });
    });
  });

  it("performs no navigation at all on an ordinary boot without a fragment", async () => {
    render(<KeikoDesktop />);

    await waitFor(() => {
      expect(redeemCodingAppSessionPairingOnBoot).toHaveBeenCalled();
    });
    expect(replace).not.toHaveBeenCalled();
  });

  // #3390, real runs 30 and 32: opening the launcher URL in the tab that already shows the app is
  // a same-document fragment navigation. The boot effect never runs again, so without a hashchange
  // path the attestation was neither redeemed nor stripped and stayed in the address bar. Asserts
  // the real redemption's own effect (the address bar is cleaned) rather than a mocked call.
  it("redeems a pairing fragment that arrives through a same-document navigation", async () => {
    render(<KeikoDesktop />);
    await waitFor(() => {
      expect(redeemCodingAppSessionPairingOnBoot).toHaveBeenCalled();
    });

    navigateSameDocument(PAIRING_FRAGMENT);

    await waitFor(() => {
      expect(window.location.hash).toBe("");
    });
  });

  // #4103 F1: a re-pair after an upgrade arrives in a tab that still runs the previous build. Only a
  // redeemed pairing asks whether the server version changed; the module owns that comparison.
  it("asks for a version reload only after a same-document pairing was redeemed", async () => {
    const fetchMock = vi.fn(() =>
      Promise.resolve(new Response(JSON.stringify({ schemaVersion: "1" }), { status: 200 })),
    );
    vi.stubGlobal("fetch", fetchMock);
    vi.mocked(reloadIfServerVersionChanged).mockClear();
    try {
      render(<KeikoDesktop />);
      await waitFor(() => {
        expect(redeemCodingAppSessionPairingOnBoot).toHaveBeenCalled();
      });
      navigateSameDocument("#main");
      expect(reloadIfServerVersionChanged).not.toHaveBeenCalled();

      navigateSameDocument(PAIRING_FRAGMENT);

      await waitFor(() => {
        expect(reloadIfServerVersionChanged).toHaveBeenCalledOnce();
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("leaves hash changes without a pairing fragment alone", () => {
    render(<KeikoDesktop />);

    navigateSameDocument("#main");

    expect(window.location.hash).toBe("#main");
  });

  it("stops listening for pairing arrivals once unmounted", () => {
    const { unmount } = render(<KeikoDesktop />);
    unmount();

    navigateSameDocument(PAIRING_FRAGMENT);

    expect(window.location.hash).toBe(PAIRING_FRAGMENT);
  });

  // #3390 review: the router's mount effect patches `history.replaceState` to sync external calls
  // into its canonical URL once installed, so a same-document arrival needs no router replace --
  // unlike the boot path above. This drives the real redeemer (only `OnBoot` is mocked) against a
  // stubbed network and fails if the `hashchange` listener is ever removed.
  it("pins the clean address bar and posts the pairing after a same-document arrival (#3390)", async () => {
    const fetchMock = vi.fn((path: string) =>
      Promise.resolve(
        new Response(
          JSON.stringify(
            path === "/api/workspace/state"
              ? { workspace: { storageId: "a".repeat(64) } }
              : { schemaVersion: "1" },
          ),
          { status: 200 },
        ),
      ),
    );
    vi.stubGlobal("fetch", fetchMock);
    try {
      render(<KeikoDesktop />);
      await waitFor(() => {
        expect(redeemCodingAppSessionPairingOnBoot).toHaveBeenCalled();
      });

      navigateSameDocument(PAIRING_FRAGMENT);

      await waitFor(() => {
        expect(window.location.hash).toBe("");
        expect(
          fetchMock.mock.calls.filter(([path]) => path !== "/api/workspace/state"),
        ).toHaveLength(2);
      });
      const calls = (fetchMock.mock.calls as unknown as [string, RequestInit][]).filter(
        ([path]) => path !== "/api/workspace/state",
      );
      expect(calls.map(([path]) => path)).toEqual([PAIR_PATH, LOCAL_SESSION_PATH]);
      expect(calls.map(([, init]) => init.method)).toEqual(["POST", "POST"]);
      expect(replace).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  // F65: after a lane restart the operator re-pairs through a fragment-only launcher link in the tab
  // that shows the app; every read that depends on the session must run again.
  it("re-runs the session reads after a same-document re-pair (F65)", async () => {
    const fetchMock = vi.fn(() =>
      Promise.resolve(new Response(JSON.stringify({ schemaVersion: "1" }), { status: 200 })),
    );
    vi.stubGlobal("fetch", fetchMock);
    try {
      const redemptions = renderHook(() => useCodingAppSessionRedemptions());
      const before = redemptions.result.current;
      render(<KeikoDesktop />);
      await waitFor(() => {
        expect(redeemCodingAppSessionPairingOnBoot).toHaveBeenCalled();
      });

      navigateSameDocument(PAIRING_FRAGMENT);

      await waitFor(() => {
        expect(redemptions.result.current).toBe(before + 1);
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
