# GitHub REST API inventory

The manifest records the official GitHub OpenAPI descriptions at one immutable upstream commit.
It covers GitHub.com, data-resident Enterprise Cloud and the four Enterprise Server release lines
accepted by connection verification. Every description uses REST API version `2022-11-28`.

Each source records its URL, SHA-256 digest, native path and operation counts, resource families,
and the parameters of the connector's read routes. The normalized union indexes operations by HTTP
method and templated path. The source keys on an operation identify the deployments that describe
it. The provider registry controls executable operations and repository authority.

Download each source from its recorded URL to a private cache directory, using the filename in the
URL. Check the recorded digests and rebuild the normalized inventory with the same command.

```sh
node scripts/testing/github-chat-lab/openapi-inventory.mjs --check "$OPENAPI_CACHE"
```

An update to the upstream commit or supported Enterprise Server releases requires refreshing the
pinned sources, rebuilding with `--write` and reviewing the operation and parameter diff.

[GitHub's OpenAPI documentation](https://docs.github.com/en/rest/about-the-rest-api/about-the-openapi-description-for-the-rest-api)
