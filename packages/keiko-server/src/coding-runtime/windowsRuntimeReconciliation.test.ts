import { expect, it, vi } from "vitest";
import type { UnguardedProcessEntry } from "./windowsProcessTable.js";
import { reconcileInterruptedWindowsRoot } from "./windowsRuntimeReconciliation.js";

const pid = process.pid + 10;
const root = { pid, parentPid: 1, createdAt: "100" };
const older = { pid: 1, parentPid: 0, createdAt: "50" };
const orphan = { pid: pid + 2, parentPid: pid + 1, createdAt: "110" };

function recovery(
  identity: { readonly pid: number; readonly createdAt?: string },
  ...tables: UnguardedProcessEntry[][]
): {
  readonly killTree: (id: number) => Promise<void>;
  readonly check: () => ReturnType<typeof reconcileInterruptedWindowsRoot>;
} {
  const killTree = vi.fn<(id: number) => Promise<void>>().mockResolvedValue(undefined);
  const host = {
    killTree,
    listProcesses: (): Promise<(typeof tables)[number] | undefined> =>
      Promise.resolve(tables.shift()),
  };
  return { killTree, check: () => reconcileInterruptedWindowsRoot(identity, host) };
}

const reused = { ...orphan, pid: orphan.parentPid, parentPid: 1, createdAt: "120" };

it.each([
  ["a missing parent", [orphan]],
  ["a younger holder of the parent PID", [orphan, reused]],
  ["a process created in the same tick", [{ ...orphan, createdAt: root.createdAt }]],
] as const)("rechecks %s on each start until the list is clear", async (_, rows) => {
  const { check, killTree } = recovery(
    root,
    [older, root],
    [older, ...rows],
    [older, ...rows],
    [older],
  );
  expect(await check()).toBe("stop-unconfirmed");
  expect(await check()).toBe("stop-unconfirmed");
  expect(await check()).toBe("absent");
  expect(killTree).toHaveBeenCalledExactlyOnceWith(pid);
});

it("keeps an absent root's possible child in the check without signalling it", async () => {
  const { check, killTree } = recovery(root, [older, { ...orphan, parentPid: pid }]);
  expect(await check()).toBe("stop-unconfirmed");
  expect(killTree).not.toHaveBeenCalled();
});

it("rechecks a possible direct child when startup saved only a PID", async () => {
  const { check, killTree } = recovery({ pid }, [older, { ...orphan, parentPid: pid }], [older]);
  expect(await check()).toBe("stop-unconfirmed");
  expect(await check()).toBe("absent");
  expect(killTree).not.toHaveBeenCalled();
});

it("clears the note after a reboot even with newly unlinked processes", async () => {
  const killTree = vi.fn<(id: number) => Promise<void>>().mockResolvedValue(undefined);
  const result = await reconcileInterruptedWindowsRoot(
    { ...root, bootTime: "30" },
    {
      listProcesses: () => Promise.resolve([older, orphan]),
      readBootTime: () => "105",
      killTree,
    },
  );
  expect(result).toBe("rebooted");
  expect(killTree).not.toHaveBeenCalled();
});

it("accepts older or unrelated branches after the observed family ends", async () => {
  const { check, killTree } = recovery(
    root,
    [root, older],
    [older, { ...orphan, createdAt: "99" }, { ...orphan, pid: pid + 3, parentPid: 1 }],
  );
  expect(await check()).toBe("stopped");
  expect(killTree).toHaveBeenCalledExactlyOnceWith(pid);
});
