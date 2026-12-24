# Customer environment release gate

A stable tag push starts portable assembly, the published reference controls and npm staging in
parallel. The staged customer profiles start as soon as the single npm tarball is uploaded.
They install that exact archive into fresh consumers with npm lifecycle scripts disabled. The
controls use exact versions from npm. All nine profiles use GitHub standard runners. The three macOS profiles run on an Intel runner,
so this gate runs no customer case on Apple silicon; there the tag build qualifies the npm runtime
admission.
The native runtime qualification and the nine staged customer profiles use the existing
[stable tag build]'s artifact ID and SHA-256. The publisher verifies both customer matrices and
the aggregate receipt in the exact authorized tag build before publishing the qualified bytes.

[stable tag build]: ../qa/hotfix-lane.md#release-side

| Profile                     | Customer behavior required                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      | Historical control                                                                                                                                        |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Windows application control | A standard-account Workbench run succeeds while enforced AppLocker refuses the unsigned process supervisor. The outcome is `process-guard-unavailable`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | npm 1.7.2 must fail at the start of the run with an observed AppLocker block. No published release passes yet.                                            |
| Windows daily start         | A standard account starts the installed Keiko with its browser, starts it again, stops it and starts it once more, with Windows PowerShell in Full and in Constrained Language Mode. The browser opens and pairs, the second start finds the running Keiko, and the chosen model stays usable without another model request.                                                                                                                                                                                                                                                                                                                                                                                                                                                    | npm 1.7.2 must open no browser. No published release passes yet.                                                                                          |
| Windows publish             | A standard account finishes the coding task in the window up to its end, while enforced AppLocker refuses the process supervisor: Keiko stages the change, tests it, commits it and pushes it to a Git server on the same machine that asks for a login. Both in Full access and in Ask for approval, each in a new worktree. The server has to hold the new commit with the repaired file and an unchanged main branch. The login must appear neither in the Activity Log nor in an answer of the Git tools.                                                                                                                                                                                                                                                                   | npm 1.7.2 must not finish the coding task. No published release passes yet.                                                                               |
| Windows ordinary PC         | A standard account finishes the same task as in Windows publish on a PC as most people have it: without any application control, with Node.js from its official installer and with the installed Git. The installer lets every account read its folder but has no entry for sandboxed programs, and only an administrator can add one. The run and every check of the project have to stay inside the process guard. The tests of a further project, whose script starts npm again, have to pass as well. Where Keiko works with its own copy of npm, the task runs once more after a restart, and no copy of the ended Keiko may remain. The case then repeats after an administrator added that entry. The installed Node.js has to stay as it was, in content and in rights. | npm 1.7.2 must be refused its first check as installed and must pass once the entry is there. No published release passes the first state yet.            |
| macOS Seatbelt              | A standard account without Docker, Podman and Keiko's Endpoint Security extension completes a read-only task and a coding task that reads, edits, sees a test fail, repairs it and sees it pass. The installed run records its own operation under Seatbelt.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | npm 1.7.2 is the reference, still to be confirmed by a hosted run. The existing macOS native boundary qualification continues to exercise kernel denials. |
| macOS daily start           | The same daily start on a Mac, as the account at the desktop, taken out of the admin group.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | npm 1.7.2 is the reference, still to be confirmed by a hosted run.                                                                                        |
| Workbench recovery          | After an interrupted model turn the restarted installation retains the recovery record. Acknowledging recovery and starting a new task yields a distinct successful run. A concurrent gateway settings change makes the Workbench refresh a stale readiness check while the recovery record remains.                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | npm 1.7.1 retains a recovery record and refuses the successor with a withheld model check.                                                                |
| Pod turns                   | One installed server completes 120 grounded questions with a connected, indexed synthetic Knowledge Pod. The activity log accounts for the tool-authority registrations.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | npm 1.7.1 completes the first 64 questions and refuses question 65 through the authority registry.                                                        |
| Workbench memory            | A 16 GiB Windows runner completes a real Workbench run while a bounded allocation holds physical available memory between 3.125 and 4.25 GiB. The model endpoint is the loopback LiteLLM fixture.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | npm 1.7.0 waits on memory admission in the same range. npm 1.7.1 already contains the memory fix.                                                         |

