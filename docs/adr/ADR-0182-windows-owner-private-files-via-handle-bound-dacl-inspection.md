# ADR-0182: Windows owner-private files via handle-bound DACL inspection

## Status

Proposed (2026-11-01, Issue #4068, Parent Epic #3897). The decisions below were made by the #4068 assignee
under the scope transfer of 2026-10-24 and are pending repository-owner approval.

## Context

Keiko reads operator-controlled inputs through one owner-private reader
(`packages/keiko-server/src/ownerPrivateStateFile.ts`): the MCP server registry (Central Settings
and the Coding Workbench), the native plugin registry and plugin package trees, remote skills,
global OpenCode configuration documents and instruction sources outside the workspace. A file is
trusted only when it is owned by the user Keiko runs as and nobody else may modify it.

On POSIX that is decided from the open descriptor's uid and mode. Windows has neither: Node
reports a synthesized mode (`0o666` for every writable file, `0o444` with the read-only attribute)
and no uid, and `O_NOFOLLOW` does not exist. The reader therefore refused every file on Windows,
except that a file with the read-only attribute passed whatever its ACL said. Inherited ACLs make
this a real boundary, not a formality: on a qualified Windows 11 host, `%TEMP%` and
`%LOCALAPPDATA%` granted Modify to eleven other local accounts, and a non-system drive grants
Authenticated Users Modify by default.

## Decision

### D1 — Windows answers "owner-private" from the file's security descriptor

On Windows the reader asks one fixed PowerShell program (inbox Windows PowerShell 5.1, resolved
through the identity-validated system-directory owner, trusted environment, paths as Base64 lines
on standard input) to open each file with `FILE_FLAG_OPEN_REPARSE_POINT` and report, from that one
handle, the attributes, volume serial number, file index, link count and the self-relative
security descriptor, plus the process token's user and default owner SIDs. The program decides
nothing and emits no exception text.

The decision is one pure TypeScript function, `evaluateWindowsSecurityDescriptor`
(`packages/keiko-security/src/windows-security-descriptor.ts`), tested on every platform:

- the owner is the token user, or SYSTEM/Administrators only when that is the process token's own
  default owner (an elevated process);
- the DACL must be present and non-NULL;
- an applicable allow ACE (inherit-only ACEs are skipped) may grant any write, delete, ownership
  or ACL right only to the token user, SYSTEM or Administrators — Authenticated Users, Users,
  Everyone and every other principal are untrusted writers;
- deny ACEs only restrict and are ignored; any ACE type outside allow/deny (plain, callback,
  object) is refused, as is any malformed descriptor.

This mirrors the portable update coordinator's directory policy
(`native/portable-launcher/keiko-portable-update-coordinator-windows.h`), except that unknown ACE
types are refused rather than skipped and Authenticated Users is never trusted.

### D2 — The facts are bound to the descriptor Keiko reads

The reader keeps its existing flow (lstat, open, fstat on the descriptor). On Windows it requires
the descriptor's `dev`/`ino` (`fstat(fd, { bigint: true })`) to equal the inspected volume serial
and file index, and refuses a reported reparse point or directory. A file replaced after the
inspection is therefore refused (`replaced`), not read. Because the verified object grants write,
delete and `WRITE_DAC` only to trusted principals, the order of inspection and open does not
matter, which permits batching: a plugin package tree is listed first and inspected by one process.

Amended 2026-12-24 (#4931). The inspection holds the server while PowerShell runs, and a tool call read
the same registry again and again. The reader therefore keeps a positive answer of D1 for the process,
for at most one minute and only while the file's volume serial, index, change time, write time, size and
link count are those taken before the inspection. NTFS moves the change time on a new security descriptor.
A refusal and a missing answer are never kept. Each answered inspection of this reader is one
`security.windows-owner-private.inspected` line with the number of files and its duration; a read
answered from the kept verdict writes none.

An answer of D8 is kept the same way. Within the minute a folder above the file can become writable for
others without being noticed, but that alone changes no byte Keiko reads: putting another file at the
path gives it another index, which is inspected at once, folders included. On such a host a refusal below
an opened folder therefore comes at most one minute later than before.

Accepted residue: within that minute, someone to whom the owner or an administrator newly grants write
access could rewrite the file at the same size and set both times back, or a network share could report
the change late. The first inspection of a file version still holds the server.

### D3 — Fail closed

An inspection that cannot run (PowerShell missing or blocked by application control, timed out,
malformed output) proves nothing: every file of that read is refused with the
existing closed reason. Refusals map onto the existing `not-owner-private` / `not-regular-file`
reasons, so contracts and consumer evidence are unchanged; the detailed phase is a body-free
`security.windows-owner-private.refused` event (`windows-owner-private` failure class). One exception
(2026-12-23): the files that remember a person's models are read without an
answer of the check; ADR-0171 names the complete list.

### D4 — Keiko protects the private files it writes

`savePrivateJson` gives the temporary file a protected DACL (token user, SYSTEM and Administrators,
full control, inheritance removed) with the identity-validated `icacls.exe` before the atomic
rename; a same-volume rename keeps the descriptor. `icacls` receives SIDs only (the user SID comes
from `whoami.exe /user`, whose SID column is not localized) and is judged by exit status. A file
that cannot be protected is not written. POSIX keeps `0o600`.

`protectWindowsOwnerPrivateFile` also makes the token user the owner (`icacls /setowner`). An
elevated process creates files owned by Administrators, which the integrity policy refuses for the
same person's next start without elevation. Vault custody never runs this on an object another
account owns: `foreign-owner` is refused without a repair.

The retained session store (`opencodeSessionRetention.ts`) follows the same rule (#4068, W9). It
protects the staging directory, the database copy, the manifest and a checked-out copy, and reads
each file back through the verdict above. A path that cannot be protected or verified refuses the
retain or checkout: the failure propagates through the existing `coding-runtime.session-continuity`
failure path, the previous entry stays and no staging or copy remains.

A run's own state directory is made owner-private with inheritable entries when the run is prepared,
before anything is written below it (`opencodeRuntimeComposition.ts`, amended 2026-11-06, #4068;
proposed 2026-11-07 by the #4068 assignee under the scope transfer of 2026-10-24, pending repository-owner approval).
Every file the runtime or Keiko later writes there inherits that protection, a fresh run's database
included; before, those files inherited whatever the state directory's parents granted. A resumed
run's checked-out copy, protected owner-only by the store, is then handed back to that directory's
inherited DACL (`icacls /reset`), so it is exactly as private as the run root. Its protected DACL
had kept a confined Windows run's per-tree SID out: ADR-0043 D18 grants that SID modify on the
state directory, inheritably, at launch, and a protected child does not inherit it. Every resumed
run on Windows then ended before its first turn (`runtime-reap-unproven` after an unexpected
exit). A hand-over that fails refuses the prepare.

Verified Windows helper copies are staged in a fresh namespaced directory directly under the OS
account's profile, without relying on the ACLs of `AppData\Local` or ambient temporary storage.
Keiko attests the local allocation root and its ancestors, gives a fresh empty directory a
protected inheritable DACL, and attests the opened single-link executable before returning its
path for launch. An existing ancestor may allow traversal and creation of a sibling directory.
Foreign delete-child, delete, ownership, DACL, and other mutation rights refuse the copy. The
Windows servicing SID is trusted only for those existing ancestors. The profile may allow foreign
read and traversal, but its effective and inheritable ACLs must deny foreign mutation. An
inherit-only `CREATOR OWNER` entry resolves to the account that creates the lease. Keiko never
rewrites the profile ACL. The staging directory and copy retain the strict owner-private policy.
An ACL failure leaves no executable to
launch, and Windows does not fall back to the process's temporary directory. The managed Coding
relay adds its existing per-tree read and execute grant only to the exact fresh directory holding
its startup image. The installed supervisor directory does not receive a grant for this image.

Live MCP connections and Coding starts prepare these copies asynchronously under the attempt's
existing deadline. Editor verification runs the same asynchronous custody checks under its
command's cancellation signal and revalidates the workspace and its grants before launch. The
server can process unrelated requests and cancellation while the Windows checks run. Keiko
rechecks cancellation before starting the process. A Coding start also rechecks its admission
and original deadline before spawn, then uses the remaining time for the startup handshake.
An unused copy is removed through its acquired directory identity.

### D5 — The secret vault's key file and directory are attested, under a confidentiality policy

Amended 2026-11-13 (#4358, epic #4351). On POSIX the secret vault's directory is `0o700` and its key
file `0o600`. On Windows those modes change nothing, and until this amendment the custody of the key
file was only reported as inherited from the platform, so "not readable by another Windows user"
could not be claimed.

When the vault resolves its key from the key file on Windows, it now opens the key file once, has
D1's inspection report the directory and that file, and reads the key from the same descriptor
(`windows-vault-custody.ts`, called from `secret-vault.ts`). Two things differ from D1:

- **Policy.** D1 is an integrity policy: nobody else may change the object, reading it is not
  refused. Secret material needs confidentiality: `evaluateWindowsSecurityDescriptor(…, "none")`
  refuses any allow ACE for a principal other than the token user, SYSTEM and Administrators,
  whatever it grants (`foreign-access`), and reads inherit-only ACEs too, because they decide who
  reaches what is later created below the directory. SYSTEM and Administrators are accepted
  as owner for any process, not only an elevated one: the DACL rule already trusts both with full
  control, and a key file created by one elevated run must not lock the same person out afterwards.
- **Directory.** The inspection opens its handles with `FILE_FLAG_BACKUP_SEMANTICS`, which Windows
  requires to open a directory. The flag grants nothing by itself: it bypasses access checks only
  for a token whose backup privilege is enabled, and no Keiko process enables it. The directory is
  bound to the identity at its path after the inspection; a reparse point is refused.

**Order.** A new key file inherits its permissions from its directory. The directory is therefore
made private and verified before the key is created, so a new key is never readable by another
principal, not even for a moment. An existing key file is judged together with its directory.

An inherit-only ACE for a principal outside the trusted three counts as foreign under this policy,
and that includes the well-known CREATOR OWNER entry (`S-1-3-0`) that many default directory ACLs
carry: such a directory is repaired (`protected`) on first use. That is intended, since the entry
decides who reaches files later created below the directory.

Outcomes, each one body-free `security.vault.custody` line. The process keeps the worst outcome of
the vaults it has opened; `/api/health` carries it as the closed `credentialCustody` value and
`keiko status` prints one sentence for it:

| Outcome      | Meaning                                                                                                                                                                             |
| ------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `attested`   | Both objects are private as found.                                                                                                                                                  |
| `protected`  | The directory was not private. Keiko gave it D4's protected owner-only DACL, inheritable. The key file itself was private, so the key was not readable.                              |
| `exposed`    | A key file was reachable by another principal. Keiko protected it, but the key may have been read: the person is told to replace stored secrets such as a Jira token.                |
| `refused`    | An object is not private and could not be made private, was replaced, or is not a regular file or directory. The key is not read; the vault fails closed.                            |
| `unattested` | The inspection itself could not run (PowerShell blocked or unavailable). Nothing is known and nothing is claimed; the vault keeps working as it did before (`warn`). Under script rules also: an object could not be judged, or what was seen is private, as found or after a repair, but a folder above it could not be shown to keep its entries (reason `untrusted-folder`, D8). |

`unattested` deliberately does not fail closed, unlike D3. D3 refuses optional operator inputs;
refusing here would take every stored credential away from a host that worked before this
amendment, only because it blocks PowerShell. Such a host keeps the earlier
platform-inherited custody, visibly: `unattested` is a state of its own in the summary and is never
read as `attested`, and a later attested vault does not hide it. A repair that cannot be verified
afterwards is refused: the object was seen reachable by another principal.

Amended 2026-12-22: below a folder that another account may change, the inspection of D8 cannot
prove which object it judged. Such an answer never attests. What it saw open is still repaired,
and reported as `exposed` or refused as above; a folder it repaired, and two private objects, are
`unattested`.

A Windows credential-store tier (DPAPI or the Credential Manager) is not part of this decision.

### D6 — A fixed program is bounded twice: host start, and its own work

Amended 2026-11-13 (#4358). Every fixed program ran under one limit that covered both the inbox
PowerShell host coming up and the program's work (10 s for the local-volume check, 20 s for this
inspection, 3 s for the launcher's process-identity read, 5 s for the browser opener). The host
start is the larger and the less predictable part: 0.2 to 2 s on the qualified native host, 6.5 to
20 s measured under x64 emulation on Windows on ARM. A limit sized for the work therefore refused a
correct local disk (`Keiko.exe` did not start), left `keiko stop` unable to confirm the process it
was about to end, and reported a failed browser hand-off, whenever the host was slow.

`windows-powershell-program.ts` is the one owner of both bounds:

- The work keeps the caller's limit, unchanged, counted from the program's first statement and
  enforced inside the program by a watchdog that ends the process. A stalled volume or file query
  is cut off exactly as early as before.
- The host start has its own allowance of 60 s, three times the slowest start measured. It only
  bounds a host that never reaches the program.
- A run without the program's start marker never executed the program. That is an error of its own,
  and `windowsProgramDidNotRun` tells it from a program that ran and refused, also through the errors
  of the checks built on it.

Amended 2026-12-22. On a native x64 host each program that had to look up a command spent 17 to 28 s
on it: the host searched every module folder, and in the programs' small environment it cannot
keep what it found. Every program therefore turns that search off and loads the Windows modules it
needs from the PowerShell folder itself, by their path. No module from a folder that a person or a
project can write to is loaded. WMI is asked through `Get-WmiObject` of the Management module: the CIM
module needs a command of another module while it loads, and fails without the search. In Constrained Language Mode the watchdog does not exist, and the sum
of both bounds ends the program from outside (D8).

The verdict stays fail closed in every case. The two failures are told apart: the local-volume
refusal carries the phase `host-start` and no longer says the volume is not local. A program that was
slow, timed out or never ran is one `security.windows-program.run` line with its duration, the language
mode and, if it never ran, the reason: Windows' own error code, `host-ended`, with the exit code where there was one,
`constrained-language` or, where nothing was started, what an earlier host left open: `refused-earlier`
or `not-answered-yet` (D7). A watched host that answers after all writes `answered-late`.
The process query also records there that it ran and got no answer (`query-unanswered`). A quick program
that answered writes none; the check that asked judges its answer and records a refusal.

### D7 — The local-volume refusal carries a verdict; a pass is remembered for passive reads only

Amended 2026-11-14 (#4358). The local-volume check refuses in four phases, and its callers used to
turn every refusal into one answer: the update detection said "portable registration invalid" and
the portable coding runtime was silently not found. A folder that is not on a local disk and a
check that could not be made are different facts for a person: the first is final for that folder,
the second usually passes a moment later, and stays only while its cause does, for example
application control that refuses Windows PowerShell altogether.

- Every refusal carries a closed verdict. `not-local`: the query ran to its answer and denied the
  folder, or the input can never be accepted. `unverifiable`: nothing was learned, because Windows
  PowerShell could not be resolved, did not start in time or never ran the query, or because the query
  was ended, did not finish in time or gave no clear answer (under D8 also: Windows could not name every
  volume, or Node could not read the same folder). Both deny. The refusal line
  `security.windows-local-volume.refused` carries the verdict beside the phase. Refusals are
  `WindowsLocalVolumeError`, except in the resolve phase: the resolver's own error classes keep
  their identity, because the launcher matches them, and read as `unverifiable`.
- The Workbench may go on without its optional Windows helper when one of the questions about the
  helper's private copy was never asked: no PowerShell host started for it identified itself with Keiko's
  marker. Application control may refuse the host, end it silently or run a message program in its place,
  and an exit code or foreign output says nothing. The copy is then not used, so the open question is
  never a proof. A question whose program broke off after a marker, also after its first host had answered
  (D8), is a failed check, and a machine that had no memory or handles left stops the work.
- What one start teaches about the next is kept per PowerShell file for the life of the Keiko process and
  shared by the bounded programs of this ADR and the process table of the plain Windows run (ADR-0043
  D21). The browser opener and the file dialog run only when a person asks for them and are not part of it.
  - A host that has answered once is asked every time, whatever a single run does.
  - A host that ended without a marker, or wrote something else, is not started again: each start would
    show another message window. Every later question fails at once, unanswered. The first
    read of an opened Workbench allows one more start, and so does another file at the same path.
  - Slowness is no refusal. A check whose host was silent until the limit has no result and is ended.
    Keiko then starts one program that only identifies itself and leaves it running, with nothing but its
    bounded output attached. Until it says something, questions fail at once and no further one is
    started. Its late answer counts from the next question on; its end without one is the case above.
  - A host that Windows did not create, a broken pipe and a want of memory or handles decide that one
    question and are not kept.
- The update detection answers with its own closed reason for each verdict
  (`portable-volume-not-local`, `portable-volume-unverified`); `portable-registration-invalid`
  keeps its real meaning. An unverifiable answer is never final: the next read asks again under the
  rule above.
- The portable coding runtime discovery reports the same two facts through the Workbench's
  existing unavailable reason (`install-volume-not-local`, `install-volume-unverified`) instead of
  finding nothing, and such an install no longer falls through to the checkout and npm lanes.
- The update window and the Workbench say which of the two it is and what the person can do, in
  English and German.
- What is remembered: a PASS, per install root in its exact spelling, for the life of the process,
  and only through `assertWindowsLocalVolumeForPassiveRead`, which one passive reader uses: the
  update pre-report (the preflight service and its route), which answers whether an update is
  available and how it could be installed. Each check is one synchronous Windows PowerShell run,
  and that report is read repeatedly.
- What is never remembered: a refusal of either verdict about a folder; and nothing is remembered for a caller
  that ACTS on the verdict. The launcher's root policy at setup and launch, the update session's
  detector (on start, status and candidate rejection), the start-time detection of the UI command
  and the discovery that starts the portable coding runtime call `assertWindowsLocalVolume`, which
  neither reads nor writes that memory and asks Windows every time. The root policy, the session
  detector and the runtime discovery are each pinned by a test that a remembered pass is not
  consulted there.

### D8 — Under script rules the same questions are answered without .NET methods

Added 2026-12-22. Application control with script rules (AppLocker, WDAC) puts every PowerShell of a
person in Constrained Language Mode. It refuses `[Console]`, `[Convert]`, reflection and P/Invoke, so
the programs of D1 and D6 failed there before they read their input: the portable version refused its
own folder, owner-private files were refused, and `keiko stop` could not confirm its process. Cmdlets,
operators and Windows' own programs stay allowed.

**One question first.** Every bounded program asks the host for its language mode before anything else. A
host that allows the language runs the program of D1 and D6 unchanged. Any other host prints one fixed
marker and ends, and Keiko runs the constrained program for the same question instead, where there is
one: for ownership, for the local volume and for the process identity. It remembers that until the process ends, so
only the first question costs two programs. The browser opener is
one program for both modes (ADR-0141).

A constrained program uses only cmdlets and language elements, and names every cmdlet outside
PowerShell's always loaded core with its module. Paths go in and the process command line comes out as
character codes, so no code page can change them; everything else is short ASCII lines that the width
of the host cannot wrap. It needs its end marker to count: the watchdog of D6 is made of refused
calls, so the outer limit (host start plus work) ends it instead.

**Ownership, proven from the drive's root down.** Without a handle, permissions are read by path, and
D2's binding needs a proof that the path still names the object they belong to:

- Reading permissions by path does not follow a link at the end of that path: Windows answers for the
  link itself (measured for junctions by drive letter and by volume name and for file links, in both
  language modes). So an answer is always about the object that the path names at that moment.
- The drive's root is always itself. A real folder that passes the existing `directory-ancestor` policy
  belongs to the user, SYSTEM, Administrators or the Windows servicing account, and nobody else may do
  more in it than read and create subfolders: not replace, rename or remove an entry, and not turn the
  folder into a link. From then on it stays what it is, and so does the way to its entries.
- The program therefore reads every folder of the path from the root down and the object last, for each
  one the permissions first and then the attributes. An object counts only when every folder above it
  passed. If it passes itself, nobody else can exchange it afterwards, so the identity that Node reads
  after the program is that of the judged object. That others may create subfolders beside it, as in the
  root of a stock Windows drive, does not matter: an object of theirs shows their ownership.
- The judged path is the resolved one. Links, substituted and mapped drives and short names above the
  object are followed first; the object itself is not followed, and a link there is refused.
- Node reads the identity (`dev`, `ino`) and the link count by path, before and after the program. A
  different identity is refused as `replaced`, which covers the user's own programs saving the file
  meanwhile, and the larger link count is the one that is judged. D2's comparison with the opened
  descriptor follows unchanged.
- The descriptor arrives as SDDL text. `windows-sddl.ts` turns it into the binary form, so the policy
  stays the one function of D1. Text outside its grammar is refused like a damaged descriptor, never
  guessed; an abbreviated account name that it does not know is nobody's trusted account; an entry other
  than a plain allow or deny is refused.
- Windows' `whoami`, started by Keiko itself, names the user. The process token's default owner cannot
  be read, so under D1's policy only the user counts as owner, and an elevated process refuses files
  that belong to Administrators. D5 accepts SYSTEM and Administrators as owner here as well.
- Windows abbreviates the built-in Administrator and Guest accounts without saying of which computer or
  domain. Where the user is such an account nothing is judged: owner-private files are refused and the
  vault stays `unattested`.

The constrained answer may refuse more than D1 and never accepts more. It refuses files on a mapped
network drive, below a folder that others may change, and below a folder that Windows still marks as a
link on the resolved path, for example a mounted volume or a folder of a cloud drive. Permissions decide
what may be opened from now on, in both programs: a handle that another account opened before the object
became private keeps its access, deleting and renaming included.

An inspection with refused files writes at most one `security.windows-owner-private.refused` line per cause,
with the level `warn`. The phase `folder` stands for every folder above a file: others may do more there than
the policy allows, it belongs to another account, it is still marked as a link, or its permissions cannot be
read. The phase `inspect` is about a file itself: `replaced`, `path-unsupported`, `permissions-unreadable`,
`account-ambiguous`, or Node's own error code, also when Node could not resolve a folder above it. Without a
usable answer from `whoami` the whole inspection fails with one `error` line: `account-unknown`, with
the code in `causeKind` where it did not start or did not finish in time, or
`WINDOWS_SYSTEM_BINARY_MISSING` where Windows has no `whoami.exe`.

**Local volume.** Windows names the kind of the drive letter first, so no folder on a network drive is
opened. Then it names the attributes of the nearest existing folder, and a folder that is itself a link
is refused before Node opens it. That folder's path must equal its resolved path; a short name on the
same drive is the one accepted difference, and only without a link on the way. The volume that holds
the folder, matched by serial number, must be removable, fixed or a RAM disk, and so must every volume
that shares the number. A volume Windows does not list is `not-local` when Windows could name all of
them, and `unverifiable` otherwise (D7).

**Process identity.** The command line comes from the same WMI class as before.

**A function never has an alias's name.** PowerShell runs a built-in alias before a function of the same
name. Keiko refuses to encode a fixed program that defines such a function.

Two programs instead of one are deliberate for ownership. The path condition refuses files that D1
accepts today, so replacing D1 would take these features away from hosts without script rules.

**Not covered.** The native file dialog needs .NET types and stays unavailable under script rules.

## Consequences

- MCP, native plugins, remote skills, global configuration and external instruction sources become
  usable on Windows, with an enforced boundary instead of a refusal of everything.
- Operator files on a non-system drive or in a directory with a broad inherited ACL are refused
  until the operator restricts them (troubleshooting:
  `owner-private-file-not-owner-private` on Windows).
- Each read set that is not answered from D2's kept verdict costs one PowerShell process (about 0.2 s warm, 1–2 s cold on the qualified host);
  writes cost two short system-binary processes. Reads are not rare: an MCP tool call reads the registry.
  A retain or checkout runs several of these synchronously: about 3 s on the qualified Windows 11
  host, measured in the test suite. It runs when a run settles or resumes, not per turn. Protecting
  a run's state directory adds the two write processes once per prepared Windows run, and handing a
  resumed run's copy back to it one more.
- Hosts whose script rules put PowerShell in Constrained Language Mode use these features through
  D8, with the exceptions named there: files on a network drive or below a folder that does not keep its
  entries, files of Administrators for an elevated process, and the built-in Administrator and Guest
  accounts. A host that blocks PowerShell altogether cannot; the refusal is explicit and closed.
- Other owner-trust checks (trusted toolchain executables, Keiko-created state reported as
  `platform-inherited`) are unchanged by this decision and keep their current Windows behaviour.
- Each vault whose key comes from the key file costs one inspection per process on Windows (D5),
  at the time the key is first used; a repair adds the write processes of D4 once.
- A host with a slow PowerShell start waits longer for a verdict instead of receiving a wrong one
  (D6). The longest a single program can block its caller is the host start allowance plus the
  program's own limit.
