# ADR-0161 — A run that never executed a step may be re-run, within a bound; a run that did, never

- Status: Accepted — Issue #2707, delivered on the `dev` integration branch.
- Extends: [ADR-0139](ADR-0139-agent-first-deterministic-quality-gates.md) D6 from bounded retry
  around an external-service CALL to bounded re-run around a job that never started. D6's mechanics
  are untouched: the SonarCloud scanner step keeps its own three attempts and 30/60-second backoff,
  and nothing here changes what any gate asserts.
- Constrained by: [ADR-0156](ADR-0156-measurement-and-verdict-separation.md) — "retry the
  measurement until it passes" stays rejected, and D5's "membership is established by construction,
  never by matching message text" governs how the classification is built.
- Compatible with: [ADR-0135](ADR-0135-deterministic-dev-delivery-and-keiko-for-quality.md) D3 — the
  observer is not a required check, produces no required context, and no required check depends on
  it to repair or publish itself.

## Context

On 2026-07-25 a GitHub Actions incident failed required jobs with **zero executed steps** and the
annotation `GitHub Actions has encountered an internal error when running your job.` Restoring green
took three manual re-runs. Earlier the same week, SonarCloud 500s blocked three Dependabot pull
requests.

ADR-0139 D6 already answers the second class and only the second class. Its retry loop lives inside
the step that makes the external call, so it cannot reach a job that died before any step executed —
there is no step in which to run it. The two failure classes look identical from the outside (a red
required check) and are structurally opposite from the inside:

| Failure class            | Steps executed | Verdict produced about the tree | Existing coverage       |
| ------------------------ | -------------- | ------------------------------- | ----------------------- |
| Transient external call  | ≥ 1            | Yes — the step ran and failed   | ADR-0139 D6, in-step    |
| Runner death before start| 0              | None — nothing about the tree ran | Nothing                |

That second row is the whole justification. A job that executed zero steps asserted nothing about
the change; re-running it therefore cannot overwrite a verdict, because there is no verdict to
overwrite. Everything below exists to make sure only that row is ever acted on.

The counterweight is ADR-0139's Consequences clause — "a red required check implies a real defect in
the change (or a gate defect to be fixed at the gate), never runner weather". An automation that
re-ran anything else would falsify it. Measured over the 2026-07-20 → 2026-07-25 window and recorded
in [`docs/qa/infra-failure-retry.md`](../qa/infra-failure-retry.md), no run in it would have been
re-run: the 60 failed runs of the incident day were classified end to end and every one produced
`no action`, including all 45 genuinely red `ci` runs, and none of the 200 failed runs before them
contained a job with zero executed steps at all.

## Decision

**Portable scheduling amendment after run 52353587468.** The push lane on dev now runs only
Windows staging and smokes. The historical dev rehearsal retry rules below apply to this push
lane alone. The nightly portable qualification has its own read-only observer group per run and
cannot enter the retry lane. It checks both scheduled Mac jobs, including cancelled attempts, and
reports missing execution as **not measured**. The stable-tag retry policy stays in force.


**D1 — The load-bearing evidence is structural; the message signature only narrows it.** A failed
job classifies `infra` when its step list contains zero steps that reached a terminal state **and**
one of its failure-level annotations matches a pinned signature. The step count is a fact from the
REST payload, not a reading of any text, which is what ADR-0156 D5 requires of a membership test.
The pinned signature is an allowlist in the ADR-0139 D6 idiom — the same shape as that step's
`grep -qE` over transient scanner wordings — and it can only ever remove jobs from the structural
set, never add one. An unrecognised, reworded or absent annotation classifies `genuine`, so signature
drift degrades to the manual re-runs of today and never to over-retrying.

