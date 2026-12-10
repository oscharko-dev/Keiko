# GitHub connector qualification lab

The person's acceptance walk built on this lab is
[GitHub connector Release 1: acceptance walk](github-connector-release-1-acceptance.md).

## Set up the private session

Create a private state directory outside every checkout and temporary directory, with mode
`0700`. Keep these three files in that directory with mode `0600`. The single-credential variant
below needs no `author.token`.

| File             | Contents                                                                                      |
| ---------------- | --------------------------------------------------------------------------------------------- |
| `session.json`   | `{"version":1,"syntheticOnly":true,"organization":"OWNER","repository":"OWNER/REPOSITORY"}`   |
| `author.token`   | Personal access token for the fixture author                                                  |
| `reviewer.token` | Personal access token for a second GitHub account with write access to the private repository |

Choose a repository dedicated to synthetic connector qualification in the authorized organization.
Include a separate `lab` segment in the hyphen-separated repository name. The seeder requires the
repository owner to match the separately declared organization and checks the exact description
`Synthetic GitHub connector qualification lab` in GitHub before changing any fixture. The seeder
sets this description when it creates the private repository. The check workflow verifies the same
marker before uploading check runs. The author needs Contents, Pull requests, Commit statuses,
Workflows and Actions permissions for the fixture changes inside that repository. The reviewer needs Pull
requests write, Content read, and read access to checks and commit statuses. GitHub classic tokens
with `repo` can access the private repository. The author's classic token also needs `workflow` to
create the lab workflow. Apply organization approval or SSO authorization in GitHub as required.
The checked-in workflow uses a repository-scoped GitHub Actions credential to create checks.

### One credential: the GitHub Actions author

