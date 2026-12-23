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
```

You need Docker with at least 16 GB of memory and, for the macOS jobs, an Apple silicon Mac. The command
itself runs on any Node.js version this repository supports. Only one run at a time uses a work
directory; a second one is refused. Commit first: the run checks the committed `HEAD` merged into the
current `dev`, as GitHub builds the merge candidate, and refuses an outdated `origin/dev`. Nothing has
to be pushed, and your repository is only read.

**Run it only on code you trust.** The macOS jobs execute the branch's code as your user, as
`npm test` does. The Linux containers give a clean environment, not protection from the branch: the
jobs have `sudo` there, and those that prepare Keiko's sandbox run without Docker's default system-call
and `/proc` restrictions. On a Mac that reaches only Docker's virtual machine. On a Linux host it
reaches the host's kernel settings, so use a virtual machine there.

The base is `dev` of the remote named `origin`. In a fork, point `origin` at this repository or name
the base with `--base`.

| Exit | Meaning                                                               |
| ---: | --------------------------------------------------------------------- |
|    0 | Every check that ran here passed. Read the `NOT CHECKED` list.        |
|    1 | A check failed. The report names the job, the step and the log.       |
|    2 | Nothing was checked: no Docker, a conflict, a dirty tree, no such job |

The headline says `PASSED: every job` only when nothing was left unchecked. Otherwise it says
`PASSED HERE, BUT NOT COMPLETE`. A job with a step that could not be answered is listed under `PARTLY
CHECKED`, never under `PASSED`. A job whose condition is false is listed under `SKIPPED`, so every job of
the triggered workflows is accounted for. With `--job`, the jobs left out are one line with their number.

## The quick check

`npm run check:before-push` runs in this checkout the repository checks of the same workflows that need
no container, except lint, then their secret scan and the tests that only read the repository. On a
16-core Mac a run takes a quarter of an hour or more. Those are the test files in
`scripts/__tests__`, `tests/architecture`, `tests/design-system`, `tests/qa` and `tests/scripts` that
themselves import no socket module and start no program but Git (a helper they import may), so a new guard
is included by itself, and every test file whose head says `// quick-check: guard`, which a guard does that
needs a program or lives in a package. The guards of `keiko-ui` are not among them. On Windows these tests are listed as not checked: they are not proven there. It builds the packages and the UI once, because evidence such as
the editor release evidence can only be judged on a fresh build. It finds stale generated files, stale
evidence, type errors and SonarJS findings. `-- --list` shows what it runs and what it leaves out, with the
reason. A command added to a step of a Linux job is included without a change here when its name says that it
is a check: `npm run check:…`, `verify:…`, `typecheck`, `format:check` or `node scripts/check-…`. Commands of
macOS and Windows jobs and of repository actions are not read. Coverage, package surface, the latency
and scale checks and checks that need a token stay out; `-- --list` names each. The context quality check
holds time limits of its own, so it runs with nothing beside it. The secret scan is the job
`secret-scan` of `ci.yml`: the same Gitleaks release, `.gitleaks.toml` and both scans, over the branch's
commits and over the one commit a squash merge would add, in a fresh checkout with none of your Git
settings. Its archive is downloaded once, checked against the pinned SHA-256 and kept in
`~/.cache/keiko/gitleaks`. A scan that cannot run, reports an error or reads fewer commits than add
text is red, and so is a shallow clone, which may lack history the job scans. Commit first: it refuses uncommitted
work, because that is not what you push. It runs in two stages: first what has turned pull requests red,
then the slow checks that have not (formatting, the supply chain, the native type check).
After the first stage it says what is red and what is still unchecked. The result covers your branch as it is, so fetch and merge `dev`
first; the command warns when the fetched `dev` has commits the branch lacks.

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

