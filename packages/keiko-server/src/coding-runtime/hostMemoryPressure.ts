import { spawnSync } from "node:child_process";

const SYSCTL = "/usr/sbin/sysctl";
const PRESSURE_LEVEL_KEY = "kern.memorystatus_vm_pressure_level";
const READ_TIMEOUT_MS = 1_000;
/** macOS reports 1 for normal, 2 for warn and 4 for critical memory pressure. */
const NORMAL_PRESSURE_LEVEL = 1;

interface SysctlReading {
  readonly status: number | null;
  readonly stdout: string;
}
type SysctlRead = () => SysctlReading;
type SysctlSpawn = (
  command: string,
  args: readonly string[],
  options: { readonly encoding: "utf8"; readonly timeout: number; readonly windowsHide: true },
) => { readonly status: number | null; readonly stdout: string | null | undefined };

/** One fixed command: an absolute path and a fixed key, no shell, no input. */
export function readSysctl(spawn: SysctlSpawn = spawnSync): SysctlReading {
  const result = spawn(SYSCTL, ["-n", PRESSURE_LEVEL_KEY], {
    encoding: "utf8",
    timeout: READ_TIMEOUT_MS,
    windowsHide: true,
  });
  return { status: result.status, stdout: typeof result.stdout === "string" ? result.stdout : "" };
}

/**
 * True only while macOS itself reports warn or critical memory pressure. spawnSync reports a failed
 * or timed-out read in its status instead of throwing. An unreadable level is not pressure: the available-memory budget still holds a start on a host that is really short.
 */
export function darwinMemoryPressured(read: SysctlRead = () => readSysctl()): boolean {
  const { status, stdout } = read();
  if (status !== 0) return false;
  const level = Number.parseInt(stdout.trim(), 10);
  return Number.isSafeInteger(level) && level > NORMAL_PRESSURE_LEVEL;
}
