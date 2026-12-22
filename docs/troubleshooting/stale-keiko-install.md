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
`PATH`, and the portable registration and launcher records in the runtime state folder. Locations
under your home folder are shown with `~`. Each install has a status and a reason code:

| Status            | Meaning                                                                                                                              | Reason codes                                                                                                                                                                                                        |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `current`         | The newest version found on this computer. Keiko does not check for newer releases here.                                             | `newest-found`                                                                                                                                                                                                      |
| `stale`           | A readable version that is older than the newest version found on this computer.                                                     | `older-than-newest`                                                                                                                                                                                                 |
| `unsupported`     | Clearly not usable here: another program's `keiko`, a Node.js version it rules out, or a portable registration for another platform. | `package-name-mismatch`, `node-engine-mismatch`, `platform-mismatch`                                                                                                                                                |
| `ambiguous`       | Keiko cannot tell whether the install is current.                                                                                    | `version-unreadable`, `layout-unrecognized`, `portable-attestation-unavailable`, `portable-registration-unreadable`                                                                                                 |
| `repair-required` | The install or its record is damaged.                                                                                                | `package-json-damaged`, `install-incomplete`, `portable-registration-damaged`, `portable-setup-failed`, `portable-root-unattested`, `launcher-state-damaged`, `launcher-target-missing`, `launcher-target-modified` |

A `keiko` on `PATH` that is marked **hidden by an earlier PATH folder** never starts while the
earlier one is there. The list **Not checked** names the places Keiko did not look at, for example
a `PATH` folder that does not exist or a runtime state folder that was never created. A line
**Could not read** counts places that are there but could not be read, such as a folder Keiko may
not look into or a `package.json` that is not JSON, with the step and the kind of error; the
entries above already show what that means for each install.

`keiko doctor` only reads. It never changes, updates or deletes an install, and it makes no network
request. The Activity Log line it writes holds counts per kind and status, the reason codes, and how many
places could not be read with their closed step and error kind, never an install's location or
version. It is written only when the runtime state folder already exists.

**Resolution**

1. Decide which install you want to use. The `current` one is the newest found on this computer.
2. For each `stale` install, follow its **next step**: update it, or remove it if you no longer use
   it. A stale global npm install is removed with `npm uninstall -g @oscharko-dev/keiko`; a stale
   project install is updated with `npm install @oscharko-dev/keiko@latest` in that project.
3. For a `repair-required` install, run `keiko repair --dry-run` and follow its findings.
4. For an `ambiguous` install, check by hand which program the `keiko` starts, for example with
   `where.exe keiko` on Windows or `which -a keiko` on macOS and Linux.
5. Run `keiko doctor` again and confirm that the install you want is listed first and marked
   `current`.
