# The pull-request CI on your own machine

`npm run ci:local` runs the jobs a pull request would start, on your machine, before you push. It
answers "will this pull request be green?" as far as this machine can, and it names what it could not
check. The required checks on GitHub still decide.

## Usage

```bash
npm run ci:local                                # every job this machine can run
npm run ci:local -- --list                      # the plan, without running anything
npm run ci:local -- --job "Core" --job "ui"     # these jobs (whole name or a part of it) and their needs
npm run ci:local -- --base <commit>             # another base than the current dev
npm run ci:local -- --max-parallel 2            # fewer jobs at once
npm run ci:local -- --keep-artifacts            # keep what the Linux jobs uploaded, below the run's folder
```

You need Docker with at least 16 GB of memory and, for the macOS jobs, an Apple silicon Mac. The command
itself runs on any Node.js version this repository supports. Only one run at a time uses a work
directory; a second one is refused. Commit first: the run checks the committed `HEAD` merged into the
current `dev`, as GitHub builds the merge candidate, and refuses an outdated `origin/dev`. Nothing has
to be pushed, and your repository is only read.

**Run it only on code you trust.** The macOS jobs execute the branch's code as your user, as
`npm test` does. The Linux containers give a clean environment, not protection from the branch: the
jobs have `sudo` there, and those that prepare Keiko's sandbox run without Docker's default system-call
and `/proc` restrictions. On a Mac that reaches only Docker's virtual machine and what Docker shares with it. On a Linux host it
reaches the host's kernel settings, so use a virtual machine there.

The base is `dev` of the remote named `origin`. In a fork, point `origin` at this repository or name
the base with `--base`.

| Exit | Meaning                                                                                                                                                      |
| ---: | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
|    0 | Every check that ran here passed. Read the `NOT CHECKED` list.                                                                                               |
|    1 | A check failed. The report names the job, the step and the log.                                                                                              |
|    2 | Nothing was checked: no Docker, a conflict, a dirty tree, no such job. With `--keep-artifacts` also: every check passed, but the uploads could not be copied |

The headline says `PASSED: every job` only when nothing was left unchecked. Otherwise it says
`PASSED HERE, BUT NOT COMPLETE`. A job with a step that could not be answered is listed under `PARTLY
CHECKED`, never under `PASSED`. A job whose condition is false is listed under `SKIPPED`, so every job of
the triggered workflows is accounted for. With `--job`, the jobs left out are one line with their number.

## Standalone analysis before a push

Run from a clean committed checkout with dependencies installed.

```bash
npm run check:before-push -- --group analysis
npm run check:before-push -- --group workflows origin/dev
npm run check:before-push -- --group codeql origin/dev
```

The first invocation runs both groups. The optional last argument supplies the base revision.
The analysis group also judges changed lines for two PowerShell rules that only SonarCloud measures
(negation with `!`, function complexity) and fails on them. A command-line value that reaches a
process, path, database or address unchecked is named as a warning
(`node scripts/check-sonarcloud-only-rules.mjs <base> [head]` lists both).

The workflow group checks the CI actionlint version on PATH and runs the pinned offline zizmor
audit over the checkout. The checkout check examines every job in a changed workflow with a
privileged trigger, even a job whose own condition rules out that event. CodeQL uses the default
bundle pinned for the two CI languages, materializes tracked sources, tests included, and times
each selected language. A missing tool, analysis error, incomplete SARIF or reported alert
stops the command. The actions analysis reads every tracked workflow and action. The
javascript-typescript analysis reads only the changed scripts, because the whole tree took more
than 50 minutes on a four-core machine: a data flow that runs through an unchanged file is seen
on GitHub only, and the command says so. The hosted comparison can distinguish older alerts. These groups can run before the independent
review. Each group reports only its own verdict.

## The quick check

