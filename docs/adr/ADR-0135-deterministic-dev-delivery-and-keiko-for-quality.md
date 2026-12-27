# ADR-0135: Deterministic `dev` delivery and bounded quality gates

## Status

Accepted (maintainer decision, 2026-07-13); operationally amended after the 2026-07-14 liveness
incident; amended 2026-07-18 to adopt Qodo as the advisory review product in place of Gitar;
amended 2026-08-01 by ADR-0167 to retire Qodo/KFQ and adopt zero-cost autonomous gates; amended by
ADR-0168 for conditional CodeRabbit settlement; amended 2026-08-02 by ADR-0169 to retire
CodSpeed and Greptile and fix the protected set at ten checks; and amended 2026-08-02 by
[ADR-0170](ADR-0170-keiko-for-quality-as-an-external-reviewer.md), which reintroduces Keiko for
Quality as an external SHA-pinned reviewer and adds the bounded auto-merge arming interlock (D5)
to this decision's delivery rules; and amended 2026-09-03 so the PR Sonar check must analyze the
full candidate tree with the same cache posture as the `dev` push. The protected set is unchanged
by those amendments. Amended by owner decision on 2026-10-10: only the `oscharko` account may
authorize and execute `dev` integration, including native auto-merge (amended on 2026-12-04: the
`HendrikD2005` account may also integrate; amended on 2026-12-21: integration goes through native
auto-merge only, ADR-0178 D8); owner-authored PRs remain
possible without an additional approving review. Amended by owner decision on 2026-11-21 with the
ADR-0131 amendment of that date: SonarCloud leaves the protected set and the pull-request path, and
the full analysis runs on `dev` after integration.

## Amends

This decision narrowly amends the repository-delivery parts of
[ADR-0125](ADR-0125-governed-agent-docking-and-editor-changesets.md) and
[ADR-0129](ADR-0129-product-wide-authority-and-autonomy-model.md). Their product runtime authority,
workspace containment, sensitive-path, secret-exfiltration, evidence-redaction, budget,
deployment-ceiling, and authority-widening decisions remain unchanged.

For Keiko repository work targeting `dev`, this record requires integration authority to remain
with the repository owner account `oscharko` and, since 2026-12-04, the integrator account
`HendrikD2005`. Agents acting under that account operate within the
owner's explicit authorization. Contributor task acceptance grants implementation and PR maintenance
authority, not authority to merge into `dev` or enable its native auto-merge. No additional approving
review is required, so the owner can integrate owner-authored PRs through the same protected path.

This amendment is limited to Keiko's own contribution workflow: agents act on the assigned branch
and pull request, and GitHub branch protection performs repository integration. It does not amend
ADR-0087 or add native auto-merge scheduling to the Governed Merge Gateway that Keiko exposes to
end users for their target repositories.

Amended 2026-09-13 by [ADR-0176](ADR-0176-retire-keiko-for-quality.md), which retires Keiko for Quality and
removes the bounded auto-merge arming interlock ADR-0170 D5 added here. The file name
retains the historical `keiko-for-quality` slug; renaming it would break every ADR that
cites this decision.

## Context

Keiko epics are implemented by autonomous agents as large integration pull requests. Independent
quality products and repository gates provide technical evidence, while the owner retains final
integration authority over `dev`, the delivery branch. The owner decision of 2026-10-10 separates
contributor implementation authority from owner integration authority without introducing a
self-review requirement that would block owner-authored PRs.

A raw successful processing check is not sufficient. During the live PR #2357 probe, Gitar emitted
a successful check while its dashboard still reported an unresolved finding. The initial response
was an external app-bound aggregate intended to validate every producer and current-head result.

