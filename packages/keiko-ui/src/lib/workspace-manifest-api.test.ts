import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  WorkspaceManifest,
  WorkspaceRootDescriptor,
  WorkspaceRootRef,
} from "@oscharko-dev/keiko-contracts";
import { markAppSessionChanged } from "./app-session-state";
import {
  fetchWorkspaceManifestAccess,
  fetchWorkspaceManifests,
  focusWorkspaceRoot,
  workspaceManifestEventValue,
  workspaceRootDispatch,
  WORKSPACE_MANIFEST_CHANGED_EVENT,
} from "./workspace-manifest-api";

const pairingSettled = vi.hoisted(() => vi.fn(() => Promise.resolve(false)));
const ensureLocalSession = vi.hoisted(() => vi.fn(() => Promise.resolve(false)));
const notifySessionChanged = vi.hoisted(() => vi.fn());
const sharedRepair = vi.hoisted(() =>
  vi.fn(() => Promise.resolve({ repaired: false, correlationId: "repair-1" })),
);

vi.mock("./coding-app-session-client", () => ({
  notifyCodingAppSessionActiveSince: vi.fn(),
  codingAppSessionPairingSettled: pairingSettled,
  ensureLocalCodingAppSession: ensureLocalSession,
  notifyCodingAppSessionEstablished: notifySessionChanged,
  repairLocalCodingAppSessionWithEvidence: sharedRepair,
}));

function root(rootRef: string, canonicalRoot: string): WorkspaceRootDescriptor {
  return {
    rootRef: rootRef as WorkspaceRootRef,
    canonicalRoot,
    displayName: canonicalRoot.slice(1),
    identityDigest: (rootRef === "root-a" ? "a" : "c").repeat(
      64,
    ) as WorkspaceRootDescriptor["identityDigest"],
    sourceDigest: { outcome: "absent" },
  };
}

function manifest(revision = 1): WorkspaceManifest {
  const roots = [root("root-a", "/repo-a"), root("root-b", "/repo-b")];
  return {
    kind: "workspace-manifest",
    schemaVersion: 1,
    manifestRef: "manifest-a" as WorkspaceManifest["manifestRef"],
    manifestDigest: "b".repeat(64) as WorkspaceManifest["manifestDigest"],
    workspaceId: "workspace-a",
    revision,
    roots,
    focusedRootRef: roots[0]!.rootRef,
  };
}

afterEach(() => {
  // The next test starts in a window whose session was not refused.
  markAppSessionChanged();
  ensureLocalSession.mockReset();
  ensureLocalSession.mockResolvedValue(false);
  notifySessionChanged.mockReset();
  sharedRepair.mockClear();
  vi.unstubAllGlobals();
});

