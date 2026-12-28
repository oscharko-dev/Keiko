# Portable Launch And Setup Guide

This guide covers archive-first portable installation, managed setup, and platform-neutral Keiko
release trust. Apple and Microsoft platform signatures are optional defense in depth; they are not
required for installation or updating. Native smoke or parser tests alone are not proof of the
complete built-in update.

For the Linux community tier, use the [npm installation guide](../install-with-npm.md).
The portable download and update journey below applies to Windows and macOS.

## Primary User Journey

The normal user path is intentionally simple:

1. On Windows, download and open `keiko-windows-x64-setup.exe`. On macOS, download the ZIP for
   Apple silicon or Intel from the public GitHub Release.
2. On macOS, extract the ZIP and open `Keiko.app`. The Windows setup companion installs and
   launches the reviewed Windows portable ZIP automatically.
3. On macOS, approve the one-time Gatekeeper dialog (**System Settings → Privacy & Security → Open
   Anyway**). Application startup does not wait for Endpoint Security activation: an unsigned install
   launches without it (ADR-0163 D9). Only the optional Endpoint Security Coding backend keeps its own
   signing and activation requirements; application startup does not qualify it.
4. Keiko continues automatically after the required approval and opens its local UI.
5. Start Keiko afterward from the same app surface, Windows Search, the Start menu, Finder, or
   Spotlight.

The primary path does not ask users to install Node.js, install npm, run a package manager, type
terminal commands, restart by hand, manually verify the running version, or use the browser's
`Install Keiko` / PWA shortcut action. Browser-managed PWA installation is not a product install
path for portable delivery; see
[ADR-0122](../adr/ADR-0122-portable-first-browser-install-suppression.md).

A workplace where nothing may be installed uses the
[standalone folder package](standalone-folder-package.md) instead: the same payload, started in
place without managed setup (ADR-0121 D9).

## Platform Artifacts

