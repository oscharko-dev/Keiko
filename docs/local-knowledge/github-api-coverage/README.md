# GitHub REST API inventory

The manifest records the official GitHub OpenAPI descriptions at one immutable upstream commit.
It covers GitHub.com, data-resident Enterprise Cloud and the four Enterprise Server release lines
accepted by connection verification. Every description uses REST API version `2022-11-28`.

Each source records its URL, SHA-256 digest, native path and operation counts, resource families,
and the parameters of the registered connector reads. The generator derives the exact REST read
route set from the built provider registry. The managed repository picker is part of that read
registry. Connection verification (`/meta` and `/user`) and the native repository lookup have
their own `connectionRequests` section. The normalized union indexes each native operation by
method and templated path on the deployments that describe it.

For REST writes, the generator renders the registered operations with their minimal and full
accepted arguments through the production wire builder. It also renders review publication and
review replies through that builder. Each source records the native path parameters, whether a
body is required, the native field names and required alternatives, the inline review-comment
shape, and the fields Keiko emits. Every sample must satisfy every target description. The
registry and wire tests compare these inventories in both directions. GraphQL documents are
checked against the separate schema snapshots below.

Run `npm run build:packages` and `npm run check:github-api-inventory` to validate the tracked
manifest offline. The provider registry controls executable operations and repository authority.

Download each source from its recorded URL to a private cache directory, using the filename in the
URL. Check the recorded digests and rebuild the normalized inventory with the same command.

```sh
node scripts/testing/github-chat-lab/openapi-inventory.mjs --check "$OPENAPI_CACHE"
```

An update to the upstream commit or supported Enterprise Server releases requires refreshing the
pinned sources, rebuilding with `--write` and reviewing the operation and parameter diff before
updating the offline manifest pin.

[GitHub's OpenAPI documentation](https://docs.github.com/en/rest/about-the-rest-api/about-the-openapi-description-for-the-rest-api)

## Accounting

Every inventory operation carries a grade and a reason on every deployment, recorded in
`accounting-ledger.json`. The grades are `executable`, `deferred`, `unavailable` and
`not-planned`. They are derived, never set per operation. An operation absent from a deployment's
description is `unavailable`. A route registered in the provider registry (reads, connection
verification, governed writes) is `executable` and names its Keiko operation. Otherwise the first
matching path rule in `grading-rules.json` applies (app credentials the connection model cannot
hold are `unavailable`; repository administration is `not-planned`), then the operation's family
entry in the same table. A family missing from the table fails the check.

`npm run check:github-api-inventory` recomputes the ledger and fails closed when any operation
lacks a grade or reason, a grade is outside the closed set, an `executable` grade has no
registered route or a registered route lacks it, or the ledger or the counts below differ
byte for byte. After a rule-only change, regenerate with
`node scripts/testing/github-chat-lab/openapi-inventory.mjs --write-ledger`. A registry change that
adds or removes a REST route, or alters a write's shape, first stops that command with
`connector-route-set` or `manifest-drift`: refresh the manifest from the verified sources with
`--write` and update the pinned manifest digest as described above, then run `--write-ledger`.

Routes a registered tool reads beyond its primary one (the head's check runs and combined commit
status, the pull request's changed files, the check-run annotations and the Actions job that
`github.check-failures` reads) are listed
as secondary reads in
`openapi-inventory.mjs` and graded `executable` with that tool's name; they are accounting input,
not manifest request records. `checkFailures.test.ts` pins that list to the routes a full analysis
reads.

The ledger is also embedded in `packages/keiko-connectors/src/github-provider/accountingLedger.generated.ts`
(written by `--write-ledger`, compared byte for byte by the check). `github_describe`, `github_read` and
`github_write` use it to answer an operation they do not run with the closed refusal
`operation-not-supported`, carrying the route, its grade and the ledger's reason, instead of
`unknown-operation`. A failed job's log is executable: the failed-check analysis follows GitHub's one
redirect to its log storage without the credential and keeps only the log's end (owner decision
2026-12-08). A run's log archive is graded `not-planned` by the `workflow-log-archives` path rule: it
is a ZIP of every job's logs, and Keiko does not unpack untrusted archives.

<!-- accounting:begin -->

| Deployment     | executable | deferred | unavailable | not-planned | total |
| -------------- | ---------: | -------: | ----------: | ----------: | ----: |
| api.github.com |         47 |      932 |         440 |         290 |  1709 |
| ghec           |         47 |     1042 |         143 |         477 |  1709 |
| ghes-3.20      |         47 |      593 |         647 |         422 |  1709 |
| ghes-3.21      |         47 |      598 |         638 |         426 |  1709 |
| ghes-3.22      |         47 |      598 |         634 |         430 |  1709 |
| ghes-3.23      |         47 |      612 |         604 |         446 |  1709 |

<!-- accounting:end -->

### Qualification by deployment

A grade says what Keiko can run against a deployment's description; qualification says where that
was proven against a live GitHub.

- **GitHub.com** is qualified: every Release 1 to 3 function is walked in the ordinary UI against
  the lab repository, with an independent read of GitHub's own state after each step.
- **Enterprise Cloud with data residency and Enterprise Server 3.20 to 3.23** are not live-qualified,
  because no native Enterprise lab exists. Connection verification accepts these hosts, and every
  registered write renders against each description above, but no walk has run against them. This
  is a recorded limitation, not a qualification.
