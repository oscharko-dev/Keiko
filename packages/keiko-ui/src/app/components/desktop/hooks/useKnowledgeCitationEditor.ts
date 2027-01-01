"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type Dispatch } from "react";
import type {
  KnowledgeCitationEditorTargetRequest,
  KnowledgeDocumentPassage,
  PdfCitationPreviewCitationStatus,
} from "@oscharko-dev/keiko-contracts";
import type { ClientDiagnosticCitationActivation } from "@oscharko-dev/keiko-contracts/runtime/diagnostics";
import { normalizePdfCitationPreviewMarkerIndex } from "@oscharko-dev/keiko-contracts/runtime/local-knowledge-preview";
import { openKnowledgeCitationEditorTarget } from "@/lib/api";
import { newClientCorrelationId } from "@/lib/bff-correlation";
import { reportClientDiagnostic } from "@/lib/client-diagnostics";
import { bffRequestErrorKind } from "@/lib/http";
import { clientErrorEvidence } from "@/lib/client-error-evidence";
import type { GroundedAnswer, LocalKnowledgeEvidenceCitation } from "@/lib/types";
import type { WorkspaceApi } from "./useWorkspace.types";

export type KnowledgeCitationEditorState =
  | "idle"
  | "opening"
  | "opened"
  | "failed"
  | "changed"
  | "unknown"
  | { readonly preview: KnowledgeDocumentPassage };
export interface KnowledgeCitationEditorController {
  readonly stateFor: (
    citation: LocalKnowledgeEvidenceCitation,
  ) => KnowledgeCitationEditorState | undefined;
  readonly documentFor?: (citation: LocalKnowledgeEvidenceCitation) => boolean;
  readonly closePreview?: (citation: LocalKnowledgeEvidenceCitation) => void;
  readonly saveOriginal?: (citation: LocalKnowledgeEvidenceCitation) => Promise<void>;
  readonly openCitation: (citation: LocalKnowledgeEvidenceCitation) => Promise<void>;
}
interface EditorCitationInput {
  readonly answer: GroundedAnswer | undefined;
  readonly chatId: string | undefined;
  readonly statuses: readonly PdfCitationPreviewCitationStatus[];
  readonly openEditorFile: WorkspaceApi["openEditorFile"] | undefined;
}
interface EditorSnapshot extends EditorCitationInput {
  readonly eligible: ReadonlyMap<string, boolean>;
  readonly generation: number;
}
interface EditorOwner {
  snapshot: EditorSnapshot;
  key: string;
  mounted: boolean;
  mountGeneration: number;
  readonly pending: Map<string, Promise<void>>;
}
interface EditorStates {
  readonly generation: number;
  readonly values: ReadonlyMap<string, KnowledgeCitationEditorState>;
}
interface EditorRequest {
  readonly owner: EditorOwner;
  readonly selection: KnowledgeCitationEditorTargetRequest;
  readonly correlationId: string;
  readonly download?: ((original: string) => void) | undefined;
  readonly isCurrent: () => boolean;
  readonly settle: (state: KnowledgeCitationEditorState) => void;
}

function citationIdentity(citation: LocalKnowledgeEvidenceCitation): string {
  const { capsuleId, sourceId, documentId, chunkId } = citation.lineage;
  return JSON.stringify([
    citation.stableId,
    citation.marker,
    capsuleId,
    sourceId,
    documentId,
    chunkId,
  ]);
}
function eligibleCitations({
  answer,
  statuses,
}: Pick<EditorCitationInput, "answer" | "statuses">): ReadonlyMap<string, boolean> {
  let citations: readonly LocalKnowledgeEvidenceCitation[] = [];
  if (answer?.groundingKind === "local-knowledge") citations = answer.citations;
  if (answer?.groundingKind === "hybrid") citations = answer.knowledgeCitations;
  return new Map(
    citations.flatMap((citation) => {
      if (citation.htmlManual !== undefined) return [];
      const marker = normalizePdfCitationPreviewMarkerIndex(citation.marker);
      if (marker === undefined) return [];
      const matching = statuses.filter(
        (status) =>
          status.stableId === citation.stableId &&
          status.markerIndex === marker &&
          normalizePdfCitationPreviewMarkerIndex(status.marker) === marker,
      );
      // No marker-only fallback: the text action uses this exact saved citation identity.
      if (matching.length !== 1) return [];
      const isOffice = matching[0]?.documentOpenAvailable === true;
      const changed = sourceChanged(matching[0]?.reason);
      if (!isOffice && !changed && matching[0]?.editorOpenAvailable !== true) return [];
      return [[citationIdentity(citation), isOffice] as const];
    }),
  );
}
function sourceChanged(reason: string | undefined): boolean {
  return reason === "source-modified" || reason === "document-content-mismatch";
}