describe("workspace manifest API", () => {
  it("waits for launcher pairing before requesting canonical workspace paths", async () => {
    let releasePairing = (): void => undefined;
    pairingSettled.mockReturnValueOnce(
      new Promise<boolean>((resolve) => {
        releasePairing = (): void => resolve(true);
      }),
    );
    const fetchMock = vi
      .fn()
      .mockResolvedValue(new Response(JSON.stringify({ manifests: [manifest()] })));
    vi.stubGlobal("fetch", fetchMock);

    const request = fetchWorkspaceManifests();
    await Promise.resolve();
    expect(fetchMock).not.toHaveBeenCalled();

    releasePairing();
    await expect(request).resolves.toEqual([manifest()]);
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("preserves the server's explicit unpaired session signal", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockImplementation(() =>
          Promise.resolve(
            new Response(JSON.stringify({ session: "unpaired", manifests: [] }), { status: 200 }),
          ),
        ),
    );

    await expect(fetchWorkspaceManifestAccess()).resolves.toEqual({
      session: "unpaired",
      manifests: [],
    });
    await expect(fetchWorkspaceManifests()).resolves.toEqual([]);
  });

  it("repairs a stale unpaired browser session once and then returns paired manifests", async () => {
    ensureLocalSession.mockResolvedValueOnce(true);
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ session: "unpaired", manifests: [] }), { status: 200 }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ session: "paired", manifests: [manifest()] }), {
          status: 200,
        }),
      );
    vi.stubGlobal("fetch", fetchMock);

    await expect(fetchWorkspaceManifestAccess()).resolves.toEqual({
      session: "paired",
      manifests: [manifest()],
    });
    expect(ensureLocalSession).toHaveBeenCalledOnce();
    expect(notifySessionChanged).toHaveBeenCalledOnce();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  // #4673: an ingress refusal is repaired once by the shared client; the manifest client never
  // starts a second repair for it.
  it("leaves a refused read with the shared client's single repair", async () => {
    const fetchMock = vi.fn(() =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            error: {
              code: "BROWSER_SESSION_REQUIRED",
              message: "Connect a browser to use this route.",
            },
          }),
          { status: 401 },
        ),
      ),
    );
    vi.stubGlobal("fetch", fetchMock);

    await expect(fetchWorkspaceManifestAccess()).resolves.toMatchObject({ session: "unpaired" });
    expect(sharedRepair).toHaveBeenCalledOnce();
    expect(ensureLocalSession).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("carries the server's explicit paired assertion through to the caller", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValue(
          new Response(JSON.stringify({ session: "paired", manifests: [manifest()] })),
        ),
    );

    await expect(fetchWorkspaceManifestAccess()).resolves.toEqual({
      session: "paired",
      manifests: [manifest()],
    });
  });

  // Pairing is an authority input, so it must be ASSERTED, never inferred from silence: a response
  // with no marker resolves to "unknown" and can therefore never be read as a granted pairing.
  // Coercing the absent marker to "paired" let a response the server never marked claim a pairing.
  it("resolves an absent session marker to unknown instead of claiming a pairing", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(new Response(JSON.stringify({ manifests: [manifest()] }))),
    );

    const access = await fetchWorkspaceManifestAccess();
    expect(access.session).toBe("unknown");
    expect(access.session).not.toBe("paired");
    expect(access.manifests).toEqual([manifest()]);
  });

  it("rejects a response whose session marker is neither assertion", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(new Response(JSON.stringify({ session: "maybe", manifests: [] }))),
    );

    await expect(fetchWorkspaceManifestAccess()).rejects.toThrow(/invalid/i);
  });

  it("preserves the server error code and correlation id on a rejected workspace request", async () => {
    const correlationId = "workspace-request-2625";
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            error: {
              code: "WORKSPACE_REVISION_CONFLICT",
              message: "workspace request rejected",
              correlationId,
            },
          }),
          {
            status: 409,
            headers: {
              "Content-Type": "application/json",
              "X-Keiko-Correlation-Id": correlationId,
            },
          },
        ),
      ),
    );

    await expect(fetchWorkspaceManifests()).rejects.toMatchObject({
      code: "WORKSPACE_REVISION_CONFLICT",
      correlationId,
      status: 409,
    });
  });

  it("fails closed with a correlated API error when a rejection is not a BFF envelope", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response("not-json", { status: 502 })));

    await expect(fetchWorkspaceManifests()).rejects.toMatchObject({
      code: "INTERNAL",
      message: "workspace manifest request rejected",
      status: 502,
      correlationId: expect.stringMatching(/^[A-Za-z0-9._-]{8,128}$/),
    });
  });

  it("rejects malformed list entries instead of projecting browser-owned workspace state", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(new Response(JSON.stringify({ manifests: [{}] }))),
    );

    await expect(fetchWorkspaceManifests()).rejects.toThrow("response invalid");
  });

  it("builds a closed dispatch only from an explicit current root", () => {
    const current = manifest();
    expect(workspaceRootDispatch(current, current.roots[1]!.rootRef)).toMatchObject({
      workspaceId: "workspace-a",
      rootRef: "root-b",
      rootIdentityDigest: "c".repeat(64),
      operationClass: "mutating",
    });
    expect(() => workspaceRootDispatch(current, "root-foreign" as WorkspaceRootRef)).toThrow(
      "not a current member",
    );
  });

  it("publishes a validated manifest after a focused-root mutation", async () => {
    const current = manifest();
    const next = { ...manifest(2), focusedRootRef: current.roots[1]!.rootRef };
    const listener = vi.fn();
    window.addEventListener(WORKSPACE_MANIFEST_CHANGED_EVENT, listener);
    const fetchMock = vi
      .fn()
      .mockResolvedValue(new Response(JSON.stringify({ manifest: next }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      focusWorkspaceRoot(current, current.roots[1]!, next.focusedRootRef),
    ).resolves.toEqual(next);
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/workspaces/workspace-a/focus",
      expect.objectContaining({ method: "PUT" }),
    );
    const event = listener.mock.calls[0]?.[0] as Event | undefined;
    expect(event === undefined ? null : workspaceManifestEventValue(event)).toEqual(next);
    window.removeEventListener(WORKSPACE_MANIFEST_CHANGED_EVENT, listener);
  });
});
