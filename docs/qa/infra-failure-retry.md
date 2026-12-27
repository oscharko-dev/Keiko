# Infrastructure-signature re-run observer

The operating record for `.github/workflows/infra-failure-retry.yml` and
`scripts/check-infra-failure-signature.mjs`. The decision behind them is
[ADR-0161](../adr/ADR-0161-bounded-re-run-for-infrastructure-signature-failures.md).

## What this lane is, and what it is not

It is a bounded automatic re-run for one failure class: a completed run whose **every** failed job
executed zero steps under a pinned runner-failure annotation. Such a job asserted nothing about the
tree, so re-running it cannot overwrite a verdict. The `ci` aggregate, which fails because a job it
needs failed, is left out of that judgement once it executed a step, and never qualifies a run by
itself. An aggregate that got no runner either is judged like every other job.

It is not a flaky-test retrier, not a quality gate, and not a required check. It never re-runs a run
in which any other failed job executed a step, never re-runs a wall-clock or live-database lane, and
never re-runs the same run more than twice. When it declines, it says so in the run's job summary — the exclusions
are records, not silences.

The decision record covers every classification the observer completes. If the re-run API call itself
fails — a revoked permission, a GitHub outage — the observer reports the error on stderr and ends red
rather than writing a record it cannot stand behind; the observed run stays exactly as red as it was.

## Classifying a run by hand

Both forms are read-only unless `--mode enforce` is passed explicitly; `dry-run` is the default.

```bash
GITHUB_REPOSITORY=oscharko-dev/Keiko node scripts/check-infra-failure-signature.mjs --run-id 30157827347
```

An offline bundle — the shape the committed fixtures use — classifies without any network access. It
must say with `"isCurrent": true` that the run was still the last word; without that field a run that
qualifies is reported as `superseded`:

```bash
node scripts/check-infra-failure-signature.mjs --input scripts/__tests__/fixtures/infra-failure-signature/infra-run-allowlisted.json
```

The same classification is available in GitHub through the workflow's `workflow_dispatch` input,
which defaults to `dry-run`; pick `enforce` only when the intent is to actually re-run.

A scheduled sweep, twice an hour, judges the newest stable tag build (`--sweep release`) and the newest
rehearsal of `dev` (`--sweep rehearsal`). It carries a tag build on beyond its third attempt, up to
eight, and brings back a rehearsal that lacked a macOS runner while pull requests were using them.

## Classification vocabulary

| Classification      | Action    | Meaning                                                                                                                |
| ------------------- | --------- | ---------------------------------------------------------------------------------------------------------------------- |
| `infra`             | re-run    | Every failed job but the `ci` aggregate executed zero steps under a pinned signature, on an eligible lane              |
| `genuine`           | no action | Another failed job executed a step, somebody cancelled the run or a job, or any malformed/unknown shape                |
| `excluded-lane`     | no action | The workflow file path is not on `RERUN_ELIGIBLE_WORKFLOW_PATHS`, a dispatched run, or a portable build of another ref |
| `already-attempted` | no action | The run is on its third attempt, or an attempt of it is still running                                                  |
| `superseded`        | no action | A closed or updated pull request, a newer run for the branch or tag, or a newer attempt                                |
| `deferred`          | no action | A dev rehearsal that qualifies while a pull request wants the macOS runners; the next sweep asks again                 |
| `self-event`        | no action | The observer's own run                                                                                                 |

## Observation window, 2026-07-20 → 2026-07-25

Two populations, examined two different ways. Keep them apart when reading the numbers.

**Fully classified (60 runs).** Every failed run of 2026-07-25 was put through the classifier in
`dry-run` mode against the live API. The table below accounts for all 60, and every one of them
produced `no action`.

**Signature-swept (200 runs).** The 200 failed runs preceding those, back to 2026-07-20, were not
classified end to end; they were queried for the structural precondition alone — a failed job with
zero executed steps. **None of the 200 contained one**, so none of them could have reached `infra` by
any lane or signature, whatever the rest of their payload said. They are counted here as "could not
have been re-run", not as classified rows.