Windows publish uses a plain Git server, so it says nothing about GitHub: a GitHub push and its pull
request need a connected GitHub Pod and are covered by `npm run test:e2e:coding-issue-publish`.

Every other Windows profile works with a copy of Node.js in a folder of its own below Program Files.
Such a folder inherits an entry for sandboxed programs that the installer's folder does not have, so
those profiles say nothing about a normal installation.

Windows application control also runs with a container client but no engine, without the supervisor
file, with script rules, with every shipped program allowed, and with those programs allowed but the
one that reads project files missing. The last two states must use the process
guard. The project's scripts run only after the person at the window allowed them, and Keiko has to
ask. A candidate completes in each state a first message and a coding task
that reads, edits, creates, renames and deletes files and sees the project's test fail and pass. An
edit bound to an outdated file and one to a protected file have to be refused.
Where every shipped program is allowed, a file is also edited while another program holds it open:
sharing everything, refusing to let it be deleted, and letting go after one second or after five. The edit whose file
is free after one second has to succeed. The other three may be refused, but then the file is unchanged, nothing is left beside it
and the answer claims no damage. Afterwards the same file has to accept the next edit.
One edit of twenty files is stopped halfway, in the project folder and in a worktree: the last file is
held, and the first one, which carries uncommitted text of the person, is caught by another program as
soon as it is changed. Keiko cannot put that file back then, so it has to say so, and the person's
text has to stay in the project under some name after the run, after a restart and after a read.
Script rules count only after PowerShell itself reported Constrained Language Mode to the test
account.

The Windows case requires an enforced OS denial for an unsigned canary and for the shipped
supervisor on each package version. The gate records Workbench success and the unavailable process
guard separately. The Windows result supplies no positive OS sandbox attestation.

The lab produces closed receipts for exact version, installed archive digest, the commit the archive
was built from, lab commit, GitHub attempt and lab version. A candidate usually carries the version of
the last release, so every case compares the digest of the package it installed with the requested one
and is not measured when they differ. The required job refuses missing, extra, stale or unexpected outcomes. A historical
package must reproduce the expected failure class before the control passes. The job summary
records elapsed minutes per case and runner minutes from the GitHub job timestamps. Any failed or
skipped profile blocks publication. Rerun the whole **Portable assets** workflow on the stable tag
to produce a fresh result set. A rerun of **Release** reuses the already authorized tag-build evidence.

After npm 1.7.2 is published, the owner can dispatch **Coding Workbench customer-shape
qualification** on the gate branch with `calibrate_customer_environment` enabled. This runs the
published controls with no staged candidate. `customer_profile` narrows a calibration to one
profile, to `windows-and-linux` or to `macos`; a tag build always runs all nine. `customer_candidate`
names an exact commit of one of this repository's branches: the run packs it as a tag build does and
qualifies that archive instead of the published controls. With `customer_published_candidate` the
commit must be the one its release tag points to, and the run qualifies the bytes npm published for
that version instead. A candidate run approves nothing for publication. The tag build runs the independent controls and the staged profiles as overlapping branches. The fixtures use a loopback LiteLLM-compatible endpoint,
synthetic data and disposable user state. The workflow retains only closed verdicts and timings.

## Measurements

More values of `customer_profile` measure instead of qualifying a release and are no part of `all`:

- `update` replaces an installed release with the next one while Keiko is stopped, running or
  working, and after npm was ended or lost its network, and once through the update inside the app. It installs published releases only and refuses a
  `customer_candidate`.
- `cleanup` on Windows and `cleanup-macos` on a Mac repeat a run ten times per case and report the median and maximum time until no process
  of the run is left and until the window accepts the next message. The run ends normally, is
  stopped, loses its helper during an answer (on macOS its runtime), or on Windows loses its runtime right
  after the start. A run
  without a candidate is only measured. A `customer_candidate`, published bytes included, fails when a run ends too early, leaves a
  process or keeps its window closed.
- `cleanup-busy` repeats the Windows cases of a stopped run and of one that loses its helper while
  every processor of the machine works. It counts only when the processors were at least 90 % busy.
