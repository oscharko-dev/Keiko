# Release lab feature contract coverage

Run the structural check from the checkout root with Node, installed dependencies and the built
workspace packages used by the release lab.

```sh
node scripts/testing/release-lab/contracts/audit.mjs
```

A missing binding exits with status 1 and prints the obligation, contract location and missing proof.
This audit belongs to release qualification. It stays red while any promise lacks evidence. A
confirmed product defect with a reviewed HIGH entry prints as `TRACKED` and does not add to the
failures. The audit also runs the checker controls that depend on reviewed fingerprints of product files. No workflow
calls it yet. Run it by hand when qualifying a release.

Pull requests run [`coverage.test.ts`](../../../../../tests/e2e/release-lab/contracts/coverage.test.ts)
in the root Vitest suite. It feeds small invented contracts and proofs to the checker and verifies
that it rejects bad evidence. Some controls read the lab's own drivers, catalogue and pins, so a
change to a pinned lab file still needs a new review and pin in the same pull request. A change to a
named product test leaves pull requests green and shows up in the next audit. A green suite says
nothing about the real inventory and cannot qualify a release.

## What to review

1. Read the affected passage of [the contract](../../../../feature-contracts.md). Each row in [the
   inventory](inventory.json) identifies a reviewed source span by its one-based inclusive `lines`
   and SHA-256 of those lines joined with LF, without a final newline. Every nonblank line belongs
   to a span, including headings and setup examples adjoining the prose. This also catches changes
   to words such as “eight” and “once”, implicit defaults and exceptions. Split independent new
   obligations into separate rows. Recheck all promises in a modified span before updating the
   digest. An edit elsewhere can move a span without changing it. The check then follows the
   reviewed wording, provided it occurs exactly once and all spans keep their order. When you add or
   change a row, refresh the `lines` of all moved rows too. A digest cannot determine how many
   independent promises a sentence contains.
2. Name the affected product `surface`. Use `browser` for user interactions, `binary` for installed
   commands, `archive` for published payload contents, `server` for server behavior and `owner` for
   a rule exercised directly at its owning implementation. Browser and binary proofs require an
   installed instrument. Archive inspections certify published payload contents. Use `support`
   for supplemental tests, including the development Playwright journeys.
3. For each case, bind distinct `positive` and `negative` references. Describe the fault the control
   must detect in `breaks`, name any substituted dependencies in `mocks` and match `pathKind` to the
   surface. Bind both references to the same installed lab ID and name declared mock models using
   the driver's label, such as `mock-loopback model`. Keep the documented bound fixed when injecting
   a failure. Missing cases, repeated pairs and inactive or stale references fail the check. A
   recorded gap also fails unless it has an exact reviewed HIGH follow-up as described below.
4. A test reference gives the repository-relative `path`, literal `title` and `proofSha256`. This
   fingerprint covers the named test, the suites around it with their tables, parameters, hooks and
   setup, every declaration and import in the file that these reach by name, the module mocks of the
   whole file, even one inside another test, and the code that runs when the file loads: module setup,
   writes and calls in a declaration that no code names. A `@vitest-environment` comment counts too.
   Other comments, line endings and unrelated tests in the same file do not count. It
   cannot see state that another test in the file leaves behind, nor code in imported files. Review
   a changed shared test helper together with the rows that depend on it, and run the case after a
   product change. Direct Vitest proofs must match the repository's root, package, script or UI
   discovery globs. All referenced Vitest and Playwright registrations must be unconditional and
   include assertions. A Vitest `each` table with a literal, nonempty array of primitives, tuples or
   flat records binds the literal test title across all rows. Tuples and records must contain only
   primitive values. An installed module instead gives the `sha256` of its whole source file, with
   CRLF normalized to LF, and names its dispatchable `labId` and exported `entry` function. Its
   `title` selects a distinct exported function called by that entry or a local helper. If a
   separate runner imports the function from a sibling file, give its `entryPath` and `entrySha256`.
   The checker verifies the named import and the call from the runner. The [route
   check](../../../../../scripts/testing/release-lab/contracts/routes.mjs) reads the [qualification
   catalogue](../../../../../scripts/testing/release-lab/qualification/plans.json) without starting
   a browser or installed application. It verifies the driver and its reviewed entry target and pins
   the command, shared dispatch code, selected case, group memberships, driver and nested desktop or
   Editor dispatch. Binary claims require an entry that exercises the installed CLI. The checker
   resolves imported assertion functions, requires a reachable failure check and pins the reviewed
   helper source, including the installed launcher and document wire observer. The [dispatcher
   projection](../../../../../scripts/testing/release-lab/contracts/dispatch-source.mjs) omits
   unrelated list and driver entries. Review changes from `qualify.mjs cases` through the actual
   invocation before updating those pins. The checker inspects the syntax of referenced tests and
   functions. Review changed assertions, helpers, fault setup and execution wiring before replacing
   any digest.
