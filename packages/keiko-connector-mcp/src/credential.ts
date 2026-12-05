import { fstatSync } from "node:fs";
import {
  createSecretSpellingStreamRedactor,
  type SecurityLogSink,
} from "@oscharko-dev/keiko-security";
import { readMacosKeychainSecret } from "@oscharko-dev/keiko-security/macos-keychain";
import {
  inspectWindowsOwnerPrivateFiles,
  windowsOwnerPrivateVerdict,
} from "@oscharko-dev/keiko-security/windows-owner-private";
import { InputError, readPrivateFile, type CredentialReference } from "./config.js";

interface Custody {
  /** For the governed execution adapter only. */
  readonly resolve: () => string;
  readonly assertNoCredential: (text: string) => void;
}

function assertCredentialPrivacy(file: string, descriptor: number, log: SecurityLogSink): void {
  // The safe file opener enforces Unix ownership and permissions.
  if (process.platform !== "win32") return;
  const stat = fstatSync(descriptor, { bigint: true });
  const inspection = inspectWindowsOwnerPrivateFiles([file], { securityLogSink: log });
  const facts = inspection.files[0];
  if (
    facts === undefined ||
    windowsOwnerPrivateVerdict(facts, inspection.principal, stat, "none").kind !== "owner-private"
  )
    throw new InputError("Limit access to the credential file to its owner and try again.");
}

function readReference(ref: CredentialReference, log: SecurityLogSink): string | undefined {
  switch (ref.kind) {
    case "environment": {
      const value = process.env[ref.name];
      Reflect.deleteProperty(process.env, ref.name);
      return value;
    }
    case "file":
      return readPrivateFile(ref.path, 4096, (descriptor) => {
        assertCredentialPrivacy(ref.path, descriptor, log);
      }).trim();
    case "keychain": {
      const read = readMacosKeychainSecret(ref.service, ref.account, { sink: log });
      return read.kind === "found" ? read.secret : undefined;
    }
  }
}

/** Snapshot one credential generation for this process. A change requires a new process. */
export function connectorCredential(ref: CredentialReference, log: SecurityLogSink): Custody {
  const secret = readReference(ref, log);
  if (secret === undefined || !/^[\x21-\x7e]{8,4096}$/.test(secret))
    throw new InputError(
      "The credential reference did not yield a usable token. Check its source and permissions.",
    );
  return {
    resolve: () => secret,
    assertNoCredential: (text): void => {
      const floor = createSecretSpellingStreamRedactor([secret]);
      floor.push(text);
      floor.finish();
      if (floor.redactedCount() !== 0)
        throw new InputError("The connector refused content containing its credential.");
    },
  };
}
