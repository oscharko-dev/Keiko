// Discovery orchestrator (Epic #189, Issue #194). Composes the walker (walk.ts) with the
// per-file extractor (extract.ts) and emits a stream of `ExtractionEvent` values. The
// runner is intentionally an async generator so the consumer (e.g. the eventual indexer
// loop in #196 or the streaming UI surface) decides how aggressively to back-pressure.
//
// Cancellation: a single `AbortSignal` flows into BOTH the walker AND the per-file parser
// options. Aborting the signal mid-walk drops out within one directory of work; aborting
// between extractions yields a terminal `cancelled` event and stops iteration.

import type {
  ExtractionCapabilityAvailability,
  KnowledgeCapsuleId,
  KnowledgeSource,
  LargeDocumentResourcePolicy,
} from "@oscharko-dev/keiko-contracts";
import type { WorkspaceFs } from "@oscharko-dev/keiko-workspace";

import {
  buildParserOptions,
  type ParserOptions,
  type ParserRegistry,
  type ProgressiveExtractor,
} from "../parsers/index.js";
import type { KnowledgeStore } from "../store.js";

import { extractDocument, recordExtractionFailure, type ExtractDocumentDeps } from "./extract.js";
import {
  DEFAULT_DISCOVERY_OPTIONS,
  ExtractionWithdrawalWriteError,
  type DiscoveryOptions,
  type ExtractionEvent,
  type WalkChurnKind,
} from "./types.js";
import { walkSource, type WalkYield } from "./walk.js";

export interface DiscoverAndExtractDeps {
  readonly fs: WorkspaceFs;
  readonly store: KnowledgeStore;
  readonly parserRegistry: ParserRegistry;
  // Bounded large-document ingestion (Epic #1160, Issue #1286). Forwarded verbatim to
  // extractDocument so large supported files take the progressive page-windowed path.
  readonly largeDocumentPolicy?: LargeDocumentResourcePolicy;
  readonly extractionCapabilities?: ExtractionCapabilityAvailability;
  readonly progressiveExtractors?: readonly ProgressiveExtractor[];
  readonly largeDocumentJobId?: string;
  readonly chunkingStrategyVersion?: string;
  // A full rebuild reads every file from its beginning, also an unchanged one.
  readonly rereadUnchanged?: boolean;
  // Called right before the first write that replaces what is stored for the document.
  readonly beforeReplace?: NonNullable<ExtractDocumentDeps["beforeReplace"]>;
  readonly withdrawVersion?: NonNullable<ExtractDocumentDeps["withdrawVersion"]>;
  readonly storeForNewVersion?: NonNullable<ExtractDocumentDeps["storeForNewVersion"]>;
  readonly holdLargeReading?: NonNullable<ExtractDocumentDeps["holdLargeReading"]>;
}

export interface DiscoverAndExtractParams {
  readonly capsuleId: KnowledgeCapsuleId;
  readonly source: KnowledgeSource;
  readonly discovery?: DiscoveryOptions;
  readonly parserOptions?: ParserOptions;
}

interface RunCounters {
  discovered: number;
  extracted: number;
  skipped: number;
  failed: number;
  vanished: number;
  directoryRetries: number;
  readonly vanishedPaths: Set<string>;
}

function makeParserOptions(
  params: DiscoverAndExtractParams,
  signal: AbortSignal | undefined,
): ParserOptions {
  if (params.parserOptions !== undefined) {
    if (signal === undefined || params.parserOptions.signal !== undefined) {
      return params.parserOptions;
    }
    return { ...params.parserOptions, signal };
  }
  return buildParserOptions(signal !== undefined ? { signal } : {});
}

function makeDiscoveryOptions(
  params: DiscoverAndExtractParams,
  signal: AbortSignal | undefined,
  counters: RunCounters,
): DiscoveryOptions {
  const base = params.discovery ?? DEFAULT_DISCOVERY_OPTIONS;
  const callerObserver = base.onWalkChurn;
  const onWalkChurn = (kind: WalkChurnKind): void => {
    if (kind === "vanished-entry") counters.vanished += 1;
    else counters.directoryRetries += 1;
    callerObserver?.(kind);
  };
  if (signal === undefined || base.signal !== undefined) {
    return { ...base, onWalkChurn };
  }
  return { ...base, signal, onWalkChurn };
}

