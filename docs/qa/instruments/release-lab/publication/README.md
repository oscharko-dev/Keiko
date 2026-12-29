# Publication qualification

Package 1 defers LAB-0128, LAB-0129, LAB-0131 and LAB-0132 in the qualification command.
Its offline tests exercise the publication driver and receipt checks directly. Use the command
below from package 2 onward with a private evidence directory and a separate report destination.

```sh
node scripts/testing/release-lab/qualify.mjs cases \
  --case LAB-0128 --case LAB-0129 --case LAB-0131 --case LAB-0132 \
  --evidence "$PRIVATE_CAPTURE_ROOT" --out "$REPORT"
```

The four workflow checks replay previously collected observations offline. They never dispatch a
workflow or contact GitHub. They cannot establish that an operator supplied an authentic capture.
Use original machine responses from the trusted dry run. Missing records, unsupported shapes,
and partial listings fail. Preserve local Git objects for the release commits. No case accepts a
precomputed pass flag. Keep the original API records, package files and actor details private.
Exclude credentials, HTTP headers and process environments from captures.
The receipt records checked run IDs, attempts and commits, plus verified artifact and tarball
digests where the case inspects package bytes.

## File conventions

Keep one directory named for each ID under the private root. In each observation directory use
`run.json` for the workflow-run response. Save `jobs.json` and `artifacts.json` as REST list
responses with complete arrays and their original `total_count`. LAB-0129 and LAB-0132 also need the
release dispatch for the same tag as `release-run.json` and its jobs as `release-jobs.json`.
Keep the attempt, timestamps, head SHA, run ID and step results. Use the job listing with
`filter=all` for both runs.

### Signed Mac captures for LAB-0129 and LAB-0132

Save the original private `mac-release.json` from the release dispatch's
**Verify the three signed Mac release checks** job beside the listings. Preserve the exact
`text` and `signature` strings for each of the runtime, customer shape and native boundary checks.
The stable tag build contributes two Actions downloads per release, the staged npm root and
its Windows x64 receipt. The signed runtime statement supplies the Apple silicon receipt and
the guest checkout commit. The resulting evidence identifies two runs, two ZIPs and one package.

The collector reads `proof.json` and `proof.json.sig` from
`refs/mac-proofs/<tree>/<check>`. The runner's file is temporary. A later read can recover the
statements while those refs still point to the original proofs. A replacement or deleted ref can
make the original evidence unavailable. Preserve the bundles at collection time and keep the
tagged commit and its tree locally. Replay requires the same reviewed signer register as the lab's
HEAD. It checks signatures, committed workflow inputs, tree, product digest, platform, ordered
steps and freshness at the recorded verification step's completion. Both runtime receipts must
match the same tarball, manifest, lockfile and reviewed runtime selections.

When a case uses `api.json`, store an array of the observed REST reads. Each record contains
`path` beginning with `repos/` and including the original query, numeric HTTP `status`, and the
parsed response `body`. Each snapshot has one response per path. Keep 404 responses. A lost
check must be represented by an actual later listing or a failed lookup.

## LAB-0128

Capture the release advance workflow in `first/`, `second/`, `retry/`, `again/` and `started/`.
Each directory contains `run.json`, `jobs.json` with the evaluation step's start and completion,
`api.json` for the reads made by `runReleaseAdvance`, and
`npm.json` for the version query with `args`, `status`, `stdout` and `stderr`. The two overlapping
completions also require their original workflow-trigger `event.json`. One must be the portable
build. Their advance evaluations must have run serially. Capture the first failed attempt with
runner-failure annotations, a failed second attempt, and a separate failure after a step ran.

Preserve the dry publisher's durable action log as `dry-actions.json`. Each entry records `action`
(`dispatch` or `rerun`), `runner` (the advance run ID), `target` (the publication run ID), `tag`,
`accepted_at` and `visible_at`. Each `api.json` release-run listing also carries `observed_at`,
the capture time for that response.
Each replay runs in a fresh process. The transport records outbound decisions locally, compares
the totals with the persisted actions and requires acceptance during the emitting runner's
lifetime. The matching publication run must already be visible when the later evaluation reads it.
The workflow must share one concurrency group across active evaluations. The check
measures the captured race. File fixtures exercise the timing and group controls.

## LAB-0129

Keep the tag build, release dispatch, listings and signed bundle directly under the ID. Save the
original root and Windows receipt downloads as `<artifact-id>.zip`. Require a first-attempt
stage copied into attempt two and a Windows leg executed again after failure. The lab checks the
archive sizes, digests and sole regular entries, matches the job times to the receipt producer
and verifies the installed package evidence described above. The control models another upload
with a new artifact ID and leaves the Windows receipt bound to the first upload. The production
resolver must refuse the stale Windows receipt for that reason. Replay runs offline.