All job containers together are bound to the same processors, 12 of 16 on a large machine. The rest of 90 % is
for what no container limit holds: the macOS jobs, the container engine and other work; building the images and
the one install before the jobs are not bound either. A job normally needs far less than its 16 GB. Each green Linux job records
the most memory it used, and later runs keep that much free for it, with a quarter on top and 4 GB at least. A macOS
job, a Linux job without a green run on this machine, or one that last ended without an answer, counts with 16 GB. A run you stop records nothing. Another job starts only while the
Linux jobs fit into 90 % of Docker's memory, its own need is available on the machine on top of a 10 %
reserve, the processors are less than 70 % busy, and the previous job has had 20 seconds to settle. So the
first run is the slowest. The report shows the peak of processors, memory and open files, and `result.json`
the memory and processor seconds of each Linux job.

## What it cannot check

- Windows and Intel Mac jobs, and jobs whose subject is a Linux x64 binary on Apple silicon.
- Published actions other than checkout, Node.js, cache and artifacts, among them zizmor, the OSV scanner
  and CodeQL.
- macOS jobs that need administrator rights.
- Steps that need a secret or the workflow token: the SonarCloud analysis, attestations, dependency
  review. Run `npm run gates:sonar` as well ([`local-sonar.md`](local-sonar.md)).
- The aggregate `ci` job, because it judges jobs that did not run here.
- Repository variables. They read as empty here. While `KEIKO_CI_FULL_TESTS` is set on GitHub, the pull
  request runs every test and this command only those the change selects.

**arm64 instead of x64.** On an Apple silicon Mac the Linux containers are arm64, and GitHub's runners are x64. Native
modules, browser builds and timing-sensitive tests can differ. A Linux job that passes here and fails
there for that reason is a finding about the job or the product, not noise.

The editor release evidence records compressed sizes, and the same file compresses to another size on
another processor. The evidence is measured on Linux x64. Elsewhere `check-editor-evidence-origin.mjs`
compares the built files and the budgets instead, and refuses evidence with exactly the sizes this
machine measures. Only GitHub proves the compressed sizes.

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

One required check, `Portable secure-read smoke (macos-arm64)`, is answered by the project's own Mac.
The job's leg keeps its name, runs on a Linux runner and passes only with a signed proof for this exact
tree. On a pull request it is red at once without one; no macOS runner is requested or waited for. The
push run of `dev` asks again, and without a proof that counts then, a hosted Mac does the check. A proof that stops
counting between that question and the leg's own turns the leg red; "Re-run all jobs" asks anew. Keys, checks and
calibrations are in [`docs/qa/mac-proof.json`](mac-proof.json). The repository variable
`KEIKO_MAC_PROOF=off` puts the leg back on a hosted Mac, after "Re-run all jobs": a re-run of failed
jobs keeps who answers.

The leg stays on a hosted Mac where no proof could count: a pull request from a fork or a Dependabot
branch, whose code must not run on our Mac; one that touches the check or its verification; and the
nightly and dispatched runs.

```bash
node scripts/run-mac-proof.mjs --head <commit> --vm <base VM folder> --vmtool <program> \
  --ssh-key <key of the VM> --key <signing key>
```

The command needs a macOS VM it can clone:

- `--vmtool` is a program that boots a VM folder when called as `run <folder>` and gives its network
  card the address in the variable `VM_MAC`. It runs, with those words still in its command line, as
  long as the VM does, and ends the VM on `SIGTERM`. The DHCP server of the Mac then lists the
  address in `/var/db/dhcpd_leases`.
- The guest runs the macOS the register names, has the Command Line Tools and has a user `ci` who
  accepts `--ssh-key` over SSH.

Without these the command answers `NOT CHECKED` and publishes nothing.

Every path the command takes (`--vm`, `--vmtool`, `--ssh-key`, `--key`, `--out`) must lie inside
the working directory, the home folder or the temporary folder, after links are followed.

Sign from a clean checkout of the current `dev`, best a clone used for nothing else: the command
refuses any other. It takes nothing from the checkout's installed packages: the one parser it needs is
downloaded as `dev`'s lockfile pins it and checked against that digest. It starts no VM while one of
an earlier run is still running, and none for a `dependabot/` head. To have the pull request's run
green at once, push the commit to a branch of its own first, prove it, and then push it to the pull
request's branch. A proof made later counts too, as long as `dev` has not moved since the run started:
re-run the failed job. Once it has, update the branch, which starts a new run.

