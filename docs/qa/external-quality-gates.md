# External quality gates

This runbook separates merge-critical evidence from supplemental hosted review. A free hosted
entitlement is not an open-source or availability guarantee. Required checks must provide exact-head,
App-bound, reproducible evidence; a missing, neutral, stale, quota-paced, or skipped result never
satisfies a required check.

## Current topology

The stable protected set contains nine checks:

1. `ci`
2. `workflow hygiene`
3. `Analyze (actions)`
4. `Analyze (javascript-typescript)`
5. `Build, scan, SBOM, smoke`
6. `Review dependency diff (dev/main)`
7. `ui`
8. `Socket Security: Project Report`
9. `Socket Security: Pull Request Alerts`

Socket is independently required. The full SonarCloud analysis runs after integration on every push
to `dev`, not on pull requests (ADR-0131, amended 2026-11-21); a pull request is held by the
`SonarJS rules on the changed files` step and by the SonarCloud analysis of its changed files inside
`ci` (ADR-0131, amended 2026-12-05); the local `gates:sonar` scan supplements them; it is mandatory for the author, but no workflow enforces it. CodeRabbit is supplemental: its provider status
is not required because quota can omit current-head review. When it emits an inline finding, the
defect must be repaired, or the finding refuted with evidence that CodeRabbit accepts on the current
head, and GitHub's required conversation-resolution rule blocks merge until the
thread is resolved. Ignore, pause, bulk-resolution, dismissal, threshold relaxation, and admin
bypass are not repair paths.

Keiko for Quality is retired by [ADR-0176](../adr/ADR-0176-retire-keiko-for-quality.md). It has
no workflow, review profile, repository variable, credential, or protected environment here, and no
model-backed reviewer runs on a pull request in this repository.

CodSpeed and Greptile are retired under ADR-0169. Neither has an installed App, repository config,
workflow, validator, package command, or protected context.

## Repository-owned enforcement

- Fallow rejects every semantic clone group introduced by the diff at the governed token and line
  floors.
- The checksum-pinned Gitleaks binary rejects secrets anywhere in the pull-request commit range and
  emits fully redacted diagnostics.
- Strict TypeScript, ESLint, formatting, architecture, contract, coverage, package, security,
  retrieval, and affected-area test gates run in required `ci`.
- Performance merge authority belongs to `npm run check:retrieval-latency`,
  `npm run check:retrieval-quality`, `npm run check:grounded-retrieval-quality`,
  `npm run check:context-quality`, `npm run check:editor-bundle-size`,
  `npm run check:editor-release-evidence`, and, after integration (#4808),
  `npm run check:perf-evidence`. The exact pull-request E2E checks are `npm run test:e2e:smoke`,
  `npm run test:e2e:smoke:firefox`, `npm run test:e2e:smoke:webkit`,
  `npm run test:e2e:editor-run-verification-2215`, `npm run test:e2e:editor-debugging-2348`, and
  `npm run test:e2e:editor-m11-closeout-2533`.
- `check:external-quality-config` semantically validates CodeRabbit's no-write, every-update,
  no-excluded-author policy and verifies that required `ci` and `workflow hygiene` still run the repository-owned gates.
- `check:review-bot-suppression` rejects pull-request metadata that asks CodeRabbit to ignore,
  pause, or resolve review. It runs in the required `workflow hygiene` context, also after an edit
  of the title or the description (ADR-0178 D6).

Published advisories against pinned GitHub Actions are a daily signal, not a gate. Dependabot
[raises no alert](https://docs.github.com/en/code-security/concepts/supply-chain-security/dependabot-alerts)
for an action pinned by commit SHA, and OSV reads lockfiles only. The `action-advisories` job in
`osv-scanner.yml` (`scripts/action-advisory-watch.mjs`) asks the GitHub Advisory Database and each
action repository's own published advisories, and keeps one issue open while a pin is affected. npm
dependencies need no such watch: Dependabot alerts and the daily OSV scan cover them.

Local verification:

```bash
npm run check:external-quality-config
npm run check:review-bot-suppression
npm run check:semantic-duplication -- --changed-since origin/dev
npm run typecheck
npm run lint
npm run format:check
npm run gates:sonar
npm test
npm run arch:check
npm run arch:check:negative
```

## Hosted settings

### CodeRabbit

CodeRabbit uses the assertive profile, automatic `dev` review, incremental review on every push, no
auto-pause, and no excluded authors. Request-changes is enabled for emitted inline findings. Commit
status, general review status, pull-request-description summaries, code-writing features, web search,
cross-repository context, and post-merge features remain disabled.

### SonarCloud and Socket

SonarCloud is no longer required (ADR-0131 amendment 2026-11-21). Its full analysis and the
exact-SHA validator `scripts/check-sonar-main-quality-gate.mjs` run in `sonar-dev-analysis.yml` after
every green CI run of a `dev` push or dispatch, as a signal that gates no release (ADR-0131 amendment
2026-12-19); pull requests are held by `check:sonar-rules` and by the SonarCloud analysis of
their changed files with `scripts/check-sonar-pr-quality-gate.mjs` inside `ci` (ADR-0131 amendment
2026-12-05), supplemented by the local `gates:sonar` scan. Socket retains its two independently App-bound required contexts. Their current plan and
producer identities are checked during branch-protection audits; repository secrets, endpoints, and
finding bodies never enter committed evidence.

## Retired-provider evidence

The 2026-08-01 canary remains historical evidence in
[`quality-gate-canary-2026-08-01.md`](quality-gate-canary-2026-08-01.md). It proved:

- Greptile exhausted trial credits and omitted current-head review, so its availability could not
  carry merge authority.
- CodSpeed reported materially different regressions for unchanged benchmark inputs on shared
  runners, so its comparison could not carry performance merge authority.
- The remaining base-owned policy job checked hosted configuration rather than product quality and
  byte-pinned its own changeable workflow and scripts, producing the PR #2918 self-deadlock.

Both Apps were uninstalled by the owner on 2026-08-02. Repository artifacts and the obsolete
`CodSpeed policy` protected context were permanently removed by ADR-0169. They are not candidates for
automatic restoration.

## Promotion requirements

A future hosted producer requires a new ADR and a live canary proving all of the following before
installation or branch protection:

1. every eligible current head receives one attributable result without prompting;
2. successive updates prove stale success cannot satisfy a new head;
3. a deliberate defect fails and a repaired head succeeds;
4. cancellation, large diffs, bot authors, and service errors cannot falsely green evidence;
5. check name and producer App identity are stable and App-bindable;
6. plan limits, credits, or quota cannot pace required evidence; and
7. unchanged inputs cannot fail because execution provenance changed.

No payment workaround, popularity manipulation, dormant configuration, or speculative required
context is accepted.
