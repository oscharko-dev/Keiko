# Runner time across the workspace selection change

On `fix/4902-first-load-lazy-window-texts`, the last green CI run before
[#4897](https://github.com/oscharko-dev/Keiko/pull/4897) and the first green run after it differ by **28.18 runner minutes**
(1691 seconds). Both ran the full suite. This pair measures variation in the cost of a full run.
The saving from selecting fewer tests remains unmeasured.

| CI run (UTC)                                                                               | PR head                                    | Job seconds | Runner minutes |
| ------------------------------------------------------------------------------------------ | ------------------------------------------ | ----------: | -------------: |
| [2026-12-19 · 50541882275](https://github.com/oscharko-dev/Keiko/actions/runs/50541882275) | `1d42f8eb6654ff95d6199afc9d805f4fd9df49ef` |       24275 |         404.58 |
| [2026-12-20 · 50631262814](https://github.com/oscharko-dev/Keiko/actions/runs/50631262814) | `fc1fce5164a5a4efbdad2f3a6b58d3faae4852b9` |       22584 |         376.40 |

The [first diff](https://github.com/oscharko-dev/Keiko/compare/cb5ea25e0bd72b9efb0fcc95d7a7524c7f1423fe...1d42f8eb6654ff95d6199afc9d805f4fd9df49ef)
and [second diff](https://github.com/oscharko-dev/Keiko/compare/8ad74307c0e78bc3c081bf27c2515b8cdf3c2469...fc1fce5164a5a4efbdad2f3a6b58d3faae4852b9)
move the same number of lines in each of the same four UI translation files and change the same
test. The second also updates the duplication baseline. Both include design evidence. These paths
require full coverage under the [selector introduced by #4897](https://github.com/oscharko-dev/Keiko/blob/8ad74307c0e78bc3c081bf27c2515b8cdf3c2469/scripts/lib/ci-test-selection.mjs).
The second run recorded `ci-test-plan-full`.

To reproduce the totals, read [the first job list](https://api.github.com/repos/oscharko-dev/Keiko/actions/runs/50541882275/jobs?filter=all&per_page=100)
and [the second job list](https://api.github.com/repos/oscharko-dev/Keiko/actions/runs/50631262814/jobs?filter=all&per_page=100).
Each has one attempt, 33 successful jobs with matching names and two skipped jobs. Sum
`completed_at - started_at` in seconds for each executed job, counting parallel jobs separately.
Divide by 60 after summing. The totals exclude queue time and separate workflows.

## Which plans ran?

All 59 [successful pull-request CI runs](https://api.github.com/repos/oscharko-dev/Keiko/actions/workflows/ci.yml/runs?event=pull_request&status=success&created=2026-12-20T10:14:52Z..2026-12-30T11:02:37Z&per_page=100)
created between the [integration push](https://github.com/oscharko-dev/Keiko/actions/runs/50612114544)
at 2026-12-20 10:14:52 UTC and 2026-12-30 11:02:37 UTC had a
[`ci-test-plan-full` artifact](https://api.github.com/repos/oscharko-dev/Keiko/actions/artifacts?name=ci-test-plan-full&per_page=100).
Match the run ID to `workflow_run.id` across all artifact pages. This window supplies no green
scoped PR to pair with a coverage supplement on the same tree after merge to `dev`.