**D2 — A run is re-run-eligible only when EVERY failed job classifies `infra`.**
`POST /actions/runs/{run_id}/rerun-failed-jobs` is run-granular: it re-executes all failed jobs of
the run, not a chosen one. One failed job that executed a step therefore makes the whole run
`genuine`, and that is not a limitation being tolerated but the guarantee itself — a real defect can
never be re-executed behind an infrastructure excuse (ADR-0156: "a real defect may never hide behind
a slow measurement"). A run with no failed job at all is `genuine` too: the empty set is not
vacuously infrastructure weather.

**Amendment (#5028, 2026-12-28).** ADR-0178 D12 moved the native boundary and
npm folder workflows to nightly, manual and publication calls. They no longer
participate in the pull-request runner reservation. The observer retains the
reservation for workflows with a pull-request trigger and a Mac runner in
their job inventory, including portable release builds. The existing nightly
retry policy and the response to an unreadable list still apply.

**Amendment (#4931, 2026-12-22): an aggregate is not a measurement.** The required `ci` job of
`ci.yml` runs under `always()`, executes one step and fails because a job it needs failed. Counted as
a failed job that executed a step, it made a CI run `genuine` as soon as another job failed:
run `50833744448` and the second attempt of run `50886421679` (2026-12-21) failed in nothing but a
macOS job without a runner and this aggregate. `AGGREGATE_JOB_NAMES` names it by workflow path and
exact job name. Once it executed a step, its failure is left out of the decision and never makes a run eligible: at least one other job must have failed,
and all of those must classify `infra`. The re-run executes the aggregate again over the new results.

**D3 — At most two automatic re-runs per run, ever.** Eligibility requires `run_attempt < 3` and a
run that is still completed, so an observer that fires late, after a person re-ran the run, does
nothing, and the third attempt's own completion classifies `already-attempted`. The bound was one
re-run until #4931: GitHub left the same macOS job without a runner on two attempts in a row (run
`50886421679`, 2026-12-21; its first attempt also had real failures, and a person started the second).
A person's re-run counts as an attempt, so one automatic re-run could already be used up. Each re-run still needs D1 and D2 on the attempt that just ended, so a job
that executed a step is never repeated by the higher bound. A persistent outage therefore
still ends red and human-visible, which is exactly ADR-0139 D6's persistent-outage semantics one
layer out.

**D4 — Eligibility is keyed on workflow file path; observation is keyed on display name.** Two lists
do two different jobs. `RERUN_ELIGIBLE_WORKFLOW_PATHS` in the classifier decides what may be
re-run and is keyed on the workflow FILE PATH, so a rename cannot inherit eligibility and a new
workflow starts excluded. The `workflows:` key of the `workflow_run` trigger decides what is
observed at all; GitHub keys it on display name and its schema requires it, so the excluded lanes are
named there deliberately — that is what makes their `excluded-lane / no action` verdict a record
rather than a silence. Both directions of drift fail toward no re-run, and the two lists are pinned
against each other by test.

The initial eligible set is `.github/workflows/ci.yml` and `.github/workflows/workflow-hygiene.yml`.
Issue #2707 named ci.yml and "the PR lane of `osv-scanner.yml`"; ADR-0159 phase 3 had already moved
that PR lane into `workflow-hygiene.yml`, which is therefore the successor listed here. What remains
in `osv-scanner.yml` is a nightly schedule re-reading a live vulnerability database — not
deterministic for a given tree, so not eligible. Wall-clock lanes are excluded for the reason
ADR-0156 already gives: a measurement is not retried until it passes.

**Amendment (#4804, 2026-12-17).** Two additions, both under D1-D3 unchanged. First, the pinned
signatures gain `runner-not-acquired`, GitHub's wording when it cancels a queued job because no hosted
runner was ever assigned (observed on macOS arm64 during the 1.5.17 release); such a job also executes
zero steps, so it falls inside the structural set D1 requires. Second, `classifyRunJobs` exposes the
same job classification and the then common bound of one re-run to a caller that owns its own action scope.
`release-advance.yml` uses it to re-run a failed first `release.yml` publish attempt once
(ADR-0177 D9). `release.yml` stays outside `RERUN_ELIGIBLE_WORKFLOW_PATHS`: this observer never acts
on it, and the release decision keeps its own owner-request and exactly-once rules.

**Amendment (#4931, 2026-12-22): the macOS lanes and the stable tag build.** The eligible set gains
`coding-workbench-customer-shape.yml`, `macos-native-boundary.yml` and `portable-assets.yml`. Their
pull-request, nightly and tag runs judge one committed tree. At the time the first two had their own pull-request lanes whose macOS
arm64 jobs GitHub left without a runner; run `50950697644` waited 28 minutes for a person. For
`portable-assets.yml` only the two push builds qualify: a stable tag (`vX.Y.Z`) and the rehearsal of
`dev` (see the next amendment). A dispatched run of every lane classifies `excluded-lane`: it may carry other inputs, for
example a published package from the live npm registry, and the person who started it is watching it. The stable tag build re-runs its failed jobs (amended 2026-12-24, below; until then
it was re-run whole). The tag build of 1.5.19 (run `50351243111`, 2026-12-18) lost
its arm64 staging job to a missing runner; a person re-ran only the failed job, the
assembly of that second attempt failed, and the whole build had to run again. Six pull-request runs of the
native-boundary lane lost their only job the same way between 2026-12-17 and 2026-12-18 (for example
run `50323781993`). A release publish keeps the bound of one
re-run in `classifyRunJobs`.

`nightly-test-control.yml` joined the same day. It calls `ci.yml` for one commit of `dev`, so a second
execution asserts what the first one would have. Run `51022576677` got no runner for two macOS jobs;
without a finished night the process control stops the reuse of proofs until a person starts it again.

A pull-request run is re-run only while an open pull request has the head it measured **and** no later
run of the same workflow exists for that branch; otherwise it classifies `superseded`. A re-run keeps
the event payload of its run: it would enter the pull request's concurrency group, cancel the newer
run and answer for an old head, base, title or body. A reopen, or an edit in `workflow-hygiene.yml`, starts such
a newer run on the same head. The same rule leaves a tag build alone after its tag was moved. The question is asked
last, right before the re-run, and with it whether the run is still the attempt the observer judged:
somebody may have re-run or cancelled it meanwhile. A push in the moment between the answer and the re-run can still be
overtaken; GitHub offers no conditional re-run, and the next push or a manual re-run repairs it. A run of
another lane from before a change of the base branch is re-run too, because that change starts no newer
run there; its green
result cannot merge, since `workflow hygiene` stays red until CI measured the new base (ADR-0178 D6).

A run that somebody cancelled is never brought back, for example one stopped to free its runners. GitHub
concludes it `cancelled`, even when one of its jobs had already waited in vain (run `50874962940`); a
run that only lacked a runner concludes `failure`. The workflow starts the observer for `failure`
alone, and the classifier refuses `cancelled` itself. A job somebody cancelled carries no pinned
signature, so it also keeps a failed run `genuine`.

Only the `ci` aggregate is left out of the judgement. `Coverage and SonarCloud` and `ui` can also fail
because a job they need got no runner, but they measure the tree themselves, so such a run stays
`genuine` and waits for a person. In the runs measured for this amendment every job without a runner was
a macOS job, and neither of the two needs one. GitHub accepts a re-run only after the whole run has
completed, so a job without a runner still waits for the slowest job beside it.

**Amendment (#4931, 2026-12-22, second): the dev rehearsal.** The rehearsal of `5b845fb5` (run
`51041016639`) stayed red because GitHub ended both of its macOS arm64 jobs after 15 minutes in the
queue; nothing had run. A rehearsal is now re-run too, under D1-D3, with the same bound of three
attempts, and whole. It gives way to pull requests: while any pull-request run of a
workflow with macOS jobs is queued or running, it classifies `deferred` and consumes no attempt. An
unreadable list of active runs defers as well. Because no completion event arrives later for a
deferred run, a sweep on a schedule takes up the newest rehearsal of `dev` again and judges it by the
same rules; once `dev` moved past its commit, it is left alone. A re-run asks the release planner
again, so `portable-assets.yml` itself fails a re-run that no longer owns the build: otherwise every
build job would be skipped and the run would turn green without a measurement. The price is that `dev` can stay red as
long as pull requests keep the runners busy, and that a PR whose macOS job is created just after the
check can wait behind the rehearsal for about a quarter of an hour. A tag build does not wait: a
release goes first. The red of an unmeasured rehearsal cannot be turned neutral: GitHub concludes the
job itself, and `continue-on-error` would also hide a real failure.

**Amendment (#4931, 2026-12-22, third): a release outlasts a shortage.** The three attempts of a
tag build follow each other at once and cover about an hour; the shortage above lasted longer. The
sweep therefore also takes up the newest stable tag build, one attempt at a time, up to eight attempts
in all; then it stays red and a person decides. The conditions are unchanged: only jobs that never got
a runner, never a cancelled run, never after the tag moved or was deleted. A tag build does not wait for pull requests, and a
rehearsal waits for it.

**Amendment (#4931, 2026-12-24): a tag build keeps what succeeded.** GitHub left the macOS jobs of a
tag build without a runner five times in a row, and every re-run of the whole build waited for all of
them again. A stable tag build now re-runs only its failed jobs, automatically and by hand, if its
tagged commit holds the release code for that; the observer asks GitHub for that one file and re-runs
the whole build otherwise, so a tag cut earlier is never handed a mix its assembly refuses. The
assembly and the publisher accept a target staged in an earlier attempt of the same run; an attempt
newer than the running one is refused, as is a target of another run, commit or tag, and every archive
stays bound by its digest (`scripts/lib/portable-stage-attempt.mjs`). The macOS stages run the
secure-read harness themselves, one macOS job less. A dev rehearsal is still re-run whole, because it
decides again whether it owns a build.

**Amendment — Mac capacity on release pull requests.** Portable assets may retry a release
pull request in the same repository when its only failed measurements are Mac staging jobs
with zero executed steps and a pinned infrastructure annotation. The Linux package report
joins those results. Confirm the open PR, its current head, dev base and newest run again.
Use the normal three-attempt bound, always re-running the entire workflow so the files and
attestations belong to one attempt (ADR-0178 D10). No scheduled PR sweep.

**D5 — Every decision is a redacted record, and dry-run is the default.** The observer writes counts,
the run id, the workflow file path, the matched signature ids and a fixed reason phrase to its job
summary — never annotation text, log bodies, branch, commit, actor or title (AGENTS.md §7). The
classifier acts only under `--mode enforce`; the default is `--mode dry-run`, which classifies and
logs without calling any API, so a dropped mode argument produces observation rather than action.

**D6 — The observer holds one write permission and never runs the observed code.** `actions: write`
is what `rerun-failed-jobs` requires and is the only write grant; `checks: read` is what the
annotations the classifier reads require, since they live on the Checks API and `actions: *` does not
reach them; `contents: read` is the checkout. Omitting the Checks grant would not fail loudly — every
job would classify `genuine` for want of a signature it could not see, and the lane would quietly do
nothing. That is the fail-closed direction, and it is still a defect. `pull-requests: read` (#4931)
answers whether an open pull request still has the measured head; without it the lookup fails and the
observer ends red instead of re-running.
`workflow_run` executes the default branch's definition, and the checkout pins `ref` to
`github.event.repository.default_branch` explicitly rather than relying on that default — checking
out `workflow_run.head_sha` would run a pull request's own code under the elevated token, which is
the risk this trigger carries. The run id and mode reach the process through `env:` indirection and
are re-validated against a positive-integer and a two-literal pattern before either can reach an API
path. This is a documented, line-anchored `dangerous-triggers` risk acceptance in `.github/zizmor.yml`,
and `scripts/check-zizmor-anchors.mjs` now position-checks that rule's anchors like it already does
for `cache-poisoning`.

## Consequences

The re-run does not change any verdict semantics: it re-executes the identical gates against the
identical tree, and the second attempt is scored exactly like the first. Nothing becomes required,
nothing existing becomes advisory, and no threshold moves.

**The measured consequence to weigh: over the whole observation window the eligible set never
matched.** All four occurrences of the zero-step signature in the observable history landed in lanes
that D4 excludes — three in `keiko-for-quality-action.yml` and one in the dynamic CodeQL run — so the
three manual re-runs of 2026-07-25 would not have been avoided by this decision as scoped. That is
the accurate description of what ships: the mechanism and its proof are complete, the eligible set is
the initial one Issue #2707 names, and widening it to a required external aggregate is a separate
decision with its own risk profile. `docs/qa/infra-failure-retry.md` carries the evidence a future
widening should be argued from.

Failure attribution stays where it was. A red required check still means the same thing, because the
only runs this touches produced no assertion about the tree. What changes is that such a run now
carries a machine-written record of why it was or was not acted on, for every observed lane —
including the ones that are never eligible.

**Since #4931 the eligible set matches.** The paragraph above describes the first months. The sample
of 2026-12-21 and 2026-12-22 holds CI and customer-shape runs that failed only for want of a macOS runner, and [`docs/qa/infra-failure-retry.md`](../qa/infra-failure-retry.md) records them.

The costs are real and bounded: one short job per observed failed run (eight observed workflows, five
minutes of timeout, no cache, no artifacts), one new elevated permission that exists nowhere else in
the repository, and one more line-anchored zizmor exemption to keep pointing at the right line.

Rollback is deleting `.github/workflows/infra-failure-retry.yml`. That fully restores manual re-runs;
`scripts/check-infra-failure-signature.mjs` is inert without a caller, and no required check, release
list or branch-protection entry references either file.

## Alternatives rejected

**Retry on a timer until the check passes.** ADR-0156 already rejects this for measurements, and it
is worse here: it converts a real regression into an intermittent one and destroys the property that
makes a red check actionable.

**Re-run the single failed job instead of the run.** GitHub's re-run endpoints are run-granular or
job-granular-with-dependents; re-running one job of a run whose other failure is genuine would still
re-execute the genuine one through its dependents. The run-level all-or-nothing rule in D2 is the
only formulation that cannot re-execute a real defect.

**Extend the observer to jobs cancelled during checkout.** Checkouts consumed the full job budget
for `Secret scan` (161036754867) and `Coverage shard (scripts 3/3)` (161048753655) before any
measurement started. Both checkout steps ended `cancelled`, a status also used by deliberate
cancellation. The coverage run itself ended `cancelled`. Letting the observer re-run these jobs
would require widening the cancellation or executed-step rules. Instead the two jobs bound each
checkout attempt to two minutes and permit one second attempt within the same job after a failed
first checkout. Both attempts use the original checkout inputs. The job still fails if the second
checkout fails. Every measurement stays downstream of checkout and runs at most once per attempt.

**Classify from the job log instead of the annotation.** Log text is unbounded, attacker-influenceable
in a pull request, and would put raw bodies inside the decision evidence. The annotation set is
GitHub-authored, bounded, and already redaction-safe as an id.

**Take the trigger's `workflows:` list as the authority.** It keys on display name, which a rename
changes silently, and it is the wrong direction of failure: a renamed lane would keep matching an
allowlist entry it no longer corresponds to. The path-keyed classifier list is the authority, and the
trigger list exists so exclusions are recorded rather than invisible.

**A third-party re-run action or a marketplace bot.** Issue #2707's OSS-only constraint, plus the
supply-chain cost of granting `actions: write` to a dependency. GitHub-native REST through
`GITHUB_TOKEN` needs no new trust.

**Make the observer a required check, or let a required check depend on it.** ADR-0135 D3 forbids a
required check that depends on another to repair itself, and D4 requires current-head emission and
bounded settlement before anything becomes required. The observer is neither and must stay neither.
