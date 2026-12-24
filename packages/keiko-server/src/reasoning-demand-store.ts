// Which model deployments demand the reasoning of earlier turns, kept beyond a restart so the first
// turn after a start is not refused. The file holds configuration fingerprints only, no reasoning,
// no endpoint and no credential.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type { ReasoningDemandStore } from "@oscharko-dev/keiko-model-gateway";
import { atomicPublishRename } from "@oscharko-dev/keiko-security/fs-atomic-rename";
import {
  emitServerDiagnostic,
  serverDiagnosticFromError,
  type ServerDiagnosticRecord,
  type ServerDiagnosticSink,
} from "./diagnostics-log.js";

const FILE = "reasoning-demands.json";
const MAX_DEPLOYMENTS = 256;
const DEPLOYMENT = /^[0-9a-f]{64}$/u;

function failure(operation: string, error: unknown): ServerDiagnosticRecord {
  return serverDiagnosticFromError({
    correlationId: randomUUID(),
    operation,
    source: "reasoning-demand-store",
    error,
    redact: (message) => message,
  });
}

function isMissing(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

function read(path: string, sink?: ServerDiagnosticSink): readonly string[] {
  try {
    const stored: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (!Array.isArray(stored)) return [];
    return stored.filter(
      (entry): entry is string => typeof entry === "string" && DEPLOYMENT.test(entry),
    );
  } catch (error) {
    // A lost or broken file costs one rejected request, after which the demand is learned again.
    if (!isMissing(error)) emitServerDiagnostic(sink, failure("reasoning-demands.read", error));
    return [];
  }
}

function write(
  directory: string,
  deployments: ReadonlySet<string>,
  sink?: ServerDiagnosticSink,
): void {
  const path = join(directory, FILE);
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    writeFileSync(temporary, JSON.stringify([...deployments].slice(-MAX_DEPLOYMENTS)), {
      mode: 0o600,
    });
    atomicPublishRename(temporary, path);
  } catch (error) {
    emitServerDiagnostic(sink, failure("reasoning-demands.write", error));
  }
}

export function createReasoningDemandStore(
  directory: string,
  sink?: ServerDiagnosticSink,
): ReasoningDemandStore {
  let loaded: Set<string> | undefined;
  const deployments = (): Set<string> => (loaded ??= new Set(read(join(directory, FILE), sink)));
  return {
    has: (deployment) => deployments().has(deployment),
    add: (deployment): void => {
      if (deployments().has(deployment)) return;
      deployments().add(deployment);
      write(directory, deployments(), sink);
    },
    delete: (deployment): void => {
      if (deployments().delete(deployment)) write(directory, deployments(), sink);
    },
  };
}
