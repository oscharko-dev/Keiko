# GitHub REST API inventory

The manifest records the official GitHub OpenAPI descriptions at one immutable upstream commit.
It covers GitHub.com, data-resident Enterprise Cloud and the four Enterprise Server release lines
accepted by connection verification. Every description uses REST API version `2022-11-28`.

Each source records its URL, SHA-256 digest, native path and operation counts, resource families,
and the parameters of the connector's read routes. The normalized union indexes operations by HTTP
method and templated path. The source keys on an operation identify the deployments that describe
it. The provider registry controls executable operations and repository authority.

Run `npm run check:github-api-inventory` to validate the tracked manifest offline. The provider's
registry test checks the method, path and emitted parameters of each REST operation against all six
snapshots. The account-wide repository list uses the managed registry and is callable only from
Settings. Chat and Coding offer only Pod-scoped operations.

Download each source from its recorded URL to a private cache directory, using the filename in the
URL. Check the recorded digests and rebuild the normalized inventory with the same command.

```sh
node scripts/testing/github-chat-lab/openapi-inventory.mjs --check "$OPENAPI_CACHE"
```

An update to the upstream commit or supported Enterprise Server releases requires refreshing the
pinned sources, rebuilding with `--write` and reviewing the operation and parameter diff before
updating the offline manifest pin.

[GitHub's OpenAPI documentation](https://docs.github.com/en/rest/about-the-rest-api/about-the-openapi-description-for-the-rest-api)

## GraphQL review threads

The fixed `github.review-threads` document looks the repository up by the REST `node_id` the live
identity check returned (`node(id: $repository) { ... on Repository { databaseId pullRequest … } }`)
and the projection refuses a page whose `databaseId` is not the approved repository ID. It passed
GraphQL.js 16.12.0 validation against GitHub's published SDL for every supported deployment; the
new document was re-validated against all six snapshots below on 2026-12-03 with empty error
arrays and matching digests. The hermetic managed-provider test pins the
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
