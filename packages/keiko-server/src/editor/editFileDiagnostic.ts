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

// The editor bridge also reports transport errors. Keep the closed Node and undici
// values used by the server's deadline and availability classifier intact.
const TRANSPORT_CODES = new Set([
  "ETIMEDOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_CONNECT_TIMEOUT",
  "ECONNABORTED",
  "ECONNREFUSED",
  "ECONNRESET",
  "ENOTFOUND",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "EPIPE",
  "EAI_AGAIN",
  "UND_ERR_SOCKET",
  "UND_ERR_CLOSED",
]);

/** Keep the operation and cause together through a patch wrapper. Never infer them from prose. */
export function editDiagnosticCode(
  operation: string,
  error: unknown,
  fallback: string | undefined,
): string | undefined {
  if (!EDIT_OPERATIONS.has(operation)) return fallback;
  if (fallback !== undefined && TRANSPORT_CODES.has(fallback)) return fallback;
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
