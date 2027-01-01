import { createHash } from "node:crypto";
import type {
  KnowledgeCitationEditorTargetResponse,
  KnowledgeDocumentPassage,
} from "@oscharko-dev/keiko-contracts";
import { readRedactedCitationExcerpt } from "@oscharko-dev/keiko-local-knowledge";
import { nodeWorkspaceFs } from "@oscharko-dev/keiko-workspace/internal/fs";
import { currentContentRedactor, excerptRedactor } from "./content-redactor.js";
import type { UiHandlerDeps } from "./deps.js";
import { FilesError } from "./files.js";
import { openStoreForDeps } from "./local-knowledge-grounded-qa.js";
import type { KnowledgeCitationEditorSource } from "./local-knowledge-preview-delivery.js";

type Source = Extract<KnowledgeCitationEditorSource, { kind: "ok" }>;
const MAX_ORIGINAL_BYTES = 16 * 1024 * 1024;

// Only a second, explicit click asks for the original. Check the exact bytes
// before handing them back as an inert attachment, never as inline markup.
export async function readOriginal(source: Source): Promise<Buffer | undefined> {
  const read = nodeWorkspaceFs.readFileBytes;
  if (!read || source.byteLength > MAX_ORIGINAL_BYTES) return undefined;
  try {
    const bytes = await read(source.absolutePath, source.byteLength, "allow", source.statSnapshot);
    if (
      bytes.length !== source.byteLength ||
      createHash("sha256").update(bytes).digest("hex") !== source.contentHash
    )
      return undefined;
    return Buffer.from(bytes);
  } catch {
    throw new FilesError(403, "DENIED", "The cited document could not be read.");
  }
}

function passageFor(deps: UiHandlerDeps, source: Source): string {
  const { characterStart, characterEnd, lineage, documentLabel } = source.current;
  if (
    characterStart === undefined ||
    characterEnd === undefined ||
    characterStart < 0 ||
    characterEnd <= characterStart ||
    characterEnd - characterStart > 100_000
  )
    return "";
  const session = openStoreForDeps(deps);
  try {
    const redact = currentContentRedactor(deps);
    return readRedactedCitationExcerpt(
      session.store,
      lineage.capsuleId,
      {
        ...lineage,
        characterStart,
        characterEnd,
        safeDisplayName: documentLabel,
      },
      excerptRedactor(deps, (text) => {
        const value = redact(text);
        return typeof value === "string" ? value : "";
      }),
      8192,
    );
  } finally {
    session.close();
  }
}

function safeLabel(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

export function openDocumentPassage(
  deps: UiHandlerDeps,
  source: Source,
  extension: KnowledgeDocumentPassage["extension"],
): KnowledgeCitationEditorTargetResponse {
  const { sectionPath, tableName, rowIndex, pageNumber } = source.current;
  const redact = currentContentRedactor(deps);
  const section = safeLabel(redact(sectionPath?.join(" › ") ?? ""));
  const sheet = safeLabel(redact(tableName ?? ""));
  const passage = passageFor(deps, source);
  if (!passage) return { outcome: "rejected", reason: "editor-read-refused" };
  const preview: KnowledgeDocumentPassage = {
    extension,
    name: source.current.documentLabel,
    passage,
    originalAvailable: source.byteLength <= MAX_ORIGINAL_BYTES,
    ...(section ? { section } : {}),
    ...(pageNumber === undefined ? {} : { page: pageNumber }),
    ...(sheet ? { sheet } : {}),
    ...(rowIndex === undefined ? {} : { row: rowIndex + 1 }),
  };
  return { outcome: "authorized", preview };
}