The attempted aggregate activation then exposed the opposite risk. PR #2398 could not integrate
because Gitar stopped emitting a check under plan pacing, a full mutation run remained active for
hours, hosted-runner performance jitter failed the otherwise green UI job, and `Keiko for Quality`
reported terminal failure while inputs were still missing or running. PR #2441 could not repair the
aggregate through the same protection path it controlled. A gate that cannot reliably produce a
bounded decision is not a safe required gate; it is a repository-wide availability failure.

## Decision

### D1 — Accepted work receives a bounded repository delivery envelope

Once a maintainer accepts a task or epic for autonomous delivery, the assigned agent may create
commits, push its non-`dev` branch, create or update its pull request, and repair attributable review
or CI findings without a separate per-action approval. The authority is limited to the accepted
issue scope, its branch and pull request, repository budgets, and the current delivery attempt.

For the `dev` target, only `oscharko` and `HendrikD2005` may execute a merge or enable native auto-merge. An agent
acting under that account requires the owner's explicit authorization. Contributors retain their
accepted implementation scope but cannot grant themselves integration authority. This restriction
does not change delivery authority for other target branches.

Direct pushes to `dev`, force pushes, history rewrites, unapproved gate bypasses, finding dismissal
for the purpose of obtaining green status, and authority widening remain denied. Work outside the
accepted scope requires a new or amended task authority.

### D2 — Every `dev` pull request is treated as a large epic integration

Every pull request targeting `dev` is reviewed as a potentially large, completed-epic integration,
regardless of observed file count. Executable production files, trust boundaries, migrations,
workflows, manifests, public contracts, and tests for critical behavior are reviewed before binary,
snapshot, lockfile, and generated evidence.

If a review product cannot inspect the complete executable and trust-boundary surface, it must
identify the unreviewed files. It must not issue a clean verdict by omission.

### D3 — Direct bounded checks own merge authority

Branch protection requires direct, exact-head checks whose producers are app-bound and whose
workloads are deterministic and bounded. The required set covers CI aggregation, action security,
CodeQL, build/SBOM/smoke, dependency review, UI functionality and accessibility, OSV, and Socket
Security. SonarQube Cloud left that set with the ADR-0131 amendment of 2026-11-21 (see below). Integration additionally requires owner authority under D1 and D6.
GitHub native auto-merge may integrate only after those checks succeed and every review conversation
is resolved.

Closed or unknown-state pull-request events do not emit the required `ci`, `ui` or
`Build, scan, SBOM, smoke` display names, even as skipped jobs. Those events use the distinct
`inactive PR - ...` namespace and remain excluded before candidate checkout. Admitted open-PR
and non-PR events retain their original names and strict checks. This matters because native
GitHub accepts skipped required checks and can attach closed-event checks to the feature head;
a later reopen or rerun must not turn that skip into positive candidate evidence. The static
name inventory recognizes only this exact reviewed lifecycle expression, not arbitrary dynamic
expressions. Product merge-readiness classification continues to block skipped checks separately.

No required check may depend on another required check to repair or publish itself. Missing or
pending required evidence remains blocking through GitHub's native semantics; it is never converted
to a terminal failure by a second aggregate.

An exact-head check is merge authority only when its analysis surface also represents the complete
candidate integration. In particular, the required Sonar run for a `dev` pull request disables the
target-branch sensor cache and proves full-project breadth from its own scanner log. A changed-files
or cache-restored PR analysis cannot authorize integration merely because the same workflow performs
a fresh scan after merge. This closes incident #3377, where an already-red `dev` was followed by a
green incremental PR verdict and another red post-merge scan.

