# Contributing to Keiko

Keiko is open source under the [Apache License 2.0](LICENSE): anyone may use, study, fork and
redistribute it under that license. Its development is maintainer-led. A small team, the owner and
the maintainers the owner has appointed, plans, writes, reviews and integrates the code, so that
every change gets the full review described below.

## What we accept from outside the team

We are glad you use Keiko, and we want to save you effort that cannot lead anywhere. Please read
this before you invest time.

- **Bug reports are welcome.** Report a genuine defect through the
  [bug report form](https://github.com/oscharko-dev/Keiko/issues/new?template=user_finding.yml), or, without a GitHub account, through
  the [account-free form](docs/user-finding-report.md).
- **Other issues are closed.** Feature requests, epics, tasks and any issue that is not a genuine
  bug report are closed without further action. The epic and task forms are for the team's own
  planning. Questions about using Keiko belong in
  [Discussions](https://github.com/oscharko-dev/Keiko/discussions); a discussion carries no
  commitment to build anything.
- **Unsolicited pull requests are closed without merge.** Keiko does not take code from outside
  the team, so please do not build a feature or fix in the expectation that it will be merged.
- **Joining the team is by invitation.** The owner decides who becomes a contributor. Code
  contributions are accepted only from people the owner has approved beforehand, and only for the
  issues or areas named in that approval. Approved contributors work from an issue that the team
  opened or assigned on the delivery board and follow this guide and [AGENTS.md](AGENTS.md),
  including the independent review before every push ([AGENTS.md §11](AGENTS.md)).
- **Security reports stay private.** Never report a suspected vulnerability in a public issue,
  discussion or pull request; use the private channel in [SECURITY.md](SECURITY.md).

## How we work

Keiko is built to a production-ready, enterprise quality bar: strict TypeScript (no `any`), tested behavior,
minimal runtime dependencies, and reviewable, evidence-backed changes. The architecture and release constraints
are recorded in the [Architecture Decision Records](docs/adr/); read the current decisions before opening a pull request.
Working, clean, secure, verified code is authoritative. ADRs are architectural guardrails and
memory, not executable truth: if a repair exposes outdated, contradictory, or unsafe ADR text, fix
the code and update the affected ADR sections together. Do not preserve a defect merely because an
ADR recorded it, and do not create a new ADR merely to correct existing text.

No change is pushed before a reviewer who did not write it has checked it against the whole system,
not only the diff. Hard blockers and every confirmed defect the change itself introduces are fixed
before the push; every other finding goes, with a severity, into the day's `Review follow-ups
YYYY-MM-DD` issue, and each push gets a review note on its pull request. Development sprints
alternate with consolidation periods in which the team works off those follow-ups. [AGENTS.md
§11](AGENTS.md) is the authoritative text of these rules.

## Small, verifiable changes

Agree on the observable outcome and acceptance evidence before implementation. A PR carries 130 to
200 changed files and may combine topics ([AGENTS.md §11](AGENTS.md)); keep each topic in its own
commits so a failed experiment can be reverted without undoing unrelated work. Use the existing
gates to verify the actual changed behavior and report command, result, environment and
limitations in the PR.

Repository traps are in [AGENTS.md §9](AGENTS.md). Review follows the existing
[review standards](docs/qa/review-standards.md) and
[settlement rules](docs/qa/review-settlement.md). Risk determines investigation depth, never
permission to skip required checks or the owner's integration authorization. Use deeper boundary
analysis for authorization, persistence, migrations, updater, supply-chain and workflow changes.

## Dependency updates

Dependabot opens pull requests for security updates only; routine version updates are switched off in
[`.github/dependabot.yml`](.github/dependabot.yml). About once a month a maintainer collects the
version updates of npm packages and pinned GitHub Actions in one pull request, which passes the same
checks as every other change. GitHub raises no Dependabot alert for an action pinned to a commit SHA,
so its security pull requests cover npm packages only and a fixed action arrives through this
collection. The `ignore` entries of that file name what stays held back and why, and
`github/codeql-action/init` and `/analyze` always move together.

## Local development and feature contracts

Setup, the local gate loop and the touched-area gates are in [AGENTS.md §2 and §3](AGENTS.md).
Changes to product runtime behaviour ship body-free Activity Log evidence and pass
`npm run check:activity-log` ([AGENTS.md §8](AGENTS.md)).

The detailed contracts of individual features (update trust, folder packages, content redaction,
Activity Log runtime notes, platform tiers, Coding modes, support reports, Files and Editor, managed
MCP providers) are in [`docs/feature-contracts.md`](docs/feature-contracts.md). Read the section
for the area you change.

## Delivery board

Planned work is tracked on the public `Keiko Product Delivery` project; every issue is added to it
before work starts. The issue forms and the pull request template point here instead of repeating
these rules.

- **Structure.** An epic is a coordination container; executable work lives in child issues created
  from the Feature / Task form, never as free-form issues. Every child names its epic in the form's
  Parent Epic field (a free-form body starts with `Parent Epic: #<number>`) and is linked as a
  GitHub sub-issue of that epic, not only referenced in its body, so the board renders the epic as
  a swimlane. Children are ordered under the epic as in its Required Implementation Order; follow-up issues
  join as sub-issues in the right place or move to another epic with a stated reason.
- **Fields before autonomous delivery.** An epic: `Classification: Epic`, `Status: Open Epics`,
  `Workflow State: Triaged`, `Priority: P0 Now | P1 Next | P2 Later | P3 Backlog`, positioned so
  open epics read top to bottom in delivery order. A child: `Classification: Task`,
  `Status: Open Issues`, `Workflow State: New` or `Triaged`, inherited or explicit `Priority`. Both:
  `Human Review Required: No`.
- **Lifecycle.** `Workflow State` is one of `New`, `Triaged`, `In Progress`, `PR Open`, `Blocked`,
  `Waiting for User` or `Done`. When work starts, set the label `status: in progress`, set `Status`
  and `Workflow State` to `In Progress`, and fill `Owner / Agent` and `Branch`. When the pull
  request opens, set `Workflow State` to `PR Open` and fill `Pull Request`; it stays there, with the
  label `status: in progress`, while review findings or gates settle. Only after merge and closure
  evidence does the label become `status: done` and `Status` and `Workflow State` become `Done`.
- **User findings** start as `Status: Open Issues`, `Workflow State: New`, label `status: new`.
  Maintainers add the release-impact triage block, as a comment or in the issue body, when they
  confirm the defect
  ([release-impact runbook](docs/release/release-impact-runbook.md)).
- **Closure.** An issue stays open until its implementation is merged, its review findings are
  settled and its closure evidence is recorded; an epic stays open until every child is closed.

## Pull requests

All required status checks must pass on the current pull-request head before a change can merge into
`dev`. The stable app-bound set is the nine checks below:

1. `ci`
2. `workflow hygiene`
3. `Analyze (actions)`
4. `Analyze (javascript-typescript)`
5. `Build, scan, SBOM, smoke`
6. `Review dependency diff (dev/main)`
7. `ui`
8. `Socket Security: Project Report`
9. `Socket Security: Pull Request Alerts`

The full SonarCloud analysis is not a pull-request check (ADR-0131, amended 2026-11-21). It needs
most of a hosted runner's memory, and its verdict depended on the runner rather than on the change.
A pull request targeting `dev` is held by these checks inside the required `ci`: the
`SonarJS rules on the changed files` step of Core quality, the `SonarJS rules after a rule engine
change` job (every source file, only when the pull request changes the rule engine), and the SonarCloud analysis of its
changed files in `coverage-sonar` (ADR-0131, amended 2026-12-05), which fails on a finding, on a
scanner warning and on the Banking Grade gate, and is skipped only for a Dependabot or fork pull
request (GitHub gives those no SonarCloud credential) and when every changed file is excluded in
`sonar-project.properties`. The `Sonar early signal` job reports minutes into the run: SonarCloud's
open issues for the changed files, or, for fork, Dependabot and hotfix pull requests, the local
analyzer's findings on new lines. It is advisory, and only `coverage-sonar` decides. The local scan (`npm run gates:sonar`, run once at the end of a pull
request) adds the analyzer rules the plugin does not ship. The optional `.githooks/pre-push` hook
from `node scripts/install-git-hooks.mjs` runs it on every push; each run needs Docker and several
minutes, so do not use it on a shared or busy machine. The scan is a local check that no workflow
enforces, so it never stands in for the CI step.
The full analysis runs in `sonar-dev-analysis.yml` once a night on the newest green `dev` run, never
after a merge; a finding there turns that workflow red and is repaired by the next pull request. It is red
for any open issue in the whole project, not only in new code. It is a signal and gates no release
(ADR-0131, amended 2026-12-19 and 2026-12-24).

`workflow hygiene` runs actionlint, the pinned-SHA verification, zizmor and the OSV lockfile scan as
one context (ADR-0159); the tools, pinned versions and rule sets are unchanged. It also runs the
repository-owned `check:zizmor-anchors` ahead of zizmor, so a line anchor that drifted out of
`.github/zizmor.yml` reports as itself rather than as the finding it silently stopped suppressing. The hosted contexts
and their bounded zero-cost eligibility are recorded in
[`docs/qa/external-quality-gates.md`](docs/qa/external-quality-gates.md).

The required matrix measures a change once. `dev` is protected with linear history and signed
squash merges of up-to-date heads, so the integration commit carries a new sha and the identical
tree sha as the pull-request head the matrix already proved green. The `dev` run resolves that
before any gate starts and reuses that verdict rather than re-measuring identical bytes
([ADR-0178](docs/adr/ADR-0178-reuse-proven-tree-evidence-on-integration-runs.md)). Reuse requires
the merge commit to be that pull request's exact `merge_commit_sha`, the trees to match, a completed
successful `pull_request` run on that head, and that run to have executed every skipped job; any
other outcome runs the full matrix, and the `ci` aggregate still fails closed. The SonarCloud
analysis of `dev` runs once a night, in `sonar-dev-analysis.yml`, over the coverage the newest green
`dev` run merged, so that SonarCloud's branch history stays current (ADR-0178 D1, ADR-0131, amended
2026-12-23). It is a signal and gates no release. Editing a workflow
changes the tree, so CI changes always measure themselves.