Every stable portable release provides three platform archives and the Windows setup companion.
Releases before 2026-12-18 also carried `keiko-linux-x64.zip` for `linux-x64`.
See [ADR-0183 D2](../adr/ADR-0183-linux-desktop-community-tier.md#d2--the-linux-x64-archive-is-no-longer-built-or-published-amended-2026-12-18-4851).

| Platform target | Download asset          | Primary launcher |
| --------------- | ----------------------- | ---------------- |
| `windows-x64`   | `keiko-windows-x64.zip` | `Keiko.exe`      |
| `macos-arm64`   | `keiko-macos-arm64.zip` | `Keiko.app`      |
| `macos-x64`     | `keiko-macos-x64.zip`   | `Keiko.app`      |

An unsigned evaluation build asks for one confirmation on first launch. On Windows, SmartScreen
offers it under **More info → Run anyway**. On macOS, use **Open Anyway** in **System Settings →
Privacy & Security**. A machine with Smart App Control offers no such step (see
[Smart App Control](../troubleshooting/portable-launch-setup.md#smart-app-control)), and a managed
SmartScreen policy can remove it; ask your administrator.

`keiko-windows-x64-setup.exe` is the companion install surface for the Windows ZIP. The protected
Keiko release manifest signature covers the exact bytes of the companion, including unsigned builds.
Users who need the archive-first fallback may still download, extract, and open
`keiko-windows-x64.zip`; both paths delegate managed installation to the same attested portable
lifecycle. Reopening setup validates and launches an existing managed installation without
replacing it. Governed in-app update remains the upgrade path.

For workplaces that may not install anything, every stable `latest` release also carries the
[standalone folder package](standalone-folder-package.md#download-from-a-release) of each released
target (`keiko-<target>.standalone.zip`). It is a download for people, not an update input.

macOS arm64 and macOS x64 have the same release-blocking importance. A release is not
portable-complete when either macOS architecture is missing or not covered by the same digest,
provenance, release-trust, and launch/setup verification.

### Verifying a downloaded artifact

Every stable release archive and its SBOM (`<platform-target>-sbom.cdx.json`, also published as a
release asset) carry a GitHub Artifact Attestation in addition to Keiko's bundled Ed25519 release
trust. An operator can verify a downloaded file independently with the
[GitHub CLI](https://cli.github.com/):

```console
TAG=v<version>
SIGNER=oscharko-dev/Keiko/.github/workflows/portable-assets.yml
gh attestation verify keiko-windows-x64.zip --repo oscharko-dev/Keiko --signer-workflow "$SIGNER" --source-ref "refs/tags/$TAG"
gh attestation verify keiko-windows-x64-setup.exe --repo oscharko-dev/Keiko --signer-workflow "$SIGNER" --source-ref "refs/tags/$TAG"
gh attestation verify windows-x64-sbom.cdx.json --repo oscharko-dev/Keiko --signer-workflow "$SIGNER" --source-ref "refs/tags/$TAG"
```

Set `TAG` to the release you downloaded. A successful verification proves the file was built by the
`portable-assets` workflow for that stable tag, at the recorded commit, without needing to trust
anything other than GitHub's Sigstore-backed attestation service. Keep both bindings: without them
the command also accepts an attestation from any other workflow or ref of the repository, including
the `dev` release rehearsal, whose archives are never published. This is independent of, and in
addition to, the manifest signature Keiko verifies automatically (see
[ADR-0121](../adr/ADR-0121-portable-managed-install-and-release-asset-update-authority.md#d8--release-archives-and-sboms-carry-independently-verifiable-github-artifact-attestations)).
Attestation verification is optional; it is not part of the managed setup journey below.

## Managed Setup

The first launch is a bootstrap launch. It validates the payload, copies Keiko into a stable
target-specific managed install root, creates native app registration, and records a content-free
install attestation under the local Keiko state root.

See [Managed Install Layout](portable-runtime-artifact-contract.md#managed-install-layout) in the
Portable Runtime Artifact Contract for the canonical per-platform managed root table.

### Windows runtime gateway

Coding runs on Windows need no service, no administrator step and no environment variable: the
runtime supervisor confines each run in a pipe-relayed AppContainer it sets up as the signed-in
standard user, and `keiko start` asks Windows for nothing.

- An earlier 1.5.x installation may have left the `KeikoRuntimeGateway` service installed. Remove
  it with `keiko gateway-service uninstall` (one Windows approval) before you remove Keiko. The full
  `keiko uninstall` leaves the service in place and says so: the service belongs to the whole
  machine, so no single Keiko installation removes it.
- `keiko gateway-service status|install|repair|uninstall` remains available for operators.

The managed install root is separate from `.keiko` runtime state. Runtime state stores local app
state, evidence, and content-free install/update registration; it does not store the portable
payload, customer repositories, credentials, prompts, model output, or raw logs.

Setup must refuse roots that are temporary directories, customer repositories, `.keiko` state
directories, shared/network roots, symlinked paths, or noncanonical machine-wide locations. The
sole macOS exception is `/Applications/Keiko.app`. The optional Endpoint Security Coding backend
keeps its own activation requirements; application startup does not depend on it.
The canonical `/Applications` parent and every checked app component must remain root-owned,
non-symlinked, and not group- or world-writable. A host policy that weakens those ownership or
write boundaries makes activation fail closed; MDM must preserve or restore the canonical
boundary instead of relocating the app to a writable parent.

## Update Journey

Stable releases carrying valid Keiko release trust are one-click eligible even when no Apple or
Microsoft platform signature exists. A manual dispatch/evaluation artifact has no release signature
and remains manual-only.

The portable-managed update path uses the existing in-app notice and Update window. One-click
execution is offered only for a fresh eligible candidate on an attested managed installation and
requires explicit confirmation. Download, verification, staging, ownership transfer, activation,
relaunch, target-version proof, and required remediation belong to the same governed attempt.
An expected local-server disconnect is not success: the window must retain safe progress and
reconnect, and success requires verified target startup. The coding runtime itself, including
its Windows supervisor, is part of the new package, so nothing else needs updating: the relaunch
touches no Windows service and asks for no approval (ADR-0043 D21).

`keiko update apply` does not apply a desktop update: the update's native handoff needs the running
Keiko's own launch identity, so the command names **Review updates** instead. A Keiko installed
through a package manager updates with `keiko update apply` and then `keiko restart`; that restart
runs the same gateway step. Follow the displayed recovery or manual
action if the installation cannot establish that proof; do not clear update state or delete the
managed tree to force another attempt.

Legacy evaluation builds without a release signature, including 0.3.17, remain manual-only. The
first transition from such a build uses the target release's reviewed manual installation path while
preserving `.keiko` state. From the first release-trusted install onward, a valid newer signed
manifest can update on all supported targets without platform-vendor signing or extra user tools.

The npm/Yarn updater remains a developer and compatibility path, not the promoted product journey
for ordinary portable users.

If a user manually downloads a newer portable ZIP and opens that newer `Keiko.exe` or `Keiko.app`
while an older managed Keiko install is already present, the launcher treats it as a safe manual
update fallback. Keiko validates that the clicked package is a stable newer version, stops the
current local Keiko server, keeps an internal previous-install snapshot while swapping the managed
install, relaunches the managed app, and opens Keiko again in the browser. A valid older or equal
package with this launch behavior opens the installed Keiko. If that Keiko is already running,
the click opens it in the browser. Older published downloads keep the behavior they shipped with.
The browser window can reconnect or be reopened after the update.

## Browser Install Prompt

Keiko's browser tab may still use normal favicon, title, theme-color, and static shell cache
metadata. It must not promote a separate browser-managed `Install Keiko` action for ordinary
portable users. Browser PWA shortcuts do not install the bundled Keiko payload, do not create the
managed install root, and do not participate in portable updater v2.

## Operator Verification

Operators can run the deterministic launch/setup smoke after package build:

```bash
npm run smoke:portable-launch-setup
```

The smoke creates disposable fixtures for `linux-x64`, `windows-x64`, `macos-arm64`, and
`macos-x64`. It includes the historical Linux layout to cover existing installations. It launches
through the portable setup seam with `PATH` stripped, verifies managed setup registration, verifies
that relaunch uses the managed app root, verifies the manually re-downloaded newer package fallback
stops the old server and swaps to the new managed package for all four targets, validates the
native launcher source uses bundled Node, and checks this documentation remains shell-free on the
primary user path.

When a real portable stage exists, operators can also validate the target directories:

```bash
npm run smoke:portable-launch-setup -- --stage-root .portable-runtime/staging --evidence .portable-runtime/staging/portable-launch-setup-smoke.json
```

Generated smoke evidence is a local release artifact. It must not be committed to Git.

The fixture smoke above proves its named setup/launch seams only. It does not prove installed
Keiko-signed N−1→N mutation, native process-tree containment, a real BFF outage/reconnect, or
recovery after every activation crash boundary. Record those results separately on #3405 with exact
artifact digests and target-native run evidence; do not promote fixture output to a production
qualification claim.

## Related Documents

- [Portable Runtime Artifact Contract](portable-runtime-artifact-contract.md)
- [Release / Publish Workflow](release-publish-workflow.md)
- [Portable updater v2 QA matrix](../qa/portable-updater-v2-qa-matrix.md)
- [Portable product delivery v2 integrated QA](../qa/portable-product-delivery-v2-integrated-qa.md)
- [Portable launch/setup troubleshooting](../troubleshooting/portable-launch-setup.md)
- [Local runtime state contract](../local-runtime-state-contract.md)
