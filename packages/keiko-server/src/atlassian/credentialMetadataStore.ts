// Atlassian connector credential METADATA persistence (Issue #2241, ADR-0128 D1/D2).
//
// Implements keiko-connectors' AtlassianCredentialMetadataStore port over a private, versioned
// JSON file in the same `<config-dir>/credentials/` custody domain as the sealed vault. The
// metadata (display name, provider, base URL, auth scheme, created-at) carries NO secret, but it
// IS backend topology — which is exactly the field class ADR-0013 D8 bans from the UI SQLite
// store (its forbidden-fields gate rejects `provider`/`base_url`/`credential`-class columns in
// the UI DB). Keeping metadata beside the ciphertext also makes the credential domain one
// hardened directory: copy, audit, or remove it as a unit, with the UI database untouched.
//
// Durability follows the secret-vault store conventions: reads re-load the file on every
// operation and FAIL CLOSED on unparseable or schema-invalid content (never treating a corrupt
// store as empty), writes go through the shared atomic 0o600 temp-then-rename writer
// (savePrivateJson), and the file holds a versioned envelope so a future shape change is a
// migration, not a silent re-interpretation.

import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { errorKindOf } from "@oscharko-dev/keiko-activity-log";
import {
  AtlassianCredentialCustodyError,
  ConnectorCredentialMetadataMissingError,
  isAtlassianCredentialMetadata,
  type AtlassianCredentialMetadata,
  type AtlassianCredentialMetadataStore as AtlassianCredentialMetadataStorePort,
} from "@oscharko-dev/keiko-connectors";
import { canonicalAtlassianConnectorBaseUrl } from "@oscharko-dev/keiko-contracts/runtime/atlassian-connectors";
import {
  activityLogErrorKindOr,
  type ActivityLogErrorKind,
} from "@oscharko-dev/keiko-contracts/runtime/observability";
import {
  createKeyedConnectorMetadataFile,
  type KeyedConnectorMetadataFile,
} from "../connector-credential-metadata.js";
import { assertNoSymlinkedPathSegments } from "../private-json.js";
import { atlassianCredentialVaultDir } from "./credentialVault.js";
import {
  isAtlassianTargetAdmission,
  isCurrentAtlassianDataCenterMetadata,
  type AtlassianTargetAdmission,
} from "@oscharko-dev/keiko-connector-runtime";

const METADATA_STORE_FILE = "atlassian-connector-credentials.metadata.json";
const STORE_VERSION = 1;

export function atlassianCredentialMetadataPath(configPath: string): string {
  return join(atlassianCredentialVaultDir(configPath), METADATA_STORE_FILE);
}

export type AtlassianCredentialMetadataStoreErrorCode =
  "METADATA_STORE_INVALID_JSON" | "METADATA_STORE_INVALID_SCHEMA" | "METADATA_STORE_READ_FAILED";

const METADATA_STORE_FAILURES: Readonly<Record<AtlassianCredentialMetadataStoreErrorCode, string>> =
  {
    METADATA_STORE_INVALID_JSON: "not valid JSON",
    METADATA_STORE_INVALID_SCHEMA: "not a supported credential metadata store",
    METADATA_STORE_READ_FAILED: "file read failed",
  };

function metadataReadErrorKind(cause: unknown): ActivityLogErrorKind {
  const kind = errorKindOf(cause);
  if (kind === "EACCES" || kind === "EPERM" || kind === "EROFS") return "permission-denied";
  return activityLogErrorKindOr(kind, "read-failed");
}

export class AtlassianCredentialMetadataStoreError extends Error {
  readonly code: AtlassianCredentialMetadataStoreErrorCode;
  readonly errorKind: ActivityLogErrorKind;

  constructor(code: AtlassianCredentialMetadataStoreErrorCode, cause?: unknown) {
    super(
      `Atlassian connector credential metadata store is unreadable (${METADATA_STORE_FAILURES[code]}); refusing to treat it as empty`,
      cause === undefined ? undefined : { cause },
    );
    this.name = "AtlassianCredentialMetadataStoreError";
    this.code = code;
    this.errorKind =
      code === "METADATA_STORE_READ_FAILED" ? metadataReadErrorKind(cause) : "validation-failed";
  }
}