## LAB-0130

This component exercise checks the npm client, probe budget and reservation primitives. The lab
coordinates them itself. A passing receipt gives no approval for `scripts/release-publish.mjs`.
Its [separate pipeline suite](../../../../../scripts/__tests__/release-publish-pipeline.test.mjs)
checks orchestration using mocked external transports. End-to-end publication remains unqualified.

Create an empty `LAB-0130/` directory beneath the private capture root and select the case explicitly. Four independent
loopback registries run alongside one another, each with its own npm process, package and
reservation. Each observes the full 80 attempts and measures at least the 79 one-minute waits.

```sh
node scripts/testing/release-lab/qualify.mjs cases --case LAB-0130 \
  --evidence "$PRIVATE_CAPTURE_ROOT" --out "$VISIBILITY_REPORT"
```

Use a host with npm and curl. The campaigns use the 80 reads and 60-second waits from
`release.yml`. Allow at least 79 minutes plus client startup and request time. Each
campaign binds an ephemeral server to `127.0.0.1`, publishes only a newly generated disposable
package to that server with a clean client configuration and disabled lifecycle scripts, and
checks the uploaded bytes. No project package or real account credentials are used.
The lab emits a progress line after both registry endpoints answer each probe. On the shared
Mac, send the governed command's output to a private regular file so the machine watchdog can
observe the completed reads.

One endpoint appears on the final probe while its counterpart is visible from the first probe.
Repeat with their roles reversed. In the two negative campaigns one endpoint remains absent
beyond the final probe while the other appears on the final probe. A separate publisher process
must fail to acquire the unresolved reservation. The production reservation logic uses a local
SQLite implementation of atomic ref updates. The production observation loop uses real npm
and curl subprocesses. This tests local registry behavior and restart handling. It gives no
evidence for the public registry or GitHub's implementation of ref updates.

All four campaigns passed on macOS arm64 with 80 probes and 60-second waits in each lane. The
receipt binds lab version `1+2a4a50e5e6cf902397add988362ca11245860129e6e98be6313935641f2e60d5`.

The separate `plumbing()` check uses three probes and zero wait to diagnose the local client
connections. It is unreachable through the qualification dispatcher and issues no receipt.

## LAB-0131

Use `identical/`, `changed/` and `skipped/` for the three dev integrations. Keep the integration's
`run.json`, `jobs.json`, original Verified tree step output in `resolver.log`, the proving
workflow's `pull-run.json`, and `api.json` for the
production resolver including both commit trees, the merged pull, candidate run listing and
candidate jobs. The resolver runs in a separate process with a capture-only fetch implementation.
The equal-tree control requires a skipped integration matrix with four proven native legs. Both
adverse runs must show four fresh executions of the real helper qualification step. Keep the two
source commits of the changed case locally for a single-file Git diff. The skipped
candidate must lack one native result while retaining the other required evidence.

## LAB-0132

Use three distinct tag builds and three distinct dispatches. Create the directories
`identical/`, `lost/` and `changed/` under `LAB-0132/`. In each directory save the
ZIPs, listings and admission bundle as in LAB-0129. Save the second collection from **Publish
to npm** as `publisher-mac-release.json`. Keep the successful **Publish package** step
and its timestamps. Replay checks freshness again at the end of that step. All three directories
need genuine complete captures at both observations. The lab injects faults in memory after
each positive check.

- `identical/` must retain the same three signed statements and pass publication.
- `lost/` must pass admission and independent publication verification. The lab then removes
  one publisher statement at a time. For each of the three removals the production verifier
  must refuse exactly the missing purpose while accepting the other two. A missing capture or
  unrelated failure cannot satisfy the control.
- `changed/` must pass both checks with fresh statements for a different Git tree. The control
  also presents the first release's verified statements against this tree and requires all
  three refusals to identify the tree mismatch.

The receipt records six runs, six Actions artifacts and three package digests. The controls
measure offline refusals. They provide no evidence that a live workflow lost a proof.

## LAB-0419 npm dependency closure

Use the built release checkout and a private copy of `yarn.js` and `.corepack` from the
repository's integrity-pinned Yarn cache. The release lab verifies the cache before running Yarn.

```sh
node "$lab/qualify.mjs" cases --case LAB-0419 --evidence "$PRIVATE/yarn" \
  --out "$PRIVATE/npm-closure.json"
```

The production publish stager prepares one tarball. Real project npm, isolated global npm and
Yarn install that tarball from a loopback registry seeded with the checkout's locked bytes.
Project npm also installs with `--omit=optional` in a fresh project. The required package must
resolve inside that project and canvas must be absent. The global runs use both flag settings.
The explicit include run must load the installed prefix's host canvas binding. The global omit
run records whether npm omitted canvas or loaded that prefix's native binding. npm 11.20.0
retains optional edges when the package is the root of a global installation.

