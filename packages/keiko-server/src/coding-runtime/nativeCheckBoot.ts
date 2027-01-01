import {
  reportRuntimeCleanupFailure,
  type RuntimeCleanupContext,
} from "./codingRuntimeReapEvidence.js";
import { readFileSync } from "node:fs";
import { sha256Hex } from "@oscharko-dev/keiko-security";
import { readDarwinBootSession } from "./hostMemoryPressure.js";
import { readWindowsBootEvent } from "./windowsBootEvent.js";
import { readWindowsBootSession } from "./windowsUnguardedRuntime.js";

function kernelIdentity(): string | undefined {
  if (process.platform === "win32") return readWindowsBootSession() ?? readWindowsBootEvent();
  if (process.platform === "linux")
    return readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
  return process.platform === "darwin" ? readDarwinBootSession() : undefined;
}

// A server can restart many times within one kernel session. Never substitute a process id,
// an estimated start date or an expiry when a host refuses the boot probe.
let cached: string | null | undefined;
export function nativeCheckBootDigest(context?: RuntimeCleanupContext): string | null {
  if (cached === undefined) cached = readBootDigest(context);
  return cached;
}

function readBootDigest(context: RuntimeCleanupContext | undefined): string | null {
  try {
    const id = kernelIdentity();
    if (id === undefined) throw new Error("boot-probe-unavailable");
    if (process.platform !== "win32" && !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu.test(id))
      throw new Error("boot-probe-invalid");
    return sha256Hex(id.toLowerCase());
  } catch (error) {
    reportRuntimeCleanupFailure(context, "check-boot", error);
    return null;
  }
}
