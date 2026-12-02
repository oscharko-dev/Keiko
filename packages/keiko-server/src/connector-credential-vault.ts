import { dirname, join } from "node:path";
import type { EnvSource } from "@oscharko-dev/keiko-model-gateway";
import type { SecurityLogSink } from "@oscharko-dev/keiko-security";
import {
  createLocalSecretVault,
  type LocalSecretVault,
  type LocalVaultKeychainAccess,
} from "@oscharko-dev/keiko-security/secret-vault";
import { resolveCredentialVaultKey } from "./credentialVault.js";

export interface OpenConnectorCredentialVaultOptions {
  readonly configPath: string;
  readonly env: EnvSource;
  readonly keychainAccess?: LocalVaultKeychainAccess | undefined;
  readonly securityLogSink?: SecurityLogSink | undefined;
}

interface ConnectorCredentialVaultDomain {
  readonly storeFile: string;
  readonly envVarName: string;
  readonly keychainService: string;
  readonly keyfileName: string;
}

export function connectorCredentialDirectory(configPath: string): string {
  return join(dirname(configPath), "credentials");
}

/** Separate key material and ciphertext for each explicitly composed connector domain. */
export function openConnectorCredentialVault(
  options: OpenConnectorCredentialVaultOptions,
  domain: ConnectorCredentialVaultDomain,
): LocalSecretVault {
  const key = resolveCredentialVaultKey(options, domain);
  return createLocalSecretVault({
    key,
    storePath: join(connectorCredentialDirectory(options.configPath), domain.storeFile),
  });
}