Together: **260 failed runs, no re-run in either population.**

Classification of the 60 fully classified runs:

| Classification      | Runs | Lanes                                                                                                                                                                                                     |
| ------------------- | ---: | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `genuine`           |   45 | `ci.yml`                                                                                                                                                                                                  |
| `excluded-lane`     |   12 | `keiko-for-quality-action.yml` (3), `nightly-perf-evidence.yml` (3), dynamic CodeQL, `dependency-review.yml`, `e2e-extended.yml`, `code-task-real-binary.yml`, `mutation-security.yml`, `osv-scanner.yml` |
| `already-attempted` |    3 | `ci.yml`                                                                                                                                                                                                  |
| `infra`             |    0 | —                                                                                                                                                                                                         |

Those 60 include every lane, which was deliberately wider than what the observer saw in production:
only `CI`, `Workflow hygiene`, `Nightly performance evidence`, `Mutation security` and
`OSV dependency scan` were named in the trigger's `workflows:` list then (three more joined on
2026-12-22, below). Runs of the other lanes above
reach the same `excluded-lane` verdict, but no observer job runs to record it. That is the
two-list separation in ADR-0161 D4, measured.

Named evidence rows:

| Run           | Lane                           | Verdict                         | Why it matters                                                            |
| ------------- | ------------------------------ | ------------------------------- | ------------------------------------------------------------------------- |
| `30157827347` | `keiko-for-quality-action.yml` | `excluded-lane / no action`     | The incident job: 0 steps + `runner-internal-error`, but an excluded lane |
| `30157824170` | `keiko-for-quality-action.yml` | `excluded-lane / no action`     | Same shape, no annotation at all — would be `genuine` on an eligible lane |
| `30157827822` | `keiko-for-quality-action.yml` | `excluded-lane / no action`     | 0 steps, but a concurrency-cancel annotation — not a pinned signature     |
| `30157820170` | dynamic CodeQL                 | `excluded-lane / no action`     | A path that is not a repository workflow file at all                      |
| `30173151751` | `ci.yml`                       | `genuine / no action`           | A genuinely red eligible run: never retried                               |
| `30165609814` | `ci.yml`                       | `already-attempted / no action` | The one-attempt bound, demonstrated on real data                          |
| `30146422249` | `nightly-perf-evidence.yml`    | `excluded-lane / no action`     | The wall-clock exclusion ADR-0156 requires                                |
| `30145729968` | `mutation-security.yml`        | `excluded-lane / no action`     | The second named wall-clock exclusion                                     |

### The finding this window produced

All four occurrences of the zero-step signature in the observable history landed in lanes the initial
eligible set excludes. **As scoped, this observer would not have avoided the three manual re-runs of
2026-07-25** — those were `keiko-for-quality-action.yml` runs, and that lane was a required external
aggregate whose eligibility is a separate decision (ADR-0161 D4, Consequences). The mechanism, its
bounds and its proof are complete; the eligible set was then the initial one Issue #2707 names. Widen it
only with evidence, and record the widening here.

## Post-activation observation, 2026-07-25 → 2026-08-25 (#2750)

The original aggregate was withdrawn: a single GitHub workflow-runs listing is capped at 1,000
records, so the stated classification breakdown could not establish that it covered the full
window. The corrected, reproducible source envelope is generated per UTC day, which prevents that
cap from silently truncating a high-volume day:

```bash
GH_TOKEN=... npm run report:infra-failure-observation -- --from 2026-07-25 --to 2026-08-25
```

The 2026-08-28 rerun returns **4,963** `workflow_run`-triggered observer records: **4,273** skipped
because the source run was not a failure, and **690** where the observer job completed. Two manual
`workflow_dispatch` executions are deliberately excluded: they are not production observations.
The reporter outputs only dates and outcome counts; it does not read job logs or expose their
contents.

