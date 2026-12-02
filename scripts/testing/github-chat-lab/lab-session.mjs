import {
  constants,
  closeSync,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { assertLabDirectoryOutsideTemporary } from "../jira-chat-lab/lab-directory.mjs";

export class LabError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

export function requireLab(condition, code) {
  if (!condition) throw new LabError(code);
}

export function labFailure(error) {
  return error instanceof LabError ? error.code : "unexpected-lab-failure";
}

export function privateLabRoot(input) {
  requireLab(typeof input === "string" && input.length > 0, "private-directory-required");
  try {
    assertLabDirectoryOutsideTemporary(input);
    requireLab(!lstatSync(input).isSymbolicLink(), "unsafe-private-directory");
    const directory = realpathSync(resolve(input));
    const stat = lstatSync(directory);
    requireLab(stat.isDirectory() && (stat.mode & 0o077) === 0, "unsafe-private-directory");
    for (let cursor = directory; cursor !== dirname(cursor); cursor = dirname(cursor)) {
      requireLab(!existsSync(join(cursor, ".git")), "private-directory-inside-worktree");
    }
    return directory;
  } catch (error) {
    if (error instanceof LabError) throw error;
    throw new LabError("unsafe-private-directory");
  }
}

function readBoundedFile(directory, name, maximumBytes, code) {
  try {
    const descriptor = openSync(join(directory, name), constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const file = fstatSync(descriptor);
      requireLab(file.isFile() && (file.mode & 0o077) === 0 && file.size <= maximumBytes, code);
      return readFileSync(descriptor, "utf8");
    } finally {
      closeSync(descriptor);
    }
  } catch {
    throw new LabError(code);
  }
}

export function readLabJson(directory, name, code) {
  try {
    return JSON.parse(readBoundedFile(directory, name, 64_000, code));
  } catch {
    throw new LabError(code);
  }
}

export function labRepositoryName(value) {
  const slug = typeof value === "string" ? value : "";
  const parts = slug.split("/");
  requireLab(
    parts.length === 2 &&
      /^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?$/iu.test(parts[0]) &&
      /^[a-z0-9][a-z0-9._-]{0,99}$/iu.test(parts[1]) &&
      parts[1].toLowerCase().split("-").includes("lab"),
    "synthetic-repository-name-required",
  );
  return slug;
}

const DEFAULT_LAB_ORGANIZATION = "oscharko-dev";

function sessionRepository(session) {
  const repository = labRepositoryName(session.repository);
  const organization = session.organization ?? DEFAULT_LAB_ORGANIZATION;
  requireLab(
    typeof organization === "string" &&
      organization.toLowerCase() === repository.split("/")[0].toLowerCase(),
    "lab-organization-mismatch",
  );
  return repository;
}

function readToken(directory, actor) {
  const code = `${actor}-token-file-invalid`;
  const token = readBoundedFile(directory, `${actor}.token`, 512, code).trim();
  requireLab(/^[A-Za-z0-9_-]{16,256}$/u.test(token), code);
  return token;
}

export function loadLabAuthorSession(input) {
  const directory = privateLabRoot(input);
  const session = readLabJson(directory, "session.json", "invalid-private-session");
  requireLab(session?.version === 1 && session.syntheticOnly === true, "invalid-private-session");
  const repository = sessionRepository(session);
  return { directory, repository, authorToken: readToken(directory, "author") };
}

export function loadLabSession(input) {
  const session = loadLabAuthorSession(input);
  const reviewerToken = readToken(session.directory, "reviewer");
  requireLab(session.authorToken !== reviewerToken, "distinct-lab-credentials-required");
  return { ...session, reviewerToken };
}
