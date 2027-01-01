import { readFileSync } from "node:fs";
import { errorKindOf } from "@oscharko-dev/keiko-activity-log";
import { savePrivateJson } from "./private-json.js";

export interface KeyedConnectorMetadataFile<File, Row> {
  readonly snapshot: () => File | undefined;
  readonly read: () => File;
  readonly get: (key: string) => Row | undefined;
  readonly readSecretReferences: () => readonly string[] | undefined;
  readonly write: (file: File) => void;
}

interface KeyedConnectorMetadataFileOptions<File, Row> {
  readonly path: string;
  readonly empty: () => File;
  readonly validate: (candidate: unknown) => File;
  readonly entries: (file: File) => Iterable<readonly [key: string, value: Row]>;
  readonly secretReference: (row: Row) => string;
  readonly beforeRead?: () => void;
  readonly onReadFailure?: (error: unknown) => never;
  readonly storage: <T>(phase: "read" | "write", operation: () => T) => T;
}

function readText(
  path: string,
  onFailure: ((error: unknown) => never) | undefined,
): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    if (errorKindOf(error) === "ENOENT") return undefined;
    if (onFailure !== undefined) return onFailure(error);
    throw error;
  }
}

// The file is read for every answer, so a change by any writer counts at once. Validation depends
// on the bytes alone, and a full store's repository proofs ask for it hundreds of times, so bytes
// that already passed are not validated again. Every reader gets its own copy.
function validatedReader<File>(
  validate: (candidate: unknown) => File,
  onFailure: ((error: unknown) => never) | undefined,
): (text: string) => File {
  let last: { readonly text: string; readonly file: File } | undefined;
  return (text) => {
    if (last?.text !== text) {
      let raw: unknown;
      try {
        raw = JSON.parse(text) as unknown;
      } catch (error) {
        if (onFailure !== undefined) return onFailure(error);
        throw error;
      }
      last = { text, file: validate(raw) };
    }
    return structuredClone(last.file);
  };
}

/** Use a validated snapshot for a destructive decision. An absent file cannot attest to a row. */
export function createKeyedConnectorMetadataFile<File extends object, Row>(
  options: KeyedConnectorMetadataFileOptions<File, Row>,
): KeyedConnectorMetadataFile<File, Row> {
  const { path, empty, validate, entries, secretReference, storage } = options;
  const validated = validatedReader(validate, options.onReadFailure);
  const snapshot = (): File | undefined =>
    storage("read", () => {
      options.beforeRead?.();
      const text = readText(path, options.onReadFailure);
      return text === undefined ? undefined : validated(text);
    });
  const read = (): File => snapshot() ?? empty();
  return {
    snapshot,
    read,
    get: (key) => new Map(entries(read())).get(key),
    readSecretReferences: (): readonly string[] | undefined => {
      const file = snapshot();
      return file === undefined
        ? undefined
        : Array.from(entries(file), ([, row]) => secretReference(row));
    },
    write: (file): void => {
      storage("write", () => {
        savePrivateJson(path, validate(file) as Record<string, unknown>);
      });
    },
  };
}
