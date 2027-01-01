import type { IncomingMessage } from "node:http";
import { generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ServerLogEvent } from "@oscharko-dev/keiko-activity-log";
import {
  expectActivityLogProof,
  formatActivityLogProofLine,
} from "../../../../tests/support/activity-log-proof.js";
import {
  browserApprovalChallengeText,
  type BrowserApprovalPublicKey,
} from "@oscharko-dev/keiko-contracts/runtime/coding-app-session";
import { CODING_APP_SESSION_PERSON_ACTION_HEADER } from "@oscharko-dev/keiko-contracts/runtime/coding-app-session";
import { createInMemoryUiStore } from "../store/index.js";
import { notePersonAction } from "./appSessionReadAuthority.js";
import { createBrowserApprovalService, type PresentedCookies } from "./browserApproval.js";
import { createSessionRegistry } from "./sessionRegistry.js";
import { createCodingAppSessionChannel } from "./sessionChannel.js";
import { createWindowGrants, windowApprovalId } from "./windowGrants.js";

const ORIGIN = "http://127.0.0.1:1983";
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const stores: ReturnType<typeof createInMemoryUiStore>[] = [];

afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  vi.useRealTimers();
});

function keyPair(): { publicKey: BrowserApprovalPublicKey; privateKey: KeyObject } {
  const pair = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const jwk = pair.publicKey.export({ format: "jwk" });
  if (jwk.x === undefined || jwk.y === undefined) throw new Error("Missing public key");
  return { publicKey: { x: jwk.x, y: jwk.y }, privateKey: pair.privateKey };
}

interface Fixture {
  readonly channel: ReturnType<typeof createCodingAppSessionChannel>;
  readonly registry: ReturnType<typeof createSessionRegistry>;
  readonly browserApproval: ReturnType<typeof createBrowserApprovalService>;
  readonly cookie: string;
  readonly renew: (
    privateKey?: KeyObject,
    origin?: string,
    cookies?: PresentedCookies,
  ) => string | undefined;
  readonly renewalToken: string;
  readonly subjectId: string;
  readonly events: ServerLogEvent[];
}

function fixture(isWorking: () => boolean = (): boolean => false): Fixture {
  vi.useFakeTimers({ now: 1_000_000 });
  const uiStore = createInMemoryUiStore();
  stores.push(uiStore);
  const store = uiStore.browserApprovals;
  if (store === undefined) throw new Error("Missing browser approval store");
  const events: ServerLogEvent[] = [];
  const registry = createSessionRegistry();
  const browserApproval = createBrowserApprovalService({
    registry,
    store,
    isWorking,
    activityLog: { write: (event) => void events.push(event) },
  });
  const channel = createCodingAppSessionChannel({
    registry,
    browserApproval,
    pairingPort: { attest: () => ({ outcome: "approved", principalLabel: "launcher" }) },
  });
  const key = keyPair();
  const attestation = { requestId: "pair-1", issuedAtMs: Date.now(), claim: "a".repeat(64) };
  const paired = channel.pair(attestation, undefined, { key: key.publicKey, origin: ORIGIN });
  if (!paired.paired) throw new Error("Pairing failed");
  const subjectId = windowApprovalId(key.publicKey);
  const renewalToken = paired.windowRenewal?.token ?? "";
  const renew = (
    privateKey: KeyObject = key.privateKey,
    origin = ORIGIN,
    cookies: PresentedCookies = { named: () => renewalToken },
  ): string | undefined => {
    const issued = browserApproval.challenge({ purpose: "renew", subjectId }, origin);
    if (issued.state !== "challenge") return undefined;
    const signature = sign("sha256", Buffer.from(browserApprovalChallengeText(issued.challenge)), {
      key: privateKey,
      dsaEncoding: "ieee-p1363",
    }).toString("base64url");
    const result = browserApproval.prove(
      { challengeId: issued.challenge.challengeId, signature },
      origin,
      undefined,
      cookies,
    );
    return result.state === "active" ? result.mint.cookieToken : undefined;
  };
  return {
    channel,
    registry,
    browserApproval,
    cookie: paired.cookieToken,
    renew,
    renewalToken,
    subjectId,
    events,
  };
}

