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

`withConnectorCredentialLease`, `replaceConnectorCredential`, and `createConnectorCredentialRetirement`
in `connectorCredentialCore.ts` own the synchronous custody lease, ciphertext replacement and
rollback, retirement, and bounded reconciliation for both connectors. `createKeyedConnectorMetadataFile`
in `connector-credential-metadata.ts` owns file reload, validation and atomic write in the BFF. This
placement reuses `savePrivateJson`, including its Windows owner-only attestation. The connectors
package uses metadata and vault ports, so the custody core remains host-agnostic.

`validateFile` in `github/connectionStore.ts` preserves the generation-bound array envelope with
unique connection ids and secret references. `validateFile` and `bindTargetAdmission` in
`atlassian/credentialMetadataStore.ts` preserve the auth-reference-keyed envelope and its Data Center
target admissions. `withGitHubConnectionStorage` and `GitHubConnectionStorageError` preserve the phase
and closed error kind for GitHub Settings. `AtlassianCredentialMetadataStoreError` distinguishes an
unreadable file from invalid JSON and an invalid schema, and carries the closed kind to Jira's cleanup
diagnostic.

`GitHubConnectionCustodyError` in `github-connection-custody.ts` carries a closed Settings conflict,
authorization, capacity or contention code. `AtlassianCredentialCustodyError` in
`atlassian-credential-custody.ts` retains field-level auth-scheme validation and the credential
lookup, generation and vault errors that Jira's `custodyErrorResult` in `atlassian/credentialRoutes.ts`
uses for its existing response contract.

The orchestration stays in the adapters because each connector has its own point at which a credential
becomes usable or stops being usable. GitHub's `save` and `verifySaved` recheck the Settings session and
generation on both sides of their GitHub probe. `remove` withdraws the selected generation from metadata
before retiring its ciphertext. Jira stores the selected auth scheme in `createCredential`, rotates
the authentication generation in `updateLivePod`, and uses a separate verification revision in
`beginVerification` and `finishVerification` to discard late probe results. For a Jira Live Pod,
`deleteCredential` first persists the revocation intent. It then removes ciphertext before removing
metadata. Cloud credentials and other Data Center credentials use the same ciphertext-first removal
order. GitHub checks the release and authenticated account through `/meta` and `/user`. Jira checks
Data Center identity through `verifyJiraDataCenterIdentity`. Both use the admission and governed
transport in `connectorEgress.ts`.

`acquirePrivateLease` in `secret-vault-serialization.ts` reserves a SQLite guard inode per vault for
synchronous connector custody. It waits up to 125 ms for that guard across processes. The direct
record leases in `jira-private-session-custody.ts:60` and `:353` stay with their asynchronous owners.
`finishSession` holds its lease through logout and the final record comparison so an old turn cannot
close a replacement session. `withSessionLease` holds its lease until the callback and session
finalization finish. `privateCustodyVault` and `lazyVaultPort` forward the lease while preserving
Jira's lazy opening and error mapping.

Recovery visits only the references Keiko added to its retirement journal after a failed deletion or
rollback. It checks pending entries on the first authorized custody access, including the Settings
list, and after a new local journal entry. A replay that a busy lease or a storage fault interrupted
is tried again by the next custody access once a wait has passed: 5 seconds, doubling up to 5
minutes, and back to the start after a clean replay. Reads in between never touch the journal.
Reading an empty journal leaves the vault unopened. Each
entry has its own custody lease. Recovery preserves secrets referenced by active validated metadata.
If the metadata file is missing, the pending entry remains in the journal for a later replay.
For a journaled Jira Live Pod deletion, it removes the matching pending metadata only after the
vault confirms deletion, then removes the journal entry. A missing, empty or older metadata file
therefore cannot trigger a vault sweep. Creating a connection can recreate a missing metadata file
while an update to an existing Jira credential still requires its original record. Jira rollback
reports cleanup failure while preserving the original metadata error.
