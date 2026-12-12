// Reads the operator capability a running UI published for `keiko task-workspace` (#4673). The file
// sits in the state directory, so it is read through the shared owner-private reader (regular,
// single-link, owner-only on POSIX and Windows, bounded) and accepted only in its one schema.
import { join } from "node:path";
import {
  OPERATOR_CAPABILITY_FILE_MAX_BYTES,
  OPERATOR_CAPABILITY_SCHEMA_VERSION,
  operatorCapabilityFileName,
} from "@oscharko-dev/keiko-contracts/runtime/coding-app-session";
import {
  OwnerPrivateFileError,
  readOwnerPrivateFile,
} from "@oscharko-dev/keiko-security/owner-private-file";

const OPERATOR_CAPABILITY_TOKEN = /^[A-Za-z0-9_-]{43}$/u;

export type OperatorCapabilityCustodyReason =
  | "link"
  | "not-regular"
  | "not-owner-private"
  | "too-large"
  | "unsupported-version"
  | "malformed"
  | "read-failed";

/** The capability file exists but is not one this CLI may trust; the command stops. */
export class OperatorCapabilityCustodyError extends Error {
  override readonly name = "OperatorCapabilityCustodyError";
  constructor(readonly reason: OperatorCapabilityCustodyReason) {
    super(`operator capability file refused (${reason})`);
  }
}

function parseCapability(raw: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new OperatorCapabilityCustodyError("malformed");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
    throw new OperatorCapabilityCustodyError("malformed");
  const record = parsed as { readonly schemaVersion?: unknown; readonly token?: unknown };
  if (record.schemaVersion !== OPERATOR_CAPABILITY_SCHEMA_VERSION)
    throw new OperatorCapabilityCustodyError("unsupported-version");
  if (typeof record.token !== "string" || !OPERATOR_CAPABILITY_TOKEN.test(record.token))
    throw new OperatorCapabilityCustodyError("malformed");
  return record.token;
}

/** The token the UI on `port` published in `stateDir`; none when that UI published none. */
export function readOperatorCapability(stateDir: string, port: number): string | undefined {
  let raw: string | undefined;
  try {
    raw = readOwnerPrivateFile(join(stateDir, operatorCapabilityFileName(port)), {
      maxBytes: OPERATOR_CAPABILITY_FILE_MAX_BYTES,
    });
  } catch (error) {
    if (error instanceof OwnerPrivateFileError)
      throw new OperatorCapabilityCustodyError(error.reason);
    throw error;
  }
  return raw === undefined ? undefined : parseCapability(raw);
}
