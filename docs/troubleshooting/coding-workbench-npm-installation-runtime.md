## Start a coding run on an npm installation

| Field             | Value                                                                                             |
| ----------------- | ------------------------------------------------------------------------------------------------- |
| Severity          | Blocker                                                                                           |
| Surface           | Local UI / Run engine                                                                             |
| Stable identifier | `runtimeAvailable: false`; "Starting a coding run stays unavailable until … is confirmed active." |

**Symptom**

Keiko was installed with npm (`npm install @oscharko-dev/keiko` in a project folder). The Coding
Workbench lists its coding models, and every attempt to start a run shows:

> Starting a coding run stays unavailable until this installation's coding runtime is confirmed
> active.

`GET /api/coding-workbench/runtime/readiness` answers `runtimeAvailable: false` with
`runtimeUnavailableReason: "npm-runtime-package-missing"` on a computer that has an approved
runtime package (macOS, Windows x64) and `"platform-unqualified"` elsewhere. With a runtime package the
Workbench then says that Keiko was installed with npm and names the desktop package for this
computer. Elsewhere it says that the Coding Workbench runs on Windows (x64)
and macOS.

**Root Cause**

Nothing has to be confirmed by a person. The Coding Workbench runs every task through a coding
engine (OpenCode) and a native secure workspace read helper. The desktop packages carry both; the
npm package carries neither, so until 1.1.2 an npm installation could never start a run.

**Diagnostic Steps**

1. `npx keiko support export`, then `npx keiko support analyze <report.json>` on the report path it prints.
2. Look for `coding-runtime.dev-lane.activated` with `lane: "npm-runtime-package"`. When it is
   absent, no runtime package is installed, and `coding-runtime.install.unqualified` names the
   installation kind Keiko found (`reason: "npm-runtime-package-missing"`).
3. `coding-runtime.dev-lane.refused` with `lane: "npm-runtime-package"` means a runtime package is
   installed and failed verification; `reason` names the first failed check
   (`payload-tampered`, `secure-read-helper-stale`, `native-helper-directory-untrusted`, …);
   `payload-not-executable` means the OpenCode binary or the secure-read helper lost its execute
   permission (for example after a copy that normalized file modes): reinstall the runtime package.
4. A run starts but the agent's `glob` and `grep` fail: read `coding-runtime.ripgrep.resolved` for
   the run. `layout: "npm-package"` with `reason: "missing"` means the installed runtime package
   predates the bundled ripgrep; `digest-mismatch` or `not-regular-file` means its `rg` is not the
   pinned release. The engine stays active either way; only search is degraded.

**Resolution**

Update to 1.1.2 or later. On a Mac, `npm install @oscharko-dev/keiko` then installs the coding
runtime for the Mac's processor by itself: the runtime packages are optional dependencies of Keiko,
and npm selects the one that matches the host.

The runtime is absent after an install with `--omit=optional` (or `optional=false` in the npm
configuration), or when a registry mirror does not carry the runtime package. Install the ONE
package that matches the Mac's processor (`uname -m` prints `arm64` or `x86_64`; npm refuses the
other one with `EBADPLATFORM`) in the folder where Keiko is installed, then restart Keiko.
The #3582 packaging repair qualifies global npm installation in an isolated prefix as well as
project npm and Yarn installs. Older artifacts can omit ordinary runtime dependencies under
`npm install -g`; updating to an artifact containing that repair is required. Installing only the
native runtime cannot repair that older dependency graph.

Apple silicon (`arm64`):

```bash
npm install @oscharko-dev/keiko-coding-runtime-darwin-arm64 && npx keiko restart
```

Intel Mac (`x86_64`):

```bash
npm install @oscharko-dev/keiko-coding-runtime-darwin-x64 && npx keiko restart
```

Keiko finds the package by name and, at every start, verifies the OpenCode executable, its license
and SBOM, and the helper against digests compiled into Keiko itself. A refused package is
reinstalled from the registry; it is never repaired in place. The package also carries the pinned
ripgrep search executable, which Keiko verifies at every run launch; for a `missing` or mismatching
one, update the runtime package to the current release the same way. `KEIKO_RIPGREP_BINARY_PATH` is
a developer and qualification override, not the remedy for a customer installation.

The npm lane is digest-verified, not platform-signed: the readiness answer reports
`runtimeEvidenceClass: "functional-not-platform-qualified"`, and on macOS the engine runs without
the Endpoint Security containment a signed desktop package adds. On Windows the same
optional dependency, `@oscharko-dev/keiko-coding-runtime-win32-x64` (published 2026-11-20, #4068),
installs the runtime beside Keiko; after an `--omit=optional` install, install it in the folder
where Keiko is installed at exactly the version Keiko's own `package.json` names under
`optionalDependencies` (another version is refused), and the supervisor confines each run without any service or
administrator approval (ADR-0043 D21). Linux has no runtime package and no desktop download
(ADR-0183), so the Coding Workbench does not run from an npm installation there. The Windows
desktop package `keiko-windows-x64-setup.exe` from the Keiko release page brings the runtime too.

An npm folder package (the one-folder form for workplaces where nothing may be installed) declares
itself managed outside the app (`KEIKO_PORTABLE_MANAGEMENT`). There the runtime reason is
`managed-runtime-package-missing`, and the Workbench says that the folder brings no coding runtime for
this computer, that the other features work, and that the administrator can provide a package that
includes it; it names no installer, because nothing may be installed on that computer. A managed
installation whose bundled runtime did not verify (a standalone folder package from which security
software removed a runtime file, for example) reports `managed-runtime-unverified` and is pointed
to its administrator for a fresh package, not to an in-app update.

**Prevention**

The Workbench names the runtime package in the message above since 1.1.2.
