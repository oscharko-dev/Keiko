# ADR-0178: Reuse proven tree evidence on integration runs

## Status

Accepted (owner decision, 2026-09-20). Amended 2026-09-25 (owner decision): the coverage chain and
the SonarCloud analysis run on every push to `dev` even for a proven tree — see D1 and Consequences.
Amended 2026-12-17 (owner order, #4796): on a proven `dev` tree the analysis merges the proving
pull-request run's coverage instead of re-running the coverage suites, while that coverage is still
downloadable — see the second D1 amendment. Since 2026-12-19 (#4812, ADR-0131) the analysis itself
runs in `sonar-dev-analysis.yml`; `coverage-sonar` on `dev` only merges its coverage. Since
2026-12-23 (#4947) it runs once a night, not after every merge (ADR-0131 amendment 2026-12-23).
Amended 2026-11-21 (owner order to stop paying for runs that cannot tell anything, PR #4513) and
2026-12-22 (#4931): an edit of a pull request's title or description starts no CI run — see D6.
Amended 2026-12-23 (owner order, #4947): on `dev` the unit of reuse is one job or matrix leg — see D9.
Amended 2026-12-23 (#4947): a release pull request builds the release files and the tag run takes them
over (D10), and a coverage job may restore what the project's Mac measured (switched off, D1).

## Amends

- [ADR-0135](ADR-0135-deterministic-dev-delivery-and-keiko-for-quality.md): the required matrix that
  proves an accepted change is measured once, on the pull-request head. The integration run on `dev`
  re-establishes that verdict from the pull-request run's evidence when — and only when — the
  integration commit's tree is byte-identical to the head that evidence binds.

## Context

Every merge into `dev` ran the complete required matrix a second time. Measured over the 100 most
recent `dev` push runs of `ci.yml` before this decision:

| Measurement                                                           | Value                      |
| --------------------------------------------------------------------- | -------------------------- |
| Total wall-clock time spent on `dev` push runs                        | 4,898 minutes (81.6 hours) |
| Mean duration of one `dev` push run                                   | 48 minutes                 |
| `dev` push runs that concluded `failure`                              | 15 of 100                  |
| `dev` commits whose tree an already-green pull-request run had proven | 100 of 100                 |

The second measurement cannot produce evidence the first did not, and the reason is structural
rather than statistical. `dev` is protected with linear history and signed squash merges, and branch
protection only integrates a head that is up to date with its base. The squash commit therefore
carries a new commit sha and the _identical tree sha_ as the pull-request head the matrix already
measured. A tree sha is the recursive content hash of the whole worktree — every source file, the
lockfile, and every workflow file under `.github/`. Two commits that share one cannot differ in a
single byte that a gate could read. This was verified against the five most recent merges at the
time of the decision (#3561, #3557, #3559, #3554, #3555): five of five carried a tree identical to
their pull-request head.

What the repetition did produce was false red. The 15 failures name no defect class that the
pull-request run could have missed; they are per-job infrastructure flake, re-rolled against a tree
already proven. Run 35496443122 is the representative case: `Cross-platform smoke (macos-latest)`
died after 3 minutes in a V8 heap check (`Check failed: !IsFreelistEntry()`, exit 133) — an engine
abort on a hosted runner, measured at 1 failure in 60 on that leg. The run kept going for a further
37 minutes before the aggregate reported red. Roughly 1% of per-job flake across the ~18 jobs a run
starts predicts ~15% of runs going red, which is what the ledger shows.

A red `dev` check is indistinguishable from a real defect until a human reads the log, so the
repetition did not add safety — it consumed 81.6 hours to manufacture a 15% chance of a false alarm
against code that was already proven.

## Decision

### D1 — A tree that a pull-request run proved green is not re-measured

An integration run (`push` to a protected integration branch, or `merge_group`) resolves, before any
gate starts, whether this commit's tree is already bound to complete green evidence. When it is, the
jobs whose verdict that evidence carries do not run: `semantic-duplication`, `core-quality`,
`repository-lint`, `sonar-rules-engine`, `coverage-packages`, `coverage-ui`, `coverage-scripts`, `coverage-sonar`, `build-scan-sbom-smoke`,
`cross-platform-smoke`, `portable-secure-read`, `firefox-smoke`, `webkit-smoke`, `ui`, and `ui-journeys`.
On a push to `dev` this holds job by job (D9): a job without a proof runs.

`repository-lint` left `core-quality` on 2026-12-22 (#4931): the whole-repository lint took 19 to 27
of that job's 34 to 47 minutes and depends on nothing in it. It is the same required proof in a job of
its own, and an admitted hotfix skips it as it skipped the step. Since 2026-12-23 that job is a matrix
of two legs, proven and reused leg by leg like the other shards.

`ui-journeys` left `ui` on 2026-12-23: the real-server journeys (Jira Chat, updater outage, run and
verify, debugging, multi-root closeout) ran behind the release smoke. `ui` stays the branch-protection
context; `ui journeys` reaches it through `ci`, which is required too.

With Node 26 as the sole baseline (owner decision, 2026-11-15), the duplicate
`node-26-compatibility` matrix is retired. The six package-coverage shards run the complete
root test inventory; Editor fast-path PRs run those same six test shards without coverage
instrumentation. Existing cross-platform/package lanes retain typecheck, UI build and native
optional install smokes. Reuse requires successful exact job names for all six package shards
and all three script shards; a legacy compatibility result proves nothing, and a partial matrix
proves only its successful shards, on `dev` (D9).
The package matrix grew from four to six shards on 2026-12-05: at four, the slowest shard took
37-44 minutes on `dev` and crossed the job's 45-minute limit on a slower runner. When a shard
nears that limit, add shards rather than raise the limit.

Firefox and the other UI browser journeys execute in parallel. The required `ci` aggregate
joins both job results and rejects a failed, cancelled, missing or unexpected skipped Firefox
result, including when tree reuse is claimed. Only the existing Editor fast-path exception
permits Firefox to skip without reuse; `ui` still requires successful verified-tree resolution.

**Amendment (owner decision, 2026-12-17, #4810) — Firefox and WebKit only where an engine can see
the change.** The Firefox and WebKit jobs still always run, so the aggregate and the reuse chain
above stay unchanged. Inside the job, every step after the merge-candidate check runs only when
`change-scope` publishes `browser-engines-relevant != 'false'`. The classifier
(`scripts/lib/browser-engine-relevant-change.mjs`) publishes `false` only when every changed path
is provably outside what a browser renders or executes (documentation, native code, back-end-only
packages, non-browser tooling); it publishes `true` on any unknown path, a missing base revision or
its own error. Chromium journeys keep running on every change. The same change drops the Ubuntu leg
of `cross-platform-smoke`: its only unique assertion, the local-path and timezone suite, now runs in
`core-quality`. macOS and Windows keep their typecheck and both install smokes: they install
their own optional native packages, so on another platform each is a different proof.

For admitted lifecycle events (ADR-0139 D4), `protected-branch-gate`, `secret-scan`,
`change-scope`, and the resolver itself always run: they cost
under two minutes in total and they judge the integration commit's own identity and history rather
than its content.

**Amendment (owner decision, 2026-09-25) — `dev` keeps its own SonarCloud analysis.** On a `push` to
`refs/heads/dev`, `coverage-packages`, `coverage-ui`, `coverage-scripts` and `coverage-sonar` run even
when the tree is proven. SonarCloud files an analysis under the branch or pull request the scanner
names: the pull-request analysis measures the same bytes, but it is filed under the pull request and
never advances `dev`'s branch history, new-code period or version events. After five days of reuse
(eleven merges, 2026-09-20 to 2026-09-25) the `dev` overview on SonarCloud still showed the last
full run, so the whole-project measures nobody's diff gate watches — overall coverage, duplication,
debt trend — had gone unobserved. The coverage chain is that analysis's input, so it runs with it;
the other six jobs remain reused, and a merge group or a push to another integration branch keeps
the plain guard. Cost: about 25 minutes of wall time per `dev` merge for this chain. The `ci`
aggregate needs no change: it already accepts `success` from a gated job that ran anyway and fails
closed on any other state, so a red `dev` analysis turns the integration run red.

**Amendment (owner order, 2026-12-17, #4796) — the analysis reuses the proven coverage.** The
coverage suites re-ran on every `dev` push only to feed that analysis: ten jobs, about 200 runner
minutes, measuring bytes the proving run had already measured, and a wall-clock-sensitive test that
flaked on the second execution turned `dev` red after a green merge. The proving run executed every
coverage suite on the identical tree (one that did not conclude `success` is measured again, D9)
and uploaded the blobs the analysis merges. So on a `push` to `refs/heads/dev` whose tree is proven,
`Verified tree` also asks whether all ten coverage artifacts (`coverage-blob-packages-1..6`,
`coverage-blob-scripts-1..3`, `coverage-report-ui`) are still present, once each and unexpired, on
exactly the evidence run (`scripts/resolve-reusable-coverage.mjs`). Only then do the three coverage
jobs skip, and `coverage-sonar` downloads those artifacts from that run (`actions: read`), accepts
the three suites only as `skipped` under that claim, and merges, evaluates the per-file floors and
runs the whole-project analysis on `dev` exactly as before. Any other answer — artifacts expired
(they are kept for one day), missing, duplicated, an unreadable API answer, an unproven tree —
leaves `coverage-reusable` false and the suites run as before (since D9 only the shards without a
reusable file, if the run measured the full test plan); a download that fails after the
check fails the analysis, and with it `ci`, closed. Such a red run recovers with **Re-run all
jobs**, which asks `Verified tree` again and falls back to the suites; re-running only the failed
job keeps the stale answer and stays red. The resolver asks for each artifact by name, so a run
with many other artifacts cannot hide one. The trust is unchanged: the blobs were produced by the
same tree's code in a run D2 already accepted as the tree's evidence, including a fork pull
request's run whose code could shape its own coverage; that is the same code that lands on `dev`
and that every other reused gate already trusts. The release-required
checks are unaffected: none of the coverage jobs is one, and `ci` still requires the analysis to
succeed.

**Amendment (2026-12-23, #4947), switched off.** A coverage job of a pull request may restore the
files the project's own Mac measured and signed for exactly the same tree instead of executing its
suite. The job still concludes `success` under its name and uploads the same artifacts, so D2 accepts it
as executed and `dev` may reuse those uploads. Conditions: `docs/qa/local-ci.md`.

### D2 — Reuse requires a complete, unambiguous evidence chain

`scripts/resolve-verified-tree-evidence.mjs` answers `true` only when every one of these holds:

1. the event is `push` or `merge_group` — D11 governs corrections on a pull request;
2. a merged pull request exists whose `merge_commit_sha` is exactly this commit, which excludes a
   pull request that merely contains it;
3. that pull request's head tree sha equals this commit's tree sha;
4. a completed `pull_request` run of the same workflow on that head concluded `success` (on a push
   to `dev`, a run that did not still proves its green jobs: D9);
5. that run _executed_ every job D1 skips — a candidate that skipped one is not evidence, which
   forecloses a chain in which one reuse authorizes the next (on `dev`, D9 asks this of each job).

The run of points 4 and 5 must name this pull request and the base it was merged into (`run-name`,
D6): a run measures the merge of head and base, so the same head against another base is another tree.

Portable secure-read evidence requires success under all three integration leg names: Linux x64,
Windows x64, and macOS arm64. Missing or unsuccessful evidence forces fresh execution of that
leg on `dev`, and of the integration matrix elsewhere. The amendment of 2026-12-27 defines when
Intel is measured. The post-merge portable workflow shares the secure-read fixture. Archive
identity, staging, signing, and attestation remain release-specific proofs outside this reuse
claim.

### D3 — Every uncertainty runs the full matrix

Absent evidence, a malformed payload, an unreadable field, an API error, a missing environment
variable, or any unhandled condition resolves to `false`, and the complete matrix runs. The resolver
has two success paths: a run that is green as a whole and, on `dev`, the green jobs of the newest run
(D9). Everything else is unproven and runs.

### D4 — The aggregate still fails closed

The `ci` aggregate verifies the resolver's own job succeeded, that a reuse claim carries a complete
evidence identity (run id and tree sha), and that no gate _ran and failed_ on this run. Reuse
accepts `skipped` only for a gate the resolver names (D9), beside the pull-request-only lane job and
the SBOM attestation; a gate that executed and failed still fails
the aggregate. The non-reuse verdict is unchanged, including the documentation-only skip for the
cross-platform matrix and the editor fast-path skip for the packaging job.

### D5 — Changing CI forces a full run by construction

Workflow files live inside the tree, so any edit to `ci.yml`, to the resolver, or to any script a
gate invokes changes the tree sha and forecloses reuse for that commit. This decision cannot outlive
the evidence it cites, and needs no expiry, allowlist, or manual invalidation.

### D6 — An edit of the title or the description starts no CI run

Replaced 2026-12-22 (#4931). A title and a description change no byte the matrix measures, and only
two checks read what such an edit can change. Until then an edit started `ci.yml`, which reused an
earlier green run of the same candidate merge tree. Without a green run it measured everything again:
the edit on #4941 (run `50964411597`, 2026-12-22) started a second full matrix on an unchanged head
whose first run was waiting for macOS runners.

`ci.yml` therefore does not listen to `edited`. It does not listen to `ready_for_review` either: a
draft is measured like every other pull request, so leaving the draft state would cancel or repeat
the matrix on the same head (ADR-0159 D2). The required checks of a head keep the result its own
run gave them, green, red or still running, and an edit cannot cancel, repeat or replace that run.
Skipping the jobs of an edit run instead would not do: on #4513 auto-merge stayed blocked while an
older green `ui` and a newer run that had skipped it stood on the same head.

The two checks run in the required `workflow hygiene` context, which listens to `edited` and takes
less than a minute. An edit runs the whole job again, so its verdict never hides an earlier red one:

- `check:review-bot-suppression` reads the title and the body of the event.
- `scripts/check-pull-request-base.mjs` refuses a base branch that CI has not measured. GitHub
  reports a new base as the same `edited` event, and a workflow trigger cannot tell them apart. It
  also does not say which pull request started a CI run, or against which base. `ci.yml` therefore
  writes both into its `run-name`, and the newest CI run of this pull request on its head must name
  the base the pull request has now. So must the run that started last, if somebody re-ran an older
  one: a re-run replaces the CI results alone, while CodeQL and the dependency review keep the base of
  the newest run. A push or a reopen always starts a run that settles it; without one the check turns
  green again when the base goes back to the one those runs name. The time of the base change is not
  compared: GitHub may create the run of a push after a base change that followed the push. An event
  that starts CI cannot find its run yet, so on the first attempt the base it names must be the
  current one; a re-run keeps its old event and is judged by the recorded runs. An unreadable answer
  fails the check, and so does a head whose CI ran before `ci.yml` had this name: that pull request
  needs a push or a reopen before an edit of its text is green.

  Two limits. The check runs only for a base in the workflow's branch list; a pull request moved to
  another branch is outside these gates. And it reads the runs of `ci.yml` only, so a person who
  re-runs an old CodeQL or dependency-review run from before a base change replaces that result alone.

An edit of a closed or merged pull request runs neither (ADR-0139 D4). The skipped job it leaves on
the merged head judged nothing, so D8 does not let it outvote the result the merge relied on.

The resolver now serves `push` and `merge_group` only. The artifact that recorded the candidate merge
tree and the `reused-required-checks` job served the old rule and are gone.

### D7 — Admission of one exact npm archive on our Mac (#4804, #5028)

The release PR stages one npm root. The publisher must promote the same archive.
A PR name, a green check on a matching commit, an old CI smoke signature or a
skip cannot authorize a different installation. The existing project Mac key
signs three separately registered purposes. Admission on Linux and the publisher
each verify signers, purpose, age, platform, tree, workflow and effective input
definitions. The customer journey and native Apple silicon runtime bind the SHA-256
of the reviewed installation file. The native boundary uses just the checkout and
its built sandbox under a new standard account. It never consumes the npm package.
The tagged run still proves the same file on Windows. The publisher independently
checks the admitted runtime, checkout metadata and digests before mutating npm.
Any defect in a required statement stops publication and names the check.

A green hosted job on an identical tree would remove the local signer dependency
but cannot prove an independently installed archive. Rebuilding the archive on
the tag would discard the identity reviewed by the operator. Signed promotion
concentrates trust in the project's signer, clean host and guest isolation.
Expiry, absent artifacts or an inability to prepare the guest block publication.
The host signs the results it observes after all three guests have shut down.
An admission is reusable on the PR, dev and stable tag only while every input holds.

A native Intel user receives the reviewed x64 npm dependency. The release makes
no claim of prepublication Intel installation. Native arm64 and Intel jobs exercise
published bytes after release and nightly. Their independent Linux observer reports
a missing, skipped or failed measurement including one waiting for a runner.
Portable staging, attestation, verification and signing remain prerequisites for
the public portable release. A PR has no new hardware requirement.

### D8 — The release does not wait for a dev run of a check the pull request passed (#4931)

The release-required checks (`ci`, `workflow hygiene`, both CodeQL `Analyze` checks,
`Build, scan, SBOM, smoke`, `ui`) are judged on the requested `dev` commit by one verdict that
release-advance and the publish job share (`evaluateRequiredChecks` and `resolveWithTreeEvidence`
in `scripts/verify-release-required-checks.mjs`). A check that is `skipped`, still running, or not
yet reported on that commit counts as green when the one pull-request head that carries the
identical tree passed it, produced by the same app; a check not yet reported is matched only to a
GitHub Actions job. The evidence comes only from the pull request merged as that commit (`merged_at` set,
`merge_commit_sha` equal to it), only from the jobs of a `pull_request` run on its head (a
`workflow_dispatch` run there checks some jobs out at another ref), and only the newest run of each
check name and app on its head counts, ordered by start, so an older success never outvotes a newer
failure; a run skipped after the merge is not counted, because it judged nothing (D6), while a job
skipped before the merge, for example because one it needs had failed, still counts as the newest. The manual public evaluation publisher promises that every check passed on the exact
commit; it lets the tree resolve only a skipped check (`RELEASE_TREE_EVIDENCE=skipped-only`). A check that ran and failed on the commit before the
verdict stays failed; one that fails on `dev` after the publish started does not stop it, the same
as a check that `dev` reused and never ran. Before this, only
`skipped` was resolved, so the Keiko 1.7.2 publish waited for `dev`'s CodeQL analysis (29 minutes)
of a tree whose pull-request analysis had passed. `dev` still analyzes every push for code scanning;
the release only stops waiting for it.

A head merged before its run completed leaves jobs without a result, `dev` runs those (before D9 the
full matrix), and the release waits for them (1.7.2: more than 60 minutes). Integration therefore goes through GitHub native auto-merge, which
merges the moment the required checks succeed on the exact head.

### D9 — On `dev` the unit of reuse is one job, not one run (#4947)

D2 asked for a run that was green as a whole. That is the wrong unit: a run of 29 reusable jobs and
legs in which one got no machine proves 28 of them. On 2026-12-23 #4969 was merged that way, with the
owner's approval and the missing leg proven on the project's own Mac; `dev` then measured all 29
again on the identical tree, about 380 runner minutes, and turned red on the one leg that again got
no machine. The 1.7.2 merge (#4934) had cost the same rerun two days before.

On a push to `dev` whose tree equals the pull-request head's (D2, points 1 to 3), and only when no run
is green as a whole, the resolver therefore reads the newest `pull_request` run on that head job by
job:

- A job or matrix leg counts as proven only when its newest listed attempt concluded `success`.
  Failed, cancelled, skipped or still running means unproven. Older runs do not count.
- `Verified tree` publishes the proven ones by name (`proven-gates`, and `proven-legs` for a matrix
  that is proven in part). Every reusable job carries the guard with its own name, and a missing
  output means "run".
- A read that GitHub does not answer (5xx, lost connection) is repeated twice, and the job list is
  read in pages of 30: a page of 100 jobs took ten seconds, GitHub's own limit, and failed at times.
- An unproven job or leg runs on `dev`. A proven leg of the secure-read matrix starts on a Linux
  runner and ends at once, so it waits for no scarce machine. A success of the macOS arm64
  secure-read leg or of the macOS smoke leg that rests on a signed proof of our Mac is not lent,
  because a key can be removed and the proof switched off afterwards; a job whose steps cannot be
  read counts as one that may rest on it. Where that smoke leg is the only one short of success, `dev`
  checks it against its own signed result or records a deferral under D12.
  See `docs/qa/local-ci.md`.
- A coverage shard is reused only when its job succeeded, its file is still there, and the run
  measured the full test plan. `coverage-sonar` merges the proving run's files with the ones measured
  here. A scoped run keeps its own rule (D1, #4900); if that rule fails, all suites run.
- The `ci` aggregate accepts `skipped` only for a gate the resolver names. Any other gate must have
  run and passed on this commit. `coverage-sonar` runs on `dev` after every merge but an admitted
  hotfix's, for the merge and the floors;
  a pull request that failed only SonarCloud's own gate is not judged by it again there.
- The SBOM attestation needs the documents of `build-scan-sbom-smoke` and `ui` from this run, so it is
  skipped when either is reused, as with a run that is green as a whole.

A merge group and a push to another integration branch keep the whole-run rule. Not covered, because
they are no repetition of a pull-request proof: `dev`'s CodeQL analysis (a pull request reports only on
its changed lines, and code scanning keeps its alert state per branch), and the portable rehearsal,
of which only a release pull request runs a part (D10). `workflow hygiene` does repeat on `dev`: it takes half a minute, as long as
asking for its proof would. The secret
scan, the protected branch gate, the change scope and the resolver judge the commit itself.

`scripts/__tests__/dev-run-repeats-nothing.test.mjs` runs the real resolvers, conditions and matrices
for each single unproven job and for both merges named above. It fails when a proven job of `ci.yml`
would run again, an unproven one would not, or a new job runs on `dev` without the guard.

### D10 — The release takes the files its release pull request built (#4947)

The stable tag build was the first build of the release files: about 20 to 30 minutes between the
merge and the publish for work that only needs the released tree. A release pull request (one that
raises the root package version, from this repository) now runs the stage jobs and the npm root job of
`portable-assets.yml` on its head, next to its CI. No pull request requires them, and no other pull
request starts them.

The root stage also attests its own archive independently. On a stable push
`npm-qualification.yml` accepts this one root from the reviewed attempt when the
two root jobs succeeded, even if a companion build is still running or failed.
The same repository, merge, head, signer, attempt and tree constraints apply.
The independent portable workflow waits for the complete run, re-evaluates
all its facts and checks the full list before the draft can go public.
A release never invents a second npm archive when evidence is unavailable.

The portable build ends with one job that lists every built file with its SHA-256 and attests that list with
the run's identity. It installs no dependency. On the stable tag the build takes the files instead of
building them only when all of this holds: one merged pull request into `dev` resolves to the commit;
its head has the byte-identical tree; its newest `portable-assets.yml` run for that pull request and
base succeeded with every build job; the list is attested by that very run and attempt of
`portable-assets.yml` on that pull request's merge ref; the attested merge commit merged the released head into a commit that is part of
the released history; and the downloaded files are exactly the listed ones. A failed companion download or ambiguous answer stops portable promotion. Root qualification has its own gate.

- A run's name, job names and artifacts are written by whatever workflow file it used, and a second
  pull request from the same head into another branch runs another file. The signed ref and the
  merge commit's base are what tie the files to reviewed code, so integration into `dev` stays the
  only way to release bytes, and write access alone is not enough.
- The native start tests of the npm package, assembly, build provenance attestation, signing and
  publishing stay after the merge, on the tag, in the protected environments.
- The files name the pull request's head commit and its run. The publisher binds that commit and run
  itself before it accepts manifests that name another build than the tag's.
- On a release PR a Linux report checks the current attempt's native jobs, including uploads
  for both Mac architectures. Review it before merging. It is advisory for integration. The release
  checks still verify the complete signed evidence independently.
- Re-run all jobs of Portable assets together. A partial retry can leave an earlier job green while
  invalidating the evidence set. Stop before staging or attesting against that set and name the
  recovery action. ADR-0161 covers automatic recovery from an unassigned Mac.
- Next uses the existing SHA-256 of the static export inputs as its build ID. The same inputs on the
  governed builder produce the same inline scripts and CSP hashes across attempts. A fresh attempt
  still produces its own evidence. The publisher checks the measured archive digest independently.

### Amendment 2026-12-27 — Intel secure-read runs in nightly full control

On 2026-12-27, PR #5018's Intel portable secure-read leg received no runner and executed no
steps. It was the only unavailable leg in
[both attempts of the CI run](https://github.com/oscharko-dev/Keiko/actions/runs/52132467749).
The owner's decision moves that measurement to `nightly-test-control.yml`, both on its
schedule and when started by hand.

The reusable CI workflow adds the `macos-15-intel` row before runner allocation, when the
nightly caller opts in. A regular pull request, merge group, push, or direct dispatch of CI
creates only the Linux x64, Windows x64, and macOS arm64 rows. The aggregate still requires
the selected native matrix to succeed. Every Intel failure in nightly full control makes the
nightly run red. Pull-request runs lend evidence only for their three native rows.

The nightly check can surface an Intel-only failure after integration.
D7 governs Intel npm admission. Portable assembly still checks both Mac architectures.

### D11 — Earlier measurements of a correction on the same pull request

On an ordinary, same-repository pull request into `dev`, Verified tree runs the base
selector. A successful CI base step records the event base SHA. GitHub's live pull
association alone cannot establish that SHA. The run name, repository, workflow,
event and recorded base must agree. Each earlier head must be an ancestor. Git lists
all paths since the measurement, including reverted edits and both names of a rename.
Unknown files, unreadable history and missing evidence select fresh work.

`scripts/lib/ci-correction.mjs` declares each job's inputs. The always-run gates include
branch admission, scope, secret scanning, evidence resolution, aggregation and every
whole-range quality decision. The newest actual result per leg controls reuse. A failed
job proves nothing. An omitted job leads back to its producer. The aggregate prints
the producer's run and head. A merge still has to satisfy D2's identical-tree rule.
For D9, dev reads the successful resolver's list of source runs and leg indices and
checks the original conclusions again. A receipt alone supplies no success.

Only a full test plan with available, unique, unexpired files supplies coverage.
Omitted reports are measured on this head. Coverage and SonarCloud still merges all
shards and evaluates the complete pull request. On dev the existing coverage resolver
requires the actual files in the merged head's run and measures any missing parts. A shard's failure inventory travels with its blob.
The scoped complement does not stand for a full-plan correction. See #5028
for the test fixtures and the Windows candidate's indirect server test.
Set the correction step condition to `false` to return to a fresh measurement of
every selected pull-request job.

### D12 — Hosted Mac measurement and publication

The owner moved the CI Mac measurements off pull requests into `dev` (#5028). The two CI
matrices use Linux for the decision on a PR or integration push. The verifier
on dev still examines the exact tree, workflow, runtime, age, signer and steps.
Only a covered check goes through the required proof step. A refused, unavailable
or disabled proof produces an explicit deferral in the summary. A deferral
contributes no Mac measurement to D9. The nightly caller runs the hosted platform
steps, including the Intel secure-read leg. The process control board alarms on
a failed or missing night.

| Measurement | What the PR gives up | Where the same failure is still visible |
| --- | --- | --- |
| Secure-read and cross-platform smoke | No immediate hosted fallback on a head without a signed result | A signed measurement on that head, then nightly full control on dev |
| Customer-shape and repository relay | The approved runtime may still be unpublished at review | The nightly install on dev and release qualification before npm publish |
| Native boundary | A sandbox regression may first be observed after integration | Nightly, manual and mandatory release qualification on the publication commit |
| npm folder | No PR execution against an unpublished root | Nightly qualification, manual dispatch and the publication call |
| Portable release assets | None | Original build and attestation remain required |

Nightly customer-shape and native boundary runs are independent controls. D7 binds publication to the signed measurements. The
owner keeps asset staging and its attestation on release pull requests, so those
builds still use their original runners. The Linux PR summary explains the registry dependency. It never certifies a
hosted measurement. Native boundary and npm folder keep their manual and reusable
entry points. A schedule or manual full control still allocates the real Mac runners.

### Owner change, 2026-12-28 — one plan on the integration base

[The check contract](../qa/test-concept.md) assigns a check to each measured input.
Use the base checkout and the verified merge parents. A correction belongs to its
measured PR and current base. A positive omission is event-specific. It never
becomes reusable evidence on its own. A version cut carries the independently
reproduced mechanical difference on a measured dev base. No product test is
admitted by a branch name or by changing only the version of the root manifest.
Every omitted job needs a positive decision and the current required verdict
checks all running jobs. The owner switch `KEIKO_CI_FULL_TESTS` restores full
admission, including hotfixes and correction heads.

## Consequences

- An integration run of an already-proven tree completes in about two minutes for the reused gates
  instead of 48; on `dev` the coverage is still merged for the nightly SonarCloud analysis
  (amendment of 2026-09-25, ADR-0131 amendment 2026-12-23), over the
  proving run's coverage while it is downloadable and over freshly run suites or shards for the rest
  (amendment of 2026-12-17), and the reused gates cannot be turned red by infrastructure
  flake against code that is already proven.
- The pull-request run remains the complete arbiter, and an edit of the title or the description does
  not repeat it (D6). The quality bar is untouched: the same gates decide, once, on the bytes they
  actually judge.
- The packaging job's attestations are not re-emitted for an identical tree; they remain reachable
  on demand via `workflow_dispatch`, which never reuses evidence. SonarCloud's `dev` branch analysis
  IS re-emitted once a night (ADR-0131 amendment 2026-12-23), because an analysis filed under a
  pull request does not advance the branch. The `dev` Banking Grade verification runs with that
  analysis (ADR-0131, amended 2026-11-21). Since 2026-12-19 both run in `sonar-dev-analysis.yml`, as a
  signal that gates no release (ADR-0131 amendment 2026-12-19, #4812).
- `scripts/__tests__/verified-tree-evidence-reuse.test.mjs` pins both halves: that every job in D1
  carries the guard and can resolve it, and that the aggregate's fail-closed verdicts in D4 hold.

### D13. Committed measurements have their own CI plan

A dev pull request uses the trusted base and the two parents of the merge candidate.
A dev push compares the event's previous commit with the checked-out descendant. The
full-test override wins. A nonempty diff consisting only of ordinary added or updated
release calibration and performance evidence JSON, performance budget JSON in scripts,
and the performance evidence guide takes the measurement plan. A deletion, another
path, a missing parent or an invalid comparison keeps the regular selector.

A path filter on the workflow would also discard the readers and the required result.
Reusing a green workspace receipt would depend on its retention and could misstate
what the merge measured. Instead, the separate job builds the readers and tests their
committed inputs on each event. Pull requests also run the release evidence decision.
Pushes judge the stored documents directly. Branch admission, scope, tree resolution,
the secret scan and the aggregate still run. The aggregate requires every reader and
control to pass and the product gates to be skipped. The plan publishes no full-suite
receipt. Publication still needs its own successful product evidence. A manual full
run can provide it on a records-only release commit.
