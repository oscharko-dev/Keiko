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

## Before you update

To go back after a database upgrade, you need a backup from before the update and the matching
keys. Older versions refuse to open a newer database. Save your work and stop Keiko before
copying the entire data folder to a secure location. Keep access to the keys used by that
installation. If you have more than one Keiko data folder, back up each one you plan to use.
The updater's recovery record cannot restore your data.

Keiko 1.7.0 to 1.7.2 support database version 107. Opening the data folder with Keiko 1.8.0
upgrades it to version 113. An older release refuses the upgraded
database and leaves it untouched. To return to it, stop Keiko and restore the matching pre-update
data and keys. Changes made after the backup will be missing from the
restored copy.

### Restore a Windows backup with its permissions

Stop Keiko before both copies. Use the same Windows account and a trusted, private local NTFS
location. Keep the original backup offline. A file can contain exactly the right bytes and inherit
permissions that let other people change it. Keiko refuses to use such a record. If the stored model
is inactive after a copy, stop Keiko before choosing or activating a model. Start again from a
trusted backup made before the permissions changed. An older version may already have cleared the
activation record on the first start.

Keiko never overwrites or deletes a record it refuses for its permissions. If you activate, deactivate
or pick a model anyway, or a proven failure or a changed connection has to be recorded, it renames
that file to `<name>.refused-…` beside the new one, with its contents and permissions unchanged. To
go on without a backup, make sure only your account can change the folder, activate the model again
and pick it again for Chat and the Coding Workbench.

On Windows a record can also be refused because it does not belong to your account, for example
after an earlier version of Keiko was started as administrator. Activate
the model again and pick it again for Chat and the Coding Workbench; no folder change is needed.
Keiko sets the old files aside and saves new ones that belong to you.

For a new backup, set `$source` to the stopped data folder and `$destination` to a new, empty private
folder. For a restore, set `$source` to that trusted backup and `$destination` to a fresh private
folder at the original location, after moving the existing folder aside. Use this PowerShell command
for each copy with ordinary user rights. It carries the file permissions too.

```powershell
robocopy $source $destination /E /COPY:DATS /DCOPY:DAT /XJ /R:0 /W:0
if ($LASTEXITCODE -ne 1) { throw "Check the copy before starting Keiko." }
```

Use a complete, link-free source. Check the copy summary for skipped, mismatched and failed files.
Verify the owner and permissions of the destination folder and private files before starting Keiko.
If the backup lost its permissions, anyone else could have changed it, or a permission check fails,
keep Keiko stopped and ask your administrator for a trusted restore. Changing permissions alone
cannot undo possible changes or exposure. Keep each database with its matching version and account.

## How an update reaches you

- **In the app.** Keiko checks when you first open the interface and once a day while it stays
  open. If your computer slept through a check, Keiko checks once when you return. If the check
  fails, Keiko keeps the last result and waits at least an hour before trying again. You can
  [check for updates](what-leaves-your-machine.md) at any time. Dismiss a notice to hide it for
  that version. You decide whether to install the update. Nothing installs in the background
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
- **Portable, standalone and setup downloads.** The release workflow generates build provenance.
  The portable updater validates platform signing evidence or Keiko release trust and
  checks the archive's SHA-256 digest and size before it replaces
  anything ([ADR-0121](../adr/ADR-0121-portable-managed-install-and-release-asset-update-authority.md)).

Copy-paste verification commands for every delivery form are being completed in
[#4754](https://github.com/oscharko-dev/Keiko/issues/4754). Platform code signing (Apple
notarization, Windows Authenticode) is not in place yet; see the [trust overview](README.md#status).