interface MetadataStoreFile {
  readonly version: number;
  readonly credentials: Record<string, AtlassianCredentialMetadata>;
  readonly targetAdmissions?: Record<string, AtlassianTargetAdmission>;
}

function admissionMatchesMetadata(
  metadata: AtlassianCredentialMetadata | undefined,
  admission: AtlassianTargetAdmission,
): boolean {
  return (
    metadata?.deployment === "data-center" &&
    canonicalAtlassianConnectorBaseUrl(metadata.baseUrl) === admission.baseUrl
  );
}

function validTargetAdmissions(
  value: unknown,
  credentials: Record<string, AtlassianCredentialMetadata>,
): boolean {
  if (value === undefined) return true;
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  return Object.entries(value).every(
    ([authRef, admission]) =>
      isAtlassianTargetAdmission(admission) &&
      admissionMatchesMetadata(credentials[authRef], admission),
  );
}

function isMetadataStoreFile(value: unknown): value is MetadataStoreFile {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  if (record.version !== STORE_VERSION) return false;
  if (
    Object.keys(record).some(
      (key) => key !== "version" && key !== "credentials" && key !== "targetAdmissions",
    )
  )
    return false;
  const credentials = record.credentials;
  if (typeof credentials !== "object" || credentials === null || Array.isArray(credentials)) {
    return false;
  }
  return (
    Object.entries(credentials).every(
      ([authRef, entry]) => isAtlassianCredentialMetadata(entry) && entry.authRef === authRef,
    ) &&
    validTargetAdmissions(
      record.targetAdmissions,
      credentials as Record<string, AtlassianCredentialMetadata>,
    )
  );
}

function validateFile(value: unknown): MetadataStoreFile {
  if (!isMetadataStoreFile(value))
    throw new AtlassianCredentialMetadataStoreError("METADATA_STORE_INVALID_SCHEMA");
  return value;
}

export interface AtlassianCredentialMetadataStore extends AtlassianCredentialMetadataStorePort {
  readonly readSecretReferences: () => readonly string[] | undefined;
  readonly settleRetirement: (authRef: string, deleteSecret: () => void) => void;
  readonly getTargetAdmission: (
    metadata: AtlassianCredentialMetadata,
  ) => AtlassianTargetAdmission | undefined;
  readonly bindTargetAdmission: (
    metadata: AtlassianCredentialMetadata,
    admission: AtlassianTargetAdmission,
  ) => AtlassianTargetAdmission | undefined;
}

export interface CreateAtlassianCredentialMetadataStoreOptions {
  readonly configPath: string;
}

function bindTargetAdmission(
  file: KeyedConnectorMetadataFile<MetadataStoreFile, AtlassianCredentialMetadata>,
  metadata: AtlassianCredentialMetadata,
  admission: AtlassianTargetAdmission,
): AtlassianTargetAdmission | undefined {
  const store = file.read();
  if (
    !isCurrentAtlassianDataCenterMetadata(store.credentials[metadata.authRef], metadata) ||
    !isAtlassianTargetAdmission(admission) ||
    !admissionMatchesMetadata(metadata, admission)
  )
    return undefined;
  const existing = store.targetAdmissions?.[metadata.authRef];
  if (existing !== undefined)
    return existing.baseUrl === admission.baseUrl &&
      existing.addressClass === admission.addressClass
      ? existing
      : undefined;
  file.write({
    ...store,
    targetAdmissions: { ...store.targetAdmissions, [metadata.authRef]: admission },
  });
  return { ...admission };
}

