## Summary

What changed and why it matters for Keiko.

Refs #<issue_number>

## Scope

- In scope:
- Out of scope:

## Reuse and gap rationale

- [ ] Existing Keiko functionality was inspected first; this change reuses, extends, generalizes or consolidates it where practical, and adds no parallel workspace, graph, relationship, policy, evidence, memory, connector, workflow or UI subsystem.
- [ ] Any new implementation closes a capability gap documented in the linked issue.

```text
Reuse / gap rationale:
```

## Product impact

- [ ] UI or user workflow
- [ ] CLI or developer workflow
- [ ] Core generation engine
- [ ] Evidence, audit or compliance artifact
- [ ] Security or supply chain
- [ ] Packaging, release or npm publication
- [ ] Documentation or repository hygiene
- [ ] No user-facing behavior change

## Update impact

- [ ] Not release-impacting, or the release-impact catalog / issue metadata is updated and `npm run check:release-impact` passes.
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

- [ ] The minimum loop and every touched-area gate from [AGENTS.md §3](https://github.com/oscharko-dev/Keiko/blob/dev/AGENTS.md#3-the-green-bar--how-to-know-a-change-is-actually-done) ran green, the heavy ones once at the end (locally or in CI); commands and results are listed below.
- [ ] `npm run gates:sonar` ran locally on the complete diff and reported no finding ([local Sonar](https://github.com/oscharko-dev/Keiko/blob/dev/docs/qa/local-sonar.md)).
- [ ] Changed product runtime behavior leaves body-free Activity Log evidence through an existing log port, a test asserts its `op` / `correlationId` / `errorKind`, new operations are in the regenerated catalog and `npm run check:activity-log` passes ([AGENTS.md §8](https://github.com/oscharko-dev/Keiko/blob/dev/AGENTS.md#8-logging-is-part-of-every-change--and-the-first-thing-you-read-when-something-breaks)); or no product runtime behavior changed, stated below.
- [ ] UI text uses the i18n API with English and German entries and `npm run check:ui-i18n` passes; or no UI production source changed.
- [ ] Visible UI changes include light and dark screenshots (English and German where text changed) and update the surface's [design-system](https://github.com/oscharko-dev/Keiko/blob/dev/docs/design-system/design-agent.md) page; or nothing visible changed.
- [ ] The changed behavior is verified by tests or command output that fit the change (UI, CLI, core logic or documentation links).
- [ ] Security-sensitive changes were reviewed for trust boundaries, secrets, external calls and generated artifacts; supply-chain or package-surface changes were checked with the package, license, lockfile or SBOM gates.
- [ ] Every required GitHub check is green on the current head ([CONTRIBUTING.md › Pull requests](https://github.com/oscharko-dev/Keiko/blob/dev/CONTRIBUTING.md#pull-requests)).

```text
Local verification:
```

Not applicable, with reason:

-

## Delivery and integration

- [ ] The linked issue was on the board before work started, names its parent epic and is that epic's GitHub sub-issue (unless this PR updates an epic container directly), and its board fields follow [CONTRIBUTING.md › Delivery board](https://github.com/oscharko-dev/Keiko/blob/dev/CONTRIBUTING.md#delivery-board).
- [ ] Repairs stayed on this branch: no direct `dev` push, force-push, finding dismissal or required-gate bypass.
- [ ] Integration into `dev`, including arming native auto-merge, is done only by `oscharko` or `HendrikD2005` (or an agent acting under the owner account with the owner's explicit authorization) after the required checks settle on the exact head (ADR-0135).

## Review and closure

- [ ] The PR implements only the linked issue scope.
- [ ] Every push was reviewed independently before it was pushed, its hard blockers and every confirmed defect the change introduces were fixed first, its other findings are in the day's `Review follow-ups YYYY-MM-DD` issue with a severity, and its review note is on this PR ([AGENTS.md §11](https://github.com/oscharko-dev/Keiko/blob/dev/AGENTS.md)).
- [ ] Every review thread is resolved before merge, never without a reply, and only after the producing reviewer accepted one of two outcomes on the current head: an evidenced fix whose reply names the fix reference, or an evidenced refutation whose reply names the guard, line or call that disproves the finding. Temporary containment never resolves a finding ([review settlement](https://github.com/oscharko-dev/Keiko/blob/dev/docs/qa/review-settlement.md)); checks are repeated on the exact head after the latest change.
- [ ] The linked issue records the reuse, extension, generalization or new-gap rationale before closure.
- [ ] Acceptance criteria and closure evidence in the issue are updated only where evidence exists.
- [ ] `Resolves #<issue_number>` is used only when this PR should close the issue.

## Risk

- Risk level: `low | medium | high`, justified by blast radius and reversibility (not author identity).
- Most consequential failure and the check that would catch it:
- What the checks do not establish:

Risk sets review depth only; it does not change required checks or owner-only integration.

## Rollback

- Revert or disable procedure and the condition that triggers it:
- State, migration or compatibility constraints (or explicitly none):
- Verification after rollback:

## Learning

- Confirmed failure class and regression proof, if applicable:
- A new test or gate for the trap, or a dated line in [AGENTS.md §9](https://github.com/oscharko-dev/Keiko/blob/dev/AGENTS.md), or why no durable lesson is needed (routine success needs none):
