# Which tests does this change need?

A customer should get the same answer whether they install on Windows or Mac. A contributor correcting one test should learn quickly whether the correction worked. Both depend on knowing **what each check actually measured**.

Take [#5029](https://github.com/oscharko-dev/Keiko/pull/5029). A product version, a selected runtime, the lock, release text and generated history changed. Today's selector sees the version and stops looking. It buys the whole matrix. Instead we should check the previous build passed, reproduce each mechanical change from that base, build the new distribution and exercise installation and update on Windows. The new runtime still has to work in a customer's environment before publication. One extra source edit puts the whole change back through ordinary CI.

A test correction is different. In [#5028](https://github.com/oscharko-dev/Keiko/pull/5028) Windows failed on successive heads. Even a one-file compiler fixture correction started all the coverage shards. Keep the red job and every check that reads the correction. Carry a green result only when its inputs and producer still match. Recheck the new commit, diff and aggregate on each head. A changed assertion must execute. A green unrelated suite cannot make a failing one disappear.

**Where to look.** A pull request owns the first decision. A merge to dev carries the successful measurements of identical content and fills holes. Nightly control checks interactions and runs native Mac jobs. The project Mac supplies pre-merge native evidence. A hosted Mac never holds a merge. A release verifies the actual bits to be shipped, the owner's decision and their provenance. A nightly result cannot authorize publication.

**What it costs.** The first table gives measured runner time and a replay for twenty merges. A minute saved in parallel need not save a minute of waiting. The replay shows both. The most important loss is time to discovery. A mismatch between our Mac and a hosted image may first surface overnight. A wrongly classified input can survive until full control. A missing proof costs more work immediately. Missing machines, a faulty check and a product regression need different responses.

**How to operate it.** Read Change scope first. It names the deciding file. Set the repository variable `KEIKO_CI_FULL_TESTS=true` to demand full measurement. Clear the variable to restore selection. Never rerun a failed test to obtain a different verdict. Correct it and push the correction. No paid capacity or self-hosted runner is part of this design.


## Cost at a glance

Across 20 merges the replay removes 537 job executions, 6,076.4 runner minutes and 508.1 active minutes. The largest saving on a single PR is 1,292.1 runner minutes on #5028.

GitHub Actions, 28 December 2026 at 08:30 UTC. The [merged list](https://github.com/oscharko-dev/Keiko/pulls?q=is%3Apr+is%3Amerged+sort%3Aupdated-desc) was ordered by merge time. Links below pick a CI run for each PR. Include all 510 public pull_request workflow runs through merge, including edits and abandoned heads. Match by PR number, then head and branch, then the branch's next merge to account for force-replaced heads. A reused branch without a surviving association can misattribute work. Exclude downstream workflow_run, push, third-party checks and queue time. Count distinct (run ID, name, start, end) intervals across attempts, including measured cancellations. Exclude skips and incomplete or inverted timestamps. This collapses copied jobs on partial reruns. Total minutes sum those intervals. Active minutes measure their union within each PR, counting parallel time once. This is the observed span on runners excluding idle gaps. GitHub does not expose a counterfactual critical path, so active time is a proxy for the longest path.

Replay holds all remaining starts and durations fixed. Remove intervals with names containing macOS or macos-, including the Mac waiter. This estimates displaced work by logical target. It can remove a Linux proof consumer too. Keep Mac proof reporters on Ubuntu whose names do not match. On #5028, use the three reviewed correction diffs ending in [52228354073](https://github.com/oscharko-dev/Keiko/actions/runs/52228354073), [52235143788](https://github.com/oscharko-dev/Keiko/actions/runs/52235143788) and [52243392418](https://github.com/oscharko-dev/Keiko/actions/runs/52243392418). Count only green legs with a prior last green measurement of unaffected inputs. The UI suite, secure-read and Windows install legs qualify, browser jobs except on the browser correction, and package shards only on the private compiler helper. Keep the failed Windows qualification. No credit for missing receipts or additional reuse elsewhere. Model #5017 as a proven cut with its existing scan, workflow, dependency and analysis contexts, packaging, Windows install, version routing and aggregate. Other initial diffs include product or ambiguous inputs. Approximation assumes admission succeeds, omits new routing cost, local time and tag work, and gives no time credit for shorter jobs. It estimates hosted work removed, with no promise about tomorrow's queues.

| PR | Runs | Jobs | Sum min | Active min | Plan jobs | Plan sum min | Plan active min |
|---|---|---|---|---|---|---|---|

| [#5028](https://github.com/oscharko-dev/Keiko/actions/runs/52243392418) | 57 | 301 | 3325.3 | 302.5 | 217 | 2033.2 | 217.2 |
| [#5025](https://github.com/oscharko-dev/Keiko/actions/runs/52186855239) | 24 | 159 | 1662.2 | 162.6 | 134 | 1391.2 | 101.7 |
| [#5023](https://github.com/oscharko-dev/Keiko/actions/runs/52168879026) | 20 | 111 | 1196.4 | 119.7 | 94 | 955.1 | 111.3 |
| [#5021](https://github.com/oscharko-dev/Keiko/actions/runs/52149413894) | 16 | 108 | 1146.2 | 114.6 | 90 | 949.2 | 75.1 |
| [#5018](https://github.com/oscharko-dev/Keiko/actions/runs/52132467749) | 27 | 166 | 1704.9 | 148.9 | 139 | 1397.1 | 105.4 |
| [#5017](https://github.com/oscharko-dev/Keiko/actions/runs/52097403195) | 10 | 63 | 657.0 | 64.7 | 15 | 62.1 | 31.1 |
| [#5016](https://github.com/oscharko-dev/Keiko/actions/runs/52084348877) | 16 | 108 | 1122.7 | 91.2 | 93 | 991.9 | 89.9 |
| [#5015](https://github.com/oscharko-dev/Keiko/actions/runs/52072439399) | 16 | 104 | 1008.1 | 71.3 | 90 | 914.0 | 71.2 |
| [#5014](https://github.com/oscharko-dev/Keiko/actions/runs/52056186299) | 23 | 156 | 1496.0 | 112.5 | 138 | 1307.7 | 96.9 |
| [#5013](https://github.com/oscharko-dev/Keiko/actions/runs/52040131404) | 7 | 50 | 482.6 | 33.7 | 45 | 458.7 | 33.6 |
| [#5006](https://github.com/oscharko-dev/Keiko/actions/runs/52013915394) | 31 | 160 | 1313.2 | 120.8 | 137 | 962.0 | 74.0 |
| [#5010](https://github.com/oscharko-dev/Keiko/actions/runs/52002056292) | 14 | 107 | 1128.3 | 147.6 | 94 | 1007.9 | 146.8 |
| [#5009](https://github.com/oscharko-dev/Keiko/actions/runs/51987625043) | 18 | 112 | 1098.7 | 98.8 | 92 | 899.2 | 82.6 |
| [#5008](https://github.com/oscharko-dev/Keiko/actions/runs/51957415814) | 17 | 110 | 1110.9 | 99.1 | 91 | 933.2 | 69.0 |
| [#5007](https://github.com/oscharko-dev/Keiko/actions/runs/51929126549) | 70 | 401 | 2303.6 | 129.9 | 340 | 1888.7 | 128.1 |
| [#4990](https://github.com/oscharko-dev/Keiko/actions/runs/51914390273) | 33 | 213 | 1423.8 | 121.8 | 183 | 1202.7 | 95.0 |
| [#5003](https://github.com/oscharko-dev/Keiko/actions/runs/51893049386) | 11 | 62 | 642.5 | 55.3 | 51 | 494.4 | 43.9 |
| [#5000](https://github.com/oscharko-dev/Keiko/actions/runs/51879018680) | 60 | 360 | 3638.3 | 295.5 | 300 | 2939.8 | 264.5 |
| [#4999](https://github.com/oscharko-dev/Keiko/actions/runs/51790938964) | 19 | 111 | 1136.7 | 115.3 | 96 | 938.2 | 88.2 |
| [#4998](https://github.com/oscharko-dev/Keiko/actions/runs/51757991997) | 21 | 108 | 1127.9 | 101.9 | 94 | 922.6 | 74.1 |
| Total | 510 | 3070 | 28725.4 | 2507.8 | 2533 | 22649.0 | 1999.7 |

## How long the author waits

The median wait for the **last revision** in the 17 observable green cases moves from **48.5 to 43.8 minutes**. The first run of the PR to the last required green takes a median of **128.2 minutes** in both scenarios. Three long native checks matter more to the author than hundreds of short parallel jobs. The model saves 40.3 elapsed minutes over the 17 PRs with green evidence. In 13 of them the longest remaining dependency still determines the same finish.

Minutes below include queue time. Start at the earliest public PR workflow creation, or at the first workflow creation for the final head in the last two columns. Resolve the last completed attempt on that head by job name before merge. Take the latest completion of the seven visible required Actions contexts listed in CONTRIBUTING, including dependency review, both CodeQL jobs, hygiene, build, UI and the CI aggregate. All seven have to succeed. The public sample lacks independent Socket timestamps, approval times and branch-rule histories. A red aggregate supplies a time to red and no time to green. Earlier edits, review pauses and queueing stay at their recorded times.

| PR | First run to green | Model | Final revision to green | Model |
|---|---:|---:|---:|---:|
| #5028 | red at 380.4 | unknown | red at 46.0 | unknown |
| #5025 | 128.2 | 128.2 | 37.5 | 37.5 |
| #5023 | 155.0 | 155.0 | 43.4 | 43.4 |
| #5021 | 129.6 | 129.6 | 44.6 | 44.6 |
| #5018 | red at 211.6 | unknown | red at 37.4 | unknown |
| #5017 | 53.8 | 62.8 | 53.8 | 62.8 |
| #5016 | 92.1 | 92.1 | 59.3 | 59.3 |
| #5015 | 71.6 | 71.6 | 36.4 | 36.4 |
| #5014 | 114.3 | 98.0 | 50.7 | 34.4 |
| #5013 | 34.1 | 34.1 | 34.1 | 34.1 |
| #5006 | 968.9 | 953.1 | 53.4 | 37.7 |
| #5010 | 149.6 | 149.6 | 88.0 | 88.0 |
| #5009 | 149.6 | 149.6 | 52.3 | 52.3 |
| #5008 | 72.4 | 72.4 | 34.4 | 34.4 |
| #5007 | 140.1 | 140.1 | 48.5 | 48.5 |
| #4990 | 174.3 | 174.3 | 36.0 | 36.0 |
| #5003 | 44.4 | 44.4 | 44.4 | 44.4 |
| #5000 | 660.4 | 643.1 | 61.0 | 43.8 |
| #4999 | 97.6 | 97.6 | 57.1 | 57.1 |
| #4998 | red at 116.0 | unknown | red at 36.9 | unknown |

Keep each retained job at its observed start and duration. After removing the legs specified above, move only the final CI join. Preserve the observed gap and the aggregate duration. Take the maximum with the remaining required contexts. Decision overhead is unmeasured. The estimate assumes timely local Mac evidence and no extra runner contention. A completed hosted workflow with a failing aggregate cannot predict a successful rerun.

For #5017, Git data reproduce the mechanical outputs with assumed base admission. The Windows installation ended at minute 31.0. Add 31.6 minutes for its sequential upgrade, using the single observed merged-tree upgrade lab as a proxy, and the 10-second verdict tail. This conservative scenario adds nine minutes to the observed wait. The original interval-removal table measures displacement alone. Budget 31.6 additional Windows runner minutes for the upgrade in that scenario. The absolute waiting times and the incremental runner cost of the new controls need hosted measurement.

## Decision table

Every cell names the action and why. Run includes the existing event, path and platform predicates. Reuse requires an applicable positive measurement. A hole runs the check. “Out” means not needed. An unknown input, unreadable comparison, changed selector or forced run takes the full applicable plan. A mixed change takes the union. An isolated test means a reviewed test path with no executable product consumer. An unclassified tool or fixture is an unknown input.

<!-- test-plan:start -->

| Change | Admission | Quality | Scripts | Packages | UI | Coverage | Build | Windows | Mac | Release | Control |
|---|---|---|---|---|---|---|---|---|---|---|---|
| Tests only | Run diff | Run scoped gates | Run owning checks | Out no product | Out no product | Out no instrument | Out no binary | Out no setup | Out no native | Out no tag | Out daytime |
| Documents only | Run diff | Run scoped gates | Run owning checks | Out no product | Out no product | Out no instrument | Out no binary | Out no setup | Out no native | Out prose | Out daytime |
| Check scripts | Run diff | Run scoped gates | Run owning checks | Out no product | Out no product | Out no instrument | Out no binary | Out no setup | Out no native | Out no tag | Out daytime |
| Workflow files | Run diff | Run scoped gates | Run owning checks | Out no product | Out no product | Out no instrument | Out no binary | Out no setup | Out no native | Out no tag | Out daytime |
| One product package | Run diff | Run source | Run contracts | Run consumers | Run if reached | Run changed lines | Run smoke | Run native | Run local | Out no tag | Out daytime |
| Shared package | Run diff | Run source | Run contracts | Run closure | Run consumers | Run changed lines | Run smoke | Run native | Run local | Out no tag | Out daytime |
| User interface | Run diff | Run source | Run contracts | Run consumers | Run engines | Run changed lines | Run bundle | Run native | Run local | Out no tag | Out daytime |
| Dependency | Run lock | Run graph | Run contracts | Run resolution | Run bundle | Run changed lines | Run install | Run install | Run local | Out no tag | Out daytime |
| Coding runtime | Run pins | Run admission | Run contracts | Run runtime | Run journeys | Run changed lines | Run stage | Run native | Run local | Run before ship | Out daytime |
| Version cut | Run release text | Out proven base | Out proven base | Out proven base | Out proven base | Out version data | Run package | Run I only | Out until night | Out until tag | Out daytime |
| PR correction | Run diff | Run range | Run changed tests | Reuse equal inputs | Reuse equal inputs | Run merge | Reuse equal inputs | Reuse equal inputs | Run local | Out no tag | Out daytime |
| Merge to dev | Run identity | Reuse tree | Reuse tree | Reuse tree | Reuse tree | Reuse blobs | Reuse tree | Reuse tree | Out until night | Run plan | Out daytime |
| Tag | Run identity | Reuse tree | Reuse tree | Reuse tree | Reuse tree | Reuse tree | Reuse digests | Run receipts | Run receipts | Run attest | Out daytime |
| Release | Run owner | Reuse tree | Reuse tree | Reuse tree | Reuse tree | Reuse tree | Reuse assets | Reuse receipts | Reuse receipts | Run publish | Out daytime |
| Night | Run freshness | Run full | Run full | Run full | Run full | Run analysis | Run smoke | Run control | Run hosted | Run alignment | Run drift |

<!-- test-plan:end -->

Admission groups A and H. It includes the required verdict and scanning. Independent required contexts for dependency review, CodeQL, workflow hygiene and external checks retain their own triggers. They validate the diff or report their existing verdict. Inside CI the version cut keeps only secret scan, workflow hygiene, regenerated files, release checks, build and Windows installation/update plus the control jobs that make that decision binding. A runtime change adds customer-shape admission before shipping. Required names still report and judge this plan. A version embedded in executable logic outside the prescribed exports is product code. A release branch name proves nothing.

For tests, execute the changed checks themselves, including the owning product test when it is the changed file. For checks and workflows, verify their contract and consumers. Editing the decision code, a setup action, toolchain or an input to product execution means full control. All new code, including scripts, needs at least 85% coverage and zero new Sonar findings. Measure the same inputs once per distinct platform. Windows and macOS have equal standing. Linux provides cross-checks and its own failures still count.

### Deferred decisions owned by Codex 39

These entries remain visible in the decision table as the existing dependency, publication, check-script and script-coverage cells. Codex 39 owns their implementation on `codex/ci-release-lessons`. Until its rules are qualified, an unclassified input runs.

| Change or measurement | First job / later control | Owner |
|---|---|---|
| Measurement records and budgets only, #5030 | Evidence and budget validation on the PR / verify the integration tree | Codex 39 |
| Intel Mac blocks npm publication | Native npm qualification / nightly Intel Mac control | Codex 39 |
| Measurement scripts with old performance records | Validate the producer and invalidate stale evidence / release freshness check | Codex 39 |
| Script runs as a subprocess | Count executed child lines / changed-code coverage on the merged report | Codex 39 |

## First detection and one backstop

| Defect | First | Later | Duplicate to remove |
|---|---|---|---|
| Invalid branch, event, dependency or workflow | Event gate, dependency review and hygiene on this diff | Release authorization and pin validation | Same successful diff on an edit of prose in the PR body |
| Credentials committed | Range scan | Scheduled alert triage | Re-reading unchanged history in another suite |
| Type, generated data, structure, lint or release inconsistency | Core and lint on the producing head | Nightly full control on dev | Full core replay on an identical merge |
| Rule violation or uncovered line | PR coverage join and Sonar | Nightly dev analysis | Second PR analysis of identical inputs |
| Unit, test harness or script regression | Owning shard on the change | Full control after integration | Every other green shard after a fixture correction |
| Browser or server interaction | Affected browser and journey on the PR | Extended journey on dev | Other engines for a pure manifest version |
| Native tool, filesystem or installation | Windows and project Mac on affected input | Scheduled native checks on the hosted images | Hosted PR Mac after local proof |
| Package content or update | Built package and Windows upgrade | Tagged native qualification | Repacking the identical attested tarball |
| Governance or sandbox regression | Governed checks and policy tests | Scheduled mutation or boundary run | Re-executing the same Linux suite on dev |
| Publication identity or stale tag | Tag input and owner checks | Release alignment | Second dev rehearsal owned by the tag |
| Drift, flaky tests or runner loss | Stability, queue and failure classification | Delivery health report | Restarting a red test without a correction |

Two controls with different inputs can still be necessary. Local pre-push review checks the committed patch. Only an accepted project proof can replace a remote measurement. The dev analysis consumes coverage once and updates branch history. Neither the PR title nor an old green check is coverage. An integration run with an unmeasured tree runs what is missing. Scheduled checks of a live external database have a new input even at the same commit.

## Risks and evidence

A missing dependency edge can hide a regression until the next successful full control. A Mac image difference can wait until the next native schedule. A runtime-only incompatibility can arrive at staged admission. A new combination of previously tested changes can still fail after merge. The probability of each escape is **not known**. The public records do not label false negatives or say what a job would have found on a different input. Keep the nightly control independent and the release bound to native receipts. Compare its failures with the recorded plan. A miss restores the full plan while the offending classification is repaired.



## Fixed measurement replay, #5030

Compare `2480bb598ae55dd0923eba1d3e4a5531aa443495` to `967be1bd48c6a330b1bde91956c36aee78cca438` on dev. The seven paths in [#5030](https://github.com/oscharko-dev/Keiko/pull/5030/files) are listed here.

- `docs/qa/perf-evidence.md`
- `docs/release/2952-coding-runtime-calibration.json`
- `docs/release/2952-coding-runtime-perf-evidence.json`
- `docs/release/3415-tool-catalog-calibration.json`
- `docs/release/3415-tool-catalog-perf-evidence.json`
- `scripts/coding-runtime-performance-budget.json`
- `scripts/tool-catalog-performance-budget.json`

They change no executable product code. The PR head `29b1f923b4f0a203b7221b832d62a8690d7d3767` and the squash both resolve to tree `92da530a5426c3ff35201f849c6ccde720672662`. The current declaration reaches the conservative fallback on `docs/release/2952-coding-runtime-calibration.json`. Codex 39 owns the measurement-only admission. This replay freezes the fallback and distinguishes producer work from a repeated execution. It does not award a successful PR certificate to [the cancelled CI attempt](https://github.com/oscharko-dev/Keiko/actions/runs/52277602086).

Read the following as a job-level trace of the final head and [the dev integration](https://github.com/oscharko-dev/Keiko/actions/runs/52281408924). Each matrix index named in a cell carries its own mark. **Repeat** means a green measurement on the same input was repeated. **Receipt** means the reporting job starts and cites proof. **Fresh** means a different input, a failed or missing producer, or event-specific work. A hosted Mac deferral records no native success. A changed workflow or an unavailable receipt restores the applicable measurement. A green step inside a failed or cancelled job proves nothing.

| Context and jobs | PR | Integration on dev |
|---|---|---|
| Protected branch gate, change scope, verified tree, secret scan | Fresh, first admission | Fresh, push, merged SHA and parent range |
| Mac proof, Mac smoke proof | Fresh receipt decisions | Fresh receipt decisions on the integration event |
| Coverage queued first | Fresh | Out, PR scheduling only |
| Packages 1, 2, 5 of 6 | Fresh, green | **Repeat** on each of 1, 2, 5. The failed aggregate cannot lend the PR's combined report. |
| Packages 3 of 6 | Fresh, green | Receipt if available, otherwise **Repeat**. No second runner observed in the initial dev snapshot. |
| Packages 4, 6 of 6 | Fresh, cancelled | Fresh on both |
| Script shards 1, 2, 3 and UI coverage | Fresh, green | Use individual files where admitted. A second execution of any of these four is a **Repeat**. |
| Coverage and SonarCloud | Cancelled | Fresh merge and branch analysis, requires the full set of reports |
| Semantic duplication, core quality, repository lint 1 and 2, SonarJS rule engine, build/scan/SBOM, UI | Fresh, green | Receipt for matching gates. Each fallback execution is a **Repeat**. |
| Sonar early signal | Fresh | Out, PR context |
| Windows smoke full, install-optional | Fresh, green | **Repeat** for install-optional. Reuse full only with matching Windows scope. |
| Windows install | Cancelled | Fresh |
| Native macOS cross-platform smoke | Cancelled | Local receipt or next nightly under Codex 39. Fresh if due. |
| Secure read, Linux and Windows | Fresh, green | Receipt for both. The two dev jobs explicitly report the proven tree. |
| Secure read, Mac ARM | Read the local receipt | Revalidate its issuer, scope and freshness. A second equivalent native measurement is a **Repeat**. |
| Firefox 1 | Cancelled | Fresh |
| Firefox 2, WebKit 1 and 2 | Fresh, green | **Repeat** for WebKit 2. Firefox 2 and WebKit 1 have no second payload in the observed run. Each needs its original receipt for reuse. |
| UI journeys | Fresh | Receipt or **Repeat** on identical inputs |
| CI aggregate | Failed | Fresh, judge this event's results and evidence |
| Workflow hygiene, CodeQL Actions, CodeQL JS/TS | Fresh | **Repeat** for identical static inputs in all three. New branch contexts still report. |
| Dependency diff | Fresh | Out, PR event |
| Workbench publish, review, code task | Fresh | Out, PR event |
| Portable build decision | Fresh, no release | Fresh, select the rehearsal owner |
| Customer-shape PR status | Report the PR disposition | Out. The observed legacy native PR qualification moves to the local Mac or nightly control. |
| Release candidate decision and tag pointer | Out | Fresh, check whether this branch can publish and move the tag only when applicable |
| Release-input validation, release files, root tarball, stage Windows x64, stage Mac ARM64 and x64, Windows secure-read harness, npm runtime on Windows and both Macs, assembly and attestation | Out | Separate publication inputs when the owner selects the build. Fresh for each unproven platform, package hash and publication identity. |

The initial public snapshot contained 39 CI jobs with start times on the PR. Its `ci` verdict failed. On dev, some jobs were still in progress at collection. A repeated job name alone never establishes a second payload run. The rows above label conditional re-execution explicitly. Hosted Actions, human approval and queue times for a new plan remain unobserved.

## Inventory at 62aa7cc74

Read the workflow ID as a file under `.github/workflows/` with suffix `.yml`. The ID and leg name give the precise failure the job can distinguish. A shard can find a failure in its assigned files. Its other shards cannot. The job includes its workflow file, referenced actions, transitive scripts, toolchain and lock as inputs in addition to the family below. Runner images and external state are inputs too. A verifier or dispatcher can fail without a product change.

| Class | Decision and distinguishing failure | Influencing files or state |
|---|---|---|
| A | Admission, invalid identity or missing evidence | Event, base, head, changed paths, branch rules, proof resolver, aggregate and scan rules |
| Q | Quality, broken repository invariant or rule | Root config, sources, manifests, gate scripts, generated files, lint and Sonar configuration |
| S | Scripts, broken tooling contract | scripts, tests, inspected docs, root metadata, workflows and action sources |
| P | Packages, consumer regression | Workspace graph, package sources, tests, fixtures, transitive imports and shared test setup |
| U | UI, failed render, interaction or engine | Browser sources, editor, server, design assets, Playwright config, journey, fixtures and browser |
| C | Coverage, missing report or failing quality threshold | Suite outputs, changed lines, exclusions, reference tree and analysis settings |
| B | Build, invalid package or mismatched asset | Manifests, lock, compiled files, packaging scripts, release texts and asset recipes |
| I | Windows install and update on a version cut, otherwise W | Root package, lock, updater and installer |
| W | Windows or portable target, OS-specific read, toolchain, install or process behaviour | Native sources, helpers, patches, runtime approvals, optional packages, OS fixtures and installer |
| M | Mac, invalid local proof or native behaviour | Mac receipt policy, OS fixtures, approved native code, package and staged delivery forms |
| T | Release, wrong publication, stage, receipt or runtime | Tag, version, impact catalog, changelog, registry, artifact digests and qualification evidence |
| H | Workflow and dependency controls, invalid API use or policy drift | Actions, workflows, scripts, manifests, lock, policy configuration and changed code |
| N | Control, drift, availability and schedule-specific regressions | Each named suite and its inputs, dev history, external advisories, samples and queue state |

### Events

Entrypoints describe the whole workflow. Each job inherits its own if and paths. For example, provenance needs a push and published install needs dispatch. PR includes path-filtered runs. D is a dev push, T a stable tag, R a release operation, N a schedule, F a workflow completion and B a branch-specific push. Manual and reusable entry points appear for completeness. A caller inherits the called workflow's individual legs. Full control invokes CI with an additional Intel Mac secure-read. Stable tags own the native runtime matrix. Release dispatch consumes its receipts. Scheduled control owns hosted Macs. Native receipts must identify the target, commit and current inputs before reuse. At the pinned base hosted Mac legs still feed the required aggregate. The plan moves those measurements to night.


### Measurement window and failure attribution

The [public run ledger](https://github.com/oscharko-dev/Keiko/actions) returned 44,489 distinct run IDs in the 60 days ending 2026-12-28 08:30 UTC. Split the created filter at the midpoint whenever total_count exceeds 1,000. Page each resulting interval 100 runs at a time and deduplicate by ID. The snapshot contains 18,804 successful, 18,709 skipped, 4,740 cancelled, 2,228 failed and eight unsettled runs. 1,641 of 17,782 PR runs failed. This includes historical workflows and multiple reports of one problem. Never treat that fraction as a defect rate.

Job times use a sample of 706 runs. Use the cached public attempts for 547 PR runs, 50 schedules, 46 pushes, 40 dispatches, 12 completions and 11 dynamic runs. The collection covers the twenty PRs, one post-merge hygiene event excluded from costs, the #5029 head, and a sample by workflow, event, successful or failed conclusion and UTC month. The latter selected the newest matching run available in each downloaded slice. It excludes skips and cancellations outside the PR sample. In total 501 succeeded, 115 failed, 83 were cancelled, one skipped and six were in progress at capture. The Actions API stores attempts separately. Match executed job names in the [attempts endpoint](https://api.github.com/repos/oscharko-dev/Keiko/actions/runs/52235143788/attempts/1/jobs), including reusable calls. Pool nightly and ordinary CI under the same name where the leg matches. Restrict the table to definitions present in the pinned checkout. Job names can span implementation changes. No time for a skipped placeholder. Median seconds cover successful and failed executions with valid timestamps. Red counts include timeouts. Zero sampled executions leaves the duration unknown.

| Cause | What the 60 days establish |
|---|---|
| Product defect | Not known for each job. The conclusion and failing step alone do not identify a faulty product. |
| Unstable test | Not known. Even identical revision identifiers can measure different candidates or images. |
| Missing machine | Not known. A job cancelled while waiting or after assignment does not identify a missing machine. |
| Check failure | A dependent verdict can turn red without measuring its own defect. [52210307091](https://github.com/oscharko-dev/Keiko/actions/runs/52210307091) failed the coverage completeness step after the script shard failed. Count the aggregate as a signal, never as another product failure. The number of faults inside the checks themselves is not known. |

For a concrete contrast, the [Windows job](https://github.com/oscharko-dev/Keiko/actions/runs/52235143788) reached runtime qualification. The [Mac customer job](https://github.com/oscharko-dev/Keiko/actions/runs/52243392349) reached its qualification step too. Both had machines. Neither record settles whether the tested program, fixture or host caused the failure. Record every observed failed attempt even after a later success.

### Job ledger

The timings refer to the original definitions. The ledger below tracks the integrated job names. In the baseline, `macos-native-boundary / required-mac-jobs` waited for the hosted machines (M, PR, median 148 s, 61 observations, zero failures, real defects not known). Codex 39 removed the waiter and added the customer-shape PR status. Native checks moved to the schedule and release callers. The status reports an unavailable measurement. It contributes no proof.

| Workflow | Entrypoints | Distinguishing check and input | Job / leg | Group | Median | Sample | Red | Real defects |
|---|---|---|---|---|---|---|---|---|
| ci-health | N manual | Measure the pull-request gates | report | N | 40 s | 2 | 1 | not known |
| ci | PR D call manual queue | Required selected checks on the measured diff | plan-checks | A | not known | 0 | 0 | not known |
| ci | PR D call manual queue | Protected branch gate | protected-branch-gate | A | 3 s | 87 | 0 | not known |
| ci | PR D call manual queue | Change scope | change-scope | A | 46 s | 87 | 0 | not known |
| ci | PR D call manual queue | Verified tree | verified-tree | A | 16 s | 86 | 0 | not known |
| ci | PR D call manual queue | Semantic duplication | semantic-duplication | Q | 65 s | 76 | 1 | not known |
| ci | PR D call manual queue | Secret scan | secret-scan | A | 46 s | 86 | 2 | not known |
| ci | PR D call manual queue | Core quality | core-quality | Q | 977 s | 70 | 6 | not known |
| ci | PR D call manual queue | Repository lint | repository-lint / 1 | Q | 863 s | 60 | 0 | not known |
| ci | PR D call manual queue | Repository lint | repository-lint / 2 | Q | 789 s | 60 | 0 | not known |
| ci | PR D call manual queue | Sonar early signal | sonar-early | Q | 233 s | 61 | 4 | not known |
| ci | PR D call manual queue | SonarJS rules after a rule engine change | sonar-rules-engine | Q | 77 s | 69 | 0 | not known |
| ci | PR D call manual queue | Mac coverage proof | mac-coverage | M | not known | 0 | 0 | not known |
| ci | PR D call manual queue | Coverage queued first | coverage-first | P | 3 s | 67 | 0 | not known |
| ci | PR D call manual queue | Coverage shard | coverage-packages / 1 | P | 1348 s | 65 | 1 | not known |
| ci | PR D call manual queue | Coverage shard | coverage-packages / 2 | P | 1464 s | 65 | 0 | not known |
| ci | PR D call manual queue | Coverage shard | coverage-packages / 3 | P | 1471 s | 66 | 2 | not known |
| ci | PR D call manual queue | Coverage shard | coverage-packages / 4 | P | 1590 s | 66 | 2 | not known |
| ci | PR D call manual queue | Coverage shard | coverage-packages / 5 | P | 1496 s | 65 | 0 | not known |
| ci | PR D call manual queue | Coverage shard | coverage-packages / 6 | P | 1405 s | 65 | 0 | not known |
| ci | PR D call manual queue | Coverage suite | coverage-ui | U | 995 s | 79 | 7 | not known |
| ci | PR D call manual queue | Coverage shard | coverage-scripts / 1 | S | 672 s | 74 | 0 | not known |
| ci | PR D call manual queue | Coverage shard | coverage-scripts / 2 | S | 667 s | 75 | 3 | not known |
| ci | PR D call manual queue | Coverage shard | coverage-scripts / 3 | S | 782 s | 71 | 2 | not known |
| ci | PR D call manual queue | Coverage and SonarCloud | coverage-sonar | C | 214 s | 74 | 17 | not known |
| ci | PR D call manual queue | Mac smoke proof | mac-smoke-proof | M | 42 s | 61 | 0 | not known |
| ci | PR D call manual queue | Mac proof | mac-proof | M | 43 s | 67 | 0 | not known |
| ci | PR D call manual queue | Portable secure-read smoke | portable-secure-read / linux-x64 | W | 43 s | 76 | 0 | not known |
| ci | PR D call manual queue | Portable secure-read smoke | portable-secure-read / windows-x64 | W | 780 s | 73 | 0 | not known |
| ci | PR D call manual queue | Portable secure-read smoke | portable-secure-read / macos-arm64 | M | 47 s | 62 | 2 | not known |
| ci | PR D call manual queue | Portable secure-read smoke | portable-secure-read / macos-x64 | M | 157 s | 63 | 0 | not known |
| ci | PR D call manual queue | Hotfix lane | hotfix-lane | A | not known | 0 | 0 | not known |
| ci | PR D call manual queue | ci | ci | A | 3 s | 87 | 58 | not known |
| ci | PR D call manual queue | Build, scan, SBOM, smoke | build-scan-sbom-smoke | B | 552 s | 78 | 2 | not known |
| ci | PR D call manual queue | Cross-platform smoke | cross-platform-smoke / windows-latest-full | W | 765 s | 71 | 5 | not known |
| ci | PR D call manual queue | Cross-platform smoke | cross-platform-smoke / windows-latest-install | I | 772 s | 65 | 0 | not known |
| ci | PR D call manual queue | Cross-platform smoke | cross-platform-smoke / windows-latest-install-optional | W | 763 s | 65 | 0 | not known |
| ci | PR D call manual queue | Cross-platform smoke | cross-platform-smoke / macos-latest-full | M | 759 s | 58 | 3 | not known |
| ci | PR D call manual queue | Firefox smoke | firefox-smoke / 1 | U | 716 s | 72 | 1 | not known |
| ci | PR D call manual queue | Firefox smoke | firefox-smoke / 2 | U | 558 s | 73 | 3 | not known |
| ci | PR D call manual queue | WebKit smoke | webkit-smoke / 1 | U | 747 s | 68 | 0 | not known |
| ci | PR D call manual queue | WebKit smoke | webkit-smoke / 2 | U | 695 s | 68 | 3 | not known |
| ci | PR D call manual queue | ui | ui | U | 1019 s | 76 | 8 | not known |
| ci | PR D call manual queue | ui journeys | ui-journeys | U | 880 s | 63 | 1 | not known |
| ci | PR D call manual queue | Attest trusted SBOM provenance | sbom-provenance | T | 16 s | 4 | 0 | not known |
| code-task-real-binary | N call manual | Milestone 1 real OpenCode | milestone-1-real-binary | N | 358 s | 5 | 2 | not known |
| codeql | PR D N queue | Analyze | Analyze / actions | H | 53 s | 65 | 0 | not known |
| codeql | PR D N queue | Analyze | Analyze / javascript-typescript | H | 1644 s | 56 | 3 | not known |
| coding-runtime-publish | R | Verify the reviewed coding-runtime packages | verify | T | 135 s | 1 | 0 | not known |
| coding-runtime-publish | R | Publish the reviewed coding-runtime packages | publish | T | 1189 s | 2 | 0 | not known |
| coding-workbench-customer-shape | PR N call manual | Customer-shape measurement unavailable before publication | pr-status | A | not known | 0 | 0 | not known |
| coding-workbench-customer-shape | PR N call manual | Published package on windows-2025 | published-install / windows-2025 | T | 215 s | 2 | 1 | not known |
| coding-workbench-customer-shape | PR N call manual | Published package on macos-15-intel | published-install / macos-15-intel | T | 189 s | 2 | 1 | not known |
| coding-workbench-customer-shape | PR N call manual | Qualify staged Coding Workbench on macOS 26 | qualify | M | 565 s | 62 | 8 | not known |
| coding-workbench-customer-shape | PR N call manual | Coding acceptance with a password-protected repository on macOS 26 | repository-relay | M | 758 s | 50 | 0 | not known |
| coding-workbench-customer-shape | PR N call manual | Qualify fresh npm runtime admission on macos-arm64 | qualify-npm-runtime / macos-arm64 | T | 144 s | 1 | 0 | not known |
| coding-workbench-customer-shape | PR N call manual | Qualify fresh npm runtime admission on macos-x64 | qualify-npm-runtime / macos-x64 | T | 362 s | 1 | 0 | not known |
| coding-workbench-customer-shape | PR N call manual | Qualify fresh npm runtime admission on windows-x64 | qualify-npm-runtime / windows-x64 | T | 414 s | 1 | 0 | not known |
| dependency-review | PR queue | Review dependency diff | dependency-review | H | 19 s | 58 | 2 | not known |
| e2e-extended | N manual | Browser regression in editor-baseline-1377 | extended-e2e / editor-baseline-1377 | N | 230 s | 6 | 0 | not known |
| e2e-extended | N manual | Browser regression in editor-layout-1375 | extended-e2e / editor-layout-1375 | N | 180 s | 6 | 0 | not known |
| e2e-extended | N manual | Browser regression in editor-manual-pins | extended-e2e / editor-manual-pins | N | 197 s | 6 | 0 | not known |
| e2e-extended | N manual | Browser regression in coding-workbench-2253 | extended-e2e / coding-workbench-2253 | N | 218 s | 6 | 1 | not known |
| e2e-extended | N manual | Browser regression in coding-issue-intake | extended-e2e / coding-issue-intake | N | 230 s | 6 | 2 | not known |
| e2e-extended | N manual | Browser regression in coding-issue-commit | extended-e2e / coding-issue-commit | N | 248 s | 6 | 3 | not known |
| e2e-extended | N manual | Browser regression in coding-issue-publish | extended-e2e / coding-issue-publish | N | 515 s | 6 | 3 | not known |
| e2e-extended | N manual | Browser regression in coding-issue-ci | extended-e2e / coding-issue-ci | N | 369 s | 6 | 1 | not known |
| e2e-extended | N manual | Browser regression in coding-issue-handoff | extended-e2e / coding-issue-handoff | N | 595 s | 6 | 0 | not known |
| e2e-extended | N manual | Browser regression in git-change-chat | extended-e2e / git-change-chat | N | 232 s | 6 | 0 | not known |
| e2e-extended | N manual | Browser regression in formatting-1380 | extended-e2e / formatting-1380 | N | 210 s | 6 | 0 | not known |
| e2e-extended | N manual | Browser regression in language-intelligence-1383 | extended-e2e / language-intelligence-1383 | N | 165 s | 6 | 2 | not known |
| e2e-extended | N manual | Browser regression in git-changes-1575 | extended-e2e / git-changes-1575 | N | 185 s | 6 | 0 | not known |
| e2e-extended | N manual | Browser regression in git-status-1386 | extended-e2e / git-status-1386 | N | 190 s | 6 | 1 | not known |
| e2e-extended | N manual | Browser regression in git-branch-sync-1576 | extended-e2e / git-branch-sync-1576 | N | 180 s | 6 | 0 | not known |
| e2e-extended | N manual | Browser regression in git-client-closeout-1578 | extended-e2e / git-client-closeout-1578 | N | 187 s | 6 | 1 | not known |
| e2e-extended | N manual | Browser regression in git-delivery-475 | extended-e2e / git-delivery-475 | N | 188 s | 6 | 0 | not known |
| e2e-extended | N manual | Browser regression in git-pr-merge-1577 | extended-e2e / git-pr-merge-1577 | N | 167 s | 6 | 0 | not known |
| e2e-extended | N manual | Browser regression in git-publish-476 | extended-e2e / git-publish-476 | N | 196 s | 6 | 0 | not known |
| e2e-extended | N manual | Browser regression in merge-governance-478 | extended-e2e / merge-governance-478 | N | 205 s | 6 | 1 | not known |
| e2e-extended | N manual | Browser regression in pr-command-center-477 | extended-e2e / pr-command-center-477 | N | 174 s | 6 | 0 | not known |
| e2e-extended | N manual | Browser regression in local-knowledge | extended-e2e / local-knowledge | N | 527 s | 5 | 1 | not known |
| e2e-extended | N manual | Browser regression in workspace-trust-2523 | extended-e2e / workspace-trust-2523 | N | 186 s | 6 | 0 | not known |
| e2e-extended | N manual | Browser regression in multi-root-editor-2525 | extended-e2e / multi-root-editor-2525 | N | 232 s | 6 | 1 | not known |
| e2e-extended | N manual | Browser regression in multi-root-search-2526 | extended-e2e / multi-root-search-2526 | N | 177 s | 6 | 0 | not known |
| e2e-extended | N manual | Browser regression in per-root-settings-2527 | extended-e2e / per-root-settings-2527 | N | 199 s | 6 | 0 | not known |
| e2e-extended | N manual | Browser regression in editor-profiles-2528 | extended-e2e / editor-profiles-2528 | N | 161 s | 6 | 0 | not known |
| e2e-extended | N manual | Browser regression in profile-portability-2529 | extended-e2e / profile-portability-2529 | N | 149 s | 6 | 0 | not known |
| e2e-extended | N manual | Browser regression in file-history-2531 | extended-e2e / file-history-2531 | N | 209 s | 6 | 0 | not known |
| e2e-extended | N manual | Browser regression in workspace-surfaces | extended-e2e / workspace-surfaces | N | 271 s | 6 | 0 | not known |
| e2e-extended | N manual | Browser regression in operations-surfaces | extended-e2e / operations-surfaces | N | 246 s | 6 | 1 | not known |
| e2e-extended | N manual | Browser regression in assistive-surfaces | extended-e2e / assistive-surfaces | N | 198 s | 6 | 1 | not known |
| e2e-extended | N manual | Browser regression in memoriaviva-m1 | extended-e2e / memoriaviva-m1 | N | 175 s | 5 | 1 | not known |
| e2e-extended | N manual | code-task e2e | code-task-e2e | N | 579 s | 6 | 2 | not known |
| e2e-extended | N manual | Invoke code-task-real-binary.yml | code-task-real-binary | N | called rows | 0 | 0 | not known |
| infra-failure-retry | N F manual | Classify infrastructure-signature failure | observe | N | 26 s | 5 | 1 | not known |
| macos-native-boundary | N call manual | Is there anything new to measure | nightly-need | N | 25 s | 1 | 0 | not known |
| macos-native-boundary | N call manual | macOS native boundary from the model's shell | native-boundary | M | 1054 s | 36 | 2 | not known |
| main-promotion | PR | Only dev may merge to main | only-dev-may-merge-to-main | A | not known | 0 | 0 | not known |
| mutation-security | N manual | Surviving mutant in gateway-1 | mutation / gateway-1 | N | 2445 s | 1 | 0 | not known |
| mutation-security | N manual | Surviving mutant in gateway-2 | mutation / gateway-2 | N | 2485 s | 1 | 0 | not known |
| mutation-security | N manual | Surviving mutant in stores-1 | mutation / stores-1 | N | 4038 s | 1 | 0 | not known |
| mutation-security | N manual | Surviving mutant in stores-2 | mutation / stores-2 | N | not known | 0 | 0 | not known |
| mutation-security | N manual | Surviving mutant in authority | mutation / authority | N | 690 s | 1 | 0 | not known |
| mutation-security | N manual | Surviving mutant in debug-launch-1 | mutation / debug-launch-1 | N | 2139 s | 1 | 0 | not known |
| mutation-security | N manual | Surviving mutant in debug-launch-2 | mutation / debug-launch-2 | N | 1481 s | 1 | 0 | not known |
| mutation-security | N manual | Surviving mutant in debug-launch-3 | mutation / debug-launch-3 | N | 2941 s | 1 | 1 | not known |
| mutation-security | N manual | Full mutation regression | mutation-quality-gate | N | 112 s | 3 | 3 | not known |
| nightly-perf-evidence | N manual | Detect performance evidence drift | detect-drift | N | 79 s | 4 | 1 | not known |
| nightly-test-control | N manual | Invoke ci.yml | full-control | N | called rows | 0 | 0 | not known |
| npm-folder-publish | R | Authorize and check the version | prepare | T | 20 s | 3 | 0 | not known |
| npm-folder-publish | R | Invoke npm-folder-qualify.yml | qualify | T | called rows | 0 | 0 | not known |
| npm-folder-publish | R | Reserve the prerelease tag at the release commit | reserve-tag | T | 24 s | 2 | 0 | not known |
| npm-folder-publish | R | Publish the tested packages as a prerelease | publish | T | 30 s | 3 | 1 | not known |
| npm-folder-qualify | N call manual | Resolve the version to qualify | resolve | B | 16 s | 11 | 0 | not known |
| npm-folder-qualify | N call manual | Qualify macos-arm64 on macos-26 | qualify / macos-arm64 | M | 190 s | 4 | 0 | not known |
| npm-folder-qualify | N call manual | Qualify macos-x64 on macos-15-intel | qualify / macos-x64 | M | 336 s | 11 | 0 | not known |
| npm-folder-qualify | N call manual | Qualify windows-x64 on windows-2025 | qualify / windows-x64 | B | 368 s | 11 | 0 | not known |
| npm-folder-qualify | N call manual | macOS delivery forms as a standard account | standard-account-forms | M | 508 s | 8 | 1 | not known |
| opencode-release-watch | N manual | Classify the release watch ref | classify | N | 2 s | 1 | 0 | not known |
| opencode-release-watch | N manual | Report a newer upstream OpenCode release | report | N | 58 s | 1 | 0 | not known |
| opencode-release-watch | N manual | File, update or close the upgrade issue | publish | N | 26 s | 1 | 0 | not known |
| opencode-runtime-qualification | R | qualify | qualify / macos-arm64 | T | not known | 0 | 0 | not known |
| opencode-runtime-qualification | R | qualify | qualify / macos-x64 | T | not known | 0 | 0 | not known |
| opencode-runtime-qualification | R | qualify | qualify / windows-x64 | T | not known | 0 | 0 | not known |
| opencode-runtime-qualification | R | attest | attest | T | not known | 0 | 0 | not known |
| osv-scanner | N manual | Scan dependency lockfiles | scan | N | 25 s | 5 | 1 | not known |
| osv-scanner | N manual | Compare pinned actions with published advisories | action-advisories | N | 38 s | 2 | 0 | not known |
| portable-assets | PR | Classify the exact candidate from the base | input-plan | A | not known | 0 | 0 | not known |
| portable-assets | PR D T manual | Select the portable build owner | rehearsal-readiness | T | 27 s | 6 | 0 | not known |
| portable-assets | PR D T manual | Decide who builds the release files | release-files | T | 46 s | 55 | 0 | not known |
| portable-assets | PR D T manual | Attest the release files | attest-release-files | T | 87 s | 10 | 1 | not known |
| portable-assets | PR D T manual | Stage and smoke portable asset | stage / windows-x64 | T | 945 s | 23 | 3 | not known |
| portable-assets | PR D T manual | Stage and smoke portable asset | stage / macos-arm64 | M | 538 s | 18 | 2 | not known |
| portable-assets | PR D T manual | Stage and smoke portable asset | stage / macos-x64 | M | 984 s | 22 | 2 | not known |
| portable-assets | PR D T manual | Secure-read adversarial harness | secure-read-harness / windows-x64 | W | 494 s | 4 | 0 | not known |
| portable-assets | PR D T manual | Validate the release inputs once | release-inputs | T | 45 s | 1 | 0 | not known |
| portable-assets | PR D T manual | Assemble portable release-trust bundle | assemble | T | 265 s | 3 | 0 | not known |
| portable-assets | PR D T manual | Stage the single root npm tarball | stage-npm-root | T | 172 s | 17 | 0 | not known |
| portable-assets | PR D T manual | Invoke coding-workbench-customer-shape.yml | qualify-npm-runtime | T | called rows | 0 | 0 | not known |
| process-control | N F manual | Measure the delivery process | measure | N | 49 s | 4 | 2 | not known |
| process-control | N F manual | Local proofs may count | permit | N | 2 s | 2 | 0 | not known |
| release-advance | F | Start the requested release once it is built and green | advance | T | 21 s | 3 | 0 | not known |
| release-alignment | N manual | Verify the published release is coherent | alignment | T | 62 s | 7 | 3 | not known |
| release-candidate | D manual | Decide the release candidate | plan | T | 22 s | 3 | 0 | not known |
| release-candidate | D manual | Point the release tag at the candidate | tag | T | not known | 0 | 0 | not known |
| release | R | Request the release of this dev commit | request | T | not known | 0 | 0 | not known |
| release | R | Authorize the publish of this tag | authorize | T | 24 s | 4 | 0 | not known |
| release | R | Qualify staged Coding Workbench on customer shape | qualify-customer-shape | T | 439 s | 2 | 0 | not known |
| release | R | Invoke macos-native-boundary.yml | native-boundary | T | called rows | 0 | 0 | not known |
| release | R | Publish to npm | publish | T | 1237 s | 3 | 0 | not known |
| secret-scanning-queue | N manual | Verify every open alert is dispositioned | triage-queue | N | 16 s | 3 | 3 | not known |
| sonar-dev-analysis | N manual | Find the coverage to analyze | coverage | N | 5 s | 4 | 0 | not known |
| sonar-dev-analysis | N manual | Whole-project SonarCloud analysis of dev | analyze | N | 2137 s | 5 | 3 | not known |
| test-stability | N manual | Unit-suite stability | unit / 1 | N | 2378 s | 3 | 1 | not known |
| test-stability | N manual | Unit-suite stability | unit / 2 | N | 2227 s | 3 | 1 | not known |
| test-stability | N manual | Unit-suite stability | unit / 3 | N | 3700 s | 3 | 1 | not known |
| test-stability | N manual | Unit-suite stability | unit / 4 | N | 3323 s | 3 | 1 | not known |
| test-stability | N manual | Unit-suite stability | unit / 5 | N | 2781 s | 3 | 2 | not known |
| test-stability | N manual | Unit-suite stability | unit / 6 | N | 3053 s | 3 | 1 | not known |
| test-stability | N manual | Unit-suite stability | unit / 7 | N | 4227 s | 3 | 1 | not known |
| test-stability | N manual | Unit-suite stability | unit / 8 | N | 2101 s | 3 | 1 | not known |
| test-stability | N manual | Smoke-journey stability | smoke | N | 1801 s | 3 | 1 | not known |
| windows-gateway-confinement | B manual | filter-lifecycle | filter-lifecycle | W | 162 s | 11 | 4 | not known |
| windows-gateway-confinement | B manual | relay-confinement | relay-confinement | W | 79 s | 5 | 2 | not known |
| windows-governed-checks | PR | Classify the exact candidate from the base | input-plan | A | not known | 0 | 0 | not known |
| windows-governed-checks | PR N manual | Is there anything new to measure | nightly-need | N | 22 s | 1 | 0 | not known |
| windows-governed-checks | PR N manual | Governed checks on Windows without Docker | governed-checks | W | 145 s | 32 | 1 | not known |
| windows-native-toolchain | PR | Classify the exact candidate from the base | input-plan | A | not known | 0 | 0 | not known |
| windows-native-toolchain | PR N | Verify Windows native helper bytes | verify | W | 183 s | 34 | 1 | not known |
| windows-step-node | B manual | build | build | W | 2775 s | 3 | 0 | not known |
| windows-step-node | B manual | verify | verify | W | 120 s | 3 | 1 | not known |
| workbench-journeys | PR | Classify the exact candidate from the base | input-plan | A | not known | 0 | 0 | not known |
| workbench-journeys | PR manual | Workbench journeys | publish | U | 620 s | 50 | 3 | not known |
| workbench-journeys | PR manual | Workbench journeys | review | U | 717 s | 50 | 0 | not known |
| workbench-journeys | PR manual | Workbench journeys | code-task | U | 842 s | 50 | 2 | not known |
| workflow-hygiene | PR D manual queue | workflow hygiene | workflow-hygiene | H | 35 s | 70 | 6 | not known |

## Implementation boundaries

The declared job is the unit of ownership. Resolve the matrix from the trusted base and admit only base-controlled verdicts. A missing job declaration is a test failure. A new job still executes. Refuse missing, cancelled, failed, fork and skipped evidence. Check the latest attempt, repository, event, exact base, candidate, workflow and target. A skipped consumer points back to its producer. It cannot itself prove the result. A required named context still checks the current plan. Admission fails if the plan expects a measurement and it is absent. Whole-repository tests that inspect the tree still need the inputs they read.

Use [#5029](https://github.com/oscharko-dev/Keiko/pull/5029/files) at `9843cc782403afd8f73cb9eadee3dbb8ab11ef9c` on [the proven dev base](https://github.com/oscharko-dev/Keiko/actions/runs/52250761696). The title and branch are irrelevant. A path-only exception would accept arbitrary code in version modules. Regenerating from a trusted checkout costs more and compares the resulting bytes. Reading a CI run by branch alone costs less and can select a different tree. Bind a successful push and measured jobs to the exact base. The release-specific checks in the build still judge the candidate. Keep one artifact owner per target and digest, reporter jobs for required names, one coverage join and one nightly Sonar analysis. Corrections and the hosted Mac transition belong to the correction-heads branch. The current dev proof, hotfix admission and release ownership rules remain the starting contracts of ADR-0178, ADR-0139 and ADR-0177.

## Applying the decisions

The source of the decision table is `scripts/lib/ci-test-concept.mjs`. Its group keys join the workflow job and, where needed, the runner or matrix leg. The job and ledger tests reject a missing declaration, a stale arm and a table that has drifted. The workflow retains its own triggers and runner names. The activity at a decision is the first changed path that ruled it out or the positive result that admitted it. A new combination, selector change, fork, unknown event, special file, mode change, failed lookup or incomplete plan takes the full applicable run. Set `KEIKO_CI_FULL_TESTS=true` to opt out of PR routing, hotfix reductions and PR evidence borrowing. It restores the product matrix. It has no power to turn a hosted Mac into a required PR runner.

### Integration points

The only move to the two final Codex 39 proposals used signed `0522cab27`, whose direct parent is `500c094f1`. Its nightly and correction receipts remain with their producer. The four additional topics belong to Codex 39. The change-scope job, proof resolver, script shards and required verdict consume the common plan. A serviced PR reads its own immutable candidate, and the proof starts at its trusted base. An integration push checks the actual dev tree. The first runner cannot grant authority to a later tag.

### What changes the result

- A prose-only diff runs the documentation and generated-file checks. The change scope, secret scan, workflow review, dependency controls, aggregate, and release protections keep their own event conditions.
- A changed unit test runs as a literal file through its registered suite. A check script runs the script contracts. Workflow changes keep the wiring checks. The scoped job verifies the candidate independently. A selection input triggers the whole applicable plan. Directly changed source and its tests keep the ordinary graph and every unproven consumer.
- A first-party version cut needs the exact base SHA and a completed green dev run. Measure the direct gates of the newest attempt. A missing measurement must exist as a successful producer leg on the identical tree of the merged PR, including Windows and every shard. #5028's last attempt was cancelled. No cancelled measurement is used. Dev ran the missing platform work itself. The deferred hosted Mac reports never count as a measurement.
- Starting with the trusted base, the selector writes the next product version into the manifests, workspace pins and version exports. It selects the complete reviewed runtime entries at their recorded integrities. It compares all other lock bytes and rebuilds the history files from reachable release tags with the pinned Node distribution. The generator processes no candidate scripts. A version bump plus a source fix, policy edit or stale generated file is an ordinary product change.
- The release plan verifies the release text, build and Windows install. It also starts the published previous version and measures the migration to the actual checkout. The release guard still checks the customer-shape receipt for the tree to publish. A changed runtime needs staged customer-shape qualification before publication. Either the referenced measurement applies or qualification runs. A status that reports a measurement is unavailable cannot supply that result.
- A corrected head uses the base-controlled receipts of the same PR. Work on one workspace follows the consumer graph. Work on a framework, coding runtime, lock or helper with unknown readers takes the whole applicable matrix. Keep merge receipts, release digests and nightly freshness distinct. The Sunday or nightly control is independent of the PR narrowing. Every newly assigned or absent result is measured.
- During the rollout, introduce the plan consumer first. A checkout without the trusted decision script takes the ordinary plan. Hosted reruns have not been used to calibrate the selection. The published figures are a historical replay.
