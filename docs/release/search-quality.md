# Release search quality

The release-cut pull request, the release request, the publish job and the evaluation publisher with
`--public-release` run one check against the committed tree.

**The check reports and does not stop a release.** When a comparison is missing or refused it prints
a `NOTICE` with the reason, writes it to the job summary and passes. `SEARCH_QUALITY_BLOCKS_RELEASE`
in `scripts/check-release-search-quality.mjs` is the one switch; with it set to `true` the same
findings fail the run. Where this page says that the gate refuses or requires something, it reports
it while the switch is off.

Fetch tags,
commit the release candidate, then run:

```sh
git fetch --tags origin
node scripts/check-release-search-quality.mjs
```

The check prints whether a measurement is needed. It reads the public npm version list and picks the
highest stable version below the candidate, even on a publish retry. Its baseline is the commit at
the matching `vX.Y.Z` tag. The measurement tool can get the digest of any available Git ref:

```sh
node scripts/check-release-search-quality.mjs --digest <ref>
```

The output is one lowercase hexadecimal SHA-256 digest. Use the same gate script for both refs. It
reads Git blobs for indexing, embeddings, retrieval and ranking. Memory recall is not part of it. Its source inventory and npm
dependency projection live in
[`search-quality-sources.mjs`](../../scripts/lib/search-quality-sources.mjs). Workspace release
versions, test sources and checkout line endings do not affect the digest.

## Measurement document

The independent measurement tool writes
`docs/release/search-quality/<candidateDigest>.json`. Commit that file to the release-cut pull request.
The gate reads it from the candidate commit. After a new measurement for the same version, delete the
older file: two records for one version fail the gate. Every file in that directory must be a record. The schema accepts only the fields listed here at each
level, with no duplicate keys. Use UTF-8 JSON. Keep datasets and models public and use portable
identifiers with ASCII letters, digits, hyphens and underscores only, starting with a letter or digit,
at most 96 characters; the same holds for metric names. Omit local paths, network
locations, credentials, data samples and absolute quality scores.

| Field                                 | Value                                                                                                                                                                                                                         |
| ------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `schemaVersion`, `kind`               | `1`, `"measurement"`                                                                                                                                                                                                          |
| `candidateVersion`, `baselineVersion` | Package versions without the leading `v`                                                                                                                                                                                      |
| `candidateDigest`, `baselineDigest`   | Lowercase 64-character search digests                                                                                                                                                                                         |
| `candidateCommit`, `baselineCommit`   | Lowercase 40-character Git SHAs. The candidate SHA records the measured source before the evidence commit. Publication binds the released code by digest, which survives squash merging. The baseline SHA must match its tag. |
| `measuredAt`, `toolCommit`            | UTC timestamp `YYYY-MM-DDTHH:mm:ssZ` and 40-character SHA of the measuring tool                                                                                                                                               |
| `models`                              | Nonempty array of `{ "role": "...", "id": "..." }` objects with unique roles                                                                                                                                                  |
| `datasets`                            | Nonempty array of `{ "name": "...", "sha256": "..." }` objects with unique names and lowercase SHA-256                                                                                                                        |
| `tracks`                              | Object with the seven exact keys below                                                                                                                                                                                        |
| `negativeControl`                     | `{ "commit": "...", "digest": "...", "tracks": { ... } }` for a deliberately broken build, using the same baseline, models, datasets, questions and metrics                                                                   |

| Track key                | Required metric                               | Minimum paired questions |
| ------------------------ | --------------------------------------------- | -----------------------: |
| `identifier-alone`       | `hitsAt10`                                    |                       40 |
| `identifier-in-question` | `hitsAt10`                                    |                       40 |
| `whole-questions`        | `ndcgAt10`                                    |                      300 |
| `multi-hop`              | `ndcgAt10`                                    |                      180 |
| `multi-hop-inference`    | `hitsAt10`                                    |                       40 |
| `long-files`             | `ndcgAt10`                                    |                       60 |
| `indexing-time`          | Median build time and mean embedding requests |    Three builds per side |

For the inference track, take every inference question from the same frozen multi-hop set.
Keep the same question IDs, corpus, support labels, models and retrieval settings on each side.
Record a hit when one of the first ten returned documents belongs to the question's reference set.
Compute the paired binary difference and its interval separately. The existing aggregate ranking
check still uses all multi-hop questions. A gain on other question types cannot offset an inference
regression. The reporting switch and waiver rules apply to both tracks.

A quality track maps each metric name to an object with `questions`, `meanPairedDifference` and
`interval95` (two numbers, lower and upper). Metrics are on a normalized, higher-is-better scale.
Report candidate minus baseline, so differences range from -1 to 1. An interval is worse when its
upper endpoint is below zero. Additional metrics use the same schema and give the gate another
check to enforce. For example, an identifier track can contain:

```json
{
  "hitsAt10": {
    "questions": 40,
    "meanPairedDifference": -0.003,
    "interval95": [-0.01, 0.002]
  }
}
```

For the MultiHop identifier-in-question comparison (#4861, #4885), record `hitsAt4` beside
`hitsAt10` in the `identifier-in-question` track. Pair the same question IDs and judgments in both
metrics and include both in the matching negative control. Keep the 1.5.18 comparison as a separate
paired receipt whenever the release baseline has advanced. A question counts once when any relevant
passage is among the first four. Inspect losses before and after lexical coverage weighting, dense
fusion and final passage selection. Report the two cutoffs separately. A gain at ten can hide a lost
answer at four. The validator checks every supplied metric but currently requires only `hitsAt10`
for this track.

The indexing track contains exactly two keys, `baseline` and `candidate`. Each holds three
positive `buildMs` samples and a nonnegative `meanEmbeddingRequests`. Indexing is worse when
both the median of those samples and the mean requests exceed baseline by more than 20%.
The negative control breaks one search function on purpose, in a source commit of its own inside the
digest's inventory, so that its `commit` and `digest` differ from the candidate's and the baseline's. It lists only the tracks measured on that
broken build: at least one quality track, each with the metrics and question counts of the candidate,
and `indexing-time` only if it was timed, then with a `baseline` block identical to the candidate's.
At least one quality track must measure worse. A metric's mean difference must lie inside its
interval. The gate computes all verdicts. The control's `commit` and `digest` are attested: the gate checks their form and that they differ, and does not resolve them, because the broken build is never merged.

## Emergency waiver

For an urgent fix of a severe customer defect, the release owner can approve a one-release
waiver for a stable version. Use the same file location and commit the exact fields `schemaVersion`
(`1`), `kind` (`"waiver"`), `candidateVersion`, `candidateDigest`, `lastMeasuredVersion`, `reason`
and `approvalReference`. Write `reason` in plain words: a path, a dotted host or file name, or text such
as `and/or` is refused. The check cannot tell a bare host name from a word, so keep those out too. The approval is a comment by the release owner on an issue of
`oscharko-dev/keiko`, never edited, referenced as
`github-issue-comment:oscharko-dev/keiko#<issue>#<commentId>`, the same reference the [reviewed
release catalog entry](release-impact-runbook.md) carries for a high or critical fix in that version.
Its body must be the exact line below with the candidate version, digest and lowercase SHA-256 of the
UTF-8 reason.

```text
Approve search-quality waiver <candidateVersion> <candidateDigest> <reasonSha256>
```

A release counts here once a stable version is on npm. The gate requires a prior published measurement before it admits a waiver. The run log and job
summary record that search quality was not measured. The next release must supply a full result
against the last measured version, even if its digest is unchanged from the waived release.
The gate reads the version identities of committed records at their published tags. It computes
the recovery baseline digest using the current source inventory.
