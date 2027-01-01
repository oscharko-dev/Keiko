# Statistical process control of the delivery

Keiko changes its own quality gates often: tests are selected by risk, proofs are reused, checks
move from GitHub to a developer machine. Every such change can let more defects through without
anything turning red. This control answers one question at every merge: **do more defects escape
than before?** It is part of [#4858](https://github.com/oscharko-dev/Keiko/issues/4858).

| Part                                                                         | Role                                                                                     |
| ---------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| [`process-control.yml`](../../.github/workflows/process-control.yml)         | Measures after CodeQL and the nightly full control on `dev`, every six hours and by hand |
| [`report-process-control.mjs`](../../scripts/report-process-control.mjs)     | The measurement; reads GitHub metadata only                                              |
| [`process-control.json`](instruments/process-control.json)                   | The plan: accepted rates, limits, gate changes, monitored runs                           |
| [Issue #4951](https://github.com/oscharko-dev/Keiko/issues/4951)             | The notice board: the current state in its text, one comment per alarm                   |
| [Measurement system analysis](instruments/msa/2026-12-22-process-control.md) | What the charts can and cannot see                                                       |

```bash
GH_TOKEN=… node scripts/report-process-control.mjs          # print the board, change nothing
node scripts/instrument-msa.mjs process-control             # reproduce the detection power
```

## What is measured

| Characteristic                                      | Counted per         | Accepted | To detect | Limit | Stops proof reuse |
| --------------------------------------------------- | ------------------- | -------- | --------- | ----- | ----------------- |
| **Defects that escaped the gates**                  | merged pull request | 0.25     | 0.50      | 3.5   | yes               |
| **Red CI runs of pull requests**                    | decided CI run      | 0.53     | 0.70      | 6     | no                |
| **Runs that were red, then green without a change** | decided CI run      | 0.02     | 0.06      | 3     | no                |

- An **escaped defect** is one of: a red run on `dev` after a merge (several red workflows on one
  merge count once), a hotfix release within 72 hours of the release it repairs, an issue labelled
  `type: user-finding`, or the full control run on `dev` turning red. It is the direct answer to
  "did a gate get worse?", because each of them passed every gate first. A finding that a maintainer
  closes as not planned or as a duplicate does not count.
- **Red runs** show defects that arrive at the gates. A rise means that proofs before the push got
  weaker. A sharp fall while escapes rise means that a gate went blind.
- **Red, then green on the same commit** is an unstable test. It wastes a run and teaches people to
  ignore red. This chart counts the CI runs of pull requests, of `dev` and of the nightly full
  control. A run on `dev` that recovers in a re-run is unstable, not an escape: a defect in the code
  stays red when the same commit is judged again.

**A run without a runner is no verdict.** When GitHub has no machine for a job, the run turns red
although nothing was judged, and
[ADR-0161](../adr/ADR-0161-bounded-re-run-for-infrastructure-signature-failures.md) starts it again. The
control applies that same rule to every attempt: such a red is neither an escaped defect nor an unstable
test, and a scheduled run that got no runner counts as missing. A run that was started again is still
one run, so a restart never adds a second red. An earlier attempt that only lost its machine does not
make a recovered run unstable either. The newest attempt that judged the commit gives the
verdict: a real red stays one while its new attempt is running, when that attempt is cancelled, and when
it gets no runner. Whatever the rule does not recognise stays red. One gap remains: a pull-request run
without a runner that was never started again counts as red, because asking about every red run would
spend most of the hourly request limit.

Four **flow** charts (hours to merge, CI runs, review findings, attempts on the merged head) use means
of five pull requests with X̄-R limits. They alarm, but never stop anything. The groups of five are
counted from the start of the phase, so they stay the same when older merges leave the window of sixty
days. A chart skips a group with a missing reading, and its rules look at the groups that it judged.
Each of the newest three groups can raise the alarm, so a slow one is still named when five more merges
follow before the next measurement. Until somebody answers, the alarm keeps every group it has listed,
as long as its pull requests are in the window.

Shown, but never an alarm: **what the automated reviewer still found** after our own review. Every
inline finding of CodeRabbit arrives after the first push, so each valid one is a defect that our review
before the push missed. The target is zero. A maintainer writes the verdict into the thread, on a line of
its own; the newest one counts:

```text
Verdict: valid
Verdict: refuted, the caller already checks this
```

`valid` means that the finding was right, whether it is repaired now or later. Only an answer of a person
who may write to the repository counts, and a refutation needs its reason. The board shows both counts for
the newest twenty merges next to the number of changed files, because a larger change draws more
findings.

Zero says something only when the reviewer saw the merged commit. A merge that it did not see and in
which it found nothing valid or undecided is left out, and a finding without a verdict counts like a
valid one. Ten merges in a row without a valid finding are the condition for switching the reviewer off;
the decision stays with the owner. The row is followed through at most sixty merges. If the findings
cannot be read, the board says so and the measurement goes on.

The starting point, read by hand from the answers of the 13 merges from 2026-12-20 04:18Z to 2026-12-22
04:48Z: 71 inline findings, 70 valid (one of them older than its pull request) and 1 refuted. The reviewer
found something in nine of the 13, saw the merged commit of five, and never looked at four.

Not measured, on purpose: findings of the local review before a push leave no trace on GitHub. A nightly
run that is red again is no new alarm either: the board shows its last verdict, and only the full
control stops anything.

### Why this chart

Escaped defects are rare counts, so a mean-and-range chart does not fit them. Each characteristic is
a one-sided CUSUM: the account rises with every event, falls by a fixed amount with every
opportunity without one, and never drops below zero. It alarms when it has reached its limit, also
when clean merges followed before anyone measured. One or two defects do not reach the limit; a
lasting rise does.

### What it can see, and how late

| Change                                       | Found after (median / 90 % of cases) | False alarm, on average |
| -------------------------------------------- | ------------------------------------ | ----------------------- |
| Escaped defects double (0.25 → 0.50)         | 17 / 41 merges                       | every 185 merges        |
| The same, right after a recorded gate change | 9 / 33 merges                        |                         |
| Escaped defects rise by half (0.25 → 0.38)   | 32 / 92 merges                       |                         |
| Red runs 53 % → 70 %                         | 53 / 105 runs                        | every 1,580 runs        |
| Unstable runs 2 % → 6 %                      | 86 / 209 runs                        | every 2,140 runs        |

The three charts together raise about one false alarm in 75 to 90 merges. That is the price of seeing a
rise early; the answer to a false alarm is one comment that says so and why.

**Too few data is said, not hidden.** The board prints events, opportunities and the exact 95 %
interval of every phase. It says `holds` only when the whole interval lies below the rate to detect;
until then it says `too few data for a verdict`. For escaped defects that takes at least eight
merges without a single one, and usually many more. When no difference was found in _n_ comparisons,
the true rate can still be up to about 3/_n_.

## Changing a gate

A gate change is a deliberate phase boundary, never a reason to widen a limit. In the pull request
that changes the gate, or directly after its merge, add an entry to `gateChanges` in the plan:

```json
{
  "at": "2026-12-20T10:14:49Z",
  "pullRequest": 4897,
  "change": "CI selects tests by the workspaces a pull request affects.",
  "switchBack": "Run the full test matrix on every pull request again (revert the selection in ci.yml)."
}
```

From that moment the accounts start at half their limit, so a harmful change is found sooner. An
account that already stands higher stays where it is: a change cannot hide what was counted before
it. The board shows the rates before and after side by side.

Accepted rates and limits only tighten. A test pins them, together with the start, the watched runs and
what stops proof reuse; relaxing one is an owner decision. The flow limits also follow their own means
from the twentieth to the fiftieth, but never above the plan and never closer to the centre than one
step of one pull request in a group, warning limit included. That works only while the window still
reaches back to the start of the phase. When every chart has reached its fiftieth mean, and at the
latest two weeks before the window moves on, the alarm `flow-limits` lists the values: write the lower
ones into the plan and set `flowLimitsSettled` to `true`. From then on the plan alone judges.

## When it alarms

1. **Stop.** While an alarm marked "no local proof replaces a check on GitHub" is open, the workflow
   skips its job `Local proofs may count`, which keeps local proofs from counting (below). The run
   itself stays green and carries a warning, because the alarm says nothing about the commit it stands
   on. Start no further gate change.
2. **Contain.** If a gate change let the defects through, take its way back. The alarm names the newest
   one that is older than the newest defect: the time a finding was reported, not the merge it is
   counted at, and for a red full control the start of its first red run.
3. **Find the cause.** For each listed defect: which gate should have stopped it, and why did it not?
4. **Prevent.** Add the missing case to that gate, with a test that fails without it.
5. **Answer** the comment on the board. These three lines close the alarm; without a cause and a
   countermeasure it stays open, even when the numbers recover:

```text
Handled: escaped-defects
Cause: the selection skipped the workspaces that import the changed package
Countermeasure: the selection reads the import graph, #1234
```

Only people who may write to the repository can answer. One comment may answer several alarms when each
`Handled:` line is followed by its own cause and countermeasure. An alarm that is still open is updated
in place, never posted twice. The answer closes exactly the defects that the alarm lists. If the list
grew after the answer was written, or less than a minute before it, the answer closes nothing and the
alarm stays open: read the longer list and post a new answer. A list longer than 300 entries says how
many are missing. Whatever an answer did not cover stays counted, also a result that arrives late, and
the account continues at half its limit or higher, so a countermeasure that does not work alarms again
soon. Alarms about a missing or repeatedly red run, a red full control or a failed measurement close by
themselves when the condition ends.

## When it goes silent

A control that stops working must not look like a calm process:

- **A scheduled quality run is missing.** Daily runs are overdue after 36 hours, weekly ones after 8
  days, counted from their start. The longest distance between two starts of a daily run from 2026-10-22
  to 2026-12-22 was 32.4 hours, so the usual delay raises no alarm. A run that was cancelled, got
  no runner, lost its machine or ended without a verdict counts as missing, and re-running an old
  night does not make it fresh. A lost machine leaves a red job in which no step failed: GitHub shows
  a failure, but nothing was measured. A job that joins the results of others does not count by
  itself: the aggregate `ci`, unless a job of the run was stopped; the coverage job's step
  `Require every coverage suite to have executed`, when a coverage suite job is red or stopped; and the
  mutation run's step `Stop without a verdict`, which marks a missing result. A job that failed
  by its own step, such as a broken build or a part whose tests could not start, still makes the run red. A run by hand counts
  only if it did the watched work: `e2e-extended.yml` can also be started for another proof alone. For
  `codeql.yml` a run after a merge is as good as the weekly one. A night on which
  `macos-native-boundary.yml` skips its job, because this commit of `dev` already passed its last run,
  counts as that green run.
- **A watched workflow is red twice in a row**, by schedule, by hand or after a merge. The alarm
  `failing-<workflow>` names the jobs that
  stayed red and those that are red only in the newest run, stopped jobs included. A nightly nobody repairs hides the next
  defect behind its red: from 18 to 22 December 2026 `e2e-extended.yml` was never green, and a push that
  could not work stood behind outdated test steps. It never stops proof reuse and ends with the next
  green run, not while runs are missing. The full control has its own alarm, after one red run.
- **A watched signal is red.** A single failed nightly Mac, customer-shape, folder
  or full-control measurement raises an alarm, as does a red scheduled Sonar analysis.
  The next successful night closes it. A retry of an older run cannot close it.
- **The measurement fails.** Exit 0 means no stopping alarm, exit 3 a stopping alarm, anything else not
  measured. A program that crashes ends with 1, so that is never a verdict. A separate shell step posts
  the alarm and says on the board that everything below is older, because the program itself or the
  checkout may be broken.
- **GitHub answers only in part.** A list of runs or jobs that is shorter than GitHub says, a record
  without a field that the charts need, a merge that the search knows and the list lacks, or a comment
  missing from the notice board is a failed measurement, never a calmer process. GitHub gives no number
  for labelled issues, review comments and releases; there the control reads on as long as GitHub names
  a next page.
- **GitHub refuses the requests.** All workflows of the repository share 1,000 requests an hour. One
  measurement takes about 55 at the start of a phase, 270 for 20 days, 510 for 45 and 640 for the full
  window of sixty. The table of the automated reviewer adds two for each merge it reads, about 40 as a
  rule and 120 at most, once the alarms are out. The board shows the number of the last one. A merge
  therefore starts only one measurement. Two merges within the same hour can still exceed the limit once
  the window is full. That run ends red, so it permits nothing; if GitHub refuses the alarm as well, the
  board is simply not updated. The next measurement judges both merges.
- **The workflow does not run at all.** The board says when it was last measured, and a local proof may
  count only after a recent permission (below).

### The lock on proof reuse

Two legs stand outside this lock, because the owner decided that the arm64 Mac jobs run on the
project's own Mac: a signed proof from that Mac answers `Portable secure-read smoke (macos-arm64)`
and `Cross-platform smoke (macos-latest)` ([local-ci.md](local-ci.md)). Nothing compares the two automatically yet, so the operator does: if a
Mac proof and a GitHub run of the same tree ever disagree, the operator sets `KEIKO_MAC_PROOF=off`
and uses "Re-run all jobs", and the Mac proof stops counting. A result already given does not change by
itself: the operator does the same for every open pull request where one of these two legs ran the
step `Require the signed proof of our Mac`, and for every run still going in which the job
`Mac smoke proof` or `Mac proof` chose our Mac, whether its leg has run that step yet or not,
cancelling the run first.

No other local proof replaces a GitHub check yet. The proof of the coverage jobs
([local-ci.md](local-ci.md)) is built and switched off. This is the contract for switching such a proof on:
a proof from a developer machine counts only while the job `Local proofs may count` ended `success`
in the newest `process-control.yml` run on `dev` that finished without being skipped, and the job
`Measure the delivery process` of that run finished at most 36 hours ago. Its verifier reads that
rule from the base revision, not from the pull request. The conclusion of the run is never the
permission: a run with an open alarm is also green, and only its job is skipped. An open stopping
alarm, a failed measurement and a silent control then all lead to the same safe state: every check
runs on GitHub. After a merge the previous verdict stands until CodeQL has finished, usually within
40 minutes. It was the last check of 15 of the 20 merges before 2026-12-22. A check that ends later
is judged by the next measurement, at the latest after the next six-hourly one.

While local proofs are only compared with GitHub and replace nothing yet, `--proofs <file.jsonl>`
adds those comparisons to a run by hand: one local green that GitHub calls red ends it with exit 3.
The workflow does not see that file. The change that lets a proof replace a check must therefore
also bring the comparisons to a place the workflow reads.

## Start times

GitHub starts scheduled runs late: from 2026-12-08 to 2026-12-16 by 11 to 20 hours, since 2026-12-17
by 5 to 8 hours. The runs planned for the night therefore started between 08:00 and 14:00 UTC,
together with the pull requests, and were cancelled to free runners. The fewest pull-request runs
start between 17:00 and 22:00 UTC. With the present delay the start times below land there, half an
hour or so apart. If the delay changes for good, move them:

| Workflow                              | Planned (UTC) | Overdue after |
| ------------------------------------- | ------------- | ------------- |
| `nightly-test-control.yml`            | 13:07         | 36 h          |
| `macos-native-boundary.yml`           | 13:37         | 36 h          |
| `coding-workbench-customer-shape.yml` | 14:17         | 36 h          |
| `npm-folder-qualify.yml`              | 14:47         | 36 h          |
| `e2e-extended.yml`                    | 14:07         | 36 h          |
| `test-stability.yml`                  | 14:47         | 36 h          |
| `code-task-real-binary.yml`           | 15:07         | 36 h          |
| `mutation-security.yml`               | 15:37         | 36 h          |

The short scheduled checks keep their times, because they do not compete for runners. The eight runs
above must not be cancelled to free runners: `nightly-test-control.yml` is the only complete
measurement of `dev` that does not reuse a pull request's proof. If one was cancelled, start it by
hand.
