# GitHub connector qualification lab

## Set up the private session

Create a private state directory outside every checkout and temporary directory, with mode
`0700`. Keep these three files in that directory with mode `0600`.

| File             | Contents                                                                                                                |
| ---------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `session.json`   | `{"version":1,"syntheticOnly":true,"repository":"OWNER/REPOSITORY"}` with the selected synthetic repository's full name |
| `author.token`   | Personal access token for the fixture author                                                                            |
| `reviewer.token` | Personal access token for a second GitHub account with write access to the private repository                           |

Use the lab naming convention under the owning organization. Choose a repository dedicated to
synthetic connector qualification. The seeder validates privacy and ownership and creates the
repository if absent. The author needs Contents, Pull requests, Commit statuses, Workflows and
Actions permissions for the fixture changes inside that repository. The reviewer needs Pull
requests write, Content read, and read access to checks and commit statuses. GitHub classic tokens
with `repo` can access the private repository. The author's classic token also needs `workflow` to
create the lab workflow. Apply organization approval or SSO authorization in GitHub as required.
The checked-in workflow uses a repository-scoped GitHub Actions credential to create checks.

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
interrupted reset to resume.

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

Use `seed.mjs author` to prepare a recoverable draft fixture generation with the author account.
The scripts accept `--author-seed` for direct connector diagnostics on that pending generation.
Those receipts carry `preflightComplete: false`. Complete the reset with both accounts before
starting a model journey.

## Standalone MCP client

The scripted client starts one local server over stdio. It discovers the server in the selected
protocol revision, lists its tools and invokes one named tool with arguments from a JSON file.
Use an absolute executable path and a private arguments file. Put credential references in the
standalone server configuration. The client prints the negotiated revision, tool count and pass or
failure code. Its programmatic caller can compare the returned result with the independently
observed GitHub state.

```sh
node scripts/testing/github-chat-lab/mcp-client.mjs \
  "$REVISION" "$TOOL" "$ARGUMENTS_FILE" -- "$SERVER_EXECUTABLE" "$SERVER_CONFIG"
```

The client supports the managed protocol revision `2026-07-28` and the legacy revisions
`2025-11-25`, `2025-06-18` and `2025-03-26`. Modern discovery uses `server/discover` with
per-request metadata. Legacy discovery uses `initialize` and verifies the returned revision before
sending `notifications/initialized`.

The hermetic test launches an SDK-backed stub as a separate process, verifies discovery and tool
listing, and checks a synthetic tool result for every claimed revision.

```sh
npm run build:packages
npx vitest run scripts/__tests__/github-chat-lab-mcp.test.mjs
```