describe("open window renewal (ADR-0141 D5)", () => {
  it("renews after a 45 minute break, keeping the session id, while the old cookie stays dead", () => {
    const { registry, cookie, renew } = fixture();
    const first = registry.inspect(cookie);
    vi.advanceTimersByTime(45 * MINUTE);
    expect(registry.verify(cookie)).toBeUndefined();

    const renewed = renew();

    expect(renewed).toBeDefined();
    expect(registry.verify(renewed)?.sessionId).toBe(first?.sessionId);
    expect(registry.verify(cookie)).toBeUndefined();
  });

  it("renews after the computer slept, because the wall clock only jumped", () => {
    const { renew } = fixture();
    vi.setSystemTime(Date.now() + 11 * HOUR);
    expect(renew()).toBeDefined();
  });

  it("ends the sampler with the last signed-out window", () => {
    const working = vi.fn(() => false);
    const { channel, cookie, renewalToken } = fixture(working);
    expect(channel.signOut(cookie, undefined, renewalToken)).toBe(true);
    working.mockClear();
    vi.advanceTimersByTime(MINUTE);
    expect(working).not.toHaveBeenCalled();
  });

  it("refuses a late management call before consulting an expired remembered session", () => {
    const { registry, browserApproval } = fixture();
    const remembered = registry.mintForApproval("browser", {
      approvalId: `bra_${"d".repeat(32)}`,
      expiresAtMs: Date.now() + 1,
    });
    const verify = vi.spyOn(registry, "verify");
    const inspect = vi.spyOn(registry, "inspect");
    browserApproval.dispose();
    vi.advanceTimersByTime(MINUTE);
    expect(browserApproval.snapshot(remembered.cookieToken)).toBeUndefined();
    expect(browserApproval.revoke(remembered.cookieToken, "inactive")).toBe(false);
    expect(inspect).not.toHaveBeenCalled();
    expect(verify).not.toHaveBeenCalled();
    inspect.mockRestore();
    verify.mockRestore();
  });

  it("ends renewal on disposal even with a late operation and a late pairing", () => {
    const working = vi.fn(() => false);
    const { browserApproval, channel, renewalToken, events, subjectId } = fixture(working);
    expect(browserApproval.challenge({ subjectId, purpose: "renew" }, ORIGIN).state).toBe(
      "challenge",
    );
    browserApproval.dispose();
    browserApproval.dispose();
    working.mockClear();
    browserApproval.noteUse("late");
    expect(browserApproval.challenge({ subjectId, purpose: "renew" }, ORIGIN).state).toBe(
      "unavailable",
    );
    const paired = channel.pair(
      { requestId: "pair-2", issuedAtMs: Date.now(), claim: "b".repeat(64) },
      undefined,
      { key: keyPair().publicKey, origin: ORIGIN },
      renewalToken,
    );
    expect(paired.paired && paired.windowRenewal !== undefined).toBe(false);
    vi.advanceTimersByTime(2 * MINUTE);
    expect(working).not.toHaveBeenCalled();
    const grants = events.filter((event) => event.op === "coding-app-session.window-grant.state");
    expect(grants.map((event) => event.extra?.state)).toEqual(["granted"]);
  });

  it("does not count the time the computer slept as quiet time", () => {
    const { browserApproval, registry, renew, events } = fixture();
    vi.advanceTimersByTime(HOUR);
    vi.setSystemTime(Date.now() + 30 * HOUR);
    vi.advanceTimersByTime(MINUTE);

    expect(renew()).toBeDefined();
    // What Settings shows is the time still to go, not a moment that passed during the sleep.
    const owner = registry.mint("owner").cookieToken;
    const listed = browserApproval.snapshot(owner)?.approvals[0];
    expect(listed?.expiresAtMs).toBeGreaterThan(Date.now() + 10 * HOUR);
    const skipped = events.filter((event) => event.extra?.state === "sleep-not-counted");
    expect(skipped).toHaveLength(1);
    // One observation spans the sleep and the minute that follows it; two minutes of it count.
    expect(skipped[0]?.extra?.uncountedMs).toBe(30 * HOUR - MINUTE);
    // The waking hours still add up: one hour and two minutes are counted so far.
    vi.advanceTimersByTime(11 * HOUR - 3 * MINUTE);
    expect(renew()).toBeDefined();
    vi.advanceTimersByTime(2 * MINUTE);
    expect(renew()).toBeUndefined();
  });

  it("refuses another key and another origin", () => {
    const { renew } = fixture();
    vi.advanceTimersByTime(45 * MINUTE);
    expect(renew(keyPair().privateKey)).toBeUndefined();
    expect(renew(undefined, "http://127.0.0.1:2000")).toBeUndefined();
  });

  it("ends after 12 quiet hours, and renewing does not count as use", () => {
    const { renew } = fixture();
    for (let hour = 1; hour < 12; hour += 1) {
      vi.advanceTimersByTime(HOUR);
      expect(renew()).toBeDefined();
    }
    vi.advanceTimersByTime(HOUR);
    expect(renew()).toBeUndefined();
  });

  it("starts the quiet time again when the person acts", () => {
    const { browserApproval, registry, cookie, renew } = fixture();
    const sessionId = registry.inspect(cookie)?.sessionId ?? "";
    vi.advanceTimersByTime(20 * MINUTE);
    browserApproval.noteUse(sessionId);
    vi.advanceTimersByTime(12 * HOUR - MINUTE);
    expect(renew()).toBeDefined();
  });

  it("does not go quiet while Keiko works, and counts 12 hours from the end of the work", () => {
    let working = true;
    const { renew } = fixture(() => working);
    vi.advanceTimersByTime(72 * HOUR);
    expect(renew()).toBeDefined();
    working = false;
    vi.advanceTimersByTime(12 * HOUR - 2 * MINUTE);
    expect(renew()).toBeDefined();
    vi.advanceTimersByTime(2 * MINUTE);
    expect(renew()).toBeUndefined();
  });

  it("records a grant and its quiet end without identity or key material", () => {
    const { renew, events, subjectId } = fixture();
    vi.advanceTimersByTime(12 * HOUR);
    expect(renew()).toBeUndefined();
    const lines = events.filter((event) => event.op === "coding-app-session.window-grant.state");
    expect(lines.map((line) => line.extra?.state)).toEqual(["granted", "quiet-limit"]);
    expectActivityLogProof(
      "coding-app-session.window-grant.state.observation",
      formatActivityLogProofLine(lines[1] ?? {}),
    );
    expect(JSON.stringify(lines)).not.toContain(subjectId);
  });

  it("ends at once on sign-out, and then has no sleep left to report", () => {
    const { channel, cookie, renew, events } = fixture();
    expect(channel.signOut(cookie)).toBe(true);
    expect(renew()).toBeUndefined();
    vi.setSystemTime(Date.now() + HOUR);
    expect(renew()).toBeUndefined();
    expect(events.map((event) => event.extra?.state)).not.toContain("sleep-not-counted");
  });

  it("ends at once on revocation, together with its session", () => {
    const { browserApproval, registry, cookie, renew, subjectId } = fixture();
    const owner = registry.mint("owner").cookieToken;
    expect(browserApproval.snapshot(owner)?.approvals.map((a) => a.approvalId)).toContain(
      subjectId,
    );
    expect(browserApproval.revoke(owner, subjectId)).toBe(true);
    expect(registry.verify(cookie)).toBeUndefined();
    expect(renew()).toBeUndefined();
  });

  it("is gone after a restart", () => {
    const first = fixture();
    const second = fixture();
    const issued = second.browserApproval.challenge(
      { purpose: "renew", subjectId: first.subjectId },
      ORIGIN,
    );
    expect(issued.state).toBe("unavailable");
  });
});

