import {
  createSecretSpellingStreamRedactor,
  type SecurityLogSink,
} from "@oscharko-dev/keiko-security";
import { readMacosKeychainSecret } from "@oscharko-dev/keiko-security/macos-keychain";
import { InputError, readPrivateFile, type CredentialReference } from "./config.js";

interface Custody {
  /** For the governed execution adapter only. */
  readonly resolve: () => string;
  readonly assertNoCredential: (text: string) => void;
}

function readReference(ref: CredentialReference, log: SecurityLogSink): string | undefined {
  switch (ref.kind) {
    case "environment": {
      const value = process.env[ref.name];
      Reflect.deleteProperty(process.env, ref.name);
      return value;
    }
    case "file":
      return readPrivateFile(ref.path, 4096, "credential", log).trim();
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