The candidate matrix admits PR events only while their payload state is `open`. Editing the title or
the description does not start it: `workflow hygiene` judges the text in under a minute, and the
other required checks keep their results. After a change of the base branch to one these gates
protect, `workflow hygiene` stays red until CI has measured the new base: push, or close and reopen
the PR. Going back to the measured base clears it too. Marking a draft ready starts no CI: a draft is
measured like every other PR (ADR-0178 D6).
Closed/merged metadata edits judge nothing, because GitHub would check out the signed squash commit
with the obsolete PR base/head. Merge groups, protected pushes and manual dispatch retain their
existing paths (ADR-0139 D4).

Only the repository owner account `oscharko` and the integrator account `HendrikD2005` may authorize
and execute a merge into `dev`, including
enabling GitHub native auto-merge. Agents acting under that account operate within the owner's
explicit authorization. Integration goes through native auto-merge only, never a manual merge of a
head whose required checks have not concluded: `dev` reuses the pull request's proof of the
identical tree only when that run completed green, and the release reuses it for its required
checks (ADR-0178 D8). A head merged early leaves no proof, so `dev` runs the full matrix and the
release waits for it (Keiko 1.7.2: more than 60 minutes). Contributors may prepare PRs and repair findings, but accepting their task
does not grant integration authority. No additional approving review is required, so owner-authored
PRs remain possible. Required checks must succeed on the exact current head and every review
conversation must be resolved before integration. Only `oscharko` may dismiss blocking reviews;
approvals become stale when the reviewed changes change. These restrictions are scoped to `dev`.
CodeRabbit reviews every pull request targeting `dev` and every subsequent push with no
auto-pause. Its status is not required because quota can omit a current-head review. When CodeRabbit
does emit an inline finding, GitHub's required conversation-resolution rule blocks merge until its
conversation is resolved. Policy additionally requires the underlying defect to be repaired, or the finding refuted with
evidence that CodeRabbit accepts on the current head; a resolved conversation alone does not prove the repair.