5. Run the exact cases against the relevant product build. The structural check can establish that
   the named source exists and still matches the reviewed implementation. Only runtime evidence
   establishes that the instrument actually ran, exercised the intended path and detected the
   failure. Skipped, missing or inconclusive results cannot establish acceptance.

## Confirmed product defects

The structural check reports a separate `TRACKED` result for confirmed contract defects listed as
HIGH in [#4931](https://github.com/oscharko-dev/Keiko/issues/4931). The inventory keeps the gap
description and its real case and control references. The pin binds the obligation wording and
surface to the exact issue or comment, its entry identifier, severity and SHA-256 of the reviewed
entry's markdown line. The checker uses the offline review record. Refresh it only after
verifying the entry and its match to the obligation on GitHub. Tracking a product defect supplies
no runtime acceptance or qualification on other platforms. Evidence gaps without a matching
reviewed defect still fail.

## What the controls observe

- [Retrieval](../../../../../tests/e2e/release-lab/contracts/ownership.test.ts) uses the real
  symbol tracer and excerpt selector over an in-memory workspace. A pass-through observer on
  the workspace reader records the funded ranges after discovery. A body returned later by
  the deferred queue cannot establish that its file received the earlier turn. The fixture
  keeps a 4,096-byte grant and varies the competing body or a single byte in the owned
  continuation. The same test distinguishes a terminal tie from one with a certified call.
  Internal planner decisions that these observations cannot distinguish remain open.
- [Activity Log](../../../../../tests/e2e/release-lab/contracts/activity.test.ts) checks real
  registration, formatting and operation identity. The [package fixture](../../../../../scripts/testing/release-lab/contracts/log-graph.mjs)
  copies four package manifests and project configurations into private temporary storage.
  It adds an illegal dependency in each direction while keeping references synchronized,
  so the repository's package graph allowlist must reject the edge itself. Source imports
  remain subject to the architecture gates. Reviewers assess whether an implementation
  change updated the applicable owner documents and replay evidence together.
- The checker requires both installed functions to reach a check independently, on every path that
  leaves them without a failure. A check behind a condition, a possible return, a switch clause or a
  loop over observed rows does not count by itself: make the check on every side, or check first that
  the rows are not empty. Contract tests
  need active registrations, nonempty literal tables and reachable assertions on an observation.
  The checker catches copied bodies with common local renames, indexed or destructured skip calls,
  inactive branches and swallowed failures. Controls change a shared assertion and the document
  wire observer while leaving their case files intact. Review checks that each assertion responds
  to the fault described in the row.
- [Support registry creation](../../../../../tests/e2e/release-lab/contracts/activity.test.ts)
  runs the real version command in a disposable repository with two locally tagged
  catalogs and npm offline. It verifies both capture identities and their source commits.
  Its negative control removes the generator invocation in the disposable copy and checks
  that the version change leaves the history incomplete. The installed analyzer controls
  separately check trusted replay, unsupported schemas and offline use.
- The [installed mode selector](../../../../../scripts/testing/release-lab/workbench/modes.mjs)
  verifies all three modes and both narrower deployment ceilings. The same row also requires
  separate native-policy pairs for workspace and sensitive-path denials, reserved delivery
  operations and unsupported actions across all three modes.
- The [reasoning control](../../../../../tests/e2e/release-lab/contracts/reasoning.test.ts)
  submits synthetic OpenCode V2 history to the production projection, verifies that the private
  marker reached a live signal, then checks the run events, saved Coding History, emitted lines,
  decoded report evidence, serialized support report and its analysis. A reasoning-only reply
  must create no assistant history row.

## Decisions that supersede older contract wording

The [owner's confirmation on #4905](https://github.com/oscharko-dev/Keiko/issues/4905#issuecomment-7886664348)
selects the [2026-12-12 decision on slow gateways and MCP](../../../../owner-decisions.md#L496-L521).
Each affected inventory row pins the earlier contract passage and the effective decision separately.
The checker requires all three rows and their controls. Editing either passage triggers a fresh review.

### Cancellable waits

[The old values](../../../../feature-contracts.md#L188-L190) assign 180 seconds to Start and the
60-second default to Retry. [The client deadline map](../../../../../packages/keiko-ui/src/lib/coding-workbench-runtime-api.ts#L91-L119)
keeps 10 seconds for reads, 15 for Stop and 60 for ordinary mutations. [The request sender](../../../../../packages/keiko-ui/src/lib/coding-workbench-runtime-api.ts#L150-L158)
passes the caller's signal through for Start and Retry while readiness is pending. The server
continues to enforce its own readiness and native startup bounds. [The first-turn dispatch](../../../../../packages/keiko-server/src/coding-runtime/opencodeRuntimeComposition.ts#L1745-L1788)
checks for cancellation before posting the prompt.

The two `components` pairs pin [client cancellation with a stalled fetch](../../../../../packages/keiko-ui/src/lib/coding-workbench-runtime-api.deadline.test.ts#L167-L201)
and [server wait, Stop and recovery with an OpenCode bridge fixture](../../../../../packages/keiko-server/src/coding-runtime/opencodeRuntimeComposition.test.ts#L4133-L4318).
The installed browser case remains required. It must observe the real wait, Stop, interrupted turn
and absence of prompt delivery and timeout reporting.

### Two logical synthesis attempts

[The old passage](../../../../feature-contracts.md#L543-L546) counts physical adapter calls.
[The gateway](../../../../../packages/keiko-model-gateway/src/gateway.ts#L1195-L1215)
identifies a pre-content retry. [The server](../../../../../packages/keiko-server/src/grounded-answer.ts#L172-L208)
admits it within the original logical attempt while retaining reported usage and checking grants.
The [public handler case](../../../../../packages/keiko-server/src/grounded-synthesis-retry-ceiling.public-handler.test.ts#L785-L826)
injects four gateway failures before success and checks that one logical attempt remains.
The [second insufficiency control](../../../../../packages/keiko-server/src/grounded-follow-up.test.ts#L90)
rejects a third synthesis or repair. [The partial-stream control](../../../../../packages/keiko-model-gateway/src/gateway.stream-read.test.ts#L591)
also rules out replay after content reached the caller. The inventory names the substituted provider
responses and clocks.

### Routine private memory

[The earlier passage](../../../../feature-contracts.md#L769-L772) describes holding routine facts
for review. [The owner decision](../../../../owner-decisions.md#L54-L56) and
[ADR-0146 D2](../../../../adr/ADR-0146-mode-aware-memory-capture.md#L106-L122) require refusal
without storage when an operator explicitly configures a `governed-assist` ceiling. With memory
enabled, [the default](../../../../../packages/keiko-server/src/memory-approval-free-capture.test.ts#L225-L233)
accepts eligible routine private facts. [The restricted capture control](../../../../../packages/keiko-server/src/memory-learning.test.ts#L1452-L1463)
checks for the absence of both accepted records and proposals. The separate default for
[standing maintenance](../../../../../packages/keiko-server/src/memory-maintenance-handlers.test.ts#L703-L711)
continues to prevent automatic promotion.

## Recompute reviewed digests

The audit prints the current `proofSha256` of a changed test. Copy it into `inventory.json` only after
reading what changed and confirming that the test still proves the promise and still detects the fault
in `breaks`.

For installed lab files, use `digest` from `scripts/testing/release-lab/contracts/references.mjs` to
normalize line endings and hash the full file. Apply the result to the corresponding `sha256` or
`entrySha256` fields in `inventory.json`, helper digests in `pins.json`, or command and nested
dispatch digests in `routes.mjs` as applicable.

For a selected dispatcher entry, hash its projection for the lab ID and driver and update the
matching route in `pins.json`.

After changing the driver catalogue, regenerate the case loader. The coverage guard checks the
generated module against the catalogue.

```sh
node scripts/testing/release-lab/contracts/dispatch-source.mjs --write
```

```sh
node --input-type=module - LAB-0150 desktop <<'JS'
import { readFileSync } from "node:fs";
import ts from "typescript";
import { digest } from "./scripts/testing/release-lab/contracts/references.mjs";
import { dispatchSource } from "./scripts/testing/release-lab/contracts/dispatch-source.mjs";
const [, , id, driver] = process.argv;
const directory = "scripts/testing/release-lab/qualification";
const path = `${directory}/dispatch.mjs`;
const catalog = JSON.parse(readFileSync(`${directory}/plans.json`, "utf8"));
const source = readFileSync(path, "utf8").replaceAll("\r\n", "\n");
const tree = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true);
process.stdout.write(digest(dispatchSource(tree, id, driver, catalog)) + "\n");
JS
```
