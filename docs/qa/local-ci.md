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

`npm run check:before-push` runs the repository checks of the same workflows without containers or lint, and
the tests that only read the repository, in this checkout. On a 16-core Mac a run took 11.5 minutes and its
first stage was done after 7. Those are the test files in
`scripts/__tests__`, `tests/architecture`, `tests/design-system`, `tests/qa` and `tests/scripts` that
themselves import no socket module and start no program but Git (a helper they import may), so a new guard
is included by itself, and every test file whose head says `// quick-check: guard`, which a guard does that
needs a program or lives in a package. The guards of `keiko-ui` are not among them. On Windows these tests are listed as not checked: they are not proven there. It builds the packages and the UI once, because evidence such as
the editor release evidence can only be judged on a fresh build. It finds stale generated files, stale
evidence, type errors and SonarJS findings. `-- --list` shows what it runs and what it leaves out, with the
reason. A command added to a step of a Linux job is included without a change here when its name says that it
is a check: `npm run check:…`, `verify:…`, `typecheck`, `format:check` or `node scripts/check-…`. Commands of
macOS and Windows jobs and of repository actions are not read. Coverage, package surface and quality
measurements, and checks that need a token, stay out; `-- --list` names each. Commit first: it refuses uncommitted
work, because that is not what you push. It starts no git filter, so a file that a filter such as LFS rewrote
and that was touched since can count as changed; `git add` it again. It runs in two stages: first what has turned pull requests red,
then the slow checks that have not (formatting, the Activity Log, the supply chain, the native type check).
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

## Signed proofs from the project's Mac (built, switched off)

One required check, `Portable secure-read smoke (macos-arm64)`, can be answered by the project's own
Mac. With a valid proof the job's leg keeps its name, runs on a Linux runner and only says that it was
proven; no macOS runner is requested. Without one it runs on GitHub as always. It is off: the
repository variable `KEIKO_MAC_PROOF` is not `on`, and [`docs/qa/mac-proof.json`](mac-proof.json)
registers no signing key.

```bash
node scripts/run-mac-proof.mjs --head <commit> --vm <base VM folder> --vmtool <program> \
  --ssh-key <key of the VM> --key <signing key>
```

Every path the command takes (`--vm`, `--vmtool`, `--ssh-key`, `--key`, `--out`) must lie inside
the working directory, the home folder or the temporary folder, after links are followed.

Sign from a clean checkout of the current `dev`, best a clone used for nothing else: the command
refuses any other. It takes nothing from the checkout's installed packages: the one parser it needs is
downloaded as `dev`'s lockfile pins it and checked against that digest. It starts no VM while one of
an earlier run is still running, and none for a `release/`, `hotfix/` or `dependabot/` head. The
proof has to exist when the pull request's run starts, so push the commit to a
branch of its own first, prove it, and then push it to the pull request's branch.

The command clones the base VM, fetches `dev` and the head from the public repository inside it, and
runs the job's steps one after another over SSH, with the pinned Node.js and only the variables of the
job. The host reads every exit status itself; no file the VM writes says what was checked. A green run
is signed for the tree of head merged onto `dev` and for the digest of the job's definition, and
published as a ref of its own (`refs/mac-proofs/<tree>/<check>`). The clone is removed. With
`--no-sign` instead of `--key` the check only runs and reports, also against an older `dev` commit
named with `--base`; that compares it with a run GitHub has already judged. Such a run takes the
register from the checkout, so a new check can be tried before `dev` has it.

While the variable is `on`, the workflow `Mac proof comparison` runs the same commands on a hosted
Mac after a merge into `dev` (a newer merge supersedes the run) and once a night for that night's
`dev`. No check requires it and it alerts nobody by itself. When it is red for a tree a proof called
green, set `KEIKO_MAC_PROOF` to `off`.

A check is calibrated only when it can also go red. `--red-control`, only with `--no-sign`, applies the
check's registered damage (`docs/qa/mac-proof-controls/<check>.patch`) in the guest, right before the step
the register names for it. Exit 0 means that exactly this step failed and printed the registered reason.
A step that stays green or fails otherwise is a failed control (exit 1); a patch that no longer applies or
changes nothing, and a run that fails earlier, check nothing (exit 2). The result reads `control-red` or
`control-failed`, never `success`. A control counts only together with a green run of the same tree:
without that run, the step could have failed for this reason before the damage.

The job `mac-proof` of `ci.yml` asks which checks are proven:

- It runs the verifier and reads the register and the workflow as `dev` has them at that moment, so a
  pull request cannot bring its own, and taking a key or a check off `dev` counts at once.
- Nothing of the pull request runs in it: no setup action that starts tools inside the checkout and no
  script of its tree. The verifier runs on the Node.js of the runner image.
- A job that did not succeed covers nothing.
- It runs only for pull requests into `dev` from branches of this repository, never for a fork or for a
  `release/`, `hotfix/` or `dependabot/` branch. The tag and publish workflows run their own jobs
  and never read a proof, but they rely on the `dev` run of the tagged commit, which may reuse the
  pull request's evidence. A pull request that changes the version
  in `package.json` is a release and uses no proof, whatever its branch is called. A pull request
  merged after it, before that version is published, may use one, and its `dev` commit can be the
  one that is tagged: the release then rests on the proof for the typecheck and the source
  qualification, and runs its own secure-read harness on what it ships.