function activation(
  authorized: boolean,
  outcome: ClientDiagnosticCitationActivation["outcome"],
): ClientDiagnosticCitationActivation {
  return authorized
    ? { reason: "matched", outcome, rootCount: 1, matchCount: 1 }
    : { reason: "unmatched", outcome: "refused", rootCount: 0, matchCount: 0 };
}

function applyResponse(
  request: EditorRequest,
  response: Awaited<ReturnType<typeof openKnowledgeCitationEditorTarget>>,
): KnowledgeCitationEditorState {
  if (response.outcome === "rejected") {
    return sourceChanged(response.reason) ? "changed" : "failed";
  }
  if ("preview" in response) return { preview: response.preview };
  if ("original" in response) {
    if (!request.download) return "failed";
    request.download(response.original);
    return "opened";
  }
  if (request.download) return "failed";
  const { positionUnknown, ...target } = response.target;
  const opened = request.owner.snapshot.openEditorFile?.(target).ok === true;
  if (!opened) return "failed";
  return positionUnknown ? "unknown" : "opened";
}

async function executeEditorRequest(request: EditorRequest): Promise<void> {
  let authorized = false;
  if (!request.download) request.settle("opening");
  try {
    const response = await openKnowledgeCitationEditorTarget(
      request.selection,
      request.correlationId,
    );
    if (!request.isCurrent()) return;
    authorized = response.outcome === "authorized";
    const state = applyResponse(request, response);
    const opened = state === "opened" || state === "unknown" || typeof state === "object";
    if (!request.download || !opened) request.settle(state);
    reportClientDiagnostic("[keiko] citation activation settled", {
      correlationId: request.correlationId,
      citationActivation: activation(authorized, opened ? "opened" : "open-refused"),
    });
  } catch (error) {
    if (!request.isCurrent()) return;
    request.settle("failed");
    reportClientDiagnostic("[keiko] citation activation settled", {
      correlationId: request.correlationId,
      citationActivation: activation(authorized, "open-refused"),
    });
    reportClientDiagnostic("[keiko] knowledge citation editor target failed", {
      correlationId: request.correlationId,
      errorKind: bffRequestErrorKind(error),
      errorEvidence: clientErrorEvidence(error),
    });
  }
}
function requestLifecycle(
  owner: EditorOwner,
  identity: string,
  setStates: Dispatch<(previous: EditorStates) => EditorStates>,
): Pick<EditorRequest, "isCurrent" | "settle"> {
  const { generation } = owner.snapshot;
  const mountGeneration = owner.mountGeneration;
  const isCurrent = (): boolean =>
    owner.mounted &&
    owner.mountGeneration === mountGeneration &&
    owner.snapshot.generation === generation &&
    owner.snapshot.eligible.has(identity);
  return {
    isCurrent,
    settle: (state): void => {
      if (!isCurrent()) return;
      setStates((previous) => ({
        generation,
        values: new Map([
          ...(previous.generation === generation ? previous.values : []),
          [identity, state],
        ]),
      }));
    },
  };
}
async function openEditorCitation(
  owner: EditorOwner,
  citation: LocalKnowledgeEvidenceCitation,
  setStates: Dispatch<(previous: EditorStates) => EditorStates>,
  download?: (original: string) => void,
): Promise<void> {
  const { chatId, answer, eligible, generation, openEditorFile } = owner.snapshot;
  const identity = citationIdentity(citation);
  if (
    !owner.mounted ||
    chatId === undefined ||
    answer === undefined ||
    (openEditorFile === undefined && eligible.get(identity) !== true) ||
    !eligible.has(identity)
  )
    return;
  const key = `${generation}:${owner.mountGeneration}:${identity}:${String(download !== undefined)}`;
  const pending = owner.pending.get(key);
  if (pending !== undefined) return pending;
  const lifecycle = requestLifecycle(owner, identity, setStates);
  const request: Promise<void> = executeEditorRequest({
    owner,
    download,
    ...lifecycle,
    isCurrent: () => lifecycle.isCurrent() && owner.pending.get(key) === request,
    selection: {
      chatId,
      assistantMessageId: answer.assistantMessageId,
      marker: citation.marker,
      stableId: citation.stableId,
      ...(download ? { original: true as const } : {}),
    },
    correlationId: newClientCorrelationId(),
  }).finally(() => {
    if (owner.pending.get(key) === request) owner.pending.delete(key);
  });
  owner.pending.set(key, request);
  return request;
}