describe("what counts as the person and as work", () => {
  const request = (headers: Record<string, string>): IncomingMessage =>
    ({ headers, method: "POST" }) as unknown as IncomingMessage;

  it("lets only a request made during real input restart the quiet time", () => {
    const { channel, registry, cookie, renew } = fixture();
    const sessionId = registry.inspect(cookie)?.sessionId ?? "";
    vi.advanceTimersByTime(HOUR);
    notePersonAction({ codingAppSessionChannel: channel }, request({}), sessionId);
    vi.advanceTimersByTime(11 * HOUR);
    expect(renew()).toBeUndefined();

    const second = fixture();
    const secondId = second.registry.inspect(second.cookie)?.sessionId ?? "";
    vi.advanceTimersByTime(HOUR);
    const acted = request({ [CODING_APP_SESSION_PERSON_ACTION_HEADER]: "1" });
    notePersonAction({ codingAppSessionChannel: second.channel }, acted, secondId);
    vi.advanceTimersByTime(11 * HOUR);
    expect(second.renew()).toBeDefined();
  });

  it("does not count a lease that only holds a session as running work", () => {
    const { registry, cookie } = fixture();
    const release = registry.beginOperation(cookie, { holdOnly: true });
    expect(registry.hasActiveOperation()).toBe(false);
    release?.();
  });

  it("counts a turn until it settles, and its late release spares the renewed session", () => {
    let running = (): boolean => false;
    const { registry, cookie, renew } = fixture(() => running());
    running = (): boolean => registry.hasActiveOperation();
    const release = registry.beginOperation(cookie);
    vi.advanceTimersByTime(12 * HOUR);
    const renewed = renew();
    expect(renewed).toBeDefined();
    expect(registry.hasActiveOperation()).toBe(true);
    release?.();
    expect(registry.hasActiveOperation()).toBe(false);
    vi.advanceTimersByTime(31 * MINUTE);
    expect(registry.verify(renewed)).toBeUndefined();
  });

  it("never lets a stream bound before the break match the renewed session", () => {
    const { channel, registry, cookie, renew } = fixture();
    const before = registry.inspect(cookie);
    vi.advanceTimersByTime(45 * MINUTE);
    renew();
    expect(channel.isSessionLive?.(before?.sessionId ?? "", before?.rotationCount)).toBe(false);
  });

  it("ends the grant when the person signs out after the idle end", () => {
    const { channel, cookie, renew } = fixture();
    vi.advanceTimersByTime(45 * MINUTE);
    channel.signOut(cookie);
    expect(renew()).toBeUndefined();
  });

  it("ignores a forged sign-out for an ended session", () => {
    const { channel, cookie, renew } = fixture();
    vi.advanceTimersByTime(45 * MINUTE);
    channel.signOut(`${cookie.split(".")[0] ?? ""}.forged`);
    expect(renew()).toBeDefined();
  });

  it("goes quiet again after a clock that was ahead is corrected", () => {
    let working = true;
    const { renew } = fixture(() => working);
    const real = Date.now();
    vi.setSystemTime(real + 90 * 24 * HOUR);
    vi.advanceTimersByTime(MINUTE);
    working = false;
    vi.setSystemTime(real + HOUR);
    vi.advanceTimersByTime(13 * HOUR);
    expect(renew()).toBeUndefined();
  });
});