The controls reinsert a promoted edge into a physical bundle and put an unresolvable version on
a real required npm edge. The first must fail the packed ownership check. The second must receive
npm's exact missing-version refusal after contacting the loopback registry. The receipt binds the
staged tarball, the lockfile, both control variants and the observed optional reachability.

The assembled macOS arm64 run passed the three managers and all controls under lab version
`1+066324b879b446a7ecacc53d19bd6fc512e556d21f0ae355f5ffb411a2b21382`.
Project npm omitted canvas. Both global invocations loaded the native binding inside their own
private installation. Windows remains open.

## LAB-0418 npm folder publication

Capture GitHub Actions run `50482251290` as `run.json`, attempt-one jobs as `jobs.json`
and its artifact listing as `artifacts.json`. Save immutable release `489056800` as
`release.json`. Include the three downloaded Actions ZIPs under their artifact IDs and
put the six published ZIP and checksum files under `published/`.

```sh
node "$lab/qualify.mjs" cases --case LAB-0418 --evidence "$PRIVATE/npm-folder-publication" \
  --out "$PRIVATE/npm-folder-publication.json"
```

The verifier requires the original macOS ARM64, macOS x64 and Windows x64 native runner
results and calls the production folder publisher's asset verifier. It compares each pair
of tested and released files to the captured official digests. The controls remove one
native job, substitute a digest for a real published ZIP and alter the tested ZIP digest
in a scratch copy of its qualification receipt.

The v1.6.0 capture passed all three target archive checks and the negative controls. It records
the owner-triggered run and its successful attestation step. Independent attestation verification
and refusal of an unauthorized caller remain open. Its receipt uses lab version
`1+91134e2d0d3e27f61387cf4a86789f3e9e4d981dc2611b6addca8dd6526b904e`.

## LAB-0420 v1.7.0 desktop qualification matrix

The capture binds the three native portable jobs, the Linux secure-read job, the Actions
artifact listing and the immutable release to the same Git tree. The controls reject a
missing native job, a failed job, a skipped step, a mismatched tree and a Linux archive
in the captured inventory. The original captured matrix passed. Linux fallback UI and
per-feature parity have separate acceptance criteria. [Portable qualification](https://github.com/oscharko-dev/Keiko/actions/runs/50647984814) · [Linux job](https://github.com/oscharko-dev/Keiko/actions/runs/50643209520/job/156268644798)

## LAB-0422 PR eligibility and LAB-0423 prerelease update discovery

LAB-0422 binds the workflow triggers, step environment and matrix condition, then runs the exact
version resolver step in Bash, including `scripts/resolve-npm-folder-version.mjs`. The receipt
includes a digest of the complete workflow. Two named command stand-ins supply successful, missing
and unavailable results. Both prerequisites present must enable the native matrix. A confirmed
missing prerequisite yields the absence notice in the step summary. A lookup failure must fail the
resolver. An earlier workflow accepted transient failures as absence, which this case exposed.
[Review follow-up](https://github.com/oscharko-dev/Keiko/issues/4905#issuecomment-7894898541)

LAB-0423 takes an npm installation of v1.6.0 as `--artifact` with the original tarball in the
adjacent `pack/` directory. It verifies the tarball against the npm registry integrity and compares
the packaged application and bundled workspace bytes with the installed copy. It loads the updater
from an owner-private snapshot of the npm installation. The case covers discovery with a historical
stable v1.7.0 metadata replay. Keep these files:

- `stable/assets.json`, `stable/latest.json` and `stable/release.json`
- `stable/keiko-<target>.zip`, `stable/<target>-portable-manifest.json` and
  `stable/<target>-SHA256SUMS.txt` for the Mac target
- `companion/release.json`, the npm-folder-1.6.0 release record
- `companion/published/keiko-<target>.npm.zip`, its matching ZIP

The case
checks the captured assets against independent GitHub IDs and digests and keeps the verified
metadata bytes for the installed updater's fetch port. The stable artifact must qualify. Changed
packed application bytes, checksum metadata or bytes, non-public requests, the actual prerelease
and two copies with an altered flag or tag must be refused.

The installed npm v1.6.0 run passed on macOS arm64 using the original stable and companion
release captures. The receipt includes the negative controls and uses lab version
`1+91134e2d0d3e27f61387cf4a86789f3e9e4d981dc2611b6addca8dd6526b904e`.
Windows discovery remains open. The companion ZIP is an externally managed installation
transport. LAB-0430 verifies the native managed portable update from the stable release. The
global npm updater uses stable npm dist-tags and a matching stable release tag, with its own
installation path. That path needs a separate isolated global-prefix qualification.
