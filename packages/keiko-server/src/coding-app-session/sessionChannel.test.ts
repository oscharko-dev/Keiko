import { describe, expect, it, vi } from "vitest";

import {
  CODING_APP_SESSION_CHANNEL_BODY_MAX_CHARS,
  type CodingAppSessionChannelContent,
} from "./channelContract.js";
import { createFakeSessionPairingPort, fakePairingRequestBody } from "./_support.js";
import {
  CODING_APP_SESSION_MAX_LIVE_STREAMS,
  classifyReconnect,
  createCodingAppSessionChannel,
  type CodingAppSessionContentSource,
} from "./sessionChannel.js";
import { createSessionRegistry } from "./sessionRegistry.js";
import { createCodingSafeActivityProjection } from "../coding-runtime/codingSafeActivityProjection.js";

const CANARY: CodingAppSessionChannelContent = {
  kind: "probe",
  body: "bounded-canary-payload",
};

function liveSource(initial = CANARY): {
  readonly source: CodingAppSessionContentSource;
  readonly emit: (content: CodingAppSessionChannelContent | null) => void;
  readonly subscribers: () => number;
} {
  let current: CodingAppSessionChannelContent | null = initial;
  const listeners = new Set<(content: CodingAppSessionChannelContent | null) => void>();
  return {
    source: {
      contentFor: () => current,
      subscribeContent: (listener): { readonly admitted: boolean; readonly detach: () => void } => {
        listeners.add(listener);
        return { admitted: true, detach: (): void => void listeners.delete(listener) };
      },
    },
    emit: (content): void => {
      current = content;
      for (const listener of listeners) listener(content);
    },
    subscribers: (): number => listeners.size,
  };
}

function pairedChannel(contentSource?: CodingAppSessionContentSource): {
  readonly channel: ReturnType<typeof createCodingAppSessionChannel>;
  readonly cookieToken: string;
} {
  const channel = createCodingAppSessionChannel({
    registry: createSessionRegistry(),
    pairingPort: createFakeSessionPairingPort(),
    ...(contentSource ? { contentSource } : {}),
  });
  const result = channel.pair(fakePairingRequestBody());
  if (!result.paired) throw new Error("expected pairing to succeed");
  return { channel, cookieToken: result.cookieToken };
}

