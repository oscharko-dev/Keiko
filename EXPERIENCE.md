# Keiko engineering experience

This is a task-scoped record of repository lessons, not an additional authority source or a
transcript of agent sessions. Read the entries relevant to the files, tools or failure under
investigation. Applicable instructions remain binding; a lesson cannot weaken AGENTS.md, an ADR,
a regression pin, security controls or required checks.

## How to maintain this file

- Record a lesson only after a reproducible failure, accepted review finding or verified repair.
  An agent's speculation and an unverified social-media claim are not repository experience.
- Prefer a regression test, lint rule or existing deterministic gate when the lesson is executable.
  Link that proof here instead of repeating its implementation or numerical thresholds.
- Keep one entry per failure class. Amend or remove stale advice in the same PR that changes its
  premise; preserve incident history through Git rather than appending contradictory instructions.
- The contributor changing an entry checks its evidence; the responsible maintainer validates it
  during normal review. Revalidate when the referenced implementation, toolchain or gate changes.
- Do not automatically append after every task, import the whole file into every prompt, or store
  private logs, prompts, customer content, credentials or personal data here.
- Use this shape for new or materially revised entries:

  - Scope and symptom: when does this apply, and what observable failure occurs?
  - Cause and correction: the owning invariant and the smallest durable repair.
  - Evidence: issue/PR/commit plus the existing test, gate or reproduction command.
  - Validation: date, revision and actual result; distinguish historical evidence from a fresh run.
  - Retirement trigger: which implementation or toolchain change requires revisiting the advice?

## Migrated repository lessons

