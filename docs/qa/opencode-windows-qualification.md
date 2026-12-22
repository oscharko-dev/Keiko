# OpenCode Coding Workbench: Windows qualification

Issue [#4068](https://github.com/oscharko-dev/Keiko/issues/4068), parent epic
[#3897](https://github.com/oscharko-dev/Keiko/issues/3897). Execution date: **2026-10-26**.

## Decision and current result

The task owner selected **qualification of the existing mapped profile**, with the remaining
native gaps explicitly retained, on 2026-10-26. Windows continues to select `direct` through
`productionOpenCodeToolProfile`; this is not native OpenCode parity. No native filesystem policy,
release approval, runtime package approval, or authority ceiling changes in this increment.

**Overall result: customer Workbench launch remains unqualified.** The production adapter now
selects SCM/WFP for a release-qualified Windows x64 package with a pinned supervisor. The
installed adapter proof and the separate Windows Workbench UI observation appear below.

The dependency on [#4064](https://github.com/oscharko-dev/Keiko/pull/4064) is satisfied: it merged
into `dev` at `37b1ee9d0c6308b1a59eef3470aa47036fb8362b`, the fetched base of this qualification.
All W1–W15 acceptance groups remain open. Individual component results below do not close their
broader Workbench acceptance group.

Epic [#4491](https://github.com/oscharko-dev/Keiko/issues/4491) measures every platform with one
[acceptance task](coding-acceptance-task.md) (#4492): repair a failing test and verify it with the
project's own tests. Its macOS baseline is recorded there. The Windows half runs after the macOS
gate, and the harness already refuses to certify a Windows result for an administrator, an installed or
configured container runtime (running or not) or an installed Keiko service, naming each failed precondition (#4492 AC3; see
"Windows preconditions" in the acceptance task).

## Evidence pins released on 2026-11-02

The helper-source approval pin and the D12 editor evidence are no longer blockers of this branch.
Both digests are file-granular, and each was invalidated by an edit that changed neither a shipped
byte nor a measured number, so the repair moves those edits out of the pinned files and rebinds
nothing:

- `hostNpmInvocation` moved to `scripts/lib/host-npm-invocation.mjs`.
  `scripts/lib/host-executable.mjs` is byte-identical to `dev` again, which also restores the #1300
  visual evidence, whose only changed input it was.
- The Windows path-spelling, device-root and isolated-staging generation proofs moved to
  `scripts/testing/test-secure-read-windows-paths.mjs`, run by the Windows native-quality lane.
  `native/secure-workspace-read/test-protocol.mjs` is byte-identical to `dev` again.

Limit on the unchanged harness: its file-generation case keeps its staging files beside the target,
and the 2026-10-26 run below observed that this can refuse all 32 reads on a Windows host. It passes
on the hosted Windows lane, and it is only as strong there as on `dev`; the isolated-staging proof is
the separate Windows evidence for that sharing protection. Changing the pinned harness itself remains
a governed helper rebuild.

Limit of this host: Smart App Control is on and refuses freshly built unsigned executables (Code
Integrity event 3077, `spawn UNKNOWN`), so these native proofs execute on the hosted Windows lane,
not on this machine. Its security setting was not changed.

## Revalidation on 2026-10-28

Completed CI for head `867c14540b516fee1940ad3d3f340b65ecfc5091` confirms that the earlier
merge-candidate race is resolved. In [run 40591821995](https://github.com/oscharko-dev/Keiko/actions/runs/40591821995),
the Windows, macOS and Linux cross-platform jobs, all four portable secure-read jobs, core quality,
semantic duplication and UI jobs pass. The [Windows job](https://github.com/oscharko-dev/Keiko/actions/runs/40591821995/job/122497875743)
executes native quality, supervisor cleanup, setup bootstrap, checkout binding, Git reparse,
command-wrapper and installable-package smokes successfully. Customer-shape run 40591806766,
CodeQL and Dependency Review also pass. These are component and package checks; they do not
establish an admitted Windows Coding Workbench or add a Windows npm runtime approval.

Both failed test jobs have exactly one failure, the unchanged helper-source approval pin:
package coverage shard 1 has **15,671 passed, one failed, 101 skipped**, and Node 26 compatibility
shard 1 has **30,265 passed, one failed, 222 skipped**. The aggregate coverage/SonarCloud and `ci`
jobs consequently remain red. No source pin, binary approval or gate assertion is relaxed.
PR #4090 remains unchanged at `38f7e01d432e283ca14c21e9f7e650c4085559d0`, and PR #4088 has no
inline review threads. Production gateway availability is still blocked.

The continuation integrates completed `dev` through `246efd4638066b26cfb50ee329e6d3c099599f66`
(Keiko 1.3.1, #4097, #4102 and #4116), without importing the unfinished gateway branch. The CI
results above remain bound to their earlier head and must not be relabeled as results for this
new merge. Fresh `npm ci` installs 989 packages; build, typecheck/package graph, scoped ESLint and
semantic duplication pass (932 baseline groups).
Architecture and negative architecture checks, final formatting, relative documentation targets
and `git diff --check` also pass. Required local Sonar completes without unresolved findings
(analysis task `fb3525a3-0ad5-4ea7-9f8d-3973ab79d7c8`). The two repaired suites pass separately
with **97/97 tests**; the three new storage controls also pass independently. Their focused run
filters out the other 72 retention cases and does not replace the full-suite result below.

### Windows session persistence components

Eight existing session/history/export/import suites were executed on native Windows with
Node 24.18.0 and synthetic, isolated test data. The initial run produced **449 passed, six failed**.
Two failures were fixture defects: the export assertion used `/` to split a real Windows path,
and a continuation assertion opened a SQLite database without closing it, preventing Windows
fixture cleanup. The assertions now use the host path basename and close the connection in
`finally`; export redaction, exact message counts and cleanup requirements remain unchanged.

The existing retention suite now also exercises:

- A real WAL writer with an open transaction: retention and checkout contain only the three
  committed messages; after commit the same operations contain all four messages.
- A real exclusive SQLite lock: retention raises `SQLITE_BUSY` (code 5), leaves both prior
  database and manifest byte-identical, removes staging, and keeps the previous entry readable.
  Retention succeeds again once the writer closes.
- A real Windows directory junction as the retention root: retention refuses it and the target
  stays empty. This adds Windows reparse evidence without replacing the existing symbolic-link
  refusal test.

On the integrated 1.3.1 tree, all three new cases and both repaired suites pass. The complete
eight-file selection yields **461 passed, four failed, zero skipped**. Seven files pass; the
retention file has 71 passes and four unresolved Windows observations:

- Two assertions require Unix owner-only mode bits. Windows reports other mode bits, and the
  current `chmod` checks do not qualify Windows ACL isolation. This execution neither proves
  that another account can read the data nor certifies that it cannot.
- Creating the original symbolic-link fixture fails with `EPERM` on this developer host. The
  passing junction case is separate evidence, not a substitute for that symlink proof.
- The 5,000-character filename fixture does not raise its expected `ENAMETOOLONG` on Windows.
  An isolated native Node 24.18.0 `lstat` probe confirms `ENOENT` for that path component, which
  the store classifies as an absent source. The expected error-propagation assertion remains
  in place and is not counted as passed.

The SQLite files use the producer-derived persistence schema with synthetic rows. No original
OpenCode service, model turn, Workbench restart/resume/fork, or installed upgrade is executed by
these suites. W9 advances to partial storage-component evidence and remains open alongside W1.

### Retention-root redirection repair

Further native Windows qualification reproduced a productive defect: `retain` rejected a linked
retention root, but `checkout`, `prune` and `remove` traversed a root replaced with a real directory
junction after retention. Three regression cases failed before the repair. They use only isolated
synthetic state; no application or customer state is involved.

The existing root validation now runs at every public store entry point. A non-directory,
symbolic link or junction raises `retained-root-invalid` before entry traversal. Absent roots
retain their normal no-state/no-op behavior. All three regression cases pass after the repair,
including byte-identical target database/manifest and unchanged directory contents. A fourth
production-composition case proves that startup pruning preserves a canary in the redirected
target and records exactly one existing `coding-runtime.session-continuity` warning with the
startup correlation, `errorKind: internal`, `action: prune`, `outcome: failed` and `reason:
copy-failed`. Its serialized event contains no fixture path and passes the existing log proof.
The startup/continuity suite passes **27/27**. The full eight-file selection now gives
**465 passed, four failed, zero skipped**; the four previously recorded platform observations
remain unchanged. No POSIX permission assertion or symlink/error-propagation test is relaxed.

This fixes deterministic redirection of the configured root between operations. It does not
qualify ancestor containment, concurrent pathname replacement, Windows ACL privacy, or the
original-runtime Workbench. The shared security owner already labels its Windows permission
assurance `platform-inherited`; Unix mode bits cannot establish a Windows DACL proof.

Build/typecheck, scoped ESLint, formatting, semantic duplication and the ADR index pass. The
Activity Log aggregate initially cannot start its prerequisite on Windows: its default runner
directly spawns the resolved npm command with `shell: false`. Running the same seven-step gate
through its existing runner injection, with the qualified Node executing npm's CLI directly,
executes every constituent. Six checks pass: build, registry (97 tests), failure paths,
architecture, negative architecture and release impact. The scenario check remains **failed**:
126 passed, 17 failed, five skipped across 11 files. All failures are in the unchanged
`support-report-cli.test.ts`, involving Unix mode/private-permission expectations or local
symlink privileges. No scenario is removed or counted as passed, and no successful aggregate
verdict is claimed. The storage failure's own production-composition/log proof passes above.
The required local Sonar rerun passes without unresolved findings (analysis task
`a9e5d336-93f3-4a07-bd12-8946a74a7a2a`). On the preceding pushed head `ae8b28957`, customer-shape,
CodeQL, Dependency Review and Workflow hygiene have completed successfully; both full CI runs
remain queued at revalidation. These results do not include the subsequent root-validation fix.

### Activity Log gate launcher repair

The Windows gate-launch defect above is reproduced by an actual child-process regression: the
existing runner returns failure before its synthetic npm script can execute. The gate now uses
the existing host-executable owner to select npm's installed CLI and starts it with the current
Node executable, preserving `shell: false`. It does not use an environment-provided
`npm_execpath`, fall back to a shell, or change the seven constituent scripts.

The regression passes after the repair, including a path with spaces, Unicode, `&` and `%PATH%`,
and a nonzero child exit still fails. Missing CLI files, workspace-local targets and a real
directory junction redirecting the CLI outside the selected npm installation are refused.
The two affected suites pass **91 tests**, with **nine existing platform-specific tests skipped** on
Windows. These skips are separate from the five new passing regression/containment cases.

The regular `npm run check:activity-log` now executes **all seven steps without runner injection**:
six pass, the scenario step fails with the same **126 passed, 17 failed, five skipped**, and no
step is omitted. Its nonzero aggregate exit is preserved. The failing file remains the unchanged
support-report CLI suite described above. Build, TypeScript, package graph, scoped ESLint,
formatting, semantic duplication (932 baseline groups), both architecture checks, release impact
and ADR index pass. This repairs execution of the gate, not the remaining Windows support-report
permission/symlink observations or Workbench launch boundary.
The required local Sonar rerun also passes with no unresolved finding on the changed files
(2026-10-28, scanner completion 18:45 UTC; scanner duration 7 minutes 18 seconds).

On head `aa7319b82d201235c69cf09d497e460c8350feaf`, Dependency Review, Workflow hygiene,
customer-shape qualification and CodeQL now pass. Both full CI runs remain incomplete at this
revalidation; these partial results are not a complete current-head CI verdict. The gateway PR
#4090 remains unchanged, so the production Windows launch blocker remains open.

### Retained-entry boundary repair

The next Windows increment reproduces redirection below the already-validated retention root.
A retained entry replaced with a directory junction was accepted by checkout and kept by pruning;
stored manifests and databases with another hard link were also accepted. Four native regression
cases fail before the repair. They use synthetic runtime-schema databases and real NTFS links.

The store now checks the entry itself with `lstat` before reading its manifest. Retained manifests
and databases must be regular, single-link files; final symbolic links and hard links are refused
before reading/copying the stored file. Checkout returns the existing `integrity-failed` result
and removes the invalid entry, while pruning counts redirected entries as invalid. The runtime's
source-database input semantics remain unchanged.

All four regressions pass after the repair. Two additional read-only hardlink cases prove that
refusal preserves both external file bytes and its read-only attributes. A seventh production
composition case confirms startup removal of a redirected entry, an unchanged external database,
and exactly one existing `coding-runtime.session-continuity` event with the startup correlation,
`action: prune`, `outcome: pruned`, `prunedCount: 1` and `entryCount: 0`. The event passes the
registered Activity Log proof and contains no fixture path; the generated failure-surface
inventory now includes this proof site.

The wider session test selection additionally exposed two path-fixture defects in the native
session-tree suite. Its workspace and moved-directory fixtures now use host-absolute normalized
paths. The previously failing directory tracking and two-job cancellation assertions remain
unchanged, and all **31 session-tree tests pass** after the fixture repair.

The final expanded selection covers ten complete retention, continuation, session-tree, history,
export and import suites: **489 passed, four failed, zero skipped**. The four failures are the
previously documented retention observations (two Unix permission assertions, local file-symlink
privilege and the overlong-filename error behavior). No assertion was relaxed or omitted. Build,
TypeScript/package graph, scoped ESLint and semantic duplication (932 baseline groups) pass.
After regenerating the proof inventory, the complete Activity Log gate again executes all seven
steps: six pass, including all 97 registry tests, and the unchanged support-report scenario step
has 126 passes, 17 failures and five skips. Architecture, negative architecture and release-impact
checks pass; the aggregate remains nonzero and no complete gate pass is claimed.
Required local Sonar passes on the final source/test set with no unresolved findings
(analysis task `fb4b484b-2564-4504-ac52-2dcc27606d68`, 2026-10-28 19:10 UTC). Final formatting,
ADR index and `git diff --check` also pass. No inline review threads are present on PR #4088.

These are deterministic entry/file-link and component proofs, not atomic filesystem-race,
Windows ACL, native-service or full Workbench qualification. The production gateway and source
approval blockers remain open; no W1–W15 acceptance group is closed.

### Windows npm tooling and archive-list parsing

Native Windows execution reproduced the remaining direct-`npm.cmd` start failure in the audit
runner and runtime-candidate packing owner. Both regression cases fail before the repair; the
actual local npm pack fails with `EINVAL`. The audit, OSV waiver-scope, root/workspace SBOM,
release-alignment, runtime-candidate pack and non-managed tool-consumer qualification scripts
now reuse `hostNpmInvocation`, the same trusted shell-free owner as the Activity Log gate.
Arguments, environment/retry limits, advisory verdicts, byte checks and approval gates remain
unchanged. The POSIX release-publishing and canonical performance lanes are outside this Windows
tooling qualification; no package is published and no runtime approval is changed.

The audit regression runs a real local child with synthetic output: literal arguments survive,
exit zero succeeds and an advisory exit remains nonzero. The pack regression uses real npm
11.16.0 with an isolated synthetic package, paths containing spaces/Unicode/shell metacharacters,
and a deliberately failing prepack script. Packing succeeds with `--ignore-scripts`, contains
exactly the intended files, and its reported SHA-512 integrity matches the actual archive bytes.
This is a pack-launch proof, not a Windows OpenCode runtime package qualification or a live audit
against current advisory feeds.

The complete tooling suites also exposed a host-path fixture error and a productive archive-list
parser defect: native Windows tar emits CRLF, but the qualifier split only LF and consequently
misclassified directory/file names. The parser now recognizes CRLF and LF line boundaries without
trimming archive paths. The real staged-package fixture passes; added-file inventory drift and
changed file bytes still fail the existing exact-content checks. The builder's output-path fixture
now supplies a host-absolute path. Its existing macOS candidate `0755` executable-mode assertion
remains unchanged and fails on this Windows filesystem; this is not a passing macOS build proof.

The final seven-suite tooling selection reports **197 passed, one failed, 13 existing platform
skips**. The sole failure is that unchanged macOS executable-mode assertion (`0755` expected,
Windows reports `0666`). Scoped ESLint/Prettier, package build/typecheck/package graph, semantic
duplication (932 baseline groups), shell-spawn guardrails and `git diff --check` pass.
The regular Activity Log command again runs every step: six pass, the scenario step reports
126 passed, 17 failed and five skipped; aggregate exit 1, zero omitted steps. The unchanged
support-report permission/symlink observations remain open. Architecture, negative architecture,
failure-path and release-impact checks pass; this is not a green aggregate qualification.

The required local Sonar scan passes with no unresolved finding on the changed files (task
`0629cfa1-499f-4ee7-902c-7e90147c227c`, 2026-10-28 19:33 UTC). Its final source scope includes
all six tooling owners and all three changed regression suites.

On preceding head `acc954287`, Dependency Review, Workflow hygiene, CodeQL and customer-shape
qualification have completed successfully. Both CI workflow runs are still queued at revalidation.
Draft gateway PR #4090 remains unchanged since 2026-10-26. Neither observation qualifies this new
tooling increment or closes the gateway/source-approval blockers.

### Windows Activity Log scenario fixtures

The next continuation reproduces all 17 support-report CLI failures on head `f94dc59d3`:
85 passed, 17 failed and five skipped. Inspection confirms the production filesystem owner already
reports Windows permissions as `platform-inherited`; Node's Unix mode bits do not attest an NTFS
DACL. No production permission, publication, report-sufficiency or link-refusal rule is changed.

The existing scenarios now additionally plant real Windows directory junctions (including dangling
junctions) and retain hardlink and original file-symlink cases on both platforms. Only native
Windows `EPERM` while creating a file-symlink fixture is reported as an explicit privilege skip;
other errors fail, and privileged Windows CI can still execute the original pins. Reachable
canaries prove live redirects resolve
before the operation is refused. The checks retain target contents, modes, no-overwrite behavior,
missing dangling targets, absence of success events and the failure lifecycle. Default-directory
and Activity Log alias controls also run with native Windows junctions. Replay creation asserts
the existing Windows pre-open `unsafe-target` refusal; POSIX file symlinks and existing regular or
hardlinked files retain the exclusive-create `target-exists` assertion.

Published files must remain regular and single-link. POSIX retains exact `0600`/`0700` assertions;
Windows export completion must state `platform-inherited`, never verified privacy. Two POSIX-only
mode-refusal cases are explicitly skipped on Windows because `chmod(0644/0444)` cannot express the
ACL condition they test. Two new Windows cases verify readable read-only report/segment files,
unchanged read-only attributes and the existing inherited-assurance contract. The formerly skipped
default-directory redirection case now executes on Windows. These are component and fixture
repairs, not NTFS ACL isolation or Windows file-symlink privilege qualification.

The final eleven-file scenario selection reports **144 passed, zero failed, 15 skipped**. Nine
skips are the preserved file-symlink cases, which cannot create their fixtures without Windows
symlink privileges on this host. Six are explicit platform cases: the two POSIX mode-refusal pins,
the existing browser-download mode pin, two POSIX write-permission cases and a macOS firmlink
control. Native junction/hardlink and Windows inherited-assurance cases execute normally. The
operation-catalog checks pass 97/97; regenerating the inventory produces no content change
(608/608 proofs and 30/30 scenarios resolved). Scoped ESLint, strict typecheck, Prettier, semantic
duplication (932 baseline groups) and `git diff --check` pass. POSIX execution remains for the
corresponding CI hosts; native Windows results do not substitute for it.

The regular `npm run check:activity-log` command now **passes all seven checks**, with zero failed
or omitted steps (202.5 seconds). Its build, registry, scenarios, failure-path, architecture,
negative-architecture and release-impact checks all pass on the final expanded fixture matrix.
The required local Sonar scan also passes with no unresolved finding on the changed files (task
`8ae7c84f-b215-4dcf-afca-bd6da65294db`, 2026-10-28 19:56 UTC). The earlier scan was stopped after
the file-symlink matrix was retained; only this final frozen-source scan is the delivery verdict.

### Windows update image locks and handoff paths

The continuation from `53fdbc5be` extends the existing mandatory native cutover probe with a real
`SEC_IMAGE` mapping of a private copy of the probe executable. The mapped candidate refuses an
independent write-open and atomic replacement. The old active file retains its bytes and file ID;
the candidate retains its full executable bytes and file ID. After unmapping and closing the
image handles, the same candidate replaces the active name successfully, keeps its candidate file
ID, and leaves no pending name. This uses the existing production atomic replacement owner,
without a mocked sharing failure or a fallback to copy/delete.

Native MSVC `/std:c17 /W4 /WX /analyze` compilation and actual execution pass on the recorded
Windows/NTFS host: `image-locked=1`, `image-recovered=1`, and all existing allowing/denying-handle,
invalid-candidate, pre/post-termination and contention controls pass. Flush checks report
38/38 before and 42/42 after. The measured probe source SHA-256 is
`83e72d3a8e6dd9a0170a0e6b9f79056847d5edc622530da0ec5a4e42c18a9ea5`; the locally compiled test
binary SHA-256 is `35da99260b9354ef275d6bbe496be2deaf4c15af1e06bc304f135c29cc85d854`.
These are test-probe identities, not runtime/helper approvals. The Windows native-quality gate
already compiles and executes this probe; its existing wiring test now additionally pins that
source, compile invocation, execution and both failure exits. The complete host-changing gate
(including its SMB-share qualification) was not rerun locally; the new native probe itself ran
with the gate's compiler/analyzer flags. Current-head CI remains required.

The six-file generation/handoff/recovery/startup selection initially reports 122 passes, three
failures and one skip. One failure exposes a production path-grammar defect: when inspecting
POSIX package paths on Windows, the layout owner joined their children with the host's Windows
path API. It now explicitly selects `posix` for POSIX syntax and keeps `win32` for drive/backslash
syntax. Exact Linux/macOS child paths and forward-slash Windows drive paths are checked without
changing any release, provenance or generation admission rule.

The other failures occur while creating privileged symlink fixtures. Original directory/file
symlink controls remain executable and explicitly report Windows `EPERM`; separate native
junction controls now verify publication-path and plan-file redirection, reachable positive
controls and unchanged target contents. The oversized-file refusal is a separate test so missing
symlink privilege cannot hide it. The final six-file selection passes **126 tests, zero failures,
three skips** (two unavailable symlink fixtures and the existing POSIX canonical-plan case).
Scoped lint, strict typecheck, formatting, duplication (932 baseline groups) and diff checks pass.
The full regular `npm run check:activity-log` also passes all seven checks in 199.7 seconds:
registry 97/97 and scenarios 144 passed, zero failed, 15 explicit skips. Local Sonar passes with
no unresolved findings (task `569fe986-bf5c-437c-82b1-aa3f7a633816`, 2026-10-28 20:21 UTC).

This is a native image-lock/recovery component proof and a layout repair. It does not execute an
installed Keiko upgrade, original runtime restart, Authenticode release chain or Workbench task;
the image is mapped as executable code but is not a running installed Keiko process. W13 remains
partial, and gateway, source-approval and Windows npm publication blockers are unchanged.

### UI source-evidence CI repair

CI run [40759101186](https://github.com/oscharko-dev/Keiko/actions/runs/40759101186) on the preceding
head `53fdbc5be` reports 11,785 UI tests passed, one failed and one skipped. Its sole failure is the
source-input binding in `globals.css.test.ts`: the earlier Windows npm launcher repair changed the
shared `host-executable.mjs`, invalidating all four visual proof documents. The exact test also
fails locally before repair. The original component, editor, accessibility and running-app producers
were executed again on Windows with the pinned Chromium; all pass, including 427 component probes,
14 editor reference captures, seven accessibility modes and 108 running-app screenshots. The full
stylesheet/evidence suite then passes **281/281**. No source hash was manually rebound and no
producer, fixture, inventory or assertion was relaxed. The evidence and environment are recorded in
[the existing producer record](../design-system/evidence/1300/README.md).

These are seeded static-export UI fixtures, not a working model-backed Windows Workbench or an
installed update qualification. The source-approval and gateway/service blockers remain. The earlier
CI run is not evidence for the new commit; required CI must rerun on its exact head.

## Revalidation on 2026-10-27

The continuation starts from PR #4088 head `475e91a3f9745a70a3371400c9fe265adf363bae` and
integrates completed `dev` work through `44cfbbb3e` (Keiko 1.3.0, including #4092, #4080, #4095,
#4096 and #4098). The original environment and artifact observations below retain their original
source identity; this merge does not turn them into release or final-head evidence.
The public [Keiko v1.3.0 release](https://github.com/oscharko-dev/Keiko/releases/tag/v1.3.0)
was published at 2026-10-26 22:53 UTC (2026-10-26 23:53 Europe/Berlin). Publication does not add
the absent Windows npm runtime target or reconcile this branch's changed helper source pin.

The latest completed [CI run 40403258236](https://github.com/oscharko-dev/Keiko/actions/runs/40403258236),
its duplicate run 40403248564, and customer-shape run 40403248664 failed before functional tests
at `Verify pull-request merge candidate consistency`. The event expected base
`1c4464abbf1b352d3c280e7c67d9dcf2f1b22f10`, but the checked-out GitHub merge commit
`d2bcb8dc4dd6f91fc79a713d2e13346d0c309364` had release commit
`f9b26cc59b8f5a383fc88775114a3397da0bd67e` as its first parent. This is a base/merge-ref race,
not evidence that those platform tests executed and failed. Dependency Review, Workflow hygiene,
CodeQL and semantic duplication passed. The consistency guard remains unchanged; the updated
feature branch requires a fresh GitHub merge candidate and new current-head results.

The sole merge conflict was the generated semantic-duplication baseline. Regenerating it with
the existing shrink-only producer preserves both changes and reduces 933 groups on `dev` to 932.
Fresh native Windows `npm ci` installs the current lockfile (989 packages, zero audit findings);
build, typecheck and package graph pass. Nine affected test files yield **138 passed, one failed,
five skipped**. The failure is the unchanged macOS native-profile PATH fixture constructing a
POSIX policy with Windows temporary paths (`runtime-gateway-policy-invalid`); the five skips
remain explicit foreign-platform proofs. The real supervisor harness separately passes ordinary
and detached descendants, cancellation and control EOF against the retained quality-build binary.
Changed-file ESLint/Prettier, semantic duplication, architecture and negative architecture checks
also pass; all five relative documentation link targets resolve.
The required local Sonar rerun passes without unresolved findings (analysis task
`965f8eb0-c6f1-406a-a3b7-9e288b35c83e`). Its first attempt aborted with an unresponsive JavaScript
bridge and provides no successful verdict. The retry uses the repository-supported 8-GiB analyzer
heap and, after the merge commit, the normal 19-file feature diff against `origin/dev`.

The two substantive blockers remain unchanged:

- The helper approval test still gives **four passed, one failed**, with approved source
  `88fb376091f406c3fa63c05d0f963d7ba038f650c0824f893ac77089bb30b28b` versus current source
  `29f5e262d3d268b9785a1a2ae7a2875107a5ce106f1cb7d655ec37e97bf0249b`.
  No runtime approval, source pin or assertion is changed.
- [PR #4090](https://github.com/oscharko-dev/Keiko/pull/4090) remains draft at
  `38f7e01d432e283ca14c21e9f7e650c4085559d0`. Installed service/state machine, helper/server
  composition, restart reconciliation, installer/runtime packaging and actual Workbench execution
  remain outstanding. Production still refuses non-macOS gateway confinement before spawn.
  Its [diagnostic run 40384624097](https://github.com/oscharko-dev/Keiko/actions/runs/40384624097/job/121789510335)
  has completed with failure: the host-to-AppContainer HTTP control still times out
  (`winsock=10060`) for IPv4 and IPv6, including the unfiltered inbound-provisioned controls.

No inline review threads or PR discussion findings were present when rechecked. Full W1–W15
acceptance and merge readiness remain unclaimed.

### Published Windows helper execution

The newly available `v1.3.0` Windows portable archive was downloaded separately, without running
the installer or starting a product instance. Its 193,372,622 bytes match the published manifest
and SHA256SUMS: `47ebc7321bb28c5d6cf18b90c0669c457d6d2b33bfce0e462c2f2a9d9d715410`.
The existing `verifyPortableReleaseTrust` verifies the manifest using Keiko's built-in trusted
public keys (`ok: true`, metadata version 424854975). Only the two uniquely named native helper
entries were extracted; their lengths and hashes match that verified manifest:

| Helper                | Bytes   | Published and measured SHA-256                                     |
| --------------------- | ------- | ------------------------------------------------------------------ |
| Runtime supervisor    | 115,712 | `8fb041805d804904bfe89684b8122e4f78bd217ab28693b50c6fbaf6fc255578` |
| Secure workspace read | 129,024 | `1bebc2ccfc3fe1b0f9f5a8ce07219303c58939612c433c7bb2661cc6579b64f3` |

The existing native harnesses execute these exact release bytes:

- `node native/runtime-supervisor/test-protocol.mjs --helper <extracted-supervisor>`:
  **PASS**, ordinary and detached descendants, cancellation and control EOF, with real live-PID
  positive controls and disappearance checks.
- `node native/secure-workspace-read/test-protocol.mjs --binary <extracted-secure-read>`:
  **PASS**, including spaces/Unicode, case/root aliases, long paths, ADS/device namespace refusal,
  file-generation and ancestor-alias consistency. All 32 file-generation reads observe known
  bytes, with nine mutation attempts, eight after spawn and five sharing denials. Load observations:
  1,000 sequential reads, p95 5.8 ms; 100 concurrent reads in 406.4 ms; resource delta zero.

This advances W2/W4/W7 component evidence from locally built helpers to published portable bytes.
The release's own signing report and runtime activation trust anchor remain
`evaluation-unqualified`, with no verified Authenticode publisher chain or timestamp. The release
manifest signature proves provenance; it does not replace those platform or product qualifications.
No complete portable install/start, Windows npm package, Workbench model turn, upgrade or rollback
is claimed. The optimized shipped supervisor passing does not invalidate the independently
reproduced unoptimized handle-lifetime defect repaired by this PR.

## Environment and artifact identity

| Item           | Observed value                                                                                                                        |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| OS             | Windows 11 Home 25H2, build 26200.9711, x64                                                                                           |
| Filesystem     | Local NTFS volume; separate Git linked worktree                                                                                       |
| Product source | Keiko 1.2.7, base `37b1ee9d0c6308b1a59eef3470aa47036fb8362b`                                                                          |
| Node / npm     | Node 24.18.0 / npm 11.16.0, isolated toolchain; the host default Node 22.16.0 is outside the declared engine range                    |
| Installation   | Fresh `npm ci --no-audit --no-fund`, 989 packages; package build and typecheck passed                                                 |
| OpenCode       | Approved Windows x64 payload, `opencode v2.1.4`                                                                                       |
| ripgrep        | Approved Windows x64 payload, 15.1.0, revision `af60c2de9d`                                                                           |
| Helpers        | Locally built by the existing dev-lane staging script using MSVC; no release attestation                                              |
| Evidence class | Native Windows component execution and static production-path inspection; not a signed release qualification or model task comparison |

SHA-256 identities of the initially staged executables:

| Component             | SHA-256                                                            |
| --------------------- | ------------------------------------------------------------------ |
| OpenCode              | `b12b0613e9b4a491e5b12d90a5e9bbae6d261fe9688c82bf73125a036963d399` |
| ripgrep               | `decdd4992f3f1b9a5ef9898f1b40ab16886d579d6516b4efd3d5eaa19364e408` |
| Runtime supervisor    | `3c4686521deb13747cc18ba68632e978128dbd69471d04302f0cd6e303687e25` |
| Secure workspace read | `717342608116797c0b347aaf6a0f7782d356675033b07ef8139c4e53dae42335` |

The initial extended supervisor harness was run against these exact supervisor bytes. Subsequent
execution of the quality-gate build exposed the handle-array lifetime defect described below;
that defect is now repaired in the supervisor source. The dev-lane source-tree digest
also covers fixture source, so restage after applying this change before testing dev-lane discovery.
Locally compiled helper hashes identify this run, not newly approved distributed binaries.

## Executed checks

Commands are relative to the checkout and use the supported Node/npm toolchain above. Tests ran
on native Windows, outside the agent execution sandbox where it prevented Vitest cache renames.
No customer model, secret, endpoint, workspace, or private runtime log was used. The privileged
WFP follow-up below ran only on a disposable GitHub-hosted Windows runner.

| Command / check                                                                                                                              | Result and limits                                                                                                                                                                                                                                        |
| -------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `npm run build:packages`; `npm run typecheck`                                                                                                | PASS, including compiler and package graph checks                                                                                                                                                                                                        |
| `node scripts/stage-dev-coding-runtime.mjs`                                                                                                  | PASS: approved 2.1.4 payload and both local Windows helpers staged                                                                                                                                                                                       |
| `node scripts/provision-ripgrep.mjs`                                                                                                         | PASS: pinned archive and extracted `rg.exe` verified                                                                                                                                                                                                     |
| Staged `opencode.exe --version`; `rg.exe --version`                                                                                          | PASS: 2.1.4 and 15.1.0                                                                                                                                                                                                                                   |
| `node scripts/testing/test-windows-gateway-filters.mjs`                                                                                      | PASS: C compiler/analyzer and policy validation. Default mode installs no WFP filters and proves no network isolation                                                                                                                                    |
| `node scripts/testing/test-windows-gateway-filters.mjs --guarded-lifecycle`                                                                  | BLOCKED: the sandboxed attempt compiled and passed policy validation, then returned Win32 `ERROR_ACCESS_DENIED` (5). Privileged filter-state proofs remain assigned to disposable Windows runners; no local socket-proof was run                         |
| `node native/runtime-supervisor/test-protocol.mjs --helper .portable-sidecar-payloads/windows-x64/native/keiko-runtime-supervisor.exe`       | PASS: actual helper, ordinary and detached descendants, cancellation and control-pipe EOF. Both PIDs must be live before cancellation and gone afterward; explicit cancellation additionally requires zero active Job Object processes before completion |
| `node native/secure-workspace-read/test-protocol.mjs`                                                                                        | PASS: source-built helper, protocol, controlled races and load tests. Observed load sample: 1,000 sequential reads, p95 5.6 ms; 100 concurrent reads, batch 386.9 ms; resource delta 0. These are local observations, not canonical performance budgets  |
| `node native/secure-workspace-read/test-protocol.mjs --binary .portable-sidecar-payloads/windows-x64/native/keiko-secure-workspace-read.exe` | PASS after the fixture repair described below, against the same staged bytes: 32/32 known-generation reads, concurrent ancestor-alias proof and load tests; p95 5.7 ms, concurrent batch 387.4 ms, resource delta 0                                      |
| `node scripts/__tests__/windows-git-reparse-smoke.mjs`                                                                                       | PASS: actual Windows Git executable reparse containment                                                                                                                                                                                                  |
| `node scripts/__tests__/windows-cmd-spawn-smoke.mjs`                                                                                         | PARTIAL: real ordinary `.cmd` and npm-shim argv/injection cases and fake/junction SystemRoot refusals pass. The mandatory final file-symlink probe still fails with `EPERM`; the command exits nonzero and reports no overall PASS                       |

Two diagnostic Vitest selections were also executed:

- Baseline: `windows-shell`, `runtime-gateway`, `devLanePortableCodingRuntime`,
  `productionOpenCodeBackend`, `nativeRuntimeProcessBackend`, and `runtimeProcessSupervisor`:
  **227 passed, 27 failed, 25 skipped** across six files. Failures are in the native gateway and
  production-backend suites; POSIX/macOS filesystem fixtures reach host-canonical path validation
  on Windows (`runtime-gateway-policy-invalid`). Platform-specific OS proofs explicitly skip.
  This is not a green Windows suite.
- Focused: `nativeRuntimeProcessBackend.gateway-confinement-logging`,
  `nativeRuntimeProcessBackend.gateway-abstraction`, `nativeRuntimeProcessTree`,
  `check-windows-native-quality`, `build-runtime-supervisor`, and `native-protocol-source-contract`:
  **63 passed, one failed**. The remaining failure is the macOS sealed-helper case reaching the
  same filesystem-policy validation. The four refusal-logging tests pass, including the body-free
  `runtime.confinement.failed` event and refusal before spawn. These are unit tests, not a live
  Workbench service run.

The eight pure `runtime-gateway` policy failures were subsequently isolated and repaired: the
POSIX filesystem capability used the inspecting host's `node:path` implementation. It now uses
explicit POSIX semantics, including normalization and descendant checks, on every host. The full
file passes on Windows (**37 passed, 25 existing macOS OS-proof skips**), including Windows drive,
UNC/device path, root, normalization and sibling/traversal refusal controls. This does not admit a
Windows filesystem capability or enable a native launch. The broader selection still reports
**20 failed, 132 passed, 25 skipped**: those remaining tests construct macOS/Linux native services
using real Windows temporary paths, and one requires unavailable symbolic-link privilege. They are
not represented as successful native Windows or foreign-platform execution.
The direct backend consumer suite `backends.test.ts` also passes all 39 tests on Windows after
this repair. Policy inspection and these seam tests remain distinct from real OS confinement.

A follow-up selection of Windows security/shell, workspace paths/discovery, checkout binding and
portable handoff tests produced **344 passed, 21 failed, 12 skipped** across 11 files. Seventeen
failures came from POSIX-only test roots and path comparisons, or the directory-link fixture:
`paths.test.ts` and `workspacePathDiscovery.safety.test.ts` now use host-absolute paths, and the
native directory-alias case uses real Windows junctions. All **36 tests in those two files pass**
after the repair, preserving denial, incomplete coverage, abort/deadline and root-rebinding checks.
The other four failures in the selection require symbolic-link privileges (system binary identity
and portable handoff files); none was converted into a skip. The checkout-binding suite and
portable discovery suite passed in the initial selection. These component results do not qualify
a running Workbench or installed upgrade.

The native secure-read protocol harness also now exercises spaces and Unicode in actual directory
and file names, ASCII case aliases, alternate root separator spelling, an existing relative path
beyond 260 characters, an existing NTFS alternate data stream, and device/namespace root refusal.
Successful reads must return the exact expected bytes; rejected reads must remain content-free.
Both the source-built helper and the unchanged staged helper pass, together with the existing
link/race/load controls. The staged follow-up observed 32/32 known-generation reads, 11 replacement
attempts (10 after spawn), seven sharing denials, p95 5.5 ms and resource delta 0.

The shell harness now performs its mandatory final-binary symlink probe after its independent
live argv/injection checks. Missing file-symlink privilege therefore leaves useful component
evidence while still failing the complete smoke. No assertion, privilege requirement or exit
status was relaxed.

The existing Windows gateway development workflow also passed on the disposable `windows-2025`
runner: [run 40392166306](https://github.com/oscharko-dev/Keiko/actions/runs/40392166306), exact head
`1048f05e96aefbc6e25c67ed03a5bd7500118368`. It compiled/analyzed the C sources and passed dynamic
filter cleanup, durable-deny guard cleanup after gateway permit revocation, and real AppContainer
socket probes for IPv4 and IPv6. Both process trees and their descendants reached all seven
baseline connections before filtering; with filters, both trees produced five observations with
only the gateway TCP bit allowed, and neither UDP receiver observed a datagram. The policy and
socket proof sources are unchanged by the subsequent path/fixture increment. This is executable
component evidence, not installed-service, crash-recovery or production launch qualification.

The preceding head `5576b9046ffb75bd064517dc6502e6abf4900d07` also completed the hosted
[Windows cross-platform job](https://github.com/oscharko-dev/Keiko/actions/runs/40386177102/job/121803672625).
It passed the full native-quality gate, both supervisor descendant variants, the complete shell
smoke (including its privileged final symlink control), Git reparse checks, checkout binding
(30 passed, one skipped), and handoff fixtures (41 passed, one skipped). Product npm/Yarn smoke
passed with optional dependencies both omitted and included. Those package-install smokes do not
provide a Windows npm coding-runtime package or an admitted Workbench service. The latest path
extensions still require their own current-head CI results.

That earlier CI run was not wholly green: the npm helper-source approval test detected the changed
protocol harness in the pinned source tree, and the macOS coalesced-handoff fixture timed out
without reaching its selected owned version. The source-digest mismatch reproduces locally
(four approval tests pass, one fails). No approval is changed merely to hide this mismatch.
The existing portable helper qualifier now records the binary hash, size, target and source-tree
hash after a successful native build and smoke, before temporary artifact cleanup. This provides
reviewable rebuild evidence without approving or publishing a runtime. Its native Windows tests
and the workflow module-graph suite pass all 12 cases; two existing module-graph fixture path
expectations now use host path separators. Requalification and source-pin reconciliation remain
required before merge. The identity-output increment also passes targeted ESLint/Prettier and the required local Sonar rerun (analysis task `e0c7f39d-724f-4dcb-a389-c9d84f564fff`).

The first ARM64 identity receipt on head `c758a9e1e` passed its native smoke but used the qualifier's
temporary basename `helper`, unlike the npm builder's `keiko-secure-workspace-read`. Its 34,872-byte
artifact is not used to replace the 34,888-byte approval. The qualifier now uses the shipped
basename: the [Mach-O code-signature layout](https://llvm.org/doxygen/MachOLayoutBuilder_8h_source.html)
includes the output filename, so equal compiler inputs alone do not make differently named build
outputs comparable. The six native Windows qualifier tests pass again after this correction.
The full macOS native-quality step on `c758a9e1e` also passed, including the previously failing
coalesced-handoff case; no handoff production code or timeout was changed.

The corrected-basename rebuilds on `abffb2e942c561da20932db4f05ab2343407ed90` both pass native
qualification, but neither reproduces its existing approved binary hash:

| Target      | Rebuilt SHA-256                                                    | Bytes  | Hosted evidence                                                                                     |
| ----------- | ------------------------------------------------------------------ | ------ | --------------------------------------------------------------------------------------------------- |
| macOS ARM64 | `a94c71bd6ca2bafdf00148e0ce585c082d88d9c0ad3230262cc315170c95621a` | 34,888 | [job 121844786821](https://github.com/oscharko-dev/Keiko/actions/runs/40399793207/job/121844786821) |
| macOS x64   | `27c246af9d5967711d39e7fec2513af7495c52fe25d4d12e32fad8a3babd9eb8` | 18,160 | [job 121844786855](https://github.com/oscharko-dev/Keiko/actions/runs/40399793207/job/121844786855) |

Both receipts bind source tree `29f5e262d3d268b9785a1a2ae7a2875107a5ce106f1cb7d655ec37e97bf0249b`.
The retained approvals are `1c758e0c05e90daac97ed6615ed4f6cc0a324c0304b5ea0d40417fdeb759b6a7`
and `2b722685dc1059a9eec75164e8f5157602a7802cf6a5b27da6f2a9fd78e07ac6`, respectively.
Fetching their pinned source commit `330a71436d0d739bac2cfe7f8dd4c577f6344cf9` and comparing the
whole helper directory confirms that only `test-protocol.mjs` changed; the productive C input is
byte-identical. The build recipe is not identical: since that commit,
`scripts/build-secure-workspace-read.mjs` added `-mmacosx-version-min=13.0` for both macOS targets.
The existing calibration also records Darwin 27, while these rebuilds used macOS 15. The receipts
do not isolate the contribution of compiler, SDK and deployment-target differences. Successful
smoke execution does not by itself approve different binary bytes. The npm source-pin gate therefore
remains unresolved pending the governed runtime-package rebuild/qualification/approval path;
neither the binary trust anchors nor the source-consistency assertion were relaxed. The qualifier
basename correction passes all six local tests, ESLint/Prettier and local Sonar (analysis task
`e7d4bd5d-94b5-43ba-8cab-a941ef0168fd`).

On the same head, all four portable secure-read jobs pass (Windows x64, Linux x64, macOS ARM64
and x64), and the macOS cross-platform job passes. The
[package coverage shard](https://github.com/oscharko-dev/Keiko/actions/runs/40399793207/job/121844427340)
still fails only the source-pin assertion: **15,542 passed, one failed, 101 skipped**. These are
head-specific component results, not a green required-check set or completed Windows acceptance.

Before this PR can merge, the release owner must reconcile the source pin through the existing
runtime-package builder and candidate qualification. Use the measured helper identities above as
review inputs, verify the complete package candidates, and preserve compatibility with already
published packages (the main package selects runtime version 1.1.4). Merely replacing the current
binary pins can refuse an installed package; merely changing the source hash misstates the old
binary's provenance. Issue #4068 W13 reserves release-approval changes to the owner release step.
No package was published and no runtime approval was changed in this qualification increment.

The follow-up diff passes typecheck/package-graph, targeted ESLint/Prettier and local documentation
link checks. The required local Sonar gate was rerun against this diff and again reported no
unresolved finding (analysis task `8a95a402-03d2-4345-863a-be1b9673b34a`).

Final checks of this increment: the five directly affected supervisor/logging/build/native-quality
test files pass (**58 tests, zero skips**); the separately diagnosed macOS abstraction case above
is not included in that scoped count. Typecheck, targeted ESLint/Prettier, MSVC `/W4 /WX /analyze`
on the changed C fixture, PowerShell syntax, the ADR index and all four changed documentation
files' relative links/anchors pass. The prescribed local Sonar gate passed on 2026-10-26 using
the existing Ubuntu/WSL Docker engine, repository-pinned analyzer images, Node 24.18.0 and verified
Compose 5.6.1. Docker Desktop's Windows-side engine remained unavailable. SonarJS does not certify
the native C code, which has separate compiler/analyzer and process-lifecycle evidence above.
No full Windows native-quality gate pass is claimed: that gate also includes privileged SMB and
.NET checks beyond this local run.

The initial concurrency review inspected
[#4076](https://github.com/oscharko-dev/Keiko/pull/4076) while open. It subsequently merged into
`dev` at `1c4464abb`; this branch integrated that completed work before the follow-up runs above.
Its macOS runtime-package pin and native journey repairs do not supply Windows runtime approval.

The missing gateway implementation is owned by [#3423](https://github.com/oscharko-dev/Keiko/issues/3423)
and [#3666](https://github.com/oscharko-dev/Keiko/issues/3666), with current work in
[draft PR #4090](https://github.com/oscharko-dev/Keiko/pull/4090). Its unmerged record identifies an
additional host-to-AppContainer HTTP control-route blocker; successful outbound filtering alone
does not establish OpenCode service connectivity. Its service, installer and production launch
composition remain incomplete. That branch was inspected for dependency coordination only;
no unfinished implementation or its results were imported as this branch's qualification.

## Acceptance disposition

| Group                                | Evidence / remaining work                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| W1 — OS boundaries                   | PARTIAL. Installed transport passes on a hosted runner. A confined root is denied foreign processes, sensitive files, the credential store and ungranted writes, against an unconfined control (see the 2026-11-03 section). On Windows 11 hardware (2026-11-07) the boundary test passed under the production guard: the confined root was denied the user's persisted environment, the key's access list was restored exactly, and the B1 grants denied another worktree, a user checkout and writes to the runtime root (see "The boundary test on the real key"). The sweep of stale tree entries a crashed supervisor left is implemented and unit-tested (2026-11-07); no launch through the installed broker has run it yet. Open: the elevated installed-transport and foreign-port proofs on Windows 11, and Smart App Control, which refuses unsigned locally built binaries (off on the development host).                                                                                                                                                                                                                                                                                                                                        |
| W2 — Owned process tree              | PARTIAL. Coding and MCP roots enter their kill-on-close jobs at creation. Ordinary and detached descendant cancellation, control EOF, MCP owner death and final stdio drain pass. An open recursive watch does not hold a task workspace in place: it can be deleted while watched (2026-11-08). A confined Workbench run stopped mid-turn on Windows 11 cancels its model call and leaves no per-run supervisor, runtime or `rg` process (2026-11-08, see "Stop, expiry and a cut stream"). Watchers and Workbench concurrency release remain open. After 13 confined Workbench runs on Windows 11 (2026-11-07) no runtime, per-run supervisor or `rg` process was left; no run was killed mid-turn.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| W3 — Customer installs               | PARTIAL. Published 1.3.3 root CLI/UI installation, package.json start, restart and npx pass on Windows x64. A customer Windows coding-runtime package, installed upgrade and an admitted model-backed task remain open.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| W4 — Artifacts / approvals           | PARTIAL. Approved OpenCode/ripgrep and published v1.3.0 portable helper bytes verified; release helpers pass isolated execution. Portable remains evaluation-unqualified; Windows npm approval and installed retained-state/stale-helper proofs remain open                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| W5 — Platform lanes                  | PARTIAL. The Windows reference runner builds the actual supervisor, tests SCM admission and executes the MCP harness. Feature pushes also require a real gateway TCP connection. Required product CI and full hardware qualification remain open. On 2026-11-01 the full coding-runtime suite ran on a Windows 11 host and its failures were repaired at the owning layer (see below).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| W6 — Three-mode task comparison      | PARTIAL. On 2026-11-07 one write task ran on Windows 11 in all three modes, with a scripted gateway and with a model the Windows owner selected (remote OpenAI-compatible endpoint). Each mode reached a verified commit and asked exactly the decisions its mode requires; one of two Ask runs ended without a commit through model behaviour. Dev checkout and dev-pinned broker only (`functional-not-platform-qualified`), one task, one model. The Windows runtime package approval (W3/W4) remains open                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| W7 — Windows paths / filesystem      | PARTIAL. Git reparse, checkout binding, portable discovery, and source-built/staged secure-read paths and races pass, including Unicode, case aliases, long paths, ADS and namespace refusal. Host reads of instructions and registries refuse device, UNC, stream and device-name paths before any filesystem call, and prompt file and media references refuse streams and device names (2026-11-08); external read roots are macOS-only and refused here. Linked-worktree `gitdir` and `commondir` pointers that name anything but a local drive path are refused before any filesystem call. A watched root that moves raises the `root-replaced` rescan instead of false deletions, and the UI database and memory directory workspace rules hold under letter case (2026-11-08). Workbench edits reach hidden files (dropping their attributes) and refuse read-only files with a full rollback. The live Editor/Files journey after such a move shows the rescan notice and no deletion (2026-11-08). A linked worktree moved by `git worktree move`, or renamed and repaired, refuses at its registered path and binds at the new one only when reselected, and the watcher reports changes in linked worktrees with spaces and Unicode (2026-11-09) |
| W8 — Shell / real repair             | PARTIAL. On native Windows the project's own Vitest runs red, green after the repair and red on a regression through the real `npm.cmd`, `npx.cmd` and `vitest.cmd`, and hostile arguments arrive byte for byte. This qualifies the shell path only. Governed verification stays container-backed by decision (ADR-0043 D20), and that loop is not yet qualified. On 2026-11-07 the model loop ran in the Workbench with the owner-selected model: a failing `node:test` test was repaired and verified green in the container, in Ask and Supervised modes. On 2026-11-08 Java, Maven and Gradle were found unsupported on Windows by scope: the mapped profile has no shell, and governed verification knows only the npm family. A container step no longer asks the host `PATH` for its tool (repaired); Yarn without an installed tree still dead-ends as `native-shell-required` (see "Yarn and Java toolchains"). Governed creates below new directories and Git snapshots, both previously refused on Windows, are repaired. Targeted test paths derived on Windows now reach the container with POSIX separators (repaired; before, they selected no test)                                                                                          |
| W9 — Persisted sessions / locks      | PARTIAL. Synthetic-schema SQLite WAL snapshots, exclusive-lock failure/recovery, retained-state integrity, history/export/import and Windows junction refusal executed. Retained entries and checked-out copies now carry a protected DACL with read-back, and a failure refuses the retain (ADR-0182 D4). Entries a process holds open no longer turn a published retain or a refusal into a failure; a pruning counts and retries them. A file-symlink case stays host-privilege dependent. Original-runtime restart, resume, fork, compaction, a move into a new root and a runtime killed mid-turn pass through the store and binding owners with a scripted gateway, after repairing a refusal of every real retain and a race on `session.move` (see "Session continuity on the original runtime"); both suites pass unchanged on OpenCode 2.2.5. A Workbench follow-up resumed and retained its session live on Windows 11 (2026-11-07). Live authority expiry settles `envelope-duration-exhausted` and cleans the process tree (2026-11-08); undo needs the native profile. The memory vault now closes its SQLite handle on dispose and failed initialization (WAL checkpoint, removable state directory).                                         |
| W10 — Agents / IPC / active input    | NOT RUN. Native capabilities are unavailable under the retained mapped profile. Native local MCP servers are now refused statically on a platform without an env-scrubbing launcher (`openCodeNativeMcpAdmission` omits them with their tools and grants and records `coding-runtime.native-mcp-local.refused`, a count only; remote and relayed servers are unaffected), so `/usr/bin/env` is never emitted for Windows; this is a unit-level refusal only, not a Windows pass, and there is still no Windows launcher and no native Windows MCP execution claim; W10 stays open. The MCP, plugin and remote-skill registries and global configuration, previously always refused on Windows, are now read through the DACL check (component only)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| W11 — Network / environment          | PARTIAL. On the installed path the attested IPv4 TCP port connects under the per-run exemption (ADR-0043 D18) and the hostile port is denied. A confined root reaches the attested gateway under an untrusted SystemRoot after the supervisor repair; the hostile port is denied. A mapped launch keeps host proxy, CA, OpenSSL and credential settings out. Fixture waits and cancellation pass on Windows 11. Chat through a loopback fault injector retries 503, cut and silent streams, exhausts with a Support ID, honors the 300 s silence floor and closes the provider socket on cancel. Open: a model-backed task (blocked on owner approval), real proxy/CA/OpenSSL/FIPS behavior, inbound sidecar control, and fragmented answers from a real provider.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| W12 — Visible identity / state       | PARTIAL. A live run's model and agent are stated by the server and survive a browser reload, and readiness names the tool profile, so a mapped profile is never labeled native. Real Workbench runs on Windows 11 (2026-11-07) showed the edit review, approval cards and commit results, and recorded the agent and a model digest. A cut model stream shows a plain notice and the retried answer, never the partial text (2026-11-08). Interrupted and large-output rendering has hermetic component evidence (2026-11-09) and one fixed rendering defect, not yet a live Workbench run; attachments remain open. A server restart reports the identity as not reported                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| W13 — Upgrade / rollback             | PARTIAL. Published v1.3.0 helpers executed; native candidate-image lock refusal and recovery preserve bytes and file identities. Generation/handoff/recovery components pass. No installed upgrade/rollback or original-runtime retained-state qualification; Windows npm runtime pair remains absent                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| W14 — Large repositories / resources | PARTIAL. First Workbench measurement on Windows 11 (2026-11-07): a read-only task on a 9,923-file repository finished in 62 s; its repository searches took 27.5 s (time limit) and 22.5 s, and the answer was wrong. No reference budget was compared, so this is no pass. Secure-read load observations above cannot substitute for it. On 2026-11-08 the cause was found and repaired: every searched file re-resolved the workspace root's realpath (see "Repository search root identity"). The same search on Linux on the same host takes 6.2–7.0 s against 13.9–14.6 s with identical call counts; Windows pays about ten times more per `realpath` and `lstat`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| W15 — Private skills / races         | PARTIAL. On 2026-11-07 an owner-selected model on Windows 11 discovered the one approved skill and invoked it exactly once through the Gateway. Compaction, revision replacement, races and multi-turn repair remain open. The hermetic skill suites pass on this host and do not count as execution evidence                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |

## CI and remaining capability gaps

The Windows leg of `portable-secure-read` invokes `npm run check:native:windows` (until #4931 the
Windows leg of `cross-platform-smoke` did).
[`check-windows-native-quality.ps1`](../../scripts/check-windows-native-quality.ps1) now invokes
[`test-protocol.mjs`](../../native/runtime-supervisor/test-protocol.mjs) with the exact helper it
just compiled, and fails on a nonzero result. The harness runs cancellation and owner-control EOF
against both ordinary and `DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP` children. It checks live
positive controls and PID disappearance, and reports native execution separately from the explicit
non-Windows source-contract-only skip. No workflow condition or required check is relaxed.

The new Windows CI invocation found a supervisor defect hidden by the optimized local build:
`initialize_startup_info` passed a callee-local handle array to `UpdateProcThreadAttribute`, which
retains its pointer until the attribute list is destroyed. The unoptimized quality build then
failed `CreateProcessW` with `ERROR_INVALID_PARAMETER`. The exact CI compiler/linker options
reproduced this locally. Keeping the array in the launching caller until attribute-list teardown
fixes the lifetime; the same build now passes both descendant variants and both termination paths.
The existing launch/reap/error protocol and body-free server lifecycle logging remain unchanged.
The [Windows API lifetime contract](https://learn.microsoft.com/en-us/windows/win32/api/processthreadsapi/nf-processthreadsapi-updateprocthreadattribute)
requires this storage lifetime independently of compiler optimization. Restaged/distributed helper
identities must be regenerated and qualified; the initial hash above is not the repaired binary.

A subsequent runner exposed binary fixture output passing through Windows CRT text mode: a
process-ID byte equal to `0x0a` gained a carriage return, corrupting the observed PID. The fixture
now writes the frame with `WriteFile`. A deterministic encoding check includes newline, carriage
return, NUL and EOF bytes; it failed with the old writer and passes with the repair. These synthetic
values are used only for serialization, never as process-liveness evidence. The actual ordinary and
detached descendants still pass both cancellation and control-EOF probes locally.

The initial staged-helper concurrency run failed its positive control: all 32 reads returned
`CHANGED_DURING_READ`. The updater created and removed temporary siblings of the target, changing
the root directory metadata even when Windows sharing protection correctly denied target
replacement. Moving those temporary files into a pre-created staging subdirectory removes that
unrelated ancestor churn. Atomic replacement still targets the same file, and all race, known-byte
and positive-success assertions remain active. The same unchanged staged helper then passed, with
32/32 known-generation reads, nine mutation attempts (eight after spawn) and five sharing denials.
No production helper guard or accepted status was relaxed.

The source-built secure-read protocol, released-helper qualification and live OpenCode service
tests are separate evidence classes. This increment does not add a passing substitute for the
unavailable service. The existing `productionOpenCodeBackend.functional.test.ts` dev-lane discovery
cases are macOS-only; `opencodeRuntime.real.test.ts` additionally retains old 2.0.10/POSIX staging
assumptions. The generic functional supervisor is a test seam, not the production Windows boundary.

Under `direct`, the governed tool facade remains the effect owner. Native shell, filesystem,
MCP/plugin/configuration, agent/Code Mode, native snapshot/session and native input-reference parity
must not be inferred from a mapped task. The full inventory and current dispositions remain in the
[capability matrix](opencode-capability-parity.md).

Historical dependency order before SCM integration (see the current priorities below):

1. Integrate and qualify Windows gateway confinement through the existing native backend and
   helper owners, with actual positive/negative network controls and inherited descendant policy.
   Keep current refusal until that proof exists; WFP policy parsing alone is insufficient.
2. Run the shell smoke on a host with file-symlink privileges. Reconcile the
   Windows applicability of native/POSIX test fixtures without counting skips as execution.
3. Extend the existing npm builder/discovery approval path for Windows; obtain the release owner's
   approved package/helper versions and publication. Do not invent approval digests or bypass them.
4. Execute the remaining W1–W15 matrix with the model and Gateway configuration the Windows owner
   selects for each run, isolated synthetic repositories and body-free Activity Log evidence,
   including installed portable/npm upgrade/rollback and all three authority modes. Do not close
   #4068 on this component increment.

## Dev integration revalidation — 2026-10-31

PR #4088 integrates `dev` at `55e4b02b2131f35b2afd7063604eba227f74da1e`.
The supervisor harness retains the binary PID encoding regression and both ordinary and
detached descendant cancellation/control-EOF checks. It also executes the new MCP stdio
ownership and final-response drain checks from `dev`; the complete native Windows harness passes.
The fixture preserves both the observation-encoding and MCP argument probes.

The supply-chain merge retains the current production dependency-closure projection and applies
the existing trusted Windows npm invocation at its shared `npmJson` owner. The real Windows gate
emits all 28 workspace SBOMs and accepts their licenses. The targeted supply-chain, host-executable
and supervisor-build suites pass 63 tests with nine existing platform skips. Package build,
package graph, TypeScript, scoped ESLint/Prettier and semantic duplication pass; the latter retains
920 baseline groups without widening the baseline.

All four original #1300 visual producers were regenerated for this combined source: 427
component probes, 14 editor captures, seven accessibility modes and 108 browser captures pass.
The complete stylesheet/evidence suite passes 281 tests. The separate dependency-inventory
test reproduced a Windows separator mismatch; normalizing only path notation restores both
tests while preserving every dependency assertion. This is fixture evidence, not W1–W15 closure.

The runtime-approval suite still has four passes and one failure: approved helper source
`88fb376091f406c3fa63c05d0f963d7ba038f650c0824f893ac77089bb30b28b` does not match
`29f5e262d3d268b9785a1a2ae7a2875107a5ce106f1cb7d655ec37e97bf0249b` on this branch.
Passing the same suite on another branch does not qualify this source. Release-owner approval
and the previously identified reference-environment measurements remain separate obligations.

The latest [Windows gateway run for #4090](https://github.com/oscharko-dev/Keiko/actions/runs/41147212616)
passes on `5499afbef1c646ac52935daecd809bc30ba59b80`, including both socket proof modes.
This supersedes historical socket timeouts, but does not implement the installed service or
qualify Workbench acceptance. The regular PR CI remains separate: its merge-candidate guard
rejects a candidate based on `55e4b02b2` when the event expects `18648cad9`, and workflow hygiene
reports dependency advisories in `glob` and `minimatch`. No guard, approval or advisory is waived.

## Unsafe Job Object admission on 2026-10-31 (W1/W2 component)

On Windows 11 Home 10.0.26200 x64, NTFS, Node 24.18.0, the default
`node scripts/testing/test-windows-gateway-filters.mjs` run compiled the native
fixture with MSVC and reported `gateway-policy-validation: passed` (exit 0).
The run used production WFP sources from `377ce5ddd898587c6e045bde817e2e1b3930b27a`
with the additional Job Object cases in this change. SHA-256 of the test executable
was `159682bd233b7d18d993bb4c9ed2c6ed6b9eacc5a96cc45f55f4bea987cfa97d`.

Both guarded open and recovery rejected real jobs missing kill-on-close, or permitting
explicit or silent breakaway despite kill-on-close, with `ERROR_INVALID_PARAMETER`.
The fixture retained no job or engine handle. This default validation mode installs
no filters. Installed-service recovery, positive and negative socket isolation, and
the production Workbench launch remain outside this run.

## Integrated dev and local broker transport on 2026-10-31

Merge `d018f5c29` incorporates `dev` at `6194949d5`. The merged source uses the
range-scoped dependency overrides and the corresponding lockfile. On Windows x64,
the four visual fixture producers passed (427 component probes, 14 editor captures,
seven accessibility modes and 108 browser captures). The UI package's 281 stylesheet
and evidence tests passed.

On Windows 11 Home build 26200 x64 (NTFS, Node 24.18.0), the coding supervisor now
places the suspended workbench child in its kill-on-close Job Object inside
`CreateProcessW` using `PROC_THREAD_ATTRIBUTE_JOB_LIST`. This closes the orphan
window if the supervisor dies between process creation and job assignment.
`node native/runtime-supervisor/test-protocol.mjs` passed ordinary and detached
descendant cancellation and control-channel EOF.

The broker transport incorporates the OS peer checks from the gateway development
branch at `cc91d1e1a`. The single-instance local message pipe grants authenticated
clients read and message-write access without granting pipe-instance creation. On the
same host, `node scripts/testing/test-windows-gateway-filters.mjs` built the native
fixture with MSVC static analysis. The expected image passed using long and short
paths, a different approved image and an anonymous caller were refused, and a second
listener could not take the endpoint. These executions used a synthetic named pipe.

### Installed SCM broker and suspended child on Windows Server 2025

The [privileged Windows run for `8ebb24d38`](https://github.com/oscharko-dev/Keiko/actions/runs/41220096642/job/124592675721)
passed on the `windows-2025` image `20261021.278.1` with Node 24.18.0.
`scripts/testing/test-windows-gateway-scm.ps1` built the supervisor, installed it
under Program Files as the manual-start LocalSystem service `KeikoRuntimeGateway`,
started it through SCM and removed the temporary service and files after the proof.

The native `--gateway-supervised` path validates the pipe server against the running
SCM process. The broker authenticates the installed supervisor and issues a fresh
challenge. The supervisor creates a challenge-specific AppContainer profile and
places its suspended root atomically into a kill-on-close job. The broker duplicates
the authenticated peer's job handle, reads the root's token SID, validates the policy
digest, installs the filters and reads them back before returning the challenge-bound
acknowledgement. The supervisor resumes the root only after validating that reply.

- With the service absent, the supervisor returned an error and no child marker appeared.
- With the policy withheld, a separate process observed a root in the job and no marker.
  An invalid digest then caused refusal and no marker appeared before supervisor exit.
- With a valid digest, the child ran. An independent BFE query for the live job root's
  token SID found persistent outbound blocks for IPv4 and IPv6 and the TCP permit for
  `127.0.0.1:1`. The child exited successfully and the supervisor reported zero
  active job processes. The subsequent filter cleanup, guarded lifecycle and
  AppContainer socket proof also passed.

This run covers a single tree with a temporary service on an elevated Windows runner.
Customer installation, standard-user launches, concurrent trees, crash reconciliation
and release-owner approval remain open.

### Workbench adapter and UI start on Windows

Only the release-qualified Windows x64 package path selects the WFP planner and the
approved helper digest. The verified execution copy looks up the running SCM service,
locks the image path, checks the installed binary against that digest and launches it
with the original control pipes. The mapped policy reaches the installed supervisor
through KGB1. Dev and evaluation lanes keep their existing admission rules.

The [Windows Server 2025 adapter run](https://github.com/oscharko-dev/Keiko/actions/runs/41222287996/job/124599195730)
used a synthetic executable and the built server adapter. A mismatched installed image
produced no child marker. Matching bytes produced a child marker, the independent BFE
inspection for its actual SID passed, and the job reported zero live processes on exit.

Separately, the built CLI served the real Workbench in Chromium on Windows 11 x64.
The paired UI registered and selected a disposable Git repository on `dev` (HTTP 201
and 200). It remained idle with no configured model gateway, no available coding
runtime, and no start action. The host's portable installation record reported
`setup-failed`; the npm runtime approval list contains only macOS targets.
End-to-end OpenCode startup, including its authenticated host/control connection and
a model-backed task, is still outstanding.

### Published package and installed transport results, 2026-10-31

The standard npm and pinned Yarn consumers installed the published root package
`@oscharko-dev/keiko@1.3.3` on Windows Server 2025 Datacenter 10.0.26100 x64 and
macOS 15.7.9 (24G830) on an Intel Core i7-8700B. Both runners verified the CLI,
SDK import, packaged UI, selected launch project, `package.json` start, status,
restart, stop and separate npx execution. npm used a fresh cache with scripts and
optional dependencies disabled; Yarn used a private cache and skipped build scripts.
The npx execution used a fresh cache and the exact registry version.
Both registry responses reported SRI
`sha512-2nA985R3p8QFdKk3P7YoJ2pYQikdHaX6U9+YiPg/2H1vRMQUAicTWtxh4azXSkOiuqzYkvKsel8XDIDYVMAMjA==`;
the registry did not supply a gitHead. These are root-package results. Runtime release
approvals, installed upgrade/rollback, and three-mode standalone comparisons remain open.
[Windows](https://github.com/oscharko-dev/Keiko/actions/runs/41225074058/job/124607417047)
and [Intel macOS](https://github.com/oscharko-dev/Keiko/actions/runs/41225074058/job/124607417490)
ran the published-package smoke on the physical architecture specified in the
[scope transfer](https://github.com/oscharko-dev/Keiko/issues/4068#issuecomment-6499350524).

The local registry security and customer-shape gate suites passed 170 tests on
Windows. The POSIX Corepack permission-denial case was skipped there and passed
in a focused ten-case Linux run. The Windows fixtures keep PATH isolated and
invoke the system-verified command interpreter. Process-group unit tests exercise
the POSIX branch with mocked signals rather than issuing taskkill against a test PID.
Local Sonar analysis of the PR diff found no unresolved findings (task
`d94c0718-9f80-4838-a154-e56c7f16a0bc`).

On Windows the MCP stdio owner now uses the same creation-time job attribute as the
coding supervisor, eliminating the interval in which a supervisor crash could orphan
a newly created provider. The native runner confirmed provider and descendant
termination on owner death and delivery of the final stdio response.
[Windows lifecycle run](https://github.com/oscharko-dev/Keiko/actions/runs/41224891068/job/124606873049)

The installed transport probe uses two live host TCP listeners and verifies an
unrestricted connection and payload at each before testing the confined root.
With the unmodified production SCM service, the two listeners received only their
unrestricted controls. The root reported Winsock 10060 at the permitted gateway
and 10013 at the other port. Windows' capability diagnostic returned success with
`NETISO_ERROR_TYPE_NONE`; it did not identify a missing capability. The separate
socket fixture installs a temporary loopback exemption and does not reproduce these
production conditions. Feature-branch pushes exercise the strict installed test.
[Strict Windows evidence](https://github.com/oscharko-dev/Keiko/actions/runs/41225286961/job/124608043894)

The read-only BFE query on the following push found two classify drops for the
host listener at the gateway port. Both filters belonged to the Windows application
isolation sublayer at `ALE_AUTH_RECV_ACCEPT_V4`. The query was limited to the
synthetic probe and listener images, the two test ports and the preceding 30 seconds.
The hostile-port drop was associated with the probe; its filter could no longer be
read back after teardown. Earlier filter-lifecycle, durable-deny and fixture socket
tests passed in the same job. Its final installed-transport step failed.
[Windows drop classification](https://github.com/oscharko-dev/Keiko/actions/runs/41226253557/job/124610905307)

## Windows host suite repair on 2026-11-01 (W5/W7/W8/W9/W10 components)

Host: Windows 11 Home x64, NTFS, Node 24.18.0 / npm 11.16.0, standard user without symlink
privilege; branch integrated with dev release 1.3.5. The coding-runtime suite
(`packages/keiko-server/src/coding-runtime`) was run as a whole on this host and its failures were
classified before any change: **432 failed / 6,331 passed** on the pre-merge head, identical in
cause after the merge. Every repair below reproduced its failure first.

Production defects found and repaired (each Windows-only in effect; POSIX output byte-identical):

| Defect                                                                                                                                   | Repair                                                                                                                                                                                                                                |
| ---------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| OpenCode V2 session client admitted only `/`-rooted locations, so every Windows workspace failed session creation and the handshake      | Shared `isLocalAbsolutePath` contract (POSIX or drive path; UNC, `//`, `\\?\`, `\\.\` refused) for session creation and location queries                                                                                              |
| Governed patch creation below a new directory was refused as an alias (`/`-only parent comparison)                                       | `keiko-workspace` parent predicate owns the comparison; also refuses denied real paths                                                                                                                                                |
| Git worktree snapshot started four reads against a three-slot Windows termination capacity, so every snapshot (and push delivery) failed | Sequential reads; plus an owner-approved bounded, first-come-first-served wait for a slot (ADR-0006); the stall budget never waits                                                                                                    |
| Codex home and secure-read target bindings resolved POSIX roots with the host path module                                                | Path grammar follows the root/target, not the host                                                                                                                                                                                    |
| A file in place of `.portable` was reported as "not installed" (Windows reports ENOENT, not ENOTDIR)                                     | Nearest existing non-directory ancestor classifies it as corrupt                                                                                                                                                                      |
| The owner-private reader refused every Windows file (synthesized `0o666` mode, no uid) and accepted a read-only file regardless of ACL   | Handle-bound DACL inspection with one policy, identity binding and fail-closed refusal; Keiko writes private JSON with a protected DACL ([ADR-0182](../adr/ADR-0182-windows-owner-private-files-via-handle-bound-dacl-inspection.md)) |

Installed gateway transport, head `9b851924a`
([Windows gateway run](https://github.com/oscharko-dev/Keiko/actions/runs/41342958604/job/124956675348),
Windows Server 2025 Datacenter 10.0.26100, NTFS, Node 24.18.0): with the per-run loopback
exemption (ADR-0043 D18), the strict installed probe reported `allowed: 0` (connected) at the
permitted gateway port and `hostile: 10013` at the other port; the host listeners saw two
gateway connections (control and confined root) and one hostile connection (control only).
Before the exemption the same probe reported `10060` at the gateway port. A mismatched SCM image
digest was refused, the pinned image admitted with WFP read back, and the tree reaped. This
qualifies the transport path of W1/W11 only; it is not a model-backed task.

Further production defects found and repaired in the same pass:

| Defect                                                                                                                                                                                            | Repair                                                                                                                                                                                                                                                               |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Plugin `workspacePath` written with `/` was refused on Windows (`normalize()` turns `/` into `\`)                                                                                                 | One `/`-separated registry path rule for workspace paths and package entries                                                                                                                                                                                         |
| Governed staging was refused on every stock Git for Windows host: the system scope sets `core.autocrlf=true` and every config line had to read `false`, even after a local opt-out                | Only Git's effective (last) value per key decides; anything but `false` still refuses                                                                                                                                                                                |
| The memory vault's SQLite handle stayed open after the server graph was disposed (and after a failed vault initialization), so the WAL was not checkpointed and the state directory stayed locked | The graph closes the vault it opened; `close()` is idempotent; a failed initialization closes before rethrowing                                                                                                                                                      |
| Every `network:none` verification step on a Windows host with Docker failed: the container backend mirrored `C:\…` as the container path, which the engine refuses                                | A non-POSIX host root is mounted at the existing `/keiko-execution-root`                                                                                                                                                                                             |
| The confined root's gateway connection was dropped by Windows' AppContainer loopback isolation at `ALE_AUTH_RECV_ACCEPT_V4`, which Keiko's connect-layer filters cannot lift                      | Owner decision: per-run loopback exemption added after the guarded filters and revoked before them ([ADR-0043 D18](../adr/ADR-0043-enforced-execution-isolation.md)); list rules pinned by a native unit test. The installed transport run above qualifies this path |

Final counts on this host after the pass (Node 24.18.0, fresh `npm ci`): coding-runtime
**1 failed / 6,771 passed** (the release-owner helper-source approval pin); keiko-security
**0 failed / 1,433 passed** (was 35 failed); keiko-tools 25 failed (was 75; remaining Git
signing/push-authentication, symlink-escape and POSIX-mode fixtures). Typecheck, lint,
format:check, arch:check, arch:check:negative, knip, ADR index, op-catalog drift, semantic
duplication and check:package-surface:assembled pass.

Owner-private observation on this host: `%TEMP%` and `%LOCALAPPDATA%` inherit Modify for eleven
other local accounts, so a default-ACL file there is correctly refused (`foreign-write`); a file
restricted to the user, SYSTEM and Administrators is read, and adding Everyone write refuses it
again. Keiko's own registry write-then-read was verified end to end. The first inspection costs
about 1.8 s (cold PowerShell), later ones about 0.2 s.

Test-fixture repairs (no assertion removed or weakened; relocated assertions are content-identical):
file symlinks are planted per test and skip only on the missing Windows privilege with a stated
reason; every directory escape additionally runs as a junction, which needs no privilege; macOS
seatbelt roots, the POSIX-only native allowlist, POSIX modes, FIFOs and pre-epoch mtimes skip on
Windows with a reason; owner-private fixtures set an explicit ACL instead of relying on `%TEMP%`.

Remaining limits: file-symlink cases are skipped, not passed, on a host without the privilege; the
native profile and its seatbelt/kernel allowlist remain macOS/Linux-only by owner decision; the
helper-source approval pin and D12 reference evidence were later released without a rebuild (see
"Evidence pins released on 2026-11-02").

### Gateway service lifecycle on 2026-11-02 (W1/W3/W13 components)

`keiko gateway-service` now owns install, repair, status and removal (ADR-0043 D19). On the Windows
11 host, without administrator rights: the status command reports `absent` (exit 10) and a malformed
pin is refused (exit 27) for status and install; the install rules test passes, and the supervisor
builds under the production flags.

[Windows Server 2025 run 41499437534](https://github.com/oscharko-dev/Keiko/actions/runs/41499437534)
on head `86b594c20` installed through the product path in an elevated context. A foreign pin was
refused without creating the service; install and repeated install succeeded; status reported ready,
image mismatch against another pin, and stopped; repair recovered a stopped service; the service
configuration, image digest and protected folder rules matched. The installed broker then admitted
and refused WFP requests, the adapter refused a mismatched image, and the confined root reached the
permitted port with the hostile port refused (10013). Uninstall, repeated uninstall and status after
removal passed their step's checks; the step prints no separate line for them.

Not exercised: the UAC relaunch (the runner is already elevated), repair during a live run, removal
with a remaining durable deny guard, and a real package or model-backed task. This host has not run
the elevated path, and no customer installation is qualified.

Readiness now names a missing, stopped, stale or unreadable broker through closed
`gateway-service-*` reasons, and the Workbench shows the command to run. These are unit and route
proofs with a stubbed helper result; no released Windows runtime has shown them in the real Workbench.

Known limits: uninstall refuses while a durable deny guard remains; `keiko uninstall` names the
service but does not remove it; a published release is still `evaluation-unqualified`, so the command
refuses it with `helper-not-qualified`.

## Workbench qualification pass on 2026-11-03 (W6/W8/W12/W15)

Host: Windows 11 Home x64 10.0.26200, NTFS, Node 24.21.0 / npm 11.19.0, standard user without symlink
privilege. No running production Gateway, no admitted model, no Yarn, Java, Maven or Gradle.

**W12.** The runtime snapshot carried neither the run's model nor its agent, so after a reload the
Workbench stated the browser's saved model selection as the run's and reset the agent to `build`.
Repair: the server states `modelId` and `agent` on the snapshot of the run it started, updates the
agent only for an accepted follow-up, and reports neither for a run it did not start. A reloaded
window adopts them once, a live run's facts never fall back to the picker, and readiness reports the
closed `toolProfile`; anything but `native`, including an unthreaded profile, reads as `mapped`.
These are in-memory facts of the process that started the run, so a restarted server shows "Not
reported by runtime" rather than a guess. Failure-first regressions pin all of this.

**W8.** `packages/keiko-verification/src/windows-verification-loop.real.test.ts` passes on this host
with no mock and no container (10 cases, in a root with a space, a non-ASCII letter and shell
metacharacters). With no sandbox backend attested the governed verifier denies the project's test step
and reports no pass, and `cmd`, `powershell` and a literal `npm.cmd` as steps leave no effect. Below
the boundary, `runCommand` runs the project's Vitest red, green and red again through the real shims,
carries hostile arguments byte for byte, and refuses a `%` argument before running anything.

**Decision, W8: governed verification on Windows stays container-backed
([ADR-0043 D20](../adr/ADR-0043-enforced-execution-isolation.md)).** The verifier always requests the
execution-root boundary, which Windows offers only through a container runtime: with Docker Desktop
the steps run in a Linux container, without one they are refused. The native proof above is therefore
scoped to the Windows shell path. It does not certify governed verification, and a container run does
not certify the native kernel.

**Open, W8: the container-backed governed loop is not qualified.** A first attempt on this host ran
the fixture's steps in `node:24.18.0-slim`, pulled that image and failed because the Linux shell found
no `vitest` next to the `.cmd` shim. That attempt is not evidence. A real loop from a Windows checkout,
with dependencies installed for the container's target, has not run.

**Open design blocker, W6/W8/W12/W15: no workspace grant for the confined runtime.** Pull request #4234 reports that no production code grants the per-tree AppContainer package access to the workspace or its support roots, and that an ungranted read is denied. This fails closed, but a confined runtime could not read its own workspace, so a real task is expected to fail until the repository owner settles the design. Reported there and not reproduced in this pass; a search of that pull request's production native and runtime sources found no such grant. No real task was attempted against it.

**W6/W15.** Both need real model turns, so neither is claimed. The hermetic suites naming Markdown
skills ran here: 1,234 passed and 4 failed. All four are grounded-QA cases outside skill execution;
three fail creating a symlink (`EPERM`, the missing privilege) and one on cleaning up the fixture
directory (`EPERM`), and all four fail identically on the unchanged base `53fca11fe`.

### Current acceptance priorities

1. Prove authenticated host-to-sidecar control and concurrent tree isolation on the
   installed path. The application-isolation drop on the gateway listener's receive path is
   resolved (ADR-0043 D18). These are prerequisites for a successful task (W1/W11).
2. Qualify the gateway service lifecycle above, crash recovery, stale installation refusal and
   upgrade/rollback. The release owner must approve the Windows runtime/helper inputs
   before a customer npm launch can be qualified (W3/W4/W9/W13).
3. Run the standalone and Workbench task suites in all three modes with an approved
   model, on Windows and Intel macOS. Record real edits, tests, cancellation,
   resource measurements and private-skill behavior against W2/W6–W10/W12/W14/W15.

## W1 and W11 boundary proof on 2026-11-03

This section does not close W1 or W11. Native process and socket results come from a **hosted
disposable Windows Server 2025 runner, not Windows 11 hardware**. The runs detailed below predate the
merge with #4090 (`gateway_journal.c` and 10 conflicting files).

The same lane then ran on the merged tree on 2026-11-04, with every step successful:
[run 41870725658](https://github.com/oscharko-dev/Keiko/actions/runs/41870725658) on `de7b742d6` and
[run 41910688109](https://github.com/oscharko-dev/Keiko/actions/runs/41910688109) on `ae406cc69`. Both
report `runtime boundary: PASS`, `allowed: 0` and `hostile: 10013` for the attested and hostile
gateway connections. They use the same hosted runner and no model, so W1 and W11 stay PARTIAL.

`native/runtime-supervisor/windows/runtime_boundary.test.c` launches one probe unconfined and then
inside a per-tree AppContainer. A denial counts only when the same operation succeeds in the
unconfined control. [Run 41720596585](https://github.com/oscharko-dev/Keiko/actions/runs/41720596585)
on `aa76ca1a0`:

| Boundary                                                     | Confined result            |
| ------------------------------------------------------------ | -------------------------- |
| Open a foreign process: terminate, VM read, query, duplicate | Denied (5)                 |
| Terminate a process of another AppContainer                  | Denied (5)                 |
| Read `.env` and a private key file                           | Denied (5)                 |
| Read a workspace file without a grant                        | Denied (5)                 |
| List the user profile and the credential store               | Denied (5)                 |
| Write without a grant                                        | Denied (5)                 |
| Read a file granted to this package                          | Allowed (positive control) |
| Connect to a host loopback listener, no exemption            | Refused (10060)            |
| Read `HKCU\Environment`                                      | **Allowed: open blocker**  |

Production defect found and repaired: a launch request carries no `SystemRoot`, and `socket()` then
fails with 10106 (`WSAEPROVIDERFAILEDINIT`), so a confined root could not reach its attested gateway.
Every earlier proof supplied the host's value and hid this. The supervisor now resolves `SystemRoot`
from the OS, as it does for `LOCALAPPDATA`, and drops any value the request names. The adapter proof
now sends an untrusted value:
[red run 41717475676](https://github.com/oscharko-dev/Keiko/actions/runs/41717475676) on `8df37466e`
reported `allowed: 10106`; green run 41720596585 reported `allowed: 0`, `hostile: 10013`, with the
host listeners seeing two gateway connections and one hostile connection (the control only).

Open blockers from this pass, none of them repaired here:

1. **Persisted user environment.** A confined root can read `HKCU\Environment`, so a credential
   stored with `setx` is readable there despite the launch environment allowlist. The proof read an
   ordinary value (`TEMP`), not a credential. Closing this changes a trust boundary and needs an
   owner decision.
2. **No workspace grant.** No production code grants the per-tree package access to the workspace or
   its support roots, and an ungranted workspace read is denied. That direction fails closed, but a
   confined runtime could not read its own workspace. A model-backed task cannot succeed until this
   is designed.
3. **Smart App Control.** The Windows 11 host enforces it. A freshly built, unsigned copy of the test
   image was refused with 4551 (`ERROR_SYSTEM_INTEGRITY_POLICY_VIOLATION`), so this proof could not run on
   that host, and the setting was left unchanged. An unsigned helper on such a customer machine needs
   the same check; this result does not establish how a released helper behaves.

Windows 11 host, unprivileged, Node only (no WFP, service or UAC action):

- A mapped launch keeps host proxy, CA, OpenSSL/FIPS and credential settings out of the child. This
  new test passes without any product change, so it pins existing behavior and is not a repair proof.
  It uses a fixture supervisor, not a live child.
- `coding-sidecar-gateway`, the terminal-cause gateway suite and the runtime gateway abstraction suite
  pass 442 tests, including stalled readers, stream cancellation and client disconnects. These run
  against fixture gateways and do not count as W11 closure.
- `native-toolchain-roots` fails 14 of 19 tests on this host (symlink `EPERM` and POSIX fixtures). The
  count is the same without this change, and the native profile it covers is not used on Windows.

Not exercised: real proxy, CA, OpenSSL or FIPS traffic, inbound sidecar control, fragmented
responses against a live gateway, a model-backed task (the Windows owner selects the model and
gateway per run; each run records its configuration body-free), and Windows 11 hardware for any
native result above.

## Retained session privacy and held entries (W9 components)

The earlier "four retention observations" are out of date. On this tree the retention suite has no
failures on Windows. The overlong-filename case passes with a 40,000-character name. Two POSIX mode
assertions and one file-symlink case are skipped on Windows, so they are not evidence.

Failure-first tests on a Windows 11 host, using synthetic databases only:

| Proof                                                                    | Before the repair              | After                                      |
| ------------------------------------------------------------------------ | ------------------------------ | ------------------------------------------ |
| Retained entry below a parent that grants the Users group inherited read | `BU` in the entry's DACL       | No broad reader on directory or files      |
| Checked-out copy below the same parent                                   | `BU` in the copy's DACL        | No broad reader                            |
| Retain of another task while an expired entry is held open               | `EPERM` after publishing       | `ok`, new entry usable, `blockedCount`     |
| Pruning with one held entry                                              | `EPERM`, other entries left    | Others removed, held one retried           |
| Checkout of an expired entry held open                                   | `EPERM` instead of the refusal | `expired`, `removed: false`                |
| Replacing an entry held open                                             | Already correct                | `EPERM`, previous entry usable, no staging |

A real SQLite connection stands in for the holding process. The fixture grants the broad read itself,
because a usual profile's owner-only inheritance would otherwise satisfy the proof without Keiko doing
anything. Injected refusals prove the fail-closed direction at each step. A startup pruning that
leaves a held entry writes `blockedCount` on `coding-runtime.session-continuity`.

Limits: this does not qualify the original runtime, compaction, undo, a live authority expiry or
another Windows account actually being denied a read. SYSTEM and Administrators keep access. The root
directory and the run's destination directory are not hardened, and the protection runs synchronously
for about 3 s per retain or checkout on this host. W9 stays PARTIAL.

## Session continuity on the original runtime (W9)

Until now every W9 database was synthetic. The existing original-runtime suite,
`opencodeNativeSessionResume.real.test.ts`, supported only macOS and Linux. It now also starts on
Windows.

Host: Windows 11 Home x64 10.0.26200, NTFS, Node 24.18.0, standard user. Runtime: the approved
`opencode v2.1.4` payload, SHA-256
`b12b0613e9b4a491e5b12d90a5e9bbae6d261fe9688c82bf73125a036963d399`, valid Authenticode signature,
with Smart App Control not refusing it. Profile: mapped (`direct`). Gateway: the suite's scripted
text-only stub.

Production defect found and repaired: **every real retain on Windows was refused with
`session-mismatch`**, so no Windows task could continue after its runtime stopped. The runtime's API
answers `C:\work`, and its `session_v2` row holds `C:/work`. The audit compared the row with the host
spelling. It now compares with the runtime's spelling, for drive paths only, because a backslash is
an ordinary file name character on POSIX. Synthetic databases could not show this, since their rows
were written in the spelling the audit expected.

| Run                      | Before the repair                | After                 |
| ------------------------ | -------------------------------- | --------------------- |
| Original-runtime suite   | 12 failed, 1 passed              | 13 passed             |
| Spelling cases, hermetic | 2 of 7 failed                    | 7 passed              |
| Complete retention suite | Not comparable (new cases added) | 102 passed, 3 skipped |

The 13 cases cover, across a real process restart: a compaction checkpoint after a succeeded, failed
or cancelled turn; earlier history after a failed or cancelled turn; the earlier turns in the actual
model request; history kept out of the new run's projection; fork before a turn and through the end,
with no later turn left in the database, even as free pages; a refused fork boundary; the persistence
contract on a real database with schema additions refused; refusal of another workspace, version or
directory; and the exact protocol surface.

Limits: W9 stays PARTIAL. The runtime starts without a wrapper here, so this proves persistence and
no boundary (the confined path needs the installed gateway service). It runs through the store and
binding owners, not the Workbench, with no real model. The native profile is not exercised, so no
agent wrote a file, and no real tool call appears in these sessions.
This suite needs a staged runtime and no CI lane runs it on Windows, so the hermetic spelling cases
are what guards the repair in CI.

### Continuing into a new root, and a runtime killed mid-turn (W9)

`opencodeNativeSessionCrossRoot.real.test.ts` now also starts on Windows, on the same host, runtime,
profile and scripted gateway. Its first run found a second production defect: **a task could not
continue in a new managed worktree on this host.** The runtime answers `session.move` before the
session has arrived, because a first move into a root also registers that worktree. Keiko read the
location immediately, found the session still at its source and refused with `session-mismatch`.

| Move on this host               | Answered    | Session arrived                      |
| ------------------------------- | ----------- | ------------------------------------ |
| First move into a new worktree  | 705 ms      | 934 ms, about 230 ms after the `204` |
| Later moves between known roots | ~110–146 ms | ~140–172 ms, on the first read       |

Those are the host-spelled requests, the form Keiko sends, so this is a race and not a path form. The
bind now waits, for at most 10 s, only while the session is still at its
source. A session that turns up anywhere else, or beside another session, is refused at once, and a
cancelled run stops waiting without counting as a refusal. A session that never arrives is still
refused. This is not specific to Windows in the code, and a slower macOS or Linux disk could lose the
same race; the macOS result has not been re-run with this repair.

| Run                               | Before the repair  | After    |
| --------------------------------- | ------------------ | -------- |
| Original-runtime cross-root suite | 1 failed, 1 passed | 2 passed |
| Hermetic bind cases, new          | 4 of 4 failed      | 4 passed |

A new case kills the runtime with its model turn in flight, through the production retain path. No
repair was needed: the database is refused as `pending-input`, so nothing it left pending comes back;
the task's earlier entry is removed, which is the existing rule that an entry describes the latest
settled state; and a new runtime starts and answers in the same workspace, so the killed process left
no lock there. The task continues from Coding History, which this suite does not exercise. The
original-runtime session suite is now 14 cases.

Undo stays unqualified on Windows for a different reason: composition enables the runtime's snapshots
only for the native profile, and Windows keeps the mapped profile by decision. So
`opencodeNativeRevert.real.test.ts` stays macOS-only, as a retained native gap rather than a missing
port. A live authority expiry and a lock held by a still-running runtime also remain open.

### Re-run on OpenCode 2.2.5, 2026-11-06 (W9)

Dev upgraded the pinned runtime to 2.2.5 (#4275), and that change also touched the session
persistence contract. Both original-runtime suites ran again on the same host and profile, with the
same scripted gateway. The runtime was the 2.2.5 payload staged by
`npm run dev:coding-runtime:stage`: `opencode v2.2.5`, executable SHA-256
`0c346fdaf519d2f23a31d3b6cb9d65e369a72d77cac6f027b5e0a06376ec3a43`, valid Authenticode signature.

| Suite                                         | Result    |
| --------------------------------------------- | --------- |
| `opencodeNativeSessionResume.real.test.ts`    | 14 passed |
| `opencodeNativeSessionCrossRoot.real.test.ts` | 2 passed  |

No repair was needed. On 2.2.5 the stored drive spelling, the `session.move` wait and the refusal
of a database a killed runtime left `pending-input` all behave as recorded above.

The other real coding-runtime suites were started on the same host to see which ones Windows
reaches:

- `opencodeServiceInventory.real.test.ts`: 2 passed, 1 skipped.
- The native-profile suites (child lifecycle, delivery, filesystem, formatter, media input, project
  boundary, prompt inputs, qualification, repository items and revert) assert macOS before they
  start, because Windows keeps the mapped profile by decision (W10).
- `opencodeRipgrep.real.test.ts` runs the pinned ripgrep under the native Seatbelt wrapper and is
  macOS-only, so it is not a Windows search proof.
- `opencodeRuntime.real.test.ts` still expects a functional staging layout that this lane does not
  produce.

None of those results counts as Windows evidence.

## A Windows checkout offered a Start that could never work (W12)

A real attempt on this host, on the running dev UI, failed with
`stage=start:reason=sidecar-unmanaged`. The selected workspace was the Keiko checkout, and the dev
lane stages the runtime inside it. That refusal is correct on any platform: a run must not be able to
write to its own runtime. The Workbench called it an internal error and advised starting the task
again, which could never help, so this cause now has its own reason,
`workspace-contains-runtime`, and a sentence asking for another repository.

Tracing what another repository would reach found the defect behind it. **Readiness reported
`runtimeAvailable: true` for a runtime that refuses every start.** Composition binds the gateway
policy into every Windows run (ADR-0043), the native backend enforces it only through the installed
broker, and only a release-qualified package may use the broker (D19). So every Windows dev and
evaluation run stops before a helper starts. That refusal is intended and unchanged, and no
unconfined fallback was added. Readiness, the Workbench and `dev:start` now say so with the closed
reason `gateway-service-unqualified`. The sentence names no command, because
`keiko gateway-service install` refuses such a runtime.

Failure-first on this host: the composed backend refused the spawn for both lanes while readiness
still answered otherwise, and the six new assertions failed before the repair. The live route on this
host read `runtimeAvailable: true`, `origin: dev-checkout` before it.

Limits: no coding run has started on this host, so W6, W8, W12 and W15 gain no execution evidence. A
real run on Windows needs a release-qualified package with an installed broker, or an owner decision
to let a checkout use the broker, and in either case the open workspace-grant design above.

## A checkout installs the broker, and the first confined run starts (W1/W12, 2026-11-06)

The proposal [windows-runnable-workbench-proposal.md](../coding-runtime/windows-runnable-workbench-proposal.md)
asks the owner to let a Windows checkout use the D18 broker (step A1). This branch implements it for
review. `keiko gateway-service install --dev-lane` installs the same broker, pinned to the supervisor
the checkout built; launch and readiness use that pin. ADR-0043 D19 records the change.

Host: Windows 11 Home x64 10.0.26200, standard user, Smart App Control off, Node 24.18.0. The broker
was installed through the product path, with one UAC approval by the human.

Two production defects surfaced that the elevated hosted runner could not show:

| Defect                                                                                                                            | Seen on this host                                                                                 | Repair                                                                                                                                                                                                                          |
| --------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Status and launch read the running broker's image by opening its process. A standard user is denied that (`ERROR_ACCESS_DENIED`). | Status of a running broker with the right digest: `state-unknown`                                 | Read the image from the service configuration, which an interactive user may query, and accept only the exact command line install writes. Status then reported `image-mismatch` for the old broker and `ready` after `repair`. |
| The supervisor build embedded a timestamp, and `dev:start` rebuilds it on every start.                                            | Two builds of identical sources: two digests. The installed broker became stale after each start. | Build with `/Brepro`. Two builds now produce one digest, and readiness stayed ready across `dev:start`.                                                                                                                         |

The native install rules gain a command-line case; the supervisor still builds with `/W4 /WX
/analyze`.

Result:

- **Readiness.** The dev UI reported `runtimeAvailable: true` with evidence class
  `functional-not-platform-qualified` and runtime `2.2.5` from `dev-checkout`. This is the first time
  a Windows checkout offered Start.
- **First run.** A read-only task in a scratch repository, in Ask for approval mode, was spawned
  confined through the broker. No `runtime.confinement.failed` was logged. The runtime then exited
  after about 0.8 s, before its handshake: `RuntimeUnexpectedExit`, then `readiness-failed`, then
  `stage=start:reason=runtime-reap-unproven`.
- **Cause.** The run's state directory stayed empty. The per-tree AppContainer has no grant on its
  state directory, its runtime root or the workspace. That is open step B of the proposal.

Limits:

- No model turn was reached, so W6, W8 and W15 still gain no execution evidence.
- The transport proof `test-windows-gateway-scm.ps1 -VerifyTransport` was not run on this host,
  because it needs an elevated shell.
- No CI lane runs a checkout broker.

## The confined tree gets its filesystem grants, and the runtime starts (W1/W11, 2026-11-06)

Step B of the [proposal](../coding-runtime/windows-runnable-workbench-proposal.md) is implemented
for review, and ADR-0043 D18 records the grants:

- The per-tree SID gets read on the runtime root and modify on the run's private state directory.
  Both are revoked when the tree is reaped.
- A managed task worktree gets read through the capability `keiko.workspace.<32 hex>`, set once and
  inheritable.
- The supervisor applies the grants after the broker names the SID and before it creates the
  runtime. It refuses the run if any grant fails.

Same host, user and broker install as the previous section. The first launches with grants surfaced
two more defects that the elevated hosted runner could not show:

| Defect                                                                                                                                                                                | Seen on this host                                                                                                                 | Repair                                                                                                                                                                                                                                                                          |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The host recorded every supervisor refusal as exit code `signal`.                                                                                                                     | The run exited before its handshake, and the log did not name the step that failed.                                               | The supervisor's refusal codes map to closed reasons, and the runtime's exit diagnostic records them.                                                                                                                                                                           |
| The supervisor authenticated the broker pipe by opening the LocalSystem broker process. Windows denies a standard user even `SYNCHRONIZE \| PROCESS_QUERY_LIMITED_INFORMATION` on it. | Once the reason was visible, every confined launch was refused with `supervisor-protocol`, before any grant or protocol exchange. | The supervisor accepts the pipe only when its server process id is the one the service manager reports for the running service, and checks it again before it confirms the tree. A connected pipe belongs to the process that served it, so a recycled PID cannot answer on it. |

Result:

- **Spawn.** The next run was spawned confined and passed `target-attestation`,
  `config-materialization` and `endpoint`. No supervisor refusal and no `runtime.confinement.failed`
  were logged. Reaching `endpoint` means the runtime loaded and announced its server.
- **Stop.** The host's `authenticated-health` request failed after about 320 ms
  (`OpenCodeHandshakeFailure`), and the start settled as `protocol-schema-mismatch`.
- **Cause (likely, not yet proven).** OpenCode listens inside the AppContainer, and nothing admits
  the host's inbound connection. That is step D of the proposal and its verification item 2. The
  next section confirms it.

That run predates the new `runtime.confinement.spawned` line for Windows. Launches of this build
record `backend: windows-wfp`, the number of tree grants and whether a worktree capability applied,
never a path or a capability name.

Limits:

- No model turn was reached.
- The denial probes of the proposal's step B (another worktree, a user checkout, the runtime root
  for writing) ran on 2026-11-07 and passed; see "B1 denial probes" below.
- The proposal's startup sweep of stale tree ACEs was not implemented then. A stale entry names a
  SID no later process can obtain. Implemented on 2026-11-07; see "Stale tree entries" below.
- The worktree capability is derived from the worktree's canonical path, so a moved worktree
  receives a new capability.
- `gateway_grants.test.c` covers the frame, apply and revoke on temporary directories, a capability
  that persists without duplicating, and a missing directory. It runs in
  `check-windows-native-quality.ps1`.

## The host reaches the confined runtime, and the first confined Workbench run succeeds (W1/W11, 2026-11-06)

Step D of the [proposal](../coding-runtime/windows-runnable-workbench-proposal.md) is implemented
for review, and ADR-0043 D18 records it. Same host and user. The human ran
`keiko gateway-service repair --dev-lane` once, through UAC, for the new broker.

Every step below was located from the Activity Log. Two missing pieces of evidence were added
first, under Rule 2 of `AGENTS.md`:

- `coding-runtime.readiness.failed` now records the closed `errorClass`, `transportCode` and
  `httpStatus` of a thrown readiness request.
- The `opencode.gateway-challenge` diagnostic now records the frames, cause classes and the runtime's
  HTTP status of a challenge that threw.

| Step                                 | What the log showed                                                                                                                              | Repair                                                                                                                                                                                                                  |
| ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Inbound control into the tree        | `authenticated-health` failed with `errorClass: TypeError`, `transportCode: ETIMEDOUT` after about 300 ms. That is a silent drop, not a refusal. | The broker admits the host's loopback connection: the `privateNetworkClientServer` capability, a soft maximum-weight permit in the application-isolation sublayer, and a per-tree Windows Firewall rule (ADR-0043 D18). |
| The runtime's search tool            | The verified `rg` of a checkout lies in its `.ripgrep`, outside the granted runtime root, and is the only entry on the runtime's `PATH`.         | The tree gets read on that directory too, revoked at reap.                                                                                                                                                              |
| The workspace on a non-system volume | After the inbound fix every readiness phase up to `gateway-challenge` passed. The challenge prompt then got HTTP 500 from the runtime.           | None in code (see Volumes in ADR-0043 D18). Moving the dev UI's state to the system volume with `KEIKO_STATE_DIR` let the run pass.                                                                                     |

The last row was the hardest to locate, because the runtime answered with an empty body. A local
diagnosis, never committed, made the runtime print its own log for one run. The cause was
`FileSystem.DirectoryAccessDeniedError`, caused by `EPERM` from `realpath` on the worktree.
A minimal AppContainer probe then isolated the step:

- With a capability ACE on the directory, the probe could open it and read its attributes on both
  volumes.
- `GetFinalPathNameByHandleW` with `VOLUME_NAME_DOS` was denied (`5`) on `D:`, even with
  `FILE_NAME_OPENED`.
- The same call succeeded on `C:`, including a nested directory under the user profile, the shape a
  release uses.

Result, with the dev UI's state on `C:`:

- **Run.** A read-only task ("explain greet.js") in the scratch repository, in Ask for approval mode,
  in a new managed worktree.
- **Readiness.** Every phase passed, including `gateway-challenge` and `tool-facade-challenge`.
- **Turns.** Three model turns went through the Keiko gateway. Two tool calls went through Keiko's
  facade, among them a completed workspace discovery.
- **Answer.** The answer was correct, and the run settled `succeeded` after 9 s.
- **Logged facts.** `runtime.confinement.spawned` recorded `windowsTreeGrantCount: 3` and
  `windowsWorktreeAccess: capability-read`.

This is the first Coding Workbench run on Windows that went through the confined, brokered path from
start to finish.

Limits:

- **Model.** The model was the one the dev UI was configured with, not a model the Windows owner had
  selected for qualification (item E of the proposal). Its evidence stays
  `functional-not-platform-qualified`.
- **Coverage.** All three modes and a local commit were exercised (see below). Push and pull
  requests were not.
- **User checkout.** A run on the user's own checkout (Lokal) gets no workspace grant. Since
  2026-11-07 it is refused before spawn as `workspace-location-unsupported`, and readiness offers
  only a new worktree.
- **Volumes.** The volume finding comes from one host and one non-system volume. Since 2026-11-07 a
  worktree on another volume is refused before spawn as `workspace-volume-unsupported`.
- **Proofs not run.** The transport proof did not run on this host. The step B denial probes ran
  on 2026-11-07 (below).
- **Native tests.** The native readback rules for the inbound permit run in the disposable-runner
  filter suite, now against the production `gateway_inbound.c`. The broker's firewall step has no
  hosted run yet.

Write tasks, same host and setup, Ask for approval mode, new managed worktrees:

- **A file without a BOM (CRLF, as `core.autocrlf` checks it out).** The runtime proposed the edit
  through Keiko's facade, and the Workbench paused for review. After the human approval the file was
  written with its CRLF endings kept. The model then asked for a `build` verification. After a
  second approval it reported `not-run` with `build:script-missing`, because the scratch repository
  has no build script. That is the expected governed outcome, so the run settled as not verified.
- **A file with a UTF-8 BOM, which Windows PowerShell 5 writes.** Every edit was refused as
  `CONTENT_HASH_MISMATCH` on the review path (`coding-runtime.edit.refused`,
  `executionPath: browser`), after the changeset had been materialized. The model's digest and the
  materializer's check hash the secure text read, which drops a leading BOM. The patch inspection
  in `keiko-tools` hashes `readFileSync(…, "utf8")`, which keeps it, and the review admission
  compares the two. This is a platform-independent defect, tracked separately from this record.

The other modes, same host, scratch repository with a `node --test` script:

- **Supervised workspace.** The routine edit and the test command ran without asking. The run
  reported `not-run`, because that repository had no test script yet, and did not claim success.
- **Full access, with Git's defaults.** The edit and `npm test` passed. Every stage was then blocked
  as `unsupported-transformation`, so nothing was committed. Git for Windows sets
  `core.autocrlf=true` at system scope. Keiko stages only exact bytes and refuses while the effective
  value is not `false`, which is a deliberate fail-closed rule. The model got no guidance for this
  reason and guessed at file locks and hooks. The stage result now names the line-ending conversion
  and the operator's local opt-out (`git config core.autocrlf false`), and tells the model not to
  retry.
- **Full access, with the repository opted out locally.** The edit, test, stage and verified commit
  went through. The commit `feat: add multiply` landed on the task branch with a recorded commit
  proof. Without an explicit message the model's first commit was refused by the message policy
  (`missing-conventional-prefix`), and it stopped instead of correcting the message as its
  instructions say. That is model behaviour, not a Windows defect.

The W1 `HKCU\Environment` blocker stays open. On the same host a plain AppContainer root read the
user's real key. A less privileged AppContainer, a deny entry for the tree's SID and a medium
no-read-up label each failed to stop it; the proposal's section C records why. The remaining fix
changes the key's own access list, which is an owner decision. No code for it is part of this branch.

### B1 denial probes and a hands-on session (2026-11-07)

Host: Windows 11 Home 10.0.26200 x64, standard user, NTFS on `C:`, MSVC 2022 build with
`/W4 /WX /analyze`. `runtime_boundary.test.c` now applies the tree's grants through the production
`keiko_gateway_grants_apply` from a real `KGG1` frame: read on the runtime root, modify on the state
directory, and read on the run's own worktree through its `keiko.workspace.<32 hex>` capability. A
second worktree carries another run's capability, held by a different tree. Every operation first
succeeds unconfined; a confined denial counts only then.

| Operation from the confined tree             | Result      |
| -------------------------------------------- | ----------- |
| Read the runtime root                        | allowed (0) |
| Write into the runtime root                  | denied (5)  |
| Write into the state directory               | allowed (0) |
| Read its own worktree through its capability | allowed (0) |
| Write into its own worktree                  | denied (5)  |
| Read another run's worktree                  | denied (5)  |
| Read the user's own checkout                 | denied (5)  |

The existing W1 probes passed in the same run: foreign and peer processes, `.env`, key files, the
ungranted workspace, the user profile, the credential store and host loopback are denied. The
`HKCU\Environment` blocker stays open. The probe runs without WFP, so it does not cover the
broker's inbound permit or a foreign port (D1).

A hands-on session on the same host, reconstructed from the Activity Log, found three defects:

- Every follow-up in a task failed a few seconds after spawn (`RuntimeUnexpectedExit`, then
  `runtime-reap-unproven`): the resumed run's database copy carried a protected owner-only DACL
  that kept the tree's inherited grant out. A run's state directory is now owner-private with
  inheritable entries, and the copy is handed back to that inherited DACL (ADR-0182). Proven by a
  Windows-only test on real ACLs; a live resumed run on this host has not been repeated yet.
- Every Workbench composer draft read and save was refused: the draft route expected
  `coding-workbench-…` keys, but the Workbench window is named `coding`. Fixed and covered by an e2e
  draft restore through the real route.
- The Workbench preselected the user's own checkout. Readiness now lists
  `executionLocations: ["worktree"]` behind the broker, and the start refusals above name what to
  change.

## The user environment key closes while a confined run lives (W1, 2026-11-07)

Proposal C is decided (C4) and implemented. Before the suspended root exists, the supervisor
removes `HKCU\Environment`'s read entries for `ALL APPLICATION PACKAGES`,
`ALL RESTRICTED APPLICATION PACKAGES` and `registryRead`; the last confined run of the user to end
puts them back. ADR-0043 D18 states the rules, including the crash recovery and every refusal.

| Evidence on this host (Windows 11 Home 26200, MSVC 2022 `/W4 /WX /analyze /MT`)   | Result |
| --------------------------------------------------------------------------------- | ------ |
| `gateway_environment.test.c`, on fixture keys with the real key's DACL shape      | PASS   |
| One run: closed, recorded, restored entry for entry, record deleted               | PASS   |
| Two live runs: the first to end leaves the key closed, the last one restores it   | PASS   |
| A run that died holding the key: the next run's close and reopen restore it       | PASS   |
| A record that names more than read: restore and close refused, the key stays shut | PASS   |
| An inherited entry: the close is refused and the key is left untouched            | PASS   |
| A profile without the key: nothing to close, no record left                       | PASS   |
| Supervisor and boundary test build; supervisor process-tree protocol test         | PASS   |

The boundary test (`node scripts/testing/test-windows-runtime-boundary.mjs`, also part of
`npm run check:native:windows`) runs its confined probe under the production guard on the user's
real key and expects `registry-user-environment` to be denied and the key's entries restored
exactly. It changes the real key's access list for the probe's lifetime, so it waited for the
Windows owner's consent; the `Portable secure-read smoke (windows-x64)` CI job also runs it.

### The boundary test on the real key (W1, 2026-11-07)

Run on this host with the Windows owner's consent, standard user, Smart App Control off, built with
MSVC 2022 `/W4 /WX /analyze /MT`. No confined run of the Workbench was live.

| Probe                                                   | Unconfined control | Confined, under the guard |
| ------------------------------------------------------- | ------------------ | ------------------------- |
| `registry-user-environment`                             | 0 (read)           | **5 (access denied)**     |
| Foreign process open (terminate, VM read, query, dup)   | 0                  | 5                         |
| Peer terminate                                          | 0                  | 5                         |
| `.env` and key files, ungranted workspace               | 0                  | 5                         |
| User profile and credential store listing               | 0                  | 5                         |
| Ungranted write                                         | 0                  | 5                         |
| Granted read                                            | 0                  | 0                         |
| Host loopback connect                                   | 0                  | 10060 (timed out)         |
| B1 grants: another worktree, a user checkout            | 0                  | 5                         |
| B1 grants: runtime root write, own worktree write       | 0                  | 5                         |
| B1 grants: runtime read, state write, own worktree read | 0                  | 0                         |

The guard reported `close=0 reopen=0 restored=1`, the test printed `runtime boundary: PASS`, and
the key's access list read back after the test was identical, as SDDL, to the snapshot taken before
it. This closes the W1 `HKCU\Environment` blocker for a confined root on Windows 11 hardware. The
probe runs without WFP, so it covers neither the broker's network filters nor the installed
transport.

## Stale tree entries (B1 crash rule, 2026-11-07)

A supervisor that dies before its revoke leaves its tree's allow entries on the runtime root and
the ripgrep directory. They name a SID derived from a per-run nonce, so they grant nothing, but
each crash adds one. ADR-0043 D18 now removes them:

- A supervisor becomes a holder of the environment guard before it grants its tree anything, and
  revokes those grants before the guard forgets it.
- A launch that finds no live holder under the guard's lock removes, from the directories its own
  frame grants to the tree, every explicit allow entry for an AppContainer package SID with exactly
  a tree grant's mask and inheritance. It does this before it grants anything.
- The launch response carries the removed and failed counts, and the host records
  `runtime.confinement.stale-grants-swept` when either is not zero. A failure never refuses the
  launch.

| Evidence on this host (MSVC 2022 `/W4 /WX /analyze /MT`)                                      | Result |
| --------------------------------------------------------------------------------------------- | ------ |
| Supervisor build with every gateway source                                                    | PASS   |
| `gateway_grants.test.c`: two crashed grants removed; another mask, `S-1-15-2-1` kept          | PASS   |
| `gateway_grants.test.c`: a second sweep removes nothing; a missing directory is not a failure | PASS   |
| `gateway_environment.test.c`: the sole-holder step runs alone, not beside a live holder       | PASS   |
| `gateway_environment.test.c`: a dead holder does not suppress it                              | PASS   |
| Both tests against a copy without the sweep and the step                                      | FAIL   |
| Host: launch response with counts, empty response, wrong length; the recorded line            | PASS   |

Not run: a launch through the installed broker. The rebuilt supervisor has a new digest, so the
dev-pinned broker reads it as stale until `gateway-service repair --dev-lane` runs through UAC.

## Concurrent grant edits (2026-11-09)

Concurrent runs share the runtime root, and each grant, revoke or sweep edit reads the DACL,
merges one entry and writes it back. Two unserialized edits can drop each other's fresh entry, and
the run that lost its entry then cannot read its own runtime. ADR-0043 D18 now serializes every
edit under one lock (30 s), now a user-wide file lock
`%LOCALAPPDATA%\Keiko\RuntimeSupervisor\Keiko.RuntimeGrants.lock` instead of the former per-session
`Local\Keiko.RuntimeGrants`, so runs of the same user in different sessions serialize too. A grant that cannot take it
refuses the launch; a revoke that cannot take it leaves the tree's own entry for a later sweep.

| Evidence on this host (MSVC 2022 `/W4 /WX /analyze /MT`)                            | Result     |
| ----------------------------------------------------------------------------------- | ---------- |
| `gateway_grants.test.c`: 8 runs released together, 4 rounds, every run's entry kept | PASS (5/5) |
| The same test against a copy whose edits bypass the lock                            | FAIL (5/5) |

Not run: concurrent launches through the installed broker, for the same digest reason as above.

## First Workbench runs in all three modes (W2/W6/W8/W9/W12/W14/W15, 2026-11-07)

Step 5 of the [proposal](../coding-runtime/windows-runnable-workbench-proposal.md). Host: Windows 11
Home x64 10.0.26200, standard user, Node 24.18.0, the broker repaired once through UAC for this
checkout's supervisor (`gateway-service-stale` before, `ready` after). The dev UI ran from a checkout
on `D:` with its state on `C:`, and every run used a new managed worktree of a synthetic repository
under the user profile on `C:` (`node --test`, `core.autocrlf=false` set locally). Readiness reported
`runtimeAvailable: true`, `functional-not-platform-qualified`, OpenCode `2.2.5`, tool profile
`mapped`. The browser was the built-in browser pane, paired through the lab pairing script. Every
fact below comes from the Activity Log.

Task in every mode: read `greet.js`, create `multiply.js` with a `node:test` test, stage, verify,
commit. The operator approved every request in Ask for approval and Supervised workspace.

**Scripted gateway.** A loopback OpenAI-compatible stub, not committed, played a fixed tool script:
read, changeset, stage, `keiko_git_execute`, test verification, commit proposal, `keiko_git_execute`,
answer.

| Mode             | Operator decisions                                 | Result                           |
| ---------------- | -------------------------------------------------- | -------------------------------- |
| Ask for approval | edit review, stage, verification, commit           | succeeded, 68 s, verified commit |
| Supervised       | commit only (edit, stage and test ran without one) | succeeded, 49 s, verified commit |
| Full access      | none                                               | succeeded, 34 s, verified commit |
| Follow-up (Full) | none                                               | succeeded, 4 s, session resumed  |

Three earlier attempts failed through the stub's own script, and each was located from the log: a
changeset without the required `replaceAll` field (`invalid-arguments`, `invalid-tool-call`), and
twice a commit refused as `candidate-not-staged`, because the script proposed staging but never
executed the proposal. Keiko's gates behaved as designed in all three.

**Model the Windows owner selected (item E).** The owner chose a model from their existing dev gateway
configuration: a remote OpenAI-compatible endpoint with bearer authentication, model id digest
`a2a69af70d1b9be7…`. The owner entered its credentials earlier, and none of them was read, typed or
recorded here. Same task and prompt in every mode.

| Mode             | Turns | Result                                                                                                                                                                                                |
| ---------------- | ----- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Ask, first run   | 11    | Succeeded without a commit. The first test failed (wrong import), and the model repaired it. It never executed its two approved stage proposals, so the commit was refused as `candidate-not-staged`. |
| Ask, second run  | 11    | Verified commit after a commit refused as `verification-missing` and one more verification                                                                                                            |
| Supervised       | 15    | Verified commit: test failed, repaired, re-staged, passed                                                                                                                                             |
| Full access      | 8     | Verified commit, 24 s, no operator decision                                                                                                                                                           |
| Skill (Full)     | 3     | One `keiko.skill.discover` (one approved skill listed), one `keiko.skill.invoke`, correct answer                                                                                                      |
| Large repository | 3     | Succeeded in 62 s, but the answer was wrong; see W14                                                                                                                                                  |

Each verification ran in the existing container isolation (`container-docker`,
`enforce-or-fail-closed`). Each run logged `runtime.confinement.spawned` with `backend: windows-wfp`,
three tree grants and `windowsWorktreeAccess: capability-read`.

**What the runs show:**

- **Writes need no write grant (verification item 1).** The worktree grant stays read-only, and
  every write task finished. Edits went through Keiko's materializer (`executionPath: browser` after
  an Ask review, `server` otherwise), and staging and commits went through the host's Git owner.
- **The user environment key (C4).** A watcher sampled the real `HKCU\Environment` every 500 ms from
  the fourth of the 13 confined runs on. In each of those 10 runs, its two AppContainer read entries
  were already gone at the first sample after the logged spawn, and were back when the run ended. The three earlier runs were
  checked only once afterwards, and the entries were back. This shows the guard on the real key. The
  boundary test's denial probe ran afterwards and passed (see "The boundary test on the real key").
- **Process tree (W2).** After the 13 runs, the only Keiko process left was the broker service in
  session 0: no `opencode.exe`, no per-run supervisor and no `rg`.
- **Resume (W9).** The follow-up resumed the retained session (`session-continuity` `resumed`, 13
  messages) and retained it again with 17. That is the path that failed every follow-up before the
  state-directory DACL repair (ADR-0182); it now works live on this host.
- **Identity (W12).** Every `coding-runtime.run.started` named `primaryAgent: build` and a
  `modelIdDigest`. The scripted and the owner-selected model had different digests.

One defect was found and repaired: **the Workbench read the inbox of every running turn, even under
the mapped profile.** That profile takes no message while a turn runs, and readiness says so
(`promptInputs.delivery: false`). The server refused each read as `unsupported` and left a warn
`coding-runtime.inbox.action` line, up to four per run and 13 in total, which buried real warnings.
The Workbench now reads the inbox only while readiness offers delivery, the same gate its composer
already used (ADR-0137 S07). A hook test failed before the repair and passes after; the window test
pins the gate in both directions. Over the six later runs, all on the owner-selected model, no inbox
line was logged.

Limits and observations:

- **Evidence class.** The runs stay `functional-not-platform-qualified`. This is a dev checkout with a
  dev-pinned broker, not a release package.
- **W14.** One repository: a shallow clone of this repository on `C:`, 9,923 tracked files, 248 MB.
  The model's two repository searches took 27.5 s (`match-cap` and `timeout`, coverage incomplete)
  and 22.5 s (complete, 6,805 files scanned, no match). It then reported, wrongly, that the code did
  not exist. A `git status` in that worktree hit its 5 s limit once. No reference budget was compared,
  so W14 is a first measurement and not a pass.
- **Model behaviour, not Windows.** In one Ask run the owner-selected model did not execute approved
  stage proposals. It also read two files before creating them, which logs a warn
  `coding-runtime.workspace-read` with `not-found`.
- **After a server restart,** the Workbench could not restore the previous task: the old browser
  session's replay was refused (`managed-root-session-authority-missing`). A new task worked.
  Investigated and repaired on 2026-11-08 (see "Restoring a task after a server restart").
- **Not run:** push and pull requests; the native profile (Windows keeps the mapped profile by
  decision); a second model or gateway kind; skill revision replacement, compaction and races.

## Yarn and Java toolchains (W8, 2026-11-08)

Same host. Installed for this pass: Gradle 9.8.2 from `services.gradle.org`, SHA-256 checked against
both the release metadata and the published `.sha256` file. Temurin JDK 21.0.8 and Maven 3.9.16 were
already present. Docker Desktop 28.0.4 served `node:24.18.0-slim`, which ships Yarn 1.22.22. No
Yarn on the host `PATH`. The probe ran the real `resolveVerificationPackage`, `buildVerificationPlan`
and `runVerification` with the Docker backend, in a root with a space and a non-ASCII letter, against
a nested Yarn package (`yarn.lock`, a `node:test` test) below a `pom.xml` root.

**Java, Maven and Gradle cannot run in the Windows Workbench, installed or not.** This is a scope
fact, not a host gap:

- Windows keeps the mapped tool profile by decision. Its only command runner is `keiko_verification`.
- Governed verification admits only `npm`, `yarn`, `pnpm` and `npx` (`VERIFICATION_COMMAND_RULES`).
  It has no Maven or Gradle step, and its container image has no JDK.
- The native profile's `mvn`/`gradle` shell policy and `JAVA_HOME`/`MAVEN_HOME`/`GRADLE_HOME` read
  roots (#4271) apply to macOS and Linux only. The confined Windows tree is granted no toolchain
  root (ADR-0043 D18). Only `ALL APPLICATION PACKAGES` reads it otherwise, and on this host that
  covers the JDK under `Program Files` but not Maven, Gradle or Node under `D:`.

Supporting Java on Windows needs an owner decision: Maven/Gradle verification steps with a
JDK-bearing image, or the native profile on Windows with toolchain grants.

**Yarn reaches the container only by accident of the host.** Two findings:

1. **The host `PATH` gates a container step.** The plan named `yarn run test` and the Docker
   backend was attested, but the step was `denied`: `executable not found on PATH: yarn`.
   `runCommand` resolves the executable on the host before it builds the spawn target. The
   container then runs the bare name from the image's `PATH` (`containerArgs`). A Windows host
   without Yarn therefore cannot verify a Yarn package whose image has Yarn, and a host with Yarn
   proves nothing about the image. Repaired in this pull request: `runCommand` resolves the host
   executable only for host-side targets (inherited, passthrough, native isolation), and a
   container step runs the image's tool. Regression cases in `exec.test.ts` fail before the repair
   with this exact denial, and the native and inherited controls still refuse a missing tool.
2. **No installed tree means a dead end.** Without `node_modules`, the step is skipped as
   `native-shell-required`, because the governed bootstrap installs with npm only. Windows has no
   shell to send it to.

Positive control: the same probe through npm at the root ran red, green after the repair and red
on a regression in the container (`failed`, `passed`, `failed`). This repeats the 2026-11-07
Workbench result.

**Targeted test paths were planned with Windows separators.** The verification planner derived a
changed file's sibling and mirrored tests with the host's path functions, so on Windows a change to
`src/math.ts` planned `vitest run src\math.test.ts`, and a host-spelled direct target passed through
unchanged. The step runs in a Linux container: Vitest turns a backslash into a separator only when it
runs on Windows itself (`process.platform === "win32"` in its CLI filter handling), and Jest reads the
argument as a regular expression, so the step selected no test. `node --test` reads it as a glob and
happened to run the file in `node:24.18.0-slim`. Repaired in this pull request: planned paths are built
with POSIX separators from a host-normalized input, the identity on POSIX hosts. Four existing
`resolveTargetedTests` cases were red on this host before the repair and pass after it; a new
direct-target case is red before and green after.

## Repository search root identity (W14, 2026-11-08)

Same host, Node 24.18.0, a shallow clone of this repository (9,998 files, 9,367 scanned). A
no-match literal search ran through `executeCodingRepositoryRequest` with the production
`nodeWorkspaceFs`, before and after the repair:

|                                        | Before  | After  |
| -------------------------------------- | ------- | ------ |
| `realpath` calls on the workspace root | 40,917  | 5      |
| `realpath` calls in total              | 105,104 | 64,188 |
| Search duration                        | 19.9 s  | 14.6 s |

The search runner's per-file readers received the caller's unbound port, so the pre-read and
post-read containment and the scan's file policy each resolved the root again for every file. On
Windows every native realpath opens a handle, and the CPU profile spent 47 % of the search there.
`workspaceFsWithOperationRootIdentity` (`realpath.ts`) now binds a root's first successful canonical
identity for one search, as the discovery walks already did. A failed resolution is not remembered,
owned-root authority is kept, and a root repointed during the search keeps its admitted identity,
so an escaping file is refused. `repoSearch.root-identity.test.ts` fails before the repair
(root resolutions grow with the file count) and passes after it.

What remains is the per-file containment and post-read stability checks, about seven `realpath`
and seven `lstat` calls per file. They are deliberate TOCTOU guards and stay unchanged.

**Linux comparison on the same host (2026-11-08).** The same built packages, the same clone and
the same no-match literal search ran three times in Windows and three times in a Linux container
on this machine (WSL2 kernel, Node 24.18.0, 24 CPUs). The clone and packages were copied into
the container's own filesystem first, so the comparison does not measure a bind mount:

|                                | Windows 11         | Linux           |
| ------------------------------ | ------------------ | --------------- |
| Search duration (three runs)   | 14.6, 13.9, 14.4 s | 7.0, 6.2, 6.4 s |
| `realPath` / `stat` calls      | 64,188 / 61,999    | 64,188 / 61,999 |
| `realpath` self time (profile) | 6.1 s (39 %)       | 0.6 s (8 %)     |
| `lstat` self time (profile)    | 2.6 s (16 %)       | 1.0 s (14 %)    |

Both platforms do identical work, so no Windows-only path adds calls. The gap is the price of each
call. Plain Node over the clone's 9,998 files, without any Keiko code, measured per call:
`realpathSync.native` 63.8 µs against 6.6 µs, `lstatSync` 26.8 µs against 2.4 µs, and a whole-file
read 69.2 µs against 15.8 µs. A Windows `realpath` opens a handle, asks for its final path and
closes it. At about six of each guard call per file, the syscalls alone account for roughly 5.8 s
on Windows against 0.6 s on Linux, most of the 7.7 s difference. The JavaScript `realpathSync`
is no alternative on Windows (321 µs per call).

The profile also shows that a no-match search walks the tree twice: the second walk is the
low-value rescue (`rescueStreamedSearch`), which by design keeps no path inventory from the first
walk. It costs the same on both platforms in calls, about a tenth of the Windows duration, and is
not a Windows defect. W14 is not qualified: no reference budget has been set, and the Workbench
task has not been measured again.

## Restoring a task after a server restart (W9, 2026-11-08)

The Activity Log of the 2026-11-07 runs (`.keiko-dev-w5`) shows the sequence, all body-free:

1. 21:13:15, server restarted: browser session restore `unavailable` (`sessionCount: 0`, browser
   key `missing`). The one session repair failed (`client.session-repair.failed`,
   `replay-failed`).
2. The Workbench read the restored run's task twice: `GET /api/coding-workbench/history/{id}` → 404. The server answers an unpaired caller exactly like an unknown task. That is deliberate:
   there is no existence oracle, and it stays that way.
3. 21:13:20: `coding-app-session.paired`. No further read of the task followed.
4. 21:15:00, after a manual reload: `client.coding-run.restored`.

So the defect was in the client. The restore of the run snapshot's task
(`useCodingTaskSession`) depended only on the snapshot and the workspace. A pairing that arrived
without a page load changed neither, so the failed read was never repeated. Every other
session-bound reader already re-runs on `useCodingAppSessionRedemptions` (F65). The restore now
does too. `useCodingTaskSession.test.tsx` fails before the repair (one read, no task) and passes
after it (a second read after the pairing restores the task). A control case proves that nothing
reads again without a pairing.

The `/api/editor/settings/events` refusals after a restart are a separate, open finding. One
process on 2026-11-06 logged 139 of them over 22 minutes while unpaired, a median of 6 s apart. The
shared settings stream backs off exponentially to a 30 s ceiling per stream (`sharedEventSource.ts`),
so one stream cannot produce that rate. Several streams, or a streak reset between attempts, would.
This is not yet resolved and not repaired here. A probe of the shared stream with fake timers, one
stream refused on every attempt and up to five healthy ones rotating beside it, opened the refused
stream 39 to 48 times in 22 minutes. Rotation does not bypass the backoff, so the count does not
come from one stream's backoff.

Narrowed on 2026-11-09 from the same process's Activity Log (pid 23060, 141 refusals in 22.3 min):

- The session was paired. Every refusal was `workspace.root.denied`
  `managed-root-session-authority-missing` for one managed task root, and every one carried the
  `root` query. A session repair cannot restore that authority, yet each new failure streak still
  posted one (105 acknowledged repairs).
- Within one streak, the repeated `sse-error` diagnostics are 30 s apart: that stream kept its capped
  backoff. 121 of the 122 diagnostics are non-routine repeats (attempt count above zero), but they
  fall into 105 distinct streaks. Only one routine first interruption was logged.
- A probe of one browser document with fake timers repeated the 48-opens bound under eight
  interactions: no other stream, an interactive reservation toggled every 6 s or held, an essential,
  background or same-URL co-subscriber churning every 6 s, three essential streams beside it, and a
  visibility flip every 6 s.

The refusal rate therefore fits about three browser documents of the same origin, each with its own
capped backoff, more closely than any defect in one document's stream. The Activity Log cannot
decide this, because client lines carry no browser-document identity. That gap is the next step:
a body-free per-page-load document reference on client lines would separate the documents. The
repair posted for an authority refusal is a second, smaller finding: the server already names the
denial, so a repair that cannot help need not be posted.

The document identity is now recorded (2026-11-09): each page load mints one random `documentRef`
that every client report carries, and the `client.diagnostic`, `client.coding-workbench.interaction`
and `client.session-repair.*` lines keep it (ADR-0173). A route test proves two documents' failure,
repair and interaction lines keep their own references through the registered formatter, and that
a malformed reference is refused; both fail before the change. The repair posted for an authority
refusal is still open: the browser cannot read why an `EventSource` was refused.

The refusal is not an authority decision the session cannot change.
`managed-root-session-authority-missing` means the request carried no verified app-session cookie.
`POST /local-session` acknowledges every caller with the same content-free 200 and re-issues cookies
only for an active session, so an acknowledged repair does not prove that a cookie was issued; only
a launcher-attested pairing restores a lost session.

Reproduction on 2026-11-09, dev checkout, one browser cookie jar (the built-in browser), private
state directory, three documents, one with an Editor and a Workbench window on a provisioned managed
task workspace, then a complete server restart with every document left open:

- After the restart no document was paired (`browser-approval.state` `unavailable`,
  `sessionCount: 0`). Two documents, told apart by `documentRef`, each logged one
  `managed-root-session-authority-missing` read refusal and one failed repair (`replay-failed`).
  Over the next seven minutes nothing repeated, and no settings stream reached the server.
- After one new pairing in one document, every document shared the cookie and the settings
  streams opened (200). No refusal followed.

A single cookie jar therefore does not reproduce the rate. The rate needs a document whose streams
open without the session cookie while another document of the origin is paired, for example a
second browser or profile left open from before the restart. That remains a hypothesis. The next
occurrence on a real installation decides it, because each refusal streak now names its document.

## Docker Desktop installed but stopped (W8, 2026-11-09)

A run of the coding-runtime server suite on this host (7,878 tests, 8 failed) found one product
defect. The other failures are not product defects:

- the macOS kernel-profile and native-toolchain cases assume POSIX paths;
- two suites cannot create symlinks without the privilege (`EPERM`);
- `opencodeRuntimeVersions` timed out under the parallel full-suite load; it passes alone, and its
  scan is unaffected by this checkout's CRLF line endings;
- the helper-source pin is CRLF-sensitive in this checkout.

The defect: with the Docker CLI on `PATH` and its context naming `npipe:////./pipe/dockerDesktopLinuxEngine`,
but Docker Desktop not running, `resolveLocalDockerEndpoint` reported the endpoint available. It
checked only the pipe name's shape on Windows, while the POSIX branch checks that the socket exists.
The verification probe therefore reported `container-docker` as enforcing, ran the step through
`docker run`, and the engine's absence surfaced as a failed `npm run typecheck` (exit 125) instead
of unavailable isolation. The functional end-to-end test failed this way with empty diagnostics.

Repair at the owning layer (`local-docker-endpoint.ts`): a well-formed local pipe must also be
served; otherwise the existing `LocalDockerEndpointUnavailableError` applies, exactly as for a
missing socket. Both callers (the verification probe and `runCommand`) already turn it into
unavailable isolation or a denied step with a body-free diagnostic. A unit case with an absent pipe
and a Windows-only case with a real named-pipe server (available while served, unavailable once
closed) fail before the repair and pass after it. With Docker Desktop stopped, the same
verification now refuses the step as `denied` (no enforcing sandbox backend) instead of running it
into exit 125. A refused step never passes, so the report stays `failed`, and the functional test,
which asserts a passed verification, still needs a running engine on Windows.
`verificationRuntimeTarget.test.ts` ran the host's real isolation probe and counted its
diagnostics, so a stopped engine added one; it now pins `DOCKER_HOST` to a remote endpoint, which
is refused without a diagnostic on every platform, and keeps its exactly-one-diagnostic pin.

## Host paths outside a local drive (W7, 2026-11-08)

Keiko reads a few files outside the workspace itself: the global and ancestor `AGENTS.md`, the
absolute entries of the user's global `instructions`, and its own registries (MCP servers, operator
plugins, remote skills, OpenCode configuration). Each goes through the owner-private reader
(`ownerPrivateStateFile.ts`). On Windows that reader inspected only local drive paths, so it refused
a UNC share or a device path, but only after the instruction discovery's `lstat`, its own `lstat`
and its `openSync` had already touched the path. A device path reaches a pipe server, and a UNC path
reaches an SMB host that learns the user's identity, before anything is refused. `https://` entries
are never fetched by the host, so a share named in the same list must not be either.

Repair at the owning layer: on Windows, a host path is touched only when it is absolute on a local
drive letter, carries no alternate data stream and names no DOS device (`CON`, `NUL`, `COM1`, … also
with an extension or trailing dots) in any component (`isWindowsLocalDriveFilePath`). Everything else
is the existing closed refusal `not-regular-file`, before any filesystem call, in the reader, in its
inspection batch and in the instruction discovery. Workspace-relative entries were already safe: the
secure workspace read refuses `\`, `:` and `..` in them.

Proof on this host, with a real named-pipe server. Before the repair the discovery failed with
`EBUSY: lstat '\\.\pipe\…'`, an unclosed error after it had reached the pipe, and the reader looked up
a pipe, `\\?\`, UNC, stream and device-name path list on the filesystem and reported each as absent
instead of refusing it. After the repair each entry is refused as `not-regular-file`, the pipe server
sees no connection, and the tests of the reader and its six consumers pass.

**Prompt references (files and media attached to a prompt).** A probe on this host attached every
spelling to a real workspace. Case variants, spaces and non-ASCII names resolve; `..` is invalid; a
junction out of the workspace is `reference-outside-workspace`; a second hard link is
`reference-not-file`; `.env`, `.ENV`, `.env ` and `.env::$DATA` stay `reference-sensitive`. Two forms
were wrong: `README.md:hidden` and `README.md::$DATA` were admitted, so a stream's content that no file
view shows reached the model, and `CON` or `aux.txt` were refused only as `reference-unreadable` after
a `realpath` had opened the device. Both are now `reference-invalid` before any filesystem call, with
the same component rule (`windowsHostPath.ts`). A Windows-only test fails before the repair and passes
after it. One existing fixture named `nul.txt` to test NUL bytes; Windows 11 treats that name as a
regular file and older Windows as the NUL device, so the rule refuses it and the fixture is renamed,
with the same NUL-byte assertion. Seeded property tests pin the rule and fail against a variant without
the trailing-dot handling or without the stream check.

External read roots need no Windows case: only a macOS target has the kernel read allowlist, so on
Windows `KEIKO_CODING_EXTERNAL_READ_ROOTS` resolves to `unsupported-platform` and admits none.

## Linked worktree move and watcher (W7, 2026-11-09)

Qualified on this host (Git 2.55.0.windows.2, NTFS) with real `git worktree add` worktrees whose
paths carry spaces and non-ASCII letters, in temporary directories without network or symlinks. Each
worktree left its path in two ways: `git worktree move`, and a folder rename followed by
`git worktree repair`.

What Git writes. Git for Windows writes both pointers as forward-slash drive paths. A move or a
repair rewrites the admin `gitdir` backpointer in place, and NTFS keeps a renamed directory's file ID
and creation time, so the worktree root, both pointer files and the admin directory keep their
identity. After a rename without repair the backpointer still names the old path, and Git lists the
worktree there as prunable.

Binding results:

- **Managed task worktree** (`gitdir-identity.ts`). The registered path refuses after either move
  (`unproven`, persisted as `pointer-stale`). At the new path the proof identifies the worktree after
  `git worktree move` and after `git worktree repair`, but not after a rename without repair, because
  the pointers are no longer reciprocal. The proof never stats, resolves or opens anything below the
  old path, even while the backpointer names it; the backpointer is only compared as text. A new
  worktree Git adds at the vacated path proves a different identity (`changed`). On NTFS the moved
  worktree proves the same identity it was registered with: the registration refuses because it is
  bound to its path, not because the identity changed.
- **Local checkout** (`local-checkout.ts`, `productionWorkspaceHeadReader.ts`). The active pointer
  for the selected path becomes unavailable after either move, before and after repair. The new path
  binds only when it is registered and selected, under a new workspace id.

Watcher results, production Node adapter (`fs.watch`, recursive):

- Files created or changed in a linked worktree, including in a subfolder and under names with
  spaces and non-ASCII letters, are reported as `created` and `changed` with forward-slash relative
  paths. A watch on the moved worktree's new path reports the same way.
- Defect found: the Windows watch holds the directory handle, so `git worktree move` succeeds while
  the old path is watched, raises no watcher error, and later events arrive relative to the old
  root. The session reported a write to `README.md` in the moved worktree as `deleted`, and never
  as a replaced root. Repaired at the owning layer (`workspaceWatchService.ts`): before a known
  entry is reported as deleted, or a rename is reconciled, the session checks the root itself and
  raises the existing `root-replaced` rescan when the root is gone or no longer a directory. The fix
  is the one recorded on the unmerged `wip/4068-w7-gitdir` branch (8a9471111), applied here with its
  two adapter-independent pins. The Windows-only real-adapter test reproduced the false `deleted`
  before the repair and passes after it. No new Activity Log operation: the rescan uses the existing
  watch health evidence.

Tests: `gitdir-identity.test.ts` (real Git linked worktree moves; the NTFS identity case runs on
Windows only), `local-checkout.test.ts` (a moved linked checkout) and `workspaceWatchService.test.ts`
(Windows linked worktree watch, Windows only, plus the two root-move pins). The only failure in these
files on this host is the existing symlink fixture, which fails here with `EPERM` because the host
cannot create symlinks.

Git history and Git metadata for a linked worktree (`gitHistory.ts` `resolveGitdir`, which also
serves the publish view and the index owner). Checked with real `git worktree add` on the same host:
a normal path, a worktree argument or workspace root spelled with another letter case or drive-letter
case, and paths with spaces and non-ASCII letters all resolve, because Git for Windows writes both
pointers with the on-disk spelling. Defects found: the gitdir backpointer was compared as exact text
and only when absolute, so Git history was refused (fail-closed, nothing shown) while Git itself kept
working in four real cases: a case-only rename of the worktree directory, a backpointer with a
lower-case drive letter, a backpointer with another component case, and the relative pointer pair
that `git -c worktree.useRelativePaths=true worktree add` writes (`gitdir: ../repo/.git/worktrees/<name>`
and `../../../../<worktree>/.git`). Repaired at the owning layer: the backpointer still has to name
the workspace `.git`, now either by its exact spelling or by resolving through `realPath` to the same
canonical file, so a volume that does not merge the spellings still refuses them; no case-folding is
assumed. Both pointers may be relative to the directory Git resolves them against (the canonical
worktree root and the admin directory), but only as a leading run of `..` segments followed by named
segments, so a pointer that steps back out after a named segment stays refused, and the forward
pointer must still reach an exact `.git/worktrees/<name>` directory with a reciprocal backpointer. A
backpointer naming a sibling directory is refused. No Activity Log change: the adapter has no log
port and its availability is already reflected in the existing connected-context evidence. Tests:
`gitHistory.test.ts` (relative pointer pairs and their refusals on every platform; case-only rename,
drive-letter and component case, real relative `git worktree add`, spaces and non-ASCII letters on
Windows only). The five new cases failed before the repair and pass after it; the remaining failures
in the file on this host are pre-existing: three symlink fixtures (`EPERM`) and two `memFs` fixtures
rooted at a POSIX path.

A pointer file is workspace data, so its target is refused before any filesystem call unless it is
a local absolute path or an admitted relative one. Before this repair, a UNC (`\\host\share\…`),
device (`\\?\…`) or `//host/…` pointer reached `realPath`, and on Windows resolving it opens an SMB
connection. Absolute targets now have to pass the shared `isLocalAbsolutePath`. Six cases (each
form, forward pointer and backpointer) record every path the adapter resolves and require that no
network or device path is among them. All six failed on this host before the repair.

### Child processes in a working directory at or above MAX_PATH (W7, 2026-11-09)

On this host (Node 24.18.0), a spawn into a working directory of about 260 characters or more fails
with `ENOENT`, because CreateProcess refuses the directory. Before that error, Node destroys the
child's stdout and stderr pipes with `read ENOTCONN`. Node's own `execFile` leaves both errors
unheard too: a 287-character directory produced two uncaught exceptions for `spawn` and for
`execFile`, but none for `spawnSync`, and none at 189 characters. The BFF's process guard
terminates on an uncaught exception. Any spawn into such a folder therefore ended the server,
including Git in a deeply nested connected folder, which the classification run saw in
`grounded-worktree-runtime.test.ts`.

The class was repaired at each owner whose working directory comes from the workspace:

- **Git runner** (`keiko-git` `runner.ts`). A pipe error ends the child and settles the existing
  spawn-failure result once. A real 293-character directory now gives exit 127 and no uncaught
  exception.
- **Command execution** (`keiko-tools` `exec.ts`, which also serves the Git mutation, pull request
  and worktree snapshot ports). Before `spawn`, the pipe error is heard and the child's own error
  settles the run with the real cause. A pipe that fails on a running child is a child-process
  error: bounded termination, then settlement on close.
- **Language servers** (`lspNodeAdapter.ts`). The read pipes carry the same listener stdin already
  had. `lsp.spawn.failed` records the failure.

Each repair has a fake-child regression that reproduces the Windows ordering on every platform, and
each was red before the repair. Every other product spawn site starts in a fixed directory, not one
taken from the workspace: the installation, the runtime helper, the safe read directory, `/` for
debug adapters, or the file dialog. The Linux sandbox runtime does not run on Windows.

Git for Windows does not open a path of 260 characters or more unless `core.longpaths` is set. An
earlier note here said status in such a worktree stays `unavailable`. That was wrong: `git status`
exited 0, wrote only a "Filename too long" warning and left the deep file out, so a dirty worktree
read as clean. The local read and network runners in `keiko-git` (`runner.ts`), the Workbench
snapshot reader (`git-worktree-snapshot-node.ts`) and the governed staging adapter
(`git-mutation-node.ts`) now pass `core.longpaths=true` on Windows only. A real-Git test on each read
path lists or counts a file below a 260-character path; both were red before the repair.

### Separators and line endings found by the host suite classification (W7, 2026-11-09)

A classification run of the tools, workflows, workspace, security and server suites on this host
separated failures of tests that cannot run here from product defects. Three product defects were
repaired:

- **LF diffs against CRLF files** (`keiko-tools` `patch-content.ts`). Git for Windows checks files
  out with CRLF (`core.autocrlf=true` by default), while a model writes its diff with LF. Every
  context line then differed by its `\r`, so a correct fix was refused as a conflict: the reviewed
  `investigateBug` fix was `rejected` on a CRLF fixture and `fix-applied` on the same fixture with
  LF. Only the unambiguous case is bridged: every line break in the file is CRLF, no other `\r`
  occurs, and no hunk line carries a `\r`. That case is matched on the LF form and keeps CRLF.
  Mixed line breaks keep exact matching. The CRLF fixture is now `fix-applied`; its verification
  is refused only because this host has no Docker.
- **Explicit Windows paths** (`grounded-explicit-paths.ts`). `relative()` answers with backslashes,
  which the strict scope validator refuses. As a result, a pasted absolute path or a `file:///C:/…`
  stack frame was never admitted as an explicit file (`explicitPathAdmittedCount 0`). The result is
  now rejoined with `/` using the platform separator, and a path outside the root stays refused.
  `grounded-located-path-identity.public-handler.test.ts` went from 6 failures to 25 of 25.
- **The warm pack cache** (`grounded-orchestrator.ts`). The cache compared the admitted scope path
  with the native `realRelative`, so no nested file ever formed an identity and a warm request never
  reused its pack. The cache now uses the admitted scope path, which the canonical admission
  predicate has already proved equal. The warm-reuse cases of `grounded-lockfile-context.test.ts`
  pass.

A fourth defect, of low impact, is also repaired: the qualification spend ledger
(`KEIKO_QUALIFICATION_SPEND_*` only) was never closed when its server dependencies were disposed,
so on Windows its SQLite file kept the state directory from being removed (`EPERM`). The
server-owned budget now closes its ledger with the graph's other stores. The next reservation
reopens the ledger with its charges, and a settlement still in flight fails closed and keeps its
charge. Across the five public-handler suites that use the ledger, plus `gateway-setup.test.ts`,
failures on this host fell from 224 to 50. The remaining 50 are tests that never dispose their
dependencies, or that need symlinks.

A second classification pass (2026-11-09) covered the remaining packages, the coding-runtime and
Editor suites, the UI, and the root integration suites. It found these Windows defects, each
repaired at its owning layer with a regression that was red on this host before the repair:

- **Native toolchain roots** (`native-toolchain-roots.ts`, keiko-sandbox). Containment tested
  `relative()` for a `../` prefix, and depth counted `/` segments. On Windows `relative()` answers
  `..\x`, so a path outside a root read as inside, and no `C:\` root reached the required depth.
  Every toolchain, OpenSSL and build root was refused, including a real `~\.m2\repository`, so a
  native Windows run lost the user's warm Maven cache. Every misjudgement failed closed. Only the
  depth bug kept the containment bug from admitting a junction that leaves `~\.m2`, which a new
  junction case now pins. The composition test that expected the cache in a native run's
  `JAVA_TOOL_OPTIONS` now passes.
- **Editor executable resolution** (`processHardening.ts`). A name that already carried a PATHEXT
  extension (`node.exe`) was probed as `node.exe.EXE`, and only `PATH` was read, so a copied
  environment spelling it `Path` resolved nothing. The durable LSP restart integration now passes
  here.
- **Task worktrees past MAX_PATH** (`git-worktree-adapter.ts`, `local-checkout.ts`). A task
  workspace adds a base path of about 110 characters. A repository whose files fit where the user
  keeps it then failed `git worktree add` with "Filename too long" (exit 128). The adapter now pins
  `core.longpaths` as Git config (its rules deny `-c`), and the local checkout's switch passes the
  same setting.
- **Support incident absence** (`support-incident-store.ts`). Windows answers `ENOENT`, not
  `ENOTDIR`, for an entry below a regular file. A `support-incidents` path replaced by a file
  therefore read as a withdrawn record, which authorized a retry instead of failing closed. On
  `ENOENT` the directory itself must now be a directory or absent.
- **Files alias root** (`useWorkspace.ts`). A Files window bound to an alias kept the alias as
  its root after the canonical acknowledgement, because the request carries the normalized `/`
  spelling and the window the native `C:\...` one, compared as strings. The window kept showing
  the alias and re-sent the same scope update. The roots are now compared by connected-scope
  identity. The alias fixture now creates a junction on Windows, so these journeys run here at all.
- **Host number locale** (`SettingsPanel.tsx`, `DiffPane.tsx`). Numbers used the host default
  locale, so a de-DE host showed "4.096" inside English copy. They now follow the UI language, or
  English grouping for English-only copy.
- **Secure-read helper digest** (`.gitattributes`). A CRLF checkout changed the helper source tree
  digest the npm lane approves. The helper source is now always checked out with LF.

Two lifecycle and uninstall test sets asserted POSIX signals without injecting a platform. On
Windows they escalated to the real tree kill against fixture PIDs, which can name unrelated
processes; they now inject the platform they assert. The other failures need symlink privilege
(no Developer Mode), assume POSIX paths, modes, `#!/bin/sh` stubs or the de-DE host number
locale, or read this checkout's CRLF working tree. In an LF worktree the CRLF cases pass. The
Linux/macOS-only debug capsule and confinement suites refuse Windows by design.

## Interrupted and large output (W12, 2026-11-09)

The question: does Windows-shaped output reach the Workbench timeline intact and bounded? That means
CRLF line endings, bare-CR progress rewrites (npm, git, cargo), very long single lines, output above
the byte bounds, replacement characters and lone surrogates, and output cut by Stop or takeover.

How output reaches the timeline. The history projection (`opencodeV2History.ts`) turns a tool or
shell part into a tool signal with its label, state and, for `shell`, the exit status. Its output
body is shape-checked and never projected. Command output in any form, including a megabyte of
CRLF and progress frames, therefore never becomes timeline text. Only text the model writes or
reasons reaches the live feed (`codingSafeActivityProjection.ts`), streamed through the live-text
overlay. The feed keeps TAB, LF and CR as written and strips other C0/C1 controls, so backspace
spinners and ESC are removed. The text of an SGR sequence (`[32m`) stays visible if the model echoes
one. The feed splits text into 4,096-character segments inside the 16 KiB message, 32 KiB turn and
60 KiB feed bounds, and marks every cut message and turn as truncated. Stop and takeover settle open
calls as `cancelled` (`coding-runtime.safe-activity` `event=interrupted`) and refuse a late signal
that would reopen one.

Defect found and fixed: a user message longer than one segment rendered as one `<p>` per
segment, each with `white-space: pre-wrap` and a paragraph gap. A long pasted prompt therefore
broke at an arbitrary character, mid-word or between the CR and LF of one line ending, and a
segment-level and a message-level truncation mark could both appear. Assistant answers already
joined their segments before SafeMarkdown. `CodingWorkbenchTimeline.tsx` (`MessageContent`) now
renders the joined text as one block with one truncation mark at its end. Two Timeline tests fail
before the repair and pass after it. The change only renders the same feed text, so it adds no
Activity Log fact. Feed bounds, truncation and interruption are already recorded server-side.

Pinned without a code change. `codingSafeActivityProjection.test.ts` ("Windows-shaped text in the
live feed") covers six cases:

- CRLF and bare-CR rewrites stay byte for byte when they arrive one character per streamed piece;
- a CRLF pair stays whole when the segment bound falls between CR and LF;
- backspace and ESC are removed while TAB, LF and CR are kept;
- a 200,000-character line is clipped to a true prefix within 16 KiB and marked truncated;
- replacement characters and a lone surrogate are charged at their UTF-8 cost;
- a `shell` call cut by Stop settles as `cancelled` and keeps the streamed text it had, without a
  truncation claim.

`opencodeV2History.test.ts` pins that a large Windows-shaped shell output projects only the call's
state and exit status. The tests ran on this host with these results: the projection and history
suites passed (285 tests), and the Coding Workbench UI directory passed (72 files, 1,880 tests).

Limits: this is hermetic component evidence, not a live Workbench run. The browser rendering of a
bare CR under `pre-wrap` (an operator message or reasoning) was not measured in Chromium or Edge on
this host. jsdom does not lay out text. A live run that streams a progress-bar answer and is then
stopped remains the end-to-end proof. Markdown answers treat CR, CRLF and LF alike as line endings,
so a bare-CR frame inside a code fence renders as its own line, as written, not as a terminal
overwrite.

**Git pointers of linked worktrees.** A worktree's `.git` file and its admin directory's `commondir`
name other directories, and two readers follow them: the managed-worktree identity
(`gitdir-identity.ts`) and the live HEAD reader (`productionWorkspaceHeadReader.ts`). Neither
checked the form of the named path, so a planted `gitdir: \\host\share\…` made the next `lstat` or
`realpath` reach that SMB host; a recording file system saw the HEAD reader touch UNC, pipe and
`\\?\` paths, and the UNC lookup alone took 1.6 s. On Windows both now read a pointer that names
anything but a local drive path as no pointer, before any filesystem call: the identity parser
returns no target, and the HEAD reader refuses the pointer. Local absolute and relative pointers,
including a relative one that Git wrote with `worktree.useRelativePaths`, resolve as before.
Windows-only tests fail before the repair and pass after it; the remaining failures of the task
workspace suite on this host are the same with and without it (POSIX-root fixtures).

**A watched root that moves.** Windows lets a watched directory be renamed, and the recursive
watch keeps its directory handle: on this host, after moving the root, a file written in the moved
tree still arrived as `rename src\x.txt` and `change src\x.txt`, with no watcher error. The watch
service reconciles events against the old path, so each known file touched in the moved tree was
reported as `deleted` and the root move itself went unnoticed until the next scan. Linux and macOS
report the move as a watcher failure, which already reaches the `root-replaced` rescan. The service
now checks the root before it reports a known file as deleted, and before it reports a rename: if
the root is gone or is no longer a directory, it raises the same `root-replaced` rescan instead.
Unknown paths are unaffected, so excluded or missing entries still cause no filesystem effect.
Two tests that keep the fake watcher reporting after the move fail before the repair and pass
after it; the one remaining failure of the watch suite on this host (symlink creation needs a
privilege a standard user lacks) is the same with and without it.

Live journey, same host, dev UI from this branch, a loopback scripted gateway for the setup gate:
the Editor opened a folder under the user profile and showed its `README.md`; the folder was then
renamed with a shell `mv`, and the file was rewritten inside the moved tree. The
Editor showed "Workspace file events fell behind. Refresh before trusting stale editor state."
and the Files tree "Der Ordner existiert nicht."; it never said the file was deleted. The Activity
Log carried one `editor.workspace-watch.health-changed` to `rescanRequired` with the reason
`root-replaced`, and no file event of kind `deleted`.

Comparing roots needs no case-insensitive rule: the watch session's root and its re-proved
authority both come from the same canonical-root resolver, so their spellings cannot differ.

An open watch does not hold a task workspace in place: on this host a recursive `fs.watch` root
was deleted with `rmSync(..., { recursive: true })` while watched, and again after the watch closed,
both without `EBUSY` or `EPERM`. Releasing a watch is therefore not a precondition of workspace
cleanup on Windows (W2).

**CRLF checkouts.** Git for Windows checks text out with `core.autocrlf=true` by default, so a
repository's `AGENTS.md`, custom agents, commands and skills arrive with `\r\n`. Every reader that
splits on `\n` was checked against that. The repository item sanitizer normalizes `\r\n` and a
lone `\r` before it parses frontmatter, so a CRLF skill keeps its name and description. The read
tool and the `AGENTS.md` excerpt keep the `\r` inside each line on purpose: a read must return the
file's bytes for a later exact edit, and line and byte counts stay correct because a line still
ends at `\n`. The replacement-edit path compares CRLF regions after normalizing them. No defect
was found.

**Containment under letter case.** A Windows path names the same directory whatever its letter
case, and `process.cwd()` keeps the drive letter as the shell spelled it. A sweep of every
`startsWith(root + sep)` containment check found two deny rules that compared bytes: the UI
database and the memory directory must lie outside the current workspace (and the UI database
outside a selected project), and a differently cased path inside it passed as outside. Both now
compare under the platform's filesystem identity, the UI database through keiko-git's shared
`containsPath`. That helper treated a child named like `..cache` as outside its root, which let
such a path past the same deny rule; only a `..` segment now leaves a root. Each repair has a test
that fails before it and passes after it. The other matches compare root-relative scope paths
whose two sides come from one source, or check a candidate built from the root itself.

**Full server suite on Windows 11 (2026-11-08).** The complete `keiko-server` suite ran once on
this host: 1,523 of its tests failed, 214 of them because a standard user may not create symbolic
links. Rerun alone, the coding-runtime files that had timed out under the full-suite load pass
(243 tests), and the Git delivery suite fails only its two symbolic-link cases and one case that
sets an executable bit with `chmod`, which Git on Windows does not record (`core.filemode=false`).
The task-workspace failures were fixtures. Git for Windows marks a linked worktree's `.git` file
hidden, and Windows refuses a truncating open of a hidden file, so every suite that rewrote the
pointer failed with `EPERM` before it tested anything. A shared fixture now rewrites it in place,
which also keeps its file identity (the managed-worktree identity binds it, so deleting and
recreating the file would test a replaced pointer: the padded-pointer cases then read
`stale-pointer`). A worktree listing is compared in the forward-slash form Git prints. The
task-workspace suite (683 tests) now fails on this host only in its seven cases that create
symbolic links. No product code writes a `.git` pointer. One of these failures was caused by the gitdir repair above, a benchmark fixture
with a POSIX target, and now uses the host's own path form. The remaining failures lie outside the
Workbench (connected-folder Chat search, language servers, the debugger) or are open SQLite
handles that keep a test's temporary directory from being removed; they are not triaged here.

The security, sandbox, tools and Git package suites ran on the same host: 36 of their 4,198 tests
failed. keiko-tools failed none. keiko-git failed only its two `#!/bin/sh` argv fixtures (below).
The rest exercise paths that do not exist on Windows: the macOS native toolchain, kernel profile
and keychain (`security`), and the Linux gateway launcher and bubblewrap debug capsule.

The keiko-cli suite (W3, W4, W13) ran on the same host: 64 of its 1,559 tests failed, 18 of them
on symbolic links. One was a product defect: the install registration stored a custom managed
root below the home directory as `PortableApps\Keiko` on Windows, where the format and the record
Linux writes use `PortableApps/Keiko`; it now stores forward slashes on every host, and a root
named like `~/..Keiko` stays home-relative. The others follow the host rather than the target
they name. The shortcut and alert pins hand in a `SystemRoot` that is not this machine's (`\\attacker\share`,
`D:\Windows`), and on a Windows host Keiko refuses it before it creates the shortcut with `cscript`
or the alert with PowerShell, which is the fail-closed answer. Stop and restart pins expect
`SIGTERM`, which Keiko sends only on POSIX; on Windows it stops through the shutdown sentinel and
escalates to process-tree termination. POSIX path fixtures (`/home/alice`, `/cwd`), open SQLite
files that keep a test directory from being removed (`EBUSY`), the macOS application root, and two
failed-setup recovery pins that copy a whole payload and exceed their 15 s limit here make up the
rest.

Nine more package suites ran on the same host (verification, workspace, harness, workflows, mcp,
activity-log, model-gateway, evidence, memory-vault): 769 of their 9,893 tests failed, 684 of them in
keiko-workspace. One class was a product defect, the targeted test paths described under "Yarn and
Java toolchains" (W8), repaired here. 622 failures come from in-memory fixtures rooted at a POSIX
path (`/ws`, `/repo`, `/source-reuse`) that Windows resolves to `D:\ws`, so their fake file systems
never answer. Others are symbolic links a standard user cannot create, POSIX file modes (`0o600`
read back as `0o666`), test helpers that compare relative paths with `/`, and a regular expression
built from a raw Windows path. Workspace member roots keep native separators correctly: they are
absolute host paths the dependency check compares on the host. The remaining classes follow the platform by design. The Activity Log reports its files as `platform-inherited` for permission and containment assurance where POSIX hosts verify `verified-private`, and its policy pins expect a `chmod 0o644` refusal that Windows modes cannot express; a hard-linked policy is still refused. A local stdio MCP server is refused as `not-admitted` without a native owner (W10). The memory vault's keychain pins drive a `#!/bin/sh` stand-in for `/usr/bin/security`, so it falls back to its key file as documented. The workflow selection-floor case is another POSIX-rooted fixture, and one incident-retention case passes alone and only timed out under the full run.

The remaining thirteen suites ran on the same host (ui, editor, connectors, contracts, local-knowledge,
the four memory packages, quality-intelligence, sdk, tool-catalog, evaluations): 25 of their 17,551
tests failed, and the UI suite passed whole. Fourteen are symbolic links, three needed the USearch
runtime that `provision:usearch` had not yet placed in that checkout, one expected a POSIX manual root
in its `file://` URL (a Windows root, a trailing separator and a UNC root all produce correct URLs) and
one compared a resolved module path with `/`. Two pinned behavior that only POSIX has: the USearch
runtime is memoized after verification on POSIX, while Windows deliberately re-hashes it on every
search because the platform has no unforgeable change signal. Those pins now run where the
memoization exists, and a Windows pin asserts the re-verification. Windows therefore hashes the
multi-megabyte runtime once on every ANN search, and twice when the search also builds the index
(lookup and build), logging each; reusing one verification per request would be an owner decision on
the integrity trade-off, not a repair.

**Repository-configured commands do not run (keiko-git).** Git runs a configured filter, credential
helper or `ext::` command through `sh`, also on Git for Windows, where `sh` reads a backslash as an
escape. The pins that plant such a command named their marker file with a Windows path, so the
marker was never created: the eight filter-driver pins failed their positive control (plain Git
"did not run" the driver either), and the credential-helper pin, which had no control, passed
without proving anything. With forward-slash markers, all eight now show on this host that Keiko's
Git reads (`status`, `diff`, `ls-files`, `blame`, a nested repository's `diff-files` and
`diff-index`) run no repository filter while plain Git does. The credential-helper pin gained a
positive control, isolated from host and user helpers because Git for Windows installs its
credential manager system-wide: Keiko's network runner runs no repository credential helper during
authentication, and plain Git does. The `ext::` pin stays skipped on Windows, and the two argv
pins that replace `git` with a `#!/bin/sh` script cannot run here.

**Hidden and read-only files.** Windows refuses a truncating open (`writeFileSync` with `w`) of a
file that carries the hidden attribute; writing it in place (`r+`) or renaming a new file over it
works. Read-only refuses the rename too. Measured on this host: the Editor's save writes a
temporary file and renames it over the target, so a hidden file saves, but the save drops its
hidden and system attributes (Node exposes no attribute API to restore them); a read-only file is
refused through the existing filesystem error mapping, where POSIX would replace it. Keiko's own
state files are created new (`wx`) and are unaffected.

The coding runtime does not write workspace files itself on Windows. The mapped profile admits only
the `keiko_*` tools (`APPROVED_MAPPED_RUNTIME_TOOLS`), so a Workbench edit reaches the workspace
through `applyRuntimeChangeset`, `applyPatch` and `createContainedNodeWorkspaceWriter`, the same
temporary-file-and-rename writer. Measured through the built `applyPatch` and writer on this host:

| Target                                  | Result                                                         |
| --------------------------------------- | -------------------------------------------------------------- |
| Hidden file, hidden and system file     | Written; the attributes are dropped, as in the Editor          |
| Read-only file                          | Refused (`EPERM` on the rename), content and attributes intact |
| Read-only file, second of two in a diff | Refused; the first file is rolled back, no temporary file left |
| Read-only file, deleted by a diff       | Deleted, as on POSIX                                           |

The refusal reaches the runtime only as the fixed "The changeset write failed and was rolled back."
(`applyChangesetErrorMessage`), so the host path in the underlying error stays out of the tool
result. A read-only file is the one divergence from POSIX, where the rename replaces it; it fails
closed and needs no repair. Native `write`, `edit` and `patch` would apply only to the native
profile, which Windows does not use.

## Model gateway faults through Chat (W11, 2026-11-08)

A Chat on this host, served by the dev BFF, sent each turn through the lab chaos proxy
(`scripts/testing/coding-workbench-lab/chaos-proxy.mjs`) to the scripted memory-lab answerer on
loopback. The provider entry used `timeoutMs: 20000` and `maxRetries: 2`. One fault was armed per
turn; every outcome below is read from the Activity Log under the turn's correlation.

| Fault                                                      | UI outcome                                        | Activity Log                                                                                                                                                                |
| ---------------------------------------------------------- | ------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| None (control)                                             | Answer                                            | `gateway.stream.completed`                                                                                                                                                  |
| HTTP 503 twice                                             | Answer                                            | Two `http.gateway.fetch.completed` 503 and `gateway.retry.scheduled`, then 200                                                                                              |
| HTTP 503 three times                                       | Error notice with code and Support ID, draft kept | Three 503, `gateway.retry.exhausted` (`max-retries`), `gateway.stream.failed`, `support.incident.created` with a pinned segment                                             |
| Connection cut before any text was published               | Answer, once                                      | `chat.response.streamed` failed with `redactionPublishedBlocks: 0`, one retry, completed                                                                                    |
| Stream silent for 15 s after the role chunk, then cut      | Answer after 15 s                                 | Same shape: unpublished failure, one retry                                                                                                                                  |
| Call accepted, never answered                              | Answer after 5 min                                | `http.gateway.fetch.failed` at 300 s, `gateway.retry.scheduled` (`timeout`), completed                                                                                      |
| Call accepted, never answered; the human cancels after 8 s | "Antwort abgebrochen.", no retry                  | `coding-app-session.operation.state` (`aborted`), `gateway.retry.exhausted` (`terminal`), `gateway.stream.failed` (`cancelled`); the proxy saw the socket close within 2 ms |

A streamed turn waits for its first byte up to `GATEWAY_SILENCE_FLOOR_MS` (300 s), not the provider's
`timeoutMs`; the log records the applied bound as `timeoutMs: 300000` on `gateway.stream.started`.
That is the documented floor in `resilience.ts`, so the hang took five minutes as designed. A retry
happens only while nothing has been published: the scripted answer is three characters, so each cut
fell while the text was still held for redaction. Failure after published text is pinned in the
gateway's unit tests (`gateway.stream.failed` with `afterFirstChunk`), not here. No socket to the
proxy stayed open after the cancelled turn.

This qualifies retry, exhaustion, silence, cancellation and their evidence on Windows against a
loopback fault injector. A real provider, proxy, CA and fragmented answers longer than the
redaction hold remain open. The error notice in the test reads `memory-[REDACTED]-answerer` because
the lab's provider key is the literal `lab`, which the credential floor removes wherever it appears.

## Stop, expiry and a cut stream in confined Workbench runs (W2/W9/W12, 2026-11-08)

The owner approved the elevation prompt of `gateway-service repair --dev-lane`, after which the
broker reported `coding-runtime.windows-gateway-service` `ready`. The dev BFF ran from a detached
checkout of this branch with its state directory on `C:` (a state directory on `D:` refuses the
start with `CODING_RUNTIME_WORKSPACE_VOLUME_UNSUPPORTED`, as designed). The model was the
repository's own customer-shape LiteLLM twin (`scripts/lib/customer-shape-litellm-twin.mjs`) on
loopback, with its synthetic key and a control port for answer delay and a cut stream. The task
ran in a fresh three-file repository under the user profile, in Ask for approval, with the mapped
tool profile. A first run answered in 4 s.

**Stop mid-turn (W2).** The twin held the answer for 120 s; the human pressed Stop after about
16 s. During the run the tree was the per-run supervisor, its confined child and `opencode.exe`.
On Stop the gateway call failed `cancelled` and the sidecar reported `cancelled`; 0.4 s later
`coding-runtime.safe-activity` recorded `interrupted` with `reason=stop` and the run settled
`cancelled`. Afterwards no per-run supervisor, `opencode.exe` or `rg` process remained and no
connection to the model was open; only the `KeikoRuntimeGateway` service process stayed, as it
should.

**Authority expiry (W9).** With `KEIKO_CODING_RUNTIME_MAX_DURATION_MINUTES=1` the minted envelope
carried `maxRuntimeMs: 60000`; the twin held the answer for 150 s. The run settled `failed` with
`failureCode: envelope-duration-exhausted` (`errorKind: timeout`) 66 s after the mint, and the
process tree was gone. The in-flight model call ended 3.3 s after the envelope deadline: as
`opencodeRuntimeAdapter.ts` documents, expiry refuses the run's next delegation, and a call that
hangs is ended by the turn wait, which counts the same `maxRuntimeMs` from the start of the turn.
The task survived a server restart before this run and continued in the same conversation.

**A cut model stream (W12).** The twin ended one answer after partial text and without a finish
frame. The gateway failed the turn, the sidecar allowed the runtime's retry, the second attempt
answered, and the run succeeded. The Workbench showed "Fehler gemeldet" with the plain sentence
that the model's answer stream ended early, then the complete answer; the partial text was not
rendered.

Two observations that are not Windows-specific. On envelope expiry the runtime's failed turn was
first written as two `server.diagnostic.failure` lines with `errorKind: internal`
(`coding-runtime.opencode-composition`, `coding-runtime.task-dispatch`) and opened a support
incident, before the run settled with the correct `envelope-duration-exhausted`. This is repaired
(2026-11-09): the adapter now reports that the turn wait ran out of its own deadline, which counts
the same `maxRuntimeMs` from a later start than the envelope, so the envelope has expired too. Both
lines are then the routine `server.diagnostic.observation` (`OpenCodeTurnWaitExpired`,
`stage=terminal-expired:…`, and `RuntimeTaskWaitExpired`, `stage=dispatch:reason=turn-expired`),
with no error kind and no incident. The settlement line keeps recording the bound with
`errorKind: timeout`. A turn that fails for any other reason, or whose caller abandons it, keeps
the failure channel. The regressions are pinned in the adapter, composition and dispatcher suites
and were red before the repair. The dev checkout also had no provisioned ripgrep (`coding-runtime.ripgrep.resolved` `unverified`,
`missing`), which degrades only the native search tools that the mapped profile does not offer.

Open: large output and attachments (the twin's answer is fixed), and a real model on this path.

## Windows npm runtime package (2026-11-09)

The owner decided on 2026-11-09 that a Windows npm installation gets the npm runtime lane:
`@oscharko-dev/keiko-coding-runtime-win32-x64` carries OpenCode 2.2.5, the secure-read helper, the
pinned ripgrep and the Job Object supervisor. The server compiles in the supervisor's digest, size
and source tree beside the other approved digests, and the D18 broker is pinned to that digest
(ADR-0043 D19, ADR-0140). Without `--dev-lane`, `keiko gateway-service` uses a release helper and,
only where none exists, this package's supervisor; the outcome line names `npm-runtime-package`.

Building the package on this host found three Windows defects, each with a regression that was red
first:

- **Unreproducible helper.** Two MSVC builds of the unchanged secure-read helper differed
  (`5711d002…` and `c4f1568c…`), so no digest could be pinned. The helper now links with `/Brepro`,
  as the supervisor already did; two builds yield `1318171b…` (129,024 bytes) and the supervisor
  `76920ce8…` (232,960 bytes).
- **Packed file modes.** Node reports 0o666 for a writable Windows file, but `npm pack` records
  0o644, so the candidate inventory never matched npm's and sealing refused. The inventory now
  records the packed mode, and the executable-bit check depends on the target, so the Linux
  publisher can verify a Windows package.
- **Archive paths.** Git for Windows puts GNU tar first on PATH, which read
  `C:\…\package.tgz` as the remote host `C`; packed-content verification failed. The archive is
  now named relative to its own directory on Windows.

The supervisor sources join the helper sources under `eol=lf`, so the pinned source tree does not
depend on `core.autocrlf`. On this host, `--pack` and `--verify` pass for a local 1.2.0 candidate:
ten files, tarball `bfd278d0…` (125,420,261 bytes). A real `npm install -g` into an isolated prefix
accepts its `os`/`cpu`; discovery from the built server, with the compiled approvals and no test
seam, activates `npm-runtime-package` with the `windows-job-object` backend and both pinned digests.
`keiko gateway-service status` resolves the package's supervisor and reports `image-mismatch`
against the broker this machine installed earlier from a dev checkout.

Open: the elevated `repair` from the package, a Workbench run through it, and publication. The main
package declares the runtime only after its first publication (`firstPublication: "pending"`).
(Update 2026-11-20: `@oscharko-dev/keiko-coding-runtime-win32-x64` is published, the flag is removed
and the root package declares it, #4068.)

## A real OpenAI run in the dev lane (2026-11-09)

A paired Workbench on this host ran a read-only task against this repository with `gpt-4o` from the
OpenAI API, with the key entered by the human in Settings › Models, in Ask for approval and the
mapped tool profile. The dev state lived on `C:`; with state on `D:` the start was refused before
spawn as `CODING_RUNTIME_WORKSPACE_VOLUME_UNSUPPORTED`, as designed. The run read `package.json`
and answered correctly in 15 s.

- **Every file reported as changed after a read-only run** (`keiko-tools`
  `git-worktree-adapter.ts`). The run's change list showed 500 changed files, each with every line
  replaced, although `git status` in the task worktree was clean. `worktree add` honors the
  system config scope, where Git for Windows sets `core.autocrlf=true`, so the task worktree held
  CRLF bytes. Keiko's status and diff reads ignore the system and global scopes (`gitEnv`), so
  each file whose index stat was not yet refreshed compared those CRLF bytes against its LF blob.
  The checkout now pins `core.autocrlf=false` next to `core.longpaths`, so the task worktree holds
  the bytes the reads expect; repository-local config and `.gitattributes` still apply to both
  sides. A test injects `core.autocrlf=true` as system config through `GIT_CONFIG_SYSTEM` and
  proves the checkout keeps the blob's LF bytes (red before the change).

After the change, a new task asked `gpt-4o` to create one file. The change review showed exactly
that file (`+1 -0`), and the human applied it. The run then asked to run the repository's test
command in the fresh worktree, which has no installed dependencies; the human declined, and the run
ended as not verified while keeping its change. The change list showed one changed file, and the
task worktree held LF bytes with only the new file untracked.

**Supervised workspace and Full access.** Both modes then ran against a small repository under the
user profile (`node --test`, a seeded `multiply` defect, `core.autocrlf=false` set locally), with
`gpt-4o`:

- Supervised workspace: the edit ran without a question; the first verification paused once for
  package-script trust of that manifest, the human allowed it, and `npm test` passed. The task
  worktree held exactly the one-line fix, and its tests passed outside Keiko as well (2 of 2).
- Full access: adding `subtract` with its test ran without any question. One edit was refused
  (`INVALID_EDITS`) and the model repaired it; it also fixed the seeded defect so that `npm test`
  passed, and staged both files. The tests passed outside Keiko (3 of 3).

In both modes, the first turn of a new task asked `keiko_workspace_discover` for the files and got
no result, so the model claimed they did not exist until told to read them. The activity log shows
one file discovered and none matched, and a direct call reproduces it: glob mode matches the
pattern against the root-relative path, so `directory: "src"` with `query: "math.js"` matches
nothing, while `src/math.js` matches. The mismatch is not platform-specific. With a selected
directory, a glob now also matches the path relative to that directory (`keiko-workspace`
`workspacePathDiscovery.ts`); root-relative patterns keep matching, and discovery still walks only
the selected directory. The model-visible tool descriptions are unchanged, since they are part of
the pinned tool contract. Two tests were red before the change. The discovery test fixture now
builds its root with `resolve`, so its ten cases that failed on Windows hosts run there as well.
In a new Full access task with the same prompt shape, the same discovery calls matched one file
each (one discovered, one matched), and the run read, edited and verified in its first turn.

## Broker review against macOS and Linux (2026-11-09)

The Windows path was compared with the Seatbelt (macOS) and bubblewrap/unshare (Linux) launches:
verification before launch, readiness and Activity Log, a missing or mismatched component,
repair, egress per mode and the stop of the process tree. The confinement matches ADR-0043
D18/D19. macOS and Linux confine each process with an operating-system component and need no
persistent service, so they have no broker, pin or repair command to borrow; the differences are
platform-intended. Two Windows-specific weaknesses were repaired:

- **The readiness probe blocked the server.** `readWindowsGatewayServiceStatus` ran the helper
  through `spawnSync` with a 2 s timeout inside the readiness route whenever the 3 s cache had
  expired, so a slow service query held the event loop on every Workbench poll. The helper now
  runs asynchronously; a read answers from the last settled state and starts at most one
  background refresh; the first refresh starts with the probe at server startup, and until it
  settles the state is `state-unknown`, so readiness stays unavailable (fail closed). A rejected
  run is `state-unknown` as well. The state-change line on `coding-runtime.windows-gateway-service`
  is unchanged. On this host, readiness answered in 7–8 ms across several cache expiries, and each
  server start recorded one `ready` line.
- **The CLI refusal left a dead end.** Without a release helper or a verified npm runtime package,
  `keiko gateway-service install` and `repair` said only that no release-qualified helper exists.
  The refusal now names the npm runtime package and `--dev-lane` for a dev checkout.

Open until the Windows npm runtime package is published: the Workbench sentences
`codingWorkbench.setup.runtimeUnavailable`, `codingWorkbench.setup.runtimeEvaluation`,
`codingWorkbench.alert.runtimeUnqualified` and `codingWorkbench.gatewayService.unqualified`
still say that Windows npm installations have no coding runtime. They change with the
publication, when naming the package becomes true.

## Project commands inside the per-run AppContainer (#4493, 2026-11-25)

These experiments answer whether the per-run AppContainer plus Job Object of ADR-0043 D21 can host
project commands for a standard user, the question behind ADR-0043 D20.

The proof is `scripts/testing/probe-windows-project-commands.mjs`:

- It speaks the server's KRP1/KGG1/KGB1/KRC1 framing to the published
  `keiko-runtime-supervisor.exe --relay-supervised`, so it needs no service and no elevation. The
  framing lives in `scripts/testing/lib/windows-relay-frames.mjs`, shared with the relay
  confinement proof, which passed again as the standard user after the move. The KGB1 policy
  fields stay zero.
- It runs a plan's steps inside the tree and records each result. A step that never returns is
  named by its start line.
- It counts the processes that carry the run's marker before and after the tree ends. The
  supervisor's container relay carries it as well.
- `--unconfined` runs the same runner, plan, account and environment without the supervisor. That
  is the control column below.
- The plans and the setup scripts are in `scripts/testing/windows-project-commands/`. Their
  toolchain paths are this machine's and must be adjusted on another one.

Machine, account and tree:

- Machine: Windows 11 IoT Enterprise LTSC 2024, ARM64, build 26100.9974, hardware-virtualized on
  Apple silicon.
- Account: the standard user `kstd` on its signed-in desktop, started as "Run as different user".
- Supervisor: runtime package 1.1.7. It is x64, so it runs emulated.
- Tree: the `--relay-supervised` profile, `Keiko.Relay.<random>`, with no capability and no
  network. Its private state (`HOME`, `USERPROFILE`, `TEMP`, npm cache) is writable for the tree,
  and so are the workspace and its linked worktree when a plan grants them.
- Processes: the runner inside the tree is native ARM64 Node.js 26.13.1. The `node.exe` the steps
  call is the x64 build, emulated.

The named-pipe result holds for native ARM64 processes. Every result still needs the repeat on x64
hardware.

| Area            | Step inside the tree                                                                                                                                                                                                                                                 | Tree                                                                                                                                                                             | Control                               |
| --------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------- |
| Shell           | `cmd.exe /d /s /c ver`; `exit 7`                                                                                                                                                                                                                                     | exit 0; exit 7                                                                                                                                                                   | same                                  |
| Shell           | `cmd.exe /d /s /c "ver \| findstr Windows"`                                                                                                                                                                                                                          | output arrives, exit `0xC0000008` (invalid handle)                                                                                                                               | exit 0                                |
| Shell           | Windows PowerShell 5.1 `-NoProfile -NonInteractive`                                                                                                                                                                                                                  | does not start: "Requested registry access is not allowed"                                                                                                                       | runs                                  |
| Node.js         | `node.exe -v` under `Program Files`; the file carries an inherited `ALL APPLICATION PACKAGES` read-and-execute entry                                                                                                                                                 | runs                                                                                                                                                                             | runs                                  |
| Node.js         | `node.exe -v` that an administrator placed outside `Program Files`, no grant                                                                                                                                                                                         | `ENOENT`                                                                                                                                                                         | runs                                  |
| Node.js         | the same with a read grant                                                                                                                                                                                                                                           | the supervisor exits 1 before the runner starts; `icacls /grant` on that folder as the same user: "Access is denied."                                                            | —                                     |
| Node.js         | per-user Node.js and the folder package's Node.js, without / with a read grant                                                                                                                                                                                       | `ENOENT` / runs                                                                                                                                                                  | runs                                  |
| npm             | `npm.cmd -v`, `npx.cmd --version`, `npm test`                                                                                                                                                                                                                        | exit 1: Node.js `realpath` gets `EPERM` on `lstat C:\`                                                                                                                           | run                                   |
| npm             | the same with `NODE_OPTIONS=--preserve-symlinks --preserve-symlinks-main`                                                                                                                                                                                            | run; `npm test` writes its output into the workspace                                                                                                                             | run                                   |
| npm             | `npm install` of a registry package (with that option)                                                                                                                                                                                                               | `ENOTFOUND`                                                                                                                                                                      | installs                              |
| Java            | Temurin JDK 21.0.13.1 (x64) per user with a read grant: `java -version`                                                                                                                                                                                              | runs                                                                                                                                                                             | runs                                  |
| Java            | `javac --release 21`                                                                                                                                                                                                                                                 | `Fatal Error: Cannot close compiler resources`: the zip file system's `toRealPath` on `lib\ct.sym` gets `AccessDeniedException`                                                  | runs                                  |
| Maven           | Apache Maven 3.9.16 per user: `mvn -v`; offline `mvn verify` with JUnit 5 and Surefire 3.5.2, repository filled outside the tree and granted read only                                                                                                               | `NullPointerException` at start: `MavenCli.getCanonicalPath` retries `toRealPath` on each parent until `null`; `mvn.cmd` prints "Access is denied." while it walks up for `.mvn` | run, tests pass                       |
| Real paths      | the rights the Windows capabilities `isolatedWin32-volumeRootMinimal`, `-profilesRootMinimal` and `-userProfileMinimal` hold on `C:\`, `C:\Users` and the profile (list, list, traverse), given for the experiment to `ALL APPLICATION PACKAGES` without inheritance | `npm -v` runs without `--preserve-symlinks`; Node.js `realpath` gets `EPERM` on the workspace's parent inside the profile; `javac --release` and Maven still fail                | —                                     |
| Real paths      | the same plus list rights on the profile folders above the workspace and the toolchains                                                                                                                                                                              | Node.js `realpath`, `javac --release 21` and offline `mvn verify` run; the build succeeds with its one test passing                                                              | —                                     |
| PowerShell 7    | PowerShell 7.7.0 (x64) per user with a read grant                                                                                                                                                                                                                    | does not start: `SecurityException` in `RegistryKey.OpenSubKey` from `ModuleIntrinsics.SetModulePath`, which reads `PSModulePath` from the user's registry                       | runs, and its child output arrives    |
| Yarn            | Yarn 1.22.22 installed per user from its npm tarball (install script not run), with `--preserve-symlinks`                                                                                                                                                            | `yarn --version` runs                                                                                                                                                            | runs                                  |
| Scoop           | Scoop for the account: its `nodejs-lts` through the `current` junction, and its shim `7z.exe`                                                                                                                                                                        | run                                                                                                                                                                              | run                                   |
| Child processes | Node.js `spawnSync` with default stdio pipes, `execSync`, `fork` with IPC                                                                                                                                                                                            | never return; ended by the probe's timeout                                                                                                                                       | run                                   |
| Child processes | Node.js `spawnSync` with inherited handles                                                                                                                                                                                                                           | runs                                                                                                                                                                             | runs                                  |
| Child processes | a Node.js named pipe server and a client round trip under `\\.\pipe\`                                                                                                                                                                                                | `EADDRINUSE` (libuv's code for access denied)                                                                                                                                    | works                                 |
| Child processes | the same under `\\.\pipe\LOCAL\`, the AppContainer's own namespace                                                                                                                                                                                                   | works                                                                                                                                                                            | works                                 |
| Process tree    | a detached Node.js child that is alive before the tree ends                                                                                                                                                                                                          | gone after the end                                                                                                                                                               | still alive (the control ends it)     |
| Git             | `git status`, `git diff`, `git log` in a clone and its linked worktree (Git 2.56.1 under `Program Files`)                                                                                                                                                            | run                                                                                                                                                                              | run                                   |
| Git             | the same in a folder that is not a repository                                                                                                                                                                                                                        | `fatal: failed to stat '<parent>': Permission denied`                                                                                                                            | `not a git repository`                |
| Files           | write outside the granted workspace; list the profile or `Documents`                                                                                                                                                                                                 | `EPERM`                                                                                                                                                                          | allowed                               |
| Files           | a file below a path longer than `MAX_PATH` (read and write through Node.js)                                                                                                                                                                                          | works                                                                                                                                                                            | works                                 |
| Files           | the same through `cmd type`                                                                                                                                                                                                                                          | "The system cannot find the path specified."                                                                                                                                     | same                                  |
| Files           | a junction inside the workspace to a folder inside it                                                                                                                                                                                                                | readable                                                                                                                                                                         | readable                              |
| Files           | a junction inside the workspace to a folder outside it                                                                                                                                                                                                               | `EPERM`                                                                                                                                                                          | allowed                               |
| Files           | `npm test` in a workspace on a second NTFS volume (`D:`)                                                                                                                                                                                                             | runs                                                                                                                                                                             | runs                                  |
| Files           | a UNC path (`\\localhost\<share>`)                                                                                                                                                                                                                                   | Node.js `UNKNOWN`; `cmd`: "Network access is denied."                                                                                                                            | allowed                               |
| Sensitive names | read `.env` in a writable workspace                                                                                                                                                                                                                                  | readable                                                                                                                                                                         | readable                              |
| Sensitive names | read and write `.env.denied`, which carries an explicit deny for `ALL APPLICATION PACKAGES` (checked with `icacls` before and after the run)                                                                                                                         | both succeed                                                                                                                                                                     | both succeed (the deny names no user) |
| Sensitive names | a `.env*` file created, or renamed to that name, after the launch                                                                                                                                                                                                    | readable                                                                                                                                                                         | readable                              |

Findings:

1. **Node.js 26.13.1 cannot start a child process with stdio or IPC pipes in the tree.**
   - What was measured: every Node.js call that gives a child pipes hangs, and while hung it spins
     one core. That covers `exec`, `execSync`, `spawn` with the default stdio and `fork`. A named
     pipe in the global namespace cannot be created; one under `\\.\pipe\LOCAL\` can, with a full
     round trip.
   - Cause, from the source and the measurement, not instrumented: Node.js 26.13.1 ships libuv
     1.52.1. That version names a child's pipes `\\?\pipe\uv\…` in the global namespace. In
     `uv__pipe_server` it treats `ERROR_ACCESS_DENIED` as a name collision and retries in a loop
     that has no retry limit.
   - The fix exists upstream. libuv 1.53.0 (libuv/libuv#5181) adds the `LOCAL\` prefix inside an
     AppContainer. On 2026-11-25 neither Node.js 26.13.1 nor the 27 alpha carries it;
     nodejs/node#66282 is open.
   - Consequence: with these Node.js releases, a project command cannot run in the tree if it
     starts child processes with pipes or IPC. That covers `fork` and `child_process` pools.
     `worker_threads` do not use these pipes, and no test runner was run. npm runs its foreground
     script with inherited handles, so `npm test` with a plain script works. The probe's own runner
     hung the same way until it redirected output to files. The calls did not return within the
     probe's timeout.
2. **Node.js and Java need list rights on every folder above the paths they resolve.**
   - What fails: Node.js `realpath` (npm, npx), Java's `toRealPath` (Maven's start and its
     artifact resolution, `javac --release`). Both walk the path from the drive root and look up
     each element in its parent. The tree may not list `C:\`, `C:\Users` or the profile.
   - What Windows already provides: the capability SIDs `isolatedWin32-volumeRootMinimal` and
     `isolatedWin32-profilesRootMinimal` hold list rights on `C:\` and `C:\Users`;
     `isolatedWin32-userProfileMinimal` holds traverse only on the profile. The names were derived
     with `DeriveCapabilitySidsFromName` and match the access entries on this machine.
   - What was measured: those rights were given to every AppContainer as an experiment
     (`ancestor-rights.ps1`, plan `ancestors.json`) and removed again with `-Mode restore`. With
     them, npm starts without `--preserve-symlinks`. With list rights on the profile folders above
     the workspace and the toolchains as well, Maven builds and tests a project offline.
   - Measured 2026-11-25 (#4496, same VM, standard user): `CreateProcessW` refuses an
     AppContainer token that carries either capability with `ERROR_INVALID_PARAMETER` (87), also
     with the all-application-packages opt-out; a capability Keiko names is accepted. So no
     standard user can give a tree list rights on `C:\` or `C:\Users`.
   - Measured 2026-11-25 (#4496, second run): with every grant root reached through a `subst`
     drive letter (workspace, per-user JDK, Maven, repository and Node.js), Node.js `require` and
     `realpathSync` without `--preserve-symlinks`, `npm -v`, `java -version`, `javac --release 21`
     and an offline `mvn verify` (one test passing) all run in the tree, with and without the
     profile list entries. The same `javac` call with real paths still fails. A real-path walk from
     a substituted drive root starts at a granted folder and never reaches `C:\`.
   - Consequence (#4496): the step backend gives each granted directory a `subst` drive letter
     before the supervisor starts and names the image, the working directory, the arguments and
     the environment through those letters; the grants keep the real paths. It sets neither
     `--preserve-symlinks` nor profile list entries.
   - Expected, not measured (superseded by the measurement above): a tree whose token carries the two capabilities, and which holds
     non-inherited list entries for its own SID on the profile folders above its grants, needs no
     administrator. The user owns those profile folders. The experiment gave the same rights to
     `ALL APPLICATION PACKAGES` as an administrator instead. The capability entries exist on this
     build. The smallest set of profile folders was not narrowed down.
   - Such list entries reveal the names, sizes and timestamps of the entries in those folders.
     Their contents stay behind their own access lists; this was not measured again under the
     experiment.
   - The experiment ran once on the disposable lab machine. It was reverted and checked by SID:
     no entry remained. It is lab tooling, never product behaviour, and it refuses to run without
     `-DisposableLabVm`.
   - Without these rights, `--preserve-symlinks --preserve-symlinks-main` lets npm start. No
     equivalent switch was found for Maven or `javac --release`.
3. **Toolchains outside `Program Files` need a grant that a standard user may not be able to
   give.** A per-user installation is grantable by its owner. A folder an administrator created
   elsewhere is not, because the grant edits its access list.
4. **Neither Windows PowerShell 5.1 nor PowerShell 7 starts in the tree.** Both fail on registry
   access at start. 5.1 reports "Requested registry access is not allowed". 7 fails in
   `ModuleIntrinsics.SetModulePath`, which reads `PSModulePath` from the registry: the user's
   `HKCU\Environment` and the machine key. The log does not say which `OpenSubKey` failed.
   - Not measured, a likely cause (#4496): every confined tree, the step mode included, runs
     while the supervisor's environment guard (`gateway_environment.h`) has removed the read
     entries of `HKCU\Environment` for `ALL APPLICATION PACKAGES`, so that key is unreadable from
     the tree by design. Lifting the guard would expose values stored with `setx`; PowerShell stays
     a closed refusal until a measurement shows a narrower way.
5. **An access entry cannot keep sensitive names away from a writable workspace.**
   - An explicit deny for `ALL APPLICATION PACKAGES` did not stop the tree, which also holds its
     own allow entry. The cause is not established.
   - The tree's own SID comes from a random per-run profile name, so no deny can be written before
     the launch.
   - A file created or renamed later carries no entry at all.
   - A private copy without these names, or another mechanism, is needed.
6. **Git, Windows command scripts, exit codes, long paths through Node.js, a second volume and the
   process-tree end behave.**
   - A `cmd` pipeline delivers its output but ends with `0xC0000008`.
   - Git outside a repository fails on the unreadable parent rather than reporting "not a git
     repository".
   - UNC paths are unusable without a network capability.

Not run yet:

- nvm-windows. Its documentation says it switches versions through a symbolic link, which a
  standard user cannot create without Developer Mode; that was not measured here.
- A Remote Desktop session.
- A start without an interactive desktop. An earlier run recorded that a scheduled task with a
  stored password gets no desktop, and no AppContainer process initialises there.
- The dependency bootstrap of ADR-0043 D17 and the secure workspace read helper.
- The repeat on x64 hardware, deferred by the repository owner on 2026-11-25.
- The two Windows capabilities and the profile list entries through the supervisor itself.

### What Keiko answers for each result (#4493, 2026-11-27)

Each "does not work" above ends in one of these answers. None of them is a silent failure. Where Keiko
refuses before the step starts, it names a closed reason. Where the tool itself fails inside the tree,
the step fails, and its verification counts as failed, never as passed.

| Result above                                                | What Keiko does in Milestone 1 (shipped since 1.5.9)                                                                                                                                                                                                                                      | Closed value or record                                                                                                                |
| ----------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| Node.js child with pipes or IPC hangs (libuv 1.52.1)        | The step runs the confined step Node.js (official 26.13.1 plus libuv#5181), pinned by digest; a runtime without it (`absent`) or with a build that does not match the pin (`mismatch`) still runs the step, and a project that starts such a child can then hang until the step times out | `editor.verification.windows-step-supervisor` `stepNode=patched\|absent\|mismatch`; `editor.verification.windows-step-node`           |
| Node.js and Java real-path walk to `C:\`                    | Every grant root is named through its own `subst` drive letter; the grants keep the real paths                                                                                                                                                                                            | `editor.verification.windows-step-drives`; no free letter: isolation unavailable, "no drive letter could name the step's directories" |
| Toolchain an administrator placed outside `Program Files`   | The supervisor cannot write its grant and refuses the step before launch                                                                                                                                                                                                                  | `editor.verification.windows-step-refused` `phase=before-launch` with the supervisor's `refusalCode`                                  |
| Windows PowerShell 5.1 and PowerShell 7                     | Not offered as a step; a project command that starts PowerShell fails inside the tree with the tool's own registry error and the verification fails                                                                                                                                       | Recorded limitation (ADR-0043 D21 "Closed refusals")                                                                                  |
| `npm install` from the registry (no network in the tree)    | The dependency installation runs outside the tree through the host-shell entry of #4522, under the mode's approval rules                                                                                                                                                                  | ADR-0043 D17                                                                                                                          |
| `cmd` pipeline ends `0xC0000008`                            | The exit code is reported as the step's exit; the step fails                                                                                                                                                                                                                              | `rootExitCode` on `runtime.confinement.tree-reaped`                                                                                   |
| Git outside a repository: "Permission denied" on the parent | No change; a verification step runs only inside the workspace                                                                                                                                                                                                                             | —                                                                                                                                     |
| UNC path                                                    | Not supported: it takes no drive letter and the tree has no network capability, so the step fails inside the tree (`UNKNOWN`, "Network access is denied")                                                                                                                                 | Open: a closed refusal before launch is the #4497 criterion for unsupported forms                                                     |
| Credential-named files readable through an access entry     | The step runs on a private copy of the workspace without credential-named entries and without links                                                                                                                                                                                       | ADR-0043 D21; canary proof in #4496                                                                                                   |
| Start without an interactive desktop                        | Refused with its own reason and a Workbench sentence                                                                                                                                                                                                                                      | `runtime-supervisor-no-desktop` (#4495)                                                                                               |
| Supervisor missing or not matching its pin                  | Refused; nothing runs unconfined                                                                                                                                                                                                                                                          | isolation unavailable, "the Windows step supervisor could not be verified against its pin"                                            |

Still not run in Milestone 1, and therefore not supported claims: nvm-windows, a Remote Desktop
session and the x64 repeat. They are tracked in #4561.

### Rules that differ from macOS and Linux (#4493, #4496, 2026-11-27)

The counterpart of a Windows verification step is the container step that macOS runs when it has a
container runtime, and Linux where bubblewrap is not available. On macOS a governed verification
step runs in Docker or Podman, and without one under Seatbelt with the step's sandbox member
(ADR-0043 D22, #4878); Linux runs it in bubblewrap first and falls back to the container step
(`selectExecutionRootBackend`, `packages/keiko-sandbox/src/select.ts`; ADR-0043). The container step uses `--network=none`, a read-only
image root with a `/tmp` tmpfs, the execution root bind-mounted read-write, and the container's own
process namespace and lifetime (`containerArgs`, `packages/keiko-sandbox/src/backends.ts`). Before #4878 a
Mac without a container runtime verified only through the project check in the model's own confined
shell (`shellCarriesCheck`, #4523).

The table has one row per rule of a step. "Equal" and "stricter" need no decision. A row whose rule
differs needed the Product Owner's recorded approval before Milestone 1 closes. Two of them, the
shell and a toolchain an administrator placed outside `Program Files`, were decided with Gate G1 on
2026-11-25. On 2026-11-27 the Product Owner approved the other five (toolchain, grantable toolchain
folders, step Node.js, Maven `test` and path naming), marked "differs: approved 2026-11-27"; #4496
quotes that approval. The same decision accepts the ARM64 guest
results for Milestone 1 and keeps the x64 repeat and the live container path mandatory in #4561.

| Rule                                                      | Container step (macOS, Linux)                                  | Windows AppContainer step (1.5.10)                                                                                                                                                                           | Status                                                               |
| --------------------------------------------------------- | -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------- |
| Network                                                   | `--network=none`; the container's own loopback only            | no network capability: no loopback, no local network, no internet                                                                                                                                            | equal for verification steps                                         |
| Writable area                                             | the execution root and `/tmp`; writes land in the workspace    | a private copy of the workspace and the step's private state; writes stay in the copy, which is discarded at run end, so the real workspace is never changed (see the next row for what the copy leaves out) | stricter: build outputs stay in the discarded copy                   |
| Credential-named files                                    | readable: `containerArgs` bind-mounts the whole execution root | the private copy omits them and every link; no size bound, `.git` copied, no crash sweep of leftover copies                                                                                                  | stricter, with the copy's limits listed here                         |
| Process tree end                                          | the container's process namespace ends with the step           | Job Object: a detached child and a watcher end with the step                                                                                                                                                 | equal                                                                |
| Toolchain                                                 | the image's toolchain                                          | the person's own toolchain on the host: `Program Files` through its package entries, other folders by an explicit read grant                                                                                 | differs: approved 2026-11-27                                         |
| Grantable toolchain folders                               | none, the image brings its toolchain                           | at least one level below a drive (`C:\apache-maven-3.9.9`)                                                                                                                                                   | differs: approved 2026-11-27                                         |
| Step Node.js                                              | the image's Node.js                                            | the shipped step Node.js: official 26.13.1 plus libuv#5181, unsigned, pinned by digest                                                                                                                       | differs: approved 2026-11-27                                         |
| Maven `test`                                              | skipped as a script ("no script")                              | `mvn -B -o test` in the tree, reading the person's local repository read-only behind the run's own                                                                                                           | differs: approved 2026-11-27                                         |
| Path naming                                               | container paths                                                | each grant root through its own `subst` drive letter; this replaces the Gate G1 capabilities, which Windows refuses (error 87)                                                                               | differs: approved 2026-11-27                                         |
| Shell                                                     | the image's `sh`                                               | `cmd.exe`; Windows PowerShell 5.1 and PowerShell 7 do not start                                                                                                                                              | differs: recorded limitation in Gate G1                              |
| Toolchain an administrator placed outside `Program Files` | not applicable                                                 | refused before launch                                                                                                                                                                                        | differs: closed refusal in Gate G1                                   |
| Standard user, no service                                 | the container runtime needs its own installation               | no installation and no elevation; the step needs the person's interactive desktop session                                                                                                                    | Windows needs less                                                   |
| Container runtime present                                 | the container step                                             | the container step first, the AppContainer step only without one (`select.ts`, ADR-0043 D21)                                                                                                                 | equal; the live container path on Windows needs x64 hardware (#4561) |

### Children 6 to 9 against these results (#4493, 2026-11-27)

Two children depend on a result above and need an update. Two do not.

- **#4497 (update needed):** its criterion for unsupported forms lists "another volume". The
  measurement above shows that a second local NTFS volume works in the tree, so that criterion should
  refuse only UNC, device and over-long paths, and name a second local volume as supported.
- **#4500 (update needed):** the native tool profile gives the model a shell. On Windows that shell is
  `cmd.exe`, because PowerShell does not start in the tree, and a Node.js child with pipes needs the
  step Node.js. Its scope should name both.
- **#4498 (no update needed):** its environment criterion relies on the supervisor's environment guard,
  which is also the likely cause of the PowerShell result. The criterion holds as written.
- **#4499 (no update needed):** no dependency on an unproven result; the Windows step has no network.

## Update impact

Release-impacting supervisor reliability fix: retain inherited-handle storage through Windows
process creation. Category `fixes`, priority `normal`, remediation `no-action-required`; no state
formats or protocol versions change. The retention-root repair additionally affects validation
before accessing the existing retained-session store, without migration. Proposed notes: "Fix a
Windows runtime supervisor startup failure caused by expired process-attribute storage" and
"Refuse redirected retained-session directories before restoring or removing session state."
Target release version and release-owner
approval are pending; catalog insertion is deferred to the release-cut PR under the
[release-impact runbook](../release/release-impact-runbook.md). The SCM qualification above
adds an opt-in native supervisor entry point and a service dependency on Windows BFE.