describe("createCodingAppSessionChannel", () => {
  it("exposes scoped operation protection only for valid paired authority", () => {
    const { channel, cookieToken } = pairedChannel();
    expect(channel.beginOperation(undefined)).toBeUndefined();
    expect(channel.beginOperation("invalid")).toBeUndefined();
    const release = channel.beginOperation(cookieToken);
    expect(release).toBeDefined();
    release?.();
    release?.();
    expect(channel.verifySession(cookieToken)).toBeDefined();
    expect(channel.signOut(cookieToken)).toBe(true);
    expect(channel.beginOperation(cookieToken)).toBeUndefined();
  });

  it("cannot pair without a pairing authority (fail closed)", () => {
    const channel = createCodingAppSessionChannel({ registry: createSessionRegistry() });
    expect(channel.pair(fakePairingRequestBody())).toEqual({
      paired: false,
      reason: "authority-unavailable",
    });
    expect(channel.ensureLocalSession(undefined)).toEqual({
      status: "unavailable",
      reason: "proof-missing",
    });
    expect(channel.sessionCount()).toBe(0);
  });

  it("never mints authority from a missing or forged cookie even when launcher authority exists", () => {
    const channel = createCodingAppSessionChannel({
      registry: createSessionRegistry(),
      pairingPort: createFakeSessionPairingPort(),
    });
    expect(channel.ensureLocalSession(undefined)).toEqual({
      status: "unavailable",
      reason: "proof-missing",
    });
    expect(channel.ensureLocalSession("sess_000000000000000000000000.forged")).toEqual({
      status: "unavailable",
      reason: "session-unregistered",
    });
    expect(channel.sessionCount()).toBe(0);
    const paired = channel.pair(fakePairingRequestBody());
    if (!paired.paired) throw new TypeError("expected launcher pairing");
    expect(channel.ensureLocalSession(paired.cookieToken)).toMatchObject({ status: "active" });
    expect(channel.sessionCount()).toBe(1);
    channel.signOut(paired.cookieToken);
    expect(channel.ensureLocalSession(paired.cookieToken)).toEqual({
      status: "unavailable",
      reason: "session-unregistered",
    });
    expect(channel.sessionCount()).toBe(0);
  });

  it("does not pair when the authority denies a well-formed attestation", () => {
    const channel = createCodingAppSessionChannel({
      registry: createSessionRegistry(),
      pairingPort: createFakeSessionPairingPort({ shouldApprove: () => false }),
    });
    expect(channel.pair(fakePairingRequestBody())).toEqual({
      paired: false,
      reason: "claim-mismatch",
    });
    expect(channel.sessionCount()).toBe(0);
  });

  it("denies a malformed attestation even with an authority present", () => {
    const channel = createCodingAppSessionChannel({
      registry: createSessionRegistry(),
      pairingPort: createFakeSessionPairingPort(),
    });
    expect(channel.pair({ requestId: "bad id!", issuedAtMs: -1, claim: "" })).toEqual({
      paired: false,
      reason: "malformed",
    });
  });

  it("serves content-free to an unpaired reader", () => {
    const { channel } = pairedChannel(createStatic(CANARY));
    expect(channel.snapshot(undefined).content).toBeNull();
    expect(channel.snapshot("sess_deadbeefdeadbeefdeadbeef.forged").content).toBeNull();
  });

  it("serves content-free to a paired reader when no content source is wired", () => {
    const { channel, cookieToken } = pairedChannel();
    expect(channel.snapshot(cookieToken).content).toBeNull();
  });

  it("serves the bounded payload to a paired reader with a content source", () => {
    const { channel, cookieToken } = pairedChannel(createStatic(CANARY));
    expect(channel.snapshot(cookieToken).content).toEqual(CANARY);
  });

  it("fails closed to content-free when the content source exceeds the bound", () => {
    const oversize = {
      kind: "probe",
      body: "x".repeat(CODING_APP_SESSION_CHANNEL_BODY_MAX_CHARS + 1),
    };
    const { channel, cookieToken } = pairedChannel(createStatic(oversize));
    expect(channel.snapshot(cookieToken).content).toBeNull();
  });

  it("unpaired and paired-without-content reads are byte-identical (no oracle)", () => {
    const { channel: withContent, cookieToken } = pairedChannel(createStatic(CANARY));
    const unpaired = JSON.stringify(withContent.snapshot(undefined));
    const { channel: noContent, cookieToken: token2 } = pairedChannel();
    expect(JSON.stringify(noContent.snapshot(token2))).toBe(unpaired);
    expect(withContent.snapshot(cookieToken).content).not.toBeNull();
  });

  it("rotation cuts access for the prior cookie and grants it to the new one", () => {
    const { channel, cookieToken } = pairedChannel(createStatic(CANARY));
    const rotated = channel.rotate(cookieToken);
    expect(rotated.rotated).toBe(true);
    expect(channel.snapshot(cookieToken).content).toBeNull();
    if (rotated.rotated) expect(channel.snapshot(rotated.cookieToken).content).toEqual(CANARY);
  });

  it("sign-out revokes the session and reports it once", () => {
    const { channel, cookieToken } = pairedChannel(createStatic(CANARY));
    expect(channel.signOut(cookieToken)).toBe(true);
    expect(channel.snapshot(cookieToken).content).toBeNull();
    expect(channel.sessionCount()).toBe(0);
    // Nothing is left to revoke, so a caller records no second sign-out.
    expect(channel.signOut(cookieToken)).toBe(false);
  });

  it("a sign-out after the time ran out is still a decision against keeping anything", () => {
    let now = 1_000;
    const channel = createCodingAppSessionChannel({
      registry: createSessionRegistry({ now: () => now, idleTtlMs: 100 }),
      pairingPort: createFakeSessionPairingPort(),
    });
    const paired = channel.pair(fakePairingRequestBody());
    if (!paired.paired) throw new Error("expected pairing to succeed");
    const sessionId = paired.cookieToken.split(".")[0] ?? "";
    now = 1_100;
    expect(channel.isSessionLive?.(sessionId, 0)).toBe(false);
    expect(channel.sessionRanOut?.(sessionId, 0)).toBe(true);
    expect(channel.signOut(paired.cookieToken)).toBe(false);
    expect(channel.sessionRanOut?.(sessionId, 0)).toBe(false);
  });

  it("streams bounded updates and detaches when rotation invalidates the original cookie", () => {
    const live = liveSource();
    const { channel, cookieToken } = pairedChannel(live.source);
    const snapshots: string[] = [];
    const subscription = channel.subscribe(cookieToken, (snapshot) => {
      snapshots.push(JSON.stringify(snapshot));
      return true;
    });
    expect(subscription.live).toBe(true);
    expect(subscription.snapshot.content).toEqual(CANARY);
    live.emit({ kind: "probe", body: "second" });
    expect(snapshots.at(-1)).toContain("second");
    channel.rotate(cookieToken);
    live.emit(CANARY);
    expect(snapshots.at(-1)).toContain('"content":null');
    expect(live.subscribers()).toBe(0);
  });

  it("uses passive stream inspection so server updates never extend idle expiry", () => {
    let now = 1_000;
    const registry = createSessionRegistry({
      now: () => now,
      idleTtlMs: 100,
      absoluteTtlMs: 1_000,
    });
    const live = liveSource();
    const channel = createCodingAppSessionChannel({
      registry,
      pairingPort: createFakeSessionPairingPort(),
      contentSource: live.source,
    });
    const paired = channel.pair(fakePairingRequestBody());
    if (!paired.paired) throw new Error("expected pairing");
    const snapshots: string[] = [];
    channel.subscribe(paired.cookieToken, (snapshot) => {
      snapshots.push(JSON.stringify(snapshot));
      return true;
    });
    now += 80;
    live.emit(CANARY);
    now += 21;
    live.emit(CANARY);
    expect(snapshots.at(-1)).toContain('"content":null');
    expect(live.subscribers()).toBe(0);
  });

  it("reads a sent picture for a live session only and never extends its idle expiry", () => {
    let now = 1_000;
    const picture = {
      schemaVersion: "1",
      runId: "run-1",
      messageId: "msg-1",
      index: 0,
      mime: "image/png",
      base64: "iVBORw0KGgo=",
    } as const;
    const channel = createCodingAppSessionChannel({
      registry: createSessionRegistry({ now: () => now, idleTtlMs: 100, absoluteTtlMs: 1_000 }),
      pairingPort: createFakeSessionPairingPort(),
      contentSource: { contentFor: () => null, sentPictureFor: () => picture },
    });
    const paired = channel.pair(fakePairingRequestBody());
    if (!paired.paired) throw new Error("expected pairing");
    const read = (token: string): unknown =>
      channel.sentPicture(token, { runId: "run-1", messageId: "msg-1", index: 0 }).picture;
    expect(read("forged")).toBeNull();
    now += 80;
    expect(read(paired.cookieToken)).toEqual(picture);
    now += 21;
    expect(read(paired.cookieToken)).toBeNull();
  });

  it("rejects excess live streams before allocating a source subscription", () => {
    const live = liveSource();
    const { channel, cookieToken } = pairedChannel(live.source);
    const subscriptions = Array.from({ length: CODING_APP_SESSION_MAX_LIVE_STREAMS }, () =>
      channel.subscribe(cookieToken, () => true),
    );
    expect(subscriptions.every(({ live: accepted }) => accepted)).toBe(true);
    expect(live.subscribers()).toBe(CODING_APP_SESSION_MAX_LIVE_STREAMS);

    const excess = channel.subscribe(cookieToken, () => true);

    expect(excess.live).toBe(false);
    expect(live.subscribers()).toBe(CODING_APP_SESSION_MAX_LIVE_STREAMS);
    for (const subscription of subscriptions) subscription.detach();
    expect(live.subscribers()).toBe(0);
  });

  it("gives the admission back when a source throws while it subscribes", () => {
    const live = liveSource();
    let failing = true;
    const source: CodingAppSessionContentSource = {
      contentFor: live.source.contentFor,
      subscribeContent: (listener) => {
        if (failing) throw new Error("controlled subscribe fault");
        return (
          live.source.subscribeContent?.(listener) ?? { admitted: false, detach: () => undefined }
        );
      },
    };
    const { channel, cookieToken } = pairedChannel(source);
    for (let attempt = 0; attempt < CODING_APP_SESSION_MAX_LIVE_STREAMS; attempt += 1) {
      expect(() => channel.subscribe(cookieToken, () => true)).toThrow(
        "controlled subscribe fault",
      );
    }
    failing = false;
    const subscription = channel.subscribe(cookieToken, () => true);
    expect(subscription.live).toBe(true);
    subscription.detach();
  });

  it("releases admission when a source synchronously closes a subscription", () => {
    let synchronousClose = true;
    let detached = 0;
    const source: CodingAppSessionContentSource = {
      contentFor: () => CANARY,
      subscribeContent: (listener) => {
        if (synchronousClose) {
          synchronousClose = false;
          listener(null);
        }
        return {
          admitted: true,
          detach: (): void => {
            detached += 1;
          },
        };
      },
    };
    const { channel, cookieToken } = pairedChannel(source);

    expect(channel.subscribe(cookieToken, () => false).live).toBe(false);
    const subscriptions = Array.from({ length: CODING_APP_SESSION_MAX_LIVE_STREAMS }, () =>
      channel.subscribe(cookieToken, () => true),
    );

    expect(subscriptions.every(({ live }) => live)).toBe(true);
    expect(detached).toBe(1);
    for (const subscription of subscriptions) subscription.detach();
  });

  it("detaches a throwing stream listener and releases its interval and admission slot", () => {
    vi.useFakeTimers();
    try {
      const live = liveSource();
      const { channel, cookieToken } = pairedChannel(live.source);
      const throwing = vi.fn(() => {
        throw new Error("stream-listener-failure");
      });
      expect(channel.subscribe(cookieToken, throwing).live).toBe(true);

      expect(() => {
        live.emit(CANARY);
      }).not.toThrow();
      expect(live.subscribers()).toBe(0);
      vi.advanceTimersByTime(5_000);
      expect(throwing).toHaveBeenCalledOnce();

      const replacements = Array.from({ length: CODING_APP_SESSION_MAX_LIVE_STREAMS }, () =>
        channel.subscribe(cookieToken, () => true),
      );
      expect(replacements.every(({ live: admitted }) => admitted)).toBe(true);
      for (const replacement of replacements) replacement.detach();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps unavailable recovery live and releases the stream slot on feed expiry", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-18T17:00:00.000Z"));
    try {
      const projection = createCodingSafeActivityProjection({ ttlMs: 100 });
      const open = (runId: string): void => {
        projection.open({
          runId,
          workspaceId: "workspace-safe-activity",
          authorityExpiresAt: "2026-07-18T18:00:00.000Z",
          workspaceIsCurrent: () => true,
        });
      };
      open("run-safe-activity-1");
      const { channel, cookieToken } = pairedChannel({
        contentFor: () => projection.currentContent(),
        subscribeContent: (listener) => projection.subscribeContent(listener),
      });
      const snapshots: string[] = [];
      const subscription = channel.subscribe(cookieToken, (snapshot) => {
        snapshots.push(JSON.stringify(snapshot));
        return snapshot.content !== null;
      });

      projection.markUnavailable("run-safe-activity-1");
      open("run-safe-activity-2");
      expect(snapshots.at(-2)).toContain('"availability":"unavailable"');
      expect(snapshots.at(-1)).toContain('"availability":"available"');
      projection.markUnavailable("run-safe-activity-2");
      vi.advanceTimersByTime(101);
      expect(snapshots.at(-1)).toContain('"content":null');

      open("run-safe-activity-3");
      const replacements = Array.from({ length: CODING_APP_SESSION_MAX_LIVE_STREAMS }, () =>
        channel.subscribe(cookieToken, () => true),
      );
      expect(replacements.every(({ live }) => live)).toBe(true);
      subscription.detach();
      for (const replacement of replacements) replacement.detach();
    } finally {
      vi.useRealTimers();
    }
  });

  it("rotate and sign-out on an unpaired cookie are safe no-ops", () => {
    const channel = createCodingAppSessionChannel({
      registry: createSessionRegistry(),
      pairingPort: createFakeSessionPairingPort(),
    });
    expect(channel.rotate(undefined)).toEqual({ rotated: false });
    expect(channel.signOut(undefined)).toBe(false);
    expect(channel.signOut("")).toBe(false);
    expect(channel.signOut("sess_000000000000000000000000.wrong")).toBe(false);
  });

  // #2478: verifySession is the read-authority primitive the W1.5 route guard enforces with.
  it("verifySession grants only a live cookie and nothing after revocation or rotation", () => {
    const { channel, cookieToken } = pairedChannel();
    expect(channel.verifySession(cookieToken)?.principalLabel).toBe("test-operator");
    expect(channel.verifySession(undefined)).toBeUndefined();
    expect(channel.verifySession("sess_000000000000000000000000.wrong")).toBeUndefined();
    const rotated = channel.rotate(cookieToken);
    expect(rotated.rotated).toBe(true);
    expect(channel.verifySession(cookieToken)).toBeUndefined();
    if (rotated.rotated) {
      channel.signOut(rotated.cookieToken);
      expect(channel.verifySession(rotated.cookieToken)).toBeUndefined();
    }
  });
});

