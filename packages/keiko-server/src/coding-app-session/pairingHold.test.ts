import { describe, expect, it } from "vitest";
import { createPairingHold } from "./pairingHold.js";

describe("pairing hold for a run without a sandbox (ADR-0141 D2)", () => {
  it("refuses nothing while no such run was ever held", () => {
    const hold = createPairingHold(() => 1_000);
    expect(hold.held()).toBe(false);
    expect(hold.refuses("req_launcher-initial")).toBe(false);
  });

  it("refuses every proof while a run is held, whenever it was minted", () => {
    const hold = createPairingHold(() => 1_000);
    hold.hold("run-a");
    expect(hold.held()).toBe(true);
    expect(hold.refuses("req_launcher-initial")).toBe(true);
    expect(hold.issueBrowserRequestId()).toBeUndefined();
  });

  it("never redeems a proof minted before the last held run was released", () => {
    const hold = createPairingHold();
    const before = hold.issueBrowserRequestId();
    if (before === undefined) throw new Error("expected a request before the hold");
    hold.hold("run-a");
    hold.release("run-a");
    const after = hold.issueBrowserRequestId();
    if (after === undefined) throw new Error("expected a request after release");
    expect(hold.held()).toBe(false);
    expect(hold.refuses("req_launcher-initial")).toBe(true);
    expect(hold.refuses(before)).toBe(true);
    expect(hold.refuses(after)).toBe(false);
  });

  it("stays held until the last of several runs is released", () => {
    const hold = createPairingHold(() => 1_000);
    hold.hold("run-a");
    hold.hold("run-b");
    hold.release("run-a");
    expect(hold.held()).toBe(true);
    hold.release("run-b");
    expect(hold.held()).toBe(false);
  });

  it("never revives a prior pairing generation when the clock moves backwards", () => {
    let now = 1_000;
    const hold = createPairingHold(() => now);
    hold.hold("first");
    now = 2_000;
    hold.release("first");
    const old = hold.issueBrowserRequestId();
    if (old === undefined) throw new Error("expected a request after the first hold");

    now = 1_500;
    hold.hold("second");
    hold.release("second");
    const fresh = hold.issueBrowserRequestId();
    if (fresh === undefined) throw new Error("expected a request after the second hold");
    expect(hold.refuses(old)).toBe(true);
    expect(hold.refuses(fresh)).toBe(false);
  });

  it("says since when it has been held without a gap", () => {
    let now = 1_000;
    const hold = createPairingHold(() => now);
    expect(hold.heldSinceMs()).toBeUndefined();
    hold.hold("run-a");
    now = 2_000;
    hold.hold("run-b");
    hold.release("run-a");
    expect(hold.heldSinceMs()).toBe(1_000);
    hold.release("run-b");
    expect(hold.heldSinceMs()).toBeUndefined();
    now = 3_000;
    hold.hold("run-c");
    expect(hold.heldSinceMs()).toBe(3_000);
  });

  it("is not touched by the release of a run it never held", () => {
    const hold = createPairingHold(() => 1_000);
    hold.release("run-confined");
    expect(hold.refuses("req_launcher-initial")).toBe(false);
  });
});
