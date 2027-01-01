# Instrument register

Keiko is developed agent-first, without a separate human test team. Its labs, benchmarks, evidence
lanes and gates are therefore the main quality authority between a change and a customer, and they are managed the way
automotive manufacturing manages measuring equipment (ISO 9001 7.1.5, IATF 16949, AIAG MSA): an
instrument must be proven before its verdict decides anything. Epic:
[#4858](https://github.com/oscharko-dev/Keiko/issues/4858).

The register combines [the main entries](register.json) and the [installed release checks](release-lab/entries.json).
The all-round release lab of [#4857](https://github.com/oscharko-dev/Keiko/issues/4857) includes both
the catalogue runner (`run.mjs`) and the installed checks (`qualify.mjs`). Add each instrument in one
file. The command checks both lists for duplicate IDs before it judges any release-critical entries.

```bash
npm run check:instrument-register                                  # validate the register
node scripts/check-instrument-register.mjs --release --today 2026-12-18   # also judge release-critical instruments
node scripts/instrument-msa.mjs stability-power --nights 30        # reproduce a study
node scripts/instrument-msa.mjs stability-power --rates 0.01,0.15   # probabilities per run, from 0 to 1
```

The delivery process itself is judged by [`../process-control.md`](../process-control.md); its plan,
[`process-control.json`](process-control.json), holds the accepted rates, limits and gate changes.

The register is validated on every pull request by
`scripts/__tests__/check-instrument-register.test.mjs`. The `--release` mode is not wired into any workflow yet:
today it exits 1 by design, because the release-critical performance instruments are still
provisional. Wiring it into the release stage is a later step of #4858, once they are released.

## Fields

| Field                           | Meaning                                                                                                    |
| ------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `id`                            | Kebab-case, stable. A result names the instrument by this id.                                              |
| `kind`                          | `benchmark`, `gate-family`, `mutation`, `performance-evidence`, `release-lab` or `stability`.              |
| `repository`, `entryPoints`     | Where it lives and how it is started. Paths in this repository must exist.                                 |
| `versionSource`                 | What identifies the instrument's version in every result it produces.                                      |
| `releaseCritical`               | `true` when its verdict can block or allow a release.                                                      |
| `judgedByModel`                 | `true` when a model, not code, decides a verdict. Such an instrument needs an agreement study.             |
| `status`                        | `released`, `provisional` or `blocked` (below).                                                            |
| `statusReason`, `trackingIssue` | Required unless released: why it is not trusted yet and where the repair is tracked.                       |
| `reference`                     | The reference standard: `knownGood`, `knownBad` and the `evidence` that the instrument told them apart.    |
| `msa`                           | `repeatability`, `minimalDetectableEffect`, `stability`, `agreement` and the `evidence` file of the study. |
| `verification`                  | `lastVerified` (date of the last passed verification) and `intervalDays` until the next one is due.        |

## Status

- **released** — the instrument told a known-bad reference from a known-good one, its repeatability
  and minimal detectable effect are measured, and its last verification is inside its interval. Its
  verdict may decide.
- **provisional** — usable as a signal, never as the only basis of a decision. A difference smaller
  than its stated minimal detectable effect is noise.
- **blocked** — its verdict means nothing at the moment (for example an alarm that is always red, or a
  lane that produces no report). Do not cite it.

## Verifying an instrument

1. **Negative control.** Run it on a known-bad reference (a past build with a confirmed defect, a
   seeded defect, a mutant) and on a known-good one. It must fail the first and pass the second.
2. **Repeatability.** Run it twice or more on the same build. State how often a verdict or case
   changes, and derive the smallest difference between two builds that exceeds this noise.
3. **Stability.** Re-measure the same reference build at the verification interval. A drift with an
   unchanged build is an instrument defect, typically a changed model endpoint or host.
4. **Agreement** (model-judged instruments). Compare the judge's verdicts with a human-labelled
   sample and record the agreement.
5. Record the study under [`msa/`](msa/), update the entry, and set `lastVerified`.

## When an instrument is found wrong

A recalibration alone is not enough. When an instrument is found blocked, biased or less
repeatable than its entry says:

1. Set its status to `blocked` with the reason and a tracking issue, in the same change that learns it.
2. List every decision taken with it since its last valid verification: releases, merged changes,
   published numbers and plans that relied on its verdict.
3. Re-check each of those decisions with a working instrument, or mark it unverified where it is
   recorded.
4. Add the defect as a case to the instrument's own tests, so the same failure is caught next time.

## Reserved ids

`release-lab-tier1`, `release-lab-tier2` and `release-lab-explorer` belong to the all-round release
lab (#4857); see [`../release-lab.md`](../release-lab.md).