For the push run of `dev` give the commit of that run as `--head`. A commit `dev` holds is proven as
its own change on the commit before it, also after `dev` has moved on, as long as `ci.yml` is still
the one that commit has. Once `ci.yml` of `dev` differs, no proof can count for that run: "Re-run all
jobs" moves its leg to a hosted Mac.

The command clones the base VM, fetches `dev` and the head from the public repository inside it, and
runs the job's steps one after another over SSH, with the pinned Node.js and only the variables of the
job. The host reads every exit status itself; no file the VM writes says what was checked. A green run
is signed for the tree of head merged onto `dev` and for the digest of the job's definition, and
published as a ref of its own (`refs/mac-proofs/<tree>/<check>`). The clone is removed. With
`--no-sign` instead of `--key` the check only runs and reports, also against an older `dev` commit
named with `--base`; that compares it with a run GitHub has already judged. Such a run takes the
register from the checkout, so a new check can be tried before `dev` has it.

No run is added on GitHub to compare: the green run and the red control below are what the proof
rests on. The nightly full run of `ci.yml` uses no proof, so it runs the leg on a hosted Mac for the
`dev` of that night. When it contradicts a proof, set `KEIKO_MAC_PROOF` to `off`.

A check is calibrated only when it can also go red. `--red-control`, only with `--no-sign`, applies the
check's registered damage (`docs/qa/mac-proof-controls/<check>.patch`) in the guest, right before the step
the register names for it. Exit 0 means that exactly this step failed and printed the registered reason.
A step that stays green or fails otherwise is a failed control (exit 1); a patch that no longer applies or
changes nothing, and a run that fails earlier, check nothing (exit 2). The result reads `control-red` or
`control-failed`, never `success`. A control counts only together with a green run of the same tree:
without that run, the step could have failed for this reason before the damage.

The job `mac-proof` of `ci.yml` decides who answers the leg, and the leg then asks for the proof:

- Both run the verifier and read the register and the workflow as `dev` has them at that moment, so a
  pull request cannot bring its own, and taking a key or a check off `dev` counts at once.
- Nothing of the pull request runs for this: no setup action that starts tools inside the checkout and
  no script of its tree. The verifier runs on the Node.js of the runner image.
- `mac-proof` hands the leg to our Mac when a proof could count: a pull request into `dev` from a
  branch of this repository that is no Dependabot branch. The push run of `dev` hands it over only
  while a signed proof counts at that moment, unless it reuses a result of a hosted Mac. A release is
  included. If it cannot tell, for example while `dev` has no verifier yet, the leg runs on a hosted
  Mac.
- A push run of `dev` judges what `dev` already holds, so there a change to the verification is
  answered under its own rules, and only for one commit on the previous `dev`. The same tree as a
  proven merge needs no new proof. The tag and publish workflows run their own jobs and read no proof,
  but they rely on the `dev` run of the tagged commit.
- A proof counts only for the same tree, when `ci.yml` of the checked-out commit equals `dev`'s byte
  for byte, for 24 hours, and, for a pull request, when no file of the verification itself changed.
  What the job runs from the tree is the code under test, as on a hosted runner.
- Anything missing, different, old or unreadable covers nothing.

What stays open:

- The Mac signs what it observed. Whoever controls that account can sign anything, also for a release,
  so only a head that the coordinator or the pull request's thread named is proven there.
- The VM has the network access of the Mac's NAT: code in it can reach services the Mac or the local
  network offers.
- The workflow is the pull request's own, as for every check of `ci.yml`: a change that removes a job
  or forges its answer is not stopped by the proof, only by the review of `ci.yml`.
- The guest runs macOS 27, GitHub's runner macOS 26. Each proof states the guest's versions.
- The `dev` run after the merge reuses, for the identical tree, the successful jobs and matrix legs
  that ADR-0178 lists, also from a pull request run that failed elsewhere. A leg answered by a proof
  is not among them: it is checked against the key and the signer of that moment, and after a switch to
  `off` it runs on a hosted Mac.