function removeCredentialMetadata(
  file: KeyedConnectorMetadataFile<MetadataStoreFile, AtlassianCredentialMetadata>,
  store: MetadataStoreFile,
  authRef: string,
): boolean {
  if (!Object.hasOwn(store.credentials, authRef)) return false;
  const credentials = Object.fromEntries(
    Object.entries(store.credentials).filter(([storedRef]) => storedRef !== authRef),
  );
  const targetAdmissions = Object.fromEntries(
    Object.entries(store.targetAdmissions ?? {}).filter(([storedRef]) => storedRef !== authRef),
  );
  file.write({ version: STORE_VERSION, credentials, targetAdmissions });
  return true;
}

function isPendingLivePodDeletion(metadata: AtlassianCredentialMetadata): boolean {
  return (
    metadata.deployment === "data-center" && metadata.livePod?.credentialOperation === "delete"
  );
}

function retirementMetadata(
  path: string,
  file: KeyedConnectorMetadataFile<MetadataStoreFile, AtlassianCredentialMetadata>,
): Pick<AtlassianCredentialMetadataStore, "readSecretReferences" | "settleRetirement"> {
  const snapshot = (): MetadataStoreFile | undefined => {
    assertNoSymlinkedPathSegments(path);
    return file.snapshot();
  };
  const requiredSnapshot = (): MetadataStoreFile => {
    const store = snapshot();
    if (store === undefined) throw new ConnectorCredentialMetadataMissingError();
    return store;
  };
  return {
    readSecretReferences: (): readonly string[] | undefined => {
      const store = snapshot();
      return (
        store &&
        Object.values(store.credentials)
          .filter((metadata) => !isPendingLivePodDeletion(metadata))
          .map(({ authRef }) => authRef)
      );
    },
    settleRetirement: (authRef, deleteSecret): void => {
      const pending = requiredSnapshot().credentials[authRef];
      if (pending !== undefined && !isPendingLivePodDeletion(pending))
        throw new AtlassianCredentialCustodyError("credential-changed");
      deleteSecret();
      const current = requiredSnapshot();
      if (!Object.hasOwn(current.credentials, authRef)) return;
      if (!isDeepStrictEqual(current.credentials[authRef], pending))
        throw new AtlassianCredentialCustodyError("credential-changed");
      removeCredentialMetadata(file, current, authRef);
    },
  };
}

export function createAtlassianCredentialMetadataStore(
  options: CreateAtlassianCredentialMetadataStoreOptions,
): AtlassianCredentialMetadataStore {
  const path = atlassianCredentialMetadataPath(options.configPath);
  const file = createKeyedConnectorMetadataFile<MetadataStoreFile, AtlassianCredentialMetadata>({
    path,
    empty: () => ({ version: STORE_VERSION, credentials: {} }),
    validate: validateFile,
    entries: ({ credentials }) => Object.entries(credentials),
    secretReference: ({ authRef }) => authRef,
    onReadFailure: (error) => {
      throw new AtlassianCredentialMetadataStoreError(
        error instanceof SyntaxError ? "METADATA_STORE_INVALID_JSON" : "METADATA_STORE_READ_FAILED",
        error,
      );
    },
    storage: (_phase, operation) => operation(),
  });
  return {
    insert: (metadata, requireExisting): void => {
      const current = file.snapshot();
      if (current === undefined && requireExisting === true)
        throw new ConnectorCredentialMetadataMissingError();
      const store = current ?? { version: STORE_VERSION, credentials: {} };
      file.write({
        ...store,
        credentials: { ...store.credentials, [metadata.authRef]: metadata },
      });
    },
    get: file.get,
    list: (): readonly AtlassianCredentialMetadata[] => Object.values(file.read().credentials),
    ...retirementMetadata(path, file),
    delete: (authRef) => removeCredentialMetadata(file, file.read(), authRef),
    getTargetAdmission: (metadata): AtlassianTargetAdmission | undefined => {
      const store = file.read();
      if (!isCurrentAtlassianDataCenterMetadata(store.credentials[metadata.authRef], metadata))
        return undefined;
      return store.targetAdmissions?.[metadata.authRef];
    },
    bindTargetAdmission: (metadata, admission): AtlassianTargetAdmission | undefined =>
      bindTargetAdmission(file, metadata, admission),
  };
}
