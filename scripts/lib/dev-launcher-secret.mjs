// ADR-0141 D2 for the development lane: the BFF's pairing secret never travels in an exec
// environment, which any process of the same account can read on macOS (KERN_PROCARGS2), the shell
// of a native Coding run included. `dev-start` writes it to the runner's standard input, and the
// runner writes it to each BFF it starts the same way. A lab or test harness that still provisions
// the secret in the environment is honoured, and the name leaves `process.env` either way, so no
// child inherits it.
import { Buffer } from "node:buffer";
import { readFileSync } from "node:fs";

export const LAUNCHER_SECRET_ENV = "KEIKO_CODING_APP_SESSION_LAUNCHER_SECRET";
export const LAUNCHER_SECRET_CHANNEL_ENV = "KEIKO_CODING_APP_SESSION_LAUNCHER_SECRET_CHANNEL";
export const LAUNCHER_SECRET_STDIN_CHANNEL = "stdin";

const STANDARD_INPUT_FD = 0;
// The product's bounds (keiko-contracts CODING_APP_SESSION_LAUNCHER_SECRET_MIN_CHARS / _MAX_BYTES).
// This tooling runs before the packages are built, so it mirrors the rule; the dev-launcher test
// pins it to the contract's own acceptCodingAppSessionLauncherSecret for every case (#4673).
const MIN_SECRET_CHARS = 32;
const MAX_SECRET_BYTES = 512;

/**
 * The launcher secret as the BFF accepts it: trimmed, at least 32 characters, at most 512 UTF-8
 * bytes; otherwise `undefined`. The dev launcher signs with, and the runner hands over, only this.
 */
export function acceptedDevLauncherSecret(value) {
  if (typeof value !== "string") return undefined;
  const secret = value.trim();
  if (secret.length < MIN_SECRET_CHARS) return undefined;
  return Buffer.byteLength(secret, "utf8") <= MAX_SECRET_BYTES ? secret : undefined;
}

/** Reads the secret this process was handed once, and removes every launcher name from `env`. */
export function takeLauncherSecret(
  env,
  readStandardInput = () => readFileSync(STANDARD_INPUT_FD, "utf8"),
) {
  const fromStdin = env[LAUNCHER_SECRET_CHANNEL_ENV] === LAUNCHER_SECRET_STDIN_CHANNEL;
  const provisioned = env[LAUNCHER_SECRET_ENV];
  Reflect.deleteProperty(env, LAUNCHER_SECRET_ENV);
  Reflect.deleteProperty(env, LAUNCHER_SECRET_CHANNEL_ENV);
  return acceptedDevLauncherSecret(fromStdin ? readStandardInput() : provisioned);
}

/** The environment and standard input that hand `secret` to a child, or nothing without one. */
export function launcherSecretHandoff(secret) {
  if (secret === undefined) return {};
  return {
    env: { [LAUNCHER_SECRET_CHANNEL_ENV]: LAUNCHER_SECRET_STDIN_CHANNEL },
    input: secret,
  };
}

/** Writes the secret to a child spawned with a piped standard input and closes it. */
export function writeLauncherSecret(child, secret) {
  child.stdin?.once("error", () => child.stdin?.destroy());
  child.stdin?.end(secret);
}
