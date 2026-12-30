// Workflow-facing port for the Governed Enterprise Memory Vault (Epic #204, Issue #213).
// Pure type contract — no runtime logic, no IO, no clock, no randomness. Leaf-package rule
// (ADR-0019 direction 1): no `@oscharko-dev/keiko-*` imports may appear in this module; all
// referenced types come from sibling modules inside @oscharko-dev/keiko-contracts.
//
// Boundary intent: workflow packages (`keiko-workflows`, future `keiko-evaluations`) accept
// an OPTIONAL `MemoryWorkflowPort` so they can compose pre-run memory context and emit
// post-run lifecycle events for the audit ledger and MemoriaViva UI. Memory is READ-ONLY
// from the workflow's perspective — the port cannot grant write/execution authority. Apply
// gates (#6 applyEnabled, patch limits, scope guards) remain the sole write surface
// (epic §Architecture Invariants 1+2). The workflow remains fully backward-compatible when
// the port is absent: the field is optional and every callback is optional.

import type { MemoryId, MemoryScope } from "./memory-contracts.js";

// The assembled memory context for a single workflow run. The `text` is plain prompt-ready
// prose the workflow may prepend to its user message; consumers MUST still redact/byte-cap
// at the prompt boundary (defence-in-depth) because the port implementation is injected
// and may not be the in-tree retriever. `includedMemoryIds` is the audit-trail handle:
// the audit ledger (#214) pins exactly these memory IDs to the run.
export interface MemoryWorkflowContext {
  readonly text: string;
  readonly includedMemoryIds: readonly MemoryId[];
  /**
   * The rendered lines of each included memory, in `text` order. A consumer with a byte bound
   * of its own (an MCP result) fits whole entries under it and credits exactly the memories it
   * delivered, never a cut-off one. Optional: a port that cannot provide them omits the field.
   */
  readonly entries?: readonly MemoryWorkflowContextEntry[];
  /** Aggregate on-demand selection before the consumer's delivery and size checks. */
  readonly recallCounts?:
    | {
        readonly selectedCount: number;
        readonly belowThresholdCount: number;
        readonly budgetOmittedCount: number;
      }
    | undefined;
}

/** One included memory as the context renders it. */
export interface MemoryWorkflowContextEntry {
  readonly memoryId: MemoryId;
  readonly text: string;
  /**
   * The records this entry was rendered from (#4698 review). A send boundary checks exactly these
   * against the vault: absent, nothing can be checked and the entry is never sent later.
   */
  readonly version?: MemoryRenderedVersion;
}

/** A rendered memory: its body digest and the earlier values it rendered, in render order. */
export interface MemoryRenderedVersion {
  readonly bodySha256: string;
  readonly earlier: readonly MemoryRenderedValue[];
}

/** One record as it was rendered: its id and the SHA-256 of its body. */
export interface MemoryRenderedValue {
  readonly memoryId: MemoryId;
  readonly bodySha256: string;
}

// Emitted by the port (NOT the workflow) when a context block was successfully assembled.
// `reason` is a short human-readable label (e.g. "scope-match", "pinned-include") used by
// MemoriaViva to explain why a memory was surfaced for this run.
export interface MemoryUsedEvent {
  readonly memoryIds: readonly MemoryId[];
  readonly scopes: readonly MemoryScope[];
  readonly reason: string;
}

// Emitted when the memory port intentionally leaves a candidate memory out of the assembled
// context (budget, sensitivity, conflict). One event per omitted memory lets the UI render
// per-item omission reasons. Workflows do not infer omitted IDs from MemoryWorkflowContext;
// the port implementation that runs retrieval owns this event because it has access to the
// included and omitted result sets before the context is reduced to prompt text.
export interface MemoryOmittedEvent {
  readonly memoryId: MemoryId;
  readonly reason: string;
}

// How a workflow asks for its context. An on-demand question (a recall a model may repeat) takes
// the strict relevance floor: only memories the question is about, with no exemption for pinned or
// corrected ones, which a run's standing context already carries (#4228). Its audit stays bounded
// per question: what it retrieved, and how many memories it left out per reason; the per-memory
// omission inventory is recorded by the run's standing context (#4698 review).
export interface MemoryWorkflowContextOptions {
  readonly onDemand?: boolean;
}

export interface MemoryWorkflowPort {
  // Fetch a scoped memory context for the workflow run. Returns an empty block (text === ""
  // and includedMemoryIds === []) when no memory matches; the workflow MUST treat the empty
  // case identically to "no port injected" so retrieval failures degrade gracefully.
  readonly getContextForWorkflow: (
    scopes: readonly MemoryScope[],
    queryText?: string,
    budgetTokens?: number,
    options?: MemoryWorkflowContextOptions,
  ) => Promise<MemoryWorkflowContext>;
  // Notify the host that the assembled context was actually USED in a model call. Optional
  // so a port can implement context-only and skip emit hooks. Workflow calls this exactly
  // once per run, AFTER getContextForWorkflow resolves with a non-empty includedMemoryIds.
  readonly onMemoryUsed?: (event: MemoryUsedEvent) => void;
  // Optional host-side hook for direct port implementations that already know omitted memory
  // IDs. The in-tree workflow port emits workflow-omitted audit evidence during
  // getContextForWorkflow; workflow packages MUST NOT fabricate omission events from the
  // reduced MemoryWorkflowContext.
  readonly onMemoryOmitted?: (event: MemoryOmittedEvent) => void;
  // A workflow writes no memory: memory is learned from the person's own words (ADR-0146 D4c,
  // #4213). Historical `memory:workflow-write-candidate` audit events stay readable.
}
