# Find out which Keiko runs and which installs are stale

| Field             | Value                                                                                      |
| ----------------- | ------------------------------------------------------------------------------------------ |
| Severity          | Medium                                                                                     |
| Surface           | CLI                                                                                        |
| Stable identifier | `keiko warning: stale launch path detected.`, or a reason code such as `older-than-newest` |

**Symptom**

`keiko start` prints `keiko warning: stale launch path detected.`, Keiko starts with an older
version than the one you installed, or `keiko --version` shows a version you did not expect. On
Windows this often follows a second `npm install -g @oscharko-dev/keiko` with another npm prefix,
or a project install next to a global one.

**Root Cause**

More than one Keiko is installed on the computer, and the shell starts the first `keiko` it finds
on `PATH`. A global npm install, a project install in `node_modules`, a built checkout and a
portable install can all exist at the same time, each with its own version. An install that is
found later on `PATH` is hidden by an earlier one.

**Diagnostic Steps**

Run `keiko doctor` from the project folder you work in:

```bash
keiko doctor
```

If `keiko doctor` completes successfully and its report has no **Installs on this computer**
section, an older Keiko ran. List the
commands with `where.exe keiko` on Windows or `which -a keiko` on macOS and Linux. Run the
newer command by its full path with `doctor` as the argument. In PowerShell, use the call operator
for a quoted path, for example `& "C:\path\to\keiko.cmd" doctor`.

The section **Installs on this computer** lists every Keiko install that Keiko can find without
searching: the running Keiko, the build or package in the current project, every `keiko` on
`PATH`, and launcher records in the runtime state folder that need attention. Doctor checks for a
portable registration in that folder and in the profile's `.keiko` folder. If you set a nonempty
`KEIKO_STATE_DIR`, doctor checks only the state folder you selected. Locations under your home folder are shown with `~`. Each install has a status, a
reason code and, where something is to do, a **next step**:

| Status as printed                         | Meaning                                                                                                                                                                                                       | Reason codes                                                                                                                                                                                                        |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `current`                                 | The newest version found on this computer. Installs marked `unsupported`, `ambiguous` or `needs repair` do not count. A release is compared with releases only. Keiko does not check for newer releases here. | `newest-found`                                                                                                                                                                                                      |
| `stale`                                   | A readable version that is older than the newest version found on this computer (for a release: older than the newest release found).                                                                         | `older-than-newest`                                                                                                                                                                                                 |
| `unsupported`                             | Clearly not usable here: another program's `keiko`, a Node.js version it rules out, or a portable registration for another platform.                                                                          | `package-name-mismatch`, `node-engine-mismatch`, `platform-mismatch`                                                                                                                                                |
| `ambiguous`                               | Keiko cannot tell whether the install is current, for example because its version is missing or is not a Keiko version, or it cannot read a record.                                                           | `version-unreadable`, `layout-unrecognized`, `portable-attestation-unavailable`, `portable-registration-unreadable`, `launcher-state-unreadable`                                                                    |
| `needs repair` (status `repair-required`) | The install or its record is damaged.                                                                                                                                                                         | `package-json-damaged`, `install-incomplete`, `portable-registration-damaged`, `portable-setup-failed`, `portable-root-unattested`, `launcher-state-damaged`, `launcher-target-missing`, `launcher-target-modified` |

Doctor marks the first command it finds in the checked PATH folders as **the first one found**
(or **also the first Keiko on PATH** when another source found the same install). When doctor
skips an earlier entry, the winner is qualified with **in the folders checked**. Your shell may
find a command in the skipped entry first. **Hidden by an earlier PATH folder** means a PATH
lookup finds an earlier command first. You can still start a hidden install by its full path or
a shortcut.

**Not checked** lists unreadable, missing and skipped locations. Doctor checks up to 256 distinct
launcher shortcuts and reports how many it left out. The closing **read(s) failed** line gives the count and the
step and error kind for read failures, such as a folder Keiko may not open or a broken
`package.json`. An install may then be missing from the list or shown with less detail.

`keiko doctor` reads installs without modifying them. It does not check the registry for newer
releases.
For a registered portable install it runs the same check as `keiko repair`, which reads
the installed files of that portable folder and can take a moment on Windows. The Activity Log line
it writes holds counts per kind and status, the reason codes, and how many reads failed, with their
closed step and error kind, never an install's location or version. It is written only
when the runtime state folder already exists.

**Resolution**

The stale launch warning can appear when all the installs are marked `current`. The warning
means the running CLI and the project's CLI have different entry paths, even at the same version.
From the project directory, run `node ./node_modules/@oscharko-dev/keiko/dist/cli/index.js start`
for its installed package or `npm run keiko:start` for a built Keiko checkout. Remove an extra install only if you no longer
use it.

When Doctor also finds a different readable version for the running installation, it shows the
running and installed versions together. If the installed version is newer, restart Keiko from
that location to use it.

1. Decide which install you want to use. The `current` one is the newest found on this computer.
2. For every other install, follow its **next step**. A stale global npm install lives in its own
   npm folder (its location without `node_modules\@oscharko-dev\keiko` on Windows, or without
   `lib/node_modules/@oscharko-dev/keiko` on macOS and Linux). Update or remove it with that folder
   as the prefix, for example `npm uninstall -g --prefix <folder> @oscharko-dev/keiko`: a plain
   `npm uninstall -g` acts on the active npm folder, which is usually the newer install. A stale
   project install, also one whose `node_modules/.bin` is on `PATH`, is updated by running the
   printed `npm install` command in that project. The command names the exact newer version,
   including a prerelease when that is the comparison version. If your npm registry does not
   have that version, start the newer install listed in the report. When Keiko cannot tell whether a
   project or a global npm install put a package there, for example in a `node_modules` without the
   project's `package.json`, reinstall it the way it was installed. A damaged or incomplete global
   install is reinstalled into its own npm folder:
   `npm install -g --prefix <folder> @oscharko-dev/keiko`.
   A portable Keiko has no npm folder: update it with the newest portable package, or follow its
   next step when it needs repair. For a damaged or incomplete portable folder, get a fresh portable
   package. If the damaged folder occupies the setup destination, move it aside and keep its
   runtime state. Run setup from the fresh package. If the last portable setup failed, run setup
   again. For a damaged, unreadable or unattested registration, follow the printed repair check and
   review the action it reports. A portable folder on `PATH` is shown as
   **Portable Keiko on PATH**. Remove the launcher directory from PATH if you no longer start this
   copy that way. In a macOS app bundle, that directory is `Contents/MacOS`. To check a registration in the profile's `.keiko` folder, run repair
   from your home folder with `KEIKO_STATE_DIR` unset, or use `keiko repair --dry-run --state-dir
<state-folder>` with the folder that holds the registration.
3. For an `ambiguous` install, follow its next step. For a record Keiko cannot read (status
   **ambiguous, Keiko cannot read this record**) that is the repair check. For a `keiko` on `PATH`,
   check by hand which program it starts, for example with `where.exe keiko` on Windows or
   `which -a keiko` on macOS and Linux.
   For a missing shortcut, repair removes its record even when a different shortcut still needs
   attention. Review the modified shortcut and move it aside before reinstalling it. Resolve any
   reported problem with `launcher-state.json` before applying the repair.
   If a shortcut could not be read safely, check that it is a small regular local file that you
   can read. The check leaves the shortcut and its record available for review.
4. Run `keiko doctor` again and confirm that the install you want is `current`. If you start it by
   typing `keiko`, also confirm it is the first one found on PATH. Put its command folder before
   older Keiko folders in your PATH settings if needed.
