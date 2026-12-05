import { closeSync, constants, fstatSync, lstatSync, openSync, opendirSync } from "node:fs";
import { join } from "node:path";
import { assertSafeArtifactAncestors } from "@oscharko-dev/keiko-security/fs-hardening";
import { sha256Hex } from "@oscharko-dev/keiko-security/hashing";
import { InputError, readBoundedFile } from "./config.js";

const FILE_LIMIT = 128;
const ENTRY_LIMIT = 1024;
const FILE_BYTES = 128 * 1024;
const MARKDOWN = /^[^/\\\p{Cc}]{1,176}\.md$/iu;

export type LocalTemplate =
  | { readonly name: string; readonly markdown: string; readonly digest: string }
  | { readonly name: string };

function document(
  path: string,
  name: string,
  protect: (text: string) => void,
  recordRefusal: () => void,
): LocalTemplate {
  try {
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const current = lstatSync(path);
      const opened = fstatSync(fd);
      if (
        !current.isFile() ||
        current.ino !== opened.ino ||
        current.dev !== opened.dev ||
        opened.nlink !== 1
      ) {
        recordRefusal();
        return { name };
      }
      const markdown = readBoundedFile(fd, FILE_BYTES);
      protect(markdown);
      return { name, markdown, digest: sha256Hex(markdown) };
    } finally {
      closeSync(fd);
    }
  } catch {
    recordRefusal();
    return { name };
  }
}

export function localTemplates(
  directory: string | undefined,
  protect: (text: string) => void,
  recordRefusal: () => void,
): readonly LocalTemplate[] {
  if (directory === undefined) return [];
  assertSafeArtifactAncestors(join(directory, "template.md"), "integrity-artifact");
  if (!lstatSync(directory).isDirectory())
    throw new InputError("Choose a local template directory.");
  return templateNames(directory).map((name) =>
    document(join(directory, name), name, protect, recordRefusal),
  );
}

function templateNames(directory: string): string[] {
  const entries = opendirSync(directory);
  const names: string[] = [];
  try {
    for (let count = 0; count <= ENTRY_LIMIT; count += 1) {
      const entry = entries.readSync();
      if (entry === null) return names.sort((left, right) => left.localeCompare(right, "en"));
      if (count === ENTRY_LIMIT)
        throw new InputError("Choose a template directory with at most 1,024 entries.");
      if (!MARKDOWN.test(entry.name)) continue;
      if (names.length === FILE_LIMIT)
        throw new InputError("Choose a directory with at most 128 connector templates.");
      names.push(entry.name);
    }
    return names;
  } finally {
    entries.closeSync();
  }
}
