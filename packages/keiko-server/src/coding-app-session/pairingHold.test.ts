import { describe, expect, it } from "vitest";
import { createPairingHold } from "./pairingHold.js";

describe("pairing hold for a run without a sandbox (ADR-0141 D2)", () => {
  it("refuses nothing while no such run was ever held", () => {
    const hold = createPairingHold(() => 1_000);
    expect(hold.held()).toBe(false);
    expect(hold.refuses(1_000)).toBe(false);
  });

  it("refuses every proof while a run is held, whenever it was minted", () => {
    const hold = createPairingHold(() => 1_000);
    hold.hold("run-a");
    expect(hold.held()).toBe(true);
    expect(hold.refuses(1)).toBe(true);
    expect(hold.refuses(5_000)).toBe(true);
  });

  it("never redeems a proof minted before the last held run was released", () => {
    let now = 1_000;
    const hold = createPairingHold(() => now);
    hold.hold("run-a");
    now = 2_000;
    hold.release("run-a");
    expect(hold.held()).toBe(false);
    expect(hold.refuses(1_500)).toBe(true);
    expect(hold.refuses(2_000)).toBe(true);
    expect(hold.refuses(2_001)).toBe(false);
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
    expect(hold.refuses(1)).toBe(false);
  });
});