The ADR-0131 amendment of 2026-11-21 retires that required Sonar run. The full-project scan needs a
bridge heap of about 10 GB beside the scanner engine on a 16 GB hosted runner, and its verdict
depended on the runner rather than on the change (#4481); splitting the TypeScript program was
measured and did not fit either. A pull request is now held by `check:sonar-rules` over its changed
files inside the required `ci`; the local `gates:sonar` scan supplements it, is the author's duty (AGENTS.md §3) and is no
pull-request check. Neither is represented as full-project merge evidence: the full analysis and its Banking Grade validator run once a night on
`dev` (ADR-0131 amendments 2026-12-19 and 2026-12-23), a finding there turns that workflow red and
raises a notice-board alarm, and the next pull request repairs it. The #3377 sequence is therefore
possible again and is accepted by the owner; the red nightly run is its signal.

The ADR-0131 amendment of 2026-12-05 narrows that gap: inside the required `ci`, `coverage-sonar`
runs the SonarCloud scanner over the files a pull request targeting `dev` changed, with the
scanner-warning check and the Banking Grade pull-request validator. It is changed-file evidence,
not full-project merge evidence; a finding in an unchanged file still surfaces on `dev` first.

The required `ci` aggregate also owns native secure-read qualification on Linux x64, Windows x64,
macOS arm64, and macOS x64. Each leg freshly compiles the product helper and executes the same
normal-read, platform-denial, and bounded-load fixture used by portable artifact staging. It does
not substitute a simulated helper or duplicate the product request encoder. A failed, cancelled,
missing, or unexpectedly skipped leg blocks integration. This closes the post-merge incident on
PR #3895: the portable fixture still sent the retired 64 KiB request cap while the current native
helper required 1 MiB, and a mock that ignored the cap left the PR green. Portable archive staging,
signing, and attestation remain separate release proofs; those later proofs cannot stand in for
pre-merge execution of the native protocol.

In every run, a dispatched one included (ADR-0134 D3, amended 2026-12-22), every full-tree CI lane
checks out the workflow run's immutable `github.sha`, never the moving `refs/pull/<number>/merge`
name or a branch. Immediately after the trusted checkout
and Node setup, and before executing another repository command, each lane's direct consistency
script verifies that a pull-request checkout is clean and is a two-parent merge commit whose first
parent is the event's exact base SHA and whose second parent is its exact head SHA. Because the
candidate also controls the workflow and script, this assertion is not represented as an independent
trust boundary;
workflow review, CODEOWNERS, branch protection, and exact-current-head required checks own that
boundary. Repository branch protection keeps strict status checks enabled, so a concurrent `dev`
integration invalidates the old candidate and GitHub must produce and check a new one. Agent
instructions to inspect `dev` after their own merge are not a substitute for this pre-merge
invariant.

### D4 — Availability and runtime bounds are quality properties

A service or workflow can be required only if it emits a current-head check for every eligible pull
request without plan pacing, manual prompting, or a mutable dashboard contract. A required workflow
must also have a repository-owned timeout appropriate to the pull-request feedback loop.

Shared hosted-runner performance measurements are release evidence, not pull-request merge
evidence. They run with the documented ten-sample protocol after merge or on explicit release
lanes. Pull requests still require UI build, typecheck, lint, coverage and accessibility tests,
smoke E2E, editor E2E, package surface, and deterministic budget checks.

### D5 — Historical Qodo/KFQ topology (superseded)

The Qodo and Keiko for Quality topology below is retained only as historical decision context.
[ADR-0167](ADR-0167-zero-cost-autonomous-quality-gates.md) retires both products and replaces this
section's Qodo/KFQ activation state with repository-owned OSS gates. ADR-0169 retires CodSpeed and
Greptile. [ADR-0168](ADR-0168-quota-tolerant-review-settlement.md) continues to own CodeRabbit
settlement: it has no required provider status, while every emitted inline finding blocks until its
conversation is resolved.

The remainder of this D5 subsection describes the topology at the time of the original decision. It
is not current operating guidance, cannot satisfy branch protection, and must not be used to restore
any retired producer.

Qodo Code Review is the advisory review product. It is comment-only: it posts a single summary
review comment — the Bugs, Rule violations, and Requirement gaps counts — updated in place per head,
and never a check-run or a merge-authority approval. `Keiko for Quality` reads that comment, verifies
the producing GitHub App id on it (`performed_via_github_app`), and binds it to the head SHA embedded
in the comment body; missing, wrong-head, wrong-producer, or unparseable review evidence is treated
as absent. Qodo replaces Gitar, whose check-run once reported success while an unresolved finding
remained; Gitar stays installed and advisory only until Qodo proves green on live pull requests, then
is retired, and the swap changes no required check. `Keiko for Quality` may run as an advisory
external aggregate but remains non-required; its check and dashboard are not merge authority. Either
product may become required only after a live availability probe proves current-head emission,
bounded settlement, stable machine-readable evidence, and a failure mode that cannot deadlock its own
repair path.

Full mutation testing remains strict but runs daily and through explicit dispatch. Focused mutation
is a pre-publication tool for critical changes when its scope is tractable. The synchronous PR path
instead requires deterministic coverage ratchets, changed-file SonarJS rules, architecture and sandbox
gates, security scans, and affected behavior/E2E tests. Mutation debt may never be hidden or lowered
to obtain green status.

### D6 — The owner controls protected `dev` integration

Only the repository owner account `oscharko` and the integrator account `HendrikD2005` may merge into
`dev` or enable GitHub native auto-merge for that target. Agents acting under that account operate within the owner's explicit authorization.
The branch restriction admits that user alone, with no team, App, or pull-request bypass allowance;
the existing required checks, administrator enforcement, signature, linear-history and resolved
conversation requirements remain enforced. No additional approving review or required code-owner
review is introduced, so owner-authored PRs remain possible. Only `oscharko` may dismiss blocking
reviews; changed reviewed content invalidates prior approvals.

After the direct required checks succeed on the exact current head and every review conversation
is resolved, the owner may execute the signed squash merge or authorize GitHub to execute it through
native auto-merge. The platform records the normal GitHub audit trail. Green checks alone never
authorize a contributor to integrate into `dev`.

### D7 — Maintainer break-glass restores the gate control plane only

An owner may explicitly authorize a temporary branch-protection repair when a required check is
proven unavailable, unbounded, or self-deadlocked. The recovery must preserve the independent direct
security and product-quality checks, record the exact removed context and incident evidence, and
land the durable workflow and policy correction through a normal pull request. Break-glass does not
authorize direct pushes to `dev`, force pushes, finding dismissal, or acceptance of an
uninvestigated product failure.

## Consequences

- The owner retains `dev` integration authority; contributor task acceptance does not grant it.
- Owner-authored PRs remain possible without an impossible self-approval requirement.
- Agents can iterate until deterministic direct gates are green without human intervention.
- External review and aggregate products can add evidence without becoming single points of
  repository-wide liveness failure.
- Full mutation and performance evidence remain strict on lanes whose runtime and environment fit
  those measurements.
- A blocked direct quality check leaves the PR open and red; an unavailable orchestration product
  does not masquerade as a product defect.
- Adding an external review product to branch protection requires explicit live availability and
  negative/positive activation evidence.
- ADR-0167 retires the historical Qodo/KFQ path; ADR-0168 owns current CodeRabbit settlement; and
  ADR-0169 retires CodSpeed and Greptile. No retired producer can satisfy a current gate.

## References

- [Autonomous quality-gate policy](../qa/autonomous-quality-gates.md)
- [Review standards](../qa/review-standards.md)
- [ADR-0167 zero-cost autonomous quality gates](ADR-0167-zero-cost-autonomous-quality-gates.md)
- [ADR-0168 quota-tolerant review settlement](ADR-0168-quota-tolerant-review-settlement.md)
- [ADR-0169 retire CodSpeed and Greptile](ADR-0169-retire-codspeed-and-greptile.md)
- [Mutation testing policy](../qa/mutation-testing.md)
- [ADR-0125](ADR-0125-governed-agent-docking-and-editor-changesets.md)
- [ADR-0129](ADR-0129-product-wide-authority-and-autonomy-model.md)
