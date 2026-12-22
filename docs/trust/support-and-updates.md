# Support and security updates

## Supported versions

Keiko publishes one stable `1.x` line. Security fixes are released for the **latest published
`1.x` release only**; earlier releases receive no fixes. The table in [SECURITY.md](../../SECURITY.md)
is authoritative. Each release and its date are listed on
[GitHub Releases](https://github.com/oscharko-dev/Keiko/releases). Keiko releases often, so staying
on the latest release is the supported way to receive fixes.

## How vulnerabilities are handled

- Reports arrive privately through
  [private vulnerability reporting](https://github.com/oscharko-dev/Keiko/security/advisories/new),
  never through public issues.
- Keiko acknowledges a report within 3 business days and triages it within 7 business days.
- The fix is prepared on the private advisory and published before the details.
- Fixed vulnerabilities are published as
  [GitHub Security Advisories](https://github.com/oscharko-dev/Keiko/security/advisories) and named
  in the release notes.

To be notified, watch the repository on GitHub and choose **Releases** and **Security alerts**.

## How an update reaches you

- **In the app.** Keiko checks for a newer release when it starts (see
  [what leaves your machine](what-leaves-your-machine.md)) and shows what the release changes. A
  person decides whether to install it. Nothing installs in the background
  ([ADR-0099](../adr/ADR-0099-governed-in-app-updates-and-release-impact-contract.md)).
- **Managed installations.** IT can turn off installing from inside the app and roll out releases
  centrally ([administrator controls](administrator-controls.md)).

## How an update is verified

- **npm package.** An in-app update lets npm download the exact version from your configured registry
  and check it against the registry's integrity value. Keiko then checks that the package is the
  version you confirmed and carries the reviewed description of its changes. npm installs it beside
  the running version; Keiko switches at the next restart. If the new version does not start, Keiko
  goes back to the previous one, unless your data was already converted for the new version or the
  new version could not be stopped or moved away; Keiko then says so and stays on it. The package and its platform runtimes are published with npm registry signatures, which you can
  check separately. Releases published through the release workflow also carry Sigstore provenance
  attestations, so you can trace each package to the GitHub workflow run and commit that built it.
  A release published through the local recovery path has no provenance attestation
  ([release publishing](../release/release-publish-workflow.md#which-publish-path-a-release-uses)).
- **Portable, standalone and setup downloads.** Each release asset has a GitHub build provenance
  attestation. The portable updater installs a release only when its manifest carries a valid Keiko
  Ed25519 release signature, and checks the archive's SHA-256 digest and size before it replaces
  anything ([ADR-0121](../adr/ADR-0121-portable-managed-install-and-release-asset-update-authority.md)).

Copy-paste verification commands for every delivery form are being completed in
[#4754](https://github.com/oscharko-dev/Keiko/issues/4754). Platform code signing (Apple
notarization, Windows Authenticode) is not in place yet; see the [trust overview](README.md#status).
