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

`npm run check:before-push` runs the repository checks of the same workflows without containers or lint, and
the tests that only read the repository, in this checkout. On a 16-core Mac a run took 11.5 minutes and its
first stage was done after 7. Those are the test files in
`scripts/__tests__`, `tests/architecture`, `tests/design-system`, `tests/qa` and `tests/scripts` that
themselves import no socket module and start no program but Git (a helper they import may), so a new guard
is included by itself, and every test file whose head says `// quick-check: guard`, which a guard does that
needs a program or lives in a package. The guards of `keiko-ui` are not among them. As on a runner, these tests
see `CI=true` and `GITHUB_ACTIONS=true`. On Windows these tests are listed as not checked: they are not proven there. It builds the packages and the UI once, because evidence such as
the editor release evidence can only be judged on a fresh build. It finds stale generated files, stale
evidence, type errors and SonarJS findings. `-- --list` shows what it runs and what it leaves out, with the
reason. A command added to a step of a Linux job is included without a change here when its name says that it
is a check: `npm run check:…`, `verify:…`, `typecheck`, `format:check` or `node scripts/check-…`. Commands of
macOS and Windows jobs and of repository actions are not read. Coverage, package surface and quality
measurements, and checks that need a token, stay out; `-- --list` names each. Commit first: it refuses uncommitted
work, because that is not what you push. It runs in two stages: first what has turned pull requests red,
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
- **`PULL_REQUEST_ONLY_COMMANDS`**: checks of what exists only on GitHub once the pull request does: its
  title and text, and the CI runs recorded for it.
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