- A proof counts only for the same tree, when `ci.yml` of the merge commit equals `dev`'s byte for
  byte, for 24 hours, and when no file of the verification itself changed. What the job runs from the
  tree is the code under test, as on a hosted runner.
- Anything missing, different, old or unreadable covers nothing.

What stays open:

- The Mac signs what it observed. Whoever controls that account can sign anything, so only a head that
  the coordinator or the pull request's thread named is proven there.
- The VM has the network access of the Mac's NAT: code in it can reach services the Mac or the local
  network offers.
- The workflow is the pull request's own, as for every check of `ci.yml`: a change that removes a job
  or forges its answer is not stopped by the proof, only by the review of `ci.yml`.
- The guest runs macOS 27, GitHub's runner macOS 26. Each proof states the guest's versions.
- The `dev` run after the merge reuses the pull request's result for the identical tree (ADR-0178),
  and with it a proof.

## Coverage jobs proven while GitHub runs (built, switched off)

The ten coverage jobs behind the required `ci` check (six package shards, three script shards and
`keiko-ui`) can be measured by the project's own Mac, in the Linux containers of `ci:local`, while the
pull request's run does everything else. A proven job keeps its name, puts the Mac's files where it
would have written them, checks every digest and uploads them as always. `Coverage and SonarCloud` then
merges and judges them as if they had been measured there: the floors, the 85 % and SonarCloud stay on
GitHub. It is off: the repository variable `KEIKO_MAC_COVERAGE` is not `on`, no signing key is
registered, and the comparison below is still open.

```bash
node scripts/run-mac-coverage-proof.mjs --head <commit> --key <signing key>
```

Sign from a clean checkout of the current `dev` with its packages installed (`npm ci --ignore-scripts`)
and Docker running as described above; unlike the secure-read command it uses them. The head must be the
tip of a branch of this repository: push it to a branch of its own, start the command, and push it to the
pull request's branch once the command says that the claim is out. A job that finds no claim at its first
look ends, and GitHub measures everything.

1. The command publishes a signed claim for the tree of head merged onto `dev` and renews it every
   minute. A claim promises six minutes. It reads only `ci.yml` of the change and runs its jobs only in
   containers, never on the Mac itself, where the key is. The jobs run in the usual work directory of
   `ci:local`, so only one run of either goes at a time.
2. The job `Mac coverage proof` looks every 15 seconds. It waits only while such a claim holds, and
   starts no new wait after 38 minutes. Without a claim it ends at once. A Mac that dies costs up to six
   minutes more. The Mac publishes all proofs together, after its last job.
3. The results travel through Git, as packed files under `refs/mac-coverage-files/<day>/`. A signed run
   removes those of three or more days ago; `scripts/lib/mac-proof/pack.mjs` says how they are packed.
4. The signed statement under `refs/mac-coverage/<tree>/<check>` names the tree, the definition of the
   job, the tests the change selects, the processor, each step's result and the digest of each file.
   Signatures of the secure-read proof above are not accepted here, nor the other way round.
5. A coverage job restores the files only when its proof was accepted and carries every file the job
   uploads. When that fails, a digest does not fit or the files cannot be fetched, it measures itself.

The conditions of the secure-read proof hold here too: `dev`'s verifier, register and workflow, the same
tree, 24 hours, no fork, no release, no `hotfix/` or `dependabot/` branch, no change of the verification
itself. That includes `ci-local` and its image, because they decide what a container run means. A job that
is red on the Mac is not a verdict: GitHub runs it. While `KEIKO_CI_FULL_TESTS` is set, a change for
which `ci:local` would select only some packages gets no accepted proof, so do not start the Mac for it.

Before the variable is set, one run of the Mac is compared with GitHub's for the same tree, and the red
control has to go red. GitHub keeps its uploads for one day; fetch them in time with
`gh run download <run> --dir <folder>`.

```bash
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
compared tree as `calibration.tree` in the `coverage.history` of [`mac-proof.json`](mac-proof.json). A
public key goes into `signers` only once the secure-read check and the coverage jobs are both calibrated,
because both accept the same keys. Then set `KEIKO_MAC_COVERAGE` to `on`; `off` stops it for new runs.

What stays open:

- The Mac's containers are arm64, GitHub's runners x64. A test that fails only on x64 is seen when a job
  measures on GitHub: in every release pull request except a hotfix, which runs no coverage job. The
  `dev` run after the merge reuses the pull request's uploads (ADR-0178) and, while they still exist,
  does not see it.
- The step results and files are written inside the containers, where the change's code has `sudo`. A
  head's own code can forge them, so only a head that the coordinator or the pull request's thread named
  is measured there.
- The containers of all runs share one cache volume for npm and USearch. npm checks its contents against
  the lockfile, USearch against a pinned digest.
- The coverage jobs prepare Keiko's sandbox, so their containers have `sudo` and run without Docker's
  system-call and `/proc` restrictions. Code with those rights may reach Docker's virtual machine, which
  on a Mac shares the home folders by default, and the signing key lies on that Mac. Check what Docker
  shares and keep the key outside of it, before the first signed run. Containers can also reach services
  the Mac offers.
- Nothing compares Mac and GitHub regularly after the switch-on.