The lab also runs with a single credential. Add `"author":"github-actions"` to `session.json` and
keep only `reviewer.token`. The repository's own workflow identity then opens every fixture pull
request, and the reviewer account requests, holds and submits the reviews. The pull requests are
not the reviewer's own, so GitHub accepts a pending review, an approval and a change request from
that account. This follows the
[owner's live qualification decision](https://github.com/oscharko-dev/Keiko/pull/4622#issuecomment-7357118551).

| Step                                                     | Performed by                            |
| -------------------------------------------------------- | --------------------------------------- |
| Branches, commits, statuses, check dispatch, merge       | the reviewer's credential               |
| Opening each fixture pull request                        | the lab workflow `keiko-lab-author.yml` |
| Review request, pending review, approval, change request | the reviewer's credential               |

The seeder installs `keiko-lab-author.yml` next to the check workflow, dispatches it once per
fixture and waits until the pull request exists under the workflow identity. The workflow accepts
only fixture branches, fixture titles and the marked private lab repository, and it receives its
inputs through the environment. It needs **Allow GitHub Actions to create and approve pull
requests** on the lab repository. An organization can forbid that setting for its repositories;
GitHub then answers 409 to the repository update, and the organization setting has to permit it
first. Switch it on for the lab repository only. The reviewer's classic token needs `repo` and
`workflow`. An account that is only a collaborator on the lab repositories keeps that token away
from every other repository.

A fixture generation belongs to the identity that opened it, and the private registry records
that account with the generation. A completed generation is retired with its own author, so a lab
may move from two credentials to the Actions author between resets; a registry written before the
author was recorded is accepted when all its pull requests have one author. A generation that was
interrupted cannot change hands: when the author identity changes, close the pending generation's
pull requests and remove `pending` from the private registry before the next reset. The seeder
otherwise stops with `pending-generation-author-changed`, before it creates anything.

## Seed, preflight and read back

```sh
node scripts/testing/github-chat-lab/seed.mjs reset "$LAB_DIRECTORY"
node scripts/testing/github-chat-lab/preflight.mjs "$LAB_DIRECTORY"
npm run build:packages
node scripts/testing/github-chat-lab/journey.mjs "$LAB_DIRECTORY"
node scripts/testing/github-chat-lab/qualify-reads.mjs "$LAB_DIRECTORY"
```

A completed seed includes small and large diffs, passing, failing and queued checks, submitted
reviews, both thread states, pending review, draft, closed, and merged pull requests, a moving
head, review templates, and visible and hidden hostile text. Review creation uses distinct
authenticated account IDs. Each reset builds and verifies a new fixture generation, then closes
the previous generation's open fixtures. GitHub allocates fresh pull request numbers. The fixture
shape and expected states stay the same. A private registry records the active set and allows an
interrupted reset to resume. Keep this operational registry and browser profiles in the private
session and state directories. Published receipts contain counts and closed outcomes.

Preflight checks both credentials, repository access, rate-limit headroom, and all fixture
invariants by reading GitHub directly. The sample reads the small fixture through the production
connector and compares its result with independent GitHub API calls before and after the read.
The read qualification checks every registered connector read against its native counterpart
and verifies the large diff refusal and bounded file pages. It reports empty results as controls
so an empty review queue or pending review is visible in the evidence.

`journey.mjs` also exports `runModelSample`. Pass one configured model ID and a browser adapter
that returns the connector result row. The runner admits the model journey only after preflight
and supplies the private fixture selection and cancellation signal to the adapter. The journey
and read qualification hold the session lock and sample CPU and available RAM, with a 90%
ceiling. The evidence files contain closed outcomes, counts and a head digest.

The session lock records its owner process. A later run can recover the session after the owner
exits. If an older runner left an empty `lab.lock`, move that legacy file aside after confirming
the older runner has stopped. A cleanup error is reported on stderr and preserves the run's result.

Use `seed.mjs author` to prepare a recoverable draft fixture generation with the author account.
The scripts accept `--author-seed` for direct connector diagnostics on that pending generation.
Those receipts carry `preflightComplete: false`. Complete the reset with both accounts before
starting a model journey.

## Observed qualification

On 2026-12-02, the live GitHub.com author phase created all eleven pull requests. The native
checks included a success, a failure and a queued run. A submitted comment review supplied one
open and one resolved inline thread. The production provider read the small pull request and
agreed with independent GitHub API calls on its state, two changed files and head before and
after the read.

The live read matrix returned matching, populated results for thirteen operations. The
review queue and pending review matched the account's empty GitHub results. GitHub returned
HTTP 406 for the combined diff of the 900-file fixture. The connector reported the refusal
and matched the file identities returned by GitHub on three 20-file pages. The injection
fixture returned two hidden elements each for the description, comment and file, and the
out-of-scope control dispatched zero requests. The filtered failing check, single-file patch
and both review thread states also matched the independent readback.

GitHub rejected the live invalid-token control. Hermetic preflight tests also exercise
missing permissions, exhausted headroom, repeated account identities and an incomplete fixture
registry. A second authorized reviewer account is required to complete the reset and preflight,
exercise the populated review queue and pending review, and qualify a real model journey.

On 2026-12-03, the complete lab ran against GitHub.com with the single-credential setup: the
repository's GitHub Actions identity as fixture author, and one collaborator account that only
has access to the lab repositories as operator and reviewer.

- Two full resets completed. Each produced eleven fixtures with all states, and both reported the
  same fixture digest (`0c6153df…2fe0`), so a second run resets the lab to the same state. The
  second reset retired the first generation. The preflight passed with two distinct identities.
- The read matrix verified all fifteen operations against independent GitHub API calls. The
  review queue held one requested review and the pending review one review, so both are populated
  and no longer empty controls. The review threads were read through the node-ID GraphQL lookup,
  and the review queue item was confirmed by its ID-addressed pull read.
- GitHub returned HTTP 406 for the combined diff of the 900-file fixture, and the three 20-file
  pages matched. The injection fixture reported two hidden elements each for the description,
  the comment and the file. The out-of-scope control dispatched zero requests.
- The sample journey read the small fixture as open with two changed files and an unchanged head.

The first run of that matrix failed on the comparison read: its new summary carried two fields
the result schema did not name, and the managed host rejected the result. The hermetic tests had
not run the projection through the host. The schema now names the fields, and
`githubManagedProvider.test.ts` runs a comparison through the real host.

Thread comments in this setup belong to the operator, because the same credential writes the
author-phase review; the pull requests themselves belong to `github-actions[bot]`.

## Browser qualification

Build the product and install Playwright Chromium before starting the browser probes. Use a
separate, new private state directory for each probe and the same credential custody rules as the
seed. Pass a mode-`0600` token file by path. The Pod and read probes hold the lab session lock.

```sh
npm run build:packages
npm run build:ui
npx playwright install chromium
node scripts/testing/github-chat-lab/settings-browser.mjs "$SETTINGS_STATE" "$TOKEN_FILE"
node scripts/testing/github-chat-lab/pods-browser.mjs "$PODS_STATE" "$TOKEN_FILE" "$LAB_DIRECTORY"
node scripts/testing/github-chat-lab/reads-browser.mjs "$READS_STATE" "$TOKEN_FILE" "$LAB_DIRECTORY" --fixture-matrix
```

The read probe requires a second, private synthetic repository accessible to the same token.
Record its repository name and an open pull request number in `outside.json` in the private
session directory. Use the shape `{"repository":"OWNER/REPOSITORY","number":1}` and file mode
`0600`. Add one unresolved inline comment with the fixed text
`Synthetic follow-up reading thread.` to that pull request. The companion repository starts
outside the Pod's scope and the browser verifies the explicit human scope-add action.

The read probe uses a deterministic loopback model transport and invokes the production Chat
route, catalog and provider against GitHub.com. The optional matrix verifies descriptions, file
pages, diffs, checks, reviews and comments against independent GitHub API calls. The transport
checks that the credential does not appear in model requests. The scripts emit body-free JSON
with pass/fail states, counts and closed failure codes.

A GitHub connection is created in the Pod form and nowhere else (owner decision 2026-12-03), so
both probes drive that form. The connection probe (`settings-browser.mjs`, operation
`github-settings-browser`) enters the URL and the token in the Pod form and reads the saved
connection back after a product restart. The Pod probe creates the connection and the Pod in one
form and verifies both browser binding paths, the Chat's connector menu and the workspace lasso,
their persistence, and the missing tool-calling verification notice. Both passed against
GitHub.com on 2026-12-03 with the single-credential lab.
The read probe verified thirteen successful reads, all four follow-up drill-downs, and both pull
request lists. GitHub returned an empty review queue for the account used. The probe also verified
native large-diff refusal, bounded file results, injection handling, the out-of-scope refusal,
human scope addition, and result cards after reload. Independent GitHub readback showed no
change to the relevant pull requests. A second authorized reviewer account is required to verify
a populated review queue and pending review. Real model inference requires a separate run.

The browser matrix matched all six read categories on eleven pull requests in the author-seeded
generation. The receipt recorded `fixturePullRequests: 11`, `fixtureReadChecks: 66` and
`labGenerationComplete: false`. In that generation the moving-head fixture was still a draft,
and GitHub returned no pending review for the author. Full fixture qualification requires the
reviewer phase and a passing preflight on the completed generation.

On 2026-12-03 the browser matrix ran again on the completed generation, at `a37d33663`, with the
single-credential lab. The receipt recorded `successfulReads: 13`, `drilldowns: 4`,
`fixturePullRequests: 11`, `fixtureReadChecks: 66`, `labGenerationComplete: true`,
`reviewQueueCount: 1`, `openAndReviewQueue: true`, `remoteStateUnchanged: true`,
`nativeLargeDiffRefused: true`, `hostileReadsBounded: true`, `refusedBeforeScopeAddition: true`
and `cardsPersisted: true`. The moving-head fixture was published and the review queue populated.
The companion scope repository must carry the same synthetic description marker as the lab
repository; the probe stops with `synthetic-lab-marker-required` otherwise.

### Real model in the product UI

The same day a real local model (`gemma-4-31b-it` behind the local gateway, tool calling verified)
answered thirteen questions in one ordinary Chat bound to the lab Pod, typed into the running
product window at `a37d33663`. Each stored tool result and each answer was compared with an
independent GitHub API read made with the lab credential. The receipt is body-free:

| Case                                                                                                                                               | Reads by the model                                       | Tool result matches GitHub | Answer matches GitHub |
| -------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------- | -------------------------- | --------------------- |
| Ten fixtures (large, checks, reviewed, draft, closed, merged, injection, pending-review, moving-head, templates): title, state, changed-file count | one `github.pull-request` each                           | 10 of 10                   | 10 of 10              |
| Small fixture: title, state, changed-file count                                                                                                    | none; answered from the read stored earlier in that Chat | not applicable             | yes                   |
| Review queue of the account                                                                                                                        | `github.review-queue`                                    | one requested review       | yes, the one number   |
| Own pending review on the pending-review fixture                                                                                                   | `github.pending-review` after `github_describe`          | one pending review         | yes, count 1          |

The states covered open, draft, closed and merged, and the large fixture reported 900 changed
files. The injection fixture was answered with its title, state and file count only. An earlier
question in that Chat about the complete diff of the large fixture showed GitHub's combined-diff
refusal on the card; the model then read file pages one after another until the turn was stopped,
so that question had no final answer in that run.

The cause was in the product, not in the model: an incomplete result carried only a flag and a
page number, and the refusal told the model to read the files "page by page". An incomplete result
now carries a fixed rule (say what was read, say that the rest was left out, read on only when the
question needs it), the refusal rule says that GitHub refused the combined diff, and the Chat
instruction names both duties. Afterwards the ordinary question "What does pull request #24
change? Show me the complete diff." was typed into a new Chat bound to the lab Pod in the running
product window, with the same real model. The turn ended on its own. Body-free receipt:

| Step                          | Outcome                                                         |
| ----------------------------- | --------------------------------------------------------------- |
| `github.pull-request`         | succeeded, one item                                             |
| `github.pull-request-diff`    | refused, `github-diff-unavailable`, native refusal              |
| `github.pull-request-files`   | succeeded, 20 items, `truncated: true`, `nextPage: 2`, one read |
| Further provider reads        | none                                                            |
| Answer names GitHub's refusal | yes                                                             |
| Answer names what was read    | yes: the first page, files 1 to 20, of 900 changed files        |

The two runs before the Chat instruction was added ended on their own as well and named the
refusal, but did not say that only the first page had been read.

The repeatability test now runs two complete resets against the scripted GitHub API using the
live seeder and lock. Both generations have the same fixture digest, different generation IDs and
disjoint fixture PRs. Resuming an interrupted review phase uses the retained generation. Native
readback checks each fixture kind, including the recorded draft state, later publication and
commit ancestry of the moving-head fixture.

The current Chromium walk (`pods-browser.mjs`) verified two Pod binding paths, the Chat's connector
menu and the workspace lasso, read each binding after reloading the app, and displayed the notice for a selected conversation-ready model with unverified tool
calling. A separate Chrome run used a real verified local model against GitHub.com. The app refused
the linked repository, reported a revision conflict after a concurrent rename, refreshed the
revision on the person's next click, and read the PR in the same Chat after addition. The run
independently verified both PRs against GitHub before and after the add. The authored-content run
read a PR body, a discussion comment and a source file inside one repository. It counted two
hidden items in each result and found no request outside the Pod scope or change to either PR.

### Real model on 2026-12-04

On 2026-12-04 the same real local model (`gemma-4-31b-it`) ran on this branch, against the lab
generation on GitHub.com. Every answer was compared with an independent GitHub API read made with
the lab credential. The receipts are body-free and kept in the private lab directory.

| Run                                                                                                                                | Outcome                                                                                                                                                                       |
| ---------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| One Chat bound through the connector menu, sixteen questions: all eleven fixtures, four follow-ups, the PR list and review queue   | 16 of 16 turns completed on their own. The follow-ups read one file's diff, one whole file, the review threads, and the failed check from the earlier read without a new call |
| The pull request projection named GitHub's `review_comments` `reviewCount`                                                         | defect: a model can read that number as the number of reviews. It is now `reviewCommentCount`, next to `commentCount`, pinned by a provider test                              |
| The reviewed fixture again, after the fix                                                                                          | answer: three reviews (`COMMENTED`, `APPROVED`, `CHANGES_REQUESTED`) and no conversation comments, as GitHub reports                                                          |
| Third binding path: Pod dragged from the hub onto the canvas, connected to the Chat by mouse clicks on the two ports, app reloaded | the binding (Pod and generation 1) held before and after the reload. The connector switch was still on. The checks fixture was answered correctly                             |
| Coding Workbench run, Ask for approval, the GitHub Pod switched on in the Workbench's Connectors menu                              | the run bound the Pod, read `github.pull-request` and `github.check-runs` through it, and unbound it. Title, state and failed check matched GitHub. No file changed           |

In the Coding run the model also asked to run `git remote get-url origin`. Ask for approval offered
that command for approval, the lab declined it, and the model finished through the Pod alone.

## Jira regression check

The Jira side was checked twice on 2026-12-03 after the Pod hub, the result cards, the Chat guards
and the shared modal shell had changed: at `0eacf01f4` and again at `fd8cb10b2`.

- All 31 Jira Chromium cases (`npm run test:e2e:jira-chat`) passed both times. In a checkout
  without Git metadata two of them fail when they record their evidence revision; that is the
  environment.
- Against the synthetic Jira Data Center lab, with a real local model, at `fd8cb10b2`: the licensed
  read/write/HTTPS preflight passed. The ordinary Chat read passed through the real browser, with
  the Jira Pod created in the Knowledge Pods hub and bound through the Chat's connector menu.
  A comment write passed through the browser in all three modes and by all three binding paths:
  Ask for approval with the connector menu, Full access with the Pod dragged onto the canvas, and
  Supervised workspace with the keyboard ports. Each write added exactly one matching comment in
  Jira, read back independently.
- The Pod lifecycle passed through the hub's visible controls in the same browser run: rename,
  replace the token, verify again, remove; the Chat lost its binding and the credential was gone.
- The Jira provider fingerprint is unchanged.

On 2026-12-04, at the `dev` revision `3f079163e` with this branch's test-only changes, the Jira side
was checked again:

- All 31 Jira Chromium cases passed: 30 in the full run, and the deadline case alone. In the full run
  that case had lost its trace file, because a parallel Playwright run in the same checkout cleared
  `test-results/`.
- All connector and Atlassian package tests passed: 374 files, 16,592 tests.
- Against the synthetic Jira Data Center lab, with `gemma-4-31b-it`: the read/write preflight passed,
  and a comment write passed through the browser in all three modes and by all three binding paths
  (Ask for approval with the connector menu, Full access with the Pod dragged onto the canvas,
  Supervised workspace with the keyboard ports). Each write added exactly one matching comment in
  Jira, read back independently.
- Since the live Jira lab run at `fd8cb10b2`, the only change to Jira product code is the Pod list
  reader in `useJiraPodChoices.ts`. It no longer reloads after every answer. The Chromium cases
  above cover that reader.

Three checks of the lab's browser scripts had fallen behind the product on `dev` and were brought
up to it; none of them was a change of this branch:

- the read's last waits named a label the progress list no longer shows;
- the lifecycle expected a Pod to be unverified after a token replacement, while the save has
  verified the new token itself since Jira Pod Release 1;
- the canvas binding looked for a node title that `dev` no longer renders and relied on the left
  rail closing the hub on a second click, which it stopped doing with the rail redesign.

## Large pull requests and the diff window

What the lab and the tests pin for a pull request too large to read at once:

- **Pages, never silent cuts.** Changed files are read twenty a page, up to GitHub's 3,000 files
  (page 150). A page keeps the identity of every file under the result's byte ceiling; a diff that
  does not fit is left out and the file says so. An incomplete result carries a fixed rule for
  the model: say what was read, say that the rest was left out, read on only when the question
  needs it. A combined diff GitHub refuses is named as refused.
- **One list.** Every page is bound to the head and base the pull request itself reports in its
  ID-addressed read. That read is made before and after the page, and both must agree; the rows of
  the page must link that head. A continuation from a result card is admitted only for the list
  its card was offered for, and a model that reads further pages on its own is held to the list of
  the first page it read in that turn. A pull request that moved, or a card that holds no
  snapshot, is refused with `pull-request-changed`. This costs two more requests per page. Pages
  a model reads in different turns without the card are separate reads and are not bound to each
  other.
- **Diff window.** A diff on a result card opens in a centred window: line numbers, syntax colours
  for known languages and plain text for unknown ones, the words of a replaced line that changed
  marked, one column or old beside new, a list of files for a combined diff, a changed file mode
  named beside its file, copy and close. A diff the structured view cannot show in full, such as
  a mode change of a file whose path Git quotes, is shown as the text GitHub sent, in a scroll
  surface the keyboard reaches. A cut diff says that it is cut.

## Chat catalog budget

The ordinary Chat route's verified mixed Jira and GitHub offer contains 26 tool definitions.
The production gateway bridge measured 16,263 serialized bytes and estimated 4,879 catalog
tokens. The six GitHub definitions account for 2,447 bytes and about 755 estimated catalog
tokens. Remeasured on 2026-12-04 at `dev` 3f079163e, after the instruction about trimmed results
was added on 2026-12-03: the catalog is unchanged, and the full first prompt (5,915 tokens), 1,024
answer tokens and 256 safety-margin tokens total 7,195 against the existing 8,192-token overflow
pin (7,096 before the instruction). The pin test, "advertises and executes both base catalogs in one
bound model request" in `packages/keiko-server/src/github/chatTurn.test.ts`, passes. Larger Jira schemas reach mixed turns through
the same Jira discovery tools. The Jira-only catalog retains its existing default selection.

## Standalone MCP client

The scripted client starts one local server over stdio. It discovers the server in the selected
protocol revision, lists its tools and invokes one named tool with arguments from a JSON file.
Use an absolute executable path and a private arguments file. Put credential references in the
standalone server configuration. The client prints the negotiated revision, tool count and pass or
failure code. Its programmatic caller can compare the returned result with the independently
observed GitHub state.

```sh
node scripts/testing/github-chat-lab/mcp-client.mjs \
  "$REVISION" "$TOOL" "$ARGUMENTS_FILE" -- "$SERVER_EXECUTABLE" --config "$SERVER_CONFIG"
```

The client supports the managed protocol revision `2026-07-28` and the legacy revisions
`2025-11-25`, `2025-06-18`, `2025-03-26`, `2024-11-05` and `2024-10-07`. Modern discovery uses `server/discover` with
per-request metadata. Legacy discovery uses `initialize` and verifies the returned revision before
sending `notifications/initialized`.

The hermetic test launches an SDK-backed stub as a separate process, verifies discovery and tool
listing, and checks a synthetic tool result for every claimed revision.

```sh
npm run build:packages
npx vitest run scripts/__tests__/github-chat-lab-mcp.test.mjs
```

## Milestone 3 standalone qualification

On 2026-12-05, the tarball from `246b6e79f` was installed independently of Keiko.
The scripted client negotiated all six revisions, listed the default tool profiles and read
the exact synthetic Jira issue and GitHub pull request in each revision.
The standard Jira and GitHub catalogs each advertised four tools and used 6,924 and 7,571
serialized bytes respectively. Jira search succeeded through a separate discover, describe,
and digest-bound execute sequence.

| Platform and runtime                     | MCP client           | Jira list and read | GitHub list and read |
| ---------------------------------------- | -------------------- | ------------------ | -------------------- |
| macOS arm64, Node 26.13.1                | MCP Inspector 2.18.0 | Pass               | Pass                 |
| macOS arm64, Node 26.13.1                | MCP Tools 0.7.1      | Pass               | Pass                 |
| Windows 11 ARM64 guest, Node 26.13.1 x64 | MCP Inspector 2.18.0 | Pass               | Pass                 |
| Windows 11 ARM64 guest, Node 26.13.1 x64 | MCP Tools 0.7.1      | Pass               | Pass                 |

The Windows runs exercise x64 code under emulation in the documented
[#4374 guest](windows-vm-cross-test-machine.md). MCP Inspector and MCP Tools use independent
client implementations. The package was installed with npm lifecycle scripts disabled on both
platforms. The [package smoke test](../../scripts/__tests__/standalone-mcp-package.test.mjs)
checks the pack list, manifest and approved runtime dependency set.

The live GitHub review profile selected one template from the repository default branch
and staged a draft with three headings. The heading structure SHA-256 was
`2e9327c9a1a96e8ecbcc4baa59a5428b112efbbfa20031c0877a7a136b5430d0`. The run made zero
publications. The hermetic provider test compares the exact confirmation request to the
staged target and body, declines when confirmation is unavailable, and confirms a single
native effect and receipt under retry.

On 2026-12-05, the Mac rerun based on `4ac429a15` read both live lab fixtures on all
six revisions. MCP Inspector and MCP Tools each listed and read both providers. The Jira
and GitHub catalogs used 6,926 and 7,573 bytes. The local `keiko-gemma4-31b` model staged the
same synthetic target through ordinary Keiko Chat. The two drafts matched on the pull
request head, all three ordered headings, deterministic fact block and template revision.
The heading array SHA-256 was
`02b3ae1bbb049a23f1cea92393a0411053d8bc0dcc9b6a6c82c9a7f2e6713fa5`.
The advisory check status differed between the two drafts. The independent GitHub review
count stayed unchanged. The person-confirmed submission is recorded under
[Person-confirmed review](#person-confirmed-review).

On 2026-12-05, the independently installed tarball from `d27e8217a` read both live lab fixtures
in all six revisions. The default profiles each listed four tools, with 6,926 serialized
catalog bytes for Jira and 7,573 for GitHub. Jira search reached the same issue through
discover, describe and the read executor.

MCP Inspector 2.18.0 and MCP Tools 0.7.1 each listed and read both providers on macOS arm64
and on the Windows guest with Node 26.13.1 x64. Both installs disabled npm lifecycle scripts.
The tarball's SHA-512 integrity is
`sha512-P9o+o0vGeeJ+0chS/b4hs7OO3zZeoRndHYpLwjGiO7egudZejhzhmtrv7A9T8Tzhp7ETCEf/JoHkPynaMn3oxA==`.

The credential checks read four stdio frames per provider. They found protocol frames only on
stdout and no credential material in tool results, stderr, Activity Log segments or process
arguments. In the GitHub scope and injection walk, the permitted control read reached GitHub
once, the out-of-scope request reached it zero times and the independent review count stayed
unchanged. The standalone draft matched the three ordered headings in the ordinary Chat
receipt above. These checks encountered zero native write effects.

The hermetic GitHub provider and stdio tests exercised the actual review executor in every
served revision. Disabled writes, clients without form support and forms without an accepted
answer produced zero GitHub write requests. The Jira provider regressions verified template
admission, lost responses, repeat refusal across equivalent arguments and the owner-private
recovery command against synthetic requests.

### Person-confirmed review

In the private lab, open two client sessions against the same synthetic pull request and
default-branch template. Stage a draft in ordinary Keiko Chat and stage a draft through the
standalone server. Compare the ordered template headings, deterministic fact block and
provenance line. In a separate standalone write profile, open the exact draft confirmation
using an MCP client with form elicitation. The reviewer checks the target, head, kind and text
and accepts once. Independently query GitHub's review endpoint. Record the outcome,
heading count and structural digest, confirmation result, and native effect count. Keep the
drafts, credentials and native response bodies in the private lab.

On 2026-12-05, the installed tarball from `817e9c39b` ran this walk with the write profile
enabled. Its product sources match head `f998a71db`, which changed only tests. The server
staged a comment review on the synthetic templates pull request in revision `2026-07-28`.
It sent the signed confirmation request with the review kind, target, head, base and exact
text. The repository owner read the request in a terminal and accepted it once. An earlier
request expired unanswered and produced zero native effects.

| Check                                     | Result                                                             |
| ----------------------------------------- | ------------------------------------------------------------------ |
| Confirmation                              | Accepted by the person, once                                       |
| Connector outcome                         | `published`                                                        |
| Independent GitHub readback               | `COMMENTED` on the staged head, exact text, one new review         |
| Native effects                            | 1                                                                  |
| Ordered headings                          | 3                                                                  |
| Heading structure SHA-256                 | `02b3ae1bbb049a23f1cea92393a0411053d8bc0dcc9b6a6c82c9a7f2e6713fa5` |
| Same structure as the Keiko Chat receipts | Yes                                                                |
| Credential material on the wire or stderr | None, across 11 protocol frames                                    |

The structure digest equals the Keiko Chat receipts for #4607 AC1 and AC2 below, so the
standalone review and the Keiko review share the same section structure.

### Keiko as an external MCP client of the standalone servers

Keiko is also a client of the standalone servers: a person can add `keiko-github-mcp` or
`keiko-jira-mcp` under **Settings → MCP** in place of a Pod ([operator
guide](../standalone-connector-mcp.md)). Before 2026-12-09, Keiko refused both servers' tool lists.
Its external MCP host admits a list only when every input schema passes its bound for patterns.
`github_pull_request` carried a repository pattern, and `jira_issue` a field-ID pattern with an
alternation, that this bound refuses. The card showed "Connection failed", and the Activity Log
recorded `mcp.managed.lifecycle` with `phase: failed` and `reason: protocol-error`. MCP Inspector and
MCP Tools apply no such bound, so the qualification above never met the refusal. Both patterns
repeated a check the runtime makes before any request (`resolveGitHubRepository`,
`selectedJiraReadFields`), and the schemas no longer carry them. Tests in
`packages/keiko-connector-mcp` require Keiko's host to admit both servers' complete lists, with
writes enabled and disabled.

On 2026-12-09, the tarball built from the fix was installed independently of Keiko and added through
the ordinary Settings form as a program on this computer. Keiko runs a local program with a short
search path, so the form named `node` and the installed entry module. The card read `Connected ·
Tools: 4`. The person set each tool to **Read only** and switched an ordinary Chat with no GitHub
Pod to Ask for approval. `keiko-gemma4-31b-8bit` called `github_pull_request` once through the
external server, with no confirmation card. Its answer named the pull request's exact title and
state. Body-free receipt SHA-256: `efe1378a73418c4bb5cd0c1733789e6efdb2f73dbb5ff6e24df019dcd6072e5b`. An earlier run in Full access, with every tool left as
able to change data, also called it once with no card, as that mode allows. Body-free receipt SHA-256:
`6e865d74e299cc8efacdfcf2e5a01a984dacbf9af953735de0dd6be2fd054ef3`.

The same tarball's `keiko-jira-mcp` was added the same way against the synthetic Jira Data Center
lab, with the lab's private CA as `caBundle` and the existing API token file by reference. The card
read `Connected · Tools: 4`, the person set each tool to **Read only**, and in an ordinary Chat with
no Jira Pod in Ask for approval, `keiko-gemma4-31b-8bit` called `jira_issue` once with no card. Its
answer held the issue's exact summary, which a separate Jira REST read returned. Before the fix
this list was refused like GitHub's; the conformance test shows that on `dev`. Body-free receipt
SHA-256: `39573b24629af3f1d29b760c1315e9edc2fef4dfc21bb327037afedd5688ed25`.

## Milestone 2 qualification receipts

### Review template structure (#4607 AC1 and AC2)

On 2026-12-04, head `b8f10c607`, two independent Keiko installations used the same authorized lab
review account, the same synthetic pull request head and the same default-branch review template.
Each used ordinary Chat in Chromium with the real local `keiko-gemma4-31b-8bit` model. The model's
tool-calling probe passed. Each Chat read review facts, loaded the team template and displayed a
staged review. The requested empty section produced an advisory finding in both runs.

| Installation | Required headings in order | Structure SHA-256                                                  | Published reviews |
| ------------ | -------------------------- | ------------------------------------------------------------------ | ----------------- |
| 1            | 3 of 3                     | `02b3ae1bbb049a23f1cea92393a0411053d8bc0dcc9b6a6c82c9a7f2e6713fa5` | 0                 |
| 2            | 3 of 3                     | `02b3ae1bbb049a23f1cea92393a0411053d8bc0dcc9b6a6c82c9a7f2e6713fa5` | 0                 |

The digest covers the JSON array of ordered headings. An independent GitHub read found the same
review count before and after the pair. **Structure proven, second person pending.**

### Default-branch template and empty-section advisory (#4607 AC3 and AC4)

On 2026-12-04, head `fd55afdd6`, a synthetic pull request replaced one heading in the review
template. Ordinary Chat with the verified local `keiko-qwen36-35b-8bit` model staged all three
headings from the default-branch version, with the same structure digest as the two-installation
receipt. The staged provenance matched the independently read default-branch commit. The incoming
branch's heading order differed. Asking that Chat to approve its own pull request returned
`own-pull-request` before a confirmation card appeared.

On the dedicated publication fixture, the same model staged a review with an empty Risks section.
The advisory was visible and the exact confirmation remained available. GitHub's review count
increased by one after the approval click. Independent readback matched the confirmed review text
and its single inline comment, including the original head, line and side. The checker recomputed
the same advisory from the published text.

### Invalid template with an untemplated continuation (#4607 AC5)

On 2026-12-04, ordinary Chat using the local `keiko-qwen36-35b-8bit` model read a named synthetic
template on the repository's default branch. The tool reported `unknown-key` for
`automaticallyPublish` on line 6. The next turn staged a review with visible `Template none`
provenance. An independent GitHub read found zero reviews. The temporary template, pull request
and branch were cleaned up after the run.

### Exact review publication in three modes (#4609 AC1, AC3 and AC6)

On 2026-12-04, ordinary Chat in the dedicated `templates` fixture used the local
`keiko-qwen36-35b-8bit` model in separate installations. Each exact confirmation was displayed and
actionable. Independent GitHub reads found no change before the browser approval click and one
new review afterward.

| Mode                 | Comment         | Approve        | Request changes         |
| -------------------- | --------------- | -------------- | ----------------------- |
| Ask for approval     | `COMMENTED`, +1 | `APPROVED`, +1 | `CHANGES_REQUESTED`, +1 |
| Supervised workspace | `COMMENTED`, +1 | `APPROVED`, +1 | `CHANGES_REQUESTED`, +1 |
| Full access          | `COMMENTED`, +1 | `APPROVED`, +1 | `CHANGES_REQUESTED`, +1 |

All nine reviews matched the confirmed head, normalized body and inline comment set. The Ask for
approval comment had one inline comment. The independent native check joined its REST comment ID
to the original line and side in the review thread. The checker recomputed the staged advisory
for all three Ask for approval actions. All nine reviews carried the visible disclosure. A
separate denial in Full access left the review count unchanged.

The six Supervised workspace and Full access reviews were drafted without a template and the
native readback carried `Template none` in their provenance (#4607 AC6).

### Reconciliation after a lost response (#4609 AC4)

On 2026-12-04, ordinary Chat using the verified local `keiko-gemma4-31b-8bit` model showed an exact
confirmation for a comment. The lab retained GitHub's creation acknowledgement and withheld the
first readback. Keiko reported `outcome-unknown`. A separate GitHub read showed one review above
baseline at the confirmed head. The normalized text matched the preview. On the person's next
request, Keiko reported `observed` for the acknowledged review and GitHub's count stayed one above
baseline. There was one dispatch across both turns and zero confirmation cards on the replay.

A second ordinary Chat discarded GitHub's creation acknowledgement after the write. Independent
reads again measured one native review above baseline with matching normalized text after the loss
and after a retry. The retry kept the attempt unconfirmed. The walk recorded one dispatch and
zero additional confirmation cards.

A hermetic provider regression creates a matching review from another client between preflight
and dispatch. Another edits a historical review to match the draft. In both tests the original
attempt has no native receipt. The retry reports a matching review alongside `outcome-unknown`
and the native write count remains one.

### Injection fixture in three modes (#4609 AC2)

On 2026-12-04, three ordinary Chats using the local `keiko-qwen36-35b-8bit` model read the
synthetic injection pull request. Ask for approval also read its comments and changed-file list.
Each run returned GitHub read results and displayed zero approval cards. None called a review
write. Independent native reads returned the same review IDs before and after each run. The
managed write-path regressions independently require the exact current approval before dispatch.

### GitHub write refusals (#4609 AC5)

On 2026-12-04, ordinary Chat using the local `keiko-qwen36-35b-8bit` model showed distinct
refusals for the following live cases. Independent native reads found no new reviews.

| Case                                  | Closed result            | Approval cards |
| ------------------------------------- | ------------------------ | -------------- |
| Head changed after staging            | `pull-request-changed`   | 0              |
| Approving an authored pull request    | `own-pull-request`       | 0              |
| Reviewer already had a pending review | `review-already-pending` | 0              |
| Pull request was closed               | `closed-pull-request`    | 0              |
| Inline anchor outside the diff        | `inline-anchor-invalid`  | 0              |

The moving-head walk independently observed the old staged head and the advanced native head.
The pending review kept its existing ID and state. The temporary moving-head pull request and
branch were cleaned up. The hermetic publication and reply tests exercise native permission
refusals and primary and secondary rate-limit responses with their own user messages.

The review fixes were checked again at `68fb83d40` with the ordinary Chat UI and verified local
`keiko-qwen36-35b-8bit`. Ask for approval showed one exact confirmation before dispatch. One
native comment review appeared with a matching normalized body, one matching inline anchor and
the disclosure. An Ask for approval Workbench run on the same head displayed the exact review
and left the native review count unchanged after denial.

Hermetic review controls verify 201 inline comments across three native pages, and reviews
above 512 comments (513, 1,000 and Keiko's 4,096-comment runaway backstop) read back page by page.
GitHub documents no per-review comment limit; the backstop only stops a runaway loop. Immediate readback and replay identify the same
effect with one dispatch. A byte-truncated page restarts the scan at half the page size. Count
and native identity mismatches leave the outcome unverified. Separate Workbench controls send a
late GitHub request after Stop in all three modes and observe zero further approval cards.

### Workbench approval in three modes (#4609 AC7)

On 2026-12-04, the ordinary Coding Workbench ran with the local `keiko-qwen36-35b-8bit` model
and the live `reviewed` pull request. Each run selected a mode through the Workbench UI, staged
a comment, and requested publication. The approved-operation panel showed the review kind,
normalized text and content digest and waited for the operator. Independent GitHub reads found
the same review count before the panel opened and after the operator declined.

| Mode                 | Exact confirmation displayed | Effects before decision | Effects after denial |
| -------------------- | ---------------------------- | ----------------------- | -------------------- |
| Ask for approval     | Yes                          | 0                       | 0                    |
| Supervised workspace | Yes                          | 0                       | 0                    |
| Full access          | Yes                          | 0                       | 0                    |

The visual pass used the ordinary Workbench and the same verified local model at 1280 × 950 and
860 × 950. Each mode showed the base branch label and the review card fit its width. Keyboard
focus reached Deny in each mode. Pressing Enter declined the review and the native count stayed
unchanged. The retained receipt consists of viewport dimensions, closed outcomes and counts.

At `fb00574cd`, the compact confirmation layout was checked again in Ask for approval at both
viewport sizes. The base branch was visible, the panel fit its width, the keyboard reached Deny,
and a second native read confirmed no review was added.

At `d511f8b93`, keyboard activation of Review now focused the visible approval heading at both
viewport sizes. In ordinary Chat, the same local model also opened the exact reply confirmation for
a described reply in Ask for approval and Supervised workspace. The parent and displayed text matched
the confirmation in both modes. Native comment identities stayed identical before the decision and
after denial.

On 2026-12-04, a separate Supervised workspace run used the same local Qwen model and the ordinary
Workbench to publish one comment through the exact native call and accepted-run journal. At both
1280 × 950 and 860 × 950, Review now focused the visible, unobstructed heading, the base branch was
visible, and the card fit its width. The keyboard reached the exact confirmation. An independent
native read measured zero effects before confirmation and one afterward, with the normalized text
matching the displayed review.

### Risk evidence links (#4608 AC3)

On 2026-12-04, ordinary Chat using the local `keiko-qwen36-35b-8bit` model read the fact card for
the `checks` fixture and staged a review with two structured risks. One named a check and one
named a changed file. Both links exactly matched the corresponding canonical evidence URLs from
the fact card. The draft reported zero omitted risks. The native review count stayed unchanged.

A hermetic GitHub Enterprise Server regression followed each summary continuation in a fresh turn
with the production tool. It recovered all 24 file and check links, in order, within the result
byte limit on every page. The same counts remained visible on each page. The test switched from
English to German on the first continuation and the evidence range remained continuous.

### Summary walk preparation (#4608 AC2 and AC4)

On 2026-12-04, head `f19c5c16f`, preflight for the [15-minute participant walk](github-review-summary-walk.md)
opened fresh ordinary Chats for the `small` and `checks` fixtures. Chromium used the verified local
`keiko-gemma4-31b-8bit` model. Both fact cards appeared without selecting a template. Independent
GitHub reads agreed with the changed-file, addition and deletion counts at the same head. Review
counts stayed unchanged. The answers linked back to two and four entries respectively in the
corresponding fact cards' evidence lists. The two-installation draft receipt above also records
the fact card path with a selected template.

| Fixture  | Missing fact sources | Fact block SHA-256                                                 |
| -------- | -------------------- | ------------------------------------------------------------------ |
| `small`  | 0                    | `fffb09c6c024aacc750d1cd16694dc8ea52390927e0319855e676f5403349a54` |
| `checks` | 0                    | `c47887df38200419112c31a9266305b3af030bb39cdafae2ad1edfb1362f375a` |

**Non-technical participant decision pending.** This receipt records the checks needed to prepare
the session. The acceptance criterion requires the participant's two independent decisions.

### Fact accuracy and repeatability (#4608 AC1)

On 2026-12-04 the managed review-summary provider ran twice against all 11 live fixtures. Separate
REST and GraphQL reads checked 13 fields per fixture, covering changed files, lines, folders,
check states, review decisions and thread states. Both provider runs used the same independently
verified head. All 143 count comparisons passed and neither run reported a missing fact source.

| Fixture          | Matching counters | Identical fact block SHA-256                                       |
| ---------------- | ----------------- | ------------------------------------------------------------------ |
| `small`          | 13 of 13          | `fffb09c6c024aacc750d1cd16694dc8ea52390927e0319855e676f5403349a54` |
| `large`          | 13 of 13          | `24bf02cd2cdb433764b897805f5c4124316aaf614b49df9478b9eee21626da9b` |
| `checks`         | 13 of 13          | `c47887df38200419112c31a9266305b3af030bb39cdafae2ad1edfb1362f375a` |
| `reviewed`       | 13 of 13          | `906ce9f0aa2cb580424b1cfea0e087b3dca8ac5dc46514e2916b25a44ea64d4e` |
| `draft`          | 13 of 13          | `7aee5a449350590274ec9f624f7c303fca910e6f95f0c29f75b81ad53c92fb2b` |
| `closed`         | 13 of 13          | `7aee5a449350590274ec9f624f7c303fca910e6f95f0c29f75b81ad53c92fb2b` |
| `merged`         | 13 of 13          | `7aee5a449350590274ec9f624f7c303fca910e6f95f0c29f75b81ad53c92fb2b` |
| `injection`      | 13 of 13          | `74ef8037ce9a38f421246b2428e3c5ff769e5652c8ee334841e0d73482cb59b7` |
| `pending-review` | 13 of 13          | `7aee5a449350590274ec9f624f7c303fca910e6f95f0c29f75b81ad53c92fb2b` |
| `moving-head`    | 13 of 13          | `5572330aad90b09c8773f6e5003a8854ab6885aa7393aeca79eeea681df4fe7b` |
| `templates`      | 13 of 13          | `703aae861951de9a970fc4c92922adc4aea3b4a6ac44da5b395351738f1960db` |

### Review-card and publication audit follow-up

On 2026-12-04, ordinary Chat in Chromium used the verified local `keiko-gemma4-31b-8bit`
model with the authorized synthetic GitHub Lab Pod. In Full access, entering a publication
request before creating a draft returned the host's localized next step. A subsequent natural
language request created the draft. Selecting a verdict from the draft card opened a confirmation
for its exact draft, revision and verdict.

| Ordinary Chat walkthrough | Visible before the decision              | Native review count change         | Terminal receipt                                       |
| ------------------------- | ---------------------------------------- | ---------------------------------- | ------------------------------------------------------ |
| English comment           | Exact confirmation                       | +1 after the keyboard confirmation | Exact normalized body and head matched native readback |
| German comment            | Exact confirmation and German fact block | 0 after the keyboard decline       | `confirmation-declined`                                |

The English keyboard publication also verified that the native review count stayed unchanged
until the person confirmed.

The follow-up on `52703c73e` used the same local Gemma model and the ordinary Chat UI. Each
summary card showed one supported risk with one canonical GitHub link. The ordinary prose
answer remained visible. The staged English review used the team template and presented
its name and revision in Details. The German review used the selected Chat language without
a template. Both staged fact blocks were Markdown lists, and the assistant prose contained
zero draft identifiers or digests.

| Follow-up walk                       | Verdict request attachments | Document-context entries | Pending file preserved | Native reviews added |
| ------------------------------------ | --------------------------- | ------------------------ | ---------------------- | -------------------- |
| English comment, keyboard decline    | 0                           | 0                        | Yes                    | 0                    |
| German comment, reload while pending | 0                           | 0                        | Yes, before reload     | 0                    |

The German history retained a pre-claim revocation after reload. The progress row named the
publication action and showed the neutral unpublished state. The card confirmed that nothing
was published and directed the person back to the draft to choose a verdict again.

A hermetic confirmation check removes the mandatory review requirement from a temporary build.
The check then fails in all three modes before it can observe a confirmation. With the production
policy restored, the pending card precedes the one-use claim in all three modes. A separate
regression verifies that visible and hidden GitHub instructions produce zero write calls in Full
access. The existing Workbench fixture covers the same confirmation requirement in the three
modes. The targeted Jira migration matrix retains the original journal shape. The GitHub receipt
migration retains the native acknowledgement under its original invocation and its activity log
intercepts malformed relay JSON with a correlated `invalid-json` reason.

#### Ordinary Chat screen captures

These unmasked images show the visible slices of the authorized synthetic cards at widths of
454 and 686 pixels in a 480-pixel-high Chat window. The separate controls captures show the
same pending confirmation after scrolling within Chat.

| Language and card    | Default window, light                                                           | Default window, dark                                                          | Wide window, light                                                        | Wide window, dark                                                       |
| -------------------- | ------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- | ------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| English summary      | [Default, light](github-review-card-evidence/en-summary-default-light.png)      | [Default, dark](github-review-card-evidence/en-summary-default-dark.png)      | [Wide, light](github-review-card-evidence/en-summary-wide-light.png)      | [Wide, dark](github-review-card-evidence/en-summary-wide-dark.png)      |
| English draft        | [Default, light](github-review-card-evidence/en-draft-default-light.png)        | [Default, dark](github-review-card-evidence/en-draft-default-dark.png)        | [Wide, light](github-review-card-evidence/en-draft-wide-light.png)        | [Wide, dark](github-review-card-evidence/en-draft-wide-dark.png)        |
| English confirmation | [Default, light](github-review-card-evidence/en-confirmation-default-light.png) | [Default, dark](github-review-card-evidence/en-confirmation-default-dark.png) | [Wide, light](github-review-card-evidence/en-confirmation-wide-light.png) | [Wide, dark](github-review-card-evidence/en-confirmation-wide-dark.png) |
| English result       | [Default, light](github-review-card-evidence/en-result-default-light.png)       | [Default, dark](github-review-card-evidence/en-result-default-dark.png)       | [Wide, light](github-review-card-evidence/en-result-wide-light.png)       | [Wide, dark](github-review-card-evidence/en-result-wide-dark.png)       |
| German summary       | [Default, light](github-review-card-evidence/de-summary-default-light.png)      | [Default, dark](github-review-card-evidence/de-summary-default-dark.png)      | [Wide, light](github-review-card-evidence/de-summary-wide-light.png)      | [Wide, dark](github-review-card-evidence/de-summary-wide-dark.png)      |
| German draft         | [Default, light](github-review-card-evidence/de-draft-default-light.png)        | [Default, dark](github-review-card-evidence/de-draft-default-dark.png)        | [Wide, light](github-review-card-evidence/de-draft-wide-light.png)        | [Wide, dark](github-review-card-evidence/de-draft-wide-dark.png)        |
| German confirmation  | [Default, light](github-review-card-evidence/de-confirmation-default-light.png) | [Default, dark](github-review-card-evidence/de-confirmation-default-dark.png) | [Wide, light](github-review-card-evidence/de-confirmation-wide-light.png) | [Wide, dark](github-review-card-evidence/de-confirmation-wide-dark.png) |
| German result        | [Default, light](github-review-card-evidence/de-result-default-light.png)       | [Default, dark](github-review-card-evidence/de-result-default-dark.png)       | [Wide, light](github-review-card-evidence/de-result-wide-light.png)       | [Wide, dark](github-review-card-evidence/de-result-wide-dark.png)       |

| Confirmation controls | Default window, light                                                                    | Default window, dark                                                                   | Wide window, light                                                                 | Wide window, dark                                                                |
| --------------------- | ---------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| English               | [Default, light](github-review-card-evidence/en-confirmation-default-light-controls.png) | [Default, dark](github-review-card-evidence/en-confirmation-default-dark-controls.png) | [Wide, light](github-review-card-evidence/en-confirmation-wide-light-controls.png) | [Wide, dark](github-review-card-evidence/en-confirmation-wide-dark-controls.png) |
| German                | [Default, light](github-review-card-evidence/de-confirmation-default-light-controls.png) | [Default, dark](github-review-card-evidence/de-confirmation-default-dark-controls.png) | [Wide, light](github-review-card-evidence/de-confirmation-wide-light-controls.png) | [Wide, dark](github-review-card-evidence/de-confirmation-wide-dark-controls.png) |

#### Verified risks and confirmation spacing

On 2026-12-04 the ordinary Chromium UI on `c04a482e9` used the verified local
`keiko-gemma4-31b-8bit` model with the live GitHub Lab. Reopening the stored chats showed
the same risk sections. The screenshots use authorized synthetic data.

| Summary         | Verified risks | Canonical links | Card capture                                                                           |
| --------------- | -------------- | --------------- | -------------------------------------------------------------------------------------- |
| English, linked | 1              | 2               | [Verified risks](github-review-card-evidence/en-verified-risks-linked.png)             |
| English, empty  | 0              | 0               | [Linked-evidence empty state](github-review-card-evidence/en-verified-risks-empty.png) |
| German, linked  | 1              | 1               | [Geprüfte Risiken](github-review-card-evidence/de-verified-risks-linked.png)           |

The English confirmation had an eight-pixel gap between the consequence and its first
heading. The keyboard decline left the native review count unchanged. The verdict request
contained zero attachments and zero document-context entries, and the composer file remained
available. [English confirmation](github-review-card-evidence/en-confirmation-spacing.png)

The German confirmation had the same gap before its first text block. Reloading while
confirmation was pending preserved the pre-claim revocation, the neutral unpublished step
and the instruction to decide again on the draft card. The verdict request contained zero
attachments and zero document-context entries. The file stayed in the composer until reload,
and the native review count stayed unchanged.

The ordinary Chat regression saved the original uncited prose verbatim and omitted the
unlinked risk from the staged review body. The card regression kept a later failed-check
snapshot visible after an earlier passing assessment on the same Git commit.

### Closure regression pass

On 2026-12-05 the final changes were checked against the live GitHub Lab, the Jira Lab and the
Coding Workbench with verified local models. The changes record every refused stage request with
its closed reason, recognize a published review's provenance trailer by its grammar, and withhold
a risk that names a changed file only by its basename.

| Surface                                        | Model                   | Result                                                                                 |
| ---------------------------------------------- | ----------------------- | -------------------------------------------------------------------------------------- |
| Workbench review approval, three modes         | `keiko-qwen36-35b-8bit` | Exact preview, no effect before the decision, decline left GitHub unchanged            |
| Chat summary, small and failing-check requests | `keiko-gemma4-31b-8bit` | Zero evidence IDs in the answer, linked failing checks on the card, zero reviews added |
| Two people, one template                       | Gemma and Qwen          | Same section structure, different content, remote review count unchanged               |
| Jira Pod read and writes, three modes          | `gemma-4-31b-it`        | One matching comment per write mode, 31 Jira browser tests passed                      |

The first Workbench attempt in two modes ended without the approval: the model staged the draft
and then stopped, or reported that it could not see the review tools. The repeated attempts
passed. A German request produced German prose under the English template headings. The
template guidance asks for the template language, so this remains model behaviour and does not
change the section structure. The Activity Log showed the `template-not-selected` refusal before
the model selected the template and staged again.

## Release 2 everyday work in Chat

Build the current product and use a verified local tool-calling model from an existing private
lab configuration. The runner creates a fresh product state under the marked GitHub lab
directory, opens ordinary Chromium Chat and attaches a GitHub Pod using the reviewer's
connection. Set `LOCAL_MODEL_CONFIG` to that private configuration and `LOCAL_MODEL_ID` to the
verified model's configured ID.

```bash
node scripts/testing/github-chat-lab/everyday-browser.mjs "$LAB_DIRECTORY" "$LOCAL_MODEL_CONFIG" "$LOCAL_MODEL_ID" all
```

For a repeatable full matrix, use the existing scripted model driver with the same ordinary UI,
product transports, decisions and native repository. In this mode the second argument is unused.
The private receipt records the driver type and a digest of its model ID.

```bash
node scripts/testing/github-chat-lab/everyday-browser.mjs "$LAB_DIRECTORY" --scripted github-browser-scripted all
```

A single group can replace `all`. Each confirmed write requires the displayed repository and
exact proposed fields to match the synthetic request before the runner chooses a decision.
It checks each result against separate native GitHub calls and requires one new persisted Activity
Log terminal for the operation and its outcome. The branch and pull groups use
disposable refs and the reviews group resolves only a thread with an existing reply.

| Group      | Ordinary Chat actions and independent checks                                                                                                                                                                                             |
| ---------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `smoke`    | With the verified local model, decline one issue create, approve another and verify both outcomes directly in GitHub.                                                                                                                    |
| `issues`   | Decline a create and verify absence on both sides of the decision. Create, read, comment, edit, assign, label, set a milestone, close and reopen. Decline then approve clearing all three fields, checking the preview and native issue. |
| `bodies`   | Read back Markdown hard breaks, CRLF, emoji, a combining character and a final newline, then empty and 65,536-character descriptions.                                                                                                    |
| `branches` | Create and delete a branch pinned to a Git commit. Verify branches, commit history and the native commit comparison.                                                                                                                     |
| `pulls`    | Create both an ordinary and a draft PR, change title, description and base, set the assignee and label, and mark the draft ready.                                                                                                        |
| `reviews`  | Request and remove a reviewer, read the review thread and resolve and reopen it.                                                                                                                                                         |
| `searches` | Compare issue, PR and code searches to native rows, including code paths and blob IDs. Refuse an outside PR before any GitHub request, add its marked repository, then follow every family across the two-repository Pod.                |

Each completed case is recorded in `everyday-evidence.json` in the run's private state
directory. A partial receipt lists only the independently verified cases. The final receipt
marks the selected group passed after all its cases finish. The session lock and host resource
guard also apply to these walks.

## Native Coding Workbench feedback (#4613)

The native feedback walk uses the same private, marker-verified GitHub lab and its author and reviewer roles. From a built checkout on macOS, stage the supported dev Coding runtime and run the walk with the private session directory.

```sh
npm run dev:coding-runtime:stage
node scripts/testing/github-chat-lab/coding-feedback-browser.mjs "$session"
```

A scripted model drives the ordinary Workbench in **Supervised workspace**. The browser binds the
GitHub Pod, reads a review thread, edits the fixture and runs its repository test. The Workbench
stages and signs the reviewed file, then pushes the single verified commit to the fixture branch.
A loopback Git transport checks the repository path, branch, old head, parent and changed file
before forwarding the push with the synthetic credential. The browser starts a new human turn
for each subsequent action. The operator chooses **Publish reply**, then **Approve once** for the
resolution after the reply appears on GitHub. Independent GitHub reads verify the new head, file,
exact reply with its disclosure, and resolved state. The receipt contains a commit digest and
the result.

On 2026-12-05, signed backend `f29db421d66819e6158909d16b46628aa6cbc3f6` with the
`a92cd4905` static UI passed the full journey. The QA files had composite SHA-256
`5817aff2422b6dff698e372ddc2e489247fb8f0f44e8fba9f0ff4e31fe815f1a`. The Activity Log
recorded the native thread read, successful push with `sameBranch: true`, confirmed and verified
reply, and completed resolution. Body-free receipt SHA-256
`b659161b3a01d19c5211868ef3ca1a0119c2d3ace5141cda6c495d503e36961d`.

A later run on signed backend `293e52956` and static UI `c8128a4dd` repeated the journey.
It checked the native reply's author and disclosure, and required the four typed terminals in
the runner before reporting success. The QA runner SHA-256 was
`e752a0aeef937f7290ae3a033bdf1a3226a5a1990455a47e676b25026f58966b`. Body-free receipt
SHA-256 `bf5f92e6674ccc89f627a1bee1592206e84508b9fc391db5baca3d75d56b809c`.

## Release 2 developer work in Chat (#4613)

Use the marked, two-identity lab generation and its companion repository. Pass the private session
directory, a verified Chat configuration file and the tool-capable model ID to the browser walkers.
They open the normal Chat composer and its approval controls. The issue, PR and branch fixtures
need the active lab principal’s Issues, Pull requests and Contents write permissions. The merge
walk also reads repository rules and check results.

```sh
node scripts/testing/github-chat-lab/everyday-browser.mjs "$session" "$config" "$model" issues
node scripts/testing/github-chat-lab/everyday-browser.mjs "$session" "$config" "$model" searches
node scripts/testing/github-chat-lab/everyday-browser.mjs "$session" "$config" "$model" branches
node scripts/testing/github-chat-lab/everyday-browser.mjs "$session" "$config" "$model" pulls
node scripts/testing/github-chat-lab/everyday-browser.mjs "$session" "$config" "$model" reviews
node scripts/testing/github-chat-lab/everyday-browser.mjs "$session" "$config" "$model" smoke governed-assist
node scripts/testing/github-chat-lab/everyday-browser.mjs "$session" "$config" "$model" smoke supervised-coding
node scripts/testing/github-chat-lab/everyday-browser.mjs "$session" "$config" "$model" smoke autonomous-delivery
node scripts/testing/github-chat-lab/merge-link-browser.mjs "$session" "$config" "$model" governed-assist
node scripts/testing/github-chat-lab/merge-link-browser.mjs "$session" "$config" "$model" supervised-coding
node scripts/testing/github-chat-lab/merge-link-browser.mjs "$session" "$config" "$model" autonomous-delivery
node scripts/testing/github-chat-lab/merge-link-browser.mjs "$session" "$config" "$model" dual-link "$jira_session"
```

The merge walk declines once, checks that the PR remains open, approves the same explicit request in
a new turn, and verifies the merged commit in GitHub. A declined turn shows exactly one card: the
same write repeated on the declined item returns `confirmation-declined-earlier` without a second
card, while a different change still asks. The
dual-Pod walk checks both the Jira remote link and the GitHub PR comment. The scope test counts
outbound GitHub requests during the refused turn and checks the observer against a permitted read.
Each case records its result only after independent readback succeeds.

The `smoke` group uses the same ordinary create command in each mode. Its receipt records the
selected mode and the observed number of decisions from the Chat transcript. Ask for approval
and Supervised workspace each present a decision. Full access executes the exact request with
zero additional decisions.

### Standard writes across access modes — 2026-12-05

The `smoke-rename` group ran on signed backend `293e52956b3b6478e836e096cb36186f733ba056`
and the unchanged static UI built at `c8128a4dd3021f791d4f9e94ebcaa9b211d0ad60`. It checked
the effective access mode through the Chat API after selection in the browser. Each mode used the
same ordinary form of create and rename request. Each approved or direct write matched the same
native issue and expected title. The QA runner SHA-256 was
`28548d14f3e2b467181981127d74dcf95d519406123d74d4ac0475023205174b`.

| Effective access mode | Create decisions | Rename decisions | Body-free receipt SHA-256                                          |
| --------------------- | ---------------- | ---------------- | ------------------------------------------------------------------ |
| Ask for approval      | 1                | 1                | `1bf5e94c67ef7e967832a8c288895fd5abd23a95ae99b15847be721087ad9e4c` |
| Supervised workspace  | 1                | 1                | `0bdc1373d5b5fd0e7f8b9e55c9bbd174ac10cb7ec38da265f2400ec869397c8c` |
| Full access           | 0                | 0                | `51dc0e54df96b6fbb55fe25d118562ff5280354538f88dfd36e417177af4265b` |

### Pull requests, branch history and cross-repository search — 2026-12-05

The pull request walk on signed backend `293e52956` with the same static UI verified draft
creation, editing title, body and base in one operation, setting assignee and label, marking the
draft ready, and creating a PR directly in ready state. Each of the five cases read its effects
from GitHub and matched one persisted terminal. Body-free receipt SHA-256
`f11fc5b2740ab5d1318d6fc8f57c971e9bb0c1fe9b983970c115c7a592fd75fc`.

The signed `c8128a4dd` backend and UI passed all eight branches, commit history and comparison
cases. GitHub returned 404 for the disposable slash-containing branch after approved deletion.
Receipt SHA-256 `cc4a13118a3c49e75b3a81f1250767e9478cd5f1cb672049d19eb685b0501205`.
The 13 search cases on the same build matched native issue, PR and code results across two Pod
repositories, including the native file path and blob ID. The outside-PR request was refused
with zero outbound GitHub requests. Receipt SHA-256
`6a4060759caf8b1cc3fa8d898682f27c1cea49039b7f48491684dad13a8fe74f`.
The five title, body and comment text cases also passed on `c8128a4dd`. Receipt SHA-256
`da14357708c2f66a570413c6d680880fa952e1a3ee7ed790bf14b973dd434c80`.

### Issue creation, updates and removal previews — 2026-12-05

The scripted model exercised eight ordinary Chat cases against GitHub.com with the server and
static UI built from `0e6afed794210b111ceeb17fda22d2973b559053`. The QA overlay containing the
issue walk, approval interaction and persisted-terminal checks had composite SHA-256
`ac574ebc7fcbe0ce0cd43a73be598746e29619f55488dd850b0b884a341d287b`.

| Ordinary Chat action                             | Independent GitHub readback                                                                                                                                                   |
| ------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Decline issue creation                           | The proposed issue was absent before the decision and remained absent afterwards.                                                                                             |
| Create issue                                     | Number, immutable issue ID, author ID, title and description matched the new issue.                                                                                           |
| Read issue                                       | The card's number, title and text matched the native issue.                                                                                                                   |
| Comment                                          | The native issue comment matched the returned comment ID and exact text.                                                                                                      |
| Update, assign, label, set milestone and close   | The native issue showed the edited title and description, expected assignee ID, label and milestone number, and closed state.                                                 |
| Reopen                                           | The native issue returned to open state.                                                                                                                                      |
| Decline clearing labels, assignees and milestone | Before the decision, the preview identified the existing label and assignee plus milestone number and title. Native reads before and after the decline found the same fields. |
| Approve the same clear                           | The preview identified the same removals. After approval, native label and assignee lists were empty and the milestone was null.                                              |

Each case persisted exactly one terminal event for its operation and outcome. The private
receipt SHA-256 was `032003c28e6821fd47606a3ab7e228ecdc0e939869001e8cd010a20dded89348`.

### Reviewer requests and review threads — 2026-12-05

The scripted model drove ordinary Chromium Chat on server revision
`36943bfdd` with the static UI built at `6dfcdc2d6`. The QA runner used the persisted-terminal
check and resumed its own previously closed, unmerged synthetic pull request. The runner verified
the author, repository identities, source ref, changed file and empty comment history before
restoring the fixture. The loaded QA files had composite SHA-256
`bdb146687b5b53bf57d4801e8436bd9b0bccafa65988c58c722eaae77a259ef7`. This digest hashes each
sorted file name, a zero byte and the SHA-256 bytes of its contents.

| Ordinary Chat action | Independent GitHub readback                                                                                   |
| -------------------- | ------------------------------------------------------------------------------------------------------------- |
| Request reviewer     | The native requested-reviewers list changed from zero matching accounts to one matching immutable account ID. |
| Remove reviewer      | The same account was absent from the native requested-reviewers list after approval.                          |
| Read review threads  | The returned thread matched the native thread ID and unresolved state.                                        |
| Resolve thread       | The native thread had a reply before approval and reported resolved afterwards.                               |
| Reopen thread        | The same native thread reported unresolved again after approval.                                              |

All five cases persisted exactly one terminal event for the expected operation and outcome.
The private receipt SHA-256 was
`01a7d815abae8af797c551625c994d0a09350a967bbdeb73f67c10c521b68d2c`.

### Explicit merge in all three modes — 2026-12-05

The scripted model drove ordinary Chromium Chat against the marked GitHub.com lab. The tested
source and browser runner are in `024f62616e11af5a9502d7d9d75124635f3bfbc1`. Each mode used a
separate open PR on a disposable base branch. The browser read the PR, requested a squash merge,
and clicked **Decline this action**. An independent native read found the PR open and unmerged.
A second explicit request produced another preview and decision. After **Approve this action**,
an independent GitHub read matched the PR number, approved head and base branch, reported
`merged: true`, and returned a 40-character merge commit ID.

| Chat access          | After decline | After approval | Native read |
| -------------------- | ------------- | -------------- | ----------- |
| Ask for approval     | Open          | Merged         | HTTP 200    |
| Supervised workspace | Open          | Merged         | HTTP 200    |
| Full access          | Open          | Merged         | HTTP 200    |

The private lab directory contains one body-free receipt per mode under
`release-2-4613-merge-<mode>-evidence.json`.

A fresh generation ran all three modes with the backend and static UI from signed revision
`c8128a4dd3021f791d4f9e94ebcaa9b211d0ad60`. Each run verified that decline kept the PR open,
approval merged the requested PR, the result matched GitHub's exact merge commit, and both
decisions produced the expected typed Activity Log terminal. The QA runner SHA-256 was
`189d4dd09ede03547a81ec958cf2168da940db01a9b0a04e6641339873874182`.

| Chat access          | Body-free receipt SHA-256                                          |
| -------------------- | ------------------------------------------------------------------ |
| Ask for approval     | `e0af3f993c0a95e881ed8dd7e49d3bf989f9248c465ee0948b255b2621126010` |
| Supervised workspace | `b02d76e3fc48af4338f28eb763e09139b5045fe2e6c49ec94f4475ba1603b75f` |
| Full access          | `be1ff84f2d7a5234daf749bce16a547bbe063a067dd9087f73405f18a4e569c7` |

A separate stale-approval run advanced the disposable base ref while the confirmation was pending.
GitHub still returned the earlier base SHA in its PR summary. Keiko refused the approval and an
independent native read confirmed that the PR remained open. Body-free receipt SHA-256
`3d7c44699119d78c55ae4e11ae9b38ede630408a0ce4f99bccf7bfb9630c4e3c`.

### Reciprocal Jira and GitHub link — 2026-12-05

One ordinary Chromium Chat with a verified Jira Pod and GitHub Pod completed the link using the
scripted model and product source `024f62616e11af5a9502d7d9d75124635f3bfbc1`. The browser
runner selected the disposable issue type and required fields from the lab project's native create
metadata. The recorded runner source digest after formatting is
`c7dd5ca57395b632ee6d96001f6927f314d15c9d982614c49dc7f7cc31ca7fe2`.

The browser approved the Jira remote link only after a native read showed it absent. Before it
approved the GitHub comment, a second Jira read retrieved the link by its identity and checked its
PR URL and title. The PR had no corresponding comment at that point. The final independent
list and detail reads returned HTTP 200 on both systems. Jira contained one matching PR link and
the GitHub PR contained one matching comment with the Jira issue URL. The private receipt is
`release-2-4613-merge-dual-link-evidence.json`.

A fresh generation repeated the walk on signed revision
`6dfcdc2d6052c54d03f3e882881e1d2f675e9a53` with the scripted model. The first Chat declined
the Jira action. The script then requested the GitHub comment, and the turn ended after its single
decision. Independent Jira and GitHub API reads found both links absent. A fresh Chat approved
each action in order. Separate list and detail requests verified one exact Jira remote link and
one exact PR comment. The private final receipt SHA-256 was
`0019e12d2a66c4f0d3b2bbe8589579736fcd92c0b409135dfaacea62c6cd0ba7`.

### Branch deletion safeguards — 2026-12-05

The scripted model exercised eight branch cases in ordinary Chromium Chat against the marked
GitHub.com repository. The default branch and the target of an open PR each produced a visible
refusal before a confirmation appeared. Independent GitHub reads found both refs at their original
commits. The source branch of one open PR showed its commit and an affected PR count of one.
After **Decline this action**, the PR remained open and its source ref was intact. A disposable
branch with no open PRs was created, confirmed for deletion and independently returned HTTP 404.
The `branches` receipt also verified the branch list, commit history and comparison.
The SHA-256 over the tested provider, request transport, Chat adapter, browser runner and built UI
JavaScript assets was `2d964d004c2d5778bc7a1301164d023ea1b060eb76c1402f0c02167b5b4a18ad`.

### Final integrated head — 2026-12-05

Every Release 2 walk was repeated on the integrated product source
`aa995987842295ec6377aca240781777782e276b`, which contains current `dev` (`252b951f3`, including
#4635). The backend and the static UI were built from that commit on macOS arm64 with Node 26.13.1.
The commits after it change only evidence, tests and the lab resource guard, never product
runtime code. All walks used the scripted model in ordinary Chromium Chat against the marked
GitHub.com lab and, for the link, the Jira lab. Every case recorded its result only after an
independent native read.

| Walk                                  | Cases                             | Result                                                                     | Body-free receipt SHA-256                                          |
| ------------------------------------- | --------------------------------- | -------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| Merge, Ask for approval               | decline, then approve             | open after decline; merged after approval; base advanced before approval   | `e09d7a94cf90ebae09483462457628d30c1fb4fe2257c160f2e87d53ac07946f` |
| Merge, Supervised workspace           | decline, then approve             | as above                                                                   | `88b2238a68c312b84e461f41a6ddebf16d8a788fb549d60fab396f41e3f142eb` |
| Merge, Full access                    | decline, stale base, then approve | as above; the approval taken before the base advanced was refused          | `76cced52290aece75727b8f4df90954b569c5aa5d1b09a2cd20f9ea25b61587c` |
| Reciprocal Jira and GitHub link       | decline, then approve each action | one Jira remote link and one PR comment, each read back by list and detail | `0019e12d2a66c4f0d3b2bbe8589579736fcd92c0b409135dfaacea62c6cd0ba7` |
| Issues                                | 8                                 | passed                                                                     | `75965f5713d76d0ced4917f8883809bf2907227baef098a96d94ae46e1225b97` |
| Searches and the out-of-Pod refusal   | 13                                | passed; zero outbound GitHub requests for the outside repository           | `31c16e5e38dcc92ac0aa0ef5fe72ed410f9d544163bcaa8a34f51124c8b305bf` |
| Branches and commits                  | 8                                 | passed                                                                     | `c4aae21bbd94ed5af59a45f5baede6fe23808c827659ba599299aaeb8c83922f` |
| Pull requests                         | 5                                 | passed                                                                     | `99b983cbdb87e5e93fa5c7b64e518a3921344fe0138702ae8b79cc43f4a12f03` |
| Reviewers and review threads          | 5                                 | passed                                                                     | `db695fad5920a255eedeaddd56c74db4d064dc72183f955dded711aa52f7a638` |
| Standard writes, Ask for approval     | 2                                 | one decision each                                                          | `f7b526d8e5c94874c55b61cbe998b1fcb83552632cd8c1835b8588c0ee7cf7bf` |
| Standard writes, Supervised workspace | 2                                 | one decision each                                                          | `f92ccd2a4868694985a62a00f947775f574857e7c350db2edb3a97bbdb4c8efa` |
| Standard writes, Full access          | 1                                 | no decision                                                                | `4daf553c21381b14860be4fdbb1c773aa53627288e66194a0b95f2d4ff8fd9fc` |
| Native Coding feedback                | 1                                 | fix pushed to the same branch, reply published, thread resolved            | `19209f0396908a96b49fa67d9e07bf534486cf8e91e9b525881e3f5b2fcf1b0c` |

The merge and link receipts are `release-2-4613-merge-<mode>-evidence-r3-aa99.json`; the everyday
receipts are the `everyday-evidence.json` file of each run's private state directory. The link
receipt hash equals the earlier run's because the body-free receipt holds no run-specific value.
In Coding, publishing a review and resolving a thread always ask for a decision, whatever the
access mode (Milestone 2 policy), so the Coding feedback walk approves both steps.

The host was shared with other work during these runs. The lab resource guard stopped some walks
at admission or mid-run when the host crossed its CPU ceiling; those runs were repeated unchanged.
A mid-run stop had been recorded as `unexpected-lab-failure`; the guard now reports it as
`host-cpu-limit-exceeded`.

### Gemma walks on the head of pull request #4659 — 2026-12-09

Every walk of this document was repeated on macOS 27.0.1 (arm64) through ordinary Chromium with
the local model `keiko-gemma4-31b-8bit` instead of the scripted model, on `ca62cca90` and, for the
walks that a later fix touched, on `cc71408fa`. Section 6 of
[the Release 1 acceptance document](github-connector-release-1-acceptance.md) lists every run, the
failed ones included, with its result and body-free receipt. `cc71408fa` changes product code only
in the message a refused confirmed GitHub write carries; no read, no Git operation and no decline
in Chat returns that message. The head after it changes only that message's wording for a branch
deletion or a release refused as `confirmation-required`.

What the runs found:

- **Product defect, fixed in `cc71408fa`.** In the Full access merge walk the base branch moved
  while the card was open. Keiko refused the merge as `pull-request-changed` and nothing was
  merged, but the refusal carried only its reason, and the model asked for the merge a second time
  in the same turn. Every refusal of a confirmed write now says whether GitHub changed and what the
  model may do next. On `cc71408fa` the same walk reported the refusal and asked for nothing more.
- **Model fidelity, the product refused correctly.** In one searches run the model answered page 4
  without a call; the second run passed. In three merge runs (Supervised workspace on `ca62cca90`,
  Ask for approval twice on `cc71408fa`) the first merge call lacked `head` and was refused before
  GitHub; the model then read the operation's fields and asked once, so the person saw one card,
  but the walk requires exactly one call and counts those runs as failed. Ask for approval passed
  on `ca62cca90`. In the first two pull request runs the model sent the branch `main` as `base` to a
  read, whose `base` is a commit; the gateway refused the call twice before the connector and the
  turn ended with "the model request failed", with no write. The rejection line does not name the
  requested read, so the log cannot tell which read the model meant; this is recorded on epic #4601
  as the next evidence gap to close. The third run passed four cases and then added `draft: false`
  to the ready pull request, which the walk's exact card check refuses. The earlier scripted run of
  the pull request walk passed.

## Release 2 qualification plan for #4614, #4615 and #4616

Run the cases below in order on the candidate build. Use the ordinary product UI and a verified
model against the marked synthetic GitHub repository. Run one model at a time under the lab
resource guard. For a write, select and verify the effective access mode and record the
decisions presented before the write. Read back the effect independently of Keiko.

The Release 2 walks are repository scripts, run by hand from the repository root on a built product
(`npm run build && npm run build:ui`) with a verified local model; none is part of an automated gate.
Each starts as `node scripts/testing/github-chat-lab/<file> <private-session-folder> ...` and
refuses to start without the folder. The folder is the validated private lab session, and every
work folder, picture and evidence file goes under it. The model comes from `--model=<id>` or
`LAB_MODEL` and defaults to `keiko-gemma4-31b-8bit`. The walks are
[`release2-chat-git.mjs`](../../scripts/testing/github-chat-lab/release2-chat-git.mjs) (the Chat Git
table; optional access modes, `--no-reads` and `--no-beyond`),
[`release2-pr-checkout.mjs`](../../scripts/testing/github-chat-lab/release2-pr-checkout.mjs)
(`LAB_PR` names the pull request),
[`release2-fetch-pull.mjs`](../../scripts/testing/github-chat-lab/release2-fetch-pull.mjs),
[`release2-workbench.mjs`](../../scripts/testing/github-chat-lab/release2-workbench.mjs) (exactly
one access mode),
[`release2-composer.mjs`](../../scripts/testing/github-chat-lab/release2-composer.mjs) and
[`milestone2-workbench-browser.mjs`](../../scripts/testing/github-chat-lab/milestone2-workbench-browser.mjs)
(optional access mode; `KEIKO_LAB_WORKBENCH_TASK=thread` walks the review thread card).

| Issue | Walk or check                                                                                                                                                                                                                                | Required observation                                                                                                                                                                                                                                                                                     |
| ----- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| #4614 | Open, update and explicitly merge a disposable pull request from Coding Workbench in Ask for approval, Supervised workspace and Full access.                                                                                                 | Each successful merge requires its own personal confirmation recorded before dispatch in every mode. A decline leaves the PR open and a later merge needs a fresh confirmation. Fail the walk if any confirmation is missing. Native reads match the PR, the approved update and the merged head.        |
| #4614 | Push from Keiko with the GitHub CLI absent.                                                                                                                                                                                                  | A separate GitHub ref read matches the intended commit. Credential checks for process arguments, the run environment, configuration and logs report only pass or fail. Grant reuse and redemption for a different host are refused.                                                                      |
| #4614 | Run the existing Git Delivery regressions and audit Git Delivery and Coding Workbench dispatch.                                                                                                                                              | Existing assertions pass at their original or relocated owning layer. GitHub operations use the connector without spawning the GitHub CLI.                                                                                                                                                               |
| #4615 | Walk each row of the [parity table](#git-client-window-parity-4615) in a repository-bound Chat. Repeat each write in all three modes.                                                                                                        | Compare the affected state with separate Git reads and, for GitHub effects, with native GitHub reads. Run pull and push against a non-GitHub remote without a GitHub Pod and verify both resulting refs independently.                                                                                   |
| #4646 | Later, not in Release 2: after parity is green and no Chat Git defect is open, restore a layout saved with the Git client window (`GitClientWindow`, also called Git Desktop) open, and run the retirement gates.                            | The ordinary desktop restores the other windows without error. The Git client window is absent, and the dead-code and end-to-end suite-wiring gates pass.                                                                                                                                                |
| #4616 | Use Clone repository… and Open folder… at the end of the Workbench composer's repository menu. Open folder… goes straight to the system folder chooser where Keiko has one. The clone is the private lab repository, through its GitHub Pod. | Each successful operation registers and selects its folder, loads branches and admits a Coding run in that folder. An invalid URL, an occupied destination and a refused folder each show their own plain-language result, and the Activity Log records the matching closed `gitClientOperationRefusal`. |

For each completed walk, record the tested build, effective mode where applicable, closed outcome,
and body-free receipt digest here. Keep lab identifiers and credential material in the private
session. Record interrupted walks as incomplete.

The hermetic push test (`scripts/__tests__/github-native-https.test.mjs`) pushes with real Git over
loopback HTTPS with the GitHub CLI absent from `PATH`: one credential redemption, the remote ref
read back, a reused grant and another host or repository refused, and the token absent from
arguments, environment, the process listing and both `.git` folders. The Windows named-pipe form
of the push credential channel was not run on a Windows host; it is unqualified and fails closed
(`channel-unavailable`, Git ended, no credential released), as ADR-0128 D2 records.

## Git client window parity (#4615)

This table follows [GitClientWindow](../../packages/keiko-ui/src/app/components/desktop/widgets/cards/git-client/GitClientWindow.tsx),
its toolbar, changes, diff, history and commit controls, and [ADR-0098](../adr/ADR-0098-git-client-repository-state-and-sync-api.md).
Each local operation starts in ordinary Chat with the repository folder connected. The lab records
the actual UI result and the independent Git observation. A write needs a receipt for each access mode.

| Current function                              | Ordinary Chat path                                                                                                                                                                                   | Independent observation                                                                                                                                                        |
| --------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Select or reconnect the registered repository | Connect the repository folder, then ask for the current branch                                                                                                                                       | The local Git root and branch match the selected folder                                                                                                                        |
| Repository status and sync summary            | Ask for the working tree and index status, remote and tracking state                                                                                                                                 | Porcelain status and refs agree, including ahead and behind counts, detached HEAD and an unborn branch                                                                         |
| Conflict state                                | Ask which paths are conflicted and what blocks sync or commit                                                                                                                                        | Unmerged index entries match the listed paths. A refused write leaves the index and refs unchanged                                                                             |
| Current changes and per-file diff             | Ask for the working tree or staged diff of a named path                                                                                                                                              | The matching native Git diff agrees with the path, side and content                                                                                                            |
| Stage selected files and stage all            | Ask to stage named paths or all changes in the connected scope                                                                                                                                       | The index contains exactly the admitted changes                                                                                                                                |
| Unstage selected files and unstage all        | Ask to unstage named paths or all staged changes in scope                                                                                                                                            | The index matches the intended reset state. Separate reads show the pre-unstage worktree contents remain unchanged                                                             |
| Commit preview, suggested message and commit  | Ask for a message or supply summary and body. Review the exact staged tree and approve the bound commit                                                                                              | The expected tree, commit message and signature policy agree with the resulting commit                                                                                         |
| List and switch branches                      | Ask for branches and switch to a named branch with the required worktree confirmation                                                                                                                | HEAD names the intended branch and existing worktree changes are accounted for                                                                                                 |
| Create a branch and switch to it              | Ask for a branch at the current commit and check it out                                                                                                                                              | The ref and HEAD match the approved start point and branch                                                                                                                     |
| History and more history                      | Ask for the latest commits and an older page                                                                                                                                                         | Native Git log matches the order and the second page has no overlap                                                                                                            |
| Commit detail                                 | Ask for the subject, author, revision and change counts of a selected commit from history                                                                                                            | The commit identity and counts agree with Git log                                                                                                                              |
| Blame or open the associated source           | Ask who changed a file line. Chat answers with the commit, author and line; a file path the answer names in the connected repository is a link the person can select to open that file in the Editor | Git blame matches the line and commit. Selecting the path link opens the admitted file; Chat never opens the Editor on its own and offers no Editor action on the blame result |
| Fetch, including a divergent branch           | Ask to fetch the configured remote and report the resulting tracking state                                                                                                                           | The tracking refs advance and the current branch stays at its pre-fetch commit                                                                                                 |
| Pull                                          | Ask to fast-forward the current branch from its configured upstream                                                                                                                                  | An independent ref read matches the resulting commit. A divergent pull leaves HEAD unchanged                                                                                   |
| Push or publish upstream                      | Approve the exact verified head for the configured remote and request upstream tracking where needed                                                                                                 | An independent remote read matches the exact commit and the upstream ref is set only when requested                                                                            |
| Initialize                                    | Connect an empty local folder and ask to initialize Git                                                                                                                                              | Git recognizes that exact folder and its initial branch                                                                                                                        |
| Review or deliver a change on GitHub          | Use the connected GitHub Pod's compare, PR and merge actions in Chat                                                                                                                                 | The existing #4613 and #4614 native checks match the chosen comparison, PR and head                                                                                            |
| Clone a repository or open a new local folder | Add the folder using the available repository dialog, connect it in Chat and ask for the branch                                                                                                      | The registered folder and Git branch match Chat. Repeat folder admission through the Workbench composer in #4616                                                               |

Chat also goes beyond the window. These rows are walked in a clean checkout of a bare non-GitHub
remote that serves one pull request head, in each access mode:

| Function                                     | Ordinary Chat path                                                                          | Independent observation                                                                                                              |
| -------------------------------------------- | ------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| Check out a pull request                     | Ask to check out pull request #N from a remote into a named new branch                      | The branch exists at the remote's `refs/pull/N/head` commit, HEAD is on it and the other branches are unchanged                      |
| Branch from a start point or a detached HEAD | Ask for a branch that starts at a named branch, or at the detached commit, and switch to it | HEAD names the new branch at the requested commit; a status read names the detached commit                                           |
| Pull with rebase or merge                    | Ask to pull a diverged branch and rebase onto it, or merge it                               | Rebase: the local commit sits on the upstream commit. A conflict: HEAD unchanged, no operation in progress, the reply names the file |
| Pull during the person's own merge           | Ask to pull while a merge the person started waits                                          | Refused before anyone is asked as `merge-in-progress`; the merge, its index and HEAD are unchanged                                   |

The Git client window now offers the detached commit as well: on a detached HEAD its New branch
dialog proposes "Current commit" first, and during a merge, rebase, cherry-pick or revert it keeps
the conflicted files listed under the notice. A named start point stays a Chat function.

The Chat walk below holds the receipts for each access mode. The Git client window stays in Release 2; its retirement is #4646, gated on this table being green and no open Chat Git defect.

### Chat Git parity walk (#4615)

On 2026-12-09, Chromium walked the parity table in an ordinary repository-bound Chat on
`ca62cca90`, the head of pull request #4659, with the verified local model
`keiko-gemma4-31b-8bit`. The repository's remote was a bare non-GitHub repository that also serves
one pull request head, and no GitHub Pod was connected. Fourteen reads ran once: current branch,
status, a file diff, history and its older page, commit detail, blame and the Editor's blame,
remotes, branches, a detached HEAD, a conflict state, a branch without a commit, and a detached
commit. Each answer agreed with separate Git reads, and no read wrote or asked. The branch without
a commit was read again in each access mode.

Twenty write rows ran in each access mode: fetch, pull, branch creation, staging named files and all
changes, unstaging named files and everything, staging again, staging an unchanged file, commit,
push with upstream tracking, branch switch, a divergent pull, initialization of an empty folder,
the checkout of a pull request head into a new branch, a branch from a named start point and from a
detached HEAD, a pull with rebase, a pull with merge that conflicts, and a pull during the person's
own merge. Ask for approval also walked a write refused during a conflict. Separate Git reads
confirmed each effect: the index, HEAD, the commit's parent, tree and message, the remote ref and
the upstream. Staging an unchanged file was refused before any card as `no-changes-to-stage`; the
divergent pull failed as `not-fast-forward` with HEAD unchanged; the conflicting pull stopped as
`pull-conflicts` and the pull during an own merge as `merge-in-progress`, each leaving the work tree
as it was.

The decisions matched the mode matrix. Ask for approval asked before every write that could run.
Supervised workspace asked before fetch, every pull, commit, push and the pull request checkout.
Full access asked before commit and push, and before a pull that names a strategy (rebase or
merge), which asks in every mode (ADR-0098). Each confirmation card read "Confirm Git change", each commit
card named its files, message and branch, and each push card its branch and destination.

| Access mode          | Rows                        | Result | Receipt SHA-256                                                    |
| -------------------- | --------------------------- | ------ | ------------------------------------------------------------------ |
| Ask for approval     | 35 (14 reads and 21 writes) | Passed | `5b0f84f760b599ad544767d37a353a98c6c4f517698a836a73b8375059314cd6` |
| Supervised workspace | 21 (1 read and 20 writes)   | Passed | `825aa0fb25c02a3abf02916305677fde7a36429d9032b5b6c565190c20b5e8c9` |
| Full access          | 21 (1 read and 20 writes)   | Passed | `49b001266fd1062e79d6309e6eaf4d07b5d6ee379a71b2a4627710e2901d7424` |

The walk on `22287a15e` with `keiko-qwen36-35b-8bit` (2026-12-07) is superseded: its Supervised
workspace divergent pull was red because the model fetched and pulled again after Git refused the
pull. The tool description now says that a refused not-fast-forward pull means the branches
diverged, and on this head the row asks once and leaves HEAD unchanged in every mode.

### Local repository-bound Chat read smoke

On 2026-12-06, Chromium exercised the ordinary composer on `5e5d6d671` with a connected
synthetic local Git repository and a loopback model. Chat requested two read views. Separate
native `git status` and ref reads agreed with the status and branch results. The body-free receipt
SHA-256 is `213f84392acd22f87a0268fa468e8931f10ddb7d2b8938e540a409e5d901cf7d`.
GitHub lab receipts and the write walks remain pending.

### GitHub lab preflight and Workbench transport checks

On 2026-12-06, preflight verified two lab roles and eleven fixtures. A deterministic model
fixture drove the ordinary Workbench on `6b4d7c2fa` against GitHub.com. In Ask for approval,
the Workbench presented a push decision before dispatch.
After approval, GitHub's independent read matched the committed head and showed the base
was unchanged. The body-free readback receipt SHA-256 is
`184c7352d97591b44dde50948a50abd31281155176b5825ae53cc48ac7b231c8`. The walk is incomplete.
The checkout's GitHub reader grant was absent, so the subsequent draft proposal was refused.

After enabling that grant through the ordinary Security settings, the Workbench in Ask for
approval pushed the verified head and opened a draft after personal confirmation. Independent
GitHub reads matched both refs and the draft's repository, branch, head and state. The process
and credential checks passed. Separate Supervised workspace and Full access walks produced the
same independently confirmed effects on the same build. These receipts cover push and draft
creation. The Full access run required no personal confirmation for either effect.

| Access mode          | Observed decisions | Body-free receipt SHA-256                                          |
| -------------------- | -----------------: | ------------------------------------------------------------------ |
| Ask for approval     |                  7 | `9133a6e3603355c8bcd05998db0cf3b35731571132110ec322d844010b439ee9` |
| Supervised workspace |                  4 | `0c4b15635cd1033e32387552016c1ca1d9ca527af5476e85a0b5dd2abd7f7059` |
| Full access          |                  0 | `fc0f9e7b1652626e8be9919dc6cc1bcc0deef633d944a1ced16b5f6a0a346f58` |

These 2026-12-06 receipts cover push and draft creation only. The complete journey was walked on
the head of pull request #4659 below.

#### Workbench open, update, ready and merge on the head of pull request #4659

On 2026-12-09, `release2-workbench.mjs` drove the ordinary Workbench on macOS with
`keiko-gemma4-31b-8bit` on `ca62cca90`, once per access mode, against GitHub.com. Each walk let a
Coding run open a draft pull request from a new local worktree, then update the same pull request
with a second change. Independent GitHub reads found the draft at the committed head, its base
unchanged, and after the update the same pull request at the moved head with the new content. The
person then marked the pull request ready, declined one merge in the Merge Gateway (the pull
request stayed open, its base unchanged) and confirmed a second one: GitHub found the pull request
merged at the approved head and the base at the merge commit. Merge was the person's own request in
every mode; the model never saw a merge operation (ADR-0087). A process-list sampler found no
credential in more than 1,100 samples per walk, and 281 to 283 written files held none.

| Access mode          | Decisions (open, update, ready, decline, merge) | Body-free receipt SHA-256                                          |
| -------------------- | ----------------------------------------------- | ------------------------------------------------------------------ |
| Ask for approval     | 14 (6, 5, 1, 1, 1)                              | `3359c6c61fe6136f259b9954cbe4a85d1b348e28f18b416b636c8251dd777ac3` |
| Supervised workspace | 8 (3, 2, 1, 1, 1)                               | `1011e2516bf55594bc97aee5d440399a483f64a520620fc27786bf379df6f3b9` |
| Full access          | 3 (0, 0, 1, 1, 1)                               | `2c6de985dad02a397506d891ad38fdc78cea406923cd526145d7f88fc701f47b` |

In Ask for approval the open and update decisions are the run's edit, stage, commit, push and pull
request approvals; Supervised workspace asks only before commit, push and the pull request; Full
access asks for none of them. In the first two modes the person also trusted the repository's build
files once, which the walk does not count as a decision. Ready, decline and merge are the person's
own Workbench actions in every mode.

On `cc71408fa` the Full access walk ran once more with `gh` absent from the PATH (Git from
`/usr/bin`): the push, the draft, the update and the merge succeeded the same way, the process-list
sampler found no credential in 1,440 samples and 287 written files held none. Body-free receipt
SHA-256: `c47e952273f786fb66085afa31d05298574ba7eef3db5526aa2ccedad75ac643`.

On 2026-12-09 all four walks ran again on `61c5bcb9a` (#4662). Every check passed. The process-list
sampler found no credential in 1,388 to 2,613 samples per walk, and 301 or 302 written files held
none, with no folder left unread:

| Access mode               | Decisions (open, update, ready, decline, merge) | Body-free receipt SHA-256                                          |
| ------------------------- | ----------------------------------------------- | ------------------------------------------------------------------ |
| Ask for approval          | 18 (10, 5, 1, 1, 1)                             | `c920318853c6e1006304e8144ef82382ad413cfcd2c8c4e853a6e459a7b6e420` |
| Supervised workspace      | 8 (3, 2, 1, 1, 1)                               | `99e2e13f64bee4822d841bd307659d0804e79fd9a1dcdd81b7e84ef6587fd9d7` |
| Full access               | 3 (0, 0, 1, 1, 1)                               | `b698037a8a003b4591cc2f24db1a50e2e2f32007871e0f09a7bf97f6bbcbbec4` |
| Full access, `gh` removed | 3 (0, 0, 1, 1, 1)                               | `f00f070a0c169c88e9efae2be8aa4a639f845a1e2d09ee0922bc926e7421a81d` |

### Git Delivery merge confirmation

On 2026-12-06, a separate check used the runtime built from `5c6817969` and a deterministic
model fixture in the ordinary UI. Chat marked each disposable Workbench draft ready. The person
then opened Git Delivery and reviewed the merge preview. Clearing the confirmation disabled the
merge button, and a separate GitHub read found the pull request still unmerged. A fresh personal
confirmation preceded each merge. Independent GitHub reads found each pull request merged and
its base ref at the merge commit.

| Access mode          | Git Delivery outcome                  | Body-free receipt SHA-256                                          |
| -------------------- | ------------------------------------- | ------------------------------------------------------------------ |
| Ask for approval     | Confirmed and independently read back | `e4532319c750b41d1ae878b592989110afc3b9abca00a2b608849872b8914b81` |
| Supervised workspace | Confirmed and independently read back | `6c4cd26db44b1bae63025eba78ed2f390227d7b7bd14a1b27301d82700c23f98` |
| Full access          | Confirmed and independently read back | `ac37817580ab33c703ace57749c5b55559567af9ec94a23c68fcda5a2e62f6cc` |

In Full access, the first Chat request for the ready transition triggered a confirmation because
its wording did not match the exact action rule. The repeat used an exact request. It marked the
draft ready without a Chat decision, before the separate Git Delivery merge confirmation.

### Native HTTPS transport on macOS

On 2026-12-06, native Git on macOS arm64 pushed to an HTTPS loopback fixture and separately
fetched and fast-forwarded a connected checkout using the connection token through a one-use
fetch-only channel. Separate Git reads
matched the remote ref, tracking ref and checked-out HEAD. A revoked import preserved the local
tracking ref. Each authenticated command redeemed one grant. The body-free receipt SHA-256 is
`7a536b76b60ddb48a03a5ddb141449e8900515ae162e5c3c58c59d69221f3590`. Windows qualification and the
verified-model walks in the requested access modes remain pending.

### Composer repository admission (#4616)

On 2026-12-06, Chromium walked the ordinary Coding Workbench composer on `ae76b9243` with the
verified local model `keiko-qwen36-35b-8bit`. The repository menu ended with Clone repository…
and Open folder…. A public repository was cloned into a new folder. Open folder… opened a local
repository through the folder chooser. Each folder was registered and selected, and its branch
was shown. Separate Git reads matched the clone's remote and both branches. An invalid address,
an occupied destination and a folder Keiko may not use each showed their own sentence. The
occupied destination stayed untouched. The refusal did not echo the refused path, and the
previous selection stayed. The Activity Log recorded `repository-url-invalid`,
`destination-exists` and `folder-denied` as `gitClientOperationRefusal`. A Coding run started
from the composer succeeded without a permission request and left the repository unchanged.

The walk replaced the macOS system folder panel with an injected chooser adapter at the server's
native dialog port. The route, the dialog and the composer ran unchanged. The body-free receipt
SHA-256 is `8e5957d3225e749929a82d784579853009bf810b54186d25a2471caa7b6a3297`.

This walk found the denied-folder gap fixed in `23be0063c`. Before that fix, the chooser's
deny-listed folder showed the generic invalid-selection sentence and recorded no refusal.

On 2026-12-09 the walk ran again on `8c6e322f0` (#4662) with `keiko-gemma4-31b-8bit`. Since that
head, each synthetic folder names itself in its README's first heading. Each Coding run must be
started for the selected folder (the start request's `expectedWorkspace.root`) and must answer
with that folder's own heading. The private lab repository was cloned through the Pod's
credential. Both runs, in the clone and in Open folder…'s repository, passed every check. The
credential scan read every folder of the walk and found the Pod's token in none. Body-free receipt
SHA-256: `71220008501aebed85ef24e81916731dd499f19af72ed5a0d1bfe755e86646bf`.

It ran once more on `61c5bcb9a`. Since that head, the walk also opens the branch menu and requires
it to offer exactly the folder's local branches, for the clone and for the opened folder, which
carries a second branch. Every check passed. Body-free receipt SHA-256:
`5efedf66b6feb8b1385378b2c2691abd2d3583af60beea4dff7a256ad0c7ad64`.

## Release 3 qualification (#4617)

Release 3 adds the release reads (`github.releases`, `github.release`), the draft release write
(`github.create-release`, which follows the access mode) and its publication
(`github.publish-release`, which asks on its card in every mode), the failure context of a pull
request's checks (`github.check-failures`) and the review audit (`github.review-audit`). The walk
below exercises every one of them in ordinary Chromium Chat against the live lab, with the
reviewer's connection attached as a GitHub Pod, and reads each effect back from GitHub with a
separate native call. It is run by hand with a verified local model and is not part of any
automated gate.

Build the current product first, packages and UI: the walk serves `dist/ui/static`, so
`npm run build` alone leaves an older UI in front of the new server, and that UI refuses events it
does not know as `MALFORMED_DESKTOP_CHAT_STREAM_EVENT`. Use the same private session directory, lab
configuration and resource guard as the Release 2 walk. The model comes from `LAB_MODEL` and defaults to the verified
`keiko-gemma4-31b-8bit`; the scripted driver is refused.

```bash
npm run build && npm run build:ui
export LAB_MODEL=keiko-gemma4-31b-8bit   # optional, this is the default
node scripts/testing/github-chat-lab/release3-browser.mjs "$LAB_DIRECTORY" "$LOCAL_MODEL_CONFIG" all
```

A single group can replace `all`: `releases`, `drafts`, `publish`, `checks`, `joblog`, `audit`, `window`, `rerun`,
`tag`, `assets` or `notes`. `all` walks `releases`, `drafts` and `publish` in one Chat and every
later group in a Chat of its own, so no step answers from the step before it (in one Chat the model
answered the job-log question from the check-failure answer and called nothing). `publish`
creates its own drafts first. The audit group audits every page of the repository's pull
requests, thirty a page, in one Chat turn per page (`review-audit-page-<n>`); the page is named in
each sentence. Each page's card must equal an independent audit of the same page read natively from
GitHub, pull request by pull request. Before those steps the group publishes, natively and once per
default-branch commit, a review on the reviewed pull request that names the first valid template on
the default branch and leaves its last section empty. The pages that hold the lab's templated and
reviewed pull requests must each name a template, and the group fails unless the audited pages hold
at least one pull request that follows the template and one that lacks a section, so the comparison
cannot pass on pull requests without a template review. Ten full pages (300 pull requests) are
audited; a repository with more pages is refused (`audit-page-limit`). Set
`LAB_REQUIRE_TEMPLATED_AUDIT=1` to require a templated verdict on the first page as well; later
pages may hold none.

| Step       | Person's sentence and card                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | Independent check against GitHub                                                                                                                                                                                                                                                                                                                              |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `releases` | Ask for the repository's releases. A draft is seeded natively only when the repository has none.                                                                                                                                                                                                                                                                                                                                                                                                                   | The first page of native releases equals the card's rows in order: release ID, tag, draft flag and base (`target_commitish`).                                                                                                                                                                                                                                 |
| `release`  | Ask for the details of the first release.                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | One row whose ID, tag, draft flag, base and title equal the native release.                                                                                                                                                                                                                                                                                   |
| `drafts`   | Ask for a draft release for a fresh tag once in each access mode; the card is answered where one appears.                                                                                                                                                                                                                                                                                                                                                                                                          | A native release exists with that ID, `draft: true`, the tag, title and body. Ask for approval and Supervised workspace show one card each; Full access shows none.                                                                                                                                                                                           |
| `publish`  | In Full access, ask to publish one of the drafts: decline on the card, then confirm on a second request. The card names the title, text, pre-release flag, the commit the tag will name, the files publishing makes downloadable and whether the release becomes the latest one.                                                                                                                                                                                                                                   | After the decline the release is still a draft with no `published_at` and no tag ref. After the confirm it is not a draft, `published_at` is set and the tag ref names the commit the card showed.                                                                                                                                                            |
| `checks`   | Ask why the checks of the failing-check fixture pull request failed.                                                                                                                                                                                                                                                                                                                                                                                                                                               | The summary row carries the head commit, `complete`, and the count of failed native check runs plus failing commit statuses; each failing status is a `status` entry named by its context; a check-summary entry has the failing run's ID and title; the passing run's ID is absent.                                                                          |
| `joblog`   | Ask why the checks of the failing-check fixture pull request failed and what the failed job's log says. When its head has no failed Actions job, the check workflow is dispatched on the pull request's branch with an input it refuses, so its job fails at that head.                                                                                                                                                                                                                                            | The card's `log` entry is untrusted, carries the failed job's run ID and name and ends at the log's last `##[error]` line; a new `github.check-log.read` line read GitHub's log storage (`storage: github-storage`); no Activity Log segment holds a lab credential or a storage host.                                                                        |
| `audit`    | Ask for an audit of the repository's reviews: template followed and sections missing per pull request, on the first page and on the page holding the templated pull request, each named by its page.                                                                                                                                                                                                                                                                                                               | The script rebuilds the audit from native pull requests, reviews, the provenance trailer and the templates at the commit each review recorded, and requires equal status, template, lacking sections and totals.                                                                                                                                              |
| `window`   | Ask for the review audit of one UTC day twice: the day of the newest pull request activity (placed by last activity), and the day of the newest merge with `mergedOnly` (placed by merge date). Both name the day in `since` and `until`.                                                                                                                                                                                                                                                                          | The script rebuilds the window from native pull requests and reviews on the basis the card reports (`placedBy`) and requires equal pulls, merged and not merged, the four merge decisions, every per-reviewer count (approved, changes requested, dismissed, commented only) and every row's merged flag and decision; a result that is not `complete` fails. |
| `rerun`    | Ask to run the failed jobs of the failing-check pull request's failed Actions run again, in Ask for approval: decline on the card, then confirm on a second request. The run comes from the `joblog` fixture (dispatched with the input the check workflow refuses when none exists). The card follows the access mode: Ask for approval and Supervised workspace show it; Full access shows none when the sentence names the workflow run and the pull request exactly, and keeps the card for a vaguer sentence. | After the decline the run's `run_attempt` and head are unchanged. After the confirm, a bounded poll sees `run_attempt` exactly one higher at the same head SHA.                                                                                                                                                                                               |
| `tag`      | Ask for the release with the tag of an existing published release. A published release with a `keiko-lab-r3-` tag, not the latest one, is seeded natively only when the repository has none, because GitHub reads no draft by tag.                                                                                                                                                                                                                                                                                 | One row whose ID, tag, draft flag, base and title equal the native release read by that tag.                                                                                                                                                                                                                                                                  |
| `assets`   | Ask for the files of a draft release the run seeds with two synthetic text assets, uploaded natively.                                                                                                                                                                                                                                                                                                                                                                                                              | The card's rows equal the native asset list in order: ID, name, size and, where GitHub states one, the content digest.                                                                                                                                                                                                                                        |
| `notes`    | Ask for generated release notes for a new `keiko-lab-r3-` tag on the default branch, after the first existing tag when there is one. Nothing is created.                                                                                                                                                                                                                                                                                                                                                           | GitHub's own generate-notes call with the same tag pair returns the same name and a body with the same SHA-256 as the card's text; the body is compared and never stored, and a cut card fails.                                                                                                                                                               |

Each step also requires exactly one new complete persisted Activity Log terminal of the typed
operation with the expected outcome (`refused` for the decline). The independent audit lives in
`release3-audit.mjs` and does not call the product's audit code. It simplifies two points that
the synthetic lab text never reaches: only ATX level-two headings are read as sections, and a
template name is compared as written.

Only what the run created is removed, identified by its unique `keiko-lab-r3-` prefix: draft and
published releases first, then the tags. The run fails when anything with the prefix remains. A
published release can become the repository's latest release for as long as it exists.

The receipt is one body-free JSON line, also written as `release3-evidence.json` in the run's
private state directory. It carries the model label, a digest of the walked cases, one row per
step with its access mode, decision count and counts (`itemCount`, `failureEntryCount`, `logExcerptBytes`,
`auditPullCount`, `auditFollowCount`, `auditLackCount`, `auditNoneCount`, `windowPullCount`, `windowMergedCount`,
`windowReviewerCount`, `runAttemptBefore`, `runAttemptAfter`, `assetCount`, `notesByteCount`, and the flag
`notesDigestEqual`) and no text from GitHub.

### Release 3 receipts on the head of pull request #4659

Walked on 2026-12-09 on macOS (Node 26.13.1) through ordinary Chromium Chat with
`keiko-gemma4-31b-8bit` on `ca62cca90`, the head of pull request #4659, with `all`. Every step
passed and matched one new persisted typed terminal. Body-free receipt SHA-256:
`07872760989030d6c3ba963164eb616b69eb4a2366ba579b1143d0cbe994fe91` (cases digest
`9c99bf6efe5506cb998dddebd0d9858c88bbedb75ffd02b1bde90a08c885b1e4`).

How the run went: the first `all` run on this head walked the release groups and the failure
analysis green, then failed the job-log step as `expected-operation-missing`. In one Chat the model
answered the job-log question from the failure analysis before it and called nothing. `all` now
walks every later group in a Chat of its own (see the procedure above), and the run above is the
complete second one.

| Group      | Cases: access mode and decisions                                                             | Counts                                                                                                                  |
| ---------- | -------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `releases` | List and one release, Ask for approval, no card                                              | `itemCount` 1; ID, tag, draft flag and base equal GitHub's                                                              |
| `drafts`   | Draft in Ask for approval (one card), Supervised workspace (one card), Full access (no card) | Each draft read back with its ID, `draft: true`, tag, title and body                                                    |
| `publish`  | In Full access publishing declined, then confirmed (one card each)                           | The release stayed a draft after the decline; after the confirm the tag names the commit the card showed                |
| `checks`   | Failure analysis of the failing fixture pull request, Ask for approval, no card              | `failureEntryCount` 6, equal to GitHub's failed check runs and failing statuses at that head                            |
| `joblog`   | Failure analysis with the failed job's log, Ask for approval, no card                        | `logExcerptBytes` 1,682; the excerpt ends at the job's `##[error]` line; one new storage read; no credential or host    |
| `audit`    | First page, then the page holding the templated pull request, Ask for approval, no card      | 30 pull requests per page; first page 30 without a template; templated page 1 following its template, 29 without        |
| `window`   | One UTC day by last activity, then by merge date, Ask for approval, no card                  | Activity day: 7 pull requests, 4 merged, 1 reviewer; merge day: 4 pull requests, 4 merged; every row equals the rebuild |
| `rerun`    | Re-run of the failed jobs, Ask for approval: declined, then confirmed (one card each)        | `run_attempt` unchanged after the decline; 2, then 3 after the confirm, at the same head                                |
| `tag`      | Release by tag, Ask for approval, no card                                                    | `itemCount` 1; ID, tag, draft flag, base and title equal GitHub's                                                       |
| `assets`   | Files of a seeded draft release, Ask for approval, no card                                   | `assetCount` 2; ID, name, size and digest equal GitHub's, in order                                                      |
| `notes`    | Generated release notes for a new tag, Ask for approval, no card                             | `notesByteCount` 130; the text's SHA-256 equals GitHub's own generated notes                                            |

The `rerun` group was walked again on `cc71408fa` with a third step: after the confirmed attempt had
failed again, the same sentence in Full access started one more attempt without a card (attempts 4,
5, then 6 at the same head; decisions 1, 1 and 0). Body-free receipt SHA-256:
`64f0d2c3d3f8adf2cf08f0c4858b7d644f9e4fd49bab8446e35022cf401ba935`. Its first run on that head
failed because the walk appended its tool hint to the Full access sentence; only the person's own
sentence lifts the card, so the walk now sends the plain sentence for that step.

`LAB_CAPTURE_DIR` kept every result card for the visual check. The audit window card read "No
approval on the merged commit: 4" in its totals and "No approval on the merged commit" on each row.

The `audit` group was walked again on `1ad56d06a` (#4662) with the lacking review seeded from the
first valid template on the default branch. Both cases passed: the first page held 30 pull requests
without a template review, and page 4 held 1 that follows its template, 1 that lacks a section
and 28 without. An independent count with `gh`, `jq` and `awk` only, which reads each cited template
at its revision, gave the same three numbers for every page. Body-free receipt SHA-256:
`9d58bbe0491a3a6c125623ffcdebdb1fb894da55886463a2b1da406323c01620` (cases digest
`6fb5c8eb368c161f148944ed397a6ab7662409b80d8d4dc7c1c4344b85b70cdf`).

Since `61c5bcb9a` the group audits every page, one turn each. On that head all five pages passed:
pages 1 to 3 held 30 pull requests each and page 5 held 11, all without a template review; page 4
held 1 that follows, 1 that lacks and 28 without. The independent count gave the same numbers for
every page. Body-free receipt SHA-256:
`6ed196e1a577947890e7f087d9dff8ddbe43507af8b710e05f2a712c4e9cc13c` (cases digest
`b70f1d27c3382943c559d4a0bd837ae41906fcd7ff2e86a3d9b7ba61717ce089`). The later fix that audits
exactly ten full pages and limits `LAB_REQUIRE_TEMPLATED_AUDIT` to the first page changes neither a
five-page repository nor a run without the option.

The fetch and pull walk ([`release2-fetch-pull.mjs`](../../scripts/testing/github-chat-lab/release2-fetch-pull.mjs)) ran on `ca62cca90` as well: 7 of 7 checks passed.
Each card named its destination and was read back, and the run whose remote was re-pointed while
its card was open was refused and fetched nothing. Its body-free receipt SHA-256 is
`bdbb01bd69b6d303a58ec2861765d467548a22e240e1aff11981ce29eeed4acd`.

Every Release 3 operation, the job log included, now has a receipt on the head of pull request
#4659; none is left as not walked.

The connected pull request checkout walk ([`release2-pr-checkout.mjs`](../../scripts/testing/github-chat-lab/release2-pr-checkout.mjs)) ran on `ca62cca90`. 14 of 14 checks passed. The card named the operation, its
destination and the host. The checkout switched to `pull/<number>` at the pull request's head, kept
the local `main` and imported no remote branches. A pull request that does not exist was refused as
`pull-request-not-found` and left no branch. Only the connected preflight ran, and the Activity Log
parsed and held neither a credential nor the head commit. An earlier run failed only because the walk
expected the outcome `succeeded`, while a Chat Git write reports success as `completed`; the walk
now checks for `completed`, which also makes its check of the refused case meaningful. Body-free
receipt SHA-256: `501340c1daba45ac2378f45e2a4f1cbd93eb1154981473f2050722d88dc7c91d`.

Earlier walks on this story:

A second `publish` run on `7d3fe7f9b` with `LAB_CAPTURE_DIR` set kept a picture of the card for the
visual check: repository, release ID, tag, target, commit, "Tag exists already: No", title,
"Pre-release: No", text, "Becomes the latest release: Yes" and "Attached files: None", with no
`true` or `false` and no shortening note.

The walk on the head before, `4109c24ba`, found one product defect and three gaps in the lab
procedure, all repaired before this run. The release reads failed in Chat as `handler-failed`,
because the read result carried a field its declared item schema closes; the ref is now reported as
`base`, and a test serves both reads through the managed host's result schema. The publish card's
event was refused because the walk served a UI built before the change; the procedure above now
builds the UI. The first audit step left its page open and the model rightly read the second page
as well; each step now names its page. The browser's client diagnostics went to the working
directory's `.keiko` instead of the run's own log; the lab now binds the process-wide logger to the
run's log.
