import type {
  KnowledgeCitationEditorTargetRequest,
  KnowledgeCitationEditorTargetResponse,
} from "@oscharko-dev/keiko-contracts";
import { readCitationExcerpt } from "@oscharko-dev/keiko-local-knowledge";
import type { UiHandlerDeps } from "./deps.js";
import {
  FilesError,
  readFilesContent,
  resolveRequestRoot,
  resolveContainedEditorFilePath,
} from "./files.js";
import { openStoreForDeps } from "./local-knowledge-grounded-qa.js";
import {
  selectKnowledgeCitationForEditor,
  resolveKnowledgeCitationEditorSource,
} from "./local-knowledge-preview-service.js";
import {
  officeExtension,
  verifyKnowledgeCitationEditorSourceBytes,
  knowledgeCitationEditorSourceIsCurrent,
  type KnowledgeCitationEditorSource,
} from "./local-knowledge-preview-delivery.js";
import { openDocumentPassage, readOriginal } from "./local-knowledge-document-passage.js";
import type { RouteContext } from "./routes.js";

function currentSource(
  deps: UiHandlerDeps,
  correlationId: string | undefined,
  input: KnowledgeCitationEditorTargetRequest,
): KnowledgeCitationEditorSource {
  const selected = selectKnowledgeCitationForEditor(deps, input);
  if (selected.kind !== "selected") return selected;
  const session = openStoreForDeps(deps);
  try {
    return resolveKnowledgeCitationEditorSource(session.store, selected.citation, correlationId);
  } finally {
    session.close();
  }
}

function sameTarget(
  first: { readonly root: string; readonly path: string },
  second: { readonly root: string; readonly path: string },
): boolean {
  return first.root === second.root && first.path === second.path;
}

function sameVerifiedSource(
  current: Extract<KnowledgeCitationEditorSource, { kind: "ok" }>,
  source: Extract<KnowledgeCitationEditorSource, { kind: "ok" }>,
): boolean {
  return (
    sameTarget(current, source) &&
    current.contentHash === source.contentHash &&
    current.citation.documentMediaType === source.citation.documentMediaType &&
    current.current.lineage.chunkId === source.current.lineage.chunkId &&
    current.current.characterStart === source.current.characterStart &&
    current.current.characterEnd === source.current.characterEnd &&
    knowledgeCitationEditorSourceIsCurrent(source)
  );
}

type VerifiedSource = Extract<KnowledgeCitationEditorSource, { kind: "ok" }>;

async function resolveOfficeTarget(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  input: KnowledgeCitationEditorTargetRequest,
  source: VerifiedSource,
  extension: "docx" | "xlsx",
  root: Awaited<ReturnType<typeof resolveRequestRoot>>,
): Promise<KnowledgeCitationEditorTargetResponse> {
  const contained = await resolveContainedEditorFilePath(
    deps.store,
    source.root,
    source.path,
    deps.redactor,
    root,
  );
  if (contained.realRoot !== source.root || contained.relativePath !== source.path)
    return { outcome: "rejected", reason: "editor-read-refused" };
  const bytes = input.original ? await readOriginal(source) : undefined;
  if (input.original ? !bytes : !(await verifyKnowledgeCitationEditorSourceBytes(source)))
    return { outcome: "rejected", reason: "source-modified" };
  await resolveRequestRoot(ctx, deps, source.root);
  const current = currentSource(deps, ctx.correlationId, input);
  if (current.kind !== "ok") return { outcome: "rejected", reason: current.reason };
  if (!sameVerifiedSource(current, source))
    return { outcome: "rejected", reason: "source-modified" };
  if (bytes) return { outcome: "authorized", original: bytes.toString("base64") };
  return openDocumentPassage(deps, current, extension);
}

