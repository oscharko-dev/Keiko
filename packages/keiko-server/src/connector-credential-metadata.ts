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

function readJson(path: string, onFailure: ((error: unknown) => never) | undefined): unknown {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as unknown;
  } catch (error) {
    if (errorKindOf(error) === "ENOENT") return undefined;
    if (onFailure !== undefined) return onFailure(error);
    throw error;
  }
}

/** Use a validated snapshot for a destructive decision. An absent file cannot attest to a row. */
export function createKeyedConnectorMetadataFile<File extends object, Row>(
  options: KeyedConnectorMetadataFileOptions<File, Row>,
): KeyedConnectorMetadataFile<File, Row> {
  const { path, empty, validate, entries, secretReference, storage } = options;
  const snapshot = (): File | undefined =>
    storage("read", () => {
      options.beforeRead?.();
      const raw = readJson(path, options.onReadFailure);
      return raw === undefined ? undefined : validate(raw);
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