/** Status grants an affordance only; every explicit click resolves its saved citation again. */
export function useKnowledgeCitationEditorController(
  input: EditorCitationInput,
): KnowledgeCitationEditorController | undefined {
  const { answer, statuses } = input;
  const eligible = useMemo(() => eligibleCitations({ answer, statuses }), [answer, statuses]);
  const key = JSON.stringify([input.chatId, input.answer?.assistantMessageId, [...eligible]]);
  const owner = useRef<EditorOwner>({
    snapshot: { ...input, eligible, generation: 0 },
    key,
    mounted: true,
    mountGeneration: 0,
    pending: new Map(),
  });
  const generation = owner.current.snapshot.generation + (owner.current.key === key ? 0 : 1);
  owner.current.key = key;
  owner.current.snapshot = { ...input, eligible, generation };
  const [states, setStates] = useState<EditorStates>({ generation, values: new Map() });
  useEffect(() => {
    const active = owner.current;
    active.mounted = true;
    active.mountGeneration += 1;
    return (): void => {
      active.mounted = false;
    };
  }, []);
  const openCitation = useCallback(
    (citation: LocalKnowledgeEvidenceCitation): Promise<void> =>
      openEditorCitation(owner.current, citation, setStates),
    [],
  );
  if (
    input.chatId === undefined ||
    input.answer === undefined ||
    (input.openEditorFile === undefined && ![...eligible.values()].includes(true))
  )
    return undefined;
  return editorController(input, owner.current, states, setStates, openCitation);
}

function editorController(
  input: EditorCitationInput,
  owner: EditorOwner,
  states: EditorStates,
  setStates: Dispatch<(previous: EditorStates) => EditorStates>,
  openCitation: KnowledgeCitationEditorController["openCitation"],
): KnowledgeCitationEditorController {
  const { eligible, generation, statuses } = owner.snapshot;
  return {
    stateFor: (citation): KnowledgeCitationEditorState | undefined => {
      const identity = citationIdentity(citation);
      if (
        !eligible.has(identity) ||
        (input.openEditorFile === undefined && !eligible.get(identity))
      )
        return undefined;
      const recorded = states.generation === generation ? states.values.get(identity) : undefined;
      if (recorded !== undefined) return recorded;
      if (
        statuses.some(
          (status) => status.stableId === citation.stableId && sourceChanged(status.reason),
        )
      )
        return "changed";
      return "idle";
    },
    documentFor: (citation) => eligible.get(citationIdentity(citation)) === true,
    closePreview: (citation): void => {
      const identity = citationIdentity(citation);
      owner.pending.delete(`${generation}:${owner.mountGeneration}:${identity}:true`);
      requestLifecycle(owner, identity, setStates).settle("idle");
    },
    saveOriginal: (citation): Promise<void> => {
      const state = states.values.get(citationIdentity(citation));
      if (typeof state !== "object" || states.generation !== generation) return Promise.resolve();
      return openEditorCitation(owner, citation, setStates, (original) => {
        downloadOriginal(original, state.preview.extension);
      });
    },
    openCitation,
  };
}

function downloadOriginal(
  original: string,
  extension: KnowledgeDocumentPassage["extension"],
): void {
  const bytes = Uint8Array.from(atob(original), (char) => char.codePointAt(0) ?? 0);
  const url = URL.createObjectURL(new Blob([bytes], { type: "application/octet-stream" }));
  try {
    const link = document.createElement("a");
    link.href = url;
    link.download = "source." + extension;
    link.click();
  } finally {
    URL.revokeObjectURL(url);
  }
}
