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

The section **Installs on this computer** lists every Keiko install that Keiko can find without
searching: the running Keiko, the build or package in the current project, every `keiko` on
`PATH`, the portable registration in the runtime state folder, and launcher records there that
need attention. Locations under your home folder are shown with `~`. Each install has a status, a
reason code and, where something is to do, a **next step**:

| Status as printed                         | Meaning                                                                                                                                                                                                       | Reason codes                                                                                                                                                                                                        |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `current`                                 | The newest version found on this computer. Installs marked `unsupported`, `ambiguous` or `needs repair` do not count. A release is compared with releases only. Keiko does not check for newer releases here. | `newest-found`                                                                                                                                                                                                      |
| `stale`                                   | A readable version that is older than the newest version found on this computer (for a release: older than the newest release found).                                                                         | `older-than-newest`                                                                                                                                                                                                 |
| `unsupported`                             | Clearly not usable here: another program's `keiko`, a Node.js version it rules out, or a portable registration for another platform.                                                                          | `package-name-mismatch`, `node-engine-mismatch`, `platform-mismatch`                                                                                                                                                |
| `ambiguous`                               | Keiko cannot tell whether the install is current, for example because its version is missing or is not a Keiko version, or it cannot read a record.                                                           | `version-unreadable`, `layout-unrecognized`, `portable-attestation-unavailable`, `portable-registration-unreadable`, `launcher-state-unreadable`                                                                    |
| `needs repair` (status `repair-required`) | The install or its record is damaged.                                                                                                                                                                         | `package-json-damaged`, `install-incomplete`, `portable-registration-damaged`, `portable-setup-failed`, `portable-root-unattested`, `launcher-state-damaged`, `launcher-target-missing`, `launcher-target-modified` |

The `keiko` that starts when you type `keiko` is the one marked **the first one found** (or **also
the first Keiko on PATH** when that install was also found another way, for example as the running
Keiko). A `keiko` marked **hidden by an earlier
PATH folder** never starts while the earlier one is there. The list **Not checked** names the
places Keiko did not look at, for example a `PATH` folder that does not exist or that Keiko cannot open (then **Could not
read** says why) or a runtime state folder that was never created. A line **Could not read** counts places that are there but could
not be read, such as a folder Keiko may not look into or a `package.json` that is not JSON, with
the step and the kind of error. Where this affects an install, that install is marked in the list;
otherwise the list is not affected.

`keiko doctor` only reads. It never changes, updates or deletes an install, and it makes no network
request. For a registered portable install it runs the same check as `keiko repair`, which reads
the installed files of that portable folder and can take a moment on Windows. The Activity Log line
it writes holds counts per kind and status, the reason codes, and how many places could not be read
with their closed step and error kind, never an install's location or version. It is written only
when the runtime state folder already exists.

**Resolution**

1. Decide which install you want to use. The `current` one is the newest found on this computer.
2. For every other install, follow its **next step**. A stale global npm install lives in its own
   npm folder (its location without `node_modules\@oscharko-dev\keiko` on Windows, or without
   `lib/node_modules/@oscharko-dev/keiko` on macOS and Linux). Update or remove it with that folder
   as the prefix, for example `npm uninstall -g --prefix <folder> @oscharko-dev/keiko`: a plain
   `npm uninstall -g` acts on the active npm folder, which is usually the newer install. A stale
   project install, also one whose `node_modules/.bin` is on `PATH`, is updated with
   `npm install @oscharko-dev/keiko@latest` in that project. When Keiko cannot tell whether a
   project or a global npm install put a package there, for example in a `node_modules` without the
   project's `package.json`, reinstall it the way it was installed. A damaged or incomplete global
   install is reinstalled into its own npm folder:
   `npm install -g --prefix <folder> @oscharko-dev/keiko`.
   A portable Keiko has no npm folder: update it with the newest portable package, or follow its
   next step when it needs repair (the portable setup again for a damaged or incomplete app folder,
   `keiko repair --dry-run` for its registration). A portable folder on `PATH` is shown as
   **Portable Keiko on PATH**.
3. For an `ambiguous` install, follow its next step. For a record Keiko cannot read (status
   **ambiguous, Keiko cannot read this record**) that is the repair check. For a `keiko` on `PATH`,
   check by hand which program it starts, for example with `where.exe keiko` on Windows or
   `which -a keiko` on macOS and Linux.
4. Run `keiko doctor` again and confirm that the install you want is marked **the first one found**
   or **also the first Keiko on PATH**, and `current`.
