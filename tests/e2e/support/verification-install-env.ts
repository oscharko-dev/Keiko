import { HERMETIC_DEAD_PROXY, HERMETIC_OUTBOUND_ENV } from "./dev-server-env.js";

// The fresh install in #2215 reads the same locked packages npm ci already fetched.
// The updater's own scope stays on the closed port even during this journey.
export const VERIFICATION_REGISTRY_PORT = Number(
  process.env.KEIKO_E2E_VERIFICATION_REGISTRY_PORT ?? "32187",
);

export function verificationInstallEnv(port: number): Readonly<Record<string, string>> {
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    throw new RangeError("Invalid fixture port");
  return {
    ...HERMETIC_OUTBOUND_ENV,
    npm_config_registry: `http://127.0.0.1:${String(port)}/`,
    "npm_config_@oscharko-dev:registry": `${HERMETIC_DEAD_PROXY}/`,
  };
}