- `host-facts` asks Windows without Keiko, as a standard account under program rules, under script
  rules and with Windows PowerShell refused: which error a refused, missing or damaged program gives, and
  whether and how fast Windows PowerShell lists all processes. It also asks what a file keeps of its
  file id and creation time while another one replaces it, also while a second program holds it
  open. It installs no package.
- `guard` runs the coding task on Windows while Keiko's own process guard is active: once under a
  policy that allows the runtime's programs, and three times without any AppLocker rule: with the
  image's own toolchain folders, without JAVA_HOME, MAVEN_HOME and M2_HOME, and with a Java below
  Program Files. For the coding task a difference between the first two comes from the policy, one between the others
  from a toolchain folder that an administrator installed. The job then edits a file that another program holds open, asks in Full access which tools a run
  offers, and tests four more projects, each in a folder with a space in its name: npm, Maven, and
  the project's own `gradlew.bat` and `mvnw.cmd` behind an npm script. Maven lies below Program
  Files. The person's own Maven call fills the local repository first; if that call fails, the Maven
  step is printed and not judged. A Java folder that cannot be shared with the sandbox is accepted when
  Keiko names it. A candidate fails when a run offers a general shell or a check does not finish. After a refused edit the project
  is still tested once; before its first edit it has no test, so this shows only that the runner
  starts. For published releases the job is green when the known refusal occurs again.
- `guard-script-rules` is the ordinary PC under AppLocker rules that refuse every script the account
  writes: once with Node.js as its installer leaves it, once shared with the sandbox by an
  administrator. The job lists each script AppLocker judged.
- In every state of the ordinary PC, and in the states `script-rules` and `helper-missing` of
  `windows-application-control`, three more projects are only tested. Two start a script file: npm
  once more, and a tool of the project behind the launcher npm writes. Where the rules refuse that
  launcher, the check has to be told as one that could not run: to the model, in the log and in the
  outcome the log records for the card. The third ends with exit code 1 and no word, as a refused
  launcher does, and has to stay a failed check: without rules the tool itself fails, under rules a
  second program behind `||` does. After the refused tool the same run makes a second check that
  passes, and the window still has to say at the end that the tests were not checked. Under script rules the ordinary PC also prints what Windows
  answers a second npm or a launcher; that answer decides nothing.
- `artifact-gateway` works on Windows as a standard account that a firewall rule keeps away from
  every other machine. The only source of packages is a fresh Sonatype Nexus on the same machine that
  asks everybody for a login. Keiko itself is installed from it, a Workbench task runs a
  project check that needs an npm package, adds another package to `package.json` and checks again.
  Keiko has to fetch both; the task uses no shell. The first check is then repeated without a login, with a wrong one, with a disabled account and with one that may read no
  package. Each of those has to end without a package, and the job prints which refusals name
  neither the login nor the permission. No login may appear in
  the state folder, a support report, a request to the model or a program's command line. Before the
  rule the same account has to reach both public registries, afterwards neither. The job prints how
  many outgoing connections the firewall refused; it does not judge that number.
- `replaced-programs` works on a Windows machine whose protection starts its own message program instead of
  one it refuses, so that Keiko sees a started process and no error. The stand-in ends at once, after a
  few seconds with 0 or 1 as if a person closed the message, after 30 or 120 seconds, or never. Here
  it takes the place of the process supervisor alone and ends after a few seconds; one more machine has no
  protection. `replaced-programs-more` replaces all three unsigned programs in the other ways, in two cases
  Windows PowerShell too, and once only the signed runtime; one more machine has AppLocker. `replaced-programs-refused` repeats only that last machine. `replaced-programs-other` refuses in three more ways: AppLocker also holds every library to its rules, no program may start from the temporary folder, where Keiko copies the Node.js of a project check, and another program removes each copy of the process supervisor from the account's profile before it starts. `replaced-programs-short` is the repeat for a release head: all three programs by one that also writes to the error output, and only the Node.js of project checks, once by a program that ends after five seconds and once by one that stays open until somebody closes it. The window has to say once per start of Keiko that a run has no process guard, in a notice that a person can close. In a coding task in the window the buttons that start it, apply a change, approve a command and trust the project's build files have to be on the screen without scrolling, in Ask for approval also on a screen of 1280 by 720. Coding tasks run in the project folder and in a new worktree, in every autonomy mode,
  those with Full access and with Ask for approval in a real browser window, whose pictures the job
  retains. Two more tasks run a Maven project. A further task, in a Node.js project, asks for the tests in Full
  access while nobody answers whether its scripts may run: without the process guard they must not start before a person agrees. The job prints how often
  each program was started, how long each step took and which process started the runtime. Every
  release has to pass everything here, so the job of a published one can end red.
