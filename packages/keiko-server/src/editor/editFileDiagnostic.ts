import { safeProperty } from "@oscharko-dev/keiko-activity-log";

const EDIT_OPERATIONS = new Set([
  "editor.agent.applyChangeset",
  "editor.agent.applyPatch",
  "coding-runtime.editor-changeset",
]);

const FILE_CALLS = new Set([
  "access",
  "chmod",
  "close",
  "copyfile",
  "faccessat",
  "fchmod",
  "fdatasync",
  "fstat",
  "fsync",
  "ftruncate",
  "link",
  "lstat",
  "mkdir",
  "open",
  "read",
  "readdir",
  "readlink",
  "realpath",
  "rename",
  "rmdir",
  "stat",
  "truncate",
  "unlink",
  "write",
  "writev",
]);
const FILE_CODES = new Set([
  "EACCES",
  "EBUSY",
  "EBADF",
  "EDQUOT",
  "EEXIST",
  "EFBIG",
  "EINVAL",
  "EINTR",
  "EIO",
  "EISDIR",
  "ELOOP",
  "EMFILE",
  "ENAMETOOLONG",
  "ENFILE",
  "ENODEV",
  "ENOENT",
  "ENOSPC",
  "ENOTDIR",
  "ENOTEMPTY",
  "ENOTSUP",
  "EPERM",
  "EROFS",
  "ETXTBSY",
  "EXDEV",
]);

/** Keep the operation and cause together through a patch wrapper. Never infer them from prose. */
export function editDiagnosticCode(
  operation: string,
  error: unknown,
  fallback: string | undefined,
): string | undefined {
  if (!EDIT_OPERATIONS.has(operation)) return fallback;
  // These codes already determine the event's timeout or availability classification.
  if (fallback === "ETIMEDOUT" || fallback === "EPIPE") return fallback;
  let current = error;
  for (let depth = 0; depth <= 5 && current !== undefined; depth += 1) {
    const code = safeProperty(current, "code");
    if (typeof code === "string" && FILE_CODES.has(code)) {
      const syscall = safeProperty(current, "syscall");
      return typeof syscall === "string" && FILE_CALLS.has(syscall) ? `${syscall}.${code}` : code;
    }
    current = safeProperty(current, "cause");
  }
  return undefined;
}