// Stored chunk offsets refer to decoded UTF-16 text. An end at the next
// line's first character is exclusive. Count CRLF once, including on Windows.
function citedLines(
  text: string,
  start: number | undefined,
  end: number | undefined,
): { lineStart: number; lineEnd: number } | undefined {
  if (
    start === undefined ||
    end === undefined ||
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    start < 0 ||
    end <= start ||
    end > text.length
  )
    return undefined;
  const selected = text.slice(start, end);
  const passage = selected.trim();
  const before = text.slice(0, start + selected.length - selected.trimStart().length);
  if (passage.length === 0) return undefined;
  const lineStart = before.split(/\r\n|\r|\n/u).length;
  return { lineStart, lineEnd: lineStart + passage.split(/\r\n|\r|\n/u).length - 1 };
}

// CSV, JSON and markup can be indexed through a projection. Offsets in a
// transformed passage must never be treated as coordinates in the live file.
function verifiedRange(
  deps: UiHandlerDeps,
  source: VerifiedSource,
  text: string,
): ReturnType<typeof citedLines> {
  const { characterStart, characterEnd, lineage, documentLabel } = source.current;
  if (source.citation.characterStart === undefined || source.citation.characterEnd === undefined)
    return undefined;
  const lines = citedLines(text, characterStart, characterEnd);
  if (!lines || characterStart === undefined || characterEnd === undefined) return undefined;
  const session = openStoreForDeps(deps);
  try {
    const excerpt = readCitationExcerpt(
      session.store,
      lineage.capsuleId,
      {
        ...lineage,
        safeDisplayName: documentLabel,
        characterStart,
        characterEnd,
      },
      text.length,
    );
    return excerpt === text.slice(characterStart, characterEnd).trim() ? lines : undefined;
  } finally {
    session.close();
  }
}

function matchesEditorRead(
  content: Awaited<ReturnType<typeof readFilesContent>>,
  source: VerifiedSource,
): boolean {
  return !content.symlink && sameTarget(content, source);
}

function textTarget(
  deps: UiHandlerDeps,
  current: VerifiedSource,
  content: Awaited<ReturnType<typeof readFilesContent>>,
): KnowledgeCitationEditorTargetResponse {
  const range = verifiedRange(deps, current, content.content);
  return {
    outcome: "authorized",
    target: {
      root: content.root,
      path: content.path,
      ...(range
        ? { ...range, expectedContentHash: content.session.version.contentHash }
        : { positionUnknown: true as const }),
    },
  };
}

export async function resolveKnowledgeCitationEditorTarget(
  ctx: RouteContext,
  deps: UiHandlerDeps,
  input: KnowledgeCitationEditorTargetRequest,
): Promise<KnowledgeCitationEditorTargetResponse> {
  const source = currentSource(deps, ctx.correlationId, input);
  if (source.kind !== "ok") return { outcome: "rejected", reason: source.reason };
  try {
    const root = await resolveRequestRoot(ctx, deps, source.root);
    const extension = officeExtension(source.citation.documentMediaType);
    if (extension !== undefined)
      return await resolveOfficeTarget(ctx, deps, input, source, extension, root);
    if (input.original) return { outcome: "rejected", reason: "editor-source-unsupported" };
    // The ordinary Editor owns editable UTF-8, byte limits, descriptor-safe reads, denied
    // paths and managed-root session authority. A citation grants none of their exceptions.
    const content = await readFilesContent(
      deps.store,
      source.root,
      source.path,
      deps.redactor,
      root,
    );
    if (!matchesEditorRead(content, source)) {
      return { outcome: "rejected", reason: "editor-read-refused" };
    }
    if (!(await verifyKnowledgeCitationEditorSourceBytes(source))) {
      return { outcome: "rejected", reason: "source-modified" };
    }
    await resolveRequestRoot(ctx, deps, source.root);
    // Reads await: source rebind/removal, message deletion or conflicting stored provenance
    // must not outlive the current click. There is no cached grant or citation session.
    const current = currentSource(deps, ctx.correlationId, input);
    if (current.kind !== "ok") return { outcome: "rejected", reason: current.reason };
    if (!sameVerifiedSource(current, source)) {
      return { outcome: "rejected", reason: "source-modified" };
    }
    return textTarget(deps, current, content);
  } catch (error) {
    if (!(error instanceof FilesError)) throw error;
    return { outcome: "rejected", reason: "editor-read-refused" };
  }
}
