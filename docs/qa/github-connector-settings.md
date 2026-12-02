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

## Custody and verification ownership

`withConnectorCredentialLease`, `replaceConnectorCredential`, and `createConnectorCredentialRecovery`
in `connectorCredentialCore.ts` own the synchronous custody lease, ciphertext replacement and
rollback, retirement, and bounded reconciliation for both connectors. `createKeyedConnectorMetadataFile`
in `connector-credential-metadata.ts` owns file reload, validation and atomic write in the BFF. This
placement reuses `savePrivateJson`, including its Windows owner-only attestation. The connectors
package uses metadata and vault ports, so the custody core remains host-agnostic.

`validateFile` in `github/connectionStore.ts` preserves the generation-bound array envelope with
unique connection ids and secret references. `validateFile` and `bindTargetAdmission` in
`atlassian/credentialMetadataStore.ts` preserve the auth-reference-keyed envelope and its Data Center
target admissions. `withGitHubConnectionStorage` and `GitHubConnectionStorageError` preserve the phase
and closed error kind for GitHub Settings. `AtlassianCredentialMetadataStoreError` distinguishes
Jira's invalid JSON and invalid schema, and `createCredential` maps a missing snapshot with retained
ciphertext to Jira's existing `vault-unavailable` error.

In `github-connection-custody.ts`, `save` checks the current Settings session and generation on both
sides of a positive GitHub probe before `commitCandidate` writes a new reference. `verifySaved` checks
the retained address class and account id before refreshing metadata at the same generation. `remove`
withdraws metadata before retiring its ciphertext. In `atlassian-credential-custody.ts`,
`createCredential` validates the Jira auth scheme and fields, `updateLivePod` rotates its authentication
generation, and `beginVerification` and `finishVerification` preserve Jira's verification revision.
`deleteCredential` preserves the Cloud ciphertext-first deletion order and the Live Pod durable
revocation intent. GitHub checks the release and authenticated account through `/meta` and `/user`.
Jira checks Data Center identity through `verifyJiraDataCenterIdentity`. Both use the admission and
governed transport in `connectorEgress.ts`.

`acquirePrivateLease` in `secret-vault-serialization.ts` reserves a SQLite guard inode per vault for
synchronous connector custody. It waits up to 125 ms for that guard across processes. Jira private
sessions continue to use separate record and collection stripes for asynchronous access and logout.
`privateCustodyVault` and `lazyVaultPort` forward the lease while preserving Jira's lazy opening and
error mapping.

Reconciliation re-reads validated metadata before deleting any unreferenced ciphertext. If the file
is missing while the vault still holds owned references, it preserves every secret and records a
correlated `metadata-missing` refusal. Creation also refuses to recreate that missing file over the
retained credentials. A later custody access retries a busy or incomplete sweep. Jira rollback still
reports cleanup failure while preserving the original metadata error.
