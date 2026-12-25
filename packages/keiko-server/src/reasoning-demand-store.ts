// Which model deployments demand the reasoning of earlier turns, kept beyond a restart so the first
// turn after a start is not refused. The file holds configuration fingerprints only, no reasoning,
// no endpoint and no credential.
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

function isMissing(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

/** The deployments a file names; what is no fingerprint is left out. Throws for anything but a list. */
function parsed(content: string): readonly string[] {
  const stored: unknown = JSON.parse(content);
  if (!Array.isArray(stored)) throw new TypeError("The stored reasoning demands are no list.");
  return stored.filter(
    (entry): entry is string => typeof entry === "string" && DEPLOYMENT.test(entry),
  );
}

function failure(
  operation: string,
  error: unknown,
  correlationId: string = randomUUID(),
): ServerDiagnosticRecord {
  return serverDiagnosticFromError({
    correlationId,
    operation,
    source: "reasoning-demand-store",
    error,
    redact: (message) => message,
  });
}

function publish(directory: string, deployments: ReadonlySet<string>): void {
  const path = join(directory, FILE);
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    writeFileSync(temporary, JSON.stringify([...deployments]), { mode: 0o600 });
    atomicPublishRename(temporary, path);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
}

/**
 * The file is shared by every Keiko process of this user folder, so a change is applied to what it
 * holds at that moment, never to what this process read earlier; `has` answers from that earlier read.
 */
class FileReasoningDemandStore implements ReasoningDemandStore {
  private known: Set<string> | undefined;
  /** Changes the file does not hold yet, by deployment: demanded or not. */
  private readonly unsaved = new Map<string, boolean>();
  private readFailed = false;

  public constructor(
    private readonly directory: string,
    private readonly sink: ServerDiagnosticSink | undefined,
  ) {}

  public has(deployment: string, correlationId?: string): boolean {
    this.known ??= this.stored(correlationId);
    return this.unsaved.get(deployment) ?? this.known?.has(deployment) === true;
  }

  public add(deployment: string, correlationId?: string): void {
    this.save(deployment, true, correlationId);
  }

  public delete(deployment: string, correlationId?: string): void {
    this.save(deployment, false, correlationId);
  }

  // What could not be saved stays in memory and is saved with the next change.
  private save(deployment: string, demanded: boolean, correlationId?: string): void {
    this.unsaved.set(deployment, demanded);
    const stored = this.stored(correlationId);
    if (stored === undefined) return;
    if ([...this.unsaved].every(([changed, kept]) => stored.has(changed) === kept)) {
      this.known = stored;
      this.unsaved.clear();
      return;
    }
    for (const [changed, kept] of this.unsaved) {
      stored.delete(changed);
      if (kept) stored.add(changed);
    }
    const next = new Set([...stored].slice(-MAX_DEPLOYMENTS));
    try {
      publish(this.directory, next);
      this.known = next;
      this.unsaved.clear();
    } catch (error) {
      emitServerDiagnostic(this.sink, failure("reasoning-demands.write", error, correlationId));
    }
  }

  // Undefined for a file that is there and cannot be read now: it must not be replaced.
  private stored(correlationId?: string): Set<string> | undefined {
    let content: string;
    try {
      content = readFileSync(join(this.directory, FILE), "utf8");
    } catch (error) {
      if (isMissing(error)) return new Set();
      if (!this.readFailed)
        emitServerDiagnostic(this.sink, failure("reasoning-demands.read", error, correlationId));
      this.readFailed = true;
      return undefined;
    }
    this.readFailed = false;
    try {
      return new Set(parsed(content));
    } catch (error) {
      // A damaged file costs one rejected request, after which the demand is learned again.
      emitServerDiagnostic(this.sink, failure("reasoning-demands.read", error, correlationId));
      return new Set();
    }
  }
}

export function createReasoningDemandStore(
  directory: string,
  sink?: ServerDiagnosticSink,
): ReasoningDemandStore {
  return new FileReasoningDemandStore(directory, sink);
}