The following eight entries are preserved from AGENTS.md section 9 at
[`babee4b4c`](https://github.com/oscharko-dev/Keiko/blob/babee4b4c/AGENTS.md).
Migration on 2026-10-19 is provenance, not a claim that every historical experiment was rerun.
Existing linked decisions and executable gates remain the source to check before applying advice.

- **`packages/keiko-ui/**/globals.css` is behind a SHA-pinned visual-proof gate (#1300).** Editing
  it to add component or state styling trips a byte-exact hash check and a cross-mode axe/visual
  proof, turning CI red. Style components with **component-scoped classes** (e.g. `.cmp-*`), not
  by extending global CSS. See [`docs/design-system/`](docs/design-system/).
- **Editor perf evidence does not need an in-flight regeneration — except for toolchain edits.**
  The release-stage gate (prepack, #4808) validates evidence integrity + budgets only (ADR-0139 D10), and since
  ADR-0156 D2 it asks the toolchain-freshness question only of a diff that actually touches
  `D12_MEASUREMENT_TOOLCHAIN_PATHS`. Regenerate in-flight (`npm run perf:evidence:regen`) when
  your diff touches a path listed in that set — changing the ruler requires re-measuring with it.
  Real per-PR perf protection lives in the deterministic bundle gates (`check:editor-release-evidence`,
  `check:editor-bundle-size`).
- **The D12 reference environment is a developer machine, not CI (ADR-0156 D6).** The budgets are
  absolute numbers calibrated on the pinned container at linux/arm64 with >=14 logical cores, which
  is where every committed evidence document was measured. A hosted runner has 4 cores and measures
  the same scenario at roughly twice the cost, so it cannot produce a passing document — the
  scheduled `nightly-perf-evidence` lane therefore **detects drift and does not measure**, and files
  a tracking issue when the committed evidence stops binding `dev`. If you see a 2x "regression",
  check the provenance hardware in the document before believing it: comparing a local document
  against a hosted run is comparing two machine classes. See
  [`docs/qa/perf-evidence.md`](docs/qa/perf-evidence.md).
- **New package exports drift `check:package-surface`.** Adding a public export changes the
  packaged surface contract; run `npm run check:package-surface:assembled` and update the expected
  surface. The aggregate builds the product, prepares the CLI mode, builds the UI, removes
  build-only and host-native artifacts, and then runs the fail-closed surface checker.
- **`check:package-surface:assembled` prunes the LIVE `node_modules`, not a staged copy.** Its
  `prune:package-build-artifacts` and `prune:package-native-optionals` steps run against the real
  checkout: they delete `node_modules/@napi-rs/canvas` and `canvas-*` (root, and the same under
  every `packages/*/node_modules`), and remove `packages/<name>/node_modules` entirely for every one
  of the ~23 workspaces listed in the root `package.json`'s `bundleDependencies`. Nothing later in
  the aggregate restores them. Run `npm test` afterward in the same checkout and
  `scripts/__tests__/registry-install-smoke-security.test.mjs`'s dependency-closure test fails —
  `@napi-rs/canvas` missing from the tree it walks — a false regression with nothing to do with your
  change. Run the assembled surface check LAST, after `npm test`, or restore first with
  `npm install`.
- **A new long-lived integration branch (`feat/…`) must be added in THREE places in
  `.github/workflows/ci.yml`**: the `push:` trigger list, the `pull_request:` trigger list, AND
  the protected-branch-gate `case` allowlist (`refs/heads/<branch>:` and `*:<branch>` patterns) —
  miss the third and CI runs but the gate still rejects the merge. Add the same branch to CodeQL's
  `push:` and `pull_request:` lists and Dependency Review's `pull_request:` list. Verify the
  three-workflow branch-list comparison with `npm run check:workflow-branch-parity`; it is the
  repository-owned replacement for the audit's `awk`/`diff` check and fails on any missing or
  extra branch.
- **Coverage is ratcheted against a committed baseline** (`docs/qa/package-coverage-baseline.json`)
  with per-file floors across all four metrics. Lowering coverage fails the gate; if you add code,
  add tests. There is exactly ONE per-file floor store and ONE evaluation
  (`npm run check:coverage:quality`) — do not add a `coverage.thresholds` block to a vitest config
  to gate a file, and do not write the literal `85` into a coverage gate (import
  `KEIKO_REPOSITORY_GATE_CONTRACT.newCodeCoverageMinimum`). Which ruler answers which question is
  the one table in [`docs/qa/coverage-truth-model.md`](docs/qa/coverage-truth-model.md); the
  reasoning is [ADR-0158](docs/adr/ADR-0158-one-coverage-ruler-per-question.md).
- **Some agent harnesses run sub-agents in an isolated worktree at clean `HEAD`.** If you delegate
  edits, confirm they landed on _this_ working tree and not a throwaway checkout before you report
  the change as made.

## Lessons recorded since the migration

- **A window retry must preserve the existing turn's terminal settlement (#4244).**
  - Scope and symptom: a provider context-window overflow after a confirmed tool write can be
    swallowed into an early answer, or a later retry preflight can fail outside the tool turn and
    report failure despite the committed write.
  - Cause and correction: carry the existing bounded retry owner's decision through every active
    consumer, retain correction state only while that retry remains valid, and route a refused
    second preflight through the existing answer/transcript settlement. Read existing grants and
    liveness; do not reset budgets or infer retry fit from the previous prompt size.
  - Evidence and validation: on 2026-11-04, the failure-first public-handler, window-owner and turn
    regressions passed in 13 suites (650 tests), including tight-grant refusals, successful retries,
    canonical replay and stop/scope changes. See `grounded-jira-mixed.public-handler.test.ts`,
    `gateway-context-window.test.ts` and ADR-0181.
  - Retirement trigger: revisit when the window owner, synthesis grants or tool-turn terminal
    settlement changes.

- **Commit a complete runtime source checkpoint before HEAD-bound qualification (#4244).**
  - Scope and symptom: after adding runtime imports, the real owned-source digest test in
    `scripts/__tests__/tool-catalog-conformance.test.mjs` can reject an otherwise valid dirty tree
    with `Git source inventory does not match the owned source set`.
  - Cause and correction: the collector follows current runtime imports, while the digest reads
    those files from the specified Git commit. Commit every new runtime file on the feature branch
    before running HEAD-bound qualification; preserve the fail-closed digest check.
  - Evidence and validation: on 2026-11-04, four newly imported runtime files were absent from the
    base commit. The unchanged conformance suite passed 73/73 on source checkpoint
    `95d18d8d8004f479263a871106aaf18a0b36b5e6`; no test or gate change was needed.
  - Retirement trigger: revisit if the owned-source collector stops deriving its inventory from
    current runtime imports, or qualification gains an explicit immutable source-snapshot input.

- **The #1300 design proofs bind manifests through projections, not raw bytes (#4809).** Before
  2026-12-17 the root `package.json` and the whole `package-lock.json` were SHA-pinned inputs, so an
  npm script alias or an unrelated dependency bump turned `globals.css.test.ts` red and forced a
  rerun on the Linux reference environment (24 of 50 `dev` commits after 2026-11-27 touched the
  proofs). Now only the render closure of the lockfile and the UI manifest without Keiko's own
  versions are bound (`scripts/lib/design-evidence-sources.mjs`). A bump inside that closure still
  requires the rerun. Seen on PR #4230 (2026-11-03).
- **A parser that flattens structure makes every consumer guess.** Before #4235 a blank line meant
  something different per format: Word, HTML and PowerPoint put neighbouring paragraphs on adjacent
  lines, PDF lost its headings and page-crossing sentences, and a table row could hold a blank line.
  The requirement inventory compensated with rules such as "a blank line inside a cell" and still
  read a paragraph behind a table into its last cell. The correction is one block contract in the
  parsers (`parsers/block-text.ts`): a blank line ends a block, only list items and table rows stay
  adjacent. When a consumer of parsed text needs a rule about a parser's quirk, fix the parser and
  delete the rule. Likewise, the inventory's pipe reader took labelled table rows for pipe tables
  until a data cell happened to name a column. Evidence: `tests/integration/requirement-parser-contract.integration.test.ts`
  and the Word/PDF inventory comparison over the QI corpus (15 of 15 identical, 2026-11-04, PR #4238).
  Retirement trigger: the block contract is replaced or a parser stops using `block-text.ts`.

- **A POSIX fixture path is not a Windows path (#4432).**
  - Scope and symptom: a walker, search or index test over an in-memory port rooted at `/ws`, or a
    fault injection that compares `path === "/ws/src"` or `path.endsWith("/name")`, passes on Linux
    and goes red on Windows, where the product hands the port `D:\ws\src`. Containment then refuses
    the file, the injected fault never fires, or the search returns nothing; 210 cases of the
    recursive-search suites failed this way on Windows 11.
  - Cause and correction: the fixture, not the product, mixes forms. `memFs` answers a POSIX root in
    that form; a hand-written port compares `memoryFixturePath(path)` or is wrapped in
    `portableFixtureFs`, all in `packages/keiko-workspace/src/_memfs.ts`; a real-disk check uses
    `join(sep, ...)`. A directory alias uses `DIRECTORY_LINK_TYPE`, a junction on Windows that needs
    no symbolic-link privilege. Never wrap a port over the real disk: it would strip the drive.
  - Evidence and validation: on 2026-11-19 the step `Verify recursive search suites on Windows` in
    `cross-platform-smoke` ran green locally on Windows 11 except the cases that create a file
    symlink, which need the hosted runner's privilege; `dev-quality-workflows.test.mjs` pins the step.
  - Retirement trigger: revisit when the fixtures move to host-native roots or the Windows leg
    stops running these suites.

- **`fs.cp` with `dereference: false` copies a Windows junction as a real directory (#4429).**
  - Scope and symptom: a recursive `cp`/`cpSync` over a tree that holds a directory junction (which
    any Windows user can create, unlike a symbolic link). On Node 26 the copy holds a real directory
    with copies of the junction target's files, so content from outside the source is copied in; an
    audit of the copy afterwards only sees ordinary entries. A fixture on a `"dir"` symlink does
    not show it: `cp` keeps that one as a link, and the audit refuses it.
  - Cause and correction: `lstat` classifies a junction like a symbolic link, `cp` does not. Refuse
    links in the `cp` `filter` (an `lstat` per source entry) before `cp` acts on them, and keep any
    post-copy audit as the second guard. `copyFilesEntry` in `packages/keiko-server/src/files.ts`
    does this and records `files.copy.refused`.
  - Evidence and validation: on 2026-11-19 the files suite case "refuses and removes a copy whose
    source tree holds a nested directory link" on a junction resolved without the filter and is
    refused with it on Windows 11; on Linux it runs on a directory symlink.
  - Retirement trigger: revisit when Node's `cp` preserves junctions as links on Windows.

- **Bun's `fetch` ends a quiet request after five minutes, whatever its `AbortSignal` says.**
  - Scope and symptom: any source Keiko generates for the OpenCode sidecar (it runs on Bun) that
    waits on Keiko over `fetch`. A governed ask waiting for a human was cancelled after about six
    minutes (`POST /api/coding-sidecar/tool` aborted, the shell row showed "Stopped") although the
    human-decision wait is an hour; a click on the still-shown approval then failed the run.
  - Cause and correction: Bun applies a five-minute idle timer to every `fetch` unless the call
    passes the Bun extension `timeout: false`; Node ignores the option. Every generated call to the
    tool facade passes it, and its own `AbortSignal.timeout(...)` stays the only bound.
  - Evidence and validation: 2026-11-29 UI walk on the 1.5.11 content (Activity Log: the request
    aborted after 349 s); `opencodeRuntimeAdapter.idleTimeout.test.ts` pins `timeout: false` on every
    generated facade call and fails on the earlier sources.
  - Retirement trigger: revisit when the sidecar no longer runs on Bun or Bun drops the idle default.

- **A module-level value read across an import cycle crashes the UI bundle, not the tests.**
  - Scope and symptom: two `keiko-ui` modules that import each other, where one reads the other's
    export while it is evaluated (a top-level constant built from it). The Next.js bundle evaluates
    the cycle in import order and throws "Cannot access … before initialization"; every window that
    imports the module shows "This window hit an error". Vitest evaluates modules differently and
    stays green, so only a built UI (the macOS customer-shape qualification) showed it.
  - Cause and correction: keep shared constants and helpers in a leaf module that imports neither
    side, and keep value imports between siblings acyclic. Reading the value inside a function at
    render time would hide the crash, not remove the cycle.
  - Evidence and validation: #4622, 2026-12-03 — the side-by-side diff view read `CHROME_CLASS`
    from `diffView`, which imports it; the Coding Workbench failed to open in the built UI.
    `diffModules.test.ts` in `widgets/cards/shared` pins that folder's value-import graph free of
    cycles and fails on the earlier layout; `npm run qualify:coding-workbench:customer-shape`
    passed locally on the repaired tree.
  - Retirement trigger: revisit when a repository-wide cycle gate covers `keiko-ui`, or the bundler
    stops evaluating modules eagerly in import order.

- **An injected reader in an effect's dependencies loops in the UI bundle, not the tests.**
  - Scope and symptom: a `keiko-ui` hook that takes its reader as a defaulted parameter
    (`useX(list = listX)`) and lists that reader in a `useEffect` dependency array. The production
    bundle may inline a single-use default into a new function on every render, so the effect reads
    again after every answer: the GitHub Pods panel in Local Knowledge requested
    `/api/github-connectors/connections` about 840 times a second. Vitest keeps the module
    reference stable and stays green.
  - Cause and correction: call the injected reader through `useEffectEvent` and depend only on the
    values that ask for a new read (a revision, an event). Never let a function's identity trigger a
    request.
  - Evidence and validation: #4622, 2026-12-03 — the #1300 browser capture never reached network
    idle with the Local Knowledge window open. `useGitHubConnections.test.ts`,
    `useGitHubPodChoices.test.ts`, `useJiraPodChoices.test.ts` and `useMcpServerChoices.test.ts`
    render each hook with a new reader on every render and fail on the earlier sources. A search of
    the built chunks for a parameter defaulted to a function literal found only that one reader;
    the other defaulted readers stay module references, so the repair of the rest is precaution.
  - Retirement trigger: revisit when a lint rule rejects function parameters in effect dependency
    arrays across `keiko-ui`.

- **Stryker's Vitest runner does not run the suite the way `npm test` does.**
  - Scope and symptom: the scheduled security mutation lane (`npm run test:mutation:security`). Its
    dry run failed before any mutant ran on tests that pass in the ordinary suite: "The process
    Activity Log writer is already owned by another module graph", a missing persisted diagnostic,
    and a helper-source digest that no longer matched its pin.
  - Cause and correction: the runner defaults to the `threads` pool, where the Activity Log writer
    refuses every claim off the main thread (ADR-0179), and Stryker's type-check preprocessor
    writes `// @ts-nocheck` into every JS/TS file it copies into the sandbox, which changes the bytes
    of files a test hashes. Both configs set `vitest.pool: "forks"` and `disableTypeChecks: false`;
    Vitest only strips types, so the header bought nothing.
  - Evidence and validation: 2026-12-04, scheduled run 47257864862 failed; reproduced locally with
    `npx vitest run <file> --pool=threads` and a single-file Stryker `--dryRunOnly`, which passed
    after the change. `scripts/__tests__/stryker-security-config.test.mjs` pins both settings.
  - Retirement trigger: revisit when the Stryker Vitest runner changes its defaults or Keiko moves
    the Activity Log writer off the main-thread rule.

- **A failed Portable assets run is rerun whole, never with "Re-run failed jobs".**
  - Scope and symptom: on `3f079163e` the linux-x64 job failed when one approved sidecar download
    stalled into its 300 s timeout. Re-running only the failed job turned it green, and then
    "Assemble portable release-trust bundle" failed with "`buildWorkflowAttempt` does not match
    qualification input" for both macOS targets and "portable targets do not share one release
    identity".
  - Cause and correction: the release-trust bundle requires every target from one workflow
    attempt, so a failed-jobs rerun mixes attempts and is refused by design. Rerun the whole run.
    `prepare-approved-sidecar-payloads.mjs` now retries a timeout, a dropped connection, HTTP 429
    or 5xx up to three times after a short pause (or the capped `Retry-After`); refusals,
    redirects, oversized inputs and digest mismatches are never retried.
  - Evidence and validation: 2026-12-04, run 47284383110 attempts 1 and 2; the "bounded download
    retry" tests in `scripts/__tests__/portable-runtime-approvals.test.mjs`, eleven of them red on
    the previous script.
  - Retirement trigger: revisit if the bundle stops binding every target to one workflow attempt.
- **A test that rebuilds the live checkout poisons every later test file of the run.**
  - Scope and symptom: dev CI `e4a375859`, coverage shard packages 3/4. Every gateway setup that
    reached the audit record answered 502 with a `TypeError` at the
    `validateGatewaySetupAuditRecord` call: 31 tests in `gateway-discovery-roles.test.ts` at 12:28,
    and the unrelated `gateway-setup-vault-key-securitylog-wiring.test.ts` at 12:43. The same tree
    was green on its pull request, whose shard held a different set of files.
  - Cause and correction: `portable-runtime.test.mjs` ran `npm run build` (`tsc -b --force`) in the
    live checkout while other workers ran. The build rewrites each `packages/*/dist` file in place
    (same inode), so a reader can see it empty. Vitest keeps a module it loaded for the rest of the
    run, even after the file is whole again. The suite already runs after `npm run build`, so the
    test no longer builds. `scripts/__tests__/test-suite-live-build.test.mjs` refuses any test that
    builds the live checkout.
  - Evidence and validation: 2026-12-04. Emptying `dist/gateway-setup-audit.js` for one loading file
    and restoring it left the export `undefined` for a later file of the same run, and it reproduced
    the 31 failures 1:1. The guard was red on `portable-runtime.test.mjs` before the fix.
  - Retirement trigger: revisit if Vitest stops caching loaded modules across test files, or if a
    suite entry point stops building before Vitest starts.

- **A rule engine change is checked over the whole tree, against the same project file as SonarCloud.**
  - Scope and symptom: a change that moves `eslint-plugin-sonarjs`, `eslint`, `typescript-eslint`,
    the profile snapshot or `scripts/check-sonar-rules.mjs` was green on its pull request, because
    `check:sonar-rules` linted only its changed files. The findings the new engine reports in
    untouched files then turned the next, unrelated pull request red, and `dev` after it.
  - Cause and correction: the diff scope cannot see a rule that changed under unchanged code. The
    gate now checks every tracked source file when the engine changes, in bounded groups so the
    heap holds, and the change repairs what it reports. The first whole-tree run also showed where
    the gate and SonarCloud disagreed: it ignored `sonar-project.properties` (exclusions and issue
    ignores), failed a JSX file no tsconfig includes as unparseable, and could not see issues
    resolved in SonarCloud itself. The gate reads the project file now; a SonarCloud-side decision
    belongs on its line as `NOSONAR`, or the code changes.
  - Evidence and validation: #4667, 2026-12-10. With plugin 4.2.3 a whole-tree run reported 50
    `no-redundant-optional` findings in untouched files, then 10 more that SonarCloud never raises
    (two project-file ignores, five issues resolved in SonarCloud, two control-character patterns,
    one parse failure). `scripts/__tests__/check-sonar-rules.test.mjs` covers the engine-change
    detection, the bounded groups, the project file and the JSX parse.
  - Retirement trigger: revisit if SonarCloud's analysis of pull requests stops being limited to
    changed files, or if the gate moves to the real analyzer.
