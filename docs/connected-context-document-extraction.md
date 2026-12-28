# Repository Search — bounded document extraction (Issues #1285, #4757)

Repository Search remains a fast, code-first grounded search capability. Issue #1285 adds a
bounded, request-local fallback so that everyday business documents that are **explicitly
connected** to a chat are no longer silently ignored. The fallback extracts safe text from
`.docx`, `.xlsx`, and text-layer `.pdf` files, includes that content as distinguishable repository
evidence, and reports stable diagnostics for files that cannot be used. Issue #4757 extends it from
individually connected files to connected folders and to the connected-folder tool, and raises the
file size it accepts.

This document records the reuse/generalization decision (an Expected Verification deliverable), the
enforced bounds, the diagnostic taxonomy, and the trust-boundary guarantees.

## Reuse / generalization decision

**Decision: reuse the existing Local Knowledge parser adapters through a new, pure public API in
`keiko-local-knowledge`; integrate in `keiko-server`. Do not duplicate parser logic, and do not add
a parser dependency to `keiko-workspace`.**

The DOCX/XLSX/PDF parsers already exist in `keiko-local-knowledge` (`src/parsers/{docx,xlsx,pdf}-parser.ts`,
Epic #189) and already pull their runtime dependencies (`yauzl`, `pdfjs-dist`). Reusing them adds **no
new supply-chain dependency**.

The architecture gates (`.dependency-cruiser.cjs`, severity `error`) constrain where the bounded
extractor can live:

- `keiko-workspace` is a leaf package: it may depend only on `keiko-contracts` and `keiko-security`
  (ADR-0019 direction 3b). It therefore **cannot** import the Local Knowledge parsers, so the
  pre-existing text-only `keiko-workspace/src/document-extraction.ts` (the Issue #148 conversation
  attachment path) is intentionally **not** the host for this feature.
- `keiko-local-knowledge` may depend on `keiko-contracts` + `keiko-workspace` + `keiko-model-gateway`
  (direction 3e); it is the only package that may compose the parsers.
- `keiko-server` may depend on both `keiko-local-knowledge` and `keiko-workspace` (direction 6a); it
  bridges them.

Accordingly:

- **`keiko-local-knowledge`** gains a pure public function `extractBoundedDocumentText(input, options)`
  (`src/bounded-document-extraction.ts`). It wraps the existing parser singletons, surfaces their
  internal `normalizedText` as a bounded, UTF-8-capped projection, and returns a discriminated
  outcome. It performs **no** filesystem access and **no** redaction — bytes in, text out — mirroring
  the parser adapters themselves.
- **`keiko-server`** owns one reader, `connected-document-reader.ts`, which reads bytes through the
  workspace path-safety primitives, enforces the input cap, calls the bounded extractor and redacts
  the text. Two callers share it: `grounded-document-evidence.ts` produces request-local
  `document-extract` evidence atoms + excerpt windows (or a stable diagnostic) for the grounded
  orchestrator, and `connected-folder-documents.ts` injects it into the `folder.files` tool, so a
  document one of them can answer from is never invisible to the other.
- **`keiko-workspace`** searches document text only through the injected `ConnectedFolderDocuments`
  port (`connectedFolderDocuments.ts`); it has no parser dependency.
- **`keiko-contracts`** is extended additively (no schema-version bump): a `document-extract`
  evidence provenance kind, four document diagnostic omission reasons, and an optional
  `documentFormat` discriminator on the browser citation.

A shared bounded-parser contract in `keiko-contracts` was rejected: `keiko-contracts` is a pure-data
leaf and must not carry parser logic or the internal `normalizedText` representation.

## Supported formats and enforced bounds

Supported (extracted): `.docx` (OOXML text), `.xlsx` (sheet/cell text within budget), text-layer
`.pdf`. The read bounds are enforced in `keiko-server/src/connected-document-reader.ts`, the evidence
bounds in `keiko-server/src/grounded-document-evidence.ts`:

| Bound                                         | Value  | Enforcement point                                           |
| --------------------------------------------- | ------ | ----------------------------------------------------------- |
| Max input file size                           | 64 MiB | `fs.stat` **before** any byte read or parser execution      |
| Max extracted text kept per document          | 4 MiB  | bounded extractor output clamp                              |
| Max parser units per document                 | 20 000 | parser `maxUnitsPerDocument` (bounds paragraphs/rows/pages) |
| Per-document parser timeout                   | 5 s    | `AbortSignal` + parser deadline (30 s for a tool call)      |
| Max evidence text per document                | 32 KiB | window selection                                            |
| Max total extracted text per grounded request | 64 KiB | per-request aggregate budget                                |
| Max excerpt window size                       | 8 KiB  | matches the context-pack assembler per-excerpt cap          |
| Max excerpt windows per document              | 8      | windowing of the extracted text                             |

A document whose text exceeds its evidence budget contributes the windows that match the question,
its start, and a cross-section, so a fact on a late page is found. A `scope-incomplete` marker says
that the evidence is partial.

### Connected folders

Only explicitly connected scopes are eligible. A `files` scope reads the files it names. For a
directory or workspace root, `grounded-folder-documents.ts` searches the text of at most 300
documents within 20 seconds, or half of the remaining request time, and selects:

- up to eight documents when they lead: the code-first search kept no text, at least half of the
  folder's files are documents, or the question asks for documents;
- otherwise at most two documents that clearly match the question, beside the text evidence.

A folder with more than 4 000 files whose text already answered is not walked a second time unless
the question asks for documents. Nothing is parsed for an implicit workspace scope. The walk that
finds the documents replays the directory listings the request already read, so it repeats no
listing up to 50 000 entries. A directory that cannot be listed ends that walk, not the answer: the
documents found so far are used and the Activity Log line reports `searchIncomplete`.

## Diagnostic taxonomy

Every non-usable connected document produces a stable diagnostic. The bounded extractor returns an
outcome which the server maps to a `CandidateOmissionReason`:

| Condition                                                    | Extractor outcome         | Omission reason      |
| ------------------------------------------------------------ | ------------------------- | -------------------- |
| File over 64 MiB, or Office content above its unpacked limit | `oversized`               | `size-exceeded`      |
| Legacy/other document format (`.doc`, `.ppt`, `.odt`, …)     | (not parsed)              | `unsupported-format` |
| Scanned / image-only PDF, or empty-but-valid container       | `no-text-layer` / `empty` | `no-text-layer`      |
| Corrupt / truncated container                                | `malformed`               | `malformed-document` |
| Password-protected / encrypted (CFB-wrapped OOXML)           | `encrypted`               | `encrypted-document` |
| Per-document timeout                                         | `timed-out`               | `budget-exhausted`   |
| Per-request aggregate budget exhausted                       | —                         | `budget-exhausted`   |
| Denied / escaping path                                       | —                         | `outside-scope`      |
| Unreadable (I/O error)                                       | —                         | `tool-unavailable`   |

An Office file is a compressed package, so a small file can hold very large content. The bounded
extractor counts the unpacked size of the parts it reads, and only of those (not of pictures, for
example); above a limit the document is `oversized`, whatever the compression ratio:

- `.docx`: 16 MiB per part; there is no limit for all parts together.
- `.xlsx`: 32 MiB per part, 256 MiB for all parts together.
- `.pptx`: 16 MiB per part, 128 MiB for all parts together. This applies where the extractor is given
  a presentation, such as a Chat attachment; as a connected document it is an `unsupported-format`.

These values hold at the 64 MiB file limit. A caller that accepts only smaller files lowers a limit
to ten times its own file limit where that is less.

Whenever at least one connected document is skipped, a `scope-incomplete` uncertainty marker is added
that names the document and the reason in plain words, so the answer can say why a file was not used.

The `folder.files` tool returns the same conditions to the model as the closed reasons `no-text-layer`,
`encrypted`, `damaged` and `too-large`, with the instruction to tell the person. A Knowledge Pod
without a single readable file answers with the list of those files and their reasons.

Encryption detection covers OOXML documents wrapped in a Compound File Binary (OLE2) container (the
common password-protected Word/Excel/PowerPoint case, signature `D0 CF 11 E0 A1 B1 1A E1`), which the
parsers report as `ENCRYPTED_DOCUMENT`, and PDFs that pdfjs refuses without a password, which the PDF
parser reports as `ENCRYPTED_PDF`. Both map to the `encrypted` outcome. OCR is out of scope.

## Evidence semantics

- Document excerpts carry a distinct `document-extract` provenance kind. Line ranges index the
  extracted-text projection (DOCX text and table-row lines, where a paragraph may span lines at its
  soft breaks / XLSX row / PDF logical lines, rebuilt from the page layout), not original on-screen
  lines; the model prompt labels them `Document evidence (<FORMAT>, extracted text)` and the browser
  citation carries a `documentFormat` discriminator + format badge.
- Extracted document content is **not** persisted as a Local Knowledge capsule, vector, index, or
  cache. It exists only for the duration of the grounded request or tool turn; the redacted text one
  request already read is kept in memory for that request alone and dropped with it. Because document evidence is
  request-local and not part of the micro-index file-state key, a scope carrying documents is not
  served from or written to that cache.

## Trust boundary

- Bytes are read through `resolveWithinWorkspace` + `containedRealPathInfo` + the always-on deny
  list, identical to every other workspace read. Denied or escaping paths never reach a parser.
- The Local Knowledge extractor is pure and does not redact. The server module calls
  `redact()` on the extracted text **before** it enters any excerpt window, prompt, or citation, so
  credential-shaped strings inside a document cannot reach the model, the citation surface, or the
  evidence manifest.
- No path safety, deny rules, redaction, evidence semantics, Model Gateway boundaries, or
  deterministic verification are weakened. Model calls stay behind the Model Gateway; the
  orchestrator remains the workflow authority.

## Out of scope (unchanged)

OCR; vision / multimodal image analysis; embedded image parsing; legacy `.doc` parsing; persistent
indexing, vector storage, Local Knowledge capsules, or hidden caches.
Local Knowledge remains the recommended product path for large, old, complex, OCR-heavy, image-heavy,
or durable retrieval use cases.