`.github/CODEOWNERS` intentionally stays a single flat `* @oscharko` rule. Required code-owner
reviews remain disabled to avoid blocking owner-authored PRs; the branch restriction to the two
integrating accounts controls who may integrate into `dev`.

The hosted performance dashboard and quota-paced reviewer evaluated in ADR-0169 are retired.
Neither has repository configuration, an installed App, a workflow, or a protected context.
Deterministic bundle, latency, retrieval, and performance gates inside `ci` retain merge authority.
No payment method, finding dismissal, or gate bypass is an accepted repair path.

Keiko for Quality is retired by
[ADR-0176](docs/adr/ADR-0176-retire-keiko-for-quality.md). It has no workflow, review profile,
repository variable, credential consumer, or protected context in this repository.

Qodo is retired by
[ADR-0167](docs/adr/ADR-0167-zero-cost-autonomous-quality-gates.md); it is not Sonar evidence.
Sonar is enforced on pull requests by the SonarJS rule step and the SonarCloud analysis of the
changed files inside `ci`, supplemented by the local `npm run gates:sonar` scan, and in full on `dev`
after integration. Full mutation runs daily/on demand and reference-machine performance evidence runs
outside the pull-request critical path. Fast semantic-duplication, secret, coverage, static-analysis,
and deterministic performance proxies run in parallel on pull requests. Thresholds and operational details are
in [`docs/qa/autonomous-quality-gates.md`](docs/qa/autonomous-quality-gates.md) and
[`docs/qa/external-quality-gates.md`](docs/qa/external-quality-gates.md).

