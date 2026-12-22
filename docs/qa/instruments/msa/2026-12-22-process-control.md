# Measurement system analysis — process control (2026-12-22)

**Instrument.** `scripts/report-process-control.mjs` with the plan
[`../process-control.json`](../process-control.json). How to read and use it:
[`../../process-control.md`](../../process-control.md). One question: does it see that more defects
escape the gates, how soon, and how often does it cry wolf?

```bash
node scripts/instrument-msa.mjs process-control
```

The tables below are its output. They carry the distribution of the production chart's account forward on
a fine grid instead of simulating it, so they are the same on every machine. Against 60,000 simulated
deliveries the grid error is about one percent at the largest number.

## Right source

The control reads the GitHub API itself, not a copy. For the 12 pull requests merged from 2026-12-20
04:18Z to 2026-12-22 its hours to merge, CI runs, review threads and attempts on the merged head were
compared with an independently written collector (another language, another pass over the API): all 48
values were identical. That collector is not part of the repository. A refused or malformed answer about
the data of the charts, and a list that is shorter than GitHub says, fail the whole measurement (exit 2)
and are never read as "nothing happened". Only the table of the automated reviewer may be missing.

## Repeatability

Two complete measurements of the same period gave the same accounts, rates and alarms; only the time
and the ages of the runs differed. The verdict is computed, so the repeatability error of a chart is
zero for unchanged GitHub data.

## Negative control

- `scripts/__tests__/process-control-charts.test.mjs` simulates deliveries with a known defect rate
  (seeded). At the rate to detect, at least 85 % of 300 deliveries must alarm within the promised
  number, and an unchanged process must stay calm. A second test compares the computed run length with
  1,500 simulated deliveries.
- `scripts/__tests__/report-process-control.test.mjs` runs the whole control against an in-memory
  GitHub: a series of merges that leave `dev` red raises exactly one alarm that names them.

## Detection power

Opportunities until the alarm: merged pull requests for escaped defects, decided CI runs otherwise.
The first line of each chart is the accepted rate, so its number is the distance between false alarms.

| Chart                                           | Event rate | Signals after (mean / median / 90 %) | Right after a gate change |
| ----------------------------------------------- | ---------- | ------------------------------------ | ------------------------- |
| Defects that escaped the gates                  | 0.25       | 185 / 130 / 416                      | 165 / 110 / 396           |
| Defects that escaped the gates                  | 0.38       | 43 / 32 / 92                         | 34 / 21 / 80              |
| Defects that escaped the gates                  | 0.50       | 21 / 17 / 41                         | 15 / 9 / 33               |
| Defects that escaped the gates                  | 0.63       | 13 / 11 / 25                         | 9 / 6 / 19                |
| Red CI runs of pull requests                    | 0.53       | 1583 / 1108 / 3601                   | 1469 / 991 / 3483         |
| Red CI runs of pull requests                    | 0.61       | 182 / 138 / 374                      | 137 / 87 / 324            |
| Red CI runs of pull requests                    | 0.70       | 61 / 53 / 105                        | 37 / 27 / 76              |
| Red CI runs of pull requests                    | 0.78       | 34 / 32 / 52                         | 19 / 16 / 32              |
| Runs that were red, then green without a change | 0.02       | 2137 / 1494 / 4868                   | 1978 / 1329 / 4703        |
| Runs that were red, then green without a change | 0.04       | 253 / 190 / 535                      | 195 / 122 / 468           |
| Runs that were red, then green without a change | 0.06       | 107 / 86 / 209                       | 73 / 51 / 167             |
| Runs that were red, then green without a change | 0.08       | 66 / 55 / 123                        | 42 / 31 / 91              |

## Known-bad and known-good history

The recorded history ([`process-control-history.json`](process-control-history.json), counts only),
each period walked from an empty account:

| Chart                                           | Recorded period          | Events     | First signal after |
| ----------------------------------------------- | ------------------------ | ---------- | ------------------ |
| Defects that escaped the gates                  | before-the-repair-of-dev | 37 in 51   | 19                 |
| Defects that escaped the gates                  | accepted-december        | 9 in 41    | none               |
| Defects that escaped the gates                  | since-the-phase-start    | 4 in 13    | none               |
| Red CI runs of pull requests                    | before-the-repair-of-dev | 113 in 247 | none               |
| Red CI runs of pull requests                    | accepted-december        | 169 in 281 | 192                |
| Red CI runs of pull requests                    | since-the-phase-start    | 17 in 34   | none               |
| Runs that were red, then green without a change | before-the-repair-of-dev | 11 in 296  | 255                |
| Runs that were red, then green without a change | accepted-december        | 6 in 320   | none               |
| Runs that were red, then green without a change | since-the-phase-start    | 3 in 47    | none               |

The period before the repair of `dev` (#4628), with three escaped defects in four merges, alarms after 19
merges. The calm December after it does not. Red runs rose in the second half of December, and the
chart says so after 192 runs.

**A counting error, found and repaired.** The first version called every run unstable that was red and
then green on the same commit. Nine of the fifteen such runs of the calm December had only been waiting
for a runner. The control now asks the classifier of ADR-0161 about every red attempt, and the history
was read again with that rule. The accepted rate fell from 6 % to 2 %, the rate to detect from 15 % to
6 % and the limit from 3.5 to 3: with the old values a rise to three times the true rate would have been
invisible. The new values were chosen when the three unstable runs since the phase start were already
known, so the alarm they raise is no independent finding.

**What a second review found.** Two reviewers who had not written the control read it in small parts.
They found that a red run vanished while a new attempt was running or cancelled, that groups of five
shifted when the window moved, that a normal group could alarm because of the two before it, and that an
answer could close events its author had not seen. Each is repaired with a test that failed before.

## Limits of this study

- **In-sample.** The accepted rates and limits were chosen on the same history that is replayed here.
  The computed detection power does not depend on that, the replay does.
- **Slow against small changes.** A rise of escaped defects by half takes a median of 32 merges, about
  eleven days at three merges a day. Anything smaller is practically invisible.
- **Three charts together.** Each chart has its own false alarms. At five to eight decided runs per merge
  the three together raise one in roughly 75 to 90 merges. The four flow charts add more; their false-alarm
  rate is not studied, and they never stop anything.
- **Late events.** A user finding is counted when it is reported, not when its defect was merged. The
  chart says that defects rise; which change caused them is the work of the reaction.
- **Label discipline.** A user finding without the label `type: user-finding` is not counted.

**Status: provisional** until the control has judged 40 merges on its own data. No local proof replaces
a check yet; once one may, an open stopping alarm of this control switches that off even while the
status is provisional, because that direction is the safe one.