function bumpCounters(counters: RunCounters, kind: "persisted" | "skipped" | "failed"): void {
  if (kind === "persisted") {
    counters.extracted += 1;
    return;
  }
  if (kind === "skipped") {
    counters.skipped += 1;
    return;
  }
  counters.failed += 1;
}

// One file's unexpected throw (a persistence constraint, a defect in a parser's output) belongs to
// that file. Left to escape, it would end this generator and with it every file after it.
async function extractFile(
  deps: DiscoverAndExtractDeps,
  params: DiscoverAndExtractParams,
  file: Extract<WalkYield, { readonly kind: "file" }>["file"],
  parserOptions: ParserOptions,
): Promise<Extract<ExtractionEvent, { readonly kind: "file-extracted" | "file-error" }>> {
  try {
    const { capsuleId, source } = params;
    const result = await extractDocument(deps, { capsuleId, source, file, parserOptions });
    return { kind: "file-extracted", result };
  } catch (cause) {
    if (cause instanceof ExtractionWithdrawalWriteError) throw cause;
    const failed = recordExtractionFailure(deps, {
      capsuleId: params.capsuleId,
      source: params.source,
      file,
      error: {
        code: "INTERNAL_ERROR",
        message: "the document could not be processed because of an internal error",
        relativePath: file.relativePath,
      },
    });
    const documentId = failed.outcome.document.id;
    return { kind: "file-error", relativePath: file.relativePath, documentId, cause };
  }
}

async function* handleWalkYield(
  yld: WalkYield,
  deps: DiscoverAndExtractDeps,
  params: DiscoverAndExtractParams,
  parserOptions: ParserOptions,
  counters: RunCounters,
): AsyncGenerator<ExtractionEvent> {
  if (yld.kind === "error") {
    if (yld.error.code === "CANCELLED") {
      yield { kind: "cancelled", reason: yld.error.message };
      return;
    }
    if (yld.error.relativePath !== undefined && yld.error.code !== "INVALID_SCOPE") {
      recordExtractionFailure(deps, {
        capsuleId: params.capsuleId,
        source: params.source,
        file: { relativePath: yld.error.relativePath, sizeBytes: 0 },
        error: yld.error,
      });
      counters.failed += 1;
    }
    yield { kind: "scope-error", error: yld.error };
    return;
  }
  counters.discovered += 1;
  yield {
    kind: "file-discovered",
    relativePath: yld.file.relativePath,
    sizeBytes: yld.file.sizeBytes,
  };
  const event = await extractFile(deps, params, yld.file, parserOptions);
  bumpCounters(counters, event.kind === "file-error" ? "failed" : event.result.outcome.kind);
  yield event;
}

function completionEvent(counters: RunCounters): ExtractionEvent {
  return {
    kind: "completed",
    totalDiscovered: counters.discovered,
    totalExtracted: counters.extracted,
    totalSkipped: counters.skipped,
    totalFailed: counters.failed,
    totalVanished: counters.vanished,
    totalDirectoryRetries: counters.directoryRetries,
    ...(counters.vanishedPaths.size === 0 ? {} : { vanishedPaths: [...counters.vanishedPaths] }),
  };
}

// Reads `signal?.aborted` through a function call so TypeScript's control-flow analysis
// does NOT narrow the optional chain after the first false branch (same pattern as walk.ts).
function aborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

export async function* discoverAndExtract(
  deps: DiscoverAndExtractDeps,
  params: DiscoverAndExtractParams,
): AsyncGenerator<ExtractionEvent> {
  const signal = params.discovery?.signal ?? params.parserOptions?.signal;
  const counters: RunCounters = {
    discovered: 0,
    extracted: 0,
    skipped: 0,
    failed: 0,
    vanished: 0,
    directoryRetries: 0,
    vanishedPaths: new Set(),
  };
  const discovery = makeDiscoveryOptions(params, signal, counters);
  const parserOptions = makeParserOptions(params, signal);
  let cancelled = false;
  const vanished = (path: string): void => {
    counters.vanishedPaths.add(path);
  };
  for (const yld of walkSource(deps.fs, params.source.scope, discovery, vanished)) {
    if (aborted(signal)) {
      yield { kind: "cancelled", reason: "AbortSignal fired between files" };
      cancelled = true;
      break;
    }
    for await (const evt of handleWalkYield(yld, deps, params, parserOptions, counters)) {
      yield evt;
      if (evt.kind === "cancelled") cancelled = true;
    }
    if (cancelled) break;
  }
  if (!cancelled) yield completionEvent(counters);
}
