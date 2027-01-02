# Local SonarQube — run this once at the end of every pull request

```bash
npm run gates:sonar
```

**Run it once, when a pull request with code against `dev` is complete. Not "if the diff looks
risky", and not on every push** (AGENTS.md §3). The `.githooks/pre-push` hook is optional and not
meant for shared or busy machines: after `node scripts/install-git-hooks.mjs` it runs the scan on
every push and stops the push on a finding or on a scan that cannot run. The scan reads
the working tree, so the hook first refuses a push whose commit is not the checked-out `HEAD` or
whose tree holds an uncommitted or untracked change: the tree it analyzes is then exactly the commit
that leaves the machine.

Since the ADR-0131 amendment of 2026-11-21 the full SonarCloud analysis runs only after
integration, once a night on `dev` (amendment of 2026-12-23). Since the amendment of 2026-12-05 a pull request targeting
`dev` is also analysed by SonarCloud itself on its changed files, in `coverage-sonar` after the
coverage shards, and fails on a finding, on a scanner warning and on the Banking Grade gate. That job
builds the packages before it scans, as the early signal does. This command builds them only when
`keiko-contracts` is not built or the last build of this command did not finish, and never with a gates
volume,
so build first after changing or adding a package. That
answer arrives only when the coverage shards have finished; a finding this command reports costs a
minute. This scan is
not the same analyzer build as SonarCloud's and does not report scanner warnings, so a `PASS` here
does not predict the pull-request analysis for every rule.

## The early signal in pull-request CI

