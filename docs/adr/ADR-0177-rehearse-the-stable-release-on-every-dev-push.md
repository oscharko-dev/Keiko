# ADR-0177: Coordinate one stable release build from every dev push

## Status

Accepted (owner decision, 2026-09-14). D8 added by owner decision, 2026-09-14.
Amended by owner decision, 2026-09-18, to assign one portable build owner and retain explicit
human publish authorization (#3548). D9 added by owner decision, 2026-09-18: the human
authorization moves to the start, as one release button, and the publish starts by itself.

Amended 2026-12-18 (#4851, [ADR-0183](ADR-0183-linux-desktop-community-tier.md) D2): `linux-x64` is
no longer released. `stage-linux-production`, `qualify-linux-production` and `stage-linux-manual`
are gone, so a rehearsal no longer signs a Linux receipt; the tag's release authority and
approved-runtime-input checks run in the `release-inputs` job, whose success `assemble` needs. Text
below that names the Linux jobs describes the design before this amendment.

## Amends

- [ADR-0121](ADR-0121-portable-managed-install-and-release-asset-update-authority.md) D8: the
  `assemble` job that generates the portable GitHub Attestations also runs as a rehearsal on `dev`,
  and every documented verifier of those attestations binds the stable tag.
- [ADR-0163](ADR-0163-self-contained-release-qualified-coding-runtime.md) D2: the Linux
  runtime-qualification receipt may also be signed under a rehearsal identity that production
  discovery never accepts.

## Context

`.github/workflows/portable-assets.yml` built the stable portable release set only on a stable `v*`
tag push. Its Linux production staging, fresh-runner requalification, and assembly jobs sit behind
`needs` edges that no pull request and no manual dispatch reaches, so they ran for the first time
inside the v1.0.0 release on 2026-09-13. Each attempt surfaced the next defect of a class no earlier
run could have shown: the fresh qualification job had no built `packages/*/dist`
(`ERR_MODULE_NOT_FOUND`), the zipped artifact upload dropped the native helper's file modes, the
upload excluded the hidden `.portable/` evidence ("missing runtime activation manifest"), and the
assembler refused the stable lanes it exists to combine. Every defect cost a tag, a four-platform
run, and a repair pull request.

A pull request cannot run this chain: it needs the stable build, the OIDC signing grant, and the
complete four-target set. The owner asked for the opposite property — every green `dev` state
releasable with one approval — and that holds only if the chain has already run on that state before
anyone tags it.

## Decision

### D1 — Each release candidate has one portable bundle owner

**Owner amendment after run 52353587468.** Every push to `dev` requests the Windows x64 stage, native
smokes, setup companion and adversarial harness. The catalog must have exactly one approved staging entry for the current version and target. Missing approval fails the build. Each run has its own concurrency group. Its summary
says the Mac packages were not measured on that commit. The runner matrix excludes both Mac rows
before scheduling. Skipping a step after assignment would still wait for a runner.

Each night at 01:37 UTC, Portable assets measures the selected `dev` SHA on Windows and both hosted
Mac architectures. The same staging and smoke steps serve all events. The schedule qualifies the
tree at dispatch, so it cannot certify an earlier push. The independent Ubuntu observer reads the
completed scheduled attempt even after a cancellation. Missing or unassigned jobs are reported as
**not measured**. A failed stage stays red. The release still requires signed Mac admission for the exact reviewed tree and npm archive.

The release-candidate planner is the single decision owner for tag creation and full rehearsal assembly.
It emits one of three portable build owners for the exact candidate SHA:

- `stable-tag` when the version is approved and not yet published. Only the exact tag push can
  own the authoritative build of the released targets or take the
  files its release pull request built on the identical tree (ADR-0178 D10).
- `dev-rehearsal` when the version is already published. This preserves full-chain regression
  coverage for ordinary post-release development without duplicating a release candidate build.
- `none` when the version is unapproved, the SHA is stale, or another publish owns the tag.

A `dev-rehearsal` runs the `stage` and `assemble` jobs with the stable steps: native staging with
`--release`, the USearch, launch/setup, and secure-read smokes, the Windows setup companion build,
assembly, and GitHub Attestations. (Until #4851 it also ran the Linux qualification, OIDC signing,
sealing and fresh-runner re-verification of the retired Linux jobs.) The release tag
the assembly binds is derived from the committed version, `v<package.json version>`, never from the
ref name.

Push, schedule, tag and manual dispatch each use a run-specific group. A newer pull request
head replaces the preceding build of that same pull request.

### D2 — Build ownership is a named status, not an independent guess

The read-only `rehearsal-readiness` job invokes `scripts/release-candidate.mjs --plan`, the same
planner used by `release-candidate.yml`. Local readiness still comes from the committed
`package.json` and `release-impact.catalog.json`; live reads establish the current `dev` head, tag,
GitHub Release, npm version, and open publish state. The job runs for nightly assembly. Only `dev-rehearsal` may assemble a
rehearsal. A normal `stable-tag` or `none` leaves the native checks in place and skips assembly.
An unreadable or ambiguous input fails closed. A re-run still measures the packages even when
the release owner has changed.

### D3 — Only what needs a real tag is skipped

The rehearsal skips exactly the checks that cannot be answered without the tag: that the tag points
at the commit and names `v<version>`, and `scripts/verify-release-required-checks.mjs`, which reads
the required check runs of the tagged commit. It still relies on a validated release workflow
authority (`check:release-required-workflows`) and approved runtime inputs
(`check:portable-approvals`); the amendment below names where each event judges them.
`release.yml` is not rehearsed: Keiko release-trust signing, npm publish, and the GitHub Release
upload stay with an explicit human dispatch on the tag.

**Amendment (owner decision, 2026-12-17, #4810).** Both checks are pure functions of the one tree
every staging leg builds, so each event judges them exactly once. A dev push leaves them to Core
quality, which judged the same tree on its pull request. A stable tag is its own input and judges
both in the `release-inputs` job's tag authority step, whose success `assemble` needs. A manual
dispatch runs `check:portable-approvals` once in the same job. The Windows and macOS staging legs
judge neither. (Until #4851 the Linux release jobs carried these checks.)

### D4 — A rehearsal signs under its own identity

Retired with the Linux archive (#4851): no release job signs a Linux receipt any more, and #4854
removed the signing script, the rehearsal policy, its verifier and the fence test. The text below
records the design while it was in force.

The Linux receipt's Sigstore certificate names the workflow ref that signed it, so a rehearsal signs
as `…/portable-assets.yml@refs/heads/dev`. `scripts/linux-portable-signing.mjs` verifies that
signature with `--lane rehearsal` against `LINUX_QUALIFICATION_REHEARSAL_SIGSTORE_POLICY` and does
not offer the artifact to production discovery. Production discovery keeps verifying against
`LINUX_QUALIFICATION_SIGSTORE_POLICY`, which accepts `…@refs/tags/v<major>.<minor>.<patch>` only. A
fence test fails when any package module other than the defining one, or any script other than the
Linux signing tool, references the rehearsal policy or its verifier.

### D5 — A rehearsal can never be released

The rehearsal bundle is uploaded as `portable-rehearsal-assets`. The release workflow's resolver
accepts only `portable-release-assets` from a successful stable-tag push of this workflow for the
exact tag, so it refuses a rehearsal run on its branch and on its artifact name independently. The
bundle carries no Keiko release-trust signature; only the protected publisher creates one. Its
GitHub Attestations name `refs/heads/dev`: the publisher verifies the setup companion's attestation
with `--signer-workflow`, `--source-digest`, and `--source-ref refs/tags/<tag>`, and the operator
guide binds the signer workflow and the stable tag the same way, so a rehearsal attestation never
verifies as a release.

### D6 — The rehearsal stays out of the signing environment

Every deployment protection rule must pass before a job that references an environment gets a
runner. A rehearsal entering `portable-release-signing` would stall once that environment receives a
stable-tag deployment policy or the approval the signing contract describes, and it would run next
to any credential provisioned there. Since #4851 the `release-inputs` job enters
`portable-release-signing` on a stable tag push only; it does not run on `dev`, and `assemble`
accepts its skip only there, so the rehearsal enters no environment. (Until #4851 the Linux
production job selected `portable-release-rehearsal` on `dev` and `portable-release-signing` on a
tag.) Independently of the environment, a step may read a secret only behind a reviewed stable-tag
condition. Only that stable tag push records a GitHub Deployment; a dispatch and a rehearsal record none and
never appear in the Deployments panel.

### D7 — Every job works on the commit that triggered the run

`actions/checkout` with an explicit `ref` fetches that ref's tip when the job starts. On `dev` that
tip can already be a newer push, while every artifact is bound to `GITHUB_SHA`. No checkout in the
workflow passes a `ref`, so each binds the event commit, and the jobs that stage, sign, or requalify
compare `git rev-parse HEAD` with `GITHUB_SHA` before any step uses it.

`rehearsal-readiness` runs only on the nightly schedule, so a tag push skips it. Every job downstream of it
states its own status function (`!cancelled()` or `always()`): without one, GitHub's implicit
`success()` counts the skipped readiness as an unsuccessful ancestor. The first v1.0.1 tag build
staged every target and then skipped the Linux qualification, the assembly and the publish handoff
that way while the run still concluded "success".

### D8 — A green dev head becomes the release candidate; authorization stays human

The rehearsal itself cannot be released. The Linux runtime-qualification signature inside the shipped
zip names the Git ref of its build, and installed Keiko accepts only
`portable-assets.yml@refs/tags/vX.Y.Z` when it activates the runtime and when it verifies an update
(`linuxPortableSigstore.ts`), in the code of the version already installed. A `dev`-built bundle would
be refused by every existing install, so the release keeps building on the tag. What changes is who
starts it:

- `.github/workflows/release-candidate.yml` runs on every `dev` push. A read-only plan job decides from
  that commit's checkout: its version must pass the D1
  readiness, neither npm nor a GitHub release may carry it, and the commit must still be the live `dev`
  head. It creates `v<version>`, moves it from an older unpublished commit, keeps it, or skips. A
  published version's tag never moves, and neither does a tag with an open publish, including one
  that waits for its approval, so an approval always covers the commit it was requested for.
- For a create or move the tag job writes the ref at once, so the stable build runs beside the
  commit's CI instead of after it. No build step waits for the release-required checks any more — the
  first v1.0.0 build failed every target on that 30-minute wait while its CI was still queued. The
  write uses a token from a GitHub App whose
  only permission is repository contents; the App key lives in the `release-tagging` environment,
  which only `dev` deploys to, and the App is the second bypass actor of the "Owner-only tag changes"
  ruleset.
- The tag push runs the stable build, which ends with `assemble`. Who starts the publish, and when,
  is D9. (Until D9 a read-only `publish-handoff` job polled for the release-required checks for up to
  90 minutes and printed a `gh workflow run release.yml` command with the run id, attempt and
  artifact name for the owner to copy and run.)
- Every `release.yml` job checks out the commit it was started for and proves it, never the tag as it
  is when the job starts, and the publish re-verifies the required checks without waiting for CI.
  Should the tag move anyway, the publisher re-reads it right before it creates the GitHub Release
  and stops before any side effect.

### D9 — One release button; the publish starts by itself

D8 placed the human authorization at the end of the chain: after the roughly 50-minute tag build the
owner had to come back, copy a generated command with five parameters, and dispatch the publish. The
owner's requirement is the opposite: when `dev` is green, press one button and let the release run
to the end unattended. Nothing technical forced the old order. A workflow-token dispatch is
attributed to `github-actions[bot]`, but the human decision does not have to be made by the run that
publishes; it only has to be verifiable by it.

- **The button.** An allowlisted owner runs `release.yml` on `dev` (`npm run release`, or "Run
  workflow" in the Actions tab) and supplies nothing else. The `request` job runs only for a non-bot
  triggering actor in `KEIKO_RELEASE_OWNER_GITHUB_LOGINS`. It points `v<version>` at exactly the
  commit the button was pressed on (`scripts/release-candidate.mjs --request`, through the release tag
  App) and fails, naming the reason, when that commit cannot be released: the version is already
  published, is not approved, or a publish of the tag is still open. A successful request run is therefore the owner's
  authorization for exactly its head commit. GitHub records the dispatching account as the run's
  triggering actor, and no token can choose it.
- **Preparing the next version.** The pull request that declares a release carries its version
  bump and reviewed release-impact metadata. `npm run set-version -- <version>` updates the product
  manifests, internal pins, exported constants, lockfile and historical support registries; the
  current README, public API document and evidence remain reviewed work. The catalog guard refuses
  entries for a version newer than the root manifest. A feature PR may also be the release-cut PR,
  so a second mechanical version-only PR is not required. It lands through the normal protected
  `dev` path, with signed commits, current-head required checks and resolved conversations.
  The button never prepares a version or opens a PR. If the current version is already published,
  its request fails until the next version is integrated. A merged PR is not a release request:
  the subsequent allowlisted owner dispatch authorizes the exact integrated commit. This replaces
  the removed automatic version-bump PR path; no PR identity or branch-name convention grants
  publication authority.
- **The held tag.** A later `dev` push never moves a tag that a successful or still-running request
  holds; that push belongs to the next release, and the planner assigns it no build. Only a newer
  press moves the tag. A held tag can at most stop a tag move, never start a publish, so the planner
  needs no allowlist: a request run of any other account skips every job and concludes `skipped`.
- **The event-driven start.** `release-advance.yml` runs on `workflow_run` completion of `Release`,
  `npm qualification`, `CI`, `CodeQL` and `Workflow hygiene`, skipping every pull-request run. Each run
  reads every fact fresh: the newest successful owner request, whether its version is published,
  whether the tag still points at the requested commit, the newest stable tag build of that commit,
  and the release-required checks on it. Once the build succeeded and every check is green it
  dispatches `release.yml` on the tag. Every evaluation runs after its own prerequisite completed, so
  the evaluation after the last one sees them all complete: nothing polls, and no decision depends
  on a clock. A running evaluation is never cancelled, and GitHub keeps only the newest pending one.
- **Exactly once.** A request whose tag already has a publish run started after it is left alone,
  whatever that run's outcome; a failed publish needs a new press, never an automatic retry. A failed
  build or check only stops the release; re-running that workflow continues it. The one exception
  (#4804): when GitHub finished the first publish attempt as `failure` and the ADR-0161 classifier
  (`classifyRunJobs`) finds that every failed job executed zero steps under a pinned runner-failure
  annotation, no code of that attempt ran, so `release-advance.yml` re-runs the failed jobs of that run
  once. A second attempt, a run a person cancelled, any job that executed a step, and unreadable or
  incomplete evidence all still need a new press. A re-run keeps the copied `authorize` job; if
  `authorize` itself never got a runner, it runs as `github-actions[bot]` and accepts only a commit an
  owner requested with the button, as for any dispatch by the automation.
- **Proven macOS qualifications are reused.** The customer-shape journey and the macOS native
  boundary that the pull request passed on the tag's tree are not executed again; ADR-0178 D7
  defines the binding and its fail-closed fallback (#4804).
- **The two stable tag runs.** `npm-qualification.yml` authorizes the reviewed pull request
  tarball independently of archive assembly. Linux checks its attestation and Windows measures
  those bytes. The local Mac authority in ADR-0178 D7 signs the exact release tree and product.
  The publisher binds both identities to the authorized attempt and its active publisher job.
  The two native Mac archives keep their production signing jobs and attestations. A single
  terminal workflow status would let a queued Intel runner hold the registry write indefinitely.
- **The public boundary.** npm publishes first. The protected job keeps the GitHub Release
  private until the complete signed portable set has passed verification. Only then can it
  become public and Latest. This admits an interval in which the public channels differ. A
  signed one-hour wait binds the exact registry bytes, private draft, public predecessor,
  active attempt and tag commit. A private draft is inspected by an isolated metadata job.
  Expiry and invalid or conflicting evidence alarm. A retry of that protected run can
  finish its own authenticated draft without another registry write. It cannot reset the wait.
- **A partial re-run publishes the staged tarball.** "Re-run failed jobs" copies every job that already
  succeeded into the new attempt with its original start and completion times, while the artifacts of
  that execution keep the earlier attempt in their names. The publisher therefore binds the staged
  `npm-root-release-<attempt>` artifact and each native receipt to the attempt in which its job
  actually executed, not to the newest copy, so re-running only the failed jobs can publish (#4804).
  A re-executed staging job, a receipt from another execution, or a copy whose times differ from its
  original fails closed as before.
- **The authorization.** The dispatched run's `authorize` job decides who may publish in one tested
  place (`scripts/lib/release-automation.mjs`): an allowlisted owner who dispatched the tag directly,
  or `github-actions[bot]` for a commit an owner requested with the button. Every other actor, a
  moved tag, or a missing or unsuccessful npm qualification fails it before the `npm-publish` job, which
  holds the signing key and the npm Trusted Publisher identity, can start. `authorize` also names the
  exact npm qualification run and attempt for the publish job, so `release.yml` has no inputs. The job condition
  compares no actor with a bot login, which zizmor's `bot-conditions` audit reports as spoofable.
- **Why the publish stays a tag dispatch.** `workflow_run` executes on the default branch with its
  head as `GITHUB_SHA`, so npm provenance would name `dev`'s newest commit rather than the released
  one; the Linux qualification receipt must name `portable-assets.yml@refs/tags/vX.Y.Z` (D8). The
  event-driven run therefore only decides and dispatches; the publish runs on the tag and binds its
  commit as before.
- **Reads that fit.** Every `gh` and `npm` child the release chain spawns carries an explicit output
  ceiling (`HOST_COMMAND_MAX_BUFFER_BYTES` in `scripts/lib/host-command.mjs`) sized for a full API
  page. `spawnSync` kills a child past 1 MiB by default, and on 2026-09-26 the release-dispatch
  history crossed that at its 61st run: the 1.1.9 request and every advance run after it failed to
  read it. A failed read still fails closed, and it names its cause: the child's error code
  (`ENOBUFS`), the HTTP status, or the exit status.
- **The trust boundary.** A token with `actions: write` alone can dispatch `release.yml`, but it can
  only publish a commit an allowlisted owner requested, on a tag only the owner and the release tag
  App may write. `release-advance.yml` checks out `github.sha`, the default-branch commit its own
  definition came from, runs only committed code, reads
  no value of the triggering run and holds no secret; its only write grant is `actions: write`.

### Owner change, 2026-12-28 — qualification of a mechanical version cut

The [version cut](../qa/test-concept.md) proves the previous content before
rebuilding a different package. It runs the Windows installer and upgrade at
the new identity. A runtime change needs the customer-shape qualification for
the exact candidate before publication. Scheduled native Mac measurements and
the project Mac own their respective receipts. Release authorization still
binds the tagged tree, its published runtime choice and the actual bytes.

## Consequences

- Every dev push measures Windows. Full native staging on hosted Macs runs at night and for the release lanes.
- Each releasable SHA costs one tag build, which builds every released platform unless it takes the
  files of the release pull request (ADR-0178 D10). It no longer also
  consumes a complete dev rehearsal. Already-published versions retain the full nightly rehearsal on eligible dev trees.
- Each rehearsal writes public Sigstore transparency-log entries for the GitHub Attestations (until
  #4851 also for the Linux receipt). They name the repository, `refs/heads/dev`, and the commit, which the public
  repository already discloses, and they cannot be removed.
- `portable-release-signing` can take a `v*` deployment policy and a required approval without
  affecting `dev`.
- A green rehearsal proves the chain for `v<version>` at that commit. It does not prepare the next
  release. After publication, the next chosen version, its reviewed catalog entries and any required
  regenerated evidence must land together through a protected PR before an owner requests it.
- Once `dev` carries that reviewed, unpublished version, publication needs one owner button press.
  The button does not change versions, and a successful request needs no second owner handoff,
  copied run ID or manual publish dispatch.
- Merges after the press are held back from the release they would otherwise have silently joined,
  and each requested commit is published at most once per press.
- An owner-cut tag still releases as before; the candidate workflow keeps, moves, or leaves it by the
  same rules.
- Until the GitHub App, the `release-tagging` environment, and the ruleset bypass exist, the tag job of
  an eligible candidate fails and names the missing token; pushes that are not candidates are
  unaffected.

## Guards

`scripts/__tests__/release-portable-assets-workflow.test.mjs` pins the trigger and concurrency, the
single-owner gating, the tag-only authority, the signing-lane mapping, the environment split, the
checkout binding, secret gating, the derived release tag, and the resolver's refusal of a rehearsal
run and bundle. For D8 and D9, `release-candidate.test.mjs` proves every tag decision
in-process, including the request and the held tag, and `release-automation.test.mjs` proves every
start and authorization decision; `release-candidate-workflow.test.mjs` pins triggers, grants, the
secrets and the step order of the candidate, the button and the event-driven start;
`release-publish-dispatch-guard.test.mjs` pins the button's owner guard and the single authorization
place; `check-release-required-workflow-names.test.mjs` holds `release-advance.yml` to `release.yml`'s
authority; `release-orchestration-integration.test.mjs` proves both build-owner scenarios, the held
tag and the complete chain from the press to the authorized publish; and
`release-publish-pipeline.test.mjs` stops a publish whose tag moved. `set-version.test.mjs` proves
mechanical version propagation. `release-impact-governance.test.mjs` rejects catalog entries ahead
of the product version; `release-candidate.test.mjs` proves that an already-published request fails
without a version write; and `release-automation.test.mjs` proves that an absent owner request does
not trigger a search for a merged version-bump PR. `release-github-read-ceiling.test.mjs` reads a dispatch
history larger than 1 MiB through a real child, pins the output ceiling on every spawn of the
release-chain scripts, and pins the named cause of a failed read.

## References

- [ADR-0121](ADR-0121-portable-managed-install-and-release-asset-update-authority.md)
- [ADR-0163](ADR-0163-self-contained-release-qualified-coding-runtime.md)
- [Release publish workflow](../release/release-publish-workflow.md)
- [Optional Native Platform Signing Contract](../release/portable-production-signing-contract.md)
