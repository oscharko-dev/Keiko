# Local Knowledge: bounded large-document ingestion (Issue #1286)

Parent epic: #1160. This document records the existing-capability review, the
reuse/extension decision, the resource-policy defaults, the supported
progressive-extraction strategy, the capability-aware fallback behavior, and the
known limitations for bounded large-document ingestion in Local Knowledge.

It is the architecture-decision deliverable required by Issue #1286
("Existing-capability review and architecture decision recorded in the issue or
linked PR").

## 1. Problem

Local Knowledge previously ingested every supported file by reading the full
file into a single in-process `Uint8Array`, hashing the whole buffer, handing
the complete buffer to a format parser, and only then chunking and embedding the
extracted text. A tactical mitigation on `release/0.2.0` raised the parser
defaults to a 1 GiB max file size, 25,000,000 parser objects, and a 60-minute
parser deadline. That mitigation removed the hard ceiling but did not change the
execution model: peak working set still scaled with the extracted document, an
interrupted job could only restart from scratch, and a missing optional
capability (OCR, multimodal) was indistinguishable from a pipeline failure.

## 2. Existing-capability review (reuse-first)

The implementation **extends** the existing Local Knowledge surfaces. It does
**not** introduce a parallel ingestion subsystem, job store, source graph, or
vector path. The review below records what already exists and where the
large-document path hooks in.

| Surface                   | File(s)                                                         | Reused as-is                                                                                                       | Extended                                                                                                              |
| ------------------------- | --------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------- |
| Parser contract           | `parsers/types.ts`                                              | `ParserAdapter`, `AsyncParserAdapter`, `ParserOptions`, `InternalParserResult`, `shouldStop()`                     | New `ProgressiveExtractor` contract coexists with the full-buffer adapters                                            |
| PDF text-layer extraction | `parsers/pdf-parser.ts`                                         | `loadPdfDocument`, per-page `streamTextContent`, `shouldStop` boundaries, DOM polyfills, page records              | New page-windowed `progressive-pdf` strategy reuses the same pdfjs loader and per-page reader                         |
| OCR / multimodal          | `parsers/ocr/*`                                                 | `OcrAdapter` port, `OcrPipelineParser` factory, null adapter                                                       | Capability discovery + degraded/failing isolation; missing capability becomes a quality warning                       |
| Legacy `.doc`             | `parsers/unsupported-parser.ts`                                 | `unsupported-media` fallback path                                                                                  | Stable `CONVERTER_UNAVAILABLE` diagnostic with actionable guidance                                                    |
| Discovery / extraction    | `discovery/extract.ts`                                          | realpath containment, deny rules, hash fast-path, redaction, persistence                                           | Preflight classification + progressive extraction routing for large supported files                                   |
| Indexing orchestrator     | `indexing/orchestrator.ts`                                      | job/document events, cancellation via `AbortSignal`, incremental skip, embedding batching, partial-vector recovery | Per-phase checkpoint writes + resume from durable progress                                                            |
| Job persistence / resume  | `indexing/job-persist.ts`, `indexing/job-resume.ts`             | `indexing_jobs` row lifecycle, `findResumableJob`                                                                  | Phase/coverage columns; true resume backed by the checkpoint table                                                    |
| Store / schema            | `store.ts`, `contracts/local-knowledge-schema.ts`               | forward-only migration runner, `PRAGMA user_version`, STRICT tables, FK cascade                                    | New `extraction_checkpoints` table + `indexing_jobs` columns (DB schema v11)                                          |
| BFF                       | `keiko-server/local-knowledge-handlers.ts`                      | health summary, conflict responses, abandoned-job recovery, diagnostics pagination, error redaction                | Large-document progress / partial-coverage / quality-warning / policy-decision / resume fields, `resume` reindex mode |
| UI                        | `keiko-ui/.../capsule-detail.tsx`, `lib/local-knowledge-api.ts` | index status, source coverage, diagnostics, job-history polling                                                    | Granular phase progress, partial-coverage badges, quality warnings, retry/resume controls, accessible live regions    |

## 3. Resource policy

`LargeDocumentResourcePolicy` (`keiko-contracts`) separates every bounded
dimension instead of collapsing them into the single parser `maxBytes` constant:

| Dimension                                                        | Field                            | Default    |
| ---------------------------------------------------------------- | -------------------------------- | ---------- |
| Raw file bytes                                                   | `maxRawFileBytes`                | 1 GiB      |
| Extracted text bytes                                             | `maxExtractedTextBytes`          | 256 MiB    |
| Parser pages / units                                             | `maxParserUnits`                 | 200,000    |
| Parser objects                                                   | `maxParserObjects`               | 25,000,000 |
| Chunk count                                                      | `maxChunkCount`                  | 2,000,000  |
| Embedding batches per document in one run                        | `maxEmbeddingBatchCount`         | 100,000    |
| Stall bound per unit of work                                     | `maxWallClockMs`                 | 60 min     |
| Cancellation deadline                                            | `cancellationDeadlineMs`         | 15 s       |
| Retry count (an unfinished process start spends one; more in §5) | `maxRetryCount`                  | 3          |
| Persisted storage growth                                         | `maxPersistedStorageGrowthBytes` | 512 MiB    |
| Large-file preflight threshold                                   | `largeFileThresholdBytes`        | 64 MiB     |
| Page window size                                                 | `extractionWindowPages`          | 16         |

The bounded indexer charges `maxEmbeddingBatchCount` in planned batches. Within each window it
counts only passages that need a vector, divides that count by the configured batch size and rounds
up. A window that reuses all its vectors costs zero. The gateway may send fewer requests after
deduplicating identical inputs or more requests after splitting a batch at a character or token
limit. A retry spends the separate `embedRetry.maxRetries` allowance. For example, with a batch size of four, three
missing passages consume one planned batch even when the gateway splits them across two calls.

`maxWallClockMs` bounds one unit of work: a whole standard-path document, or one page window of
a progressive document. A large document that keeps finishing windows runs as long as it needs;
only a window that makes no progress within the bound stops with partial coverage. A fixed bound
on the total run would end healthy work (owner decision 2026-11-24, work-ending limits).

The defaults live in `DEFAULT_LARGE_DOCUMENT_RESOURCE_POLICY` and are validated
by `validateLargeDocumentResourcePolicy`, so they are configurable through Local
Knowledge configuration / BFF defaults rather than hidden inside parser
constants. `largeDocumentPolicyFingerprint()` produces a stable string that is
persisted with each checkpoint so a resumed job can detect a policy change.

`maxRawFileBytes` is also enforced synchronously at connect time for `"files"`
scopes (`guardConnectorSourcePath` in `keiko-server/local-knowledge-handlers.ts`):
a native multi-file pick is a bounded, explicit relative-file list, so each file
is `stat`-ed and rejected up front instead of only being discovered during
indexing. `"folder"`/`"repository"` scopes are unbounded recursive walks and stay
size-checked only at indexing time, as before.

## 4. Progressive extraction

A `ProgressiveExtractor` yields the document as an ordered sequence of bounded
`ProgressiveExtractionWindow` values (a page window for PDF). The driver
`runProgressiveExtraction` persists each window's text and provenance before the
next window is requested, so the extraction working set never grows past one
window plus the policy-bounded accumulators.

- `progressive-pdf` reuses the existing pdfjs loader, per-page text reader and
  page layout composition, so it produces the same text as the synchronous route.
  A paragraph running over a page break continues across a window and across a
  resumed job; the page spans stay exact, because only the separator between two
  pages changes. A chunk still lies inside one page.
  pdfjs-dist requires the raw byte buffer in memory to open a document — that is
  an upstream limitation, documented in §8 — but **useful work begins after the
  first window** and neither the extracted text, the chunk set, nor the
  embedding batch is held in full at any point. Peak RSS therefore does not scale
  with extracted-text size.
- A deterministic synthetic streaming source (`syntheticStreamingSource`) backs
  the bounded-RSS regression. It never materializes the whole document, proving
  the contract supports byte-windowed sources for future native-streaming
  parsers and giving a 1 GiB-class fixture without committing a binary blob.

## 5. Checkpoints and resume

`extraction_checkpoints` persists one row per `(capsule_id, document_id)` with
the parser phase, page/section/object cursors, extracted-text-bytes window,
chunk cursor, embedded-chunk cursor, retry count, terminal diagnostics, the page
furniture the windows have learned, and a compatibility fingerprint (source
content hash, parser version, policy fingerprint, chunking strategy version,
embedding identity).

A PDF run learns which repeated lines are page furniture across its windows. A
resumed run restores that set instead of reading it back from the last window, so
a header that skips a few pages is removed exactly as a continuous run removes it.
Only the pass that reads pages writes that set. Cutting and embedding passages leaves it as it is, so a
document that was read in part, because one window took too long, and then stopped while it was embedded
goes on with what its windows had learned.
The checkpoint stores at most 256 truncated SHA-256 digests of those lines, never
the lines themselves. Hashes of short repeated lines are not encryption: they sit
beside the other hashes of the row and could be matched against a guessed line.
Schema 34 adds the column, and a store at 34 is refused by an older binary.

Resume reads the checkpoint and continues from the recorded phase only when the
fingerprint still matches. `checkpointCompatibility()` refuses a stale checkpoint
with a precise reason (`source-hash`, `parser-version`, `resource-policy`,
`chunking-strategy`, `embedding-identity`, or `learned-state` when the stored
furniture digests cannot be read) and the job restarts cleanly with a
`CHECKPOINT_INCOMPATIBLE` diagnostic. Cancellation writes the checkpoint before
unwinding so the cancelled state is durable and resumable. A resumed run replaces
what the stopped run reported at its end, so "cancelled" does not outlive the run
that finished the document.

A window stores what it reported about its pages in the same transaction as the pages themselves. A
resumed run does not read those pages again, so a process that is killed keeps the page warnings, and
the partial coverage they mean, just like a run that was stopped. `indexing.document.extracted`
records how many page warnings a large document is stored with (`pageWarningCount`).

Before reading pages or processing passages, Keiko writes one count in the live store in a
transaction. A process that ends before the read returns leaves its start counted. When the read
returns on its own, its count is cleared. A failed count write ends that read with the SQLite error.
Pause, Cancel and an intentional close immediately restore the earlier count even if the process
exits while the reader is still unwinding.

A successful write of a new page or passage earns credit only when the next compatible run
continues beyond it. A run that repeatedly reaches the same place is refused after `maxRetryCount`
retries beyond its initial start. Changed bytes or a newer reader start a new count. An incomplete
replacement lives in temporary SQLite. Its mirrored checkpoint can show activity in the UI, but
its pages and passages disappear with the process, so the next attempt starts again and the prior
attempt stays counted. A refused replacement leaves the published text and vectors in service.

`indexing.document.extraction-started` records the pages, retry count and learned furniture count
that the checkpoint held before the run. `indexing.document.resume-decided` records the decision
before reading another page or processing passages. It includes the saved debt after applying
any verified progress, the bound, the reason and whether the reader actually resumed. A
checkpoint's `retryCount` reflects the live decision. The live read note owns the count across
process exits and replacements. A completed document has nothing left to resume.

A failure of the search or context model says nothing about the document. Its pages, its passages and
the vectors it has stay, its checkpoint ends at `failed` with its passages counted, and the next run
goes on from the first passage without a vector. It extracts no page again. A PDF is still opened
again, and the text layer of up to one page window before the resume point is read once more, only to
learn how the last page ended; nothing of it is stored a second time. Such a run came to its end, so it
spends none of the bounded retries, however long an outage lasts.

The same holds when a run reaches `maxEmbeddingBatchCount` (`RESOURCE_POLICY_EXCEEDED`) or finds that
vectors keep disappearing from the store (`PERSISTENCE_FAILED`). The batch cap therefore bounds the
work of one run, not of the document: each further run embeds up to the cap again until the document
is complete. It holds as well when the outage breaker stops the run before the document's turn: pages
without passages are cut into passages first, because a checkpoint that failed without any starts
over. If the run ended while embedding passages from a complete stored extraction, ordinary
processing continues without spending an extraction retry. A full rebuild that needs to read the
pages again spends one.

`indexing.document.failed` records how many vectors are kept (`keptVectorCount`, 0 when the document
has none yet). Only a search model that answers as another one than the pod's removes the vectors. A
document that failed on its pages or on cutting them starts over, and so does one whose checkpoint no
longer matches, for example after a changed resource policy.

Partial progress is kept only while a document has no complete index yet. An update of a document
with a complete compatible index uses a private temporary store with the same schema and encryption.
The previous version stays in service through extraction, chunking and embedding. One transaction
publishes the new version and its PDF preview, if present, after every passage has its vector.
For a table, the server prepares stored rows in connection-local temporary tables
over bounded turns, then copies the index relations with set-based SQLite statements in the live
transaction. Other staged document versions stream their rows into the transaction. A file that
cannot be read as a document leaves the previous version in service when the source policy still
permits its text.

A bounded page or table update mirrors its checkpoint so the pod can show progress. Buffered files
that wait together for an embedding request each keep their live checkpoint with the indexed version.
The temporary store ends with the process. A crash leaves the last published version available and
the next run reads the changed file again. Interrupted attempts stay counted for the bounded retry
policy. `indexing.document.embedded` names the vectors that were replaced (`replacedVectorCount`).

Tables use their usual row offsets and passage limit. Cutting a table gives other requests turns
before it writes the passage rows. The lexical index and the vectors are prepared in batches and
published together. A failed publication rolls back to the last complete version. The source policy
can withdraw text, including a file now protected by its format or path. The withdrawal stays in
force after publication. `indexing.document.restored` records the reason when a prior version is kept.

A full rebuild takes none of that as read: it starts at the first page, also of a completed document
or of one that an earlier run left half read. The bounded retries stay counted.

A page that cannot be read leaves `indexing.document.page-read-failed` on the
Activity Log (`stage` `window` or `resume`, the page number and the closed failure
kind). At the `resume` stage the document also carries an info diagnostic, because
a paragraph over the resume point may stay split.

## 6. Capability-aware fallbacks

`discoverExtractionCapabilities` reports OCR and multimodal availability as
`available | unavailable | degraded | failing`. When a capability is missing or
fails:

- text-layer and metadata indexing still complete deterministically;
- a partial-coverage quality warning is recorded
  (`OCR_CAPABILITY_UNAVAILABLE`, `MULTIMODAL_CAPABILITY_UNAVAILABLE`,
  `PARTIAL_COVERAGE`) instead of failing the job or invalidating the capsule;
- when an approved OCR/multimodal adapter is injected, its text is indexed with
  page/region provenance through the existing `PageRecord` / `ParsedUnit`
  contracts.

Capsule health distinguishes **pipeline stability** (the job succeeded) from
**retrieval quality** (coverage was partial with explicit warnings).

## 6a. Bounded text storage and the unified span reader

Storing a multi-hundred-MiB extracted text as one `document_texts.normalized_text`
column would force either an O(n) JS string at write time or an O(n²) `||` append.
DB schema **v12** adds `document_text_windows(capsule_id, document_id, window_index,
character_start, character_end, normalized_text)`: a progressively-extracted
document persists its text as one bounded row per extraction window. The on-disk
text is stored exactly once with linear growth, and the JS working set never holds
more than one window.

`readDocumentTextSpan(db, capsuleId, documentId, charStart, charEnd)` is the single
text-read primitive: it reads a bounded span via SQLite `SUBSTR` from
`document_texts` for small files, or from the one `document_text_windows` row that
contains the span (every chunk lies inside one page → one window) for large files.
All three text-read sites route through it — bounded chunking, bounded embedding,
and retrieval citation excerpts.

## 6b. End-to-end pipeline

1. **Discovery** (`extract.ts`): preflight routes a file `≥ largeFileThresholdBytes`
   with a matching progressive extractor to `extractDocumentProgressive`, which
   flushes each window (pages, parsed units, one `document_text_windows` row,
   checkpoint) in its own transaction. Small files keep the exact existing path.
2. **Orchestrator** (`bounded-indexing.ts`): a document carrying an
   `extraction_checkpoints` row is chunked by reading each parsed unit's text via
   `readDocumentTextSpan` (byte-identical chunk ids/offsets/hashes to the full-text
   chunker), then embedded in bounded windows over chunks without a vector. Within
   each pass, the query seeks after the last chunk's order and ID. A new run starts
   from the first missing vector, independent of the stored progress cursor. A
   final scan checks for gaps behind the current position. It allows one repair
   pass and records `PERSISTENCE_FAILED` if gaps remain after that pass. The durable
   checkpoint advances after each window. Its vector count is seeded from the
   store, incremented by the vectors written in each window and recounted when
   repair begins or the run ends. An incompatible checkpoint restarts with a
   `CHECKPOINT_INCOMPATIBLE` diagnostic.
3. **BFF** (`local-knowledge-handlers.ts`): exposes the resource policy
   (operator-overridable `KEIKO_LK_LARGE_DOC_THRESHOLD_BYTES`), per-document
   progress, partial-coverage / quality-warning / resumable counts, and routes the
   `resume` reindex mode to a checkpoint-resuming job.
4. **UI** (`capsule-detail.tsx`): renders per-document phase progress, a
   partial-coverage badge, retrieval-quality warnings, and a Resume control, with an
   accessible live region announcing active phases.

## 6c. Verified bounded resource use

The bounded-memory profile drives a fully-streamed synthetic fixture (the source
generates bytes per window and is never held whole). Across an 8× document-size
difference the peak single byte-window read and peak text row are **identical**
(O(window), not O(document)), persisted text grows linearly as per-window rows, and
no `document_texts` column is written for a large document. pdfjs-dist still holds
the raw PDF buffer for real PDFs (see §8); the synthetic streaming fixture
demonstrates the contract supports a fully byte-windowed source.

## 7. Backward compatibility

Files below `largeFileThresholdBytes` follow the exact existing buffer path with
no behavior change. The new columns and table are additive; existing small-file
indexing, incremental refresh, repair-failed mode, force reindex, embedding
batching, vector compatibility, and capsule deletion are unchanged and covered by
regression tests.

## 8. Known limitations

- pdfjs-dist requires the full raw PDF byte buffer to open a document; the
  progressive path bounds the _extraction/chunking/embedding_ working set and
  persists incrementally, but the raw buffer itself is held by pdfjs for the
  lifetime of the document handle. A future native byte-windowed PDF source can
  drop in behind the same `ProgressiveExtractor` contract.
- OCR and multimodal extraction are optional and disabled by default. No
  third-party OCR/vision/conversion service is required, and none is added that
  needs secrets or external customer-data egress.
- Legacy `.doc` and older binary office formats are reported with a stable
  `CONVERTER_UNAVAILABLE` diagnostic; no converter is bundled.
