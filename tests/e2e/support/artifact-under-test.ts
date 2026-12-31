import type { APIRequestContext } from "@playwright/test";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { HERMETIC_OUTBOUND_ENV } from "./dev-server-env.js";

/**
 * All-round release lab (#4857), Tier 1: the journeys run against the installed artifact a customer
 * receives instead of the development runner. `scripts/testing/release-lab/prepare-artifact.mjs`
 * installs it and writes the record this module reads; `KEIKO_E2E_ARTIFACT` names that record.
 * Without the variable every config keeps the development runner.
 */
export const ARTIFACT_RECORD_ENV = "KEIKO_E2E_ARTIFACT";

export interface ArtifactUnderTest {
  readonly productVersion: string;
  readonly from: "checkout" | "tarball" | "npm";
  readonly bin: string;
  readonly installDir: string;
}

function isFrom(value: unknown): value is ArtifactUnderTest["from"] {
  return value === "checkout" || value === "tarball" || value === "npm";
}

function stringField(record: Record<string, unknown>, key: string): string {
  const value = record[key];
  if (typeof value !== "string" || value === "") {
    throw new Error(`The artifact record has no ${key}; run prepare-artifact.mjs again.`);
  }
  return value;
}

/** The artifact named by KEIKO_E2E_ARTIFACT, or undefined for the development runner. */
export function artifactUnderTest(
  env: NodeJS.ProcessEnv = process.env,
): ArtifactUnderTest | undefined {
  const recordPath = env[ARTIFACT_RECORD_ENV];
  if (recordPath === undefined || recordPath === "") return undefined;
  if (!isAbsolute(recordPath) || !existsSync(recordPath)) {
    throw new Error(`${ARTIFACT_RECORD_ENV} must name an existing absolute artifact.json.`);
  }
  const record = JSON.parse(readFileSync(recordPath, "utf8")) as Record<string, unknown>;
  if (record.schemaVersion !== 1 || !isFrom(record.from)) {
    throw new Error("The artifact record has an unknown schema; run prepare-artifact.mjs again.");
  }
  const artifact: ArtifactUnderTest = {
    productVersion: stringField(record, "productVersion"),
    from: record.from,
    bin: stringField(record, "bin"),
    installDir: stringField(record, "installDir"),
  };
  if (!existsSync(artifact.bin)) throw new Error("The installed artifact has no CLI any more.");
  return artifact;
}

export interface ArtifactServerOptions {
  readonly artifact: ArtifactUnderTest;
  readonly publicPort: number;
  readonly stateDir: string;
  readonly runtimeConfigPath: string;
  readonly launcherSecret: string;
}

// Earlier CLI versions prefer a built checkout at cwd. Package versions alone cannot distinguish
// two builds of the same version, so check the served shell before accepting any artifact evidence.
export async function assertArtifactShell(request: APIRequestContext, origin = "/"): Promise<void> {
  const artifact = artifactUnderTest();
  if (artifact === undefined) return;
  const dist = dirname(dirname(realpathSync(artifact.bin)));
  const expected = readFileSync(join(dist, "ui", "static", "index.html"));
  const response = await request.get(origin, { maxRedirects: 0 });
  const hash = (bytes: Buffer): string => createHash("sha256").update(bytes).digest("hex");
  if (response.status() !== 200 || hash(await response.body()) !== hash(expected)) {
    throw new Error("The release lab served a different UI from the installed artifact.");
  }
}

/**
 * The installed `keiko ui` on the journeys' public port, with the same isolated state, fixture
 * configuration, hermetic outbound traffic and test pairing secret the development runner gets.
 * It sets no NODE_ENV and no development-runner switch: the process runs as a customer's does.
 */
export function artifactServerCommand(options: ArtifactServerOptions): {
  readonly command: string;
  readonly cwd: string;
  readonly env: Record<string, string>;
} {
  const command = [
    JSON.stringify(process.execPath),
    JSON.stringify(options.artifact.bin),
    "ui",
    "--host",
    "127.0.0.1",
    "--port",
    String(options.publicPort),
  ].join(" ");
  return {
    command,
    // Keep an older CLI's checkout discovery inside the lab's own installation.
    cwd: options.artifact.installDir,
    env: {
      KEIKO_OS_KEYCHAIN: "off",
      KEIKO_STATE_DIR: options.stateDir,
      KEIKO_UI_DATA_DIR: join(options.stateDir, "ui"),
      KEIKO_MEMORY_DIR: join(options.stateDir, "memory"),
      KEIKO_MEMORY_LEARNING_IDLE_MS: "0",
      KEIKO_CONFIG_FILE: options.runtimeConfigPath,
      KEIKO_CODING_APP_SESSION_LAUNCHER_SECRET: options.launcherSecret,
      ...HERMETIC_OUTBOUND_ENV,
    },
  };
}
