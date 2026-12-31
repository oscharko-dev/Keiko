import { spawnSync } from "node:child_process";

const SYSCTL = "/usr/sbin/sysctl";
const PRESSURE_LEVEL_KEY = "kern.memorystatus_vm_pressure_level";
const READ_TIMEOUT_MS = 1_000;
/** macOS reports 1 for normal, 2 for warn and 4 for critical memory pressure. */
const NORMAL_PRESSURE_LEVEL = 1;
const WARN_PRESSURE_LEVEL = 2;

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

/** A second fixed kernel reading for checkout recovery. Only a new kernel can change it. */
export function readDarwinBootSession(): string | undefined {
  const result = spawnSync(SYSCTL, ["-n", "kern.bootsessionuuid"], {
    encoding: "utf8",
    timeout: READ_TIMEOUT_MS,
    maxBuffer: 1024,
    cwd: "/",
    env: {},
    windowsHide: true,
  });
  return result.status === 0 ? result.stdout.trim() : undefined;
}

export type HostMemoryPressure = "normal" | "pressured" | "critical";

/**
 * What macOS itself says about its memory. spawnSync reports a failed or timed-out read in its
 * status instead of throwing. An unreadable level says nothing: the available-memory budget alone
 * then decides about a start.
 */
export function darwinMemoryPressure(
  read: SysctlRead = () => readSysctl(),
): HostMemoryPressure | undefined {
  const { status, stdout } = read();
  if (status !== 0 || !/^\d+$/u.test(stdout.trim())) return undefined;
  const level = Number(stdout.trim());
  if (level === NORMAL_PRESSURE_LEVEL) return "normal";
  if (level === WARN_PRESSURE_LEVEL) return "pressured";
  return level > WARN_PRESSURE_LEVEL ? "critical" : undefined;
}
