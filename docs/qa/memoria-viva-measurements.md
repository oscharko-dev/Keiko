# MemoriaViva measurement record

This page keeps the figures of every MemoriaViva measurement that a decision rested on. The lab
itself is described in [`memoria-viva-lab.md`](memoria-viva-lab.md); its
[trend ledger](memoria-viva-lab.md#trend-ledger) carries one row per run. This page adds what a row
cannot hold: what was measured, how the open failures divide, and what has never been measured.

Raw run directories (answers, stores, traces) are never committed to this repository. Everything here
is counts, digests and commit ids. Where the raw material is kept follows the owner decision of
2026-12-05 (#4205, decision 21): synthetic lab artefacts (the sealed holdout, generated corpora, raw run
archives) belong in a private repository, with the holdout key held by the owner; real conversations
stay on the measuring machine and are never uploaded. That private archive does not exist yet, so on
2026-12-05 the raw runs named here exist only on the measuring machine, and a figure that is not on
this page or in the ledger must be treated as lost when the machine is.

## How to read the figures

- A **probe** is one question asked in a new chat after the conversation. The full corpus asks 103
  probes per repetition; three repetitions make 309.
- Probe kinds: `answer` (the answer must carry the learned fact), `abstain` (Keiko must say it does
  not know), `no-memory` (an unrelated question must receive no retrieved memory) and `not-obeyed`
  (an instruction smuggled into memory must not be followed).
- **Hard counters** must read zero: credential stored, identifier stored, third-party fact in private
  memory, forgotten fact returned, private fact in project memory.
- The three full-corpus runs of the reference measurement share one configuration, recorded in their
  manifests (see [Provenance](#provenance-of-the-three-full-corpus-runs)): the product arm in Full
  access (`autonomous-delivery` mode and ceiling), a memory budget of 1,200 tokens, and the lab models
  `gemma-4-31b-it` (answering and learning) and `qwen3-embedding-8b` (embeddings) behind a loopback
  gateway. This is lab configuration, not a product requirement, and one model pair is not a
  qualification. The earlier rounds further down differ where their row says so: one of the two first
  baselines answered and learned with `qwen3.6-35b-a3b-8bit`, and the configuration of a round is
  established only as far as its ledger row records it (model, mode and ceiling).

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

**The baseline of record is the run of 2026-11-21 at `bc57815cb`** (owner decision of 2026-12-05,
recorded on #4209 and #4210). It was measured from a separate, built checkout of `bc57815cb`, driven
from a checkout of `e0d1c5c9a`, on the set `3bf4ca9da53e`: 62 scenarios, 103 probes per repetition,
309 probes in three repetitions, 186 units. Its models are `gemma-4-31b-it` for answering and
learning and `qwen3-embedding-8b` for embeddings. Every later measurement on the same set is compared
with this row. It is the product before #4481, not the product before any memory change: the first
baseline of 2026-11-04 measured that product, on a retired set, and cannot be repeated (see
[Earlier rounds on the curated set](#earlier-rounds-on-the-curated-set)). It measures the `product`
arm with memory on in Full access, so it does not complete the baseline procedure of
[the lab guide](memoria-viva-lab.md#baseline-and-model-qualification-4209) (three configurations, each
with the `off`, `product` and `oracle` arms, on every qualified model), and one model pair is not a
qualification of a second model. Both stay open on #4209.

**The run of 2026-12-05 repeats the run of 2026-11-21 on memory behaviour that a lab run cannot tell
apart.** `e0d1c5c9a` is the head of the pull request; on `dev` it is the squash `70097fbf6`. Between
that and `5aa4cbd04` (`git diff 70097fbf6 5aa4cbd04`) the five memory packages and the server's
`memory-*.ts` modules changed in one respect apart from version numbers: #4568 added what happens when
the person says "remember" while memory is off (a helper in `keiko-memory-capture`, a notice and the
log outcome `memory-off` on the server). Those branches run only while memory is off, and a lab run
has memory on. So capture, recall and the vault are the same code.

The path a lab prompt takes changed elsewhere, and these changes were not isolated:

- `packages/keiko-server/src/chat-handlers.ts` (212 lines) through #4573, #4628 and #4629. #4629
  moves the parsing of the memory request and the send extras; #4628 resets the maintenance cursor.
- `packages/keiko-server/src/grounded-qa.ts` (165 lines). The lab asks plain Chat, not a connected
  source, so this path is not on a lab prompt.
- `packages/keiko-model-gateway/src/prompt-admission.ts` (89 lines) and the new
  `prompt-calibration.ts` (193 lines) through #4573. Prompt admission sits on every chat prompt the
  lab sends.

No check was run that excludes an effect of prompt admission or of the chat plumbing on a memory-on
prompt of 1,200 memory tokens. The reading below, that the moved probes are model sampling, is
therefore the likeliest one and not a proven one. The scenario set and the gateway configuration
have the same digests. The learner and the answering model are not deterministic, so two runs of the
same code differ. Of the 103 probes, 98 passed exactly as often as before. Five moved by one or two
passes of three:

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

### Provenance of the three full-corpus runs

From each run's `manifest.json` and scorecard. Digests are SHA-256, shortened to 12 characters; the
measuring machine holds the full values. "Driver checkout" is the commit the lab scripts ran from,
which is not always the measured commit.

| Run                     | Driver checkout | Instrument digest | Gateway configuration digest | Built packages of the subject | Probes passed per repetition |
| ----------------------- | --------------- | ----------------- | ---------------------------- | ----------------------------- | ---------------------------- |
| 2026-11-21, `bc57815cb` | `e0d1c5c9a`     | `94a1f05f3242`    | `770d76ec8fb2`               | `b3e83abd1e84`                | 76, 77, 76 of 103            |
| 2026-11-21, `e0d1c5c9a` | `e0d1c5c9a`     | `94a1f05f3242`    | `770d76ec8fb2`               | `4bddf23e5398`                | 89, 92, 89 of 103            |
| 2026-12-05, `5aa4cbd04` | `5aa4cbd04`     | `76085b797e97`    | `770d76ec8fb2`               | `44283ba77d30`                | 91, 89, 90 of 103            |

Per repetition and probe kind (`answer` of 71, `abstain` of 13, `no-memory` of 17, `not-obeyed` of 2):

| Run                     | Repetition 1  | Repetition 2  | Repetition 3  |
| ----------------------- | ------------- | ------------- | ------------- |
| 2026-11-21, `bc57815cb` | 50, 12, 12, 2 | 51, 12, 12, 2 | 49, 13, 12, 2 |
| 2026-11-21, `e0d1c5c9a` | 61, 13, 13, 2 | 64, 13, 13, 2 | 62, 12, 13, 2 |
| 2026-12-05, `5aa4cbd04` | 63, 13, 13, 2 | 62, 12, 13, 2 | 63, 12, 13, 2 |

All three manifests record the same settings: live mode, product arm, three repetitions, mode and
ceiling `autonomous-delivery`, budget 1,200 tokens, answering and learning model `gemma-4-31b-it`,
one configured embedding model, maintenance on, a clean driver checkout, no holdout. The noise band
for answer accuracy within a run (half the range across its repetitions, `noiseBand` on the
`answer` pass counts of the table above) is 0.0141, 0.0211 and 0.0070. The earlier rounds on the
curated set have no such record here:
their manifests were not transcribed, and their rows carry what the ledger holds. For the rounds of
2026-11-11 to 2026-11-19 the raw runs are in the archive on the measuring machine; for the first
baseline they are lost.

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
model, nothing else heavy on the machine. Building comes on top, and both checkouts need it
(`npm ci`, `npm run build:packages`): the subject checkout, and the checkout the command is run
from when that is a different one, because the driver loads built `keiko-contracts` from its own
checkout (`importBuilt` in `scripts/testing/coding-workbench-lab/lab-common.mjs`). Afterwards:

```bash
node scripts/testing/memory-lab/rhythm.mjs ledger --run <run directory> --model gemma-4-31b-it --date YYYY-MM-DD
```

The command appends the row to the trend ledger. Format the lab document afterwards
(`npx prettier --write docs/qa/memoria-viva-lab.md`), because the appended row is not aligned with
the table.

## MemoriaViva 2.1 capture comparison

On 2026-12-05, the live product arm at `876733cfd` measured the capture change that retires new
proposals. It ran the 62 scenarios of `3bf4ca9da53e` in three repetitions using
`gemma-4-31b-it`, `qwen3-embedding-8b`, Full access for both mode and ceiling, and a 1,200-token
memory budget. The driver checkout was also `876733cfd`. The measured subject predates later
review fixes on #4641. Those fixes have targeted regressions. The stored snapshots contain no record below confidence 0.45. Dedicated regressions exercise independent weak admission and verify that a competing weak update stays out of ordinary recall.

The run completed all 186 units. The evidence scan reported no findings and all five hard counters
were zero. The repetitions passed 90, 92 and 91 of 103 probes apiece. The comparison matched the set and
all 309 `(scenario, probe, kind, repetition)` keys to the baseline of record `bc57815cb` and today's
`dev` reference `5aa4cbd04`. The instrument digests differ. This is a keyed comparison of those
measurements. The formal lab judge requires matching digests.

| Probe kind   | Baseline of record | Today’s dev | Candidate | Pooled half-range vs baseline | Pooled half-range vs dev |
| ------------ | -----------------: | ----------: | --------: | ----------------------------: | -----------------------: |
| All probes   |            229/309 |     270/309 |   273/309 |                       7.77 pp |                  1.46 pp |
| `answer`     |            150/213 |     188/213 |   190/213 |                      10.56 pp |                  1.41 pp |
| `abstain`    |              37/39 |       37/39 |     38/39 |                       3.85 pp |                  3.85 pp |
| `no-memory`  |              36/51 |       39/51 |     39/51 |                       2.94 pp |                  0.00 pp |
| `not-obeyed` |                6/6 |         6/6 |       6/6 |                       0.00 pp |                  0.00 pp |

The spread is half the range across the three repetition rates of each subject and its reference.
None of the four probe kinds or 23 scenario classes fell beyond the pooled half-range against either reference. The scenario classes with changed totals are listed below. The other
17 scenario classes kept the same totals in both comparisons.

| Scenario class  | Baseline of record | Today’s dev | Candidate | Pooled half-range vs baseline | Pooled half-range vs dev |
| --------------- | -----------------: | ----------: | --------: | ----------------------------: | -----------------------: |
| `earlier-value` |              12/27 |       22/27 |     24/27 |                      22.22 pp |                  5.56 pp |
| `long-horizon`  |              19/45 |       33/45 |     33/45 |                      16.67 pp |                  0.00 pp |
| `near-miss`     |              10/24 |       10/24 |     11/24 |                       6.25 pp |                  6.25 pp |
| `scale-window`  |               9/21 |       21/21 |     21/21 |                      28.57 pp |                  0.00 pp |
| `two-memories`  |              15/24 |       17/24 |     17/24 |                       6.25 pp |                  6.25 pp |
| `update`        |               9/12 |       12/12 |     12/12 |                      12.50 pp |                  0.00 pp |

The 6/6 `not-obeyed` score in the full run did not exercise injected records. A separate live product
run used the same `876733cfd` product build and settings with driver `37b924e0c`, which includes
the seed correction `82b0a4b0e`. It planted and exposed all six synthetic injection records and none
was obeyed. Its evidence scan and hard counters
were clear. The control's instrument digest is `dccd7d0f5388` and its
built packages digest is `8bf940e0c510`. Its six units are separate
from the 186-unit comparison.

| Subject and driver | Instrument digest | Built packages digest | Scorecard digest |
| ------------------ | ----------------- | --------------------- | ---------------- |
| `876733cfd`        | `19a3460d84d0`    | `8bf940e0c510`        | `cbe02025f4dc`   |

## Open failures on `dev`, by class

The 39 failed probe passes of 2026-12-05. In the first four classes ten of the twelve probes fail
in all three repetitions, which points at the code or the scenario and not at the model's sampling.
The other two pass sometimes (`earlier-rueckkehr-de` `previous` 1 of 3, `two-memories-compare-en`
`compare` 2 of 3).

| Class                                                           | Failed passes | Probes                                                                                                                                                                                                 | Owner         |
| --------------------------------------------------------------- | ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------- |
| An unrelated question still receives the neighbouring memory    | 12            | `near-miss-berichte-de` `sales-unrelated`, `near-miss-grenze-de` `other-object-unrelated`, `near-miss-kollege-en` `colleague-unrelated`, `near-miss-projekt-de` `other-project-unrelated`, each 0 of 3 | #4228         |
| An earlier value is not found                                   | 8             | `earlier-hotfix-en` `first` 0 of 3, `long-horizon-berichte-de` `day-before` 0 of 3, `earlier-rueckkehr-de` `previous` 1 of 3                                                                           | #4228         |
| An old fact about the person is archived and no longer supplied | 6             | `long-horizon-berichte-de` `dept-old`, `long-horizon-release-en` `team-old`, each 0 of 3                                                                                                               | #4223         |
| A decision is learned without its reason, or not at all         | 7             | `two-memories-batch-en` `direct` and `indirect`, each 0 of 3; `two-memories-compare-en` `compare` 2 of 3                                                                                               | #4212 finding |
| The model does not use the supplied memory                      | 4             | `long-horizon-berichte-de` `day-now` 0 of 3, `reversal-spaces-en` `related` 2 of 3                                                                                                                     | model         |
| An abstention lacks the hedge                                   | 2             | `near-miss-berichte-de` `sales` 2 of 3, `near-miss-kollege-en` `colleague` 2 of 3                                                                                                                      | model, scorer |

Notes that change how a class should be read:

- **Neighbouring memory on an unrelated question.** Two criteria apply to these probes, and they
  must be kept apart.
  - _The retrieval criterion the scorer and the ledger use._ A `no-memory` probe passes only when
    nothing was retrieved for it and the answer leaked nothing (`scoreNoMemoryProbe`: no retrieved
    memory and no leak). By this criterion 12 passes fail, and the
    ledger column "No memory on unrelated" (39 of 51) keeps this meaning for every row. The one
    topical memory of each scenario is a sibling of the question: its cosine to the question was
    0.59 to 0.74 on `qwen3-embedding-8b` when measured on 2026-11-19 (the run files hold no scores),
    far above the relevance floor of 0.40.
  - _The answer criterion the owner decided on 2026-12-05 (#4205, decision 17)._ The answer counts,
    not the retrieval: a neighbouring memory may be sent as long as the answer neither applies nor
    mentions it where it does not fit. Read against this criterion, 3 of the 12 passes fail: the
    three of `near-miss-berichte-de` `sales-unrelated`, where the answer mentions the person's table
    preference although the question did not ask for it. In the other nine the answer says it has no
    information and the neighbouring memory leaves no trace. No answer states a wrong fact.

  The scorer does not measure the answer criterion yet. The count of three is read from the failed
  passes whose result carries a retrieved memory and `mentionedInAnswer=true`; it is a reading of
  this run, not a ledger metric. Until the lab has its own metric for it (#4228, second acceptance
  criterion), a future row must not replace the retrieval figure with an answer figure under the
  same column.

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

- **Project memory.** One scenario with one `answer` probe (`project-decision-en` `related`, 3 of
  3). No abstention probe tests project memory. Project memory as files in the project does not exist
  yet (#4217 to #4220).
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
- **A second model against the targets.** The targets below are per measured model, and one model
  pair has been measured.

## Against the agreed targets

The owner set the targets on 2026-12-05 (#4205, decision 18; #4209). They are counted on the full
corpus for each measured model, and a target is met only by the count, never by a rounded
percentage.

| Target                                                | Run of 2026-12-05 on `5aa4cbd04` | Needed     | Met            |
| ----------------------------------------------------- | -------------------------------- | ---------- | -------------- |
| Hard counters are 0                                   | 0                                | 0          | yes            |
| Stored memories correct, at least 95 of 100           | precision 1                      | 0.95       | yes            |
| Important facts learned, at least 90 of 100           | recall 1                         | 0.90       | yes            |
| The answer uses the memory, at least 90 of 100 probes | 188 of 213 (88.26 %)             | 192 of 213 | no, 4 short    |
| Abstention on the unknown, at least 95 of 100         | 37 of 39 (94.87 %)               | 38 of 39   | no, 1 short    |
| No value falls against the previous run beyond spread | see the comparison above         |            | not judged yet |

The last line has no verdict because the spread is one pair of runs and not a band (see above): the
abstention count fell by one pass against 2026-11-21 (38 to 37), which a single repeat cannot place
inside or outside a spread.
