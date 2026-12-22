export type WindowsHostResourceCode = "ENOMEM" | "EMFILE" | "EAGAIN" | "ENFILE";

/** Host exhaustion must stop work even if the operating system never returned a PID. */
export function windowsHostResourcesExhausted(
  error: unknown,
): error is Error & { readonly code: WindowsHostResourceCode } {
  return (
    error instanceof Error &&
    "code" in error &&
    typeof error.code === "string" &&
    ["ENOMEM", "EMFILE", "EAGAIN", "ENFILE"].includes(error.code)
  );
}

/** A launch adapter can throw after creating a child. Require the system call
 * unless the caller observed the failed creation directly. A code alone never
 * proves that a running process was refused by application control. */
export function windowsCreationUnavailable(
  error: unknown,
  evidence: "no-pid" | "spawn-call",
): error is Error & { code: string } {
  if (!(error instanceof Error) || !("code" in error) || typeof error.code !== "string")
    return false;
  if (
    windowsHostResourcesExhausted(error) ||
    error.code.startsWith("ERR_") ||
    error.code === "ABORT_ERR"
  )
    return false;
  const syscall = "syscall" in error ? error.syscall : undefined;
  if (syscall === undefined) return evidence === "no-pid";
  return typeof syscall === "string" && /^spawn(?:Sync)?(?: |$)/u.test(syscall);
}
