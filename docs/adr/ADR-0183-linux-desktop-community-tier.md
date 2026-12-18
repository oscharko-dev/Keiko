# ADR-0183: Linux desktop as a community tier without a parity commitment

## Status

Accepted (2026-11-12, owner decision recorded in PR #4375). D2 amended 2026-12-18 (#4851): the
`linux-x64` archive is no longer built or published.

Amends:

- [ADR-0121](ADR-0121-portable-managed-install-and-release-asset-update-authority.md): the release
  matrix is `windows-x64`, `macos-arm64` and `macos-x64` (D2, amended 2026-12-18).
- [ADR-0163](ADR-0163-self-contained-release-qualified-coding-runtime.md) D1: only `windows-x64`,
  `macos-arm64` and `macos-x64` are released and carry a parity commitment for new operating-system
  features.
- [ADR-0043](ADR-0043-enforced-execution-isolation.md): its Context sentence that the product must
  run on macOS, Linux and Windows is narrowed for new work by D3 below.

## Context

Keiko ships four release targets: `linux-x64`, `windows-x64`, `macos-arm64` and `macos-x64`. The
customers Keiko is built for work on macOS and Windows. Linux desktop users are a small group, and
no customer deployment depends on them.

Every feature that reaches into the operating system has needed a Linux implementation and Linux
qualification alongside the other two. Examples are process supervision, egress confinement, the
secure read helper, the credential store, native file dialogs, owner-private files, launcher and
update handoff. Each of those had to be designed, written, tested and qualified three times. The
Linux part was the one that no customer used.

The Linux archive itself is cheap to keep. Its stage-and-qualify job in `portable-assets.yml` runs
in parallel with the macOS and Windows jobs and adds about five minutes of runner time, not
wall-clock time.

Linux is also something other than a desktop target. It is the development and CI platform:
required CI runs on Linux runners, the gates container (`npm run gates:local`) is Linux, and
evidence such as the Editor release bundle is generated only on Linux. None of that changes.

## Decision

### D1 — Linux desktop is frozen as a community tier

The Linux desktop target keeps what it has today, with no parity commitment for what comes next:

- Existing Linux capabilities stay. Their existing tests and CI jobs stay required, and a red Linux
  job is fixed like any other red gate. Never ignore it, skip it or delete it to get green.
- Nothing promises that a new feature reaches Linux at the same time as macOS and Windows, or at
  all.
- A defect that occurs only on the Linux desktop is accepted as a community report and ranked below
  macOS and Windows work. A security defect keeps its normal severity on every platform.

### D2 — The `linux-x64` archive is no longer built or published (amended 2026-12-18, #4851)

The owner retired the archive on 2026-12-18: no customer used it, and the target audience runs
Windows and macOS. A stable release builds, qualifies, attests and publishes `windows-x64`,
`macos-arm64` and `macos-x64` only; `PORTABLE_RELEASE_TARGETS` in `scripts/portable-runtime.mjs` is
the one list every release consumer reads. `portable-assets.yml` has no Linux job. The tag's release
authority and approved-runtime-input checks that the Linux job carried run in its `release-inputs`
job, whose success `assemble` needs (#4810). The protected `portable-release-signing` environment, which only the
Linux release job entered, now gates the `release-inputs` job on a stable tag, so every protection
rule configured on it still gates `assemble`; that job requests no credential from it. A manual
dispatch and a dev rehearsal enter no environment. The released archives carry the Ed25519 release
signature that the publish job applies inside its protected `npm-publish` environment; Apple and
Microsoft platform signing stays optional.

`linux-x64` stays a known portable target: its runtime approvals, the staging tools and the secure-read
helper's Linux host qualification in CI stay, because the development lane builds and runs that
helper on Linux (D4). An installed Linux archive that asks for an update gets the explicit
`portable-target-unpublished` answer, logged on `update.install-mode.detected`, which points it to
the npm package; it never looks up a release that cannot carry its archive. The updater on Windows
and macOS already accepts a release with exactly the three archives.

Resuming Linux delivery means adding `linux-x64` back to the release list, restoring the Linux jobs
of `portable-assets.yml` from the #4851 change, and requalifying the archive. The dormant Linux
signing and qualification scripts are removed in a follow-up together with the code only they use.

Before the amendment, D2 kept the archive in the release matrix with all of its gates.

### D3 — New operating-system features are qualified on macOS and Windows only

A new or changed capability that depends on the operating system is designed, implemented and
qualified for macOS and Windows. Examples are process supervision, sandboxing and egress
confinement, credential and keychain storage, file ownership and permissions, native dialogs,
launcher, installer and update handoff, and platform runtime activation.

For Linux, such a capability takes one of two forms:

- it reuses an existing Linux implementation, so it costs no new Linux work; or
- it reports itself unavailable on Linux through the capability's existing closed disposition, and
  fails closed.

A Linux implementation the community contributes is welcome. It is reviewed under the same trust,
redaction and gate rules as any other change, but its qualification never blocks a macOS or Windows
delivery.

Platform-neutral work is not touched by this decision. That covers Chat, the Model Gateway,
connectors, Knowledge Pods, Memory and the UI, which keep running wherever the server runs, Linux
included.

### D4 — Linux stays authoritative as the development and CI platform

This ADR is about the Linux desktop product only. Required CI, the gates container,
Linux-generated evidence and Linux runners for platform-neutral tests keep their roles as defined in
[AGENTS.md](../../AGENTS.md) §3 and §9.

## Consequences

- New OS-level work needs two qualifications, not three. The saving comes in design and
  qualification time, not in CI minutes.
- Linux desktop users install Keiko from npm; there is no Linux download since #4851.
- Existing Linux code paths stay under their current tests, so a regression in what Linux already
  does is still caught.

## Alternatives rejected

- **Drop the Linux archive** (rejected 2026-11-12, adopted 2026-12-18 by D2's amendment). It saves
  little runner time and was never on the release's critical path, but it removes a release surface
  with its own signing lane, environment and failure modes that no customer used.
- **Keep full three-platform parity.** Every OS-level feature would still pay for a third platform
  that no customer uses.
- **Remove the Linux CI jobs.** That would turn the freeze into silent decay of capabilities Keiko
  already ships, and it would cut into the development platform as well.
