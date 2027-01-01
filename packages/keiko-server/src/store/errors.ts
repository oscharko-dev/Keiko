// ADR-0013 — Typed errors with stable codes. NEVER include the raw path, SQL text, or system error
// strings in `.message` — these surface to the BFF error envelope and must be safe to log/expose.

export type UiStoreErrorCode =
  | "INVALID_PATH"
  | "PATH_NOT_DIRECTORY"
  | "PATH_NOT_FOUND"
  | "PROJECT_EXISTS"
  | "PROJECT_IN_MULTI_ROOT_WORKSPACE"
  | "PROJECT_LOCATION_UNREADABLE"
  | "PROJECT_IDENTITY_CHANGED"
  | "DATA_FOLDER_IN_USE"
  | "GROUNDING_SCOPE_CHANGED"
  | "NOT_FOUND"
  | "INVALID_REQUEST"
  | JiraPodRefusalCode
  | "INTERNAL";

/** A closed, body-free reason a route may add to its error body beside the code (and a line number). */
export interface UiStoreRefusal {
  readonly reason: string;
  readonly line?: number;
}

/**
 * Why binding a Jira Pod to a Chat was refused (#4355): the Chat reads the closed code through its
 * own catalogs, so a German clerk reads German, instead of an English sentence under a generic code.
 */
export type JiraPodRefusalCode =
  | "JIRA_POD_UNAVAILABLE"
  | "JIRA_POD_VERIFICATION_REQUIRED"
  | "JIRA_POD_UNSUPPORTED_VERSION"
  | "JIRA_AUTHENTICATION_FAILED";

export class UiStoreError extends Error {
  public readonly code: UiStoreErrorCode;
  public readonly status: number;
  public readonly refusal: UiStoreRefusal | undefined;

  public constructor(
    code: UiStoreErrorCode,
    message: string,
    status: number,
    refusal?: UiStoreRefusal,
  ) {
    super(message);
    this.name = "UiStoreError";
    this.code = code;
    this.status = status;
    this.refusal = refusal;
  }
}

export function invalidPath(message: string): UiStoreError {
  return new UiStoreError("INVALID_PATH", message, 400);
}

export function pathNotDirectory(): UiStoreError {
  return new UiStoreError("PATH_NOT_DIRECTORY", "The path is not a directory.", 400);
}

export function pathNotFound(): UiStoreError {
  return new UiStoreError("PATH_NOT_FOUND", "The path does not exist.", 400);
}

export function notFound(entity: string): UiStoreError {
  return new UiStoreError("NOT_FOUND", `${entity} not found.`, 404);
}

export function invalidRequest(message: string, refusal?: UiStoreRefusal): UiStoreError {
  return new UiStoreError("INVALID_REQUEST", message, 400, refusal);
}

export function jiraPodRefusal(code: JiraPodRefusalCode, message: string): UiStoreError {
  return new UiStoreError(code, message, 400);
}

export function projectExists(): UiStoreError {
  return new UiStoreError("PROJECT_EXISTS", "Project already registered.", 409);
}

/** One folder of a workspace with several folders is never removed on its own. */
export function projectInMultiRootWorkspace(): UiStoreError {
  return new UiStoreError(
    "PROJECT_IN_MULTI_ROOT_WORKSPACE",
    "Project is bound to a multi-root workspace.",
    409,
  );
}

/** Why the earlier location of a registered folder could not be read; a closed log vocabulary. */
export type ProjectLocationUnreadableCause = "permission-denied" | "read-failed";

/**
 * The folder is registered at an earlier location that cannot be read right now, so Keiko cannot
 * tell whether the folder moved or is a second registration of one directory. The registration is
 * refused like a conflict, but the person is told the true cause and what to do about it.
 */
export function projectLocationUnreadable(cause: ProjectLocationUnreadableCause): UiStoreError {
  const reason = cause === "permission-denied" ? "access to it is denied" : "it could not be read";
  return new UiStoreError(
    "PROJECT_LOCATION_UNREADABLE",
    `This folder may already be registered at an earlier location, but ${reason}. Restore access to the earlier location or remove its entry, then add the folder again.`,
    409,
    { reason: cause },
  );
}

export function projectIdentityChanged(): UiStoreError {
  return new UiStoreError(
    "PROJECT_IDENTITY_CHANGED",
    "The registered project identity changed. Reconnect the project before continuing.",
    409,
  );
}

/** Another Keiko works with the same data; a second one would interrupt what the first is doing. */
export function dataFolderInUse(): UiStoreError {
  return new UiStoreError(
    "DATA_FOLDER_IN_USE",
    "Keiko is already running with this data folder.",
    409,
  );
}
