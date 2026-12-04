import { describe, expect, it, vi } from "vitest";
import { isServerInstanceId } from "@oscharko-dev/keiko-contracts/runtime/diagnostics";
import { SERVER_INSTANCE_ID } from "./server-instance.js";

describe("server instance identity (#4370)", () => {
  it("is a random 128-bit value that is stable within one process", async () => {
    expect(isServerInstanceId(SERVER_INSTANCE_ID)).toBe(true);
    // Both reads come from the current module registry, so the comparison holds whichever test
    // ran first: the restart test below replaces the registry the static import was taken from.
    const first = await import("./server-instance.js");
    const again = await import("./server-instance.js");
    expect(isServerInstanceId(first.SERVER_INSTANCE_ID)).toBe(true);
    expect(again.SERVER_INSTANCE_ID).toBe(first.SERVER_INSTANCE_ID);
  });

  it("differs after a restart, which is a fresh module evaluation", async () => {
    const before = await import("./server-instance.js");
    vi.resetModules();
    const restarted = await import("./server-instance.js");
    expect(isServerInstanceId(restarted.SERVER_INSTANCE_ID)).toBe(true);
    expect(restarted.SERVER_INSTANCE_ID).not.toBe(before.SERVER_INSTANCE_ID);
  });
});
