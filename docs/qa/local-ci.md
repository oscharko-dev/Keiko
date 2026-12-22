# The pull-request CI on your own machine

`npm run ci:local` runs the jobs a pull request would start, on your machine, before you push. It
answers "will this pull request be green?" for everything a Mac with Docker can check, and it names
what it could not check. The required checks on GitHub still decide.

## Why

Between 2026-12-20 and 2026-12-22, 22 of 39 completed pull-request runs of `ci.yml` were red, at a
median of 49 minutes per run. In 13 of the 22 a deterministic Linux job failed, which this command
reproduces before the push.

## Usage

```bash
npm run ci:local                                # every job this machine can run
npm run ci:local -- --list                      # the plan, without running anything
npm run ci:local -- --job "Core" --job "ui"     # only jobs whose name contains the text
npm run ci:local -- --base <commit>             # another base than origin/dev
npm run ci:local -- --max-parallel 2            # fewer jobs at once
```

You need Docker with at least 16 GB of memory and, for the macOS jobs, an Apple silicon Mac with the
exact Node.js version CI pins. Commit first: the run checks the committed `HEAD`, merged into the
base, exactly as GitHub builds the merge candidate. Nothing has to be pushed, and your repository
is only read.

| Exit | Meaning                                                               |
| ---: | --------------------------------------------------------------------- |
|    0 | Every check that ran here passed. Read the `NOT CHECKED` list.        |
|    1 | A check failed. The report names the job, the step and the log.       |
|    2 | The run could not be carried out: no Docker, a conflict, a dirty tree |

The headline says `PASSED: every job` only when nothing was left unchecked. Otherwise it says
`PASSED HERE, BUT NOT COMPLETE`.

## Where the checks come from

There is no list of checks. The command parses every workflow with a `pull_request` trigger from the
merge candidate, evaluates its path filters, conditions, matrices and expressions, and executes the
steps. A new job or step in a workflow is part of the next local run without a change here. The scope
jobs run first and select the rest, as on GitHub.

An expression, action, input or shell the command does not know is reported as not checked. It is
never skipped silently and never counted as passed. `scripts/lib/ci-local/plan.mjs` holds the only
special cases, each with its reason:

- **`X64_ONLY_LEGS`**: jobs whose subject is an x64 binary. They run only where containers are x64.
- **`DECLARED_STEPS`**: the question whether GitHub already proved this tree. A local run always
  measures, so the answer is no.
- **`STAND_INS`**: a repository command that answers part of a step only GitHub can run. Today that is
  the new-code coverage condition in place of the SonarCloud analysis.

## Where the jobs run

- **Linux jobs** run in a container with the Ubuntu release of `ubuntu-latest`, the `runner` account,
  4 processors and 16 GB. The memory limit matters: V8 sizes its heap from it, and with less than
  15 GB the heap limit falls from 8 GB to 2 GB.
- **macOS jobs** for Apple silicon run directly on the Mac, in their own workspace, home directory and
  environment. Your tokens, shell settings and keychain are not passed on.
- **Dependencies** are installed once per lockfile into an image that all Linux jobs share.
- **No folder of your machine is mounted** into a container. The candidate lives in a Docker volume,
  so a container holds no file of the host open.

Another job starts only while the processors are less than 70 % busy, the previous job has had 20
seconds to settle, and memory allows a further 16 GB. The report shows the peak of processors, memory
and open files.

## What it cannot check

- Windows and Intel Mac jobs, and Linux x64 binaries on Apple silicon.
- macOS jobs that need administrator rights.
- Steps that need a secret or the workflow token: the SonarCloud analysis, attestations, dependency
  review. Run `npm run gates:sonar` as well ([`local-sonar.md`](local-sonar.md)); CodeQL runs only on
  GitHub.
- The aggregate `ci` job, because it judges jobs that did not run here.

**arm64 instead of x64.** On a Mac the Linux containers are arm64, and GitHub's runners are x64. Native
modules, browser builds and timing-sensitive tests can differ. A Linux job that passes here and fails
there for that reason is a finding about the job or the product, not noise.

The hosted image also carries software this image does not. A job that relies on it fails here first.
Install the tool in the workflow step, or in `docker/gates/ci-runner.Dockerfile` when it belongs to the
runner.

## What it leaves behind

Each run writes its logs and `result.json` to `~/keiko-ci-local/run-*`. It removes its containers and
volumes at the end and on Ctrl-C. The volume `keiko-ci-cache` and the newest images of `keiko-ci-runner` and
`keiko-ci-deps` (about 3.5 GB each) stay for the next run. To remove them:

```bash
docker image ls --filter reference='keiko-ci-*' --quiet | xargs docker image rm
docker volume rm keiko-ci-cache
```

## Proving the command itself

A green answer is worth something only if the command turns red when CI does. After a change to it, run
it on one commit that was green on GitHub and one that was red, from a worktree at that commit with
`--base` set to the base of that run. The red one must fail in the same job for the same reason.