describe("window grant capacity", () => {
  it("drops the least used grant, not the oldest one", () => {
    let now = 1_000;
    const grants = createWindowGrants({ now: () => now, isWorking: () => false, maxGrants: 2 });
    const grant = (approvalId: string): Parameters<typeof grants.add>[0] => ({
      approvalId,
      sessionId: `session-${approvalId}`,
      publicKey: { x: "x", y: "y" },
      origin: ORIGIN,
    });
    grants.add(grant("oldest"));
    now += 1;
    grants.add(grant("idle"));
    now += 1;
    grants.noteUse("session-oldest");
    grants.add(grant("newest"));
    expect(grants.list().map((entry) => entry.approvalId)).toEqual(["oldest", "newest"]);
  });
});

describe("what a copied key or a replaced window cannot do", () => {
  it("renews only for the browser that holds the renewal cookie", () => {
    const { renew, renewalToken } = fixture();
    vi.advanceTimersByTime(HOUR);
    expect(renew(undefined, ORIGIN, { named: () => undefined })).toBeUndefined();
    expect(renew(undefined, ORIGIN, { named: () => `${renewalToken}x` })).toBeUndefined();
    expect(renew()).toBeDefined();
  });

  it("ends the window whose browser pairs again", () => {
    const { channel, renew, renewalToken } = fixture();
    const attestation = { requestId: "pair-2", issuedAtMs: Date.now(), claim: "b".repeat(64) };
    expect(channel.pair(attestation, undefined, undefined, renewalToken).paired).toBe(true);
    vi.advanceTimersByTime(HOUR);
    expect(renew()).toBeUndefined();
  });

  it("ends the window whose browser signs out after its session is gone", () => {
    const { channel, renew, renewalToken } = fixture();
    vi.advanceTimersByTime(HOUR);
    channel.signOut(undefined, undefined, renewalToken);
    expect(renew()).toBeUndefined();
  });

  it("does not start the quiet time again when the clock is set back", () => {
    const { renew } = fixture();
    vi.advanceTimersByTime(6 * HOUR);
    vi.setSystemTime(Date.now() - 5 * HOUR);
    vi.advanceTimersByTime(7 * HOUR);
    expect(renew()).toBeUndefined();
  });
});
