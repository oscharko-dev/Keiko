import { Buffer } from "node:buffer";
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { join } from "node:path";
import { errorKindOf } from "@oscharko-dev/keiko-activity-log";
import type { ConnectorCredentialRetirementJournal } from "@oscharko-dev/keiko-connectors";
import { connectorCredentialDirectory } from "./connector-credential-vault.js";
import { assertNoSymlinkedPathSegments, savePrivateJson } from "./private-json.js";

const MAX_PENDING_RETIREMENTS = 128;
const MAX_JOURNAL_BYTES = 16_384;

class InvalidRetirementJournal extends Error {
  readonly code = "validation-failed";
}

function readJournalJson(path: string): unknown {
  assertNoSymlinkedPathSegments(path);
  let descriptor: number;
  try {
    descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (errorKindOf(error) === "ENOENT") return undefined;
    throw error;
  }
  try {
    if (!fstatSync(descriptor).isFile())
      throw new InvalidRetirementJournal("Retirement journal must be a regular file.");
    const data = Buffer.alloc(MAX_JOURNAL_BYTES + 1);
    let length = 0;
    while (length < data.length) {
      const read = readSync(descriptor, data, length, data.length - length, length);
      if (read === 0) break;
      length += read;
    }
    if (length > MAX_JOURNAL_BYTES)
      throw new InvalidRetirementJournal("Retirement journal is too large.");
    return parseJournalJson(data.toString("utf8", 0, length));
  } finally {
    closeSync(descriptor);
  }
}

function parseJournalJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch (error) {
    throw new InvalidRetirementJournal("Retirement journal is invalid JSON.", { cause: error });
  }
}

function validJournal(
  value: unknown,
  owns: (reference: unknown) => reference is string,
): readonly string[] {
  if (value === undefined) return [];
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new InvalidRetirementJournal("Retirement journal is invalid.");
  const record = value as Record<string, unknown>;
  if (record.version !== 1 || Object.keys(record).length !== 2)
    throw new InvalidRetirementJournal("Retirement journal is invalid.");
  return validatedReferences(record.references, owns);
}

function validatedReferences(
  refs: unknown,
  owns: (reference: unknown) => reference is string,
): readonly string[] {
  if (
    !Array.isArray(refs) ||
    refs.length > MAX_PENDING_RETIREMENTS ||
    !refs.every(owns) ||
    new Set(refs).size !== refs.length
  )
    throw new InvalidRetirementJournal("Retirement journal is invalid.");
  return refs;
}

/** Durable intent only. Mutation callers hold the vault's connector custody lease. */
export function createConnectorCredentialRetirementJournal(
  configPath: string,
  fileName:
    | "atlassian-connector-credentials.retirements.json"
    | "github-connection-retirements.json"
    | "github-token-rotations.json",
  owns: (reference: unknown) => reference is string,
): ConnectorCredentialRetirementJournal {
  const path = join(connectorCredentialDirectory(configPath), fileName);
  const list = (): readonly string[] => validJournal(readJournalJson(path), owns);
  const write = (references: readonly string[]): void => {
    savePrivateJson(path, { version: 1, references });
  };
  return {
    list,
    add: (reference): boolean => {
      if (!owns(reference)) throw new InvalidRetirementJournal("Invalid retirement reference.");
      const references = list();
      if (references.includes(reference)) return false;
      if (references.length >= MAX_PENDING_RETIREMENTS)
        throw new InvalidRetirementJournal("Retirement journal is full.");
      write([...references, reference]);
      return true;
    },
    remove: (reference): void => {
      const references = list();
      if (references.includes(reference))
        write(references.filter((current) => current !== reference));
    },
  };
}
