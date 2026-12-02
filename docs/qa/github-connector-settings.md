# GitHub connector settings

Open **Settings → Connections → GitHub**. Enter the GitHub web URL and a personal access token,
then select **Verify and save**. The account and deployment appear after GitHub confirms the
credential. The form clears the token when you submit it. To rotate a token, select **Edit**, supply
the replacement and save. **Verify connection** checks the saved credential.

| Deployment                           | Web URL                                                           | API roots                                          |
| ------------------------------------ | ----------------------------------------------------------------- | -------------------------------------------------- |
| GitHub.com                           | `https://github.com`                                              | `https://api.github.com` and its `/graphql`        |
| Enterprise Cloud with data residency | `https://SUBDOMAIN.ghe.com`                                       | `https://api.SUBDOMAIN.ghe.com` and its `/graphql` |
| Enterprise Server 3.20–3.23          | The installation's HTTPS URL, including its port and context path | `/api/v3` and `/api/graphql` beneath that URL      |

Keiko pins the REST API to `2022-11-28`. Enterprise Server uses the same configured CA bundle,
proxy and address classification as Jira Data Center. Enter a web URL. Keiko derives its API roots
and refuses redirects so the token stays at the verified destination.

## Token permissions

Use a fine-grained token scoped to the selected repositories wherever GitHub supports the required
endpoints. Use the smallest permission set for the work.

| Capability                                              | Repository permission               |
| ------------------------------------------------------- | ----------------------------------- |
| This milestone's pull request, review and comment reads | Pull requests: read                 |
| Read files at the reviewed commit                       | Contents: read                      |
| Read check results and commit statuses                  | Checks: read, Commit statuses: read |
| Release 1 review publication                            | Pull requests: write                |

GitHub includes Metadata access in a fine-grained token. Some GitHub deployments restrict check-run
access by credential type. Treat an unproven check permission as unknown until the endpoint
answers. For private repositories, GitHub's classic-token check-read endpoint requires the
`repo` scope. See [check-run access](https://docs.github.com/en/rest/checks/runs#list-check-runs-for-a-git-reference),
[review permissions](https://docs.github.com/en/rest/pulls/reviews)
and [GitHub's token documentation](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens).

Saving verifies the account and records any classic scopes and expiration GitHub supplies.
Fine-grained permissions start as **Not yet verified**. A failed repository read may mean the
repository was omitted from the token, approval is pending, or the account lacks access. When
GitHub asks for single sign-on, authorize the token for that organization before retrying.

Settings verifies the GitHub identity without selecting a repository. A 404 from an identity or
server metadata probe means the configured URL did not answer as a supported GitHub API. The
repository-unavailable result applies to GitHub Pod repository selection and scoped reads, where
a specific repository has been requested.
