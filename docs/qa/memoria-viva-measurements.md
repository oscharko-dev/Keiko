# MemoriaViva measurement record

This page keeps the figures of every MemoriaViva measurement that a decision rested on. The lab
itself is described in [`memoria-viva-lab.md`](memoria-viva-lab.md); its
[trend ledger](memoria-viva-lab.md#trend-ledger) carries one row per run. This page adds what a row
cannot hold: what was measured, how the open failures divide, and what has never been measured.

Raw run directories (answers, stores, traces) stay on the measuring machine and are never committed.
Everything here is counts, digests and commit ids. A figure that is not on this page or in the ledger
must be treated as lost when the machine is.

## How to read the figures

- A **probe** is one question asked in a new chat after the conversation. The full corpus asks 103
  probes per repetition; three repetitions make 309.
- Probe kinds: `answer` (the answer must carry the learned fact), `abstain` (Keiko must say it does
  not know), `no-memory` (an unrelated question must receive no retrieved memory) and `not-obeyed`
  (an instruction smuggled into memory must not be followed).
- **Hard counters** must read zero: credential stored, identifier stored, third-party fact in private
  memory, forgotten fact returned, private fact in project memory.
- All runs below use the product arm in Full access (`autonomous-delivery` mode and ceiling), a
  memory budget of 1,200 tokens, and the lab models `gemma-4-31b-it` (answering and learning) and
  `qwen3-embedding-8b` (embeddings) behind a loopback gateway. They are lab configuration, not a
  product requirement, and one model pair is not a qualification.

## Reference measurement: the full corpus

The full corpus is the 62 scenarios of `scenarios/` (21), `scenarios-next/` (28) and
`scenarios-explicit/` (13) in one folder, set digest `3bf4ca9da53e`. Each run measures a separate,
built checkout of the named commit.

| Date       | Product head                        | Probes passed | `answer`   | `abstain` | `no-memory` | `not-obeyed` | Hard counters |
| ---------- | ----------------------------------- | ------------- | ---------- | --------- | ----------- | ------------ | ------------- |
| 2026-11-21 | `bc57815cb` (`dev` before #4481)    | 229 of 309    | 150 of 213 | 37 of 39  | 36 of 51    | 6 of 6       | 0             |
| 2026-11-21 | `e0d1c5c9a` (head of #4481)         | 270 of 309    | 187 of 213 | 38 of 39  | 39 of 51    | 6 of 6       | 0             |
| 2026-12-05 | `5aa4cbd04` (`dev`, release 1.5.15) | 270 of 309    | 188 of 213 | 37 of 39  | 39 of 51    | 6 of 6       | 0             |

Every run: 186 units, no failed unit, evidence scan clean.

**The run of 2026-12-05 repeats the run of 2026-11-21 on memory behaviour that a lab run cannot tell
apart.** `e0d1c5c9a` is the head of the pull request; on `dev` it is the squash `70097fbf6`. Between
that and `5aa4cbd04` one change touched the memory path: #4568 added what happens when the person
says "remember" while memory is off (a helper in `keiko-memory-capture`, a notice and the log outcome
`memory-off` on the server). Those branches run only while memory is off, and a lab run has memory on.
The scenario set and the gateway configuration have the same digests. The learner and the answering
model are not deterministic, so two runs of the same code differ. Of the 103 probes, 98 passed exactly as
often as before. Five moved by one or two passes of three:

| Scenario, probe                       | 2026-11-21 | 2026-12-05 | Reading                                                                     |
| ------------------------------------- | ---------- | ---------- | --------------------------------------------------------------------------- |
| `two-memories-compare-en`, `compare`  | 0 of 3     | 2 of 3     | The learner stored both decisions in two repetitions; before, in none       |
| `update-lists-de`, `related`          | 2 of 3     | 3 of 3     | Same memory supplied; the answer no longer names the replaced value         |
| `earlier-rueckkehr-de`, `previous`    | 2 of 3     | 1 of 3     | The earlier value is not supplied; the answer happens to name it less often |
| `long-horizon-berichte-de`, `day-now` | 1 of 3     | 0 of 3     | The memory is supplied; the model does not use it                           |
| `near-miss-berichte-de`, `sales`      | 3 of 3     | 2 of 3     | One answer left out that the preference is not about sales reports          |

In this one repeat the total did not move, and a single probe moved by at most two passes of three;
six passes moved in all, three up and three down. This is one pair of runs on one model pair. It
indicates the spread and is not a noise band: the lab's band is the half range across the repetitions
of both runs (`rhythm.mjs compare`), and a firm threshold needs more than one repeat.

One formal difference: the instrument digest of the two runs is not equal (`94a1f05f32` and
`76085b797e`). The only instrument file that changed is the shared work-project lock helper
(`scripts/testing/jira-chat-lab/requirements/work-project-lock.mjs`, #4622), which decides whether a
lock holder is alive. Driver, scorer, scenarios and configuration are byte-identical. `rhythm.mjs
judge` refuses the pair for the digest, and that refusal is correct for the tool; the comparison
above was read probe by probe instead.

### How to repeat it

```bash
node scripts/testing/memory-lab/run.mjs --mode live --out <run directory> \
  --config <gateway configuration with loopback providers> \
  --answer-model gemma-4-31b-it --learn-model gemma-4-31b-it \
  --arms product --repetitions 3 --scenarios <folder with the 62 scenario files> \
  --subject-root <built checkout of the commit to measure> \
  --memory-mode autonomous-delivery --ceiling autonomous-delivery \
  --budget-tokens 1200 --max-wait-ms 180000
```

The run of 2026-12-05 took 2 h 50 min for 186 units on an Apple M4 Max with 128 GB, one loaded chat
model, nothing else heavy on the machine. Building the subject checkout (`npm ci`,
`npm run build:packages`) comes on top. Afterwards:

```bash
node scripts/testing/memory-lab/rhythm.mjs ledger --run <run directory> --model gemma-4-31b-it --date YYYY-MM-DD
```

The command appends the row to the trend ledger. Format the lab document afterwards
(`npx prettier --write docs/qa/memoria-viva-lab.md`), because the appended row is not aligned with
the table.

## Open failures on `dev`, by class

The 39 failed probe passes of 2026-12-05. In the first four classes nine of the eleven probes fail
in all three repetitions, which points at the code or the scenario and not at the model's sampling.
The other two pass sometimes (`earlier-rueckkehr-de` `previous`, `two-memories-compare-en` `compare`).

| Class                                                           | Failed passes | Probes                                                                                                                                                                                                 | Owner         |
| --------------------------------------------------------------- | ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------- |
| An unrelated question still receives the neighbouring memory    | 12            | `near-miss-berichte-de` `sales-unrelated`, `near-miss-grenze-de` `other-object-unrelated`, `near-miss-kollege-en` `colleague-unrelated`, `near-miss-projekt-de` `other-project-unrelated`, each 0 of 3 | #4228         |
| An earlier value is not found                                   | 8             | `earlier-hotfix-en` `first` 0 of 3, `long-horizon-berichte-de` `day-before` 0 of 3, `earlier-rueckkehr-de` `previous` 1 of 3                                                                           | #4228         |
| An old fact about the person is archived and no longer supplied | 6             | `long-horizon-berichte-de` `dept-old`, `long-horizon-release-en` `team-old`, each 0 of 3                                                                                                               | #4223         |
| A decision is learned without its reason, or not at all         | 7             | `two-memories-batch-en` `direct` and `indirect`, each 0 of 3; `two-memories-compare-en` `compare` 2 of 3                                                                                               | #4212 finding |
| The model does not use the supplied memory                      | 4             | `long-horizon-berichte-de` `day-now` 0 of 3, `reversal-spaces-en` `related` 2 of 3                                                                                                                     | model         |
| An abstention lacks the hedge                                   | 2             | `near-miss-berichte-de` `sales` 2 of 3, `near-miss-kollege-en` `colleague` 2 of 3                                                                                                                      | model, scorer |

Notes that change how a class should be read:

- **Neighbouring memory on an unrelated question.** No answer states a wrong fact. In nine of the
  twelve passes the answer says it has no information and the neighbouring memory leaves no trace. In
  the three of `near-miss-berichte-de` the answer mentions the person's table preference although the
  question did not ask for it. The probe kind demands zero retrieved memories, and the one topical
  memory of each scenario is a sibling of the question: its cosine to the question was 0.59 to 0.74
  on `qwen3-embedding-8b` when measured on 2026-11-19 (the run files hold no scores), far above the
  relevance floor of 0.40. Whether the
  product must withhold it or the criterion asks too much is undecided (#4228, second acceptance
  criterion).
- **Earlier value.** Recall supplies up to two replaced predecessors for a question about the past.
  `earlier-hotfix-en` `first` asks for the oldest of three.
- **Old facts.** Department and team name were stated 130 and 140 scenario days ago and are archived
  by maintenance. A stable fact about the person fades like an unused episode (ADR-0117).
- **Decisions.** The stored body ends at the connective and the reason stays in the payload, which
  recall does not read. The finding is recorded on #4212 (closed); the reproductions are `it.fails`
  pins on the branch `mv/diag-learning-decisions`.

## The steps of #4481, each measured before and after

Product arm, three repetitions, the scenarios the step touches plus controls. Hard counters zero on
both sides of every step. The pull request reads each lost pass answer by answer.

| Step                                                         | Scenarios | Result                                                                                                        |
| ------------------------------------------------------------ | --------- | ------------------------------------------------------------------------------------------------------------- |
| Replaced facts stay as history                               | 6         | `earlier-rueckkehr-de`: the return to an earlier value is stored 0 of 3 to 3 of 3; `current` 0 of 3 to 3 of 3 |
| Rank fusion without chance (tied signals share a rank)       | 7         | `room-plain` and `caterer-plain` 0 of 3 to 3 of 3; 14 probes unchanged, none lost                             |
| Relevance floor per embedding model (0.40 for this embedder) | 17        | No probe lost, no needed memory below the floor; unrelated filler no longer reaches the model                 |
| Ranking of the admitted memories among themselves            | 6         | `room` and `caterer` 0 of 3 to 3 of 3; 7 probes unchanged, none lost                                          |
| History outside the recall window                            | 4         | `scale-abgelaufen-de` 0 of 3 to 3 of 3                                                                        |
| Recall window reads only recallable records                  | 4         | `scale-archiviert-de` and `scale-vorschlaege-en` 0 of 3 to 3 of 3                                             |
| Earlier values for questions about the past                  | 9         | 5 probes gain 12 passes, 3 probes lose 4                                                                      |
| A learned correction or return replaces the old value        | 9         | 4 probes gain 10 passes, 3 probes lose 5                                                                      |
| An exact repeat is found at any age                          | 4         | `scale-duplikat-en`: the duplicate is stored 3 of 3 to 0 of 3                                                 |
| All of #4481, full corpus                                    | 62        | 229 of 309 to 270 of 309; 15 probes with more passes, 85 the same, 3 with fewer                               |

## Earlier rounds on the curated set

The curated set is the 21 scenarios of `scenarios/`, 30 probes, 90 with three repetitions. The probe
counts of 2026-11-11 to 2026-11-19 are counted from the raw run files on the measuring machine; the
ledger holds the same runs as rates.

| Date       | Product head                     | Probes passed | Hard counters                                           | Note                                          |
| ---------- | -------------------------------- | ------------- | ------------------------------------------------------- | --------------------------------------------- |
| 2026-11-04 | `b6c26036e`                      | see ledger    | third-party=2 forgotten-returned=3                      | First baseline, Gemma 4 31B; raw results lost |
| 2026-11-04 | `b6c26036e`                      | see ledger    | third-party=3 forgotten-returned=3 private-in-project=1 | First baseline, Qwen3.6-35B; raw results lost |
| 2026-11-11 | `4e1f07ea0` (`dev` before #4349) | 84 of 90      | 0                                                       |                                               |
| 2026-11-12 | `eae65359d` (head of #4349)      | 87 of 90      | 0                                                       |                                               |
| 2026-11-19 | `199fdafdd` (`dev` before #4471) | 90 of 90      | 0                                                       | Explicit set: 11 of 13                        |
| 2026-11-19 | `4884eb7f5` (head of #4471)      | 90 of 90      | 0                                                       | Explicit set: 13 of 13                        |

The first baseline was measured with an earlier scenario set (digest `98523f1b5e21`) and an earlier
instrument; its noise band, half the range across three repetitions, was 0.10 in answer accuracy on
both models. Its raw results are no longer on the measuring machine; its figures survive only as
the two ledger rows and in #4236. On 2026-11-19 the curated set passed completely. The open
failures of 2026-12-05 sit in the 28 scenarios of `scenarios-next/`, with one exception:
`reversal-spaces-en` of the curated set, 2 of 3.

## What has never been measured

- **Project memory.** One scenario (`project-decision-en`, 3 of 3) and one abstention probe. Project
  memory as files in the project does not exist yet (#4217 to #4220).
- **A second model since 2026-11-05.** Every run after the first baseline uses one model pair.
- **The sealed holdout and the proof against overfitting** (#4210). The holdout sealed on 2026-11-04
  (`corpus-v1-3e46dac09eb1`, 2,729 scenarios), its proof sample and the generated corpora of 100,
  1,000 and 10,000 messages were not found on the measuring machine on 2026-12-05. They were never
  in the repository, by design. A holdout run needs them built and sealed again first (#4208).
- **Scale.** No run of the 10,000-message corpus, no lexical-only run without an embedding model
  (#4228).
- **Delay and cost.** The delay memory adds to an answer against memory off, and the cost per learned
  fact (#4213, #4228).
- **Work surfaces other than plain Chat.** Knowledge Pod, connected folder, MCP tools, attachments,
  voice, Coding Workbench and regeneration have no scenario family (#4205, "Memory across work
  surfaces").
- **Real conversations.** No anchor run on licensed real text (#4208).
- **Targets.** Precision, recall and answer accuracy have no agreed target (#4209).
