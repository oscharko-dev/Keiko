## Summary

Describe what changed and why it matters for Keiko.

Refs #<issue_number>

## Scope

- In scope:
- Out of scope:

## Reuse And No-Duplication

- [ ] Existing Keiko functionality was inspected before implementation.
- [ ] This PR reuses, extends, generalizes, or consolidates existing functionality where practical.
- [ ] Any new implementation is limited to a documented capability gap in the linked issue.
- [ ] This PR does not introduce a parallel workspace, graph, relationship, policy, evidence, memory, connector, workflow, or UI subsystem where an existing subsystem can be extended.
- [ ] Refactoring or consolidation was considered when existing functionality was close but not shaped for this change.

## Delivery Board

- [ ] Linked issue is in the public `Keiko Product Delivery` project.
- [ ] Linked issue has a valid `Parent Epic: #<epic_number>` unless this PR updates an epic container directly.
- [ ] Linked issue is attached as a GitHub sub-issue of its parent epic so it appears in the correct board swimlane.
- [ ] Parent epic is on the board with `Classification: Epic`, `Status: Open Epics`, and priority/order set for top-to-bottom implementation sequencing.
- [ ] Linked task/card issue is on the board with `Classification: Task`, `Status: In Progress` while active, inherited or explicit `Priority`, and `Human Review Required: No`.
- [ ] Project `Status` is `In Progress` while work is active, or `Done` only after merge and closure evidence.
- [ ] Project `Workflow State` is `PR Open` while deterministic gates or repairs are active.
- [ ] `Owner / Agent`, `Branch`, `Pull Request`, and `Human Review Required` are filled.
- [ ] Issue label remains `status: in progress` until verified auto-merge, then becomes `status: done`.
- [ ] Autonomous repair stayed on the PR branch; no direct `dev` push, force-push, finding dismissal, or required-gate bypass occurred.
- [ ] Integration into `dev`, including native auto-merge arming, is authorized and executed only by `oscharko`, `HendrikD2005`, or an agent acting under the owner account within the owner's explicit authorization; the ADR-0135 direct required checks must also settle.

## Product Impact

- [ ] UI or user workflow
- [ ] UI text uses the i18n API and includes English and German catalog entries.
- [ ] CLI or developer workflow
- [ ] Core generation engine
- [ ] Evidence, audit, or compliance artifact
- [ ] Security or supply chain
- [ ] Packaging, release, or npm publication
- [ ] Documentation or repository hygiene
- [ ] No user-facing behavior change

## Update Impact

- [ ] Not release-impacting.
- [ ] Release-impact catalog or issue metadata updated.
- Release-note category: `critical-security | update-notes | state-or-compatibility-changes | new-additions | improvements | fixes | ui-polish | internal-only`.
- Priority: `critical | high | normal | low | internal`.
- User-visible change:
- Release-note bullet:
- Supported-from versions:
- Affected state stores:
- User action required and remediation:
- Internal-only rationale, if applicable:
- Release-owner review evidence:

## Verification

Required:

- [ ] `npm run gates:sonar` was run on this diff and reported no finding. It is the only local run
      that sees the SonarJS rules `eslint-plugin-sonarjs` does not ship, and the `Coverage and
SonarCloud` job demands zero unresolved issues — see [`docs/qa/local-sonar.md`](../docs/qa/local-sonar.md).
- [ ] Required GitHub checks pass before merge.
- [ ] `npm run check:ui-i18n` passes, or no UI production source changed.
- [ ] Local verification commands or rationale are listed below.
- [ ] Reuse/extension/generalization evidence or gap rationale is listed below.
- [ ] The added or changed behaviour leaves body-free evidence in the activity log through an
      existing log port (AGENTS.md §8), the emitted `op` / `correlationId` / `errorKind` are asserted
      by a test, any new `op` is in the regenerated catalog, and `npm run check:activity-log`
      passes — or this change touches no product
      runtime behaviour (repository tooling under `scripts/`, docs, or test-only), and that is
      stated below.

Local verification:

```text

```

Reuse / gap rationale:

```text

```

Select only what applies:

- [ ] UI behavior manually verified or covered by tests.
- [ ] CLI behavior verified with command output or tests.
- [ ] Core logic covered by unit, integration, property, or fixture tests.
- [ ] Security-sensitive change reviewed for trust boundaries, secrets, external calls, and generated artifacts.
- [ ] Supply-chain or package-surface change verified with package, license, lockfile, SBOM, or npm dry-run checks.
- [ ] Documentation or Markdown change verified by the repository link check or a targeted local equivalent.
- [ ] Release-impacting change verified with `npm run check:release-impact` or an explicit rationale.
- [ ] Not applicable items are explained below.

Not applicable rationale:

-

## Review And Closure

- [ ] The PR implements only the linked issue scope.
- [ ] Actionable review findings are fixed or explicitly dispositioned.
- [ ] Unresolved review threads are resolved before merge.
- [ ] Checks are repeated after the latest pushed fix.
- [ ] Issue acceptance criteria and closure evidence are updated only where evidence exists.
- [ ] The linked issue records reuse, extension, generalization, or new-gap rationale before closure.
- [ ] Delivery board status is updated while deterministic gates run and after verified auto-merge.
- [ ] Use `Resolves #<issue_number>` only when this PR should close the issue.

## Risk Notes

List compatibility, migration, security, data, auditability, release, or operational risks.

- Risk level: `low | medium | high`, justified by blast radius and reversibility (not author identity).
- Most consequential failure and the check that would catch it:
- What the checks do not establish:

Risk describes review depth only; it does not change required checks or owner-only integration.

## Rollback

- Revert/disable procedure and the condition that triggers it:
- State, migration or compatibility constraints (or explicitly none):
- Verification after rollback:

## Learning

- Confirmed failure class and regression proof, if applicable:
- Relevant [EXPERIENCE.md](../EXPERIENCE.md) entry updated, or why no durable lesson is needed:

Do not add an experience entry for routine success or unverified hypotheses.