function createStatic(content: CodingAppSessionChannelContent): CodingAppSessionContentSource {
  return { contentFor: () => content };
}

function rotationExpiryChannel(): {
  readonly registry: ReturnType<typeof createSessionRegistry>;
  readonly channel: ReturnType<typeof createCodingAppSessionChannel>;
  readonly token: string;
  readonly setNow: (value: number) => void;
} {
  let now = 0;
  const registry = createSessionRegistry({
    now: () => now,
    idleTtlMs: 1_000_000,
    absoluteTtlMs: 500_000,
  });
  const channel = createCodingAppSessionChannel({
    registry,
    pairingPort: createFakeSessionPairingPort(),
    contentSource: createStatic(CANARY),
  });
  const paired = channel.pair(fakePairingRequestBody());
  if (!paired.paired) throw new TypeError("Synthetic approved pairing must succeed");
  return {
    channel,
    registry,
    token: paired.cookieToken,
    setNow: (value: number): void => {
      now = value;
    },
  };
}
it("rotation cannot extend the original absolute authority lifetime", () => {
  const fixture = rotationExpiryChannel();
  fixture.setNow(450_000);
  const rotated = fixture.channel.rotate(fixture.token);
  expect(rotated.rotated).toBe(true);
  if (!rotated.rotated) throw new TypeError("Valid rotation must succeed");
  expect(fixture.channel.snapshot(fixture.token).content).toBeNull();
  expect(fixture.channel.snapshot(rotated.cookieToken).content).toEqual(CANARY);
  fixture.setNow(500_001);
  expect(fixture.channel.snapshot(rotated.cookieToken).content).toBeNull();
});
it("rotation cookie repair exposes only the original remaining lifetime", () => {
  const fixture = rotationExpiryChannel();
  fixture.setNow(450_000);
  const rotated = fixture.channel.rotate(fixture.token);
  if (!rotated.rotated) throw new TypeError("Valid rotation must succeed");
  expect(fixture.channel.ensureLocalSession(rotated.cookieToken)).toEqual({
    status: "active",
    maxAgeSeconds: 50,
  });
});
it("rotation still replaces a valid bearer and denies expired or revoked authority", () => {
  const fixture = rotationExpiryChannel();
  fixture.setNow(100_000);
  const rotated = fixture.channel.rotate(fixture.token);
  expect(rotated.rotated).toBe(true);
  expect(fixture.channel.snapshot(fixture.token).content).toBeNull();
  if (!rotated.rotated) throw new TypeError("Valid rotation must succeed");
  expect(fixture.channel.snapshot(rotated.cookieToken).content).toEqual(CANARY);
  fixture.channel.signOut(rotated.cookieToken);
  expect(fixture.channel.rotate(rotated.cookieToken)).toEqual({ rotated: false });
  const expired = rotationExpiryChannel();
  expired.setNow(500_001);
  expect(expired.channel.rotate(expired.token)).toEqual({ rotated: false });
});