The Actions REST API does not surface a job summary's classifier verdict as structured data. This
report therefore does **not** infer a `genuine`/`excluded-lane`/`already-attempted`/`infra`
breakdown from observer completion counts. A future claim about those verdicts must commit a
body-free, per-run decision export produced by the workflow itself. Until then, this window records
the complete observer envelope only and does not authorize widening the eligible allowlist.

## Missing macOS runners, 2026-12-21 → 2026-12-22 (#4931)

The jobs of 60 run attempts (55 runs) of `ci.yml`, `coding-workbench-customer-shape.yml`,
`macos-native-boundary.yml`, `portable-assets.yml` and `release.yml`, created between 2026-12-21 13:22
and 2026-12-22 03:22 UTC. A job counts as "without a runner" when it executed no step and carries the
`runner-not-acquired` annotation; the second number also holds every job that got a runner. Jobs that a
person or a newer run cancelled before they started are left out.

| Job                                           | Runner label   | Without a runner |
| --------------------------------------------- | -------------- | ---------------: |
| Cross-platform smoke                          | `macos-latest` |          5 of 16 |
| Coding Workbench customer shape               | `macos-15`     |          2 of 17 |
| Portable secure-read smoke, arm64             | `macos-15`     |          1 of 17 |
| Secure-read harness, arm64 (a dispatched run) | `macos-15`     |           1 of 3 |
| macOS native boundary                         | `macos-15`     |          0 of 11 |

No affected run was re-run automatically. Examples, not a complete list:

| Run           | Lane                                  | What happened                                                                                           |
| ------------- | ------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `50833744448` | `ci.yml`                              | One macOS job without a runner and the `ci` aggregate; a person re-ran it                               |
| `50886421679` | `ci.yml`                              | The macOS job got no runner twice. Attempt 1 also had real failures; only attempt 2 qualifies           |
| `50950697644` | `coding-workbench-customer-shape.yml` | The lane was not observed; the run waited 28 minutes for a person (02:32 to 03:00 UTC)                  |
| `50351243111` | `portable-assets.yml`, tag `v1.5.19`  | 2026-12-18, outside the sample: arm64 staging got no runner; the whole build ran again 24 minutes later |
| `51022576677` | `nightly-test-control.yml`            | Two macOS jobs got no runner; the lane was not eligible, so the night stayed without a verdict          |

This evidence carries the amendments of ADR-0161 of 2026-12-22: the aggregate is no measurement, the
bound is two re-runs, and the customer-shape, stable tag and nightly control runs are eligible. The native-boundary
lane had no such run in this sample, but six on 2026-12-17 and 2026-12-18 (ADR-0161). The
committed fixture `ci-runner-not-acquired.json` is the first of these runs.

GitHub refuses to re-run a job while its run is still in progress. A job without a runner therefore
waits until the slowest job of its run has ended, and shortening that job shortens the wait.

## When the signature drifts

GitHub may reword a runner failure. The failure mode is safe by construction — an unrecognised
message classifies `genuine`, so the lane degrades to manual re-runs — but it is silent. To detect
it, classify the run by hand as above: a run that a human judged to be runner weather and that the
classifier calls `genuine` is either drift or a correct refusal, and the job summary's counts say
which. Add a new entry to `INFRA_ANNOTATION_SIGNATURES` only with a captured payload committed as a
fixture under `scripts/__tests__/fixtures/infra-failure-signature/`, exactly as the 2026-07-25
signature was added.

## Rollback

Delete `.github/workflows/infra-failure-retry.yml`. Manual re-runs are fully restored;
`scripts/check-infra-failure-signature.mjs` is inert without a caller, and no required check, release
list or branch-protection entry references either file. The line-anchored `dangerous-triggers`
exemption in `.github/zizmor.yml` becomes dead and should be removed with it — `npm run
check:zizmor-anchors` reports it as naming a workflow that does not exist.
