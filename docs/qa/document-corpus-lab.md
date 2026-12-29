# Document corpus lab

The document corpus lab (#4836) indexes a fixed list of real public documents through Keiko's own
Knowledge Pod indexing and shows, per document, whether it was indexed, failed with the right cause,
failed with a wrong cause, hung, crashed or used too much memory. It measures and reports. It
changes nothing in `packages/keiko-local-knowledge/` and repairs nothing it finds.

It exists because one real PDF with repeated heading paths stopped Knowledge Pod indexing (#4834)
and no synthetic fixture caught it.

## Commands

```bash
npm run build:packages                      # the jobs import the built packages
npm run lab:document-corpus -- download     # fetches the pinned documents into the cache
npm run lab:document-corpus -- run          # indexes them; reads only the cache
npm run lab:document-corpus -- run          # a second run for the determinism check
npm run lab:document-corpus -- compare <first>/result.json <second>/result.json
```

The lab folder is `.keiko-lab/document-corpus-lab/` in the checkout (ignored by Git); pass
`--lab-dir <dir>` to put it elsewhere. `download` writes `cache/<sha256>` and
`download-report.json`. Every `run` whose arguments are valid writes a new folder `runs/<run id>/`, an invalid or
unreadable list included, with `result.json`,
`result.md` (the tables for a pull request, each document row with its public address) and one folder per job with its spec, its body-free
result and its peak memory. `--keep-stores` keeps each job's copied documents and store for
debugging; by default they are deleted after the job.

## What a run does

1. Validates the corpus list (below). An invalid list stops the run with exit code 2.
2. Checks every cached document against its pinned SHA-256. A changed cached file is
   `checksum-mismatch`. A file the download refused keeps the reason from `download-report.json`
   (`checksum-mismatch` when the source's bytes changed at the pinned size, `size-exceeded` or
   `size-mismatch` when its size changed too, `not-available`, …); a
   file that is simply absent is `not-available`. All are findings, and the run continues with the
   others.
3. Indexes every document in its own job, then all documents in one job, then the same
   all-documents job cancelled in the middle and resumed, then the negative control.

Every job runs in its own Node process with a fresh store under the run folder, never the person's
own Keiko folder, and with `KEIKO_OS_KEYCHAIN=off`. The global `fetch`, the product's network path,
is replaced in the job process before any product code loads, so a call to it fails loudly; nothing
in a job needs the network, and the run itself never fetches anything. A job inherits only an
allowlist of variables (`INHERITED_ENVIRONMENT` in `job-runner.mjs`: what Node and the OS need to
start a process and find a temporary folder, plus `KEIKO_USEARCH_BINARY_PATH` for the digest-checked
vector runtime); every other variable, the product's tokenizer switches (`KEIKO_LOCAL_KNOWLEDGE_TOKENIZER`, `KEIKO_QWEN3_TOKENIZER_*`) included,
stays out, so two machines index alike.

## Same setup as the product, and the differences

A job composes `runIndexingJob` the way `buildIndexingOptions` in
`packages/keiko-server/src/local-knowledge-handlers.ts` does: `createDefaultParserRegistry`,
`createProgressivePdfExtractor`, `DEFAULT_LARGE_DOCUMENT_RESOURCE_POLICY`, `nodeWorkspaceFs`
(`@oscharko-dev/keiko-workspace/internal/fs`, as the server imports it) and an `AbortSignal`. It
uses only public exports, from the same entries the server imports them from (the policy from
`@oscharko-dev/keiko-contracts/runtime/local-knowledge-large-document`, since the package root
exports it as a type only), and checks before any job that every export it composes is there: a
missing one is a lab failure, never a job run without it. The differences, stated again in every result's `setup`:

- **OCR is off** (`nullOcrAdapter`, OCR capability `unavailable`). OCR quality is out of scope and a
  run must be the same on every machine. A page without a text layer therefore ends with the
  product's own "no text" outcome.
- **The embedding function is local**: the package's deterministic `scriptedAdapter` from
  `@oscharko-dev/keiko-local-knowledge/testing`, given the array batch port (`requestBatch`) the
  server's adapter always has. The product embeds through its shared flush window only when that
  port exists, so the jobs take the production lane. No model and no network is needed.
- **The store is encrypted with a fixed lab key**: like the server, every job store opens with
  `encrypted-key-provider`, so the sealed-span and sealed-label code of the store runs; the key is
  derived from a public label instead of the vault key, the same in every run and no secret. The
  store opens without the server's log sink, which only logs (recovery, the state-path check,
  corruption quarantine, a refused encryption) and changes nothing that is indexed. The section paths
  property test opens its store the same way.
- **No vector index options and no abandoned-job recovery on open**: the vector index serves only
  retrieval, which the lab does not run; on open the server keeps a valid resumable `running` job
  and ends every other one left `running` as `failed` with `INDEXING_INTERRUPTED` (or `cancelled`),
  marking the capsule `error`. The lab's jobs end on their own, so no healthy outcome changes; a job
  the lab reports as `job-left-running` is one the server would end that way after a restart,
  unless it is a valid resumable job, which the server keeps for resume.
- The operator variables the server reads (`KEIKO_LK_LARGE_DOC_THRESHOLD_BYTES`, discovery limits,
  contextual retrieval) never reach the job; the defaults apply.
- **No audit sink** (the server passes `createSqliteAuditSink`), and the **log sink** only feeds the
  job's heartbeat. Neither changes what is indexed.
- **No embedding preflight cache scope and no id source**: each job is a fresh store with one
  capsule, so there is nothing to share or to number apart.
- **No search-model reader** (`searchModel`): the server passes it so that a pod can answer questions
  while it is indexed. The lab asks none, and the reader changes nothing that is indexed.
- **Resume** is `resume: true` on a store reopened in the same process, without the server's
  choice of which interrupted job to resume and without superseding it.
- **The source** is one folder source with `recursive: false` over copies of the documents named
  `<id>.<extension>`, never the original file names. The corpus is flat, so neither changes an
  outcome. Before each run the server resolves a source root to its real path, refuses one in a
  denied location and stores the resolved root (`canonicalizeCapsuleSourceRoots`): the deny list
  (`isDenied`) and Keiko's own program, installation and data folders (`installationDenialCause`). The
  product's own discovery resolves and admits the root again inside every job. The lab applies the
  server's deny list, `isDenied`, to each job folder's real path, resolved natively as the server resolves it
  (a substituted drive or a short name included), before the job: a hit is a lab failure (exit
  code 2) that says to pass `--lab-dir` outside it, never a job that would only measure where the
  lab put its files. The second half is private to the server, so the lab does not check it: do not
  put the lab folder inside a Keiko installation or its data folder. It does not rewrite the stored root. A checkout under `.claude` is such a
  location, so the default `.keiko-lab` inside one is refused; the recorded runs pass `--lab-dir`.
- **The pod** is created with the lab's fixed embedding identity, which carries an
  embedding-space fingerprint, a fixed id and storage reference, and no audit sink. The server
  creates a pod with a provisional identity without a fingerprint and a random id, and its first
  run adopts the identity from the embedding preflight probe (`adoptPreflightIdentity`). The lab's
  jobs take the identity compatibility check instead, so the adoption path is not exercised; the
  preflight probe itself still runs in every job.

## The corpus list

`scripts/testing/document-corpus-lab/corpus.json` holds 40 to 80 entries. No document is ever
committed: an entry holds only the address, SHA-256, size in bytes, licence or terms with a link,
the properties the document stands for, how the property was checked, and the expected outcome
with its reason. The loader refuses a list that breaks a rule: schema, unique ids, digests and
addresses, HTTPS only, sizes within 256 MiB per file and 2 GiB in total, every required property
covered or declared uncovered with its reason, entry count within range.

Required properties (issue #4836): `multilingual-cyrillic`, `mixed-scripts`, `repeated-headings`,
`rotated-pages`, `identity-h-without-tounicode`, `image-only-pages`, `acroform`, `xfa`,
`encrypted-user-password`, `encrypted-owner-password-only`, `linearized`, `object-streams`,
`broken-xref`, `large-docx`, `large-xlsx`, `large-pptx`. Further ones: `plain-text-pdf`,
`large-pdf` (over the 64 MiB large-file threshold, so it takes the progressive path),
`right-to-left-script`, `cjk-script` and `indic-script` (text in Arabic or Hebrew, Chinese,
Japanese or Korean, and Devanagari scripts).

Every required property has at least one entry and most have several. A list may declare a required
property uncovered in `uncoveredProperties` with its reason, which every result's property table then
repeats; the list declares none today. A declared property that an entry does cover is refused, so
such a gap closes in the list as soon as a source is found.

Sources are addresses that do not change: files in public repositories at a full commit SHA,
year-pinned public-domain government documents and archive items. A changed source is a clear
error for that entry (`checksum-mismatch`, or `size-exceeded`/`size-mismatch` when the size changed
too), never a new baseline. An address that is gone is reported as `not-available`. A document whose
terms allow non-commercial use only does not belong in the list.

### Expected outcomes

A failed expectation must name a cause from the closed sets below; a list with any other cause is
refused, so a typo cannot stand as a permanent finding.

The expected outcome of every entry is fixed in the list **before the first run**, derived from the
document's property, never copied from an observed result. Where the right outcome is really open,
the entry says `undecided`; it is reported and never counted as green.

| Expected              | Meaning                                                                                                                                                                  |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `indexed`             | The document is extracted and chunked, and has vectors.                                                                                                                  |
| `skipped-unsupported` | The product reports the document as unsupported (for example a PDF without any text layer while OCR is off).                                                             |
| `failed` + cause      | The document fails, with this closed cause code from the product's event stream, for example `DISCOVERY_FAILED:ENCRYPTED_DOCUMENT` for a PDF that needs a user password. |
| `undecided`           | The right outcome is open; reported, not counted as green.                                                                                                               |

Observed outcomes may also be `empty` (processed without any chunk), `not-embedded` (chunks but no
vector and no failure), `missing` (no outcome for the document at all), `hang`, `crash`,
`memory-limit`, `unchanged` (only on a resume, for a document whose earlier state the product keeps),
and, for a file the run cannot use, `not-available`, `checksum-mismatch` or another
download reason. No entry can expect any of these, so each is always a finding, for an undecided entry too, and so is an event
no document name fits, kept under the key `(unattributed)`: one whose path is not exactly the name of a
file the lab placed in the job's folder goes there too, so a name the product made up never enters the result. Product output is untrusted: every
event is checked against the product's closed `IndexingEvent` union, and an event of another kind
(`malformed-event:unknown-kind`), without the fields the lab reads, or with a value outside its
union (a document id or path that is not text, a skip reason, a failure without a code, a count
that is not a whole number, a terminal event whose result status differs from its kind: `succeeded`
for `job-completed`, `cancelled` for `job-cancelled`, `failed` for `job-failed`) is the job's finding
`malformed-event:<kind>`, never a fault of the lab; so is any event after the job's end
(`malformed-event:after-end`), which is no progress either, and so is a step or event the lab cannot copy as plain data (a getter
that throws, a revoked proxy, a function; `malformed-event:unreadable`): the lab checks and tracks only
its own copy. Only those three terminal kinds end a job. A document's cause is the
`IndexingJobError.code` the product reports for it; the message is kept only as a SHA-256. The
product's parser diagnostics (for example `ENCRYPTED_PDF`) are not on the public event stream, so
the lab does not read them, and it does not judge warnings. Nor does it see which headings the product detects: the PDF parser finds sections by its own layout heading detection, not the outline, and no public export shows the section paths. For the `repeated-headings` documents the lab therefore judges the outcome, and the section paths property test below checks that repeated paths stay unique.

## Invariants, checked after every job

1. **No job stays `running`**: `findResumableJob` returns nothing for the capsule when the job has
   ended, read in the job's own process before any store reopen could recover the row.
2. **Every failure names its real cause without content**: the code belongs to the product's closed
   sets (`DISCOVERY_FAILED:<DiscoveryErrorCode>`, `IndexingErrorCode`, `RESOURCE_POLICY_EXCEEDED`,
   `INDEXING_INTERNAL_ERROR`, the embedding-stopped codes; a test pins this list against the
   product's sources) and is never `INDEXING_INTERRUPTED` for an in-process failure. Product output is
   untrusted: a code outside those sets, or an error name that is no plain identifier, could carry a
   path or document text, so the result holds it only as `open:<digest>` or
   `unnamed-error:<digest>`, still a finding. A throw that
   escapes the product's iterator, its start included, is a finding (a thrown value the lab cannot
   even inspect, such as a revoked proxy, is `unreadable-error`), and so is a failure of any step after the job has
   started (reading the job row, the pod summary, closing or reopening the store), named by step and
   error name. A job failure that no event names for the document is a finding too.
3. **Every job ends as its documents say**: the status a job must end with follows from the fixed
   expectations of its documents and the product's own rule (all documents failing, or more failed
   documents than documents indexed or skipped, ends `failed`; the product leaves only walk-level
   scope errors out of that count, so an expected cause the discovery walk can also report leaves
   the status open). A job whose documents are expected to index but which ends `failed` is
   a finding, and so is a job cause outside the closed sets or `INDEXING_INTERRUPTED`. Undecided
   entries that could tip the rule leave the status open, but a job that never reached its end is
   always a finding (`job-without-end`), and so is a single or all-documents job, or the resumed run, that
   ends `cancelled`, which the lab never asks of them (`cancelled-without-cancel`). The product raises a counter for every document it settles
   before the event leaves, so in every run that reached its end its counters (processed, failed and
   skipped documents) must equal the documents the lab saw settle; otherwise the run shows
   `job-counters-inconsistent`.
4. **Cancel and resume**: the all-documents job is cancelled through its `AbortSignal` once half of
   the documents have settled, then resumed with `resume: true` on a reopened store. In the shared
   flush lane documents settle in groups, so the cancel lands on the first event at or past half. The product
   names an unchanged or already-embedded document only by id, so the resumed run learns the names
   from the cancelled one; an event no name fits is a finding. The lab checks
   that the cancel really landed in the middle (at least one document settled, not all of them).
   Only one other outcome means the lab could not test, and then the run's result does not count
   (exit code 2): the lab sent the cancel, the run ended `cancelled`, and it settled every document
   only through work already under way when the cancel came, neither run shows any other problem, and
   the resumed state equals the uninterrupted job (if either does not hold, the step reports it as the
   product's finding). The product checks for the cancel
   before every flush group, so only the rest of the group already settled may follow the cancel; the
   lab counts each document first reported (a discovery included) and each embedding request made through its own adapter
   after the cancel, wherever the run stopped and whether or not it reached its end, and either one is new work; both counts stand in the
   result next to where the run stopped. Every other outcome is the product's
   finding, fail-closed, reported with every other problem of both runs and never as a lab failure:
   a cancelled run that ends `failed` is `cancelled-run-failed:<code>`, whether the fatal failure came
   with the cancel or before it was sent; a run whose documents never settled far enough for the
   cancel to be sent is `cancel-not-reached:<count>`; a run that ends `cancelled` though the lab never
   sent the cancel is `cancelled-without-cancel`; a run that ignores the cancel, or starts new work
   after it, is `cancel-not-honoured`; and counters that report fewer
   settled documents than the lab saw settle before it cancelled, more than the corpus holds, or other
   than the documents the lab saw settle are `job-counters-inconsistent`. The cancelled
   run's own job cause is judged like every other job's. The resumed state (job status, every
   document's outcome, cause and message digest, document, chunk and vector counts) must equal the uninterrupted
   all-documents job, on every path with a resumed run. A resumed run that reaches its end must also
   report every document, an unchanged one as skipped; `resume-document-not-reported:<count>` names
   how many it passed over in silence. The cancel is sent when a document settles, so no document is
   in the middle of its extraction then: continuing a partly read large document from its checkpoint
   is not tested. Where the all-documents job or the cancel job
   has no result, the resumed run never came, either side has no end, or either side has no pod counts, that part is not
   comparable (`null`, `cancel-resume-not-comparable`),
   never a difference nobody measured; the missing side is its own job's finding.
5. **Memory**: peak resident memory per job stays below **2 GiB**. The job process is preloaded
   with `scripts/lib/peak-rss-reporter.mjs`, which stops it at the limit. A job counts as stopped
   for memory only by its peak file or the watchdog's own last line on stderr with this job's
   limit, so product text that merely quotes the marker cannot make a job a `memory-limit`. The limit is a constant in
   `job-runner.mjs` and is written into every result; it is never raised silently.
6. **Consistency**: a document gets the same outcome, cause and message digest alone and inside the
   all-documents job. An
   all-documents job that left no result (a crash, a hang, the memory limit) or no end is a finding,
   and its comparison with the single jobs is `null`, shown as "not comparable"; a document whose
   single job left no result or no end is not compared, so no difference is claimed for it.

A job that makes **no progress for 10 minutes** is classified as `hang` and stopped. Every product
event before the job's end, readable or not, and every activity-log line of the job counts as
progress, and so does growth of the job's
store past the largest size seen so far: a large PDF is extracted and stored window by window
without an event or a log line in between. A store rewritten in place or shrinking is no progress, and
neither is growth past 4 GiB (`STORE_PROGRESS_LIMIT_BYTES`, written into every result; the largest
store of the corpus stays far below it), so a loop that only rewrites the store or keeps appending
to it still ends as a hang. The job's process stays alive while the product works, so an iterator
that waits on a promise nothing will settle falls silent and ends as a hang, as the server would
stall; any exit after the product was called, Node's code 13 included, is a crash. The store is checked each time the 10 minutes
run out, so a job is stopped at the latest after 20 minutes without any progress. A job is never called a hang
because of its total duration: the product's 60-minute `maxWallClockMs` guards one step without
progress, and a healthy large document may keep delivering for longer.

## Negative control

Part of every run. A copy of the first PDF and the first Office file whose undamaged copy is
expected to index is damaged on purpose at run time: the PDF is cut after its first 64 bytes, the
Office file loses the signature of its ZIP end-of-central-directory record. Each must be reported
as `failed` with `DISCOVERY_FAILED:MALFORMED_INPUT` at exactly that entry: a failure event names
the damaged document itself, and its job shows no other problem. Otherwise the run ends with exit
code 2 and its result does not count; `result.md` says so at the top and marks every table
"(not counted)".

## Exit codes

| Code | Meaning                                                                                                                                                                                   |
| ---- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0    | Every decided document as expected, every invariant held. Undecided entries are listed apart.                                                                                             |
| 1    | At least one finding (`compare`: the two runs differ; `download`: a document is not verified in the cache).                                                                               |
| 2    | The lab itself failed: invalid list, product not built, empty cache, a job in which the lab itself failed, cancel not in the middle, negative control not red. The result does not count. |

The lab "failed inside a job" only when the job's process exits with code 3 **and** has written its
own record (product modules, store, capsule or extraction capabilities failed before the first
`runIndexingJob`, building a run's options failed, which the resumed run repeats unchanged, or the
lab's own code failed while tracking the events), exits with code 74 because it could not read its
spec or write its result (a full disk, a locked file) and said so first over its channel, could not be
started at all, ended, fell silent or passed the memory limit before it called the product (the
child says so right before each `runIndexingJob` and waits until the message is written to the
channel, which the parent reads before the child's close event, so loading the product, the extraction
capabilities and the store are the lab's own setup), or left a file the lab
cannot read afterwards (its result after it said the result was written, or its peak memory; a completed job without a
peak memory would leave invariant 5 unchecked). A
clean exit after the child called the product, without a result and without saying it wrote one,
was ended by the product: a `crash`. So is a bare exit code 3 (a native `abort()` also gives it on
Windows) or an unannounced 74 after that point. When a run fails this way, `result.json` still lists the single-document rows, the
all-documents job and the cancel-and-resume step gathered before the failure, marked as not counted; the cancel step keeps
where the cancel landed.

Any other error inside `run` or `download` (a full disk, a file held by another program, a lab
folder that is a file; a list that cannot be read also leaves a failed result) is a lab failure too: exit code 2, named only by the error's name, never a crash that would read as exit
code 1. A download asks for the stored bytes without a transfer encoding; a server that encodes anyway
announces the encoded length, so only the streamed size check judges the size then. A download
names an entry `not-available` only when the address or its stream fails (a body the
remote side broke after its headers included); an error of the local cache stops the download as a
lab failure.

The last line of `run` gives the number of undecided entries and names every required property the
list declares uncovered, and so does the summary in `result.md`, so a `PASS` never hides them.

`compare` compares two `result.json` files on every field except durations, peak memory and the run
id. Where the cancel landed is compared too: extraction is sequential and the cancel is sent at a
fixed settled count, so a shift is a determinism finding. A result that does not count (exit code 2) cannot confirm
another: `compare` refuses it with exit code 2.

## Section paths property test

`scripts/__tests__/document-corpus-lab-paths.property.test.mjs` (seeded, on
`tests/support/property-testing.ts`) registers a generated parser through
`createParserRegistry` / `registerParser` that emits arbitrary section lists: repeated and empty
paths, headings that look like an ordinal suffix (`Intro (2)`), Cyrillic, mixed scripts and one
title in composed and decomposed form. Each list is indexed with `runIndexingJob` into a fresh
store. The store refuses a duplicate stored path, so a succeeding job with no failed document
proves uniqueness. No public reader exposes the stored paths, so they are not compared pairwise.
Against a build of the parent of 6f46e0c9d (before #4834) it fails on the first case:
`KEIKO_PROPERTY_SEED=460922959`, counterexample `[["Résumé"],["Résumé"]]`, cause
`UNIQUE constraint failed`.

## Not in this lab

Retrieval quality, ranking, chunking changes, parser repairs, OCR quality, any UI or CI, nightly
runs and change triggers (they need CI and stay with the maintainers). Every finding is listed with
the document's address and the reported cause, not repaired. A document that makes the process
crash or grow without limit goes to private vulnerability reporting
([SECURITY.md](../../SECURITY.md)), not into an issue or pull request.

## Windows

Everything runs natively on Windows 11. Job processes start hidden (`windowsHide`). Do not build
or type-check the packages while a run is going: the jobs load the built packages, and a build that
is cut off leaves them half-written, so the next job cannot set itself up (exit code 2). A job's
folder is removed with retries, because a scanner or a closing database can hold a file for a
moment; a folder that still cannot go is kept and named in the log. Keep the lab
folder on a data drive with room for the cache (about 200 MB) plus one more copy of the corpus and
its store: each job copies its documents into its own folder and removes that folder when it ends,
unless `--keep-stores` keeps them all.