it("rotation stops the replacement stream at the original absolute deadline", () => {
  let now = 0;
  const live = liveSource();
  const channel = createCodingAppSessionChannel({
    registry: createSessionRegistry({
      now: () => now,
      idleTtlMs: 1_000_000,
      absoluteTtlMs: 500_000,
    }),
    pairingPort: createFakeSessionPairingPort(),
    contentSource: live.source,
  });
  const paired = channel.pair(fakePairingRequestBody());
  if (!paired.paired) throw new TypeError("Synthetic approved pairing must succeed");
  now = 450_000;
  const rotated = channel.rotate(paired.cookieToken);
  if (!rotated.rotated) throw new TypeError("Valid rotation must succeed");
  const snapshots: unknown[] = [];
  const subscription = channel.subscribe(rotated.cookieToken, (snapshot) => {
    snapshots.push(snapshot.content);
    return true;
  });
  try {
    expect(subscription.live).toBe(true);
    expect(subscription.snapshot.content).toEqual(CANARY);
    now = 500_001;
    live.emit(CANARY);
    expect(snapshots.at(-1)).toBeNull();
    expect(live.subscribers()).toBe(0);
  } finally {
    subscription.detach();
  }
});

it("refuses subsecond rotation before replacing the valid original secret", () => {
  const fixture = rotationExpiryChannel();
  fixture.setNow(499_001);
  expect(fixture.channel.rotate(fixture.token)).toEqual({ rotated: false });
  expect(fixture.channel.snapshot(fixture.token).content).toEqual(CANARY);
});

