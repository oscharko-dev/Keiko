import { onTestFinished, vi } from "vitest";
import type { NativeVerificationStore } from "../coding-runtime/codingRuntimeSnapshotStore.js";
import * as host from "../coding-runtime/nativeCheckOwner.js";

// The old receipt tests inject their process backend. Give that backend a live kernel instance
// as well. A real reopen must retain this reader until its matching release or tree receipt.
export function bindVerificationFixture(
  store: NativeVerificationStore | undefined,
  ...runIds: string[]
): void {
  const pid = 93;
  const owner = { pid, started: "1777777777000123", unique: "414" };
  if (!store?.track) throw new Error("Missing native runtime binding");
  const probe = vi.spyOn(host, "verificationProcesses").mockReturnValue({
    child: (requested) => (requested === pid ? owner : undefined),
    inspect: (stored) =>
      stored.pid === pid && stored.started === owner.started && stored.unique === owner.unique
        ? "live"
        : "uncertain",
  });
  onTestFinished(() => {
    probe.mockRestore();
  });
  for (const id of runIds) store.track(id, pid);
}
