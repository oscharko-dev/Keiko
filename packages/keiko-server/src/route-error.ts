import { isStorageFullError, isStorageReadOnlyError } from "@oscharko-dev/keiko-security";
import {
  isMarkdownSkillRefusalReason,
  type GitCloneKept,
} from "@oscharko-dev/keiko-contracts/bff-wire";

export interface ApiError {
  readonly error: {
    readonly code: string;
    readonly message: string;
    readonly correlationId?: string;
    /** A closed refusal reason a route may add so the browser can say what to change. */
    readonly reason?: string;
    readonly line?: number;
    /** Where a finished clone that could not be moved was kept (`GIT_CLONE_PUBLISH_FAILED`). */
    readonly keptClone?: GitCloneKept;
  };
}

export function errorBody(
  code: string,
  message: string,
  correlationId?: string,
  refusal?: { readonly reason: string; readonly line?: number },
): ApiError {
  // The wire carries only a reason from the closed vocabulary; any other value is dropped.
  const known = refusal !== undefined && isMarkdownSkillRefusalReason(refusal.reason);
  return {
    error: {
      code,
      message,
      ...(correlationId === undefined ? {} : { correlationId }),
      ...(known ? { reason: refusal.reason } : {}),
      ...(known && refusal.line !== undefined ? { line: refusal.line } : {}),
    },
  };
}

/** What a person learns about a failure no route answered itself: a storage remedy or an opaque failure. */
export function unhandledFailure(error: unknown): {
  readonly status: 500 | 507;
  readonly code: string;
  readonly message: string;
} {
  if (isStorageReadOnlyError(error))
    return {
      status: 507,
      code: "STORAGE_READ_ONLY",
      message:
        "Keiko cannot write to the Keiko data folder. Allow your account to write to the folder and retry.",
    };
  return isStorageFullError(error)
    ? {
        status: 507,
        code: "STORAGE_FULL",
        message: "The disk of this computer is full. Free some space, then try again.",
      }
    : { status: 500, code: "INTERNAL", message: "An unexpected error occurred." };
}

/** The answer for a storage failure where a route maps its own failures; undefined for any other one. */
export function storageFullResult(
  error: unknown,
  correlationId?: string,
): { readonly status: 507; readonly body: ApiError } | undefined {
  const { status, code, message } = unhandledFailure(error);
  return status === 507 ? { status, body: errorBody(code, message, correlationId) } : undefined;
}