The rationale for the package architecture, workspace gate, bundled publish model, and 0.2.0 baseline is recorded in
[ADR-0019](docs/adr/ADR-0019-modular-package-architecture.md),
[ADR-0020](docs/adr/ADR-0020-workspace-tooling-and-architecture-gate.md),
[ADR-0021](docs/adr/ADR-0021-publish-strategy-bundled-monorepo-product.md), and
[ADR-0025](docs/adr/ADR-0025-forward-only-0-2-0-modular-baseline.md).

UI-facing features must use the existing i18n API instead of hard-coded user-visible strings. Every
new or changed string lands in English and German together, in the one catalog its component reads:
the shared `packages/keiko-ui/src/lib/i18n-messages.en.ts` / `.de.ts` pair, the optional-widget pair
`i18n-messages.optional.en.ts` / `.de.ts`, or a feature catalog next to the component
(`*-i18n.en.ts` / `*-i18n.de.ts`, a single-file `*-i18n.ts`, or `*-i18n.messages.json` with both
languages per key, such as the Settings catalog). Never copy a key into a second catalog. Pull
request CI runs `npm run check:ui-i18n` to enforce this guard before review and merge.

Version numbers, the release train, the release criteria and the changelog follow the
[release policy](docs/release/release-policy.md). From 1.6.0 on, every release has a curated,
user-facing entry in the root `CHANGELOG.md`, and its GitHub Release uses the same text; earlier
release notes stay in GitHub Releases.

## Troubleshooting documentation

Operator-facing failure modes live in [`docs/troubleshooting/README.md`](docs/troubleshooting/README.md).
When adding a new entry, copy [`docs/troubleshooting/_template.md`](docs/troubleshooting/_template.md)
and follow the **Symptom**, **Root Cause**, **Diagnostic Steps**, and
**Resolution** structure. Do not include API keys, customer data,
internal endpoints, or unredacted log lines in examples.