- `replaced-programs-reported` is the short repeat of what people reported about npm 1.7.2 on Windows,
  for a release head: a first task with "Local" as preselected, except in the project behind a link; tasks that end while every PowerShell
  starts slowly, with a stop, a start and the next task; and runs that broke off or whose file another
  program holds, after which nobody has to confirm anything and the next message runs in the same
  window, in a second one and after a restart.
- `replaced-programs-breaks` and `replaced-programs-faults` break a run in the middle on Windows, in a real
  browser window, a new worktree and Full access. In the first the model calls a tool Keiko does not
  offer, with and without a sentence before it, or an offered one with a wrong argument; or the
  outermost program of the run, or only its runtime, is ended while the model answers; or another program keeps a file of the runtime's own folder open while Keiko cleans up. In the second
  the model's gateway answers with 429, 500, 502 or a too long context, or the answer breaks off, is
  empty, is malformed or never comes: before the first change, after the changes and after the
  check, once and twelve times in a row. The person confirms a recovery where Keiko asks for one and
  writes the next message in the same window, which has to run; no change may be lost, and a mistake of
  the model alone must not ask for a recovery. Where the message is refused, the job also tells whether
  a restart, a new worktree or a second Workbench helps. npm 1.7.2 is
  the negative control; a machine on which it gets on after every one of its breaks ends red, which then is the finding.
- `replaced-programs-held` keeps several files of the run's folder open, for a minute and a half after
  its end, over the next message, over a restart, in two runs one after the other, and over a restart
  before the person confirmed. The finished run has to keep its result and the next message has to run.
- `replaced-programs-busy` runs 300 programs of the person beside Keiko, which all have to go on. Tasks
  have to end as finished, every recovery that is asked for is confirmed as a person does, and Keiko
  has to stop and start there. A second machine, also alone as `replaced-programs-starts`, stops and
  starts Keiko three or five times in a row, with the virus scanner on: alone, beside a hundred
  and three hundred programs that have settled, and right after three hundred began. After each round it notes
  how fast the computer is without Keiko. A start that fails is tried again as a person does, then with a longer
  `--start-timeout`; it stays a finding.
- `replaced-programs-local` gives a new person's first task in a window without any earlier choice:
  they open the Workbench, choose their project and leave "Local" as it is preselected. The project is
  a Git repository on its main branch, on another branch, with an uncommitted change, known only
  through a link, or an ordinary folder, each with Full access and in the supervised workspace. The
  files have to change there and the person's own change has to stay.
- `replaced-programs-surroundings` gives four tasks that change files one after the other in one window,
  each in its own way beside another program of the computer: one that indexes every new file,
  an editor that follows the project, Git's file watcher and its automatic upkeep, busy processors, a
  project with ten thousand files, and folder names with spaces and umlauts. Two of its machines scan
  with Microsoft Defender. Every run has to end as finished, never with a recovery.
- `replaced-programs-slow` lets every Windows PowerShell start three seconds later, which makes the
  proof that a run has ended slow. A finished run must still end as finished; the case also records
  what a person can do after several unconfirmed runs in different windows and after a restart. Two
  more machines give twenty changing tasks in a row with Microsoft Defender on, then stop and start
  Keiko: neither Keiko nor a program of its runs may go on after the stop.
- `replaced-programs-stop` asks what helps a person after a task: the next task, a stop and a start of
  Keiko, or only a restart of the computer, for which the lab ends every program that is left. It
  keeps what `keiko stop` and `keiko start` print. On two of its machines every PowerShell starts three or ten seconds later, and no run may end with a recovery.