The `Sonar early signal` job answers minutes into a pull-request run against `dev`, instead of behind
the coverage shards (#4931). It runs the scan above with `--new-lines` and lacks SonarCloud's taint
rules (`tssecurity`, `jssecurity`) and its `githubactions`, shell and `powershelldre` rules. It is
red on a finding and says "not measured", without turning red, when the analyzer did not finish.

`npm run check:before-push` judges the shell rules `shelldre:S7688`, `S7679` and `S131` on every
changed shell script itself (`scripts/lib/shell-rules.mjs`). It names each changed script that reads
arguments or the environment and reaches files or programs: no local run measures its taint rules. That note does not turn the check red.

It asks SonarCloud nothing: an analysis without coverage is published on the pull request as passed
with 0.0 % coverage (ADR-0131, amended 2026-12-25). The job is not part of the required `ci` result
and decides nothing. For a pull request of this repository that is no hotfix, `coverage-sonar` analyses
the head with coverage and judges it. A pull request whose changed files are all excluded in
`sonar-project.properties` (a `.h` file, say) gets no SonarCloud analysis, and the nightly leaves
those files out as well. Fork and Dependabot pull requests get no SonarCloud analysis, and an
admitted hotfix skips that job; the nightly analysis of `dev` takes both.

## Why this exists — the gap it closes

`npm run check:sonar-rules` runs `eslint-plugin-sonarjs`. That plugin carries **279 rules in every
published version up to and including 4.2.0**, verified against the npm registry. The SonarJS
analyzer SonarCloud runs carries hundreds more, and the rules that have actually cost this repository
CI rounds live in that difference:

| Rule    | What it wants                                                   | In the ESLint plugin? |
| ------- | --------------------------------------------------------------- | --------------------- |
| `S7786` | `TypeError` / `RangeError`, not `Error`, after a type check     | no                    |
| `S7755` | `.at(-1)`, never `[x.length - 1]`                               | no                    |
| `S7778` | one `Array#push` with several arguments, not consecutive pushes | no                    |
| `S7776` | a `Set`, not `.includes()` on a constant array                  | no                    |

PR #3895 also encountered these rules in SonarCloud while the pinned local analyzer registered
none of them in either its JavaScript or TypeScript rule repository. All four affected product files
were correctly classified as main sources, rather than tests. Review these shapes explicitly until
the pinned local analyzer contains the rules; a clean local scan cannot check an absent rule.

PR #4288 (2026-11-10) showed the same gap for `S9381` and `S9382`: SonarCloud added them on
2026-09-29, after the then-pinned 26.7.0 image (508 TypeScript rules against SonarCloud's 552). The
pin is now 26.11.0, which carries both, and the runner selects SonarCloud's profile (below).
Verified by scanning the PR's earlier head: the local gate reports exactly the three findings
SonarCloud reported. Keep the pin current: an analyzer older than SonarCloud's is a broken
measuring instrument, not a smaller one. Compare the two rule counts after every bump.

| Cloud rule | Required shape                                         | Preserved behavior                                                                                                            |
| ---------- | ------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------- |
| `S9382`    | Check whether loop iterations are independent.         | Keep dependent retries, readiness probes and backpressure yields sequential; parallelize only independent work.               |
| `S9381`    | Flatten nested Promise handlers.                       | Retain handshake ordering and the existing rejection boundary.                                                                |
| `S7503`    | Remove async callbacks without asynchronous work.      | Return the existing Promise contract without an unnecessary async wrapper.                                                    |
| `S9027`    | Use `getBy*` queries for positive presence assertions. | Preserve Testing Library's missing-element diagnostics; retain `queryBy*` for absence assertions.                             |
| `S8784`    | Keep assertions inside a test or lifecycle hook.       | A standalone native qualification converted to `node:test` keeps its platform, input and probe assertions in the owning test. |

PR #4064 encountered 21 `S9382` findings, each reviewed against its owning source. Three loops
were independent and now run together: the approval reads of the npm runtime publisher, the
question-form listing per runtime location, and the remote instruction pulls (proven red-then-green:
an unreachable network now costs one fetch wait, not one per source). The other 18 keep their order,
and each carries an in-line `NOSONAR typescript:S9382` / `javascript:S9382` reason naming the
dependency: the sandbox member's one-question protocol, retries and kill rounds that act on the
previous answer, irreversible publishes that stop at the first failure, per-path authority checks,
the secure read helper's eight-live-read limit, a depth-first walk whose match cap depends on order,
tallies that keep the producer's order, and credential writes whose seeded count must stay exact.

PR #4056 encountered `javascript:S8784` for four module-level precondition assertions in the native
macOS test. The pinned local scan passed that source; Cloud rejected those assertions. All four
checks now execute inside the owning test, with their predicates and native probe unchanged.

PR #4046 additionally encountered S9027 in a test source. The pinned local 13.1 analyzer's rule
metadata returns `Rule not found` for `typescript:S9027`; an actual owning test and this explicit
shape review supplement the local scan until that analyzer registers it. The required Cloud
zero-unresolved-issue gate remains authoritative.

Shell rules SonarCloud runs and no local tool reproduces — check these by hand on a changed `.sh`:

| Rule             | What it wants                                      |
| ---------------- | -------------------------------------------------- |
| `shelldre:S7688` | `[[ … ]]`, never `[ … ]`                           |
| `shelldre:S7679` | bind a positional parameter to a named local first |
| `shelldre:S131`  | every `case` has a `*)` default                    |

A finding is not an instruction to remove correct ordering. SonarSource maps `S9382` to
[ESLint's `no-await-in-loop`](https://github.com/SonarSource/SonarJS/blob/master/packages/analysis/src/jsts/rules/README.md).
Its [documented exceptions](https://eslint.org/docs/latest/rules/no-await-in-loop#when-not-to-use-it)
include dependent iterations and retries. Review applicability per finding with the owning source
and regression evidence; retain necessary sequencing and record any evidenced false positive in the
analyzer. Do not replace a bounded loop with unbounded parallelism or a promise chain merely to
change its syntax. Rules, gate thresholds and the zero-unresolved requirement remain unchanged.

Within the rules the plugin does carry, `check:sonar-rules` reports what SonarCloud reports and
nothing it would not (#4525). It enables only the plugin's recommended rules that SonarCloud's
TypeScript or JavaScript profile activates, from the snapshot in `scripts/sonar-quality-profile.json`
(the organisation's "Sonar way comprehensive", 2026-11-22); 19 recommended rules, among them
`no-unused-vars`, `function-return-type` and `different-types-comparison`, are inactive for
TypeScript there. UI files are linted with `packages/keiko-ui/tsconfig.json`, as SonarCloud analyses
them, so a type-aware rule such as `S4782` sees `exactOptionalPropertyTypes`. A `NOSONAR` line is
skipped, as SonarCloud skips it, and a file the engine cannot parse fails the gate instead of
passing unanalysed. When the organisation changes its profile, refresh the snapshot from
`api/qualityprofiles/search?project=oscharko-dev_Keiko&organization=oscharko-dev` and
`api/rules/search?qprofile=<key>&activation=true`, keeping each language's own rule keys.

`check:sonar-rules` raises its own heap to 12 GB: it re-runs itself with
`--max-old-space-size=12288` when Node's limit is lower. A diff that touches packages and `keiko-ui` builds two type-aware
programs in one ESLint engine and needs about 4.7 GB, more than Node's default heap on a hosted
runner (#4562). The flag lives in the script, not in its npm script line, because design evidence
pins `package.json` byte for byte.

A change to the rule engine itself checks the whole tree, not only the changed files (#4667). The
engine is `scripts/check-sonar-rules.mjs`, the profile snapshot `scripts/sonar-quality-profile.json`,
and the locked versions of `eslint`, `eslint-plugin-sonarjs` and `typescript-eslint` in
`package-lock.json`. A new rule or a sharper old one reports findings in files the change never
touched; a changed-files run passes them, and the full analysis on `dev` then turns red after the
merge, to be repaired by the next, unrelated pull request. The pull request that moves the engine
repairs every finding it reports instead. A local run gives both answers at once; CI splits them
with `--scope`: Core quality runs `--scope=changed` (the diff alone), and the required
`sonar-rules-engine` job runs `--scope=engine` (the whole tree, only after an engine change), since
the whole-tree analysis outlasted Core quality's bound. Each lint group is split into even parts of at most
`SONAR_RULES_GROUP_MAX_FILES` (400) files, analysed one after another, each in its own process with
the 12 GB heap: one type-aware program over the server package's files alone ran out of memory. A
TypeScript project nested in a package or folder (`tests/e2e/servers`) is a group of its own: its
files opened its program beside the folder's, and with the rest of `tests/` in one process they
needed 10 GB on Linux, where each group alone needs under 6 GB.

The gate reads `sonar-project.properties` as SonarCloud does: a file `sonar.exclusions` (or, for a
test, `sonar.test.exclusions`) names is not linted, and a finding a `sonar.issue.ignore.multicriteria`
entry names by rule key and file is not reported. A JSX file that no tsconfig includes is parsed
without type information, as SonarCloud analyses it, instead of failing as unparseable. An issue
someone resolved in SonarCloud itself lives only there; the gate cannot see it, so such a decision
belongs on its line as a `NOSONAR` comment that names the rule, or the code is changed instead.

A green `check:sonar-rules` therefore says **nothing** about these. Only a real analyzer does, which
is what this command runs. The full analysis on `dev` demands **zero** unresolved issues, so a
single MINOR of this class turns the nightly `dev` analysis red.

PR #4276 also confirmed that `NOSONAR` must be on the diagnostic's **primary start line**, not a
later line in its range. For an object-property async function, S7503 starts at the property name,
even when `async function` starts on the following line. An async generator delegating with `yield*`
already awaits the delegated async iterator and preserves its `next`/`throw`/`return` protocol;
retain that behavior when recording this evidenced false positive. Check the reported primary
location after formatting rather than assuming the `await` or `async` line is always its start.

## What it does, exactly

1. Starts a **self-hosted** SonarQube (digest-pinned, bound to `127.0.0.1:9234`) from
   `docker/gates/sonar-compose.yml`. First start pulls the image and takes a few minutes; every later
   start reuses the cached volumes and takes seconds. Worktrees of one repository share that
   server, its persisted administrator credential, and its cache.
2. Provisions a local analysis token. There is no account, no secret and no network dependency.
   The scanner then joins that already-verified service with Compose dependency startup disabled,
   so Compose cannot recreate SonarQube between the readiness check and report submission.
3. Partitions committed branch changes plus staged, unstaged, and untracked working-tree files into
   disjoint main-code and test inventories before analysis. A production path is never also passed
   through `sonar.test.inclusions`, because that would suppress main-code rules on the file.
   The scanner command line replaces `sonar.exclusions`, so the partition applies the project's own
   `sonar.exclusions` to main-code paths and `sonar.test.exclusions` to test paths, with Sonar's
   wildcard semantics. A changed file SonarCloud never analyses (for example an evidence producer
   under `docs/design-system/evidence/**`) is counted as not analysed and is not scanned.
4. Analyses those files under
   a checkout-scoped project key (`keiko-local-<hash>`), so several checkouts or agent sessions on
   one machine can run the lane concurrently without overwriting each other's analysis state or
   revoking each other's in-flight token.
5. Prints the findings that land **on files this branch changed against `origin/dev`**, and exits
   non-zero if there are any. If a changed path cannot be expressed as an exact Sonar inclusion
   (for example, a filename containing a literal `*`, `?`, comma, backslash, or line break), analysis
   safely expands to the whole project while the report and verdict remain losslessly filtered to
   the changed-file set.

Next.js route brackets such as `[capsuleId]` remain literal in both inclusion properties. Sonar
supports only `*`, `**`, and `?` as wildcards, and its
[matching implementation](https://github.com/SonarSource/sonar-plugin-api/blob/13.8.0.4399/plugin-api/src/main/java/org/sonar/api/utils/WildcardPattern.java)
escapes brackets. The runner passes each complete property as one quoted argument, preserving all
selected route files in the separate source and test inventories.

```bash
npm run gates:sonar          # findings on your diff
npm run gates:sonar:all      # every finding in the project
npm run gates:sonar:stop     # stop the server, keep its cache
./docker/gates/run-sonar.sh --base main   # diff against another base
```

Both local containers are limited to 2 CPUs each from startup (up to 4 CPUs combined) for controlled
load without performance qualification.

The local runner gives the SonarJS bridge 4.5 GiB, caps the scanner CLI at 768 MiB
(`SONAR_SCANNER_OPTS`) and the scanner engine that runs the analysis at 2 GiB
(`SONAR_SCANNER_JAVA_OPTS`; override with `KEIKO_LOCAL_SONAR_ENGINE_JAVA_OPTS`). `SONAR_SCANNER_OPTS`
sizes only the CLI that provisions and starts the engine; without its own cap the engine takes a
quarter of the VM. This keeps enough analyzer headroom while leaving space for the concurrently
required SonarQube service inside Docker Desktop's common 8 GiB VM; the scanner's automatic heap
choice can otherwise exceed the VM limit and terminate the bridge before it reports findings.

CI runs the same two caps on a 16 GB runner: the engine at 6 GiB in `ci.yml` and `sonar-dev-analysis.yml` (after adding 8 GiB swap), the bridge at
`sonar.javascript.node.maxspace` in `sonar-project.properties`. The `Verify Sonar full-analysis
evidence` step reads both configured ceilings from the scanner log (an engine without `-Xmx` is
charged its default quarter of the runner) and fails when they leave less than 2 GiB of the runner's RAM plus its measured swap
(`--require-runner-memory-budget`), so a raised ceiling turns the job red with a named reason
instead of losing the runner mid-scan. SonarJS holds every parsed file until the whole analysis ends
([report](https://community.sonarsource.com/t/192709)), which ran the nightly `dev`
scan out of its bridge heap; `scripts/sonar-bridge-release-source-cache.mjs` releases them per
program for the one analyzer build it names, and the run carries a warning when SonarCloud serves
another. A local checkout with built `dist` folders analyzes
larger TypeScript programs than CI (#4481: 9074 + 4399 against 7059 + 2629 program files), so a
local whole-project scan needs more bridge heap than CI and says nothing about CI's ceiling.

A changed-file scan does not load the configured TypeScript programs. The root tsconfig owns about
6,400 files, and SonarJS builds the whole program of every tsconfig that owns an analysed file, so
one changed file under `src/`, `tests/` or `packages/*/src` ran the 4.5 GiB bridge out of memory
(2026-11-21). `scripts/local-sonar-typescript-programs.mjs` writes one tsconfig per owner, rooted at
the changed files with the owner's compiler options and ambient declarations, under the owner's
gitignored `.keiko/` directory, and the runner removes them on exit. Imports are followed as before,
so the changed files resolve the same types (615 instead of 6,370 program files for a changed e2e
support file). If the programs cannot be prepared, the runner says so and falls back to the
configured tsconfigs.

A whole-project scan — requested with `--all` or required when a changed path cannot be expressed
as an exact inclusion — needs more than 4.5 GiB on this repository. On a machine whose Docker VM
has the room, raise the bridge heap for that run:

```bash
KEIKO_LOCAL_SONAR_NODE_MAXSPACE=12288 npm run gates:sonar
```

If port 9234 is occupied by another local analyzer, select an unused loopback port. The port is
part of the Compose-project identity, so this starts an isolated server and leaves the existing
container and volumes untouched:

```bash
KEIKO_LOCAL_SONAR_PORT=9235 npm run gates:sonar
KEIKO_LOCAL_SONAR_PORT=9235 npm run gates:sonar:stop
```

## What it is not

**It never talks to sonarcloud.io.** A local scan must not publish an analysis over the real
project's pull-request result, so it uses its own project key on its own server. Nothing it produces
is evidence, and nothing downstream may treat it as a verdict.

**It does not analyse shell.** SonarQube Community ships no shell analyzer — `api/languages/list`
has no shell entry and the `shelldre:*` rules do not exist on it — while SonarCloud runs them. A
clean local run therefore says **nothing** about a changed `.sh` file. The lane compensates by
running `shellcheck -S warning` over the changed shell scripts and failing on findings; install it
(`brew install shellcheck`) or the run says out loud that they went unchecked. shellcheck is not a
complete substitute: SonarCloud's `shelldre:S7679` (bind a positional parameter to a name) and
`shelldre:S7688` (`[[` over `[`) have no shellcheck equivalent, so review changed shell by hand
against those two as well.

**HTML has no proven verdict.** The local runner now selects SonarCloud's profile for HTML
(`Web:*`) too, but its findings on `design-system/*.html` have not been compared with SonarCloud's.
The pull request's hosted SonarCloud check supplies that verdict.

**It cannot measure whole rule families.** SonarCloud's "Sonar way comprehensive" activates rules
this server has no analyzer for: PowerShell, GitHub Actions, shell and Docker Compose. It also runs
the taint analysis (`jssecurity` / `tssecurity`, for example `S8707`, a path built from a command
line argument), more Docker, secrets and Python rules, and a newer JavaScript analyzer (`S7757` also
reports a static value assigned in a constructor after other statements, which this server misses).
PR #4923 passed this scan and SonarCloud then reported 27 findings. Two were Dockerfile rules the
scan had not selected and now runs; the other 25 are of the kinds above. Every report therefore
names what it did not measure. For a changed file of these kinds, only SonarCloud answers.

**It is not the full analysis.** The complete verdict stays with SonarCloud on `dev` after
integration ([`local-gates.md`](local-gates.md)). These things differ by construction:

- the quality **profile** is SonarQube's built-in "Sonar way comprehensive", the one SonarCloud
  applies to this project. The runner selects it for JavaScript, TypeScript, CSS, JSON, YAML, Docker,
  Python, HTML, XML, text and secrets. A fresh SonarQube defaults
  to the smaller "Sonar way core", which leaves `S9381` and `S9382` inactive, so `run-sonar.sh`
  selects comprehensive on every run and fails closed if the image lacks it. A built-in profile
  changes with its analyzer, so the pinned image's and SonarCloud's can differ: SonarCloud dropped
  `css:S9423` (`!important`) on 2026-11-19, the image still activates it. The reporter leaves out a
  finding of a rule in `RULES_SONARCLOUD_DOES_NOT_ACTIVATE` (`scripts/report-local-sonar-findings.mjs`)
  and prints how many it left out; add a rule there only when SonarCloud's profile API
  (`api/rules/search?qprofile=<key>&activation=true`) shows it inactive. Issues the organisation
  marked as false positives on `dev` are not imported either, so a changed file can show older
  findings SonarCloud no longer reports on new code; such a decision goes on its line as a `NOSONAR`
  comment that names the rule;
- an older pinned image keeps its schema in the persisted `sonar-data` volume, and the embedded
  database cannot be migrated. The runner recreates that disposable cache once when the server
  reports `DB_MIGRATION_NEEDED`;
- **coverage is not imported**, on purpose — coverage has its own gate
  (`npm run check:coverage:new-code`) and importing it here would double the runtime for no signal.
- **new-code density conditions are invisible to it.** The cloud gate scores duplication and
  coverage on the lines a pull request adds, measured against its base. This runs over a file
  set, not a base diff, so it cannot evaluate that class at all — and a block the repository has
  carried for years becomes a _new_-code duplication the moment your change touches one line
  inside it. PR #3468 failed at 6.2% (limit 3%) from two `__fixtures__` twins that had differed
  by two lines since long before that branch; the repair was a smaller diff, not a reworded one.

So read a clean run as _"no known rule violation on my diff"_ — which is exactly the local question
you need answered before pushing — and never as _"SonarCloud will be green"_. The `dev` analysis uses
the cloud profile and, since incidents #3377 and #3380, disables both the analysis cache and
Cloud's injected sensor cache. The direct repository validator requires zero cache hits, an exact
miss receipt for Sonar's eligible JS/TS inventory, and completed fresh inventories covering at
least 80 percent of all indexed files. It also requires every architecture-UDG receipt to be
complete and their combined total to match SonarJasmin's own planned-file count when emitted.
Scanner 8.1 PR logs may omit that plan; in that shape the gate requires the full fresh JS/TS source
inventory to complete before a closed JavaScript-then-TypeScript architecture lifecycle. Each
sensor must discover exactly one matching language-specific UDG producer location, read it, load
its complete positive inventory, and finish before the architecture upload receipt and scanner
success; additional, off-sensor, malformed, or out-of-order evidence fails closed. No percentage
approximates UDG breadth because Sonar does not emit a UDG for every analyzed source file. Generic
scanner success is not a substitute. That hosted-only proof closes the incremental-analysis gap;
the local analyzer still cannot reproduce the Cloud architecture sensor or authorize a merge.

## When it disagrees with CI

If SonarCloud reports something this did not, first compare the scanner's `Included sources` and
`Included tests` inventories. A changed production path in the test inventory is a local gate defect
and must be repaired before relying on the scan. Once classification agrees, check the profile
difference above and add a genuinely cloud-only rule to the table at the top of this document with
the pull request that hit it. If this reports something SonarCloud does not, fix it anyway: the rule
is real, and the organisation's profile can change.

## Troubleshooting

| Symptom                                                                                     | Cause and fix                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| ------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Port 9234 is already allocated                                                              | Another analyzer is active. Run with an unused `KEIKO_LOCAL_SONAR_PORT` as shown above; do not stop or delete an unrelated server.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `could not obtain a local analysis token`                                                   | The selected server's persisted password and credential file disagree. Stop that same port, remove only its repository/port-scoped `sonar-data` volume and reported credential file, then re-run. Never delete a different Compose project's volume.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| The server never becomes healthy                                                            | SonarQube needs roughly 2 GB. Raise Docker Desktop's memory limit, then re-run.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `no installed dependencies are visible to the scanner` / `workspace packages are not built` | SonarJS resolves types through TypeScript; a worktree has an empty `node_modules`, so type-dependent rules (S2871, S4043, …) would stay silent and the run could PASS on code CI reports (#4351). The runner exits 2 instead. It mounts a populated gates `node_modules` volume read-only when it finds one (`KEIKO_LOCAL_SONAR_NODE_MODULES_VOLUME=<compose project>_gates-node-modules` names it; the gates compose project and `keiko-gates` are tried), else run `npm ci` in the checkout; then `npm run build:packages` (in the gates container when `node_modules` is a volume). A scan of a checkout with its own `node_modules` builds the packages itself when `keiko-contracts` is not built or the last build of this command did not finish. `--check-types` tests this alone. |
| `base origin/dev cannot be resolved`                                                        | Fetch first (`git fetch origin`). Because the diff cannot be determined, analysis and verdict fail closed to the whole project.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `no diff against origin/dev`                                                                | The diff is known to be empty. Analysis covers the whole project because Sonar cannot accept an empty inclusion, but the verdict remains filtered to zero changed files.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| The scan is slow on the first run                                                           | Expected: the analyzer downloads its Node runtime once into a cached volume. Later runs reuse it.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