- **Pull request delivery from a Code task** is qualified on GitHub.com only. Its delivery identity
  accepts github.com pull request addresses only, so on a configured Enterprise Server it does not
  complete. That limitation is separate from the grade of the governed
  `POST /repos/{owner}/{repo}/pulls` connector route, which is graded from route registration and
  the deployment description and is already `executable` there. Code-task delivery stays
  unsupported on Enterprise hosts until its delivery identity is bound to the configured connection
  and the workflow is live-qualified in a native Enterprise lab (#4648).

## GraphQL review threads

The fixed `github.review-threads` document looks the repository up by the REST `node_id` the live
identity check returned (`node(id: $repository) { ... on Repository { databaseId pullRequest … } }`)
and the projection refuses a page whose `databaseId` is not the approved repository ID. It passed
GraphQL.js 16.12.0 validation against GitHub's published SDL for every supported deployment; the
new document was re-validated against all six snapshots below on 2026-12-03 with empty error
arrays and matching digests. On 2026-12-08 each comment gained `author { login }`, so a thread
resolution approval can name who opened the thread (#4659); the changed document was re-validated
against the same six digest-verified snapshots with six empty error arrays, and a negative control
(`author { loginX }`) was rejected by every snapshot. The hermetic managed-provider test pins the
SHA-256 of that exact production document. GitHub publishes the SDL through its public schema
documentation. [GitHub GraphQL public schema](https://docs.github.com/en/graphql/overview/public-schema)

The validation used these immutable schema snapshots from the `github/docs` repository.

| Deployment                                                                                                                                                                 | SHA-256                                                            |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| [GitHub.com](https://raw.githubusercontent.com/github/docs/25e3666845c5e8b5958c3cce76acc0d72e48bd6c/src/graphql/data/fpt/schema.docs.graphql)                              | `2d1e72e608b866a977e522db4e6f3d2fe7950af9f4a5def843939757718a1277` |
| [Enterprise Cloud](https://raw.githubusercontent.com/github/docs/25e3666845c5e8b5958c3cce76acc0d72e48bd6c/src/graphql/data/ghec/schema.docs.graphql)                       | `2d1e72e608b866a977e522db4e6f3d2fe7950af9f4a5def843939757718a1277` |
| [Enterprise Server 3.20](https://raw.githubusercontent.com/github/docs/25e3666845c5e8b5958c3cce76acc0d72e48bd6c/src/graphql/data/ghes-3.20/schema.docs-enterprise.graphql) | `decea572d89c706e91f0a8584c451b45638e5f50ce9b8df96516b0e335111ec3` |
| [Enterprise Server 3.21](https://raw.githubusercontent.com/github/docs/25e3666845c5e8b5958c3cce76acc0d72e48bd6c/src/graphql/data/ghes-3.21/schema.docs-enterprise.graphql) | `d9b6d056044116892caf384207a56aeab02832d5c567ccce893a2eea08abff01` |
| [Enterprise Server 3.22](https://raw.githubusercontent.com/github/docs/25e3666845c5e8b5958c3cce76acc0d72e48bd6c/src/graphql/data/ghes-3.22/schema.docs-enterprise.graphql) | `fe9c21b8fa21a2991cbbb9cfa73a13b8f2642691f64d24184b324347b9fe1391` |
| [Enterprise Server 3.23](https://raw.githubusercontent.com/github/docs/25e3666845c5e8b5958c3cce76acc0d72e48bd6c/src/graphql/data/ghes-3.23/schema.docs-enterprise.graphql) | `c637fe88e1b40d41a20e08a1a2ddd5fb8dfab8dd4802ec2ce49fddd23dbb9812` |

To reproduce the validation, build the connector package and download the snapshots to a private
cache. Check their digests. Use a separate GraphQL.js installation to run
`validate(buildSchema(schemaText), parse(GITHUB_REVIEW_THREADS_QUERY))` against each snapshot.
Import the query from the built connector package and confirm that all six error arrays are empty
before updating the pin.

### Release 2 merge and review documents

On 2026-12-05 GraphQL.js 16.12.0 parsed and validated the five production documents below
against each of the six digest-verified SDL snapshots in the table above. All 30 validations
returned an empty error array. The managed-provider registry test pins the document bytes.
For the mutations, extract `query` from the JSON body returned by `gitHubReviewWriteWire` for
a scoped `everyday` request with a node ID. The merge readiness query is exported from the
GitHub provider as `GITHUB_MERGE_READINESS_QUERY`.

| Production document   | SHA-256                                                            |
| --------------------- | ------------------------------------------------------------------ |
| Merge readiness       | `fddb9309cc4e1577a61330522895d77e0da86c313a6774b8b933613f7a61034a` |
| Mark a PR ready       | `22b40b5c9cc4a40a09a9b8c5ff76231cd95a42bbef8b23551895ac67bb6ab0a6` |
| Resolve review thread | `1da2dd13915217df67aed3be5fbb5a77a52220b1ffe1ea6668ed3c4963594d33` |
| Reopen review thread  | `36798b70ab8cbadbd3a1f0dd4b45b8925a74ca1c7c22d7ed607f70a35a3778d8` |

The branch-deletion preflight reuses the merge gateway’s REST branch-detail route
(`GET /repos/{owner}/{repo}/branches/{branch}`, addressed by the selected numeric repository
ID). It reads the protection flag and native head before querying the default ref, the number
of open PRs targeting the branch and all visible open PRs attached to its head ref. The SHA-256
of its validated GraphQL document is
`431881a902fa53355aa5c37919bbafb90f20501ee7b5a4cc2fffd6227ac403b2`.