- `publish-repeated` repeats the first task of Windows publish 30 times on each of four machines and
  names how many failed, because a rare failure stays unseen in a gate that runs the task once.
- `publish-busy-folder` repeats both tasks of Windows publish in turn, 30 times on each of four machines,
  while another program keeps creating and removing files beside the ones Keiko reads, in the same folder
  and in the project folder, from the moment the window shows the worktree until the last test has
  passed: on two machines with a change every 15 ms and on two with one every 250 ms. The person's own
  folder holds a change of theirs in the file the task edits; a task that changes a file, the branch,
  the commit or the staged change there fails, and the job tells whether their change survived and
  whether undoing the last turn brings the folder back. A window that asks where to work instead of
  starting is counted on its own.
- `cold-starts` starts the process supervisor, the file reader and a private copy of the Node.js of the
  project checks twenty times each, with Microsoft Defender on, on an idle, a busy
  (one working thread per processor) and an overloaded (four) Windows machine whose policy allows them. It reports
  the median and maximum time until the program answers a check and until a real start answers after
  its data was handed over; the supervisor starts without its confinement there. Where the policy
  allows the supervisor, the Windows `cleanup` profiles time a real run with confinement, from the creation of its supervisor to that of its runtime. Any start without the expected
  answer fails the job. The very first start of a machine is reported apart; five machines have
  it while idle and five while overloaded. It starts no Keiko server.
- `large-project` works in two projects with 50,000 and, on another machine, 200,000 installed files
  each on Windows, with Microsoft Defender on and no other policy. Before the runtime starts, the
  process guard gives the sandbox rights on every file. The job reports how long that takes for the
  first task, the second one, one after a stopped start and one after a restart of Keiko, and how long
  Keiko once took to say how a task stands. Each task has to run the project's tests with the guard. A
  start that Keiko gives up has no such time and fails the job with the state of its task. In the
  second project the first task is stopped while the guard still prepares it: it has to end as
  cancelled without ever starting the runtime. A guard that is done within a second leaves nothing to
  stop, which fails the job as not measured.
- `workbench-day` works through one day in a single Workbench window of a standard account without
  another policy: many tasks in a row, a question back, tests, a commit, a new task, one from the
  history, a second window and a restart of Keiko. It is a measurement and records what the window
  said at every stop.
- `little-memory` starts runs on a 16 GiB machine while other memory use leaves about two and then
  about half a gibibyte, and once takes the memory away only while the run waits for its model. It
  reports how much was really free, how long Keiko held the start and how the run ended. A start may
  be held for one minute at most. npm 1.7.2 is the negative control.

- `process-numbers` asks Windows, without Keiko, whether `taskkill /T` also ends an older program that
  only carries the reused number of its ended parent. It decides no case.

npm 1.7.2 cannot start a run whose helper Windows refuses. Its runs without a helper are therefore
measured with a harmless program that Windows starts in the helper's place. A candidate is measured
with the refused helper. For the lost runtime the report states how long it had lived, because the
lab cannot see whether the product had listed it before.

## Release timing

The tag build summaries record installed-case elapsed time and GitHub runner minutes per profile.
The critical path through the tag build is the longest of portable assembly, the reference
controls, native npm qualification and the staged customer profiles. The release log marks
successful npm root version, integrity and dist-tag verification. The tag-push run creation and
that marker bound the overall elapsed time. The target is below 60 minutes.

For 1.7.1, the package had passed the registry check by 56 minutes 58 seconds, when registry
smoke began. The whole npm publish step ended at 57 minutes 34 seconds. The
[tag build](https://github.com/oscharko-dev/Keiko/actions/runs/50686619024) took 23 minutes 28 seconds.
The [Release run](https://github.com/oscharko-dev/Keiko/actions/runs/50689175512) began 32 seconds
later. Its serial path included 4 minutes 36 seconds of npm staging and 7 minutes 33 seconds for
the longest native qualification. The hotfix lane moved both into the tag build. The new
critical path and the RED/GREEN profile runner minutes need hosted measurement.