`npm run check:before-push` is red unless the local review of exactly the pushed content is recorded
([`pre-push-review.md`](pre-push-review.md), "The record"; a listed contributor's clone gets a hint). It also runs in this checkout the repository checks
of the same workflows that need no container, then their secret scan, the tests that only read the repository and the
tests of every package the change reaches. On a 16-core Mac a run takes a quarter of an hour or more. A caller that runs the complete package and interface tests itself adds `-- --without-suites`: the run then names those tests as not run. The tests that only read the repository are the test files in
`scripts/__tests__`, `tests/architecture`, `tests/design-system`, `tests/qa` and `tests/scripts` that
themselves import no socket module and start no program but Git (a helper they import may), so a new guard
is included by itself, and every test file whose head says `// quick-check: guard`, which a guard does that
needs a program or lives in a package. The guards of `keiko-ui` are not among them; they run with its
package tests. On Windows these tests are not proven and therefore not run. It builds the packages and the UI once, because evidence such as
the editor release evidence can only be judged on a fresh build. It finds stale generated files, stale
evidence, type errors and the findings of the SonarJS lint plugin, which has only part of the analyzer's rules
([`local-sonar.md`](local-sonar.md)). Where Docker runs it also runs `gates:sonar` against the merge base,
so a finding on any line of a changed file is red, an old one included. It lints the parts of the repository lint
the change grows (the ones owning its files, and the root part) and is red above 95 % of their memory budget.
A machine without Docker or with less than 14 GiB of memory ends incomplete (exit status 3), never green.
The package and interface tests measure as the coverage jobs do, a changed script is measured by the
tests that import it, and new code below 85 % is red, a renamed file counted as new.
`keiko-ui`'s own lint is not among them. `-- --list` shows what it runs and what it leaves out, with the
reason. A command added to a step of a Linux job is included without a change here when its name says that it
is a check: `npm run check:…`, `verify:…`, `typecheck`, `format:check` or `node scripts/check-…`. Commands of
macOS and Windows jobs and of repository actions are not read. The repository's coverage floors, package surface, the latency
and scale checks and checks that need a token stay out; `-- --list` names each. The context quality check
holds time limits of its own, so it runs with nothing beside it. The secret scan is the job
`secret-scan` of `ci.yml`: the same Gitleaks release, `.gitleaks.toml` and both scans, over the branch's
commits and over the one commit a squash merge would add, in a fresh checkout with none of your Git
settings. Its archive is downloaded once, checked against the pinned SHA-256 and kept in
`~/.cache/keiko/gitleaks`. A scan that cannot run, reports an error or reads fewer commits than add
text or a new binary file is red, and so is a shallow clone, which may lack history the job scans. The workflow
scan is the zizmor step of `workflow-hygiene.yml`: the version and configuration it pins, run with `uvx` or an
installed `zizmor` of that version, without the audits that ask GitHub. A finding is red; a machine with
neither program is told that the run is incomplete. The check runs the pinned actionlint binary from PATH, and needs
`shellcheck` there too: without it actionlint skips every finding in a `run` step and says nothing. A change
under `design-system/`, to the interface or editor sources, or to the interface's tokens and public assets also
runs the design-system reference tests in Chromium, which GitHub runs only inside its browser smoke jobs (their
WebKit run is left to GitHub); without Playwright's Chromium the run is incomplete. The SHA search runs in the local CI job. Commit first: it refuses uncommitted
work, because that is not what you push. It also refuses a clone whose release tags differ from those of
the repository the root manifest names, which in a fork is not `origin`: the support registry history and what takes it over are derived from them, so a missing tag
leaves them stale without anything looking stale. It asks that repository for the tags; no answer is a refusal too.
The release-only checks (`check-release-pr-evidence.mjs`) run here with the branch's base, so a release
cut whose committed performance evidence fails them is red before the push (on other branches they
warn); the evidence itself is renewed on its reference environment
([`perf-evidence.md`](perf-evidence.md)). The performance evidence gates, which CI runs on `dev` only,
run here with the branch's base: a change that touched a measurement and left its evidence stale is red. It runs in two stages: first what has turned pull requests red,
then the slow checks that have not (formatting, the supply chain, the native type check).
After the first stage it says what is red and what is still unchecked.

A `run` step in which this check finds no npm or node command is listed by job and step name in `OTHER_STEPS` of `scripts/check-before-push.mjs`, with what happens to it. Such a step that is not listed turns the check red.

Before anything runs, it asks the machine for what will be needed, and checks nothing while something is
missing. For the evaluation and the package tests that is a sandbox: bubblewrap on Linux, else Docker
when it answers, else Podman. The runtime must answer, and Docker must be a local one. macOS's
Seatbelt does not count here, so a Mac needs Docker or Podman. The package tests other than `keiko-ui`'s also need Git 2.45 or newer, and on Linux those of the sandbox need iproute2 and a bubblewrap that may make its own namespaces (`.github/actions/setup-sandbox-isolation`). For the
package tests other than `keiko-ui`'s it is also a `git` on `PATH` that runs a repository's own filter on
`git status`, because the tests that prove Keiko switches such filters off need a Git that would run them.
A wrapper around Git that holds filters back makes those tests judge nothing; put plain Git first on
`PATH`. On Windows nothing is asked.

The package tests come last, through the configurations of the pull request's coverage jobs. They
cover every package with a changed file, `keiko-ui` included, every package that depends on one of
those, directly or not, and the packages that read without declaring it: a test or test helper that
names one of these packages as a path or a module, and any file that names a changed file outside
`packages/` or a script that imports it. A change to the root manifest, the lockfile, a root compiler
setting, a test configuration, a script those load, `tests/fixtures` or `tests/support` reaches all
packages. A change to a low package such as `keiko-contracts` therefore
runs most of the suites and takes correspondingly long. On Windows the package tests are not run either;
the result names them. A test that reads a folder or a generated result without naming what changed is
not found this way. Every result ends with what did not run. A result is green only when
everything this machine was to judge was judged. Where it could not, on Windows (the tests that only read
the repository and the package tests) and on a processor other than x64 (the compressed sizes of the
editor evidence), it ends with `INCOMPLETE` and exit status 3 when nothing is red. Exit status 1 is
a red check, 2 means nothing was checked. The result covers your branch as it is, so
fetch and merge `dev` first; the command warns when the fetched `dev` has commits the branch lacks.

## Where the checks come from

There is no list of checks. The command parses every workflow with a `pull_request` trigger from the
merge candidate, evaluates its path filters, conditions, matrices and expressions, and executes the
steps. A new job or step in a workflow is part of the next local run without a change here. The scope
jobs run first and select the rest, as on GitHub.

An action, input, shell or setting of a workflow, job or step the command does not know is reported as not
checked, and so is every step or job that refers to the answer of an unchecked step. A value handed on
through a file is not followed. The same holds for an expression outside the grammar the command knows; in
a workflow file, the `workflow hygiene` job reports one that GitHub would refuse. The actions for
checkout, Node.js, cache and artifacts are replaced by local ones (`actions.mjs`); the dependency install is
taken from the shared image. Jobs, steps and commands of this repository that need a special answer are listed
by name in `scripts/lib/ci-local/plan.mjs`, each with its reason:

- **`X64_ONLY_LEGS`**: jobs whose subject is an x64 binary. They run only where containers are x64.
- **`DECLARED_STEPS`**: the question whether GitHub already proved this tree. A local run always
  measures, so the answer is no.
- **`X64_ONLY_COMMANDS`**: checks whose verdict depends on the processor, with a command that answers part
  of them elsewhere.
- **`PULL_REQUEST_TEXT_COMMANDS`**: checks of the pull request's title and text, which do not exist yet.
- **`STAND_INS`**: a repository command that answers part of a step only GitHub can run. Today that is
  the new-code coverage condition in place of the SonarCloud analysis.

## Where the jobs run

- **Linux jobs** run in a container with the Ubuntu release of `ubuntu-latest`, the `runner` account,
  up to 4 processors and 16 GB. The memory limit matters: V8 sizes its heap from it, and with less than
  15 GB the heap limit falls from 8 GB to 2 GB.
- **macOS jobs** for Apple silicon run directly on the Mac, in their own workspace, home directory and
  environment, with their own npm cache and browsers. Node.js is the official release CI pins, downloaded
  once and checked against the digest in `portable-runtime-approvals.json`, so your own installation is not
  used. Your tokens and shell settings are not passed on.
- **Dependencies** are installed once per set of manifests (every `package.json`, the lockfile, `.npmrc`)
  into an image that all Linux jobs share.
- **No folder of your machine is mounted** into a container. The candidate lives in a Docker volume,
  so a container holds no file of the host open.

All job containers together are bound to the same processors, 12 of 16 on a large machine, and 10 when macOS
jobs run beside them. The rest of 90 % is for what no container limit holds: the macOS jobs, the container engine
and other work; building the images and the one install before the jobs are not bound either. macOS has no such
limit for a program, so 90 % is a target that each run's peak confirms or not, not a guarantee. A job normally needs far less than its 16 GB. Each green Linux job records
the most memory it used, and later runs keep that much free for it, with a quarter on top and 4 GB at least. A macOS
job, a Linux job without a green run on this machine, or one that last ended without an answer, counts with 16 GB. A run you stop records nothing. Another job starts only while the
Linux jobs fit into 90 % of Docker's memory, its own need is available on the machine on top of a 10 %
reserve, the processors are less than 70 % busy, and the previous job has had 20 seconds to settle. So the
first run is the slowest. The report shows the peak of processors with the jobs that ran then, memory and open
files, and `result.json`
the memory and processor seconds of each Linux job.

## What it cannot check

- Windows jobs and jobs whose subject is a Linux x64 binary on Apple silicon.
- Intel Mac jobs. CI's portable secure-read Intel leg exists only in nightly full control,
  on its schedule or when started by hand. The local pull-request plan has three secure-read
  legs. Nightly full control can surface an Intel-only failure after integration. The portable
  release workflow keeps its Intel checks.
- Published actions other than checkout, Node.js, cache and artifacts, among them zizmor, the OSV scanner
  and CodeQL.
- macOS jobs that need administrator rights.
- Steps that need a secret or the workflow token: the SonarCloud analysis, attestations, dependency
  review. The quick check runs `gates:sonar` where Docker runs ([`local-sonar.md`](local-sonar.md)).
- The aggregate `ci` job, because it judges jobs that did not run here.
- Repository variables. They read as empty here. While `KEIKO_CI_FULL_TESTS` is set on GitHub, the pull
  request runs every test and this command only those the change selects.

**arm64 instead of x64.** On an Apple silicon Mac the Linux containers are arm64, and GitHub's runners are x64. Native
modules, browser builds and timing-sensitive tests can differ. A Linux job that passes here and fails
there for that reason is a finding about the job or the product, not noise.

The editor release evidence records compressed sizes, and the same file can compress to another size
on another processor. The evidence is measured on Linux x64. Elsewhere `check-editor-evidence-origin.mjs`
compares the built files and the budgets and does not judge the sizes: where both processors compress a
build alike, equal sizes are correct evidence. Only GitHub proves the compressed sizes.

**Software of the hosted image.** This image carries less of it. A job that relies on a missing tool fails
here. A test that skips itself without its tool passes here without an answer, which is why the image installs
PowerShell at the version of GitHub's image. Install another such tool in the workflow step, or in
`docker/gates/ci-runner.Dockerfile` when GitHub's image has it.

## What it leaves behind

Each run writes its logs and `result.json` to `~/keiko-ci-local/run-*`. It removes its containers and
volumes at the end and on Ctrl-C. When that was not possible, `run.lock` stays, and the next run removes the
containers, volumes and macOS workspaces first. Programs a macOS job was running and its `kci-*` folder in the
temporary directory can stay after the run was killed.

These stay for the next run: the `run-*` folders, `timings.json`, `macos-cache` (npm cache, Node.js and
browsers), the volume `keiko-ci-cache` and the newest images of `keiko-ci-runner` and `keiko-ci-deps`
(about 3.5 GB each). To remove everything while no run is going:

```bash
rm -r ~/keiko-ci-local
docker image ls --filter reference='keiko-ci-*' --quiet | xargs docker image rm
docker volume rm keiko-ci-cache
```

## Comparing it with GitHub

After a pull request's runs have finished, `scripts/record-local-ci-shadow.mjs` appends one line per job to a
file: the local answer, GitHub's last and first answer, and both durations.

```bash
node scripts/record-local-ci-shadow.mjs --result ~/keiko-ci-local/run-<id>/result.json --pull <n> --out <file>
```

It needs a signed-in `gh`. It compares only runs that judged the same tree, and names the runs and jobs it
left out. The lines are evidence about this command only; no check is skipped because of them.

## Proving the command itself

A green answer is worth something only if the command turns red when CI does. After a change to it, run
it on one commit that was green on GitHub and one that was red. Those commits do not contain the change, so
start the changed command by its path, from a worktree at that commit:

```bash
node <this checkout>/scripts/ci-local.mjs --base <base commit of that run>
```

The red one must fail in the same job for the same reason.

## Signed proofs from the project's Mac

Two checks behind the required `ci` check are answered by the project's own Mac:
`Portable secure-read smoke (macos-arm64)` and `Cross-platform smoke (macos-latest)`. A pull request into `dev` and an integration push there allocate Linux for these
two Apple Silicon decisions. The verifier of dev still checks the registered
identity, signing key, tree, workflow, runtime and every required step. An
accepted proof is required a second time in the leg. A refusal, fork, disabled
verification (`KEIKO_MAC_PROOF=off`), or missing proof produces a summary
saying the head was not measured on macOS. A new measurement needs its own
decision on a new run. Linux and Windows keep their native work. Scheduled full
control runs the Apple Silicon and Intel measurements on GitHub every night.
The register and calibrations are in [mac-proof.json](mac-proof.json).

```bash
node scripts/run-mac-proof.mjs --head <commit> --vm <base VM folder> --vmtool <program> \
  --ssh-key <key of the VM> --key <signing key> --check all
```

`--check` names a registered check, a comma-separated list, or `all`; without it the secure-read check
runs. Each check runs in its own clone of the base VM, and with several checks each has a folder of its
own below `--out`. A check that cannot be made leaves the others their turn, and the command then
exits 2. A run that signs several checks refuses an `--out` inside the checkout, where the files of the
first check would deny the next one its signature.

The command needs a macOS VM it can clone:

- `--vmtool` is a program that boots a VM folder when called as `run <folder>` and gives its network
  card the address in the variable `VM_MAC`. It runs, with those words still in its command line, as
  long as the VM does, and ends the VM on `SIGTERM`. The DHCP server of the Mac then lists the
  address in `/var/db/dhcpd_leases`.
- The guest runs the macOS the register names, has the Command Line Tools and has a user `ci` who
  accepts `--ssh-key` over SSH.

Without these the command answers `NOT CHECKED` and publishes nothing.

For the release boundary, the isolated guest must also allow the SSH account to
run noninteractive `sudo -n` and start without the `keikoqa` user or home. The host checks both before
installing tools. Only the guest creates that standard account. Keep the signing key on the host.

See [the release operator procedure](../release/release-publish-workflow.md#mac-operator-procedure-for-a-stable-npm-root) for the staging digest, separate purposes and signature transport.

Every path the command takes (`--vm`, `--vmtool`, `--ssh-key`, `--key`, `--out`) must lie inside
the working directory, the home folder or the temporary folder, after links are followed.

Sign from a clean checkout of the current `dev`, best a clone used for nothing else: the command
refuses any other. It takes nothing from the checkout's installed packages: the one parser it needs is
downloaded as `dev`'s lockfile pins it and checked against that digest. It starts no VM while one of
an earlier run is still running, and none for a `dependabot/` head. To attach the measurement to a pull request's current head, publish its proof
before the verifier decides. If it arrives later, use “Re-run all jobs” so both
decision jobs and both summaries see it. Once `dev` has moved, update the branch
and sign its current candidate.

For the push run of `dev` give the commit of that run as `--head`. A commit `dev` holds is proven as
its own change on the commit before it, also after `dev` has moved on, as long as `ci.yml` is still
the one that commit has. Once `ci.yml` on `dev` differs,
the deferred result identifies the missing measurement. Nightly full control
uses the current workflow.

The command clones the base VM, fetches `dev` and the head from the public repository inside it, and
runs the job's steps one after another over SSH, with the pinned Node.js and only the variables of the
job. The host reads every exit status itself; no file the VM writes says what was checked. A green run
in which every step the register names ran is signed for the tree of head merged onto `dev` and for the digest of the job's definition, and
published as a ref of its own (`refs/mac-proofs/<tree>/<check>`). The clone is removed. With
`--no-sign` instead of `--key` the check only runs and reports, also against an older `dev` commit
named with `--base`; that compares it with a run GitHub has already judged. Such a run takes the
register from the checkout, so a new check can be tried before `dev` has it.

No run is added on GitHub to compare: the green run and the red control below are what the proof
rests on. The nightly full run of `ci.yml` uses no proof, so it runs both legs on a hosted Mac for the
`dev` of that night. When it contradicts a proof, set `KEIKO_MAC_PROOF` to `off`.

A check is calibrated only when it can also go red. `--red-control`, only with `--no-sign`, applies the
check's registered damage (`docs/qa/mac-proof-controls/<check>.patch`) in the guest, right before the step
the register names for it. Exit 0 means that exactly this step failed and printed the registered reason.
A step that stays green or fails otherwise is a failed control (exit 1); a patch that no longer applies or
changes nothing, and a run that fails earlier, check nothing (exit 2). The result reads `control-red` or
`control-failed`, never `success`. A control counts only together with a green run of the same tree:
without that run, the step could have failed for this reason before the damage.

The jobs `mac-proof` and `mac-smoke-proof` of `ci.yml` decide who answers a leg, and the leg then asks
for the proof:

- Both run the verifier and read the register and the workflow as `dev` has them at that moment, so a
  pull request cannot bring its own, and taking a key or a check off `dev` counts at once.
- Nothing of the pull request runs for this: no setup action that starts tools inside the checkout and
  no script of its tree. The verifier runs on the Node.js of the runner image.
- A pull request into `dev` from this repository may present a signed proof where
  the decision permits it. The summary distinguishes an absent measurement from
  a valid proof. A fork or a Dependabot branch never runs on the project's Mac.
- A push run of `dev` judges what `dev` already holds, so there a change to the verification is
  answered under its own rules, and only for one commit on the previous `dev`. The same tree as a
  proven merge needs no new proof. The tag and publish workflows run their own jobs and read no proof,
  but they rely on the `dev` run of the tagged commit.
- A proof counts only for the same tree, when `ci.yml` of the checked-out commit equals `dev`'s byte
  for byte, for 24 hours, and, for a pull request, when no file of the verification itself changed.
  What the job runs from the tree is the code under test, as on a hosted runner.
- Anything missing, different, old or unreadable covers nothing.

What stays open:

- The Mac signs what it observed. Whoever controls that account can sign anything a pull request is
  judged by, so only a head that the coordinator or the pull request's thread named is proven there. A
  release has a key of its own, which the release owner must create so that each use asks for
  their confirmation
  ([operator procedure](../release/release-publish-workflow.md#mac-operator-procedure-for-a-stable-npm-root)).
- The VM has the network access of the Mac's NAT: code in it can reach services the Mac or the local
  network offers.
- The workflow is the pull request's own, as for every check of `ci.yml`: a change that removes a job
  or forges its answer is not stopped by the proof, only by the review of `ci.yml`.
- The guest runs macOS 27 with the Command Line Tools, GitHub's runners macOS 26 with Xcode. Each
  proof states the guest's versions; the nightly run keeps the hosted side in view.
- The `dev` run after the merge reuses, for the identical tree, the successful jobs and matrix legs
  that ADR-0178 lists, also from a pull request run that failed elsewhere. A leg answered by a proof
  is not among them: it is checked against the key and the signer of that moment, and disabling local proof defers measurement to nightly full control.

## Coverage jobs proven while GitHub runs (built, switched off)

The ten coverage jobs behind the required `ci` check (six package shards, three script shards and
`keiko-ui`) can be measured by the project's own Mac, in the Linux containers of `ci:local`, while the
pull request's run does everything else. A proven job keeps its name, puts the Mac's files where it
would have written them, checks every digest and uploads them as always. `Coverage and SonarCloud` then
merges and judges them as if they had been measured there: the floors, the 85 % and SonarCloud stay on
GitHub. It is off: the repository variable `KEIKO_MAC_COVERAGE` is not `on`, and the comparison below
is still open.

```bash
node scripts/run-mac-coverage-proof.mjs --head <commit> --key <signing key>
```

Sign from a clean checkout of the current `dev` with its packages installed (`npm ci --ignore-scripts`)
and Docker running as described above; unlike the secure-read command it uses them. The head must be the
tip of a branch of this repository: push it to a branch of its own, start the command, and push it to the
pull request's branch once the command says that the claim is out. A job that finds no claim at its first
look ends, and GitHub measures everything.

**For now it signs no pull request.** The runner measures only a tree that a commit of `dev` holds (see
"What stays open"), and what follows describes a signed run once it has a Docker of its own.

1. The command publishes a signed claim for the tree of head merged onto `dev` and renews it every
   minute. A claim promises six minutes. It reads only `ci.yml` of the change and runs its jobs only in
   containers, never on the Mac itself. The jobs run in the usual work directory of
   `ci:local`, so only one run of either goes at a time. A second signed run of the same tree on that Mac
   is refused while the first one still runs, because it would end the first one's claim. With its first claim
   a signed run withdraws every earlier proof of the tree, however it then ends.
2. The job `Mac coverage proof` looks every 15 seconds. It waits only while such a claim holds, and
   starts no new wait after 38 minutes. Without a claim it ends at once, and it starts no wait while the
   lock below is closed. After a wait it hands on only what is still published and still judged good. A Mac that dies costs up to six minutes more. The Mac publishes all proofs together, after its
   last job. It signs nothing measured on a processor the register does not list as calibrated. When every
   job the change selects is proven, a signed run removes its copy of the uploads; when one is not, it
   keeps them in its run folder, so the reason can be found.
3. The results travel through Git, as packed files under `refs/mac-coverage-files/<day>/`. A signed run
   removes those of three or more days ago; `scripts/lib/mac-proof/pack.mjs` says how they are packed.
4. The signed statement under `refs/mac-coverage/<tree>/<check>` names the tree, the definition of the
   job, the tests the change selects, the processor, each step's result and the digest of each file.
   Signatures of the secure-read proof above are not accepted here, nor the other way round.
5. A coverage job restores the files only when its proof was accepted and carries every file the job
   uploads. When that fails, a digest does not fit or the files cannot be fetched, it measures itself.

The conditions of the secure-read proof hold here too: `dev`'s verifier, register and workflow, the same
tree, 24 hours, no fork, no `dependabot/` branch, no change of the verification itself. That includes
`ci-local` and its image, because they decide what a container run means. Unlike that proof, a coverage
proof also counts for no release and no `hotfix/` branch. A job that is red on the Mac is not a verdict:
GitHub runs it. While `KEIKO_CI_FULL_TESTS` is set, a change for which `ci:local` would select only some
packages gets no accepted proof, so do not start the Mac for it.

A coverage proof also obeys [the lock on proof reuse](process-control.md#the-lock-on-proof-reuse). The
job `Mac coverage proof` asks GitHub for the newest process control of `dev`, with `actions: read`, before
it waits and again before it accepts what it has. An open stopping alarm, a failed or missing
measurement, one older than 36 hours or an answer GitHub does not give means no proof, and GitHub runs
every coverage job. A proof counts only in the attempt that asked for it: after "Re-run failed jobs" the
coverage jobs measure again.

The variable is set only once the comparisons of Mac and GitHub results reach the workflow of the process
control, as that lock demands; nothing brings them there yet. Before that, one run of the Mac is compared with GitHub's for the same tree, and the red
control has to go red. GitHub keeps its uploads for one day; fetch them in time with
`gh run download <run> --dir <folder>`.

```bash
# <commit>: a commit of dev whose pull request GitHub measured
node scripts/run-mac-coverage-proof.mjs --head <commit> --base <its base> --no-sign
node scripts/compare-mac-coverage.mjs summarize <run folder>/artifacts/ci.yml ours.json.gz
node scripts/compare-mac-coverage.mjs summarize <folder of GitHub's uploads> github.json.gz
node scripts/compare-mac-coverage.mjs compare ours.json.gz github.json.gz
node scripts/run-mac-coverage-proof.mjs --head <commit> --base <its base> --no-sign --red-control
```

The command names the run's folder. The comparison is equal only when in all nine package and script
shards the same tests ran with the same outcome and both sides hold the UI job's coverage. That job
uploads no list of its tests: compare their number in the two logs. The control adds one failing test to
each of the three suites; exit 0 means that each made its job red and was named. Then record the
comparison as `calibration` of a new entry in the `coverage.history` of
[`mac-proof.json`](mac-proof.json): the compared `tree`, `ourMac` and `github` as `green`, and the
`redControls`. The secure-read check and the coverage jobs accept the same `signers`, so until the
newest entry holds that record the runner signs no coverage proof and the verifier accepts none,
whoever signed it. A later change of the coverage entry adds a history entry and needs a new
comparison. `KEIKO_MAC_COVERAGE` set to `on` lets pull requests use proofs, and `off` stops it for new
runs. Leave it `off` while the runner measures only what `dev` holds: no pull request
that brings anything new can get a proof from it.

What stays open:

- The Mac's containers are arm64, GitHub's runners x64. A test that fails only on x64 is seen when a job
  measures on GitHub: in every release pull request except a hotfix, which runs no coverage job, and in
  the nightly full run of `dev`. The `dev` run after the merge reuses the pull request's uploads
  (ADR-0178), also those a job restored from the Mac and whatever the switch and the register say by
  then, and while they still exist does not see it.
- A proof is only as good as the head it measured, so only a head that the coordinator or the pull
  request's thread named is measured there.
- The runner measures only a tree that a commit of `dev` holds, with `origin` set to this repository,
  and its local CI starts no job unless it merges to that same tree. Measuring a pull request's head
  needs a virtual machine of its own, which the runner does not use yet. On that Mac, run `ci:local`
  only on code you would run there directly.
- Nothing compares Mac and GitHub regularly after the switch-on.

## Pull-request step parity and first failures

Actionlint, CodeQL, the workflow guard and the CLI review describe the target preflight below.
Inventory at the head of #5039. Read a row by job id, then count the workflow's
`steps` from one, including conditional and unnamed steps. The ranges cover every step of every
PR job, including each matrix leg. A job condition can still remove a leg. See
`npm run ci:local -- --list` for the current plan and the run report for actual omissions.
The [required contexts](../../CONTRIBUTING.md) are a subset. For a PR into dev, use the following
tool, version and input comparisons for **each** step in the range, applying the specific exceptions first.

| Code | Local counterpart                                                                                        | Same tool                                                | Same version                                                                        | Same input                                                                                                                       |
| ---- | -------------------------------------------------------------------------------------------------------- | -------------------------------------------------------- | ----------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| R    | `ci:local` executes the checked-in run block or supported composite, including the same matrix arguments | Yes                                                      | Same lock and governed Node for npm commands. System tools depend on image and host | Local merge candidate, equivalent files only with current base. Local event, refs, cache, history, runner and network can differ |
| A    | Local checkout, setup-node, cache, upload and download in `scripts/lib/ci-local/actions.mjs`             | Substitute                                               | No action binary. Prepared dependency image uses the lock                           | Local Git and artifacts, no hosted proof or service state                                                                        |
| G    | GitHub event, permissions, proof, results, attestation, token, hosted action or service                  | No local verdict                                         | No                                                                                  | No                                                                                                                               |
| W    | Windows runner commands                                                                                  | Same repository commands on a matching Windows host only | Host dependent                                                                      | Neither the Mac nor Linux reproduces that host                                                                                   |
| M    | Native runner or matrix                                                                                  | R on supported legs, W on Windows                        | CPU and installed system tools can differ                                           | Native file system, sandbox and timing can differ                                                                                |
| S    | Local SonarQube via `npm run gates:sonar` and the local new-code coverage calculation                    | Partial                                                  | Local plugins can differ from Cloud                                                 | Changed source and local coverage, separate quality profile and baseline                                                         |

Every range below inherits A for every occurrence of the six supported action names above
(including cache/restore). Other published actions inherit G. Repository shell and composite steps
inherit R only where the local runner understands their settings and inputs. A skipped prerequisite,
unsupported expression or unsupported action input removes parity from its consumers. The local
runner reports these as unchecked. Run `npm run check:before-push -- --list` for the smaller checkout
plan, including each extracted command and reason for omission. It uses HEAD against the merge base.

| [ci.yml](../../.github/workflows/ci.yml) job              | Steps and exceptions                                                                                                                                                    |
| --------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| protected-branch-gate                                     | 1 G                                                                                                                                                                     |
| change-scope                                              | 1–12 R, 5, 9 and 10 G for candidate fetch and reproduction metadata                                                                                                     |
| verified-tree                                             | 1–8 R, 4–8 G for hosted proofs and reuse decisions. Local jobs measure again                                                                                            |
| measurement-records                                       | 1–11 R, 7–9 push only, 3 depends on merge identity                                                                                                                      |
| semantic-duplication, repository-lint, sonar-rules-engine | 1–6 R each, including lint shards and full rule scan                                                                                                                    |
| secret-scan                                               | 1–8 R. Quick scan also uses the pinned Gitleaks and checks history and squash                                                                                           |
| core-quality                                              | 1–39 R, including repository gates and generation. Runner enforcement and timed measurements depend on host                                                             |
| sonar-early                                               | 1–7 R, 8 S                                                                                                                                                              |
| mac-coverage, mac-smoke-proof, mac-proof                  | 1–2 G each for the proof, measure locally without reuse                                                                                                                 |
| coverage-first                                            | 1 R                                                                                                                                                                     |
| coverage-packages, coverage-ui                            | 1–15 R each, hosted proof restoration G, run fresh shards                                                                                                               |
| coverage-scripts                                          | 1–16 R, same proof exception                                                                                                                                            |
| coverage-sonar                                            | 1–37 R, 7 and 9 G for hosted failures and job outcomes, 20–22 need shard evidence, 27–28 R, 29–36 use S for analysis and G for Cloud evidence, 37 push or dispatch only |
| portable-secure-read                                      | 1–14 M, 1 and 3–4 G, 9 W                                                                                                                                                |
| hotfix-lane                                               | 1–12 R when selected, admission depends on event                                                                                                                        |
| plan-checks                                               | 1–11 R, 6 and 8 G for hosted shard disposition and proof                                                                                                                |
| ci                                                        | 1 G, aggregate of required outcomes                                                                                                                                     |
| build-scan-sbom-smoke                                     | 1–34 R, including static export and install smoke. Registry audit uses live data. The initial page ceiling stays 349184 B                                               |
| cross-platform-smoke                                      | 1–35 M, 2–3 G, 16 and Windows-specific legs W                                                                                                                           |
| firefox-smoke, webkit-smoke                               | 1–11 R each, both shards per engine                                                                                                                                     |
| ui                                                        | 1–21 R, 1 and 19 G, 17–18 and 20 push only. Chromium smoke at 15                                                                                                        |
| ui-journeys                                               | 1–15 R, 1 G                                                                                                                                                             |
| sbom-provenance                                           | Push only, 1–6 G for hosted artifact provenance                                                                                                                         |

| Other workflow and job                                                                                                                                                                                                                                                                                            | Steps and exceptions                                                                                                                                                                                                                                                                                              |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [workflow-hygiene](../../.github/workflows/workflow-hygiene.yml)                                                                                                                                                                                                                                                  | 1 A, 2–3 actionlint 1.7.12 on all workflow yml files (Linux download digest in CI, local binary version check), 4 R SHA grep, 5–6 R anchors and branch parity, 7 zizmor 1.26.1 with the same config offline (network audits differ), 8 G OSV v2.7.1 action and live database, 9–10 G event text and measured base |
| [codeql](../../.github/workflows/codeql.yml) Analyze                                                                                                                                                                                                                                                              | 1 A, 2–3 init and analyze v4.39.7 for actions and javascript-typescript, build mode none, default suite. Local CLI database and default queries cover source. Action version alone does not establish CLI or pack equality. GitHub compares alerts with its own baseline                                          |
| [dependency-review](../../.github/workflows/dependency-review.yml) dependency-review                                                                                                                                                                                                                              | 1 A, 2 R reviewed licenses, 3 G dependency graph diff v5.0.1                                                                                                                                                                                                                                                      |
| [main-promotion](../../.github/workflows/main-promotion.yml) only-dev-may-merge-to-main                                                                                                                                                                                                                           | PRs into main only, 1 G source repository and branch                                                                                                                                                                                                                                                              |
| [portable-assets](../../.github/workflows/portable-assets.yml), [windows-governed-checks](../../.github/workflows/windows-governed-checks.yml), [windows-native-toolchain](../../.github/workflows/windows-native-toolchain.yml), [workbench-journeys](../../.github/workflows/workbench-journeys.yml) input-plan | 1–5 R each, 4–5 G for the hosted merge ref and token                                                                                                                                                                                                                                                              |
| portable-assets release-files                                                                                                                                                                                                                                                                                     | 1–9 R, 4–9 G, depend on the workflow token, artifacts, attestation and prior hosted review                                                                                                                                                                                                                        |
| portable-assets attest-release-files, attest-npm-root                                                                                                                                                                                                                                                             | 1–9 and 1–6 respectively, R preparation and G attestation                                                                                                                                                                                                                                                         |
| portable-assets stage, stage-npm-root                                                                                                                                                                                                                                                                             | 1–21 M and 1–10 R respectively. Windows toolchain W, PR artifact identities G                                                                                                                                                                                                                                     |
| windows-governed-checks governed-checks, windows-native-toolchain verify                                                                                                                                                                                                                                          | 1–8 and 1–9 W respectively                                                                                                                                                                                                                                                                                        |
| workbench-journeys publish, review, code-task                                                                                                                                                                                                                                                                     | 1–9, 1–11 and 1–14 R respectively, including browser setup and each selected journey                                                                                                                                                                                                                              |
| [coding-workbench-customer-shape](../../.github/workflows/coding-workbench-customer-shape.yml) pr-status                                                                                                                                                                                                          | 1 R informational shell step. Published qualification runs on other events                                                                                                                                                                                                                                        |
| SonarCloud Code Analysis                                                                                                                                                                                                                                                                                          | S plus the local workflow checkout guard for githubactions:S7631. Local SonarJS misses Actions, PowerShell, shell and Compose. Cloud profile, evidence and final verdict G                                                                                                                                        |
| Socket Security project report and PR alerts                                                                                                                                                                                                                                                                      | G, hosted dependency data and policy. Local lockfile, license and supply-chain checks cover only part                                                                                                                                                                                                             |
| CodeRabbit reviews and conversations                                                                                                                                                                                                                                                                              | Local CLI on approved content of the exact diff, human verdict per finding. Hosted context, model, quota and responses may differ. Conversation resolution G                                                                                                                                                      |

The PR trigger files also contain jobs for other events. The portable rehearsal, secure-read
harness, release inputs and assembly, nightly Windows selection and the published or qualification
jobs of customer shape have no PR step to run. The job-level conditions in the linked workflows
decide this before checkout.

### Four pull requests used as regression cases

The head links open the checks at the measured revision. The entries cover failed checks and their
dependent reds. A cancellation can make the aggregate red even when its preceding steps passed.

| Pull request and head                                                                                                                                                                       | Red result and local reproduction                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [5033, 5b7a233a](https://github.com/oscharko-dev/Keiko/pull/5033/checks?sha=5b7a233a5dd75346e13c5ffeb4d4401e7b911e18)                                                                       | ui, Firefox and WebKit shard 1, then ci. Git window axe label mismatch in both themes. Run the three `test:e2e:smoke` scripts in workflow order, including Firefox and WebKit                                                                                                                                                                                                                                                                                                          |
| [5033, 524d6531](https://github.com/oscharko-dev/Keiko/pull/5033/checks?sha=524d653127fd0ddde265830d994ad6a513cce1ed)                                                                       | Package coverage 2/6, missing suite in Coverage and SonarCloud, then ci. Run `npm run test:coverage:packages:shard -- --shard=2/6`. The catalog digest contained the fixture sentinel in `codingRuntimeHistory.test.ts`                                                                                                                                                                                                                                                                |
| [5034, 357cfd78](https://github.com/oscharko-dev/Keiko/pull/5034/checks?sha=357cfd787ac1ce2dc33239d7aab94b133a7c21dd)                                                                       | ci aggregation while Coverage and SonarCloud was cancelled. No failed source check in that snapshot. Only hosted job settlement can predict this verdict                                                                                                                                                                                                                                                                                                                               |
| [5038, a164f581](https://github.com/oscharko-dev/Keiko/pull/5038) and [fca61c56](https://github.com/oscharko-dev/Keiko/pull/5038/checks?sha=fca61c568bed10f6d612313e966a589021c8d175)       | ui release smoke, then ci on both. Run `npm run test:e2e:smoke` including design-system references. The author also reports the scripts coverage failure on the first head, reproduced by `npm run test:coverage:scripts` against the customer-shape evidence list. The public job snapshot marks that shard cancelled. The final head added the missing surface and token entries                                                                                                     |
| [5039, 44914559](https://github.com/oscharko-dev/Keiko/pull/5039/checks?sha=4491455935bb6bc36bee48671d4fe80e65c2e87b)                                                                       | Workflow hygiene failed on the two workflow_run triggers in release alignment and customer shape. Run pinned zizmor with the candidate's anchors. SonarCloud, Coverage and SonarCloud and ci failed on the three explicit checkout refs in customer shape (141, 179, 365). Run the workflow guard on the entire file. CodeQL flagged incomplete URL substring sanitization in `scripts/__tests__/release-publish-pipeline.test.mjs`. Analyze the entire JS/TS database including tests |
| [5033](https://github.com/oscharko-dev/Keiko/pull/5033/files), [5034](https://github.com/oscharko-dev/Keiko/pull/5034/files), [5039](https://github.com/oscharko-dev/Keiko/pull/5039/files) | CodeRabbit comments on two UI files, five CI and documentation files and two rounds on the release package respectively. Demand CLI coverage and dispositions on every revised head, including the final test and document correction. No inline review found for 5038. A fresh review cannot guarantee identical findings                                                                                                                                                             |

The old hook ran generated-file verification and SonarJS only. The quick check already read the
zizmor pin after the first repair in #5039, but an optional hook never demanded that run. Neither
path required the browser smokes, CodeQL or a completed CLI review. Even a perfect local record
can only attest to locally measurable inputs. Later base changes, remote service state, cancellations
and new reviewer judgments remain possible.