it("allows rotation with exactly one full second of original authority", () => {
  const fixture = rotationExpiryChannel();
  fixture.setNow(499_000);
  expect(fixture.channel.rotate(fixture.token)).toMatchObject({ rotated: true, maxAgeSeconds: 1 });
});

it("revokes a replacement that loses its last full second during rotation", () => {
  const fixture = rotationExpiryChannel();
  fixture.setNow(499_000);
  const rotate = fixture.registry.rotate;
  let replacement: string | undefined;
  vi.spyOn(fixture.registry, "rotate").mockImplementation((sessionId) => {
    const mint = rotate(sessionId);
    replacement = mint?.cookieToken;
    fixture.setNow(499_001);
    return mint;
  });
  expect(fixture.channel.rotate(fixture.token)).toEqual({ rotated: false });
  expect(fixture.channel.snapshot(replacement).content).toBeNull();
});

describe("classifyReconnect (#4370)", () => {
  it("labels what happened to the credential the browser presented", () => {
    expect(classifyReconnect({ presented: "absent" })).toBe("no-credential");
    expect(classifyReconnect({ presented: "malformed" })).toBe("no-credential");
    expect(classifyReconnect({ presented: "valid" })).toBe("live-credential");
    expect(classifyReconnect({ presented: "ended" })).toBe("ended-credential");
    expect(classifyReconnect({ presented: "unknown" })).toBe("after-restart");
  });

  it("labels a second tab after a restart as after-restart, not as a replaced credential", () => {
    const channel = createCodingAppSessionChannel({
      registry: createSessionRegistry(),
      pairingPort: createFakeSessionPairingPort(),
    });
    const foreign = `sess_${"d".repeat(24)}.secret`;
    const first = channel.pair(fakePairingRequestBody(), foreign);
    const second = channel.pair(fakePairingRequestBody(), `sess_${"e".repeat(24)}.secret`);
    expect(first.paired && first.reconnect).toBe("after-restart");
    // The process has issued a session by now; the second tab's credential is still from before.
    expect(second.paired && second.reconnect).toBe("after-restart");
  });

  it("labels an idle-expired credential as ended, the case of the 2026-11-08 incident", () => {
    let now = 0;
    const registry = createSessionRegistry({ now: () => now, idleTtlMs: 100 });
    const channel = createCodingAppSessionChannel({
      registry,
      pairingPort: createFakeSessionPairingPort(),
    });
    const own = registry.mint("own");
    now = 101;
    const paired = channel.pair(fakePairingRequestBody(), own.cookieToken);
    expect(paired.paired && paired.reconnect).toBe("ended-credential");
  });

  it("labels a held valid session, and no credential at all", () => {
    const registry = createSessionRegistry();
    const channel = createCodingAppSessionChannel({
      registry,
      pairingPort: createFakeSessionPairingPort(),
    });
    const own = registry.mint("own");
    const live = channel.pair(fakePairingRequestBody(), own.cookieToken);
    const none = channel.pair(fakePairingRequestBody());
    expect(live.paired && live.reconnect).toBe("live-credential");
    expect(none.paired && none.reconnect).toBe("no-credential");
  });
});
